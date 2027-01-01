/**
 * ============================================================================
 * CAT275: ALERT REGRESSIONS & PREVENTION GUARDS (`v3.242`)
 * ============================================================================
 * Regression coverage for all 7 forensic live-fleet alert/CRM churn fixes:
 *   1. Bug 1 — CRM discrepancy zero-vs-blank directCosts, condition_hash
 *      parity & semantic ignore-resurface guard (Rascal Ventures / BTB)
 *   2. Bug 2 — Typed columns over stale raw_cells on consolidated Part-paid
 *      invoices & expenses (Eleven / Rascal Ventures)
 *   3. Bug 3 — Unified retainer single-month revenue override expectedMult=1,
 *      directCostOverridden / _externalLinks preservation & bridge roundtrip
 *      (Incredibble — Yondr | Editorial)
 *   4. Bug 4 — Sparse empty gap row_offset skipping in retainer schedules
 *      (ANRPR — Blackpool Grand Theatre)
 *   5. Bug 5 — Auto-clearing transient worker lease / sequence timeout
 *      autolog_error alerts once a newer run of the same category succeeds
 *   6. Bug 6 — retainer_invoice precedence over uninvoiced_new_job (Thrive)
 *   7. Bug 7 — Blank Excel/Google Sheet CRM row suppression (BTB churn)
 *   8. Static Guard — RAW_CELLS_OVER_TYPED_COLUMN_FORBIDDEN
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildAlertFingerprint,
  buildCrmLegacyCompatFingerprints,
  findCrmCompatibleIgnoredMemoryMatches,
  hasSemanticCrmDiscrepancyChange,
  prepareCrmFingerprintArrays,
  buildCleanCompletionByCategoryMap,
  isTransientLeaseTimeoutClearedByCleanRun,
} from "../../services/alertFingerprint.js";
import {
  collectSupersededNewJobKeys,
  deriveAlertSubjectAndCondition,
  filterSupersededNewJobSweepItems,
} from "../../services/relationalAlertsIdentityService.js";
import {
  checkUninvoicedRevenueFromEntities_,
  checkDirectCostsMismatchFromEntities_,
  resolveFixedRetainerChildSchedule_,
} from "../../services/proactiveEntityChecks.js";
import {
  checkAutoLogErrorsFromEntities_,
  checkRetainerScheduleAnomaliesFromEntities_,
  checkUnreceivedExpensesFromEntities_,
} from "../../services/proactiveEntitySecondaryChecks.js";
import { extractFixedRetainerPeriodsForJob } from "../../services/phase8BridgeLayoutService.js";
import { collapseInboundUnifiedRetainersFromSheetBridge } from "../../services/sheetBridge/unifiedRetainerBridgeCodec.js";
import { resolveFixedRetainerPeriodTargetDirectCosts } from "../../utils/helpers.js";
import { scanRawCellsOverTypedColumn } from "../../scripts/lib/astSweepPreventionGuards.mjs";
import { pullNativeCrmDeals } from "../../services/nativeCrmPullService.js";

test("Cat275.1 — Bug 1: CRM zero-vs-blank directCosts, conditionHash parity & semantic change detection", () => {
  const baseAlert = {
    clientName: "Rascal Ventures",
    type: "crm",
    flagType: "crmConfAppDiscr",
    alertType: "crmConfAppDiscr",
    subType: "not_found",
    data: {
      flags: ["1", "", "", "", "", "", "", "0", "", "", "", "0"],
      crmData: ["", "", "", "", "", "", "", "", "", "", "", "", ""],
      sheetData: ["KFC Youth Foundation", "KFCYF website", "", "2758.8", "0", "1-Oct-26", "31-Oct-26", "", "", "", "", "", "Yes"],
    },
  };
  const zeroBlankAlert = {
    ...baseAlert,
    data: {
      ...baseAlert.data,
      sheetData: ["KFC Youth Foundation", "KFCYF website", "", "2758.8", "", "1-Oct-26", "31-Oct-26", "", "", "", "", "", "Yes", "Project"],
    },
  };

  assert.equal(buildAlertFingerprint(baseAlert), buildAlertFingerprint(zeroBlankAlert));
  assert.ok(buildCrmLegacyCompatFingerprints(zeroBlankAlert).length >= 1);

  const d1 = deriveAlertSubjectAndCondition(baseAlert, {
    clientId: "b08cf08c-08bc-4aa8-bd41-b668530d1425",
    clientName: "Rascal Ventures",
    alertTypeOverride: "crmConfAppDiscr",
    categoryOverride: "discrepancy",
  });
  const d2 = deriveAlertSubjectAndCondition(zeroBlankAlert, {
    clientId: "b08cf08c-08bc-4aa8-bd41-b668530d1425",
    clientName: "Rascal Ventures",
    alertTypeOverride: "crmConfAppDiscr",
    categoryOverride: "discrepancy",
  });
  assert.equal(d1.conditionHash, d2.conditionHash);
  assert.equal(hasSemanticCrmDiscrepancyChange(baseAlert, zeroBlankAlert, "crmConfAppDiscr"), false);

  // Formatting-only RSC-296 alert stays semantically identical
  const fmtOld = {
    type: "crm",
    flagType: "crmConfAppDiscr",
    subType: "field_mismatch",
    data: {
      flags: ["", "", "1", "1", "", "1", "1", "0", "", "", "", "0"],
      crmData: ["RSC-296", "Gong cha Ltd", "GC : S&M", "28,500.00", "0.00", "1-Jan-26", "31-Dec-26", "100%", "Won", "Project", "", "14-Mar-25 14:20", ""],
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2,500.00", "0.00", "1-Sep-26", "30-Sep-26", "", "", "", "", "PL1", "Yes"],
    },
  };
  const fmtNew = {
    ...fmtOld,
    data: {
      ...fmtOld.data,
      crmData: ["RSC-296", "Gong cha Ltd", "GC : S&M", "28500", "0", "1-Jan-26", "31-Dec-26", "100.00%", "Won", "Project", "", "14-Mar-25 14:20", ""],
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "", "1-Sep-26", "30-Sep-26", "", "", "", "", "PL1", "Yes", "Project"],
    },
  };
  assert.equal(hasSemanticCrmDiscrepancyChange(fmtOld, fmtNew, "crmConfAppDiscr"), false);

  // Real date shift (1-Sep-26 -> 1-Oct-26) MUST resurface
  const dateChanged = {
    ...fmtNew,
    data: {
      ...fmtNew.data,
      sheetData: ["Gong cha Ltd", "GC : S&M : Sep", "RSC-296", "2500", "", "1-Oct-26", "31-Oct-26", "", "", "", "", "PL1", "Yes", "Project"],
    },
  };
  assert.equal(hasSemanticCrmDiscrepancyChange(fmtOld, dateChanged, "crmConfAppDiscr"), true);

  // Flagged directCosts preserves "0" vs "" difference
  const flaggedDc = {
    ...baseAlert,
    data: { ...baseAlert.data, flags: ["", "", "", "", "1", "", "", "0"] },
  };
  assert.equal(prepareCrmFingerprintArrays(flaggedDc, "crmConfAppDiscr").sheetData[4], "0");

  // Legacy alert_memory matcher catches zero-vs-blank compat hashes and formatting-only diffs, never date shifts
  const compatHash = buildCrmLegacyCompatFingerprints(zeroBlankAlert)[0];
  const zeroMemRow = { clientName: "Rascal Ventures", fingerprintHash: compatHash, status: "ignored", dataSnapshot: JSON.stringify(baseAlert) };
  assert.deepEqual(
    findCrmCompatibleIgnoredMemoryMatches({
      alertWithContext: zeroBlankAlert,
      itemAlertType: "crmConfAppDiscr",
      clientName: "Rascal Ventures",
      memoryRows: [zeroMemRow],
      claimedKeys: new Set(),
      currentItemFingerprints: new Set(),
      getClaimKey: (r) => r.fingerprintHash,
      getSnap: (r) => JSON.parse(r.dataSnapshot),
      findStaleIgnored: () => [],
    }),
    [zeroMemRow]
  );
  const fmtMemRow = { clientName: "Rascal Ventures", fingerprintHash: "old-fmt", status: "ignored", dataSnapshot: JSON.stringify(fmtOld) };
  assert.deepEqual(
    findCrmCompatibleIgnoredMemoryMatches({
      alertWithContext: fmtNew,
      itemAlertType: "crmConfAppDiscr",
      clientName: "Rascal Ventures",
      memoryRows: [fmtMemRow],
      claimedKeys: new Set(),
      currentItemFingerprints: new Set(),
      getClaimKey: (r) => r.fingerprintHash,
      getSnap: (r) => JSON.parse(r.dataSnapshot),
      findStaleIgnored: () => [fmtMemRow],
    }),
    [fmtMemRow]
  );
  assert.deepEqual(
    findCrmCompatibleIgnoredMemoryMatches({
      alertWithContext: dateChanged,
      itemAlertType: "crmConfAppDiscr",
      clientName: "Rascal Ventures",
      memoryRows: [fmtMemRow],
      claimedKeys: new Set(),
      currentItemFingerprints: new Set(),
      getClaimKey: (r) => r.fingerprintHash,
      getSnap: (r) => JSON.parse(r.dataSnapshot),
      findStaleIgnored: () => [fmtMemRow],
    }),
    []
  );
});

test("Cat275.2 — Bug 2: Typed invoice columns win over stale raw_cells on consolidated Part-paid invoices", () => {
  const sharedData = {
    now: new Date("2026-12-31T12:00:00Z"),
    relationalBundle: {
      clientName: "Eleven",
      confirmedJobs: [
        {
          id: "job-pp-1",
          sheet_row_num: 10,
          sheet_child_row_count: 0,
          customer_name: "PUREARTH",
          job_name: "Campaign",
          project_code: "PE-1",
          revenue: 560,
          direct_costs: 0,
          job_type: "Project",
          start_date: "1-Oct-26",
          end_date: "31-Oct-26",
          raw_scalars: {},
        },
      ],
      invoicesByJobId: new Map([
        [
          "job-pp-1",
          [
            {
              id: "inv-pp-1",
              job_id: "job-pp-1",
              row_offset: 0,
              slot_index: 0,
              amount: 560,
              invoice_ref: "INV-1612",
              send_date: "12-Oct-26",
              days_to_pay: 51,
              status: "Part-paid",
              of_which_recharged: 0,
              raw_cells: [280, "INV-1612", "12-Oct-26", 51, "Part-paid (received)", 0, ""],
            },
          ],
        ],
      ]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map(),
      retainerSeriesById: new Map(),
    },
  };
  const alerts = checkUninvoicedRevenueFromEntities_("Eleven", sharedData);
  assert.equal(alerts.length, 0);
});

test("Cat275.3 — Bug 3: Unified retainer single-month override keeps expectedMult=1 & respects direct cost overrides", () => {
  const periodsForJob = [
    { id: "p-feb", period_index: 0, period_ym: "2026-02", revenue: 2963.51, direct_costs: 800, is_manual_override: true, period_status: "active", metadata: { sourceRowOffset: 1, revenueOverridden: true, directCostOverridden: true, unifiedPeriodAnchor: true } },
    { id: "p-mar", period_index: 1, period_ym: "2026-03", revenue: 7420.80, direct_costs: 4022, is_manual_override: true, period_status: "active", metadata: { sourceRowOffset: 2, revenueOverridden: true, directCostOverridden: true, unifiedPeriodAnchor: true } },
    { id: "p-apr", period_index: 2, period_ym: "2026-04", revenue: 6138.40, direct_costs: 2731, is_manual_override: true, period_status: "active", metadata: { sourceRowOffset: 4, revenueOverridden: true, directCostOverridden: true, unifiedPeriodAnchor: true } },
  ];
  const sched = resolveFixedRetainerChildSchedule_({
    startDate: new Date(2026, 1, 1),
    endDate: null,
    jobEndFinite: false,
    feeBudget: 4170,
    customerName: "Yondr | Editorial",
    effectiveBuckets: [
      { rowOffset: 1, sheetRow: 40, invoices: [{ amountRaw: 2963.51, amountNum: 2963.51, invoiceRef: "I1", sendDateRaw: "28-Feb-26", status: "Paid", rechargedNum: 0 }], expenses: [{ amountRaw: 800, amountNum: 800, status: "Paid", externalAppId: "e1", description: "Ed" }] },
      { rowOffset: 2, sheetRow: 41, invoices: [{ amountRaw: 7420.80, amountNum: 7420.80, invoiceRef: "I2", sendDateRaw: "31-Mar-26", status: "Paid", rechargedNum: 0 }], expenses: [{ amountRaw: 4022, amountNum: 4022, status: "Paid", externalAppId: "e2", description: "Ed" }] },
      { rowOffset: 4, sheetRow: 43, invoices: [{ amountRaw: 6138.40, amountNum: 6138.40, invoiceRef: "I3", sendDateRaw: "30-Apr-26", status: "Paid", rechargedNum: 0 }], expenses: [{ amountRaw: 2731, amountNum: 2731, status: "Paid", externalAppId: "e3", description: "Ed" }] },
    ],
    periodsForJob,
    seriesInterval: 1,
  });

  assert.equal(sched.entries.length, 3);
  assert.equal(sched.entries[1].expectedMult, 1, "Single-month overridden fee must not become expectedMult=2");
  assert.equal(sched.entries[1].periodYm, "2026-03");
  assert.equal(sched.entries[2].periodYm, "2026-04");

  // Target direct cost helper honors directCostOverridden & does NOT let a revenue-only override swallow direct costs
  const tgt = resolveFixedRetainerPeriodTargetDirectCosts({
    baseMonthlyDirectCosts: 2250,
    rowInterval: 1,
    hasActivePeriodInvoice: true,
    period: periodsForJob[1],
    rowOffset: 2,
    periodYm: "2026-03",
  });
  assert.equal(tgt.isOverridden, true);
  assert.equal(tgt.targetDirectCosts, 4022);

  const revOnlyTgt = resolveFixedRetainerPeriodTargetDirectCosts({
    baseMonthlyDirectCosts: 2250,
    rowInterval: 1,
    hasActivePeriodInvoice: true,
    period: { ...periodsForJob[1], metadata: { sourceRowOffset: 2, revenueOverridden: true, unifiedPeriodAnchor: true } },
    rowOffset: 2,
    periodYm: "2026-03",
  });
  assert.equal(revOnlyTgt.isOverridden, false);
  assert.equal(revOnlyTgt.targetDirectCosts, 2250);

  // Full entity checks raise 0 direct_costs_mismatch and 0 unreceived_expenses alerts
  const sharedData = {
    now: new Date("2026-12-31T12:00:00Z"),
    relationalBundle: {
      clientName: "Incredibble",
      confirmedJobs: [
        {
          id: "job-yondr",
          sheet_row_num: 39,
          sheet_child_row_count: 4,
          customer_name: "Yondr | Editorial",
          job_name: "Editorial work",
          revenue: 4170,
          direct_costs: 2250,
          job_type: "Retainer",
          start_date: "1-Feb-26",
          end_date: "No end date",
          no_end_date: true,
          raw_scalars: {},
        },
      ],
      invoicesByJobId: new Map([
        [
          "job-yondr",
          [
            { id: "i1", job_id: "job-yondr", row_offset: 1, slot_index: 0, amount: 2963.51, invoice_ref: "I1", send_date: "28-Feb-26", status: "Paid" },
            { id: "i2", job_id: "job-yondr", row_offset: 2, slot_index: 0, amount: 7420.80, invoice_ref: "I2", send_date: "31-Mar-26", status: "Paid" },
            { id: "i3", job_id: "job-yondr", row_offset: 4, slot_index: 0, amount: 6138.40, invoice_ref: "I3", send_date: "30-Apr-26", status: "Paid" },
          ],
        ],
      ]),
      expensesByJobId: new Map([
        [
          "job-yondr",
          [
            { id: "e1", job_id: "job-yondr", row_offset: 1, slot_index: 0, amount: 800, description: "Ed", received_date: "28-Feb-26", status: "Paid", external_app_id: "ea1" },
            { id: "e2", job_id: "job-yondr", row_offset: 2, slot_index: 0, amount: 4022, description: "Ed", received_date: "31-Mar-26", status: "Paid", external_app_id: "ea2" },
            { id: "e3", job_id: "job-yondr", row_offset: 4, slot_index: 0, amount: 2731, description: "Ed", received_date: "30-Apr-26", status: "Paid", external_app_id: "ea3" },
          ],
        ],
      ]),
      retainerPeriodsByJobId: new Map([["job-yondr", periodsForJob]]),
      retainerSeriesById: new Map(),
    },
  };
  assert.equal(checkDirectCostsMismatchFromEntities_("Incredibble", sharedData).length, 0);
  assert.equal(checkUnreceivedExpensesFromEntities_("Incredibble", sharedData).length, 0);

  // phase8BridgeLayoutService preserves _externalLinks and explicit override flags
  const extLinkMeta = { directCosts: { spreadsheetId: "sheet-123", sheetName: "Yondr 2026", cellRef: "I236" } };
  const extracted = extractFixedRetainerPeriodsForJob({
    job: {
      id: "job-yondr",
      client_id: "c1",
      tab_type: "confirmed",
      customer_name: "Yondr | Editorial",
      job_name: "Editorial work",
      job_type: "Retainer",
      revenue: 4170,
      direct_costs: 2250,
      start_date: "1-Feb-26",
      end_date: "No end date",
      extra_fields: { "1:32": 2963.51, "1:33": 2250 },
    },
    invoicesForJob: [],
    expensesForJob: [],
    existingPeriods: [
      {
        id: "p-dec",
        period_index: 0,
        period_ym: "2026-12",
        revenue: 4195.88,
        direct_costs: 2212.5,
        period_status: "active",
        is_manual_override: true,
        metadata: { sourceRowOffset: 1, unifiedPeriodAnchor: true, revenueOverridden: true, directCostOverridden: true, _externalLinks: extLinkMeta, notes: "Linked" },
      },
    ],
    includeLifecycleCols: true,
  });
  assert.deepEqual(extracted.periods[0].metadata._externalLinks, extLinkMeta);
  assert.equal(extracted.periods[0].metadata.directCostOverridden, true);
  assert.equal(extracted.periods[0].direct_costs, 2212.5);
  assert.equal(extracted.periods[0].metadata.revenueOverridden, true);
  assert.equal(extracted.periods[0].metadata.notes, "Linked");

  // collapseInboundUnifiedRetainersFromSheetBridge skips stale base override writes
  const yondrId = "2d24fa06-5c3f-4c84-b726-f451b85e30c0";
  const collapsed = collapseInboundUnifiedRetainersFromSheetBridge({
    parsedJobs: [
      {
        uneven_split: `[UnifiedRetainer] Editorial work | job:${yondrId} | ym:2026-12`,
        customer_name: "Yondr | Editorial",
        revenue: 4170,
        direct_costs: 2250,
        invoices: [{ amount: 4195.88 }],
        expenses: [{ amount: 2212.5 }],
      },
    ],
    existingJobs: [{ id: yondrId, customer_name: "Yondr | Editorial", job_name: "Editorial work", revenue: 4170, direct_costs: 2250, sheet_row_num: 39 }],
    existingPeriods: [{ id: "p-dec", job_id: yondrId, period_ym: "2026-12", revenue: 4195.88, direct_costs: 2212.5, period_status: "active", metadata: { revenueOverridden: true, directCostOverridden: true, _externalLinks: extLinkMeta } }],
    existingSeries: [],
  });
  assert.equal(collapsed[0].extra_fields["1:32"], undefined);
  assert.equal(collapsed[0].extra_fields["1:33"], undefined);
});

test("Cat275.4 — Bug 4: Empty gap row_offset bucket does not trigger retainer_schedule_anomaly overflow", () => {
  const offsets = [1, 2, 3, 4, 5, 6, 8]; // gap at 7
  const months = ["1-Sep-26", "1-Oct-26", "1-Nov-26", "1-Dec-26", "1-Jan-27", "1-Feb-27", "1-Mar-27"];
  const sharedData = {
    now: new Date("2026-12-31T12:00:00Z"),
    relationalBundle: {
      clientName: "ANRPR",
      confirmedJobs: [
        {
          id: "job-bgt",
          sheet_row_num: 50,
          sheet_child_row_count: 8,
          customer_name: "Blackpool Grand Theatre",
          job_name: "Retainer",
          revenue: 2000,
          direct_costs: 0,
          job_type: "Retainer",
          start_date: "1-Sep-26",
          end_date: "31-Mar-27",
          raw_scalars: {},
        },
      ],
      invoicesByJobId: new Map([
        [
          "job-bgt",
          offsets.map((off, idx) => ({
            id: `inv-bgt-${idx}`,
            job_id: "job-bgt",
            row_offset: off,
            slot_index: 0,
            amount: 2000,
            invoice_ref: `BGT-${idx + 1}`,
            send_date: months[idx],
            status: idx < 4 ? "Sent" : "",
          })),
        ],
      ]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map([
        [
          "job-bgt",
          offsets.map((off, idx) => ({
            id: `p-bgt-${idx}`,
            job_id: "job-bgt",
            period_index: idx,
            period_ym: `2026-0${9 + idx}`.replace("010", "10").replace("011", "11").replace("012", "12").replace("2026-013", "2027-01").replace("2026-014", "2027-02").replace("2026-015", "2027-03"),
            revenue: 2000,
            metadata: { sourceRowOffset: off },
          })),
        ],
      ]),
      retainerSeriesById: new Map(),
    },
  };
  const alerts = checkRetainerScheduleAnomaliesFromEntities_("ANRPR", sharedData);
  assert.equal(alerts.length, 0);
});

test("Cat275.5 — Bug 5: Transient worker lease timeout autolog_error clears after clean subsequent run", () => {
  const timeoutEntry = {
    timestampFormatted: "31-Dec-26 21:40",
    category: "EXPENSES",
    summary: "Error: Expenses Sequence Timeout",
    details: "Error: Expenses Sequence - Execution timed out or terminated unexpectedly (exceeded worker execution lease; started at 21:30).",
  };
  const cleanEntry = {
    timestampFormatted: "31-Dec-26 21:50",
    category: "EXPENSES",
    summary: "Expenses Sequence - No changes required.",
    details: "",
  };

  // Without subsequent clean run -> alert raised
  const raised = checkAutoLogErrorsFromEntities_("Beyond the Blueprint", {
    relationalBundle: { automationLogEntries: [timeoutEntry] },
  });
  assert.equal(raised.length, 1);

  // With newer clean run of same category -> auto-cleared
  const cleared = checkAutoLogErrorsFromEntities_("Beyond the Blueprint", {
    relationalBundle: { automationLogEntries: [cleanEntry, timeoutEntry] },
  });
  assert.equal(cleared.length, 0);

  // Non-timeout error is NOT suppressed by clean run
  const persistent = checkAutoLogErrorsFromEntities_("Beyond the Blueprint", {
    relationalBundle: {
      automationLogEntries: [
        cleanEntry,
        {
          timestampFormatted: "31-Dec-26 21:40",
          category: "EXPENSES",
          summary: "Error: Xero OAuth token revoked",
          details: "Error: Xero OAuth token revoked",
        },
      ],
    },
  });
  assert.equal(persistent.length, 1);

  const map = buildCleanCompletionByCategoryMap([{ ...cleanEntry, timestamp: cleanEntry.timestampFormatted }]);
  assert.equal(
    isTransientLeaseTimeoutClearedByCleanRun({
      errorText: timeoutEntry.details,
      category: "EXPENSES",
      entryTimestamp: timeoutEntry.timestampFormatted,
      cleanByCategory: map,
      gasLocks: { expense: { staleTimeout: { errorText: "still locked" } } },
    }),
    false
  );
});

test("Cat275.6 — Bug 6: retainer_invoice supersedes uninvoiced_new_job for the same job", () => {
  const sweepItems = [
    {
      alertType: "retainer_invoice",
      category: "proactive",
      alerts: [{ alertType: "retainer_invoice", jobUuid: "21133a1d-218f-498d-a933-0348101b4d6b", stableJobKey: "linnk|audit", jobName: "Marketing Audit & Strategy", endClientName: "Linnk Group" }],
    },
    {
      alertType: "uninvoiced_new_job",
      category: "proactive",
      alerts: [
        { alertType: "uninvoiced_new_job", jobUuid: "21133a1d-218f-498d-a933-0348101b4d6b", stableJobKey: "linnk|audit", jobName: "Marketing Audit & Strategy", endClientName: "Linnk Group" },
        { alertType: "uninvoiced_new_job", jobUuid: "99999999-218f-498d-a933-0348101b4d6b", stableJobKey: "other|job", jobName: "Other Project", endClientName: "Other Co" },
      ],
    },
  ];
  const keys = collectSupersededNewJobKeys(sweepItems, { clientId: "c1", clientName: "Thrive", entityLookups: {} });
  assert.ok(keys.retainerInvoiceJobIds.has("sk:linnk|audit"));
  const filtered = filterSupersededNewJobSweepItems(sweepItems, keys, { clientId: "c1", clientName: "Thrive", entityLookups: {} });
  const newJobItem = filtered.find((it) => it.alertType === "uninvoiced_new_job");
  assert.equal(newJobItem.alerts.length, 1);
  assert.equal(newJobItem.alerts[0].stableJobKey, "other|job");
});

test("Cat275.7 — Static guard flags raw_cells ahead of typed columns", () => {
  const bad1 = scanRawCellsOverTypedColumn("const amountRaw = hasRaw ? (rawCells[0] ?? '') : (inv?.amount ?? '');", "services/example.js");
  const bad2 = scanRawCellsOverTypedColumn("const sAmt = invSlot.raw_cells?.[0] ?? invSlot.amount;", "services/example.js");
  const good = scanRawCellsOverTypedColumn("const sAmt = invSlot.amount ?? invSlot.raw_cells?.[0];", "services/example.js");
  assert.equal(bad1.length, 1);
  assert.equal(bad1[0].rule, "RAW_CELLS_OVER_TYPED_COLUMN_FORBIDDEN");
  assert.equal(bad2.length, 1);
  assert.equal(good.length, 0);
});

test("Cat275.8 — Bug 7: External Google Sheet and Excel CRM pulls suppress blank rows including wiped rows with surviving UUIDs", async () => {
  const makeKeyInfoGrid = (entries) => {
    const grid = Array.from({ length: 45 }, () => new Array(30).fill(""));
    const colToIdx0 = (col) => col.split("").reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
    for (const [a1, val] of Object.entries(entries)) {
      const m = a1.match(/^([A-Z]+)(\d+)$/);
      if (!m) continue;
      grid[Number(m[2]) - 1][colToIdx0(m[1])] = val;
    }
    return grid;
  };

  // External Google Sheet: row 1 populated, row 2 completely blank, row 3 wiped client/job with surviving UUID
  const gsHeaders = ["Client", "Job", "Value", "System ID (Do Not Edit)"];
  const gsRes = await pullNativeCrmDeals(
    { clientId: "c-gs-275", clientName: "BTB Test", masterSheetId: "master-1" },
    {
      persistToDb: false,
      skipComparisonRecompute: true,
      tokenOverride: { accessToken: "fake-gs-token" },
      existingGridOverride: [gsHeaders],
      bridgeGridOverride: [gsHeaders, ["Acme", "Retainer", "1000", "uuid-live"]],
      keyInfoOverride: makeKeyInfoGrid({
        Q8: "Google Sheets",
        X11: "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz1234567890/edit",
        X12: "Deals",
        X14: "1",
        X15: "Client,Job,Value",
      }),
      fetchImpl: async (url) => {
        if (String(url).includes("fields=sheets.properties.title")) {
          return new Response(JSON.stringify({ sheets: [{ properties: { title: "Deals" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            values: [
              gsHeaders,
              ["Acme", "Retainer", "1000", "uuid-live"],
              ["", "", "", ""],
              ["", "", "500", "uuid-wiped"],
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    }
  );
  assert.equal(gsRes.success, true);
  assert.equal(gsRes.rowsCount, 1, "Google Sheet pull must suppress blank and wiped-key surviving-UUID rows");

  // External Excel: row 1 populated, row 2 blank, row 3 wiped client/job with surviving UUID
  const xlHeaders = ["Client", "Job", "Value", "System ID (Do Not Edit)"];
  const xlRes = await pullNativeCrmDeals(
    { clientId: "c-xl-275", clientName: "BTB Excel Test", masterSheetId: "master-2" },
    {
      persistToDb: false,
      skipComparisonRecompute: true,
      tokenOverride: { accessToken: "fake-xl-token" },
      existingGridOverride: [xlHeaders],
      bridgeGridOverride: [xlHeaders, ["Acme", "Retainer", "1000", "uuid-live"]],
      keyInfoOverride: makeKeyInfoGrid({
        Q8: "Excel",
        X36: "drive123",
        X37: "file456",
        X38: "Sheet1",
        X40: "1",
        X41: "Client,Job,Value",
      }),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            values: [
              xlHeaders,
              ["Acme", "Retainer", "1000", "uuid-live"],
              ["", "", "", ""],
              ["", "", "500", "uuid-wiped"],
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        ),
    }
  );
  assert.equal(xlRes.success, true);
  assert.equal(xlRes.rowsCount, 1, "Excel pull must suppress blank and wiped-key surviving-UUID rows");
});
