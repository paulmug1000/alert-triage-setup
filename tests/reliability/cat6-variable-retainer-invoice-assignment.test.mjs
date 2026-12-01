import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
} from "./fixtures/format-v2-snapshots.mjs";

const { getRetainerRowMonthLabel } = await import("../../utils/helpers.js");
const {
  groupAssignmentJobsForDisplay,
  toAssignmentMonthKey,
  getVisibleVarSeriesMonths,
} = await import("../../utils/jobItemsHelpers.js");
const {
  mergePreservedJobExtraFields_,
  assignInvoiceToJobDirect,
  updateInvoiceSlotDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  sortAssignmentJobsByRelevance_,
  handleGetInvoiceJobs,
} = await import("../../services/workspaces.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateClientNativeCalcCache } = await import("../../services/nativeClientCalcService.js");

test("getRetainerRowMonthLabel prefers period startDate over shifted sentDate for variable retainers and single-month rows", () => {
  // Reproduces Incredibble Yondr Editorial Nov 2026 where AR53 was 28-Dec-26 while AJ53 was 01-Nov-26
  const novVarRow = {
    startDate: "01-Nov-26",
    endDate: "30-Nov-26",
    invoiceSlots: [{ sentDate: "28-Dec-26" }],
    isVariableRetainer: true,
  };
  assert.equal(getRetainerRowMonthLabel(novVarRow, 0), "Nov-26");

  // Single-month row even without isVariableRetainer flag
  const singleMonthRow = {
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    invoiceSlots: [{ sentDate: "2026-12-28" }],
  };
  assert.equal(getRetainerRowMonthLabel(singleMonthRow, 0), "Nov-26");

  // Parent job carrying isVariableRetainer
  const childWithParentVar = {
    startDate: "01-Nov-27",
    invoiceSlots: [{ sentDate: "30-Nov-26" }],
  };
  assert.equal(
    getRetainerRowMonthLabel(childWithParentVar, 1, { isVariableRetainer: true }),
    "Nov-27"
  );

  // Fixed retainer child row (blank startDate) derives month from invoiceSlots[0].sentDate
  const fixedChild = {
    startDate: "",
    endDate: "",
    invoiceSlots: [{ sentDate: "30-Nov-26" }],
  };
  assert.equal(getRetainerRowMonthLabel(fixedChild, 0, { isRetainer: true }), "Nov-26");
});

test("mergePreservedJobExtraFields_ preserves _externalLinks and underscore metadata across slot reconciles and supports selective revenue unlinking", () => {
  const existing = {
    _externalLinks: {
      revenue: { sheetName: "Yondr 2026", cellRef: "F184", spreadsheetId: "ext-1" },
      directCosts: { sheetName: "Yondr 2026", cellRef: "I184", spreadsheetId: "ext-1" },
    },
    _series: { originalSeriesName: "Editorial work" },
  };

  // Preserve everything when parsedExtra omits _externalLinks (slot reconciliation path)
  const kept = mergePreservedJobExtraFields_(existing, {});
  assert.deepEqual(kept._externalLinks, existing._externalLinks);
  assert.deepEqual(kept._series, existing._series);

  // Selectively remove revenue link while retaining directCosts link
  const unlinkedRev = mergePreservedJobExtraFields_(existing, {}, { unlinkExternalRevenue: true });
  assert.equal(unlinkedRev._externalLinks.revenue, undefined);
  assert.deepEqual(unlinkedRev._externalLinks.directCosts, existing._externalLinks.directCosts);
  assert.deepEqual(unlinkedRev._series, existing._series);

  // If revenue was the only external link, _externalLinks itself is removed cleanly
  const onlyRev = { _externalLinks: { revenue: { cellRef: "F184" } } };
  const cleaned = mergePreservedJobExtraFields_(onlyRev, {}, { unlinkExternalRevenue: true });
  assert.equal(cleaned._externalLinks, undefined);
});

test("sortAssignmentJobsByRelevance_ orders active/past descending first, then future months ascending (Near future before Far future)", () => {
  const parseDate = (s) => {
    if (!s) return null;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const now = new Date();
  const curY = now.getFullYear();
  const curM = String(now.getMonth() + 1).padStart(2, "0");
  const curDay = `${curY}-${curM}-01`;
  const nextM1 = new Date(curY, now.getMonth() + 1, 1);
  const nextM12 = new Date(curY, now.getMonth() + 12, 1);
  const prevM1 = new Date(curY, now.getMonth() - 1, 1);
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;

  const jobs = [
    { client: "Yondr", jobName: "Far future", startDate: fmt(nextM12), endDate: fmt(nextM12) },
    { client: "Yondr", jobName: "Past month", startDate: fmt(prevM1), endDate: fmt(prevM1) },
    { client: "Yondr", jobName: "Near future", startDate: fmt(nextM1), endDate: fmt(nextM1) },
    { client: "Yondr", jobName: "Active month", startDate: curDay, endDate: curDay },
  ];

  const sorted = sortAssignmentJobsByRelevance_(jobs, parseDate);
  assert.deepEqual(
    sorted.map((j) => j.jobName),
    ["Active month", "Past month", "Near future", "Far future"]
  );
  assert.ok(sorted.findIndex((j) => j.jobName === "Near future") < sorted.findIndex((j) => j.jobName === "Far future"));
});

test("groupAssignmentJobsForDisplay collapses variable retainers chronologically and getVisibleVarSeriesMonths highlights active/matching future months", () => {
  const now = new Date();
  const makeDate = (offsetMonths, lastDay = false) => {
    const d = lastDay
      ? new Date(now.getFullYear(), now.getMonth() + offsetMonths + 1, 0)
      : new Date(now.getFullYear(), now.getMonth() + offsetMonths, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const tag = "[VarRetainer] Editorial work | baseRev:4170 | baseDc:500 | sendDay:28 | end:2028-06-30";

  const months = [
    {
      client: "Yondr",
      jobName: "Editorial work - +12m",
      isVariableRetainer: true,
      revenue: 4170,
      rows: [{ rowNum: 65, startDate: makeDate(12), endDate: makeDate(12, true), revenue: 4170, splitStr: tag, projectRetainer: "Retainer" }],
    },
    {
      client: "Yondr",
      jobName: "Editorial work - Current",
      isVariableRetainer: true,
      revenue: 3647.51,
      rows: [{ rowNum: 53, startDate: makeDate(0), endDate: makeDate(0, true), revenue: 3647.51, splitStr: tag, projectRetainer: "Retainer" }],
    },
    {
      client: "Yondr",
      jobName: "Editorial work - +2m",
      isVariableRetainer: true,
      revenue: 4170,
      rows: [{ rowNum: 55, startDate: makeDate(2), endDate: makeDate(2, true), revenue: 4170, splitStr: tag, projectRetainer: "Retainer" }],
    },
    {
      client: "Yondr",
      jobName: "Editorial work - +1m",
      isVariableRetainer: true,
      revenue: 4170,
      rows: [{ rowNum: 54, startDate: makeDate(1), endDate: makeDate(1, true), revenue: 4170, splitStr: tag, projectRetainer: "Retainer" }],
    },
    {
      client: "Acme",
      jobName: "Website build",
      isVariableRetainer: false,
      revenue: 5000,
      rows: [{ rowNum: 10, startDate: makeDate(0), endDate: makeDate(0, true), revenue: 5000, projectRetainer: "Project" }],
    },
  ];

  const groups = groupAssignmentJobsForDisplay(months);
  assert.equal(groups.length, 2);
  const series = groups.find((g) => g.isVariableRetainerSeries === true);
  assert.ok(series, "Expected variable retainer months to collapse into a series group");
  assert.equal(series.client, "Yondr");
  assert.equal(series.seriesName, "Editorial work");

  // Chronological order: Current, +1m, +2m, +12m
  assert.deepEqual(
    series.varSeriesMonths.map((m) => m.rows[0].rowNum),
    [53, 54, 55, 65]
  );

  // Focused view picks current + nearest futureLimit=1 (+1m) + matched +12m while hiding +2m
  const plus12Key = toAssignmentMonthKey(makeDate(12));
  const collapsed = getVisibleVarSeriesMonths(series.varSeriesMonths, {
    showAllFuture: false,
    matchingMonthKeys: new Set([plus12Key]),
    futureLimit: 1,
  });
  assert.equal(collapsed.hiddenFutureCount, 1);
  assert.deepEqual(
    collapsed.visibleMonths.map((m) => m.rows[0].rowNum),
    [53, 54, 65]
  );
});

test("assignInvoiceToJobDirect, updateInvoiceSlotDirect & handleGetInvoiceJobs: variable retainer enrichment, keepJobRevenue, and selective unlinkExternalRevenue", async () => {
  const clientName = "Incredibble Test";
  const clientId = makeSyntheticUuid(7101);
  const clientSheetId = "sheet-var-ret-client";
  const masterSheetId = "sheet-var-ret-master";
  const novJobId = makeSyntheticUuid(7201);
  const novSlotId = makeSyntheticUuid(7301);
  const decJobId = makeSyntheticUuid(7202);
  const decSlotId = makeSyntheticUuid(7302);
  const varTag = "[VarRetainer] Editorial work | baseRev:4170 | baseDc:500 | sendDay:28 | end:2028-06-30";

  const headers = makeConfirmedHeaders();
  const tabHeadersConfirmed = Object.fromEntries(headers.map((h, i) => [String(i), h]));
  const novRow = makePopulatedJobRow(53, {
    client: "Yondr | Editorial",
    jobName: "Editorial work - Nov 2026",
    revenue: 3647.51,
    directCosts: 500,
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    sentDate: "2026-12-28",
  });
  novRow.vals[30] = varTag;
  novRow.vals[35] = "Retainer";

  const decRow = makePopulatedJobRow(54, {
    client: "Yondr | Editorial",
    jobName: "Editorial work - Nov 2027",
    revenue: 4170,
    startDate: "2027-11-01",
    endDate: "2027-11-30",
    sentDate: "2027-11-30",
  });
  decRow.vals[30] = varTag;
  decRow.vals[35] = "Retainer";

  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          ...makeClientRowRecord({
            clientId,
            clientName,
            clientSheetId,
            masterSheetId,
            modes: {
              master_mode: "supabase",
              client_mode: "supabase",
              jobs_mode: "relational",
              jobs_read_mode: "relational",
              jobs_write_mode: "relational_direct",
              sheet_bridge_mode: "off",
            },
          }),
          metadata: {
            relational_jobs_state: {
              tabHeaders: {
                Confirmed: tabHeadersConfirmed,
              },
            },
          },
        },
      ],
      pulse_jobs: [
        {
          id: novJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 53,
          sheet_child_row_count: 0,
          customer_name: "Yondr | Editorial",
          job_name: "Editorial work - Nov 2026",
          job_type: "Retainer",
          uneven_split: varTag,
          status: "Confirmed",
          revenue: 3647.51,
          direct_costs: 500,
          start_date: "01-Nov-26",
          end_date: "30-Nov-26",
          raw_scalars: {
            "30": varTag,
            "32": 3647.51,
            "35": "Retainer",
            "37": "01-Nov-26",
            "38": "30-Nov-26",
          },
          extra_fields: {
            _externalLinks: {
              revenue: { sheetName: "Yondr 2026", cellRef: "F184", spreadsheetId: "ext-sheet-1" },
              directCosts: { sheetName: "Yondr 2026", cellRef: "I184", spreadsheetId: "ext-sheet-1" },
            },
          },
        },
        {
          id: decJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 54,
          sheet_child_row_count: 0,
          customer_name: "Yondr | Editorial",
          job_name: "Editorial work - Nov 2027",
          job_type: "Retainer",
          uneven_split: varTag,
          status: "Confirmed",
          revenue: 4170,
          direct_costs: 500,
          start_date: "01-Nov-27",
          end_date: "30-Nov-27",
          raw_scalars: {
            "30": varTag,
            "32": 4170,
            "35": "Retainer",
            "37": "01-Nov-27",
            "38": "30-Nov-27",
          },
          extra_fields: {},
        },
      ],
      pulse_job_invoices: [
        {
          id: novSlotId,
          client_id: clientId,
          job_id: novJobId,
          row_offset: 0,
          slot_index: 0,
          amount: 3647.51,
          invoice_ref: "",
          send_date: "28-Dec-26",
          days_to_pay: 30,
          status: "",
          is_placeholder: true,
          raw_cells: [3647.51, "", 46384, 30, "", "", ""],
          custom_formulas: { "0": "=AG53", "2": "=AM53" },
        },
        {
          id: decSlotId,
          client_id: clientId,
          job_id: decJobId,
          row_offset: 0,
          slot_index: 0,
          amount: 4170,
          invoice_ref: "",
          send_date: "30-Nov-27",
          days_to_pay: 30,
          status: "",
          is_placeholder: true,
          raw_cells: [4170, "", 46721, 30, "", "", ""],
          custom_formulas: { "0": "=AG54", "2": "=AM54" },
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 55,
          col_count: 107,
          base_values_grid: [
            headers,
            ...Array.from({ length: 51 }, () => new Array(107).fill("")),
            novRow.vals,
            decRow.vals,
          ],
          formulas_blueprint: [],
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-11-01T00:00:00.000Z",
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Confirmed: { sheetId: 1, values: [headers], rowCount: 60, colCount: 107 },
          KeyInfo: { sheetId: 2, values: [[""]], rowCount: 10, colCount: 10 },
        },
      },
      [masterSheetId]: { tabs: { KeyInfo: { sheetId: 3, values: [[""]], rowCount: 10, colCount: 10 } } },
    },
  });
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();

  // 1. handleGetInvoiceJobs returns schemaV=2, variable retainer metadata, externalSheetLinks, and Nov 2026 before Nov 2027
  const { req: getReq, res: getRes } = createMockReqRes({
    body: {
      clientSheetId,
      masterSheetId,
      clientName,
      showAll: true,
    },
  });
  await handleGetInvoiceJobs(getReq, getRes, rawSheets, { verifiedClientName: clientName });
  assert.equal(getRes.statusCode, 200);
  const fetchedJobs = getRes.body?.jobs || [];
  assert.equal(getRes.body?.schemaV, 2);
  assert.equal(fetchedJobs.length, 2);
  assert.equal(fetchedJobs[0].jobName, "Editorial work - Nov 2026");
  assert.equal(fetchedJobs[1].jobName, "Editorial work - Nov 2027");
  assert.equal(fetchedJobs[0].isVariableRetainer, true);
  assert.equal(fetchedJobs[0].varRetainerMeta?.seriesName, "Editorial work");
  assert.equal(fetchedJobs[0].externalSheetLinks?.revenue?.cellRef, "F184");

  // 2. assignInvoiceToJobDirect with keepJobRevenue: true preserves revenue=3647.51 and _externalLinks.revenue
  const keepRes = await assignInvoiceToJobDirect({
    clientSheetId,
    tabName: "Confirmed",
    rowNum: 53,
    slotNum: 1,
    slotOffset: 0,
    keepJobRevenue: true,
    explicitSlotSelection: true,
    invoice: {
      amount: 3246,
      invoiceNo: "9586",
      sentDate: "30-Nov-26",
      dueDate: "30-Dec-26",
      daysToPay: 30,
      status: "Sent",
    },
  });
  assert.equal(keepRes.handled, true);
  assert.equal(keepRes.success, true);

  const novJobAfterKeep = supabase.__getRows("pulse_jobs").find((j) => j.id === novJobId);
  assert.equal(novJobAfterKeep.revenue, 3647.51, "keepJobRevenue=true leaves job revenue untouched");
  assert.equal(
    novJobAfterKeep.extra_fields?._externalLinks?.revenue?.cellRef,
    "F184",
    "_externalLinks.revenue preserved across slot reconciliation"
  );
  assert.equal(
    novJobAfterKeep.extra_fields?._externalLinks?.directCosts?.cellRef,
    "I184",
    "_externalLinks.directCosts preserved across slot reconciliation"
  );

  // 3. updateInvoiceSlotDirect with updateJobRevenue: true + newJobRevenue: 3246 + unlinkExternalRevenue: true
  const updRes = await updateInvoiceSlotDirect({
    clientSheetId,
    tabName: "Confirmed",
    rowNum: 53,
    slotNum: 1,
    slotOffset: 0,
    invoice: {
      amount: 3246,
      invoiceNo: "9586",
      sentDate: "30-Nov-26",
      dueDate: "30-Dec-26",
      daysToPay: 30,
      status: "Sent",
    },
    updateJobRevenue: true,
    newJobRevenue: 3246,
    unlinkExternalRevenue: true,
  });
  assert.equal(updRes.handled, true);
  assert.equal(updRes.success, true);
  assert.equal(updRes.unlinkedExternalRevenue, true);

  const novJobAfterUpdate = supabase.__getRows("pulse_jobs").find((j) => j.id === novJobId);
  assert.equal(novJobAfterUpdate.revenue, 3246, "Job revenue updated to invoiced amount £3,246");
  assert.equal(
    novJobAfterUpdate.extra_fields?._externalLinks?.revenue,
    undefined,
    "External revenue link removed when user confirmed revenue update"
  );
  assert.equal(
    novJobAfterUpdate.extra_fields?._externalLinks?.directCosts?.cellRef,
    "I184",
    "External directCosts link remained intact after unlinking revenue"
  );
  const novSlotAfterUpdate = supabase.__getRows("pulse_job_invoices").find((s) => s.id === novSlotId);
  assert.equal(novSlotAfterUpdate.invoice_ref, "9586");
  assert.equal(novSlotAfterUpdate.amount, 3246);
  assert.equal(novSlotAfterUpdate.status, "Sent");

  // 4. Direct assignment onto Row 54 (also variable retainer) with updateJobRevenue=true + unlinkExternalRevenue=true works directly via assignInvoiceToJobDirect
  const directUpdateRes = await assignInvoiceToJobDirect({
    clientSheetId,
    tabName: "Confirmed",
    rowNum: 54,
    slotNum: 1,
    slotOffset: 0,
    updateJobRevenue: true,
    newJobRevenue: 3900,
    unlinkExternalRevenue: true,
    explicitSlotSelection: true,
    invoice: {
      amount: 3900,
      invoiceNo: "9601",
      sentDate: "30-Nov-27",
      dueDate: "30-Dec-27",
      daysToPay: 30,
      status: "Sent",
    },
  });
  assert.equal(directUpdateRes.handled, true);
  assert.equal(directUpdateRes.success, true);
  assert.equal(directUpdateRes.updatedRevenue, 3900);
  const decJobAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === decJobId);
  assert.equal(decJobAfter.revenue, 3900);
});
