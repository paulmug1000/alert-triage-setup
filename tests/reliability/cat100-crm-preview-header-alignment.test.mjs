import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCrmHeaderIndexMap,
  findCrmHeaderIndex,
  resolvePositionalCrmHeaders,
  transformCrmRows,
} from "../../utils/crmPreviewHelpers.js";

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

// Beyond the Blueprint 27-col layout with blank headers at indices 0, 10, 14, 16, 17, 23
// and duplicate header names at 19/24 ("Team Coaching") and 21/25 ("Business Advisory" / "Business advisory")
const BTB_RAW_HEADERS = [
  "",
  "Client",
  "Referrer",
  "BD Leads",
  "Delivery Lead",
  "Nature of the Work",
  "Project type",
  "Est. start date",
  "Est. end date",
  "Next Steps",
  "",
  "Deal value",
  "Probability",
  "Est. Value",
  "",
  "INVOICE STATUS",
  "",
  "",
  "121 Coaching (Business Paying)",
  "Team Coaching",
  "Diagnostic",
  "Business Advisory",
  "Capability Development",
  "",
  "Team Coaching",
  "Business advisory",
  "System ID (Do Not Edit)",
];

// ANRPR 11-col layout with blank header at index 7
const ANRPR_RAW_HEADERS = [
  "Client name",
  "Job name",
  "Project/ retainer",
  "Revenue",
  "Est. start date",
  "Est. end date",
  "% likelihood",
  "",
  "Commission: %",
  "Commission: Who",
  "System ID (Do Not Edit)",
];

test("Cat100.1: buildCrmHeaderIndexMap & findCrmHeaderIndex preserve blank slots and resolve duplicates to first match", () => {
  const btbMap = buildCrmHeaderIndexMap(BTB_RAW_HEADERS);
  assert.equal(btbMap.get("client"), 1);
  assert.equal(btbMap.get("bd leads"), 3);
  assert.equal(btbMap.get("nature of the work"), 5);
  assert.equal(btbMap.get("project type"), 6);
  assert.equal(btbMap.get("est. start date"), 7);
  assert.equal(btbMap.get("est. end date"), 8);
  assert.equal(btbMap.get("deal value"), 11);
  assert.equal(btbMap.get("probability"), 12);
  assert.equal(btbMap.get("system id (do not edit)"), 26);
  assert.equal(btbMap.get("team coaching"), 19, "Duplicate 'Team Coaching' must resolve to first index 19");
  assert.equal(btbMap.get("business advisory"), 21, "Duplicate 'Business Advisory' must resolve to first index 21");
  assert.equal(btbMap.has(""), false, "Blank headers must not be mapped");

  assert.equal(findCrmHeaderIndex(ANRPR_RAW_HEADERS, "commission: %"), 8);
  assert.equal(findCrmHeaderIndex(ANRPR_RAW_HEADERS, "Commission: Who"), 9);
  assert.equal(findCrmHeaderIndex(ANRPR_RAW_HEADERS, "System ID (Do Not Edit)"), 10);

  // Eleven duplicate Start Date (col 4) vs Start date (col 41)
  const elevenHeaders = Array.from({ length: 45 }, (_, i) =>
    i === 4 ? "Start Date" : i === 41 ? "Start date" : `Col ${i}`
  );
  const elevenMap = buildCrmHeaderIndexMap(elevenHeaders);
  assert.equal(elevenMap.get("start date"), 4);
  assert.equal(findCrmHeaderIndex(elevenHeaders, "Start date"), 4);
});

test("Cat100.2: resolvePositionalCrmHeaders prefers non-empty rawCrmHeaders and falls back to availableCrmHeaders", () => {
  assert.deepEqual(
    resolvePositionalCrmHeaders({
      rawCrmHeaders: ["", "Client", "", "Deal value"],
      availableCrmHeaders: ["Client", "Deal value"],
    }),
    ["", "Client", "", "Deal value"]
  );
  assert.deepEqual(
    resolvePositionalCrmHeaders({
      rawCrmHeaders: [],
      availableCrmHeaders: ["Client", "Deal value"],
    }),
    ["Client", "Deal value"]
  );
  assert.deepEqual(resolvePositionalCrmHeaders(null), []);
});

test("Cat100.3: transformCrmRows aligns Beyond the Blueprint columns accurately and filters blank-likelihood rows from Pipeline", () => {
  const rowChannel4Confirmed = new Array(27).fill("");
  rowChannel4Confirmed[0] = "UPDATE";
  rowChannel4Confirmed[1] = "Channel 4";
  rowChannel4Confirmed[3] = "Patrick + Charli";
  rowChannel4Confirmed[4] = "Charli";
  rowChannel4Confirmed[5] = "Facilitation of Commercial Leadership session";
  rowChannel4Confirmed[6] = "Facilitation";
  rowChannel4Confirmed[7] = "46351"; // 25-Nov-26
  rowChannel4Confirmed[8] = "46375"; // 19-Dec-26
  rowChannel4Confirmed[11] = "11000";
  rowChannel4Confirmed[12] = "1";
  rowChannel4Confirmed[26] = "0ac7f8da-d713-4dae-8d38-fa4b8cb22b86";

  const rowPipe50 = new Array(27).fill("");
  rowPipe50[0] = "UPDATE";
  rowPipe50[1] = "Raetheon JV in DE";
  rowPipe50[3] = "Charli";
  rowPipe50[5] = "Team coaching";
  rowPipe50[6] = "Diagnostic";
  rowPipe50[7] = "46402"; // 15-Jan-27
  rowPipe50[8] = "46447"; // 1-Mar-27
  rowPipe50[11] = "35000";
  rowPipe50[12] = "0.5";
  rowPipe50[26] = "334ac9d6-416a-41fd-9982-3bc1b06e025b";

  // Blank probability row with valid dates (must NOT appear in Pipeline when confirmedLikelihood === "Likelihood 100%")
  const rowBlankLike = new Array(27).fill("");
  rowBlankLike[1] = "Korn Ferry";
  rowBlankLike[5] = "Create impact through AI roll-out";
  rowBlankLike[6] = "Business Advisory";
  rowBlankLike[7] = "46433"; // 15-Feb-27
  rowBlankLike[8] = "46476"; // 30-Mar-27
  rowBlankLike[12] = "";
  rowBlankLike[26] = "768de061-1725-4a9d-9daa-8bf00dbfb79e";

  const fieldMappings = [
    { key: "client", crmField: "Client", formatRule: "Other" },
    { key: "job", crmField: "Nature of the Work", formatRule: "" },
    { key: "projectCode", crmField: "System ID (Do Not Edit)", formatRule: "" },
    { key: "revenue", crmField: "Deal value", formatRule: "Actual" },
    { key: "directCosts", crmField: "", formatRule: "" },
    { key: "startDate", crmField: "Est. start date", formatRule: "Actual" },
    { key: "endDate", crmField: "Est. end date", formatRule: "Actual" },
    { key: "likelihood", crmField: "Probability", formatRule: "ActualOrMappedByStatus" },
    { key: "status", crmField: "", formatRule: "" },
    { key: "projectRetainer", crmField: "", formatRule: "All project" },
    { key: "leadSource", crmField: "", formatRule: "Actual" },
    { key: "dateAddedToPipeline", crmField: "", formatRule: "" },
    { key: "productLine", crmField: "Project type", formatRule: "Mapped" },
  ];

  const productLineMappings = [
    { crmProductLine: "Diagnostic", mappedTo: "PL1 - Diagnostic" },
    { crmProductLine: "Business Advisory", mappedTo: "PL2 - Business Advisory" },
    { crmProductLine: "Facilitation", mappedTo: "PL11 - Facilitation" },
  ];

  const { mappedJobs, confirmedJobs, pipelineJobs } = transformCrmRows({
    headers: BTB_RAW_HEADERS,
    rawRows: [rowChannel4Confirmed, rowPipe50, rowBlankLike],
    fieldMappings,
    jobDefinitions: {
      confirmedLikelihood: "Likelihood 100%",
      confirmedStatus: "",
      confirmedOperator: "And",
      pipelineExcludedStatuses: "",
    },
    productLineMappings,
  });

  assert.equal(mappedJobs.length, 3);
  assert.equal(confirmedJobs.length, 1);
  assert.equal(pipelineJobs.length, 1, "Blank-likelihood row must be excluded from Pipeline");

  const c4 = confirmedJobs[0];
  assert.equal(c4[0], "Channel 4");
  assert.equal(c4[1], "Facilitation of Commercial Leadership session");
  assert.equal(c4[2], "0ac7f8da-d713-4dae-8d38-fa4b8cb22b86");
  assert.equal(c4[3], "11000");
  assert.equal(c4[4], "0.00");
  assert.equal(c4[5], "25-Nov-26");
  assert.equal(c4[6], "19-Dec-26");
  assert.equal(c4[7], "1");
  assert.equal(c4[9], "Project");
  assert.equal(c4[12], "PL11 - Facilitation");

  // Commission payee lookup via buildCrmHeaderIndexMap using c4[13] rawRow index
  const idxMap = buildCrmHeaderIndexMap(BTB_RAW_HEADERS);
  assert.equal([rowChannel4Confirmed, rowPipe50, rowBlankLike][c4[13]][idxMap.get("bd leads")], "Patrick + Charli");

  assert.equal(pipelineJobs[0][0], "Raetheon JV in DE");
  assert.equal(pipelineJobs[0][12], "PL1 - Diagnostic");
});

test("Cat100.4: transformCrmRows resolves duplicate headers to first column", () => {
  const headers = ["Client", "Job", "Start Date", "End Date", "Start date"];
  const rawRows = [["Acme", "Build", "1-Jan-27", "31-Jan-27", "9-Sep-99"]];
  const { mappedJobs } = transformCrmRows({
    headers,
    rawRows,
    fieldMappings: [
      { key: "client", crmField: "Client", formatRule: "Other" },
      { key: "job", crmField: "Job", formatRule: "" },
      { key: "startDate", crmField: "Start date", formatRule: "Actual" },
      { key: "endDate", crmField: "End Date", formatRule: "Actual" },
    ],
  });
  assert.equal(mappedJobs[0][5], "1-Jan-27");
});

test("Cat100.5: Static wiring checks for rawCrmHeaders across clientSettingsService and ClientSettingsView", () => {
  const svc = readRel("services/clientSettingsService.js");
  assert.ok(svc.includes("extractCrmHeaderLists_"), "clientSettingsService must define extractCrmHeaderLists_");
  assert.ok(svc.includes("Array.isArray(memCached.rawCrmHeaders)"), "L1 cache hit must require rawCrmHeaders");
  assert.ok(svc.includes("Array.isArray(parsed.rawCrmHeaders)"), "L2 Redis cache hit must require rawCrmHeaders");
  assert.ok(svc.includes("rawCrmHeaders,"), "clientSettingsService must return rawCrmHeaders");

  const view = readRel("components/ClientSettingsView.jsx");
  assert.ok(view.includes('from "../utils/crmPreviewHelpers"'), "ClientSettingsView must import crmPreviewHelpers");
  assert.ok(view.includes("delete nextCrm.rawCrmHeaders;"), "stripReadOnlySettingsForSnapshot must delete rawCrmHeaders");
  assert.ok(view.includes("resolvePositionalCrmHeaders("), "ClientSettingsView must use resolvePositionalCrmHeaders");
  assert.ok(view.includes("buildCrmHeaderIndexMap("), "ClientSettingsView must use buildCrmHeaderIndexMap");
  assert.ok(view.includes("findCrmHeaderIndex("), "ClientSettingsView must use findCrmHeaderIndex");
});
