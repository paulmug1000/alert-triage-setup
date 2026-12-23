import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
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

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { computeContractorCashScheduleFromEntries } = await import("../../services/calcEngine/jobVectors.js");
const { computeBudgetModel } = await import("../../services/calcEngine/outgoingsCalc.js");
const {
  applyNormalizedCellWrite_,
  writeVirtualGridCell_,
} = await import("../../services/relationalWorkspaceService.js");
const { projectNbToFindRecordToGrid } = await import("../../services/relationalInputsService.js");
const { projectRelationalModelToTabGrid } = await import("../../services/relationalJobsService.js");
const { saveVariableRetainerSeriesDirect } = await import("../../services/relationalRetainersService.js");
const { createTriageJobDirect } = await import("../../services/relationalTriageService.js");
const { NativeGridTab } = await import("./helpers/nativeGridWorkspace.mjs");
const { pullNativeCrmDeals } = await import("../../services/nativeCrmPullService.js");
const { isDateMatchJs_ } = await import("../../services/importTools.js");
const { formatVariableRetainerTag } = await import("../../utils/helpers.js");

const SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../services");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsBooks: extraOpts.sheetsBooks || {},
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
}

test("Cat21.1 (A1-C1): computeContractorCashScheduleFromEntries maps 1-indexed fy_index (1..3) and colIdxForMonth36 correctly", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  // monthly_amounts only (no monthly_ym_amounts), matching parseOutgoingsTabToItems
  const outgoingItems = [
    {
      id: "og-1",
      sheet_row_num: 13,
      name: "Contractor FY",
      vat_applicable: "Yes",
      monthly_amounts: {
        "6": 1000,   // FY1 M1 (col G -> index 0)
        "21": 2000,  // FY2 M1 (col V -> index 12)
        "36": 3000,  // FY3 M1 (col AK -> index 24)
      },
    },
  ];
  // fy_index: 1..3 (1-indexed!), no period_ym
  const contractorEntries = [
    { outgoing_item_id: "og-1", sheet_row_num: 13, fy_index: 1, month_index: 0, block_order: 0, external_app_id: "b-1", amount: 1000, payment_date: "2025-04-15" },
    { outgoing_item_id: "og-1", sheet_row_num: 13, fy_index: 2, month_index: 0, block_order: 0, external_app_id: "b-2", amount: 2000, payment_date: "2026-04-15" },
    { outgoing_item_id: "og-1", sheet_row_num: 13, fy_index: 3, month_index: 0, block_order: 0, external_app_id: "b-3", amount: 3000, payment_date: "2027-04-15" },
  ];

  const { contractorCashByMonth } = computeContractorCashScheduleFromEntries({
    contractorEntries,
    outgoingItems,
    tenantKeyInfo: { vat_rate: 0.2 },
    fyCalendar,
  });

  assert.equal(contractorCashByMonth[0], 1200, "FY1 M1 must resolve col 6 (1000 * 1.2)");
  assert.equal(contractorCashByMonth[12], 2400, "FY2 M1 must resolve col 21 (2000 * 1.2)");
  assert.equal(contractorCashByMonth[24], 3600, "FY3 M1 must resolve col 36 (3000 * 1.2)");
});

test("Cat21.2 (A1-C2): computeBudgetModel reads keys[0] & canonical payroll_tax_tables keys (incl explicit 0% rates)", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const tenantKeyInfo = {
    fy_start_date: "2025-04-01",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    payroll_tax_tables: {
      // First year column (KeyInfo!B:C): 0% ER NIC & 0% Pension (non-UK or custom table)
      "24": {
        erNicSecondaryThreshold: 758,
        erNicRateAboveSt: 0,
        pensionMinThreshold: 520,
        pensionMaxThreshold: 4189,
        pensionErRate: 0,
      },
      // Later year column (would wrongly inflate to 5797.52 if keys[length - 1] were picked)
      "25": {
        erNicSecondaryThreshold: 417,
        erNicRateAboveSt: 0.15,
        pensionMinThreshold: 520,
        pensionMaxThreshold: 4189,
        pensionErRate: 0.03,
      },
    },
  };
  const budgetItems = [
    {
      section_key: "salary",
      sheet_row_num: 58,
      name: "Senior Dev",
      equiv_salary: 60000,
      start_date: "2025-04-01",
      end_date: "2028-03-31",
      delivery_pct: 0,
      monthly_amounts: {},
    },
  ];
  const res = computeBudgetModel({
    budgetItems,
    tenantKeyInfo,
    fyCalendar,
    nbToFindResult: null,
  });

  // 60000 / 12 = 5000 with 0% ER NIC and 0% ER pension (not UK 25/26 5797.52)
  assert.equal(Math.round(res.salaryItemMonthlyByRow.get(58)[0] * 100) / 100, 5000);
});

test("Cat21.3 (A2-C1): saveVariableRetainerSeriesDirect isolates null-row pure_relational series months without cross-month duplication", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const seriesId = makeSyntheticUuid(9210);
  const jobIds = [makeSyntheticUuid(9211), makeSyntheticUuid(9212), makeSyntheticUuid(9213)];
  const months = [
    { start: "1-Jan-26", end: "31-Jan-26", jobName: "VarRet - Jan 26", ym: "2026-01" },
    { start: "1-Feb-26", end: "28-Feb-26", jobName: "VarRet - Feb 26", ym: "2026-02" },
    { start: "1-Mar-26", end: "31-Mar-26", jobName: "VarRet - Mar 26", ym: "2026-03" },
  ];
  const tag = formatVariableRetainerTag({
    seriesName: "VarRet",
    baseRev: 1000,
    baseDC: 200,
    endDate: "31-Mar-26",
    sendDay: 28,
  });

  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      series_key: `vr::${f.clientName}::VarRet`,
      series_type: "variable",
      customer_name: "VarClient",
      job_name: "VarRet",
      end_date: "31-Mar-26",
      no_end_date: false,
      invoice_send_day: 28,
      base_revenue: 1000,
      base_direct_costs: 200,
    },
  ];
  f.tables.pulse_jobs = months.map((m, idx) => ({
    id: jobIds[idx],
    client_id: f.clientId,
    client_name: f.clientName,
    tab_type: "confirmed",
    sheet_row_num: null,
    sheet_child_row_count: 0,
    customer_name: "VarClient",
    job_name: m.jobName,
    job_type: "Retainer",
    vat_applicable: "Yes",
    start_date: m.start,
    end_date: m.end,
    revenue: 1000 + idx * 100,
    direct_costs: 200,
    uneven_split: tag,
    retainer_series_id: seriesId,
    is_job_costing: false,
    raw_scalars: {
      "0": "VarClient",
      "1": m.jobName,
      "30": tag,
      "32": String(1000 + idx * 100),
      "33": "200",
      "34": "Yes",
      "35": "Retainer",
      "37": m.start,
      "38": m.end,
    },
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
    extra_fields: {},
  }));
  f.tables.pulse_job_invoices = [];
  f.tables.pulse_job_expenses = [];

  const h = makeStrictHarness(f);
  const saveRes = await saveVariableRetainerSeriesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      jobUuid: jobIds[0],
      retainerSeriesId: seriesId,
      client: "VarClient",
      jobName: "VarRet",
      originalClient: "VarClient",
      originalSeriesName: "VarRet",
      revenue: 1000,
      directCosts: 200,
      vat: "Yes",
      endDate: "2026-03-31",
      sendDay: 28,
      varMonthForecasts: [
        { rowNumber: 2, monthKey: "2026-01", revenue: "1500", origRevenue: "1000", directCosts: "200", origDirectCosts: "200" },
        { rowNumber: 2, monthKey: "2026-02", revenue: "1100", origRevenue: "1100", directCosts: "200", origDirectCosts: "200" },
        { rowNumber: 2, monthKey: "2026-03", revenue: "2500", origRevenue: "1200", directCosts: "200", origDirectCosts: "200" },
      ],
      invoices: [
        { amount: "1500", ref: "INV-JAN", sendDate: "2026-01-28", days: "30", status: "Sent", monthRowNumber: 2, monthKey: "2026-01" },
        { amount: "2500", ref: "INV-MAR", sendDate: "2026-03-28", days: "30", status: "Sent", monthRowNumber: 2, monthKey: "2026-03" },
      ],
      directExpenses: [
        { desc: "Feb Bill", amount: "450", vat: "Yes", recDate: "2026-02-15", days: "30", status: "Received", monthRowNumber: 2, monthKey: "2026-02" },
      ],
    },
  });

  assert.equal(saveRes.handled, true);
  assert.equal(saveRes.success, true, saveRes.error || JSON.stringify(saveRes));

  const savedInvs = h.supabase.__getRows("pulse_job_invoices").filter((r) => r.client_id === f.clientId);
  const janInvs = savedInvs.filter((r) => r.job_id === jobIds[0]);
  const febInvs = savedInvs.filter((r) => r.job_id === jobIds[1]);
  const marInvs = savedInvs.filter((r) => r.job_id === jobIds[2]);
  assert.equal(janInvs.length, 1);
  assert.equal(janInvs[0].invoice_ref, "INV-JAN");
  assert.equal(febInvs.filter((r) => r.invoice_ref === "INV-JAN" || r.invoice_ref === "INV-MAR").length, 0, "Feb must not receive Jan or Mar invoices");
  assert.equal(marInvs.length, 1);
  assert.equal(marInvs[0].invoice_ref, "INV-MAR");

  const savedExps = h.supabase.__getRows("pulse_job_expenses").filter((r) => r.client_id === f.clientId);
  assert.equal(savedExps.filter((r) => r.job_id === jobIds[0]).length, 0);
  assert.equal(savedExps.filter((r) => r.job_id === jobIds[1]).length, 1);
  assert.equal(savedExps.filter((r) => r.job_id === jobIds[1])[0].description, "Feb Bill");
  assert.equal(savedExps.filter((r) => r.job_id === jobIds[2]).length, 0);

  const savedJobs = h.supabase.__getRows("pulse_jobs").filter((r) => r.client_id === f.clientId);
  const jobMap = new Map(savedJobs.map((j) => [j.id, j]));
  assert.equal(jobMap.get(jobIds[0]).revenue, 1500);
  assert.equal(jobMap.get(jobIds[2]).revenue, 2500);
});

test("Cat21.4 (A2-C2): writeCellToProjectedGrid_ escapes literal '=...' and blocks dangerous functions in formulasGrid while keeping '=IMPORTRANGE' active", () => {
  const targetObj = {};
  const formulaObj = {};
  applyNormalizedCellWrite_(targetObj, formulaObj, "0:0", "Confirmed", 1, 0, "'=Acme & Co");
  applyNormalizedCellWrite_(targetObj, formulaObj, "0:1", "Confirmed", 1, 1, '=HYPERLINK("https://evil.test","click")');

  const projJobs = projectRelationalModelToTabGrid({
    tabName: "Confirmed",
    headerRow: ["Client", "Job", "Project code"],
    jobs: [
      {
        id: "j-1",
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        customer_name: targetObj["0:0"],
        job_name: targetObj["0:1"],
        raw_scalars: { "0": targetObj["0:0"], "1": targetObj["0:1"] },
        custom_formulas: { "0:2": '=IMPORTRANGE("abc","A1")' },
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
        extra_fields: {},
      },
    ],
    invoices: [],
    expenses: [],
    periods: [],
  });

  assert.equal(projJobs.valuesGrid[1][0], "=Acme & Co");
  assert.equal(projJobs.formulasGrid[1][0], "'=Acme & Co", "Escaped literal must stay quote-escaped in formulasGrid");
  assert.equal(projJobs.formulasGrid[1][1], '\'=HYPERLINK("https://evil.test","click")', "Neutralized dangerous formula must stay quote-escaped in formulasGrid");
  assert.equal(projJobs.formulasGrid[1][2], '=IMPORTRANGE("abc","A1")', "Legitimate IMPORTRANGE formula must remain active");

  // Direct defense-in-depth check on relationalInputsService projector
  const projNb = projectNbToFindRecordToGrid({
    record: {
      raw_cells: { "2:6": '=IMPORTXML("https://evil.test","//a")' },
      custom_formulas: { "3:6": '=HYPERLINK("https://evil.test","x")', "4:6": "=SUM(G10:G12)" },
      cell_notes: {},
    },
    baseValuesGrid: Array.from({ length: 10 }, () => Array(10).fill("")),
  });
  assert.equal(projNb.formulasGrid[2][6], '\'=IMPORTXML("https://evil.test","//a")');
  assert.equal(projNb.formulasGrid[3][6], '\'=HYPERLINK("https://evil.test","x")');
  assert.equal(projNb.formulasGrid[4][6], "=SUM(G10:G12)");

  // Sanity check writeVirtualGridCell_ preserves explicit quote escape cleanly
  const vg = [["A"], [""]];
  const fg = [["A"], [""]];
  writeVirtualGridCell_(vg, fg, "Confirmed", 1, 0, '=IMPORTDATA("https://evil.test")');
  assert.equal(fg[1][0], '\'=IMPORTDATA("https://evil.test")');
});

test("Cat21.5 (A3-C1): createTriageJobDirect propagates createFixedRetainerJobDirect validation failure instead of returning success: true", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  makeStrictHarness(f);

  const res = await createTriageJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    option: {
      newJobData: {
        projectType: "Retainer",
        clientName: "Acme Ltd",
        jobName: "Monthly Retainer",
        revenue: "2000",
        directCosts: "0",
        vatYesNo: "Yes",
        startDate: "2026-06-01",
        endDate: "2026-01-01", // invalid: end < start
      },
    },
    alert: { type: "invoice", sheetName: "InvComp" },
  });

  assert.equal(res.handled, true);
  assert.equal(res.success, false, "Must propagate validation failure instead of returning fake success: true");
  assert.ok(res.error, "Validation error message must be present");
});

test("Cat21.6 (A3-C2): writeOutgoingsExpenseDirect unconditionally commits Outgoings/OutgNotes projection regardless of cosNoteChanged", () => {
  const src = readModuleFamilySource(path.resolve(SERVICES_DIR, ".."), "services/relationalWorkspaceInputsService.js");
  const startIdx = src.indexOf("export async function writeOutgoingsExpenseDirect(");
  const endIdx = src.indexOf("export async function updatePartPaidDateDirect(", startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const body = src.slice(startIdx, endIdx);
  assert.ok(
    /await recomputeMakingUpCosNotesForCols_[\s\S]*?await commitDirectRelationalProjectionToEngine_\(sbCtx,\s*\["Outgoings",\s*"OutgNotes"\]/.test(body),
    "writeOutgoingsExpenseDirect must unconditionally await commitDirectRelationalProjectionToEngine_"
  );
  assert.equal(
    /if\s*\(\s*cosNoteChanged\s*\)/.test(body),
    false,
    "Must not gate Outgoings/OutgNotes engine commit on cosNoteChanged"
  );
});

test("Cat21.7 (B1-C1): NativeGridTab.moveRows remaps cross-row and range formulas across moved and unmoved rows while skipping quoted literals", () => {
  const valuesGrid = Array.from({ length: 30 }, (_, r0) => [r0 === 0 ? "Client" : `Row_${r0 + 1}`, ""]);
  const formulasGrid = Array.from({ length: 30 }, (_, r0) => [r0 === 0 ? "Client" : `Row_${r0 + 1}`, ""]);
  // Row 18 (idx 17): parent value formula referencing range 18..24 (inside 6..24 shift band) and 18..26 (spanning unmoved 26)
  formulasGrid[17][1] = "=SUM(A18:A24)+SUM(A18:A26)";
  // Row 20 (idx 19): child referencing parent row 18 + self row 20 + absolute $AG$18 + cross-sheet KeyInfo!B20 + quoted literal
  formulasGrid[19][1] = '=IF(AP20="",AG18+$AG$18+KeyInfo!B20,"Item A20")';
  // Row 25 (idx 24): blank row at bottom being moved up to destination row 6
  formulasGrid[24][1] = "=A25";
  // Row 27 (idx 26): below src row 25, referencing row 20 and row 25
  formulasGrid[26][1] = "=AG20+AG25+AG27";

  const notesGrid = { "19:1": "child note", "24:1": "moved note" };
  const tab = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid,
    formulasGrid,
    notesGrid,
    sheetId: 1,
    isRemote: false,
  });

  // Move row 25 (1 row) up to row 6 -> rows 6..24 shift down by +1; row 25 becomes row 6; row 26 & 27 stay 26 & 27
  tab.moveRows(25, 1, 6);

  assert.equal(tab.formulasGrid[5][1], "=A6", "Moved row 25 self-ref becomes row 6");
  assert.equal(
    tab.formulasGrid[18][1],
    "=SUM(A19:A25)+SUM(A19:A26)",
    "Shifted row 18 (now row 19) remaps range end 24->25 while unmoved 26 stays 26"
  );
  assert.equal(
    tab.formulasGrid[20][1],
    '=IF(AP21="",AG19+$AG$18+KeyInfo!B20,"Item A20")',
    "Shifted child row 20 (now row 21) remaps AP20->AP21 and cross-row AG18->AG19 while preserving $AG$18, KeyInfo!B20, and quoted string literal"
  );
  assert.equal(
    tab.formulasGrid[26][1],
    "=AG21+AG6+AG27",
    "Unmoved row 27 remaps references to moved rows (AG20->AG21, AG25->AG6, AG27 unchanged)"
  );
  assert.equal(tab.notesGrid["20:1"], "child note");
  assert.equal(tab.notesGrid["5:1"], "moved note");
});

test("Cat21.8 (B2-C1): runPureCrmSequenceDirect treats blocked/syncBlocked without blockInfo as hard error and halts reconciliation", () => {
  const src = fs.readFileSync(path.join(SERVICES_DIR, "automators/pureCrmAutomatorService.js"), "utf8");
  const fnIdx = src.indexOf("export async function runPureCrmSequenceDirect(");
  assert.ok(fnIdx > 0);
  const body = src.slice(fnIdx, fnIdx + 9000);
  assert.ok(
    body.includes("let crmHardBlockedError = null;") &&
    body.includes("else if (pullRes?.blocked || pullRes?.syncBlocked)") &&
    body.includes("else if (crmHardBlockedError)"),
    "runPureCrmSequenceDirect must branch separately for hard circuit breakers lacking blockInfo so isSuccess becomes false and reconciliation is skipped"
  );
});

test("Cat21.9 (B2-C2): pullNativeCrmDeals aborts external Excel & Google Sheet bridges when reconciled.aborted is true", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.tenant_key_info[0].crm_tool = "Excel";
  const kiGrid = Array.from({ length: 45 }, () => Array(25).fill(""));
  kiGrid[7][16] = "Excel"; // KeyInfo!Q8
  kiGrid[35][23] = "drive123"; // X36
  kiGrid[36][23] = "file123";  // X37
  kiGrid[37][23] = "Pipeline"; // X38
  kiGrid[39][23] = "1";        // X40
  kiGrid[40][23] = "Client,Job,Value,Start,End,Status"; // X41
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: kiGrid,
      data_chg_alert_grid: [],
      crm_google_bridge_grid: [],
      crm_excel_bridge_grid: [],
    },
  ];

  makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    clientMode: "supabase",
    phase9CalcMode: "pure_relational",
    connectorPullMode: "native",
  };

  const payload = {
    values: [
      ["Client", "Job", "Value", "Start", "End", "Status"],
      ["Acme", "Build", 1000, "01/01/2026", "31/01/2026", "Pipeline"],
    ],
  };
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  });

  await assert.rejects(
    () =>
      pullNativeCrmDeals(ctx, {
        tokenOverride: { accessToken: "fake-excel-token" },
        fetchImpl: mockFetch,
        persistToDb: false,
        keyInfoOverride: kiGrid,
        bridgeGridOverride: [
          ["WrongCol1", "WrongCol2"], // Missing 'System ID (Do Not Edit)'
          ["old1", "old2"],
        ],
      }),
    /Bridge headers.*missing|reconciliation aborted/i
  );

  // Also confirm both fetchExternalGoogleSheetCrm_ and fetchExternalExcelCrm_ guard reconciled?.aborted
  const crmPullSrc = fs.readFileSync(path.join(SERVICES_DIR, "nativeCrmPullService.js"), "utf8");
  const abortedThrows = crmPullSrc.match(/if\s*\(\s*reconciled\?\.aborted\s*\)\s*\{[\s\S]*?throw new Error\(/g) || [];
  assert.equal(abortedThrows.length, 2, "Both Google Sheets and Excel bridge pulls must throw when reconciled?.aborted is true");
});

test("Cat21.10 (B2-C3): isDateMatchJs_ matches TimeComp Row 4 Excel serial dates against month strings", () => {
  // 46023 = 2026-01-01
  assert.equal(isDateMatchJs_(46023, "Jan 2026"), true);
  assert.equal(isDateMatchJs_("46023", "January 2026"), true);
  assert.equal(isDateMatchJs_(46023, "Jan 26"), true);
  assert.equal(isDateMatchJs_(46023, "Feb 2026"), false);
  assert.equal(isDateMatchJs_("Jan 2026", "Jan 26"), true);
});
