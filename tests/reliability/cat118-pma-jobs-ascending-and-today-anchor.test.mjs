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

test("Cat118.3: PMA Jobs screen defaults to ascending start date, sticky headers, and current-month scroll positioning", () => {
  const useJobsSrc = readRel("hooks/useJobs.js");
  assert.ok(
    useJobsSrc.includes('useState("startDateAsc")'),
    "useJobs must initialize jobsSortBy to startDateAsc"
  );
  assert.ok(
    !useJobsSrc.includes('useState("startDateDesc")'),
    "useJobs must not initialize jobsSortBy to startDateDesc"
  );

  const helpersSrc = readRel("components/jobsViewHelpers.jsx");
  assert.ok(
    helpersSrc.includes("export function registerAfterNextTextareaResizeFlush"),
    "jobsViewHelpers must export registerAfterNextTextareaResizeFlush"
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
    jobsSrc.includes("usePortalTableViewportMaxHeight"),
    "JobsView must use usePortalTableViewportMaxHeight for viewport-fitted scroll container"
  );
  assert.ok(
    jobsSrc.includes("findAllTimeJobsTodayAnchorIndex"),
    "JobsView must compute current-month anchor index via findAllTimeJobsTodayAnchorIndex"
  );
  assert.ok(
    jobsSrc.includes("useIsomorphicLayoutEffect"),
    "JobsView must position scroll synchronously via useIsomorphicLayoutEffect"
  );
  assert.ok(
    jobsSrc.includes("data-today-anchor"),
    "JobsView must mark the current-month row/card with data-today-anchor"
  );
  assert.ok(
    jobsSrc.includes('overflowY: "auto"'),
    "JobsView must use a vertically scrollable table container"
  );
  assert.ok(
    jobsSrc.includes('position: "sticky"'),
    "JobsView must keep table headers sticky while scrolled"
  );
  assert.ok(
    jobsSrc.includes("minAnchorLimit"),
    "JobsView must synchronously render enough rows to include the today anchor row"
  );
  assert.ok(
    jobsSrc.includes("registerAfterNextTextareaResizeFlush"),
    "JobsView must re-align after deferred AutoResizeTextarea height flush"
  );
});
