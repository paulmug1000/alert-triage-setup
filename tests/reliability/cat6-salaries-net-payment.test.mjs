import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  parseSalaryCellNum_,
  computeSalaryNetPaymentNumeric_,
  formatSalaryTwoDecCurrency_,
} = await import("../../services/salariesService.js");

test("cat6-salaries-net-payment: parseSalaryCellNum_ handles formatted, negative, parenthesis, and empty cells", () => {
  resetOfflineHarness();
  assert.equal(parseSalaryCellNum_(1234.56), 1234.56);
  assert.equal(parseSalaryCellNum_("£1,234.56"), 1234.56);
  assert.equal(parseSalaryCellNum_("-£238.40"), -238.4);
  assert.equal(parseSalaryCellNum_("£-238.40"), -238.4);
  assert.equal(parseSalaryCellNum_("(£238.40)"), -238.4);
  assert.equal(parseSalaryCellNum_(""), 0);
  assert.equal(parseSalaryCellNum_("-"), 0);
  assert.equal(parseSalaryCellNum_("£-"), 0);
  assert.equal(parseSalaryCellNum_(null), 0);
});

test("cat6-salaries-net-payment: computeSalaryNetPaymentNumeric_ handles standard, negative PAYE, and repeating-decimal precision", () => {
  resetOfflineHarness();
  // Standard payroll row: 2000 - 76.16 - 0 - 74.00 - 190.40 = 1659.44
  assert.ok(Math.abs(computeSalaryNetPaymentNumeric_(2000, 76.16, 0, 74.0, 190.4) - 1659.44) < 1e-9);

  // Negative PAYE rebate increases net payment: 4083.33 - 158.99 - 0 - 81.74 - (-238.40) = 4081.00
  assert.ok(Math.abs(computeSalaryNetPaymentNumeric_("£4,083.33", "£158.99", "£0.00", "£81.74", "-£238.40") - 4081.0) < 1e-9);

  // Unrounded repeating-decimal totals preserve exact penny alignment with Bank outflow: Payroll
  const unroundedNet = computeSalaryNetPaymentNumeric_(17383.3333, 971.4667, 118.23, 739.1667, 2429.1667);
  assert.equal(formatSalaryTwoDecCurrency_(unroundedNet, "£"), "£13,125.30");
});

test("cat6-salaries-net-payment: formatSalaryTwoDecCurrency_ formats positives, negatives, negative-zero, ties, and non-GBP", () => {
  resetOfflineHarness();
  assert.equal(formatSalaryTwoDecCurrency_(1659.44, "£"), "£1,659.44");
  assert.equal(formatSalaryTwoDecCurrency_(-50, "£"), "-£50.00");
  assert.equal(formatSalaryTwoDecCurrency_(-1e-14, "£"), "£0.00");
  assert.equal(formatSalaryTwoDecCurrency_(12.345, "£"), "£12.35");
  assert.equal(formatSalaryTwoDecCurrency_(1000.5, "$"), "$1,000.50");
  assert.equal(formatSalaryTwoDecCurrency_(-42.1, "€"), "-€42.10");
});

test("cat6-salaries-net-payment: Unified Salaries UI places Net payment after PAYE and before Status with totals", () => {
  resetOfflineHarness();
  const modalsPath = path.resolve(process.cwd(), "components", "salaries", "SalariesPayrollModals.jsx");
  const popoverPath = path.resolve(process.cwd(), "components", "salaries", "SalaryCellBreakdownPopover.jsx");
  const src = fs.readFileSync(modalsPath, "utf8");
  const popoverSrc = fs.readFileSync(popoverPath, "utf8");

  assert.ok(src.includes('"PAYE"'), "Expected PAYE label in ACTUAL_FIELD_LABELS");
  const fieldsMapIdx = src.indexOf("ACTUAL_FIELD_LABELS.map");
  const netHeaderIdx = src.indexOf(">Net payment</th>");
  const statusHeaderIdx = src.indexOf(">Status</th>");

  assert.ok(fieldsMapIdx > 0, "Expected ACTUAL_FIELD_LABELS.map headers");
  assert.ok(netHeaderIdx > fieldsMapIdx, "Expected Net payment header immediately after PAYE column");
  assert.ok(statusHeaderIdx > netHeaderIdx, "Expected Status header after Net payment");
  assert.ok(src.includes("colSpan={11}"), "Expected empty-state colSpan 11");
  assert.ok(src.includes("Total (all)"), "Expected Total (all) footer row");
  assert.ok(src.includes("totalNetPay"), "Expected totalNetPay footer calculation");
  assert.ok(src.includes("Net payroll:"), "Expected Net payroll summary readout");
  assert.ok(popoverSrc.includes("Net pay to employee"), "Expected Net pay to employee in cell breakdown popover");
});
