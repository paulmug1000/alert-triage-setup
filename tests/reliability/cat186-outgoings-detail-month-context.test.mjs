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

const ROOT = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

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

  const alertSelSrc = readRel("components/AlertSelectionView.jsx");
  assert.match(alertSelSrc, /deletedTarget\.sourceAlert \|\| deletedTarget\.sourceProactiveAlert/);
  assert.match(alertSelSrc, /onSaved=\{\(\{ target, blocks, cellTotal, isAlertedEntry, updatedBlock \}\)/);
});
