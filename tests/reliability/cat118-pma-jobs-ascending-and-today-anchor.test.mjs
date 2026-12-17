import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

const {
  computeJobsTopRevealAnchorIndex,
  computeNextTopRevealStartIndex,
  evaluatePmaJobCompletion,
  formatJobsRevealFullMonthLabel,
  formatJobsRevealMonthKey,
  formatJobsRevealMonthLabel,
  getPortalJobNestedMatchSummary,
  getPortalJobSearchScore,
  parseInvoiceDateToYmd,
  findAllTimeJobsTodayAnchorIndex,
  matchesJobActiveInPeriod,
  matchesPortalJobSearch,
} = await import("../../utils/portalInvoicesHelpers.js");

test("Cat118.1: parseInvoiceDateToYmd parses Mon-YY and Mon YYYY formats used by PMA jobs", () => {
  assert.equal(parseInvoiceDateToYmd("Dec-26"), "2026-12-01");
  assert.equal(parseInvoiceDateToYmd("Jan 2027"), "2027-01-01");
  assert.equal(parseInvoiceDateToYmd("05-Dec-26"), "2026-12-05");
  assert.equal(parseInvoiceDateToYmd("2026-12-03"), "2026-12-03");
});

test("Cat118.2: findAllTimeJobsTodayAnchorIndex supports PMA job shape (rows[0].startDate) and Variable Retainer series", () => {
  const makePmaJob = (id, startDate) => ({
    id,
    tabName: "Confirmed",
    rows: [{ rowNum: 10, startDate }],
  });
  const makeVarRetSeries = (id, startDate) => ({
    id,
    tabName: "Confirmed",
    isVariableRetainer: true,
    isVariableRetainerSeries: true,
    startDate,
    rows: [{ rowNum: 20, startDate }],
  });

  const ascJobs = [
    makePmaJob("past-1", "15-Oct-26"),
    makeVarRetSeries("past-var", "Nov-26"),
    makePmaJob("cur-month", "03-Dec-26"),
    makePmaJob("future-1", "2027-01-10"),
    makePmaJob("blank", ""),
  ];

  assert.equal(
    findAllTimeJobsTodayAnchorIndex(ascJobs, { sort: "startDateAsc", todayYmd: "2026-12-15" }),
    2
  );

  // When no current/future start dates exist, anchor falls back to the last dated job
  const allPastAsc = [
    makePmaJob("past-1", "01-Aug-26"),
    makePmaJob("past-2", "15-Nov-26"),
    makePmaJob("blank", ""),
  ];
  assert.equal(
    findAllTimeJobsTodayAnchorIndex(allPastAsc, { sort: "startDateAsc", todayYmd: "2026-12-15" }),
    1
  );

  // When all jobs start in the future, anchor hits index 0
  const allFutureAsc = [
    makePmaJob("f-1", "01-Jan-27"),
    makePmaJob("f-2", "15-Feb-27"),
  ];
  assert.equal(
    findAllTimeJobsTodayAnchorIndex(allFutureAsc, { sort: "startDateAsc", todayYmd: "2026-12-15" }),
    0
  );

  // Descending order anchors to the current-month job first, or first prior job if none in current month
  const descJobs = [
    makePmaJob("future-1", "2027-01-10"),
    makePmaJob("cur-month", "03-Dec-26"),
    makeVarRetSeries("past-var", "Nov-26"),
    makePmaJob("past-1", "15-Oct-26"),
  ];
  assert.equal(
    findAllTimeJobsTodayAnchorIndex(descJobs, { sort: "startDateDesc", todayYmd: "2026-12-15" }),
    1
  );
  const descNoCurMonth = [
    makePmaJob("future-1", "2027-01-10"),
    makeVarRetSeries("past-var", "Nov-26"),
    makePmaJob("past-1", "15-Oct-26"),
  ];
  assert.equal(
    findAllTimeJobsTodayAnchorIndex(descNoCurMonth, { sort: "startDateDesc", todayYmd: "2026-12-15" }),
    1
  );

  assert.equal(findAllTimeJobsTodayAnchorIndex([], { sort: "startDateAsc", todayYmd: "2026-12-15" }), -1);
});

test("Cat118.3: PMA and Pulse Jobs screens default to ascending start date and Active & upcoming with single-page scrolling", () => {
  const useJobsSrc = readRel("hooks/useJobs.js");
  assert.ok(
    useJobsSrc.includes('useState("startDateAsc")'),
    "useJobs must initialize jobsSortBy to startDateAsc"
  );
  assert.ok(
    !useJobsSrc.includes('useState("startDateDesc")'),
    "useJobs must not initialize jobsSortBy to startDateDesc"
  );

  const jobsSrc = readRel("components/JobsView.jsx");
  assert.ok(
    jobsSrc.includes('setJobsSortBy("startDateAsc")'),
    "JobsView must reset jobsSortBy to startDateAsc on client switch"
  );
  assert.ok(
    !jobsSrc.includes('setJobsSortBy("startDateDesc")'),
    "JobsView must not reset jobsSortBy to startDateDesc"
  );
  assert.ok(
    /label:\s*"Start date",\s*colBase:\s*"startDate",\s*defaultDir:\s*"asc"/.test(jobsSrc),
    "Start date column header must default to ascending direction"
  );
  assert.ok(
    jobsSrc.includes('useState("activeUpcoming")'),
    "JobsView must default timeScope to activeUpcoming"
  );
  assert.ok(
    jobsSrc.includes("Active & upcoming") && jobsSrc.includes("All time"),
    "JobsView must expose two-button Active & upcoming and All time scope switches"
  );
  assert.ok(
    !jobsSrc.includes('{ key: "past"'),
    "JobsView must not expose a separate Past button"
  );
  assert.ok(
    jobsSrc.includes("Hide completed jobs") &&
      jobsSrc.includes("const [hideCompletedJobs, setHideCompletedJobs] = useState(false)"),
    "JobsView must expose Hide completed jobs checkbox defaulting to false"
  );
  assert.ok(
    !jobsSrc.includes('aria-label="Search scope"') && !jobsSrc.includes("JOB_SEARCH_SCOPES"),
    "JobsView must not render the search scope selector"
  );
  assert.ok(
    jobsSrc.indexOf('aria-label="Jobs time scope"') < jobsSrc.indexOf('{ key: "all", label: "All jobs"'),
    "JobsView must render prominent Active & upcoming / All time selector above filter pills"
  );
  assert.ok(
    jobsSrc.includes("Retainer (var)") && jobsSrc.includes("To inv:"),
    "JobsView must render single Retainer (var) pill and compact To inv: badge"
  );
  assert.ok(
    !jobsSrc.includes("usePortalTableViewportMaxHeight"),
    "JobsView must not use nested viewport maxHeight scroller"
  );
  assert.ok(
    !jobsSrc.includes('overflowY: "auto"'),
    "JobsView must not create a nested vertical scrollbar"
  );

  const portalJobsSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(
    portalJobsSrc.includes('useState("startDateAsc")'),
    "PortalJobsView must default sortBy to startDateAsc"
  );
  assert.ok(
    portalJobsSrc.includes('useState("activeUpcoming")'),
    "PortalJobsView must default periodPreset to activeUpcoming"
  );
  assert.ok(
    portalJobsSrc.includes("Active & upcoming") && portalJobsSrc.includes("All time"),
    "PortalJobsView must expose Active & upcoming and All time buttons"
  );
  assert.ok(
    portalJobsSrc.indexOf('aria-label="Jobs time scope"') < portalJobsSrc.indexOf('className="portal-filter-container"'),
    "PortalJobsView must render prominent Active & upcoming / All time selector above the filter pill container"
  );
  assert.ok(
    !portalJobsSrc.includes("portal-jobs-period") && !portalJobsSrc.includes('{ id: "past"'),
    "PortalJobsView must not render the period dropdown or a separate Past button"
  );
  assert.ok(
    portalJobsSrc.includes("Hide completed jobs") &&
      portalJobsSrc.includes("const [hideCompletedJobs, setHideCompletedJobs] = useState(false)"),
    "PortalJobsView must expose Hide completed jobs checkbox defaulting to false"
  );
  assert.ok(
    portalJobsSrc.includes("Retainer (var)") &&
      portalJobsSrc.includes('minWidth: "1160px"') &&
      portalJobsSrc.includes("matchesPortalJobSearch"),
    "PortalJobsView must render single Retainer (var) pill, wider table layout, and full-detail search"
  );
  for (const kpiViewRel of [
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
  ]) {
    const kpiSrc = readRel(kpiViewRel);
    assert.ok(
      kpiSrc.includes('minHeight: "96px"') && !kpiSrc.includes('minHeight: "116px"'),
      `${kpiViewRel} must use compact 96px KPI card height`
    );
  }
  assert.ok(
    !portalJobsSrc.includes("usePortalTableViewportMaxHeight"),
    "PortalJobsView must not use nested viewport maxHeight scroller"
  );
  assert.ok(
    !/overflowY:\s*"auto"[\s\S]{0,250}portal-desktop-table/.test(portalJobsSrc),
    "PortalJobsView must not create a nested vertical scrollbar on main jobs table"
  );
});

test("Cat118.4: matchesJobActiveInPeriod supports activeUpcoming and past scopes across Pulse and PMA job shapes", () => {
  const todayYmd = "2026-12-15";

  // Ongoing retainer started months ago -> Active & upcoming
  const ongoingRetainer = { startDate: "2026-06-01", endDate: "2027-03-31" };
  assert.equal(matchesJobActiveInPeriod(ongoingRetainer, { period: "activeUpcoming", todayYmd }), true);
  assert.equal(matchesJobActiveInPeriod(ongoingRetainer, { period: "past", todayYmd }), false);

  // PMA row-nested ended job that is fully invoiced -> Past
  const pmaEndedPaid = { rows: [{ startDate: "01-Sep-26", endDate: "30-Nov-26" }] };
  assert.equal(matchesJobActiveInPeriod(pmaEndedPaid, { period: "activeUpcoming", todayYmd, hasLeftToInvoice: false }), false);
  assert.equal(matchesJobActiveInPeriod(pmaEndedPaid, { period: "past", todayYmd, hasLeftToInvoice: false }), true);

  // Ended job with uninvoiced balance -> stays in Active & upcoming
  assert.equal(matchesJobActiveInPeriod(pmaEndedPaid, { period: "activeUpcoming", todayYmd, hasLeftToInvoice: true }), true);
  assert.equal(matchesJobActiveInPeriod(pmaEndedPaid, { period: "past", todayYmd, hasLeftToInvoice: true }), false);

  // Current month start & future start -> Active & upcoming
  const currentMonthStart = { startDate: "2026-12-02", endDate: "2026-12-20" };
  const futureStart = { rows: [{ startDate: "Jan-27", endDate: "Feb-27" }] };
  assert.equal(matchesJobActiveInPeriod(currentMonthStart, { period: "activeUpcoming", todayYmd }), true);
  assert.equal(matchesJobActiveInPeriod(futureStart, { period: "activeUpcoming", todayYmd }), true);

  // Undated or no-end-date job -> Active & upcoming
  assert.equal(matchesJobActiveInPeriod({ startDate: "", endDate: "" }, { period: "activeUpcoming", todayYmd }), true);
  assert.equal(matchesJobActiveInPeriod({ startDate: "2025-01-01", endDate: "No end date", noEndDate: true }, { period: "activeUpcoming", todayYmd }), true);

  // Single-date past job without endDate -> Past
  const singleDatePast = { startDate: "2026-10-15", endDate: "" };
  assert.equal(matchesJobActiveInPeriod(singleDatePast, { period: "activeUpcoming", todayYmd }), false);
  assert.equal(matchesJobActiveInPeriod(singleDatePast, { period: "past", todayYmd }), true);
});

test("Cat118.5: evaluatePmaJobCompletion accurately detects completed vs incomplete PMA projects, retainers, and variable retainer series", () => {
  const todayYmd = "2026-12-16";

  // 1. Finished, fully invoiced, all Paid -> completed
  const completedProject = {
    tabName: "Confirmed",
    rows: [
      {
        rowNum: 10,
        revenue: "£1,200.00",
        rechargedExpenses: "£0.00",
        startDate: "01-Oct-26",
        endDate: "30-Nov-26",
        invoiceSlots: [{ slotNum: 1, ref: "INV-101", amount: "£1,200.00", sentDate: "01-Nov-26", status: "Paid" }],
      },
    ],
  };
  assert.equal(evaluatePmaJobCompletion(completedProject, { todayYmd }).isCompleted, true);

  // 2. Finished, fully invoiced, Sent (not Paid) -> incomplete
  const awaitingPaymentProject = {
    tabName: "Confirmed",
    rows: [
      {
        rowNum: 11,
        revenue: "£1,200.00",
        startDate: "01-Oct-26",
        endDate: "30-Nov-26",
        invoiceSlots: [{ slotNum: 1, ref: "INV-102", amount: "£1,200.00", sentDate: "01-Nov-26", status: "Sent" }],
      },
    ],
  };
  const awaitingRes = evaluatePmaJobCompletion(awaitingPaymentProject, { todayYmd });
  assert.equal(awaitingRes.isCompleted, false);
  assert.equal(awaitingRes.incompleteReason, "awaitingPayment");

  // 3. Finished, Part-paid -> incomplete
  const partPaidProject = {
    tabName: "Confirmed",
    rows: [
      {
        rowNum: 12,
        revenue: "£1,200.00",
        startDate: "01-Oct-26",
        endDate: "30-Nov-26",
        invoiceSlots: [{ slotNum: 1, ref: "INV-103", amount: "£1,200.00", sentDate: "01-Nov-26", status: "Part-paid (received)" }],
      },
    ],
  };
  assert.equal(evaluatePmaJobCompletion(partPaidProject, { todayYmd }).isCompleted, false);

  // 4. Finished, partially invoiced -> incomplete
  const partialInvProject = {
    tabName: "Confirmed",
    rows: [
      {
        rowNum: 13,
        revenue: "£2,000.00",
        startDate: "01-Oct-26",
        endDate: "30-Nov-26",
        invoiceSlots: [{ slotNum: 1, ref: "INV-104", amount: "£1,200.00", sentDate: "01-Nov-26", status: "Paid" }],
      },
    ],
  };
  const partialRes = evaluatePmaJobCompletion(partialInvProject, { todayYmd });
  assert.equal(partialRes.isCompleted, false);
  assert.equal(partialRes.incompleteReason, "toInvoice");

  // 5. Finished, open placeholder / draft invoice -> incomplete
  const placeholderProject = {
    tabName: "Confirmed",
    rows: [
      {
        rowNum: 14,
        revenue: "£1,000.00",
        startDate: "01-Oct-26",
        endDate: "30-Nov-26",
        invoiceSlots: [
          { slotNum: 1, ref: "INV-105", amount: "£1,000.00", sentDate: "01-Nov-26", status: "Paid" },
          { slotNum: 2, ref: "PLACE-INV-1", amount: "£200.00", sentDate: "15-Nov-26", status: "Draft" },
        ],
      },
    ],
  };
  assert.equal(evaluatePmaJobCompletion(placeholderProject, { todayYmd }).isCompleted, false);

  // 6. Future / ongoing / no end date -> incomplete
  const ongoingProject = {
    tabName: "Confirmed",
    rows: [
      {
        rowNum: 15,
        revenue: "£1,000.00",
        startDate: "01-Nov-26",
        endDate: "31-Dec-26",
        invoiceSlots: [{ slotNum: 1, ref: "INV-106", amount: "£1,000.00", sentDate: "01-Nov-26", status: "Paid" }],
      },
    ],
  };
  assert.equal(evaluatePmaJobCompletion(ongoingProject, { todayYmd }).isCompleted, false);
  assert.equal(
    evaluatePmaJobCompletion(
      { tabName: "Confirmed", noEndDate: true, rows: [{ rowNum: 16, revenue: "£1,000.00", startDate: "01-Oct-26", endDate: "No end date" }] },
      { todayYmd }
    ).isCompleted,
    false
  );

  // 7. Pipeline job -> never completed
  assert.equal(
    evaluatePmaJobCompletion(
      { tabName: "Pipeline", rows: [{ rowNum: 17, revenue: "£1,000.00", startDate: "01-Oct-26", endDate: "30-Nov-26" }] },
      { todayYmd }
    ).isCompleted,
    false
  );

  // 8. Finished multi-row fixed retainer using billableTotal override
  const fixedRetainer = {
    tabName: "Confirmed",
    rows: [
      {
        rowNum: 20,
        projectRetainer: "Retainer",
        revenue: "£500.00",
        startDate: "01-Oct-26",
        endDate: "30-Nov-26",
        invoiceSlots: [{ slotNum: 1, ref: "INV-201", amount: "£500.00", sentDate: "01-Oct-26", status: "Paid" }],
      },
      {
        rowNum: 21,
        projectRetainer: "Retainer",
        invoiceSlots: [{ slotNum: 1, ref: "INV-202", amount: "£500.00", sentDate: "01-Nov-26", status: "Paid" }],
      },
    ],
  };
  assert.equal(evaluatePmaJobCompletion(fixedRetainer, { todayYmd, billableTotal: 1000 }).isCompleted, true);
  fixedRetainer.rows[1].invoiceSlots[0].status = "Sent";
  assert.equal(evaluatePmaJobCompletion(fixedRetainer, { todayYmd, billableTotal: 1000 }).isCompleted, false);

  // 9. Variable retainer series (finished & paid vs open-ended)
  const varSeriesFinished = {
    tabName: "Confirmed",
    isVariableRetainerSeries: true,
    startDate: "01-Oct-26",
    endDate: "30-Nov-26",
    noEndDate: false,
    varSeriesMonths: [
      { startDate: "01-Oct-26", revenue: "£400.00", invoiceSlots: [{ ref: "INV-301", amount: "£400.00", status: "Paid" }] },
      { startDate: "01-Nov-26", revenue: "£600.00", invoiceSlots: [{ ref: "INV-302", amount: "£600.00", status: "Paid" }] },
    ],
  };
  assert.equal(evaluatePmaJobCompletion(varSeriesFinished, { todayYmd }).isCompleted, true);
  assert.equal(evaluatePmaJobCompletion({ ...varSeriesFinished, noEndDate: true, endDate: "No end date" }, { todayYmd }).isCompleted, false);
});

test("Cat118.6: Portal Jobs search helpers match all job fields, invoices, direct costs, variable retainer months, and Pulse notes", () => {
  const projectJob = {
    id: "j-search-1",
    type: "Confirmed",
    client: "Acme Media Ltd",
    jobName: "Website Redesign",
    projectCode: "PRJ-409",
    productLine: "Digital Build",
    leadSource: "Referral",
    projectRetainer: "Project",
    revenue: "£12,500.00",
    directCosts: "£3,200.00",
    startDate: "2026-10-01",
    endDate: "2026-12-20",
    note: "Awaiting final staging sign-off",
    invoices: [
      { ref: "INV-9981", amount: "£6,250.00", status: "Paid", sendDate: "2026-10-15", note: "Deposit tranche" },
    ],
    directExpenses: [
      { desc: "Senior Freelance Dev", appId: "EXP-771", amount: "£3,200.00", status: "Paid", recDate: "2026-11-01", note: "PO approved" },
    ],
  };

  const varSeriesJob = {
    id: "varret-1",
    type: "Confirmed",
    client: "Beacon Foods",
    jobName: "Monthly Support",
    projectRetainer: "Retainer",
    isVariableRetainer: true,
    isVariableRetainerSeries: true,
    noEndDate: true,
    endDate: "No end date",
    varSeriesMonths: [
      {
        startDate: "2026-11-01",
        projectCode: "RET-NOV",
        invoices: [{ ref: "INV-2055", amount: "£2,000.00", status: "Sent" }],
        directExpenses: [{ desc: "Copywriter overflow", appId: "EXP-882", amount: "£450.00" }],
      },
    ],
  };

  // Match across core, metadata, invoices, direct costs, dates, amounts, and extra Pulse notes
  assert.equal(matchesPortalJobSearch(projectJob, "PRJ-409"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "Referral"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "INV-9981"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "EXP-771"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "Senior Freelance"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "Deposit tranche"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "Acme INV-9981"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "Q4 escalation call", { extraNoteText: "Discuss Q4 escalation call with FD" }), true);
  assert.equal(matchesPortalJobSearch(varSeriesJob, "INV-2055"), true);
  assert.equal(matchesPortalJobSearch(varSeriesJob, "Copywriter"), true);
  assert.equal(matchesPortalJobSearch(varSeriesJob, "no end date"), true);
  assert.equal(matchesPortalJobSearch(varSeriesJob, "Retainer (var)"), true);
  assert.equal(matchesPortalJobSearch(projectJob, "nonexistent-token-xyz"), false);

  // Relevance scoring prioritizes primary client/job match over nested invoice match
  const invoiceOnlyJob = { ...projectJob, client: "Other Corp", jobName: "Hosting", invoices: [{ ref: "Acme-001", amount: "500" }] };
  assert.ok(
    getPortalJobSearchScore(projectJob, "Acme") > getPortalJobSearchScore(invoiceOnlyJob, "Acme"),
    "Client name match must rank above nested invoice match"
  );

  // Nested match summary surfaces matched non-visible details
  const nestedInv = getPortalJobNestedMatchSummary(projectJob, "INV-9981", { maxItems: 2 });
  assert.equal(nestedInv.collapseToSummary, false);
  assert.equal(nestedInv.items.length, 1);
  assert.equal(nestedInv.items[0].label, "Invoice");
  assert.ok(nestedInv.items[0].snippet.includes("INV-9981"));

  // Visible client match collapses redundant nested items
  const visibleSummary = getPortalJobNestedMatchSummary(projectJob, "Acme", { maxItems: 2 });
  assert.equal(visibleSummary.collapseToSummary, true);
});

test("Cat118.7: Desktop scroll-up-at-top in-place reveal helpers & mobile/desktop split across Pulse and PMA Jobs", () => {
  const todayYmd = "2026-12-17";
  const jobs = [
    { id: "j-1", startDate: "2026-09-10" },
    { id: "j-2", startDate: "2026-10-05" },
    { id: "j-3", startDate: "2026-10-20" },
    { id: "j-4", startDate: "2026-11-02" },
    { id: "j-5", rows: [{ startDate: "15-Nov-26" }] },
    { id: "j-6", startDate: "2026-12-01" },
    { id: "j-7", rows: [{ startDate: "20-Dec-26" }] },
    { id: "j-8", startDate: "2027-01-10" },
  ];

  // Anchor index picks 1st job starting on/after 1st of current month (Dec 2026)
  assert.equal(computeJobsTopRevealAnchorIndex(jobs, { todayYmd }), 5);

  // When all jobs predate current month, falls back to recent tail slice
  const allPastJobs = Array.from({ length: 25 }, (_, i) => ({
    id: `old-${i}`,
    startDate: `2025-01-${String((i % 28) + 1).padStart(2, "0")}`,
  }));
  assert.equal(computeJobsTopRevealAnchorIndex(allPastJobs, { todayYmd, fallbackRecentCount: 15 }), 10);

  // Stepping back by whole calendar months accumulates until >= minRows
  assert.equal(computeNextTopRevealStartIndex(jobs, 5, { minRows: 2 }), 3); // Nov (2 rows)
  assert.equal(computeNextTopRevealStartIndex(jobs, 5, { minRows: 3 }), 1); // Nov (2) + Oct (2) = 4 rows
  assert.equal(computeNextTopRevealStartIndex(jobs, 1, { minRows: 8 }), 0); // Clamps cleanly to 0

  // Wheel pacing with maxRows caps oversized single months without slicing prior months when stopping cleanly
  const denseNovJobs = [
    { id: "oct-1", startDate: "2026-10-15" },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `nov-${i}`, startDate: `2026-11-${String(i + 1).padStart(2, "0")}` })),
    { id: "dec-1", startDate: "2026-12-01" },
  ];
  assert.equal(computeNextTopRevealStartIndex(denseNovJobs, 7, { minRows: 1, maxRows: 4 }), 3); // 4 rows from Nov
  assert.equal(computeNextTopRevealStartIndex(denseNovJobs, 3, { minRows: 1, maxRows: 4 }), 1); // Remaining 2 Nov rows (stops before Oct)
  assert.equal(computeNextTopRevealStartIndex(jobs, 5, { minRows: 6, maxRows: 3 }), 3); // Keeps Nov (2 rows) rather than slicing Oct past maxRows
  const undatedTailJobs = [
    { id: "u-1", startDate: "" },
    { id: "u-2", startDate: "" },
    { id: "u-3", startDate: "" },
    { id: "d-1", startDate: "2026-12-01" },
  ];
  assert.equal(computeNextTopRevealStartIndex(undatedTailJobs, 3, { minRows: 8, maxRows: 2 }), 1);

  // Month key & label formatting
  assert.equal(formatJobsRevealMonthKey(jobs[4]), "2026-11");
  assert.equal(formatJobsRevealMonthKey({ startDate: "" }), "");
  assert.equal(formatJobsRevealMonthLabel(jobs[4]), "Nov 2026");
  assert.equal(formatJobsRevealMonthLabel(todayYmd), "Dec 2026");
  assert.equal(formatJobsRevealMonthLabel({ startDate: "" }), "");
  assert.equal(formatJobsRevealFullMonthLabel(jobs[4]), "November 2026");
  assert.equal(formatJobsRevealFullMonthLabel(todayYmd), "December 2026");
  assert.equal(formatJobsRevealFullMonthLabel({ startDate: "" }), "");

  // Hook + component contracts (Option 1: stationary scrollY = 0 on reveal, only resets to (0, 0) on resetToCurrentMonth)
  const hookSrc = readRel("hooks/useJobsTopReveal.js");
  assert.ok(hookSrc.includes("export function useIsDesktopViewport"), "useJobsTopReveal must export useIsDesktopViewport");
  assert.ok(hookSrc.includes("export function useJobsTopReveal"), "useJobsTopReveal must export useJobsTopReveal");
  assert.ok(!hookSrc.includes('behavior: "smooth"'), "useJobsTopReveal must never use smooth scrolling");
  const scrollToCalls = [...hookSrc.matchAll(/window\.scrollTo\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.deepEqual(scrollToCalls, ["0, 0"], "useJobsTopReveal must only call window.scrollTo(0, 0) on resetToCurrentMonth, never jumping scrollY on reveal");
  assert.ok(
    hookSrc.includes("isRecentlyRevealedIndex") && hookSrc.includes("lastRevealNoticeText"),
    "useJobsTopReveal must expose recent row highlight and reveal status notice"
  );

  for (const [rel, scopeClass] of [
    ["components/JobsView.jsx", "pma-jobs-mobile-scope-bar"],
    ["components/portal/PortalJobsView.jsx", "portal-jobs-mobile-scope-bar"],
  ]) {
    const src = readRel(rel);
    assert.ok(src.includes("useJobsTopReveal") && src.includes("useIsDesktopViewport"), `${rel} must wire desktop top-reveal hook`);
    assert.ok(src.includes("jobs-top-reveal-fresh"), `${rel} must highlight newly revealed rows with jobs-top-reveal-fresh`);
    assert.ok(src.includes("data-top-reveal-divider"), `${rel} must render month dividers after revealing earlier jobs`);
    assert.ok(src.includes("isRecentlyRevealedIndex") && src.includes("lastRevealNoticeText"), `${rel} must display recent reveal highlight and feedback notice`);
    assert.ok(src.includes("Showing all earlier jobs"), `${rel} must display all-earlier-shown status when everything is revealed`);
    assert.ok(src.includes("Scroll up at top to load earlier jobs"), `${rel} must render top reveal prompt banner`);
    assert.ok(src.includes("Load earlier") && src.includes("Show all"), `${rel} must expose Load earlier and Show all actions`);
    assert.ok(src.includes("Back to ${topReveal.currentMonthLabel}"), `${rel} must expose Back to current month reset button`);
    assert.ok(
      src.includes(scopeClass) && src.includes("@media (min-width: 769px)"),
      `${rel} must restrict Active & upcoming / All time bar to mobile <= 768px`
    );
  }
});
