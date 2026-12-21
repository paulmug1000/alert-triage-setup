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

await import("./helpers/offline-harness.mjs");

const {
  normalizePeriodDirectCostOverridesMap,
  resolveFixedRetainerPeriodTargetDirectCosts,
  inferRetainerDirectCostVatOverride,
  getProactiveCardTitle,
} = await import("../../utils/helpers.js");

const {
  checkUnreceivedExpensesFromEntities_,
  checkDirectCostsMismatchFromEntities_,
} = await import("../../services/proactiveEntityChecks.js");

const { deriveAlertSubjectAndCondition } = await import(
  "../../services/relationalAlertsIdentityService.js"
);

const { rebalanceJobExpensePlaceholders } = await import(
  "../../services/domain/jobItemsDomainService.js"
);

const { computeJobVectors } = await import("../../services/calcEngine/jobVectors.js");

const { assembleUnifiedPortalDirectCosts } = await import(
  "../../utils/portalDirectCostsHelpers.js"
);

const { mergePreservedGridExtraFields } = await import(
  "../../services/relationalJobsService.js"
);

const { extractFixedRetainerPeriodsForJob } = await import(
  "../../services/phase8BridgeLayoutService.js"
);

// ---------------------------------------------------------------------------
// Incredibble exact repro fixture
// Judilica UK LTD — Megan McDonough (Nov-Dec 26)
// Confirmed Fixed Retainer: 09-Nov-26 to 09-Jan-27, rev £12,316.25/mo, dc £7,375/mo
// Period 0 (Nov 2026): inv 9584 Paid £12,316.25, bill 7556-L0001 Paid £6,490 (VAT=No), PLACE-EXP £885 (VAT=Yes, rolled 28-Dec-26)
// Period 1 (Dec 2026): inv 9588 Sent £12,316.25, PLACE-EXP £7,375 (VAT=No, 28-Dec-26)
// ---------------------------------------------------------------------------
const JOB_ID = "23cb2119-820f-493c-9cc5-11d1b58c75d2";
const SERIES_ID = "780ab033-1d7f-4415-b2a2-0d978c61f1ec";
const CLIENT_ID = "6c84e141-f0f0-46fa-8d52-2213a4f6ce3c";
const PERIOD_0_ID = "d1110e98-5609-4b21-8fdb-340c92fdcfdd";
const PERIOD_1_ID = "b46d05fb-da66-4042-9747-38203b71e1b1";

function buildIncredibbleFixture({ period0Override = null, includeNovPlaceholder = true, novPlaceholderVat = "Yes" } = {}) {
  const extraFields =
    period0Override !== null
      ? {
          _periodDirectCostOverrides: {
            "0": {
              amount: period0Override,
              ym: "2026-11",
              rowOffset: 1,
            },
          },
        }
      : {};

  const job = {
    id: JOB_ID,
    client_id: CLIENT_ID,
    tab_name: "Confirmed",
    retainer_series_id: SERIES_ID,
    sheet_row_num: 94,
    sheet_child_row_count: 2,
    sort_order: 94,
    customer_name: "Judilica UK LTD",
    job_name: "Megan McDonough (Nov-Dec 26)",
    project_code: "",
    job_type: "Retainer",
    start_date: "2026-11-09",
    end_date: "2027-01-09",
    no_end_date: false,
    revenue: 12316.25,
    direct_costs: 7375,
    vat_applicable: "Yes",
    likelihood_pct: 100,
    uneven_split: "",
    raw_scalars: {
      1: "Judilica UK LTD",
      2: "Megan McDonough (Nov-Dec 26)",
      18: "Retainer",
      28: "09-Nov-26",
      29: "09-Jan-27",
      32: 12316.25,
      33: 7375,
      34: "Yes",
    },
    extra_fields: extraFields,
  };

  const series = {
    id: SERIES_ID,
    client_id: CLIENT_ID,
    series_type: "fixed",
    retainer_mode: "fixed",
    schedule_type: "fixed",
    base_monthly_revenue: 12316.25,
    base_monthly_direct_costs: 7375,
  };

  const period0 = {
    id: PERIOD_0_ID,
    client_id: CLIENT_ID,
    job_id: JOB_ID,
    series_id: SERIES_ID,
    period_index: 0,
    period_ym: "2026-11",
    revenue: 12316.25,
    direct_costs: period0Override !== null ? period0Override : 7375,
    metadata: {
      sourceRowOffset: 1,
      ...(period0Override !== null ? { directCostOverridden: true } : {}),
    },
  };

  const period1 = {
    id: PERIOD_1_ID,
    client_id: CLIENT_ID,
    job_id: JOB_ID,
    series_id: SERIES_ID,
    period_index: 1,
    period_ym: "2026-12",
    revenue: 12316.25,
    direct_costs: 7375,
    metadata: { sourceRowOffset: 2 },
  };

  const invoices = [
    {
      id: "inv-9584",
      client_id: CLIENT_ID,
      job_id: JOB_ID,
      retainer_period_id: PERIOD_0_ID,
      row_offset: 1,
      slot_index: 0,
      amount: 12316.25,
      invoice_ref: "9584",
      send_date: "2026-11-10",
      days_to_pay: 30,
      status: "Paid",
      of_which_recharged: 0,
      is_placeholder: false,
    },
    {
      id: "inv-9588",
      client_id: CLIENT_ID,
      job_id: JOB_ID,
      retainer_period_id: PERIOD_1_ID,
      row_offset: 2,
      slot_index: 0,
      amount: 12316.25,
      invoice_ref: "9588",
      send_date: "2026-12-16",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      is_placeholder: false,
    },
  ];

  const expenses = [
    {
      id: "exp-megan-nov",
      client_id: CLIENT_ID,
      job_id: JOB_ID,
      retainer_period_id: PERIOD_0_ID,
      row_offset: 1,
      slot_index: 0,
      description: "Megan McDonough",
      amount: 6490,
      vat_applicable: "No",
      received_date: "2026-11-30",
      days_to_pay: 30,
      status: "Paid",
      external_app_id: "7556-L0001",
      is_placeholder: false,
    },
    ...(includeNovPlaceholder
      ? [
          {
            id: "exp-ph-nov",
            client_id: CLIENT_ID,
            job_id: JOB_ID,
            retainer_period_id: PERIOD_0_ID,
            row_offset: 1,
            slot_index: 1,
            description: "Placeholder - auto",
            amount: 885,
            vat_applicable: novPlaceholderVat,
            received_date: "2026-12-28",
            days_to_pay: 30,
            status: "",
            external_app_id: "PLACE-EXP-Dec-26-3886",
            is_placeholder: true,
          },
        ]
      : []),
    {
      id: "exp-ph-dec",
      client_id: CLIENT_ID,
      job_id: JOB_ID,
      retainer_period_id: PERIOD_1_ID,
      row_offset: 2,
      slot_index: 0,
      description: "Placeholder - auto",
      amount: 7375,
      vat_applicable: "No",
      received_date: "2026-12-28",
      days_to_pay: 30,
      status: "",
      external_app_id: "PLACE-EXP-Dec-26-6516",
      is_placeholder: true,
    },
  ];

  const bundle = {
    confirmedJobs: [job],
    pipelineJobs: [],
    outgoingItems: [],
    invoicesByJobId: new Map([[JOB_ID, invoices]]),
    expensesByJobId: new Map([[JOB_ID, expenses]]),
    retainerPeriodsByJobId: new Map([[JOB_ID, [period0, period1]]]),
    seriesById: new Map([[SERIES_ID, series]]),
    bridgeByTab: {
      Confirmed: new Map([[JOB_ID, 94]]),
      Pipeline: new Map(),
    },
  };

  return { job, series, periods: [period0, period1], invoices, expenses, bundle };
}

test("Cat180.1: canonical period direct cost override helpers handle prototype safety, zero budgets, VAT inference, and titles", () => {
  const polluted = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"amount":999},"prototype":{"amount":888},"0":{"amount":6490,"ym":"2026-11","rowOffset":1},"1":{"amount":0,"ym":"2026-12","rowOffset":2},"bad":{"amount":-50}}'
  );
  const cleaned = normalizePeriodDirectCostOverridesMap(polluted);
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(Object.keys(cleaned).sort(), ["0", "1"]);
  assert.equal(cleaned["0"].amount, 6490);
  assert.equal(cleaned["1"].amount, 0);

  // Override from period.metadata.directCostOverridden
  const zeroTarget = resolveFixedRetainerPeriodTargetDirectCosts({
    baseMonthlyDirectCosts: 7375,
    rowInterval: 1,
    hasActivePeriodInvoice: true,
    period: { period_index: 0, period_ym: "2026-11", direct_costs: 0, metadata: { directCostOverridden: true } },
    jobExtraFields: null,
    periodIndex: 0,
    rowOffset: 1,
    periodYm: "2026-11",
  });
  assert.equal(zeroTarget.targetDirectCosts, 0);
  assert.equal(zeroTarget.baseTargetDirectCosts, 7375);
  assert.equal(zeroTarget.isOverridden, true);

  // Multi-month interval scaling when NOT overridden
  const quarterlyTarget = resolveFixedRetainerPeriodTargetDirectCosts({
    baseMonthlyDirectCosts: 1000,
    rowInterval: 3,
    hasActivePeriodInvoice: true,
    period: { period_index: 0, period_ym: "2026-11", direct_costs: 1000, metadata: {} },
    jobExtraFields: null,
    periodIndex: 0,
    rowOffset: 1,
    periodYm: "2026-11",
  });
  assert.equal(quarterlyTarget.targetDirectCosts, 3000);
  assert.equal(quarterlyTarget.isOverridden, false);

  // VAT inference: uniform real period bill = "No" overrides parent job VAT = "Yes"
  assert.equal(
    inferRetainerDirectCostVatOverride({
      periodExpenses: [{ external_app_id: "7556-L0001", description: "Megan McDonough", status: "Paid", vat_applicable: "No" }],
      allJobExpenses: [],
    }),
    "No"
  );
  // Conflicting real bills -> ""
  assert.equal(
    inferRetainerDirectCostVatOverride({
      periodExpenses: [
        { external_app_id: "B1", description: "Supplier A", status: "Paid", vat_applicable: "No" },
        { external_app_id: "B2", description: "Supplier B", status: "Paid", vat_applicable: "Yes" },
      ],
      allJobExpenses: [],
    }),
    ""
  );
  // Sentence-case title for fixed-retainer period alert
  const title = getProactiveCardTitle(
    { alertType: "unreceived_expenses", isFixedRetainerPeriod: true, periodLabel: "Nov 2026" },
    false
  );
  assert.match(title, /Nov 2026/);
  assert.doesNotMatch(title, /Sheet|Tab|Cell|Workbook/i);
});

test("Cat180.2: Incredibble repro raises unreceived_expenses for Nov 2026 only and uses period-scoped subjectKeys", () => {
  const { bundle } = buildIncredibbleFixture({ period0Override: null, includeNovPlaceholder: true });

  // Boundary check: Nov 2026 ends 30-Nov-26 -> 5 days after (05-Dec-26) must NOT alert; 6 days after (06-Dec-26) MUST alert
  const at5Days = checkUnreceivedExpensesFromEntities_("Incredibble", {
    relationalBundle: bundle,
    now: new Date("2026-12-05T12:00:00Z"),
  });
  assert.equal(at5Days.length, 0, "Should not alert exactly 5 days after period end");

  const at6Days = checkUnreceivedExpensesFromEntities_("Incredibble", {
    relationalBundle: bundle,
    now: new Date("2026-12-06T12:00:00Z"),
  });
  assert.equal(at6Days.length, 1, "Should alert once more than 5 days have passed since Nov 2026 ended");
  assert.equal(at6Days[0].periodYm, "2026-11");
  assert.equal(at6Days[0].unreceivedAmount, "885.00");

  const now = new Date("2026-12-21T12:00:00Z");

  const alerts = checkUnreceivedExpensesFromEntities_("Incredibble", { relationalBundle: bundle, now });
  assert.equal(alerts.length, 1, "Only completed Nov 2026 period (>5d past end) should alert");
  const novAlert = alerts[0];
  assert.equal(novAlert.alertType, "unreceived_expenses");
  assert.equal(novAlert.unreceivedAmount, "885.00");
  assert.equal(novAlert.isFixedRetainerPeriod, true);
  assert.equal(novAlert.periodYm, "2026-11");
  assert.equal(novAlert.periodLabel, "Nov 2026");

  // Period-scoped identity distinguishes periods on the same fixed retainer
  const novIdentity = deriveAlertSubjectAndCondition(novAlert, { clientId: CLIENT_ID, clientName: "Incredibble" });
  const decIdentity = deriveAlertSubjectAndCondition(
    { ...novAlert, retainerPeriodId: PERIOD_1_ID, periodYm: "2026-12", periodIndex: 1, periodLabel: "Dec 2026", metadata: { ...novAlert.metadata, retainerPeriodId: PERIOD_1_ID, periodYm: "2026-12", periodIndex: 1 } },
    { clientId: CLIENT_ID, clientName: "Incredibble" }
  );
  assert.ok(novIdentity.subjectKey.startsWith(`job_period:${JOB_ID}:`), `Expected job_period key, got ${novIdentity.subjectKey}`);
  assert.notEqual(novIdentity.subjectKey, decIdentity.subjectKey);

  // Non-retainer unreceived_expenses keeps legacy job:<jobId> subjectKey
  const stdJobUuid = "11111111-2222-4333-8444-555555555555";
  const stdIdentity = deriveAlertSubjectAndCondition(
    {
      alertType: "unreceived_expenses",
      jobUuid: stdJobUuid,
      confirmedRow: 10,
      endClientName: "Acme",
      jobName: "Website",
      metadata: { jobUuid: stdJobUuid, endClientName: "Acme", jobName: "Website" },
    },
    { clientId: CLIENT_ID, clientName: "Incredibble" }
  );
  assert.equal(stdIdentity.subjectKey, `job:${stdJobUuid}`);
});

test("Cat180.3: capping Nov 2026 at £6,490 removes placeholder, clears alerts, fixes cashflow vectors, and reset restores VAT=No placeholder", () => {
  // 1) Cap Nov 2026 to £6,490 and rebalance
  const capped = buildIncredibbleFixture({ period0Override: 6490, includeNovPlaceholder: true });
  const rebCapped = rebalanceJobExpensePlaceholders({
    clientId: CLIENT_ID,
    clientName: "Incredibble",
    tabName: "Confirmed",
    job: capped.job,
    retainerPeriods: capped.periods,
    seriesRecord: capped.series,
    invoices: capped.invoices,
    expenses: capped.expenses,
    tolerances: { retainerExpenseDay: 28, defaultDaysToPay: 30 },
  });
  const novExpsAfterCap = rebCapped.expenses.filter((e) => e.retainer_period_id === PERIOD_0_ID || Number(e.row_offset) === 1);
  const decExpsAfterCap = rebCapped.expenses.filter((e) => e.retainer_period_id === PERIOD_1_ID || Number(e.row_offset) === 2);
  assert.equal(novExpsAfterCap.length, 1, "Nov 2026 £885 placeholder should be removed");
  assert.equal(novExpsAfterCap[0].external_app_id, "7556-L0001");
  assert.equal(decExpsAfterCap.length, 1, "Dec 2026 £7,375 placeholder must remain untouched");
  assert.equal(Number(decExpsAfterCap[0].amount), 7375);

  // Idempotent on second run
  const rebAgain = rebalanceJobExpensePlaceholders({
    clientId: CLIENT_ID,
    clientName: "Incredibble",
    tabName: "Confirmed",
    job: capped.job,
    retainerPeriods: capped.periods,
    seriesRecord: capped.series,
    invoices: capped.invoices,
    expenses: rebCapped.expenses,
    tolerances: { retainerExpenseDay: 28, defaultDaysToPay: 30 },
  });
  assert.equal(
    rebAgain.expenses.filter((e) => Number(e.row_offset) === 1).length,
    1,
    "Rebalancing again must not recreate the Nov placeholder"
  );

  // Alerts clear once capped
  const cappedBundle = {
    ...capped.bundle,
    expensesByJobId: new Map([[JOB_ID, rebCapped.expenses]]),
  };
  const now = new Date("2026-12-21T12:00:00Z");
  assert.equal(checkUnreceivedExpensesFromEntities_("Incredibble", { relationalBundle: cappedBundle, now }).length, 0);
  assert.equal(checkDirectCostsMismatchFromEntities_("Incredibble", { relationalBundle: cappedBundle, now }).length, 0);

  // Pure-relational calc engine removes phantom £885 + £177 VAT outflow on Period 0
  const beforeFix = buildIncredibbleFixture({ period0Override: null, includeNovPlaceholder: true, novPlaceholderVat: "Yes" });
  const vecBefore = computeJobVectors({
    jobs: [beforeFix.job],
    invoices: beforeFix.invoices,
    expenses: beforeFix.expenses,
    retainerPeriods: beforeFix.periods,
    retainerSeries: [beforeFix.series],
    tenantKeyInfo: { vat_rate: 0.2 },
    tabType: "confirmed",
    asOfDate: "2026-12-21",
  });
  const vecAfter = computeJobVectors({
    jobs: [capped.job],
    invoices: capped.invoices,
    expenses: rebCapped.expenses,
    retainerPeriods: capped.periods,
    retainerSeries: [capped.series],
    tenantKeyInfo: { vat_rate: 0.2 },
    tabType: "confirmed",
    asOfDate: "2026-12-21",
  });

  const sumGrossExp = (vecs) =>
    vecs.reduce(
      (s, v) =>
        s +
        (v.expenseStreams || []).reduce((es, st) => es + (Number(st.cashGross?.amount) || 0), 0),
      0
    );
  const sumVatExp = (vecs) =>
    vecs.reduce(
      (s, v) =>
        s +
        (v.expenseStreams || []).reduce((es, st) => es + (Number(st.vatOnRec?.amount) || 0), 0),
      0
    );

  // Delta should be exactly £885 net + £177 VAT = £1,062 gross removed
  const grossDiff = Math.round((sumGrossExp(vecBefore) - sumGrossExp(vecAfter)) * 100) / 100;
  const vatDiff = Math.round((sumVatExp(vecBefore) - sumVatExp(vecAfter)) * 100) / 100;
  assert.equal(grossDiff, 1062);
  assert.equal(vatDiff, 177);

  // Reset to base (remove override) -> restores £885 placeholder with VAT = "No" inferred from 7556-L0001
  const resetFix = buildIncredibbleFixture({ period0Override: null, includeNovPlaceholder: false });
  const rebReset = rebalanceJobExpensePlaceholders({
    clientId: CLIENT_ID,
    clientName: "Incredibble",
    tabName: "Confirmed",
    job: resetFix.job,
    retainerPeriods: resetFix.periods,
    seriesRecord: resetFix.series,
    invoices: resetFix.invoices,
    expenses: resetFix.expenses,
    tolerances: { retainerExpenseDay: 28, defaultDaysToPay: 30 },
  });
  const restoredPh = rebReset.expenses.find(
    (e) => (e.retainer_period_id === PERIOD_0_ID || Number(e.row_offset) === 1) && e.is_placeholder
  );
  assert.ok(restoredPh, "Resetting override should restore the £885 placeholder");
  assert.equal(Number(restoredPh.amount), 885);
  assert.equal(restoredPh.vat_applicable, "No", "Restored placeholder must inherit VAT=No from Megan McDonough bill");
});

test("Cat180.4: Portal direct cost helpers show full retainer budget and preserve month labels; Sheet Bridge keeps overrides", () => {
  const basePortalJob = {
    id: "confirmed-94",
    jobUuid: JOB_ID,
    retainerSeriesId: SERIES_ID,
    rowNumber: 94,
    childRowNumbers: [95, 96],
    type: "Confirmed",
    client: "Judilica UK LTD",
    jobName: "Megan McDonough (Nov-Dec 26)",
    projectRetainer: "Retainer",
    isVariableRetainer: false,
    startDate: "2026-11-09",
    endDate: "2027-01-09",
    revenue: "12316.25",
    revNum: 12316.25,
    directCosts: "7375",
    dcNum: 7375,
    vat: "Yes",
    invoices: [
      { amount: "12316.25", ref: "9584", sendDate: "2026-11-10", status: "Paid", isChild: true, childRowNum: 95 },
      { amount: "12316.25", ref: "9588", sendDate: "2026-12-16", status: "Sent", isChild: true, childRowNum: 96 },
    ],
    directExpenses: [
      { desc: "Megan McDonough", amount: "6490", vat: "No", recDate: "2026-11-30", days: "30", status: "Paid", appId: "7556-L0001", isChild: true, childRowNum: 95, rowOffset: 1 },
      { desc: "Placeholder - auto", amount: "885", vat: "Yes", recDate: "2026-12-28", days: "30", status: "", appId: "PLACE-EXP-Dec-26-3886", isChild: true, childRowNum: 95, rowOffset: 1 },
      { desc: "Placeholder - auto", amount: "7375", vat: "No", recDate: "2026-12-28", days: "30", status: "", appId: "PLACE-EXP-Dec-26-6516", isChild: true, childRowNum: 96, rowOffset: 2 },
    ],
  };

  // Before override
  const before = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [basePortalJob],
    todayYmd: "2026-12-21",
  });
  const novPhRow = before.items.find((it) => it.appId === "PLACE-EXP-Dec-26-3886");
  assert.ok(novPhRow, "Nov placeholder row should be present");
  assert.equal(novPhRow.displayDescription, "Placeholder cost (Nov 2026)");
  const beforeJob = novPhRow.attachedJobs[0];
  assert.equal(beforeJob.isFixedRetainer, true);
  assert.equal(beforeJob.monthlyDcNum, 7375);
  assert.equal(beforeJob.dcNum, 14750);
  assert.equal(beforeJob.committedDirectCosts, 6490);
  assert.equal(beforeJob.remainingBudget, 8260);
  assert.equal(beforeJob.matchedPeriodSummary.effectivePeriodBudget, 7375);
  assert.equal(beforeJob.matchedPeriodSummary.periodCommittedDirectCosts, 6490);
  assert.equal(beforeJob.matchedPeriodSummary.periodRemainingBudget, 885);

  // After override (Nov capped at 6490, Nov placeholder deleted)
  const cappedPortalJob = {
    ...basePortalJob,
    periodDirectCostOverrides: {
      "0": {
        amount: 6490,
        ym: "2026-11",
        rowOffset: 1,
        retainerPeriodId: PERIOD_0_ID,
      },
    },
    directExpenses: [
      basePortalJob.directExpenses[0],
      basePortalJob.directExpenses[2],
    ],
  };
  const after = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [cappedPortalJob],
    todayYmd: "2026-12-21",
  });
  const decPhRow = after.items.find((it) => it.appId === "PLACE-EXP-Dec-26-6516");
  assert.ok(decPhRow, "Dec placeholder row should remain");
  assert.equal(decPhRow.displayDescription, "Placeholder cost (Dec 2026)");
  const afterJob = decPhRow.attachedJobs[0];
  assert.equal(afterJob.dcNum, 13865);
  assert.equal(afterJob.remainingBudget, 7375);

  // Sheet Bridge preservation: _periodDirectCostOverrides survives mergePreservedGridExtraFields
  const mergedExtra = mergePreservedGridExtraFields(
    { _periodDirectCostOverrides: cappedPortalJob.periodDirectCostOverrides },
    { someOtherFlag: true }
  );
  assert.deepEqual(mergedExtra._periodDirectCostOverrides, cappedPortalJob.periodDirectCostOverrides);

  // extractFixedRetainerPeriodsForJob preserves direct_costs: 6490 & directCostOverridden when child col 33 is blank
  const { job, series, periods, invoices, expenses } = buildIncredibbleFixture({
    period0Override: 6490,
    includeNovPlaceholder: false,
  });
  const jobWithBlankChildCol33 = {
    ...job,
    extra_fields: {
      ...job.extra_fields,
      "1:33": "",
      "2:33": "",
    },
  };
  const extracted = extractFixedRetainerPeriodsForJob({
    job: jobWithBlankChildCol33,
    seriesById: new Map([[SERIES_ID, series]]),
    invoicesForJob: invoices,
    expensesForJob: expenses,
    existingPeriods: periods,
  });
  const extractedP0 = extracted.periods.find((p) => Number(p.period_index) === 0);
  const extractedP1 = extracted.periods.find((p) => Number(p.period_index) === 1);
  assert.equal(Number(extractedP0.direct_costs), 6490);
  assert.equal(extractedP0.metadata?.directCostOverridden, true);
  assert.equal(Number(extractedP1.direct_costs), 0);
  assert.ok(!extractedP1.metadata?.directCostOverridden);
});
