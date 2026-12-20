import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  normalizeIgnoredItemType,
  normalizeIgnoredItemKey,
  normalizeIgnoredExternalId,
  normalizeIgnoredItemRecord,
  buildIgnoredItemsLookup,
  findIgnoredAccountingItemMatch,
  filterIgnoredItemsForInboxDomain,
} from "../../utils/ignoredAccountingItemsHelpers.js";
import {
  assembleUnifiedPortalInvoices,
  computePortalInvoicesKpis,
} from "../../utils/portalInvoicesHelpers.js";
import {
  assembleUnifiedPortalDirectCosts,
  computePortalDirectCostsKpis,
} from "../../utils/portalDirectCostsHelpers.js";

const APP_ROOT = fs.existsSync(path.join(process.cwd(), "pages"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const readRel = (relPath) => fs.readFileSync(path.join(APP_ROOT, relPath), "utf8");

test("Cat100: ignoredAccountingItemsHelpers normalizes types, keys, records, and domain filters", () => {
  assert.equal(normalizeIgnoredItemType("invoice"), "invoice");
  assert.equal(normalizeIgnoredItemType("Invoices"), "invoice");
  assert.equal(normalizeIgnoredItemType("direct_cost"), "direct_cost");
  assert.equal(normalizeIgnoredItemType("contractors"), "direct_cost");
  assert.equal(normalizeIgnoredItemType("pass-through"), "direct_cost");
  assert.equal(normalizeIgnoredItemType("other"), "");

  assert.equal(normalizeIgnoredItemKey("invoice", "#006545-1"), "006545-1");
  assert.equal(normalizeIgnoredItemKey("invoice", "'6546-1"), "6546-1");
  assert.equal(normalizeIgnoredExternalId("'#CM-3876-1"), "cm-3876-1");

  const norm = normalizeIgnoredItemRecord({
    id: "11111111-1111-4111-8111-111111111111",
    client_id: "22222222-2222-4222-8222-222222222222",
    item_type: "invoice",
    item_key: "#6545-1",
    external_id: "CM-3876-1",
    display_ref: "#6545-1",
    party_name: "Westway Music",
    net_amount: "-2500",
    gross_amount: "-3000",
    is_credit_note: true,
    ignore_reason: "Credit applied to pre-Pulse invoices",
  });
  assert.equal(norm.itemKey, "6545-1");
  assert.equal(norm.displayRef, "6545-1");
  assert.equal(norm.externalId, "CM-3876-1");
  assert.equal(norm.netAmount, -2500);
  assert.equal(norm.isCreditNote, true);

  const mixed = [
    norm,
    { itemType: "direct_cost", itemKey: "bill-1", costSubtype: "contractors", partyName: "Alice" },
    { itemType: "direct_cost", itemKey: "bill-2", costSubtype: "passthrough", partyName: "Print Co" },
    { itemType: "direct_cost", itemKey: "bill-3", costSubtype: "", partyName: "Legacy" },
  ];
  assert.equal(filterIgnoredItemsForInboxDomain(mixed, "invoices").length, 1);
  assert.deepEqual(
    filterIgnoredItemsForInboxDomain(mixed, "contractors").map((x) => x.itemKey),
    ["bill-1", "bill-3"]
  );
  assert.deepEqual(
    filterIgnoredItemsForInboxDomain(mixed, "passthrough").map((x) => x.itemKey),
    ["bill-2", "bill-3"]
  );
});

test("Cat100: buildIgnoredItemsLookup & findIgnoredAccountingItemMatch handle Full, StripPre, Right4, externalId, and accountingId", () => {
  const ignoredRows = [
    {
      itemType: "invoice",
      itemKey: "6545-1",
      externalId: "CM-3876-1",
      accountingRecordId: "2c8c1960-a47c-49c7-807a-c7fcd179fc02",
      displayRef: "6545-1",
    },
    {
      itemType: "invoice",
      itemKey: "INV-0042",
      displayRef: "INV-0042",
    },
  ];
  const fullLookup = buildIgnoredItemsLookup(ignoredRows, "invoice", "Full");
  assert.ok(findIgnoredAccountingItemMatch(fullLookup, { invoiceNumber: "6545-1" }, "Full"));
  assert.ok(findIgnoredAccountingItemMatch(fullLookup, { externalId: "CM-3876-1" }, "Full"));
  assert.ok(findIgnoredAccountingItemMatch(fullLookup, { id: "2c8c1960-a47c-49c7-807a-c7fcd179fc02" }, "Full"));
  assert.equal(findIgnoredAccountingItemMatch(fullLookup, { invoiceNumber: "9999-1" }, "Full"), null);

  const stripLookup = buildIgnoredItemsLookup(ignoredRows, "invoice", "StripPre");
  assert.ok(findIgnoredAccountingItemMatch(stripLookup, { invoiceNumber: "42" }, "StripPre"));

  const right4Lookup = buildIgnoredItemsLookup(ignoredRows, "invoice", "Right4");
  assert.ok(findIgnoredAccountingItemMatch(right4Lookup, { invoiceNumber: "0042" }, "Right4"));
});

test("Cat100: assembleUnifiedPortalInvoices excludes ignored unassigned credit notes & KPIs while keeping assigned invoices", () => {
  const confirmedJobs = [
    {
      id: "job-1",
      jobUuid: "job-1",
      type: "Confirmed",
      client: "Acme",
      jobName: "Retainer",
      revenue: "5000",
      vat: "Yes",
      invoices: [
        { ref: "1001", amount: "1000", sendDate: "2026-10-01", days: 30, status: "Sent" },
      ],
    },
  ];
  const accountingInvoices = [
    {
      id: "acct-assigned",
      invoiceId: "INV-A",
      invoiceNumber: "1001",
      contactName: "Acme",
      issueDate: "2026-10-01",
      dueDate: "2026-10-31",
      status: "AUTHORISED",
      subTotalGbp: 1000,
      taxTotalGbp: 200,
      totalGbp: 1200,
      amountDueGbp: 1200,
    },
    {
      id: "2c8c1960-a47c-49c7-807a-c7fcd179fc02",
      invoiceId: "CM-3876-1",
      invoiceNumber: "6545-1",
      contactName: "Westway Music",
      reference: "Credit against outstanding invoices",
      invoiceType: "CREDITMEMO",
      isCreditNote: true,
      issueDate: "2026-10-01",
      status: "PAID",
      subTotalGbp: -2500,
      taxTotalGbp: -500,
      totalGbp: -3000,
    },
    {
      id: "0fe19cbb-6f96-4e78-ac27-8336be9cbcec",
      invoiceId: "CM-3886-1",
      invoiceNumber: "6546-1",
      contactName: "Riverside",
      reference: "Credit against invoices 709 and 710",
      invoiceType: "CREDITMEMO",
      isCreditNote: true,
      issueDate: "2026-10-01",
      status: "PAID",
      subTotalGbp: -1700,
      taxTotalGbp: -340,
      totalGbp: -2040,
    },
    {
      id: "acct-open",
      invoiceId: "INV-OPEN",
      invoiceNumber: "2001",
      contactName: "Visible Client",
      issueDate: "2026-10-05",
      status: "AUTHORISED",
      subTotalGbp: 500,
      taxTotalGbp: 100,
      totalGbp: 600,
      amountDueGbp: 600,
    },
  ];

  // Even if assigned invoice 1001 were listed as ignored, assigned rows must stay visible
  const ignoredInvoices = [
    { itemType: "invoice", itemKey: "6545-1", externalId: "CM-3876-1", ignoreReason: "Credit applied to pre-Pulse invoices" },
    { itemType: "invoice", itemKey: "6546-1", externalId: "CM-3886-1", ignoreReason: "Credit applied to pre-Pulse invoices" },
    { itemType: "invoice", itemKey: "1001", ignoreReason: "Should not hide assigned invoice" },
  ];

  const rows = assembleUnifiedPortalInvoices({
    confirmedJobs,
    pipelineJobs: [],
    accountingInvoices,
    todayYmd: "2026-10-20",
    pulseStartYmd: "2026-01-01",
    ignoredInvoices,
  });

  const refs = rows.map((r) => r.invoiceNo).sort();
  assert.deepEqual(refs, ["1001", "2001"]);

  const kpis = computePortalInvoicesKpis(rows, {
    period: "all",
    todayYmd: "2026-10-20",
  });
  assert.equal(kpis.needsAttention.unassignedCount, 1);
  assert.equal(kpis.needsAttention.unassignedNet, 500);
});

test("Cat100: assembleUnifiedPortalDirectCosts excludes ignored unassigned bills from inbox and KPIs", () => {
  const accountingDirectCosts = [
    {
      id: "dc-1",
      externalId: "BILL-IGN-1",
      supplierName: "Old Contractor",
      description: "Ignored contractor bill",
      accountName: "Contractors",
      txnDate: "2026-10-10",
      status: "PAID",
      netAmountGbp: 800,
      vatAmountGbp: 0,
      grossAmountGbp: 800,
    },
    {
      id: "dc-2",
      externalId: "BILL-LIVE-2",
      supplierName: "Active Contractor",
      description: "Live contractor bill",
      accountName: "Contractors",
      txnDate: "2026-10-12",
      status: "AUTHORISED",
      netAmountGbp: 450,
      vatAmountGbp: 90,
      grossAmountGbp: 540,
      amountDueGbp: 540,
    },
  ];

  const assembled = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [],
    pipelineJobs: [],
    accountingDirectCosts,
    directCostsMode: "Contractors",
    contractorCategories: ["Contractors"],
    todayYmd: "2026-10-20",
    pulseStartYmd: "2026-01-01",
    ignoredDirectCosts: [
      { itemType: "direct_cost", itemKey: "bill-ign-1", externalId: "BILL-IGN-1", costSubtype: "contractors" },
    ],
  });

  assert.equal(assembled.items.length, 1);
  assert.equal(assembled.items[0].appId, "BILL-LIVE-2");
  const kpis = computePortalDirectCostsKpis(assembled.items, {
    period: "all",
    todayYmd: "2026-10-20",
  });
  assert.equal(kpis.needsAttention.unassignedCount, 1);
  assert.equal(kpis.needsAttention.unassignedNet, 450);
});

test("Cat100: migration 0060, API route, schema probe, and UI satisfy Rule 11/13/15", () => {
  const migSrc = readRel("supabase/migrations/0060_ignored_accounting_items.sql");
  assert.ok(migSrc.includes("ENABLE ROW LEVEL SECURITY"), "Migration 0060 must enable RLS");
  assert.ok(migSrc.includes("FORCE ROW LEVEL SECURITY"), "Migration 0060 must force RLS");
  assert.ok(migSrc.includes("pulse_ignored_accounting_items_deny_all_anon"), "Migration 0060 must declare default-deny policy");
  assert.ok(migSrc.includes("REVOKE ALL ON TABLE public.pulse_ignored_accounting_items FROM PUBLIC, anon, authenticated"), "Migration 0060 must revoke public access");
  assert.ok(migSrc.includes("trg_pulse_ignored_accounting_items_updated_at"), "Migration 0060 must declare updated_at trigger");

  const probeSrc = readRel("services/ignoredAccountingItemsSchemaStatus.js");
  assert.ok(probeSrc.includes('typeof window !== "undefined"'), "Schema probe must be server-only");
  assert.ok(probeSrc.includes("checkIgnoredAccountingItemsSchemaStatus"));

  const apiSrc = readRel("pages/api/portal/ignored-items.js");
  assert.ok(apiSrc.includes("resolveLiveSessionUser"), "API must resolve live session user");
  assert.ok(apiSrc.includes("assertTrustedOrigin"), "API must verify trusted origin on mutations");
  assert.ok(apiSrc.includes("isReadOnlySession"), "API must block read-only mutations");
  assert.ok(apiSrc.includes("checkRateLimit"), "API must rate limit");
  assert.ok(apiSrc.includes("resolveAuthorizedApiTenant"), "API must verify tenant binding");
  assert.ok(apiSrc.includes("assertClientPortalLive"), "API must enforce setup holding gate");
  assert.ok(apiSrc.includes("sanitizeSpreadsheetTerms"), "API must sanitize non-admin errors");

  const modalSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  assert.ok(modalSrc.includes("Permanently ignore"), "UnassignedItemsModal must offer Permanently ignore in sentence case");
  assert.ok(modalSrc.includes("Restore to inbox"), "UnassignedItemsModal must offer Restore to inbox in sentence case");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(modalSrc), "UnassignedItemsModal must not contain decorative emojis");

  const crossCheckSrc = readRel("components/CrossCheckView.jsx");
  assert.ok(crossCheckSrc.includes("Ignored in Pulse"), "CrossCheckView must label permanently ignored items");
  assert.ok(crossCheckSrc.includes("Permanently ignored bills in Pulse"), "CrossCheckView must render ignored direct-cost bills callout");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(crossCheckSrc), "CrossCheckView must not contain decorative emojis");

  const crossCheckSvcSrc = readRel("services/accountingCrossCheckService.js");
  assert.ok(crossCheckSvcSrc.includes("ignoredDirectCosts:") && crossCheckSvcSrc.includes("ignoredDirectCostsSummary:"), "accountingCrossCheckService must attach monthly ignored direct costs and summary to drilldowns");

  const invApiSrc = readRel("pages/api/portal/invoices.js");
  assert.ok(invApiSrc.includes("ignoredItems: []"), "Invoices API must redact ignoredItems for non-Admin/ClientManager roles");
  const dcApiSrc = readRel("pages/api/portal/direct-costs.js");
  assert.ok(dcApiSrc.includes("ignoredItems: []"), "Direct costs API must redact ignoredItems for non-Admin/ClientManager roles");
});
