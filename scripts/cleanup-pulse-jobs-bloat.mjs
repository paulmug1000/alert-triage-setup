/**
 * ============================================================================
 * STAGE 1 (R4) — PULSE JOBS BLANK-ROW BLOAT & ORPHAN DIAGNOSTIC/CLEANUP CLI
 * ============================================================================
 * Identifies and (only when `--apply` is explicitly passed) safely prunes
 * blank template rows materialized in `public.pulse_jobs` by
 * `isActiveJobOrChildRow_` (e.g., Beyond the Blueprint / Rascal Ventures),
 * along with matching soft-linked `pulse_sheet_bridge_layout_map` rows.
 *
 * SAFETY DEFAULTS:
 *   - Strictly `--dry-run` by default; ZERO mutations occur without `--apply`.
 *   - Uses deterministic paginated `.order("id", { ascending: true }).range(from, from + 999)`
 *     queries across every table to avoid PostgREST's 1,000-row cap.
 *   - Enforces FK/reference safety checks across `pulse_job_invoices`,
 *     `pulse_job_expenses`, `pulse_notes`, `crm_deals_raw.matched_job_id`,
 *     `pulse_discrepancies.job_id`, and `pulse_retainer_periods`.
 *   - Never deletes orphan child rows or rows falling inside any active parent
 *     job's `[sheet_row_num .. sheet_row_num + sheet_child_row_count]` span;
 *     instead reports them separately for manual inspection.
 *   - Never emits secrets, credentials, service account emails, or raw sheet IDs.
 *
 * Usage:
 *   cd c:\Code\pulse-ecosystem\pulse-management-system
 *   node --env-file=.env.local scripts/cleanup-pulse-jobs-bloat.mjs
 *   node --env-file=.env.local scripts/cleanup-pulse-jobs-bloat.mjs --client="Beyond the Blueprint"
 *   node --env-file=.env.local scripts/cleanup-pulse-jobs-bloat.mjs --json --out-dir=./tmp-report
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { isActiveClientRow } from "../utils/helpers.js";

const PAGE_SIZE = 1000;
const DELETE_CHUNK_SIZE = 200;
const DEFAULT_MAX_DELETE = 10000;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function printUsage() {
  console.log(
    [
      "Usage: node --env-file=.env.local scripts/cleanup-pulse-jobs-bloat.mjs [options]",
      "",
      "Options:",
      "  --dry-run              Preview prunable blank rows and orphans without modifying DB (DEFAULT)",
      "  --apply                Execute chunked deletes against Supabase (requires explicit opt-in)",
      "  --client <nameOrSlug>  Filter to a single client (case-insensitive name, slug, or UUID)",
      "  --max-delete <n>       Safety cap on total deleted pulse_jobs rows under --apply (default: 10000)",
      "  --force                Bypass --max-delete safety cap (use with --apply only)",
      "  --json                 Print full JSON report to stdout",
      "  --out-dir <path>       Write sanitized JSON report file (`pulse_jobs_bloat_cleanup_report.json`) to directory",
      "  -h, --help             Show this help message and exit",
    ].join("\n")
  );
}

function parseCliArgs(argv) {
  let apply = false;
  let explicitDryRun = false;
  let clientFilter = "";
  let jsonOutput = false;
  let outDir = "";
  let maxDelete = DEFAULT_MAX_DELETE;
  let force = false;
  let help = false;

  for (let i = 2; i < argv.length; i++) {
    const arg = String(argv[i] || "");
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      explicitDryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--client" && i + 1 < argv.length) {
      clientFilter = String(argv[++i] || "").trim();
    } else if (arg.startsWith("--client=")) {
      clientFilter = String(arg.slice("--client=".length)).trim();
    } else if (arg === "--out-dir" && i + 1 < argv.length) {
      outDir = String(argv[++i] || "").trim();
    } else if (arg.startsWith("--out-dir=")) {
      outDir = String(arg.slice("--out-dir=".length)).trim();
    } else if (arg === "--max-delete" && i + 1 < argv.length) {
      maxDelete = Number(argv[++i]);
    } else if (arg.startsWith("--max-delete=")) {
      maxDelete = Number(arg.slice("--max-delete=".length));
    } else {
      throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  if (apply && explicitDryRun) {
    throw new Error("Cannot pass both --apply and --dry-run.");
  }
  if (!Number.isFinite(maxDelete) || maxDelete < 0) {
    throw new Error("--max-delete must be a non-negative integer.");
  }

  return {
    help,
    dryRun: !apply,
    apply,
    clientFilter,
    jsonOutput,
    outDir: outDir ? path.resolve(process.cwd(), outDir) : "",
    maxDelete: Math.floor(maxDelete),
    force,
  };
}

function slugifyClientName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isMissingTableOrColumnError(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    code === "42703" ||
    /does not exist|schema cache|could not find the table|column .* does not exist/i.test(msg)
  );
}

async function fetchAllPaginated(sb, table, columns, buildFilters = null, { optional = false } = {}) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let q = sb.from(table).select(columns);
    if (typeof buildFilters === "function") {
      q = buildFilters(q);
    }
    q = q.order("id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
    const { data, error } = await q;
    if (error) {
      if (optional && isMissingTableOrColumnError(error)) {
        return { rows: [], missing: true, error: null };
      }
      throw new Error(`Failed querying ${table} [${from}..${from + PAGE_SIZE - 1}]: ${error.message}`);
    }
    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return { rows, missing: false, error: null };
}

function isEmptyPlainObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return true;
  for (const k of Object.keys(obj)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    const v = obj[k];
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      return false;
    }
  }
  return true;
}

function isTemplateDefaultCalcsObj(calcsObj) {
  if (!calcsObj || typeof calcsObj !== "object" || Array.isArray(calcsObj)) return true;
  for (const val of Object.values(calcsObj)) {
    if (val === null || val === undefined) continue;
    if (typeof val === "object") {
      if (!isTemplateDefaultCalcsObj(val)) return false;
      continue;
    }
    const s = String(val).trim();
    if (s === "" || s === "-" || s === "0" || s === "0.00") continue;
    return false;
  }
  return true;
}

function isTemplateDefaultExtraFields(extraFields) {
  if (!extraFields || typeof extraFields !== "object" || Array.isArray(extraFields)) return true;
  for (const [k, v] of Object.entries(extraFields)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (k === "_externalLinks") {
      if (v && typeof v === "object" && Object.keys(v).length > 0) return false;
      continue;
    }
    if (k === "_calcs") {
      if (!isTemplateDefaultCalcsObj(v)) return false;
      continue;
    }
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      return false;
    }
  }
  return true;
}

function isTemplateDefaultRawScalars(rawScalars, jobProductLine = "") {
  if (!rawScalars || typeof rawScalars !== "object" || Array.isArray(rawScalars)) return true;
  for (const [k, v] of Object.entries(rawScalars)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (!s) continue;
    // Template default columns on blank rows:
    //   34 (AI): VAT? = "Yes"/"No"
    //   36 (AK): Product line dropdown default matching job.product_line
    //   107 (DD): Pipeline "Copied to Confirmed?" checkbox/dropdown ("Yes"/"No")
    //   10,12,13,14,20,32,33,37,38: 0 / 0.00 defaults
    if (k === "34" && /^(yes|no)$/i.test(s)) continue;
    if (k === "36" && jobProductLine && s === String(jobProductLine).trim()) continue;
    if (k === "107" && /^(yes|no)$/i.test(s)) continue;
    if (
      (k === "10" || k === "12" || k === "13" || k === "14" || k === "20" ||
        k === "32" || k === "33" || k === "37" || k === "38") &&
      (s === "0" || s === "0.00" || s === "£0.00")
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function isTemplateDefaultCustomFormulas(customFormulas) {
  if (!customFormulas || typeof customFormulas !== "object" || Array.isArray(customFormulas)) return true;
  const templateCols = new Set(["10", "12", "13", "14", "20", "32", "33", "37", "38"]);
  for (const [k, v] of Object.entries(customFormulas)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    const s = String(v ?? "").trim();
    if (!s) continue;
    const colKey = k.includes(":") ? k.split(":").pop() : k;
    if (s.startsWith("=") && templateCols.has(colKey)) {
      continue;
    }
    return false;
  }
  return true;
}

function isTemplateOnlyInvoiceSlot(inv) {
  if (!inv) return true;
  const amt = Number(inv.amount || 0);
  const rech = Number(inv.of_which_recharged || 0);
  const days = inv.days_to_pay == null ? null : Number(inv.days_to_pay);
  const hasRef = Boolean(String(inv.invoice_ref || "").trim());
  const hasDate = Boolean(String(inv.send_date || "").trim());
  const hasStatus = Boolean(String(inv.status || "").trim());
  const hasCostMonth = Boolean(String(inv.cost_month || "").trim());
  const hasDesc = Boolean(String(inv.description || "").trim());
  const hasNotes = !isEmptyPlainObject(inv.cell_notes);
  const hasFormulas = !isEmptyPlainObject(inv.custom_formulas);
  const hasAccId = Boolean(inv.accounting_invoice_id);
  if (
    amt !== 0 ||
    rech !== 0 ||
    hasRef ||
    hasDate ||
    hasStatus ||
    hasCostMonth ||
    hasDesc ||
    hasNotes ||
    hasFormulas ||
    hasAccId
  ) {
    return false;
  }
  return days === null || days === 0 || days === 30;
}

function isTemplateOnlyExpenseSlot(exp) {
  if (!exp) return true;
  const amt = Number(exp.amount || 0);
  const days = exp.days_to_pay == null ? null : Number(exp.days_to_pay);
  const vat = String(exp.vat_applicable || "").trim();
  const hasDesc = Boolean(String(exp.description || "").trim());
  const hasDate = Boolean(String(exp.received_date || "").trim());
  const hasStatus = Boolean(String(exp.status || "").trim());
  const hasAppId = Boolean(String(exp.external_app_id || "").trim());
  const hasNotes = !isEmptyPlainObject(exp.cell_notes);
  const hasFormulas = !isEmptyPlainObject(exp.custom_formulas);
  const hasAccId = Boolean(exp.accounting_direct_cost_id);
  if (
    amt !== 0 ||
    hasDesc ||
    hasDate ||
    hasStatus ||
    hasAppId ||
    hasNotes ||
    hasFormulas ||
    hasAccId
  ) {
    return false;
  }
  if (vat && !/^(yes|no)$/i.test(vat)) return false;
  return days === null || days === 0 || days === 30;
}

function hasBlankCoreJobFields(job) {
  const strFields = [
    job.customer_name,
    job.job_name,
    job.project_code,
    job.lead_owner,
    job.date_confirmed,
    job.lead_source,
    job.uneven_split,
    job.job_type,
    job.start_date,
    job.end_date,
    job.retainer_period_ym,
    job.jc_start_date,
    job.jc_end_date,
    job.jc_fixed_variable,
    job.jc_prop_succ_fee_rec,
    job.jc_inv_no,
  ];
  for (const s of strFields) {
    if (String(s || "").trim() !== "") return false;
  }
  const copiedFlag = String(job.copied_to_confirmed || "").trim();
  if (copiedFlag !== "" && !/^(yes|no)$/i.test(copiedFlag)) return false;
  const vatFlag = String(job.vat_applicable || "").trim();
  if (vatFlag !== "" && !/^(yes|no)$/i.test(vatFlag)) return false;
  if (job.retainer_series_id) return false;
  if (job.no_end_date === true) return false;
  if (job.likelihood_pct !== null && job.likelihood_pct !== undefined) return false;
  if (job.jc_job_revenue !== null && job.jc_job_revenue !== undefined) return false;
  if (job.jc_likelihood_input !== null && job.jc_likelihood_input !== undefined) return false;
  if (Number(job.jc_contractor_costs || 0) !== 0) return false;
  if (job.jc_external_costs !== null && job.jc_external_costs !== undefined) return false;
  if (job.jc_prop_succ_fee_pct !== null && job.jc_prop_succ_fee_pct !== undefined) return false;
  if (Number(job.revenue || 0) !== 0) return false;
  if (Number(job.direct_costs || 0) !== 0) return false;
  if (Number(job.recharged_expenses || 0) !== 0) return false;
  if (!isEmptyPlainObject(job.cell_notes)) return false;
  if (!isTemplateDefaultExtraFields(job.extra_fields)) return false;
  if (!isTemplateDefaultRawScalars(job.raw_scalars, job.product_line)) return false;
  if (!isTemplateDefaultCustomFormulas(job.custom_formulas)) return false;
  return true;
}

function hasAnyIdentityFields(job) {
  return Boolean(
    String(job.customer_name || "").trim() ||
      String(job.job_name || "").trim() ||
      String(job.project_code || "").trim()
  );
}

async function analyzeClientBloat(sb, client) {
  const clientId = client.id;
  const clientName = String(client.client_name || "").trim();
  const clientSlug = slugifyClientName(clientName);

  const [
    jobsRes,
    invsRes,
    expsRes,
    notesRes,
    crmRes,
    discRes,
    retPeriodsRes,
    layoutRes,
  ] = await Promise.all([
    fetchAllPaginated(
      sb,
      "pulse_jobs",
      [
        "id",
        "tab_type",
        "retainer_series_id",
        "retainer_period_ym",
        "sheet_row_num",
        "sheet_child_row_count",
        "customer_name",
        "job_name",
        "project_code",
        "lead_owner",
        "date_confirmed",
        "lead_source",
        "uneven_split",
        "revenue",
        "direct_costs",
        "recharged_expenses",
        "vat_applicable",
        "job_type",
        "product_line",
        "start_date",
        "end_date",
        "no_end_date",
        "likelihood_pct",
        "copied_to_confirmed",
        "is_job_costing",
        "jc_start_date",
        "jc_end_date",
        "jc_fixed_variable",
        "jc_job_revenue",
        "jc_likelihood_input",
        "jc_contractor_costs",
        "jc_external_costs",
        "jc_prop_succ_fee_pct",
        "jc_prop_succ_fee_rec",
        "jc_inv_no",
        "raw_scalars",
        "custom_formulas",
        "extra_fields",
        "cell_notes",
      ].join(", "),
      (q) => q.eq("client_id", clientId)
    ),
    fetchAllPaginated(
      sb,
      "pulse_job_invoices",
      "id, job_id, accounting_invoice_id, amount, of_which_recharged, invoice_ref, send_date, days_to_pay, status, cost_month, description, custom_formulas, cell_notes",
      (q) => q.eq("client_id", clientId)
    ),
    fetchAllPaginated(
      sb,
      "pulse_job_expenses",
      "id, job_id, accounting_direct_cost_id, description, amount, vat_applicable, received_date, days_to_pay, status, external_app_id, custom_formulas, cell_notes",
      (q) => q.eq("client_id", clientId)
    ),
    fetchAllPaginated(
      sb,
      "pulse_notes",
      "id, job_id",
      (q) => q.eq("client_id", clientId).not("job_id", "is", null),
      { optional: true }
    ),
    fetchAllPaginated(
      sb,
      "crm_deals_raw",
      "id, matched_job_id",
      (q) => q.eq("client_id", clientId).not("matched_job_id", "is", null),
      { optional: true }
    ),
    fetchAllPaginated(
      sb,
      "pulse_discrepancies",
      "id, job_id",
      (q) => q.eq("client_id", clientId).not("job_id", "is", null),
      { optional: true }
    ),
    fetchAllPaginated(
      sb,
      "pulse_retainer_periods",
      "id, job_id",
      (q) => q.eq("client_id", clientId),
      { optional: true }
    ),
    fetchAllPaginated(
      sb,
      "pulse_sheet_bridge_layout_map",
      "id, tab_name, entity_type, entity_id, parent_entity_id, sheet_row_num",
      (q) => q.eq("client_id", clientId),
      { optional: true }
    ),
  ]);

  const jobs = jobsRes.rows;
  const invsByJob = new Map();
  for (const inv of invsRes.rows) {
    if (!inv?.job_id) continue;
    if (!invsByJob.has(inv.job_id)) invsByJob.set(inv.job_id, []);
    invsByJob.get(inv.job_id).push(inv);
  }
  const expsByJob = new Map();
  for (const exp of expsRes.rows) {
    if (!exp?.job_id) continue;
    if (!expsByJob.has(exp.job_id)) expsByJob.set(exp.job_id, []);
    expsByJob.get(exp.job_id).push(exp);
  }

  const noteJobIds = new Set(notesRes.rows.map((r) => r.job_id).filter(Boolean));
  const crmJobIds = new Set(crmRes.rows.map((r) => r.matched_job_id).filter(Boolean));
  const discJobIds = new Set(discRes.rows.map((r) => r.job_id).filter(Boolean));
  const retPeriodJobIds = new Set(retPeriodsRes.rows.map((r) => r.job_id).filter(Boolean));

  // Build parent span intervals from non-blank jobs with identity fields or child counts
  const parentSpansByTab = { confirmed: [], pipeline: [] };
  for (const j of jobs) {
    const tt = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
    const rowNum = Number(j.sheet_row_num || 0);
    const childCnt = Math.max(0, Number(j.sheet_child_row_count || 0));
    if (rowNum >= 2 && hasAnyIdentityFields(j)) {
      parentSpansByTab[tt].push({
        parentId: j.id,
        startRow: rowNum,
        endRow: rowNum + childCnt,
      });
    }
  }

  const isInsideParentSpan = (tabType, rowNum) => {
    for (const sp of parentSpansByTab[tabType] || []) {
      if (rowNum >= sp.startRow && rowNum <= sp.endRow) return sp.parentId;
    }
    return null;
  };

  const prunableBlankJobs = [];
  const skippedWithRefs = [];
  const orphanChildRows = [];
  const activeJobs = [];
  const blankByTab = { confirmed: 0, pipeline: 0 };

  for (const j of jobs) {
    const tt = String(j.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
    const rowNum = Number(j.sheet_row_num || 0);
    const linkedInvs = invsByJob.get(j.id) || [];
    const linkedExps = expsByJob.get(j.id) || [];
    const realInvs = linkedInvs.filter((inv) => !isTemplateOnlyInvoiceSlot(inv));
    const realExps = linkedExps.filter((exp) => !isTemplateOnlyExpenseSlot(exp));
    const hasNote = noteJobIds.has(j.id);
    const hasCrm = crmJobIds.has(j.id);
    const hasDisc = discJobIds.has(j.id);
    const hasRetPeriod = retPeriodJobIds.has(j.id);
    const hasExternalLinks = Boolean(
      j.extra_fields?._externalLinks && Object.keys(j.extra_fields._externalLinks).length > 0
    );

    const coreBlank = hasBlankCoreJobFields(j);
    const parentSpanId = isInsideParentSpan(tt, rowNum);

    if (coreBlank && realInvs.length === 0 && realExps.length === 0) {
      // Blank template row candidate — verify strict FK & span safety before marking prunable
      const blockingRefs = [];
      if (linkedInvs.length > 0) blockingRefs.push(`pulse_job_invoices(${linkedInvs.length})`);
      if (linkedExps.length > 0) blockingRefs.push(`pulse_job_expenses(${linkedExps.length})`);
      if (hasNote) blockingRefs.push("pulse_notes");
      if (hasCrm) blockingRefs.push("crm_deals_raw");
      if (hasDisc) blockingRefs.push("pulse_discrepancies");
      if (hasRetPeriod) blockingRefs.push("pulse_retainer_periods");
      if (hasExternalLinks) blockingRefs.push("_externalLinks");
      if (parentSpanId) blockingRefs.push(`inside_parent_span:${parentSpanId}`);
      if (Number(j.sheet_child_row_count || 0) > 0) blockingRefs.push("has_child_row_count");

      if (blockingRefs.length === 0) {
        blankByTab[tt]++;
        prunableBlankJobs.push({
          id: j.id,
          tab_type: tt,
          sheet_row_num: rowNum,
        });
      } else {
        skippedWithRefs.push({
          id: j.id,
          tab_type: tt,
          sheet_row_num: rowNum,
          reasons: blockingRefs,
        });
      }
      continue;
    }

    // Detect orphan child rows: empty customer_name & job_name & project_code,
    // NOT inside an active parent job span, yet holding non-blank financial/slot/note/FK data
    if (!hasAnyIdentityFields(j) && !parentSpanId) {
      orphanChildRows.push({
        id: j.id,
        tab_type: tt,
        sheet_row_num: rowNum,
        hasRealInvoices: realInvs.length > 0,
        hasRealExpenses: realExps.length > 0,
        hasNotes: hasNote || !isEmptyPlainObject(j.cell_notes),
        hasRetainerPeriods: hasRetPeriod,
        revenue: Number(j.revenue || 0),
        direct_costs: Number(j.direct_costs || 0),
      });
      continue;
    }

    activeJobs.push(j.id);
  }

  // Classify layout map rows
  const prunableJobIdSet = new Set(prunableBlankJobs.map((j) => j.id));
  const allExistingJobIdSet = new Set(jobs.map((j) => j.id));
  const layoutRows = layoutRes.rows;
  const prunableLayoutMapIds = [];
  const orphanedLayoutMapIds = [];

  for (const lm of layoutRows) {
    const isMatchedToPrunable =
      (lm.entity_type === "job" && prunableJobIdSet.has(lm.entity_id)) ||
      (lm.parent_entity_id && prunableJobIdSet.has(lm.parent_entity_id));
    if (isMatchedToPrunable) {
      prunableLayoutMapIds.push(lm.id);
      continue;
    }
    if (lm.entity_type === "job" && !allExistingJobIdSet.has(lm.entity_id)) {
      orphanedLayoutMapIds.push(lm.id);
    }
  }

  return {
    clientId,
    clientName,
    clientSlug,
    isActive: isActiveClientRow(client),
    counts: {
      pulseJobsTotal: jobs.length,
      activeJobs: activeJobs.length,
      prunableBlankJobs: prunableBlankJobs.length,
      prunableBlankConfirmed: blankByTab.confirmed,
      prunableBlankPipeline: blankByTab.pipeline,
      skippedBlankWithRefs: skippedWithRefs.length,
      orphanChildRows: orphanChildRows.length,
      layoutMapTotal: layoutRows.length,
      prunableLayoutMapMatched: prunableLayoutMapIds.length,
      orphanedLayoutMapEntries: orphanedLayoutMapIds.length,
    },
    prunableJobIds: prunableBlankJobs.map((j) => j.id),
    prunableLayoutMapIds,
    orphanedLayoutMapIds,
    orphanChildRows: orphanChildRows.slice(0, 50),
    skippedSample: skippedWithRefs.slice(0, 20),
    prunableSampleRows: prunableBlankJobs.slice(0, 20).map((j) => ({
      tab_type: j.tab_type,
      sheet_row_num: j.sheet_row_num,
    })),
  };
}

async function applyClientCleanup(sb, analysis) {
  const layoutIdsToDelete = [
    ...analysis.prunableLayoutMapIds,
    ...analysis.orphanedLayoutMapIds,
  ];
  let deletedLayoutMapRows = 0;
  for (let i = 0; i < layoutIdsToDelete.length; i += DELETE_CHUNK_SIZE) {
    const chunk = layoutIdsToDelete.slice(i, i + DELETE_CHUNK_SIZE);
    const { error } = await sb
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", analysis.clientId)
      .in("id", chunk);
    if (error) {
      throw new Error(`Failed deleting pulse_sheet_bridge_layout_map for ${analysis.clientName}: ${error.message}`);
    }
    deletedLayoutMapRows += chunk.length;
  }

  let deletedPulseJobsRows = 0;
  for (let i = 0; i < analysis.prunableJobIds.length; i += DELETE_CHUNK_SIZE) {
    const chunk = analysis.prunableJobIds.slice(i, i + DELETE_CHUNK_SIZE);
    const { error } = await sb
      .from("pulse_jobs")
      .delete()
      .eq("client_id", analysis.clientId)
      .in("id", chunk);
    if (error) {
      throw new Error(`Failed deleting pulse_jobs for ${analysis.clientName}: ${error.message}`);
    }
    deletedPulseJobsRows += chunk.length;
  }

  return {
    deletedLayoutMapRows,
    deletedPulseJobsRows,
  };
}

async function main() {
  const opts = parseCliArgs(process.argv);
  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const sb = getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is not configured. Run with --env-file=.env.local.");
  }

  const clientsRes = await fetchAllPaginated(
    sb,
    "clients",
    "id, client_name, status, metadata"
  );

  let targetClients = clientsRes.rows;
  if (opts.clientFilter) {
    const needle = opts.clientFilter.toLowerCase();
    targetClients = targetClients.filter((c) => {
      const name = String(c.client_name || "").trim().toLowerCase();
      const slug = slugifyClientName(c.client_name);
      const id = String(c.id || "").toLowerCase();
      return name === needle || slug === needle || id === needle || name.includes(needle);
    });
  } else {
    targetClients = targetClients.filter((c) => isActiveClientRow(c));
  }

  const perClient = [];
  for (const client of targetClients) {
    perClient.push(await analyzeClientBloat(sb, client));
  }

  const totals = {
    clientsScanned: perClient.length,
    totalPulseJobs: perClient.reduce((a, r) => a + r.counts.pulseJobsTotal, 0),
    totalPrunableBlankJobs: perClient.reduce((a, r) => a + r.counts.prunableBlankJobs, 0),
    totalSkippedBlankWithRefs: perClient.reduce((a, r) => a + r.counts.skippedBlankWithRefs, 0),
    totalOrphanChildRows: perClient.reduce((a, r) => a + r.counts.orphanChildRows, 0),
    totalPrunableLayoutMapRows: perClient.reduce(
      (a, r) => a + r.counts.prunableLayoutMapMatched + r.counts.orphanedLayoutMapEntries,
      0
    ),
    deletedPulseJobs: 0,
    deletedLayoutMapRows: 0,
  };

  if (opts.apply) {
    if (!opts.force && totals.totalPrunableBlankJobs > opts.maxDelete) {
      throw new Error(
        `Safety cap exceeded: ${totals.totalPrunableBlankJobs} prunable rows > --max-delete=${opts.maxDelete}. Pass --force to override.`
      );
    }
    for (const entry of perClient) {
      if (entry.prunableJobIds.length === 0 && entry.prunableLayoutMapIds.length === 0 && entry.orphanedLayoutMapIds.length === 0) {
        continue;
      }
      const res = await applyClientCleanup(sb, entry);
      entry.applied = res;
      totals.deletedPulseJobs += res.deletedPulseJobsRows;
      totals.deletedLayoutMapRows += res.deletedLayoutMapRows;
    }
  }

  const report = {
    mode: opts.dryRun ? "dry-run" : "apply",
    generatedAt: new Date().toISOString(),
    totals,
    clients: perClient.map((c) => ({
      clientName: c.clientName,
      clientSlug: c.clientSlug,
      isActive: c.isActive,
      counts: c.counts,
      orphanChildRows: c.orphanChildRows,
      skippedSample: c.skippedSample,
      prunableSampleRows: c.prunableSampleRows,
      ...(c.applied ? { applied: c.applied } : {}),
    })),
  };

  if (opts.outDir) {
    fs.mkdirSync(opts.outDir, { recursive: true });
    const outPath = path.join(opts.outDir, "pulse_jobs_bloat_cleanup_report.json");
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  }

  if (opts.jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`[cleanup-pulse-jobs-bloat] Mode: ${report.mode.toUpperCase()} (${report.generatedAt})`);
  console.log(
    `[cleanup-pulse-jobs-bloat] Clients=${totals.clientsScanned}, TotalPulseJobs=${totals.totalPulseJobs}, PrunableBlank=${totals.totalPrunableBlankJobs}, SkippedWithRefs=${totals.totalSkippedBlankWithRefs}, OrphanChildRows=${totals.totalOrphanChildRows}, PrunableLayoutMap=${totals.totalPrunableLayoutMapRows}`
  );
  for (const c of report.clients) {
    const flagBloat = c.counts.pulseJobsTotal > 1000 ? " [BLOAT >1K]" : "";
    console.log(
      `  - ${c.clientName}${flagBloat}: total=${c.counts.pulseJobsTotal}, active=${c.counts.activeJobs}, prunableBlank=${c.counts.prunableBlankJobs} (C=${c.counts.prunableBlankConfirmed}, P=${c.counts.prunableBlankPipeline}), skippedRefs=${c.counts.skippedBlankWithRefs}, orphanChild=${c.counts.orphanChildRows}, layoutMapPrunable=${c.counts.prunableLayoutMapMatched + c.counts.orphanedLayoutMapEntries}`
    );
    if (c.orphanChildRows.length > 0) {
      for (const orph of c.orphanChildRows.slice(0, 10)) {
        console.log(
          `      [ORPHAN_CHILD] tab=${orph.tab_type}, row=${orph.sheet_row_num}, id=${orph.id}, inv=${orph.hasRealInvoices}, exp=${orph.hasRealExpenses}, notes=${orph.hasNotes}`
        );
      }
    }
  }
  if (opts.dryRun) {
    console.log("[cleanup-pulse-jobs-bloat] Dry-run complete. Zero database mutations performed. Pass --apply to execute.");
  } else {
    console.log(
      `[cleanup-pulse-jobs-bloat] Applied cleanup: deleted pulse_jobs=${totals.deletedPulseJobs}, deleted layout_map=${totals.deletedLayoutMapRows}.`
    );
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("[cleanup-pulse-jobs-bloat] Error:", err?.message || err);
    process.exit(1);
  });
