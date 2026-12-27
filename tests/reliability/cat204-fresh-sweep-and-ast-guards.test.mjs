import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { SYSTEM_VERSION } from "../../config/version.js";
import { scanAstCallAndReturnShapes } from "../../scripts/lib/astCallSignatureGuards.mjs";
import {
  computeUnallocatedInvoiceRemainder,
  resolvePartialInvoiceAssignmentWrite,
  groupOtherPlacementsByJob,
} from "../../services/invoiceLineAllocationsSchemaStatus.js";
import { generateCommissionInstalments } from "../../services/commissionsScheduleEngine.js";
import { compileWeeklyCashflowModel } from "../../services/weeklyCashflowEngine.js";
import { computeTaxPotAdequacySummary } from "../../services/taxBillsService.js";
import { computeDerivedKeyInfoFields } from "../../services/tenantKeyInfoService.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

function writeFixture(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

test("cat204: SYSTEM_VERSION is 3.088 and Migration 0071 enforces unified row allocator lock + NULL fy_start_ym", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.088, `Expected SYSTEM_VERSION >= 3.088, got ${SYSTEM_VERSION}`);
  const mig71 = fs.readFileSync(
    path.join(ROOT, "supabase/migrations/0071_budget_row_allocator_shared_rows_fix.sql"),
    "utf8"
  );
  assert.match(mig71, /:row_alloc:/);
  assert.match(mig71, /b\.fy_start_ym\s+IS\s+NULL/i);
  assert.match(mig71, /SECURITY DEFINER/i);
  assert.match(mig71, /SET search_path\s*=\s*pg_catalog,\s*public/i);
});

test("cat204: AST guard detects all 8 parameter/option/return shape rules and ignores shadowed block vars", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-ast-guard-"));
  try {
    writeFixture(
      tmp,
      "services/lib.js",
      `
export function exactTwo(a, b) {
  return { ok: true, count: a + b };
}
export function onlyOpts({ alpha = 1, beta = 2 } = {}) {
  return { sum: alpha + beta };
}
export function bodyOpts(id, options = {}) {
  const { foo = false, bar = 0 } = options;
  return { id, foo, bar };
}
export function scalarFn(clientId) {
  return { clientId };
}
export function syncFn() {
  return { value: 42 };
}
export function listFn() {
  return [1, 2, 3];
}
`
    );

    writeFixture(
      tmp,
      "services/bad.js",
      `
import { exactTwo, onlyOpts, bodyOpts, scalarFn, syncFn, listFn } from "./lib.js";

export function triggerAll() {
  const r1 = exactTwo(1, 2, 3);
  const r2 = onlyOpts({ alpha: 1 }, 999);
  const r3 = onlyOpts("not-an-object");
  const r4 = onlyOpts({ bogusKey: true });
  const r5 = bodyOpts("abc", { unknownBodyOpt: 123 });
  const r6 = scalarFn({ wrongShape: true });
  const r7 = syncFn().then(() => {});
  const r8 = r1.doesNotExist;
  const arr = listFn();
  const r9 = arr.items;
  return { r1, r2, r3, r4, r5, r6, r7, r8, r9 };
}

export function shadowedNoFalsePositive(cond) {
  if (cond) {
    const res = exactTwo(1, 2);
    return res.ok;
  }
  const res = syncFn();
  return res.value;
}
`
    );

    writeFixture(tmp, "services/broken.js", `export function oops( { return 1; }`);

    const scan = scanAstCallAndReturnShapes(tmp);
    const rulesFound = new Set(scan.violations.map((v) => v.rule));

    for (const expectedRule of [
      "AST_SYNTAX_ERROR",
      "AST_CALL_ARITY_OVERFLOW",
      "AST_CALL_EXTRA_ARGS_TO_OPTIONS_FN",
      "AST_CALL_PRIMITIVE_TO_DESTRUCTURED_OBJECT",
      "AST_CALL_OBJECT_TO_POSITIONAL_SCALAR",
      "AST_CALL_UNKNOWN_OPTION_KEY",
      "AST_CALL_UNKNOWN_RETURN_PROP",
      "AST_CALL_SYNC_PROMISE_CHAIN",
    ]) {
      assert.ok(rulesFound.has(expectedRule), `Expected AST guard to detect ${expectedRule}; got: ${[...rulesFound].join(", ")}`);
    }

    const unknownOptHits = scan.violations.filter((v) => v.rule === "AST_CALL_UNKNOWN_OPTION_KEY");
    assert.ok(unknownOptHits.some((v) => v.message.includes("bogusKey")), "Must flag unknown param-destructured option key");
    assert.ok(unknownOptHits.some((v) => v.message.includes("unknownBodyOpt")), "Must flag unknown body-destructured option key");

    const shadowFalsePos = scan.violations.filter(
      (v) => v.file.endsWith("bad.js") && v.line >= 18
    );
    assert.equal(shadowFalsePos.length, 0, `Unexpected false positive on shadowed block vars: ${JSON.stringify(shadowFalsePos)}`);

    // Real repository must have 0 AST violations (deduped inside offline/quick gate runs)
    if (process.env.PULSE_OFFLINE_GATE_DEDUPE !== "1") {
      const repoScan = scanAstCallAndReturnShapes(ROOT);
      assert.equal(
        repoScan.violations.length,
        0,
        `Expected 0 AST violations in live repo, got ${repoScan.violations.length}: ${JSON.stringify(repoScan.violations.slice(0, 5))}`
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cat204: invoice remainder, partial assignment, and multi-slice grouping handle formatted slotRow + compact { id, a } lines", () => {
  const lineItems = [
    { id: "L1", a: 1200 },
    { id: "L2", a: 800 },
  ];

  // Fully allocated (1200 + 800 = 2000)
  const fullRem = computeUnallocatedInvoiceRemainder(
    "£2,000.00",
    [
      { job: { id: "j1" }, slotRow: { amount: "£1,200.00", accounting_line_ids: ["L1"] } },
      { job: { id: "j2" }, slotRow: { amount: "£800.00", accounting_line_ids: ["L2"] } },
    ],
    lineItems
  );
  assert.equal(fullRem.hasRemainder, false);
  assert.equal(fullRem.remainingAmount, 0);
  assert.deepEqual(fullRem.unallocatedLineIds, []);

  // Partially allocated (1200 of 2000 -> 800 remainder, L2 unallocated)
  const partialPlacements = [
    { job: { id: "j1", jobName: "Alpha" }, slotRow: { id: "s1", amount: "£1,200.00", accounting_line_ids: ["L1"] } },
  ];
  const partRem = computeUnallocatedInvoiceRemainder(2000, partialPlacements, lineItems);
  assert.equal(partRem.hasRemainder, true);
  assert.equal(partRem.placedSum, 1200);
  assert.equal(partRem.remainingAmount, 800);
  assert.deepEqual(partRem.unallocatedLineIds, ["L2"]);

  const writePlan = resolvePartialInvoiceAssignmentWrite({
    authItem: { amount: 2000, rawLineItems: lineItems, detectedRechargedAmount: 500 },
    reqItem: {},
    otherPlacements: partialPlacements,
  });
  assert.equal(writePlan.allowed, true);
  assert.equal(writePlan.amount, 800);
  assert.equal(writePlan.detectedRechargedAmount, 200);
  assert.deepEqual(writePlan.lineIds, ["L2"]);

  // Grouping merges multiple slices on the same job into 1 entry per distinct other job
  const grouped = groupOtherPlacementsByJob([
    { job: { id: "j1", jobName: "Alpha" }, slotRow: { amount: "£700.00" } },
    { job: { id: "j1", jobName: "Alpha" }, slotRow: { amount: "£500.00" } },
    { job: { id: "j2", jobName: "Beta" }, slotRow: { amount: "£300.00" } },
  ]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].amountOnJob, 1200);
  assert.equal(grouped[1].amountOnJob, 300);
});

test("cat204: commissionsScheduleEngine treats days_to_pay: null as absent (not 0 days) on part-paid splits", () => {
  const baseAgreement = {
    id: "agr-1",
    tab_type: "confirmed",
    calc_basis: "pct_fee_revenue",
    rate_pct: 10,
    payment_trigger: "on_client_payment",
    payee_type: "contractor",
    payout_timing_mode: "fixed_days",
    payout_delay_days: 0,
  };
  const job = { id: "job-1", tab_type: "confirmed", customer_name: "Acme", job_name: "Build", revenue: 1000 };
  const accInv = {
    id: "acc-1",
    status: "AUTHORISED",
    total: 1000,
    amount_due: 500,
    amount_paid: 500,
    fully_paid_date: "2026-12-20",
    due_date: "2027-01-15",
  };

  // days_to_pay: null must fall back to accounting invoice dates (NOT send_date + Number(null) = send_date + 0)
  const nullDays = generateCommissionInstalments({
    agreement: baseAgreement,
    job,
    invoices: [
      { id: "s1", job_id: "job-1", amount: 500, invoice_ref: "INV-1", send_date: "2026-12-01", days_to_pay: null, status: "Part-paid (received)", accounting_invoice_id: "acc-1" },
      { id: "s2", job_id: "job-1", amount: 500, invoice_ref: "INV-1", send_date: "2026-12-01", days_to_pay: null, status: "Part-paid (balance)", accounting_invoice_id: "acc-1" },
    ],
    accountingInvoicesById: new Map([["acc-1", accInv]]),
    clientConfig: { contractor_payout_timing: "fixed_days", contractor_payout_delay_days: 0 },
    todayYmd: "2026-12-01",
  });
  assert.equal(nullDays.length, 2);
  assert.equal(nullDays[0].trigger_date, "2026-12-20");
  assert.equal(nullDays[1].trigger_date, "2027-01-15");

  // Explicit days_to_pay: 0 must use send_date + 0 = 2026-12-01
  const zeroDays = generateCommissionInstalments({
    agreement: baseAgreement,
    job,
    invoices: [
      { id: "s1", job_id: "job-1", amount: 500, invoice_ref: "INV-1", send_date: "2026-12-01", days_to_pay: 0, status: "Part-paid (received)", accounting_invoice_id: "acc-1" },
      { id: "s2", job_id: "job-1", amount: 500, invoice_ref: "INV-1", send_date: "2026-12-01", days_to_pay: 0, status: "Part-paid (balance)", accounting_invoice_id: "acc-1" },
    ],
    accountingInvoicesById: new Map([["acc-1", accInv]]),
    clientConfig: { contractor_payout_timing: "fixed_days", contractor_payout_delay_days: 0 },
    todayYmd: "2026-12-01",
  });
  assert.equal(zeroDays.length, 2);
  assert.equal(zeroDays[0].trigger_date, "2026-12-01");
  assert.equal(zeroDays[1].trigger_date, "2026-12-01");
});

test("cat204: weeklyCashflowEngine honors non-April FY, scoped pin_total scenarios, and Senior folded adjustment absent from seriesByYm", () => {
  const model = compileWeeklyCashflowModel({
    todayYmd: "2026-12-01",
    basisKey: "weighted",
    openingBalance: 10000,
    fyCalendar: { fyStartMonth1: 1, fyStartYear: 2026, months: [] },
    isSeniorUser: true,
    monthlyCashflowSeries: [],
    cashAdjustmentItems: [
      {
        id: "sal-pin-excl",
        target_row_key: "salaries_adjustment",
        period_ym: "2026-12",
        pipeline_scope: "excl_only",
        effect_mode: "pin_total",
        amount: -2500,
        title: "December payroll pin",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-20" },
      },
      {
        id: "sal-pin-incl",
        target_row_key: "salaries_adjustment",
        period_ym: "2026-12",
        pipeline_scope: "incl_only",
        effect_mode: "pin_total",
        amount: -3000,
        title: "December payroll pin incl",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-20" },
      },
      {
        id: "other-adj",
        target_row_key: "other_cash_movements",
        period_ym: "2026-12",
        pipeline_scope: "both",
        effect_mode: "delta",
        amount: -150,
        title: "Bank fee tweak",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-15" },
      },
    ],
  });

  const allItems = (model.weeks || []).flatMap((w) => w.items || []);
  assert.ok(allItems.length > 0, "Expected Senior folded adjustments to emit even when seriesByYm lacks 2026-12");
  // Scoped incl_only pin_total wins over excl_only on weighted basis (not double-counted as -5500)
  const salOut = allItems
    .filter((it) => String(it.category || "").toLowerCase().includes("salar") || String(it.label || "").toLowerCase().includes("payroll"))
    .reduce((sum, it) => sum + (Number(it.signedAmount ?? it.amount) || 0), 0);
  assert.ok(Math.abs(salOut) <= 3000.01, `Expected scoped pin_total not to double-count; got ${salOut}`);
});

test("cat204: taxBillsService avoids double-deducting Dec CT reconciled in Dec with Jan paid_at", () => {
  const summary = computeTaxPotAdequacySummary({
    asOfYm: "2026-12",
    taxReserveCash: 5000,
    hasTaxReserveAccount: true,
    taxSchedule: {
      vatBills: [],
      corpTaxBills: [
        {
          periodKey: "fy2026",
          periodStartYm: "2025-04",
          periodEndYm: "2026-03",
          defaultDueYm: "2027-01",
          existingBill: {
            status: "paid",
            actualAmount: 4000,
            defaultDueYm: "2027-01",
            paidAt: "2027-01-05T10:00:00Z",
            paymentSchedule: [
              {
                payment_ym: "2027-01",
                amount: 4000,
                reconciled_ym: "2026-12",
                paid_at: "2027-01-05T10:00:00Z",
              },
            ],
          },
        },
      ],
    },
  });
  assert.equal(summary.paidAfterAsOfOutflow, 0);
  assert.equal(summary.taxReserveCash, 5000);
});

test("cat204: computeDerivedKeyInfoFields returns fyStartIso and repair script parses cleanly", () => {
  const derived = computeDerivedKeyInfoFields({
    fy_start_date: "1 Apr 2026",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
  });
  assert.equal(derived.fyStartIso, "2026-04-01");
  assert.equal(derived.e2, 4);
  assert.equal(derived.setupWarning, "OK");

  execFileSync(process.execPath, ["--check", path.join(ROOT, "scripts/repair-misclassified-cash-pin-items.mjs")]);
});
