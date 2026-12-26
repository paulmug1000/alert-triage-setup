import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expandSplitTemplateForSignedAmount } from "../../utils/bankReconRulesAndLearningEngine.js";
import { performTransactionsUpdate } from "../../services/reconTransactionsMerge.js";
import { formatInvoiceNoByRule_ } from "../../services/invoiceMatchingHelpers.js";
import { normalizeInvoiceRef_ } from "../../services/nativeInvoiceAutomatorService.js";
import { extractStaleAlertSlotKey_, selectEligibleStaleAutoLogAlerts_ } from "../../services/triageSweepService.js";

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

  // B05b-03: Xero ACCREC excludes VOIDED/DELETED/DRAFT
  const pullSrc = readSrc("services/nativeAccountingPullService.js");
  assert.match(pullSrc, /rawStatus === "VOIDED" \|\| rawStatus === "DELETED" \|\| rawStatus === "DRAFT"/);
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
