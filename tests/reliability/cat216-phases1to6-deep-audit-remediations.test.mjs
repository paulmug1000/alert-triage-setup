// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { buildJobDeliveryMonthsList, reconcileScheduleForJobMutation } from "../../utils/jobRecognitionScheduleEngine.js";
import { matchStaffPayrollToBankTxns } from "../../utils/salariesReconHelpers.js";
import { buildCombinedTaxBreakdown } from "../../utils/cashflowComparisonHelpers.js";
import { collapseInboundEmployeesFromSalariesSheetBridge, expandEmployeesForSalariesSheetBridge } from "../../services/sheetBridge/employeeTermsBridgeCodec.js";
import { isSplitTx, normalizeLoadedUnreconItems } from "../../components/cash/recon/reconWorkflowUtils.js";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

function readSrc(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("Cat216.1: Phase 1 (0073) AutomationSettingsPanel handles { value, label } select options and DirComp suppresses intentional per-line splits", () => {
  const autoPanel = readSrc("components/AutomationSettingsPanel.jsx");
  assert.match(autoPanel, /const optVal = opt && typeof opt === "object" \? opt\.value : opt;/);
  assert.match(autoPanel, /const optLabel = opt && typeof opt === "object" \? opt\.label : `\$\{opt\}\$\{suffix\}`;/);
  assert.match(autoPanel, /apMonthDaysDraft/);

  const dirComp = readSrc("services/relationalComparisonEngine.js");
  assert.match(dirComp, /intentionalLineSplitAppIds/);
  assert.match(dirComp, /const isMultiLegAppId = AO !== 1 && !isBlankCell\(X\) && \(rightAppIdCounts\.get\(xKey\) \|\| 0\) > 1;/);
  assert.match(dirComp, /const isRightIntentionalSplit = isRightMultiLeg && intentionalLineSplitAppIds\.has\(epKey\);/);
  // Verify duplicate `const overheadAllocs` declaration is gone
  const ohMatches = dirComp.match(/const overheadAllocs\s*=/g) || [];
  assert.equal(ohMatches.length, 1, "Expected exactly 1 const overheadAllocs declaration in relationalComparisonEngine.js");

  const splitPanel = readSrc("components/portal/directCosts/BillLineSplitterPanel.jsx");
  assert.match(splitPanel, /const existingAllocs = Array\.isArray\(json\.existingAllocations\)/);
  const outModal = readSrc("components/OutgoingsDetailModal.jsx");
  assert.match(outModal, /contractorEntryUuid/);
  assert.match(outModal, /isReadOnly=\{!canEditActiveMonth\}/);
});

test("Cat216.2: Phase 2 (0074) PaymentTranchesSection accepts flat GET shape, routes Pipeline dirty domain, and scopes inbound collapse by job", () => {
  const trSec = readSrc("components/portal/PaymentTranchesSection.jsx");
  assert.match(trSec, /json\?\.parentId \|\| json\?\.parent\?\.id/);
  assert.match(trSec, /json\?\.parentNetAmount/);
  assert.match(trSec, /isFullyPaidParent = \/\^paid\$\/i\.test/);

  const trSvc = readSrc("services/paymentTranchesService.js");
  assert.match(trSvc, /syncTabs\.push\("Outgoings", "OutgNotes"\)/);
  assert.match(trSvc, /isPipeJobParent \? "pipeline" : "confirmed"/);

  const relJobs = readSrc("services/relationalJobsService.js");
  assert.match(relJobs, /invParentByJobRef/);
  assert.match(relJobs, /expParentByJobAppId/);
  assert.doesNotMatch(relJobs, /void arr;/);
});

test("Cat216.3: Phase 3 (0075) closed_pin preservation handles downward revenue revision & Deep Dive compiles directCostAmount", () => {
  const prevJob = {
    tab_type: "confirmed",
    job_type: "Project",
    start_date: "2026-01-01",
    end_date: "2026-03-31",
    revenue: 3000,
    direct_costs: 900,
    recognition_mode: "straight_line",
    direct_cost_phasing_mode: "follow_revenue",
  };
  const nextJob = {
    ...prevJob,
    revenue: 500, // Drops BELOW Jan's closed_pin of 1000
  };
  const res = reconcileScheduleForJobMutation({
    prevJob,
    nextJob,
    existingScheduleRows: [],
    reconciledThroughYm: "2026-01",
    spreadMethod: "EvenByMonth",
  });
  assert.ok(res, "Downward revenue revision below closed sum must preserve closed_pin instead of returning null");
  const jan = res.scheduleRows.find((r) => r.periodYm === "2026-01");
  const feb = res.scheduleRows.find((r) => r.periodYm === "2026-02");
  assert.equal(jan?.revenueMode, "closed_pin");
  assert.equal(jan?.revenueAmount, 1000);
  assert.equal(feb?.revenueAmount, -500);

  const jobRead = readSrc("services/relationalJobReadService.js");
  const jobsReadParity = readSrc("services/relationalJobsReadAndParityService.js");
  assert.doesNotMatch(jobRead, /recognized_direct_costs/);
  assert.doesNotMatch(jobsReadParity, /recognized_direct_costs/);
  assert.match(jobRead, /compileJobRecognitionSchedule/);
  assert.match(jobsReadParity, /compileJobRecognitionSchedule/);
  assert.deepEqual(buildJobDeliveryMonthsList("2026-01-01", "2026-02-28").map((m) => m.periodYm), ["2026-01", "2026-02"]);
});

test("Cat216.4: Phase 4 (0076) single-master variable retainers unlock and unified horizon extends +1m with rate tiers", () => {
  const urSvc = readSrc("services/unifiedRetainerService.js");
  assert.match(urSvc, /consolidateLegacyVariableRetainerInPlace/);
  assert.match(urSvc, /siblingVarJobs\.length > 1/);

  const invAuto = readSrc("services/automators/pureInvoiceAutomatorService.js");
  assert.match(invAuto, /const targetCount = usePeriodTimeline \? pastCount \+ 18/);
  assert.match(invAuto, /billing_group_key/);
  assert.match(invAuto, /resolveTierForYm_/);

  const ddHelper = readSrc("services/deepDiveHelper.js");
  assert.match(ddHelper, /job\.retainerRateTiers/);
});

test("Cat216.5: Phase 5 (0077) Salaries Bridge uses pulseFyCalendar, preserves ongoing end_date across segment collapse, and single-director dividend clears zeroed months", () => {
  const proj = readSrc("services/sheetBridge/sheetBridgeProjector.js");
  assert.match(proj, /dualCalendars\?\.pulseFyCalendar \|\| dualCalendars\?\.bridgeFyCalendar/);

  const collapsed = collapseInboundEmployeesFromSalariesSheetBridge(
    [
      {
        employee_name: "Alice Director",
        end_date: "31-May-26",
        raw_scalars: { 5: "31-May-26" },
        monthly_overrides: { "11": 2000 },
        cell_notes: {},
      },
      {
        employee_name: "Alice Director [Term 2026-06]",
        end_date: "",
        raw_scalars: { 5: "" },
        monthly_overrides: { "18": 2500 },
        cell_notes: { 0: "[EmpTermSeg|11111111-1111-1111-1111-111111111111|1]" },
      },
    ],
    [{ id: "11111111-1111-1111-1111-111111111111", employee_name: "Alice Director" }]
  );
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0].end_date, "", "Latest segment end_date must restore ongoing empty end_date");
  assert.equal(typeof expandEmployeesForSalariesSheetBridge, "function");

  const divSvc = readSrc("services/directorDividendsService.js");
  assert.match(divSvc, /positiveYms/);
  assert.match(divSvc, /deleteIds/);
});

test("Cat216.6: Phase 6 (0078) recon split lifecycle, Step 3 payroll/tax leg expansion, Classic Workbench preservation, and Rule 15 redaction", () => {
  assert.equal(isSplitTx({ category: "Outgoings", splits: [{ cash_category: "Revenue" }, { cash_category: "VAT" }] }), false);
  assert.equal(isSplitTx({ category: "[Split]", splits: [{ cash_category: "Revenue" }, { cash_category: "VAT" }] }), true);

  const normUnrec = normalizeLoadedUnreconItems([
    { payee: "Acme", category: "[Split]", splits: [{ cash_category: "Outgoings" }, { cash_category: "VAT" }] },
  ]);
  assert.equal(normUnrec[0].rowNum, 4);
  assert.equal(normUnrec[0].category, "[Split]");

  const payrollMatch = matchStaffPayrollToBankTxns(
    [{ name: "Smith, Jane", expectedNet: 2000 }],
    [
      {
        id: "tx-split-1",
        date: "2026-06-28",
        payee: "Payroll Batch",
        category: "[Split]",
        outAmount: 3500,
        splits: [
          { cash_category: "Salaries", gross_amount: -2000, note: "Jane Smith" },
          { cash_category: "PAYE", gross_amount: -1500, note: "HMRC" },
        ],
      },
    ]
  );
  assert.equal(payrollMatch.matchedCount, 1);
  assert.equal(payrollMatch.totalBankPaid, 2000);

  const taxBd = buildCombinedTaxBreakdown({
    bankTxns: [
      {
        id: "tx-tax-split",
        date: "2026-06-28",
        payee: "HMRC Split",
        category: "[Split]",
        outAmount: 2500,
        splits: [
          { cash_category: "VAT", gross_amount: -1500, note: "VAT Q1" },
          { cash_category: "Corp tax", gross_amount: -1000, note: "CT600" },
        ],
      },
    ],
  });
  assert.equal(taxBd.total.net, -2500);
  assert.equal(taxBd.transactions.length, 2);

  const splitsApi = readSrc("pages/api/pma/bank-recon-rules-and-splits.js");
  assert.match(splitsApi, /cash_category:\s*"Restricted"/);
  assert.match(splitsApi, /gross_amount:\s*0/);
  assert.match(splitsApi, /!isReadOnlySession\(sessionUser\) && \(sessionUser\?\.isAdmin/);
  assert.match(splitsApi, /split-direct-cost\.js|existingItem && isRestrictedCategory_/);

  const splitDcApi = readSrc("pages/api/portal/split-direct-cost.js");
  assert.doesNotMatch(splitDcApi, /if \(req\.method === "POST"\) \{\s*if \(isReadOnlySession/);

  const portalJobsSvc = readSrc("services/relationalPortalJobsService.js");
  assert.match(portalJobsSvc, /useServerRetainerTimeline/);
  assert.match(portalJobsSvc, /!workingJob\.preserveServerRetainerTimeline && didPortalRetainerRevChange/);

  for (const apiPath of [
    "pages/api/portal/contractor-commitments.js",
    "pages/api/portal/payment-tranches.js",
    "pages/api/portal/job-recognition-schedule.js",
    "pages/api/portal/retainer-lifecycle.js",
    "pages/api/portal/split-direct-cost.js",
    "pages/api/pma/employee-terms-and-dividends.js",
  ]) {
    assert.match(readSrc(apiPath), /masterSheetId/, `${apiPath} must forward masterSheetId`);
  }
});
