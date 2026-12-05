import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  CRM_CORRECTIONS_PROP_KEY,
  CRM_OVERRIDES_PROP_KEY,
  NO_END_DATE_SERIAL,
  ymdToSerialUtc,
  formatSerialDisplay,
  formatSerialIso,
  parseOrRepairCrmDateCell_,
  extractClosedMonthsFromPerformance,
  sanitizeCrmListRow_,
  buildCrmSanitizerScriptPropUpdates,
  buildCrmCorrectionKey,
  parseCrmSanitizerProps,
} = await import("../../services/crmDataSanitizer.js");
const { evaluateCRMList, evaluateCRMComp } = await import("../../services/gasRuntime/masterFormulaEngine.js");
const { evaluateRelationalCrmDomain } = await import("../../services/relationalComparisonEngine.js");
const { checkCrmIllegalDataCorrections_ } = await import("../../services/proactiveChecks.js");
const { getProactiveCardTitle, ADMIN_ONLY_ALERT_TYPES, getAlertJobTarget } = await import("../../utils/helpers.js");
const { resolveSingleProactiveAlertInMemoryAndCache } = await import("../../services/alertState.js");
const { getSheetsClient } = await import("../../services/sheetsClient.js");

function makeCrmSeeds({ f2Mode = "Actual", g2Mode = "Actual", h2Mode = "Actual", statusRule = "Won" } = {}) {
  const crmList = Array.from({ length: 5 }, () => new Array(145).fill(""));
  crmList[1][0] = "Other";      // A2
  crmList[1][3] = "Actual";     // D2
  crmList[1][5] = f2Mode;       // F2
  crmList[1][6] = g2Mode;       // G2
  crmList[1][7] = h2Mode;       // H2
  crmList[1][9] = "From CRM";   // J2
  crmList[1][10] = "Actual";    // K2
  crmList[1][12] = "Actual";    // M2
  crmList[1][79] = "Start date"; // CB2
  crmList[1][107] = "Likelihood 100%"; // DD2
  crmList[1][109] = statusRule; // DF2
  crmList[1][111] = "Or";       // DH2
  crmList[1][132] = "And";      // EC2

  const stdHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
    "Lead src", "Date added", "Prod. line", "VAT?", "Extra",
  ];
  for (let i = 0; i < stdHeaders.length; i++) {
    crmList[1][27 + i] = stdHeaders[i];  // AB2:AP2
    crmList[2][i] = stdHeaders[i];       // A3:O3
    crmList[2][78 + i] = stdHeaders[i];  // CA3:CO3
    crmList[2][103 + i] = stdHeaders[i]; // CZ3:DN3
    crmList[2][124 + i] = stdHeaders[i]; // DU3:EI3
  }

  const crmComp = Array.from({ length: 6 }, () => new Array(215).fill(""));
  crmComp[1][0] = "All";       // A2
  crmComp[1][1] = "Pipeline";  // B2
  crmComp[1][4] = true;        // E2

  const compXHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Status", "Project / retainer",
    "Lead src", "Date originally added to pipeline", "Prod. line", "VAT?", "Extra",
  ];
  for (let i = 0; i < compXHeaders.length; i++) {
    crmComp[4][23 + i] = compXHeaders[i];
  }
  const dmHeaders = [
    "Client", "Job name", "Project code", "Revenue", "Direct costs",
    "Start date", "End date", "% likel.", "Copied to confirmed tab?",
    "Date originally added to pipeline", "Lead src", "Project / retainer", "VAT?",
  ];
  for (let i = 0; i < dmHeaders.length; i++) {
    crmComp[4][116 + i] = dmHeaders[i];
    crmComp[4][135 + i] = dmHeaders[i];
    if (i < 10) crmComp[4][40 + i] = dmHeaders[i];
    if (i < 10) crmComp[4][150 + i] = dmHeaders[i];
  }

  return { crmList, crmComp, rawHeaders: stdHeaders };
}

test("Cat26.1: Inverted date repair handles New Year typos in Dec 2026 & Nov 2027, swaps, leap days, and low-confidence ambiguity", () => {
  const dec2026 = ymdToSerialUtc(2026, 12, 4);
  const nov2027 = ymdToSerialUtc(2027, 11, 15);

  // 1) 1-Dec-27 to 31-Mar-27 in Dec 2026 -> 1-Dec-26 to 31-Mar-27
  const r1 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Build", "P1", 10000, 0, ymdToSerialUtc(2027, 12, 1), ymdToSerialUtc(2027, 3, 31), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Dec-27",
    rawEnd: "31-Mar-27",
    crmSanitizerContext: { todaySerial: dec2026, collector: new Map() },
  });
  assert.equal(r1.cells[5], ymdToSerialUtc(2026, 12, 1));
  assert.equal(r1.cells[6], ymdToSerialUtc(2027, 3, 31));
  assert.equal(r1.confidence, "high");

  // 2) Same raw dates evaluated in Nov 2027 -> shifts End forward to 31-Mar-28 instead
  const r2 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Build", "P1", 10000, 0, ymdToSerialUtc(2027, 12, 1), ymdToSerialUtc(2027, 3, 31), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Dec-27",
    rawEnd: "31-Mar-27",
    crmSanitizerContext: { todaySerial: nov2027, collector: new Map() },
  });
  assert.equal(r2.cells[5], ymdToSerialUtc(2027, 12, 1));
  assert.equal(r2.cells[6], ymdToSerialUtc(2028, 3, 31));
  assert.equal(r2.confidence, "high");

  // 3) 1-Dec-26 to 31-Mar-26 in Dec 2026 -> 1-Dec-26 to 31-Mar-27
  const r3 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Build", "P2", 10000, 0, ymdToSerialUtc(2026, 12, 1), ymdToSerialUtc(2026, 3, 31), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Dec-26",
    rawEnd: "31-Mar-26",
    crmSanitizerContext: { todaySerial: dec2026, collector: new Map() },
  });
  assert.equal(r3.cells[5], ymdToSerialUtc(2026, 12, 1));
  assert.equal(r3.cells[6], ymdToSerialUtc(2027, 3, 31));

  // 4) Swapped month boundaries: 31-Mar-27 to 1-Jan-27 -> 1-Jan-27 to 31-Mar-27
  const r4 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Build", "P3", 10000, 0, ymdToSerialUtc(2027, 3, 31), ymdToSerialUtc(2027, 1, 1), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "31-Mar-27",
    rawEnd: "1-Jan-27",
    crmSanitizerContext: { todaySerial: dec2026, collector: new Map() },
  });
  assert.equal(r4.cells[5], ymdToSerialUtc(2027, 1, 1));
  assert.equal(r4.cells[6], ymdToSerialUtc(2027, 3, 31));

  // 5) Leap day clamping: 29-Feb-28 to 15-Jan-28 -> shifts 29-Feb-28 back to 28-Feb-27 (not March!)
  const r5 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Leap", "P4", 5000, 0, ymdToSerialUtc(2028, 2, 29), ymdToSerialUtc(2028, 1, 15), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "29-Feb-28",
    rawEnd: "15-Jan-28",
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2027, 2, 1), collector: new Map() },
  });
  assert.equal(r5.cells[5], ymdToSerialUtc(2027, 2, 28));
  assert.equal(r5.cells[6], ymdToSerialUtc(2028, 1, 15));

  // 6) Ambiguous inversion (e.g. 15-Jul-27 to 10-May-27) -> best guess applied + marked low confidence + alternatives
  const collector = new Map();
  const r6 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Ambiguous", "P5", 5000, 0, ymdToSerialUtc(2027, 7, 15), ymdToSerialUtc(2027, 5, 10), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "15-Jul-27",
    rawEnd: "10-May-27",
    crmSanitizerContext: { todaySerial: dec2026, collector },
  });
  assert.ok(r6.cells[6] >= r6.cells[5]);
  assert.equal(r6.confidence, "low");
  assert.ok(collector.get("p5").alternatives.length >= 2);

  // 7) Same-day job & 31-Dec-2050 sentinel remain completely untouched
  const collectorClean = new Map();
  const rSame = sanitizeCrmListRow_({
    rowValues: ["Acme", "Workshop", "P6", 1500, 0, ymdToSerialUtc(2027, 2, 10), ymdToSerialUtc(2027, 2, 10), 0.8, "Open", "Project", "", "", "", "", ""],
    rawStart: "10-Feb-27",
    rawEnd: "10-Feb-27",
    crmSanitizerContext: { todaySerial: dec2026, collector: collectorClean },
  });
  const rSent = sanitizeCrmListRow_({
    rowValues: ["Acme", "Retainer", "P7", 3000, 0, ymdToSerialUtc(2027, 1, 1), NO_END_DATE_SERIAL, 0.8, "Open", "Retainer", "", "", "", "", ""],
    rawStart: "1-Jan-27",
    rawEnd: "31-Dec-2050",
    crmSanitizerContext: { todaySerial: dec2026, collector: collectorClean },
  });
  assert.equal(rSame.status, "clean");
  assert.equal(rSent.status, "clean");
  assert.equal(rSent.cells[6], NO_END_DATE_SERIAL);
  assert.equal(collectorClean.size, 0);
});

test("Cat26.2: Actual OR by Status derived start rolling past fixed CRM end triggers auto-correction & alert", () => {
  const collector = new Map();
  const derivedStart = ymdToSerialUtc(2027, 3, 1);
  const fixedEnd = ymdToSerialUtc(2027, 1, 31);
  const res = sanitizeCrmListRow_({
    rowValues: ["Beta Ltd", "Retainer Deal", "RET-1", 4000, 0, derivedStart, fixedEnd, 0.7, "Proposal", "Retainer", "", "", "", "", ""],
    rawStart: "",
    rawEnd: "31-Jan-27",
    f2Mode: "Actual OR by Status",
    startWasDerivedByStatus: true,
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2027, 2, 10), collector },
  });
  assert.ok(res.cells[6] >= res.cells[5]);
  assert.ok(res.issues.includes("derived_start_after_end"));
  assert.equal(collector.size, 1);
  assert.equal(collector.get("ret-1").rawValues.startDate, "(Derived from status)");
});

test("Cat26.3: Unparseable dates (31/02/2027, 12/25/2026, TBC), negative money, and out-of-range likelihood", () => {
  // Impossible day & US order in UK mode
  assert.equal(parseOrRepairCrmDateCell_("31/02/2027").serial, ymdToSerialUtc(2027, 2, 28));
  assert.equal(parseOrRepairCrmDateCell_("31/02/2027").repaired, true);
  assert.equal(parseOrRepairCrmDateCell_("12/25/2026").serial, ymdToSerialUtc(2026, 12, 25));
  assert.equal(parseOrRepairCrmDateCell_("12/25/2026").repairKind, "us_date_order");
  assert.equal(parseOrRepairCrmDateCell_("").blank, true);

  // "TBC" start with derived-end g2Mode (2MonthsForAll) still produces a legal End date so CA4:CO keeps it
  const collector = new Map();
  const tbcRes = sanitizeCrmListRow_({
    rowValues: ["Gamma", "Advisory", "G-1", -500, -100, "", "", 150, "Proposal", "Project", "", "", "", "", ""],
    rawStart: "TBC",
    rawEnd: "",
    rawRevenue: -500,
    rawDirectCosts: -100,
    rawLikelihood: 150,
    g2Mode: "2MonthsForAll",
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2026, 12, 4), collector },
  });
  assert.equal(tbcRes.cells[3], 0);
  assert.equal(tbcRes.cells[4], 0);
  assert.equal(tbcRes.cells[7], 1);
  assert.equal(tbcRes.cells[5], ymdToSerialUtc(2026, 12, 1));
  assert.equal(tbcRes.cells[6], ymdToSerialUtc(2027, 2, 1));
  assert.equal(tbcRes.confidence, "low");
  assert.deepEqual(
    [...tbcRes.issues].sort(),
    ["likelihood_out_of_range", "negative_direct_costs", "negative_revenue", "unparseable_date"].sort()
  );

  // Likelihood 75 (without %) -> 0.75; < 0 -> 0
  const likeRes = sanitizeCrmListRow_({
    rowValues: ["Gamma", "Deal 2", "G-2", 2000, 0, ymdToSerialUtc(2027, 1, 1), ymdToSerialUtc(2027, 1, 31), 75, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Jan-27",
    rawEnd: "31-Jan-27",
    rawLikelihood: "75",
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2026, 12, 4), collector },
  });
  assert.equal(likeRes.cells[7], 0.75);
});

test("Cat26.4: Sticky corrections prevent time-drift and user alternative-date overrides expire when CRM changes", () => {
  const collector1 = new Map();
  const s1 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Build", "ST-1", 10000, 0, ymdToSerialUtc(2027, 12, 1), ymdToSerialUtc(2027, 3, 31), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Dec-27",
    rawEnd: "31-Mar-27",
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2026, 12, 4), collector: collector1 },
  });
  const propsStep1 = buildCrmSanitizerScriptPropUpdates({
    collector: collector1,
    previousScriptProperties: {},
    activeRawFingerprintsByCode: new Map([["st-1", s1.rawFingerprint]]),
  });

  // 11 months later (Nov 2027), raw CRM dates haven't changed -> sticky correction preserves 1-Dec-26..31-Mar-27
  const collector2 = new Map();
  const s2 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Build", "ST-1", 10000, 0, ymdToSerialUtc(2027, 12, 1), ymdToSerialUtc(2027, 3, 31), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Dec-27",
    rawEnd: "31-Mar-27",
    crmSanitizerContext: {
      todaySerial: ymdToSerialUtc(2027, 11, 15),
      scriptProperties: propsStep1.updates,
      parsedProps: parseCrmSanitizerProps(propsStep1.updates),
      collector: collector2,
    },
  });
  assert.equal(s2.cells[5], ymdToSerialUtc(2026, 12, 1));
  assert.equal(s2.cells[6], ymdToSerialUtc(2027, 3, 31));

  // User overrides to 1-Dec-27..31-Mar-28 -> alert clears and override dates apply while raw matches
  const corrKey = buildCrmCorrectionKey("ST-1", s1.rawFingerprint);
  const overrideProps = {
    [CRM_OVERRIDES_PROP_KEY]: JSON.stringify({
      [corrKey]: {
        projectCode: "ST-1",
        rawFingerprint: s1.rawFingerprint,
        startSerial: ymdToSerialUtc(2027, 12, 1),
        endSerial: ymdToSerialUtc(2028, 3, 31),
      },
    }),
  };
  const collector3 = new Map();
  const activeMap3 = new Map();
  const s3 = sanitizeCrmListRow_({
    rowValues: ["Acme", "Build", "ST-1", 10000, 0, ymdToSerialUtc(2027, 12, 1), ymdToSerialUtc(2027, 3, 31), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Dec-27",
    rawEnd: "31-Mar-27",
    crmSanitizerContext: {
      todaySerial: ymdToSerialUtc(2026, 12, 4),
      scriptProperties: overrideProps,
      parsedProps: parseCrmSanitizerProps(overrideProps),
      collector: collector3,
      activeRawFingerprintsByCode: activeMap3,
    },
  });
  assert.equal(s3.cells[5], ymdToSerialUtc(2027, 12, 1));
  assert.equal(s3.cells[6], ymdToSerialUtc(2028, 3, 31));
  assert.equal(collector3.size, 0);

  // When CRM raw dates are fixed/changed -> old override automatically expires
  const propStep4 = buildCrmSanitizerScriptPropUpdates({
    collector: new Map(),
    previousScriptProperties: overrideProps,
    activeRawFingerprintsByCode: new Map([["st-1", "different_fp_now"]]),
  });
  assert.ok(propStep4.clearKeys.includes(CRM_OVERRIDES_PROP_KEY));
});

test("Cat26.5: Confirmed closed-month guard pauses closed-month date edits & new illegal Confirmed jobs, allows revenue-only updates, and stays sticky", () => {
  const closedMeta = extractClosedMonthsFromPerformance({
    fyStartDate: "2026-04-01",
    perfRow2: {
      fy1_months: ["Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Forecast", "Forecast", "Forecast", "Forecast"],
      fy2_months: Array(12).fill("Forecast"),
      fy3_months: Array(12).fill("Forecast"),
    },
  });
  assert.equal(closedMeta.latestClosedYm, "2026-11");
  assert.equal(closedMeta.firstOpenMonthSerial, ymdToSerialUtc(2026, 12, 1));

  const existingPulseJobsByCode = {
    confirmedByCode: new Map([
      ["conf-1", { projectCode: "CONF-1", startSerial: ymdToSerialUtc(2026, 10, 1), endSerial: ymdToSerialUtc(2026, 12, 31) }],
      ["conf-2", { projectCode: "CONF-2", startSerial: ymdToSerialUtc(2027, 1, 1), endSerial: ymdToSerialUtc(2027, 3, 31) }],
    ]),
    pipelineByCode: new Map(),
  };

  // 1) Revenue-only update on existing closed-month Confirmed job CONF-1 -> NOT paused
  const colRev = new Map();
  const revOnly = sanitizeCrmListRow_({
    rowValues: ["Delta", "Ret", "CONF-1", 9500, 0, ymdToSerialUtc(2026, 10, 1), ymdToSerialUtc(2026, 12, 31), 1, "Won", "Retainer", "", "", "", "", ""],
    rawStart: "1-Oct-26",
    rawEnd: "31-Dec-26",
    rawRevenue: 9500,
    isConfirmedCandidate: true,
    crmSanitizerContext: { crmDrives: "PipeAndConf", existingPulseJobsByCode, closedMonthsMeta: closedMeta, collector: colRev },
  });
  assert.equal(revOnly.status, "clean");
  assert.equal(colRev.size, 0);

  // 2) Date change into closed month Nov 2026 on CONF-2 -> paused and reverted to existing 1-Jan-27..31-Mar-27
  const colPause = new Map();
  const pausedExisting = sanitizeCrmListRow_({
    rowValues: ["Delta", "Proj", "CONF-2", 5000, 0, ymdToSerialUtc(2026, 11, 1), ymdToSerialUtc(2027, 2, 28), 1, "Won", "Project", "", "", "", "", ""],
    rawStart: "1-Nov-26",
    rawEnd: "28-Feb-27",
    isConfirmedCandidate: true,
    crmSanitizerContext: { crmDrives: "PipeAndConf", existingPulseJobsByCode, closedMonthsMeta: closedMeta, collector: colPause },
  });
  assert.equal(pausedExisting.status, "paused_closed_month");
  assert.equal(pausedExisting.cells[5], ymdToSerialUtc(2027, 1, 1));
  assert.equal(pausedExisting.cells[6], ymdToSerialUtc(2027, 3, 31));
  const pausedItem = colPause.get("conf-2");
  assert.equal(pausedItem.proposedStartSerial, ymdToSerialUtc(2026, 11, 1));
  assert.equal(pausedItem.proposedEndSerial, ymdToSerialUtc(2027, 2, 28));

  // Verify sticky paused_closed_month keeps pausing on next sync!
  const propPause = { [CRM_CORRECTIONS_PROP_KEY]: JSON.stringify([pausedItem]) };
  const colPause2 = new Map();
  const pausedSticky = sanitizeCrmListRow_({
    rowValues: ["Delta", "Proj", "CONF-2", 5000, 0, ymdToSerialUtc(2026, 11, 1), ymdToSerialUtc(2027, 2, 28), 1, "Won", "Project", "", "", "", "", ""],
    rawStart: "1-Nov-26",
    rawEnd: "28-Feb-27",
    isConfirmedCandidate: true,
    crmSanitizerContext: {
      crmDrives: "PipeAndConf",
      existingPulseJobsByCode,
      closedMonthsMeta: closedMeta,
      scriptProperties: propPause,
      parsedProps: parseCrmSanitizerProps(propPause),
      collector: colPause2,
    },
  });
  assert.equal(pausedSticky.status, "paused_closed_month");
  assert.equal(colPause2.size, 1);

  // 3) Brand-new Confirmed job with illegal date auto-corrected into Nov 2026 -> added to pausedConfirmedCodes
  const pausedCodes = new Set();
  const colNew = new Map();
  const pausedNew = sanitizeCrmListRow_({
    rowValues: ["Epsilon", "New Won", "CONF-NEW", 8000, 0, ymdToSerialUtc(2027, 11, 1), ymdToSerialUtc(2027, 2, 28), 1, "Won", "Project", "", "", "", "", ""],
    rawStart: "1-Nov-27",
    rawEnd: "28-Feb-27",
    isConfirmedCandidate: true,
    crmSanitizerContext: {
      crmDrives: "PipeAndConf",
      todaySerial: ymdToSerialUtc(2026, 12, 4),
      existingPulseJobsByCode,
      closedMonthsMeta: closedMeta,
      pausedConfirmedCodes: pausedCodes,
      collector: colNew,
    },
  });
  assert.equal(pausedNew.status, "paused_closed_month");
  assert.ok(pausedCodes.has("CONF-NEW"));
});

test("Cat26.6: 100% parity between evaluateCRMList and evaluateRelationalCrmDomain + non-admin alert card & single-alert resolution", async () => {
  const { crmList, crmComp, rawHeaders } = makeCrmSeeds();
  const rawDeals = [
    {
      id: "00000000-0000-4000-8000-000000000001",
      sort_order: 1,
      raw_row: ["Client A", "Inverted Deal", "C-101", 12000, 0, "1-Dec-27", "31-Mar-27", 0.6, "Proposal", "Project", "Inbound", "1-Dec-26", "Consulting", "Yes", ""],
    },
    {
      id: "00000000-0000-4000-8000-000000000002",
      sort_order: 2,
      raw_row: ["Client B", "Negative Deal", "C-102", -300, -50, "1-Jan-27", "31-Jan-27", 120, "Proposal", "Project", "Inbound", "1-Dec-26", "Consulting", "Yes", ""],
    },
  ];
  const dataFromCrm = [rawHeaders, ...rawDeals.map((d) => d.raw_row)];

  const grids = {
    DataFromCRM: dataFromCrm,
    CRMList: crmList.map((r) => [...r]),
    CRMComp: crmComp.map((r) => [...r]),
    KeyInfo: [],
    DataChgAlert: [],
    ConfCalcs: [],
    PipeCalcs: [],
  };
  evaluateCRMList(grids);
  evaluateCRMComp(grids);

  const relRes = evaluateRelationalCrmDomain({
    clientName: "TestClient",
    masterBundle: {
      config: { crm_raw_headers: rawHeaders, script_properties: {} },
      crmDeals: rawDeals,
    },
    crmListSeed: crmList.map((r) => [...r]),
    crmCompSeed: crmComp.map((r) => [...r]),
    crmMode: "Pipeline",
  });

  // Verify A4:O5 rows match identically between evaluateCRMList and evaluateRelationalCrmDomain
  assert.deepEqual(grids.CRMList[3].slice(0, 8), relRes.crmListState.aoRows[0].slice(0, 8));
  assert.deepEqual(grids.CRMList[4].slice(0, 8), relRes.crmListState.aoRows[1].slice(0, 8));
  assert.equal(relRes.crmListState.aoRows[1][3], 0);
  assert.equal(relRes.crmListState.aoRows[1][4], 0);
  assert.equal(relRes.crmListState.aoRows[1][7], 1);

  // Verify proactive check output, non-admin visibility, and spreadsheet-free copy
  assert.equal(ADMIN_ONLY_ALERT_TYPES.has("crm_data_auto_corrected"), false);
  const collector = new Map();
  const sA = sanitizeCrmListRow_({
    rowValues: ["Client A", "Inverted Deal", "C-101", 12000, 0, ymdToSerialUtc(2027, 12, 1), ymdToSerialUtc(2027, 3, 31), 0.6, "Proposal", "Project", "", "", "", "", ""],
    rawStart: "1-Dec-27",
    rawEnd: "31-Mar-27",
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2026, 12, 4), collector, crmTool: "HubSpot" },
  });
  const sB = sanitizeCrmListRow_({
    rowValues: ["Client B", "Negative Deal", "C-102", -300, -50, ymdToSerialUtc(2027, 1, 1), ymdToSerialUtc(2027, 1, 31), 1.2, "Proposal", "Project", "", "", "", "", ""],
    rawStart: "1-Jan-27",
    rawEnd: "31-Jan-27",
    rawRevenue: -300,
    rawDirectCosts: -50,
    rawLikelihood: "120%",
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2026, 12, 4), collector, crmTool: "HubSpot" },
  });
  void sA;
  void sB;

  const propUpdates = buildCrmSanitizerScriptPropUpdates({ collector });
  const alerts = await checkCrmIllegalDataCorrections_("TestClient", "master-1", {
    scriptProperties: propUpdates.updates,
  });
  assert.equal(alerts.length, 2);
  for (const al of alerts) {
    const title = getProactiveCardTitle(al, false);
    assert.ok(!/sheet|tab|cell|row|col|gas/i.test(title), `Title leaked spreadsheet term: ${title}`);
    assert.ok(!/sheet|tab|cell|row|col|gas/i.test(al.detail), `Detail leaked spreadsheet term: ${al.detail}`);
  }

  // Verify resolving one alert via resolveSingleProactiveAlertInMemoryAndCache leaves the sibling alert active
  const f = buildPureRelationalPhase9TenantFixture();
  const acId = "12B2zv_2GVq_AC_TEST";
  process.env.AUTOMATION_COMMANDER_SHEET_ID = acId;
  const h1 = "1111111111111111";
  const h2 = "2222222222222222";
  // Compute actual sha256 prefixes for alerts[0] & alerts[1]
  const cryptoMod = await import("crypto");
  const fp0 = cryptoMod.createHash("sha256").update(alerts[0].alertKey).digest("hex").substring(0, 16);
  const fp1 = cryptoMod.createHash("sha256").update(alerts[1].alertKey).digest("hex").substring(0, 16);
  void h1;
  void h2;
  f.tables.alert_memory = [
    {
      id: "00000000-0000-4000-8000-000000000101",
      automation_commander_sheet_id: acId,
      fingerprint_hash: fp0,
      alert_type: "crm_data_auto_corrected",
      client_name: "TestClient",
      alert_summary: alerts[0].heading,
      cached_options_json: "",
      status: "cached",
      ignore_reason: "",
      data_snapshot: JSON.stringify(alerts[0]),
      sheet_row_index: 2,
    },
    {
      id: "00000000-0000-4000-8000-000000000102",
      automation_commander_sheet_id: acId,
      fingerprint_hash: fp1,
      alert_type: "crm_data_auto_corrected",
      client_name: "TestClient",
      alert_summary: alerts[1].heading,
      cached_options_json: "",
      status: "cached",
      ignore_reason: "",
      data_snapshot: JSON.stringify(alerts[1]),
      sheet_row_index: 3,
    },
  ];
  const harness = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  const sheets = await getSheetsClient();
  await resolveSingleProactiveAlertInMemoryAndCache({
    sheets,
    acId,
    clientName: "TestClient",
    alertType: "crm_data_auto_corrected",
    alertKey: alerts[0].alertKey,
    resolution: "Applied custom dates",
    isSystemAuthorized: true,
  });
  const { data: memRows } = await harness.supabase.from("alert_memory").select("*");
  const row0 = memRows.find((r) => r.fingerprint_hash === fp0);
  const row1 = memRows.find((r) => r.fingerprint_hash === fp1);
  assert.equal(row0.status, "accepted");
  assert.equal(row1.status, "cached");
});

test("Cat26.7: Live bug regressions — Pipeline-only CRM mode, existing closed-month Confirmed jobs, serial date display, and View job target", async () => {
  const closedMeta = extractClosedMonthsFromPerformance({
    fyStartDate: "2026-04-01",
    perfRow2: {
      fy1_months: ["Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Actual", "Forecast", "Forecast", "Forecast", "Forecast"],
      fy2_months: Array(12).fill("Forecast"),
      fy3_months: Array(12).fill("Forecast"),
    },
  });

  const sep1 = ymdToSerialUtc(2026, 9, 1);
  const sep21 = ymdToSerialUtc(2026, 9, 21); // 46286
  const mar21 = ymdToSerialUtc(2027, 3, 21); // 46467
  assert.equal(sep21, 46286);
  assert.equal(mar21, 46467);

  const existingJobs = {
    confirmedByCode: new Map([
      ["oppo_keen", { projectCode: "oppo_keen", startSerial: sep1, endSerial: NO_END_DATE_SERIAL }],
      ["conf_open", { projectCode: "CONF_OPEN", startSerial: ymdToSerialUtc(2027, 1, 1), endSerial: ymdToSerialUtc(2027, 3, 31) }],
      ["conf_end_open", { projectCode: "CONF_END_OPEN", startSerial: sep1, endSerial: ymdToSerialUtc(2027, 1, 31) }],
    ]),
    pipelineByCode: new Map([
      ["pipe_1", { projectCode: "PIPE_1", startSerial: ymdToSerialUtc(2027, 1, 1), endSerial: ymdToSerialUtc(2027, 2, 28) }],
    ]),
  };

  // Bug 1a: Pipeline-only client (Get Better scenario) NEVER pauses/alerts against existing Confirmed jobs
  const colPipeOnly = new Map();
  const pipeOnlyRes = sanitizeCrmListRow_({
    rowValues: ["KEEN Footwear", "Phase One", "oppo_keen", 15000, 0, sep21, mar21, 1, "Won", "Project", "", "", "", "", ""],
    rawStart: 46286,
    rawEnd: 46467,
    isConfirmedCandidate: true,
    crmSanitizerContext: {
      crmDrives: "Pipeline",
      crmTool: "Close",
      existingPulseJobsByCode: existingJobs,
      closedMonthsMeta: closedMeta,
      collector: colPipeOnly,
    },
  });
  assert.equal(pipeOnlyRes.status, "clean");
  assert.equal(colPipeOnly.size, 0);

  // Bug 1b: Pipeline job moved into a closed period is used "as is" with zero closed-month pause
  const colPipeMove = new Map();
  const pipeMoveRes = sanitizeCrmListRow_({
    rowValues: ["Pipe Co", "Early Deal", "PIPE_1", 5000, 0, ymdToSerialUtc(2026, 11, 1), ymdToSerialUtc(2026, 12, 31), 0.5, "Proposal", "Project", "", "", "", "", ""],
    rawStart: ymdToSerialUtc(2026, 11, 1),
    rawEnd: ymdToSerialUtc(2026, 12, 31),
    isConfirmedCandidate: false,
    crmSanitizerContext: {
      crmDrives: "Pipeline",
      existingPulseJobsByCode: existingJobs,
      closedMonthsMeta: closedMeta,
      collector: colPipeMove,
    },
  });
  assert.equal(pipeMoveRes.status, "clean");
  assert.equal(pipeMoveRes.cells[5], ymdToSerialUtc(2026, 11, 1));
  assert.equal(colPipeMove.size, 0);

  // Bug 1c: checkCrmIllegalDataCorrections_ filters stale paused_closed_month entry when sharedData.crmMode === "Pipeline"
  const staleFiltered = await checkCrmIllegalDataCorrections_("Get Better", "master-gb", {
    crmMode: "Pipeline",
    scriptProperties: {
      [CRM_CORRECTIONS_PROP_KEY]: JSON.stringify([
        {
          projectCode: "oppo_keen",
          clientName: "KEEN Footwear",
          jobName: "Phase One",
          crmTool: "Close",
          stage: "Confirmed",
          status: "paused_closed_month",
          rawFingerprint: "deadbeef12345678",
          closedMonthLabel: "Sep 2026",
          existingValues: { startDisplay: "1-Sep-26", endDisplay: "No end date" },
          proposedValues: { startDisplay: "21-Sep-26", endDisplay: "21-Mar-27" },
        },
      ]),
    },
  });
  assert.equal(staleFiltered.length, 0);

  // Bug 2a: In PipeAndConf mode, existing Confirmed job ALREADY starting in closed Sep 2026 (1-Sep-26 vs CRM 21-Sep-26) does NOT pause!
  const colAlreadyClosed = new Map();
  const alreadyClosedRes = sanitizeCrmListRow_({
    rowValues: ["KEEN Footwear", "Phase One", "oppo_keen", 15000, 0, sep21, mar21, 1, "Won", "Project", "", "", "", "", ""],
    rawStart: 46286,
    rawEnd: 46467,
    isConfirmedCandidate: true,
    crmSanitizerContext: {
      crmDrives: "PipeAndConf",
      crmTool: "Close",
      existingPulseJobsByCode: existingJobs,
      closedMonthsMeta: closedMeta,
      collector: colAlreadyClosed,
    },
  });
  assert.equal(alreadyClosedRes.status, "clean");
  assert.equal(colAlreadyClosed.size, 0);

  // Bug 2b: In PipeAndConf mode, Confirmed job starting in OPEN Jan 2027 moved into CLOSED Nov 2026 DOES pause
  const colMoveStart = new Map();
  const moveStartRes = sanitizeCrmListRow_({
    rowValues: ["Open Co", "Open Start", "CONF_OPEN", 5000, 0, ymdToSerialUtc(2026, 11, 1), ymdToSerialUtc(2027, 2, 28), 1, "Won", "Project", "", "", "", "", ""],
    rawStart: ymdToSerialUtc(2026, 11, 1),
    rawEnd: ymdToSerialUtc(2027, 2, 28),
    isConfirmedCandidate: true,
    crmSanitizerContext: {
      crmDrives: "PipeAndConf",
      existingPulseJobsByCode: existingJobs,
      closedMonthsMeta: closedMeta,
      collector: colMoveStart,
    },
  });
  assert.equal(moveStartRes.status, "paused_closed_month");
  assert.equal(colMoveStart.size, 1);

  // Bug 2c: Confirmed job with open end Jan 2027 pulled back to closed Nov 2026 DOES pause
  const colMoveEnd = new Map();
  const moveEndRes = sanitizeCrmListRow_({
    rowValues: ["Open Co", "Open End", "CONF_END_OPEN", 5000, 0, sep1, ymdToSerialUtc(2026, 11, 30), 1, "Won", "Project", "", "", "", "", ""],
    rawStart: 46266,
    rawEnd: ymdToSerialUtc(2026, 11, 30),
    isConfirmedCandidate: true,
    crmSanitizerContext: {
      crmDrives: "PipeAndConf",
      existingPulseJobsByCode: existingJobs,
      closedMonthsMeta: closedMeta,
      collector: colMoveEnd,
    },
  });
  assert.equal(moveEndRes.status, "paused_closed_month");
  assert.equal(colMoveEnd.size, 1);

  // Bug 2d: When confirmedStartIgnored is true, moving open start into closed period does NOT pause
  const colIgnoredStart = new Map();
  const ignoredStartRes = sanitizeCrmListRow_({
    rowValues: ["Open Co", "Open Start", "CONF_OPEN", 5000, 0, ymdToSerialUtc(2026, 11, 1), ymdToSerialUtc(2027, 2, 28), 1, "Won", "Project", "", "", "", "", ""],
    rawStart: ymdToSerialUtc(2026, 11, 1),
    rawEnd: ymdToSerialUtc(2027, 2, 28),
    isConfirmedCandidate: true,
    crmSanitizerContext: {
      crmDrives: "PipeAndConf",
      confirmedStartIgnored: true,
      existingPulseJobsByCode: existingJobs,
      closedMonthsMeta: closedMeta,
      collector: colIgnoredStart,
    },
  });
  assert.equal(ignoredStartRes.status, "clean");
  assert.equal(colIgnoredStart.size, 0);

  // Bug 3: Numeric Excel serials format cleanly as D-MMM-YY / "No end date", while unparseable text stays verbatim
  const colSerialFmt = new Map();
  sanitizeCrmListRow_({
    rowValues: ["Num Co", "Serial Swap", "SER-1", 4000, 0, mar21, sep21, 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: 46467,
    rawEnd: 46286,
    crmSanitizerContext: { todaySerial: ymdToSerialUtc(2026, 12, 4), collector: colSerialFmt, crmTool: "Close" },
  });
  assert.equal(colSerialFmt.get("ser-1").rawValues.startDate, "21-Mar-27");
  assert.equal(colSerialFmt.get("ser-1").rawValues.endDate, "21-Sep-26");

  const legacyFmt = await checkCrmIllegalDataCorrections_("Get Better", "master-gb", {
    crmMode: "PipeAndConf",
    scriptProperties: {
      [CRM_CORRECTIONS_PROP_KEY]: JSON.stringify([
        {
          projectCode: "oppo_1",
          clientName: "KEEN Footwear",
          jobName: "Retainer",
          crmTool: "Close",
          stage: "Pipeline",
          status: "auto_corrected",
          rawFingerprint: "abcd1234abcd1234",
          rawValues: { startDate: "46286", endDate: 55153 },
        },
        {
          projectCode: "oppo_2",
          clientName: "Bad Co",
          jobName: "TBC Deal",
          crmTool: "Close",
          stage: "Pipeline",
          status: "auto_corrected",
          rawFingerprint: "efgh1234abcd1234",
          rawValues: { startDate: "TBC", endDate: "31/02/2027" },
        },
      ]),
    },
  });
  assert.equal(legacyFmt[0].rawValues.startDate, "21-Sep-26");
  assert.equal(legacyFmt[0].rawValues.endDate, "No end date");
  assert.equal(legacyFmt[0].metadata.rawValues.startDate, "21-Sep-26");
  assert.equal(legacyFmt[1].rawValues.startDate, "TBC");
  assert.equal(legacyFmt[1].rawValues.endDate, "31/02/2027");

  // Bug 4: getAlertJobTarget handles crm_data_auto_corrected cleanly (never substitutes tenant clientName for job lookup)
  const targetPipe = getAlertJobTarget(
    {
      alertType: "crm_data_auto_corrected",
      clientName: "Rascal Ventures",
      endClientName: "Acme Ltd",
      jobName: "Phase One",
      projectCode: "oppo_123",
      stage: "Pipeline",
      status: "auto_corrected",
      metadata: {
        endClientName: "Acme Ltd",
        jobName: "Phase One",
        projectCode: "oppo_123",
        stage: "Pipeline",
        status: "auto_corrected",
      },
    },
    false,
    { clientName: "Rascal Ventures", clientSheetId: "sb-client-rascal" }
  );
  assert.equal(targetPipe.clientName, "Rascal Ventures");
  assert.equal(targetPipe.endClientName, "Acme Ltd");
  assert.equal(targetPipe.jobName, "Phase One");
  assert.equal(targetPipe.projectCode, "oppo_123");
  assert.equal(targetPipe.tabName, "Pipeline");

  assert.equal(
    getAlertJobTarget(
      {
        alertType: "crm_data_auto_corrected",
        clientName: "Rascal Ventures",
        endClientName: "New Client",
        jobName: "Paused New",
        projectCode: "oppo_new",
        stage: "Confirmed",
        status: "paused_closed_month",
        existingValues: null,
        metadata: { status: "paused_closed_month", existingValues: null, jobName: "Paused New", projectCode: "oppo_new" },
      },
      false,
      { clientName: "Rascal Ventures", clientSheetId: "sb-client-rascal" }
    ),
    null
  );
  assert.equal(getAlertJobTarget({ alertType: "crm_sync_blocked", clientName: "Rascal Ventures" }, false), null);
  assert.equal(getAlertJobTarget({ alertType: "crm_wipe", clientName: "Rascal Ventures" }, false), null);
});

test("Cat26.8: Yearless dates (e.g. '1-Feb' to '1-Apr' and '15-Jan' to '30-Jun-27') infer best year, supersede unparseable fallbacks, and keep parser parity", () => {
  const dec2026 = ymdToSerialUtc(2026, 12, 5);

  // 1) Additional parser formats + Month-Year preservation
  const p1 = parseOrRepairCrmDateCell_("1st Feb", { refSerial: dec2026 });
  assert.equal(p1.valid, true);
  assert.equal(p1.yearless, true);
  assert.equal(p1.serial, ymdToSerialUtc(2027, 2, 1));

  const p2 = parseOrRepairCrmDateCell_("15 January", { refSerial: dec2026 });
  assert.equal(p2.valid, true);
  assert.equal(p2.yearless, true);
  assert.equal(p2.serial, ymdToSerialUtc(2027, 1, 15));

  const p3 = parseOrRepairCrmDateCell_("Feb 1", { refSerial: dec2026 });
  assert.equal(p3.valid, true);
  assert.equal(p3.yearless, true);
  assert.equal(p3.serial, ymdToSerialUtc(2027, 2, 1));

  const p4 = parseOrRepairCrmDateCell_("Jan 15th", { refSerial: dec2026 });
  assert.equal(p4.valid, true);
  assert.equal(p4.yearless, true);
  assert.equal(p4.serial, ymdToSerialUtc(2027, 1, 15));

  const p5Uk = parseOrRepairCrmDateCell_("01/02", { f2Mode: "Actual", refSerial: dec2026 });
  assert.equal(p5Uk.valid, true);
  assert.equal(p5Uk.yearless, true);
  assert.equal(p5Uk.serial, ymdToSerialUtc(2027, 2, 1));

  const p5Us = parseOrRepairCrmDateCell_("02/01", { f2Mode: "Convert US", refSerial: dec2026 });
  assert.equal(p5Us.valid, true);
  assert.equal(p5Us.yearless, true);
  assert.equal(p5Us.serial, ymdToSerialUtc(2027, 2, 1));

  // Ensure Month-Year still parses as clean 1-Nov-26 (not yearless)
  const pMy = parseOrRepairCrmDateCell_("Nov-26", { refSerial: dec2026 });
  assert.equal(pMy.valid, true);
  assert.equal(pMy.repaired, false);
  assert.equal(pMy.yearless, undefined);
  assert.equal(pMy.serial, ymdToSerialUtc(2026, 11, 1));

  // 2) Beyond the Blueprint Example 1: "1-Feb" to "1-Apr" on 5-Dec-26 -> 1-Feb-27 to 1-Apr-27
  // Must ignore mismatched existingPulseJob fallback (1-Dec-26..31-Dec-26) AND supersede legacy unparseable_date sticky entry
  const existingPulse = {
    confirmedByCode: new Map(),
    pipelineByCode: new Map([
      ["hb-1", { projectCode: "hb-1", startSerial: ymdToSerialUtc(2026, 12, 1), endSerial: ymdToSerialUtc(2026, 12, 31) }],
      ["mod-1", { projectCode: "mod-1", startSerial: ymdToSerialUtc(2027, 6, 1), endSerial: ymdToSerialUtc(2027, 6, 30) }],
    ]),
  };
  const legacyStickyProps = {
    [CRM_CORRECTIONS_PROP_KEY]: JSON.stringify([
      {
        projectCode: "hb-1",
        rawFingerprint: sanitizeCrmListRow_({
          rowValues: ["Hab Law", "Coaching", "hb-1", 10000, 0, "", "", 0.5, "Open", "Project", "", "", "", "", ""],
          rawStart: "1-Feb",
          rawEnd: "1-Apr",
          crmSanitizerContext: { todaySerial: dec2026 },
        }).rawFingerprint,
        issues: ["unparseable_date"],
        appliedStartSerial: ymdToSerialUtc(2026, 12, 1),
        appliedEndSerial: ymdToSerialUtc(2026, 12, 31),
        confidence: "low",
        refSerial: dec2026,
      },
      {
        projectCode: "mod-1",
        rawFingerprint: sanitizeCrmListRow_({
          rowValues: ["Modulr", "Team coaching", "mod-1", 50000, 0, "", 46568, 0.1, "Open", "Project", "", "", "", "", ""],
          rawStart: "15-Jan",
          rawEnd: "30-Jun-27",
          crmSanitizerContext: { todaySerial: dec2026 },
        }).rawFingerprint,
        issues: ["unparseable_date"],
        appliedStartSerial: ymdToSerialUtc(2027, 6, 1),
        appliedEndSerial: ymdToSerialUtc(2027, 6, 30),
        confidence: "low",
        refSerial: dec2026,
      },
    ]),
  };

  const colBtb = new Map();
  const resHb = sanitizeCrmListRow_({
    rowValues: ["Hab Law", "Coaching", "hb-1", 10000, 0, "", "", 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Feb",
    rawEnd: "1-Apr",
    crmSanitizerContext: {
      todaySerial: dec2026,
      existingPulseJobsByCode: existingPulse,
      scriptProperties: legacyStickyProps,
      parsedProps: parseCrmSanitizerProps(legacyStickyProps),
      collector: colBtb,
      crmTool: "Excel",
    },
  });
  assert.equal(resHb.cells[5], ymdToSerialUtc(2027, 2, 1));
  assert.equal(resHb.cells[6], ymdToSerialUtc(2027, 4, 1));
  assert.equal(resHb.confidence, "high");
  assert.deepEqual(resHb.issues, ["missing_year"]);
  const itemHb = colBtb.get("hb-1");
  assert.ok(itemHb.alternatives.length >= 2);
  assert.equal(itemHb.rawValues.startDate, "1-Feb");
  assert.equal(itemHb.rawValues.endDate, "1-Apr");

  // 3) Beyond the Blueprint Example 2: "15-Jan" to "30-Jun-27" -> 15-Jan-27 to 30-Jun-27
  const resMod = sanitizeCrmListRow_({
    rowValues: ["Modulr", "Team coaching", "mod-1", 50000, 0, "", 46568, 0.1, "Open", "Project", "", "", "", "", ""],
    rawStart: "15-Jan",
    rawEnd: "30-Jun-27",
    crmSanitizerContext: {
      todaySerial: dec2026,
      existingPulseJobsByCode: existingPulse,
      scriptProperties: legacyStickyProps,
      parsedProps: parseCrmSanitizerProps(legacyStickyProps),
      collector: colBtb,
      crmTool: "Excel",
    },
  });
  assert.equal(resMod.cells[5], ymdToSerialUtc(2027, 1, 15));
  assert.equal(resMod.cells[6], ymdToSerialUtc(2027, 6, 30));
  assert.equal(resMod.confidence, "high");
  assert.deepEqual(resMod.issues, ["missing_year"]);
  const itemMod = colBtb.get("mod-1");
  assert.ok(itemMod.alternatives.some((a) => a.startIso === "2026-01-15" && a.endIso === "2027-06-30"));

  // Once upgraded to missing_year, sticky entry preserves 1-Feb-27..1-Apr-27 even 11 months later
  const upgradedProps = buildCrmSanitizerScriptPropUpdates({
    collector: colBtb,
    previousScriptProperties: legacyStickyProps,
    activeRawFingerprintsByCode: new Map([
      ["hb-1", resHb.rawFingerprint],
      ["mod-1", resMod.rawFingerprint],
    ]),
  });
  const colLater = new Map();
  const resHbLater = sanitizeCrmListRow_({
    rowValues: ["Hab Law", "Coaching", "hb-1", 10000, 0, "", "", 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Feb",
    rawEnd: "1-Apr",
    crmSanitizerContext: {
      todaySerial: ymdToSerialUtc(2027, 11, 15),
      scriptProperties: upgradedProps.updates,
      parsedProps: parseCrmSanitizerProps(upgradedProps.updates),
      collector: colLater,
      crmTool: "Excel",
    },
  });
  assert.equal(resHbLater.cells[5], ymdToSerialUtc(2027, 2, 1));
  assert.equal(resHbLater.cells[6], ymdToSerialUtc(2027, 4, 1));

  // 4) Cross-year pair "1-Nov" to "31-Mar" on 5-Dec-26 -> in-progress 1-Nov-26 to 31-Mar-27
  const crossBoth = sanitizeCrmListRow_({
    rowValues: ["Cross Co", "Span", "CR-1", 8000, 0, "", "", 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Nov",
    rawEnd: "31-Mar",
    crmSanitizerContext: { todaySerial: dec2026, collector: new Map() },
  });
  assert.equal(crossBoth.cells[5], ymdToSerialUtc(2026, 11, 1));
  assert.equal(crossBoth.cells[6], ymdToSerialUtc(2027, 3, 31));

  // 5) Start has year, end yearless: "1-Nov-26" to "31-Mar" -> 1-Nov-26 to 31-Mar-27
  const endYl = sanitizeCrmListRow_({
    rowValues: ["Cross Co", "Span 2", "CR-2", 8000, 0, ymdToSerialUtc(2026, 11, 1), "", 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Nov-26",
    rawEnd: "31-Mar",
    crmSanitizerContext: { todaySerial: dec2026, collector: new Map() },
  });
  assert.equal(endYl.cells[5], ymdToSerialUtc(2026, 11, 1));
  assert.equal(endYl.cells[6], ymdToSerialUtc(2027, 3, 31));

  // 6) Start yearless, explicit end earlier in calendar year: "1-Feb" to "31-Jan-27" -> 1-Feb-26 to 31-Jan-27
  const startPrevYear = sanitizeCrmListRow_({
    rowValues: ["Prior Co", "Annual", "PR-1", 12000, 0, "", ymdToSerialUtc(2027, 1, 31), 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Feb",
    rawEnd: "31-Jan-27",
    crmSanitizerContext: { todaySerial: dec2026, collector: new Map() },
  });
  assert.equal(startPrevYear.cells[5], ymdToSerialUtc(2026, 2, 1));
  assert.equal(startPrevYear.cells[6], ymdToSerialUtc(2027, 1, 31));

  // 7) Months end mode with yearless start: rawStart="1-Feb", rawEnd=3, g2Mode="Months" -> 1-Feb-27 to 30-Apr-27
  const monthsRes = sanitizeCrmListRow_({
    rowValues: ["Months Co", "Three M", "MO-1", 6000, 0, "", "", 0.5, "Open", "Project", "", "", "", "", ""],
    rawStart: "1-Feb",
    rawEnd: 3,
    g2Mode: "Months",
    crmSanitizerContext: { todaySerial: dec2026, collector: new Map() },
  });
  assert.equal(monthsRes.cells[5], ymdToSerialUtc(2027, 2, 1));
  assert.equal(monthsRes.cells[6], ymdToSerialUtc(2027, 4, 30));

  // 8) 100% evaluator parity between evaluateCRMList and evaluateRelationalCrmDomain
  const { crmList, crmComp, rawHeaders } = makeCrmSeeds();
  const rawDeals = [
    {
      id: "00000000-0000-4000-8000-000000000011",
      sort_order: 1,
      raw_row: ["Hab Law", "Coaching", "hb-1", 10000, 0, "1-Feb", "1-Apr", 0.5, "Open", "Project", "Inbound", "", "Consulting", "Yes", ""],
    },
    {
      id: "00000000-0000-4000-8000-000000000012",
      sort_order: 2,
      raw_row: ["Modulr", "Team coaching", "mod-1", 50000, 0, "15-Jan", "30-Jun-27", 0.1, "Open", "Project", "Inbound", "", "Consulting", "Yes", ""],
    },
  ];
  const grids = {
    DataFromCRM: [rawHeaders, ...rawDeals.map((d) => d.raw_row)],
    CRMList: crmList.map((r) => [...r]),
    CRMComp: crmComp.map((r) => [...r]),
    KeyInfo: [],
    DataChgAlert: [],
    ConfCalcs: [],
    PipeCalcs: [],
  };
  evaluateCRMList(grids, { crmSanitizerContext: { todaySerial: dec2026 } });
  evaluateCRMComp(grids);

  const relRes = evaluateRelationalCrmDomain({
    clientName: "Beyond the Blueprint",
    masterBundle: {
      config: { crm_raw_headers: rawHeaders, script_properties: {} },
      crmDeals: rawDeals,
    },
    crmListSeed: crmList.map((r) => [...r]),
    crmCompSeed: crmComp.map((r) => [...r]),
    crmMode: "Pipeline",
    crmSanitizerContext: { todaySerial: dec2026 },
  });

  assert.deepEqual(grids.CRMList[3].slice(0, 8), relRes.crmListState.aoRows[0].slice(0, 8));
  assert.deepEqual(grids.CRMList[4].slice(0, 8), relRes.crmListState.aoRows[1].slice(0, 8));
  assert.equal(relRes.crmListState.aoRows[0][5], ymdToSerialUtc(2027, 2, 1));
  assert.equal(relRes.crmListState.aoRows[0][6], ymdToSerialUtc(2027, 4, 1));
  assert.equal(relRes.crmListState.aoRows[1][5], ymdToSerialUtc(2027, 1, 15));
  assert.equal(relRes.crmListState.aoRows[1][6], ymdToSerialUtc(2027, 6, 30));
});
