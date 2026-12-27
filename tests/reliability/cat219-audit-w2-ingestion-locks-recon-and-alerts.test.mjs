import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expandSplitTemplateForSignedAmount } from "../../utils/bankReconRulesAndLearningEngine.js";
import { formatInvoiceNoByRule_ } from "../../services/invoiceMatchingHelpers.js";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { performTransactionsUpdate } = await import("../../services/reconTransactionsMerge.js");
const { normalizeInvoiceRef_ } = await import("../../services/nativeInvoiceAutomatorService.js");
const { extractStaleAlertSlotKey_, selectEligibleStaleAutoLogAlerts_ } = await import("../../services/triageSweepService.js");
const { pullNativeAccountingInvoices } = await import("../../services/nativeAccountingPullService.js");
const { verifyRelationalAlertsParity } = await import("../../services/alertsParityWatchdogService.js");
const { reconcileClientPulseAlerts } = await import("../../services/relationalAlertsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const {
  resolveFixedRetainerChildSchedule_,
  checkDirectCostsMismatchFromEntities_,
} = await import("../../services/proactiveEntityChecks.js");
const { checkUnconfiguredInitialTaxPlaceholders_ } = await import("../../services/proactiveAdvisoryAndActionChecks.js");
const { pullNativeCrmDeals } = await import("../../services/nativeCrmPullService.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

test("Cat219 W2: Zero-amount remainder split rule omits zero leg cleanly instead of producing gross_amount: 0 (B06b-HIGH-01)", () => {
  const expanded = expandSplitTemplateForSignedAmount(-100, [
    { allocationMode: "fixed", value: 50, cashCategory: "Outgoings" },
    { allocationMode: "fixed", value: 50, cashCategory: "Outgoings" },
    { allocationMode: "remainder", cashCategory: "Bank charges" },
  ]);
  assert.ok(Array.isArray(expanded));
  assert.equal(expanded.length, 2, "zero remainder leg must be omitted");
  for (const leg of expanded) {
    assert.ok(Math.abs(leg.gross_amount) >= 0.005, "no zero-amount leg may be emitted");
  }
});

test("Cat219 W2: reconTransactionsMerge Step 3 does not keep voided reconciled txns alive on amount+date collision alone (B06b-HIGH-03)", () => {
  const res = performTransactionsUpdate({
    currentBankTxns: [
      { id: "x1", date: "2026-08-10", payee: "Supplier A", outAmount: 250.0, inAmount: 0, isReconciled: true, source: "xero" },
    ],
    currentUnreconItems: [
      { date: "2026-08-12", payee: "Google Ads", outAmount: 250.0, inAmount: 0 },
    ],
    incomingApiTxns: [],
    incomingNonCashTxns: [],
    activeAccounts: ["Main"],
  });
  const keptSupplierA = (res.nextBankTxns || []).some((t) => String(t.payee || "").includes("Supplier A"));
  assert.equal(keptSupplierA, false, "voided Supplier A must not match unrelated Google Ads by amount+date alone");
  assert.equal(res.deletedCount, 1);
});

test("Cat219 W2: formatInvoiceNoByRule_ and normalizeInvoiceRef_ agree on multi-digit-group and Right5 CN refs (B05a-07)", () => {
  assert.equal(formatInvoiceNoByRule_("INV-12-345", "Right4"), "2345");
  assert.equal(normalizeInvoiceRef_("INV-12-345", "Right4"), "2345");
  assert.equal(formatInvoiceNoByRule_("CR-12345", "Right5"), "CN-12345");
  assert.equal(normalizeInvoiceRef_("CR-12345", "Right5"), "CN-12345");
});

test("Cat219 W2: extractStaleAlertSlotKey_ preserves multi-row retainer distinction (Cat27.6 contract)", () => {
  const k1 = extractStaleAlertSlotKey_(
    "invoiceStaleUnsentChanges",
    "[Confirmed] Row 48, Acme | Website (Project), Slot 1: £1,000.00, Date moved 01-May-26 -> 11-May-26"
  );
  const k2 = extractStaleAlertSlotKey_(
    "invoiceStaleUnsentChanges",
    "[Confirmed] Row 48, Acme | Website (Project), Slot 1: £1,000.00, Date moved 11-May-26 -> 21-May-26"
  );
  const k49 = extractStaleAlertSlotKey_(
    "invoiceStaleUnsentChanges",
    "[Confirmed] Row 49, Acme | Website (Retainer), Slot 1: £1,000.00, Date moved 01-May-26 -> 11-May-26"
  );
  assert.equal(k1, k2);
  assert.notEqual(k1, k49, "multi-row retainer rows must remain distinct per Cat27.6");
});

test("Cat219 W2: Structural invariants for Vault bypassL1, sequence locks, cron NX, bank matching, splits, alerts & EOM cross-check", () => {
  // B05a-01: Shared Xero bypassL1 forwarded
  const vaultSrc = readSrc("services/vaultService.js");
  assert.match(vaultSrc, /getSharedXeroGrant\(\{\s*bypassL1\s*\}\)/);

  // B05a-02: Sequence lock honors force and returns lockToken; callers check alreadyLocked
  const seqSrc = readSrc("services/automators/sequenceLockService.js");
  assert.match(seqSrc, /opts\?\.force\s*\?\s*await redisClient\.set\(rKey, candidateToken, \{ EX: ttlSecs \}\)/);
  assert.match(seqSrc, /lockToken:\s*rToken/);
  assert.match(seqSrc, /not_lock_owner/);

  const invAutoSrc = readSrc("services/automators/pureInvoiceAutomatorService.js");
  assert.match(invAutoSrc, /skippedLocked:\s*true/);
  assert.match(invAutoSrc, /if \(invLockHeld\)/);
  assert.match(invAutoSrc, /creditAdjustedMaxRem/);

  const crmAutoSrc = readSrc("services/automators/pureCrmAutomatorService.js");
  assert.match(crmAutoSrc, /skippedLocked:\s*true/);
  assert.match(crmAutoSrc, /if \(crmLockHeld\)/);

  // B05a-04: cron onlyMasterSync uses NX lock + token check
  const cronSrc = readSrc("pages/api/cron.js");
  assert.match(cronSrc, /redisClient\.set\(MASTER_SYNC_INFLIGHT_KEY, lockToken, \{ NX: true, EX: 180 \}\)/);

  // B05b-06: masterSyncEngine aligns 360_000 recovery lease & stamps last_crm_run after recompute
  const mseSrc = readSrc("services/masterSyncEngine.js");
  assert.match(mseSrc, /ageMs < 360_000/);

  // B06a-01: bankTransactionsService uses strict exact matching excluding tax reserve & non-cash
  const bankSrc = readSrc("services/bankTransactionsService.js");
  assert.match(bankSrc, /matchAccountListStrict_/);
  assert.match(bankSrc, /isTaxReserveAccount_/);
  assert.match(bankSrc, /monthRecByRow/);

  // B06b-HIGH-02: clearBankReconItemSplits resolves isQbPeriod from bank_recon_periods
  const splitSvcSrc = readSrc("services/bankReconRulesAndSplitsService.js");
  assert.match(splitSvcSrc, /const isQbPeriod = \/quick\/i\.test/);

  // B05b-01 & B05b-14: single-job partial allocation share preserved & skipBridgeInboundCheck passed
  const expAutoSrc = readSrc("services/automators/pureExpenseAutomatorService.js");
  assert.match(expAutoSrc, /hasPartialSingleJobShare/);
  assert.match(expAutoSrc, /skipBridgeInboundCheck:\s*true/);

  // B05b-04: Xero preflight includes CreditNotes
  const pfSrc = readSrc("services/accountingPreflightService.js");
  assert.match(pfSrc, /ACCRECCREDIT/);
  assert.match(pfSrc, /ACCPAYCREDIT/);

  // B05b-03 (revised v3.119): Xero ACCREC excludes VOIDED/DELETED only (retaining DRAFT for autoMatchDrafts & InvComp parity)
  const pullSrc = readSrc("services/nativeAccountingPullService.js");
  assert.match(pullSrc, /rawStatus === "VOIDED" \|\| rawStatus === "DELETED"\)/);
  assert.doesNotMatch(pullSrc, /rawStatus === "VOIDED" \|\| rawStatus === "DELETED" \|\| rawStatus === "DRAFT"/);
  assert.match(pullSrc, /isQuickBooksVoidedDoc_/);
  assert.match(pullSrc, /if \(rawAccount\.startsWith\("\[Item\]"\)\) return targetCodes\.length === 0;/);

  // B06b-HIGH-04 & B06a-05: ignored proactive alerts re-evaluated on worsening & synthetic hash delete fallback
  const relAlertsSrc = readSrc("services/relationalAlertsService.js");
  assert.match(relAlertsSrc, /existing\.status === "accepted" \|\| existing\.status === "ignored"/);
  assert.match(relAlertsSrc, /buildCompatFingerprintForPulseRow_\(r\)/);

  // B06a-02: fixed retainer direct_costs_mismatch carries period identifiers
  const proSrc = readSrc("services/proactiveEntityChecks.js");
  assert.match(proSrc, /retainerPeriodId:\s*matchedPeriod\.id/);
  assert.match(proSrc, /periodLabel:\s*periodLabelDc/);

  // B06a-06: eomCrossCheckService includes negative recharged expenses & sales and passes retainerPeriods
  const eomSrc = readSrc("services/eomCrossCheckService.js");
  assert.match(eomSrc, /Math\.abs\(rechAmt\) <= 0\.005/);
  assert.match(eomSrc, /Math\.abs\(sales\) <= 0\.005/);
  assert.match(eomSrc, /pulse_retainer_periods/);

  // B05b-09: pureOutgoingsAutomatorService passes tenantKeyInfo into buildReconTabsMapDirectlyFromBundle_
  const outgAutoSrc = readSrc("services/automators/pureOutgoingsAutomatorService.js");
  assert.match(outgAutoSrc, /function buildReconTabsMapDirectlyFromBundle_\(reconBundle,\s*tenantKeyInfo = null\)/);
  assert.match(outgAutoSrc, /Number\(tenantKeyInfo\?\.vat_rate\)/);
  assert.match(outgAutoSrc, /buildReconTabsMapDirectlyFromBundle_\(reconBundle,\s*repo\?\.tenantKeyInfo\)/);

  // B06b-MEDIUM-02 & B06b-MEDIUM-03: synthetic compat fallback helper & stale_unrecon_gap auto-resolve
  assert.match(relAlertsSrc, /async function findPulseAlertIdsBySyntheticCompatHashes_/);
  const proAdvSrc = readSrc("services/proactiveAdvisoryAndActionChecks.js");
  assert.match(proAdvSrc, /resolveSingleProactiveAlertInMemoryAndCache\(\{[\s\S]*?alertType:\s*"stale_unrecon_gap"/);

  // B05b-15: relationalAutomatorRepo core entity rollback compensation
  const repoSrc = readSrc("services/automators/relationalAutomatorRepo.js");
  assert.match(repoSrc, /rollbackCoreEntities_/);
});

test("Cat219 W2: selectEligibleStaleAutoLogAlerts_ preserves acked memory across unambiguous row shifts (B06a-04)", () => {
  const res = selectEligibleStaleAutoLogAlerts_({
    clientName: "Acme Ltd",
    autoLogType: "invoiceStaleUnsentChanges",
    activeEntries: [
      {
        line: "[Confirmed] Row 52, Acme | Website (Project), Slot 1: £1,000.00, Date moved 01-May-26 -> 11-May-26",
        ts: "2026-08-01T09:00:00Z",
      },
    ],
    delayDays: 0,
    existingMemoryRows: [
      {
        clientName: "Acme Ltd",
        alertType: "invoiceStaleUnsentChanges",
        fingerprintHash: "0000000000000000",
        status: "ignored",
        alertSummary: "[Confirmed] Row 48, Acme | Website (Project), Slot 1: £1,000.00, Date moved 01-May-26 -> 11-May-26",
        dataSnapshot: JSON.stringify({ timestamp: "2026-08-02T09:00:00Z", firstPushedAt: "2026-07-25T09:00:00Z" }),
      },
    ],
    nowMs: Date.parse("2026-08-10T09:00:00Z"),
  });
  assert.equal(res.length, 1);
  assert.equal(res[0].timestamp, "2026-08-02T09:00:00Z", "acknowledged timestamp from Row 48 must be preserved after shifting to Row 52");
});

test("Cat219 W2 (v3.119): Xero retains DRAFT ACCREC (cashPaid=0) & excludes VOIDED/DELETED; QBO excludes voided zero-total, keeps unsent & pre-cutoff open/paid invoices", async () => {
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();
  const xClientId = makeSyntheticUuid(21901);
  const qClientId = makeSyntheticUuid(21902);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        { id: xClientId, client_name: "Draft Xero Co", master_sheet_id: "m-219x", client_sheet_id: "c-219x", connector_pull_mode: "native", status: "Active", metadata: {} },
        { id: qClientId, client_name: "Void QBO Co", master_sheet_id: "m-219q", client_sheet_id: "c-219q", connector_pull_mode: "native", status: "Active", metadata: {} },
      ],
      tenant_key_info: [
        { client_id: xClientId, client_name: "Draft Xero Co", normalized_key: "draft_xero_co", accounting_tool: "Xero", xero_tenant_id: "xt-219", invoice_method: "Whole", fy_start_date: "2026-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 3, pl_categories: ["Sales"], accounting_category_mappings: { revenue: ["Sales"] } },
        { client_id: qClientId, client_name: "Void QBO Co", normalized_key: "void_qbo_co", accounting_tool: "QuickBooks", qbo_realm_id: "9341452100009999", invoice_method: "Whole", fy_start_date: "2026-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 3, pl_categories: ["Sales"], accounting_category_mappings: { revenue: ["Sales"] } },
      ],
      accounting_invoices: [],
    },
    supabaseOptions: { strictSchema: true },
  });
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();
  const resp = (body) => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.xero.com/api.xro/2.0/Invoices")) {
      return resp({
        Invoices: [
          { InvoiceID: "x-draft", Type: "ACCREC", InvoiceNumber: "INV-DRAFT", Contact: { Name: "Acme" }, DateString: "2026-05-01T00:00:00", DueDateString: "2026-05-31T00:00:00", Status: "DRAFT", SubTotal: 1000, TotalTax: 200, Total: 1200, AmountDue: 0, AmountPaid: 0, CurrencyCode: "GBP", CurrencyRate: 1 },
          { InvoiceID: "x-void", Type: "ACCREC", InvoiceNumber: "INV-VOID", Contact: { Name: "Acme" }, DateString: "2026-05-02T00:00:00", DueDateString: "2026-06-01T00:00:00", Status: "VOIDED", SubTotal: 500, TotalTax: 100, Total: 600, AmountDue: 0, AmountPaid: 0, CurrencyCode: "GBP", CurrencyRate: 1 },
          { InvoiceID: "x-del", Type: "ACCREC", InvoiceNumber: "INV-DEL", Contact: { Name: "Acme" }, DateString: "2026-05-03T00:00:00", DueDateString: "2026-06-02T00:00:00", Status: "DELETED", SubTotal: 400, TotalTax: 80, Total: 480, AmountDue: 0, AmountPaid: 0, CurrencyCode: "GBP", CurrencyRate: 1 },
          { InvoiceID: "x-old-open", Type: "ACCREC", InvoiceNumber: "INV-OLD-OPEN", Contact: { Name: "Acme" }, DateString: "2024-01-10T00:00:00", DueDateString: "2024-02-10T00:00:00", Status: "AUTHORISED", SubTotal: 300, TotalTax: 60, Total: 360, AmountDue: 360, AmountPaid: 0, CurrencyCode: "GBP", CurrencyRate: 1 },
        ],
      });
    }
    if (u.includes("api.xero.com/api.xro/2.0/CreditNotes")) {
      return resp({
        CreditNotes: [
          { CreditNoteID: "cn-void", Type: "ACCRECCREDIT", CreditNoteNumber: "CN-VOID", Contact: { Name: "Acme" }, DateString: "2026-05-04T00:00:00", Status: "VOIDED", SubTotal: 100, TotalTax: 20, Total: 120, RemainingCredit: 0, CurrencyCode: "GBP", CurrencyRate: 1 },
          { CreditNoteID: "cn-draft", Type: "ACCRECCREDIT", CreditNoteNumber: "CN-DRAFT", Contact: { Name: "Acme" }, DateString: "2026-05-05T00:00:00", Status: "DRAFT", SubTotal: 50, TotalTax: 10, Total: 60, RemainingCredit: 0, CurrencyCode: "GBP", CurrencyRate: 1 },
        ],
      });
    }
    if (u.includes("quickbooks.api.intuit.com") && u.includes("FROM%20Payment")) {
      return resp({ QueryResponse: { Payment: [{ Id: "pay-recent", TxnDate: "2026-05-10" }, { Id: "pay-old", TxnDate: "2024-02-01" }] } });
    }
    if (u.includes("quickbooks.api.intuit.com") && u.includes("FROM%20Invoice")) {
      return resp({
        QueryResponse: {
          Invoice: [
            { Id: "qb-void", DocNumber: "1865", TxnDate: "2026-05-01", DueDate: "2026-05-31", CustomerRef: { name: "Beta" }, TotalAmt: 0, Balance: 0, PrivateNote: "Voided", EmailStatus: "EmailSent", CurrencyRef: { value: "GBP" }, ExchangeRate: 1 },
            { Id: "qb-zero-ok", DocNumber: "1866", TxnDate: "2026-05-02", DueDate: "2026-06-01", CustomerRef: { name: "Beta" }, TotalAmt: 0, Balance: 0, PrivateNote: "100% goodwill discount", EmailStatus: "NotSet", CurrencyRef: { value: "GBP" }, ExchangeRate: 1 },
            { Id: "qb-unsent", DocNumber: "1867", TxnDate: "2026-05-03", DueDate: "2026-06-02", CustomerRef: { name: "Beta" }, TotalAmt: 1200, Balance: 1200, EmailStatus: "NotSet", TxnTaxDetail: { TotalTax: 200 }, CurrencyRef: { value: "GBP" }, ExchangeRate: 1 },
            { Id: "qb-old-open", DocNumber: "1001", TxnDate: "2024-01-05", DueDate: "2024-02-05", CustomerRef: { name: "Beta" }, TotalAmt: 500, Balance: 500, EmailStatus: "EmailSent", CurrencyRef: { value: "GBP" }, ExchangeRate: 1 },
            { Id: "qb-old-recent-paid", DocNumber: "1002", TxnDate: "2024-01-06", DueDate: "2024-02-06", CustomerRef: { name: "Beta" }, TotalAmt: 700, Balance: 0, EmailStatus: "EmailSent", LinkedTxn: [{ TxnType: "Payment", TxnId: "pay-recent" }], CurrencyRef: { value: "GBP" }, ExchangeRate: 1 },
            { Id: "qb-old-settled", DocNumber: "1003", TxnDate: "2024-01-07", DueDate: "2024-02-07", CustomerRef: { name: "Beta" }, TotalAmt: 800, Balance: 0, EmailStatus: "EmailSent", LinkedTxn: [{ TxnType: "Payment", TxnId: "pay-old" }], CurrencyRef: { value: "GBP" }, ExchangeRate: 1 },
          ],
        },
      });
    }
    return resp({ QueryResponse: {} });
  };

  const xRes = await pullNativeAccountingInvoices(
    { clientId: xClientId, clientName: "Draft Xero Co", masterSheetId: "m-219x", clientSheetId: "c-219x", connectorPullMode: "native" },
    { tokenOverride: { accessToken: "tok", tenantId: "xt-219" }, fetchImpl: mockFetch, persistToDb: true, sleepImpl: async () => {} }
  );
  assert.equal(xRes.success, true, xRes.lastError || JSON.stringify(xRes));
  const xRows = supabase.__getRows("accounting_invoices").filter((r) => r.client_id === xClientId);
  const xNums = xRows.map((r) => r.invoice_number).sort();
  assert.deepEqual(xNums, ["CN-DRAFT", "INV-DRAFT", "INV-OLD-OPEN"], "Xero must retain DRAFT & pre-cutoff open ACCREC and drop VOIDED/DELETED");
  const xDraft = xRows.find((r) => r.invoice_number === "INV-DRAFT");
  assert.equal(Number(xDraft.amount_paid), 0, "Xero DRAFT must always store amount_paid=0");
  assert.equal(Number(xDraft.amount_due), 1200, "Xero DRAFT must always store amount_due=total");

  const qRes = await pullNativeAccountingInvoices(
    { clientId: qClientId, clientName: "Void QBO Co", masterSheetId: "m-219q", clientSheetId: "c-219q", connectorPullMode: "native" },
    { tokenOverride: { accessToken: "tok", realmId: "9341452100009999" }, fetchImpl: mockFetch, persistToDb: true, sleepImpl: async () => {} }
  );
  assert.equal(qRes.success, true, qRes.lastError || JSON.stringify(qRes));
  const qRows = supabase.__getRows("accounting_invoices").filter((r) => r.client_id === qClientId);
  const qNums = qRows.map((r) => r.invoice_number).sort();
  assert.deepEqual(qNums, ["1001", "1002", "1866", "1867"], "QBO must drop Voided & old settled invoices while keeping zero-discount, unsent Draft, open & recently-paid");
  const qUnsent = qRows.find((r) => r.invoice_number === "1867");
  assert.equal(String(qUnsent.sent_to_contact), "false");
});

test("Cat219 W2 (v3.119): alertsParityWatchdog bridges orphaned acc_inv_no onto acc_inv UUID and reconcileClientPulseAlerts honors legacyCachedFingerprints", async () => {
  const cid = makeSyntheticUuid(21910);
  const jobId = makeSyntheticUuid(21911);
  const periodId = makeSyntheticUuid(21912);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        { id: cid, client_name: "Shadow Parity Co", master_sheet_id: "m-219p", client_sheet_id: "c-219p", status: "Active", alerts_exec_mode: "shadow", metadata: { alerts_exec_mode: "shadow" } },
      ],
      alert_memory: [
        {
          id: makeSyntheticUuid(21920),
          client_name: "Shadow Parity Co",
          alert_type: "invoiceDashboardDiscr",
          category: "discrepancy",
          status: "ignored",
          fingerprint_hash: "old-draft-fp",
          ignore_reason: "Draft",
          alert_summary: "Invoice 1178 • GBP4,905.00 • Acme • Draft",
          last_seen: "2026-10-01T00:00:00Z",
          data_snapshot: JSON.stringify({ alertType: "invoice", flagType: "invoiceDashboardDiscr", invoiceNo: "1178", status: "Draft", client: "Acme" }),
        },
      ],
      pulse_alerts: [
        {
          id: makeSyntheticUuid(21921),
          client_id: cid,
          client_name: "Shadow Parity Co",
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: "acc_inv:ad9da9ad-5c79-49cf-9dc1-b1ea3e4991d0",
          legacy_fingerprint_hash: "new-rv-fp",
          status: "ignored",
          ignore_reason: "Draft",
          alert_summary: "Invoice RV-1178 • GBP4,905.00 • Acme • Draft",
          payload: { invoiceNo: "1178" },
        },
      ],
    },
  });

  const parityRes = await verifyRelationalAlertsParity({ clientName: "Shadow Parity Co", supabase });
  assert.equal(parityRes.parityReport.mismatchClientsCount, 0, JSON.stringify(parityRes.parityReport.results));

  const recRes = await reconcileClientPulseAlerts(supabase, {
    clientId: cid,
    clientName: "Shadow Parity Co",
    hasActiveCrm: true,
    clientMeta: { expFreq: "1 hr", expAutoLastRunMs: Date.now() - 60 * 60 * 1000 },
    legacyCachedFingerprints: new Set(["split-cached-fp"]),
    sweepItems: [
      {
        clientName: "Shadow Parity Co",
        alertType: "direct_costs_mismatch",
        category: "proactive",
        alerts: [
          {
            alertType: "direct_costs_mismatch",
            jobUuid: jobId,
            retainerPeriodId: periodId,
            periodYm: "2026-08",
            periodLabel: "2026-08",
            _fingerprint: "split-cached-fp",
            _legacyFingerprint: "split-cached-fp",
            heading: "Direct costs mismatch",
            detail: "Yondr test",
          },
        ],
      },
    ],
  });
  assert.equal(recRes.skipped, false);
  const splitRow = supabase
    .__getRows("pulse_alerts")
    .find((r) => r.client_id === cid && r.alert_type === "direct_costs_mismatch");
  assert.ok(splitRow, "split direct_costs_mismatch row should be created");
  assert.equal(splitRow.status, "active", "newly split row matching legacy cached fingerprint must start active, not pending_automation");
});

test("Cat219 W2 (v3.120): fixed-retainer expense overflow folding, nested MIN() tax confirmation formula, and Excel CRM string trimming", async () => {
  // 1. Fixed-retainer expense-only overflow bucket (offset 3, 0 invoices after 3-expense offset 2) folds onto offset 2
  const sched = resolveFixedRetainerChildSchedule_({
    effectiveBuckets: [
      {
        rowOffset: 1,
        sheetRow: 41,
        invoices: [{ amountRaw: "4170", amountNum: 4170, rechargedNum: 0, invoiceRef: "INV-1", sendDateRaw: "26-Feb-26", status: "Paid" }],
        expenses: [{ amountRaw: "800", amountNum: 800, slotIndex: 0 }],
      },
      {
        rowOffset: 2,
        sheetRow: 42,
        invoices: [{ amountRaw: "7420.80", amountNum: 7420.8, rechargedNum: 0, invoiceRef: "INV-2", sendDateRaw: "31-Mar-26", status: "Paid" }],
        expenses: [
          { amountRaw: "800", amountNum: 800, slotIndex: 0 },
          { amountRaw: "200", amountNum: 200, slotIndex: 1 },
          { amountRaw: "800", amountNum: 800, slotIndex: 2 },
        ],
      },
      {
        rowOffset: 3,
        sheetRow: 43,
        invoices: [],
        expenses: [
          { amountRaw: "407", amountNum: 407, slotIndex: 0 },
          { amountRaw: "1815", amountNum: 1815, slotIndex: 1 },
        ],
      },
    ],
    feeBudget: 4170,
    startDate: new Date(Date.UTC(2026, 1, 1)),
    endDate: null,
    jobEndFinite: false,
    seriesInterval: 1,
    customerName: "Yondr | Editorial",
    periodsForJob: [
      { id: "p-feb", period_index: 0, period_ym: "2026-02", expected_direct_costs: 800, expected_revenue: 4170 },
      { id: "p-mar", period_index: 1, period_ym: "2026-03", expected_direct_costs: 4022, expected_revenue: 7420.8 },
    ],
  });
  assert.equal(sched.entries.length, 2, "expense-only continuation row must fold onto preceding 3-expense period");
  assert.equal(sched.entries[1].cb.expenses.length, 5, "all 5 expenses must be summed on the owning period");
  assert.equal(sched.entries[1].matchedPeriod?.period_ym, "2026-03");
  const dcAlerts = checkDirectCostsMismatchFromEntities_("Incredibble", {
    now: new Date(Date.UTC(2026, 11, 26)),
    relationalBundle: {
      confirmedJobs: [
        {
          id: "job-yondr",
          customer_name: "Yondr | Editorial",
          job_name: "Editorial work",
          job_type: "Retainer",
          revenue: 4170,
          direct_costs: 2250,
          start_date: "1-Feb-26",
          end_date: "31-Dec-2050",
          no_end_date: true,
          sheet_row_num: 40,
          sheet_child_row_count: 3,
          raw_scalars: {},
        },
      ],
      invoicesByJobId: new Map([
        [
          "job-yondr",
          [
            { id: "i1", row_offset: 1, slot_index: 0, amount: 4170, invoice_ref: "INV-1", send_date: "26-Feb-26", status: "Paid" },
            { id: "i2", row_offset: 2, slot_index: 0, amount: 7420.8, invoice_ref: "INV-2", send_date: "31-Mar-26", status: "Paid" },
          ],
        ],
      ]),
      expensesByJobId: new Map([
        [
          "job-yondr",
          [
            { id: "e1", row_offset: 1, slot_index: 0, amount: 800, received_date: "3-Mar-26", status: "Received" },
            { id: "e2", row_offset: 2, slot_index: 0, amount: 800, received_date: "26-Mar-26", status: "Received" },
            { id: "e3", row_offset: 2, slot_index: 1, amount: 200, received_date: "30-Mar-26", status: "Received" },
            { id: "e4", row_offset: 2, slot_index: 2, amount: 800, received_date: "26-Mar-26", status: "Received" },
            { id: "e5", row_offset: 3, slot_index: 0, amount: 407, received_date: "31-Mar-26", status: "Received" },
            { id: "e6", row_offset: 3, slot_index: 1, amount: 1815, received_date: "25-Mar-26", status: "Received" },
          ],
        ],
      ]),
      retainerPeriodsByJobId: new Map([
        [
          "job-yondr",
          [
            { id: "p-feb", period_index: 0, period_ym: "2026-02", direct_costs: 800, period_status: "active", metadata: { directCostOverridden: true } },
            { id: "p-mar", period_index: 1, period_ym: "2026-03", direct_costs: 4022, period_status: "active", metadata: { directCostOverridden: true } },
          ],
        ],
      ]),
    },
  });
  assert.equal(dcAlerts.length, 0, JSON.stringify(dcAlerts));

  // 2. Nested MIN(0,-Performance!...) inside Cash row 19 =IF(...) still parses confirmed fallback literal (-20097.63)
  const taxCid = makeSyntheticUuid(21950);
  const { supabase: taxSb } = resetOfflineHarness({
    supabaseSeed: {
      clients: [{ id: taxCid, client_name: "Nested Tax Co", status: "live", metadata: {} }],
      tenant_key_info: [
        {
          client_id: taxCid,
          client_name: "Nested Tax Co",
          normalized_key: "nested_tax_co",
          fy_start_date: "2026-09-01",
          tax_payment_method: "Standard",
          vat_payment_scheme: "Accrual",
          key_info_extra: { templateVersion: "v9.1" },
        },
      ],
      pulse_metric_series: [
        { id: makeSyntheticUuid(21951), client_id: taxCid, scenario_id: "base", statement_scope: "cashflow", metric_key: "R19", period_ym: "2027-05", numeric_value: -20097.63, text_value: "" },
        { id: makeSyntheticUuid(21952), client_id: taxCid, scenario_id: "base", statement_scope: "cashflow", metric_key: "R20", period_ym: "2027-05", numeric_value: 0, text_value: "" },
      ],
      pulse_cash_adjustments: [
        {
          id: makeSyntheticUuid(21953),
          client_id: taxCid,
          sheet_row_num: 19,
          sheet_col_idx: 10,
          period_ym: "2027-05",
          formula: '=if(KeyInfo!$B$10="Transfers",MIN(0,-Performance!N63),-20097.63)',
          raw_value: -20097.63,
          numeric_value: -20097.63,
        },
      ],
      pulse_tax_bills: [],
      pulse_vat_schedules: [],
    },
  });
  const taxAlerts = await checkUnconfiguredInitialTaxPlaceholders_({
    supabase: taxSb,
    clientId: taxCid,
    clientName: "Nested Tax Co",
    nowYm: "2026-12",
  });
  assert.equal(taxAlerts.length, 0, JSON.stringify(taxAlerts));

  // 3. Excel CRM pull trims leading/trailing whitespace on raw values strings while preserving floats
  const excelCid = makeSyntheticUuid(21960);
  resetOfflineHarness({
    supabaseSeed: {
      clients: [{ id: excelCid, client_name: "Excel Trim Co", master_sheet_id: "m-219e", client_sheet_id: "c-219e", connector_pull_mode: "native", status: "live", metadata: {} }],
      tenant_key_info: [{ client_id: excelCid, client_name: "Excel Trim Co", normalized_key: "excel_trim_co", crm_tool: "Excel" }],
    },
  });
  const kiExcel = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiExcel[0][1] = "Excel Trim Co";
  kiExcel[7][16] = "Excel"; // Q8
  kiExcel[35][23] = "drv-123"; // X36
  kiExcel[36][23] = "file-456"; // X37
  kiExcel[37][23] = "Pipeline"; // X38
  kiExcel[39][23] = "1"; // X40 header row
  kiExcel[40][23] = "Client,Job,Value,Start,End,Prob"; // X41
  const crmRes = await pullNativeCrmDeals(
    { clientId: excelCid, clientName: "Excel Trim Co", masterSheetId: "m-219e", clientSheetId: "c-219e", connectorPullMode: "native" },
    {
      tokenOverride: { accessToken: "tok-ms" },
      keyInfoOverride: kiExcel,
      existingGridOverride: [
        ["Client", "Job", "Value", "Start", "End", "Prob", "System ID (Do Not Edit)"],
        ["Channel 4 ", "Strategy ", 5833.333333, "1-Feb-27", "18-May-27", 0.5, "uuid-c4-1"],
      ],
      bridgeGridOverride: [
        ["Client", "Job", "Value", "Start", "End", "Prob", "System ID (Do Not Edit)"],
        ["Channel 4 ", "Strategy ", 5833.333333, "1-Feb-27", "18-May-27", 0.5, "uuid-c4-1"],
      ],
      persistToDb: false,
      fetchImpl: async () => {
        const payload = {
          values: [
            ["Client", "Job", "Value", "Start", "End", "Prob"],
            ["Channel 4 ", "Strategy ", 5833.333333, 46402, 46508, 0.5],
          ],
        };
        const raw = JSON.stringify(payload);
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => payload,
          text: async () => raw,
        };
      },
    }
  );
  assert.equal(crmRes.success, true, crmRes.lastError || JSON.stringify(crmRes));
  assert.equal(crmRes.dataChanged, true);
  assert.equal(crmRes.nextGrid[1][0], "Channel 4");
  assert.equal(crmRes.nextGrid[1][1], "Strategy");
  assert.equal(crmRes.nextGrid[1][2], 5833.333333);
});
