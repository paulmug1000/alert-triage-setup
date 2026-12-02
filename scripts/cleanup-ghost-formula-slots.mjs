/**
 * ============================================================================
 * CLEANUP GHOST FORMULA SLOTS & DUPLICATE =AG/=AH CLONES
 * ============================================================================
 * Scans active live clients for:
 *   1. Empty £0 child-row ghost slots carrying only a blank-evaluating
 *      formula (e.g. `AP46 = "=AG46"`).
 *   2. Duplicate blank-ref `=AG{row}` / `=AH{row}` placeholder clones on the
 *      same job created by child-to-parent formula rebinding during repacks.
 *
 * Defaults to `--dry-run` (zero writes). Pass `--apply` to persist cleanup,
 * clear the stray Google Sheet cells, recompute blueprints, refresh bridge
 * baselines, and invalidate PMA caches.
 * Optional `--client="<Client Name>"` to scope to a matching tenant.
 *
 * Usage:
 *   cd c:\Code\pulse-ecosystem\pulse-management-system
 *   node --env-file=.env.local scripts/cleanup-ghost-formula-slots.mjs
 *   node --env-file=.env.local scripts/cleanup-ghost-formula-slots.mjs --apply --client=Incredibble
 * ============================================================================
 */

import { getSupabaseAdmin } from "../services/supabaseClient.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId } from "../services/masterEngineService.js";
import { commitDirectRelationalProjectionToEngine_ } from "../services/masterEngineRecomputeService.js";
import { isEmptyGhostFormulaSlot_ } from "../services/phase8BridgeLayoutService.js";
import { checkAndSyncClientSheetBridge } from "../services/clientSheetBridgeService.js";
import { getSheetsClient, getPrimaryRawGoogleClients } from "../services/sheetsClient.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const clientFlag = args.find((a) => a.startsWith("--client="));
const CLIENT_FILTER = clientFlag ? clientFlag.slice("--client=".length).trim().toLowerCase() : "";

async function fetchPaged(sb, table, columns, clientId) {
  const PAGE_SIZE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await sb
      .from(table)
      .select(columns)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  return rows;
}

function getSlotA1Range(tabName, row1, slotIndex, kind) {
  const isConf = tabName === "Confirmed";
  if (kind === "invoice") {
    if (slotIndex === 0) return `${tabName}!AP${row1}:${isConf ? "AV" : "AT"}${row1}`;
    if (slotIndex === 1) return `${tabName}!AW${row1}:${isConf ? "BC" : "BA"}${row1}`;
    if (slotIndex === 2) return `${tabName}!BD${row1}:${isConf ? "BJ" : "BH"}${row1}`;
  } else {
    if (slotIndex === 0) return `${tabName}!BX${row1}:CD${row1}`;
    if (slotIndex === 1) return `${tabName}!CE${row1}:CK${row1}`;
    if (slotIndex === 2) return `${tabName}!CL${row1}:CR${row1}`;
  }
  return null;
}

function getSlotWidth(tabName, kind) {
  if (kind === "invoice") return tabName === "Confirmed" ? 7 : 5;
  return 7;
}

async function main() {
  console.log(`Mode: ${APPLY ? "APPLY (will mutate DB & Google Sheets)" : "DRY-RUN (read-only)"}`);
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const { data: clients, error: cErr } = await sb
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (cErr) throw new Error(`clients query failed: ${cErr.message}`);

  const targets = (clients || []).filter((c) => {
    const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    if (effStatus !== "live") return false;
    if (!CLIENT_FILTER) return true;
    return String(c.client_name || "").toLowerCase().includes(CLIENT_FILTER);
  });

  await getSheetsClient();
  const { rawSheets } = getPrimaryRawGoogleClients();

  let totalFindings = 0;

  for (const client of targets) {
    const cName = client.client_name;
    const [jobs, invs, exps, periods, layoutRows] = await Promise.all([
      fetchPaged(sb, "pulse_jobs", "*", client.id),
      fetchPaged(sb, "pulse_job_invoices", "*", client.id),
      fetchPaged(sb, "pulse_job_expenses", "*", client.id),
      fetchPaged(sb, "pulse_retainer_periods", "id, job_id, period_index", client.id).catch(() => []),
      fetchPaged(sb, "pulse_sheet_bridge_layout_map", "*", client.id).catch(() => []),
    ]);

    const jobById = new Map(jobs.map((j) => [j.id, j]));
    const layoutByEntity = new Map(layoutRows.map((l) => [`${l.entity_type}:${l.entity_id}`, l]));

    const invsToDelete = new Map(); // id -> { item, reason }
    const expsToDelete = new Map();

    // 1. Empty £0 child-row ghost formula slots
    for (const inv of invs) {
      if (isEmptyGhostFormulaSlot_(inv, "invoice")) {
        invsToDelete.set(inv.id, { item: inv, reason: "empty_ghost_formula_slot" });
      }
    }
    for (const exp of exps) {
      if (isEmptyGhostFormulaSlot_(exp, "expense")) {
        expsToDelete.set(exp.id, { item: exp, reason: "empty_ghost_formula_slot" });
      }
    }

    // 2. Duplicate blank-ref =AG{row} / =AH{row} placeholder clones on the same job
    const invsByJob = new Map();
    for (const inv of invs) {
      if (invsToDelete.has(inv.id)) continue;
      if (!invsByJob.has(inv.job_id)) invsByJob.set(inv.job_id, []);
      invsByJob.get(inv.job_id).push(inv);
    }
    for (const list of invsByJob.values()) {
      const byFormula = new Map();
      for (const inv of list) {
        const f = String(inv?.custom_formulas?.["0"] || "").trim().toUpperCase();
        if (!/^=\$?AG\$?\d+$/.test(f)) continue;
        if (!byFormula.has(f)) byFormula.set(f, []);
        byFormula.get(f).push(inv);
      }
      for (const [f, group] of byFormula.entries()) {
        if (group.length < 2) continue;
        const sorted = [...group].sort((a, b) => {
          const aReal = !a.is_placeholder && String(a.invoice_ref || "").trim() ? 0 : 1;
          const bReal = !b.is_placeholder && String(b.invoice_ref || "").trim() ? 0 : 1;
          if (aReal !== bReal) return aReal - bReal;
          if ((Number(a.row_offset) || 0) !== (Number(b.row_offset) || 0)) {
            return (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0);
          }
          if ((Number(a.slot_index) || 0) !== (Number(b.slot_index) || 0)) {
            return (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0);
          }
          return String(a.created_at || "").localeCompare(String(b.created_at || ""));
        });
        for (let i = 1; i < sorted.length; i++) {
          const cand = sorted[i];
          if (cand.is_placeholder && !String(cand.invoice_ref || "").trim()) {
            invsToDelete.set(cand.id, { item: cand, reason: `duplicate_clone_${f}` });
          }
        }
      }
    }

    const expsByJob = new Map();
    for (const exp of exps) {
      if (expsToDelete.has(exp.id)) continue;
      if (!expsByJob.has(exp.job_id)) expsByJob.set(exp.job_id, []);
      expsByJob.get(exp.job_id).push(exp);
    }
    for (const list of expsByJob.values()) {
      const byFormula = new Map();
      for (const exp of list) {
        const f = String(exp?.custom_formulas?.["1"] || "").trim().toUpperCase();
        if (!/^=\$?AH\$?\d+$/.test(f)) continue;
        if (!byFormula.has(f)) byFormula.set(f, []);
        byFormula.get(f).push(exp);
      }
      for (const [f, group] of byFormula.entries()) {
        if (group.length < 2) continue;
        const sorted = [...group].sort((a, b) => {
          const aReal = !a.is_placeholder && String(a.external_app_id || "").trim() ? 0 : 1;
          const bReal = !b.is_placeholder && String(b.external_app_id || "").trim() ? 0 : 1;
          if (aReal !== bReal) return aReal - bReal;
          if ((Number(a.row_offset) || 0) !== (Number(b.row_offset) || 0)) {
            return (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0);
          }
          if ((Number(a.slot_index) || 0) !== (Number(b.slot_index) || 0)) {
            return (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0);
          }
          return String(a.created_at || "").localeCompare(String(b.created_at || ""));
        });
        for (let i = 1; i < sorted.length; i++) {
          const cand = sorted[i];
          if (
            cand.is_placeholder &&
            !String(cand.external_app_id || "").trim() &&
            !String(cand.description || "").trim()
          ) {
            expsToDelete.set(cand.id, { item: cand, reason: `duplicate_clone_${f}` });
          }
        }
      }
    }

    if (invsToDelete.size === 0 && expsToDelete.size === 0) continue;
    totalFindings += invsToDelete.size + expsToDelete.size;

    console.log(`\n=== ${cName} (${client.id}) ===`);
    const affectedJobIds = new Set();
    const affectedTabs = new Set();
    const sheetSlotCandidates = [];

    for (const [id, { item, reason }] of invsToDelete.entries()) {
      const j = jobById.get(item.job_id);
      const tabName = j?.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
      const row1 = (Number(j?.sheet_row_num) || 0) + (Number(item.row_offset) || 0);
      affectedJobIds.add(item.job_id);
      affectedTabs.add(tabName);
      console.log(
        `  [INV ${reason}] id=${id} job=${j?.customer_name || "?"} - ${j?.job_name || "?"} ` +
        `(${tabName} row=${j?.sheet_row_num}+${item.row_offset}=${row1}, slot=${item.slot_index + 1}) ` +
        `amt=${item.amount} cf=${JSON.stringify(item.custom_formulas)}`
      );
      if (row1 >= 2 && item.slot_index >= 0 && item.slot_index <= 2) {
        sheetSlotCandidates.push({ tabName, row1, slotIndex: item.slot_index, kind: "invoice" });
      }
    }
    for (const [id, { item, reason }] of expsToDelete.entries()) {
      const j = jobById.get(item.job_id);
      const tabName = j?.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
      const row1 = (Number(j?.sheet_row_num) || 0) + (Number(item.row_offset) || 0);
      affectedJobIds.add(item.job_id);
      affectedTabs.add(tabName);
      console.log(
        `  [EXP ${reason}] id=${id} job=${j?.customer_name || "?"} - ${j?.job_name || "?"} ` +
        `(${tabName} row=${j?.sheet_row_num}+${item.row_offset}=${row1}, slot=${item.slot_index + 1}) ` +
        `amt=${item.amount} cf=${JSON.stringify(item.custom_formulas)}`
      );
      if (row1 >= 2 && item.slot_index >= 0 && item.slot_index <= 2) {
        sheetSlotCandidates.push({ tabName, row1, slotIndex: item.slot_index, kind: "expense" });
      }
    }

    const ctx = await resolveSupabaseSheetContext({ clientName: cName });
    const hasLiveSheet = Boolean(
      rawSheets &&
      ctx?.clientSheetId &&
      !isVirtualSupabaseSheetId(ctx.clientSheetId)
    );

    const sheetClears = [];
    if (hasLiveSheet && sheetSlotCandidates.length > 0) {
      const uniqueRanges = new Map();
      for (const sc of sheetSlotCandidates) {
        const range = getSlotA1Range(sc.tabName, sc.row1, sc.slotIndex, sc.kind);
        if (range && !uniqueRanges.has(range)) {
          uniqueRanges.set(range, getSlotWidth(sc.tabName, sc.kind));
        }
      }
      const rangeList = [...uniqueRanges.keys()];
      const [fBatch, vBatch] = await Promise.all([
        rawSheets.spreadsheets.values.batchGet({
          spreadsheetId: ctx.clientSheetId,
          ranges: rangeList,
          valueRenderOption: "FORMULA",
        }),
        rawSheets.spreadsheets.values.batchGet({
          spreadsheetId: ctx.clientSheetId,
          ranges: rangeList,
          valueRenderOption: "UNFORMATTED_VALUE",
        }),
      ]);
      const fRanges = fBatch?.data?.valueRanges || [];
      const vRanges = vBatch?.data?.valueRanges || [];
      rangeList.forEach((range, idx) => {
        const fRow = fRanges[idx]?.values?.[0] || [];
        const vRow = vRanges[idx]?.values?.[0] || [];
        const hasFormulaOrVal =
          fRow.some((x) => x !== undefined && x !== null && String(x).trim() !== "") ||
          vRow.some((x) => x !== undefined && x !== null && String(x).trim() !== "");
        console.log(`  [SHEET] ${range}: form=${JSON.stringify(fRow)} val=${JSON.stringify(vRow)}`);
        if (hasFormulaOrVal) {
          sheetClears.push({
            range,
            values: [new Array(uniqueRanges.get(range)).fill("")],
          });
        }
      });
    }

    if (!APPLY) {
      console.log(`  [DRY-RUN] Would delete ${invsToDelete.size} invoice(s), ${expsToDelete.size} expense(s), clear ${sheetClears.length} Sheet range(s).`);
      continue;
    }

    // --- APPLY ---
    const delInvIds = [...invsToDelete.keys()];
    const delExpIds = [...expsToDelete.keys()];

    if (delInvIds.length > 0) {
      const { error } = await sb
        .from("pulse_job_invoices")
        .delete()
        .in("id", delInvIds)
        .eq("client_id", client.id);
      if (error) throw new Error(`Failed deleting pulse_job_invoices for ${cName}: ${error.message}`);
    }
    if (delExpIds.length > 0) {
      const { error } = await sb
        .from("pulse_job_expenses")
        .delete()
        .in("id", delExpIds)
        .eq("client_id", client.id);
      if (error) throw new Error(`Failed deleting pulse_job_expenses for ${cName}: ${error.message}`);
    }

    const delEntityIds = [...delInvIds, ...delExpIds];
    if (delEntityIds.length > 0) {
      const { error } = await sb
        .from("pulse_sheet_bridge_layout_map")
        .delete()
        .in("entity_id", delEntityIds)
        .eq("client_id", client.id);
      if (error) throw new Error(`Failed deleting bridge layout entries for ${cName}: ${error.message}`);
    }

    // Recompute true sheet_child_row_count for each affected job
    for (const jobId of affectedJobIds) {
      const job = jobById.get(jobId);
      if (!job) continue;
      const remInvs = invs.filter((i) => i.job_id === jobId && !invsToDelete.has(i.id));
      const remExps = exps.filter((e) => e.job_id === jobId && !expsToDelete.has(e.id));
      const remPeriods = periods.filter((p) => p.job_id === jobId);
      const trueChildCount = Math.max(
        0,
        ...remInvs.map((i) => Number(i.row_offset) || 0),
        ...remExps.map((e) => Number(e.row_offset) || 0),
        ...remPeriods.map((p) => (Number(p.period_index) || 0) + 1)
      );
      if (Number(job.sheet_child_row_count || 0) !== trueChildCount) {
        const { error: jErr } = await sb
          .from("pulse_jobs")
          .update({ sheet_child_row_count: trueChildCount })
          .eq("id", jobId)
          .eq("client_id", client.id);
        if (jErr) throw new Error(`Failed updating job ${jobId} child_row_count: ${jErr.message}`);
      }
      const tabName = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
      const jobLayout = layoutByEntity.get(`job:${jobId}`);
      if (jobLayout?.id) {
        const { error: lmErr } = await sb
          .from("pulse_sheet_bridge_layout_map")
          .update({ child_row_count: trueChildCount, needs_repack: false })
          .eq("id", jobLayout.id)
          .eq("client_id", client.id);
        if (lmErr) throw new Error(`Failed updating layout map for job ${jobId}: ${lmErr.message}`);
      } else {
        await sb
          .from("pulse_sheet_bridge_layout_map")
          .update({ needs_repack: false })
          .eq("client_id", client.id)
          .eq("tab_name", tabName)
          .eq("entity_id", jobId);
      }
    }

    if (hasLiveSheet && sheetClears.length > 0 && String(ctx.sheetBridgeMode || "").toLowerCase() === "live") {
      await rawSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: ctx.clientSheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: sheetClears,
        },
      });
      console.log(`  [APPLIED] Cleared ${sheetClears.length} Google Sheet range(s).`);
    }

    const tabList = [...affectedTabs];
    await commitDirectRelationalProjectionToEngine_(ctx, tabList);
    console.log(`  [APPLIED] Recomputed relational blueprint & projections for ${tabList.join(", ")}.`);

    if (hasLiveSheet && String(ctx.sheetBridgeMode || "").toLowerCase() === "live") {
      const bridgeRes = await checkAndSyncClientSheetBridge(cName, { direction: "both", force: true });
      console.log(
        `  [APPLIED] Bridge sync complete: inbound=${bridgeRes?.inboundCount || 0}, outbound=${bridgeRes?.outboundCount || 0}, driveVersion=${bridgeRes?.driveVersion || "?"}`
      );
    }

    await invalidatePmaClientCache(
      ctx.clientSheetId,
      ctx.masterSheetId,
      ["jobs", "invoices", "retainers", "cash"]
    ).catch(() => { });
    console.log(`  [APPLIED] Invalidated PMA cache for ${cName}.`);
  }

  console.log(`\nDone. Total targeted slot records across ${targets.length} client(s): ${totalFindings}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
  });
