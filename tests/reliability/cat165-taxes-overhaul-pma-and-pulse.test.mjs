import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { redactPortalTaxesPayloadForUser } from "../../pages/api/portal/taxes.js";
import { normalizePortalViewSlug, VIEW_ALLOWED_PARAM_KEYS, PORTAL_NAV_SECTION_VIEWS } from "../../utils/portalUrlState.js";
import {
  formatPulseVatSectionTitle,
  formatPulseTaxRowLabel,
  computeTaxesKpiSummary,
  buildTaxesKpiCards,
  formatUkFullDate,
  computeStatutoryHmrcDueDate,
  buildHmrcPaymentSchedule,
  isBankInterestInflow,
} from "../../utils/taxesKpiHelper.js";
import { mergeTaxPotTransfers } from "../../services/taxTransfersService.js";
import { computeTaxPotAdequacySummary, buildClientTaxObligationPeriods } from "../../services/taxBillsService.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { buildDepreciationFyList } from "../../utils/depreciationTreatmentHelpers.js";
import {
  isInternalFySlotLabel,
  deriveCalendarFyLabelFromEndYm,
  deriveCalendarFyLabelFromStartYm,
  deriveCalendarFyLabelFromMonths,
  resolveCalendarFyLabel,
  sanitizeInternalFyPeriodLabel,
} from "../../utils/fyLabelHelper.js";

const ROOT = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const readRel = (rel) => readModuleFamilySource(ROOT, rel);

function makeSampleTaxesPayload(isTransfersMode = false) {
  return {
    success: true,
    clientName: "Acme Ltd",
    clientSheetId: "raw-sheet-id-123",
    vatScheme: "Accrual",
    otherScheme: "Cash",
    vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    isTransfersMode,
    taxPaymentMethod: isTransfersMode ? "Transfers" : "Standard",
    fyConfigs: [
      {
        id: "fy1",
        label: "FY1",
        totalCol: 19,
        totalColLetter: "T",
        monthCols: [{ colIdx: 6, colLetter: "G", label: "Apr 25" }],
      },
    ],
    sections: [
      {
        key: "confirmed",
        title: "VAT - confirmed only (accrual)",
        rows: [
          {
            sheetRow: 4,
            label: "Input VAT on contractors",
            fyData: { fy1: { total: 100, rawDisplay: "#REF!", months: [{ colIdx: 6, colLetter: "G", value: 100, rawDisplay: "#NAME?" }] } },
          },
        ],
      },
      {
        key: "total",
        title: "VAT - total (accrual)",
        rows: [
          {
            sheetRow: 11,
            label: "Input VAT on contractors",
            fyData: { fy1: { total: 200, rawDisplay: "£200.00", months: [{ colIdx: 6, colLetter: "G", value: 200, rawDisplay: "£200.00" }] } },
          },
        ],
      },
    ],
    otherSections: [
      {
        key: "total",
        title: "VAT - total (cash)",
        rows: [],
      },
    ],
    corpTax: {
      sections: [
        {
          key: "cashflow",
          title: "Calculations for cashflow",
          rateRow: 55,
          ratesByFy: { fy1: { pct: 20, colLetter: "G", rawDisplay: "20%" } },
          rows: [{ sheetRow: 58, label: "Corporation tax", fyData: { fy1: { total: 5000, months: [{ colIdx: 6, colLetter: "G", value: 5000 }] } } }],
        },
      ],
      unifiedByFy: {
        fy1: {
          fyId: "fy1",
          fyStartYm: "2025-04",
          revenueMonths: new Array(12).fill(10000),
          operatingProfitMonths: new Array(12).fill(2000),
          operatingProfitTotal: 24000,
          dividendsAsSalaryMonths: new Array(12).fill(500),
          dividendsAsSalaryTotal: 6000,
          taxableProfitMonths: new Array(12).fill(2500),
          taxableProfitTotal: 30000,
          modelledTaxMonths: new Array(12).fill(475),
          modelledTaxTotal: 5700,
          postTaxProfitMonths: new Array(12).fill(1525),
          postTaxProfitTotal: 18300,
          postTaxProfitPctMonths: new Array(12).fill(0.1525),
          postTaxProfitPctTotal: 0.1525,
          monthStatuses: new Array(12).fill("Forecast"),
          hasDividendAdjustment: true,
        },
      },
    },
    taxBills: {
      schemaReady: true,
      vatBills: [{ taxType: "vat", periodKey: "2025-04..2025-06", periodLabel: "Apr–Jun 25", existingBill: { notes: "Sheet row 12" } }],
      corpTaxBills: [{ taxType: "corp_tax", periodKey: "2025-04..2026-03", periodLabel: "FY1", existingBill: null }],
      horizonMonths: [{ ym: "2025-04", label: "Apr 25" }],
    },
    taxPotSummary: {
      isTransfersMode,
      hasSavedTaxReserveBalance: true,
      configuredTaxReserveAccounts: [{ name: "Tax Reserve", id: "acc-1" }],
      accounts: [{ name: "Tax Reserve", id: "acc-1", balance: 15000, hasSavedBalance: true }],
      adequacy: { taxReserveCash: 15000, accruedUnpaidTotal: 12000, accruedUnpaidVat: 7000, accruedUnpaidCorpTax: 5000, accruedItems: [] },
    },
  };
}

test("Cat165.1: VATView layout overhaul matches 1400px PMA standard, Pulse two-row header, and zero spreadsheet refs for all users", () => {
  const vatSrc = readRel("components/VATView.jsx");

  // Width & container alignment
  assert.ok(!vatSrc.includes("1520px"), "VATView must not use 1520px width");
  assert.ok(vatSrc.includes('maxWidth: "1400px"'), "VATView PMA container must use 1400px maxWidth");
  assert.ok(vatSrc.includes("110px"), "VATView must keep 110px bottom whitespace");
  assert.ok(vatSrc.includes("portal-page-header") && vatSrc.includes("portal-title-row") && vatSrc.includes("portal-subbar-row"), "VATView must render Pulse two-row header structure");
  assert.ok(vatSrc.indexOf("portal-title-row") < vatSrc.indexOf("portal-subbar-row"), "portal-title-row must precede portal-subbar-row");

  // Zero spreadsheet references for ALL users (including Admins)
  for (const forbidden of [
    "VAT!Rows",
    "Performance!Rows",
    "Performance!",
    "KeyInfo!B8",
    "KeyInfo!B6",
    "(R{row.sheetRow})",
    "Show legacy sheet rows",
    "Hide legacy sheet rows",
    "showLegacyCtDiagnostic",
  ]) {
    assert.equal(vatSrc.includes(forbidden), false, `VATView must not contain spreadsheet reference: ${forbidden}`);
  }

  // Role gating in UI
  assert.ok(vatSrc.includes("visibleVatSections"), "VATView must compute visibleVatSections by role");
  assert.ok(vatSrc.includes('canManageTaxes && renderTaxBillsCard("vat")'), "VAT bills table must be gated behind canManageTaxes");
  assert.ok(vatSrc.includes('canManageTaxes && renderTaxBillsCard("corp_tax")'), "Corporation tax bills table must be gated behind canManageTaxes");

  // Transfers mode strict gating on tax savings account summary
  assert.ok(vatSrc.includes("const shouldShow = Boolean(vatData?.isTransfersMode);"), "Tax savings summary must only show in Transfers mode");
  assert.equal(vatSrc.includes("Standard mode"), false, "Tax savings summary must not fall back to Standard mode badge");

  // Portal wrapper exists with zero spreadsheet terms
  const portalTaxesSrc = readRel("components/portal/PortalTaxesView.jsx");
  assert.ok(portalTaxesSrc.includes('surface="portal"'), "PortalTaxesView must pass surface='portal' to VATView");
  assert.equal(/sheet|workbook|KeyInfo|Performance!/i.test(portalTaxesSrc), false, "PortalTaxesView must contain zero spreadsheet terms");
});

test("Cat165.2: redactPortalTaxesPayloadForUser gates tables by role, strips coords, redacts Senior dividends, and does not mutate cache", () => {
  const sourceStandard = makeSampleTaxesPayload(false);
  const sourceTransfers = makeSampleTaxesPayload(true);
  const snapshotBefore = JSON.stringify(sourceStandard);

  // Admin: gets both VAT tables and taxBills, taxPotSummary nulled in Standard mode
  const adminStd = redactPortalTaxesPayloadForUser(sourceStandard, { email: "a@t.com", role: "Admin", isAdmin: true });
  assert.equal(adminStd.sections.length, 2);
  assert.ok(adminStd.taxBills);
  assert.equal(adminStd.taxPotSummary, null);

  // ClientManager: gets both VAT tables and taxBills, sanitized notes, taxPotSummary kept in Transfers mode
  const cmTx = redactPortalTaxesPayloadForUser(sourceTransfers, { email: "cm@t.com", role: "ClientManager", isAdmin: false });
  assert.equal(cmTx.sections.length, 2);
  assert.ok(cmTx.taxBills);
  assert.ok(cmTx.taxPotSummary);
  assert.equal(/\bsheet\b|\brow\b/i.test(cmTx.taxBills.vatBills[0].existingBill.notes), false);

  // ClientUser: VAT total table ONLY, no taxBills, no otherSections, no coords, no taxPotSummary in Standard mode
  const clientStd = redactPortalTaxesPayloadForUser(sourceStandard, { email: "u@t.com", role: "ClientUser", isClientUser: true });
  assert.equal(clientStd.sections.length, 1);
  assert.equal(clientStd.sections[0].key, "total");
  assert.deepEqual(clientStd.otherSections, []);
  assert.equal(clientStd.otherScheme, "");
  assert.equal(clientStd.taxBills, null);
  assert.equal(clientStd.taxPotSummary, null);
  assert.equal("clientSheetId" in clientStd, false);
  assert.equal("sheetRow" in clientStd.sections[0].rows[0], false);
  assert.equal("colLetter" in clientStd.fyConfigs[0].monthCols[0], false);
  assert.equal("rateRow" in clientStd.corpTax.sections[0], false);

  // Senior (Restricted) in Transfers mode: keeps taxPotSummary, redacts dividends/taxable profit, hides taxBills & confirmed VAT
  const seniorTx = redactPortalTaxesPayloadForUser(sourceTransfers, { email: "s@t.com", role: "Senior (Restricted)", isSenior: true });
  assert.equal(seniorTx.sections.length, 1);
  assert.equal(seniorTx.sections[0].key, "total");
  assert.equal(seniorTx.taxBills, null);
  assert.ok(seniorTx.taxPotSummary);
  assert.equal(seniorTx.corpTax.unifiedByFy.fy1.dividendsRedacted, true);
  assert.equal(seniorTx.corpTax.unifiedByFy.fy1.dividendsAsSalaryMonths, null);
  assert.equal(seniorTx.corpTax.unifiedByFy.fy1.taxableProfitMonths, null);

  // Read-only EmailOTP session: same restrictions as non-manager
  const otpUser = redactPortalTaxesPayloadForUser(sourceStandard, { email: "otp@t.com", role: "Admin", isAdmin: true, isReadOnly: true, authProvider: "EmailOTP" });
  assert.equal(otpUser.sections.length, 1);
  assert.equal(otpUser.sections[0].key, "total");
  assert.equal(otpUser.taxBills, null);

  // Source cached object was NEVER mutated
  assert.equal(JSON.stringify(sourceStandard), snapshotBefore);
});

test("Cat165.3: Portal URL routing registers taxes view slug and gates PortalShell menu behind hasTaxes", () => {
  assert.equal(normalizePortalViewSlug("taxes"), "taxes");
  assert.equal(normalizePortalViewSlug("vat"), "taxes");
  assert.deepEqual(VIEW_ALLOWED_PARAM_KEYS.taxes, ["fy"]);
  assert.ok(PORTAL_NAV_SECTION_VIEWS.keyData.includes("taxes"));

  const portalIndex = readRel("pages/portal/index.jsx");
  assert.ok(portalIndex.includes("PortalTaxesView") && portalIndex.includes('activeView === "taxes" && hasTaxes && ('));
  assert.ok(portalIndex.includes('"nbtofind", "taxes", "scenarios"'), "taxes must be included in portal fallback exclusion list so View unavailable never renders");
  assert.ok(portalIndex.includes('taxes: "Taxes"'), "getViewTitle must map taxes to Taxes");
  assert.ok(portalIndex.includes("hasTaxes={hasTaxes}") && portalIndex.includes("!hasTaxes && activeView === \"taxes\""));

  const vatSrcForCashflow = readRel("components/VATView.jsx");
  assert.ok(vatSrcForCashflow.includes("Taxable profit") && vatSrcForCashflow.includes("Corporation tax transfer amount"));

  const shellSrc = readRel("components/portal/PortalShell.jsx");
  assert.ok(shellSrc.includes("hasTaxes = false"), "PortalShell must accept hasTaxes prop defaulting to false");
  assert.ok(shellSrc.includes('getPortalViewHref("taxes")'), "PortalShell must render Taxes link when hasTaxes is true");
  assert.equal((shellSrc.match(/hasTaxes && \(/g) || []).length, 2, "Taxes link must be gated in both desktop and mobile menus");
});

test("Cat165.4: Pulse label and section title helpers map legacy wording to plain English", () => {
  assert.equal(formatPulseVatSectionTitle({ key: "confirmed", scheme: "Accrual" }, { canManageTaxes: false }), "VAT breakdown");
  assert.equal(formatPulseVatSectionTitle({ key: "total", scheme: "Accrual" }, { canManageTaxes: false }), "VAT breakdown");
  assert.equal(formatPulseVatSectionTitle({ key: "confirmed", scheme: "Accrual" }, { canManageTaxes: true }), "VAT — confirmed only");
  assert.equal(formatPulseVatSectionTitle({ key: "total", scheme: "Accrual" }, { canManageTaxes: true }), "VAT — total (incl. pipeline)");
  assert.equal(formatPulseVatSectionTitle({ key: "total", scheme: "Cash" }, { canManageTaxes: true, isAlternativeScheme: true }), "VAT — total (incl. pipeline) (cash)");

  assert.equal(formatPulseTaxRowLabel("Input VAT on confirmed 3P invoices", { isPassThroughMode: false }), "Input VAT on confirmed direct costs");
  assert.equal(formatPulseTaxRowLabel("Input VAT on total 3P invoices", { isPassThroughMode: false }), "Input VAT on total direct costs");
  assert.equal(formatPulseTaxRowLabel("Input VAT on confirmed 3P invoices", { isPassThroughMode: true }), "Input VAT on confirmed pass-through costs");
  assert.equal(formatPulseTaxRowLabel("Input VAT on total 3P invoices", { isPassThroughMode: true }), "Input VAT on total pass-through costs");
  assert.equal(formatPulseTaxRowLabel("Op. profit excl dividends as salary"), "Operating profit (excl. dividends as salary)");
  assert.equal(formatPulseTaxRowLabel("Corp tax excl pipeline"), "Corporation tax (confirmed only)");
  assert.equal(formatPulseTaxRowLabel("Retained profit INCL dividends"), "Retained profit (incl. dividends)");
  assert.equal(formatPulseTaxRowLabel("Actual corp tax due on FY amt:"), "Actual corporation tax due for financial year");
  assert.equal(formatPulseTaxRowLabel("Difference:"), "Difference");
  assert.equal(formatPulseTaxRowLabel("Output VAT on confirmed invoices"), "Output VAT on confirmed invoices");
});

test("Cat165.5: computeTaxesKpiSummary and buildTaxesKpiCards handle Standard, Transfers m-1 verbatim, refunds, and role redaction", () => {
  const monthCols = Array.from({ length: 12 }, (_, idx) => {
    const abs = 2025 * 12 + 3 + idx; // Apr 25 .. Mar 26
    const y = Math.floor(abs / 12);
    const m = abs % 12;
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return { colIdx: 6 + idx, label: `${names[m]} ${String(y).slice(-2)}`, year: y, monthIdx: m, absMonth: abs };
  });

  const makeFixture = (isTransfersMode) => ({
    fyConfigs: [{ id: "fy1", label: "FY1", fyStartYm: "2025-04", monthCols }],
    defaultFyIndex: 0,
    vatScheme: "Accrual",
    isTransfersMode,
    sections: [
      {
        key: "confirmed",
        rows: [
          {
            sheetRow: 8,
            label: "VAT owed to HMRC",
            isTotalRow: true,
            fyData: { fy1: { months: monthCols.map((_, i) => ({ value: i === 2 ? 1200 : 1000, isError: false })) } },
          },
        ],
      },
      {
        key: "total",
        rows: [
          {
            sheetRow: 15,
            label: "VAT owed to HMRC",
            isTotalRow: true,
            fyData: { fy1: { months: monthCols.map((_, i) => ({ value: i === 2 ? 1500 : 1100, isError: false })) } },
          },
        ],
      },
    ],
    corpTax: {
      sections: [
        {
          key: "cashflow",
          rows: [
            {
              sheetRow: 63,
              label: "Corp tax excl pipeline",
              fyData: { fy1: { months: monthCols.map((_, i) => ({ value: i === 2 ? 800 : 500, isError: false })) } },
            },
          ],
        },
      ],
      unifiedByFy: {
        fy1: {
          fyId: "fy1",
          fyStartYm: "2025-04",
          monthStatuses: ["Actual", "Actual", "Actual", ...new Array(9).fill("Forecast")],
          modelledTaxMonths: new Array(12).fill(600),
          modelledTaxTotal: 7200,
          effectiveRatePct: 19,
          rateBasis: "annualised_ytd",
          hasActualBill: false,
        },
      },
    },
    taxBills: {
      vatBills: [
        {
          taxType: "vat",
          periodKey: "2025-04..2025-06",
          periodStartYm: "2025-04",
          periodEndYm: "2025-06",
          periodLabel: "Apr–Jun 25",
          defaultDueYm: "2025-08",
          defaultDueLabel: "Aug 25",
          modelledAmount: 3000,
          pipelineVatDiff: 450,
          existingBill: isTransfersMode
            ? {
                status: "confirmed",
                actualAmount: -250,
                cashflowMode: "transfers_rebalance",
                rebalanceSchedule: [{ payment_ym: "2025-07", amount: 150 }],
              }
            : {
                status: "confirmed",
                actualAmount: 3200,
                cashflowMode: "standard",
                paymentSchedule: [
                  { payment_ym: "2025-08", amount: 1600 },
                  { payment_ym: "2025-09", amount: 1600 },
                ],
              },
        },
      ],
      corpTaxBills: [
        {
          taxType: "corp_tax",
          periodKey: "2024-04..2025-03",
          periodStartYm: "2024-04",
          periodEndYm: "2025-03",
          periodLabel: "Year 0",
          defaultDueYm: "2026-01",
          defaultDueLabel: "Jan 26",
          fyId: "year0",
          isYear0: true,
          isPlaceholder: true,
          needsInitialConfirmation: true,
          modelledAmount: null,
          existingBill: null,
        },
      ],
    },
    todayYm: "2025-07", // previous month is 2025-06 (index 2)
  });

  // Standard mode
  const stdSummary = computeTaxesKpiSummary(makeFixture(false));
  assert.equal(stdSummary.nextVatReturn.amount, 3200);
  assert.equal(stdSummary.nextVatReturn.isConfirmed, true);
  assert.equal(stdSummary.nextVatPayment.amount, 1600);
  assert.equal(stdSummary.nextVatPayment.instalmentIndex, 1);
  assert.equal(stdSummary.nextVatPayment.instalmentCount, 2);
  assert.equal(stdSummary.nextCorpTaxPayment.needsConfirmation, true);
  assert.equal(stdSummary.nextCorpTaxPayment.amount, null);
  assert.equal(stdSummary.corpTaxYtd.amount, 1800); // 3 Actual months * 600
  assert.equal(stdSummary.corpTaxYtd.fullYearAmount, 7200);

  assert.deepEqual(stdSummary.upcomingHmrcPayments12m, {
    totalAmount: 3200,
    vatAmount: 3200,
    corpTaxAmount: 0,
    paymentCount: 3,
    tbcCount: 1,
    monthsAhead: 12,
    hasData: true,
  });

  const stdCards = buildTaxesKpiCards({ vatData: { isTransfersMode: false, vatScheme: "Accrual", kpiSummary: stdSummary } });
  assert.equal(stdCards.length, 4);
  assert.deepEqual(stdCards.map((c) => c.key), ["next_vat_payment", "next_corp_tax_payment", "corp_tax_ytd", "upcoming_hmrc_payments_12m"]);
  assert.equal(stdCards[1].value, "TBC");
  assert.equal(stdCards[2].value, "£1,800.00");
  assert.equal(stdCards[3].value, "£3,200.00");
  assert.equal(stdCards[3].inlinePill.text, "3 payments");

  // Estimate VAT return reconciles modelled + pipelineVatDiff to match VAT total table
  const estFixture = makeFixture(false);
  estFixture.taxBills.vatBills[0].existingBill = null;
  const estSummary = computeTaxesKpiSummary(estFixture);
  assert.equal(estSummary.nextVatReturn.amount, 3450);
  assert.equal(estSummary.nextVatReturn.isConfirmed, false);

  // Transfers mode verbatim m-1 (Jun 25 = index 2: VAT 1200 + CT R63 800 + rebalance 150 = 2150)
  const txSummary = computeTaxesKpiSummary(makeFixture(true));
  assert.equal(txSummary.monthlyTransferThisMonth.sourceYm, "2025-06");
  assert.equal(txSummary.monthlyTransferThisMonth.vatAmount, 1200);
  assert.equal(txSummary.monthlyTransferThisMonth.corpTaxAmount, 800);
  assert.equal(txSummary.monthlyTransferThisMonth.rebalanceAmount, 150);
  assert.equal(txSummary.monthlyTransferThisMonth.totalAmount, 2150);
  assert.equal(txSummary.nextVatReturn.isRefund, true);

  const txCards = buildTaxesKpiCards({ vatData: { isTransfersMode: true, vatScheme: "Accrual", kpiSummary: txSummary } });
  assert.equal(txCards.length, 4);
  assert.deepEqual(txCards.map((c) => c.key), ["next_vat_payment", "next_corp_tax_payment", "corp_tax_ytd", "monthly_transfer_required"]);
  assert.equal(txCards[0].inlinePill.text, "Refund");
  assert.equal(txCards[2].value, "£1,800.00");
  assert.equal(txCards[3].value, "£2,150.00");

  // KPI summary survives portal redaction intact with zero sheet coordinates
  const payloadWithKpi = { ...makeSampleTaxesPayload(true), kpiSummary: txSummary };
  const redactedClient = redactPortalTaxesPayloadForUser(payloadWithKpi, { email: "u@t.com", role: "ClientUser", isClientUser: true });
  assert.deepEqual(redactedClient.kpiSummary, txSummary);
});

test("Cat165.6: VATView implements Pulse-native cobalt styling, KPI cards, status sub-row, deep dive popover, and mobile cards", () => {
  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(vatSrc.includes("PerformanceKpiCard"), "VATView must render PerformanceKpiCard");
  assert.ok(vatSrc.includes("portal-kpi-grid"), "VATView must render KPI cards in .portal-kpi-grid");
  assert.ok(vatSrc.includes("DeepDivePopover"), "VATView must render DeepDivePopover");
  assert.ok(vatSrc.includes("buildCorpTaxDeepDiveData"), "VATView must use buildCorpTaxDeepDiveData");
  assert.ok(vatSrc.includes('background: "#0047AB"'), "VATView matrix headers must use Pulse cobalt #0047AB");
  assert.ok(vatSrc.includes('"#f4f7fa"'), "VATView must tint Actual columns with #f4f7fa");
  assert.ok(vatSrc.includes("portal-table-scroll-hint"), "VATView must render mobile scroll hint");
  assert.ok(vatSrc.includes("portal-desktop-table") && vatSrc.includes("portal-mobile-card-list"), "VATView must render responsive desktop/mobile detail lists");
  assert.ok(vatSrc.includes("formatPulseVatSectionTitle") && vatSrc.includes("formatPulseTaxRowLabel"), "VATView must use plain-English Pulse label helpers");
  assert.equal(vatSrc.includes("VAT payment scheme:"), false, "Boxed VAT settings strip must be collapsed into subbar pills");
  assert.equal(vatSrc.includes("font-size: 16px"), false, "Must not force font-size: 16px on mobile");
});

test("Cat165.7: Statutory UK HMRC full dates, 12-month payment schedule, and portal redaction", () => {
  assert.equal(formatUkFullDate("2027-02-07"), "7 Feb 2027");
  assert.equal(formatUkFullDate("2027-01-01"), "1 Jan 2027");

  const vatDue = computeStatutoryHmrcDueDate({ taxType: "vat", periodEndYm: "2026-12", defaultDueYm: "2027-02" });
  assert.equal(vatDue.dueDateIso, "2027-02-07");
  assert.equal(vatDue.dueLabel, "7 Feb 2027");

  const ctDue = computeStatutoryHmrcDueDate({ taxType: "corp_tax", periodEndYm: "2026-03", defaultDueYm: "2026-12" });
  assert.equal(ctDue.dueDateIso, "2027-01-01");
  assert.equal(ctDue.dueLabel, "1 Jan 2027");

  const taxBills = {
    vatBills: [
      {
        taxType: "vat",
        periodKey: "2026-07..2026-09",
        periodStartYm: "2026-07",
        periodEndYm: "2026-09",
        periodLabel: "Jul–Sep 26",
        defaultDueYm: "2026-11",
        modelledAmount: 9000,
        existingBill: { status: "paid", actualAmount: 9000, cashflowMode: "standard", paymentSchedule: [] },
      },
      {
        taxType: "vat",
        periodKey: "2026-10..2026-12",
        periodStartYm: "2026-10",
        periodEndYm: "2026-12",
        periodLabel: "Oct–Dec 26",
        defaultDueYm: "2027-02",
        modelledAmount: 14000,
        existingBill: null,
      },
      {
        taxType: "vat",
        periodKey: "2027-01..2027-03",
        periodStartYm: "2027-01",
        periodEndYm: "2027-03",
        periodLabel: "Jan–Mar 27",
        defaultDueYm: "2027-05",
        modelledAmount: 10000,
        existingBill: {
          status: "confirmed",
          actualAmount: 10000,
          cashflowMode: "standard",
          paymentSchedule: [
            { payment_ym: "2027-05", amount: 5000 },
            { payment_ym: "2027-06", amount: 5000 },
          ],
        },
      },
      // Beyond 18-month window (todayYm = 2026-12 -> window ends 2028-05)
      {
        taxType: "vat",
        periodKey: "2028-02..2028-04",
        periodStartYm: "2028-02",
        periodEndYm: "2028-04",
        periodLabel: "Feb–Apr 28",
        defaultDueYm: "2028-06",
        modelledAmount: 13000,
        existingBill: null,
      },
      // Within 18-month window (15 months ahead -> due Feb 2028)
      {
        taxType: "vat",
        periodKey: "2027-10..2027-12",
        periodStartYm: "2027-10",
        periodEndYm: "2027-12",
        periodLabel: "Oct–Dec 27",
        defaultDueYm: "2028-02",
        modelledAmount: 11000,
        existingBill: null,
      },
    ],
    corpTaxBills: [
      {
        taxType: "corp_tax",
        periodKey: "2025-04..2026-03",
        periodStartYm: "2025-04",
        periodEndYm: "2026-03",
        periodLabel: "Year 0",
        defaultDueYm: "2026-12",
        isYear0: true,
        isPlaceholder: true,
        needsInitialConfirmation: true,
        modelledAmount: null,
        existingBill: null,
      },
    ],
  };

  // Explicit 12-month horizon excludes 2028-02
  const sched12 = buildHmrcPaymentSchedule({ taxBills, isTransfersMode: false, todayYm: "2026-12", monthsAhead: 12 });
  assert.equal(sched12.length, 4);

  // Default 18-month horizon includes 2028-02 and excludes 2028-06
  const stdSchedule = buildHmrcPaymentSchedule({ taxBills, isTransfersMode: false, todayYm: "2026-12" });
  assert.equal(stdSchedule.length, 5);
  assert.equal(stdSchedule[4].dueLabel, "7 Feb 2028");
  assert.equal(stdSchedule[0].dueLabel, "1 Jan 2027");
  assert.equal(stdSchedule[0].taxType, "corp_tax");
  assert.equal(stdSchedule[0].amount, null);
  assert.equal(stdSchedule[0].needsConfirmation, true);
  assert.equal(stdSchedule[1].dueLabel, "7 Feb 2027");
  assert.equal(stdSchedule[1].taxType, "vat");
  assert.equal(stdSchedule[1].amount, 14000);
  assert.equal(stdSchedule[1].isExactDate, true);
  assert.equal(stdSchedule[2].dueLabel, "May 2027");
  assert.equal(stdSchedule[2].isExactDate, false);
  assert.equal(stdSchedule[2].instalmentIndex, 1);
  assert.equal(stdSchedule[2].instalmentCount, 2);
  assert.equal(stdSchedule[3].dueLabel, "Jun 2027");
  assert.equal(stdSchedule[3].instalmentIndex, 2);

  // Redaction preserves paymentSchedule for ClientUser and strips notes/recordedBy from currentMonthTransfers
  const payload = {
    ...makeSampleTaxesPayload(true),
    paymentSchedule: stdSchedule,
  };
  payload.taxPotSummary.currentMonthTransfers = {
    schemaReady: true,
    items: [
      { id: "m1", transferDate: "2026-12-14", transferYm: "2026-12", amount: 18050, accountName: "Tax Savings", reference: "Dec transfer", notes: "Internal note", recordedBy: "admin@test.com", source: "manual" },
    ],
    total: 18050,
  };
  const redacted = redactPortalTaxesPayloadForUser(payload, { email: "u@t.com", role: "ClientUser", isClientUser: true });
  assert.deepEqual(redacted.paymentSchedule, stdSchedule);
  assert.equal(redacted.taxPotSummary.currentMonthTransfers.items[0].amount, 18050);
  assert.equal("notes" in redacted.taxPotSummary.currentMonthTransfers.items[0], false);
  assert.equal("recordedBy" in redacted.taxPotSummary.currentMonthTransfers.items[0], false);
});

test("Cat165.8: Hybrid tax pot transfers merge precedence, auto drop-off on month close, and Eleven shortfall bridge", () => {
  const manual = [
    { id: "m-dec", transfer_date: "2026-12-14", transfer_ym: "2026-12", amount: 18050, account_name: "Tax Reserve", reference: "Dec transfer" },
    { id: "m-nov", transfer_date: "2026-11-14", transfer_ym: "2026-11", amount: 15000, account_name: "Tax Reserve" },
  ];
  const auto = [
    { id: "x-dec", transferDate: "2026-12-14", transferYm: "2026-12", amount: 18050, accountName: "Tax Reserve", source: "xero" },
    { id: "x-jan", transferDate: "2027-01-12", transferYm: "2027-01", amount: 16200, accountName: "Tax Reserve", source: "xero" },
  ];

  // Open window (Nov closed, Dec open): manual Dec overrides Xero Dec (no double-count); Nov excluded automatically
  const decOpen = mergeTaxPotTransfers({ asOfYm: "2026-11", todayYm: "2026-12", manualTransfers: manual, accountingTransfers: auto });
  assert.equal(decOpen.items.length, 1);
  assert.equal(decOpen.items[0].source, "manual");
  assert.equal(decOpen.total, 18050);
  assert.equal(decOpen.manualTotal, 18050);
  assert.equal(decOpen.autoTotal, 0);

  // Month rolled forward (Dec closed, Jan open): manual Dec drops out automatically; Xero Jan picked up
  const janOpen = mergeTaxPotTransfers({ asOfYm: "2026-12", todayYm: "2027-01", manualTransfers: manual, accountingTransfers: auto });
  assert.equal(janOpen.items.length, 1);
  assert.equal(janOpen.items[0].source, "xero");
  assert.equal(janOpen.total, 16200);

  // Same month closed (asOfYm === todayYm): empty bridge
  const closed = mergeTaxPotTransfers({ asOfYm: "2026-12", todayYm: "2026-12", manualTransfers: manual, accountingTransfers: auto });
  assert.equal(closed.total, 0);
  assert.deepEqual(closed.items, []);

  // Eleven scenario: closing balance leaves £22k shortfall; £18,050 Dec transfer bridges to £3,950 shortfall
  const taxSchedule = {
    vatBills: [
      {
        periodKey: "2026-09..2026-11",
        periodStartYm: "2026-09",
        periodEndYm: "2026-11",
        defaultDueYm: "2027-01",
        modelledAmount: 22000,
        existingBill: null,
      },
      // Paid in December after 30 Nov close -> deducted from effective reserve
      {
        periodKey: "2026-06..2026-08",
        periodStartYm: "2026-06",
        periodEndYm: "2026-08",
        defaultDueYm: "2026-12",
        modelledAmount: 1000,
        existingBill: { status: "paid", actualAmount: 1000, paidAt: "2026-12-07T10:00:00Z" },
      },
    ],
    corpTaxBills: [
      {
        periodKey: "2026-04..2027-03",
        periodStartYm: "2026-04",
        periodEndYm: "2027-03",
        defaultDueYm: "2027-12",
        modelledAmount: 30000,
        monthlyAccrualsByYm: { "2026-09": 10000, "2026-10": 10000, "2026-11": 10000 },
        existingBill: null,
      },
    ],
  };

  const withoutTransfer = computeTaxPotAdequacySummary({
    taxSchedule,
    asOfYm: "2026-11",
    taxReserveCash: 30000,
    hasTaxReserveAccount: true,
    postAsOfTransfersTotal: 0,
  });
  assert.equal(withoutTransfer.accruedUnpaidTotal, 52000);
  assert.equal(withoutTransfer.surplusOrShortfall, -23000); // 30000 - 1000 paid after close - 52000

  const withTransfer = computeTaxPotAdequacySummary({
    taxSchedule,
    asOfYm: "2026-11",
    taxReserveCash: 30000,
    hasTaxReserveAccount: true,
    postAsOfTransfersTotal: 18050,
  });
  assert.equal(withTransfer.closingTaxReserveCash, 30000);
  assert.equal(withTransfer.postAsOfTransfersTotal, 18050);
  assert.equal(withTransfer.paidAfterAsOfOutflow, 1000);
  assert.equal(withTransfer.taxReserveCash, 47050);
  assert.equal(withTransfer.surplusOrShortfall, -4950);
  assert.equal(withTransfer.status, "shortfall");
});

test("Cat165.9: Tax transfers API, service firewall, and migration 0066 enforce Rule 15 hardening", () => {
  const apiSrc = readRel("pages/api/pma/tax-transfers.js");
  for (const reqToken of [
    "resolveLiveSessionUser",
    "assertTrustedOrigin",
    "isReadOnlySession",
    "checkRateLimit",
    "assertSetupClientSheetBinding",
    "installSheetIdBoundary",
    "sanitizeSpreadsheetTerms",
  ]) {
    assert.ok(apiSrc.includes(reqToken), `tax-transfers API must enforce ${reqToken}`);
  }

  const svcSrc = readRel("services/taxTransfersService.js");
  assert.equal(/(?:\bfrom\s+|\bimport\s*\()\s*["'][^"']*(?:sheetsClient|googleapis)/i.test(svcSrc), false, "taxTransfersService must stay Stage 7D firewall compliant");
  assert.ok(svcSrc.includes("SECURITY VIOLATION"), "taxTransfersService must guard against browser import");
  assert.ok(svcSrc.includes("refreshStoredIntegrationToken"), "taxTransfersService must refresh tokens safely");

  const migSrc = readRel("supabase/migrations/0066_tax_pot_transfers.sql");
  assert.ok(migSrc.includes("CREATE TABLE IF NOT EXISTS public.pulse_tax_transfers"));
  assert.ok(migSrc.includes("ENABLE ROW LEVEL SECURITY"));
  assert.ok(migSrc.includes("FORCE ROW LEVEL SECURITY"));
  assert.ok(migSrc.includes("pulse_tax_transfers_deny_all_anon"));
  assert.ok(migSrc.includes("REVOKE ALL ON TABLE public.pulse_tax_transfers FROM PUBLIC, anon, authenticated"));
});

test("Cat165.10: VATView renders HMRC payment schedule in both modes, Record transfer button for managers, and Effective tax pot", () => {
  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(vatSrc.includes("renderHmrcPaymentScheduleCard({ embedded: false })"), "Standard mode must render standalone HMRC payment schedule");
  assert.ok(vatSrc.includes("renderHmrcPaymentScheduleCard({ embedded: true })"), "Transfers mode must embed HMRC payment schedule in Tax savings summary");
  assert.ok(vatSrc.includes("HMRC payment schedule (next 18 months)") && vatSrc.includes("Next 18 months"));
  assert.equal(vatSrc.includes("12 months"), false, "All HMRC payment schedule copy must reflect 18 months");
  assert.equal(vatSrc.includes("As of {pot.asOfLabel}"), false, "As of Nov-26 pill must be removed from Tax savings summary heading");
  assert.ok(vatSrc.includes("Effective tax pot"), "Transfers summary must display Effective tax pot footer");
  assert.ok(vatSrc.includes("+ Record transfer"), "Managers must have Record transfer button");
  assert.ok(vatSrc.includes("handleRecordTaxTransfer") && vatSrc.includes("/api/pma/tax-transfers"));
  assert.equal((vatSrc.match(/className="portal-kpi-grid"/g) || []).length, 1);
  assert.equal(vatSrc.includes("VAT!Rows") || vatSrc.includes("Performance!Rows"), false);
});

test("Cat165.11: isBankInterestInflow excludes interest credits while preserving real tax reserve transfers", () => {
  assert.equal(isBankInterestInflow({ contactName: "Starling Bank", reference: "Interest received" }), true);
  assert.equal(isBankInterestInflow({ descriptions: ["Gross interest credit Dec 26"] }), true);
  assert.equal(isBankInterestInflow({ accountNames: ["Bank Interest Income"] }), true);
  assert.equal(
    isBankInterestInflow({
      contactName: "Tide Savings",
      reference: "Monthly credit",
      accountCodes: ["800"],
      interestAccountCodes: new Set(["800"]),
    }),
    true
  );

  assert.equal(isBankInterestInflow({ contactName: "Current Account", reference: "Monthly tax transfer" }), false);
  assert.equal(isBankInterestInflow({ contactName: "HMRC", reference: "VAT refund Q3" }), false);
  assert.equal(isBankInterestInflow({ descriptions: ["Transfer from operating account"], accountCodes: ["200"], interestAccountCodes: new Set(["800"]) }), false);
});

test("Cat165.12: mergeTaxPotTransfers adds pending Transfer to be made when current month has no actual transfer and removes it once paid", () => {
  const expected = {
    sourceYm: "2026-11",
    sourceMonthLabel: "Nov 26",
    amount: 18050,
    vatAmount: 12050,
    corpTaxAmount: 6000,
  };

  // No actual Dec transfer yet -> synthetic pending transfer appended
  const pendingRes = mergeTaxPotTransfers({
    asOfYm: "2026-11",
    todayYm: "2026-12",
    manualTransfers: [],
    accountingTransfers: [],
    expectedCurrentMonthTransfer: expected,
  });
  assert.equal(pendingRes.items.length, 1);
  assert.equal(pendingRes.items[0].source, "pending");
  assert.equal(pendingRes.items[0].isPendingTransfer, true);
  assert.equal(pendingRes.items[0].amount, 18050);
  assert.equal(pendingRes.hasPendingTransfer, true);
  assert.equal(pendingRes.actualTotal, 0);
  assert.equal(pendingRes.pendingTotal, 18050);
  assert.equal(pendingRes.total, 18050);

  // Actual Dec transfer detected -> pending item automatically suppressed (zero double-counting)
  const settledRes = mergeTaxPotTransfers({
    asOfYm: "2026-11",
    todayYm: "2026-12",
    manualTransfers: [],
    accountingTransfers: [{ id: "x-dec", transferDate: "2026-12-14", transferYm: "2026-12", amount: 18050, accountName: "Tax Reserve", source: "xero" }],
    expectedCurrentMonthTransfer: expected,
  });
  assert.equal(settledRes.items.length, 1);
  assert.equal(settledRes.items[0].source, "xero");
  assert.equal(settledRes.hasPendingTransfer, false);
  assert.equal(settledRes.actualTotal, 18050);
  assert.equal(settledRes.pendingTotal, 0);
  assert.equal(settledRes.total, 18050);
});

test("Cat165.13: Desktop duplication fix, liability label, funding status thresholds, and PMA visibility pills across Taxes/Budget/Cash", () => {
  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(vatSrc.includes(".taxes-view-root :global(.portal-mobile-card-list)"), "VATView must scope mobile card list rule globally under .taxes-view-root to prevent desktop duplication");
  assert.ok(vatSrc.includes("Accrued unpaid tax liability"), "Must rename Accrued unpaid tax needed -> Accrued unpaid tax liability");
  assert.equal(vatSrc.includes("Accrued unpaid tax needed"), false);
  assert.ok(vatSrc.includes("coverPct > 90") && vatSrc.includes("coverPct > 75"), "Funding status card must use >90% green and >75% orange thresholds");
  assert.ok(vatSrc.includes("Transfer to be made"), "VATView must render orange Transfer to be made pill");
  assert.ok(vatSrc.includes("PmaPortalVisibilityPill") && vatSrc.includes('pageKey="taxes"'));

  const budgetSrc = readRel("components/BudgetView.jsx");
  assert.ok(budgetSrc.includes("PmaPortalVisibilityPill") && budgetSrc.includes('pageKey="budget"'));

  const cashSrc = readRel("components/CashEditView.jsx");
  assert.ok(cashSrc.includes("PmaPortalVisibilityPill") && cashSrc.includes('pageKey="cash"'));

  const settingsViewSrc = readRel("components/ClientSettingsView.jsx");
  assert.ok(settingsViewSrc.includes("setting-pulse-showTaxes") && settingsViewSrc.includes("Show taxes page?"));

  const settingsApiSrc = readRel("pages/api/client-settings.js");
  assert.ok(settingsApiSrc.includes("set_portal_page_visibility") && settingsApiSrc.includes("setPortalPageVisibility"));

  const portalTaxesApiSrc = readRel("pages/api/portal/taxes.js");
  assert.ok(
    portalTaxesApiSrc.includes("assertPortalCashOrTaxesAllowed") &&
      portalTaxesApiSrc.includes('feature: "taxes"') &&
      readRel("services/setupService.js").includes("flags.showTaxes")
  );
});

test("Cat165.14: Next month's forecast transfer includes rebalance adjustments, stays separate from effective pot, and subbar sits below KPI cards", () => {
  const monthCols = Array.from({ length: 12 }, (_, idx) => {
    const abs = 2025 * 12 + 3 + idx; // Apr 25 .. Mar 26
    const y = Math.floor(abs / 12);
    const m = abs % 12;
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return { colIdx: 6 + idx, label: `${names[m]} ${String(y).slice(-2)}`, year: y, monthIdx: m, absMonth: abs };
  });

  const makeRebalFixture = (rebalAmt) => ({
    fyConfigs: [{ id: "fy1", label: "FY1", fyStartYm: "2025-04", monthCols }],
    defaultFyIndex: 0,
    vatScheme: "Accrual",
    isTransfersMode: true,
    sections: [
      {
        key: "confirmed",
        rows: [
          {
            sheetRow: 8,
            label: "VAT owed to HMRC",
            isTotalRow: true,
            fyData: { fy1: { months: monthCols.map((_, i) => ({ value: i === 3 ? 2400 : 1000, isError: false })) } },
          },
        ],
      },
    ],
    corpTax: {
      sections: [
        {
          key: "cashflow",
          rows: [
            {
              sheetRow: 63,
              label: "Corp tax excl pipeline",
              fyData: { fy1: { months: monthCols.map((_, i) => ({ value: i === 3 ? 1100 : 500, isError: false })) } },
            },
          ],
        },
      ],
      unifiedByFy: {
        fy1: {
          fyId: "fy1",
          fyStartYm: "2025-04",
          monthStatuses: ["Actual", "Actual", "Actual", "Forecast", ...new Array(8).fill("Forecast")],
          modelledTaxMonths: new Array(12).fill(600),
          modelledTaxTotal: 7200,
          effectiveRatePct: 19,
          rateBasis: "annualised_ytd",
          hasActualBill: false,
        },
      },
    },
    taxBills: {
      vatBills: [
        {
          taxType: "vat",
          periodKey: "2025-04..2025-06",
          periodStartYm: "2025-04",
          periodEndYm: "2025-06",
          periodLabel: "Apr–Jun 25",
          defaultDueYm: "2025-08",
          modelledAmount: 3000,
          existingBill: {
            status: "confirmed",
            actualAmount: 3000 + rebalAmt,
            cashflowMode: "transfers_rebalance",
            rebalanceSchedule: [{ payment_ym: "2025-08", amount: rebalAmt }],
          },
        },
      ],
      corpTaxBills: [],
    },
    todayYm: "2025-07", // sourceYm = 2025-07 (idx 3), targetYm = 2025-08
  });

  // Positive rebalance top-up leg scheduled in next month
  const posSummary = computeTaxesKpiSummary(makeRebalFixture(350));
  assert.deepEqual(posSummary.nextMonthForecastTransfer, {
    targetYm: "2025-08",
    targetMonthLabel: "Aug 25",
    sourceYm: "2025-07",
    sourceMonthLabel: "Jul 25",
    vatAmount: 2400,
    corpTaxAmount: 1100,
    rebalanceAmount: 350,
    totalAmount: 3850,
    hasData: true,
  });

  // Negative rebalance credit leg scheduled in next month
  const negSummary = computeTaxesKpiSummary(makeRebalFixture(-200));
  assert.equal(negSummary.nextMonthForecastTransfer.rebalanceAmount, -200);
  assert.equal(negSummary.nextMonthForecastTransfer.totalAmount, 3300);

  // Survives portal redaction intact with zero spreadsheet coordinates
  const payload = { ...makeSampleTaxesPayload(true), kpiSummary: posSummary };
  payload.taxPotSummary.nextMonthForecastTransfer = posSummary.nextMonthForecastTransfer;
  const redacted = redactPortalTaxesPayloadForUser(payload, { email: "u@t.com", role: "ClientUser", isClientUser: true });
  assert.deepEqual(redacted.kpiSummary.nextMonthForecastTransfer, posSummary.nextMonthForecastTransfer);
  assert.deepEqual(redacted.taxPotSummary.nextMonthForecastTransfer, posSummary.nextMonthForecastTransfer);
  assert.equal("sheetRow" in redacted.taxPotSummary.nextMonthForecastTransfer, false);

  // UI contracts in VATView.jsx
  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(vatSrc.includes("Next month&apos;s forecast transfer"), "VATView must render Next month's forecast transfer card");
  assert.equal((vatSrc.match(/className="portal-kpi-grid"/g) || []).length, 1, "VATView must keep exactly 1 .portal-kpi-grid");

  // Layout order: .portal-title-row < .portal-kpi-grid < .portal-subbar-row < VAT section
  const titleIdx = vatSrc.indexOf('className="portal-title-row"');
  const kpiIdx = vatSrc.indexOf('className="portal-kpi-grid"');
  const subbarIdx = vatSrc.indexOf('className="portal-subbar-row"');
  const vatSectionIdx = vatSrc.indexOf("── 1. VAT SECTION ──");
  assert.ok(titleIdx > 0 && kpiIdx > titleIdx, ".portal-kpi-grid must follow .portal-title-row");
  assert.ok(subbarIdx > kpiIdx, ".portal-subbar-row (FY selector + VAT/Quarters/Transfers pills) must sit BELOW .portal-kpi-grid");
  assert.ok(vatSectionIdx > subbarIdx, ".portal-subbar-row must sit above the VAT section");
});

test("Cat165.15: Calendar FY label helper and whole-codebase elimination of internal FY0/FY1/FY2/Year 0 user-facing labels", () => {
  // 1. Pure helper checks
  assert.equal(isInternalFySlotLabel("FY1"), true);
  assert.equal(isInternalFySlotLabel("FY2 total"), true);
  assert.equal(isInternalFySlotLabel("FY3"), true);
  assert.equal(isInternalFySlotLabel("Year 0"), true);
  assert.equal(isInternalFySlotLabel("Total"), true);
  assert.equal(isInternalFySlotLabel("FY26"), false);
  assert.equal(isInternalFySlotLabel("FY26 total"), false);
  assert.equal(isInternalFySlotLabel("FY 25/26"), false);

  assert.equal(deriveCalendarFyLabelFromEndYm("2026-03"), "FY26");
  assert.equal(deriveCalendarFyLabelFromEndYm("2026-06-30"), "FY26");
  assert.equal(deriveCalendarFyLabelFromEndYm("Jun 27"), "FY27");
  assert.equal(deriveCalendarFyLabelFromStartYm("2025-07"), "FY26");
  assert.equal(deriveCalendarFyLabelFromStartYm("2025-04"), "FY26");
  assert.equal(deriveCalendarFyLabelFromStartYm("2026-01"), "FY26");
  assert.equal(
    deriveCalendarFyLabelFromMonths([{ isoMonth: "2025-07", label: "Jul 25" }, { isoMonth: "2026-06", label: "Jun 26" }]),
    "FY26"
  );
  assert.equal(
    resolveCalendarFyLabel({ rawHeader: "FY1 total", fyStartYm: "2025-07", fallback: "FY1" }),
    "FY26"
  );
  assert.equal(
    resolveCalendarFyLabel({ rawHeader: "FY 25/26", fyStartYm: "2025-04", fallback: "FY1" }),
    "FY 25/26"
  );
  assert.equal(
    sanitizeInternalFyPeriodLabel("FY1 (Jul 25 – Jun 26)", { periodStartYm: "2025-07", periodEndYm: "2026-06" }),
    "FY26 (Jul 25 – Jun 26)"
  );
  assert.equal(
    sanitizeInternalFyPeriodLabel("Year 0 (Apr 24 – Mar 25)", { periodStartYm: "2024-04", periodEndYm: "2025-03" }),
    "FY25 (Apr 24 – Mar 25)"
  );
  assert.equal(
    sanitizeInternalFyPeriodLabel("FY1", { periodStartYm: "2025-04", periodEndYm: "2026-03" }),
    "FY26"
  );

  // 2. buildClientTaxObligationPeriods emits real calendar FY labels (Incredibble July start)
  const fyCal = computeFyCalendar("2025-07-01", { fyCount: 3 });
  const sched = buildClientTaxObligationPeriods({
    tenantKeyInfo: { tax_payment_method: "Standard", vat_payment_scheme: "Accrual" },
    fyCalendar: fyCal,
    bridgeFyCalendar: fyCal,
    taxBills: [
      {
        id: "stale-bill-1",
        tax_type: "corp_tax",
        period_key: "2025-07..2026-06",
        period_start_ym: "2025-07",
        period_end_ym: "2026-06",
        period_label: "FY1 (Jul 25 – Jun 26)",
        default_due_ym: "2027-03",
        actual_amount: 15000,
        cashflow_mode: "standard",
        payment_schedule: [{ id: "i1", payment_ym: "2027-03", amount: 15000 }],
        status: "confirmed",
      },
    ],
  });
  assert.equal(sched.corpTaxBills[0].periodLabel, "FY25 (Jul 24 – Jun 25)");
  assert.equal(sched.corpTaxBills[1].periodLabel, "FY26 (Jul 25 – Jun 26)");
  assert.equal(sched.corpTaxBills[1].existingBill.periodLabel, "FY26 (Jul 25 – Jun 26)");
  assert.equal(sched.corpTaxBills[2].periodLabel, "FY27 (Jul 26 – Jun 27)");
  assert.equal(sched.corpTaxBills.some((b) => /\b(FY[0-3]|Year 0)\b/i.test(b.periodLabel)), false);

  // 3. KPI Card 2, HMRC payment schedule, and adequacy breakdown heal legacy "FY1" / "Year 0" period labels
  const legacyTaxBills = {
    vatBills: [],
    corpTaxBills: [
      {
        taxType: "corp_tax",
        periodKey: "2024-07..2025-06",
        periodStartYm: "2024-07",
        periodEndYm: "2025-06",
        periodLabel: "Year 0 (Jul 24 – Jun 25)",
        defaultDueYm: "2026-03",
        modelledAmount: 9000,
        existingBill: null,
      },
      {
        taxType: "corp_tax",
        periodKey: "2025-07..2026-06",
        periodStartYm: "2025-07",
        periodEndYm: "2026-06",
        periodLabel: "FY1 (Jul 25 – Jun 26)",
        defaultDueYm: "2027-03",
        modelledAmount: 14000,
        existingBill: null,
      },
    ],
  };
  const healedSummary = computeTaxesKpiSummary({
    fyConfigs: [{ id: "fy1", label: "FY1", fyStartYm: "2025-07", monthCols: [{ year: 2025, monthIdx: 6, label: "Jul 25" }, { year: 2026, monthIdx: 5, label: "Jun 26" }] }],
    taxBills: legacyTaxBills,
    todayYm: "2026-12",
  });
  assert.equal(healedSummary.nextCorpTaxPayment.periodLabel, "FY26 (Jul 25 – Jun 26)");
  const healedSchedule = buildHmrcPaymentSchedule({ taxBills: legacyTaxBills, todayYm: "2026-12" });
  assert.equal(healedSchedule[0].periodLabel, "FY26 (Jul 25 – Jun 26)");
  const healedAdequacy = computeTaxPotAdequacySummary({
    taxSchedule: legacyTaxBills,
    asOfYm: "2025-11",
    taxReserveCash: 10000,
    hasTaxReserveAccount: true,
  });
  assert.equal(healedAdequacy.accruedItems[0].periodLabel, "FY25 (Jul 24 – Jun 25)");
  assert.equal(healedAdequacy.accruedItems[1].periodLabel, "FY26 (Jul 25 – Jun 26)");

  // 4. buildDepreciationFyList emits calendar FY labels
  const depFys = buildDepreciationFyList("1-Jul-2025", { fyCount: 3 });
  assert.deepEqual(depFys.map((f) => f.fyLabel), ["FY26", "FY27", "FY28"]);

  // 5. Static source checks on fixed user-facing copy
  assert.equal(readRel("components/setup/CreateBudgetModal.jsx").includes("FY1 total"), false);
  assert.equal(readRel("components/setup/CreateBudgetModal.jsx").includes("FY1 Revenue"), false);
  assert.equal(readRel("components/setup/InitialTaxPaymentsModal.jsx").includes('"(FY1)"'), false);
  assert.equal(readRel("components/setup/InitialTaxPaymentsModal.jsx").includes('"(Year 0)"'), false);
  assert.equal(readRel("components/OnboardingChecklistView.jsx").includes("FY1 budget saved."), false);
  assert.equal(readRel("components/ClientSettingsView.jsx").includes("non-April FY1"), false);
  assert.equal(readRel("components/CrossCheckView.jsx").includes("pre-FY1 historical jobs"), false);
  assert.equal(readRel("services/taxSetupService.js").includes('"FY1 VAT forecast"'), false);
});

test("Cat165.16: Default-collapsed Taxes sections, £0 corporation tax row in accrued breakdown, and hover/click popovers", () => {
  // 1. £0 corporation tax row retained in accruing in-progress FY and completed unpaid FY
  const zeroCtSchedule = {
    vatBills: [],
    corpTaxBills: [
      {
        taxType: "corp_tax",
        periodKey: "2024-07..2025-06",
        periodStartYm: "2024-07",
        periodEndYm: "2025-06",
        periodLabel: "FY25 (Jul 24 – Jun 25)",
        defaultDueYm: "2026-03",
        modelledAmount: 0,
        monthlyAccrualsByYm: { "2024-07": 0, "2024-08": 0 },
        existingBill: null,
      },
      {
        taxType: "corp_tax",
        periodKey: "2025-07..2026-06",
        periodStartYm: "2025-07",
        periodEndYm: "2026-06",
        periodLabel: "FY26 (Jul 25 – Jun 26)",
        defaultDueYm: "2027-03",
        modelledAmount: 0,
        monthlyAccrualsByYm: { "2025-07": 100, "2025-08": -150, "2025-09": 0 },
        existingBill: null,
      },
    ],
  };

  const zeroRes = computeTaxPotAdequacySummary({
    taxSchedule: zeroCtSchedule,
    asOfYm: "2025-09",
    taxReserveCash: 500,
    hasTaxReserveAccount: true,
  });
  assert.equal(zeroRes.adequacySchemaVersion, 3);
  assert.equal(zeroRes.accruedUnpaidCorpTax, 0);
  assert.equal(zeroRes.status, "clear");
  assert.equal(zeroRes.accruedItems.length, 2, "Both completed and accruing £0 Corp tax rows must appear");
  assert.equal(zeroRes.accruedItems[0].accruedAmount, 0);
  assert.equal(zeroRes.accruedItems[1].accruedAmount, 0);
  assert.equal(zeroRes.accruedItems[1].rawAccruedTotal, -50);
  assert.equal(zeroRes.accruedItems[1].breakdownLines.length, 3);
  assert.ok(String(zeroRes.accruedItems[1].breakdownNote || "").includes("net negative"));
  assert.ok(readRel("components/VATView.jsx").includes("rawAccruedTotal") && readRel("components/VATView.jsx").includes("Cumulative monthly accruals are net negative (${formatMoney(netNegVal)})"));

  // 2. Non-zero breakdown lines sum accurately and survive portal redaction with zero sheet coords
  const nonZeroSchedule = {
    vatBills: [
      {
        taxType: "vat",
        periodKey: "2026-09..2026-11",
        periodStartYm: "2026-09",
        periodEndYm: "2026-11",
        periodLabel: "Sep–Nov 26",
        defaultDueYm: "2027-01",
        modelledAmount: 18000,
        monthlyAccrualsByYm: { "2026-09": 5000, "2026-10": 6000, "2026-11": 7000 },
        existingBill: null,
      },
    ],
    corpTaxBills: [
      {
        taxType: "corp_tax",
        periodKey: "2026-07..2027-06",
        periodStartYm: "2026-07",
        periodEndYm: "2027-06",
        periodLabel: "FY27 (Jul 26 – Jun 27)",
        defaultDueYm: "2028-03",
        modelledAmount: 30000,
        monthlyAccrualsByYm: { "2026-07": 2000, "2026-08": 2500, "2026-09": 3000, "2026-10": 1500, "2026-11": 1000 },
        existingBill: null,
      },
    ],
  };
  const nonZeroRes = computeTaxPotAdequacySummary({
    taxSchedule: nonZeroSchedule,
    asOfYm: "2026-11",
    taxReserveCash: 20000,
    hasTaxReserveAccount: true,
  });
  const vatLineSum = nonZeroRes.accruedItems[0].breakdownLines.reduce((a, l) => a + l.amount, 0);
  const ctLineSum = nonZeroRes.accruedItems[1].breakdownLines.reduce((a, l) => a + l.amount, 0);
  assert.equal(vatLineSum, 18000);
  assert.equal(ctLineSum, 10000);

  const payload = makeSampleTaxesPayload(true);
  payload.taxPotSummary.adequacy = nonZeroRes;
  const redacted = redactPortalTaxesPayloadForUser(payload, { email: "u@t.com", role: "ClientUser", isClientUser: true });
  assert.deepEqual(redacted.taxPotSummary.adequacy.accruedItems[0].breakdownLines, nonZeroRes.accruedItems[0].breakdownLines);
  assert.deepEqual(redacted.taxPotSummary.adequacy.accruedItems[1].breakdownLines, nonZeroRes.accruedItems[1].breakdownLines);

  // 3. Static UI checks in VATView.jsx
  const vatSrc = readRel("components/VATView.jsx");
  for (const stateDecl of [
    "const [showVatTotalSection, setShowVatTotalSection] = useState(false);",
    "const [showVatBillsSection, setShowVatBillsSection] = useState(false);",
    "const [showCorpTaxBillsSection, setShowCorpTaxBillsSection] = useState(false);",
    "const [showHmrcScheduleSection, setShowHmrcScheduleSection] = useState(false);",
  ]) {
    assert.ok(vatSrc.includes(stateDecl), `Missing default-collapsed state: ${stateDecl}`);
  }
  assert.ok(
    vatSrc.includes('const isCollapsible = Boolean(canManageTaxes && keyPrefix === "primary" && section.key === "total");'),
    "Only Admin/CM primary VAT total table should start collapsed"
  );
  assert.ok(vatSrc.includes("createPortal") && vatSrc.includes("taxHoverPopover"), "Must render portalized hover popover");
  assert.ok(vatSrc.includes("Hover or click amounts for breakdown"), "Must hint users that amounts support hover/click breakdown");
  assert.equal((vatSrc.match(/className="portal-kpi-grid"/g) || []).length, 1, "Must keep exactly 1 .portal-kpi-grid");
});
