/**
 * ============================================================================
 * INVOICE PAYMENT TIMING RECONCILIATION CLI
 * (`scripts/reconcile-invoice-payment-timing.mjs`)
 * ============================================================================
 * Strictly defaults to `--dry-run` (read-only, zero DB/Sheet writes).
 * Pass `--apply` explicitly to invoke `reconcileClientUnpaidInvoiceEffectiveDates`
 * and persist updated `days_to_pay`, `terms_*`, `predicted_*`, and
 * `payment_date_source` metadata on unpaid invoices.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/reconcile-invoice-payment-timing.mjs --dry-run --client "ANRPR"
 *   node scripts/reconcile-invoice-payment-timing.mjs --dry-run
 *   node scripts/reconcile-invoice-payment-timing.mjs --apply --client "ANRPR"
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import {
  isAutoPlaceholderInvoiceSlot,
  lookupCustomerPaymentStatPure,
  normalizePaymentDateYmd,
  resolveExpectedPaymentDateMode,
  resolveInvoicePaymentDates,
  resolveTenantDefaultDaysToPay,
} from "../utils/invoicePaymentDateEngine.js";
import { DEFAULT_STALE_PUSH_DAYS, parseStalePushDays } from "../utils/helpers.js";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.REDIS_URL) return;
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
  let sampleLimit = 12;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") apply = true;
    else if (a === "--dry-run") apply = false;
    else if (a === "--client" && argv[i + 1]) client = String(argv[++i]).trim();
    else if (a === "--samples" && argv[i + 1]) {
      const n = parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n >= 0) sampleLimit = Math.min(100, n);
    }
  }
  return { apply, dryRun: !apply, client, sampleLimit };
}

function isPartPaidReceivedSlot(inv) {
  const st = String(inv?.status || "").trim().toLowerCase();
  return st.includes("part-paid") && st.includes("received");
}

function isPaidOrReceivedSlot(inv) {
  const st = String(inv?.status || "").trim().toLowerCase();
  return st === "paid" || isPartPaidReceivedSlot(inv);
}

function isCreditNoteAcctRow(acct) {
  if (!acct) return false;
  const t = String(acct.invoice_type || "").toUpperCase();
  return t === "ACCRECCREDIT" || t === "CREDITMEMO" || Number(acct.total || 0) < -0.005;
}

async function previewClientReconciliation(sb, clientRow, timingStatus, todayYmd, sampleLimit, deps) {
  const {
    fetchAllPagedRows,
    loadTenantKeyInfo,
    loadClientCustomerPaymentStats,
    extractAccountingInvoiceOverrideMeta,
    extractJobInvoiceTimingMeta,
    getFallbackAccountingOverridesMap,
  } = deps;
  const cid = clientRow.id;
  const [tki, statsByCustomer] = await Promise.all([
    loadTenantKeyInfo(cid, { supabase: sb }),
    loadClientCustomerPaymentStats(sb, { clientId: cid, bypassCache: true }).catch(() => ({})),
  ]);

  const expectedMode = resolveExpectedPaymentDateMode(tki);
  const defaultDaysToPay = resolveTenantDefaultDaysToPay(tki, 30);
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );
  const fallbackAcctOverrides = getFallbackAccountingOverridesMap(tki);

  const invBaseCols =
    "id, job_id, accounting_invoice_id, invoice_ref, send_date, days_to_pay, status, is_placeholder, field_notes, cell_notes";
  const invSelectCols = timingStatus.jobInvoicesTimingReady
    ? `${invBaseCols}, terms_due_date, terms_days_to_pay, predicted_payment_date, predicted_days_to_pay, override_payment_date, override_note, override_status, override_set_by, override_set_at, payment_date_source`
    : invBaseCols;

  const acctBaseCols = "id, invoice_number, contact_name, issue_date, due_date, fully_paid_date, status, invoice_type, total";
  const acctSelectCols = timingStatus.accountingInvoicesTimingReady
    ? `${acctBaseCols}, override_payment_date, override_note, override_status, override_set_by, override_set_at`
    : acctBaseCols;

  const [jobsRes, invsRes, acctsRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_jobs")
        .select("id, customer_name, tab_type, copied_to_confirmed, likelihood_pct")
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_job_invoices")
        .select(invSelectCols)
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("accounting_invoices")
        .select(acctSelectCols)
        .eq("client_id", cid)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  if (jobsRes?.error) throw new Error(`jobs query failed: ${jobsRes.error.message}`);
  if (invsRes?.error) throw new Error(`pulse_job_invoices query failed: ${invsRes.error.message}`);
  if (acctsRes?.error) throw new Error(`accounting_invoices query failed: ${acctsRes.error.message}`);

  const jobById = new Map((jobsRes?.data || []).map((j) => [j.id, j]));
  const acctById = new Map((acctsRes?.data || []).map((a) => [a.id, a]));

  let unpaidInspected = 0;
  let wouldUpdate = 0;
  let daysChangedCount = 0;
  let metaOnlyCount = 0;
  let lapsedCount = 0;
  let predPopulatedCount = 0;
  const samples = [];

  for (const inv of invsRes?.data || []) {
    const stLow = String(inv.status || "").trim().toLowerCase();
    if (isPaidOrReceivedSlot(inv) || ["void", "voided", "deleted", "cancelled", "complete"].includes(stLow)) continue;
    const ownerJob = jobById.get(inv.job_id);
    if (!ownerJob) continue;
    if (String(ownerJob.tab_type || "").trim().toLowerCase() === "pipeline") {
      const copied = String(ownerJob.copied_to_confirmed || "").trim().toLowerCase() === "yes";
      const pctRaw = ownerJob.likelihood_pct;
      const zeroPct =
        pctRaw !== null &&
        pctRaw !== undefined &&
        pctRaw !== "" &&
        Number.isFinite(Number(pctRaw)) &&
        Number(pctRaw) === 0;
      if (copied || zeroPct) continue;
    }
    const acct = inv.accounting_invoice_id ? acctById.get(inv.accounting_invoice_id) || null : null;
    if (isCreditNoteAcctRow(acct)) continue;

    unpaidInspected++;
    const existingMeta = extractJobInvoiceTimingMeta(inv);
    const acctOv = acct ? extractAccountingInvoiceOverrideMeta(acct, fallbackAcctOverrides) : null;
    const effOvDate = existingMeta.overridePaymentDate || acctOv?.overridePaymentDate || "";
    const effOvNote = existingMeta.overrideNote || acctOv?.overrideNote || "";
    const effOvStatus = existingMeta.overrideStatus || acctOv?.overrideStatus || "";

    const customerName = String(acct?.contact_name || ownerJob.customer_name || "").trim();
    const customerStat = lookupCustomerPaymentStatPure(statsByCustomer, customerName);
    const sendYmd = normalizePaymentDateYmd(acct?.issue_date || inv.send_date);
    if (!sendYmd && !acct?.due_date) continue;

    const isAutoPh = isAutoPlaceholderInvoiceSlot(inv);
    const resolved = resolveInvoicePaymentDates({
      status: inv.status,
      isCreditNote: false,
      isPlaceholder: isAutoPh,
      sendDateYmd: sendYmd,
      termsDueDateYmd: existingMeta.termsDueDate,
      termsDays: existingMeta.termsDaysToPay,
      acctDueDateYmd: acct?.due_date || "",
      defaultDaysToPay,
      expectedPaymentDateMode: expectedMode,
      customerStat,
      overridePaymentDateYmd: effOvDate,
      overrideNote: effOvNote,
      overrideStatus: effOvStatus,
      todayYmd,
      stalePushDays,
      rollPastDueToFuture: stLow !== "" || Boolean(effOvDate),
      existingDaysToPay: inv.days_to_pay,
      storedPaymentDateSource: existingMeta.paymentDateSource,
    });

    const curDays =
      inv.days_to_pay === null || inv.days_to_pay === undefined || inv.days_to_pay === ""
        ? NaN
        : Number(inv.days_to_pay);
    const daysChanged = !Number.isFinite(curDays) || Math.round(curDays) !== resolved.effectiveDaysToPay;
    const metaChanged =
      existingMeta.termsDueDate !== resolved.termsDueDateYmd ||
      existingMeta.termsDaysToPay !== resolved.termsDaysToPay ||
      existingMeta.predictedPaymentDate !== resolved.predictedPaymentDateYmd ||
      existingMeta.predictedDaysToPay !== resolved.predictedDaysToPay ||
      existingMeta.overrideStatus !== resolved.overrideStatus ||
      existingMeta.paymentDateSource !== resolved.paymentDateSource;

    if (!daysChanged && !metaChanged) continue;
    wouldUpdate++;
    if (daysChanged) daysChangedCount++;
    else metaOnlyCount++;
    if (resolved.hasLapsedOverride && existingMeta.overrideStatus !== "lapsed") lapsedCount++;
    if (resolved.predictedPaymentDateYmd && !existingMeta.predictedPaymentDate) predPopulatedCount++;

    if (samples.length < sampleLimit) {
      samples.push({
        customer: customerName,
        ref: inv.invoice_ref || "(blank)",
        status: inv.status || "(placeholder)",
        isAutoPlaceholder: isAutoPh,
        sendYmd,
        before: {
          daysToPay: Number.isFinite(curDays) ? Math.round(curDays) : null,
          termsDays: existingMeta.termsDaysToPay,
          predictedDays: existingMeta.predictedDaysToPay,
          source: existingMeta.paymentDateSource || "",
        },
        after: {
          daysToPay: resolved.effectiveDaysToPay,
          termsDays: resolved.termsDaysToPay,
          predictedDays: resolved.predictedDaysToPay,
          source: resolved.paymentDateSource || "",
        },
      });
    }
  }

  return {
    clientName: clientRow.client_name,
    clientId: cid,
    mode: expectedMode,
    defaultDaysToPay,
    stalePushDays,
    unpaidInspected,
    wouldUpdate,
    daysChangedCount,
    metaOnlyCount,
    predPopulatedCount,
    lapsedCount,
    samples,
  };
}

async function main() {
  loadEnvLocalIfNeeded();
  const [
    { getSupabaseAdmin, fetchAllPagedRows },
    { loadTenantKeyInfo },
    { loadClientCustomerPaymentStats },
    {
      checkInvoiceTimingSchemaStatus,
      extractAccountingInvoiceOverrideMeta,
      extractJobInvoiceTimingMeta,
      getFallbackAccountingOverridesMap,
    },
    { reconcileClientUnpaidInvoiceEffectiveDates },
    { waitForPendingOutboundSheetBridge },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/tenantKeyInfoService.js"),
    import("../services/customerPaymentStatsService.js"),
    import("../services/invoiceTimingSchemaStatus.js"),
    import("../services/invoicePaymentDateService.js"),
    import("../services/clientSheetBridgeService.js"),
  ]);
  const previewDeps = {
    fetchAllPagedRows,
    loadTenantKeyInfo,
    loadClientCustomerPaymentStats,
    extractAccountingInvoiceOverrideMeta,
    extractJobInvoiceTimingMeta,
    getFallbackAccountingOverridesMap,
  };
  const opts = parseArgs(process.argv.slice(2));
  const sb = getSupabaseAdmin();
  if (!sb) {
    console.error("Supabase admin client not configured (check SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).");
    process.exit(1);
  }

  const todayYmd = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const timingStatus = await checkInvoiceTimingSchemaStatus({ supabase: sb });
  let q = sb.from("clients").select("id, client_name, status").order("client_name", { ascending: true });
  if (opts.client) q = q.ilike("client_name", opts.client);
  const { data: allClients, error } = await q;
  if (error) {
    console.error("Failed loading clients:", error.message);
    process.exit(1);
  }
  const targets = (allClients || []).filter(
    (c) => c && !INACTIVE_STATUSES.has(String(c.status || "").trim().toLowerCase())
  );

  console.log(
    JSON.stringify({
      mode: opts.apply ? "APPLY" : "DRY_RUN",
      todayYmd,
      schemaReady: timingStatus.schemaReady,
      targetClients: targets.length,
    })
  );

  for (const c of targets) {
    if (opts.apply) {
      const res = await reconcileClientUnpaidInvoiceEffectiveDates({
        clientId: c.id,
        clientName: c.client_name,
        todayYmd,
        supabase: sb,
      });
      await new Promise((resolve) => {
        /** @type {any} */
        const timer = setTimeout(() => {
          console.warn("Bridge sync wait warning: timed out after 60s");
          resolve();
        }, 60000);
        if (typeof timer?.unref === "function") timer.unref();
        waitForPendingOutboundSheetBridge(c.client_name)
          .catch((e) => console.warn("Bridge sync wait warning:", e?.message || e))
          .finally(() => {
            clearTimeout(timer);
            resolve();
          });
      });
      console.log(JSON.stringify({ clientName: c.client_name, applied: true, ...res }));
    } else {
      const preview = await previewClientReconciliation(sb, c, timingStatus, todayYmd, opts.sampleLimit, previewDeps);
      console.log(JSON.stringify(preview, null, 2));
    }
  }
}

main()
  .then(() => {
    setTimeout(() => process.exit(0), 50);
  })
  .catch((err) => {
    console.error("Fatal error:", err?.message || err);
    process.exit(1);
  });
