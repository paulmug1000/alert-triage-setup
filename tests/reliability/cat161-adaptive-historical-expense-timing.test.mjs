import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizeOutgoingPaymentDayOfMonth,
  normalizeOutgoingCashSchedule,
  extractOutgoingCashSchedule,
  hasCustomOutgoingCashScheduleOrVat,
  buildOutgoingCashScheduleDbColumns,
  resolveOutgoingMonthlyCashAndVatVectors,
} from "../../utils/outgoingsCashScheduleHelpers.js";
import {
  learnOverheadTimingProfiles,
  compileWeeklyCashflowModel,
} from "../../services/weeklyCashflowEngine.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat161.1: learnOverheadTimingProfiles classifies concentrated vs spread categories, filters trailing 12m, and falls back to recon", () => {
  const txns = [
    // Concentrated recurring bill (Telephone): 100% around day 16
    { period_ym: "2026-09", category: "Telephone", gross_amount: 120, paid_date: "15-Sep-26", txn_date: "01-Sep-26" },
    { period_ym: "2026-10", category: "Telephone", gross_amount: 120, paid_date: "16-Oct-26", txn_date: "01-Oct-26" },
    { period_ym: "2026-11", category: "Telephone", gross_amount: 120, paid_date: "17-Nov-26", txn_date: "01-Nov-26" },
    // Stale >12m outlier that must be ignored
    { period_ym: "2024-05", category: "Telephone", gross_amount: 9999, paid_date: "02-May-24", txn_date: "02-May-24" },
    // Multi-supplier spread category (Software): 25% wk1 (day 3), 25% wk2 (day 11), 50% wk4 (day 26)
    { period_ym: "2026-10", category: "Software", gross_amount: 250, paid_date: "03-Oct-26", txn_date: "03-Oct-26" },
    { period_ym: "2026-10", category: "Software", gross_amount: 250, paid_date: "11-Oct-26", txn_date: "11-Oct-26" },
    { period_ym: "2026-10", category: "Software", gross_amount: 500, paid_date: "26-Oct-26", txn_date: "26-Oct-26" },
    // Cross-month lag bill: billed Nov 26, paid day 3 Dec 26 -> learns day 3 (intra-month only)
    { period_ym: "2026-11", category: "Referral fees", gross_amount: 1000, paid_date: "03-Dec-26", txn_date: "30-Nov-26" },
    // Ignored depreciation & journal/adjustment rows
    { period_ym: "2026-11", category: "Depreciation expense", gross_amount: 500, paid_date: "30-Nov-26" },
    { period_ym: "2026-11", category: "Bank Fees", supplier_desc: "Journal / adjustment (from P&L)", gross_amount: 999, paid_date: "30-Nov-26" },
  ];

  const profiles = learnOverheadTimingProfiles(txns, {
    todayYmd: "2026-12-20",
    reconItems: [
      { txn_date: "2026-11-24", category: "Parking", payee: "Q-Park", out_amount: 50, is_reconciled: true },
    ],
  });

  const tel = profiles.get("telephone");
  assert.equal(tel?.mode, "single_day");
  assert.equal(tel?.day, 16);
  assert.equal(tel?.source, "history");

  const sw = profiles.get("software");
  assert.equal(sw?.mode, "weekly_buckets");
  assert.equal(sw?.buckets.length, 3);
  assert.equal(sw.buckets[0].day, 3);
  assert.equal(sw.buckets[1].day, 11);
  assert.equal(sw.buckets[2].day, 26);
  assert.ok(Math.abs(sw.buckets[2].weight - 0.5) < 1e-6);

  const ref = profiles.get("referralfees");
  assert.equal(ref?.mode, "single_day");
  assert.equal(ref?.day, 3);

  assert.equal(profiles.has("depreciationexpense"), false);
  assert.equal(profiles.has("bankfees"), false);

  const park = profiles.get("parking");
  assert.equal(park?.mode, "single_day");
  assert.equal(park?.day, 24);
  assert.equal(park?.source, "recon");
});

test("Cat161.2: compileWeeklyCashflowModel applies adaptive history, penny conservation, Cash timing & VAT schedules, and manual overrides", () => {
  const txns = [
    { period_ym: "2026-11", category: "Telephone", gross_amount: 100, paid_date: "16-Nov-26" },
    { period_ym: "2026-11", category: "Software", gross_amount: 100, paid_date: "04-Nov-26" },
    { period_ym: "2026-11", category: "Software", gross_amount: 100, paid_date: "12-Nov-26" },
    { period_ym: "2026-11", category: "Software", gross_amount: 100, paid_date: "27-Nov-26" },
  ];

  const outgoingItems = [
    {
      id: "exp_tel",
      section: "expense",
      name: "Telephone",
      vat_applicable: "Yes",
      monthly_ym_amounts: { "2027-01": 100 },
    },
    {
      id: "exp_sw",
      section: "expense",
      name: "Software",
      vat_applicable: "No",
      monthly_ym_amounts: { "2027-01": 100 },
    },
    {
      id: "exp_ovr",
      section: "expense",
      name: "Rent",
      vat_applicable: "No",
      monthly_ym_amounts: { "2027-02": 1000 },
      cash_schedule_mode: "follow_pnl",
      cash_schedule_config: { paymentDayOfMonth: "last" },
    },
    {
      id: "exp_ann",
      section: "expense",
      name: "Insurance",
      vat_applicable: "Yes",
      effective_vat_rate: 0.1,
      cash_schedule_mode: "annual",
      cash_schedule_config: { paymentMonth1: 2, paymentDayOfMonth: 5 },
      monthly_ym_amounts: {
        "2026-04": 100, "2026-05": 100, "2026-06": 100,
        "2026-07": 100, "2026-08": 100, "2026-09": 100,
        "2026-10": 100, "2026-11": 100, "2026-12": 100,
        "2027-01": 100, "2027-02": 100, "2027-03": 100,
      },
    },
    {
      id: "exp_new",
      section: "expense",
      name: "Brand New Cost",
      vat_applicable: "No",
      monthly_ym_amounts: { "2027-01": 400 },
    },
  ];

  const model = compileWeeklyCashflowModel({
    todayYmd: "2027-01-01",
    openingBalance: 10000,
    vatRate: 0.2,
    outgoingItems,
    outgoingPeriodTransactions: txns,
  });
  const evts = model.weeks.flatMap((w) => w.items);

  // Telephone -> single typical day 16, gross 120
  const telEvt = evts.find((e) => e.id === "ovh_exp_tel_2027-01");
  assert.equal(telEvt?.dateYmd, "2027-01-16");
  assert.equal(telEvt?.amount, -120);

  // Software -> 3 historical buckets conserving exact £100.00
  const swEvts = evts.filter((e) => e.id.startsWith("ovh_exp_sw_2027-01_"));
  assert.equal(swEvts.length, 3);
  assert.deepEqual(swEvts.map((e) => e.dateYmd).sort(), ["2027-01-04", "2027-01-12", "2027-01-27"]);
  const swTotal = Math.round(swEvts.reduce((s, e) => s + e.amount, 0) * 100) / 100;
  assert.equal(swTotal, -100);

  // Rent -> manual last day of Feb 2027 (28th)
  const rentEvt = evts.find((e) => e.id === "ovh_exp_ovr_2027-02");
  assert.equal(rentEvt?.dateYmd, "2027-02-28");
  assert.equal(rentEvt?.amount, -1000);
  assert.equal(rentEvt?.subLabel, "Overhead (scheduled month-end)");

  // Insurance -> annual lump sum in Feb 2027 (12 * 100 * 1.10 = 1320) on manual day 5
  const insEvt = evts.find((e) => e.id === "ovh_exp_ann_2027-02");
  assert.equal(insEvt?.dateYmd, "2027-02-05");
  assert.equal(insEvt?.amount, -1320);
  assert.equal(evts.find((e) => e.id === "ovh_exp_ann_2027-01"), undefined);

  // Brand New Cost -> no history, even 4-way spread on 1/8/15/22
  const newEvts = evts.filter((e) => e.id.startsWith("ovh_exp_new_2027-01_"));
  assert.equal(newEvts.length, 4);
  assert.deepEqual(newEvts.map((e) => e.dateYmd).sort(), ["2027-01-01", "2027-01-08", "2027-01-15", "2027-01-22"]);
  assert.equal(model.summary.learnedOverheadDayCount, 4);
});

test("Cat161.3: paymentDayOfMonth persists across follow_pnl and pre-0058 fallback without altering monthly cash/VAT", () => {
  assert.equal(normalizeOutgoingPaymentDayOfMonth("auto"), null);
  assert.equal(normalizeOutgoingPaymentDayOfMonth("15"), 15);
  assert.equal(normalizeOutgoingPaymentDayOfMonth(31), "last");
  assert.equal(normalizeOutgoingPaymentDayOfMonth("last"), "last");

  const norm = normalizeOutgoingCashSchedule({
    cashScheduleMode: "follow_pnl",
    cashScheduleConfig: { paymentDayOfMonth: 25 },
  });
  assert.deepEqual(norm.cashScheduleConfig, { paymentDayOfMonth: 25 });

  const dbCols = buildOutgoingCashScheduleDbColumns({ raw_scalars: {} }, norm, false);
  assert.equal(dbCols.raw_scalars._cashSchedule.config.paymentDayOfMonth, 25);

  const pre0058Item = { raw_scalars: dbCols.raw_scalars };
  assert.equal(hasCustomOutgoingCashScheduleOrVat(pre0058Item), true);
  assert.equal(extractOutgoingCashSchedule(pre0058Item).cashScheduleConfig.paymentDayOfMonth, 25);

  const monthlyVec = resolveOutgoingMonthlyCashAndVatVectors({
    vals: [1000, 1000],
    totalMonths: 2,
    vatYes: true,
    tenantVatRate: 0.2,
    schedule: norm,
  });
  assert.equal(monthlyVec.hasCustomCashOrVat, false, "intra-month day override must not alter monthly cash/VAT");
});

test("Cat161.4: Help text and CashTimingVatSection document adaptive timing and manual cross-month lags with zero emojis or spreadsheet jargon", () => {
  const portalHelp = fs.readFileSync(path.join(ROOT, "config/portalHelpContent.js"), "utf8");
  const pmaHelp = fs.readFileSync(path.join(ROOT, "config/pmaHelpContent.js"), "utf8");
  const sectionSrc = fs.readFileSync(path.join(ROOT, "components/expenses/CashTimingVatSection.jsx"), "utf8");

  assert.ok(portalHelp.includes("How forecast expense payment dates are estimated"));
  assert.ok(portalHelp.includes("Cross-month payment lags remain manual"));
  assert.ok(portalHelp.includes("Payment day of month"));

  assert.ok(pmaHelp.includes("13-week forecast & historical expense timing"));
  assert.ok(pmaHelp.includes("Cross-month payment lags stay manual"));
  assert.ok(pmaHelp.includes("Expense cash timing & VAT"));

  assert.ok(sectionSrc.includes("Payment day of month (13-week forecast)"));
  assert.ok(sectionSrc.includes("Auto from payment history (default)"));
  assert.ok(sectionSrc.includes("Cross-month payment lags stay manual."));

  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  assert.equal(emojiRe.test(sectionSrc), false);
  assert.equal(emojiRe.test(portalHelp), false);
  assert.equal(emojiRe.test(pmaHelp), false);
});
