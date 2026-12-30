/**
 * ============================================================================
 * STAGE 1 BACKFILL — RECLASSIFY EMPLOYEE COMMISSIONS INTO OTHER EXPENSES
 * ============================================================================
 * Scans active clients that have `_isSystemCommissionRow` employees or
 * `employee` commission agreements, previews or applies Stage 1 P&L
 * reclassification (`_isEmployeeCommissionExpenseRow` in `pulse_outgoing_items`),
 * and flushes outbound Google Sheet Bridge sync for `sheet_bridge_mode = 'live'`
 * clients when `--apply` is specified.
 *
 * Security & Safety (`AGENTS.md` Rules 15, 16, 17):
 *   - Strictly READ-ONLY by default (`--dry-run`): zero DB or Google Sheet writes.
 *   - Requires explicit `--apply` flag to mutate live state.
 *
 * Usage:
 *   node --env-file=.env.local scripts/backfill-employee-commissions-other-expenses.mjs
 *   node --env-file=.env.local scripts/backfill-employee-commissions-other-expenses.mjs --client "ANRPR"
 *   node --env-file=.env.local scripts/backfill-employee-commissions-other-expenses.mjs --client "ANRPR" --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { invalidateTenantKeyInfoCache, loadTenantKeyInfo, computeDualFyCalendars, computeFyCalendar } from "../services/tenantKeyInfoService.js";
import { computeSalariesRollups } from "../services/calcEngine/salariesCalc.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { checkAndSyncClientSheetBridge, waitForPendingOutboundSheetBridge } from "../services/clientSheetBridgeService.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../services/portalDataService.js";
import { isEmployeeCommissionOutgoingRow } from "../utils/outgoingFyVisibilityHelpers.js";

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
  const opts = { apply: false, client: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a.startsWith("--client=")) opts.client = a.slice("--client=".length).trim();
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  console.log(`\nStage 1 Employee Commissions Backfill — mode: ${opts.apply ? "APPLY (LIVE WRITES)" : "DRY-RUN (READ-ONLY)"}\n`);

  const [{ data: clients, error: cliErr }, empRes, agrRes] = await Promise.all([
    supabase.from("clients").select("id, client_name, status, metadata, client_sheet_id, master_sheet_id").in("status", ["live", "active"]),
    fetchAllPagedRows(() => supabase.from("pulse_employees").select("id, client_id, client_name, employee_name, delivery_pct, student_loan_plan, pension_pct, monthly_ym_overrides, raw_scalars").order("id", { ascending: true })),
    fetchAllPagedRows(() => supabase.from("pulse_job_commissions").select("id, client_id, payee_type").order("id", { ascending: true })),
  ]);
  if (cliErr) throw new Error(`Failed loading clients: ${cliErr.message}`);
  if (empRes.error) throw new Error(`Failed loading employees: ${empRes.error.message}`);
  if (agrRes.error) throw new Error(`Failed loading commission agreements: ${agrRes.error.message}`);

  const clientIdsWithEmpComm = new Set();
  for (const e of empRes.data || []) {
    if (e?.raw_scalars?._isSystemCommissionRow && e.client_id) clientIdsWithEmpComm.add(e.client_id);
  }
  for (const a of agrRes.data || []) {
    if (a?.payee_type === "employee" && a.client_id) clientIdsWithEmpComm.add(a.client_id);
  }

  let targets = (clients || []).filter((c) => clientIdsWithEmpComm.has(c.id));
  if (opts.client) {
    const q = opts.client.toLowerCase();
    targets = targets.filter((c) => String(c.client_name || "").toLowerCase().includes(q));
  }

  if (targets.length === 0) {
    console.log("No active clients with employee commissions or _isSystemCommissionRow found.");
    return;
  }

  for (const c of targets) {
    const [{ data: emps, error: empsErr }, { data: outs, error: outsErr }, { data: nbMeta, error: nbMetaErr }] = await Promise.all([
      supabase.from("pulse_employees").select("*").eq("client_id", c.id),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_outgoing_items")
          .select("id, name, sheet_row_num, section, delivery_pct, monthly_ym_amounts, raw_scalars")
          .eq("client_id", c.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      supabase.from("pulse_nb_to_find").select("salaries_rollups").eq("client_id", c.id).maybeSingle(),
    ]);
    if (empsErr) throw new Error(`Failed loading employees for ${c.client_name}: ${empsErr.message}`);
    if (outsErr) throw new Error(`Failed loading outgoing items for ${c.client_name}: ${outsErr.message}`);
    if (nbMetaErr) throw new Error(`Failed loading salaries_rollups for ${c.client_name}: ${nbMetaErr.message}`);
    const tki = await loadTenantKeyInfo(c.id, { supabase }).catch(() => ({}));
    const fyCount = Math.max(3, Number(tki?.fy_count) || 3);
    const fyCal = tki?.fy_start_date
      ? computeDualFyCalendars({ ...tki, fy_count: fyCount })?.pulseFyCalendar ||
        computeFyCalendar(tki.fy_start_date, { fyCount })
      : null;

    let previewDelTotal = 0;
    let previewNonDelTotal = 0;
    const previewMonths = [];
    if (fyCal?.months?.length > 0) {
      const salMeta = nbMeta?.salaries_rollups || {};
      const useGpNo = String(tki?.use_gross_profit_method || "").trim().toLowerCase() === "no";
      const salRes = computeSalariesRollups({
        employees: emps || [],
        tenantKeyInfo: tki || {},
        fyCalendar: fyCal,
        eaActualsByYm: salMeta.eaActualsByYm || {},
        eaOpeningBalance: salMeta.eaOpeningBalance ?? null,
        salaryIncreaseRules: Array.isArray(salMeta.salaryIncreaseRules) ? salMeta.salaryIncreaseRules : [],
        statutoryRecoveryActualsByYm: salMeta.statutoryRecoveryActualsByYm || {},
      });
      for (const mr of salRes.monthlyRollups || []) {
        const dAmt = round2(useGpNo ? mr.empCommDeliveryGrossStaffCost : mr.empCommNetDeliveryStaffCost);
        const ndAmt = round2(useGpNo ? mr.empCommNonDeliveryGrossStaffCost : mr.empCommNetNonDeliveryStaffCost);
        if (Math.abs(dAmt) >= 0.005 || Math.abs(ndAmt) >= 0.005) {
          previewMonths.push({ ym: mr.ym, delivery: dAmt, nonDelivery: ndAmt });
          previewDelTotal = round2(previewDelTotal + dAmt);
          previewNonDelTotal = round2(previewNonDelTotal + ndAmt);
        }
      }
    }

    const existingEmpExpRows = (outs || []).filter((o) => isEmployeeCommissionOutgoingRow(o));
    const bridgeMode = String(tki?.sheet_bridge_mode || "live").trim().toLowerCase();
    console.log(
      `• ${c.client_name} (${c.id}) | bridge=${bridgeMode} | existingEmpExpRows=${existingEmpExpRows.length} | reclassifiedDelivery=£${previewDelTotal.toFixed(2)} | reclassifiedNonDel=£${previewNonDelTotal.toFixed(2)}`
    );
    if (previewMonths.length > 0) {
      console.log("  Months:", previewMonths.map((m) => `${m.ym}: del=£${m.delivery}, nonDel=£${m.nonDelivery}`).join("; "));
    }

    if (opts.apply) {
      invalidateTenantKeyInfoCache(c.id);
      invalidateTenantKeyInfoCache(c.client_name);
      clearPortalFeatureFlagsMemoryCache(c.id);
      await recalculateClientPureRelational({
        clientId: c.id,
        clientName: c.client_name,
        persist: true,
        dirtyDomains: ["salaries", "outgoings", "cash"],
      });
      await invalidatePmaClientCache(c.client_sheet_id, c.master_sheet_id).catch(() => {});
      if (bridgeMode === "live" && c.client_sheet_id) {
        const bridgeRes = await checkAndSyncClientSheetBridge(c.client_name, {
          direction: "both",
          force: true,
          dirtyTabsHint: ["Outgoings", "OutgNotes", "Cash", "Performance", "Dashboard", "GPbyPL", "VAT"],
        });
        await waitForPendingOutboundSheetBridge(c.client_name);
        if (bridgeRes?.inboundChanged) {
          await recalculateClientPureRelational({
            clientId: c.id,
            clientName: c.client_name,
            persist: true,
            dirtyDomains: ["salaries", "outgoings", "cash"],
          });
          await checkAndSyncClientSheetBridge(c.client_name, {
            direction: "outbound",
            force: true,
            dirtyTabsHint: ["Outgoings", "OutgNotes", "Cash", "Performance", "Dashboard", "GPbyPL", "VAT"],
          });
          await waitForPendingOutboundSheetBridge(c.client_name);
        }
      }
      console.log(`  -> Applied recalculation${bridgeMode === "live" ? " & Google Sheet Bridge sync" : ""}.`);
    }
  }
}

main()
  .catch((err) => {
    console.error("backfill-employee-commissions-other-expenses fatal:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      const { redisClient } = await import("../services/redisClient.js");
      if (redisClient?.isOpen && typeof redisClient.quit === "function") {
        await redisClient.quit().catch(() => {});
      }
    } catch {}
    process.exit(process.exitCode || 0);
  });
