import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  scoreOptionAJobCandidate,
  findTopOptionAJobMatch,
  getPotentialMatchBadgeThreshold,
  computeJobInvoiceRemainingInfo,
  computeJobDirectCostRemainingInfo,
  scoreMonthlyContractorMatch,
  findTopMonthlyContractorMatch,
} from "../../utils/invoiceJobMatchScoring.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("Cat239.1: BTB INV-0111 matches Kirsty 121 Coaching cleanly and excludes Ben coaching / £0-remaining jobs", () => {
  const inv0111 = {
    id: "unassigned:ae41c51a-6291-4f42-b950-7d76e0876a28",
    invoiceNo: "0111",
    displayRef: "0111",
    client: "Transform UK",
    reference: "Kirsty Noon Coaching (Final Invoice)",
    lineSummary: "Kirsty Noon Coaching (Final invoice for 10 session package)",
    displayDescription: "Kirsty Noon Coaching (Final Invoice)",
    secondaryDescription: "Kirsty Noon Coaching (Final invoice for 10 session package)",
    accountingJobHint: "",
    netAmount: 2916.66,
    sendDate: "2027-01-29",
    status: "Draft",
    lineItems: [
      {
        description: "Kirsty Noon Coaching (Final invoice for 10 session package)",
        amount: 2916.66,
        amountGbp: 2916.66,
      },
    ],
  };

  const jobsById = {
    "confirmed-180": {
      id: "confirmed-180",
      type: "Confirmed",
      rowNumber: 180,
      client: "Transform UK",
      jobName: "Ben coaching",
      projectCode: "0d321482-13bc-49d3-b9e4-24c7003fdbd3",
      revenue: "£3,500.00",
      startDate: "2027-01-15",
      endDate: "2027-05-01",
      invoices: [
        { ref: "INV-0102", amount: "£1,750.00", status: "Sent", sendDate: "2026-12-24" },
        { ref: "PLACE-INV-Dec-26-4867", amount: "£1,750.00", status: "", sendDate: "2027-05-01" },
      ],
    },
    "confirmed-182": {
      id: "confirmed-182",
      type: "Confirmed",
      rowNumber: 182,
      client: "Transform UK",
      jobName: "Claire Robinson coaching",
      projectCode: "d083219d-0931-4234-bff6-c8ce01c33a17",
      revenue: "£5,833.33",
      startDate: "2027-01-15",
      endDate: "2027-05-01",
      invoices: [
        { ref: "INV-0103", amount: "£2,916.67", status: "Sent", sendDate: "2026-12-24" },
        { ref: "PLACE-INV-Dec-26-1075", amount: "£2,916.66", status: "", sendDate: "2027-05-01" },
      ],
    },
    "confirmed-152": {
      id: "confirmed-152",
      type: "Confirmed",
      rowNumber: 152,
      client: "Transform UK",
      jobName: "Leadership/Op model with top team (Jan)",
      projectCode: "58cdcfba-7f86-4cb4-bde9-fe074a4f967b",
      revenue: "£30,000.00",
      startDate: "2027-01-01",
      endDate: "2027-03-01",
      invoices: [
        { ref: "INV-0083", amount: "£15,000.00", status: "Paid", sendDate: "2026-08-13" },
        { ref: "PLACE-INV-Sep-26-4525", amount: "£15,000.00", status: "", sendDate: "2027-02-28" },
      ],
    },
    "confirmed-179": {
      id: "confirmed-179",
      type: "Confirmed",
      rowNumber: 179,
      client: "Transform UK",
      jobName: "Jane Barrett Coaching (Q4 2026 - Q1 2027)",
      projectCode: "c9d2cc44-2664-4048-b04e-8176cb9eb9c9",
      revenue: "£3,500.00",
      startDate: "2026-12-05",
      endDate: "2027-03-01",
      invoices: [
        { ref: "INV-0104", amount: "£1,750.00", status: "Sent", sendDate: "2026-12-18" },
        { ref: "PLACE-INV-Dec-26-1628", amount: "£1,750.00", status: "", sendDate: "2027-03-01" },
      ],
    },
    "confirmed-104": {
      id: "confirmed-104",
      type: "Confirmed",
      rowNumber: 104,
      client: "Transform UK",
      jobName: "Kirsty 121 Coaching",
      projectCode: "6f9d0050-2e28-4f81-932b-440598a639f8",
      revenue: "£5,833.00",
      startDate: "2026-06-01",
      endDate: "2026-12-30",
      invoices: [
        { ref: "INV-0069", amount: "£1,750.00", status: "Paid", sendDate: "2026-06-01" },
        { ref: "INV-0077", amount: "£1,166.67", status: "Paid", sendDate: "2026-07-11" },
        { ref: "PLACE-INV-Dec-26-8650", amount: "£2,916.33", status: "", sendDate: "2026-12-30" },
      ],
    },
    "confirmed-114": {
      id: "confirmed-114",
      type: "Confirmed",
      rowNumber: 114,
      client: "Transform UK",
      jobName: "Ben 121 Coaching",
      projectCode: "435219f3-b07c-47ae-9a0a-6a9bd8e95f4b",
      revenue: "£5,833.34",
      startDate: "2026-06-01",
      endDate: "2026-11-20",
      invoices: [
        { ref: "INV-0076", amount: "£2,916.67", status: "Paid", sendDate: "2026-07-11" },
        { ref: "INV-0101", amount: "£2,916.67", status: "Sent", sendDate: "2026-12-18" },
      ],
    },
  };

  const kirstyScore = scoreOptionAJobCandidate("invoice", inv0111, jobsById["confirmed-104"]);
  const claireScore = scoreOptionAJobCandidate("invoice", inv0111, jobsById["confirmed-182"]);
  const leadershipScore = scoreOptionAJobCandidate("invoice", inv0111, jobsById["confirmed-152"]);
  const benScore = scoreOptionAJobCandidate("invoice", inv0111, jobsById["confirmed-180"]);
  const janeScore = scoreOptionAJobCandidate("invoice", inv0111, jobsById["confirmed-179"]);

  assert.ok(kirstyScore >= 90, `Expected Kirsty score >= 90, got ${kirstyScore}`);
  assert.ok(benScore < 60, `Expected Ben score < 60, got ${benScore}`);
  assert.ok(claireScore < kirstyScore, `Expected Claire (${claireScore}) < Kirsty (${kirstyScore})`);
  assert.ok(leadershipScore < kirstyScore, `Expected Leadership (${leadershipScore}) < Kirsty (${kirstyScore})`);
  assert.ok(janeScore < kirstyScore, `Expected Jane (${janeScore}) < Kirsty (${kirstyScore})`);

  const top = findTopOptionAJobMatch("invoice", inv0111, jobsById);
  assert.equal(top?.job?.jobName, "Kirsty 121 Coaching");
  assert.equal(top?.score, kirstyScore);

  const threshold = getPotentialMatchBadgeThreshold(top.score);
  const badged = Object.values(jobsById)
    .filter((j) => scoreOptionAJobCandidate("invoice", inv0111, j) >= threshold)
    .map((j) => j.jobName);
  assert.deepEqual(badged, ["Kirsty 121 Coaching"]);
});

test("Cat239.2: Single open-job client fallback and £0-remaining exclusion", () => {
  const genericInv = {
    client: "Acme Ltd",
    reference: "Deposit",
    netAmount: 1000,
    sendDate: "2026-10-10",
  };

  const fullyInvoicedJob = {
    id: "j-closed",
    type: "Confirmed",
    rowNumber: 1,
    client: "Acme Ltd",
    jobName: "Old campaign",
    revenue: "£1,000.00",
    startDate: "2026-01-01",
    endDate: "2026-03-01",
    invoices: [{ ref: "INV-001", amount: "£1,000.00", status: "Paid", sendDate: "2026-02-01" }],
  };
  const openJob = {
    id: "j-open",
    type: "Confirmed",
    rowNumber: 2,
    client: "Acme Ltd",
    jobName: "Autumn launch",
    revenue: "£5,000.00",
    startDate: "2026-10-01",
    endDate: "2026-12-31",
    invoices: [],
  };

  assert.equal(computeJobInvoiceRemainingInfo(fullyInvoicedJob).hasRemaining, false);
  const topOnlyClosed = findTopOptionAJobMatch("invoice", genericInv, { "j-closed": fullyInvoicedJob });
  assert.equal(topOnlyClosed, null, "£0-remaining job must not be returned for positive invoice");

  const topWithOpen = findTopOptionAJobMatch("invoice", genericInv, {
    "j-closed": fullyInvoicedJob,
    "j-open": openJob,
  });
  assert.equal(topWithOpen?.job?.id, "j-open");
  assert.ok(topWithOpen.score >= 60, `Expected generic single open job >= 60, got ${topWithOpen.score}`);
});

test("Cat239.3: Fixed retainer with multiple paid periods keeps hasRemaining=true and matches open period", () => {
  const fixedRetainer = {
    id: "ret-1",
    type: "Confirmed",
    rowNumber: 10,
    client: "Northstar",
    jobName: "Monthly advisory",
    projectRetainer: "Retainer",
    isRetainer: true,
    revenue: "£2,000.00",
    startDate: "2026-04-01",
    endDate: "Ongoing",
    noEndDate: true,
    invoices: [
      { ref: "INV-1", amount: "£2,000.00", status: "Paid", sendDate: "2026-04-05" },
      { ref: "INV-2", amount: "£2,000.00", status: "Paid", sendDate: "2026-05-05" },
      { ref: "INV-3", amount: "£2,000.00", status: "Paid", sendDate: "2026-06-05" },
      { ref: "INV-4", amount: "£2,000.00", status: "Paid", sendDate: "2026-07-05" },
      { ref: "INV-5", amount: "£2,000.00", status: "Paid", sendDate: "2026-08-05" },
      { ref: "PLACE-INV-Sep-26-0001", amount: "£2,000.00", status: "", sendDate: "2026-09-05" },
    ],
  };

  const remInfo = computeJobInvoiceRemainingInfo(fixedRetainer);
  assert.equal(remInfo.isFixedRetainer, true);
  assert.equal(remInfo.hasRemaining, true);
  assert.equal(remInfo.remaining, 2000);

  const inv = {
    client: "Northstar",
    reference: "Sep advisory",
    netAmount: 2000,
    sendDate: "2026-09-04",
  };
  const top = findTopOptionAJobMatch("invoice", inv, { "ret-1": fixedRetainer });
  assert.equal(top?.job?.id, "ret-1");
  assert.ok(top.score >= 78, `Expected fixed retainer match >= 78, got ${top.score}`);
});

test("Cat239.4: Variable retainer month match decisively outscores adjacent months", () => {
  const inv = {
    client: "Orbit",
    reference: "Retainer services",
    netAmount: 3000,
    sendDate: "2026-10-12",
  };
  const sep = {
    id: "var-sep",
    type: "Confirmed",
    rowNumber: 20,
    client: "Orbit",
    jobName: "SEO - Sep 2026",
    isVariableRetainer: true,
    revenue: "£3,000.00",
    startDate: "2026-09-01",
    endDate: "2026-09-30",
    invoices: [],
  };
  const oct = {
    id: "var-oct",
    type: "Confirmed",
    rowNumber: 21,
    client: "Orbit",
    jobName: "SEO - Oct 2026",
    isVariableRetainer: true,
    revenue: "£3,000.00",
    startDate: "2026-10-01",
    endDate: "2026-10-31",
    invoices: [],
  };

  const sepScore = scoreOptionAJobCandidate("invoice", inv, sep);
  const octScore = scoreOptionAJobCandidate("invoice", inv, oct);
  assert.ok(octScore > sepScore, `Expected Oct (${octScore}) > Sep (${sepScore})`);
  assert.equal(findTopOptionAJobMatch("invoice", inv, { "var-sep": sep, "var-oct": oct })?.job?.id, "var-oct");
});

test("Cat239.5: Credit note allocated match returns 100 and unallocated negative matches real invoiced job", () => {
  const targetJob = {
    id: "cn-job",
    type: "Confirmed",
    rowNumber: 30,
    client: "Helios",
    jobName: "Brand refresh",
    revenue: "£5,000.00",
    startDate: "2026-05-01",
    endDate: "2026-06-30",
    invoices: [{ ref: "INV-0070", amount: "£2,950.00", status: "Paid", sendDate: "2026-05-10" }],
  };
  const otherJob = {
    id: "cn-other",
    type: "Confirmed",
    rowNumber: 31,
    client: "Helios",
    jobName: "No invoices yet",
    revenue: "£5,000.00",
    startDate: "2026-06-01",
    endDate: "2026-07-31",
    invoices: [],
  };

  const allocCn = {
    client: "Helios",
    netAmount: -500,
    allocatedInvoiceNumbers: ["INV-0070"],
  };
  assert.equal(scoreOptionAJobCandidate("invoice", allocCn, targetJob), 100);

  const unallocCn = {
    client: "Helios",
    netAmount: -2950,
    sendDate: "2026-05-25",
  };
  const top = findTopOptionAJobMatch("invoice", unallocCn, { "cn-other": otherJob, "cn-job": targetJob });
  assert.equal(top?.job?.id, "cn-job");
  assert.ok(top.score > scoreOptionAJobCandidate("invoice", unallocCn, otherJob));
});

test("Cat239.6: Foreign currency 10% tolerance, recharged fee-only match, project code boundary, and direct costs", () => {
  const fxJob = {
    id: "fx-1",
    type: "Confirmed",
    rowNumber: 40,
    client: "EuroCorp",
    jobName: "Strategy deck",
    revenue: "£1,000.00",
    startDate: "2026-09-01",
    endDate: "2026-10-31",
    invoices: [{ ref: "PLACE-INV-Oct-26-0001", amount: "£1,000.00", status: "", sendDate: "2026-10-01" }],
  };
  const fxInv = {
    client: "EuroCorp",
    isForeignCurrency: true,
    netAmount: 1080,
    sendDate: "2026-10-05",
  };
  assert.ok(scoreOptionAJobCandidate("invoice", fxInv, fxJob) >= 78);

  const rechInv = {
    client: "EuroCorp",
    netAmount: 1250,
    rechargedAmount: 250,
    sendDate: "2026-10-05",
  };
  assert.ok(scoreOptionAJobCandidate("invoice", rechInv, fxJob) >= 78);

  const codeJob = {
    id: "code-1",
    type: "Confirmed",
    rowNumber: 41,
    client: "Delta",
    jobName: "CRM Build",
    projectCode: "CRM-256",
    revenue: "£10,000.00",
    startDate: "2026-09-01",
    endDate: "2026-12-31",
    invoices: [],
    directExpenses: [{ appId: "PLACE-EXP-Oct-26-1", desc: "Placeholder", amount: "£500.00", status: "" }],
  };
  const codeInv = {
    client: "Delta",
    reference: "Milestone 1 CRM-256",
    netAmount: 2500,
    sendDate: "2026-09-15",
  };
  assert.ok(scoreOptionAJobCandidate("invoice", codeInv, codeJob) >= 82);

  const dcItem = {
    supplier: "Freelancer Co",
    displayDescription: "CRM-256 build support",
    netAmount: 500,
  };
  assert.ok(scoreOptionAJobCandidate("directCost", dcItem, codeJob) >= 70);
});

test("Cat239.7: UI wiring and browser-safety source contracts", () => {
  const scorerSrc = readRel("utils/invoiceJobMatchScoring.js");
  assert.equal(/^\s*(?:import|export)\b[^;\n]*invoiceMatchingHelpers/m.test(scorerSrc), false, "invoiceJobMatchScoring must not import server-only invoiceMatchingHelpers");
  assert.equal(/^\s*(?:import|export)\b[^;\n]*services\/native/m.test(scorerSrc), false, "invoiceJobMatchScoring must not import server-only native services");

  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  assert.ok(
    unassignedSrc.includes('data-testid="unassigned-selected-description"'),
    "UnassignedItemsModal must render selected item description inside the light blue context bar"
  );
  assert.ok(
    unassignedSrc.includes("findTopOptionAJobMatch(itemType, it, jobsById, { thousandsSeparator })"),
    "UnassignedItemsModal must pass thousandsSeparator to findTopOptionAJobMatch"
  );
  assert.ok(
    unassignedSrc.includes("displayDescription") &&
      unassignedSrc.includes("secondaryDescription") &&
      unassignedSrc.includes("lineSummary"),
    "UnassignedItemsModal context bar must pull displayDescription, secondaryDescription, and lineSummary"
  );
  assert.equal(/backdropFilter/.test(unassignedSrc), false, "UnassignedItemsModal must not use backdropFilter");
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(unassignedSrc), false, "UnassignedItemsModal must not contain decorative emojis");

  const optASrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  assert.ok(
    optASrc.includes("../../utils/invoiceJobMatchScoring") &&
      optASrc.includes("getPotentialMatchBadgeThreshold") &&
      optASrc.includes("export { scoreOptionAJobCandidate, findTopOptionAJobMatch }"),
    "OptionAJobAssignModal must import/re-export shared matcher and use getPotentialMatchBadgeThreshold"
  );

  const detailSrc = readRel("components/portal/PortalInvoiceDetailModal.jsx");
  assert.ok(
    detailSrc.includes("../../utils/invoiceJobMatchScoring") &&
      detailSrc.includes("scoreOptionAJobCandidate(") &&
      detailSrc.includes("getPotentialMatchBadgeThreshold("),
    "PortalInvoiceDetailModal must use shared scoreOptionAJobCandidate and getPotentialMatchBadgeThreshold"
  );

  const traySrc = readRel("components/inbox/UnassignedInboxTray.jsx");
  assert.ok(
    traySrc.includes("{ thousandsSeparator }"),
    "UnassignedInboxTray must pass thousandsSeparator to findTopOptionAJobMatch"
  );
});

test("Cat239.8: Direct-cost manual placeholder match, £0-remaining exclusion, and fixed retainer protection", () => {
  const dcBill = {
    supplier: "Pixel Print Ltd",
    displayDescription: "Event flyers",
    netAmount: 1200,
    recDate: "2026-10-12",
  };

  const phMatchJob = {
    id: "dc-ph",
    type: "Confirmed",
    rowNumber: 1,
    client: "Nova",
    jobName: "Autumn summit",
    directCosts: "£2,000.00",
    startDate: "2026-09-01",
    endDate: "2026-11-30",
    directExpenses: [
      { appId: "", desc: "Pixel Print", amount: "£1,200.00", status: "", recDate: "2026-10-15" },
    ],
  };
  const openOtherJob = {
    id: "dc-other",
    type: "Confirmed",
    rowNumber: 2,
    client: "Nova",
    jobName: "Autumn summit collateral",
    directCosts: "£2,000.00",
    startDate: "2026-09-01",
    endDate: "2026-11-30",
    directExpenses: [],
  };
  const zeroRemJob = {
    id: "dc-zero",
    type: "Confirmed",
    rowNumber: 3,
    client: "Nova",
    jobName: "Pixel Print Ltd archive",
    directCosts: "£1,000.00",
    startDate: "2026-01-01",
    endDate: "2026-03-01",
    directExpenses: [
      { appId: "EXP-1", desc: "Pixel Print Ltd", amount: "£1,000.00", status: "Paid", recDate: "2026-02-01" },
    ],
  };

  assert.equal(computeJobDirectCostRemainingInfo(zeroRemJob).hasRemaining, false);
  const topOnlyZero = findTopOptionAJobMatch("directCost", dcBill, { "dc-zero": zeroRemJob });
  assert.equal(topOnlyZero, null, "£0-remaining direct-cost job must be excluded for positive bill");

  const topPh = findTopOptionAJobMatch("directCost", dcBill, {
    "dc-zero": zeroRemJob,
    "dc-other": openOtherJob,
    "dc-ph": phMatchJob,
  });
  assert.equal(topPh?.job?.id, "dc-ph");
  assert.ok(topPh.score >= 80, `Expected placeholder match score >= 80, got ${topPh.score}`);
  assert.ok(
    scoreOptionAJobCandidate("directCost", dcBill, phMatchJob) >
      scoreOptionAJobCandidate("directCost", dcBill, openOtherJob)
  );

  const fixedRet = {
    id: "dc-ret",
    type: "Confirmed",
    rowNumber: 4,
    client: "Orbital",
    jobName: "Retainer ops",
    projectRetainer: "Retainer",
    isRetainer: true,
    directCosts: "£1,000.00",
    startDate: "2026-01-01",
    endDate: "Ongoing",
    noEndDate: true,
    directExpenses: [
      { appId: "E-1", desc: "Contractor A", amount: "£1,000.00", status: "Paid", recDate: "2026-01-15" },
      { appId: "E-2", desc: "Contractor A", amount: "£1,000.00", status: "Paid", recDate: "2026-02-15" },
      { appId: "PLACE-EXP-Oct-26-1", desc: "Placeholder", amount: "£1,000.00", status: "", recDate: "2026-10-15" },
    ],
  };
  const retInfo = computeJobDirectCostRemainingInfo(fixedRet);
  assert.equal(retInfo.isFixedRetainer, true);
  assert.equal(retInfo.hasRemaining, true);
});

test("Cat239.9: Direct-cost normalised/bracketed client, token overlap, date proximity, and supplier credit notes", () => {
  const dcBill = {
    supplier: "Motion Lab Ltd",
    displayDescription: "Summer Shoot edit (Acme)",
    netAmount: 800,
    recDate: "2026-07-10",
  };
  const acmeShootJob = {
    id: "j-shoot",
    type: "Confirmed",
    rowNumber: 1,
    client: "Acme Limited",
    jobName: "Summer Video Shoot",
    directCosts: "£1,500.00",
    startDate: "2026-07-01",
    endDate: "2026-08-31",
    directExpenses: [
      { appId: "PLACE-EXP-Jul-26-1", desc: "Placeholder", amount: "£800.00", status: "", recDate: "2026-07-15" },
    ],
  };
  const acmeOtherJob = {
    id: "j-other",
    type: "Confirmed",
    rowNumber: 2,
    client: "Acme Limited",
    jobName: "Annual Audit Report",
    directCosts: "£1,500.00",
    startDate: "2026-01-01",
    endDate: "2026-02-28",
    directExpenses: [],
  };

  const shootScore = scoreOptionAJobCandidate("directCost", dcBill, acmeShootJob);
  const otherScore = scoreOptionAJobCandidate("directCost", dcBill, acmeOtherJob);
  assert.ok(shootScore >= 85, `Expected Acme shoot >= 85, got ${shootScore}`);
  assert.ok(shootScore > otherScore + 20, `Expected shoot (${shootScore}) well above other (${otherScore})`);
  assert.equal(
    findTopOptionAJobMatch("directCost", dcBill, { "j-other": acmeOtherJob, "j-shoot": acmeShootJob })?.job?.id,
    "j-shoot"
  );

  // Negative supplier credit note matches job with real committed direct costs
  const committedJob = {
    id: "j-cn-dc",
    type: "Confirmed",
    rowNumber: 3,
    client: "Acme Limited",
    jobName: "Summer Video Shoot",
    directCosts: "£2,000.00",
    startDate: "2026-07-01",
    endDate: "2026-08-31",
    directExpenses: [
      { appId: "BILL-99", desc: "Motion Lab Ltd", amount: "£500.00", status: "Paid", recDate: "2026-07-05" },
    ],
  };
  const emptyJob = {
    id: "j-empty-dc",
    type: "Confirmed",
    rowNumber: 4,
    client: "Acme Limited",
    jobName: "No costs yet",
    directCosts: "£2,000.00",
    startDate: "2026-07-01",
    endDate: "2026-08-31",
    directExpenses: [],
  };
  const dcCredit = {
    supplier: "Motion Lab Ltd",
    displayDescription: "Credit for Acme shoot",
    netAmount: -500,
    recDate: "2026-07-20",
  };
  assert.equal(
    findTopOptionAJobMatch("directCost", dcCredit, { "j-empty-dc": emptyJob, "j-cn-dc": committedJob })?.job?.id,
    "j-cn-dc"
  );
});

test("Cat239.10: Shared monthly contractor matcher handles noise suffixes, apostrophes, descriptions, and skips headers", () => {
  assert.equal(scoreMonthlyContractorMatch("Acme Design", "Acme Design"), 100);
  assert.equal(scoreMonthlyContractorMatch("Acme Design", "Acme Design Ltd"), 85);
  assert.equal(scoreMonthlyContractorMatch("Omega Idle", "Zeta Consulting Ltd"), 0);
  assert.equal(scoreMonthlyContractorMatch("O'Connor Design", "OConnor Design"), 85);
  assert.ok(scoreMonthlyContractorMatch("Jane Smith Ltd", "Jane Smith Consulting") >= 75);

  const descFallback = scoreMonthlyContractorMatch("Jane Smith", "Payroll Clearing", "Invoice from Jane Smith Consulting");
  assert.ok(descFallback >= 75 && descFallback <= 78, `Expected description fallback in [75, 78], got ${descFallback}`);

  const contractors = [
    { outgoingItemUuid: "hdr-1", name: "Jane Smith", rowType: "header", isCategoryHeader: true },
    { outgoingItemUuid: "c-real", name: "Jane Smith Ltd" },
    { outgoingItemUuid: "c-other", name: "Other Contractor" },
  ];
  const top = findTopMonthlyContractorMatch(contractors, "Jane Smith Consulting");
  assert.equal(top?.contractor?.outgoingItemUuid, "c-real");
});

test("Cat239.11: All five expense/contractor UI components wire onto shared matchers", () => {
  const gridSrc = readRel("components/inbox/MonthlyContractorCostsGrid.jsx");
  assert.ok(
    gridSrc.includes("../../utils/invoiceJobMatchScoring") &&
      gridSrc.includes("export { scoreMonthlyContractorMatch }") &&
      gridSrc.includes("descriptionHint"),
    "MonthlyContractorCostsGrid must re-export shared scoreMonthlyContractorMatch and support descriptionHint"
  );

  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  assert.ok(
    unassignedSrc.includes("findTopMonthlyContractorMatch") &&
      unassignedSrc.includes("../../utils/invoiceJobMatchScoring") &&
      unassignedSrc.includes("descriptionHint={"),
    "UnassignedItemsModal must use shared monthly contractor matchers and pass descriptionHint"
  );

  const traySrc = readRel("components/inbox/UnassignedInboxTray.jsx");
  assert.ok(
    traySrc.includes("../../utils/invoiceJobMatchScoring") &&
      traySrc.includes("findTopMonthlyContractorMatch(") &&
      !traySrc.includes("function findFuzzyMatchingContractor("),
    "UnassignedInboxTray must use shared findTopMonthlyContractorMatch"
  );

  const dcModalSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");
  assert.ok(
    dcModalSrc.includes("../../utils/invoiceJobMatchScoring") &&
      dcModalSrc.includes("scoreOptionAJobCandidate(") &&
      dcModalSrc.includes("getPotentialMatchBadgeThreshold(") &&
      dcModalSrc.includes("findTopMonthlyContractorMatch(") &&
      !dcModalSrc.includes("function computeSimpleDirectCostJobMatchScore(") &&
      !dcModalSrc.includes("function findFuzzyMatchingContractor("),
    "PortalDirectCostDetailModal must replace local matchers with shared scorers"
  );

  const pickerSrc = readRel("components/OutgoingsContractorPickerModal.jsx");
  assert.ok(
    pickerSrc.includes("../utils/invoiceJobMatchScoring") &&
      pickerSrc.includes("scoreMonthlyContractorMatch(") &&
      pickerSrc.includes("Likely match"),
    "OutgoingsContractorPickerModal must use shared scoreMonthlyContractorMatch and preserve Likely match copy"
  );
});
