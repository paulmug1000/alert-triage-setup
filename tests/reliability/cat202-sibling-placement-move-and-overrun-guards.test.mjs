import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  pickFirstAvailableMoveTargetSlot,
  computeReplacedBlankForecastDeduction,
  sumRealExpensesFromGridRows,
  sumRealInvoicesFromGridRows,
  sumNonAutoSlotRechargedFromGridRows,
  reconcileIncreasedJobDirectCostsTarget,
} from "../../utils/jobItemsHelpers.js";
import {
  resolveExplicitPlaceholderSlotInGroup_,
  syncPostMoveInvoiceRechargedInGroup_,
  buildRevenueOrBudgetWrites_,
} from "../../services/accountingCatalogService.js";
import { buildTriageSplitInvoiceRecommendation_ } from "../../services/invoiceMatchingHelpers.js";
import { buildInvoiceRevenueMatchPrompt_ } from "../../services/triageAnalyzerService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("Cat202.1: pickFirstAvailableMoveTargetSlot protects multi-row Fixed Retainer parent rows and real £0 refs", () => {
  const fixedRetJob = {
    id: "ret_10",
    client: "Acme Ltd",
    jobName: "Monthly Retainer",
    projectRetainer: "Retainer",
    isRetainer: true,
    isVariableRetainer: false,
    rows: [
      { rowNum: 10, isParent: true, projectRetainer: "Retainer", invoiceSlots: [], expenseSlots: [] },
      {
        rowNum: 11,
        isParent: false,
        invoiceSlots: [{ slotNum: 1, amount: 5000, ref: "INV-1", status: "Paid" }],
        expenseSlots: [{ slotNum: 1, description: "Bill 1", amount: 2000, status: "Paid", transactionId: "B-1" }],
      },
      {
        rowNum: 12,
        isParent: false,
        invoiceSlots: [{ slotNum: 1, amount: 5000, ref: "PLACE-INV-2", status: "" }],
        expenseSlots: [{ slotNum: 1, description: "Placeholder", amount: 2000, status: "", transactionId: "PLACE-EXP-2" }],
      },
    ],
  };

  assert.deepEqual(pickFirstAvailableMoveTargetSlot(fixedRetJob, "invoice"), {
    foundTargetRowNum: 12,
    foundTargetSlotNum: 1,
    createNewRow: false,
  });
  assert.deepEqual(pickFirstAvailableMoveTargetSlot(fixedRetJob, "expense"), {
    foundTargetRowNum: 12,
    foundTargetSlotNum: 1,
    createNewRow: false,
  });

  // All periods occupied -> never rows[0] (10), never createNewRow: true
  const allOccupiedRet = {
    ...fixedRetJob,
    rows: [fixedRetJob.rows[0], fixedRetJob.rows[1]],
  };
  const occInv = pickFirstAvailableMoveTargetSlot(allOccupiedRet, "invoice");
  assert.equal(occInv.foundTargetRowNum, 11);
  assert.equal(occInv.foundTargetSlotNum, 1);
  assert.equal(occInv.createNewRow, false);
  const occExp = pickFirstAvailableMoveTargetSlot(allOccupiedRet, "expense");
  assert.equal(occExp.foundTargetRowNum, 11);
  assert.equal(occExp.foundTargetSlotNum, 1);
  assert.equal(occExp.createNewRow, false);

  // Project with £0 real ref in Slot 1 must NOT overwrite Slot 1; full 3 slots -> createNewRow: true
  const projZeroRef = {
    client: "Beta Ltd",
    jobName: "Website",
    projectRetainer: "Project",
    rows: [
      {
        rowNum: 20,
        isParent: true,
        invoiceSlots: [
          { slotNum: 1, amount: 0, ref: "INV-ADJ", status: "Paid" },
          { slotNum: 2, amount: "", ref: "", status: "" },
          { slotNum: 3, amount: "", ref: "", status: "" },
        ],
        expenseSlots: [
          { slotNum: 1, description: "Adj", amount: 0, status: "Paid", transactionId: "E-1" },
          { slotNum: 2, description: "B", amount: 100, status: "Paid", transactionId: "E-2" },
          { slotNum: 3, description: "C", amount: 200, status: "Paid", transactionId: "E-3" },
        ],
      },
    ],
  };
  assert.deepEqual(pickFirstAvailableMoveTargetSlot(projZeroRef, "invoice"), {
    foundTargetRowNum: 20,
    foundTargetSlotNum: 2,
    createNewRow: false,
  });
  assert.deepEqual(pickFirstAvailableMoveTargetSlot(projZeroRef, "expense"), {
    foundTargetRowNum: null,
    foundTargetSlotNum: 1,
    createNewRow: true,
  });
});

test("Cat202.2: computeReplacedBlankForecastDeduction and resolveExplicitPlaceholderSlotInGroup_ handle blank-status expense entries", () => {
  assert.equal(
    computeReplacedBlankForecastDeduction({ amount: "1,250.50", _isBlankStatusRef: true }),
    1250.5
  );
  assert.equal(
    computeReplacedBlankForecastDeduction({ amount: 500, allowReplaceBlankStatusRef: true }),
    500
  );
  assert.equal(
    computeReplacedBlankForecastDeduction({ amount: 500, _isBlankStatusRef: false }),
    0
  );

  const row = new Array(100).fill("");
  row[75] = "Forecast contractor";
  row[76] = 1200;
  row[80] = ""; // blank status
  row[81] = "EST-COST-1";
  const group = { parentRowNum: 2, allRowNums: [2], allRows: [[], row] };

  assert.equal(
    resolveExplicitPlaceholderSlotInGroup_(group, "directCost", {
      rowNum: 2,
      slotNum: 1,
      appId: "EST-COST-1",
      amount: 1200,
      allowReplaceBlankStatusRef: false,
    }),
    null,
    "Without allowReplaceBlankStatusRef, real-ID expense must NOT be overwritten"
  );
  assert.deepEqual(
    resolveExplicitPlaceholderSlotInGroup_(group, "directCost", {
      rowNum: 2,
      slotNum: 1,
      appId: "EST-COST-1",
      amount: 1200,
      allowReplaceBlankStatusRef: true,
    }),
    { rowNum: 2, slotNum: 1 },
    "With allowReplaceBlankStatusRef, blank-status expense forecast IS replaceable"
  );
});

test("Cat202.3: syncPostMoveInvoiceRechargedInGroup_ and buildRevenueOrBudgetWrites_ enforce recharged sync & post-placement floors", () => {
  const row = new Array(100).fill("");
  row[17] = 0; // Col R recharged_expenses initially £0
  row[32] = 5000; // Col AG revenue initially £5,000
  row[33] = 1000; // Col AH direct_costs initially £1,000
  row[35] = "Project";
  // Existing invoice £5,000 fee + moved invoice £10,000 gross (£2,000 recharged)
  row[41] = 5000; row[42] = "INV-1"; row[45] = "Paid"; row[46] = 0;
  row[48] = 10000; row[49] = "INV-2"; row[52] = "Sent"; row[53] = 2000;
  // Direct expenses (1 real £900 + 1 real £700 + 1 draft £500 + 1 placeholder £300)
  row[75] = "Vendor A"; row[76] = 900; row[80] = "Paid"; row[81] = "BILL-1";
  row[82] = "Vendor B"; row[83] = 700; row[87] = "Received"; row[88] = "BILL-2";
  row[89] = "Vendor C"; row[90] = 500; row[94] = "Draft"; row[95] = "BILL-DRAFT";
  const group = { parentRowNum: 2, allRowNums: [2], parentRow: row, allRows: [[], row] };

  assert.equal(sumNonAutoSlotRechargedFromGridRows(group.allRows, group.allRowNums), 2000);
  const rechSync = syncPostMoveInvoiceRechargedInGroup_(group);
  assert.equal(rechSync.bumpedRecharged, 2000);
  assert.deepEqual(rechSync.write, { range: "Confirmed!R2", values: [[2000]] });
  assert.equal(group.allRows[1][17], 2000);

  // Stale client sends newJobRevenue: 14000 -> reconciled up to £15,000 billable -> pure fee £13,000
  const invRes = buildRevenueOrBudgetWrites_(group, "invoice", {
    updateJobRevenue: true,
    newJobRevenue: 14000,
  });
  assert.equal(invRes.updatedRevenue, 13000);
  assert.deepEqual(invRes.writes, [{ range: "Confirmed!AG2", values: [[13000]] }]);

  // Direct costs floor ignores Draft (£500) -> real total £1,600 -> stale £1,200 bumped to £1,600
  assert.equal(sumRealExpensesFromGridRows(group.allRows, group.allRowNums), 1600);
  assert.equal(
    reconcileIncreasedJobDirectCostsTarget({
      requestedBudget: 1200,
      postPlacementRealDirectCosts: 1600,
    }),
    1600
  );
  const dcRes = buildRevenueOrBudgetWrites_(group, "directCost", {
    updateJobBudget: true,
    newJobBudget: 1200,
  });
  assert.equal(dcRes.updatedDirectCosts, 1600);
  assert.deepEqual(dcRes.writes, [{ range: "Confirmed!AH2", values: [[1600]] }]);

  // Variable Retainer M3 parity: includeDrafts counts Draft 100%-recharged (realInvCount: 1, realFeeInvoiced: 0)
  // while still excluding a slot with status "Placeholder" and a non-PLACE-INV ref.
  const vrRow = new Array(100).fill("");
  vrRow[41] = 400; vrRow[42] = "INV-VR-DRAFT"; vrRow[45] = "Draft"; vrRow[46] = 400;
  vrRow[48] = 900; vrRow[49] = "EST-2"; vrRow[52] = "Placeholder"; vrRow[53] = 0;
  const vrSum = sumRealInvoicesFromGridRows([[], vrRow], [2], { includeDrafts: true });
  assert.equal(vrSum.realInvCount, 1);
  assert.equal(vrSum.realFeeInvoiced, 0);
  assert.equal(vrSum.realInvoiced, 400);
});

test("Cat202.4: buildTriageSplitInvoiceRecommendation_ allows overflow createNewRow for project_code match with 3 occupied slots", () => {
  const splitOpt = buildTriageSplitInvoiceRecommendation_({
    invoiceRef: "RV-1239",
    invoiceClient: "Gong cha Ltd",
    invoiceAmount: 60000,
    lineItems: [
      { index: 0, description: "Website 2.0 RSC-2284 build", amount: 44000, isRecharged: false },
      { index: 1, description: "Other task", amount: 16000, isRecharged: false },
    ],
    candidateJobs: [
      {
        parentRowNum: 164,
        jobUuid: "25b30d94-7471-4073-bbdf-16a5fd62a533",
        client: "Gong cha Ltd",
        jobName: "GC : Website 2.0",
        projectCode: "RSC-2284",
        revenueNum: 14750,
        feeRevenueNum: 14750,
        rechargedExpensesNum: 0,
        totalRealInvoiced: 14750,
        uninvoicedRevenue: 0,
        isRetainer: false,
        isVariableRetainer: false,
        nonRealSlots: [], // all 3 slots full!
        firstAvailSlot: null,
      },
    ],
    pipelineJobs: [],
  });
  assert.ok(splitOpt, "Should produce partial split instead of dropping full 3-slot project_code match");
  assert.equal(splitOpt.splitAllocations.length, 1);
  assert.equal(splitOpt.splitAllocations[0].createNewRow, true);
  assert.equal(splitOpt.splitAllocations[0].totalRealInvoiced, 14750);
  assert.equal(splitOpt.splitAllocations[0].jobRechargedExpenses, 0);
});

test("Cat202.5: buildInvoiceRevenueMatchPrompt_ supports multi-invoice upward overrun and rejects manual placeholder ambiguity", () => {
  const multiUp = buildInvoiceRevenueMatchPrompt_({
    updatesInvoiceAmount: true,
    isFixedRetainer: false,
    isVariableRetainer: false,
    isOnlyInvoiceOnJob: false,
    otherNonAutoInvoiceTotal: 5000,
    otherRealFeeTotal: 5000,
    otherRealInvoiceGrossTotal: 5000,
    invoiceNo: "INV-2",
    jobName: "Build",
    clientName: "Acme",
    parentRowNum: 10,
    currentInvoiceAmount: 5000,
    newInvoiceAmount: 7000,
    currentOfWhichRechgd: 0,
    currentJobRevenue: 10000,
  });
  assert.ok(multiUp);
  assert.equal(multiUp.isMultiInvoiceJob, true);
  assert.equal(multiUp.newJobRevenue, 12000);
  assert.equal(multiUp.otherRealFeeTotal, 5000);

  // Manual placeholder present (otherNonAuto 6000 > otherRealGross 5000) -> null
  assert.equal(
    buildInvoiceRevenueMatchPrompt_({
      updatesInvoiceAmount: true,
      isOnlyInvoiceOnJob: false,
      otherNonAutoInvoiceTotal: 6000,
      otherRealFeeTotal: 5000,
      otherRealInvoiceGrossTotal: 5000,
      currentInvoiceAmount: 5000,
      newInvoiceAmount: 7000,
      currentJobRevenue: 10000,
    }),
    null
  );
});

test("Cat202.6: source-level wiring assertions for all 8 sibling fixes", () => {
  assert.ok(readRel("components/InvoicesEditModal.jsx").includes("pickFirstAvailableMoveTargetSlot"));
  assert.ok(readRel("components/DirectCostsEditModal.jsx").includes("pickFirstAvailableMoveTargetSlot"));
  assert.ok(readRel("components/DirectCostsEditModal.jsx").includes("handleSaveClick"));
  assert.ok(readRel("components/portal/PortalInvoiceDetailModal.jsx").includes("computeReplacedBlankForecastDeduction"));
  assert.ok(readRel("components/portal/PortalInvoiceDetailModal.jsx").includes("change_retainer_monthly_amount"));
  assert.ok(readRel("components/portal/PortalInvoiceDetailModal.jsx").includes("update_fixed_retainer_period_revenue"));
  assert.ok(readRel("components/portal/PortalDirectCostDetailModal.jsx").includes("computeReplacedBlankForecastDeduction"));
  assert.ok(readRel("components/inbox/OptionAJobAssignModal.jsx").includes("computeReplacedBlankForecastDeduction"));
  assert.ok(readRel("components/AssignAccountingItemsModal.jsx").includes("movedSessionAdj"));
  assert.ok(readRel("components/portal/PortalJobEditModal.jsx").includes("isDraftInvoice(inv.ref, inv.status)"));
  assert.ok(readRel("components/alerts/MultiLineInvoiceSplitCard.jsx").includes("handleConfigureExistingOrPipelineLine"));
  assert.ok(readRel("components/alerts/MultiLineInvoiceSplitCard.jsx").includes("stagedAllocAmount"));
  assert.ok(readRel("components/TriageAnalysisView.jsx").includes("projectDcOverrun"));
  assert.ok(readRel("components/TriageAnalysisView.jsx").includes("isMultiInvoiceJob"));
  assert.ok(readRel("services/relationalWorkspaceCatalogService.js").includes("syncPostMoveInvoiceRechargedInGroup_"));
  assert.ok(readRel("services/relationalWorkspaceCatalogService.js").includes("disallowedRetainerParent"));
  assert.ok(readRel("services/relationalWorkspaceJobsCoreService.js").includes("reconcileIncreasedJobDirectCostsTarget"));
  assert.ok(readRel("services/relationalTriageService.js").includes("sumRealInvoicesFromEntities(invoices).realFeeInvoiced"));
  assert.ok(readRel("services/triageActionsService.js").includes("sumRealInvoicesFromGridRows"));
});
