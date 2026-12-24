import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getJobInvoiceItems,
  getJobExpenseItems,
  resolveJobMatchCardPlacementTarget,
  shouldExcludeInvoiceSlotFromProjectedTotal,
  sumRealInvoicesFromGridRows,
  sumRealInvoicesFromEntities,
  reconcileIncreasedJobBillableTarget,
} from "../../utils/jobItemsHelpers.js";
import {
  resolveFixedRetainerPlacementPeriod,
  evaluateRetainerDirectCostPlacementPrompt,
} from "../../utils/retainerPlacementPromptHelpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function buildGongChaWebsiteJob() {
  return {
    id: "confirmed_164",
    jobUuid: "25b30d94-7471-4073-bbdf-16a5fd62a533",
    tabName: "Confirmed",
    client: "Gong cha Ltd",
    jobName: "GC : Website 2.0",
    projectCode: "RSC-2284",
    projectRetainer: "Project",
    revenue: 14750,
    rechargedExpenses: 0,
    rows: [
      {
        rowNum: 164,
        isParent: true,
        client: "Gong cha Ltd",
        jobName: "GC : Website 2.0",
        projectCode: "RSC-2284",
        projectRetainer: "Project",
        revenue: 14750,
        rechargedExpenses: 0,
        invoiceSlots: [
          { slotNum: 1, amount: 7375, ref: "RV-1194", sentDate: "10-Jul-26", status: "Paid", ofWhichRechgd: "" },
          { slotNum: 2, amount: 7375, ref: "RV-1200", sentDate: "1-Sep-26", status: "Paid", ofWhichRechgd: "" },
          { slotNum: 3, amount: "", ref: "", sentDate: "", status: "", ofWhichRechgd: "" },
        ],
        expenseSlots: [
          { slotNum: 1, description: "Design A", amount: 1200, date: "10-Jul-26", status: "Paid", transactionId: "EXP-1" },
          { slotNum: 2, description: "Design B", amount: 800, date: "1-Sep-26", status: "Paid", transactionId: "EXP-2" },
          { slotNum: 3, description: "", amount: "", date: "", status: "", transactionId: "" },
        ],
      },
    ],
  };
}

test("Cat201.1: resolveJobMatchCardPlacementTarget never targets occupied real slots (projects, 1/2/3 invoices, 0 items, expenses, fixed retainers)", () => {
  // Exact GC : Website 2.0 scenario: 2 real Paid invoices in Slots 1 & 2, Slot 3 empty, 0 placeholders
  const gcJob = buildGongChaWebsiteJob();
  const gcInvItems = getJobInvoiceItems(gcJob, false);
  const gcTarget = resolveJobMatchCardPlacementTarget({
    job: gcJob,
    mode: "invoice",
    isRetainer: false,
    currentItems: gcInvItems,
    unplacedItems: [],
  });
  assert.ok(gcTarget);
  assert.equal(gcTarget.rowNum, 164);
  assert.equal(gcTarget.slotNum, 3, "Must select empty Slot 3, NEVER occupied real Slot 1");
  assert.equal(gcTarget.slot, null);
  assert.equal(gcTarget.createNewRow, false);

  // Single real invoice in Slot 1, Slots 2 & 3 empty -> targets Slot 2
  const oneInvJob = {
    ...gcJob,
    rows: [
      {
        ...gcJob.rows[0],
        invoiceSlots: [
          { slotNum: 1, amount: 14750, ref: "RV-1194", sentDate: "10-Jul-26", status: "Paid" },
          { slotNum: 2, amount: "", ref: "", sentDate: "", status: "" },
          { slotNum: 3, amount: "", ref: "", sentDate: "", status: "" },
        ],
      },
    ],
  };
  const oneInvTarget = resolveJobMatchCardPlacementTarget({
    job: oneInvJob,
    mode: "invoice",
    isRetainer: false,
    currentItems: getJobInvoiceItems(oneInvJob, false),
    unplacedItems: [],
  });
  assert.equal(oneInvTarget.slotNum, 2);
  assert.equal(oneInvTarget.slot, null);
  assert.equal(oneInvTarget.createNewRow, false);

  // All 3 slots occupied by real invoices on a single-row project -> overflow createNewRow: true
  const fullInvJob = {
    ...gcJob,
    rows: [
      {
        ...gcJob.rows[0],
        invoiceSlots: [
          { slotNum: 1, amount: 5000, ref: "RV-1", sentDate: "10-Jul-26", status: "Paid" },
          { slotNum: 2, amount: 5000, ref: "RV-2", sentDate: "1-Sep-26", status: "Paid" },
          { slotNum: 3, amount: 4750, ref: "RV-3", sentDate: "1-Oct-26", status: "Sent" },
        ],
      },
    ],
  };
  const fullTarget = resolveJobMatchCardPlacementTarget({
    job: fullInvJob,
    mode: "invoice",
    isRetainer: false,
    currentItems: getJobInvoiceItems(fullInvJob, false),
    unplacedItems: [],
  });
  assert.equal(fullTarget.createNewRow, true);
  assert.equal(fullTarget.slotNum, 1);
  assert.equal(fullTarget.slot, null);
  assert.equal(fullTarget.label, "New invoice entry");

  // Job with 0 invoices and 0 placeholders -> non-null Slot 1 so button renders
  const emptyInvJob = {
    ...gcJob,
    rows: [
      {
        ...gcJob.rows[0],
        invoiceSlots: [
          { slotNum: 1, amount: "", ref: "", sentDate: "", status: "" },
          { slotNum: 2, amount: "", ref: "", sentDate: "", status: "" },
          { slotNum: 3, amount: "", ref: "", sentDate: "", status: "" },
        ],
      },
    ],
  };
  const emptyTarget = resolveJobMatchCardPlacementTarget({
    job: emptyInvJob,
    mode: "invoice",
    isRetainer: false,
    currentItems: [],
    unplacedItems: [],
  });
  assert.ok(emptyTarget);
  assert.equal(emptyTarget.rowNum, 164);
  assert.equal(emptyTarget.slotNum, 1);
  assert.equal(emptyTarget.createNewRow, false);

  // Job with an auto-placeholder in Slot 3 -> targets the placeholder
  const phSlot = { slotNum: 3, amount: 5000, ref: "PLACE-INV-1", sentDate: "1-Dec-26", status: "" };
  const phJob = {
    ...gcJob,
    rows: [
      {
        ...gcJob.rows[0],
        invoiceSlots: [
          { slotNum: 1, amount: 5000, ref: "RV-1", sentDate: "10-Jul-26", status: "Paid" },
          { slotNum: 2, amount: 5000, ref: "RV-2", sentDate: "1-Sep-26", status: "Paid" },
          phSlot,
        ],
      },
    ],
  };
  const phItems = getJobInvoiceItems(phJob, false);
  const phUnplaced = phItems.filter((it) => String(it.ref || "").startsWith("PLACE-"));
  const phTarget = resolveJobMatchCardPlacementTarget({
    job: phJob,
    mode: "invoice",
    isRetainer: false,
    currentItems: phItems,
    unplacedItems: phUnplaced,
  });
  assert.equal(phTarget.slotNum, 3);
  assert.equal(phTarget.slot.ref, "PLACE-INV-1");
  assert.equal(phTarget.createNewRow, false);

  // Expense mode: 2 real expenses -> targets Slot 3; all 3 real -> overflow
  const expTarget2 = resolveJobMatchCardPlacementTarget({
    job: gcJob,
    mode: "expense",
    isRetainer: false,
    currentItems: getJobExpenseItems(gcJob, false),
    unplacedItems: [],
  });
  assert.equal(expTarget2.slotNum, 3);
  assert.equal(expTarget2.slot, null);
  assert.equal(expTarget2.createNewRow, false);

  const fullExpJob = {
    ...gcJob,
    rows: [
      {
        ...gcJob.rows[0],
        expenseSlots: [
          { slotNum: 1, description: "A", amount: 100, status: "Paid", transactionId: "E-1" },
          { slotNum: 2, description: "B", amount: 200, status: "Paid", transactionId: "E-2" },
          { slotNum: 3, description: "C", amount: 300, status: "Paid", transactionId: "E-3" },
        ],
      },
    ],
  };
  const expTargetFull = resolveJobMatchCardPlacementTarget({
    job: fullExpJob,
    mode: "expense",
    isRetainer: false,
    currentItems: getJobExpenseItems(fullExpJob, false),
    unplacedItems: [],
  });
  assert.equal(expTargetFull.createNewRow, true);
  assert.equal(expTargetFull.slotNum, 1);
  assert.equal(expTargetFull.label, "New direct cost");

  // Multi-row fixed retainer with all periods real -> NEVER createNewRow: true and NEVER occupied Slot 1
  const fixedRetJob = {
    id: "ret_10",
    tabName: "Confirmed",
    client: "Acme Ltd",
    jobName: "Monthly Retainer",
    projectRetainer: "Retainer",
    isRetainer: true,
    isVariableRetainer: false,
    revenue: 5000,
    rows: [
      { rowNum: 10, isParent: true, projectRetainer: "Retainer", revenue: 5000, invoiceSlots: [], expenseSlots: [] },
      {
        rowNum: 11,
        isParent: false,
        invoiceSlots: [{ slotNum: 1, amount: 5000, ref: "INV-1", sentDate: "2026-10-01", status: "Paid" }],
        expenseSlots: [],
      },
      {
        rowNum: 12,
        isParent: false,
        invoiceSlots: [{ slotNum: 1, amount: 5000, ref: "INV-2", sentDate: "2026-11-01", status: "Paid" }],
        expenseSlots: [],
      },
    ],
  };
  const retTarget = resolveJobMatchCardPlacementTarget({
    job: fixedRetJob,
    mode: "invoice",
    isRetainer: true,
    currentItems: getJobInvoiceItems(fixedRetJob, true),
    unplacedItems: [],
  });
  assert.ok(retTarget);
  assert.equal(retTarget.createNewRow, false);
  assert.equal(retTarget.slotNum, null, "Must not target occupied real Slot 1 on a fixed retainer");
  assert.equal(retTarget.slot, null);
});

test("Cat201.2: shouldExcludeInvoiceSlotFromProjectedTotal and retainer helpers never drop occupied real slots", () => {
  const realSlot1 = { slotNum: 1, amount: 7375, ref: "RV-1194", status: "Paid" };
  const realSlot2 = { slotNum: 2, amount: 7375, ref: "RV-1200", status: "Paid" };

  // Passing occupied Slot 1 (RV-1194) when placing RV-1239 MUST NOT exclude it
  assert.equal(
    shouldExcludeInvoiceSlotFromProjectedTotal({
      slot: realSlot1,
      rowNum: 164,
      targetRowNum: 164,
      targetSlotNum: 1,
      createNewRow: false,
      targetSlotObj: realSlot1,
      incomingInvoiceNos: ["RV-1239"],
    }),
    false
  );

  // Projected total with both existing real invoices + £44,000 = £58,750 (NOT £51,375)
  const keptTotal = [realSlot1, realSlot2]
    .filter(
      (sl) =>
        !shouldExcludeInvoiceSlotFromProjectedTotal({
          slot: sl,
          rowNum: 164,
          targetRowNum: 164,
          targetSlotNum: 1,
          targetSlotObj: realSlot1,
          incomingInvoiceNos: ["RV-1239"],
        })
    )
    .reduce((sum, sl) => sum + sl.amount, 0);
  assert.equal(keptTotal + 44000, 58750);

  // Placeholder slot IS excluded
  const phSlot = { slotNum: 3, amount: 5000, ref: "PLACE-INV-1", status: "" };
  assert.equal(
    shouldExcludeInvoiceSlotFromProjectedTotal({
      slot: phSlot,
      rowNum: 164,
      targetRowNum: 164,
      targetSlotNum: 3,
      targetSlotObj: phSlot,
      incomingInvoiceNos: ["RV-1239"],
    }),
    true
  );

  // Explicitly chosen blank-status forecast ref IS excluded
  const forecastSlot = { slotNum: 2, amount: 4000, ref: "EST-2026", status: "", _isBlankStatusRef: true };
  assert.equal(
    shouldExcludeInvoiceSlotFromProjectedTotal({
      slot: forecastSlot,
      rowNum: 164,
      targetRowNum: 164,
      targetSlotNum: 2,
      targetSlotObj: forecastSlot,
      incomingInvoiceNos: ["RV-1239"],
    }),
    true
  );

  // Exact same invoice number updating itself IS excluded
  assert.equal(
    shouldExcludeInvoiceSlotFromProjectedTotal({
      slot: realSlot1,
      rowNum: 164,
      targetRowNum: 164,
      targetSlotNum: 1,
      targetSlotObj: realSlot1,
      incomingInvoiceNos: ["#rv-1194"],
    }),
    true
  );

  // Retainer period helper does NOT drop occupied real invoice/expense when targetSlotNum hits it
  const fixedRetJob = {
    id: "ret_50",
    tabName: "Confirmed",
    type: "Confirmed",
    client: "Acme Ltd",
    jobName: "Retainer",
    projectRetainer: "Retainer",
    isRetainer: true,
    isVariableRetainer: false,
    revenue: 5000,
    directCosts: 3000,
    rows: [
      { rowNum: 50, isParent: true, projectRetainer: "Retainer", revenue: 5000, directCosts: 3000, invoiceSlots: [], expenseSlots: [] },
      {
        rowNum: 51,
        isParent: false,
        invoiceSlots: [{ slotNum: 1, amount: 5000, ref: "INV-100", sentDate: "2026-12-01", status: "Paid" }],
        expenseSlots: [{ slotNum: 1, amount: 1800, description: "Contractor", date: "2026-12-01", status: "Paid", transactionId: "BILL-100" }],
      },
    ],
  };

  const retInvPeriod = resolveFixedRetainerPlacementPeriod({
    job: fixedRetJob,
    itemType: "invoice",
    targetRowNum: 51,
    targetSlotNum: 1,
    replacePlaceholderSlot: fixedRetJob.rows[1].invoiceSlots[0],
    incomingRefs: ["INV-200"],
  });
  assert.equal(retInvPeriod.existingCommittedAmount, 5000, "Must preserve INV-100 when placing different INV-200");

  const retInvSelf = resolveFixedRetainerPlacementPeriod({
    job: fixedRetJob,
    itemType: "invoice",
    targetRowNum: 51,
    targetSlotNum: 1,
    replacePlaceholderSlot: fixedRetJob.rows[1].invoiceSlots[0],
    incomingRefs: ["INV-100"],
  });
  assert.equal(retInvSelf.existingCommittedAmount, 0, "Must exclude INV-100 when updating INV-100 itself");

  const retExpPrompt = evaluateRetainerDirectCostPlacementPrompt({
    job: fixedRetJob,
    incomingNetAmount: 1200,
    targetRowNum: 51,
    targetSlotNum: 1,
    replacePlaceholderSlot: fixedRetJob.rows[1].expenseSlots[0],
    incomingRefs: ["BILL-200"],
  });
  assert.equal(retExpPrompt.shouldPrompt, false, "£1,800 existing + £1,200 new = £3,000 exact budget");
});

test("Cat201.3: reconcileIncreasedJobBillableTarget + sum helpers enforce post-placement invoice floor", () => {
  // Exact GC : Website 2.0 relational entities after RV-1239 placed into Slot 3
  const entities = [
    { amount: 7375, invoice_ref: "RV-1194", status: "Paid", of_which_recharged: 0, is_placeholder: false },
    { amount: 7375, invoice_ref: "RV-1200", status: "Paid", of_which_recharged: 0, is_placeholder: false },
    { amount: 44000, invoice_ref: "RV-1239", status: "Sent", of_which_recharged: 0, is_placeholder: false },
  ];
  const entitySums = sumRealInvoicesFromEntities(entities);
  assert.equal(entitySums.realInvoiced, 58750);
  assert.equal(entitySums.realFeeInvoiced, 58750);

  // Stale client sends 51375 -> reconciled upward to 58750
  assert.equal(
    reconcileIncreasedJobBillableTarget({
      requestedBillable: 51375,
      postPlacementRealInvoiced: entitySums.realInvoiced,
      postPlacementRealFeeInvoiced: entitySums.realFeeInvoiced,
      rechargedExpenses: 0,
    }),
    58750
  );

  // Single existing £14,750 + new £44,000 where stale client sends 44000 -> reconciled to 58750
  assert.equal(
    reconcileIncreasedJobBillableTarget({
      requestedBillable: 44000,
      postPlacementRealInvoiced: 58750,
      postPlacementRealFeeInvoiced: 58750,
      rechargedExpenses: 0,
    }),
    58750
  );

  // Grid row sum parity (ignores placeholder & draft)
  const row = new Array(65).fill("");
  row[41] = 7375; row[42] = "RV-1194"; row[45] = "Paid"; row[46] = 0;
  row[48] = 7375; row[49] = "RV-1200"; row[52] = "Paid"; row[53] = 0;
  row[55] = 44000; row[56] = "RV-1239"; row[59] = "Sent"; row[60] = 0;
  const rowPh = new Array(65).fill("");
  rowPh[41] = 5000; rowPh[42] = "PLACE-INV-1"; rowPh[45] = "";
  rowPh[48] = 9000; rowPh[49] = "INV-DRAFT"; rowPh[52] = "Draft";
  const gridSums = sumRealInvoicesFromGridRows([[], row, rowPh], [2, 3]);
  assert.equal(gridSums.realInvoiced, 58750);
  assert.equal(gridSums.realFeeInvoiced, 58750);

  // Recharged reclassification keeps total billable at 10000 (pure fee = 8000)
  assert.equal(
    reconcileIncreasedJobBillableTarget({
      requestedBillable: 10000,
      postPlacementRealInvoiced: 10000,
      postPlacementRealFeeInvoiced: 8000,
      rechargedExpenses: 2000,
    }),
    10000
  );

  // Credit note placement respects reduced billable without flooring upward
  assert.equal(
    reconcileIncreasedJobBillableTarget({
      requestedBillable: 40000,
      postPlacementRealInvoiced: 50000,
      postPlacementRealFeeInvoiced: 50000,
      isCreditNotePlacement: true,
    }),
    40000
  );

  // Fixed retainer respects requestedBillable unchanged
  assert.equal(
    reconcileIncreasedJobBillableTarget({
      requestedBillable: 5000,
      postPlacementRealInvoiced: 15000,
      postPlacementRealFeeInvoiced: 15000,
      isFixedRetainer: true,
    }),
    5000
  );

  // Variable retainer floors at realFeeInvoiced + rechargedExpenses
  assert.equal(
    reconcileIncreasedJobBillableTarget({
      requestedBillable: 8000,
      postPlacementRealInvoiced: 12000,
      postPlacementRealFeeInvoiced: 10000,
      rechargedExpenses: 2000,
      isVariableRetainer: true,
    }),
    12000
  );
});

test("Cat201.4: source-level wiring checks across JobMatchCard, PlaceInvoiceModal, and all 4 backend placement services", () => {
  const jmcSrc = readRel("components/JobMatchCard.jsx");
  assert.ok(jmcSrc.includes("resolveJobMatchCardPlacementTarget"), "JobMatchCard must use resolveJobMatchCardPlacementTarget");
  assert.ok(jmcSrc.includes("Boolean(activeTarget.createNewRow)"), "JobMatchCard must pass Boolean(activeTarget.createNewRow)");

  const pimSrc = readRel("components/PlaceInvoiceModal.jsx");
  assert.ok(pimSrc.includes("shouldExcludeInvoiceSlotFromProjectedTotal"), "PlaceInvoiceModal must use shouldExcludeInvoiceSlotFromProjectedTotal");

  for (const svcPath of [
    "services/relationalTriageService.js",
    "services/relationalWorkspaceJobsCoreService.js",
    "services/relationalWorkspaceCatalogService.js",
    "services/workspacesItemsService.js",
  ]) {
    const src = readRel(svcPath);
    assert.ok(src.includes("reconcileIncreasedJobBillableTarget"), `${svcPath} must invoke reconcileIncreasedJobBillableTarget`);
  }

  // Ensure assignInvoiceToJobDirect computes updateJobRevenue AFTER the placement loop
  const catSrc = readRel("services/relationalWorkspaceCatalogService.js");
  const loopIdx = catSrc.indexOf("for (let i = 0; i < invoiceList.length; i++)");
  const floorIdx = catSrc.indexOf("reconcileIncreasedJobBillableTarget({", loopIdx);
  assert.ok(loopIdx > 0 && floorIdx > loopIdx, "assignInvoiceToJobDirect must reconcile revenue AFTER placing invoices");
});
