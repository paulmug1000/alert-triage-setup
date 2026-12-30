/**
 * ============================================================================
 * PULSE PHASE 2 (0074) — PART-PAID CLONES TO UNIFIED TRANCHES MIGRATION CLI
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly ONLY after Migration 0074 SQL is applied in
 * Supabase and zero-drift simulation passes for every affected client.
 *
 * Groups:
 *   - `pulse_job_invoices`:      `(client_id, job_id, retainer_period_id || "", normInvoiceRef, sortedLineIdsSig)`
 *   - `pulse_job_expenses`:      `(client_id, job_id, retainer_period_id || "", external_app_id)`
 *   - `pulse_contractor_entries`:`(client_id, outgoing_item_id, period_ym, external_app_id)`
 *   - Also reports single-row `accounting_invoices` / `accounting_direct_costs`
 *     with partial payments (`amount_paid > 0.01 && amount_due > 0.01 && status !== 'PAID'`).
 *
 * Mandatory before-vs-after `runPureRelationalCalculation` zero-drift guard:
 *   Verifies max abs drift <= £0.01 across P&L, VAT, and Cashflow before any
 *   `--apply` mutation is executed.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/migrate-part-paid-clones-to-tranches.mjs --dry-run
 *   node scripts/migrate-part-paid-clones-to-tranches.mjs --dry-run --client "Thrive Recruitment Marketing"
 *   node scripts/migrate-part-paid-clones-to-tranches.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  addDaysYmd,
  normalizePaymentDateYmd,
} from "../utils/expensePaymentDateEngine.js";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DRIFT_TOL = 0.01;

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[m[1]]) process.env[m[1]] = val;
    }
    break;
  }
}

function parseArgs(argv) {
  const apply = argv.includes("--apply");
  let clientFilter = "";
  for (const arg of argv) {
    if (arg.startsWith("--client=")) clientFilter = arg.slice("--client=".length).trim();
  }
  const idx = argv.indexOf("--client");
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) {
    clientFilter = argv[idx + 1].trim();
  }
  return { apply, dryRun: !apply, clientFilter };
}

function normRef(raw) {
  return String(raw || "").trim().replace(/^['#]/, "").toLowerCase();
}

function sortedLineIdsSig(row) {
  const ids = Array.isArray(row?.accounting_line_ids)
    ? row.accounting_line_ids
    : Array.isArray(row?.field_notes?._accountingLineIds)
      ? row.field_notes._accountingLineIds
      : [];
  return [...new Set(ids.map((x) => String(x || "").trim()).filter(Boolean))].sort().join(",");
}

function isPartPaidStatus(st) {
  const s = String(st || "").trim().toLowerCase();
  return s.includes("part-paid") || s.includes("part paid");
}

function isSettledPartPaidStatus(st) {
  const s = String(st || "").trim().toLowerCase();
  return isPartPaidStatus(s) && !s.includes("balance") && (s.includes("received") || s.includes("paid"));
}

function isYesFlag(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "yes" || s === "y" || s === "true" || s === "1";
}

function compareCalcResults(before, after) {
  let maxDiff = 0;
  let worstMetric = "";

  const cmpVec = (label, a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b)) return;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const va = Number(a[i]) || 0;
      const vb = Number(b[i]) || 0;
      const d = Math.abs(va - vb);
      if (d > maxDiff) {
        maxDiff = d;
        worstMetric = `${label}[${i}]: ${va.toFixed(2)} -> ${vb.toFixed(2)}`;
      }
    }
  };

  const bPerf = before?.performanceResult?.rows || {};
  const aPerf = after?.performanceResult?.rows || {};
  for (const k of Object.keys({ ...bPerf, ...aPerf })) {
    if (Array.isArray(bPerf[k]) && Array.isArray(aPerf[k]) && typeof (bPerf[k][0] ?? aPerf[k][0]) !== "object") {
      cmpVec(`perf.${k}`, bPerf[k], aPerf[k]);
    }
  }

  const bDash = before?.dashboardResult?.rows || {};
  const aDash = after?.dashboardResult?.rows || {};
  for (const k of Object.keys({ ...bDash, ...aDash })) {
    if (Array.isArray(bDash[k]) && Array.isArray(aDash[k]) && typeof (bDash[k][0] ?? aDash[k][0]) !== "object") {
      cmpVec(`dash.${k}`, bDash[k], aDash[k]);
    }
  }

  const bCash = before?.cashResult?.rows || {};
  const aCash = after?.cashResult?.rows || {};
  for (const k of Object.keys({ ...bCash, ...aCash })) {
    if (Array.isArray(bCash[k]) && Array.isArray(aCash[k]) && typeof (bCash[k][0] ?? aCash[k][0]) !== "object") {
      cmpVec(`cash.${k}`, bCash[k], aCash[k]);
    }
  }

  const bVat = before?.vatResult?.rows || {};
  const aVat = after?.vatResult?.rows || {};
  for (const k of Object.keys({ ...bVat, ...aVat })) {
    if (Array.isArray(bVat[k]) && Array.isArray(aVat[k]) && typeof (bVat[k][0] ?? aVat[k][0]) !== "object") {
      cmpVec(`vat.${k}`, bVat[k], aVat[k]);
    }
  }

  const bOutg = before?.outgoingsResult || {};
  const aOutg = after?.outgoingsResult || {};
  for (const k of ["R243", "R226", "R111", "R304", "R305"]) {
    cmpVec(`outg.${k}`, bOutg[k], aOutg[k]);
  }

  return { maxDiff: ROUND2(maxDiff), worstMetric, ok: maxDiff <= DRIFT_TOL };
}

function buildPlanForClient(
  inputs,
  acctInvoices,
  acctDirectCosts,
  { buildCompatRawCellsForInvoice, buildCompatRawCellsForExpense }
) {
  const clientId = inputs.clientId;
  const tki = inputs.tenantKeyInfo || {};
  const vatRate = Number.isFinite(Number(tki.vat_rate)) ? Number(tki.vat_rate) : 0.2;
  const jobsById = new Map((inputs.jobs || []).map((j) => [j.id, j]));
  const outgById = new Map((inputs.outgoingItems || []).map((o) => [o.id, o]));

  const invoiceGroups = [];
  const invMap = new Map();
  for (const inv of inputs.invoices || []) {
    if (!inv || !isPartPaidStatus(inv.status)) continue;
    const refK = normRef(inv.invoice_ref);
    if (!refK) continue;
    const key = `${clientId}|${inv.job_id}|${inv.retainer_period_id || ""}|${refK}|${sortedLineIdsSig(inv)}`;
    if (!invMap.has(key)) invMap.set(key, []);
    invMap.get(key).push(inv);
  }
  for (const [groupKey, rows] of invMap.entries()) {
    if (rows.length < 2) continue;
    const sorted = [...rows].sort((a, b) => {
      const sa = isSettledPartPaidStatus(a.status) ? 0 : 1;
      const sb = isSettledPartPaidStatus(b.status) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0);
    });
    const primary = sorted[0];
    const clones = sorted.slice(1);
    const job = jobsById.get(primary.job_id);
    const vatYes =
      primary.vat_applicable !== undefined && primary.vat_applicable !== null && String(primary.vat_applicable).trim() !== ""
        ? isYesFlag(primary.vat_applicable)
        : isYesFlag(job?.vat_applicable);
    const totalNet = ROUND2(sorted.reduce((s, r) => s + (Number(r.amount) || 0), 0));
    const totalRech = ROUND2(sorted.reduce((s, r) => s + (Number(r.of_which_recharged) || 0), 0));
    const sendYmd = normalizePaymentDateYmd(primary.send_date);
    const balRow = sorted.find((r) => String(r.status || "").toLowerCase().includes("balance")) || sorted[sorted.length - 1];
    const tranches = sorted.map((r, idx) => {
      const settled = isSettledPartPaidStatus(r.status);
      const rNet = ROUND2(Number(r.amount) || 0);
      const rVat = vatYes ? ROUND2(rNet * vatRate) : 0;
      const rGross = ROUND2(rNet + rVat);
      const rSend = normalizePaymentDateYmd(r.send_date) || sendYmd;
      const dtp = Number.isFinite(Number(r.days_to_pay)) ? Number(r.days_to_pay) : 0;
      const dateYmd = rSend ? addDaysYmd(rSend, dtp) : "";
      return {
        id: crypto.randomUUID(),
        client_id: clientId,
        domain: "ar_invoice",
        job_invoice_id: primary.id,
        job_expense_id: null,
        contractor_entry_id: null,
        accounting_invoice_id: primary.accounting_invoice_id || null,
        accounting_direct_cost_id: null,
        external_payment_id: "",
        tranche_index: idx,
        tranche_kind: settled ? "actual_settled" : "remaining_balance",
        amount_net: rNet,
        amount_vat: rVat,
        amount_gross: rGross,
        of_which_recharged: ROUND2(Number(r.of_which_recharged) || 0),
        expected_or_paid_date: dateYmd || "",
        override_payment_date: "",
        status: settled ? "paid" : "scheduled",
        notes: settled ? "Part payment" : "Remaining balance",
      };
    });
    const isConfTab = String(job?.tab_type || "confirmed").toLowerCase() !== "pipeline";
    const nextDaysToPay = balRow?.days_to_pay ?? primary.days_to_pay;
    invoiceGroups.push({
      groupKey,
      domain: "ar_invoice",
      primary,
      clones,
      nextParentPatch: {
        amount: totalNet,
        of_which_recharged: totalRech,
        status: "Part-paid",
        days_to_pay: nextDaysToPay,
        raw_cells: buildCompatRawCellsForInvoice(
          {
            ...primary,
            amount: totalNet,
            of_which_recharged: totalRech,
            status: "Part-paid",
            days_to_pay: nextDaysToPay,
          },
          isConfTab
        ),
      },
      tranches,
    });
  }

  const expenseGroups = [];
  const expMap = new Map();
  for (const exp of inputs.expenses || []) {
    if (!exp || !isPartPaidStatus(exp.status)) continue;
    const aid = String(exp.external_app_id || "").trim().toLowerCase();
    if (!aid) continue;
    const key = `${clientId}|${exp.job_id}|${exp.retainer_period_id || ""}|${aid}`;
    if (!expMap.has(key)) expMap.set(key, []);
    expMap.get(key).push(exp);
  }
  for (const [groupKey, rows] of expMap.entries()) {
    if (rows.length < 2) continue;
    const sorted = [...rows].sort((a, b) => {
      const sa = isSettledPartPaidStatus(a.status) ? 0 : 1;
      const sb = isSettledPartPaidStatus(b.status) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0);
    });
    const primary = sorted[0];
    const clones = sorted.slice(1);
    const vatYes = isYesFlag(primary.vat_applicable);
    const totalNet = ROUND2(sorted.reduce((s, r) => s + (Number(r.amount) || 0), 0));
    const recYmd = normalizePaymentDateYmd(primary.received_date);
    const balRow = sorted.find((r) => String(r.status || "").toLowerCase().includes("balance")) || sorted[sorted.length - 1];
    const tranches = sorted.map((r, idx) => {
      const settled = isSettledPartPaidStatus(r.status);
      const rNet = ROUND2(Number(r.amount) || 0);
      const rVat = vatYes ? ROUND2(rNet * vatRate) : 0;
      const rRec = normalizePaymentDateYmd(r.received_date) || recYmd;
      const dtp = Number.isFinite(Number(r.days_to_pay)) ? Number(r.days_to_pay) : 0;
      const dateYmd = rRec ? addDaysYmd(rRec, dtp) : "";
      return {
        id: crypto.randomUUID(),
        client_id: clientId,
        domain: "ap_job_expense",
        job_invoice_id: null,
        job_expense_id: primary.id,
        contractor_entry_id: null,
        accounting_invoice_id: null,
        accounting_direct_cost_id: primary.accounting_direct_cost_id || null,
        external_payment_id: "",
        tranche_index: idx,
        tranche_kind: settled ? "actual_settled" : "remaining_balance",
        amount_net: rNet,
        amount_vat: rVat,
        amount_gross: ROUND2(rNet + rVat),
        of_which_recharged: 0,
        expected_or_paid_date: dateYmd || "",
        override_payment_date: "",
        status: settled ? "paid" : "scheduled",
        notes: settled ? "Part payment" : "Remaining balance",
      };
    });
    const nextExpDaysToPay = balRow?.days_to_pay ?? primary.days_to_pay;
    expenseGroups.push({
      groupKey,
      domain: "ap_job_expense",
      primary,
      clones,
      nextParentPatch: {
        amount: totalNet,
        status: "Part-paid",
        days_to_pay: nextExpDaysToPay,
        raw_cells: buildCompatRawCellsForExpense({
          ...primary,
          amount: totalNet,
          status: "Part-paid",
          days_to_pay: nextExpDaysToPay,
        }),
      },
      tranches,
    });
  }

  const contractorGroups = [];
  const ceMap = new Map();
  for (const ce of inputs.contractorEntries || []) {
    if (!ce || !isPartPaidStatus(ce.status)) continue;
    const aid = String(ce.external_app_id || "").trim().toLowerCase().replace(/-(?:p1|bal)$/i, "");
    if (!aid) continue;
    const key = `${clientId}|${ce.outgoing_item_id}|${ce.period_ym}|${aid}`;
    if (!ceMap.has(key)) ceMap.set(key, []);
    ceMap.get(key).push(ce);
  }
  for (const [groupKey, rows] of ceMap.entries()) {
    if (rows.length < 2) continue;
    const sorted = [...rows].sort((a, b) => {
      const sa = isSettledPartPaidStatus(a.status) ? 0 : 1;
      const sb = isSettledPartPaidStatus(b.status) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (Number(a.block_order) || 0) - (Number(b.block_order) || 0);
    });
    const primary = sorted[0];
    const clones = sorted.slice(1);
    const parentOutg = outgById.get(primary.outgoing_item_id);
    const vatYes = isYesFlag(parentOutg?.vat_applicable ?? "Yes");
    const totalNet = ROUND2(sorted.reduce((s, r) => s + (Number(r.amount) || 0), 0));
    const balRow = sorted.find((r) => String(r.status || "").toLowerCase().includes("balance")) || sorted[sorted.length - 1];
    const tranches = sorted.map((r, idx) => {
      const settled = isSettledPartPaidStatus(r.status);
      const rNet = ROUND2(Number(r.amount) || 0);
      const rVat = vatYes ? ROUND2(rNet * vatRate) : 0;
      const dateYmd = normalizePaymentDateYmd(r.payment_date || r.received_date);
      return {
        id: crypto.randomUUID(),
        client_id: clientId,
        domain: "ap_contractor_entry",
        job_invoice_id: null,
        job_expense_id: null,
        contractor_entry_id: primary.id,
        accounting_invoice_id: null,
        accounting_direct_cost_id: primary.accounting_direct_cost_id || null,
        external_payment_id: "",
        tranche_index: idx,
        tranche_kind: settled ? "actual_settled" : "remaining_balance",
        amount_net: rNet,
        amount_vat: rVat,
        amount_gross: ROUND2(rNet + rVat),
        of_which_recharged: 0,
        expected_or_paid_date: dateYmd || "",
        override_payment_date: "",
        status: settled ? "paid" : "scheduled",
        notes: settled ? "Part payment" : "Remaining balance",
      };
    });
    const nextRawBlock = primary.raw_block
      ? String(primary.raw_block)
          .replace(/\{Amt:\s*[^}]*\}/i, `{Amt: ${totalNet.toFixed(2)}}`)
          .replace(/\{Status:\s*[^}]*\}/i, "{Status: Part-paid}")
      : primary.raw_block;
    contractorGroups.push({
      groupKey,
      domain: "ap_contractor_entry",
      primary,
      clones,
      nextParentPatch: {
        amount: totalNet,
        status: "Part-paid",
        payment_date: normalizePaymentDateYmd(balRow?.payment_date || primary.payment_date) || null,
        ...(primary.raw_block ? { raw_block: nextRawBlock } : {}),
      },
      tranches,
    });
  }

  const acctPartPaidInvoices = (acctInvoices || []).filter(
    (a) =>
      a &&
      String(a.status || "").toUpperCase() !== "PAID" &&
      String(a.status || "").toUpperCase() !== "VOIDED" &&
      Number(a.amount_paid || 0) > 0.01 &&
      Number(a.amount_due || 0) > 0.01
  );
  const acctPartPaidBills = (acctDirectCosts || []).filter(
    (a) =>
      a &&
      String(a.status || "").toUpperCase() !== "PAID" &&
      String(a.status || "").toUpperCase() !== "VOIDED" &&
      Number(a.amount_paid || 0) > 0.01 &&
      Number(a.amount_due || 0) > 0.01
  );

  return { invoiceGroups, expenseGroups, contractorGroups, acctPartPaidInvoices, acctPartPaidBills };
}

function buildSimulatedInputsAfter(inputs, plan) {
  const retiredInvIds = new Set(plan.invoiceGroups.flatMap((g) => g.clones.map((c) => c.id)));
  const retiredExpIds = new Set(plan.expenseGroups.flatMap((g) => g.clones.map((c) => c.id)));
  const retiredCeIds = new Set(plan.contractorGroups.flatMap((g) => g.clones.map((c) => c.id)));

  const invPatchById = new Map(plan.invoiceGroups.map((g) => [g.primary.id, g.nextParentPatch]));
  const expPatchById = new Map(plan.expenseGroups.map((g) => [g.primary.id, g.nextParentPatch]));
  const cePatchById = new Map(plan.contractorGroups.map((g) => [g.primary.id, g.nextParentPatch]));

  const nextTranches = [
    ...(inputs.paymentTranches || []),
    ...plan.invoiceGroups.flatMap((g) => g.tranches),
    ...plan.expenseGroups.flatMap((g) => g.tranches),
    ...plan.contractorGroups.flatMap((g) => g.tranches),
  ];

  return {
    ...inputs,
    _dagState: null,
    _dagStateStale: true,
    invoices: (inputs.invoices || [])
      .filter((r) => !retiredInvIds.has(r.id))
      .map((r) => (invPatchById.has(r.id) ? { ...r, ...invPatchById.get(r.id) } : r)),
    expenses: (inputs.expenses || [])
      .filter((r) => !retiredExpIds.has(r.id))
      .map((r) => (expPatchById.has(r.id) ? { ...r, ...expPatchById.get(r.id) } : r)),
    contractorEntries: (inputs.contractorEntries || [])
      .filter((r) => !retiredCeIds.has(r.id))
      .map((r) => (cePatchById.has(r.id) ? { ...r, ...cePatchById.get(r.id) } : r)),
    paymentTranches: nextTranches,
  };
}

async function applyClientPlan(
  supabase,
  clientId,
  clientName,
  plan,
  {
    syncOutgoingItemNotesAndTotalsForMonths,
    markClientRelationalInputsDirty,
    recalculateClientPureRelational,
    invalidatePmaClientCache,
  }
) {
  const touchedContractorMonths = new Map();
  const allGroups = [...plan.invoiceGroups, ...plan.expenseGroups, ...plan.contractorGroups];

  for (const g of allGroups) {
    const { error: insErr } = await supabase
      .from("pulse_payment_tranches")
      .insert(g.tranches.map((t) => ({ ...t, client_name: clientName || "" })));
    if (insErr) throw new Error(`Insert tranches failed (${g.groupKey}): ${insErr.message}`);

    const table =
      g.domain === "ar_invoice"
        ? "pulse_job_invoices"
        : g.domain === "ap_job_expense"
          ? "pulse_job_expenses"
          : "pulse_contractor_entries";
    const { error: updErr } = await supabase
      .from(table)
      .update(g.nextParentPatch)
      .eq("client_id", clientId)
      .eq("id", g.primary.id);
    if (updErr) throw new Error(`Update parent failed (${table} ${g.primary.id}): ${updErr.message}`);

    const cloneIds = g.clones.map((c) => c.id);
    if (cloneIds.length > 0) {
      if (g.domain === "ar_invoice") {
        const { error: rpErr } = await supabase
          .from("pulse_job_commission_instalments")
          .update({ job_invoice_id: g.primary.id })
          .eq("client_id", clientId)
          .in("job_invoice_id", cloneIds);
        if (rpErr && !String(rpErr.message || "").includes("does not exist")) {
          console.warn(`  [warn] commission instalment repoint (${g.groupKey}): ${rpErr.message}`);
        }
      }
      if (g.domain === "ap_job_expense") {
        const { error: alErr } = await supabase
          .from("pulse_direct_cost_allocations")
          .update({ job_expense_id: g.primary.id })
          .eq("client_id", clientId)
          .in("job_expense_id", cloneIds);
        if (alErr && !String(alErr.message || "").includes("does not exist")) {
          console.warn(`  [warn] direct cost allocation repoint (${g.groupKey}): ${alErr.message}`);
        }
      }
      if (g.domain === "ap_contractor_entry") {
        if (!touchedContractorMonths.has(g.primary.outgoing_item_id)) {
          touchedContractorMonths.set(g.primary.outgoing_item_id, new Set());
        }
        if (g.primary.period_ym) touchedContractorMonths.get(g.primary.outgoing_item_id).add(g.primary.period_ym);
      }

      const { error: delErr } = await supabase
        .from(table)
        .delete()
        .eq("client_id", clientId)
        .in("id", cloneIds);
      if (delErr) throw new Error(`Delete clones failed (${table}): ${delErr.message}`);

      const { error: layErr } = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .delete()
        .eq("client_id", clientId)
        .in("entity_id", cloneIds);
      if (layErr && !String(layErr.message || "").includes("does not exist")) {
        console.warn(`  [warn] layout map cleanup (${g.groupKey}): ${layErr.message}`);
      }
    }
  }

  for (const [outgId, ymSet] of touchedContractorMonths.entries()) {
    await syncOutgoingItemNotesAndTotalsForMonths({
      supabase,
      clientId,
      outgoingItemId: outgId,
      touchedMonths: [...ymSet],
      updateAmounts: true,
    });
  }

  await markClientRelationalInputsDirty(clientId).catch(() => {});
  await recalculateClientPureRelational({ clientId, clientName, persist: true });
  await invalidatePmaClientCache(clientId, null, ["jobs", "invoices", "outgoings", "cash", "views"]).catch(() => {});
}

async function main() {
  loadEnvLocalIfNeeded();
  const [
    { getSupabaseAdmin, fetchAllPagedRows },
    { checkPaymentTranchesSchemaStatus },
    {
      loadPureRelationalInputs,
      runPureRelationalCalculation,
      markClientRelationalInputsDirty,
      recalculateClientPureRelational,
    },
    { syncOutgoingItemNotesAndTotalsForMonths },
    { buildCompatRawCellsForInvoice, buildCompatRawCellsForExpense },
    { invalidatePmaClientCache },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/paymentTranchesSchemaStatus.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/contractorCommitmentsService.js"),
    import("../services/domain/jobItemsDomainService.js"),
    import("../services/cacheService.js"),
  ]);
  const { apply, dryRun, clientFilter } = parseArgs(process.argv.slice(2));
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("ERROR: Supabase admin client unavailable.");
    process.exit(1);
  }

  const schemaStatus = await checkPaymentTranchesSchemaStatus({ supabase, bypassCache: true });
  console.log(
    `[Phase 2 / 0074 Migration] mode=${dryRun ? "DRY-RUN" : "APPLY"} schemaReady=${schemaStatus.schemaReady} tranchesTableReady=${schemaStatus.tranchesTableReady}`
  );
  if (apply && !schemaStatus.tranchesTableReady) {
    console.error(
      "ABORT: public.pulse_payment_tranches does not exist yet. Run supabase/migrations/0074_payment_tranches_part_paid.sql in Supabase SQL Editor first."
    );
    process.exit(1);
  }

  const { data: clientsRaw, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const activeClients = (clientsRaw || []).filter((c) => {
    if (!c || INACTIVE_STATUSES.has(String(c.status || "").trim().toLowerCase())) return false;
    if (clientFilter) return String(c.client_name || "").toLowerCase() === clientFilter.toLowerCase();
    return true;
  });

  let totalInvPairs = 0;
  let totalExpPairs = 0;
  let totalCePairs = 0;
  let totalAcctInvPP = 0;
  let totalAcctBillPP = 0;
  let anyDriftFail = false;

  for (const cl of activeClients) {
    const [inputs, acctInvRes, acctDcRes] = await Promise.all([
      loadPureRelationalInputs(supabase, cl.id),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("accounting_invoices")
          .select("id, invoice_number, status, amount_paid, amount_due")
          .eq("client_id", cl.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("accounting_direct_costs")
          .select("id, external_id, status, amount_paid, amount_due")
          .eq("client_id", cl.id)
          .order("id", { ascending: true })
          .range(from, to)
      ),
    ]);
    if (acctInvRes?.error) throw new Error(`Failed loading accounting_invoices for ${cl.client_name}: ${acctInvRes.error.message || acctInvRes.error}`);
    if (acctDcRes?.error) throw new Error(`Failed loading accounting_direct_costs for ${cl.client_name}: ${acctDcRes.error.message || acctDcRes.error}`);

    const plan = buildPlanForClient(inputs, acctInvRes?.data || [], acctDcRes?.data || [], {
      buildCompatRawCellsForInvoice,
      buildCompatRawCellsForExpense,
    });
    const groupCount = plan.invoiceGroups.length + plan.expenseGroups.length + plan.contractorGroups.length;
    totalInvPairs += plan.invoiceGroups.length;
    totalExpPairs += plan.expenseGroups.length;
    totalCePairs += plan.contractorGroups.length;
    totalAcctInvPP += plan.acctPartPaidInvoices.length;
    totalAcctBillPP += plan.acctPartPaidBills.length;

    if (groupCount === 0 && plan.acctPartPaidInvoices.length === 0 && plan.acctPartPaidBills.length === 0) {
      continue;
    }

    let driftStr = "n/a";
    let driftOk = true;
    if (groupCount > 0) {
      const beforeCalc = runPureRelationalCalculation({ ...inputs, _dagState: null, _dagStateStale: true });
      const simInputs = buildSimulatedInputsAfter(inputs, plan);
      const afterCalc = runPureRelationalCalculation(simInputs);
      const cmp = compareCalcResults(beforeCalc, afterCalc);
      driftOk = cmp.ok;
      driftStr = `maxAbsDiff=£${cmp.maxDiff.toFixed(2)}${cmp.worstMetric ? ` (${cmp.worstMetric})` : ""}`;
      if (!cmp.ok) anyDriftFail = true;
    }

    console.log(
      `  - ${cl.client_name}: invGroups=${plan.invoiceGroups.length} expGroups=${plan.expenseGroups.length} ceGroups=${plan.contractorGroups.length} acctInvPP=${plan.acctPartPaidInvoices.length} acctBillPP=${plan.acctPartPaidBills.length} | drift=${driftStr}`
    );

    if (apply && groupCount > 0) {
      if (!driftOk) {
        throw new Error(`Zero-drift guard FAILED for ${cl.client_name}: ${driftStr}`);
      }
      await applyClientPlan(supabase, cl.id, cl.client_name, plan, {
        syncOutgoingItemNotesAndTotalsForMonths,
        markClientRelationalInputsDirty,
        recalculateClientPureRelational,
        invalidatePmaClientCache,
      });
      console.log(`    -> APPLIED ${groupCount} consolidation group(s).`);
    }
  }

  console.log(
    `\nSummary (${activeClients.length} active clients): invGroups=${totalInvPairs} expGroups=${totalExpPairs} ceGroups=${totalCePairs} acctInvPP=${totalAcctInvPP} acctBillPP=${totalAcctBillPP}`
  );
  if (anyDriftFail) {
    console.error("WARNING: Zero-drift simulation exceeded £0.01 on one or more clients.");
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("Migration CLI failed:", err);
  process.exit(1);
});
