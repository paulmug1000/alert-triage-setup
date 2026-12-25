import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { HIGH_VOLUME_TABLES } from "../../scripts/lib/supabaseSchemaParser.mjs";
import { decomposeAutoCommissionItem } from "../../services/cashAdjustmentsDecomposer.js";
import { compileCategoryMonthProjection } from "../../services/cashAdjustmentsCompiler.js";
import { splitEntityFormulasAndNotes } from "../../services/phase8BridgeLayoutService.js";
import { compileWeeklyCashflowModel } from "../../services/weeklyCashflowEngine.js";
import { redactPortalTaxesPayloadForUser } from "../../pages/api/portal/taxes.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT = path.resolve(ROOT, "..");

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

test("cat203: unified SYSTEM_VERSION bumped to 3.087 and Code.gs bumped to Version 1.34", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.087, `Expected SYSTEM_VERSION >= 3.087, got ${SYSTEM_VERSION}`);
  const codeGs = fs.readFileSync(path.join(REPO_ROOT, "client-GAS-scripts/Code.gs"), "utf8");
  assert.match(codeGs, /Version 1\.34/);
  assert.match(codeGs, /function outgNotesCellMatches_/);
});

test("cat203: Wave 1 — invoicePaymentDateService, pureRelationalCalcEngine, and Fixed Retainer row_offset preservation", () => {
  const ipd = readSrc("services/invoicePaymentDateService.js");
  assert.match(ipd, /markClientRelationalInputsDirty/);
  assert.match(ipd, /dirtyDomains:\s*\["confirmed",\s*"pipeline"\]/);
  assert.doesNotMatch(ipd, /scheduleOutboundSheetBridgeSync\([^)]*\)\s*\.catch/);

  const prce = readSrc("services/calcEngine/pureRelationalCalcEngine.js");
  assert.match(prce, /return\s*\{\s*refDateIso,/);
  assert.match(prce, /const\s*\{\s*refDateIso,/);
  assert.match(prce, /canUseDagFastPath/);
  assert.match(prce, /canHydrateDag/);

  const jcore = readSrc("services/relationalWorkspaceJobsCoreService.js");
  assert.match(jcore, /updateInvoiceSlotDirect/);
  assert.match(jcore, /updateExpenseSlotDirect/);
});

test("cat203: Wave 2 — re-entrant bridge lock, baseline structural-op union, high-volume guards, and migration 0070", () => {
  const bridge = readSrc("services/clientSheetBridgeService.js");
  assert.match(bridge, /AsyncLocalStorage/);
  assert.match(bridge, /BRIDGE_LOCK_BUSY/);
  assert.match(bridge, /_bridgeLockAls\.run/);

  const repack = readSrc("services/phase8BridgeRepackAndCutoverService.js");
  assert.match(repack, /MAX_BRIDGE_STRUCT_INSERT_ROWS\s*=\s*2500/);
  assert.match(repack, /runUnderBridgeLockIfLive_/);

  for (const tbl of [
    "pulse_pl_adjustments",
    "pulse_cash_adjustments",
    "pulse_discrepancies",
    "pulse_contractor_entries",
    "crm_deals_raw",
    "pulse_budget_items",
    "pulse_outgoing_items",
    "accounting_pl_lines",
    "bank_recon_learning_map",
    "time_entries_raw",
    "pulse_cash_bank_balances",
    "pulse_automation_logs",
    "pulse_execution_logs",
    "activity_logs",
    "pulse_notes",
    "pulse_note_replies",
    "pulse_cross_check_signoffs",
  ]) {
    assert.ok(HIGH_VOLUME_TABLES.has(tbl), `HIGH_VOLUME_TABLES missing ${tbl}`);
  }

  const guards = readSrc("scripts/check-stage-static-guards.mjs");
  assert.match(guards, /POSTGREST_TRUNCATION_LIMIT/);
  assert.match(guards, /POSTGREST_TRUNCATION_RANGE/);

  const mig70 = readSrc("supabase/migrations/0070_budget_per_fy_row_allocator.sql");
  assert.match(mig70, /p_fy_start_ym\s+TEXT\s+DEFAULT\s+NULL/i);
  assert.match(mig70, /SECURITY DEFINER/);
  assert.match(mig70, /SET search_path = pg_catalog, public/);
  assert.match(mig70, /DROP FUNCTION IF EXISTS public\.pulse_allocate_sheet_rows\(UUID, TEXT, INTEGER, INTEGER, INTEGER\)/);
});

test("cat203: Wave 3 — decomposer & compiler reject cross-row/cross-month formulas from pin_total", () => {
  // Cross-row formula `=-M7` on `salaries_adjustment` (row 9, base row 8) must NOT decompose as pin_total
  const crossRow = decomposeAutoCommissionItem({
    item: {
      id: "item-1",
      client_id: "00000000-0000-4000-8000-000000000001",
      target_row_key: "salaries_adjustment",
      period_ym: "2026-12",
      effect_mode: "formula",
      amount: -500,
    },
    rawFormula: "=-M7+(100)",
    rawSemFormula: "=-@{cash.primary.cash_incoming_adjustment:2026-11}+(100)",
    noteText: "[Auto Commission Cash: +100.00]",
  });
  assert.equal(crossRow, null, "Cross-row/cross-month formula must not be classified as pin_total");

  // Genuine own-base pin formula compiles cleanly as pin_total
  const compiled = compileCategoryMonthProjection({
    targetRowKey: "vat_adjustment",
    periodYm: "2026-10",
    activeItems: [
      {
        id: "pin-1",
        target_row_key: "vat_adjustment",
        period_ym: "2026-10",
        pipeline_scope: "both",
        effect_mode: "pin_total",
        source_kind: "manual",
        amount: -1000,
        is_active: true,
      },
    ],
    bridgeColIdx: 6,
    pulseColIdx: 6,
  });
  assert.ok(compiled.primary?.formula?.includes("1000"), "Valid pin_total compiles to target formula");

  const compilerSrc = readSrc("services/cashAdjustmentsCompiler.js");
  assert.match(compilerSrc, /matchesOwnBaseRef_/);
  const invSrc = readSrc("services/cashflowInvariantsService.js");
  assert.match(invSrc, /loadedResult\?\.cashResult\?\.rows/);
  assert.match(invSrc, /recompiledResult\?\.cashResult\?\.rows/);
});

test("cat203: Wave 3 — weeklyCashflowEngine deduplicates R9/R11/R20/R22, skips commission rows, allows CNs, keeps Admin === Senior closing balance", () => {
  const baseArgs = {
    todayYmd: "2026-12-01",
    basisKey: "weighted",
    openingBalance: 10000,
    vatRate: 0.2,
    defaultDaysToPay: 0,
    paymentDayProfile: { netPayDay: 4, dividendsDay: 4, vatDdDay: 6, corpTaxDay: 3 },
    jobs: [
      { id: "j1", tab_type: "confirmed", job_type: "Project", customer_name: "Acme", job_name: "Web", vat_applicable: "No" },
    ],
    invoices: [
      { id: "cn1", job_id: "j1", amount: -500, invoice_ref: "CN-1", send_date: "2026-12-02", days_to_pay: 0, status: "Sent" },
    ],
    jobExpenses: [],
    contractorEntries: [],
    outgoingItems: [
      {
        id: "comm-row",
        section: "expense",
        name: "Employee commissions (delivery)",
        vat_applicable: "No",
        monthly_ym_amounts: { "2026-12": 2000 },
        raw_scalars: { _isEmployeeCommissionExpenseRow: true },
      },
    ],
    outgoingPeriodTransactions: [],
    cashAdjustmentItems: [
      {
        id: "vat-delta-1",
        target_row_key: "vat_adjustment",
        period_ym: "2026-12",
        pipeline_scope: "both",
        effect_mode: "delta",
        amount: -300,
        title: "VAT tweak",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-10" },
      },
      {
        id: "sal-delta-1",
        target_row_key: "salaries_adjustment",
        period_ym: "2026-12",
        pipeline_scope: "both",
        effect_mode: "delta",
        amount: -400,
        title: "Bonus payout",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-12" },
      },
    ],
    monthlyCashflowSeries: [
      { period_ym: "2026-12", metric_key: "R8", numeric_value: -5000 },
      { period_ym: "2026-12", metric_key: "R9", numeric_value: -400 },
      { period_ym: "2026-12", metric_key: "R10", numeric_value: -2000 },
      { period_ym: "2026-12", metric_key: "R11", numeric_value: 0 },
      { period_ym: "2026-12", metric_key: "R21", numeric_value: -1000 },
      { period_ym: "2026-12", metric_key: "R22", numeric_value: -300 },
    ],
  };

  const adminModel = compileWeeklyCashflowModel({ ...baseArgs, isSeniorUser: false });
  const seniorModel = compileWeeklyCashflowModel({ ...baseArgs, isSeniorUser: true });

  const sumNet = (m) =>
    m.weeks.reduce(
      (s, w) =>
        s +
        (Number(w.inflows) || 0) +
        (Number(w.payrollAndTaxOut) || 0) +
        (Number(w.suppliersAndOverheadsOut) || 0) +
        (Number(w.adjustmentsNet) || 0),
      0
    );
  // Expected total: -500 (CN) - 5000 (R8) - 400 (R9) - 2000 (R10) - 1000 (R21) - 300 (R22) = -9200
  // Note: commission row (-2000) skipped; VAT tweak (-300) and Bonus (-400) NOT double-counted!
  assert.equal(Math.round(sumNet(adminModel) * 100) / 100, -9200);
  assert.equal(Math.round(sumNet(seniorModel) * 100) / 100, -9200);
  assert.ok(Number.isFinite(adminModel.summary?.endOf13WeekBalance));
  assert.ok(Number.isFinite(seniorModel.summary?.endOf13WeekBalance));
  assert.equal(
    Math.round(adminModel.summary.endOf13WeekBalance * 100) / 100,
    Math.round(seniorModel.summary.endOf13WeekBalance * 100) / 100
  );

  // Mid-month boundary day check (20th: day 15 delta in Month 1 is < startMs; day 28 is >= startMs)
  const adminMid = compileWeeklyCashflowModel({ ...baseArgs, todayYmd: "2026-12-20", isSeniorUser: false });
  const seniorMid = compileWeeklyCashflowModel({ ...baseArgs, todayYmd: "2026-12-20", isSeniorUser: true });
  assert.equal(
    Math.round(adminMid.summary.endOf13WeekBalance * 100) / 100,
    Math.round(seniorMid.summary.endOf13WeekBalance * 100) / 100
  );
});

test("cat203: Wave 3 — Senior redaction scrubs corpTax dividend rows in taxes API", () => {
  const raw = {
    isTransfersMode: false,
    sections: [{ key: "total", label: "Total VAT" }],
    corpTax: {
      sections: [
        {
          sectionKey: "actual",
          rows: [
            { label: "Op. profit EXCL dividends as salary", values: [100] },
            { label: "Corporation tax at actual rate", values: [25] },
            { label: "Retained / net profit INCL dividends", values: [75] },
          ],
        },
      ],
    },
  };
  const redacted = redactPortalTaxesPayloadForUser(raw, {
    email: "senior@example.com",
    role: "Senior (Restricted)",
    isAdmin: false,
  });
  const labels = (redacted.corpTax?.sections?.[0]?.rows || []).map((r) => r.label);
  assert.ok(labels.includes("Corporation tax at actual rate"));
  assert.ok(!labels.some((l) => /dividend|incl\s*dividends/i.test(l)));
});

test("cat203: Wave 4 — splitEntityFormulasAndNotes preserves _-prefixed metadata objects instead of '[object Object]'", () => {
  const lineAlloc = { lineIds: ["l-1", "l-2"] };
  const payTiming = { overridePaymentDate: "2027-01-15", overrideNote: "Agreed" };
  const out = splitEntityFormulasAndNotes({
    entityType: "job_invoice",
    record: {
      field_notes: {
        _lineAllocations: lineAlloc,
        _paymentTiming: payTiming,
        invoice_ref: "Visible note",
      },
      cell_notes: {},
      field_formulas: {},
      custom_formulas: {},
    },
    tabName: "Confirmed",
  });
  assert.deepEqual(out.fieldNotes._lineAllocations, lineAlloc);
  assert.deepEqual(out.fieldNotes._paymentTiming, payTiming);
  assert.notEqual(out.fieldNotes._lineAllocations, "[object Object]");
  assert.equal(out.fieldNotes.invoice_ref, "Visible note");
});

test("cat203: v3.087 final audit — taxes redaction strips Retained / net profit % rows (78/81)", () => {
  const raw = {
    corpTax: {
      sections: [
        {
          sectionKey: "pct",
          rows: [
            { sheetRow: 78, label: "Retained / net profit %", values: [20] },
            { sheetRow: 81, label: "Retained / net profit %", values: [12] },
            { sheetRow: 49, label: "Operating profit", values: [100] },
          ],
        },
      ],
    },
  };
  const redacted = redactPortalTaxesPayloadForUser(raw, {
    email: "senior@example.com",
    role: "Senior (Restricted)",
    isAdmin: false,
  });
  const labels = (redacted.corpTax?.sections?.[0]?.rows || []).map((r) => r.label);
  assert.deepEqual(labels, ["Operating profit"]);
});

test("cat203: v3.087 final audit — source wiring checks for pulse_alerts positional probe, op.opId, colIndexToLetter(+1), accountingInvoiceId, childSheetRow, mobile-push unregister", async () => {
  const fs = await import("node:fs");
  const root = process.cwd();
  const read = (p) => fs.readFileSync(`${root}/${p}`, "utf8");

  const ignoredSvc = read("services/ignoredAccountingItemsService.js");
  assert.ok(ignoredSvc.includes("checkPulseAlertsSchemaStatus(sb)"));
  assert.ok(!ignoredSvc.includes("checkPulseAlertsSchemaStatus({ supabase: sb })"));
  assert.ok(ignoredSvc.includes("handled_condition_hash: pr.condition_hash || \"\""));

  const bridgeSvc = read("services/clientSheetBridgeService.js");
  assert.ok(bridgeSvc.includes("op?.opId || op?.id"));
  assert.ok(bridgeSvc.includes("isEscapedFormulaMatch"));

  const compilerSvc = read("services/cashAdjustmentsCompiler.js");
  assert.ok(compilerSvc.includes("colIndexToLetter(rawColIdx + 1)"));

  const compSvc = read("services/relationalComparisonEngine.js");
  assert.ok(compSvc.includes("!p.rObj?.accountingInvoiceId"));
  assert.ok(!compSvc.includes("!p.rObj?.accountingId"));

  const proactiveSvc = read("services/proactiveChecks.js");
  assert.ok(proactiveSvc.includes("const childSheetRow = cr.sheetRow + startRow - 1;"));

  const taxBillsSvc = read("services/taxBillsService.js");
  assert.ok(taxBillsSvc.includes("statutoryCorpTaxDueYm"));
  assert.ok(taxBillsSvc.includes("addMonthsToYm(endYm, 10)"));

  const mobilePushApi = read("pages/api/auth/mobile-push.js");
  assert.ok(mobilePushApi.includes("unregisterMobilePushDeviceByToken"));
  assert.ok(mobilePushApi.includes("mobile-push-unreg"));

  const { computeUnallocatedInvoiceRemainder } = await import("../../services/invoiceLineAllocationsSchemaStatus.js");
  const rem = computeUnallocatedInvoiceRemainder(
    1000,
    [{ slot: { amount: 400, accounting_line_ids: ["L1"] } }],
    [
      { LineItemID: "L1", LineAmount: 400 },
      { LineItemID: "L2", LineAmount: 600 },
    ]
  );
  assert.equal(rem.hasRemainder, true);
  assert.equal(rem.remainingAmount, 600);
  assert.deepEqual(rem.unallocatedLineIds, ["L2"]);

  const { pickFirstAvailableMoveTargetSlot } = await import("../../utils/jobItemsHelpers.js");
  const retJob = {
    isRetainer: true,
    rows: [
      { rowNum: 2, invoiceSlots: [] },
      { rowNum: 3, invoiceSlots: [{ slotNum: 1, ref: "INV-1", status: "Paid", amount: 1000 }] },
      { rowNum: 4, invoiceSlots: [{ slotNum: 1, ref: "INV-2", status: "Sent", amount: 1000 }] },
    ],
  };
  const slotPick = pickFirstAvailableMoveTargetSlot(retJob, "invoice", 4);
  assert.equal(slotPick.foundTargetRowNum, 4);
  assert.equal(slotPick.foundTargetSlotNum, 2);

  const { classifyInvoiceEntityTier } = await import("../../services/domain/jobItemsDomainService.js");
  const manPh = classifyInvoiceEntityTier({ invoice_ref: "NO REF", status: "Placeholder", amount: 500 }, true);
  assert.equal(manPh.isReal, false);
  assert.equal(manPh.tier, 1);

  const { computeTaxPotAdequacySummary } = await import("../../services/taxBillsService.js");
  const adequacy = computeTaxPotAdequacySummary({
    taxSchedule: {
      vatBills: [],
      corpTaxBills: [
        {
          periodKey: "fy26",
          periodStartYm: "2025-04",
          periodEndYm: "2026-03",
          defaultDueYm: "2026-12",
          modelledAmount: 10000,
        },
      ],
    },
    asOfYm: "2026-12",
    taxReserveCash: 0,
    hasTaxReserveAccount: true,
  });
  assert.equal(adequacy.accruedUnpaidCorpTax, 10000);
});
