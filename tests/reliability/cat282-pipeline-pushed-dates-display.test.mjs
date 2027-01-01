import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const {
  computePipelinePushedDates,
  resolveJobDisplayDates,
  buildPushedDateTooltip,
  getLondonTodayYmd,
} = await import("../../utils/pipelineDateShiftHelpers.js");
const { sanitizeSpreadsheetTerms } = await import("../../utils/helpers.js");
const {
  assembleUnifiedPortalInvoices,
  computePortalJobsKpis,
  matchesJobActiveInPeriod,
  matchesPortalJobSearch,
  findAllTimeJobsTodayAnchorIndex,
  formatJobsRevealMonthKey,
  formatJobsRevealMonthLabel,
  formatJobsRevealFullMonthLabel,
} = await import("../../utils/portalInvoicesHelpers.js");
const { assembleUnifiedPortalDirectCosts } = await import("../../utils/portalDirectCostsHelpers.js");
const {
  compactPortalInvoicesForWire,
  hydratePortalInvoicesPayload,
  compactPortalDirectCostsForWire,
  hydratePortalDirectCostsPayload,
} = await import("../../utils/portalPayloadCompact.js");
const { evaluateRetainerStatus } = await import("../../utils/retainersHelpers.js");

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  parsePortalJobsFromFormattedRows,
} = await import("../../services/relationalJobsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { buildPortalJobsDirectFromBundle } = await import("../../services/relationalJobReadService.js");

test("Cat282.1: computePipelinePushedDates matches jobVectors.js moveCrmDatesIfPast rules verbatim", () => {
  const todayMid = "2027-01-10";
  const todayLate = "2027-01-25";

  // "No" -> unshifted
  const noRes = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    likelihoodPct: 0.5,
    dateRules: { moveCrmDatesIfPast: "No" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(noRes.isDatePushed, false);
  assert.equal(noRes.displayStartDate, "2026-10-15");
  assert.equal(noRes.displayEndDate, "2026-11-20");

  // "Yes - to curr month" -> snapped to 1 Jan 27 .. 28 Feb 27 (2-month span Oct..Nov -> Jan..Feb)
  const currRes = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    likelihoodPct: "50%",
    dateRules: { moveCrmDatesIfPast: "Yes - to curr month" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(currRes.isDatePushed, true);
  assert.equal(currRes.isStartDatePushed, true);
  assert.equal(currRes.isEndDatePushed, true);
  assert.equal(currRes.displayStartDate, "2027-01-01");
  assert.equal(currRes.displayEndDate, "2027-02-28");
  assert.equal(currRes.rawStartDate, "2026-10-15");
  assert.equal(currRes.rawEndDate, "2026-11-20");

  // "Yes - to next month" -> snapped to 1 Feb 27 .. 31 Mar 27
  const nextRes = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    likelihoodPct: 50,
    dateRules: { moveCrmDatesIfPast: "Yes - to next month" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(nextRes.isDatePushed, true);
  assert.equal(nextRes.displayStartDate, "2027-02-01");
  assert.equal(nextRes.displayEndDate, "2027-03-31");

  // "Yes - to m+2" -> snapped to 1 Mar 27 .. 30 Apr 27
  const m2Res = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    likelihoodPct: 0.75,
    dateRules: { moveCrmDatesIfPast: "Yes - to m+2" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(m2Res.isDatePushed, true);
  assert.equal(m2Res.displayStartDate, "2027-03-01");
  assert.equal(m2Res.displayEndDate, "2027-04-30");

  // "Yes - curr if before 20th" (day < 20 vs day >= 20)
  const before20 = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    likelihoodPct: 0.5,
    dateRules: { moveCrmDatesIfPast: "Yes - curr if before 20th" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(before20.isDatePushed, true);
  assert.equal(before20.displayStartDate, "2027-01-01");
  assert.equal(before20.displayEndDate, "2027-01-31");

  const onOrAfter20 = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    likelihoodPct: 0.5,
    dateRules: { moveCrmDatesIfPast: "Yes - curr if before 20th" },
    isPipeline: true,
    todayYmd: todayLate,
  });
  assert.equal(onOrAfter20.isDatePushed, true);
  assert.equal(onOrAfter20.displayStartDate, "2027-02-01");
  assert.equal(onOrAfter20.displayEndDate, "2027-02-28");

  // Retainer with fixed duration uses retainerDur & pushes whole months
  const retRes = computePipelinePushedDates({
    jobType: "Retainer",
    startDate: "2026-11-01",
    endDate: "2027-01-31",
    likelihoodPct: 0.5,
    dateRules: { moveCrmDatesIfPast: "Yes - to next month", retainerDur: "Raw date rounding" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(retRes.isDatePushed, true);
  assert.equal(retRes.displayStartDate, "2027-02-01");
  assert.equal(retRes.displayEndDate, "2027-04-30");

  // Retainer with noEndDate keeps end date unshifted
  const noEndRes = computePipelinePushedDates({
    jobType: "Retainer",
    startDate: "2026-11-01",
    endDate: "31-Dec-2050",
    noEndDate: true,
    likelihoodPct: 0.5,
    dateRules: { moveCrmDatesIfPast: "Yes - to next month" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(noEndRes.isDatePushed, true);
  assert.equal(noEndRes.isStartDatePushed, true);
  assert.equal(noEndRes.isEndDatePushed, false);
  assert.equal(noEndRes.displayStartDate, "2027-02-01");
  assert.equal(noEndRes.pushedEndDate, "");

  // 0% likelihood -> not pushed
  const zeroPct = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    likelihoodPct: 0,
    dateRules: { moveCrmDatesIfPast: "Yes - to next month" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(zeroPct.isDatePushed, false);

  // copiedToConfirmed -> not pushed
  const copied = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    likelihoodPct: 0.5,
    copiedToConfirmed: "Yes",
    dateRules: { moveCrmDatesIfPast: "Yes - to next month" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(copied.isDatePushed, false);

  // Confirmed job -> never pushed
  const confirmed = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    likelihoodPct: 1,
    dateRules: { moveCrmDatesIfPast: "Yes - to next month" },
    isPipeline: false,
    todayYmd: todayMid,
  });
  assert.equal(confirmed.isDatePushed, false);

  // projectStartDate "5-day adjust" pushing 28 Dec -> 1 Jan while moveCrmDatesIfPast is "No" => NOT pushed
  const roundedOnly = computePipelinePushedDates({
    jobType: "Project",
    startDate: "2026-12-28",
    endDate: "2027-02-15",
    likelihoodPct: 0.5,
    dateRules: { projectStartDate: "5-day adjust", moveCrmDatesIfPast: "No" },
    isPipeline: true,
    todayYmd: todayMid,
  });
  assert.equal(roundedOnly.isDatePushed, false);
});

test("Cat282.2: buildPortalJobsDirectFromBundle and parsePortalJobsFromFormattedRows stay 100% parity-equal with pushed past pipeline jobs", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const pastPipeJob = {
    ...(fixture.tables.pulse_jobs.find((j) => j.tab_type === "pipeline") || fixture.tables.pulse_jobs[0]),
    id: "00000000-0000-4000-8000-000000009988",
    tab_type: "pipeline",
    sheet_row_num: 50,
    sort_order: 50,
    customer_name: "Past Pipe Ltd",
    job_name: "Delayed Rollout",
    job_type: "Project",
    start_date: "2024-05-15",
    end_date: "2024-06-20",
    no_end_date: false,
    likelihood_pct: 0.6,
    copied_to_confirmed: "",
    revenue: 12000,
    direct_costs: 3000,
  };
  const modifiedTables = {
    ...fixture.tables,
    pulse_jobs: [...fixture.tables.pulse_jobs, pastPipeJob],
    tenant_key_info: fixture.tables.tenant_key_info.map((t) => ({
      ...t,
      date_adjustment_rules: {
        ...(t.date_adjustment_rules || {}),
        moveCrmDatesIfPast: "Yes - to next month",
      },
    })),
  };

  resetOfflineHarness({
    supabaseSeed: modifiedTables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();

  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const bundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });
  const legacyRows = buildRelationalFormattedTabRowsFromBundle(bundle, "Pipeline", {
    useCalcsTab: true,
    maxColLimit: 265,
  }).rows;
  const legacyPipe = parsePortalJobsFromFormattedRows({
    rows: legacyRows,
    jobType: "Pipeline",
    relLookup: bundle.relLookup,
  });
  const directPipe = buildPortalJobsDirectFromBundle(bundle, "Pipeline");

  assert.deepEqual(directPipe, legacyPipe);

  const pushedJob = directPipe.find((j) => j.jobName === "Delayed Rollout");
  assert.ok(pushedJob, "pushed pipeline job must be returned");
  assert.equal(pushedJob.startDate, "2024-05-15", "stored startDate must remain untouched");
  assert.equal(pushedJob.endDate, "2024-06-20", "stored endDate must remain untouched");
  assert.equal(pushedJob.isDatePushed, true);
  assert.ok(/^\d{4}-\d{2}-01$/.test(pushedJob.pushedStartDate), `pushedStartDate should snap to 1st of month, got ${pushedJob.pushedStartDate}`);
  assert.ok(pushedJob.pushedStartDate > getLondonTodayYmd());
  assert.ok(pushedJob.pushedEndDate > pushedJob.pushedStartDate);
});

test("Cat282.3: Period filters, KPIs, search, scroll anchor, and retainer status use corrected dates", () => {
  const pushedJob = {
    id: "pipeline-9",
    type: "Pipeline",
    client: "Acme Co",
    jobName: "Carryover Deal",
    projectRetainer: "Project",
    revenue: "10000",
    revNum: 10000,
    likelihood: "50%",
    likelihoodNum: 0.5,
    weightedRevenue: 5000,
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    isDatePushed: true,
    pushedStartDate: "2027-02-01",
    pushedEndDate: "2027-03-31",
  };

  assert.equal(matchesJobActiveInPeriod(pushedJob, { period: "nextMonth", todayYmd: "2027-01-10" }), true);
  assert.equal(matchesJobActiveInPeriod(pushedJob, { period: "thisMonth", todayYmd: "2027-01-10" }), false);

  const kpis = computePortalJobsKpis([pushedJob], { period: "nextMonth", todayYmd: "2027-01-10" });
  assert.equal(kpis.startingPeriod.pipelineCount, 1);
  assert.equal(kpis.startingPeriod.pipelineWeightedRevenue, 5000);
  assert.equal(kpis.openPipeline.count, 1);
  assert.equal(kpis.openPipeline.weightedRevenue, 5000);

  // Search matches both original and pushed dates
  assert.equal(matchesPortalJobSearch(pushedJob, "Feb 27"), true);
  assert.equal(matchesPortalJobSearch(pushedJob, "Oct 26"), true);

  // Anchor and reveal labels reflect pushed start date
  assert.equal(formatJobsRevealMonthKey(pushedJob), "2027-02");
  assert.equal(formatJobsRevealMonthLabel(pushedJob), "Feb 2027");
  assert.equal(formatJobsRevealFullMonthLabel(pushedJob), "February 2027");
  assert.equal(findAllTimeJobsTodayAnchorIndex([pushedJob], { sort: "startDateAsc", todayYmd: "2027-01-10" }), 0);

  // Retainer status uses pushed end date (not overdue)
  const pushedRet = {
    ...pushedJob,
    projectRetainer: "Retainer",
    pushedStartDate: "2027-02-01",
    pushedEndDate: "2027-03-31",
  };
  const retStatus = evaluateRetainerStatus(pushedRet, new Date(2027, 0, 10));
  assert.equal(retStatus.isCompleted, false);
  assert.equal(retStatus.isEndingSoon, true);

  // resolveJobDisplayDates handles commission agreement shape
  const agrEff = resolveJobDisplayDates({
    tabType: "pipeline",
    jobStartDate: "2026-10-15",
    jobEndDate: "2026-11-20",
    jobNoEndDate: false,
    isDatePushed: true,
    pushedStartDate: "2027-02-01",
    pushedEndDate: "2027-03-31",
  });
  assert.equal(agrEff.isDatePushed, true);
  assert.equal(agrEff.displayStartDate, "2027-02-01");
  assert.equal(agrEff.displayEndDate, "2027-03-31");
  assert.equal(agrEff.rawStartDate, "2026-10-15");
  assert.equal(agrEff.rawEndDate, "2026-11-20");
});

test("Cat282.4: Invoice & direct-cost attachedJobs preserve isDatePushed/rawDateRangeLabel across wire compaction", () => {
  const pipelineJob = {
    id: "pipeline-12",
    jobUuid: "job-uuid-pipe-12",
    rowNumber: 12,
    type: "Pipeline",
    client: "Beta Ltd",
    jobName: "Pushed Scope",
    projectRetainer: "Project",
    revenue: "8000",
    revNum: 8000,
    directCosts: "2000",
    dcNum: 2000,
    vat: "Yes",
    startDate: "2026-10-15",
    endDate: "2026-11-20",
    noEndDate: false,
    isDatePushed: true,
    pushedStartDate: "2027-02-01",
    pushedEndDate: "2027-03-31",
    invoices: [{ ref: "INV-P1", amount: "4000", sendDate: "2027-02-05", status: "Sent" }],
    directExpenses: [{ appId: "exp-p1", desc: "Subcontract", amount: "1000", recDate: "2027-02-10", status: "Received", vat: "Yes" }],
  };

  const invRows = assembleUnifiedPortalInvoices({
    confirmedJobs: [],
    pipelineJobs: [pipelineJob],
    todayYmd: "2027-01-10",
  });
  const invCompact = compactPortalInvoicesForWire({ invoices: invRows, jobsById: {} });
  const invHydrated = hydratePortalInvoicesPayload(invCompact);
  assert.ok(Array.isArray(invHydrated?.invoices), `invHydrated missing invoices`);
  const invAj = invHydrated.invoices[0]?.attachedJobs?.[0];
  assert.ok(invAj, `invoice attached job should exist (invoices len=${invHydrated.invoices.length})`);
  assert.equal(invAj.isDatePushed, true);
  assert.equal(invAj.dateRangeLabel, "01-Feb-27 – 31-Mar-27");
  assert.equal(invAj.rawDateRangeLabel, "15-Oct-26 – 20-Nov-26");

  const dcPayload = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [],
    pipelineJobs: [pipelineJob],
    directCostsMode: "Pass-through",
    todayYmd: "2027-01-10",
  });
  const dcCompact = compactPortalDirectCostsForWire(dcPayload);
  const dcHydrated = hydratePortalDirectCostsPayload(dcCompact);
  const dcAj = dcHydrated.items[0]?.attachedJobs?.[0];
  assert.ok(dcAj, `direct-cost attached job should exist (items len=${dcHydrated.items?.length})`);
  assert.equal(dcAj.isDatePushed, true);
  assert.equal(dcAj.dateRangeLabel, "01-Feb-27 – 31-Mar-27");
  assert.equal(dcAj.rawDateRangeLabel, "15-Oct-26 – 20-Nov-26");
});

test("Cat282.5: Pushed-date tooltip copy satisfies sentence case and Rule 13 zero spreadsheet awareness", () => {
  const single = buildPushedDateTooltip({ kind: "single", rawDateFormatted: "15 Oct 26" });
  const rangeFull = buildPushedDateTooltip({
    kind: "range",
    rawStartFormatted: "15 Oct 26",
    rawEndFormatted: "20 Nov 26",
    isEndPushed: true,
  });
  const rangeStartOnly = buildPushedDateTooltip({
    kind: "range",
    rawStartFormatted: "15 Oct 26",
    rawEndFormatted: "No end date",
    isEndPushed: false,
  });
  for (const text of [single, rangeFull, rangeStartOnly]) {
    assert.equal(sanitizeSpreadsheetTerms(text), text, `Tooltip must contain zero spreadsheet terms: ${text}`);
    assert.equal(/sheet|tab|cell|keyinfo|f19|pipecalcs/i.test(text), false);
  }
});
