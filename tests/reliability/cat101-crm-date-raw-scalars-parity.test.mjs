import "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { syncAndEvaluatePureJobFormulas_ } = await import("../../services/relationalJobWriteEngine.js");
const { evaluateRelationalCrmDomain } = await import("../../services/relationalComparisonEngine.js");
const { NO_END_DATE_SERIAL } = await import("../../services/calcEngine/jobVectors.js");

function makeCrmSeeds() {
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01";
  keyInfo[7][1] = "Cash";
  keyInfo[8][1] = 0.2;
  keyInfo[10][3] = "JobCosting";
  keyInfo[11][3] = 2200;
  keyInfo[12][3] = 2000;
  keyInfo[14][3] = "Dates";
  keyInfo[7][16] = "Excel";
  keyInfo[8][16] = "PipeAndConf";

  const alert = Array.from({ length: 100 }, () => new Array(10).fill(""));
  for (const r of [58, 59, 60, 61, 62, 63, 64, 65, 71, 72, 73, 74, 75, 76, 77, 78]) {
    alert[r][1] = "Include";
    alert[r][4] = "Include";
  }

  const crmRawHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
    "Lead src", "Date added", "Prod. line", "VAT?", "Extra",
  ];
  const crmList = Array.from({ length: 4 }, () => new Array(160).fill(""));
  crmList[1][0] = "Other";
  crmList[1][3] = "Actual";
  crmList[1][5] = "Actual";
  crmList[1][6] = "Actual";
  crmList[1][7] = "Actual";
  crmList[1][9] = "From CRM";
  crmList[1][10] = "Actual";
  crmList[1][12] = "Actual";
  crmList[1][79] = "Start date";
  crmList[1][107] = "Likelihood 100%";
  crmList[1][109] = "Won";
  crmList[1][111] = "Or";
  crmList[1][132] = "And";
  crmRawHeaders.forEach((h, i) => {
    crmList[1][27 + i] = h;
    crmList[2][i] = h;
    crmList[2][78 + i] = h;
    crmList[2][103 + i] = h;
    crmList[2][124 + i] = h;
  });

  const crmComp = Array.from({ length: 6 }, () => new Array(220).fill(""));
  crmComp[1][0] = "All";
  crmComp[1][1] = "Confirmed";
  crmComp[1][4] = true;

  const a5Hdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"];
  a5Hdrs.forEach((h, i) => { crmComp[4][i] = h; });

  const xHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer", "Lead src", "Date added", "Prod. line", "VAT?", "Extra"];
  xHdrs.forEach((h, i) => { crmComp[4][23 + i] = h; });

  const aoHdrs = ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Project / retainer", "VAT?"];
  aoHdrs.forEach((h, i) => { crmComp[4][40 + i] = h; });

  const dmHdrs = ["Client", "Job name", "Project code", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Copied to confirmed tab?", "Date conf", "Lead src", "Prod. line", "VAT?"];
  dmHdrs.forEach((h, i) => {
    crmComp[4][116 + i] = h;
    crmComp[4][135 + i] = h;
  });

  const euHdrs = ["Project code", "Client", "Job name", "Revenue", "Direct costs", "Start date", "End date", "% likel.", "Status", "Project / retainer"];
  euHdrs.forEach((h, i) => { crmComp[4][150 + i] = h; });

  return { keyInfo, alert, crmRawHeaders, crmList, crmComp };
}

test("Cat101.1: syncAndEvaluatePureJobFormulas_ preserves numeric Excel serials in raw_scalars for JobCosting date formulas", () => {
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    tab_type: "confirmed",
    sheet_row_num: 167,
    customer_name: "Channel 4 Television Corporation",
    job_name: "Commercial Transformation",
    project_code: "code-167",
    is_job_costing: true,
    jc_start_date: "1-Aug-26",
    jc_end_date: "30-Sep-26",
    start_date: "1-Aug-26",
    end_date: "30-Sep-26",
    custom_formulas: {
      "0:37": "=F167",
      "0:38": "=G167",
    },
    field_formulas: {
      start_date: "=F167",
      end_date: "=G167",
    },
    raw_scalars: {
      "5": 46235,
      "6": 46295,
      "37": 46235,
      "38": 46295,
    },
  };

  const res = syncAndEvaluatePureJobFormulas_({
    tabName: "Confirmed",
    job,
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: { job_costing_style: "JobCosting" },
    realParentRow1: 167,
  });

  assert.equal(res.job.start_date, "1-Aug-26");
  assert.equal(res.job.end_date, "30-Sep-26");
  assert.equal(res.job.raw_scalars["37"], 46235);
  assert.equal(res.job.raw_scalars["38"], 46295);
  assert.equal(typeof res.job.raw_scalars["37"], "number");
  assert.equal(typeof res.job.raw_scalars["38"], "number");
});

test("Cat101.2: syncAndEvaluatePureJobFormulas_ heals string-typed date raw_scalars back to numeric serials", () => {
  const job = {
    id: "22222222-2222-4222-8222-222222222222",
    tab_type: "confirmed",
    sheet_row_num: 154,
    customer_name: "Transform UK",
    job_name: "GTM Model Upgrade",
    project_code: "code-154",
    is_job_costing: true,
    jc_start_date: "1-Aug-26",
    jc_end_date: "30-Sep-26",
    start_date: "1-Aug-26",
    end_date: "30-Sep-26",
    custom_formulas: {
      "0:37": "=F154",
      "0:38": "=G154",
    },
    field_formulas: {
      start_date: "=F154",
      end_date: "=G154",
    },
    raw_scalars: {
      "5": 46235,
      "6": 46295,
      "37": "1-Aug-26",
      "38": "30-Sep-26",
    },
  };

  const res = syncAndEvaluatePureJobFormulas_({
    tabName: "Confirmed",
    job,
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: { job_costing_style: "JobCosting" },
    realParentRow1: 154,
  });

  assert.equal(res.job.raw_scalars["37"], 46235);
  assert.equal(res.job.raw_scalars["38"], 46295);
  assert.equal(typeof res.job.raw_scalars["37"], "number");
  assert.equal(typeof res.job.raw_scalars["38"], "number");
});

test("Cat101.3: evaluateRelationalCrmDomain does not emit false date mismatches for string-formatted raw_scalars dates", () => {
  const seeds = makeCrmSeeds();
  const crmDeals = [
    {
      id: "deal-a",
      sort_order: 1,
      raw_row: ["Transform UK", "Same Dates String", "code-a", 10000, 0, 46235, 46295, 1, "Won", "Project", "Inbound", 46200, "PL1", "Yes", ""],
    },
    {
      id: "deal-b",
      sort_order: 2,
      raw_row: ["Transform UK", "Real Start Mismatch", "code-b", 10000, 0, 46235, 46295, 1, "Won", "Project", "Inbound", 46200, "PL1", "Yes", ""],
    },
    {
      id: "deal-c",
      sort_order: 3,
      raw_row: ["Transform UK", "Non-Date Text", "code-c", 10000, 0, 46235, 46295, 1, "Won", "Project", "Inbound", 46200, "PL1", "Yes", ""],
    },
    {
      id: "deal-d",
      sort_order: 4,
      raw_row: ["Transform UK", "Ongoing Retainer", "code-d", 10000, 0, 46235, NO_END_DATE_SERIAL, 1, "Won", "Retainer", "Inbound", 46200, "PL1", "Yes", ""],
    },
  ];

  const confirmedJobs = [
    {
      id: "job-a",
      tab_type: "confirmed",
      sheet_row_num: 2,
      customer_name: "Transform UK",
      job_name: "Same Dates String",
      project_code: "code-a",
      revenue: 10000,
      direct_costs: 0,
      start_date: "1-Aug-26",
      end_date: "30-Sep-26",
      vat_applicable: "Yes",
      job_type: "Project",
      raw_scalars: { "0": "Transform UK", "1": "Same Dates String", "2": "code-a", "32": 10000, "33": 0, "34": "Yes", "35": "Project", "37": "1-Aug-26", "38": "30-Sep-26" },
    },
    {
      id: "job-b",
      tab_type: "confirmed",
      sheet_row_num: 3,
      customer_name: "Transform UK",
      job_name: "Real Start Mismatch",
      project_code: "code-b",
      revenue: 10000,
      direct_costs: 0,
      start_date: "2-Aug-26",
      end_date: "30-Sep-26",
      vat_applicable: "Yes",
      job_type: "Project",
      raw_scalars: { "0": "Transform UK", "1": "Real Start Mismatch", "2": "code-b", "32": 10000, "33": 0, "34": "Yes", "35": "Project", "37": "2-Aug-26", "38": "30-Sep-26" },
    },
    {
      id: "job-c",
      tab_type: "confirmed",
      sheet_row_num: 4,
      customer_name: "Transform UK",
      job_name: "Non-Date Text",
      project_code: "code-c",
      revenue: 10000,
      direct_costs: 0,
      start_date: "TBD",
      end_date: "30-Sep-26",
      vat_applicable: "Yes",
      job_type: "Project",
      raw_scalars: { "0": "Transform UK", "1": "Non-Date Text", "2": "code-c", "32": 10000, "33": 0, "34": "Yes", "35": "Project", "37": "TBD", "38": "30-Sep-26" },
    },
    {
      id: "job-d",
      tab_type: "confirmed",
      sheet_row_num: 5,
      customer_name: "Transform UK",
      job_name: "Ongoing Retainer",
      project_code: "code-d",
      revenue: 10000,
      direct_costs: 0,
      start_date: "1-Aug-26",
      end_date: "",
      no_end_date: true,
      vat_applicable: "Yes",
      job_type: "Retainer",
      raw_scalars: { "0": "Transform UK", "1": "Ongoing Retainer", "2": "code-d", "32": 10000, "33": 0, "34": "Yes", "35": "Retainer", "37": "1-Aug-26", "38": "" },
    },
  ];

  const crmRes = evaluateRelationalCrmDomain({
    clientId: "client-cat101",
    clientName: "Cat101 Client",
    masterBundle: {
      config: { crm_raw_headers: seeds.crmRawHeaders, script_properties: {} },
      crmDeals,
    },
    dataChgAlertGrid: seeds.alert,
    keyInfoGrid: seeds.keyInfo,
    crmListSeed: seeds.crmList,
    crmCompSeed: seeds.crmComp,
    crmMode: "Confirmed",
    crmSanitizerContext: { todaySerial: 46370 },
    entityInputs: {
      preferEntityInputs: true,
      confirmedJobs,
      pipelineJobs: [],
      tenantKeyInfo: { job_costing_style: "JobCosting" },
    },
  });

  const byKeySide = new Map(
    crmRes.flaggedRows.map((r) => [`${r.entity_key}::${r.side}`, r])
  );

  // Job A: matching dates stored as strings -> zero date mismatches, not flagged
  assert.equal(byKeySide.has("code-a::app_vs_pulse"), false);
  assert.equal(byKeySide.has("code-a::pulse_vs_app"), false);

  // Job B: genuine start date mismatch -> startDateMismatch true, endDateMismatch false
  const bLeft = byKeySide.get("code-b::app_vs_pulse");
  const bRight = byKeySide.get("code-b::pulse_vs_app");
  assert.ok(bLeft, "code-b should be flagged on app_vs_pulse");
  assert.ok(bRight, "code-b should be flagged on pulse_vs_app");
  assert.equal(bLeft.discrepancy_flags.startDateMismatch, true);
  assert.equal(bLeft.discrepancy_flags.endDateMismatch, false);
  assert.equal(bRight.discrepancy_flags.startDateMismatch, true);
  assert.equal(bRight.discrepancy_flags.endDateMismatch, false);

  // Job C: non-date text preserved -> startDateMismatch true
  const cLeft = byKeySide.get("code-c::app_vs_pulse");
  assert.ok(cLeft, "code-c should be flagged on app_vs_pulse");
  assert.equal(cLeft.discrepancy_flags.startDateMismatch, true);
  assert.equal(cLeft.discrepancy_flags.endDateMismatch, false);

  // Job D: ongoing retainer -> no endDateMismatch
  assert.equal(byKeySide.has("code-d::app_vs_pulse"), false);
  assert.equal(byKeySide.has("code-d::pulse_vs_app"), false);
});
