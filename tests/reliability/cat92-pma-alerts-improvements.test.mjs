import "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  isCreditNoteAlert,
  formatSignedGbp,
  getFlagName,
  getReadableAlertTypeLabel,
  getProactiveCardTitle,
  parseInfoAlertDetail,
  parseRetroactiveOutgoingsDetail,
} = await import("../../utils/helpers.js");
const { computeExpenseTransactionBreakdownEdits_ } = await import(
  "../../services/nativeOutgoingsSyncService.js"
);
const {
  checkDeletedInvoices_,
  computeAdjustedUninvoicedRevenueValues_,
  handleAdjustUninvoicedRevenue,
} = await import("../../services/proactiveChecks.js");
const {
  buildDeleteExtraJobAndAdjustAmountOptions_,
  analyzeRechargedExpenseDiscrepancy_,
} = await import("../../services/triageAnalyzerService.js");
const { isCachedDiscrepancyRowPendingRebuild_ } = await import(
  "../../services/triageSweepService.js"
);
const {
  FLAG_NAMES,
  findPipelineInvoiceInfoMatches_,
} = await import(
  "../../services/triageShared.js"
);

test("Cat92.1: credit note detection, signed GBP formatting, flag names, and deleted card titles", () => {
  assert.equal(formatSignedGbp(1500), "£1,500.00");
  assert.equal(formatSignedGbp(-500), "-£500.00");
  assert.equal(formatSignedGbp(-500, { useCommas: false }), "-£500.00");
  assert.equal(formatSignedGbp(276, { showPlus: true }), "+£276.00");
  assert.equal(formatSignedGbp(0), "£0.00");

  assert.equal(isCreditNoteAlert({ isCreditNote: true }), true);
  assert.equal(isCreditNoteAlert({ invoiceType: "ACCRECCREDIT" }), true);
  assert.equal(isCreditNoteAlert({ summary: { invoiceType: "CREDITMEMO" } }), true);
  assert.equal(isCreditNoteAlert({ data: { accounting: ["Client", "Job", "-600", "-500", "-100", "2164-1"] } }), true);
  assert.equal(isCreditNoteAlert({ invoiceNo: "CN-0042", amount: "100.00" }), true);
  assert.equal(isCreditNoteAlert({ invoiceNo: "INV-0042", data: { accounting: ["Client", "Job", "1200", "1000", "200", "INV-0042"] } }), false);

  assert.equal(getFlagName("invoiceDashboardDiscr", { invoiceNo: "CN-0042" }), "Credit note discrepancy");
  assert.equal(getFlagName("invoiceDashboardDiscr", { invoiceNo: "INV-0042", amount: 500 }), "Invoice discrepancy");
  assert.equal(getFlagName("crmCopiedConfChecked"), "Pipeline job promoted to confirmed");
  assert.equal(FLAG_NAMES.crmCopiedConfChecked, "Pipeline job promoted to confirmed");
  assert.equal(getReadableAlertTypeLabel("crmCopiedConfChecked"), "Pipeline job promoted to confirmed");
  assert.equal(
    parseInfoAlertDetail("crmCopiedConfChecked", "Copied Pipeline Project to Confirmed: Acme | Brand Refresh [CRM-101]").highlight,
    "Pipeline job promoted to confirmed jobs."
  );
  assert.equal(
    parseInfoAlertDetail("crmCopiedConfChecked", "Updated Pipeline: Row 5, Acme | Brand Refresh - Copied Status: 'No' -> 'Yes'").highlight,
    "Pipeline job promoted to confirmed jobs."
  );
  assert.equal(
    parseInfoAlertDetail("crmCopiedConfChecked", "Unstructured promotion line").highlight,
    "Pipeline job promoted to confirmed jobs."
  );

  assert.equal(
    getProactiveCardTitle({ alertType: "deleted_invoice", isCreditNote: true, invoiceRef: "CN-0042" }),
    "Credit note reference in Pulse was not found in accounting"
  );
  assert.equal(
    getProactiveCardTitle({ alertType: "deleted_invoice", invoiceRef: "INV-0042", amount: "500.00" }),
    "Invoice reference in Pulse was not found in accounting"
  );
  assert.equal(
    getProactiveCardTitle({ alertType: "retroactive_outgoings_update" }),
    "Actual expenses were added to a past month"
  );
});

test("Cat92.2: parseRetroactiveOutgoingsDetail formats new and legacy summaries without delta triangles", () => {
  const newDetail = [
    "Nov 2026: Automated P&L sync updated expenses for finalised month: £4,918.24 → £4,954.24 (+£36.00):",
    "• 600 - Office: £4,918.24 → £4,954.24 (+£36.00)",
    "  - Added transaction: Supplier X (+£36.00)",
  ].join("\n");
  const parsedNew = parseRetroactiveOutgoingsDetail(newDetail, "P&L outgoings updated: 2026-11 (+£36.00)");
  assert.equal(parsedNew.hasMoreDetails, true);
  assert.equal(
    parsedNew.basicLines[0],
    "Nov 2026: Automated P&L sync updated expenses for finalised month: £4,918.24 → £4,954.24 (+£36.00):"
  );
  assert.equal(parsedNew.basicLines[1], "• 600 - Office: £4,918.24 → £4,954.24 (+£36.00)");
  assert.equal(parsedNew.basicLines.length, 2);
  assert.equal(parsedNew.fullText.includes("Δ"), false);

  const legacyV2Detail = [
    "Automated P&L sync updated Outgoings for finalized month 2026-11 - £4918.24 → £4954.24 (Δ +£36.00):",
    "• 600 - Office: £4918.24 → £4954.24 (Δ +£36.00)",
    "  - Amount changed: Supplier X: £100.00 → £136.00 (Δ +£36.00)",
  ].join("\n");
  const parsedLegacyV2 = parseRetroactiveOutgoingsDetail(legacyV2Detail, "P&L outgoings updated: 2026-11 (Δ +£36.00)");
  assert.equal(parsedLegacyV2.hasMoreDetails, true);
  assert.equal(
    parsedLegacyV2.basicLines[0],
    "Nov 2026: Automated P&L sync updated expenses for finalised month: £4,918.24 → £4,954.24 (+£36.00):"
  );
  assert.equal(parsedLegacyV2.basicLines[1], "• 600 - Office: £4,918.24 → £4,954.24 (+£36.00)");
  assert.equal(parsedLegacyV2.fullText.includes("Δ"), false);
  assert.ok(parsedLegacyV2.fullText.includes("  - Amount changed: Supplier X: £100.00 → £136.00 (+£36.00)"));

  const legacyDetail = [
    "Automated P&L sync updated Outgoings for finalized month 2026-09:",
    "• 600 - Office: £100.00 → £400.00 (Δ +£300.00)",
    "• 620 - Software: £50.00 → £26.00 (Δ -£24.00)",
  ].join("\n");
  const parsedLegacyFromSum = parseRetroactiveOutgoingsDetail(legacyDetail, "P&L outgoings updated: 2026-09 (Δ +£276.00)");
  assert.equal(
    parsedLegacyFromSum.basicLines[0],
    "Sep 2026: Automated P&L sync updated expenses for finalised month (+£276.00):"
  );
  assert.equal(parsedLegacyFromSum.basicLines[1], "• 600 - Office: £100.00 → £400.00 (+£300.00)");
  assert.equal(parsedLegacyFromSum.basicLines[2], "• 620 - Software: £50.00 → £26.00 (-£24.00)");
  assert.equal(parsedLegacyFromSum.fullText.includes("Δ"), false);

  const parsedLegacyFromBullets = parseRetroactiveOutgoingsDetail(legacyDetail, "");
  assert.equal(
    parsedLegacyFromBullets.basicLines[0],
    "Sep 2026: Automated P&L sync updated expenses for finalised month (+£276.00):"
  );
});

test("Cat92.3: computeExpenseTransactionBreakdownEdits_ emits overall before -> after (delta) on line 1", async () => {
  const buildInputs = (initialOffice, initialBank, plOffice, plBank) => {
    const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
    outgoingsValues[0][6] = "Sep 26";
    outgoingsValues[117][0] = "Overheads";
    outgoingsValues[123][0] = "Other expenses";
    outgoingsValues[125][0] = "600 - Office";
    outgoingsValues[125][6] = initialOffice;
    outgoingsValues[126][0] = "620 - Bank charges";
    outgoingsValues[126][6] = initialBank;
    outgoingsValues[226][0] = "Total other expenses";

    const plCompGrid = Array.from({ length: 240 }, () => Array(20).fill(""));
    plCompGrid[19][5] = "Overhead";
    plCompGrid[88][4] = "600 - Office";
    plCompGrid[89][4] = "620 - Bank charges";

    const plFromAppGrid = [
      ["Description", "September 2026"],
      ["600 - Office", plOffice],
      ["620 - Bank charges", plBank],
    ];
    return { outgoingsValues, plCompGrid, plFromAppGrid };
  };

  const reconGrid = Array.from({ length: 5 }, () => Array(100).fill(""));
  reconGrid[1][95] = true;

  // Positive delta: 1808.98 -> 2084.98 (delta +£276.00)
  const posIn = buildInputs(1500, 308.98, 1776, 308.98);
  const posRes = await computeExpenseTransactionBreakdownEdits_({
    ...posIn,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: { "2609": reconGrid },
    expenseRows: [],
    storedFingerprints: {},
    nowDate: new Date("2026-10-05T12:00:00Z"),
    allowQuarantine: false,
  });
  assert.equal(posRes.success, true);
  assert.equal(posRes.autoLogEntries.length, 1);
  assert.equal(posRes.autoLogEntries[0].summary, "P&L outgoings updated: 2026-09 (+£276.00)");
  assert.ok(
    posRes.autoLogEntries[0].details.startsWith(
      "Sep 2026: Automated P&L sync updated expenses for finalised month: £1,808.98 → £2,084.98 (+£276.00):\n• 600 - Office: £1,500.00 → £1,776.00 (+£276.00)"
    ),
    `Expected overall before->after line, got: ${posRes.autoLogEntries[0].details}`
  );
  assert.equal(posRes.autoLogEntries[0].details.includes("Δ"), false);

  // Negative delta: 1000.00 -> 750.00 (delta -£250.00)
  const negIn = buildInputs(800, 200, 550, 200);
  const negRes = await computeExpenseTransactionBreakdownEdits_({
    ...negIn,
    keyInfoGrid: Array.from({ length: 60 }, () => Array(55).fill("")),
    reconTabsMap: { "2609": reconGrid },
    expenseRows: [],
    storedFingerprints: {},
    nowDate: new Date("2026-10-05T12:00:00Z"),
    allowQuarantine: false,
  });
  assert.equal(negRes.success, true);
  assert.equal(negRes.autoLogEntries.length, 1);
  assert.equal(negRes.autoLogEntries[0].summary, "P&L outgoings updated: 2026-09 (-£250.00)");
  assert.ok(
    negRes.autoLogEntries[0].details.startsWith(
      "Sep 2026: Automated P&L sync updated expenses for finalised month: £1,000.00 → £750.00 (-£250.00):\n• 600 - Office: £800.00 → £550.00 (-£250.00)"
    ),
    `Expected negative delta overall line, got: ${negRes.autoLogEntries[0].details}`
  );
  assert.equal(negRes.autoLogEntries[0].details.includes("Δ"), false);
});

test("Cat92.4: checkDeletedInvoices_ detects deleted negative credit notes with credit-note metadata", async () => {
  const confRow = Array(65).fill("");
  confRow[0] = "Acme Client";
  confRow[1] = "Design Retainer";
  confRow[2] = "PRJ-01";
  confRow[41] = "-500.00";
  confRow[42] = "CN-0042";
  confRow[43] = "01-Oct-26";
  confRow[45] = "Paid";

  const invRightRow = Array(25).fill("");
  invRightRow[5] = "CN-0042";
  invRightRow[21] = "1";

  const mockSheets = {
    spreadsheets: {
      values: {
        get: async () => ({ data: { values: [invRightRow] } }),
      },
    },
  };

  const alerts = await checkDeletedInvoices_(
    "Demo Agency",
    "client-sheet-1",
    "master-sheet-1",
    {
      confirmedData: [["Client", "Job", "Code"], confRow],
      activeAccountingInvRefs: new Set(["INV-0001"]),
    },
    mockSheets
  );

  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "deleted_invoice");
  assert.equal(alerts[0].isCreditNote, true);
  assert.equal(alerts[0].metadata.isCreditNote, true);
  assert.equal(alerts[0].amount, "-500.00");
  assert.match(alerts[0].heading, /^Credit note reference no longer found/);
  assert.match(alerts[0].detail, /^Credit note CN-0042 .*issued 01-Oct-26, -£500\.00/);
});

test("Cat92.5: uninvoiced revenue quick adjustment math & validation", async () => {
  const invalidMode = computeAdjustedUninvoicedRevenueValues_({ mode: "bogus" });
  assert.equal(invalidMode.valid, false);

  const negCustom = computeAdjustedUninvoicedRevenueValues_({ mode: "custom", newFeeRevenue: "-10" });
  assert.equal(negCustom.valid, false);

  const matchAll = computeAdjustedUninvoicedRevenueValues_({
    currentFeeRevenue: 2000,
    currentRechargedExpenses: 300,
    liveFeeInvoiced: 1200,
    liveRechargedInvoiced: 200,
    liveTotalRealInvoiced: 1400,
    mode: "match_invoiced",
    includeRecharged: true,
  });
  assert.equal(matchAll.valid, true);
  assert.equal(matchAll.targetFeeRevenue, 1200);
  assert.equal(matchAll.targetRechargedExpenses, 200);
  assert.equal(matchAll.uninvoicedAmount, 0);
  assert.equal(matchAll.resolved, true);

  const matchFeeOnly = computeAdjustedUninvoicedRevenueValues_({
    currentFeeRevenue: 2000,
    currentRechargedExpenses: 300,
    liveFeeInvoiced: 1200,
    liveRechargedInvoiced: 200,
    liveTotalRealInvoiced: 1400,
    mode: "match_invoiced",
    includeRecharged: false,
  });
  assert.equal(matchFeeOnly.valid, true);
  assert.equal(matchFeeOnly.targetFeeRevenue, 1200);
  assert.equal(matchFeeOnly.targetRechargedExpenses, 300);
  assert.equal(matchFeeOnly.uninvoicedAmount, 100);
  assert.equal(matchFeeOnly.resolved, false);

  const zeroAll = computeAdjustedUninvoicedRevenueValues_({
    currentFeeRevenue: 500,
    currentRechargedExpenses: 0,
    liveFeeInvoiced: 0,
    liveRechargedInvoiced: 0,
    liveTotalRealInvoiced: 0,
    mode: "zero",
  });
  assert.equal(zeroAll.valid, true);
  assert.equal(zeroAll.targetFeeRevenue, 0);
  assert.equal(zeroAll.resolved, true);

  const customWithinTol = computeAdjustedUninvoicedRevenueValues_({
    currentFeeRevenue: 2000,
    liveFeeInvoiced: 1500,
    liveTotalRealInvoiced: 1500,
    mode: "custom",
    newFeeRevenue: "1500.50",
  });
  assert.equal(customWithinTol.valid, true);
  assert.equal(customWithinTol.resolved, true);

  const badHandlerRes = await handleAdjustUninvoicedRevenue(null, { mode: "bad_mode", clientName: "Demo" });
  assert.equal(badHandlerRes.success, false);
  assert.equal(badHandlerRes.statusCode, 400);
});

test("Cat92.6: analyzer credit note helpers handle negative amounts without £- formatting", () => {
  const dupAdjust = buildDeleteExtraJobAndAdjustAmountOptions_({
    matchedJobs: [
      {
        parentRowNum: 10,
        rowNum: 10,
        slotNum: 1,
        jobName: "Extra Job",
        clientName: "Acme",
        isOnlyInvoiceOnJob: true,
        isRetainer: false,
        slotAmtNum: -250,
        grossAmount: -300,
        slotCols: { amt: "AP10", ref: "AQ10" },
      },
      {
        parentRowNum: 20,
        rowNum: 20,
        slotNum: 2,
        jobName: "Main Retainer",
        clientName: "Acme",
        isOnlyInvoiceOnJob: false,
        isRetainer: true,
        slotAmtNum: -400,
        grossAmount: -480,
        slotCols: { amt: "AW20", ref: "AX20" },
      },
    ],
    invoiceNo: "CN-0088",
    correctAmount: -500,
    grossAmount: -600,
    isCreditNote: true,
  });
  assert.equal(dupAdjust.length, 1);
  assert.match(dupAdjust[0].title, /credit note #CN-0088/i);
  assert.match(dupAdjust[0].title, /to -£500\.00/);
  assert.equal(dupAdjust[0].explanation.includes("£-"), false);

  const rechCn = analyzeRechargedExpenseDiscrepancy_({
    matchedJobs: [
      {
        rowNum: 12,
        parentRowNum: 12,
        jobName: "Campaign",
        clientName: "Acme",
        slotAmtNum: -500,
        ofWhichRechgdNum: 0,
        jobRechargedNum: 100,
        otherSlotsRechargedNum: 0,
        jobRevenueNum: 2000,
        costMonth: "",
        slotCols: { amt: "AP12", rech: "AU12" },
      },
    ],
    invoiceNo: "CN-0099",
    correctAmount: -450,
    accountingRechargedAmount: 50,
    isCreditNote: true,
  });
  assert.ok(rechCn);
  assert.match(rechCn.diagnosis.summary, /credit note/);
  assert.equal(rechCn.diagnosis.summary.includes("£-"), false);
  assert.ok(rechCn.options.some((o) => o.explanation.includes("-£500.00") && !o.explanation.includes("£-")));
});

test("Cat92.7: isCachedDiscrepancyRowPendingRebuild_ flags stale credit-note and mismatch rows cleanly", () => {
  const mkRow = (overrides = {}) => ({
    status: "cached",
    category: "discrepancy",
    alertType: "invoiceDashboardDiscr",
    alertSummary: "Credit note CN-0100 • -GBP500.00 • Acme • Sent 1-Oct-26 • Paid",
    dataSnapshot: JSON.stringify({
      isCreditNote: true,
      data: { flags: ["1", "", "", "", "", "", ""] },
    }),
    cachedOptionsJSON: JSON.stringify([
      {
        optionId: 1,
        title: "Place credit note in Acme - Retainer",
        explanation: "Client name matches credit note.",
        actionButtonText: "Place credit note in job",
        matchType: "existing_job",
      },
    ]),
    ...overrides,
  });

  // Legacy missing credit note saying "invoice" without "credit note"
  assert.equal(
    isCachedDiscrepancyRowPendingRebuild_(
      mkRow({
        cachedOptionsJSON: JSON.stringify([
          {
            optionId: 1,
            title: "Place invoice in Acme - Retainer",
            explanation: "Client name matches invoice.",
            actionButtonText: "Place invoice in job",
            matchType: "existing_job",
          },
        ]),
      })
    ),
    true
  );

  // Legacy credit note containing £- formatting
  assert.equal(
    isCachedDiscrepancyRowPendingRebuild_(
      mkRow({
        cachedOptionsJSON: JSON.stringify([
          {
            optionId: 1,
            title: "Place credit note in Acme - Retainer",
            explanation: "Credit note is £-500.00",
            actionButtonText: "Place credit note in job",
            matchType: "existing_job",
          },
        ]),
      })
    ),
    true
  );

  // Fresh missing credit note option stays cached (not rebuilt)
  assert.equal(isCachedDiscrepancyRowPendingRebuild_(mkRow()), false);

  // Stale invoice data mismatch missing revenueMatchChecked
  assert.equal(
    isCachedDiscrepancyRowPendingRebuild_(
      mkRow({
        alertSummary: "Invoice INV-100 • GBP500.00 • Acme",
        dataSnapshot: JSON.stringify({ data: { flags: ["", "", "1", "", "", "", ""] } }),
        cachedOptionsJSON: JSON.stringify([
          {
            optionId: 1,
            title: "Update amount in Pulse",
            actionButtonText: "Update invoice amount",
            matchType: "existing_job",
            recommendedActions: ["write 500.00 to AP12"],
          },
          {
            optionId: 2,
            title: "Ignore discrepancy (keep Pulse value)",
            actionButtonText: "Ignore discrepancy",
            matchType: "ignore",
          },
        ]),
      })
    ),
    true
  );

  // Fresh credit note data mismatch passes
  assert.equal(
    isCachedDiscrepancyRowPendingRebuild_(
      mkRow({
        dataSnapshot: JSON.stringify({ isCreditNote: true, data: { flags: ["", "", "1", "", "", "", ""] } }),
        cachedOptionsJSON: JSON.stringify([
          {
            optionId: 1,
            title: "Update credit note amount in Pulse to -£500.00 for credit note #CN-0100",
            actionButtonText: "Update credit note amount",
            matchType: "existing_job",
            revenueMatchChecked: true,
            recommendedActions: ["write -500.00 to AP12"],
          },
          {
            optionId: 2,
            title: "Ignore discrepancy (keep Pulse value)",
            actionButtonText: "Ignore discrepancy",
            matchType: "ignore",
          },
        ]),
      })
    ),
    false
  );

  // Valid split-invoice duplicate row with info accept option + ignore passes
  assert.equal(
    isCachedDiscrepancyRowPendingRebuild_(
      mkRow({
        alertSummary: "Invoice INV-200 (Duplicate in sheet)",
        dataSnapshot: JSON.stringify({ isDuplicateInvoice: true, data: { flags: ["", "", "", "", "1", "", ""] } }),
        cachedOptionsJSON: JSON.stringify([
          {
            optionId: 1,
            title: "Accept as split invoice across 2 jobs (£1000.00 total)",
            matchType: "info",
            actionButtonText: "Accept split invoice",
          },
          {
            optionId: 2,
            title: "Clear invoice #INV-200 from \"Job A\"",
            matchType: "existing_job",
            actionButtonText: "Clear invoice from \"Job A\"",
          },
          {
            optionId: 3,
            title: "Ignore discrepancy (keep Pulse invoices as is)",
            matchType: "ignore",
            actionButtonText: "Ignore discrepancy",
          },
        ]),
      })
    ),
    false
  );
});

test("Cat92.8: findPipelineInvoiceInfoMatches_ formats credit note amounts and wording properly", () => {
  const header = Array(110).fill("");
  header[0] = "Client";
  const makePipeRow = (client, job, rev, slotAmt) => {
    const r = Array(110).fill("");
    r[0] = client;
    r[1] = job;
    r[32] = String(rev);
    r[35] = "Project";
    r[37] = "01-Oct-26";
    r[38] = "31-Oct-26";
    r[39] = "90%";
    r[41] = String(slotAmt);
    return r;
  };
  const pipelineData = [
    header,
    makePipeRow("Westway Music", "Campaign A", 2500, 2500),
    makePipeRow("Other Client", "Job B", 1200, 1200),
  ];

  const commonArgs = {
    pipelineData,
    effectiveInvClient: "Westway Music",
    effectiveInvJob: "Credit against outstanding",
    invSentDateParsed: new Date(2026, 9, 1),
    amtToleranceFn: (slotAmt) => Math.abs(slotAmt - -1200) <= 12,
    dateWithinTolerance: () => true,
    normInvWords: (s) => String(s || "").toLowerCase().split(/\s+/).filter(Boolean),
    invClientWords: ["westway", "music"],
    invJobWords: ["credit"],
  };

  // Signal B (client match) with negative credit note amount
  const cnMatches = findPipelineInvoiceInfoMatches_({
    ...commonArgs,
    invoiceAmtForMatch: -1200,
    isCreditNote: true,
  });
  assert.equal(cnMatches.length, 1);
  assert.equal(cnMatches[0].explanation.includes("£-"), false);
  assert.match(cnMatches[0].explanation, /\bcredit note\b/i);
  assert.equal(/\binvoice\b/i.test(cnMatches[0].explanation) && !/\bcredit note\b/i.test(cnMatches[0].explanation), false);

  // Signal A + Signal C with isCreditNote: true and negative amount formatted via formatGbpAmount_
  const cnSlotMatches = findPipelineInvoiceInfoMatches_({
    ...commonArgs,
    invoiceAmtForMatch: -1200,
    amtToleranceFn: (slotAmt) => Math.abs(slotAmt - 1200) <= 12,
    isCreditNote: true,
  });
  assert.equal(cnSlotMatches.length, 2);
  for (const m of cnSlotMatches) {
    assert.equal(m.explanation.includes("£-"), false, `Unexpected £- in ${m.explanation}`);
    assert.match(m.explanation, /\bcredit note\b/i);
    assert.equal(/\binvoice\b/i.test(m.explanation) && !/\bcredit note\b/i.test(m.explanation), false);
  }
  assert.ok(cnSlotMatches.some((m) => m.explanation.includes("-£1,200.00")));

  // Positive invoice keeps standard invoice wording
  const invMatches = findPipelineInvoiceInfoMatches_({
    ...commonArgs,
    invoiceAmtForMatch: 2500,
    amtToleranceFn: (slotAmt) => Math.abs(slotAmt - 2500) <= 25,
    isCreditNote: false,
  });
  assert.ok(invMatches.length >= 1);
  assert.match(invMatches[0].explanation, /^Invoice amount £2,500\.00/);
  assert.match(invMatches[0].explanation, /place this invoice on it\./);
});

test("Cat92.9: triageAnalyzerService passes isCreditNote to pipeline scan and syncs mismatch branches to Redis", () => {
  const analyzerSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../services/triageAnalyzerService.js"),
    "utf8"
  );
  assert.match(
    analyzerSrc,
    /findPipelineInvoiceInfoMatches_\(\{[\s\S]*?isCreditNote:\s*isCn,[\s\S]*?\}\)/,
    "findPipelineInvoiceInfoMatches_ call must pass isCreditNote: isCn"
  );
  assert.match(
    analyzerSrc,
    /alertSummary:\s*dupSummary[\s\S]*?syncRefreshedAlertOptionsToRedis_\(alert,\s*fingerprintHash,\s*dupOptions\)/,
    "Duplicate invoice branch must sync refreshed options to Redis"
  );
  assert.match(
    analyzerSrc,
    /alertSummary:\s*mismatchSummary[\s\S]*?syncRefreshedAlertOptionsToRedis_\(alert,\s*fingerprintHash,\s*options\)/,
    "Single-job invoice mismatch branch must sync refreshed options to Redis"
  );
  assert.match(
    analyzerSrc,
    /alertSummary:\s*fallbackSummary[\s\S]*?syncRefreshedAlertOptionsToRedis_\(alert,\s*fingerprintHash,\s*fallbackOptions\)/,
    "Fallback invoice mismatch branch must sync refreshed options to Redis"
  );
});
