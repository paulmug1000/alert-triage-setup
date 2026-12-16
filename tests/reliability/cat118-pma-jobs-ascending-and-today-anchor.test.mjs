import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

const {
  parseInvoiceDateToYmd,
  findAllTimeJobsTodayAnchorIndex,
  matchesJobActiveInPeriod,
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
    jobsSrc.includes("Active & upcoming"),
    "JobsView must expose Active & upcoming quick scope"
  );
  assert.ok(
    jobsSrc.includes("All time") && jobsSrc.includes("Past"),
    "JobsView must expose one-click All time and Past scope switches"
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
    portalJobsSrc.includes("Active & upcoming") && portalJobsSrc.includes("All time") && portalJobsSrc.includes("Past"),
    "PortalJobsView must offer Active & upcoming, All time, and Past options"
  );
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
