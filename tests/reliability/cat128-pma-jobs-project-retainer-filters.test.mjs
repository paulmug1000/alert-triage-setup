import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const { isJobRetainerRecord } = await import("../../utils/portalInvoicesHelpers.js");

test("Cat128.1: isJobRetainerRecord classifies PMA and Portal job records consistently using persisted fields", () => {
  // PMA row-nested Project and Retainer records
  assert.equal(isJobRetainerRecord({ rows: [{ projectRetainer: "Project" }] }), false);
  assert.equal(isJobRetainerRecord({ rows: [{ projectRetainer: "Retainer" }] }), true);

  // Case-insensitive & retainer label variants
  assert.equal(isJobRetainerRecord({ rows: [{ projectRetainer: "retainer" }] }), true);
  assert.equal(isJobRetainerRecord({ rows: [{ projectRetainer: "Fixed Retainer" }] }), true);
  assert.equal(isJobRetainerRecord({ rows: [{ projectRetainer: "Retainer (var)" }] }), true);

  // Grouped variable retainer series & ungrouped variable retainer flags
  assert.equal(
    isJobRetainerRecord({
      isVariableRetainerSeries: true,
      isVariableRetainer: true,
      projectRetainer: "Retainer",
      rows: [{ projectRetainer: "Retainer" }],
    }),
    true
  );
  assert.equal(
    isJobRetainerRecord({
      isVariableRetainer: true,
      rows: [{ projectRetainer: "" }],
    }),
    true
  );

  // Top-level fallback when rows[0].projectRetainer is empty
  assert.equal(
    isJobRetainerRecord({
      projectRetainer: "Retainer",
      rows: [{ projectRetainer: "" }],
    }),
    true
  );

  // Blank or missing projectRetainer defaults to Project so project + retainer === all
  assert.equal(isJobRetainerRecord({ rows: [{ projectRetainer: "" }] }), false);
  assert.equal(isJobRetainerRecord({ rows: [{}] }), false);
  assert.equal(isJobRetainerRecord({}), false);

  // Null / non-object safety
  assert.equal(isJobRetainerRecord(null), false);
  assert.equal(isJobRetainerRecord(undefined), false);
  assert.equal(isJobRetainerRecord("Retainer"), false);
});

test("Cat128.2: PMA JobsView embeds PortalJobsView wiring Projects and Retainers filter pills, counts, filtering, and clean empty states", () => {
  const jobsSrc = readRel("components/JobsView.jsx");
  assert.ok(
    jobsSrc.includes("<PortalJobsView") &&
      jobsSrc.includes("embedded={true}") &&
      jobsSrc.includes("syncUrl={false}") &&
      jobsSrc.includes('surface="pma"'),
    "JobsView must embed unified PortalJobsView for PMA"
  );

  const portalJobsSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(
    portalJobsSrc.includes("isJobRetainerRecord") &&
      portalJobsSrc.includes('from "../../utils/portalInvoicesHelpers"'),
    "PortalJobsView must import isJobRetainerRecord from ../../utils/portalInvoicesHelpers"
  );

  assert.ok(
    portalJobsSrc.includes("const isRet = isJobRetainerRecord(j);") &&
      portalJobsSrc.includes('const [jobTypeFilter, setJobTypeFilter] = useState("all");') &&
      portalJobsSrc.includes('(jobTypeFilter === "project" && !isRet)') &&
      portalJobsSrc.includes('(jobTypeFilter === "retainer" && isRet)'),
    "PortalJobsView must evaluate additive jobTypeFilter for project and retainer using isJobRetainerRecord"
  );

  assert.ok(
    portalJobsSrc.includes("typeAll,") &&
      portalJobsSrc.includes("project,") &&
      portalJobsSrc.includes("retainer,"),
    "PortalJobsView must compute cross-filtered typeAll, project, and retainer counts"
  );

  assert.ok(
    portalJobsSrc.includes("`All (${visibleJobCounts.typeAll})`") &&
      portalJobsSrc.includes("`Projects (${visibleJobCounts.project})`") &&
      portalJobsSrc.includes("`Retainers (${visibleJobCounts.retainer})`"),
    "PortalJobsView must render All, Projects, and Retainers Type filter pill buttons"
  );

  assert.ok(
    portalJobsSrc.includes('if (checked && (filterType === "pipeline" || filterType === "stale_pipeline"))'),
    "PortalJobsView must keep onlyLeftToInvoice resetting filterType only for pipeline / stale_pipeline"
  );

  assert.ok(
    portalJobsSrc.includes("No jobs match your search or filter criteria.") &&
      !portalJobsSrc.includes('No ${filterType === "all" ? "" : `${filterType} `}jobs'),
    "PortalJobsView must use clean empty-state copy without raw filterType enum text"
  );
});
