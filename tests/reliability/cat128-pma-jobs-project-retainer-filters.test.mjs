import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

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

test("Cat128.2: PMA JobsView wires Projects and Retainers filter pills, counts, filtering, and empty states", () => {
  const jobsSrc = readRel("components/JobsView.jsx");

  assert.ok(
    jobsSrc.includes("isJobRetainerRecord") &&
      jobsSrc.includes('from "../utils/portalInvoicesHelpers"'),
    "JobsView must import isJobRetainerRecord from ../utils/portalInvoicesHelpers"
  );

  assert.ok(
    jobsSrc.includes("project: scopedProject") &&
      jobsSrc.includes("retainer: scopedRetainer"),
    "JobsView must compute scopedProject and scopedRetainer counts"
  );

  assert.ok(
    jobsSrc.includes('filterType === "project"') &&
      jobsSrc.includes("list.filter((j) => !isJobRetainerRecord(j))") &&
      jobsSrc.includes('filterType === "retainer"') &&
      jobsSrc.includes("list.filter(isJobRetainerRecord)"),
    "JobsView must filter processedJobs for project and retainer using isJobRetainerRecord"
  );

  assert.ok(
    jobsSrc.includes('{ key: "project", label: "Projects", count: counts.project }') &&
      jobsSrc.includes('{ key: "retainer", label: "Retainers", count: counts.retainer }') &&
      jobsSrc.includes('whiteSpace: "nowrap"'),
    "JobsView must render Projects and Retainers filter pill buttons with nowrap styling"
  );

  assert.ok(
    jobsSrc.includes('if (checked && (filterType === "pipeline" || filterType === "stale_pipeline"))'),
    "JobsView must keep onlyLeftToInvoice resetting filterType only for pipeline / stale_pipeline"
  );

  assert.ok(
    !jobsSrc.includes('No ${filterType === "all" ? "" : `${filterType} `}jobs') &&
      !jobsSrc.includes('No ${filterType === "all" ? "" : filterType} jobs') &&
      jobsSrc.includes("emptyFilterLabel"),
    "JobsView must use emptyFilterLabel instead of raw filterType enum text in empty-state messages"
  );
});
