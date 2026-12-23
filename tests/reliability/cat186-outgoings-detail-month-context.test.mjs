import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizeContractorNameForMatch,
  matchesContractorCandidate,
  computeMonthWindowBounds,
  classifyContractorRelatedExpenses,
} from "../../services/contractorRelatedExpensesService.js";
import {
  prepareBlockForMonthMove,
  reconcileDestPlaceholdersWithMovedBill,
  isStaleOutgoingsAlertResolvedBySave,
} from "../../utils/helpers.js";

const ROOT = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

test("Cat186.1: normalizeContractorNameForMatch strips suffixes, punctuation, and leading quotes", () => {
  assert.equal(normalizeContractorNameForMatch("'Georgina Walls Ltd."), "georgina walls");
  assert.equal(normalizeContractorNameForMatch("Acme Creative LLP"), "acme creative");
  assert.equal(normalizeContractorNameForMatch("  Studio   North, Inc. "), "studio north");
});

test("Cat186.2: matchesContractorCandidate handles exact, legal suffix, reversed tokens, single-word, and rejects false positives", () => {
  assert.equal(
    matchesContractorCandidate("Georgina Walls", { supplierName: "Georgina Walls Ltd" }),
    true
  );
  assert.equal(
    matchesContractorCandidate("Georgina Walls", { supplierName: "Walls, Georgina" }),
    true
  );
  assert.equal(
    matchesContractorCandidate("Georgina Walls", { description: "Nov design work by Georgina Walls" }),
    true
  );
  assert.equal(
    matchesContractorCandidate("FreelancerX", { supplierName: "FreelancerX Studio" }),
    true
  );
  // Single short token false-positive rejection (strict token equality in description)
  assert.equal(
    matchesContractorCandidate("Ed", { description: "Edited marketing assets" }),
    false
  );
  assert.equal(
    matchesContractorCandidate("Art", { description: "Partial delivery fee" }),
    false
  );
  assert.equal(
    matchesContractorCandidate("Georgina Walls", { supplierName: "Different Agency", description: "General retainer" }),
    false
  );
});

test("Cat186.3: computeMonthWindowBounds clamps windowMonths and rolls over year boundaries", () => {
  const b1 = computeMonthWindowBounds("2026-11", 2);
  assert.equal(b1.targetPeriodYm, "2026-11");
  assert.equal(b1.windowStartYm, "2026-09");
  assert.equal(b1.windowEndYm, "2027-01");
  assert.equal(b1.windowLabel, "Sep 26 – Jan 27");

  const b2 = computeMonthWindowBounds("", 2, "Jan 26");
  assert.equal(b2.targetPeriodYm, "2026-01");
  assert.equal(b2.windowStartYm, "2025-11");
  assert.equal(b2.windowEndYm, "2026-03");
  assert.equal(b2.windowLabel, "Nov 25 – Mar 26");

  const clampedHigh = computeMonthWindowBounds("2026-06", 99);
  assert.equal(clampedHigh.windowStartYm, "2025-12");
  assert.equal(clampedHigh.windowEndYm, "2026-12");
});

test("Cat186.4: classifyContractorRelatedExpenses filters unassigned, job direct costs, and other contractor rows cleanly", () => {
  const commonArgs = {
    contractorName: "Georgina Walls",
    periodYm: "2026-11",
    windowMonths: 2,
    outgoingItemUuid: "oi-georgina",
    excludeAppIds: ["bill-already-here"],
    accountingTool: "QuickBooks",
    accountingDirectCosts: [
      // Unassigned QuickBooks USD bill in target month (native 1000 * rate 0.8 = 800 GBP)
      {
        id: "dc-1",
        external_id: "1001",
        supplier_name: "Georgina Walls Ltd",
        description: "Nov freelance design",
        account_name: "Contractors",
        txn_date: "2026-11-18",
        net_amount: 1000,
        vat_amount: 0,
        gross_amount: 1000,
        status: "RECEIVED",
        currency_code: "USD",
        currency_rate: 0.8,
        bill_details: { provider: "quickbooks", supplierName: "Georgina Walls Ltd" },
      },
      // Already assigned to current contractor row -> must be excluded from unassignedBills
      {
        id: "dc-2",
        external_id: "bill-already-here",
        supplier_name: "Georgina Walls",
        description: "Already in cell",
        txn_date: "2026-11-05",
        net_amount: 500,
        status: "PAID",
        bill_details: { provider: "xero", supplierName: "Georgina Walls" },
      },
      // Voided bill -> must be excluded
      {
        id: "dc-3",
        external_id: "1003",
        supplier_name: "Georgina Walls",
        description: "Void bill",
        txn_date: "2026-11-10",
        net_amount: 400,
        status: "VOIDED",
        bill_details: { provider: "quickbooks", supplierName: "Georgina Walls" },
      },
      // Permanently ignored bill -> must be excluded
      {
        id: "dc-4",
        external_id: "1004",
        supplier_name: "Georgina Walls",
        description: "Ignored bill",
        txn_date: "2026-11-12",
        net_amount: 300,
        status: "RECEIVED",
        bill_details: { provider: "quickbooks", supplierName: "Georgina Walls" },
      },
      // Out of window bill (2026-03) -> must be excluded
      {
        id: "dc-5",
        external_id: "1005",
        supplier_name: "Georgina Walls",
        description: "Old bill",
        txn_date: "2026-03-12",
        net_amount: 900,
        status: "PAID",
        bill_details: { provider: "quickbooks", supplierName: "Georgina Walls" },
      },
      // Linked to a job expense
      {
        id: "dc-6",
        external_id: "1006",
        supplier_name: "Georgina Walls",
        description: "Campaign copy",
        txn_date: "2026-11-20",
        net_amount: 600,
        status: "RECEIVED",
        bill_details: { provider: "quickbooks", supplierName: "Georgina Walls" },
      },
      // Linked to another contractor row in Outgoings
      {
        id: "dc-7",
        external_id: "1007",
        supplier_name: "Georgina Walls",
        description: "Misallocated bill",
        txn_date: "2026-10-15",
        net_amount: 750,
        status: "PAID",
        bill_details: { provider: "quickbooks", supplierName: "Georgina Walls" },
      },
    ],
    ignoredDirectCosts: [
      {
        client_id: "c1",
        item_type: "direct_cost",
        item_key: "1004",
        external_id: "1004",
        accounting_record_id: "dc-4",
      },
    ],
    jobs: [
      {
        id: "job-1",
        tab_type: "confirmed",
        customer_name: "Client Alpha",
        job_name: "Autumn Launch",
        project_code: "P-101",
        start_date: "2026-10-01",
        end_date: "2026-12-31",
        sheet_row_num: 42,
      },
    ],
    jobExpenses: [
      {
        id: "je-1",
        job_id: "job-1",
        accounting_direct_cost_id: "dc-6",
        external_app_id: "1006",
        description: "Campaign copy",
        amount: 600,
        received_date: "2026-11-20",
        status: "Received",
        is_placeholder: false,
      },
    ],
    outgoingItems: [
      { id: "oi-georgina", name: "Georgina Walls", section: "contractor", sheet_row_num: 15 },
      { id: "oi-other", name: "Design Pool", section: "contractor", sheet_row_num: 22 },
    ],
    contractorEntries: [
      {
        id: "ce-self",
        outgoing_item_id: "oi-georgina",
        period_ym: "2026-11",
        external_app_id: "PLACE-EXP-Nov-26-Georg-3328",
        amount: 1225,
        description: "Georgina expense",
        is_placeholder: true,
      },
      {
        id: "ce-other-real",
        outgoing_item_id: "oi-other",
        accounting_direct_cost_id: "dc-7",
        period_ym: "2026-10",
        external_app_id: "1007",
        amount: 750,
        description: "Misallocated bill",
        received_date: "2026-10-15",
        status: "Paid",
        is_placeholder: false,
      },
    ],
  };

  const nonAdminRes = classifyContractorRelatedExpenses({ ...commonArgs, isSysAdmin: false });
  assert.equal(nonAdminRes.unassignedBills.length, 1);
  assert.equal(nonAdminRes.unassignedBills[0].appId, "1001");
  assert.equal(nonAdminRes.unassignedBills[0].amount, 800); // QuickBooks native * rate
  assert.equal(nonAdminRes.unassignedBills[0].inTargetMonth, true);

  assert.equal(nonAdminRes.jobDirectCosts.length, 1);
  assert.equal(nonAdminRes.jobDirectCosts[0].jobName, "Autumn Launch");
  assert.equal(nonAdminRes.jobDirectCosts[0].tabType, "confirmed");
  assert.equal("sheetRow" in nonAdminRes.jobDirectCosts[0], false, "Rule 13: sheetRow must be omitted for non-admins");

  assert.equal(nonAdminRes.otherContractorRows.length, 1);
  assert.equal(nonAdminRes.otherContractorRows[0].contractorRowName, "Design Pool");
  assert.equal(nonAdminRes.otherContractorRows[0].monthLabel, "Oct 26");
  assert.equal(nonAdminRes.totalFound, 3);

  const adminRes = classifyContractorRelatedExpenses({ ...commonArgs, isSysAdmin: true });
  assert.equal(adminRes.jobDirectCosts[0].sheetRow, 42);
});

test("Cat186.5: API routing, static guards, AlertSelectionView, and OutgoingsDetailModal source contracts hold", () => {
  const triageSrc = readRel("pages/api/triage.js");
  assert.match(triageSrc, /handleGetContractorRelatedExpenses/);
  assert.match(triageSrc, /"get_contractor_related_expenses"/);
  assert.match(triageSrc, /action === "get_contractor_related_expenses"/);

  const workspacesSrc = readRel("services/workspaces.js");
  assert.match(workspacesSrc, /handleGetContractorRelatedExpenses/);

  const staticGuardSrc = readRel("scripts/check-stage-static-guards.mjs");
  assert.match(staticGuardSrc, /"contractorRelatedExpensesService"/);

  const modalSrc = readRel("components/OutgoingsDetailModal.jsx");
  assert.match(modalSrc, /get_contractor_related_expenses/);
  assert.match(modalSrc, /Month summary/);
  assert.match(modalSrc, /Entries in \{activeMonthLabel\}/);
  assert.match(modalSrc, /No other entries are sitting in/);
  assert.match(modalSrc, /Also found for \{contractorDisplayName\}/);
  assert.match(modalSrc, /deletingAlertedEntry/);
  assert.match(modalSrc, /isAdmin \? "UNRECON-GAP" : "Unreconciled balance"/);
  assert.doesNotMatch(modalSrc, /Confirmed tab/);

  // Regression guard: scrollable bodyRef must be a normal block scroll container (not flex column)
  // and overflow:hidden section cards must declare flexShrink: 0 so Flexbox never clips them vertically.
  const bodyRefMatch = modalSrc.match(/ref=\{bodyRef\}[\s\S]*?style=\{\{([\s\S]*?)\}\}/);
  assert.ok(bodyRefMatch, "bodyRef scroll container style found");
  assert.doesNotMatch(bodyRefMatch[1], /flexDirection:\s*["']column["']/);
  assert.match(modalSrc, /\{\/\* Entries in \[Month\] list \*\/\}[\s\S]*?overflow:\s*"hidden",\s*flexShrink:\s*0/);
  assert.match(modalSrc, /\{\/\* Option B: Also found for \[Contractor\][\s\S]*?overflow:\s*"hidden",\s*flexShrink:\s*0/);

  // Regression guard: Save expense button stays disabled/greyed out until form fields actually change
  assert.match(modalSrc, /initialFormSnapshot/);
  assert.match(modalSrc, /const hasFormChanges = useMemo\(/);
  assert.match(modalSrc, /disabled=\{saving \|\| deleting \|\| !hasFormChanges\}/);

  // Move to month contracts: batch update preserves topNote on both cells, blocks commissions,
  // and only triggers onMoved when moving the alerted entry itself.
  assert.match(modalSrc, /action:\s*"update_outgoing_notes_batch"/);
  assert.match(modalSrc, /prepareBlockForMonthMove/);
  assert.match(modalSrc, /topNote:\s*sourceTopNote/);
  assert.match(modalSrc, /topNote:\s*destTopNote/);
  assert.match(modalSrc, /if \(movingAlertedEntry \|\| resolvedByReconcile\)/);
  assert.match(modalSrc, /Move to month\.\.\./);
  assert.match(modalSrc, /const canMove = Boolean\(\s*!isActiveMonthLocked &&\s*!isCommissionBlock/);

  const alertSelSrc = readRel("components/AlertSelectionView.jsx");
  assert.match(alertSelSrc, /actionTarget\.sourceAlert \|\| actionTarget\.sourceProactiveAlert/);
  assert.match(alertSelSrc, /onSaved=\{\(\{ target, blocks, cellTotal, isAlertedEntry, updatedBlock, resolvedAlert, resolutionMessage \}\)/);
  assert.match(alertSelSrc, /onMoved=\{handleOutgoingsMoved\}/);
  assert.match(alertSelSrc, /action:\s*"resolve_proactive_alert"/);
  assert.match(alertSelSrc, /removeResolvedProactiveAlert\(alertKey, rowIndex\)/);
  const triageViewSrc = readRel("components/TriageAnalysisView.jsx");
  assert.match(triageViewSrc, /onMoved=\{\(movedTarget\)/);

  // Adjacent month unlock, reconciliation, and auto-clear contracts
  const outgoingsSvcSrc = readRel("services/workspacesOutgoingsService.js");
  assert.match(outgoingsSvcSrc, /reconciledYms/);
  assert.match(modalSrc, /reconcileDestPlaceholdersWithMovedBill/);
  assert.match(modalSrc, /isStaleOutgoingsAlertResolvedBySave/);
  assert.match(modalSrc, /resolvedByReconcile/);
  assert.match(modalSrc, /isActiveMonthLocked = Boolean\(!isAdmin/);
});

test("Cat186.6: prepareBlockForMonthMove handles synced bills, placeholders, UNRECON-GAP, and commissions verbatim", () => {
  const realBill = {
    appId: "a1b2c3d4-1111-2222-3333-444455556666",
    amount: 450,
    description: "Real bill",
    status: "Received",
    recDate: "10-Nov-26",
    payDate: "28-Nov-26",
  };
  const movedReal = prepareBlockForMonthMove(realBill, {
    contractorName: "Scott Coello",
    destMonthLabel: "Dec 26",
    destPeriodYm: "2026-12",
    destRecDate: "5-Dec-26",
    destPayDate: "28-Dec-26",
  });
  assert.deepEqual(movedReal, realBill);

  const phBlock = {
    appId: "MANUAL-EXP-Nov-26-Scott-6029",
    amount: 700,
    description: "Scott Coello - Cribble expense",
    status: "pending",
    recDate: "5-Dec-26",
    payDate: "28-Jan-27",
  };
  const movedPh = prepareBlockForMonthMove(phBlock, {
    contractorName: "Scott Coello - Cribble",
    destMonthLabel: "Dec 26",
    destPeriodYm: "2026-12",
    destRecDate: "5-Jan-27",
    destPayDate: "28-Feb-27",
  });
  assert.equal(movedPh.appId, "MANUAL-EXP-Dec-26-Scott-6029");
  assert.equal(movedPh.recDate, "5-Jan-27");
  assert.equal(movedPh.payDate, "28-Feb-27");

  const gapBlock = {
    appId: "UNRECON-GAP-Nov-26-Scott-9999",
    amount: 300,
    description: "Manual/Unaccounted balance (Gap)",
    status: "",
    recDate: "5-Nov-26",
    payDate: "28-Nov-26",
  };
  const movedGap = prepareBlockForMonthMove(gapBlock, {
    contractorName: "Scott Coello",
    destMonthLabel: "Jan 27",
    destPeriodYm: "2027-01",
    destRecDate: "5-Jan-27",
    destPayDate: "28-Jan-27",
    randomFn: () => 0.5,
  });
  assert.equal(movedGap.appId, "PLACE-EXP-Jan-27-Scott-5500");
  assert.equal(movedGap.description, "Placeholder Entry - Scott Coello");
  assert.equal(movedGap.recDate, "5-Jan-27");
  assert.equal(movedGap.payDate, "28-Jan-27");

  const commBlock = {
    appId: "PLACE-COMM-1234",
    amount: 250,
    description: "Job commission",
    status: "",
    recDate: "5-Nov-26",
    payDate: "28-Nov-26",
  };
  assert.equal(
    prepareBlockForMonthMove(commBlock, {
      contractorName: "Scott Coello",
      destMonthLabel: "Dec 26",
      destPeriodYm: "2026-12",
      destRecDate: "5-Dec-26",
      destPayDate: "28-Dec-26",
    }),
    commBlock
  );
});

test("Cat186.7: reconcileDestPlaceholdersWithMovedBill clears matching placeholder, partially reduces larger placeholder, and skips real/commission blocks", () => {
  // Exact £350 bill moved into Oct 26 with £350 alerted placeholder -> cleared
  const exactRes = reconcileDestPlaceholdersWithMovedBill(
    [
      { appId: "PLACE-EXP-Oct-26-Fellt-1111", amount: 350, status: "", description: "Placeholder" },
      { appId: "PLACE-COMM-9999", amount: 200, status: "", description: "Commission" },
      { appId: "aaaa1111-2222-3333-4444-555566667777", amount: 500, status: "Paid", description: "Existing paid bill" },
    ],
    350,
    { targetAlertAppId: "PLACE-EXP-Oct-26-Fellt-1111" }
  );
  assert.equal(exactRes.alertedPlaceholderCleared, true);
  assert.deepEqual(exactRes.removedAppIds, ["PLACE-EXP-Oct-26-Fellt-1111"]);
  assert.equal(exactRes.reducedEntries.length, 0);
  assert.equal(exactRes.absorbedAmount, 350);
  assert.equal(exactRes.remainingPlaceholderTotal, 0);
  assert.equal(exactRes.reconciledBlocks.length, 2); // commission + paid bill untouched

  // £350 bill against £500 alerted placeholder -> reduces to £150, alert not cleared
  const partialRes = reconcileDestPlaceholdersWithMovedBill(
    [{ appId: "PLACE-EXP-Oct-26-Fellt-2222", amount: 500, status: "", description: "Placeholder" }],
    350,
    { targetAlertAppId: "PLACE-EXP-Oct-26-Fellt-2222" }
  );
  assert.equal(partialRes.alertedPlaceholderCleared, false);
  assert.equal(partialRes.removedAppIds.length, 0);
  assert.deepEqual(partialRes.reducedEntries, [
    { appId: "PLACE-EXP-Oct-26-Fellt-2222", previousAmount: 500, newAmount: 150 },
  ]);
  assert.equal(partialRes.absorbedAmount, 350);
  assert.equal(partialRes.remainingPlaceholderTotal, 150);
  assert.equal(partialRes.reconciledBlocks[0].amount, 150);

  // Prioritizes targetAlertAppId over earlier non-alerted placeholder
  const prioRes = reconcileDestPlaceholdersWithMovedBill(
    [
      { appId: "PLACE-EXP-Oct-26-Other-1111", amount: 350, status: "", description: "Other placeholder" },
      { appId: "PLACE-EXP-Oct-26-Alert-2222", amount: 350, status: "", description: "Alerted placeholder" },
    ],
    350,
    { targetAlertAppId: "PLACE-EXP-Oct-26-Alert-2222" }
  );
  assert.equal(prioRes.alertedPlaceholderCleared, true);
  assert.deepEqual(prioRes.removedAppIds, ["PLACE-EXP-Oct-26-Alert-2222"]);
  assert.equal(prioRes.reconciledBlocks[0].appId, "PLACE-EXP-Oct-26-Other-1111");
});

test("Cat186.8: isStaleOutgoingsAlertResolvedBySave detects £0 amount and future received date", () => {
  const fixedNow = new Date(2026, 11, 22, 10, 0, 0); // 22 Dec 2026

  const zeroRes = isStaleOutgoingsAlertResolvedBySave({
    alertType: "stale_unrecon_gap",
    updatedBlock: { amount: 0, recDate: "5-Dec-26" },
    isAlertedEntry: true,
    nowDate: fixedNow,
  });
  assert.equal(zeroRes.resolved, true);

  const futureRes = isStaleOutgoingsAlertResolvedBySave({
    alertType: "stale_unrecon_gap",
    updatedBlock: { amount: 350, recDate: "5-Jan-27" },
    isAlertedEntry: true,
    nowDate: fixedNow,
  });
  assert.equal(futureRes.resolved, true);
  assert.match(futureRes.resolution, /5-Jan-27/);

  const pastRes = isStaleOutgoingsAlertResolvedBySave({
    alertType: "stale_unrecon_gap",
    updatedBlock: { amount: 350, recDate: "5-Dec-26" },
    isAlertedEntry: true,
    nowDate: fixedNow,
  });
  assert.equal(pastRes.resolved, false);

  const siblingRes = isStaleOutgoingsAlertResolvedBySave({
    alertType: "stale_unrecon_gap",
    updatedBlock: { amount: 0, recDate: "5-Jan-27" },
    isAlertedEntry: false,
    nowDate: fixedNow,
  });
  assert.equal(siblingRes.resolved, false);
});
