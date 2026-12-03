/**
 * Dry-run-by-default repair script for two Batch 4a forensic findings:
 *   A. `pulse_jobs` where `no_end_date = false` despite genuine `31-Dec-50` / `55153` sentinel end dates
 *      (non-sentinel 2050 dates like `31-Jul-50` / `55000` are logged separately and NEVER modified).
 *   B. Ghost £0 slot rows in `pulse_job_invoices` & `pulse_job_expenses` with all identifying fields blank,
 *      null accounting FKs, empty custom_formulas, and leftover `cell_notes` / `field_notes`
 *      (classified into automator notes vs potential human notes; human notes are skipped unless
 *      `--include-human-notes` is explicitly passed).
 *
 * Usage:
 *   node --env-file=.env.local scripts/repair-wave1-sentinels-and-ghost-notes.mjs
 *   node --env-file=.env.local scripts/repair-wave1-sentinels-and-ghost-notes.mjs --client "Get Better"
 *   node --env-file=.env.local scripts/repair-wave1-sentinels-and-ghost-notes.mjs --apply
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { isActiveClientRow, isNoEndDateSentinel } from "../utils/helpers.js";

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const INCLUDE_ARCHIVED = argv.includes("--include-archived");
const INCLUDE_HUMAN_NOTES = argv.includes("--include-human-notes");

const clientArgIdx = argv.indexOf("--client");
const FILTER_CLIENT = clientArgIdx !== -1 && argv[clientArgIdx + 1] ? String(argv[clientArgIdx + 1]).trim().toLowerCase() : "";

const AUTOMATOR_NOTE_RE =
  /(Auto-set to|Budget adjustment:|updated from Xero|synced with Xero|Days calculated from|updated to match|Moved from|Placeholder|Auto-populated|Send date of stale unsent invoice changed from|Receive date changed from)/i;

async function fetchPaged(supabase, table, cols) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from(table)
      .select(cols)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed querying ${table}: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

function summarizeByClient(rows) {
  const counts = {};
  for (const r of rows) {
    const k = r.client_name || r.client || "Unknown";
    counts[k] = (counts[k] || 0) + 1;
  }
  return counts;
}

async function main() {
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    throw new Error("Supabase is not configured. Load .env.local before running this script.");
  }

  const allClients = await fetchPaged(supabase, "clients", "id, client_name, status, metadata");
  const targetClients = allClients.filter((c) => {
    if (!INCLUDE_ARCHIVED && !isActiveClientRow(c)) return false;
    if (FILTER_CLIENT && String(c.client_name || "").trim().toLowerCase() !== FILTER_CLIENT) return false;
    return true;
  });
  const targetClientIds = new Set(targetClients.map((c) => c.id));

  const [allJobs, allInvs, allExps] = await Promise.all([
    fetchPaged(
      supabase,
      "pulse_jobs",
      "id, client_id, client_name, tab_type, sheet_row_num, customer_name, job_name, job_type, end_date, no_end_date, raw_scalars"
    ),
    fetchPaged(
      supabase,
      "pulse_job_invoices",
      "id, client_id, client_name, job_id, row_offset, slot_index, amount, invoice_ref, send_date, status, of_which_recharged, cost_month, accounting_invoice_id, raw_cells, custom_formulas, cell_notes, field_notes"
    ),
    fetchPaged(
      supabase,
      "pulse_job_expenses",
      "id, client_id, client_name, job_id, row_offset, slot_index, amount, description, received_date, status, external_app_id, accounting_direct_cost_id, raw_cells, custom_formulas, cell_notes, field_notes"
    ),
  ]);

  const jobs = allJobs.filter((j) => targetClientIds.has(j.client_id));
  const jobById = new Map(jobs.map((j) => [j.id, j]));

  // Part A: True 31-Dec-50 / 55153 sentinels with no_end_date = false
  const sentinelRepairs = [];
  const excludedNonSentinel2050 = [];
  for (const j of jobs) {
    if (j.no_end_date) continue;
    const endStr = String(j.end_date || "");
    const r38 = j.raw_scalars?.["38"];
    const r6 = j.raw_scalars?.["6"];
    const looks2050 =
      /2050|-50$/i.test(endStr) ||
      (typeof r38 === "number" && r38 >= 54789 && r38 <= 55153) ||
      (typeof r6 === "number" && r6 >= 54789 && r6 <= 55153);
    if (!looks2050) continue;

    if (isNoEndDateSentinel(j.end_date) || isNoEndDateSentinel(r38) || isNoEndDateSentinel(r6)) {
      sentinelRepairs.push({
        id: j.id,
        client_id: j.client_id,
        client_name: j.client_name,
        tab_type: j.tab_type,
        sheet_row_num: j.sheet_row_num,
        customer_name: j.customer_name,
        job_name: j.job_name,
        end_date: j.end_date,
        r38,
      });
    } else {
      excludedNonSentinel2050.push({
        id: j.id,
        client_name: j.client_name,
        tab_type: j.tab_type,
        sheet_row_num: j.sheet_row_num,
        customer_name: j.customer_name,
        job_name: j.job_name,
        end_date: j.end_date,
        r38,
      });
    }
  }

  // Part B: Ghost £0 slot rows holding only stale notes
  const classifyGhostSlots = (rows, isInv) => {
    const autoTargets = [];
    const humanSkipped = [];
    for (const r of rows) {
      if (!targetClientIds.has(r.client_id)) continue;
      if (isInv ? r.accounting_invoice_id : r.accounting_direct_cost_id) continue;
      if (r.custom_formulas && Object.keys(r.custom_formulas).length > 0) continue;

      const amt = Number(r.amount) || 0;
      const isBlankSlot = isInv
        ? amt === 0 &&
          !String(r.invoice_ref || "").trim() &&
          !String(r.send_date || "").trim() &&
          !String(r.status || "").trim() &&
          !(Number(r.of_which_recharged) || 0) &&
          !String(r.cost_month || "").trim()
        : amt === 0 &&
          !String(r.description || "").trim() &&
          !String(r.received_date || "").trim() &&
          !String(r.status || "").trim() &&
          !String(r.external_app_id || "").trim();
      if (!isBlankSlot) continue;

      const noteTexts = [
        ...Object.values(r.cell_notes || {}),
        ...Object.values(r.field_notes || {}),
      ]
        .map((v) => String(v || "").trim())
        .filter(Boolean);
      if (noteTexts.length === 0) continue;

      const job = jobById.get(r.job_id);
      const isAutoOnly = noteTexts.every((t) => AUTOMATOR_NOTE_RE.test(t));
      const item = {
        id: r.id,
        client_id: r.client_id,
        client_name: r.client_name,
        job_id: r.job_id,
        tab_type: job?.tab_type || "",
        sheet_row_num: job?.sheet_row_num ?? null,
        row_offset: r.row_offset,
        slot_index: r.slot_index,
        noteSample: noteTexts[0].slice(0, 140),
        isAutoOnly,
      };
      if (isAutoOnly || INCLUDE_HUMAN_NOTES) autoTargets.push(item);
      else humanSkipped.push(item);
    }
    return { autoTargets, humanSkipped };
  };

  const ghostInv = classifyGhostSlots(allInvs, true);
  const ghostExp = classifyGhostSlots(allExps, false);

  let appliedSentinelUpdates = 0;
  let appliedGhostInvDeletes = 0;
  let appliedGhostExpDeletes = 0;
  let appliedLayoutDeletes = 0;

  if (APPLY) {
    for (let i = 0; i < sentinelRepairs.length; i += 100) {
      const batch = sentinelRepairs.slice(i, i + 100);
      const ids = batch.map((b) => b.id);
      const { error } = await supabase
        .from("pulse_jobs")
        .update({ no_end_date: true })
        .in("id", ids);
      if (error) throw new Error(`Failed updating no_end_date batch: ${error.message}`);
      appliedSentinelUpdates += ids.length;
    }

    const deleteGhostBatch = async (table, entityType, items) => {
      let deletedCount = 0;
      let layoutCount = 0;
      for (let i = 0; i < items.length; i += 100) {
        const ids = items.slice(i, i + 100).map((it) => it.id);
        const { error: delErr } = await supabase.from(table).delete().in("id", ids);
        if (delErr) throw new Error(`Failed deleting ${table} ghost batch: ${delErr.message}`);
        deletedCount += ids.length;

        const { data: lmDel, error: lmErr } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .delete()
          .eq("entity_type", entityType)
          .in("entity_id", ids)
          .select("id");
        if (lmErr) throw new Error(`Failed cleaning layout map (${entityType}): ${lmErr.message}`);
        layoutCount += Array.isArray(lmDel) ? lmDel.length : 0;
      }
      return { deletedCount, layoutCount };
    };

    const invRes = await deleteGhostBatch("pulse_job_invoices", "job_invoice", ghostInv.autoTargets);
    const expRes = await deleteGhostBatch("pulse_job_expenses", "job_expense", ghostExp.autoTargets);
    appliedGhostInvDeletes = invRes.deletedCount;
    appliedGhostExpDeletes = expRes.deletedCount;
    appliedLayoutDeletes = invRes.layoutCount + expRes.layoutCount;
  }

  const report = {
    mode: APPLY ? "APPLY" : "DRY_RUN",
    scannedClients: targetClients.length,
    includeArchived: INCLUDE_ARCHIVED,
    includeHumanNotes: INCLUDE_HUMAN_NOTES,
    noEndDateSentinels: {
      count: sentinelRepairs.length,
      byClient: summarizeByClient(sentinelRepairs),
      sample: sentinelRepairs.slice(0, 5),
      excludedNonSentinel2050Count: excludedNonSentinel2050.length,
      excludedNonSentinel2050: excludedNonSentinel2050,
    },
    ghostZeroNoteSlots: {
      invoices: {
        eligibleCount: ghostInv.autoTargets.length,
        byClient: summarizeByClient(ghostInv.autoTargets),
        skippedHumanCount: ghostInv.humanSkipped.length,
        skippedHumanByClient: summarizeByClient(ghostInv.humanSkipped),
        skippedHumanSamples: ghostInv.humanSkipped.slice(0, 5),
      },
      expenses: {
        eligibleCount: ghostExp.autoTargets.length,
        byClient: summarizeByClient(ghostExp.autoTargets),
        skippedHumanCount: ghostExp.humanSkipped.length,
        skippedHumanByClient: summarizeByClient(ghostExp.humanSkipped),
        skippedHumanSamples: ghostExp.humanSkipped.slice(0, 5),
      },
    },
    applied: APPLY
      ? {
          noEndDateUpdated: appliedSentinelUpdates,
          ghostInvoicesDeleted: appliedGhostInvDeletes,
          ghostExpensesDeleted: appliedGhostExpDeletes,
          layoutRowsDeleted: appliedLayoutDeletes,
        }
      : null,
  };

  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error("REPAIR SCRIPT ERROR:", err);
  process.exit(1);
});
