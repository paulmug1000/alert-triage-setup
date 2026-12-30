/**
 * ============================================================================
 * PULSE PHASE 1 (0073) — FLEET BACKFILL CLI (AP TIMING & LINE ALLOCATIONS)
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly to persist metadata & split-bill allocation rows.
 *
 * Non-destructive metadata-only rules (0.00 financial/cashflow/bridge drift):
 *   - NEVER modifies `amount`, `days_to_pay`, `received_date`, `payment_date`,
 *     `raw_cells`, or `raw_block`.
 *   - Backfills `terms_due_date`, `terms_days_to_pay`, `payment_date_source`,
 *     and `accounting_line_ids` on `pulse_job_expenses` and
 *     `pulse_contractor_entries` when linked to `accounting_direct_costs` and
 *     currently blank.
 *   - Backfills `pulse_direct_cost_allocations` legs for existing multi-target
 *     split supplier bills (`>= 2` real placements sharing one canonical
 *     `accounting_direct_costs.id`) that have `0` existing allocation rows.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/backfill-phase1-ap-timing-and-allocations.mjs --dry-run
 *   node scripts/backfill-phase1-ap-timing-and-allocations.mjs --apply
 *   node scripts/backfill-phase1-ap-timing-and-allocations.mjs --apply --client "Rascal Ventures"
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { checkApPhase1SchemaStatus } from "../services/apTimingAndAllocationsSchemaStatus.js";
import {
  addDaysYmd,
  diffDaysYmd,
  normalizePaymentDateYmd,
} from "../utils/expensePaymentDateEngine.js";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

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
  let apply = false;
  let client = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") apply = true;
    else if (a === "--dry-run") apply = false;
    else if (a === "--client" && argv[i + 1]) client = String(argv[++i]).trim();
  }
  return { apply, dryRun: !apply, client };
}

function isPlaceholderAppId(rawId) {
  const id = String(rawId || "").trim().toUpperCase();
  if (!id) return true;
  return (
    id.startsWith("PLACE-") ||
    id.startsWith("MANUAL-") ||
    id.startsWith("UNRECON-")
  );
}

function isSettledStatus(status) {
  const s = String(status || "").trim().toLowerCase();
  return s === "paid" || (s.includes("part-paid") && s.includes("paid") && !s.includes("balance"));
}

function parseMoney(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const cleaned = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function extractBillLines(adc) {
  const bd = adc?.bill_details && typeof adc.bill_details === "object" ? adc.bill_details : {};
  const raw = Array.isArray(bd.billLines) ? bd.billLines : [];
  const isQb =
    String(bd.provider || "").toLowerCase() === "quickbooks" ||
    /^\d+$/.test(String(adc?.external_id || "").trim());
  const rateRaw = Number(bd?.parentTotals?.currencyRate ?? adc?.currency_rate ?? 1);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
  return raw
    .map((li) => {
      const lineId = String(li?.lineId || li?.LineItemID || li?.Id || "").trim();
      const amountGbp = isQb
        ? ROUND2(parseMoney(li?.amount ?? li?.amountGbp) * rate)
        : ROUND2(parseMoney(li?.amountGbp ?? li?.amount));
      const taxAmountGbp = isQb
        ? ROUND2(parseMoney(li?.taxAmount ?? li?.taxAmountGbp) * rate)
        : ROUND2(parseMoney(li?.taxAmountGbp ?? li?.taxAmount));
      return { lineId, amountGbp, taxAmountGbp };
    })
    .filter((li) => Boolean(li.lineId));
}

function normalizeExistingLineIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = String(item || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Deterministically assigns disjoint bill line IDs across placements linked to
 * one `accounting_direct_costs` document:
 *   - Single-line bill with 1 placement -> `[lineId]`
 *   - Multi-line bill -> exact net GBP amount match (`±0.02`) greedily,
 *     consuming each `lineId` at most once.
 */
function assignLineIdsForGroup(placements, billLines) {
  const result = new Map();
  if (!Array.isArray(billLines) || billLines.length === 0) return result;
  if (billLines.length === 1 && placements.length === 1) {
    result.set(placements[0].key, [billLines[0].lineId]);
    return result;
  }
  const usedLineIds = new Set();
  for (const p of placements) {
    const existing = normalizeExistingLineIds(p.row.accounting_line_ids);
    for (const id of existing) usedLineIds.add(id);
  }
  const remainingLines = billLines.filter((l) => !usedLineIds.has(l.lineId));
  for (const p of placements) {
    const existing = normalizeExistingLineIds(p.row.accounting_line_ids);
    if (existing.length > 0) continue;
    const targetAmt = ROUND2(parseMoney(p.row.amount));
    if (Math.abs(targetAmt) < 0.005) continue;
    const exactIdx = remainingLines.findIndex(
      (l) => Math.abs(ROUND2(l.amountGbp) - targetAmt) <= 0.02
    );
    if (exactIdx >= 0) {
      const [picked] = remainingLines.splice(exactIdx, 1);
      result.set(p.key, [picked.lineId]);
    }
  }
  return result;
}

function resolveJobExpensePaymentDateSource(row, termsDueYmd, recYmd) {
  if (isSettledStatus(row.status)) return "actual";
  if (normalizePaymentDateYmd(row.override_payment_date)) return "override";
  if (termsDueYmd && recYmd) {
    const dtp = Number(row.days_to_pay);
    if (Number.isFinite(dtp) && dtp >= 0) {
      const effPayYmd = addDaysYmd(recYmd, Math.round(dtp));
      if (effPayYmd && diffDaysYmd(termsDueYmd, effPayYmd) >= 1) {
        return "rolled";
      }
    }
  }
  return "terms";
}

function resolveContractorPaymentDateSource(row, termsDueYmd) {
  if (isSettledStatus(row.status)) return "actual";
  if (normalizePaymentDateYmd(row.override_payment_date)) return "override";
  const payYmd = normalizePaymentDateYmd(row.payment_date);
  if (termsDueYmd && payYmd && diffDaysYmd(termsDueYmd, payYmd) >= 1) {
    return "rolled";
  }
  return "terms";
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const status = await checkApPhase1SchemaStatus({ supabase: sb, bypassCache: true });
  if (opts.apply && !status.schemaReady) {
    throw new Error(`Migration 0073 is not fully applied (${JSON.stringify(status)}). Refusing --apply.`);
  }

  const { data: allClients, error: cErr } = await sb
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (cErr) throw new Error(`Failed loading clients: ${cErr.message}`);

  let clients = (allClients || []).filter(
    (c) => !INACTIVE_STATUSES.has(String(c.status || "").trim().toLowerCase())
  );
  if (opts.client) {
    clients = clients.filter(
      (c) => String(c.client_name || "").trim().toLowerCase() === opts.client.toLowerCase()
    );
  }
  if (clients.length === 0) {
    throw new Error(opts.client ? `Active client not found: ${opts.client}` : "No active clients found.");
  }

  const activeIds = clients.map((c) => c.id);
  const [adcRes, jeRes, ceRes, allocRes, outgRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      sb
        .from("accounting_direct_costs")
        .select("id, client_id, client_name, external_id, txn_date, due_date, paid_date, net_amount, vat_amount, gross_amount, currency_rate, description, bill_details")
        .in("client_id", activeIds)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_job_expenses")
        .select("id, client_id, client_name, accounting_direct_cost_id, external_app_id, status, amount, vat_applicable, description, received_date, days_to_pay, terms_due_date, terms_days_to_pay, override_payment_date, payment_date_source, accounting_line_ids")
        .in("client_id", activeIds)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_contractor_entries")
        .select("id, client_id, client_name, outgoing_item_id, period_ym, external_app_id, status, amount, description, received_date, payment_date, terms_due_date, override_payment_date, payment_date_source, accounting_line_ids, is_placeholder")
        .in("client_id", activeIds)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_direct_cost_allocations")
        .select("id, client_id, accounting_direct_cost_id")
        .in("client_id", activeIds)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_outgoing_items")
        .select("id, client_id, vat_applicable")
        .in("client_id", activeIds)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  if (adcRes.error) throw new Error(`Failed loading accounting_direct_costs: ${adcRes.error.message}`);
  if (jeRes.error) throw new Error(`Failed loading pulse_job_expenses: ${jeRes.error.message}`);
  if (ceRes.error) throw new Error(`Failed loading pulse_contractor_entries: ${ceRes.error.message}`);
  if (allocRes.error) throw new Error(`Failed loading pulse_direct_cost_allocations: ${allocRes.error.message}`);

  const outgVatById = new Map((outgRes.data || []).map((o) => [o.id, String(o.vat_applicable || "Yes").trim() || "Yes"]));
  const existingAllocAdcIds = new Set((allocRes.data || []).map((a) => a.accounting_direct_cost_id).filter(Boolean));

  const modeLabel = opts.apply ? "APPLY" : "DRY-RUN (read-only)";
  console.log(`\nPhase 1 AP Timing & Line Allocations Backfill — ${modeLabel} (${clients.length} client(s))\n`);

  const summaryRows = [];
  let totalJeTiming = 0;
  let totalJeLines = 0;
  let totalCeTiming = 0;
  let totalCeLines = 0;
  let totalSplitBills = 0;
  let totalAllocRows = 0;

  for (const client of clients) {
    const cid = client.id;
    const cName = client.client_name;
    const cAdc = (adcRes.data || []).filter((r) => r.client_id === cid);
    const cJe = (jeRes.data || []).filter((r) => r.client_id === cid);
    const cCe = (ceRes.data || []).filter((r) => r.client_id === cid);

    const adcById = new Map();
    const adcByExtKey = new Map();
    for (const a of cAdc) {
      adcById.set(a.id, a);
      const extKey = String(a.external_id || "").trim().toLowerCase();
      if (extKey && !adcByExtKey.has(extKey)) adcByExtKey.set(extKey, a);
    }

    const placementsByAdcId = new Map();
    const pushPlacement = (adc, targetDomain, row) => {
      if (!placementsByAdcId.has(adc.id)) placementsByAdcId.set(adc.id, []);
      placementsByAdcId.get(adc.id).push({
        key: `${targetDomain}:${row.id}`,
        targetDomain,
        row,
      });
    };

    for (const r of cJe) {
      if (isPlaceholderAppId(r.external_app_id)) continue;
      const extKey = String(r.external_app_id || "").trim().toLowerCase();
      const adc = (r.accounting_direct_cost_id && adcById.get(r.accounting_direct_cost_id)) || adcByExtKey.get(extKey);
      if (adc) pushPlacement(adc, "job_expense", r);
    }
    for (const r of cCe) {
      if (r.is_placeholder || isPlaceholderAppId(r.external_app_id)) continue;
      const extKey = String(r.external_app_id || "").trim().toLowerCase();
      const adc = adcByExtKey.get(extKey);
      if (adc) pushPlacement(adc, "contractor_entry", r);
    }

    let jeTimingUpdates = 0;
    let jeLineUpdates = 0;
    let ceTimingUpdates = 0;
    let ceLineUpdates = 0;
    let splitBillsAllocated = 0;
    let allocationRowsInserted = 0;
    const allocInserts = [];

    for (const [adcId, placements] of placementsByAdcId.entries()) {
      const adc = adcById.get(adcId);
      if (!adc) continue;
      const termsDueYmd = normalizePaymentDateYmd(adc.due_date);
      const billLines = extractBillLines(adc);
      const assignedLineMap = assignLineIdsForGroup(placements, billLines);
      const adcNet = ROUND2(parseMoney(adc.net_amount));
      const adcVat = ROUND2(parseMoney(adc.vat_amount));
      const vatRatio = Math.abs(adcNet) > 0.005 ? adcVat / adcNet : 0;

      for (const p of placements) {
        const r = p.row;
        const patch = {};
        let timingChanged = false;
        let lineChanged = false;

        if (p.targetDomain === "job_expense") {
          const recYmd = normalizePaymentDateYmd(r.received_date || adc.txn_date);
          if (!String(r.terms_due_date || "").trim() && termsDueYmd) {
            patch.terms_due_date = termsDueYmd;
            timingChanged = true;
          }
          if ((r.terms_days_to_pay === null || r.terms_days_to_pay === undefined) && recYmd && termsDueYmd) {
            patch.terms_days_to_pay = Math.max(0, Math.round(diffDaysYmd(recYmd, termsDueYmd)));
            timingChanged = true;
          }
          if (!String(r.payment_date_source || "").trim()) {
            patch.payment_date_source = resolveJobExpensePaymentDateSource(r, termsDueYmd, recYmd);
            timingChanged = true;
          }
          const matchedLineIds = assignedLineMap.get(p.key);
          if (normalizeExistingLineIds(r.accounting_line_ids).length === 0 && matchedLineIds && matchedLineIds.length > 0) {
            patch.accounting_line_ids = matchedLineIds;
            lineChanged = true;
          }
          if (Object.keys(patch).length > 0) {
            if (timingChanged) jeTimingUpdates++;
            if (lineChanged) jeLineUpdates++;
            if (opts.apply) {
              const { error } = await sb
                .from("pulse_job_expenses")
                .update(patch)
                .eq("client_id", cid)
                .eq("id", r.id);
              if (error) throw new Error(`Failed updating job expense ${r.id} (${cName}): ${error.message}`);
            }
          }
        } else {
          if (!String(r.terms_due_date || "").trim() && termsDueYmd) {
            patch.terms_due_date = termsDueYmd;
            timingChanged = true;
          }
          if (!String(r.payment_date_source || "").trim()) {
            patch.payment_date_source = resolveContractorPaymentDateSource(r, termsDueYmd);
            timingChanged = true;
          }
          const matchedLineIds = assignedLineMap.get(p.key);
          if (normalizeExistingLineIds(r.accounting_line_ids).length === 0 && matchedLineIds && matchedLineIds.length > 0) {
            patch.accounting_line_ids = matchedLineIds;
            lineChanged = true;
          }
          if (Object.keys(patch).length > 0) {
            if (timingChanged) ceTimingUpdates++;
            if (lineChanged) ceLineUpdates++;
            if (opts.apply) {
              const { error } = await sb
                .from("pulse_contractor_entries")
                .update(patch)
                .eq("client_id", cid)
                .eq("id", r.id);
              if (error) throw new Error(`Failed updating contractor entry ${r.id} (${cName}): ${error.message}`);
            }
          }
        }
      }

      if (placements.length >= 2 && !existingAllocAdcIds.has(adcId)) {
        splitBillsAllocated++;
        for (const p of placements) {
          const r = p.row;
          const net = ROUND2(parseMoney(r.amount));
          const vatApp =
            p.targetDomain === "job_expense"
              ? (String(r.vat_applicable || "Yes").trim() || "Yes")
              : (outgVatById.get(r.outgoing_item_id) || "Yes");
          const hasVat = vatApp.toLowerCase() === "yes" && Math.abs(vatRatio) > 0.001;
          const vat = hasVat ? ROUND2(net * vatRatio) : 0;
          const gross = ROUND2(net + vat);
          const periodYm =
            p.targetDomain === "contractor_entry" && /^\d{4}-\d{2}$/.test(String(r.period_ym || ""))
              ? r.period_ym
              : (normalizePaymentDateYmd(r.received_date || adc.txn_date) || "").slice(0, 7);
          const lineIds =
            normalizeExistingLineIds(r.accounting_line_ids).length > 0
              ? normalizeExistingLineIds(r.accounting_line_ids)
              : (assignedLineMap.get(p.key) || []);
          allocInserts.push({
            client_id: cid,
            client_name: cName,
            accounting_direct_cost_id: adcId,
            external_app_id: String(adc.external_id || r.external_app_id || "").trim(),
            accounting_line_ids: lineIds,
            target_domain: p.targetDomain,
            job_expense_id: p.targetDomain === "job_expense" ? r.id : null,
            contractor_entry_id: p.targetDomain === "contractor_entry" ? r.id : null,
            outgoing_item_id: p.targetDomain === "contractor_entry" ? (r.outgoing_item_id || null) : null,
            period_ym: periodYm,
            net_amount: net,
            vat_amount: vat,
            gross_amount: gross,
            vat_applicable: vatApp,
            description: String(r.description || adc.description || "").trim().slice(0, 240),
            notes: "",
            created_by: "phase1_backfill",
          });
          allocationRowsInserted++;
        }
      }
    }

    if (opts.apply && allocInserts.length > 0) {
      const { error: insErr } = await sb
        .from("pulse_direct_cost_allocations")
        .insert(allocInserts);
      if (insErr) throw new Error(`Failed inserting allocations (${cName}): ${insErr.message}`);
    }

    totalJeTiming += jeTimingUpdates;
    totalJeLines += jeLineUpdates;
    totalCeTiming += ceTimingUpdates;
    totalCeLines += ceLineUpdates;
    totalSplitBills += splitBillsAllocated;
    totalAllocRows += allocationRowsInserted;

    summaryRows.push({
      client: cName,
      jeTiming: jeTimingUpdates,
      jeLines: jeLineUpdates,
      ceTiming: ceTimingUpdates,
      ceLines: ceLineUpdates,
      splitBills: splitBillsAllocated,
      allocRows: allocationRowsInserted,
    });
  }

  console.table(summaryRows);
  console.log(
    `Totals [${modeLabel}]: jeTiming=${totalJeTiming}, jeLines=${totalJeLines}, ceTiming=${totalCeTiming}, ceLines=${totalCeLines}, splitBills=${totalSplitBills}, allocRows=${totalAllocRows}`
  );
  process.exit(0);
}

run().catch((err) => {
  console.error("Backfill error:", err?.message || err);
  process.exit(1);
});
