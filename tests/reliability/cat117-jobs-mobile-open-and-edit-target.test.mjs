import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const appRoot = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(appRoot, relPath), "utf8");
}

const { buildJobDetailModalTarget } = await import("../../utils/jobItemsHelpers.js");

test("Cat117.1: buildJobDetailModalTarget enriches raw job with active tenant client context", () => {
  const rawJob = {
    client: "Acme End Client",
    jobName: "Website Redesign",
    projectCode: "N/A",
    jobUuid: "job-uuid-123",
    rowNum: 42,
    tabName: "Confirmed",
  };
  const tenantClient = {
    clientId: "client-rascal-1",
    clientName: "Rascal Ventures",
    crmTool: "Pipedrive",
    crmDrives: "pipeOnly",
    hasAccountingIntegration: true,
    splitEnabled: true,
  };

  const target = buildJobDetailModalTarget(rawJob, tenantClient);
  assert.deepEqual(target, {
    client: "Acme End Client",
    endClientName: "Acme End Client",
    jobName: "Website Redesign",
    projectCode: "",
    jobUuid: "job-uuid-123",
    rowNum: 42,
    tabName: "Confirmed",
    clientId: "client-rascal-1",
    clientName: "Rascal Ventures",
    crmTool: "Pipedrive",
    crmDrives: "pipeOnly",
    hasAccountingIntegration: true,
    splitEnabled: true,
  });
});

test("Cat117.2: buildJobDetailModalTarget lifts grouped parentRow fields and strips placeholder codes", () => {
  for (const placeholder of ["-", "n/a", "NONE"]) {
    const groupedJob = {
      projectCode: placeholder,
      rows: [
        {
          client: "Beta Co",
          jobName: "Monthly Retainer",
          jobUuid: "job-uuid-parent",
          retainerSeriesId: "series-99",
          rowNum: 18,
          tabName: "Pipeline",
        },
      ],
    };
    const target = buildJobDetailModalTarget(
      groupedJob,
      { clientId: "c-2", clientName: "Rascal Ventures" },
      { crmTool: "HubSpot", crmDrives: "pipeAndConf", hasAccountingIntegration: false, splitEnabled: false }
    );
    assert.equal(target.client, "Beta Co");
    assert.equal(target.endClientName, "Beta Co");
    assert.equal(target.jobName, "Monthly Retainer");
    assert.equal(target.projectCode, "");
    assert.equal(target.jobUuid, "job-uuid-parent");
    assert.equal(target.retainerSeriesId, "series-99");
    assert.equal(target.rowNum, 18);
    assert.equal(target.tabName, "Pipeline");
    assert.equal(target.clientId, "c-2");
    assert.equal(target.clientName, "Rascal Ventures");
    assert.equal(target.crmTool, "HubSpot");
    assert.equal(target.crmDrives, "pipeAndConf");
    assert.equal(target.hasAccountingIntegration, false);
    assert.equal(target.splitEnabled, false);
  }
});

test("Cat117.3: buildJobDetailModalTarget preserves already-enriched targets and returns null for invalid inputs", () => {
  assert.equal(buildJobDetailModalTarget(null), null);
  assert.equal(buildJobDetailModalTarget(undefined), null);
  assert.equal(buildJobDetailModalTarget("not-an-object"), null);

  const enriched = {
    client: "End Customer",
    endClientName: "End Customer",
    jobName: "Brand Audit",
    projectCode: "RV-101",
    jobUuid: "uuid-1",
    rowNum: 7,
    tabName: "Pipeline",
    clientId: "cid-existing",
    clientName: "Existing Tenant",
  };
  const out = buildJobDetailModalTarget(enriched, {
    clientId: "cid-fallback",
    clientName: "Fallback Tenant",
  });
  assert.equal(out.clientId, "cid-existing");
  assert.equal(out.clientName, "Existing Tenant");
  assert.equal(out.tabName, "Pipeline");
  assert.equal(out.projectCode, "RV-101");
});

test("Cat117.4: JobsView embeds unified PortalJobsView handling mobile cards & variable retainer series cleanly", () => {
  const jobsViewSrc = readRel("components/JobsView.jsx");
  const portalJobsSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(
    jobsViewSrc.includes("<PortalJobsView") && jobsViewSrc.includes("embedded={true}") && jobsViewSrc.includes('surface="pma"'),
    "JobsView must embed unified PortalJobsView for PMA"
  );
  assert.ok(
    !/onClick=\{\(\)\s*=>\s*setSelectedJobForDetail\(job\)\}/.test(jobsViewSrc),
    "JobsView must never pass a raw job object directly to setSelectedJobForDetail"
  );
  assert.ok(
    portalJobsSrc.includes("portal-mobile-card-list") &&
      portalJobsSrc.includes("if (job?.isVariableRetainerSeries)") &&
      portalJobsSrc.includes("handleOpenEditJob(job, e)"),
    "Unified PortalJobsView must render mobile card list and route both variable retainer series and standard jobs through handleOpenEditJob"
  );
});

test("Cat117.5: JobsViewModals defensively enriches JobDetailModal target and JobDetailModal gates spreadsheet errors behind isSysAdmin", () => {
  const modalsSrc = readRel("components/JobsViewModals.jsx");
  assert.ok(
    modalsSrc.includes("const resolvedJobDetailTarget = useMemo("),
    "JobsViewModals must memoize resolvedJobDetailTarget unconditionally"
  );
  assert.ok(
    modalsSrc.includes("buildJobDetailModalTarget(selectedJobForDetail, jobsClient)"),
    "JobsViewModals must fall back to buildJobDetailModalTarget(selectedJobForDetail, jobsClient)"
  );
  assert.ok(
    modalsSrc.includes("isOpen={Boolean(resolvedJobDetailTarget)}") &&
      modalsSrc.includes("target={resolvedJobDetailTarget}"),
    "JobsViewModals must pass resolvedJobDetailTarget to JobDetailModal"
  );

  const modalSrc = readRel("components/JobDetailModal.jsx");
  assert.ok(
    /isSysAdmin\s*\?\s*`Client spreadsheet not found for "\$\{name\}"/.test(modalSrc),
    "JobDetailModal must gate the 'Client spreadsheet not found' message behind isSysAdmin (Rule 13)"
  );
  assert.ok(
    !/isAdmin\s*\?\s*`Client spreadsheet not found for/.test(modalSrc),
    "JobDetailModal must not expose spreadsheet-not-found copy via broadened isAdmin"
  );
});
