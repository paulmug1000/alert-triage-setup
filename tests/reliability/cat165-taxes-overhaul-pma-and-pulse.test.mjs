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
} from "../../utils/taxesKpiHelper.js";

const ROOT = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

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

test("Cat165.3: Portal URL routing registers taxes view slug and leaves PortalShell menu untouched", () => {
  assert.equal(normalizePortalViewSlug("taxes"), "taxes");
  assert.equal(normalizePortalViewSlug("vat"), "taxes");
  assert.deepEqual(VIEW_ALLOWED_PARAM_KEYS.taxes, ["fy"]);
  assert.ok(PORTAL_NAV_SECTION_VIEWS.keyData.includes("taxes"));

  const portalIndex = readRel("pages/portal/index.jsx");
  assert.ok(portalIndex.includes("PortalTaxesView") && portalIndex.includes('activeView === "taxes"'));

  const shellSrc = readRel("components/portal/PortalShell.jsx");
  assert.equal(shellSrc.includes('getPortalViewHref("taxes")'), false, "PortalShell nav link is deferred to follow-up");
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

  const stdCards = buildTaxesKpiCards({ vatData: { isTransfersMode: false, vatScheme: "Accrual", kpiSummary: stdSummary } });
  assert.equal(stdCards.length, 4);
  assert.deepEqual(stdCards.map((c) => c.key), ["next_vat_return", "next_vat_payment", "next_corp_tax_payment", "corp_tax_ytd"]);
  assert.equal(stdCards[2].value, "TBC");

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
  assert.deepEqual(txCards.map((c) => c.key), ["next_vat_return", "next_vat_payment", "next_corp_tax_payment", "monthly_transfer_required"]);
  assert.equal(txCards[0].inlinePill.text, "Refund");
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
