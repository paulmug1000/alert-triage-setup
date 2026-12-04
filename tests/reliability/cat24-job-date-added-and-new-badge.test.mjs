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
const { buildPureRelationalPhase9TenantFixture } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  getTodayLocalIsoDate,
  formatCompactDateDdMmmYy,
  normalizeClientJobCreationOrigin,
  buildJobAddedMeta,
  resolveJobAddedBadgeInfo,
  toSheetDateFormat,
  parseSheetDate,
} = await import("../../utils/helpers.js");
const {
  extractJobAddedMeta,
  mergePreservedGridExtraFields,
  buildCanonicalJobTabHeaderRow,
  parsePortalJobsFromFormattedRows,
} = await import("../../services/relationalJobsService.js");
const {
  addNewJobDirect,
  mergePreservedJobExtraFields_,
} = await import("../../services/relationalWorkspaceService.js");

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

test("Cat24.1: getTodayLocalIsoDate and formatCompactDateDdMmmYy format dates and sentinels", () => {
  const sample = new Date(2026, 11, 4, 15, 30, 0); // 04-Dec-26 local
  assert.equal(getTodayLocalIsoDate(sample), "2026-12-04");
  assert.equal(formatCompactDateDdMmmYy("2026-12-04"), "04-Dec-26");
  assert.equal(formatCompactDateDdMmmYy("4-Dec-26"), "04-Dec-26");
  assert.equal(formatCompactDateDdMmmYy("15-Oct-2026"), "15-Oct-26");
  assert.equal(formatCompactDateDdMmmYy(""), "—");
  assert.equal(formatCompactDateDdMmmYy(null), "—");
  assert.equal(formatCompactDateDdMmmYy("31-Dec-2050"), "—");
});

test("Cat24.2: normalizeClientJobCreationOrigin enforces client-origin security allowlist", () => {
  assert.equal(normalizeClientJobCreationOrigin("manual"), "manual");
  assert.equal(normalizeClientJobCreationOrigin("DUPLICATE"), "duplicate");
  assert.equal(normalizeClientJobCreationOrigin("renewal"), "renewal");
  // Server-only origins must never be accepted from client payloads
  assert.equal(normalizeClientJobCreationOrigin("promoted"), "manual");
  assert.equal(normalizeClientJobCreationOrigin("crm"), "manual");
  assert.equal(normalizeClientJobCreationOrigin("crm_promoted"), "manual");
  assert.equal(normalizeClientJobCreationOrigin("invoice"), "manual");
  assert.equal(normalizeClientJobCreationOrigin("unconfirmed"), "manual");
  assert.equal(normalizeClientJobCreationOrigin("evil_override"), "manual");
});

test("Cat24.3: resolveJobAddedBadgeInfo handles New window, all origin labels, and backfill safety", () => {
  const now = new Date(2026, 11, 4, 12, 0, 0);

  // 1. Freshly promoted job -> New + "From pipeline"
  const promoted = resolveJobAddedBadgeInfo(
    {
      type: "Confirmed",
      dateConfirmed: "4-Dec-26",
      addedAt: new Date(2026, 11, 3, 9, 0, 0).toISOString(),
      addedSource: "promoted",
    },
    { now }
  );
  assert.equal(promoted.isNew, true);
  assert.equal(promoted.sourceCode, "promoted");
  assert.equal(promoted.sourceLabel, "From pipeline");
  assert.equal(promoted.tooltip, "Confirmed on 04-Dec-26 · Promoted from pipeline");

  // 2. Promoted 10 days ago -> isNew false, tooltip still accurate
  const older = resolveJobAddedBadgeInfo(
    {
      type: "Confirmed",
      dateConfirmed: "24-Nov-26",
      addedAt: new Date(2026, 10, 24, 9, 0, 0).toISOString(),
      addedSource: "promoted",
    },
    { now }
  );
  assert.equal(older.isNew, false);
  assert.equal(older.tooltip, "Confirmed on 24-Nov-26 · Promoted from pipeline");

  // 3. Backfilled legacy job: createdAt is today, NO addedAt, old/blank dateConfirmed -> MUST NOT show New
  const backfilledBlank = resolveJobAddedBadgeInfo(
    {
      type: "Confirmed",
      dateConfirmed: "",
      createdAt: now.toISOString(),
    },
    { now }
  );
  assert.equal(backfilledBlank.isNew, false);
  assert.equal(backfilledBlank.sourceLabel, "");

  const backfilledOldDate = resolveJobAddedBadgeInfo(
    {
      type: "Confirmed",
      dateConfirmed: "15-Jan-25",
      createdAt: now.toISOString(),
    },
    { now }
  );
  assert.equal(backfilledOldDate.isNew, false);

  // 4. Pre-existing recent job (no addedAt yet, dateConfirmed 2 days ago) -> fallback isNew true
  const recentPreMeta = resolveJobAddedBadgeInfo(
    {
      type: "Pipeline",
      dateConfirmed: "2-Dec-26",
    },
    { isCrmDeal: true, crmDisplayName: "HubSpot", now }
  );
  assert.equal(recentPreMeta.isNew, true);
  assert.equal(recentPreMeta.sourceCode, "crm");
  assert.equal(recentPreMeta.sourceLabel, "HubSpot");
  assert.equal(recentPreMeta.tooltip, "Added to pipeline on 02-Dec-26 · Synced from HubSpot");

  // 5. All remaining source codes
  const expectedLabels = [
    ["manual", "Manual", "Added manually"],
    ["crm", "Pipedrive", "Synced from Pipedrive"],
    ["crm_promoted", "Pipedrive · pipeline", "Promoted from pipeline via Pipedrive"],
    ["invoice", "From invoice", "Created from invoice"],
    ["duplicate", "Duplicated", "Duplicated from existing job"],
    ["renewal", "Renewal", "Created as renewal"],
    ["unconfirmed", "From confirmed", "Moved back from confirmed"],
  ];
  for (const [code, label, desc] of expectedLabels) {
    const info = resolveJobAddedBadgeInfo(
      {
        type: "Confirmed",
        dateConfirmed: "4-Dec-26",
        addedAt: now.toISOString(),
        addedSource: code,
      },
      { crmDisplayName: "Pipedrive", now }
    );
    assert.equal(info.isNew, true);
    assert.equal(info.sourceLabel, label);
    assert.equal(info.tooltip, `Confirmed on 04-Dec-26 · ${desc}`);
  }
});

test("Cat24.4: extractJobAddedMeta, mergePreservedGridExtraFields, and mergePreservedJobExtraFields_ preserve and override _addedMeta cleanly", () => {
  const pipeMeta = buildJobAddedMeta("manual", new Date("2026-11-01T10:00:00Z"));
  const relJob = {
    created_at: "2026-11-01T10:00:00Z",
    extra_fields: {
      _addedMeta: pipeMeta,
      _externalLinks: { revenue: { spreadsheetId: "ext-1" } },
      _formulaOverrides: { "0:32": true },
    },
  };
  assert.deepEqual(extractJobAddedMeta(relJob), {
    addedAt: "2026-11-01T10:00:00.000Z",
    addedSource: "manual",
    createdAt: "2026-11-01T10:00:00Z",
  });

  // Grid reconciliation preserves _addedMeta, _externalLinks, and _formulaOverrides
  const reconciledExtra = mergePreservedGridExtraFields(relJob.extra_fields, { _calcs: { tab: {} } });
  assert.deepEqual(reconciledExtra._addedMeta, pipeMeta);
  assert.deepEqual(reconciledExtra._externalLinks, { revenue: { spreadsheetId: "ext-1" } });
  assert.deepEqual(reconciledExtra._formulaOverrides, { "0:32": true });

  // Normal edit preserves _addedMeta via mergePreservedJobExtraFields_
  const editedExtra = mergePreservedJobExtraFields_(relJob.extra_fields, { "1:0": "Client" });
  assert.deepEqual(editedExtra._addedMeta, pipeMeta);
  assert.deepEqual(editedExtra._externalLinks, { revenue: { spreadsheetId: "ext-1" } });

  // Promotion overrides _addedMeta when explicitly supplied in nextExtra
  const promoMeta = buildJobAddedMeta("promoted", new Date("2026-12-04T08:00:00Z"));
  const promotedExtra = mergePreservedJobExtraFields_(relJob.extra_fields, { _addedMeta: promoMeta });
  assert.deepEqual(promotedExtra._addedMeta, promoMeta);
  assert.deepEqual(promotedExtra._externalLinks, { revenue: { spreadsheetId: "ext-1" } });
});

test("Cat24.5: parsePortalJobsFromFormattedRows exposes addedAt, addedSource, and createdAt from relLookup", () => {
  const headers = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: false });
  const row2 = new Array(headers.length).fill("");
  row2[0] = "Acme Ltd";
  row2[1] = "Q4 Campaign";
  row2[3] = "04-Dec-26";
  row2[32] = "£5,000.00";
  row2[34] = "Yes";
  row2[35] = "Project";
  row2[37] = "01-Dec-26";
  row2[38] = "31-Dec-26";

  const meta = buildJobAddedMeta("promoted", new Date("2026-12-04T07:50:00.000Z"));
  const relJob = {
    id: "00000000-0000-4000-8000-000000000099",
    retainer_series_id: null,
    created_at: "2026-12-04T07:50:00.000Z",
    extra_fields: { _addedMeta: meta },
  };
  const relLookup = {
    jobsByTabAndRow: new Map([["confirmed:2", relJob]]),
    invoicesByJobRowSlot: new Map(),
    expensesByJobRowSlot: new Map(),
    retainerPeriodsByJobOffset: new Map(),
    retainerPeriodsByJobId: new Map(),
  };

  const parsed = parsePortalJobsFromFormattedRows({
    rows: [headers, row2],
    jobType: "Confirmed",
    isJobCosting: false,
    relLookup,
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].dateConfirmed, "2026-12-04");
  assert.equal(parsed[0].addedAt, "2026-12-04T07:50:00.000Z");
  assert.equal(parsed[0].addedSource, "promoted");
  assert.equal(parsed[0].createdAt, "2026-12-04T07:50:00.000Z");
});

test("Cat24.6: addNewJobDirect auto-defaults date_confirmed to today for both Confirmed & Pipeline and stamps _addedMeta", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const { supabase } = makeStrictHarness(fixture);
  const expectedToday = toSheetDateFormat(new Date());

  const confRes = await addNewJobDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    targetTab: "Confirmed",
    jobData: {
      client: "Northstar Co",
      jobName: "Website Rebuild",
      projectRetainer: "Project",
      revenue: 2500,
      directCosts: 0,
      vat: "Yes",
      startDate: "2026-12-10",
      endDate: "2026-12-31",
      creationOrigin: "duplicate",
    },
  });
  assert.equal(confRes.handled, true);
  assert.equal(confRes.success, true);
  assert.equal(confRes.newJob.addedSource, "duplicate");
  assert.equal(confRes.newJob.rows[0].dateConf, expectedToday);

  const pipeRes = await addNewJobDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    targetTab: "Pipeline",
    jobData: {
      client: "Southbay Ltd",
      jobName: "Retainer Proposal",
      projectRetainer: "Project",
      likelihood: "50%",
      revenue: 1200,
      directCosts: 0,
      vat: "Yes",
      startDate: "2027-01-01",
      endDate: "2027-01-31",
      creationOrigin: "promoted", // forged client origin must downgrade to "manual"
    },
  });
  assert.equal(pipeRes.handled, true);
  assert.equal(pipeRes.success, true);
  assert.equal(pipeRes.newJob.addedSource, "manual");
  assert.equal(pipeRes.newJob.rows[0].dateConf, expectedToday);

  const { data: insertedRows } = await supabase
    .from("pulse_jobs")
    .select("id, tab_type, date_confirmed, extra_fields")
    .in("id", [confRes.jobUuid, pipeRes.jobUuid]);
  assert.equal(insertedRows.length, 2);
  const confDb = insertedRows.find((r) => r.id === confRes.jobUuid);
  const pipeDb = insertedRows.find((r) => r.id === pipeRes.jobUuid);
  assert.equal(confDb.date_confirmed, expectedToday);
  assert.equal(confDb.extra_fields._addedMeta.source, "duplicate");
  assert.equal(pipeDb.date_confirmed, expectedToday);
  assert.equal(pipeDb.extra_fields._addedMeta.source, "manual");
});

test("Cat24.7: Date added reverse-chronological sort places newest first, blanks last, and breaks same-day ties by addedAt then rowNum", () => {
  const parseTs = (v) => {
    const d = parseSheetDate(v);
    return d ? d.getTime() : null;
  };
  const compareDesc = (a, b) => {
    const compareDatesBlankLast = (tsA, tsB) => {
      if (tsA === null && tsB === null) return 0;
      if (tsA === null) return 1;
      if (tsB === null) return -1;
      return tsB - tsA;
    };
    const cmpDate = compareDatesBlankLast(parseTs(a.dateConfirmed), parseTs(b.dateConfirmed));
    if (cmpDate !== 0) return cmpDate;
    const addedA = a.addedAt ? Date.parse(a.addedAt) : null;
    const addedB = b.addedAt ? Date.parse(b.addedAt) : null;
    const cmpAdded = compareDatesBlankLast(
      Number.isFinite(addedA) ? addedA : null,
      Number.isFinite(addedB) ? addedB : null
    );
    if (cmpAdded !== 0) return cmpAdded;
    return (b.rowNumber || 0) - (a.rowNumber || 0);
  };

  const jobs = [
    { id: "blank", type: "Confirmed", dateConfirmed: "", rowNumber: 50 },
    { id: "older_pipe", type: "Pipeline", dateConfirmed: "01-Dec-26", addedAt: "2026-12-01T10:00:00Z", rowNumber: 12 },
    { id: "same_day_early", type: "Confirmed", dateConfirmed: "04-Dec-26", addedAt: "2026-12-04T08:00:00Z", rowNumber: 20 },
    { id: "same_day_late", type: "Pipeline", dateConfirmed: "04-Dec-26", addedAt: "2026-12-04T15:00:00Z", rowNumber: 21 },
    { id: "same_day_no_meta_hi", type: "Confirmed", dateConfirmed: "03-Dec-26", rowNumber: 35 },
    { id: "same_day_no_meta_lo", type: "Confirmed", dateConfirmed: "03-Dec-26", rowNumber: 18 },
  ];

  const sortedIds = [...jobs].sort(compareDesc).map((j) => j.id);
  assert.deepEqual(sortedIds, [
    "same_day_late",
    "same_day_early",
    "same_day_no_meta_hi",
    "same_day_no_meta_lo",
    "older_pipe",
    "blank",
  ]);
});
