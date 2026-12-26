// @ts-check
/**
 * ============================================================================
 * PAYMENT TRANCHES SCHEMA STATUS & PRE-0074 FALLBACK HELPERS
 * (`services/paymentTranchesSchemaStatus.js`)
 * ============================================================================
 * Lazily probes Migration 0074 (`pulse_payment_tranches`,
 * `accounting_invoices.payments`, `accounting_direct_costs.payments`) with a
 * 60-second cache TTL so Next.js deploys safely before or after SQL execution.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/paymentTranchesSchemaStatus.js must never run in browser code."
  );
}

const CACHE_TTL_MS = 60_000;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

let _schemaCache = {
  expiresAt: 0,
  value: /** @type {any} */ (null),
};

export function invalidatePaymentTranchesSchemaStatusCache() {
  _schemaCache = { expiresAt: 0, value: null };
}

export function isMissingPaymentTranchesSchemaError(err) {
  const code = String(err?.code || "").trim().toUpperCase();
  const msg = String(err?.message || err || "").toLowerCase();
  if (code === "42P01" || code === "42703" || code === "PGRST204" || code === "PGRST205") {
    return true;
  }
  return (
    msg.includes("pulse_payment_tranches") ||
    (msg.includes("payments") && (msg.includes("column") || msg.includes("schema cache")))
  );
}

/**
 * @param {{ supabase?: any, bypassCache?: boolean }} [opts]
 */
export async function checkPaymentTranchesSchemaStatus(opts = {}) {
  const { supabase = null, bypassCache = false } = opts || {};
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !isSupabaseConfigured()) {
    return {
      configured: false,
      schemaReady: false,
      tranchesTableReady: false,
      acctInvoicesPaymentsReady: false,
      acctDirectCostsPaymentsReady: false,
    };
  }
  if (!bypassCache && _schemaCache.value && Date.now() < _schemaCache.expiresAt) {
    return _schemaCache.value;
  }

  const probe = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (!error) return true;
      return !isMissingPaymentTranchesSchemaError(error);
    } catch {
      return false;
    }
  };

  const [tranchesTableReady, acctInvoicesPaymentsReady, acctDirectCostsPaymentsReady] =
    await Promise.all([
      probe("pulse_payment_tranches", "id"),
      probe("accounting_invoices", "payments"),
      probe("accounting_direct_costs", "payments"),
    ]);

  const value = {
    configured: true,
    schemaReady: tranchesTableReady && acctInvoicesPaymentsReady && acctDirectCostsPaymentsReady,
    tranchesTableReady,
    acctInvoicesPaymentsReady,
    acctDirectCostsPaymentsReady,
  };
  if (!bypassCache) {
    _schemaCache = { expiresAt: Date.now() + CACHE_TTL_MS, value };
  }
  return value;
}

export function extractFallbackEntityTranches(row) {
  const raw = row?.field_notes?._paymentTranches;
  return Array.isArray(raw) ? raw : [];
}

export function buildFallbackEntityTranchesPatch(tranches, existingFieldNotes = {}) {
  const base =
    existingFieldNotes && typeof existingFieldNotes === "object" && !Array.isArray(existingFieldNotes)
      ? { ...existingFieldNotes }
      : {};
  if (Array.isArray(tranches) && tranches.length > 0) {
    base._paymentTranches = tranches;
  } else {
    delete base._paymentTranches;
  }
  return { field_notes: base };
}

export function getFallbackContractorTranchesMap(tki) {
  const raw = tki?.key_info_extra?.contractorPaymentTranches;
  const out = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!k || PROTOTYPE_KEYS.has(k) || !Array.isArray(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Loads all `pulse_payment_tranches` for a tenant (paginated) and indexes them
 * by canonical parent entity UUID.
 *
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ schemaStatus?: any, tki?: any }} [opts]
 */
export async function loadClientPaymentTranchesBundle(supabase, clientId, opts = {}) {
  const empty = {
    tranches: [],
    byInvoiceId: new Map(),
    byJobExpenseId: new Map(),
    byContractorEntryId: new Map(),
  };
  if (!supabase || !clientId) return empty;

  const status = opts?.schemaStatus || (await checkPaymentTranchesSchemaStatus({ supabase }));
  if (!status?.tranchesTableReady) {
    // Graceful pre-0074 fallback for contractor entries only (jobs/expenses check field_notes directly)
    const fbMap = getFallbackContractorTranchesMap(opts?.tki);
    for (const [ceId, list] of Object.entries(fbMap)) {
      empty.byContractorEntryId.set(ceId, list);
      for (const t of list) empty.tranches.push({ ...t, domain: "ap_contractor_entry", contractor_entry_id: ceId });
    }
    return empty;
  }

  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_payment_tranches")
      .select(
        "id, client_id, domain, job_invoice_id, job_expense_id, contractor_entry_id, accounting_invoice_id, accounting_direct_cost_id, external_payment_id, tranche_index, tranche_kind, amount_net, amount_vat, amount_gross, of_which_recharged, expected_or_paid_date, override_payment_date, status, notes"
      )
      .eq("client_id", clientId)
      .order("tranche_index", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) {
    if (isMissingPaymentTranchesSchemaError(error)) return empty;
    throw new Error(`Failed loading pulse_payment_tranches: ${error.message}`);
  }

  const rows = Array.isArray(data) ? data : [];
  const byInvoiceId = new Map();
  const byJobExpenseId = new Map();
  const byContractorEntryId = new Map();

  for (const t of rows) {
    if (!t) continue;
    if (t.domain === "ar_invoice" && t.job_invoice_id) {
      if (!byInvoiceId.has(t.job_invoice_id)) byInvoiceId.set(t.job_invoice_id, []);
      byInvoiceId.get(t.job_invoice_id).push(t);
    } else if (t.domain === "ap_job_expense" && t.job_expense_id) {
      if (!byJobExpenseId.has(t.job_expense_id)) byJobExpenseId.set(t.job_expense_id, []);
      byJobExpenseId.get(t.job_expense_id).push(t);
    } else if (t.domain === "ap_contractor_entry" && t.contractor_entry_id) {
      if (!byContractorEntryId.has(t.contractor_entry_id)) byContractorEntryId.set(t.contractor_entry_id, []);
      byContractorEntryId.get(t.contractor_entry_id).push(t);
    }
  }

  return {
    tranches: rows,
    byInvoiceId,
    byJobExpenseId,
    byContractorEntryId,
  };
}
