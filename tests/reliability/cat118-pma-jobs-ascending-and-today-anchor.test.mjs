import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const {
  tokenizeJobSearchQuery,
} = await import("../../utils/jobSearchHelpers.js");

const {
  evaluatePmaJobCompletion,
  filterAndSortPortalInvoices,
  getPortalJobNestedMatchSummary,
  getPortalJobSearchScore,
  parseInvoiceDateToYmd,
  findAllTimeJobsTodayAnchorIndex,
  matchesJobActiveInPeriod,
  matchesPortalJobSearch,
  resolveDateWindowBounds,
  summarizeOutsideFilterReasons,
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

test("Cat118.3: PMA and Pulse Jobs screens default to All time ascending with additive filter pills and conditional scroller", () => {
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
    jobsSrc.includes("key={jobsClient.clientId}") &&
      jobsSrc.includes("<PortalJobsView") &&
      jobsSrc.includes("embedded={true}") &&
      jobsSrc.includes("syncUrl={false}") &&
      jobsSrc.includes('surface="pma"'),
    "JobsView must mount keyed unified PortalJobsView (embedded, syncUrl=false, surface=pma)"
  );
  assert.ok(
    !jobsSrc.includes('setJobsSortBy("startDateDesc")') && !jobsSrc.includes("useJobsTopReveal"),
    "JobsView must not reset jobsSortBy to startDateDesc or reference useJobsTopReveal"
  );

  const portalJobsSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(
    portalJobsSrc.includes('useState("startDateAsc")') &&
      portalJobsSrc.includes('useState("all")') &&
      portalJobsSrc.includes("const [showCompletedJobs, setShowCompletedJobs] = useState(false)"),
    "PortalJobsView must default sortBy=startDateAsc, periodPreset=all, and showCompletedJobs=false"
  );
  assert.ok(
    /base:\s*"startDate",\s*label:\s*"Start date",\s*width:[^}]*defaultDir:\s*"asc"/.test(portalJobsSrc),
    "Start date column header must default to ascending direction"
  );
  assert.ok(
    portalJobsSrc.includes('id="portal-jobs-period"') &&
      portalJobsSrc.includes("Time period:") &&
      portalJobsSrc.includes('"nextMonth"'),
    "PortalJobsView must expose Time period dropdown including Next month"
  );
  assert.ok(
    portalJobsSrc.includes("Status:") &&
      portalJobsSrc.includes("Type:") &&
      portalJobsSrc.includes("Confirmed") &&
      portalJobsSrc.includes("Pipeline") &&
      portalJobsSrc.includes("Stale pipeline") &&
      portalJobsSrc.includes("Projects") &&
      portalJobsSrc.includes("Retainers"),
    "PortalJobsView must expose additive Status (incl. Stale pipeline) and Type pill groups"
  );
  const portalCompIdx = portalJobsSrc.indexOf("<span>Show completed jobs</span>");
  const portalLeftIdx = portalJobsSrc.indexOf("<span>Show left to invoice only");
  const portalZeroIdx = portalJobsSrc.indexOf("<span>Show 0% jobs");
  assert.ok(
    portalCompIdx > 0 && portalLeftIdx > portalCompIdx && portalZeroIdx > portalLeftIdx,
    "PortalJobsView must place Show completed jobs, Show left to invoice only, and Show 0% jobs in exact order"
  );
  assert.ok(
    !portalJobsSrc.includes('aria-label="Search scope"') && !portalJobsSrc.includes("JOB_SEARCH_SCOPES"),
    "PortalJobsView must not render the search scope selector"
  );
  assert.ok(
    portalJobsSrc.includes("Retainer (var)") &&
      portalJobsSrc.includes("To inv:") &&
      portalJobsSrc.includes('minWidth: "1160px"') &&
      portalJobsSrc.includes("matchesPortalJobSearch"),
    "PortalJobsView must render Retainer (var) pill, compact To inv badge, 1160px desktop table, and nested search"
  );
  assert.ok(
    portalJobsSrc.includes("usePortalTableViewportMaxHeight") &&
      portalJobsSrc.includes("isTableScrollEnabled") &&
      portalJobsSrc.includes("data-scroll-anchor-key") &&
      !portalJobsSrc.includes("useJobsTopReveal") &&
      portalJobsSrc.includes("containerEl.scrollTop ="),
    "PortalJobsView must wire conditional viewport scroller, top-row preservation, and synchronous scrollTop without useJobsTopReveal"
  );
  for (const kpiViewRel of [
    "components/portal/PortalCommissionsView.jsx",
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/PortalNBToFindView.jsx",
  ]) {
    const kpiSrc = readRel(kpiViewRel);
    assert.ok(
      kpiSrc.includes('padding: "10px 14px"') && !kpiSrc.includes('minHeight: "96px"') && !kpiSrc.includes('minHeight: "116px"'),
      `${kpiViewRel} must use unified compact KPI card height parity matching Commissions`
    );
  }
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

test("Cat118.7: Global search Option A + Scope 2, nextMonth period helper, Paid hiding, and removal of top-reveal hook", () => {
  assert.equal(
    fs.existsSync(path.join(ROOT, "hooks/useJobsTopReveal.js")),
    false,
    "hooks/useJobsTopReveal.js must be deleted"
  );

  assert.deepEqual(
    resolveDateWindowBounds({ period: "nextMonth", todayYmd: "2026-12-17" }),
    { fromYmd: "2027-01-01", toYmd: "2027-01-31", label: "Next month", isBounded: true }
  );
  assert.deepEqual(
    resolveDateWindowBounds({ period: "nextMonth", todayYmd: "2026-01-15" }),
    { fromYmd: "2026-02-01", toYmd: "2026-02-28", label: "Next month", isBounded: true }
  );

  const sampleInvoices = [
    { id: "i-1", status: "Paid", sendDate: "2026-12-01" },
    { id: "i-2", status: "Sent", sendDate: "2026-12-05" },
    { id: "i-3", status: "Draft", sendDate: "2026-12-10" },
  ];
  assert.deepEqual(
    filterAndSortPortalInvoices(sampleInvoices, { period: "all", includePaid: false }).map((i) => i.id),
    ["i-2", "i-3"]
  );
  assert.deepEqual(
    filterAndSortPortalInvoices(sampleInvoices, { period: "all", filter: "paid", includePaid: false }).map((i) => i.id),
    ["i-1"]
  );

  assert.equal(
    summarizeOutsideFilterReasons([
      { reasons: ["completed jobs", "outside this month"] },
      { reasons: ["completed jobs", "pipeline jobs"] },
      { reasons: ["0% likelihood", "retainers"] },
    ]),
    "completed jobs, outside this month, pipeline jobs"
  );

  const pmaJobsContainerSrc = readRel("components/JobsView.jsx");
  assert.ok(pmaJobsContainerSrc.includes("<PortalJobsView"), "JobsView.jsx must embed PortalJobsView");
  assert.ok(!pmaJobsContainerSrc.includes("useJobsTopReveal"), "JobsView.jsx must not reference deleted top-reveal hook");

  for (const rel of [
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalInvoicesView.jsx",
  ]) {
    const src = readRel(rel);
    assert.ok(src.includes("data-search-outside-divider"), `${rel} must render global search divider`);
    assert.ok(src.includes("search-outside-filter-row"), `${rel} must apply subtle outside-filter styling`);
    assert.ok(!src.includes("useJobsTopReveal"), `${rel} must not reference deleted top-reveal hook`);
  }

  const invSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(invSrc.includes("Blank status"), "PortalInvoicesView must rename None pill to Blank status");
  assert.ok(invSrc.includes("Show paid invoices"), "PortalInvoicesView must render Show paid invoices checkbox");
  assert.ok(
    /showUnassignedPill\s*=\s*Boolean\(\s*canAssignInvoices\s*&&/.test(invSrc) &&
      invSrc.includes("return canAssignInvoices ? raw : raw.filter((inv) => !inv?.isUnassigned);"),
    "PortalInvoicesView must gate Unassigned pill and unassigned items by Admin/ClientManager role"
  );
  assert.ok(
    invSrc.includes("isTableScrollEnabled") && invSrc.includes("data-scroll-anchor-key"),
    "PortalInvoicesView must enable conditional vertical scroller with top-row preservation"
  );
});

test("Cat118.8: Standalone punctuation separators are filtered from Jobs search tokenization and nested-match pills", () => {
  // Tokenizer drops standalone punctuation separators when alphanumeric tokens are present
  assert.deepEqual(
    tokenizeJobSearchQuery("Gong cha Ltd – GC : S&M : Sep"),
    ["gong", "cha", "ltd", "gc", "s&m", "sep"]
  );
  assert.deepEqual(
    tokenizeJobSearchQuery("Client - Project / Phase | 2026 — Final : v2"),
    ["client", "project", "phase", "2026", "final", "v2"]
  );
  // Preserves punctuation inside tokens
  assert.deepEqual(
    tokenizeJobSearchQuery("PRJ-409 S&M £2,500 100% Retainer (var)"),
    ["prj-409", "s&m", "£2,500", "100%", "retainer", "(var)"]
  );
  // Unicode letters and preserveCase option
  assert.deepEqual(tokenizeJobSearchQuery("Café - Müller"), ["café", "müller"]);
  assert.deepEqual(
    tokenizeJobSearchQuery("Gong cha - Sep", { preserveCase: true }),
    ["Gong", "cha", "Sep"]
  );
  // Fallback for punctuation-only queries
  assert.deepEqual(tokenizeJobSearchQuery("-"), ["-"]);
  assert.deepEqual(tokenizeJobSearchQuery(":"), [":"]);
  assert.deepEqual(tokenizeJobSearchQuery("   "), []);

  // Repro jobs matching the screenshot scenario
  const sepJob = {
    id: "gc-sep",
    type: "Confirmed",
    client: "Gong cha Ltd",
    jobName: "GC : S&M : Sep",
    projectCode: "RSC - 296",
    productLine: "PL1 - Big & Corporate",
    leadSource: "LS1 - Inbound",
    invoices: [{ ref: "INV-1001", amount: "£2,500.00", status: "Paid", sendDate: "2026-09-30" }],
  };
  const sepJobNoDashes = {
    id: "gc-sep-clean",
    type: "Confirmed",
    client: "Gong cha Ltd",
    jobName: "GC : S&M : Sep",
    projectCode: "RSC296",
    productLine: "PL1 Big & Corporate",
    leadSource: "Inbound",
  };
  const augJob = {
    id: "gc-aug",
    type: "Confirmed",
    client: "Gong cha Ltd",
    jobName: "GC : S&M : Aug",
    projectCode: "RSC - 296",
    productLine: "PL1 - Big & Corporate",
    leadSource: "LS1 - Inbound",
    invoices: [{ ref: "INV-1000", amount: "£2,500.00", status: "Paid", sendDate: "2026-09-05" }],
  };

  for (const query of ["Gong cha Ltd – GC : S&M : Sep", "Gong cha Ltd - GC : S&M : Sep"]) {
    assert.equal(matchesPortalJobSearch(sepJob, query), true);
    assert.equal(getPortalJobSearchScore(sepJob, query), 500);
    const sepSummary = getPortalJobNestedMatchSummary(sepJob, query, { maxItems: 2 });
    assert.equal(sepSummary.collapseToSummary, true);
    assert.equal(sepSummary.items.length, 0);

    // Job with no dashes in any field still matches query containing separator dashes
    assert.equal(matchesPortalJobSearch(sepJobNoDashes, query), true);

    // Aug job matches via Sep invoice date, ranks strictly lower, and shows no spurious dash pills
    assert.equal(matchesPortalJobSearch(augJob, query), true);
    assert.ok(
      getPortalJobSearchScore(sepJob, query) > getPortalJobSearchScore(augJob, query),
      "Visible Sep job must rank strictly higher than Aug job"
    );
    const augSummary = getPortalJobNestedMatchSummary(augJob, query, { maxItems: 2 });
    assert.equal(augSummary.items.length, 0);
  }

  // Explicit hidden-field search still surfaces only the matching hidden pill
  const codeSummary = getPortalJobNestedMatchSummary(sepJob, "Gong cha Ltd - RSC - 296", { maxItems: 2 });
  assert.equal(codeSummary.collapseToSummary, false);
  assert.equal(codeSummary.items.length, 1);
  assert.equal(codeSummary.items[0].label, "Code");

  // Single meaningful token with trailing separator still matches and scores in clientAndJob tier
  const acmeJob = {
    id: "acme-1",
    type: "Confirmed",
    client: "Acme Media Ltd",
    jobName: "Retainer",
    note: "Acme kickoff",
    invoices: [{ ref: "INV-500", amount: "£1,000.00", note: "Deposit tranche" }],
    directExpenses: [{ desc: "Design", amount: "£200.00", note: "PO approved" }],
  };
  assert.equal(matchesPortalJobSearch(acmeJob, "Acme -"), true);
  assert.equal(getPortalJobSearchScore(acmeJob, "Acme -"), 700);

  // Multi-field unmatched fallback does not match redundant already-visible client token ("Acme kickoff")
  const multiFieldSummary = getPortalJobNestedMatchSummary(acmeJob, "Acme Deposit Approved", { maxItems: 5 });
  assert.equal(multiFieldSummary.collapseToSummary, false);
  assert.deepEqual(
    multiFieldSummary.items.map((i) => i.label).sort(),
    ["Direct cost note", "Invoice note"]
  );

  // Source check for PMA shared helper parity
  const jobsHelpersSrc = readRel("components/jobsViewHelpers.jsx");
  assert.ok(jobsHelpersSrc.includes("compileSearchQuery") && jobsHelpersSrc.includes("matchesCompiledSearchQuery"), "jobsViewHelpers.jsx must import and use searchHelpers");
  assert.ok(
    jobsHelpersSrc.includes("matchesCompiledSearchQuery(c.matchText, effectiveSnippetQuery, { matchAll: false, emptyReturnsFalse: true })"),
    "getJobNestedMatchSummary fallback must use effectiveSnippetQuery"
  );
});
