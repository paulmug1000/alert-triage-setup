/**
 * Repair stale multi-row payment tranches left behind when a part-paid
 * expense, invoice, or contractor entry was cleared or reduced by a credit note
 * (or settled in a single payment).
 *
 * Defaults to --dry-run (zero writes). Pass --apply to mutate live rows.
 *
 * Usage:
 *   node --env-file=.env.local scripts/repair-credit-note-payment-tranches.mjs [--client="Beyond the Blueprint"] [--apply]
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "../services/supabaseClient.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalRecalcRunner.js";
import { markClientRelationalInputsDirty } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { invalidateClientRelationalMasterCache } from "../services/relationalMasterService.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";
import { checkAndSyncClientSheetBridge } from "../services/clientSheetBridgeSyncAndParityService.js";
import { syncOutgoingItemNotesAndTotalsForMonths } from "../services/contractorCommitmentsService.js";

function parseArgs(argv) {
  let apply = false;
  let clientFilter = "";
  for (const arg of argv.slice(2)) {
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg.startsWith("--client=")) clientFilter = arg.slice("--client=".length).trim().replace(/^["']|["']$/g, "");
  }
  return { apply, clientFilter };
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

async function main() {
  const { apply, clientFilter } = parseArgs(process.argv);
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    throw new Error("Supabase is not configured. Run with --env-file=.env.local.");
  }

  console.log(`[repair-credit-note-payment-tranches] mode=${apply ? "APPLY" : "DRY-RUN"}${clientFilter ? ` client="${clientFilter}"` : ""}`);

  const { data: clientsRaw, error: clErr } = await fetchAllPagedRows((from, to) => {
    let q = supabase
      .from("clients")
      .select("id, client_name, client_sheet_id, master_sheet_id, status, metadata")
      .order("client_name", { ascending: true })
      .range(from, to);
    if (clientFilter) {
      const escapedFilter = String(clientFilter).trim().replace(/[\\%_]/g, "\\$&");
      q = q.ilike("client_name", escapedFilter);
    }
    return q;
  });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);
  const clients = (clientsRaw || []).filter((cl) => {
    if (clientFilter) return true;
    const effStatus = String(cl?.metadata?.statusOverride || cl?.status || "live").trim().toLowerCase();
    return effStatus !== "inactive" && effStatus !== "archived" && effStatus !== "suspended";
  });
  if (clients.length === 0) {
    console.log("No matching clients found.");
    return;
  }

  const candidates = [];

  for (const cl of clients) {
    const { data: tranches, error: trErr } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_payment_tranches")
        .select(
          "id, domain, job_invoice_id, job_expense_id, contractor_entry_id, tranche_index, tranche_kind, amount_net, amount_gross, status, expected_or_paid_date, notes"
        )
        .eq("client_id", cl.id)
        .order("id", { ascending: true })
    );
    if (trErr) throw new Error(`Failed loading tranches for ${cl.client_name}: ${trErr.message}`);
    if (!tranches || tranches.length === 0) continue;

    const grouped = new Map();
    for (const t of tranches) {
      const dom = String(t.domain || "");
      const pId =
        dom === "ar_invoice"
          ? t.job_invoice_id
          : dom === "ap_job_expense"
            ? t.job_expense_id
            : t.contractor_entry_id;
      if (!dom || !pId) continue;
      const key = `${dom}::${pId}`;
      if (!grouped.has(key)) grouped.set(key, { domain: dom, parentId: pId, rows: [] });
      grouped.get(key).rows.push(t);
    }

    const multi = [...grouped.values()].filter((g) => g.rows.length >= 2);
    if (multi.length === 0) continue;

    for (const g of multi) {
      let parent = null;
      let acct = null;
      if (g.domain === "ap_job_expense") {
        const { data, error: pErr } = await supabase
          .from("pulse_job_expenses")
          .select("id, amount, status, description, external_app_id, accounting_direct_cost_id")
          .eq("client_id", cl.id)
          .eq("id", g.parentId)
          .maybeSingle();
        if (pErr) throw new Error(`Failed loading pulse_job_expenses ${g.parentId}: ${pErr.message}`);
        parent = data;
        if (parent?.accounting_direct_cost_id) {
          const { data: dc, error: dcErr } = await supabase
            .from("accounting_direct_costs")
            .select("id, external_id, status, net_amount, gross_amount, amount_paid, amount_due, payments, bill_details")
            .eq("client_id", cl.id)
            .eq("id", parent.accounting_direct_cost_id)
            .maybeSingle();
          if (dcErr) throw new Error(`Failed loading accounting_direct_costs ${parent.accounting_direct_cost_id}: ${dcErr.message}`);
          acct = dc;
        }
      } else if (g.domain === "ar_invoice") {
        const { data, error: pErr } = await supabase
          .from("pulse_job_invoices")
          .select("id, amount, status, invoice_ref, accounting_invoice_id")
          .eq("client_id", cl.id)
          .eq("id", g.parentId)
          .maybeSingle();
        if (pErr) throw new Error(`Failed loading pulse_job_invoices ${g.parentId}: ${pErr.message}`);
        parent = data;
        if (parent?.accounting_invoice_id) {
          const { data: ai, error: aiErr } = await supabase
            .from("accounting_invoices")
            .select("id, invoice_number, status, sub_total, total, amount_paid, amount_due, payments")
            .eq("client_id", cl.id)
            .eq("id", parent.accounting_invoice_id)
            .maybeSingle();
          if (aiErr) throw new Error(`Failed loading accounting_invoices ${parent.accounting_invoice_id}: ${aiErr.message}`);
          acct = ai;
        }
      } else if (g.domain === "ap_contractor_entry") {
        const { data, error: pErr } = await supabase
          .from("pulse_contractor_entries")
          .select("id, outgoing_item_id, period_ym, amount, status, description, external_app_id, accounting_direct_cost_id")
          .eq("client_id", cl.id)
          .eq("id", g.parentId)
          .maybeSingle();
        if (pErr) throw new Error(`Failed loading pulse_contractor_entries ${g.parentId}: ${pErr.message}`);
        parent = data;
        if (parent?.accounting_direct_cost_id) {
          const { data: dc, error: dcErr } = await supabase
            .from("accounting_direct_costs")
            .select("id, external_id, status, net_amount, gross_amount, amount_paid, amount_due, payments, bill_details")
            .eq("client_id", cl.id)
            .eq("id", parent.accounting_direct_cost_id)
            .maybeSingle();
          if (dcErr) throw new Error(`Failed loading accounting_direct_costs ${parent.accounting_direct_cost_id}: ${dcErr.message}`);
          acct = dc;
        }
      }

      if (!parent) continue;
      const parentStatus = String(parent.status || "").trim().toLowerCase();
      if (parentStatus !== "paid" && parentStatus !== "complete") continue;

      const parentAmt = round2(parent.amount);
      const sumNet = round2(g.rows.reduce((s, r) => s + (Number(r.amount_net) || 0), 0));
      if (Math.abs(sumNet - parentAmt) <= 0.05) continue;

      const payments = Array.isArray(acct?.payments)
        ? acct.payments
        : Array.isArray(acct?.bill_details?.payments)
          ? acct.bill_details.payments
          : [];
      const amountDue = acct ? Number(acct.amount_due ?? 0) : null;
      const acctPaidSingle = Boolean(acct && amountDue !== null && amountDue <= 0.01 && payments.length <= 1);
      if (!acctPaidSingle) {
        console.log(
          `[SKIP] ${cl.client_name} ${g.domain} ${g.parentId}: sumNet=${sumNet} vs parentAmt=${parentAmt} (acctDue=${amountDue}, payments=${payments.length})`
        );
        continue;
      }

      candidates.push({
        client: cl,
        domain: g.domain,
        parentId: g.parentId,
        outgoingItemId: parent.outgoing_item_id || null,
        periodYm: parent.period_ym || null,
        parentAmt,
        sumNet,
        trancheRows: g.rows,
        label: parent.description || parent.invoice_ref || parent.external_app_id || g.parentId,
        acctAmountCredited: acct?.bill_details?.parentTotals?.amountCredited ?? null,
        paymentsCount: payments.length,
      });
    }
  }

  console.log(`Found ${candidates.length} candidate(s) with mismatched paid credit-note/single-payment tranches.`);
  for (const c of candidates) {
    console.log(
      `  - ${c.client.client_name} | ${c.domain} | parent=${c.parentId} (${c.label}) | parentAmt=${c.parentAmt} | trancheSum=${c.sumNet} | tranches=${c.trancheRows.length} | payments=${c.paymentsCount}${c.acctAmountCredited != null ? ` | amountCredited=${c.acctAmountCredited}` : ""}`
    );
  }

  if (!apply) {
    console.log("Dry-run complete (no changes written). Re-run with --apply to repair.");
    return;
  }

  const touchedClients = new Map();
  for (const c of candidates) {
    const fkCol =
      c.domain === "ar_invoice"
        ? "job_invoice_id"
        : c.domain === "ap_job_expense"
          ? "job_expense_id"
          : "contractor_entry_id";
    const { data: rpcData, error: rpcErr } = await supabase.rpc("replace_payment_tranches_tx", {
      p_client_id: c.client.id,
      p_domain: c.domain,
      p_fk_col: fkCol,
      p_parent_id: c.parentId,
      p_rows: [],
    });
    if (rpcErr) {
      throw new Error(`replace_payment_tranches_tx failed for ${c.parentId}: ${rpcErr.message}`);
    }
    console.log(`Cleared tranches for ${c.client.client_name} ${c.domain} ${c.parentId}:`, rpcData);
    if (c.domain === "ap_contractor_entry" && c.outgoingItemId && c.periodYm) {
      await syncOutgoingItemNotesAndTotalsForMonths({
        supabase,
        clientId: c.client.id,
        outgoingItemId: c.outgoingItemId,
        touchedMonths: [c.periodYm],
        updateAmounts: true,
      });
    }
    touchedClients.set(c.client.id, { client: c.client, domains: touchedClients.get(c.client.id)?.domains || new Set() });
    touchedClients.get(c.client.id).domains.add(c.domain === "ap_contractor_entry" ? "outgoings" : "confirmed");
    touchedClients.get(c.client.id).domains.add("cash");
  }

  for (const { client: cl, domains } of touchedClients.values()) {
    await markClientRelationalInputsDirty(cl.id).catch(() => {});
    const dirtyDomains = [...domains];
    console.log(`Recalculating ${cl.client_name} (dirtyDomains=${dirtyDomains.join(",")})...`);
    await recalculateClientPureRelational({
      clientId: cl.id,
      clientName: cl.client_name,
      persist: true,
      dirtyDomains,
    });
    invalidateClientRelationalMasterCache(cl.client_name);
    await invalidatePmaClientCache(
      cl.client_sheet_id,
      cl.master_sheet_id,
      ["jobs", "invoices", "directcosts", "outgoings", "cash", "views"]
    ).catch(() => {});
    if (String(cl?.metadata?.sheet_bridge_mode || "").toLowerCase() === "live") {
      const dirtyTabs = [];
      if (domains.has("outgoings")) dirtyTabs.push("Outgoings", "OutgNotes");
      if (domains.has("confirmed")) dirtyTabs.push("Confirmed");
      if (domains.has("pipeline")) dirtyTabs.push("Pipeline");
      const bridgeRes = await checkAndSyncClientSheetBridge(cl.client_name, {
        direction: "outbound",
        dirtyTabsHint: dirtyTabs,
      });
      console.log(`Outbound Sheet Bridge sync for ${cl.client_name}:`, bridgeRes?.summary || bridgeRes);
    }
    console.log(`Recalculation & cache invalidation complete for ${cl.client_name}.`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[repair-credit-note-payment-tranches] FAILED:", err);
    process.exit(1);
  });
