import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizeApPaymentRunConfig,
  computeScheduledApRunDateYmd,
  resolveExpensePaymentDates,
  formatExpensePaymentDateSourceShortLabel,
} from "../../utils/expensePaymentDateEngine.js";
import {
  buildJobExpenseTimingPatch,
  extractJobExpenseTimingMeta,
  computeUnallocatedDirectCostRemainder,
  resolvePartialDirectCostAssignmentWrite,
  buildDirectCostLineIdsDbPatch,
  extractDirectCostLineIds,
  preserveContractorEntriesPhase1Meta,
} from "../../services/apTimingAndAllocationsSchemaStatus.js";
import { syncOutgoingsContractorEntriesForCells_ } from "../../services/relationalWorkspaceOutgoingsService.js";
import { extractFixedRetainerPeriodsForJob } from "../../services/phase8BridgeLayoutService.js";
import {
  computeCommitmentMonthlyAmount,
  buildCommitmentPlaceholderAppId,
  materializeContractorCommitmentEntries,
  reconcileClientContractorCommitments,
} from "../../services/contractorCommitmentsService.js";
import { evaluateRelationalDirDomain } from "../../services/relationalComparisonEngine.js";
import { isPlaceholderExpenseId_ } from "../../services/nativeExpenseAutomatorService.js";
import { compileWeeklyCashflowModel } from "../../services/weeklyCashflowEngine.js";
import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";

test("Cat200.1: resolveExpensePaymentDates precedence, weekend grace, lapsed override & payment runs", () => {
  // 1. Weekly Friday payment run snaps Tuesday due date forward to Friday
  const weeklyCfg = normalizeApPaymentRunConfig({ mode: "weekly_weekday", weekday: 5 });
  assert.equal(computeScheduledApRunDateYmd("2026-12-08", weeklyCfg), "2026-12-11"); // Tue -> Fri
  assert.equal(computeScheduledApRunDateYmd("2026-12-11", weeklyCfg), "2026-12-11"); // Fri stays Fri

  // 2. Monthly payment run clamps 31st to end-of-month in February
  const monthlyCfg = normalizeApPaymentRunConfig({ mode: "monthly_days", monthDays: [15, 31] });
  assert.equal(computeScheduledApRunDateYmd("2027-02-20", monthlyCfg), "2027-02-28");
  assert.equal(computeScheduledApRunDateYmd("2027-02-10", monthlyCfg), "2027-02-15");

  // 3. Actual paid wins over everything and clears overdue
  const paidRes = resolveExpensePaymentDates({
    status: "Paid",
    receivedDateYmd: "2026-11-01",
    acctDueDateYmd: "2026-12-01",
    acctPaidDateYmd: "2026-12-05",
    overridePaymentDateYmd: "2026-12-20",
    overrideNote: "Was rescheduled",
    todayYmd: "2026-12-15",
  });
  assert.equal(paidRes.paymentDateSource, "actual");
  assert.equal(paidRes.effectivePaymentDateYmd, "2026-12-05");
  assert.equal(paidRes.isOverdue, false);

  // 4. Active Friday override inside Mon grace window clamps to todayYmd without lapsing
  const graceRes = resolveExpensePaymentDates({
    status: "Received",
    receivedDateYmd: "2026-11-01",
    acctDueDateYmd: "2026-12-01",
    overridePaymentDateYmd: "2026-12-11", // Friday
    overrideNote: "Agreed run",
    todayYmd: "2026-12-14", // Monday (within Fri+3 grace)
  });
  assert.equal(graceRes.overrideStatus, "active");
  assert.equal(graceRes.hasActiveOverride, true);
  assert.equal(graceRes.paymentDateSource, "override");
  assert.equal(graceRes.effectivePaymentDateYmd, "2026-12-14");
  assert.equal(graceRes.isOverdue, true); // Strictly vs terms due 2026-12-01

  // 5. Override past grace window lapses while preserving note/date and rolls forward
  const lapsedRes = resolveExpensePaymentDates({
    status: "Received",
    receivedDateYmd: "2026-11-01",
    acctDueDateYmd: "2026-12-01",
    overridePaymentDateYmd: "2026-12-11", // Friday (grace deadline 2026-12-14)
    overrideNote: "Deferred to Fri",
    todayYmd: "2026-12-15", // Tuesday -> lapsed!
    stalePushDays: 7,
  });
  assert.equal(lapsedRes.overrideStatus, "lapsed");
  assert.equal(lapsedRes.hasLapsedOverride, true);
  assert.equal(lapsedRes.paymentDateSource, "lapsed_override_rolled");
  assert.equal(lapsedRes.overridePaymentDateYmd, "2026-12-11");
  assert.equal(lapsedRes.overrideNote, "Deferred to Fri");
  assert.equal(lapsedRes.effectivePaymentDateYmd, "2026-12-22");
  assert.equal(formatExpensePaymentDateSourceShortLabel("lapsed_override_rolled"), "Missed plan");
  assert.equal(formatExpensePaymentDateSourceShortLabel("scheduled_run"), "Payment run");
  assert.equal(formatExpensePaymentDateSourceShortLabel("override"), "Custom");
});

test("Cat200.2: pre-0073 JSONB fallbacks vs typed 0073 patches", () => {
  const meta = {
    termsDueDate: "2026-12-31",
    termsDaysToPay: 30,
    overridePaymentDate: "2027-01-10",
    overrideNote: "Next run",
    overrideStatus: "active",
    overrideSetBy: "ops@example.com",
    overrideSetAt: "2026-12-20T10:00:00.000Z",
    paymentDateSource: "override",
  };
  const fallbackPatch = buildJobExpenseTimingPatch(meta, { typedReady: false, existingFieldNotes: { foo: "bar" } });
  assert.ok(fallbackPatch.field_notes?._paymentTiming);
  assert.equal(fallbackPatch.field_notes.foo, "bar");
  const extractedFb = extractJobExpenseTimingMeta({ field_notes: fallbackPatch.field_notes });
  assert.equal(extractedFb.overridePaymentDate, "2027-01-10");
  assert.equal(extractedFb.paymentDateSource, "override");

  const typedPatch = buildJobExpenseTimingPatch(meta, { typedReady: true });
  assert.equal(typedPatch.override_payment_date, "2027-01-10");
  assert.equal(typedPatch.terms_days_to_pay, 30);

  const linePatchFb = buildDirectCostLineIdsDbPatch(
    { accounting_line_ids: ["L1", "L2", "L1"] },
    { typedReady: false, existingFieldNotes: {} }
  );
  assert.deepEqual(extractDirectCostLineIds({ field_notes: linePatchFb.field_notes }), ["L1", "L2"]);
  const linePatchTyped = buildDirectCostLineIdsDbPatch(
    { accounting_line_ids: ["L1", "L2"] },
    { typedReady: true, existingFieldNotes: linePatchFb.field_notes }
  );
  assert.deepEqual(linePatchTyped.accounting_line_ids, ["L1", "L2"]);
  assert.equal(linePatchTyped.field_notes._lineAllocations, undefined);
});

test("Cat200.3: multi-target bill split remainder and DirComp £0.00 parity", () => {
  const billLines = [
    { lineId: "L1", amountGbp: 1000 },
    { lineId: "L2", amountGbp: 1200 },
    { lineId: "L3", amountGbp: 800 },
  ];
  const initialPlacements = [{ amount: 1000, accounting_line_ids: ["L1"] }];
  const rem = computeUnallocatedDirectCostRemainder(3000, initialPlacements, billLines);
  assert.equal(rem.hasRemainder, true);
  assert.equal(rem.placedSum, 1000);
  assert.equal(rem.remainingAmount, 2000);
  assert.deepEqual(rem.unallocatedLineIds, ["L2", "L3"]);

  const partial = resolvePartialDirectCostAssignmentWrite({
    authItem: { amount: 3000, billLines },
    reqItem: { amount: 1200, lineIds: ["L2"] },
    allPlacements: initialPlacements,
  });
  assert.equal(partial.allowed, true);
  assert.equal(partial.amount, 1200);
  assert.deepEqual(partial.lineIds, ["L2"]);

  // DirComp reconciles 1 canonical bill split across Job A (£1000) + Job B (£1200) + Overhead (£800) with 0 discrepancy
  const canonicalId = "bill-split-001";
  const dirRes = evaluateRelationalDirDomain({
    clientId: "c1",
    clientName: "Demo Co",
    masterBundle: {
      tenantKeyInfo: {
        fy_start_date: "2026-04-01",
        vat_rate: 0.2,
        direct_costs_mode: "Contractors",
        contractor_categories: ["Contractors"],
        passthrough_categories: ["Direct Costs"],
        accounting_tool: "Xero",
      },
      config: { jnl_headers: [] },
      accountingDirectCosts: [
        {
          id: "adc-1",
          external_id: canonicalId,
          txn_date: "2026-10-15",
          supplier_name: "Multi Supplier",
          description: "Split bill",
          net_amount: 3000,
          vat_amount: 600,
          gross_amount: 3600,
          account_name: "Direct Costs",
          status: "AUTHORISED",
          sort_order: 1,
        },
      ],
    },
    dirCompSeed: [
      [],
      ["All", "", "", "", true, "Xero conv"],
      [],
      [],
      [],
    ],
    entityInputs: {
      preferEntityInputs: true,
      tenantKeyInfo: {
        fy_start_date: "2026-04-01",
        vat_rate: 0.2,
        direct_costs_mode: "Contractors",
        contractor_categories: ["Contractors"],
        passthrough_categories: ["Direct Costs"],
        accounting_tool: "Xero",
      },
      confirmedJobs: [
        { id: "j1", customer_name: "Client A", job_name: "Job 1", project_code: "J1", sheet_row_num: 2 },
        { id: "j2", customer_name: "Client B", job_name: "Job 2", project_code: "J2", sheet_row_num: 3 },
      ],
      expensesByJobId: new Map([
        ["j1", [{ id: "e1", job_id: "j1", description: "Line 1", amount: 1000, vat_applicable: "Yes", received_date: "2026-10-15", days_to_pay: 30, status: "Received", external_app_id: canonicalId, row_offset: 0, slot_index: 0 }]],
        ["j2", [{ id: "e2", job_id: "j2", description: "Line 2", amount: 1200, vat_applicable: "Yes", received_date: "2026-10-15", days_to_pay: 30, status: "Received", external_app_id: canonicalId, row_offset: 0, slot_index: 0 }]],
      ]),
      outgoingItems: [],
      contractorEntries: [],
      directCostOverheadAllocations: [
        {
          target_domain: "outgoing_overhead",
          external_app_id: canonicalId,
          outgoing_item_name: "Software",
          description: "Line 3 overhead",
          net_amount: 800,
          vat_amount: 160,
          gross_amount: 960,
          period_ym: "2026-10",
          received_date: "2026-10-15",
          status: "Received",
        },
      ],
    },
  });
  assert.equal(dirRes.rightBaseRows.length, 3, "Job A + Job B + Overhead legs must all enter DirComp right side");
  assert.equal(dirRes.leftEvalRows.length, 1);
  const [xAppId, , , , abGross, acNet, adVat] = dirRes.leftEvalRows[0].compareCells;
  const [aoMissing, apSplit, , arNetMis, asVatMis, atRecMis, auPayMis, avStatusMis] = dirRes.leftEvalRows[0].flagCells;
  assert.equal(xAppId, canonicalId);
  assert.equal(abGross, 3600);
  assert.equal(acNet, 3000);
  assert.equal(adVat, 600);
  assert.equal(aoMissing, "", "no missing flag");
  assert.equal(apSplit, 1, "split indicator flags multi-row bill for audit while summing all legs");
  assert.equal(arNetMis, "", "net sums exactly to £3,000.00 (£0.00 discrepancy)");
  assert.equal(asVatMis, "", "VAT sums exactly to £600.00 (£0.00 discrepancy)");
  assert.equal(atRecMis, "", "received date matches");
  assert.equal(auPayMis, "", "unpaid overhead leg does not fabricate a paid date mismatch");
  assert.equal(avStatusMis, "", "status matches");
});

test("Cat200.4: contractor commitments materialize open months only & respect real bills", async () => {
  assert.equal(computeCommitmentMonthlyAmount({ commitment_type: "day_rate", day_rate: 500, days_per_month: 8 }), 4000);
  assert.equal(computeCommitmentMonthlyAmount({ commitment_type: "fixed_monthly", monthly_amount: 3250 }), 3250);
  assert.equal(isPlaceholderExpenseId_(buildCommitmentPlaceholderAppId("abcdef12-3456", "2027-01")), true);

  const clientId = "11111111-1111-4111-8111-111111111111";
  const outgId = "22222222-2222-4222-8222-222222222222";
  const sb = createInMemorySupabase(
    {
      clients: [{ id: clientId, client_name: "Demo Co", normalized_key: "demo_co", status: "Active" }],
      pulse_outgoing_items: [{
        id: outgId,
        client_id: clientId,
        client_name: "Demo Co",
        section: "contractor",
        name: "Jane Freelancer",
        sheet_row_num: 13,
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Next",
        monthly_ym_amounts: {},
        metadata: {},
      }],
      pulse_contractor_commitments: [{
        id: "33333333-3333-4333-8333-333333333333",
        client_id: clientId,
        client_name: "Demo Co",
        outgoing_item_id: outgId,
        supplier_match_name: "Jane",
        title: "Jane retainer",
        commitment_type: "day_rate",
        day_rate: 400,
        days_per_month: 5,
        monthly_amount: 2000,
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_lag_days: 30,
        start_ym: "2026-11",
        end_ym: "2027-02",
        is_active: true,
        notes: "",
      }],
      pulse_contractor_entries: [
        // Real bill already covers 2027-01 completely
        {
          id: "44444444-4444-4444-8444-444444444444",
          client_id: clientId,
          client_name: "Demo Co",
          outgoing_item_id: outgId,
          entry_type: "bill",
          period_ym: "2027-01",
          block_order: 0,
          external_app_id: "xero-bill-999",
          amount: 2000,
          status: "Received",
          received_date: "31-Jan-27",
          payment_date: "02-Mar-27",
          description: "Jane invoice Jan",
          is_placeholder: false,
          raw_block: "{App ID: xero-bill-999}{Amt: 2000.00}{Status: Received}{Rec date: 31-Jan-27}{Pay date: 02-Mar-27}{Description: Jane invoice Jan}",
        },
      ],
    },
    { strictSchema: true }
  );

  const res = await materializeContractorCommitmentEntries({
    supabase: sb,
    clientId,
    clientName: "Demo Co",
    outgoingItemId: outgId,
    reconciledThroughYm: "2026-11", // Nov closed -> untouched; Jan covered by real bill -> only Dec & Feb get placeholders!
    fyCalendar: {
      months: [
        { ym: "2026-11" },
        { ym: "2026-12" },
        { ym: "2027-01" },
        { ym: "2027-02" },
      ],
    },
  });

  assert.equal(res.placeholdersCreated, 2);
  assert.deepEqual(res.touchedMonths, ["2026-12", "2027-02"]);
  const { data: rows } = await sb
    .from("pulse_contractor_entries")
    .select("period_ym, amount, external_app_id, is_placeholder, raw_block")
    .eq("client_id", clientId)
    .order("period_ym", { ascending: true });
  const byYm = new Map(rows.map((r) => [r.period_ym, r]));
  assert.equal(byYm.has("2026-11"), false); // Closed month never touched
  assert.equal(byYm.get("2026-12").amount, 2000);
  assert.match(byYm.get("2026-12").external_app_id, /^PLACE-COMMIT-/);
  assert.match(byYm.get("2026-12").raw_block, /\{Amt: 2000\.00\}/);
  assert.equal(byYm.get("2027-01").external_app_id, "xero-bill-999"); // Real bill untouched
  assert.equal(byYm.get("2027-02").amount, 2000);
});

test("Cat200.5: compileWeeklyCashflowModel honours AP payment-date override and payment run", () => {
  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-12-01",
    openingBalance: 50000,
    vatRate: 0.2,
    defaultDaysToPay: 30,
    apPaymentRunConfig: { mode: "weekly_weekday", weekday: 5 }, // Fridays
    jobs: [{ id: "j1", tab_type: "confirmed", customer_name: "Acme", job_name: "Build" }],
    jobExpenses: [
      {
        id: "e1",
        job_id: "j1",
        description: "Custom date supplier",
        amount: 1000,
        vat_applicable: "Yes",
        received_date: "2026-11-10",
        days_to_pay: 30,
        status: "Received",
        override_payment_date: "2026-12-18",
        override_note: "Agreed",
        override_status: "active",
      },
      {
        id: "e2",
        job_id: "j1",
        description: "Run snapped supplier",
        amount: 500,
        vat_applicable: "No",
        received_date: "2026-11-08", // +30d = 2026-12-08 (Tue) -> snaps to 2026-12-11 (Fri)
        days_to_pay: 30,
        status: "Received",
      },
    ],
  });

  const allEvents = model.weeks.flatMap((w) => w.items || []);
  const customEvt = allEvents.find((e) => e.id === "jexp_e1");
  const snappedEvt = allEvents.find((e) => e.id === "jexp_e2");
  assert.ok(customEvt);
  assert.equal(customEvt.dateYmd, "2026-12-18");
  assert.equal(customEvt.paymentDateSource, "override");
  assert.ok(snappedEvt);
  assert.equal(snappedEvt.dateYmd, "2026-12-11");
  assert.equal(snappedEvt.paymentDateSource, "scheduled_run");
});

test("Cat200.6: reconcileClientContractorCommitments supports dryRun, multi-contractor sync & empty no-op", async () => {
  const clientId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const outg1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const outg2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const emptyClientId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  const sb = createInMemorySupabase(
    {
      clients: [
        { id: clientId, client_name: "Demo Co", normalized_key: "demo_co", status: "Active" },
        { id: emptyClientId, client_name: "Empty Co", normalized_key: "empty_co", status: "Active" },
      ],
      pulse_outgoing_items: [
        { id: outg1, client_id: clientId, client_name: "Demo Co", section: "contractor", name: "Alice", sheet_row_num: 13, vat_applicable: "Yes", invoice_timing: "Curr", payment_timing: "Next", monthly_ym_amounts: {}, metadata: {} },
        { id: outg2, client_id: clientId, client_name: "Demo Co", section: "contractor", name: "Bob", sheet_row_num: 14, vat_applicable: "No", invoice_timing: "Curr", payment_timing: "Next", monthly_ym_amounts: {}, metadata: {} },
      ],
      pulse_contractor_commitments: [
        { id: "11111111-aaaa-4111-8111-111111111111", client_id: clientId, client_name: "Demo Co", outgoing_item_id: outg1, supplier_match_name: "Alice", title: "Alice retainer", commitment_type: "fixed_monthly", monthly_amount: 1500, vat_applicable: "Yes", invoice_timing: "Curr", payment_lag_days: 30, start_ym: "2027-01", end_ym: "2027-02", is_active: true, notes: "" },
        { id: "22222222-bbbb-4222-8222-222222222222", client_id: clientId, client_name: "Demo Co", outgoing_item_id: outg2, supplier_match_name: "Bob", title: "Bob days", commitment_type: "day_rate", day_rate: 500, days_per_month: 2, monthly_amount: 1000, vat_applicable: "No", invoice_timing: "Curr", payment_lag_days: 15, start_ym: "2027-01", end_ym: "2027-01", is_active: true, notes: "" },
      ],
      pulse_contractor_entries: [],
      pulse_nb_to_find: [],
    },
    { strictSchema: true }
  );

  // Fast no-op when a client has zero active commitments
  const emptyRes = await reconcileClientContractorCommitments({ clientId: emptyClientId, clientName: "Empty Co", supabase: sb });
  assert.equal(emptyRes.placeholdersCreated, 0);
  assert.equal(emptyRes.touchedOutgoingItems, 0);

  // dryRun reports exact changes without mutating pulse_contractor_entries
  const dryRes = await reconcileClientContractorCommitments({ clientId, clientName: "Demo Co", supabase: sb, dryRun: true });
  assert.equal(dryRes.placeholdersCreated, 3);
  assert.equal(dryRes.touchedOutgoingItems, 2);
  const { data: afterDry } = await sb.from("pulse_contractor_entries").select("id").eq("client_id", clientId);
  assert.equal((afterDry || []).length, 0);

  // Real apply writes all 3 placeholders across both contractors
  const liveRes = await reconcileClientContractorCommitments({ clientId, clientName: "Demo Co", supabase: sb, dryRun: false });
  assert.equal(liveRes.placeholdersCreated, 3);
  assert.equal(liveRes.touchedOutgoingItems, 2);
  const { data: afterLive } = await sb.from("pulse_contractor_entries").select("outgoing_item_id, period_ym, amount").eq("client_id", clientId);
  assert.equal((afterLive || []).length, 3);

  // Second run is idempotent (0 changes)
  const secondRes = await reconcileClientContractorCommitments({ clientId, clientName: "Demo Co", supabase: sb, dryRun: false });
  assert.equal(secondRes.placeholdersCreated, 0);
  assert.equal(secondRes.placeholdersUpdated, 0);
  assert.equal(secondRes.placeholdersRemoved, 0);
});

test("Cat200.7: unified modal wiring, open permissions, note projection & 0073 metadata preservation", async () => {
  // 1. Verify open commitment permissions & unified modal mounts
  const root = path.join(process.cwd());
  const apiSrc = fs.readFileSync(path.join(root, "pages/api/portal/contractor-commitments.js"), "utf8");
  assert.equal(apiSrc.includes("canAccessPma"), false, "all non-read-only users can edit commitments");
  assert.ok(apiSrc.includes("isReadOnlySession"), "read-only sessions remain blocked on POST");

  const vendorModalSrc = fs.readFileSync(path.join(root, "components/OutgoingsEditVendorModal.jsx"), "utf8");
  assert.ok(vendorModalSrc.includes("ContractorCommitmentsPanel"), "unified vendor modal hosts ContractorCommitmentsPanel");

  const contrModalSrc = fs.readFileSync(path.join(root, "components/portal/ContractorExpenseModal.jsx"), "utf8");
  assert.ok(contrModalSrc.includes("DirectCostPaymentTimingSection"), "unified monthly contractor modal hosts DirectCostPaymentTimingSection");

  const payApiSrc = fs.readFileSync(path.join(root, "pages/api/portal/expense-payment-date.js"), "utf8");
  assert.ok(payApiSrc.includes("getExpensePaymentTiming"), "GET lookup supports modal auto-hydration");

  // 2. Verify materializeContractorCommitmentEntries projects raw_block into pulse_outgoing_items.field_notes
  const clientId = "11111111-1111-4111-8111-111111111111";
  const outgId = "22222222-2222-4222-8222-222222222222";
  const sb = createInMemorySupabase(
    {
      clients: [{ id: clientId, client_name: "Demo Co", normalized_key: "demo_co", status: "Active" }],
      pulse_outgoing_items: [{
        id: outgId,
        client_id: clientId,
        client_name: "Demo Co",
        section: "contractor",
        name: "Jane",
        sheet_row_num: 13,
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Next",
        monthly_amounts: {},
        monthly_ym_amounts: {},
        fy_totals: {},
        field_notes: {},
        cell_notes: {},
        metadata: {},
      }],
      pulse_contractor_commitments: [{
        id: "33333333-3333-4333-8333-333333333333",
        client_id: clientId,
        client_name: "Demo Co",
        outgoing_item_id: outgId,
        supplier_match_name: "Jane",
        title: "Jane retainer",
        commitment_type: "fixed_monthly",
        day_rate: 0,
        days_per_month: 0,
        monthly_amount: 2000,
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_lag_days: 30,
        start_ym: "2026-12",
        end_ym: "2027-01",
        is_active: true,
        notes: "",
      }],
      pulse_contractor_entries: [
        {
          id: "44444444-4444-4444-8444-444444444444",
          client_id: clientId,
          client_name: "Demo Co",
          outgoing_item_id: outgId,
          entry_type: "bill",
          period_ym: "2026-12",
          block_order: 0,
          external_app_id: "xero-bill-777",
          amount: 500,
          status: "Received",
          received_date: "15-Dec-26",
          payment_date: "20-Jan-27",
          description: "Synced bill",
          is_placeholder: false,
          terms_due_date: "2027-01-14",
          override_payment_date: "2027-01-20",
          override_note: "Friday run",
          override_status: "active",
          override_set_by: "user@example.com",
          override_set_at: "2026-12-20T09:00:00.000Z",
          payment_date_source: "override",
          accounting_line_ids: ["L1"],
          commitment_id: "33333333-3333-4333-8333-333333333333",
          raw_block: "{App ID: xero-bill-777}{Amt: 500.00}{Status: Received}{Rec date: 15-Dec-26}{Pay date: 20-Jan-27}{Description: Synced bill}",
        },
      ],
    },
    { strictSchema: true }
  );

  await materializeContractorCommitmentEntries({
    supabase: sb,
    clientId,
    clientName: "Demo Co",
    outgoingItemId: outgId,
    reconciledThroughYm: "2026-11",
    fyCalendar: { months: [{ ym: "2026-12" }, { ym: "2027-01" }] },
  });

  const { data: outgRow } = await sb
    .from("pulse_outgoing_items")
    .select("field_notes, monthly_ym_amounts")
    .eq("id", outgId)
    .single();
  assert.match(String(outgRow.field_notes?.["ym:2026-12"] || ""), /PLACE-COMMIT-/);
  assert.match(String(outgRow.field_notes?.["ym:2026-12"] || ""), /xero-bill-777/);
  assert.equal(outgRow.monthly_ym_amounts?.["2026-12"], 2000);
  assert.equal(outgRow.monthly_ym_amounts?.["2027-01"], 2000);

  // 3. Verify preserveContractorEntriesPhase1Meta carries forward 0073 fields when pay date matches
  const rebuilt = [{
    outgoing_item_id: outgId,
    period_ym: "2026-12",
    external_app_id: "xero-bill-777",
    payment_date: "20-Jan-27",
  }];
  await preserveContractorEntriesPhase1Meta({ supabase: sb, clientId, entriesToInsert: rebuilt });
  assert.equal(rebuilt[0].terms_due_date, "2027-01-14");
  assert.equal(rebuilt[0].override_payment_date, "2027-01-20");
  assert.equal(rebuilt[0].override_note, "Friday run");
  assert.equal(rebuilt[0].override_status, "active");
  assert.equal(rebuilt[0].payment_date_source, "override");
  assert.deepEqual(rebuilt[0].accounting_line_ids, ["L1"]);
  assert.equal(rebuilt[0].commitment_id, "33333333-3333-4333-8333-333333333333");
});

test("Cat200.8: preserveContractorEntriesPhase1Meta & syncOutgoingsContractorEntriesForCells_ enforce uniform PostgREST keys and rollback on insert failure", async () => {
  const clientId = "11111111-1111-4111-8111-111111111111";
  const outgId = "22222222-2222-4222-8222-222222222222";
  const commitmentId = "33333333-3333-4333-8333-333333333333";
  const existingCeId = "44444444-4444-4444-8444-444444444444";

  const sb = createInMemorySupabase({
    pulse_contractor_entries: [
      {
        id: existingCeId,
        client_id: clientId,
        client_name: "Test Co",
        outgoing_item_id: outgId,
        accounting_direct_cost_id: null,
        entry_type: "bill",
        sheet_row_num: 15,
        sheet_col_idx: 17,
        fy_index: 1,
        month_index: 11,
        period_ym: "2026-12",
        block_order: 0,
        external_app_id: "existing-1",
        amount: 810,
        status: "Paid",
        received_date: "8-Dec-26",
        payment_date: "8-Dec-26",
        description: "Existing Bill",
        is_placeholder: false,
        raw_block: "{App ID: existing-1}{Amt: 810}{Status: Paid}{Rec date: 8-Dec-26}{Pay date: 8-Dec-26}{Description: Existing Bill}",
        custom_formula: "",
        terms_due_date: "2026-12-08",
        override_payment_date: "",
        override_note: "",
        override_status: "",
        override_set_by: "",
        override_set_at: null,
        payment_date_source: "actual",
        accounting_line_ids: ["1"],
        commitment_id: commitmentId,
      },
    ],
    pulse_job_expenses: [],
    accounting_direct_costs: [],
    tenant_key_info: [],
    pulse_direct_cost_allocations: [],
    pulse_contractor_commitments: [],
  });

  // 1. Mixed batch [existingWithMeta, newBill, noteEntry] must produce 100% uniform Migration 0073 keys
  const mixed = [
    {
      outgoing_item_id: outgId,
      period_ym: "2026-12",
      external_app_id: "existing-1",
      entry_type: "bill",
      payment_date: "8-Dec-26",
    },
    {
      outgoing_item_id: outgId,
      period_ym: "2026-12",
      external_app_id: "new-2",
      entry_type: "bill",
      payment_date: "24-Dec-26",
    },
    {
      outgoing_item_id: outgId,
      period_ym: "2026-12",
      external_app_id: "",
      entry_type: "note",
      payment_date: "",
    },
  ];
  await preserveContractorEntriesPhase1Meta({ supabase: sb, clientId, entriesToInsert: mixed });

  const keys0 = Object.keys(mixed[0]).sort();
  assert.deepEqual(Object.keys(mixed[1]).sort(), keys0, "New bill must have identical keys to existing bill");
  assert.deepEqual(Object.keys(mixed[2]).sort(), keys0, "Note entry must have identical keys to existing bill");

  assert.deepEqual(mixed[0].accounting_line_ids, ["1"]);
  assert.equal(mixed[0].terms_due_date, "2026-12-08");
  assert.equal(mixed[0].payment_date_source, "actual");
  assert.equal(mixed[0].commitment_id, commitmentId);

  for (const idx of [1, 2]) {
    assert.deepEqual(mixed[idx].accounting_line_ids, []);
    assert.equal(mixed[idx].terms_due_date, "");
    assert.equal(mixed[idx].override_payment_date, "");
    assert.equal(mixed[idx].override_note, "");
    assert.equal(mixed[idx].override_status, "");
    assert.equal(mixed[idx].override_set_by, "");
    assert.equal(mixed[idx].override_set_at, null);
    assert.equal(mixed[idx].payment_date_source, "");
    assert.equal(mixed[idx].commitment_id, null);
  }

  // 2. PostgREST-strict wrapper rejects multi-row insert if any row omits a NOT NULL col present on another row
  const NOT_NULL_COLS = new Set([
    "accounting_line_ids",
    "terms_due_date",
    "override_payment_date",
    "override_note",
    "override_status",
    "override_set_by",
    "payment_date_source",
  ]);
  let failNextInsert = false;
  const wrapStrictSb = (inner) => ({
    from(table) {
      const builder = inner.from(table);
      if (table !== "pulse_contractor_entries") return builder;
      const origInsert = builder.insert.bind(builder);
      builder.insert = (payload) => {
        if (failNextInsert) {
          failNextInsert = false;
          return Promise.resolve({ data: null, error: { message: "simulated insert failure" } });
        }
        const rows = Array.isArray(payload) ? payload : [payload];
        const unionKeys = new Set();
        for (const r of rows) {
          for (const k of Object.keys(r || {})) unionKeys.add(k);
        }
        for (const r of rows) {
          for (const col of unionKeys) {
            if (NOT_NULL_COLS.has(col) && (!Object.prototype.hasOwnProperty.call(r, col) || r[col] === null || r[col] === undefined)) {
              return Promise.resolve({
                data: null,
                error: { message: `null value in column "${col}" of relation "pulse_contractor_entries" violates not-null constraint` },
              });
            }
          }
        }
        return origInsert(payload);
      };
      return builder;
    },
  });

  const strictSb = wrapStrictSb(sb);
  const ymLookups = {
    Outgoings: {
      colToYm: new Map([[17, "2026-12"]]),
      ymToCol: new Map([["2026-12", 17]]),
    },
  };
  const headerRow = [];
  headerRow[17] = "Dec 26";
  const sbCtx = { clientId, clientName: "Test Co" };
  const noteStr =
    "{App ID: existing-1}{Amt: 810}{Status: Paid}{Rec date: 8-Dec-26}{Pay date: 8-Dec-26}{Description: Existing Bill}\n" +
    "{App ID: new-2}{Amt: 1215}{Status: Paid}{Rec date: 24-Dec-26}{Pay date: 24-Dec-26}{Description: New Bill}";

  await syncOutgoingsContractorEntriesForCells_(
    strictSb,
    sbCtx,
    ymLookups,
    [{ outgoingItemId: outgId, rowNum: 15, colIdx: 17, periodYm: "2026-12", noteStr, customFormula: "" }],
    headerRow
  );

  const afterMixed = sb.__getRows("pulse_contractor_entries");
  assert.equal(afterMixed.length, 2, "Both existing and newly assigned contractor entries must persist");
  const persistedExisting = afterMixed.find((r) => r.external_app_id === "existing-1");
  const persistedNew = afterMixed.find((r) => r.external_app_id === "new-2");
  assert.deepEqual(persistedExisting.accounting_line_ids, ["1"]);
  assert.equal(persistedExisting.terms_due_date, "2026-12-08");
  assert.deepEqual(persistedNew.accounting_line_ids, []);
  assert.equal(persistedNew.terms_due_date, "");

  // 3. Rollback restores prior rows when inserting a new entry fails (existing IDs preserved via upsert)
  const noteWithNew3 =
    noteStr +
    "\n{App ID: new-3}{Amt: 500}{Status: Paid}{Rec date: 28-Dec-26}{Pay date: 28-Dec-26}{Description: New Bill 3}";
  failNextInsert = true;
  await assert.rejects(
    () =>
      syncOutgoingsContractorEntriesForCells_(
        strictSb,
        sbCtx,
        ymLookups,
        [{ outgoingItemId: outgId, rowNum: 15, colIdx: 17, periodYm: "2026-12", noteStr: noteWithNew3, customFormula: "" }],
        headerRow
      ),
    /simulated insert failure/
  );
  const afterRollback = sb.__getRows("pulse_contractor_entries");
  assert.equal(afterRollback.length, 2, "Rollback must restore previously deleted rows when insert fails");
  assert.ok(afterRollback.some((r) => r.external_app_id === "existing-1"));
  assert.ok(afterRollback.some((r) => r.external_app_id === "new-2"));
});

test("Cat200.9: in-memory-supabase strictSchema enforces PostgREST union-of-keys NOT NULL on batch insert/upsert", async () => {
  const clientId = "11111111-1111-4111-8111-111111111111";
  const sb = createInMemorySupabase(
    {
      pulse_contractor_entries: [],
      pulse_retainer_periods: [],
      pulse_vat_schedules: [],
    },
    { strictSchema: true }
  );

  // Heterogeneous NOT NULL column `accounting_line_ids` on multi-row .insert() must fail with 23502
  const insRes = await sb.from("pulse_contractor_entries").insert([
    { client_id: clientId, client_name: "Test", sheet_row_num: 13, sheet_col_idx: 6, accounting_line_ids: ["1"] },
    { client_id: clientId, client_name: "Test", sheet_row_num: 13, sheet_col_idx: 7 },
  ]);
  assert.equal(insRes.error?.code, "23502");
  assert.match(insRes.error?.message || "", /null value in column "accounting_line_ids"/);

  // Heterogeneous NOT NULL column `period_status` on multi-row .upsert() must fail with 23502
  const jobId = "22222222-2222-4222-8222-222222222222";
  const upsRes = await sb.from("pulse_retainer_periods").upsert(
    [
      { client_id: clientId, client_name: "Test", job_id: jobId, period_index: 0, period_status: "active" },
      { client_id: clientId, client_name: "Test", job_id: jobId, period_index: 1 },
    ],
    { onConflict: "job_id,period_index" }
  );
  assert.equal(upsRes.error?.code, "23502");
  assert.match(upsRes.error?.message || "", /null value in column "period_status"/);

  // Heterogeneous `id` on multi-row .upsert() must fail with 23502
  const idRes = await sb.from("pulse_vat_schedules").upsert(
    [
      { id: "33333333-3333-4333-8333-333333333333", client_id: clientId, client_name: "Test", row_index: 32 },
      { client_id: clientId, client_name: "Test", row_index: 33 },
    ],
    { onConflict: "client_id,row_index" }
  );
  assert.equal(idRes.error?.code, "23502");
  assert.match(idRes.error?.message || "", /null value in column "id"/);

  // Explicit { defaultToNull: false } bypasses PostgREST NULL fill
  const bypassRes = await sb.from("pulse_vat_schedules").upsert(
    [
      { id: "33333333-3333-4333-8333-333333333333", client_id: clientId, client_name: "Test", row_index: 32 },
      { client_id: clientId, client_name: "Test", row_index: 33 },
    ],
    { onConflict: "client_id,row_index", defaultToNull: false }
  );
  assert.equal(bypassRes.error, null);

  // Uniform conflict-key upsert preserves existing row UUID and defaults new row UUID
  const uniformVat = await sb.from("pulse_vat_schedules").upsert(
    [
      { client_id: clientId, client_name: "Test", row_index: 32, scheme: "accrual" },
      { client_id: clientId, client_name: "Test", row_index: 34, scheme: "cash" },
    ],
    { onConflict: "client_id,row_index" }
  );
  assert.equal(uniformVat.error, null);
  const vatRows = sb.__getRows("pulse_vat_schedules");
  assert.equal(vatRows.find((r) => r.row_index === 32)?.id, "33333333-3333-4333-8333-333333333333");
  assert.ok(vatRows.find((r) => r.row_index === 34)?.id);
});

test("Cat200.10: extractFixedRetainerPeriodsForJob & conflict-key upserts stay key-uniform under strictSchema", async () => {
  const clientId = "11111111-1111-4111-8111-111111111111";
  const seriesId = "22222222-2222-4222-8222-222222222222";
  const jobId = "33333333-3333-4333-8333-333333333333";
  const newJobId = "44444444-4444-4444-8444-444444444444";

  const job = {
    id: jobId,
    client_id: clientId,
    client_name: "Test Co",
    tab_type: "confirmed",
    retainer_series_id: seriesId,
    customer_name: "Acme",
    job_name: "Monthly Retainer",
    job_type: "Retainer",
    start_date: "01-Jan-26",
    revenue: 1000,
    direct_costs: 0,
    sheet_child_row_count: 2,
    extra_fields: {
      "1:0": "Acme",
      "1:1": "Monthly Retainer",
      "2:0": "Acme",
      "2:1": "Monthly Retainer",
    },
    custom_formulas: {},
    cell_notes: {},
  };
  const seriesById = new Map([[seriesId, { id: seriesId, series_type: "fixed", billing_interval_months: 1, base_revenue: 1000 }]]);
  const existingPeriods = [
    {
      id: "55555555-5555-4555-8555-555555555555",
      client_id: clientId,
      job_id: jobId,
      period_index: 0,
      period_ym: "2026-01",
      rate_tier_id: "66666666-6666-4666-8666-666666666666",
      period_status: "paused",
      is_manual_override: true,
      billing_group_key: "grp-1",
    },
  ];
  const invoicesForJob = [
    { id: "i1", row_offset: 1, slot_index: 0, send_date: "28-Jan-26", amount: 1000 },
    { id: "i2", row_offset: 2, slot_index: 0, send_date: "28-Feb-26", amount: 1000 },
  ];

  // Extending existing retainer: period 0 matches DB row, period 1 is brand new
  const ext = extractFixedRetainerPeriodsForJob({ job, seriesById, invoicesForJob, existingPeriods });
  assert.equal(ext.periods.length, 2);
  assert.deepEqual(Object.keys(ext.periods[0]).sort(), Object.keys(ext.periods[1]).sort());
  assert.equal(ext.periods[0].period_status, "paused");
  assert.equal(ext.periods[0].is_manual_override, true);
  assert.equal(ext.periods[0].billing_group_key, "grp-1");
  assert.equal(ext.periods[1].rate_tier_id, null);
  assert.equal(ext.periods[1].period_status, "active");
  assert.equal(ext.periods[1].is_manual_override, false);
  assert.equal(ext.periods[1].billing_group_key, "");

  // New sibling job with existingPeriods: [] and explicit includeLifecycleCols: true
  const newJobExt = extractFixedRetainerPeriodsForJob({
    job: {
      ...job,
      id: newJobId,
      sheet_child_row_count: 1,
      extra_fields: { "1:0": "Acme", "1:1": "Monthly Retainer" },
    },
    seriesById,
    invoicesForJob: [{ id: "i3", row_offset: 1, slot_index: 0, send_date: "28-Jan-26", amount: 1000 }],
    existingPeriods: [],
    includeLifecycleCols: true,
  });
  assert.deepEqual(Object.keys(newJobExt.periods[0]).sort(), Object.keys(ext.periods[0]).sort());

  const sb = createInMemorySupabase({ pulse_retainer_periods: existingPeriods }, { strictSchema: true });
  const { error: upErr } = await sb
    .from("pulse_retainer_periods")
    .upsert([...ext.periods, ...newJobExt.periods], { onConflict: "job_id,period_index" });
  assert.equal(upErr, null);
  assert.equal(sb.__getRows("pulse_retainer_periods").length, 3);

  // Guard against reintroducing conditional `id` on conflict-key upserts
  const unifiedSrc = fs.readFileSync(path.resolve("services/unifiedRetainerService.js"), "utf8");
  assert.ok(!unifiedSrc.includes("...(prev?.id ? { id: prev.id } : {})"), "unifiedRetainerService must not conditionally attach id on periodPayloads upsert");
  const taxBillsSrc = fs.readFileSync(path.resolve("services/taxBillsService.js"), "utf8");
  assert.ok(!taxBillsSrc.includes("if (cur?.id) rowOut.id = cur.id;"), "taxBillsService must not conditionally attach id on vatPayload upsert");
});
