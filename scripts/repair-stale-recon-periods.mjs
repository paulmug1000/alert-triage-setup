/**
 * ============================================================================
 * REPAIR STALE RELATIONAL RECON PERIODS (`bank_recon_periods`)
 * ============================================================================
 * Reconstructs existing `YYMM` Recon periods (default `--month=2611`), fixes
 * stale `A1` serial dates from Template cloning, recomputes `U3:X17` cash
 * actuals from `bank_recon_items`, and hydrates live `U20:X65` comparisons +
 * `Z5:AR104` / `AT5:BL44` / `AT49:BK88` breakdowns from live relational `Cash`,
 * `Salaries`, `Confirmed`, and `OutgNotes` tables.
 *
 * Preserves ALL `bank_recon_items`, `actuals_summary`, `pl_adds_json`,
 * `is_complete`, `raw_da1`, `raw_cr2`, and `notes_grid`.
 *
 * Defaults to `--dry-run`. Pass `--apply` to persist changes.
 *
 * Usage:
 *   node scripts/repair-stale-recon-periods.mjs --month=2611
 *   node scripts/repair-stale-recon-periods.mjs --month=2611 --apply
 *   node scripts/repair-stale-recon-periods.mjs --all-stale --client="Eleven"
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

for (const envFile of [".env.local", ".env"]) {
  const full = path.resolve(process.cwd(), envFile);
  if (fs.existsSync(full)) {
    for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
      }
    }
  }
}

const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
const {
  resolveSupabaseSheetContext,
  recomputeReconTabFormulasSync_,
  invalidateMasterEngineCache,
  bumpCrossInstanceTabRevision_,
} = await import("../services/masterEngineService.js");
const {
  parseReconPeriodTab,
  projectReconPeriodToGrid,
  invalidateClientRelationalReconCache,
} = await import("../services/relationalReconService.js");
const {
  parseReconMonthKeyToDateRange,
  hydrateLiveReconPeriodGridForClient,
} = await import("../services/relationalReconLiveService.js");
const { invalidatePmaClientCache } = await import("../services/cacheService.js");
const { isActiveClientRow } = await import("../utils/helpers.js");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const ALL_STALE = args.includes("--all-stale");
const monthFlag = args.find((a) => a.startsWith("--month="));
const TARGET_MONTH = monthFlag ? monthFlag.slice("--month=".length).trim() : "2611";
const clientFlag = args.find((a) => a.startsWith("--client="));
const CLIENT_FILTER = clientFlag ? clientFlag.slice("--client=".length).trim().toLowerCase() : "";

async function fetchPaginatedPeriods_(supabase, clientId) {
  const rows = [];
  for (let from = 0; ; from += 200) {
    let q = supabase
      .from("bank_recon_periods")
      .select(
        "id, client_id, client_name, month_key, iso_month, accounting_platform, is_complete, actuals_summary, comparisons_json, breakdowns_json, pl_adds_json, row_count, col_count, raw_da1, raw_cr2, period_frame, notes_grid, updated_at"
      )
      .eq("client_id", clientId)
      .order("month_key", { ascending: true })
      .range(from, from + 199);
    if (!ALL_STALE) {
      q = q.eq("month_key", TARGET_MONTH);
    }
    const { data, error } = await q;
    if (error) throw new Error(`bank_recon_periods read failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 200) break;
  }
  return rows;
}

async function fetchPaginatedPeriodItems_(supabase, clientId, monthKey) {
  const rows = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await supabase
      .from("bank_recon_items")
      .select(
        "id, client_id, client_name, month_key, item_type, row_index, is_reconciled, txn_date, account_name, payee, particulars, reference, out_amount, in_amount, net_amount, vat_amount, category, vat_applies, is_new, is_excluded, matched_cell_coord, is_resolved, metadata, raw_row, raw_cp"
      )
      .eq("client_id", clientId)
      .eq("month_key", monthKey)
      .order("row_index", { ascending: true })
      .range(from, from + 499);
    if (error) throw new Error(`bank_recon_items read failed: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 500) break;
  }
  return rows;
}

function summarizeComparisons_(comparisonsJson = []) {
  const findVal = (needle) => {
    const row = (comparisonsJson || []).find((r) => {
      const a = String(r?.cells?.[0] || "").toLowerCase();
      const b = String(r?.cells?.[1] || "").toLowerCase();
      return a.includes(needle) || b.includes(needle);
    });
    return row?.cells?.[2] ?? "";
  };
  return {
    salTotal: findVal("salaries total"),
    payroll: findVal("payroll"),
    paye: findVal("paye"),
    pension: findVal("pension"),
  };
}

function summarizeBreakdownSide_(rows = []) {
  const clean = (rows || [])
    .slice(1)
    .filter((r) => {
      const c9 = String(r?.cells?.[9] || "").trim();
      const c11 = String(r?.cells?.[11] || "").trim();
      const amt = Number(r?.cells?.[13]);
      return (c9 || c11) && !c9.startsWith("#") && !c11.startsWith("#") && Number.isFinite(amt);
    });
  const sum = Math.round(clean.reduce((acc, r) => acc + (Number(r?.cells?.[13]) || 0), 0) * 100) / 100;
  return { count: clean.length, sum };
}

function fmtVal_(v) {
  if (typeof v === "number" && Number.isFinite(v)) return `£${v.toFixed(2)}`;
  return String(v || "—");
}

async function main() {
  if (!ALL_STALE && !/^\d{4}$/.test(TARGET_MONTH)) {
    throw new Error(`Invalid --month="${TARGET_MONTH}". Expected 4-digit YYMM like 2611.`);
  }
  console.log(
    `Mode: ${APPLY ? "APPLY (will update bank_recon_periods)" : "DRY-RUN (read-only)"} | Target: ${
      ALL_STALE ? "ALL STALE YYMM PERIODS" : TARGET_MONTH
    }`
  );

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client not configured.");

  const { data: clients, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, recon_mode, recon_read_mode, client_sheet_id, master_sheet_id, recon_sheet_id")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targetClients = (clients || []).filter((c) => {
    if (!isActiveClientRow(c) && !CLIENT_FILTER) return false;
    if (CLIENT_FILTER && String(c.client_name || "").trim().toLowerCase() !== CLIENT_FILTER) return false;
    return true;
  });

  let scanned = 0;
  let needsRepair = 0;
  let updated = 0;

  for (const cl of targetClients) {
    const periods = await fetchPaginatedPeriods_(supabase, cl.id);
    if (periods.length === 0) continue;

    const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name }).catch(() => null);
    if (!ctx?.clientId) continue;

    for (const periodRow of periods) {
      const mKey = String(periodRow.month_key || "").trim();
      const rangeInfo = parseReconMonthKeyToDateRange(mKey);
      if (!rangeInfo) continue;

      scanned++;
      const curA1 = periodRow.period_frame?.headerRows?.[0]?.[0];
      const oldCompStr = JSON.stringify(periodRow.comparisons_json || []);
      const oldBdStr = JSON.stringify(periodRow.breakdowns_json || {});

      if (ALL_STALE) {
        const a1Matches = Number(curA1) === rangeInfo.startSerial;
        const hasNa = oldCompStr.includes("#N/A") || oldBdStr.includes("#N/A");
        if (a1Matches && !hasNa) continue;
      }

      const items = await fetchPaginatedPeriodItems_(supabase, cl.id, mKey);
      const grid = projectReconPeriodToGrid(periodRow, items);
      recomputeReconTabFormulasSync_(grid);
      await hydrateLiveReconPeriodGridForClient(ctx, mKey, grid);

      const reparsed = parseReconPeriodTab({
        clientId: cl.id,
        clientName: cl.client_name,
        monthKey: mKey,
        grid,
        notesGrid: periodRow.notes_grid || {},
      });

      const newCompStr = JSON.stringify(reparsed.periodRow.comparisons_json || []);
      const newBdStr = JSON.stringify(reparsed.periodRow.breakdowns_json || {});
      const a1Changed = Number(curA1) !== rangeInfo.startSerial;
      const changed = a1Changed || oldCompStr !== newCompStr || oldBdStr !== newBdStr;

      if (!changed) {
        console.log(`[OK]   ${cl.client_name} (${mKey}): A1=${curA1} already up to date.`);
        continue;
      }

      needsRepair++;
      const oldSal = summarizeComparisons_(periodRow.comparisons_json);
      const newSal = summarizeComparisons_(reparsed.periodRow.comparisons_json);
      const oldRev = summarizeBreakdownSide_(periodRow.breakdowns_json?.revenue);
      const newRev = summarizeBreakdownSide_(reparsed.periodRow.breakdowns_json?.revenue);
      const oldCon = summarizeBreakdownSide_(periodRow.breakdowns_json?.contractors);
      const newCon = summarizeBreakdownSide_(reparsed.periodRow.breakdowns_json?.contractors);

      console.log(`\n[DIFF] ${cl.client_name} (${mKey}):`);
      console.log(`  A1 serial:   ${curA1} -> ${rangeInfo.startSerial} (${rangeInfo.ym})`);
      console.log(
        `  Salaries:    ${fmtVal_(oldSal.salTotal)} [Pay=${fmtVal_(oldSal.payroll)}, PAYE=${fmtVal_(oldSal.paye)}, Pen=${fmtVal_(oldSal.pension)}] -> ${fmtVal_(newSal.salTotal)} [Pay=${fmtVal_(newSal.payroll)}, PAYE=${fmtVal_(newSal.paye)}, Pen=${fmtVal_(newSal.pension)}]`
      );
      console.log(`  Revenue BD:  ${oldRev.count} (£${oldRev.sum}) -> ${newRev.count} (£${newRev.sum})`);
      console.log(`  Contract BD: ${oldCon.count} (£${oldCon.sum}) -> ${newCon.count} (£${newCon.sum})`);

      if (APPLY) {
        const nowIso = new Date().toISOString();
        const { error: updErr } = await supabase
          .from("bank_recon_periods")
          .update({
            period_frame: reparsed.periodRow.period_frame,
            comparisons_json: reparsed.periodRow.comparisons_json,
            breakdowns_json: reparsed.periodRow.breakdowns_json,
            row_count: reparsed.periodRow.row_count,
            col_count: reparsed.periodRow.col_count,
            updated_at: nowIso,
          })
          .eq("id", periodRow.id);
        if (updErr) {
          throw new Error(`Failed updating ${cl.client_name}/${mKey}: ${updErr.message}`);
        }
        invalidateClientRelationalReconCache(cl.client_name);
        invalidateMasterEngineCache(cl.client_name, "recon", [mKey]);
        await bumpCrossInstanceTabRevision_(cl.client_name, "recon", mKey).catch(() => null);
        await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id, ["cash", "views"]).catch(() => {});
        updated++;
      }
    }
  }

  console.log(`\nSummary: scanned=${scanned}, needsRepair=${needsRepair}, updated=${updated}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("FATAL:", err);
    process.exit(1);
  });
