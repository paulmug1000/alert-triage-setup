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

const { evaluateRelationalCrmDomain } = await import("../../services/relationalComparisonEngine.js");

function makeCrmSeeds({ jobCostingStyle = "JobCosting" } = {}) {
  const keyInfo = Array.from({ length: 30 }, () => new Array(26).fill(""));
  keyInfo[1][1] = "2026-04-01";
  keyInfo[7][1] = "Cash";
  keyInfo[8][1] = 0.2;
  keyInfo[10][3] = jobCostingStyle;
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

function runCrmEval({
  crmDeals = [],
  confirmedJobs = [],
  pipelineJobs = [],
  crmMode = "Confirmed",
  jobCostingStyle = "JobCosting",
  directCostsMapped = false,
  d2Mode = "Actual",
} = {}) {
  const seeds = makeCrmSeeds({ jobCostingStyle });
  seeds.crmList[1][3] = d2Mode;
  seeds.crmComp[1][1] = crmMode;

  const tenantKeyInfo = {
    job_costing_style: jobCostingStyle,
    crm_drives: "PipeAndConf",
    crm_field_mappings: {
      client: { crmField: "Client", formatRule: "Other" },
      job: { crmField: "Job name", formatRule: "" },
      projectCode: { crmField: "Project code", formatRule: "" },
      revenue: { crmField: "Revenue", formatRule: d2Mode },
      directCosts: directCostsMapped
        ? { crmField: "Direct costs", formatRule: "Actual" }
        : { crmField: "", formatRule: "" },
      startDate: { crmField: "Start date", formatRule: "Actual" },
      endDate: { crmField: "End date", formatRule: "Actual" },
      likelihood: { crmField: "% likel.", formatRule: "Actual" },
      status: { crmField: "Status", formatRule: "" },
      projectRetainer: { crmField: "Project / retainer", formatRule: "From CRM" },
    },
  };

  return evaluateRelationalCrmDomain({
    clientId: "client-cat238",
    clientName: "Cat238 Client",
    masterBundle: {
      config: { crm_raw_headers: seeds.crmRawHeaders, script_properties: {} },
      crmDeals,
    },
    dataChgAlertGrid: seeds.alert,
    keyInfoGrid: seeds.keyInfo,
    crmListSeed: seeds.crmList,
    crmCompSeed: seeds.crmComp,
    crmMode,
    crmSanitizerContext: { todaySerial: 46400 },
    entityInputs: {
      preferEntityInputs: true,
      confirmedJobs,
      pipelineJobs,
      tenantKeyInfo,
    },
  });
}

function mapFlaggedByKeySide(crmRes) {
  return new Map(crmRes.flaggedRows.map((r) => [`${r.entity_key}::${r.side}`, r]));
}

test("Cat238.1: sub-penny CRM floats round to 2dp in CRMList/CRMComp and match 2dp Pulse values in Confirmed and Pipeline", () => {
  const dealSpecs = [
    { code: "code-btb", name: "Claire Robinson coaching", rawRev: 5833.33333333333, pulseRev: 5833.33 },
    { code: "code-coach", name: "121 Coaching", rawRev: 1166.66666666667, pulseRev: 1166.67 },
    { code: "code-halfp", name: "Support into January", rawRev: 43640.625, pulseRev: 43640.63 },
  ];

  const makeDeals = (like, status) =>
    dealSpecs.map((d, i) => ({
      id: `deal-${i}`,
      sort_order: i + 1,
      raw_row: ["Transform", d.name, d.code, d.rawRev, 0, 46402, 46508, like, status, "Project", "", "", "PL6", "Yes", ""],
    }));

  const makeJobs = (tabType, like) =>
    dealSpecs.map((d, i) => ({
      id: `job-${i}`,
      tab_type: tabType,
      sheet_row_num: i + 2,
      customer_name: "Transform",
      job_name: d.name,
      project_code: d.code,
      revenue: d.pulseRev,
      direct_costs: 0,
      start_date: "15-Jan-27",
      end_date: "1-May-27",
      vat_applicable: "Yes",
      job_type: "Project",
      likelihood_pct: like,
      copied_to_confirmed: tabType === "pipeline" ? "No" : "",
      raw_scalars: {
        "0": "Transform",
        "1": d.name,
        "2": d.code,
        "32": d.pulseRev,
        "33": 0,
        "34": "Yes",
        "35": "Project",
        "37": 46402,
        "38": 46508,
        ...(tabType === "pipeline" ? { "39": like, "107": "No" } : {}),
      },
    }));

  // Confirmed mode
  const confRes = runCrmEval({
    crmDeals: makeDeals(1, "Won"),
    confirmedJobs: makeJobs("confirmed", null),
    crmMode: "Confirmed",
  });
  const confByKey = mapFlaggedByKeySide(confRes);
  for (const d of dealSpecs) {
    assert.equal(confByKey.has(`${d.code}::app_vs_pulse`), false, `${d.code} should not flag left in Confirmed`);
    assert.equal(confByKey.has(`${d.code}::pulse_vs_app`), false, `${d.code} should not flag right in Confirmed`);
  }
  assert.deepEqual(
    confRes.crmListState.aoRows.map((r) => r[3]),
    [5833.33, 1166.67, 43640.63]
  );
  assert.deepEqual(
    confRes.aRows.map((r) => r[3]),
    [5833.33, 1166.67, 43640.63]
  );
  assert.deepEqual(
    confRes.xRows.map((r) => r[3]),
    [5833.33, 1166.67, 43640.63]
  );

  // Pipeline mode
  const pipeRes = runCrmEval({
    crmDeals: makeDeals(0.5, "Open"),
    pipelineJobs: makeJobs("pipeline", 0.5),
    crmMode: "Pipeline",
  });
  const pipeByKey = mapFlaggedByKeySide(pipeRes);
  for (const d of dealSpecs) {
    assert.equal(pipeByKey.has(`${d.code}::app_vs_pulse`), false, `${d.code} should not flag left in Pipeline`);
    assert.equal(pipeByKey.has(`${d.code}::pulse_vs_app`), false, `${d.code} should not flag right in Pipeline`);
  }
  assert.deepEqual(
    pipeRes.crmListState.aoRows.map((r) => r[3]),
    [5833.33, 1166.67, 43640.63]
  );
});

test("Cat238.2: sub-penny Pulse formula revenue matches 2dp CRM revenue", () => {
  const crmDeals = [
    {
      id: "deal-1",
      sort_order: 1,
      raw_row: ["Acme", "Formula Job", "code-pf", 5833.33, 0, 46402, 46508, 1, "Won", "Project", "", "", "PL1", "Yes", ""],
    },
  ];
  const confirmedJobs = [
    {
      id: "job-1",
      tab_type: "confirmed",
      sheet_row_num: 2,
      customer_name: "Acme",
      job_name: "Formula Job",
      project_code: "code-pf",
      revenue: 5833.33,
      direct_costs: 0,
      start_date: "15-Jan-27",
      end_date: "1-May-27",
      vat_applicable: "Yes",
      job_type: "Project",
      raw_scalars: {
        "0": "Acme",
        "1": "Formula Job",
        "2": "code-pf",
        "32": 5833.33333333333,
        "33": 0,
        "34": "Yes",
        "35": "Project",
        "37": 46402,
        "38": 46508,
      },
    },
  ];

  const res = runCrmEval({ crmDeals, confirmedJobs, crmMode: "Confirmed" });
  const byKey = mapFlaggedByKeySide(res);
  assert.equal(byKey.has("code-pf::app_vs_pulse"), false);
  assert.equal(byKey.has("code-pf::pulse_vs_app"), false);
});

test("Cat238.3: genuine 1p difference still flags both sides and emits rounded 2dp action values", () => {
  const crmDeals = [
    {
      id: "deal-1",
      sort_order: 1,
      raw_row: ["Acme", "One Penny Diff", "code-1p", 5833.344, 0, 46402, 46508, 1, "Won", "Project", "", "", "PL1", "Yes", ""],
    },
    {
      id: "deal-2",
      sort_order: 2,
      raw_row: ["Acme", "Regex Mode Diff", "code-rx", "GBP 1234.567", 0, 46402, 46508, 1, "Won", "Project", "", "", "PL1", "Yes", ""],
    },
  ];
  const confirmedJobs = [
    {
      id: "job-1",
      tab_type: "confirmed",
      sheet_row_num: 2,
      customer_name: "Acme",
      job_name: "One Penny Diff",
      project_code: "code-1p",
      revenue: 5833.33,
      start_date: "15-Jan-27",
      end_date: "1-May-27",
      vat_applicable: "Yes",
      job_type: "Project",
      raw_scalars: {
        "0": "Acme",
        "1": "One Penny Diff",
        "2": "code-1p",
        "32": 5833.33,
        "34": "Yes",
        "35": "Project",
        "37": 46402,
        "38": 46508,
      },
    },
    {
      id: "job-2",
      tab_type: "confirmed",
      sheet_row_num: 3,
      customer_name: "Acme",
      job_name: "Regex Mode Diff",
      project_code: "code-rx",
      revenue: 1234.57,
      start_date: "15-Jan-27",
      end_date: "1-May-27",
      vat_applicable: "Yes",
      job_type: "Project",
      raw_scalars: {
        "0": "Acme",
        "1": "Regex Mode Diff",
        "2": "code-rx",
        "32": 1234.57,
        "34": "Yes",
        "35": "Project",
        "37": 46402,
        "38": 46508,
      },
    },
  ];

  const res = runCrmEval({ crmDeals, confirmedJobs, crmMode: "Confirmed", d2Mode: "Extract" });
  const byKey = mapFlaggedByKeySide(res);

  const left = byKey.get("code-1p::app_vs_pulse");
  const right = byKey.get("code-1p::pulse_vs_app");
  assert.ok(left, "code-1p should flag app_vs_pulse");
  assert.ok(right, "code-1p should flag pulse_vs_app");
  assert.equal(left.discrepancy_flags.revenueMismatch, true);
  assert.equal(right.discrepancy_flags.revenueMismatch, true);
  assert.equal(left.app_snapshot.revenue, 5833.34);
  assert.equal(right.app_snapshot.revenue, 5833.34);
  assert.equal(left.action_payload.CP, 5833.34);
  assert.equal(right.action_payload.GU, 5833.34);

  // Extract mode also rounds extracted revenue to 2dp so 1234.567 == 1234.57
  assert.equal(byKey.has("code-rx::app_vs_pulse"), false);
  assert.equal(byKey.has("code-rx::pulse_vs_app"), false);
});

test("Cat238.4: blank vs 0 semantics preserved in Confirmed (strict) and Pipeline (blank == 0)", () => {
  // Confirmed non-JobCosting: blank revenue vs 0 and blank direct costs vs 0 STILL flag
  const confRes = runCrmEval({
    crmDeals: [
      {
        id: "deal-b1",
        sort_order: 1,
        raw_row: ["Acme", "Blank Rev", "code-b1", 0, 0, 46402, 46508, 1, "Won", "Project", "", "", "PL1", "Yes", ""],
      },
    ],
    confirmedJobs: [
      {
        id: "job-b1",
        tab_type: "confirmed",
        sheet_row_num: 2,
        customer_name: "Acme",
        job_name: "Blank Rev",
        project_code: "code-b1",
        revenue: 0,
        direct_costs: 0,
        start_date: "15-Jan-27",
        end_date: "1-May-27",
        vat_applicable: "Yes",
        job_type: "Project",
        raw_scalars: {
          "0": "Acme",
          "1": "Blank Rev",
          "2": "code-b1",
          "32": "",
          "33": "",
          "34": "Yes",
          "35": "Project",
          "37": 46402,
          "38": 46508,
        },
      },
    ],
    crmMode: "Confirmed",
    jobCostingStyle: "Standard",
    directCostsMapped: true,
  });
  const confByKey = mapFlaggedByKeySide(confRes);
  assert.equal(confByKey.get("code-b1::app_vs_pulse")?.discrepancy_flags?.revenueMismatch, true);
  assert.equal(confByKey.get("code-b1::app_vs_pulse")?.discrepancy_flags?.directCostsMismatch, true);
  assert.equal(confByKey.get("code-b1::pulse_vs_app")?.discrepancy_flags?.revenueMismatch, true);
  assert.equal(confByKey.get("code-b1::pulse_vs_app")?.discrepancy_flags?.directCostsMismatch, true);

  // Pipeline mode: blank revenue vs 0 does NOT flag
  const pipeRes = runCrmEval({
    crmDeals: [
      {
        id: "deal-b2",
        sort_order: 1,
        raw_row: ["Acme", "Pipe Blank Rev", "code-b2", 0, 0, 46402, 46508, 0.5, "Open", "Project", "", "", "PL1", "Yes", ""],
      },
    ],
    pipelineJobs: [
      {
        id: "job-b2",
        tab_type: "pipeline",
        sheet_row_num: 2,
        customer_name: "Acme",
        job_name: "Pipe Blank Rev",
        project_code: "code-b2",
        revenue: 0,
        direct_costs: 0,
        start_date: "15-Jan-27",
        end_date: "1-May-27",
        vat_applicable: "Yes",
        job_type: "Project",
        likelihood_pct: 0.5,
        copied_to_confirmed: "No",
        raw_scalars: {
          "0": "Acme",
          "1": "Pipe Blank Rev",
          "2": "code-b2",
          "32": "",
          "33": "",
          "34": "Yes",
          "35": "Project",
          "37": 46402,
          "38": 46508,
          "39": 0.5,
          "107": "No",
        },
      },
    ],
    crmMode: "Pipeline",
    jobCostingStyle: "Standard",
    directCostsMapped: true,
  });
  const pipeByKey = mapFlaggedByKeySide(pipeRes);
  assert.equal(pipeByKey.has("code-b2::app_vs_pulse"), false);
  assert.equal(pipeByKey.has("code-b2::pulse_vs_app"), false);
});

test("Cat238.5: mapped direct costs round to 2dp (sub-penny passes, 1p diff flags with 2dp value)", () => {
  const res = runCrmEval({
    crmDeals: [
      {
        id: "deal-dc-ok",
        sort_order: 1,
        raw_row: ["Acme", "DC Subpenny", "code-dc-ok", 10000, 4242.424, 46402, 46508, 1, "Won", "Project", "", "", "PL1", "Yes", ""],
      },
      {
        id: "deal-dc-diff",
        sort_order: 2,
        raw_row: ["Acme", "DC Diff", "code-dc-diff", 10000, 4242.426, 46402, 46508, 1, "Won", "Project", "", "", "PL1", "Yes", ""],
      },
    ],
    confirmedJobs: [
      {
        id: "job-dc-ok",
        tab_type: "confirmed",
        sheet_row_num: 2,
        customer_name: "Acme",
        job_name: "DC Subpenny",
        project_code: "code-dc-ok",
        revenue: 10000,
        direct_costs: 4242.42,
        start_date: "15-Jan-27",
        end_date: "1-May-27",
        vat_applicable: "Yes",
        job_type: "Project",
        raw_scalars: { "0": "Acme", "1": "DC Subpenny", "2": "code-dc-ok", "32": 10000, "33": 4242.42, "34": "Yes", "35": "Project", "37": 46402, "38": 46508 },
      },
      {
        id: "job-dc-diff",
        tab_type: "confirmed",
        sheet_row_num: 3,
        customer_name: "Acme",
        job_name: "DC Diff",
        project_code: "code-dc-diff",
        revenue: 10000,
        direct_costs: 4242.42,
        start_date: "15-Jan-27",
        end_date: "1-May-27",
        vat_applicable: "Yes",
        job_type: "Project",
        raw_scalars: { "0": "Acme", "1": "DC Diff", "2": "code-dc-diff", "32": 10000, "33": 4242.42, "34": "Yes", "35": "Project", "37": 46402, "38": 46508 },
      },
    ],
    crmMode: "Confirmed",
    jobCostingStyle: "Standard",
    directCostsMapped: true,
  });

  const byKey = mapFlaggedByKeySide(res);
  assert.equal(byKey.has("code-dc-ok::app_vs_pulse"), false);
  assert.equal(byKey.has("code-dc-ok::pulse_vs_app"), false);

  const left = byKey.get("code-dc-diff::app_vs_pulse");
  const right = byKey.get("code-dc-diff::pulse_vs_app");
  assert.equal(left?.discrepancy_flags?.directCostsMismatch, true);
  assert.equal(right?.discrepancy_flags?.directCostsMismatch, true);
  assert.equal(left?.app_snapshot?.directCosts, 4242.43);
  assert.equal(right?.app_snapshot?.directCosts, 4242.43);
});

test("Cat238.6: negative sub-penny normalizes to +0 (never -0) and negative values still clamp cleanly", () => {
  const res = runCrmEval({
    crmDeals: [
      {
        id: "deal-neg-tiny",
        sort_order: 1,
        raw_row: ["Acme", "Tiny Neg", "code-neg-tiny", -0.001, -0.002, 46402, 46508, 0.5, "Open", "Project", "", "", "PL1", "Yes", ""],
      },
      {
        id: "deal-neg-real",
        sort_order: 2,
        raw_row: ["Acme", "Real Neg", "code-neg-real", -10.256, -5.129, 46402, 46508, 0.5, "Open", "Project", "", "", "PL1", "Yes", ""],
      },
    ],
    pipelineJobs: [],
    crmMode: "Pipeline",
    jobCostingStyle: "Standard",
    directCostsMapped: true,
  });

  const tinyRow = res.crmListState.aoRows.find((r) => r[2] === "code-neg-tiny");
  const realRow = res.crmListState.aoRows.find((r) => r[2] === "code-neg-real");
  assert.ok(tinyRow);
  assert.ok(realRow);
  assert.equal(Object.is(tinyRow[3], 0), true, "revenue -0.001 must normalize to +0");
  assert.equal(Object.is(tinyRow[4], 0), true, "directCosts -0.002 must normalize to +0");
  assert.equal(Object.is(realRow[3], 0), true, "negative revenue -10.256 must clamp to 0");
  assert.equal(Object.is(realRow[4], 0), true, "negative directCosts -5.129 must clamp to 0");
});

test("Cat238.7: pipeline likelihood comparison stays on exact pipelineNumEq (0.335 vs 0.33 still flags)", () => {
  const res = runCrmEval({
    crmDeals: [
      {
        id: "deal-lk",
        sort_order: 1,
        raw_row: ["Acme", "Like Precision", "code-lk", 10000, 0, 46402, 46508, 0.335, "Open", "Project", "", "", "PL1", "Yes", ""],
      },
    ],
    pipelineJobs: [
      {
        id: "job-lk",
        tab_type: "pipeline",
        sheet_row_num: 2,
        customer_name: "Acme",
        job_name: "Like Precision",
        project_code: "code-lk",
        revenue: 10000,
        direct_costs: 0,
        start_date: "15-Jan-27",
        end_date: "1-May-27",
        vat_applicable: "Yes",
        job_type: "Project",
        likelihood_pct: 0.33,
        copied_to_confirmed: "No",
        raw_scalars: {
          "0": "Acme",
          "1": "Like Precision",
          "2": "code-lk",
          "32": 10000,
          "33": 0,
          "34": "Yes",
          "35": "Project",
          "37": 46402,
          "38": 46508,
          "39": 0.33,
          "107": "No",
        },
      },
    ],
    crmMode: "Pipeline",
  });

  const byKey = mapFlaggedByKeySide(res);
  assert.equal(byKey.get("code-lk::app_vs_pulse")?.discrepancy_flags?.likelihoodMismatch, true);
  assert.equal(byKey.get("code-lk::pulse_vs_app")?.discrepancy_flags?.statusOrLikelMismatch, true);
});
