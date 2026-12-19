import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const { resetCashAdjustmentsSchemaStatusCache } = await import(
  "../../services/cashAdjustmentsSchemaStatus.js"
);
const { resetCashflowSnapshotsSchemaStatusCache } = await import(
  "../../services/cashflowSnapshotsSchemaStatus.js"
);
const {
  getCashflowReconData,
  shiftReconJobItemExpectedPaymentDate,
} = await import("../../services/cashflowReconService.js");
const { verifyClientCashflowInvariants } = await import(
  "../../services/cashflowInvariantsService.js"
);
const { invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateClientRelationalFinancialsCache } = await import(
  "../../services/relationalFinancialsService.js"
);
const { invalidateTenantKeyInfoCache } = await import(
  "../../services/tenantKeyInfoService.js"
);
const { setControlPlaneSource } = await import("../../services/supabaseClient.js");
const {
  computeLiveSignedCategoryActuals,
  formatReconCombinedNote,
  parseReconNoteParts,
  txMatchesMappedType,
  isNonCashAccountName,
  buildNextMonthIsoDate,
  normalizeLoadedUnreconItems,
  serializeUnreconItemsForSave,
} = await import("../../components/cash/recon/reconWorkflowUtils.js");
const {
  buildAlignedComparison,
  summarizeSettlementVariances,
} = await import("../../utils/cashflowComparisonHelpers.js");

function makeGuidedFixture({ extraInvoices = [], extraExpenses = [], extraOutgoings = [] } = {}) {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const seed = f.tables;
  seed.pulse_cash_adjustment_schedules = [];
  seed.pulse_cash_adjustment_items = [];
  seed.pulse_cashflow_snapshots = [];
  seed.pulse_tax_bills = [];
  seed.bank_recon_items = [];
  if (!seed.pulse_cash_bank_balances) seed.pulse_cash_bank_balances = [];
  seed.system_config = [
    ...(seed.system_config || []),
    { key: "control_plane_source", value: { mode: "supabase" } },
  ];

  const jobConf = seed.pulse_jobs.find((j) => j.tab_type === "confirmed");
  const baseInvoiceId = makeSyntheticUuid(9861);
  const paidInvoiceId = makeSyntheticUuid(9862);
  const dcExpenseId = makeSyntheticUuid(9863);

  seed.pulse_job_invoices = [
    {
      id: baseInvoiceId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobConf.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 5000,
      invoice_ref: "INV-2026-07",
      send_date: "2026-07-01",
      days_to_pay: 14,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: [5000, "INV-2026-07", "2026-07-01", 14, "Sent", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: paidInvoiceId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobConf.id,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 1200,
      invoice_ref: "INV-PAID-01",
      send_date: "2026-07-01",
      days_to_pay: 10,
      status: "Paid",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: [1200, "INV-PAID-01", "2026-07-01", 10, "Paid", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    ...extraInvoices,
  ];

  seed.pulse_job_expenses = [
    {
      id: dcExpenseId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jobConf.id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      description: "Subcontractor delivery fee",
      amount: 1000,
      vat_applicable: "Yes",
      received_date: "2026-07-01",
      days_to_pay: 14,
      status: "Authorised",
      external_app_id: "BILL-2026-07",
      is_placeholder: false,
      raw_cells: ["Subcontractor delivery fee", 1000, "Yes", "2026-07-01", 14, "Authorised", "BILL-2026-07"],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    ...extraExpenses,
  ];

  if (extraOutgoings.length > 0) {
    seed.pulse_outgoing_items = [...(seed.pulse_outgoing_items || []), ...extraOutgoings];
  }

  resetCashAdjustmentsSchemaStatusCache();
  resetCashflowSnapshotsSchemaStatusCache();
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  setControlPlaneSource("db");
  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("Sheets must not be called in pure_relational mode"),
  });

  return {
    ...f,
    sb: supabase,
    baseInvoiceId,
    paidInvoiceId,
    dcExpenseId,
  };
}

test("Cat156.1 Classic UI remains untouched while ToolsView mounts Classic | Guided workflow switcher defaulting to classic", () => {
  const reconTabSrc = fs.readFileSync(path.join(ROOT, "components/CashflowReconTab.jsx"), "utf8");
  const workbenchSrc = fs.readFileSync(path.join(ROOT, "components/CashflowWorkbenchView.jsx"), "utf8");
  const toolsViewSrc = fs.readFileSync(path.join(ROOT, "components/ToolsView.jsx"), "utf8");

  assert.ok(
    !reconTabSrc.includes("CashRoleExtensions"),
    "Classic CashflowReconTab must not import or mount CashRoleExtensions"
  );
  assert.ok(
    !reconTabSrc.includes("Open in adjustments drawer"),
    "Classic CashflowReconTab must not render composable drawer trigger copy"
  );
  assert.ok(
    !reconTabSrc.includes("onOpenComposableStack"),
    "Classic CashflowReconTab must not pass onOpenComposableStack"
  );
  assert.ok(
    !workbenchSrc.includes("onOpenComposableStack"),
    "Classic CashflowWorkbenchView must not accept onOpenComposableStack"
  );
  assert.ok(
    !workbenchSrc.includes("composableByPair"),
    "Classic CashflowWorkbenchView must not accept composableByPair"
  );

  assert.ok(
    toolsViewSrc.includes("GuidedCashflowReconView"),
    "ToolsView must mount GuidedCashflowReconView for the alternative workflow"
  );
  assert.ok(
    toolsViewSrc.includes("CashflowReconTab"),
    "ToolsView must keep Classic CashflowReconTab mounted"
  );
  assert.ok(
    toolsViewSrc.includes("pulse_cashflow_recon_workflow_mode"),
    "ToolsView must persist selected workflow mode in localStorage under pulse_cashflow_recon_workflow_mode"
  );
  assert.match(
    toolsViewSrc,
    /return\s+"classic"/,
    "ToolsView workflow mode must default to classic"
  );
});

test("Cat156.2 shiftReconJobItemExpectedPaymentDate shifts unpaid invoice timing in pure_relational mode and preserves invariants", async () => {
  const { sb, clientId, clientName, clientSheetId, baseInvoiceId } = makeGuidedFixture();

  const res = await shiftReconJobItemExpectedPaymentDate({
    clientSheetId,
    clientName,
    entityType: "invoice",
    entityUuid: baseInvoiceId,
    targetPaymentDate: "2026-08-15",
    userEmail: "manager@pulse.test",
  });

  assert.equal(res.success, true);
  assert.equal(res.entityType, "invoice");
  assert.equal(res.entityUuid, baseInvoiceId);
  assert.equal(res.newDaysToPay, 45);
  assert.equal(res.targetPaymentDate, "2026-08-15");

  const updated = sb
    .__getRows("pulse_job_invoices")
    .find((row) => row.id === baseInvoiceId);
  assert.equal(updated.days_to_pay, 45);
  assert.equal(updated.raw_cells[3], 45);
  assert.match(String(updated.cell_notes?.["3"] || ""), /2026-08-15/);
  assert.match(String(updated.cell_notes?.["3"] || ""), /45 days to pay/);

  const inv = await verifyClientCashflowInvariants({ supabase: sb, clientId, clientName });
  assert.equal(inv.ok, true, `Expected L10 invariants ok, got: ${inv.violations.join("; ")}`);
});

test("Cat156.3 shiftReconJobItemExpectedPaymentDate shifts unpaid direct cost timing and rejects paid items", async () => {
  const { sb, clientId, clientName, clientSheetId, dcExpenseId, paidInvoiceId } = makeGuidedFixture();

  const res = await shiftReconJobItemExpectedPaymentDate({
    clientSheetId,
    clientName,
    entityType: "direct_cost",
    entityUuid: dcExpenseId,
    targetPaymentDate: "2026-08-20",
    userEmail: "manager@pulse.test",
  });

  assert.equal(res.success, true);
  assert.equal(res.newDaysToPay, 50);

  const updatedDc = sb
    .__getRows("pulse_job_expenses")
    .find((row) => row.id === dcExpenseId);
  assert.equal(updatedDc.days_to_pay, 50);
  assert.equal(updatedDc.raw_cells[4], 50);
  assert.match(String(updatedDc.cell_notes?.["4"] || ""), /2026-08-20/);

  await assert.rejects(
    () =>
      shiftReconJobItemExpectedPaymentDate({
        clientSheetId,
        clientName,
        entityType: "invoice",
        entityUuid: paidInvoiceId,
        targetPaymentDate: "2026-08-15",
        userEmail: "manager@pulse.test",
      }),
    /Paid or completed items cannot/i
  );

  const paidAfter = sb
    .__getRows("pulse_job_invoices")
    .find((row) => row.id === paidInvoiceId);
  assert.equal(paidAfter.days_to_pay, 10, "Paid invoice must remain unchanged");

  const inv = await verifyClientCashflowInvariants({ supabase: sb, clientId, clientName });
  assert.equal(inv.ok, true, `Expected L10 invariants ok, got: ${inv.violations.join("; ")}`);
});

test("Cat156.4 getCashflowReconData exposes overheadScheduleItems and editable timing metadata in pure_relational mode", async () => {
  const { clientSheetId, masterSheetId, clientName } = makeGuidedFixture();

  const data = await getCashflowReconData({
    clientSheetId,
    masterSheetId,
    clientName,
    targetMonthKey: "2026-11",
    _forceMode: "relational",
  });

  assert.ok(Array.isArray(data.overheadScheduleItems), "Expected overheadScheduleItems array");
  if (data.overheadScheduleItems.length > 0) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(data.overheadScheduleItems[0], "cashScheduleMode"),
      "overheadScheduleItems entries must include cashScheduleMode"
    );
  }
  assert.ok(data.revenueBreakdown && typeof data.revenueBreakdown === "object", "Expected revenueBreakdown object");
  assert.ok(data.directCostsBreakdown && typeof data.directCostsBreakdown === "object", "Expected directCostsBreakdown object");
  assert.ok(Array.isArray(data.revenueBreakdown.pulseInvoices), "Expected revenueBreakdown.pulseInvoices array");
  assert.ok(Array.isArray(data.directCostsBreakdown.pulseDirectCosts), "Expected directCostsBreakdown.pulseDirectCosts array");
});

test("Cat156.5 Rule 11 & Rule 13 static guards on components/cash/recon/*", () => {
  const reconDir = path.join(ROOT, "components/cash/recon");
  const files = fs.readdirSync(reconDir).filter((f) => /\.(js|jsx)$/.test(f));
  assert.ok(files.length >= 6, "Expected modular guided recon component files");

  const forbiddenVisibleTerms = [
    /\bspreadsheet\b/i,
    /\bIMPORTRANGE\b/i,
    /\bDA1\b/,
    /\bCR2\b/,
    /\bPLComp\b/,
    /\bKeyInfo\b/,
    /\bworkbook\b/i,
    /\bClient sheet\b/i,
    /\bMaster sheet\b/i,
    /\bRecon sheet\b/i,
  ];

  for (const file of files) {
    const src = fs.readFileSync(path.join(reconDir, file), "utf8");
    for (const re of forbiddenVisibleTerms) {
      assert.ok(!re.test(src), `${file} contains forbidden spreadsheet reference matching ${re}`);
    }
  }

  const drawerSrc = fs.readFileSync(path.join(reconDir, "ReconTimingShiftDrawer.jsx"), "utf8");
  const step3Src = fs.readFileSync(path.join(reconDir, "ReconStep3CategoryReconciliation.jsx"), "utf8");
  assert.ok(drawerSrc.includes("useModalEscape("), "ReconTimingShiftDrawer must wire useModalEscape");
  assert.ok(step3Src.includes("useModalEscape("), "ReconStep3CategoryReconciliation must wire useModalEscape");

  const step1Src = fs.readFileSync(path.join(reconDir, "ReconStep1BalancesAndFeed.jsx"), "utf8");
  assert.ok(
    step1Src.includes("parse_unreconciled_items"),
    "Step 1 must use manual parse_unreconciled_items import (not raw API uncoded bank lines)"
  );
});

test("Cat156.6 reconWorkflowUtils computes signed actuals, round-trips notes, and detects non-cash accounts", () => {
  const txs = [
    { category: "Revenue", amount: 5000, isNonCash: false },
    { category: "Revenue", amount: -200, isNonCash: false },
    { category: "Outgoings", amount: -450, isNonCash: false },
    { category: "Outgoings", amount: -999, isNonCash: true },
  ];
  const actuals = computeLiveSignedCategoryActuals(txs);
  assert.equal(actuals.revenue, 4800);
  assert.equal(actuals.outgoings, -450);

  const combined = formatReconCombinedNote("Private audit memo", "Client explanation");
  assert.deepEqual(parseReconNoteParts(combined), {
    clientNote: "Client explanation",
    internalNote: "Private audit memo",
  });

  assert.equal(txMatchesMappedType({ category: "Direct Costs" }, "direct_costs"), true);
  assert.equal(txMatchesMappedType({ category: "VAT" }, "vat"), true);
  assert.equal(isNonCashAccountName("Depreciation Expense", ["Depreciation Expense"]), true);
  assert.equal(isNonCashAccountName("Office Rent", ["Depreciation Expense"]), false);
  assert.equal(buildNextMonthIsoDate("2027-01"), "2027-01-15");
});

test("Cat156.7 buildAlignedComparison and EditClientSelector contracts in Guided workflow", async () => {
  const guidedSrc = fs.readFileSync(path.join(ROOT, "components/cash/recon/GuidedCashflowReconView.jsx"), "utf8");
  const step3Src = fs.readFileSync(path.join(ROOT, "components/cash/recon/ReconStep3CategoryReconciliation.jsx"), "utf8");

  assert.ok(!guidedSrc.includes("buildAlignedComparison({"), "GuidedCashflowReconView must pass positional args to buildAlignedComparison");
  assert.ok(!step3Src.includes("buildAlignedComparison({"), "ReconStep3CategoryReconciliation must pass positional args to buildAlignedComparison");
  assert.ok(!/\b(?:aligned|revAligned|dcAligned)\??\.rows\b/.test(guidedSrc), "GuidedCashflowReconView must not read .rows from buildAlignedComparison result");
  assert.ok(!/\b(?:aligned|revAligned|dcAligned)\??\.rows\b/.test(step3Src), "ReconStep3CategoryReconciliation must not read .rows from buildAlignedComparison result");
  assert.ok(guidedSrc.includes("c?.clientName"), "GuidedCashflowReconView must unwrap client object from EditClientSelector");

  const { clientSheetId, masterSheetId, clientName } = makeGuidedFixture();
  const data = await getCashflowReconData({
    clientSheetId,
    masterSheetId,
    clientName,
    targetMonthKey: "2026-11",
    _forceMode: "relational",
  });

  const revAligned = buildAlignedComparison(
    data?.revenueBreakdown?.bankItems || [],
    data?.revenueBreakdown?.pulseInvoices || [],
    { type: "revenue" }
  );
  const contrAligned = buildAlignedComparison(
    data?.contractorsBreakdown?.bankItems || [],
    data?.contractorsBreakdown?.pulseContractors || [],
    { type: "contractors" }
  );
  const dcAligned = buildAlignedComparison(
    data?.directCostsBreakdown?.bankItems || [],
    data?.directCostsBreakdown?.pulseDirectCosts || [],
    { type: "direct_costs" }
  );

  for (const res of [revAligned, contrAligned, dcAligned]) {
    assert.ok(Array.isArray(res.matchedPairs));
    assert.ok(Array.isArray(res.unmatchedBank));
    assert.ok(Array.isArray(res.unmatchedPulse));
    assert.ok(Array.isArray(res.variancePairs));
  }

  const revVar = summarizeSettlementVariances(revAligned, "revenue");
  const contrVar = summarizeSettlementVariances(contrAligned, "contractors");
  const dcVar = summarizeSettlementVariances(dcAligned, "direct_costs");
  assert.ok(Array.isArray(revVar.items));
  assert.ok(Array.isArray(contrVar.items));
  assert.ok(Array.isArray(dcVar.items));
});

test("Cat156.8 Guided recon closing balances, Pulse dates, default all-txns filter, unreconciled normalization, and per-account stepper", () => {
  const normalized = normalizeLoadedUnreconItems(
    [
      { category: "461 - Subscriptions", amount: -120, date: "2026-11-15", payee: "Slack" },
      { category: "Depreciation", amount: -50, date: "2026-11-15", payee: "Asset", isNonCash: true },
    ],
    { nonCashAccounts: ["Amex"], defaultAccount: "Current Account" }
  );
  assert.equal(normalized[0].category, "Outgoings");
  assert.equal(normalized[0].cashflowCategory, "Outgoings");
  assert.equal(normalized[0].plCategory, "461 - Subscriptions");
  assert.equal(normalized[0].accountName, "Current Account");
  assert.equal(normalized[1].isNonCash, true);
  assert.equal(normalized[1].cashflowCategory, "");
  assert.equal(normalized[1].plCategory, "Depreciation");

  const actuals = computeLiveSignedCategoryActuals(normalized);
  assert.equal(actuals.outgoings, -120, "Cash unreconciled P&L item must count under Outgoings");

  const serialized = serializeUnreconItemsForSave(normalized);
  assert.equal(serialized[0].category, "461 - Subscriptions");
  assert.equal(serialized[1].category, "Depreciation");

  const adjApiSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/cash-adjustments.js"), "utf8");
  assert.ok(adjApiSrc.includes("cell?.bankBreakdown") || adjApiSrc.includes("?.bankBreakdown"), "cash-adjustments API must extract Row 36 cell bankBreakdown");
  assert.ok(adjApiSrc.includes("cashData?.bankAccounts"), "cash-adjustments API must fall back to cashData.bankAccounts");

  const reconDir = path.join(ROOT, "components/cash/recon");
  for (const file of [
    "ReconStep1BalancesAndFeed.jsx",
    "ReconStep2TransactionsTable.jsx",
    "ReconStep3CategoryReconciliation.jsx",
    "ReconTimingShiftDrawer.jsx",
  ]) {
    const src = fs.readFileSync(path.join(reconDir, file), "utf8");
    assert.ok(src.includes("formatDateDMmmYy("), `${file} must format dates with formatDateDMmmYy`);
  }

  const step1Src = fs.readFileSync(path.join(reconDir, "ReconStep1BalancesAndFeed.jsx"), "utf8");
  assert.ok(step1Src.includes("Account {activeAccountIdx + 1} of {guidedAccounts.length}"), "Step 1 must display per-account stepper counter");
  assert.ok(step1Src.includes("No unreconciled lines for"), "Step 1 must prompt user to confirm no unreconciled lines per account");

  const step2Src = fs.readFileSync(path.join(reconDir, "ReconStep2TransactionsTable.jsx"), "utf8");
  assert.ok(step2Src.includes('useState("all")'), "Step 2 must default filterMode to 'all' so existing transactions are visible");
});

test("Cat156.9 Deep audit regression guards: earlier-than-anchor rejection, isComplete, allowEmpty, fingerprints, and split snapshots", async () => {
  const { sb, clientName, clientSheetId, baseInvoiceId } = makeGuidedFixture();

  await assert.rejects(
    () =>
      shiftReconJobItemExpectedPaymentDate({
        clientSheetId,
        clientName,
        entityType: "invoice",
        entityUuid: baseInvoiceId,
        targetPaymentDate: "2026-06-15",
        userEmail: "manager@pulse.test",
      }),
    /cannot be earlier than the invoice send date/i
  );
  const unchanged = sb.__getRows("pulse_job_invoices").find((r) => r.id === baseInvoiceId);
  assert.equal(unchanged.days_to_pay, 14, "Rejected date shift must not mutate days_to_pay");

  const step4Src = fs.readFileSync(path.join(ROOT, "components/cash/recon/ReconStep4CloseAndPush.jsx"), "utf8");
  assert.ok(step4Src.includes("isComplete: true"), "Step 4 must send isComplete: true on finalise");
  assert.ok(step4Src.includes("isComplete: false"), "Step 4 must send isComplete: false on unlock");
  assert.ok(!step4Src.includes("isReady:"), "Step 4 must not send wrong isReady key");
  assert.ok(step4Src.includes("requiresFormulaOverride"), "Step 4 must check requiresFormulaOverride");
  assert.ok(step4Src.includes("effectiveWorkMonthKey"), "Step 4 must derive workMonthKey from reconData.targetMonthKey");

  const guidedSrc = fs.readFileSync(path.join(ROOT, "components/cash/recon/GuidedCashflowReconView.jsx"), "utf8");
  assert.ok(guidedSrc.includes("allowEmpty: true"), "GuidedCashflowReconView handleResetMonth must pass allowEmpty: true");
  assert.ok(guidedSrc.includes("effectiveMonthKey === baseTargetMonthKey"), "GuidedCashflowReconView must scope linkedTask to current EoM month");

  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/api/triage.js"), "utf8");
  assert.ok(triageSrc.includes("unreconciledFingerprints: Array.isArray(unreconciledFingerprints)"), "triage.js must forward unreconciledFingerprints");
  assert.ok(triageSrc.includes("allowEmpty: Boolean(allowEmpty)"), "triage.js must forward allowEmpty to syncReconBankTransactions");

  const step3Src = fs.readFileSync(path.join(ROOT, "components/cash/recon/ReconStep3CategoryReconciliation.jsx"), "utf8");
  assert.ok(step3Src.includes("corpBaseSnapshot: corpBaseVal"), "Step 3 split transfer must include corpBaseSnapshot");
  assert.ok(step3Src.includes("vatBaseSnapshot: vatBaseVal"), "Step 3 split transfer must include vatBaseSnapshot");
  assert.ok(step3Src.includes("alloc.corpSuggestedCarryOver"), "Step 3 split transfer must use alloc.corpSuggestedCarryOver");
});
