import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  NO_CLIENT_NAME_LABEL,
  isNoClientNamePlaceholder,
  formatClientNameDisplay,
  normalizeEditableClientName,
  normalizeJobClientFieldsForSave,
} from "../../utils/noClientNameHelpers.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../../utils/pulseNotesKeys.js";
import { DeepDiveEngine } from "../../services/deepDiveHelper.js";
import { normalizeComparisonMetric } from "../../services/figureComparisonHelper.js";
import { applyWhatIfSandboxToWeekly } from "../../utils/cashWhatIfSandboxHelper.js";

test("Cat286.1: noClientNameHelpers canonical label, placeholder detection, and normalization", () => {
  assert.equal(NO_CLIENT_NAME_LABEL, "(No client name)");

  for (const blank of [null, undefined, "", "   ", "(No client)", "(no client name)", " (NO CLIENT NAME) "]) {
    assert.equal(isNoClientNamePlaceholder(blank), true, `Expected placeholder for ${JSON.stringify(blank)}`);
    assert.equal(formatClientNameDisplay(blank), "(No client name)");
    assert.equal(normalizeEditableClientName(blank), "");
  }

  // Real client names — including literally "General" — must never be treated as placeholders
  for (const real of ["General", "General Electric", "Acme Ltd", "  Gong cha Ltd  "]) {
    assert.equal(isNoClientNamePlaceholder(real), false, `Expected real client for ${JSON.stringify(real)}`);
    assert.equal(formatClientNameDisplay(real), real.trim());
    assert.equal(normalizeEditableClientName(real), real.trim());
  }

  // Save-boundary helper strips placeholders while preserving real names and unrelated fields
  assert.deepEqual(
    normalizeJobClientFieldsForSave({ client: "(No client name)", originalClient: "(No client)", jobName: "PE" }),
    { client: "", originalClient: "", jobName: "PE" }
  );
  assert.deepEqual(
    normalizeJobClientFieldsForSave({ client: "  General  ", originalClient: "Acme Ltd", jobName: "PE" }),
    { client: "General", originalClient: "Acme Ltd", jobName: "PE" }
  );
});

test("Cat286.2: buildJobNoteKey stays identical for blank vs (No client name), while buildJobNoteLabel shows canonical label", () => {
  const keyBlank = buildJobNoteKey({ client: "", jobName: "PE Asset assessments - Dovetail", rowNumber: 114 });
  const keyPlaceholder = buildJobNoteKey({ client: "(No client name)", jobName: "PE Asset assessments - Dovetail", rowNumber: 114 });
  const keyLegacyPlaceholder = buildJobNoteKey({ client: "(No client)", jobName: "PE Asset assessments - Dovetail", rowNumber: 114 });

  assert.equal(keyPlaceholder, keyBlank);
  assert.equal(keyLegacyPlaceholder, keyBlank);
  assert.equal(keyBlank, "job:general::pe asset assessments - dovetail");

  assert.equal(buildJobNoteLabel({ client: "", jobName: "PE Asset assessments - Dovetail" }), "(No client name) · PE Asset assessments - Dovetail");
  assert.equal(buildJobNoteLabel({ client: "(No client name)", jobName: "PE Asset assessments - Dovetail" }), "(No client name) · PE Asset assessments - Dovetail");
  assert.equal(buildJobNoteLabel({ client: "", jobName: "" }), "(No client name)");
  assert.equal(buildJobNoteLabel({ client: "Acme Ltd", jobName: "Audit" }), "Acme Ltd · Audit");
});

test("Cat286.3: DeepDiveEngine and figureComparisonHelper emit (No client name) for blank-client jobs", () => {
  const allJobs = [
    {
      id: "pipeline-114",
      jobUuid: "job-114",
      type: "Pipeline",
      client: "",
      jobName: "PE Asset assessments - Dovetail",
      projectRetainer: "Project",
      revenue: "15000",
      revNum: 15000,
      directCosts: "0",
      dcNum: 0,
      startDate: "2027-01-01",
      endDate: "2027-04-30",
      eqStartDate: "2027-01-01",
      erEndDate: "2027-04-30",
      likelihood: "30%",
      likelihoodNum: 0.3,
    },
  ];

  const monthJobs = DeepDiveEngine.getJobsForMonth(allJobs, new Date(2027, 0, 1), "pipeline", false);
  assert.equal(monthJobs.length, 1);
  assert.equal(monthJobs[0].client, "(No client name)");
  assert.equal(monthJobs[0].jobTarget.customerName, "");

  // figureComparisonHelper must preserve "(No client name)" on blank-client job items
  const subMetric = normalizeComparisonMetric("PE Asset assessments - Dovetail", {
    isExpandedSub: true,
    parentMetricKey: "pipeline_revenue",
    subClient: "(No client name)",
  });
  assert.equal(subMetric.metricLabel, "(No client name) — PE Asset assessments - Dovetail");

  // Non-job items without a client (e.g. salaries / overheads) remain blank (no "(No client name)" prefix)
  const salaryMetric = normalizeComparisonMetric("Alice Smith", {
    isExpandedSub: true,
    parentMetricKey: "salaries",
    subClient: "",
    subStaffKind: "employee",
  });
  assert.equal(salaryMetric.metricLabel, "Alice Smith (employee)");
});

test("Cat286.4: cashWhatIfSandboxHelper emits (No client name) instead of Customer for blank-client invoices", () => {
  const weeklyData = {
    startBalance: 10000,
    weeks: [
      {
        startYmd: "2027-01-04",
        endYmd: "2027-01-10",
        label: "4 Jan",
        inflows: 0,
        outflows: 0,
        net: 0,
        openingBalance: 10000,
        closingBalance: 10000,
        items: [],
      },
      {
        startYmd: "2027-01-11",
        endYmd: "2027-01-17",
        label: "11 Jan",
        inflows: 0,
        outflows: 0,
        net: 0,
        openingBalance: 10000,
        closingBalance: 10000,
        items: [],
      },
    ],
  };

  const out = applyWhatIfSandboxToWeekly({
    weeklyData,
    invoiceShiftsById: { inv_blank_1: 7 },
    candidateInvoices: [
      {
        id: "inv_blank_1",
        customerName: "",
        jobName: "PE Asset assessments - Dovetail",
        invoiceRef: "INV-1",
        expectedDateYmd: "2027-01-05",
        grossAmount: 1000,
        confirmedGrossAmount: 1000,
        weightedGrossAmount: 1000,
        highProbGrossAmount: 1000,
        isPipeline: false,
      },
    ],
  });
  const shiftedInv = out.weeks[1]?.items?.find((it) => it.id === "inv_blank_1");
  assert.ok(shiftedInv, "Expected shifted invoice item in week 2");
  assert.equal(shiftedInv.customerName, "(No client name)");
  assert.equal(shiftedInv.label, "(No client name) — PE Asset assessments - Dovetail");
});

test("Cat286.5: Static sweep confirms zero leftover \"General\" or \"(No client)\" client fallbacks", () => {
  const rootDir = path.resolve(process.cwd());
  const scanDirs = ["pages", "components", "services", "utils", "config", "lib"];
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(js|jsx|mjs|ts|tsx)$/.test(ent.name)) files.push(full);
    }
  };
  for (const d of scanDirs) walk(path.join(rootDir, d));

  const badGeneral = [];
  const badLegacyPlaceholder = [];
  const badUiUnknownClient = [];

  for (const full of files) {
    const rel = path.relative(rootDir, full).replace(/\\/g, "/");
    const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (rel !== "utils/noClientNameHelpers.js" && /["'`]General["'`]/.test(line)) {
        badGeneral.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
      if (rel !== "utils/noClientNameHelpers.js" && /\(No client\)/i.test(line)) {
        badLegacyPlaceholder.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
      if ((rel.startsWith("components/") || rel.startsWith("pages/")) && /Unknown client|Unknown customer/i.test(line)) {
        badUiUnknownClient.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
  }

  assert.deepEqual(badGeneral, [], `Found leftover "General" literals:\n${badGeneral.join("\n")}`);
  assert.deepEqual(badLegacyPlaceholder, [], `Found leftover "(No client)" placeholders:\n${badLegacyPlaceholder.join("\n")}`);
  assert.deepEqual(badUiUnknownClient, [], `Found leftover "Unknown client/customer" in UI:\n${badUiUnknownClient.join("\n")}`);
});
