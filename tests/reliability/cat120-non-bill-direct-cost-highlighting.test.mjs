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

await import("./helpers/offline-harness.mjs");

const { getExpenseSourceTypeInfo } = await import("../../utils/helpers.js");
const { buildAlertFingerprint } = await import("../../services/alertMemory.js");
const { buildDirCompSummary, hydrateExpenseAlertSourceTypes_ } = await import("../../services/triageShared.js");
const { assembleUnifiedPortalDirectCosts } = await import("../../utils/portalDirectCostsHelpers.js");

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => readModuleFamilySource(appRoot, rel);

test("Cat120.1: getExpenseSourceTypeInfo classifies bills vs non-bills across Xero and QuickBooks with sentence-case labels", () => {
  // Standard bills
  const xeroBill = getExpenseSourceTypeInfo("ACCPAY", "Xero");
  assert.equal(xeroBill.isBill, true);
  assert.equal(xeroBill.isNonBill, false);
  assert.equal(xeroBill.label, "Bill");
  assert.equal(xeroBill.badgeLabel, "");
  assert.equal(xeroBill.whereToFindHint, "");

  const qbBill = getExpenseSourceTypeInfo("Bill", "QuickBooks");
  assert.equal(qbBill.isBill, true);
  assert.equal(qbBill.isNonBill, false);
  assert.equal(qbBill.label, "Bill");
  assert.equal(qbBill.badgeLabel, "");

  // Xero Spend money
  const xeroSpend = getExpenseSourceTypeInfo("SPEND", "Xero");
  assert.equal(xeroSpend.isNonBill, true);
  assert.equal(xeroSpend.isBill, false);
  assert.equal(xeroSpend.label, "Spend money");
  assert.equal(xeroSpend.badgeLabel, "Spend money · not a bill");
  assert.ok(xeroSpend.whereToFindHint.includes("Bank accounts"));
  assert.ok(xeroSpend.whereToFindHint.includes("Bills to pay"));

  // Xero ManualJournal & QB JournalEntry
  const xeroMj = getExpenseSourceTypeInfo("ManualJournal", "Xero");
  assert.equal(xeroMj.isNonBill, true);
  assert.equal(xeroMj.label, "Manual journal");
  assert.equal(xeroMj.badgeLabel, "Manual journal · not a bill");
  assert.ok(xeroMj.whereToFindHint.includes("Manual journals"));

  const qbJournal = getExpenseSourceTypeInfo("JournalEntry", "QuickBooks");
  assert.equal(qbJournal.isNonBill, true);
  assert.equal(qbJournal.label, "Manual journal");
  assert.equal(qbJournal.badgeLabel, "Manual journal · not a bill");
  assert.ok(qbJournal.whereToFindHint.includes("QuickBooks"));

  // QB Purchase (normal QuickBooks expense — no non-bill warning)
  const qbPurchase = getExpenseSourceTypeInfo("Purchase", "QuickBooks");
  assert.equal(qbPurchase.isNonBill, false);
  assert.equal(qbPurchase.isBill, false);
  assert.equal(qbPurchase.label, "Purchase");
  assert.equal(qbPurchase.badgeLabel, "");
  assert.equal(qbPurchase.whereToFindHint, "");

  const purchaseNoTool = getExpenseSourceTypeInfo("Purchase");
  assert.equal(purchaseNoTool.isNonBill, false);
  assert.equal(purchaseNoTool.label, "Purchase");
  assert.equal(purchaseNoTool.badgeLabel, "");

  const qbDeposit = getExpenseSourceTypeInfo("Deposit", "QuickBooks");
  assert.equal(qbDeposit.isNonBill, true);
  assert.equal(qbDeposit.label, "Bank deposit");
  assert.equal(qbDeposit.badgeLabel, "Bank deposit · not a bill");

  // Credit notes
  const xeroCn = getExpenseSourceTypeInfo("ACCPAYCREDIT", "Xero");
  assert.equal(xeroCn.isNonBill, true);
  assert.equal(xeroCn.label, "Supplier credit note");
  assert.equal(xeroCn.badgeLabel, "Supplier credit note");

  const qbCn = getExpenseSourceTypeInfo("VendorCredit", "QuickBooks");
  assert.equal(qbCn.isNonBill, true);
  assert.equal(qbCn.label, "Supplier credit note");

  // Blank / missing
  const blankXero = getExpenseSourceTypeInfo("", "Xero");
  assert.equal(blankXero.isNonBill, false);
  assert.equal(blankXero.isBill, true);
  assert.equal(blankXero.label, "Bill");

  const blankUnknown = getExpenseSourceTypeInfo("", "");
  assert.equal(blankUnknown.isNonBill, false);
  assert.equal(blankUnknown.label, "");

  // Object extraction (alert, summary, detail)
  const fromAlert = getExpenseSourceTypeInfo({
    accountingTool: "Xero",
    summary: { sourceType: "SPEND" },
  });
  assert.equal(fromAlert.isNonBill, true);
  assert.equal(fromAlert.badgeLabel, "Spend money · not a bill");

  const fromDetail = getExpenseSourceTypeInfo({
    provider: "quickbooks",
    entityType: "Purchase",
  });
  assert.equal(fromDetail.isNonBill, false);
  assert.equal(fromDetail.label, "Purchase");
  assert.equal(fromDetail.badgeLabel, "");

  const fromDepositDetail = getExpenseSourceTypeInfo({
    provider: "quickbooks",
    entityType: "Deposit",
  });
  assert.equal(fromDepositDetail.isNonBill, true);
  assert.equal(fromDepositDetail.badgeLabel, "Bank deposit · not a bill");
});

test("Cat120.2: buildDirCompSummary carries sourceType without mutating summary string or buildAlertFingerprint", () => {
  const baseAlert = {
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    clientName: "Beyond the Blueprint",
    data: {
      accounting: [
        "25-Nov-26",
        "Charli Kumar (Invoice 16 paid twice)",
        "4387.5",
        "",
        "325 - Sub-contractors - partners",
        "Paid",
        "bd925383-9244-4937-8e36-634e48263368",
        "25-Nov-26",
        "0",
        "4387.5",
      ],
      confirmed: ["", "", "", "", "", "", "", "", "", "", ""],
      flags: ["1", "", "", "", "", "", "", ""],
    },
  };

  const withoutType = { ...baseAlert };
  withoutType.summary = buildDirCompSummary(withoutType);

  const withType = { ...baseAlert, sourceType: "SPEND" };
  withType.summary = buildDirCompSummary(withType);

  assert.equal(withType.summary.sourceType, "SPEND");
  assert.equal(withoutType.summary.sourceType, undefined);
  assert.equal(withType.summary.summary, withoutType.summary.summary);

  const fpWithout = buildAlertFingerprint(withoutType);
  const fpWith = buildAlertFingerprint(withType);
  assert.equal(fpWith, fpWithout, "Adding sourceType must not alter alert fingerprints");
});

test("Cat120.3: hydrateExpenseAlertSourceTypes_ hydrates by accountingId and tenant-scoped (client_name, external_id), clones inputs, and skips DB when populated", async () => {
  let queryCount = 0;
  const mockRows = [
    {
      id: "a1e20330-cc56-4e49-849f-043bb35f0d00",
      client_name: "Beyond the Blueprint",
      external_id: "bd925383-9244-4937-8e36-634e48263368",
      source_type: "SPEND",
    },
    {
      id: "11111111-1111-4111-8111-111111111111",
      client_name: "Client Alpha",
      external_id: "42",
      source_type: "Purchase",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      client_name: "Client Beta",
      external_id: "42",
      source_type: "Bill",
    },
  ];

  const makeQuery = () => {
    const filters = { in: {} };
    const q = {
      select() { return q; },
      in(col, vals) {
        filters.in[col] = new Set(vals.map((v) => String(v)));
        return q;
      },
      async limit() {
        queryCount++;
        const matched = mockRows.filter((r) => {
          for (const [col, set] of Object.entries(filters.in)) {
            if (!set.has(String(r[col]))) return false;
          }
          return true;
        });
        return { data: matched, error: null };
      },
    };
    return q;
  };
  const mockSupabase = {
    from(table) {
      assert.equal(table, "accounting_direct_costs");
      return makeQuery();
    },
  };

  // Already populated -> zero DB calls
  const alreadyPopulated = [
    {
      type: "expense",
      flagType: "contractorsDashboardDiscr",
      clientName: "Beyond the Blueprint",
      sourceType: "SPEND",
      summary: { transactionId: "bd925383-9244-4937-8e36-634e48263368", sourceType: "SPEND" },
    },
  ];
  const untouched = await hydrateExpenseAlertSourceTypes_(alreadyPopulated, { supabase: mockSupabase });
  assert.equal(queryCount, 0);
  assert.equal(untouched[0].sourceType, "SPEND");

  // Missing sourceType -> hydrates by accountingId and tenant-scoped external_id without cross-tenant collision
  const origSummary1 = { transactionId: "bd925383-9244-4937-8e36-634e48263368" };
  const origAlert1 = {
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    clientName: "Beyond the Blueprint",
    entityMeta: { accountingId: "a1e20330-cc56-4e49-849f-043bb35f0d00" },
    summary: origSummary1,
  };
  const origAlertAlpha = {
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    clientName: "Client Alpha",
    summary: { transactionId: "42" },
  };
  const origAlertBeta = {
    type: "expense",
    flagType: "contractorsDashboardDiscr",
    clientName: "Client Beta",
    summary: { transactionId: "42" },
  };
  const origInvoiceAlert = {
    type: "invoice",
    flagType: "invoiceDashboardDiscr",
    clientName: "Beyond the Blueprint",
    summary: { invoiceNo: "INV-1" },
  };

  const hydrated = await hydrateExpenseAlertSourceTypes_(
    [origAlert1, origAlertAlpha, origAlertBeta, origInvoiceAlert],
    { supabase: mockSupabase }
  );

  assert.ok(queryCount >= 1);
  assert.equal(hydrated[0].sourceType, "SPEND");
  assert.equal(hydrated[0].summary.sourceType, "SPEND");
  assert.equal(hydrated[1].sourceType, "Purchase");
  assert.equal(hydrated[2].sourceType, "Bill");
  assert.equal(hydrated[3].sourceType, undefined);

  // Original objects were NOT mutated
  assert.equal(origAlert1.sourceType, undefined);
  assert.equal(origSummary1.sourceType, undefined);
});

test("Cat120.4: assembleUnifiedPortalDirectCosts propagates sourceType and indexes non-bill labels in searchText", () => {
  const assembled = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [],
    pipelineJobs: [],
    accountingDirectCosts: [
      {
        id: "adc-spend-1",
        externalId: "bd925383-9244-4937-8e36-634e48263368",
        costType: "contractor",
        sourceType: "SPEND",
        supplierName: "Charli Kumar",
        description: "Charli Kumar (Invoice 16 paid twice)",
        accountCode: "325",
        accountName: "325 - Sub-contractors - partners",
        txnDate: "2026-11-25",
        dueDate: "2026-11-25",
        paidDate: "2026-11-25",
        status: "PAID",
        reference: "",
        currencyCode: "GBP",
        currencyRate: 1,
        netAmountGbp: 4387.5,
        vatAmountGbp: 0,
        grossAmountGbp: 4387.5,
        amountPaidGbp: 4387.5,
        amountDueGbp: 0,
        nativeNetAmount: 4387.5,
        nativeGrossAmount: 4387.5,
        isCreditNote: false,
      },
    ],
    outgoingsAppIdSet: new Set(),
    directCostsMode: "Contractors",
    contractorCategories: ["325 - Sub-contractors - partners"],
    passThroughCategories: [],
    excludeDeleted: true,
    tenantVatRate: 0.2,
    tenantCurrencyCode: "GBP",
    thousandsSeparator: ",",
    todayYmd: "2026-12-16",
    pulseStartYmd: "2025-01-01",
  });

  assert.equal(assembled.items.length, 1);
  assert.equal(assembled.items[0].sourceType, "SPEND");
  assert.ok(assembled.items[0]._searchText.includes("spend money"));
  assert.ok(assembled.items[0]._searchText.includes("not a bill"));
});

test("Cat120.5: Source contract check across backend comparison/triage/catalog and frontend UI components", () => {
  const compSrc = readRel("services/relationalComparisonEngine.js");
  assert.ok(compSrc.includes("sourceType: String(rec.source_type || rec.bill_details?.entityType"));
  assert.ok(compSrc.includes("sourceType: lObj.sourceType"));

  const sweepSrc = readRel("services/triageSweepService.js");
  assert.ok(sweepSrc.includes("const sourceType = String(app.sourceType || \"\").trim();"));

  const alertStateSrc = readRel("services/alertState.js");
  assert.ok(alertStateSrc.includes("hydrateExpenseAlertSourceTypes_"));

  const analyzerSrc = readRel("services/triageAnalyzerService.js");
  assert.ok(analyzerSrc.includes("getExpenseSourceTypeInfo"));
  assert.ok(analyzerSrc.includes("isNonBillTransaction"));

  const alertSelSrc = readRel("components/AlertSelectionView.jsx");
  assert.ok(alertSelSrc.includes("getExpenseSourceTypeInfo(alert, alert.accountingTool)"));
  assert.ok(alertSelSrc.includes("expSourceInfo.badgeLabel"));

  const triageViewSrc = readRel("components/TriageAnalysisView.jsx");
  assert.ok(triageViewSrc.includes("getExpenseSourceTypeInfo(alert, alert?.accountingTool)"));
  assert.ok(triageViewSrc.includes("expSourceInfo.whereToFindHint"));

  const modalSrc = readRel("components/ExpenseDetailsModal.jsx");
  assert.ok(modalSrc.includes("getExpenseSourceTypeInfo("));
  assert.ok(modalSrc.includes("Transaction date"));
  assert.ok(modalSrc.includes("Transaction subtotal (excl. VAT)"));

  const dcViewSrc = readRel("components/portal/PortalDirectCostsView.jsx");
  assert.ok(dcViewSrc.includes("getExpenseSourceTypeInfo(it.sourceType, data?.accountingTool)"));

  const catalogSvcSrc = readRel("services/relationalWorkspaceCatalogService.js");
  assert.ok(catalogSvcSrc.includes("source_type"));
  assert.ok(catalogSvcSrc.includes("sourceType: String(r.source_type"));

  const assignModalSrc = readRel("components/AssignAccountingItemsModal.jsx");
  assert.ok(assignModalSrc.includes("getExpenseSourceTypeInfo(item.sourceType)"));
});
