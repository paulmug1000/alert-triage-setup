/**
 * ============================================================================
 * ELEVEN COMMISSIONS MIGRATION SCRIPT (DEFAULT --dry-run)
 * ============================================================================
 * Migrates client "Eleven" (`e6851a1c-f35e-40d7-ad64-95313bce3294`) commissions
 * into `pulse_job_commissions` / `pulse_job_commission_instalments` and projects
 * external payee commissions onto Row 151 ("Referral fees", `section = 'expense'`).
 *
 * Security & Safety (`AGENTS.md` Rule 15 & Rule 16):
 *   - Strictly READ-ONLY by default (`--dry-run`): clones live Supabase rows into
 *     an in-memory Supabase harness so ZERO writes occur against production.
 *   - Requires explicit `--apply` flag to mutate live Supabase.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "../services/supabaseClient.js";
import { invalidateTenantKeyInfoCache } from "../services/tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "../services/stage6SchemaStatus.js";
import { loadConnectorContextState } from "../services/nativeConnectorUtils.js";
import { fetchNativeAllCostTransactions } from "../services/nativeAccountingPullService.js";
import { loadClientYmLookups_ } from "../services/relationalWorkspaceInputsService.js";
import { recalculateClientPureRelational } from "../services/calcEngine/pureRelationalCalcEngine.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../services/portalDataService.js";
import { scheduleOutboundSheetBridgeSync, waitForPendingOutboundSheetBridge } from "../services/clientSheetBridgeService.js";
import {
  loadClientCommissionsPayload,
  reconcileClientContractorCommissionBills,
  reconcileClientCrmCommissions,
  saveClientCommissionsSettings,
  syncClientCommissionsBeforeRecalc,
  upsertClientCommissionPayeeAlias,
  upsertClientJobCommission,
} from "../services/commissionsService.js";

const ELEVEN_CLIENT_ID = "e6851a1c-f35e-40d7-ad64-95313bce3294";
const ELEVEN_CLIENT_NAME = "Eleven";
const ELEVEN_REFERRAL_FEES_ITEM_ID = "3e157980-0bec-47ad-a792-7b4a40ffdbb6";

const ELEVEN_SEED_DEALS = [
  {
    key: "suzannah-original",
    label: "By Suzannah Ltd (Original Project 869dam6qb)",
    jobId: "b0a4b812-9950-4263-a6ba-f09b7f14f405",
    retainerSeriesId: null,
    externalPayeeName: "Noughts & Ones",
    calcBasis: "fixed_amount",
    fixedAmount: 450,
    ratePct: 0,
    paymentTrigger: "on_client_payment",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
    crmLocked: true,
    notes: "Migrated original Suzannah referral fee (£450 fixed)",
  },
  {
    key: "frahm-retainer",
    label: "FRAHM Technical Limited (Retainer 869CRCAKP)",
    jobId: null,
    retainerSeriesId: "c1e2061c-772b-4a76-b659-1812f23f3f40",
    externalPayeeName: "Noughts & Ones",
    calcBasis: "pct_fee_revenue",
    ratePct: 0.3,
    fixedAmount: 0,
    paymentTrigger: "on_client_invoice",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 6,
    crmLocked: true,
    notes: "Merger retainer — 30% for first 6 months",
  },
  {
    key: "primal-retainer",
    label: "PRIMAL STRENGTH LIMITED (Retainer 869CRCBM4)",
    jobId: null,
    retainerSeriesId: "1ad69ff3-10b5-460c-aee1-806af54fcc83",
    externalPayeeName: "Noughts & Ones",
    calcBasis: "pct_fee_revenue",
    ratePct: 0.3,
    fixedAmount: 0,
    paymentTrigger: "on_client_invoice",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 6,
    crmLocked: true,
    notes: "Merger retainer — 30% for first 6 months",
  },
  {
    key: "furniture-retainer",
    label: "FURNITURE ONLINE GLOBAL LTD (Retainer 869CRCB5Z)",
    jobId: null,
    retainerSeriesId: "f5c5416c-6ff2-4c65-8b47-7b727e1590de",
    externalPayeeName: "Noughts & Ones",
    calcBasis: "pct_fee_revenue",
    ratePct: 0.3,
    fixedAmount: 0,
    paymentTrigger: "on_client_invoice",
    retainerDurationMode: "first_x_months",
    retainerDurationMonths: 6,
    crmLocked: true,
    notes: "Merger retainer — 30% for first 6 months",
  },
  {
    key: "suzannah-12inv",
    label: "By Suzannah Ltd (Website Rebuild 869D2PFYZ)",
    jobId: "8a981795-bea0-4ac9-973b-39def5d614bf",
    retainerSeriesId: null,
    externalPayeeName: "Noughts & Ones",
    calcBasis: "pct_fee_revenue",
    ratePct: 0.1,
    fixedAmount: 0,
    paymentTrigger: "on_client_payment",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
    crmLocked: true,
    notes: "10% across all 12 client invoices on client payment",
  },
  {
    key: "natracare-bodywise",
    label: "Bodywise (UK) Ltd / Natracare (869FGQC2E)",
    jobId: "b4c656f5-be82-4f78-8068-2183fd9bab67",
    retainerSeriesId: null,
    externalPayeeName: "Noughts & Ones",
    calcBasis: "pct_fee_revenue",
    ratePct: 0.1,
    fixedAmount: 0,
    paymentTrigger: "on_client_payment",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
    crmLocked: false,
    notes: "10% commission on client payment",
  },
  {
    key: "lousin-project",
    label: "Lousin Apparel Limited (Project 869E61608)",
    jobId: "b360c384-eb14-409e-8e25-fc12f93b4cce",
    retainerSeriesId: null,
    externalPayeeName: "MNC",
    calcBasis: "pct_fee_revenue",
    ratePct: 0.15,
    fixedAmount: 0,
    paymentTrigger: "on_client_payment",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
    crmLocked: false,
    notes: "15% MNC referral commission (unreceived/unpaid bill carried forward)",
  },
  {
    key: "lousin-retainer",
    label: "Lousin Apparel Limited (Retainer 869E82R3A)",
    jobId: null,
    retainerSeriesId: "22c1b0ce-4ffb-42be-a373-129fe9da295a",
    externalPayeeName: "MNC",
    calcBasis: "pct_fee_revenue",
    ratePct: 0.15,
    fixedAmount: 0,
    paymentTrigger: "on_client_payment",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
    crmLocked: false,
    notes: "15% ongoing MNC retainer commission (unreceived/unpaid)",
  },
  {
    key: "michael-wilson-alive",
    label: "Alive Publishing Group / Coldture combined introducer (£1,000 fixed, 869BG2UWC)",
    jobId: "c2eb5493-c10c-47fd-a9ed-2b7fde24801a",
    retainerSeriesId: null,
    externalPayeeName: "Michael Wilson",
    calcBasis: "fixed_amount",
    fixedAmount: 1000,
    ratePct: 0,
    paymentTrigger: "on_confirmation",
    retainerDurationMode: "ongoing",
    retainerDurationMonths: null,
    crmLocked: true,
    notes: "£1,000 fixed finder's fee for Alive & Coldture combined (unreceived/unpaid)",
  },
];

function createInMemorySupabaseClone(initialTables = {}) {
  const tables = {};
  for (const [k, v] of Object.entries(initialTables)) {
    tables[k] = Array.isArray(v) ? structuredClone(v) : [];
  }
  let seq = 1;
  const ensureTable = (name) => {
    if (!tables[name]) tables[name] = [];
    return tables[name];
  };

  function makeQuery(tableName) {
    const filters = [];
    const orders = [];
    let limitCount = null;
    let rangeBounds = null;
    let op = "select";
    let patchObj = null;
    let insertPayload = null;
    let upsertCols = [];

    const matches = (row) => {
      for (const f of filters) {
        if (f.op === "eq" && row?.[f.col] !== f.val) return false;
        if (f.op === "in" && !(Array.isArray(f.val) && f.val.includes(row?.[f.col]))) return false;
        if (f.op === "lte" && String(row?.[f.col] ?? "") > String(f.val ?? "")) return false;
      }
      return true;
    };

    const exec = async () => {
      const tbl = ensureTable(tableName);
      if (op === "insert") {
        const items = (Array.isArray(insertPayload) ? insertPayload : [insertPayload]).map((r) => ({
          id: r.id || `e11e0000-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
          created_at: r.created_at || new Date().toISOString(),
          ...structuredClone(r),
        }));
        tbl.push(...items);
        return { data: items, error: null };
      }
      if (op === "upsert") {
        const incoming = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const out = [];
        for (const row of incoming) {
          const idx =
            upsertCols.length > 0
              ? tbl.findIndex((existing) => upsertCols.every((c) => existing?.[c] === row?.[c]))
              : -1;
          if (idx !== -1) {
            tbl[idx] = { ...tbl[idx], ...structuredClone(row) };
            out.push(tbl[idx]);
          } else {
            const inserted = {
              id: row.id || `e11e0001-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
              created_at: row.created_at || new Date().toISOString(),
              ...structuredClone(row),
            };
            tbl.push(inserted);
            out.push(inserted);
          }
        }
        return { data: out, error: null };
      }
      if (op === "update") {
        const matched = [];
        for (const r of tbl) {
          if (matches(r)) {
            Object.assign(r, structuredClone(patchObj));
            matched.push(r);
          }
        }
        return { data: matched, error: null };
      }
      if (op === "delete") {
        tables[tableName] = tbl.filter((r) => !matches(r));
        return { data: null, error: null };
      }
      let out = tbl.filter(matchRowFallback(matches));
      if (orders.length > 0) {
        out = [...out].sort((a, b) => {
          for (const ord of orders) {
            const av = a?.[ord.col] ?? "";
            const bv = b?.[ord.col] ?? "";
            if (av < bv) return ord.ascending ? -1 : 1;
            if (av > bv) return ord.ascending ? 1 : -1;
          }
          return 0;
        });
      }
      if (rangeBounds) out = out.slice(rangeBounds[0], rangeBounds[1] + 1);
      if (limitCount !== null) out = out.slice(0, limitCount);
      return { data: out, error: null };
    };

    const q = {
      select: () => q,
      insert: (rows) => { op = "insert"; insertPayload = rows; return q; },
      upsert: (rows, opts = {}) => {
        op = "upsert";
        insertPayload = rows;
        upsertCols = String(opts?.onConflict || "").split(",").map((s) => s.trim()).filter(Boolean);
        return q;
      },
      update: (patch) => { op = "update"; patchObj = patch; return q; },
      delete: () => { op = "delete"; return q; },
      eq: (col, val) => { filters.push({ op: "eq", col, val }); return q; },
      in: (col, val) => { filters.push({ op: "in", col, val }); return q; },
      lte: (col, val) => { filters.push({ op: "lte", col, val }); return q; },
      order: (col, opts = {}) => { orders.push({ col, ascending: opts?.ascending !== false }); return q; },
      range: (a, b) => { rangeBounds = [a, b]; return q; },
      limit: (n) => { limitCount = n; return q; },
      maybeSingle: () => exec().then((r) => ({ data: r.data?.[0] ?? null, error: r.error })),
      single: () =>
        exec().then((r) => ({
          data: r.data?.[0] ?? null,
          error: r.data?.[0] ? null : { code: "PGRST116", message: "Row not found" },
        })),
      then: (res, rej) => exec().then(res, rej),
    };
    return q;
  }

  return { tables, from: (t) => makeQuery(t) };
}

function matchRowFallback(fn) {
  return (r) => fn(r);
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function fmtMoney(n) {
  const v = round2(n);
  return `£${v.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function fetchElevenLiveSnapshot(liveSb) {
  const [
    clientsRes,
    tkiRes,
    jobsRes,
    invRes,
    serRes,
    perRes,
    accInvRes,
    accCostRes,
    empRes,
    outRes,
    contrRes,
    vatActRes,
    outTxnRes,
    crmRes,
    commRes,
    instRes,
    aliasRes,
    nbRes,
  ] = await Promise.all([
    liveSb.from("clients").select("*").eq("id", ELEVEN_CLIENT_ID),
    liveSb.from("tenant_key_info").select("*").eq("client_id", ELEVEN_CLIENT_ID),
    fetchAllPagedRows(() => liveSb.from("pulse_jobs").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    fetchAllPagedRows(() => liveSb.from("pulse_job_invoices").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    liveSb.from("pulse_retainer_series").select("*").eq("client_id", ELEVEN_CLIENT_ID),
    fetchAllPagedRows(() => liveSb.from("pulse_retainer_periods").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    fetchAllPagedRows(() => liveSb.from("accounting_invoices").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    fetchAllPagedRows(() => liveSb.from("accounting_direct_costs").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    liveSb.from("pulse_employees").select("*").eq("client_id", ELEVEN_CLIENT_ID),
    liveSb.from("pulse_outgoing_items").select("*").eq("client_id", ELEVEN_CLIENT_ID),
    fetchAllPagedRows(() => liveSb.from("pulse_contractor_entries").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    liveSb.from("pulse_vat_period_actuals").select("*").eq("client_id", ELEVEN_CLIENT_ID),
    fetchAllPagedRows(() => liveSb.from("pulse_outgoing_period_transactions").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    fetchAllPagedRows(() => liveSb.from("crm_deals_raw").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    liveSb.from("pulse_job_commissions").select("*").eq("client_id", ELEVEN_CLIENT_ID),
    fetchAllPagedRows(() => liveSb.from("pulse_job_commission_instalments").select("*").eq("client_id", ELEVEN_CLIENT_ID)),
    liveSb.from("pulse_commission_payee_aliases").select("*").eq("client_id", ELEVEN_CLIENT_ID),
    liveSb.from("pulse_nb_to_find").select("*").eq("client_id", ELEVEN_CLIENT_ID),
  ]);

  return {
    clients: clientsRes.data || [],
    tenant_key_info: tkiRes.data || [],
    pulse_jobs: jobsRes.data || [],
    pulse_job_invoices: invRes.data || [],
    pulse_retainer_series: serRes.data || [],
    pulse_retainer_periods: perRes.data || [],
    accounting_invoices: accInvRes.data || [],
    accounting_direct_costs: accCostRes.data || [],
    pulse_employees: empRes.data || [],
    pulse_outgoing_items: outRes.data || [],
    pulse_contractor_entries: contrRes.data || [],
    pulse_vat_period_actuals: vatActRes.data || [],
    pulse_outgoing_period_transactions: outTxnRes.data || [],
    crm_deals_raw: crmRes.data || [],
    pulse_job_commissions: commRes.data || [],
    pulse_job_commission_instalments: instRes.data || [],
    pulse_commission_payee_aliases: aliasRes.data || [],
    pulse_nb_to_find: nbRes.data || [],
  };
}

async function main() {
  const applyMode = process.argv.includes("--apply");
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase environment variables are required.");
  }

  invalidateTenantKeyInfoCache();
  const liveSb = getSupabaseAdmin();
  const snapshot = await fetchElevenLiveSnapshot(liveSb);
  if ((snapshot.clients || []).length === 0) {
    throw new Error(`Eleven client (${ELEVEN_CLIENT_ID}) was not found in Supabase.`);
  }

  const refItemBefore = (snapshot.pulse_outgoing_items || []).find(
    (o) => o.id === ELEVEN_REFERRAL_FEES_ITEM_ID || String(o.name || "").trim().toLowerCase() === "referral fees"
  );
  if (!refItemBefore) {
    throw new Error("Could not find Eleven's Row 151 'Referral fees' item.");
  }
  const referralItemId = refItemBefore.id;

  const beforeMonthly = structuredClone(refItemBefore.monthly_ym_amounts || {});
  const closedMonths = new Set();
  for (const va of snapshot.pulse_vat_period_actuals || []) {
    if (va?.is_reconciled && /^\d{4}-\d{2}$/.test(String(va.period_ym || ""))) {
      closedMonths.add(String(va.period_ym));
    }
  }
  for (const pt of snapshot.pulse_outgoing_period_transactions || []) {
    if (/^\d{4}-\d{2}$/.test(String(pt?.period_ym || ""))) {
      closedMonths.add(String(pt.period_ym));
    }
  }
  const sortedClosed = [...closedMonths].sort();
  const maxClosed = sortedClosed[sortedClosed.length - 1] || "2026-11";
  const [mcY, mcM] = maxClosed.split("-").map(Number);
  const nextD = new Date(Date.UTC(mcY, mcM, 1));
  const firstOpenForecastYm = `${nextD.getUTCFullYear()}-${String(nextD.getUTCMonth() + 1).padStart(2, "0")}`;

  // Attempt read-only live Xero Referral fees cost fetch for accurate Dec-26 open bills (INV-2201, INV-2234, INV-2238)
  let liveExpenseTransactions = [];
  let xeroSourceNote = "pulse_outgoing_period_transactions only";
  try {
    const [syncCfg, connCtx] = await Promise.all([
      loadTenantConnectorConfig({ clientId: ELEVEN_CLIENT_ID, clientName: ELEVEN_CLIENT_NAME }, { supabase: liveSb }),
      loadConnectorContextState({ clientId: ELEVEN_CLIENT_ID, clientName: ELEVEN_CLIENT_NAME }),
    ]);
    const fyStart = snapshot.tenant_key_info?.[0]?.fy_start_date || "2026-04-01";
    const accTxns = await fetchNativeAllCostTransactions(
      { clientId: ELEVEN_CLIENT_ID, clientName: ELEVEN_CLIENT_NAME, ...(syncCfg || {}), ...(connCtx || {}) },
      fyStart
    );
    if (Array.isArray(accTxns) && accTxns.length > 0) {
      liveExpenseTransactions = accTxns;
      xeroSourceNote = `live Xero fetch (${accTxns.length} cost lines) + pulse_outgoing_period_transactions (${(snapshot.pulse_outgoing_period_transactions || []).length} lines)`;
    }
  } catch (xErr) {
    xeroSourceNote = `pulse_outgoing_period_transactions fallback (${(snapshot.pulse_outgoing_period_transactions || []).length} lines; Xero skipped: ${xErr?.message || xErr})`;
  }

  // Target Supabase: in-memory clone for --dry-run (zero live writes!), live getSupabaseAdmin() only on --apply
  const clone = createInMemorySupabaseClone(snapshot);
  const targetSb = applyMode ? liveSb : clone;

  console.log(`\n========================================================================`);
  console.log(`ELEVEN COMMISSIONS MIGRATION (${applyMode ? "APPLY MODE — LIVE WRITES" : "DRY-RUN PREVIEW — ZERO LIVE WRITES"})`);
  console.log(`========================================================================`);
  console.log(`Client:               ${ELEVEN_CLIENT_NAME} (${ELEVEN_CLIENT_ID})`);
  console.log(`Target Expense Row:   ${refItemBefore.name} (Row ${refItemBefore.sheet_row_num}, id=${referralItemId})`);
  console.log(`Closed Actual Months: ${sortedClosed.join(", ") || "none"}`);
  console.log(`First Open Forecast:  ${firstOpenForecastYm}`);
  console.log(`Bill Match Source:    ${xeroSourceNote}\n`);

  // Step 1: Configure Eleven commission defaults & external payees
  await saveClientCommissionsSettings({
    clientId: ELEVEN_CLIENT_ID,
    clientName: ELEVEN_CLIENT_NAME,
    supabase: targetSb,
    settings: {
      enabled: true,
      portalMenuVisible: "auto",
      defaultPaymentTrigger: "on_client_payment",
      defaultExpenseCategory: "Referral fees",
      deliveryExpenseItemId: referralItemId,
      defaultPayeeDeliveryPct: 1,
      contractorLagDays: 0,
      crmFieldMappings: {
        commissionPayee: "Commission",
        commissionRateOrAmount: "Commission",
        commissionTerms: "",
      },
      externalPayees: [
        { name: "Noughts & Ones", defaultCostType: "delivery", vatApplicable: "Yes" },
        { name: "MNC", defaultCostType: "delivery", vatApplicable: "No" },
        { name: "Michael Wilson", defaultCostType: "delivery", vatApplicable: "No" },
      ],
    },
  });

  // Register ClickUp & Xero payee aliases for Noughts & Ones, MNC, Michael Wilson
  const aliasesToSeed = [
    { aliasRaw: "N&O", externalPayeeName: "Noughts & Ones", vat: "Yes" },
    { aliasRaw: "N&O(REF)", externalPayeeName: "Noughts & Ones", vat: "Yes" },
    { aliasRaw: "Noughts and Ones", externalPayeeName: "Noughts & Ones", vat: "Yes" },
    { aliasRaw: "Noughts & Ones", externalPayeeName: "Noughts & Ones", vat: "Yes" },
    { aliasRaw: "MNC", externalPayeeName: "MNC", vat: "No" },
    { aliasRaw: "Michael Wilson", externalPayeeName: "Michael Wilson", vat: "No" },
  ];
  for (const al of aliasesToSeed) {
    await upsertClientCommissionPayeeAlias({
      clientId: ELEVEN_CLIENT_ID,
      clientName: ELEVEN_CLIENT_NAME,
      aliasRaw: al.aliasRaw,
      payeeType: "contractor",
      externalPayeeName: al.externalPayeeName,
      expenseItemId: referralItemId,
      costType: "delivery",
      newContractorVat: al.vat,
      userEmail: "migration@pulsedashboard.co.uk",
      supabase: targetSb,
    });
  }

  // Step 2: Clear old manual forecast on Row 151 ONLY in open forecast months (>= firstOpenForecastYm)
  const ymLookups = await loadClientYmLookups_({ clientId: ELEVEN_CLIENT_ID, clientName: ELEVEN_CLIENT_NAME }, targetSb).catch(() => null);
  const outYmToCol = ymLookups?.Outgoings?.ymToCol instanceof Map ? ymLookups.Outgoings.ymToCol : new Map();
  const { data: refRowCurr } = await targetSb
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", ELEVEN_CLIENT_ID)
    .eq("id", referralItemId)
    .single();
  const nextYmAmounts = { ...(refRowCurr.monthly_ym_amounts || {}) };
  const nextMonthlyAmounts = { ...(refRowCurr.monthly_amounts || {}) };
  const nextFieldNotes = { ...(refRowCurr.field_notes || {}) };
  const nextCellNotes = { ...(refRowCurr.cell_notes || {}) };
  const clearedManualMonths = [];
  for (const ym of Object.keys(nextYmAmounts).sort()) {
    if (!closedMonths.has(ym) && ym >= firstOpenForecastYm) {
      clearedManualMonths.push(`${ym}=${fmtMoney(nextYmAmounts[ym])}`);
      delete nextYmAmounts[ym];
      delete nextFieldNotes[`ym:${ym}`];
      const colIdx = outYmToCol.get(ym);
      if (Number.isInteger(colIdx)) {
        delete nextMonthlyAmounts[String(colIdx)];
        delete nextCellNotes[String(colIdx)];
      }
    }
  }
  const nextRawScalars = { ...(refRowCurr.raw_scalars || {}), _commissionExclusiveRow: true };
  await targetSb
    .from("pulse_outgoing_items")
    .update({
      monthly_ym_amounts: nextYmAmounts,
      monthly_amounts: nextMonthlyAmounts,
      field_notes: nextFieldNotes,
      cell_notes: nextCellNotes,
      raw_scalars: nextRawScalars,
    })
    .eq("client_id", ELEVEN_CLIENT_ID)
    .eq("id", referralItemId);

  console.log(`Cleared legacy manual Referral fees forecast in open months (>= ${firstOpenForecastYm}):`);
  console.log(`  ${clearedManualMonths.join(", ") || "none"}\n`);

  // Step 3: Upsert the 9 confirmed deals idempotently
  const { data: existingComms } = await targetSb
    .from("pulse_job_commissions")
    .select("*")
    .eq("client_id", ELEVEN_CLIENT_ID);

  for (const spec of ELEVEN_SEED_DEALS) {
    const existingMatch = (existingComms || []).find(
      (a) =>
        ((spec.retainerSeriesId && a.retainer_series_id === spec.retainerSeriesId) ||
          (spec.jobId && a.job_id === spec.jobId)) &&
        String(a.payee_display_name || "").toLowerCase() === spec.externalPayeeName.toLowerCase()
    );
    await upsertClientJobCommission({
      clientId: ELEVEN_CLIENT_ID,
      clientName: ELEVEN_CLIENT_NAME,
      supabase: targetSb,
      userEmail: "migration@pulsedashboard.co.uk",
      payload: {
        ...(existingMatch ? { id: existingMatch.id } : {}),
        jobId: spec.jobId,
        retainerSeriesId: spec.retainerSeriesId,
        tabType: "confirmed",
        payeeType: "contractor",
        externalPayeeName: spec.externalPayeeName,
        expenseItemId: referralItemId,
        costType: "delivery",
        calcBasis: spec.calcBasis,
        ratePct: spec.ratePct,
        fixedAmount: spec.fixedAmount,
        paymentTrigger: spec.paymentTrigger,
        retainerDurationMode: spec.retainerDurationMode,
        retainerDurationMonths: spec.retainerDurationMonths,
        source: "manual",
        crmLocked: spec.crmLocked,
        notes: spec.notes,
      },
    });
  }

  // Step 4: Reconcile CRM pipeline commissions (e.g. SportTape 869e35mpa)
  const crmRes = await reconcileClientCrmCommissions({
    clientId: ELEVEN_CLIENT_ID,
    clientName: ELEVEN_CLIENT_NAME,
    dryRun: false,
    supabase: targetSb,
  });
  console.log(`CRM Reconciler: created=${crmRes.createdCount}, updated=${crmRes.updatedCount}, linked=${crmRes.linkedCount}, unlinked=${crmRes.unlinkedCount}`);
  for (const lg of crmRes.logs || []) console.log(`  ${lg}`);

  // Step 5: Auto-match historical + Dec-26 Xero Referral fees bills (N&O only; MNC & Michael Wilson stay unreceived/unpaid)
  const billRes = await reconcileClientContractorCommissionBills({
    clientId: ELEVEN_CLIENT_ID,
    clientName: ELEVEN_CLIENT_NAME,
    liveExpenseTransactions,
    dryRun: false,
    supabase: targetSb,
  });
  console.log(`\nXero Expense Bill Matcher: matched=${billRes.matchedCount}, paidUpgrades=${billRes.paidUpgradeCount}`);
  for (const lg of billRes.logs || []) console.log(`  ${lg}`);

  // Mark any remaining pre-cutoff (closed-month) Noughts & Ones instalments linked to paid historical Xero Referral fees bills
  // so they never double-carry into Dec-26 if a split bill (like INV-2193/INV-2198..2200) spanned multiple deals.
  const { data: postBillInsts } = await fetchAllPagedRows(() =>
    targetSb
      .from("pulse_job_commission_instalments")
      .select("*")
      .eq("client_id", ELEVEN_CLIENT_ID)
  );
  const { data: postComms } = await targetSb
    .from("pulse_job_commissions")
    .select("id, payee_display_name, job_id, retainer_series_id")
    .eq("client_id", ELEVEN_CLIENT_ID);
  const commMap = new Map((postComms || []).map((c) => [c.id, c]));

  // Check historical Xero/periodTxn bills for N&O that combined multiple deals per month
  const noHistoricalBills = [
    { ym: "2026-07", ref: "INV-2193", paidDate: "2026-08-04" },
    { ym: "2026-08", ref: "INV-2197", paidDate: "2026-09-04" },
    { ym: "2026-09", ref: "INV-2198", paidDate: "2026-10-02" },
    { ym: "2026-10", ref: "INV-2199", paidDate: "2026-11-02" },
    { ym: "2026-11", ref: "INV-2200", paidDate: "2026-11-30" },
  ];
  const refTxns = [
    ...(snapshot.pulse_outgoing_period_transactions || []).filter((t) =>
      String(t?.category || "").toLowerCase().includes("referral")
    ),
  ];

  let histLinked = 0;
  for (const inst of postBillInsts || []) {
    if (inst.status === "paid" || inst.status === "invoiced" || inst.status === "cancelled" || inst.status === "pipeline") continue;
    const agr = commMap.get(inst.commission_id);
    if (!agr || agr.payee_display_name !== "Noughts & Ones") continue;
    const ym = String(inst.scheduled_ym || "");
    if (!closedMonths.has(ym)) continue;
    const matchHist = noHistoricalBills.find((h) => h.ym === ym);
    const hasTxnEvidence = refTxns.some(
      (t) => String(t?.period_ym || "") === ym && /noughts/i.test(String(t?.supplier_desc || ""))
    );
    if (matchHist && hasTxnEvidence) {
      await targetSb
        .from("pulse_job_commission_instalments")
        .update({
          status: "paid",
          external_bill_id: matchHist.ref,
          paid_date: matchHist.paidDate,
          paid_month_ym: matchHist.paidDate.slice(0, 7),
        })
        .eq("client_id", ELEVEN_CLIENT_ID)
        .eq("id", inst.id);
      histLinked++;
    }
  }
  if (histLinked > 0) {
    console.log(`Historical multi-deal closed-month N&O bills linked to Xero paid receipts: ${histLinked} instalments`);
  }

  // Step 6: Final idempotent projection sync (and relational recalc + cache/Sheet Bridge flush ONLY if --apply)
  await syncClientCommissionsBeforeRecalc(targetSb, ELEVEN_CLIENT_ID, { clientName: ELEVEN_CLIENT_NAME });
  if (applyMode) {
    await recalculateClientPureRelational({
      clientId: ELEVEN_CLIENT_ID,
      clientName: ELEVEN_CLIENT_NAME,
      persist: true,
    });
    const elevenSheetId = snapshot.clients?.[0]?.client_sheet_id || "";
    await invalidatePmaClientCache(elevenSheetId || ELEVEN_CLIENT_ID, null, [
      "salaries",
      "outgoings",
      "jobs",
      "retainers",
      "cash",
      "views",
    ]).catch(() => {});
    clearPortalFeatureFlagsMemoryCache(ELEVEN_CLIENT_ID);
    if (elevenSheetId) clearPortalFeatureFlagsMemoryCache(elevenSheetId);
    scheduleOutboundSheetBridgeSync(ELEVEN_CLIENT_NAME, ["Outgoings", "OutgNotes"]);
    await waitForPendingOutboundSheetBridge(ELEVEN_CLIENT_NAME);
  }

  // Step 7: Print detailed preview report
  const finalPayload = await loadClientCommissionsPayload({
    clientId: ELEVEN_CLIENT_ID,
    clientName: ELEVEN_CLIENT_NAME,
    supabase: targetSb,
  });
  const { data: refItemAfter } = await targetSb
    .from("pulse_outgoing_items")
    .select("*")
    .eq("client_id", ELEVEN_CLIENT_ID)
    .eq("id", referralItemId)
    .single();
  const { data: allOutItemsAfter } = await targetSb
    .from("pulse_outgoing_items")
    .select("id, section, name")
    .eq("client_id", ELEVEN_CLIENT_ID);

  console.log(`\n------------------------------------------------------------------------`);
  console.log(`SEEDED AGREEMENTS (${finalPayload.agreements.length})`);
  console.log(`------------------------------------------------------------------------`);
  for (const agr of finalPayload.agreements) {
    const insts = finalPayload.instalments.filter((i) => i.commissionId === agr.id);
    const bySt = {};
    for (const i of insts) bySt[i.status] = (bySt[i.status] || 0) + 1;
    const stSummary = Object.entries(bySt).map(([k, v]) => `${k}:${v}`).join(", ");
    console.log(
      `• [${agr.tabType.toUpperCase()}] ${agr.customerName} — ${agr.jobName} | ${agr.payeeDisplayName} | Total ${fmtMoney(agr.calculatedTotal)} | ${stSummary}`
    );
  }

  console.log(`\n------------------------------------------------------------------------`);
  console.log(`INSTALMENT BREAKDOWN (${finalPayload.instalments.length} slices)`);
  console.log(`------------------------------------------------------------------------`);
  for (const inst of finalPayload.instalments) {
    console.log(
      `  ${inst.scheduledYm} | ${String(inst.status).padEnd(9)} | ${String(inst.payeeDisplayName).padEnd(15)} | ${fmtMoney(inst.effectiveAmount).padStart(10)} | ${inst.externalBillId ? `Bill:${inst.externalBillId}` : "No bill"} | ${inst.customerName} — ${inst.jobName}`
    );
  }

  console.log(`\n------------------------------------------------------------------------`);
  console.log(`ROW 151 "Referral fees" (Other costs - delivery) BEFORE vs AFTER`);
  console.log(`------------------------------------------------------------------------`);
  const afterMonthly = refItemAfter.monthly_ym_amounts || {};
  const allYms = [...new Set([...Object.keys(beforeMonthly), ...Object.keys(afterMonthly)])].sort();
  let closedDeltaViolation = false;
  for (const ym of allYms) {
    const bVal = round2(beforeMonthly[ym] || 0);
    const aVal = round2(afterMonthly[ym] || 0);
    const delta = round2(aVal - bVal);
    const isClosed = closedMonths.has(ym);
    if (isClosed && Math.abs(delta) > 0.001) closedDeltaViolation = true;
    const tag = isClosed ? "[CLOSED ACTUAL - UNTOUCHED]" : "[OPEN FORECAST]";
    console.log(
      `  ${ym} ${tag.padEnd(27)} Before: ${fmtMoney(bVal).padStart(10)} -> After: ${fmtMoney(aVal).padStart(10)}  (Delta: ${delta >= 0 ? "+" : ""}${fmtMoney(delta)})`
    );
  }

  const contractorRowsCount = (allOutItemsAfter || []).filter((o) => o.section === "contractor").length;
  const contractorBeforeCount = (snapshot.pulse_outgoing_items || []).filter((o) => o.section === "contractor").length;
  console.log(`\nContractors section count: before=${contractorBeforeCount}, after=${contractorRowsCount} (must stay unchanged)`);
  console.log(`Row 151 notes preview (2026-12):`);
  console.log(refItemAfter.field_notes?.["ym:2026-12"] || "  (none)");

  if (closedDeltaViolation) {
    throw new Error("ABORT: Closed actuals month was modified!");
  }
  if (contractorRowsCount !== contractorBeforeCount) {
    throw new Error("ABORT: Outgoings -> Contractors count changed unexpectedly!");
  }

  console.log(`\nDONE: ${applyMode ? "LIVE APPLY SUCCEEDED" : "DRY-RUN PREVIEW COMPLETE (0 live DB writes executed)"}.\n`);
  setTimeout(() => process.exit(0), 50);
}

main().catch((err) => {
  console.error("Migration script failed:", err);
  setTimeout(() => process.exit(1), 50);
});
