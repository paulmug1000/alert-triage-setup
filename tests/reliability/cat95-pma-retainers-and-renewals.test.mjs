import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  formatRetainerMoney,
  detectRetainerCadence,
  computeRetainerBillingHealth,
  matchRetainerRenewals,
  buildRetainersCsv,
} from "../../utils/retainersHelpers.js";

const REPO_ROOT = process.cwd();
const readRel = (relPath) => fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

test("Cat95.1: matchRetainerRenewals detects in_pipeline, confirmed_renewal, ongoing, missing, and avoids multi-retainer false positives", () => {
  const fixedWithPipeline = {
    jobUuid: "job-seo-1",
    client: "Acme Ltd",
    jobName: "SEO Retainer (Aug 26-Jul 27)",
    revenue: "£2,500.00",
    projectRetainer: "Retainer",
    parentRowNum: 2,
    startDate: "1-Aug-26",
    endDate: "31-Jul-27",
    noEndDate: false,
    rows: [],
  };

  const fixedSameEndMissing = {
    jobUuid: "job-ppc-1",
    client: "Acme Ltd",
    jobName: "PPC Retainer",
    revenue: "£1,800.00",
    projectRetainer: "Retainer",
    parentRowNum: 15,
    startDate: "1-Aug-26",
    endDate: "31-Jul-27",
    noEndDate: false,
    rows: [],
  };

  const ongoingRet = {
    jobUuid: "job-ongoing-1",
    client: "Beta Co",
    jobName: "Design Retainer",
    revenue: "£1,000.00",
    projectRetainer: "Retainer",
    parentRowNum: 30,
    startDate: "1-Jan-26",
    endDate: "31-Dec-2050",
    noEndDate: true,
    rows: [],
  };

  const alreadyRenewedOrig = {
    jobUuid: "job-pr-1",
    client: "Gamma Plc",
    jobName: "PR Retainer",
    revenue: "£3,000.00",
    projectRetainer: "Retainer",
    parentRowNum: 40,
    startDate: "1-Jan-26",
    endDate: "31-Jul-27",
    noEndDate: false,
    rows: [],
  };

  const alreadyRenewedFollowOn = {
    jobUuid: "job-pr-2",
    client: "Gamma Plc",
    jobName: "PR Retainer (Renewal)",
    revenue: "£3,200.00",
    projectRetainer: "Retainer",
    parentRowNum: 55,
    startDate: "1-Aug-27",
    endDate: "31-Jul-28",
    noEndDate: false,
    rows: [],
  };

  const pipelineJobs = [
    // Exact next-day renewal for Acme SEO Retainer
    {
      rowNum: 5,
      jobUuid: "pipe-seo-2",
      client: "Acme Ltd",
      jobName: "SEO Retainer (Aug 27-Jul 28)",
      revenue: "2500",
      projectRetainer: "Retainer",
      startDate: "1-Aug-27",
      endDate: "31-Jul-28",
      likelihood: "75%",
      copiedToConf: false,
    },
    // Unrelated one-off Project starting same day for Acme must NOT match PPC Retainer
    {
      rowNum: 6,
      jobUuid: "pipe-proj-9",
      client: "Acme Ltd",
      jobName: "Website Rebuild",
      revenue: "12000",
      projectRetainer: "Project",
      startDate: "1-Aug-27",
      endDate: "30-Sep-27",
      likelihood: "50%",
      copiedToConf: false,
    },
    // Ignored because 0% lost deal
    {
      rowNum: 7,
      jobUuid: "pipe-lost-ppc",
      client: "Acme Ltd",
      jobName: "PPC Retainer Renewal",
      revenue: "1800",
      projectRetainer: "Retainer",
      startDate: "1-Aug-27",
      endDate: "31-Jul-28",
      likelihood: "0%",
      copiedToConf: false,
    },
    // Ignored because already copied to Confirmed
    {
      rowNum: 8,
      jobUuid: "pipe-copied-ppc",
      client: "Acme Ltd",
      jobName: "PPC Retainer",
      revenue: "1800",
      projectRetainer: "Retainer",
      startDate: "1-Aug-27",
      endDate: "31-Jul-28",
      likelihood: "100%",
      copiedToConf: true,
    },
  ];

  const results = matchRetainerRenewals(
    [fixedWithPipeline, fixedSameEndMissing, ongoingRet, alreadyRenewedOrig, alreadyRenewedFollowOn],
    pipelineJobs
  );

  const seoMatch = results.get("job-seo-1");
  assert.equal(seoMatch.status, "in_pipeline");
  assert.equal(seoMatch.expectedStartDate, "1-Aug-2027");
  assert.equal(seoMatch.expectedStartISO, "2027-08-01");
  assert.equal(seoMatch.matchedJob?.jobUuid, "pipe-seo-2");

  // 1-to-1 greedy matching + ignoring lost/copied/unrelated ensures PPC Retainer still reports missing!
  const ppcMatch = results.get("job-ppc-1");
  assert.equal(ppcMatch.status, "missing");
  assert.equal(ppcMatch.expectedStartDate, "1-Aug-2027");
  assert.equal(ppcMatch.matchedJob, null);

  assert.equal(results.get("job-ongoing-1").status, "ongoing");
  assert.equal(results.get("job-pr-1").status, "confirmed_renewal");
  assert.equal(results.get("job-pr-1").matchedJob?.jobUuid, "job-pr-2");
});

test("Cat95.2: Retainers domain helpers handle billing health, cadence detection, multi-currency, and CSV sanitization", () => {
  const today = new Date(2026, 6, 15); // 15-Jul-26
  const quarterlyJob = {
    isVariableRetainer: false,
    client: "Nordic GmbH",
    jobName: "=EVIL() Retainer",
    projectCode: "NORD-01",
    revenue: "4500",
    directCosts: "1200",
    vat: "Yes",
    startDate: "1-Jan-26",
    endDate: "31-Dec-26",
    rows: [
      {
        rowNum: 2,
        isParent: true,
        invoiceSlots: [
          { slotNum: 1, ref: "INV-100", amount: "4500", sentDate: "1-May-26", daysToPay: "30", status: "Sent" }, // due 31-May-26 -> overdue!
        ],
      },
      {
        rowNum: 3,
        isParent: false,
        invoiceSlots: [
          { slotNum: 1, ref: "[Placeholder]", amount: "4500", sentDate: "1-Aug-26", daysToPay: "30", status: "Placeholder" },
        ],
      },
      {
        rowNum: 4,
        isParent: false,
        invoiceSlots: [
          { slotNum: 1, ref: "[Placeholder]", amount: "4500", sentDate: "1-Jul-26", daysToPay: "30", status: "Placeholder" }, // sentDate < 15-Jul-26 -> overdue to send!
        ],
      },
    ],
  };

  const cadence = detectRetainerCadence(quarterlyJob);
  assert.equal(cadence.intervalMonths, 1);
  assert.equal(cadence.label, "Monthly");

  const quarterlyFixed = {
    isVariableRetainer: false,
    rows: [
      { rowNum: 2, invoiceSlots: [{ ref: "101", amount: "3000", sentDate: "1-Jan-26" }] },
      { rowNum: 3, invoiceSlots: [{ ref: "102", amount: "3000", sentDate: "1-Apr-26" }] },
      { rowNum: 4, invoiceSlots: [{ ref: "103", amount: "3000", sentDate: "1-Jul-26" }] },
    ],
  };
  assert.equal(detectRetainerCadence(quarterlyFixed).label, "Quarterly");

  const health = computeRetainerBillingHealth(quarterlyJob, today);
  assert.equal(health.overdueCount, 1);
  assert.equal(health.overdueToSendCount, 1);
  assert.equal(health.needsAttention, true);
  assert.equal(health.nextExpectedDate, "1-Aug-26");

  assert.equal(formatRetainerMoney(1234.5, "€", "."), "€1.234,50");
  assert.equal(formatRetainerMoney(-500, "$", ","), "-$500.00");

  const csv = buildRetainersCsv(
    [
      {
        job: quarterlyJob,
        cadence,
        statusInfo: { isCompleted: false, isEndingSoon: false, isNoEndDate: false, rawStart: "1-Jan-26", rawEnd: "31-Dec-26" },
        billing: health,
        renewal: { status: "missing", matchedJob: null },
      },
    ],
    { currencySymbol: "€", thousandsSeparator: "." }
  );
  assert.ok(csv.includes("'=EVIL() Retainer"), "CSV export must neutralize formula injection characters");
  assert.ok(csv.includes("€4.500,00"), "CSV export must respect tenant currency and separator");
});

test("Cat95.3: Unified Jobs retainer UI and backend endpoints enforce Rule 11/13 and schemaV=2 parity", () => {
  const portalJobsSrc = (
    fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") +
    "\n" +
    fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") +
    "\n" +
    fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8") +
    "\n" +
    fs.readFileSync(path.join(process.cwd(), "components/portal/jobs/RetainerLifecycleSection.jsx"), "utf8")
  );
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(portalJobsSrc), "PortalJobsView must not contain decorative emojis");
  assert.ok(portalJobsSrc.includes("RetainerChangeSendDatesModal"), "PortalJobsView must wire RetainerChangeSendDatesModal");
  assert.ok(portalJobsSrc.includes("Add renewal"), "PortalJobsView must provide one-click '+ Add renewal' action");
  assert.ok(portalJobsSrc.includes("Split retainer"), "PortalJobsView must support mid-contract fixed retainer splits");
  assert.ok(portalJobsSrc.includes('data-current-month={isCurMonthRow ? "true" : undefined}'), "PortalJobsView must expose current-month scroll anchor");
  assert.ok(portalJobsSrc.includes("usePortalApi={true}"), "PortalJobsView must mount RetainerChangeSendDatesModal with usePortalApi");

  const coreSrc = readRel("services/retainersCore.js");
  const readSrc = readRel("services/relationalJobReadService.js");
  assert.ok(coreSrc.includes("_schemaV: 2") && coreSrc.includes("pipelineJobs") && coreSrc.includes("existingClients"));
  assert.ok(readSrc.includes("_schemaV: 2") && readSrc.includes("pipelineJobs") && readSrc.includes("existingClients"));
});
