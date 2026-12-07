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
const { parseJnlsFromAppGrid } = await import("../../services/relationalMasterService.js");
const { buildQBBillDetails_, buildXeroBillDetails_ } = await import("../../services/nativeAccountingPullService.js");
const { hasXeroAttachmentScope } = await import("../../services/xeroService.js");
const {
  isAllowedDownloadUrl_,
  sanitizeDownloadFilename_,
  readBoundedResponseBuffer_,
  deriveParentEntityId_,
  fetchExpenseDetailsForClient,
  fetchExpenseAttachmentBinaryForClient,
  MAX_ATTACHMENT_BYTES,
} = await import("../../services/expenseDetailsService.js");
const { attachAccountingFksToJobDeltas_ } = await import("../../services/relationalAutomatorCore.js");

test("Cat24.1: parseJnlsFromAppGrid preserves 15-col raw_row and populates bill_details with/without metaByExternalId", () => {
  const headers = [
    "Date", "Description", "Net", "VAT", "Gross", "Reference", "AccountName",
    "Status", "TransactionID", "DatePaid", "CurrencyCode", "CurrencyRate",
    "AmountDue", "AmountPaid", "DueDate",
  ];
  const row1 = [
    "2026-12-03", "Tim Harris Design (Bill)", 1820, 0, 1820, "INC05 - 493",
    "Subcontractors", "UNPAID", "7581", "", "GBP", 1, 1820, 0, "2027-01-02",
  ];
  const row2 = [
    "2026-12-04", "Plain Expense", 100, 20, 120, "REF-2",
    "Subcontractors", "PAID", "7582", "2026-12-04", "GBP", 1, 0, 120, "2026-12-04",
  ];

  const withoutMeta = parseJnlsFromAppGrid({
    clientId: "cid-1",
    clientName: "Incredibble",
    grid: [headers, row1, row2],
  });
  assert.equal(withoutMeta.rows.length, 2);
  assert.equal(withoutMeta.rows[0].raw_row.length, 15);
  assert.deepEqual(withoutMeta.rows[0].bill_details, {});
  assert.equal(withoutMeta.rows[0].source_type, "");
  assert.equal(withoutMeta.rows[0].source_id, "");

  const metaMap = new Map([
    [
      "7581",
      {
        entityType: "Bill",
        parentId: "7581",
        accountCode: "620",
        billDetails: { provider: "quickbooks", memo: "Brand sprint", billLines: [{ description: "Logo", amount: 1820 }] },
      },
    ],
  ]);
  const withMeta = parseJnlsFromAppGrid({
    clientId: "cid-1",
    clientName: "Incredibble",
    grid: [headers, row1, row2],
    metaByExternalId: metaMap,
  });
  assert.equal(withMeta.rows[0].raw_row.length, 15);
  assert.equal(withMeta.rows[0].source_type, "Bill");
  assert.equal(withMeta.rows[0].source_id, "7581");
  assert.equal(withMeta.rows[0].account_code, "620");
  assert.equal(withMeta.rows[0].bill_details.memo, "Brand sprint");
  assert.deepEqual(withMeta.rows[1].bill_details, {});
});

test("Cat24.2: buildQBBillDetails_ & buildXeroBillDetails_ extract full metadata and enforce 40-line cap", () => {
  const qbLines = Array.from({ length: 45 }, (_, idx) => ({
    Id: String(idx + 1),
    Amount: 10,
    Description: `Line ${idx + 1}`,
    DetailType: idx === 0 ? "ItemBasedExpenseLineDetail" : "AccountBasedExpenseLineDetail",
    ...(idx === 0
      ? {
          ItemBasedExpenseLineDetail: {
            ItemRef: { value: "item-1", name: "Consulting Day" },
            Qty: 2,
            UnitPrice: 5,
            CustomerRef: { name: "Acme Client" },
            ClassRef: { name: "Design" },
            BillableStatus: "Billable",
          },
        }
      : {
          AccountBasedExpenseLineDetail: {
            AccountRef: { value: "acc-1", name: "Subcontractors" },
          },
        }),
  }));

  const qbBd = buildQBBillDetails_({
    item: {
      Id: "7581",
      DocNumber: "INC05 - 493",
      PrivateNote: "Important memo",
      VendorRef: { name: "Tim Harris Design" },
      SalesTermRef: { name: "Net 30" },
      DepartmentRef: { name: "Creative" },
      CurrencyRef: { value: "USD" },
      ExchangeRate: 1.25,
      TotalAmt: 450,
      Balance: 450,
      Line: qbLines,
    },
    line: qbLines[0],
    entityType: "Bill",
  });
  assert.equal(qbBd.provider, "quickbooks");
  assert.equal(qbBd.memo, "Important memo");
  assert.equal(qbBd.paymentTerms, "Net 30");
  assert.equal(qbBd.department, "Creative");
  assert.equal(qbBd.customerName, "Acme Client");
  assert.equal(qbBd.className, "Design");
  assert.equal(qbBd.billableStatus, "Billable");
  assert.equal(qbBd.itemName, "Consulting Day");
  assert.equal(qbBd.quantity, 2);
  assert.equal(qbBd.unitPrice, 5);
  assert.equal(qbBd.billLines.length, 40);
  assert.equal(qbBd.billLinesTruncated, true);
  assert.equal(qbBd.billLines[0].isCurrentLine, true);
  assert.equal(qbBd.billLines[1].isCurrentLine, false);

  const xLines = Array.from({ length: 42 }, (_, idx) => ({
    LineItemID: `xline-${idx + 1}`,
    Description: `Xero line ${idx + 1}`,
    AccountCode: "325",
    AccountName: "Sub-contractors",
    LineAmount: 100,
    TaxAmount: 20,
    Quantity: 1,
    UnitAmount: 100,
    ItemCode: idx === 0 ? "SUB-01" : "",
    TaxType: "INPUT2",
    Tracking: idx === 0 ? [{ Name: "Client", Option: "Hab Law" }] : [],
  }));
  const xeroBd = buildXeroBillDetails_({
    parent: {
      InvoiceID: "9ecc5d02-4b70-4f37-a889-15efeb9c9869",
      InvoiceNumber: "RV-1188",
      Reference: "HAB-P2",
      Contact: { Name: "Rascal Ventures" },
      HasAttachments: true,
      LineAmountTypes: "Exclusive",
      SubTotal: 4200,
      TotalTax: 840,
      Total: 5040,
      AmountPaid: 0,
      AmountDue: 5040,
      LineItems: xLines,
    },
    line: xLines[0],
    entityType: "ACCPAY",
  });
  assert.equal(xeroBd.provider, "xero");
  assert.equal(xeroBd.hasAttachments, true);
  assert.equal(xeroBd.invoiceNumber, "RV-1188");
  assert.equal(xeroBd.reference, "HAB-P2");
  assert.deepEqual(xeroBd.tracking, [{ name: "Client", option: "Hab Law" }]);
  assert.equal(xeroBd.billLines.length, 40);
  assert.equal(xeroBd.billLinesTruncated, true);
  assert.equal(xeroBd.billLines[0].isCurrentLine, true);

  // FX rate direction parity: QB ExchangeRate (0.8 GBP/USD -> $100 = £80) vs Xero CurrencyRate (1.25 USD/GBP -> $100 = £80)
  const qbFx = buildQBBillDetails_({
    item: {
      Id: "9001",
      CurrencyRef: { value: "USD" },
      ExchangeRate: 0.8,
      TotalAmt: 100,
      Balance: 100,
      Line: [{ Id: "1", Amount: 100, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "1", name: "Subcontractors" } } }],
    },
    line: { Id: "1", Amount: 100, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "1", name: "Subcontractors" } } },
    entityType: "Bill",
  });
  assert.equal(qbFx.billLines[0].amount, 100);
  assert.equal(qbFx.billLines[0].amountGbp, 80);

  const xeroFx = buildXeroBillDetails_({
    parent: {
      InvoiceID: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      CurrencyCode: "USD",
      CurrencyRate: 1.25,
      LineAmountTypes: "Exclusive",
      LineItems: [{ LineItemID: "l1", LineAmount: 100, TaxAmount: 0, AccountCode: "325" }],
    },
    line: { LineItemID: "l1", LineAmount: 100, TaxAmount: 0, AccountCode: "325" },
    entityType: "ACCPAY",
    currencyCode: "USD",
    currencyRate: 1.25,
  });
  assert.equal(xeroFx.billLines[0].amount, 100);
  assert.equal(xeroFx.billLines[0].amountGbp, 80);
});

test("Cat24.3: Xero attachment scope gating avoids /Attachments calls for legacy dedicated clients and gracefully handles 403", async () => {
  assert.equal(hasXeroAttachmentScope("openid profile accounting.transactions"), false);
  assert.equal(hasXeroAttachmentScope("openid accounting.attachments.read offline_access"), true);
  assert.equal(hasXeroAttachmentScope("openid accounting.attachments offline_access"), true);

  const billUuid = "9ecc5d02-4b70-4f37-a889-15efeb9c9869";
  const row = {
    id: "r1",
    external_id: billUuid,
    cost_type: "contractor",
    supplier_name: "Rascal Ventures (Hab Law)",
    description: "Rascal Ventures (Hab Law)",
    account_code: "325",
    account_name: "325 - Sub-contractors",
    txn_date: "2026-11-23",
    due_date: "2026-12-23",
    paid_date: "",
    net_amount: 1000,
    vat_amount: 200,
    gross_amount: 1200,
    amount_paid: 0,
    amount_due: 1200,
    status: "AUTHORISED",
    reference: "RV-1188",
    currency_code: "GBP",
    currency_rate: 1,
    source_type: "ACCPAY",
    source_id: billUuid,
    bill_details: {
      provider: "xero",
      entityType: "ACCPAY",
      parentId: billUuid,
      hasAttachments: true,
      billLines: [{ lineId: "l1", description: "Hab Law", amount: 1000, isCurrentLine: true }],
    },
  };

  const makeMockSupabase = () => ({
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        ilike() { return this; },
        limit() {
          if (table === "accounting_direct_costs") return Promise.resolve({ data: [row], error: null });
          return Promise.resolve({ data: [], error: null });
        },
        maybeSingle() {
          return Promise.resolve({ data: { master_key_info_grid: [[], [], [], Array(17).fill("")] }, error: null });
        },
      };
    },
  });

  // 1) Dedicated client without attachment scope -> MUST skip /Attachments fetch completely
  let attCalls = 0;
  const dedRes = await fetchExpenseDetailsForClient({
    clientName: "Dedicated Client",
    expenseId: billUuid,
    isAdmin: true,
    _deps: {
      sbCtx: { clientId: "c1", clientName: "Dedicated Client", masterReadMode: "relational" },
      supabase: makeMockSupabase(),
      skipCache: true,
      resolveToken: async () => ({
        status: 200,
        body: {
          accessToken: "tok",
          tenantId: "t1",
          scope: "openid accounting.transactions offline_access",
          isSharedGrant: false,
        },
      }),
      fetchImpl: async (url) => {
        if (String(url).includes("/Attachments")) attCalls++;
        return new Response("{}", { status: 200 });
      },
    },
  });
  assert.equal(attCalls, 0);
  assert.equal(dedRes.success, true);
  assert.equal(dedRes.detail.attachmentsState, "scope_missing");
  assert.equal(dedRes.detail.isSharedXeroGrant, false);

  // 2) Advisor shared grant WITH scope -> lists attachments cleanly
  const sharedRes = await fetchExpenseDetailsForClient({
    clientName: "Advisor Linked Client",
    expenseId: billUuid,
    isAdmin: false,
    _deps: {
      sbCtx: { clientId: "c2", clientName: "Advisor Linked Client", masterReadMode: "relational" },
      supabase: makeMockSupabase(),
      skipCache: true,
      resolveToken: async () => ({
        status: 200,
        body: {
          accessToken: "tok",
          tenantId: "t1",
          scope: "openid accounting.transactions accounting.attachments.read",
          isSharedGrant: true,
        },
      }),
      fetchImpl: async (url) => {
        if (String(url).includes("/Attachments")) {
          return new Response(
            JSON.stringify({
              Attachments: [
                { AttachmentID: "att-1", FileName: "bill.pdf", MimeType: "application/pdf", ContentLength: 2048 },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("{}", { status: 404 });
      },
    },
  });
  assert.equal(sharedRes.detail.attachmentsState, "available");
  assert.equal(sharedRes.detail.attachments.length, 1);
  assert.equal(sharedRes.detail.attachments[0].fileName, "bill.pdf");
  assert.equal(sharedRes.detail.isSharedXeroGrant, undefined); // redacted for non-admin!

  // 3) Legacy token with missing scope string returning 403 -> graceful scope_missing
  const legacy403Res = await fetchExpenseDetailsForClient({
    clientName: "Legacy Client",
    expenseId: billUuid,
    isAdmin: true,
    _deps: {
      sbCtx: { clientId: "c3", clientName: "Legacy Client", masterReadMode: "relational" },
      supabase: makeMockSupabase(),
      skipCache: true,
      resolveToken: async () => ({
        status: 200,
        body: { accessToken: "tok", tenantId: "t1", scope: "", isSharedGrant: true },
      }),
      fetchImpl: async () => new Response("Forbidden", { status: 403 }),
    },
  });
  assert.equal(legacy403Res.success, true);
  assert.equal(legacy403Res.detail.attachmentsState, "scope_missing");
});

test("Cat24.4: Security invariants for attachment proxy (SSRF allowlist, MIME hardening, size cap, binding)", async () => {
  assert.equal(isAllowedDownloadUrl_("https://intuit.s3.amazonaws.com/file.pdf?X-Amz-Signature=abc"), true);
  assert.equal(isAllowedDownloadUrl_("https://qb.api.intuit.com/v3/file"), true);
  assert.equal(isAllowedDownloadUrl_("http://intuit.s3.amazonaws.com/file.pdf"), false);
  assert.equal(isAllowedDownloadUrl_("https://169.254.169.254/latest/meta-data"), false);
  assert.equal(isAllowedDownloadUrl_("https://user:pass@intuit.com/file"), false);

  assert.equal(sanitizeDownloadFilename_("invoice\r\nX-Injected: evil/../../test.pdf"), "invoice_X-Injected_ evil_.._.._test.pdf");

  const overLimitResp = new Response(new Uint8Array(MAX_ATTACHMENT_BYTES + 10), {
    status: 200,
    headers: { "content-length": String(MAX_ATTACHMENT_BYTES + 10) },
  });
  const boundedFail = await readBoundedResponseBuffer_(overLimitResp, MAX_ATTACHMENT_BYTES);
  assert.equal(boundedFail.ok, false);
  assert.equal(boundedFail.status, 413);

  assert.equal(deriveParentEntityId_("7581-L0001", "", "quickbooks"), "7581");
  assert.equal(deriveParentEntityId_("7581-part1", "", "quickbooks"), "7581");
  assert.equal(
    deriveParentEntityId_("9ecc5d02-4b70-4f37-a889-15efeb9c9869-2", "", "xero"),
    "9ecc5d02-4b70-4f37-a889-15efeb9c9869"
  );

  // Verify QB binary download strips Authorization header on S3 URL and forces HTML -> application/octet-stream
  const qbRow = {
    external_id: "7581",
    source_type: "Bill",
    source_id: "7581",
    bill_details: { provider: "quickbooks", entityType: "Bill", parentId: "7581" },
  };
  let seenAuthOnS3 = false;
  const binRes = await fetchExpenseAttachmentBinaryForClient({
    clientName: "Incredibble",
    expenseId: "7581",
    attachmentId: "att-html",
    _deps: {
      sbCtx: { clientId: "cid-inc", clientName: "Incredibble", masterReadMode: "relational" },
      supabase: {
        from() {
          return {
            select() { return this; },
            eq() { return this; },
            ilike() { return this; },
            limit() { return Promise.resolve({ data: [qbRow], error: null }); },
            maybeSingle() { return Promise.resolve({ data: null, error: null }); },
          };
        },
      },
      resolveToken: async () => ({
        status: 200,
        body: { accessToken: "qb-secret", realmId: "1234567890" },
      }),
      fetchImpl: async (url, init = {}) => {
        if (String(url).includes("quickbooks.api.intuit.com")) {
          return new Response(
            JSON.stringify({
              QueryResponse: {
                Attachable: [
                  {
                    Id: "att-html",
                    FileName: "evil.html",
                    ContentType: "text/html",
                    TempDownloadUri: "https://intuit-qbo.s3.amazonaws.com/temp/evil.html",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (init?.headers?.Authorization || init?.headers?.authorization) {
          seenAuthOnS3 = true;
        }
        return new Response("<script>alert(1)</script>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
    },
  });
  assert.equal(seenAuthOnS3, false);
  assert.equal(binRes.ok, true);
  assert.equal(binRes.mimeType, "application/octet-stream");
  assert.equal(binRes.allowInline, false);

  // Unknown attachmentId not on the bill must return 404
  const notFoundRes = await fetchExpenseAttachmentBinaryForClient({
    clientName: "Incredibble",
    expenseId: "7581",
    attachmentId: "att-other-bill",
    _deps: {
      sbCtx: { clientId: "cid-inc", clientName: "Incredibble", masterReadMode: "relational" },
      supabase: {
        from() {
          return {
            select() { return this; },
            eq() { return this; },
            ilike() { return this; },
            limit() { return Promise.resolve({ data: [qbRow], error: null }); },
            maybeSingle() { return Promise.resolve({ data: null, error: null }); },
          };
        },
      },
      resolveToken: async () => ({
        status: 200,
        body: { accessToken: "qb-secret", realmId: "1234567890" },
      }),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ QueryResponse: { Attachable: [{ Id: "att-html", TempDownloadUri: "https://intuit-qbo.s3.amazonaws.com/x" }] } }),
          { status: 200, headers: { "content-type": "application/json" } }
        ),
    },
  });
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.status, 404);
});

test("Cat24.5: fetchExpenseDetailsForClient degrades cleanly when bill_details column is absent (42703) and clones cached payloads", async () => {
  const rowNoBd = {
    id: "r7581",
    external_id: "7581",
    cost_type: "contractor",
    supplier_name: "Tim Harris Design (Bill)",
    description: "Tim Harris Design (Bill)",
    account_code: "",
    account_name: "Subcontractors",
    txn_date: "2026-12-03",
    due_date: "2027-01-02",
    paid_date: "",
    net_amount: 1820,
    vat_amount: 0,
    gross_amount: 1820,
    amount_paid: 0,
    amount_due: 1820,
    status: "UNPAID",
    reference: "INC05 - 493",
    currency_code: "GBP",
    currency_rate: 1,
    source_type: "",
    source_id: "",
  };

  const memoryCache = new Map();
  let sawBillDetailsErrFallback = false;

  const sbWithoutCol = {
    from(table) {
      let colsRequested = "";
      return {
        select(cols) { colsRequested = String(cols || ""); return this; },
        eq() { return this; },
        ilike() { return this; },
        limit() {
          if (table === "accounting_direct_costs" && colsRequested.includes("bill_details")) {
            sawBillDetailsErrFallback = true;
            return Promise.resolve({ data: null, error: { code: "42703", message: "column accounting_direct_costs.bill_details does not exist" } });
          }
          if (table === "accounting_direct_costs") {
            return Promise.resolve({ data: [rowNoBd], error: null });
          }
          return Promise.resolve({ data: [], error: null });
        },
        maybeSingle() {
          return Promise.resolve({ data: { master_key_info_grid: [[], [], [], Array(17).fill("Quickbooks")] }, error: null });
        },
      };
    },
  };

  const adminRes = await fetchExpenseDetailsForClient({
    clientName: "Incredibble",
    expenseId: "7581",
    isAdmin: true,
    _deps: {
      sbCtx: { clientId: "cid-inc", clientName: "Incredibble", masterReadMode: "relational" },
      supabase: sbWithoutCol,
      cacheGet: async (k) => memoryCache.get(k) || null,
      cacheSet: async (k, v) => { memoryCache.set(k, v); },
      resolveToken: async () => ({
        status: 200,
        body: { accessToken: "qb-tok", realmId: "999", isSharedGrant: true },
      }),
      fetchImpl: async (url) => {
        if (String(url).includes("/bill/7581")) {
          return new Response(
            JSON.stringify({
              Bill: {
                Id: "7581",
                DocNumber: "INC05 - 493",
                PrivateNote: "Website design sprint",
                VendorRef: { name: "Tim Harris Design" },
                TotalAmt: 1820,
                Balance: 1820,
                Line: [
                  {
                    Id: "1",
                    Amount: 1820,
                    Description: "Homepage & UX",
                    DetailType: "AccountBasedExpenseLineDetail",
                    AccountBasedExpenseLineDetail: {
                      AccountRef: { value: "42", name: "Subcontractors" },
                      CustomerRef: { name: "Client X" },
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            QueryResponse: {
              Attachable: [
                { Id: "note-1", Note: "Approved by PM", ContentType: "text/plain" },
                { Id: "pdf-1", FileName: "TH-INV-493.pdf", ContentType: "application/pdf", Size: 42000, TempDownloadUri: "https://intuit.s3.amazonaws.com/th.pdf" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    },
  });

  assert.equal(sawBillDetailsErrFallback, true);
  assert.equal(adminRes.success, true);
  assert.equal(adminRes.detail.memo, "Website design sprint");
  assert.equal(adminRes.detail.tags.customerName, "Client X");
  assert.equal(adminRes.detail.attachmentsState, "available");
  assert.equal(adminRes.detail.attachments.length, 2);
  assert.equal(adminRes.detail.attachments[0].isNoteOnly, true);
  assert.equal(adminRes.detail.attachments[1].downloadable, true);
  assert.equal(adminRes.detail.isSharedXeroGrant, true);

  // Subsequent non-admin cache hit must strip isSharedXeroGrant without mutating the cached copy!
  const nonAdminCachedRes = await fetchExpenseDetailsForClient({
    clientName: "Incredibble",
    expenseId: "7581",
    isAdmin: false,
    _deps: {
      sbCtx: { clientId: "cid-inc", clientName: "Incredibble", masterReadMode: "relational" },
      cacheGet: async (k) => memoryCache.get(k) || null,
      cacheSet: async (k, v) => { memoryCache.set(k, v); },
    },
  });
  assert.equal(nonAdminCachedRes.detail.isSharedXeroGrant, undefined);

  const adminCachedRes2 = await fetchExpenseDetailsForClient({
    clientName: "Incredibble",
    expenseId: "7581",
    isAdmin: true,
    _deps: {
      sbCtx: { clientId: "cid-inc", clientName: "Incredibble", masterReadMode: "relational" },
      cacheGet: async (k) => memoryCache.get(k) || null,
      cacheSet: async (k, v) => { memoryCache.set(k, v); },
    },
  });
  assert.equal(adminCachedRes2.detail.isSharedXeroGrant, true);
});

test("Cat24.6: attachAccountingFksToJobDeltas_ validates preserved FKs, repairs stale deleted UUIDs, and clears missing parents", async () => {
  const clientId = "cid-btb";
  const liveDirectCosts = [
    { id: "dc-live-new", client_id: clientId, external_id: "xero-bill-1-1" },
    { id: "dc-live-keep", client_id: clientId, external_id: "xero-bill-2-1" },
    { id: "dc-live-fallback", client_id: clientId, external_id: "" },
  ];
  const liveInvoices = [
    { id: "inv-live-new", client_id: clientId, record_kind: "invoice", invoice_number: "INV-100" },
    { id: "inv-live-keep", client_id: clientId, record_kind: "invoice", invoice_number: "INV-200" },
    { id: "inv-live-fallback", client_id: clientId, record_kind: "invoice", invoice_number: "" },
  ];

  const makeChain = (table) => {
    const filters = { eq: {}, in: {} };
    let rangeFrom = 0;
    let rangeTo = 999;
    const execute = () => {
      let rows = table === "accounting_direct_costs"
        ? liveDirectCosts
        : table === "accounting_invoices"
          ? liveInvoices
          : [];
      for (const [col, val] of Object.entries(filters.eq)) {
        rows = rows.filter((r) => r[col] === val);
      }
      for (const [col, vals] of Object.entries(filters.in)) {
        const allow = new Set(vals);
        rows = rows.filter((r) => allow.has(r[col]));
      }
      return { data: rows.slice(rangeFrom, rangeTo + 1), error: null };
    };
    const chain = {
      select() { return chain; },
      eq(col, val) { filters.eq[col] = val; return chain; },
      in(col, vals) { filters.in[col] = Array.isArray(vals) ? vals : []; return chain; },
      order() { return chain; },
      range(from, to) {
        rangeFrom = Number(from) || 0;
        rangeTo = Number(to) || 999;
        return Promise.resolve(execute());
      },
    };
    return chain;
  };

  const mockSupabase = { from: (table) => makeChain(table) };

  const invRecs = [
    // Stale deleted FK -> must repair to inv-live-new
    { invoice_ref: "INV-100", accounting_invoice_id: "inv-deleted-old", is_placeholder: false },
    // Stale deleted FK with no matching live parent -> must clear to null
    { invoice_ref: "INV-GONE", accounting_invoice_id: "inv-deleted-gone", is_placeholder: false },
    // Valid live FK -> preserve
    { invoice_ref: "INV-200", accounting_invoice_id: "inv-live-keep", is_placeholder: false },
    // Valid live FK with no invoice_ref (matched via ID check) -> preserve
    { invoice_ref: "", accounting_invoice_id: "inv-live-fallback", is_placeholder: false },
    // Placeholder -> force null even if stale FK was set
    { invoice_ref: "PLACE-INV", accounting_invoice_id: "inv-deleted-old", is_placeholder: true },
  ];

  const expRecs = [
    // Stale deleted FK -> must repair to dc-live-new
    { external_app_id: "xero-bill-1-1", accounting_direct_cost_id: "dc-deleted-old", is_placeholder: false },
    // Stale deleted FK with no matching live parent -> must clear to null
    { external_app_id: "xero-bill-gone", accounting_direct_cost_id: "dc-deleted-gone", is_placeholder: false },
    // Valid live FK -> preserve
    { external_app_id: "xero-bill-2-1", accounting_direct_cost_id: "dc-live-keep", is_placeholder: false },
    // Valid live FK with no external_app_id (matched via ID check) -> preserve
    { external_app_id: "", accounting_direct_cost_id: "dc-live-fallback", is_placeholder: false },
    // Placeholder -> force null
    { external_app_id: "PLACE-EXP", accounting_direct_cost_id: "dc-deleted-old", is_placeholder: true },
  ];

  await attachAccountingFksToJobDeltas_(mockSupabase, clientId, invRecs, expRecs);

  assert.equal(invRecs[0].accounting_invoice_id, "inv-live-new");
  assert.equal(invRecs[1].accounting_invoice_id, null);
  assert.equal(invRecs[2].accounting_invoice_id, "inv-live-keep");
  assert.equal(invRecs[3].accounting_invoice_id, "inv-live-fallback");
  assert.equal(invRecs[4].accounting_invoice_id, null);

  assert.equal(expRecs[0].accounting_direct_cost_id, "dc-live-new");
  assert.equal(expRecs[1].accounting_direct_cost_id, null);
  assert.equal(expRecs[2].accounting_direct_cost_id, "dc-live-keep");
  assert.equal(expRecs[3].accounting_direct_cost_id, "dc-live-fallback");
  assert.equal(expRecs[4].accounting_direct_cost_id, null);
});

test("Cat24.7: ExpenseDetailsModal uses vendored pdf.js canvas rendering instead of blocked blob iframe", () => {
  const appRoot = fs.existsSync(path.resolve("components/ExpenseDetailsModal.jsx"))
    ? process.cwd()
    : path.resolve("pulse-management-system");
  const modalSrc = fs.readFileSync(path.join(appRoot, "components/ExpenseDetailsModal.jsx"), "utf8");
  assert.ok(modalSrc.includes("/vendor/pdfjs/pdf.min.mjs"), "Expected local pdf.js module import");
  assert.ok(modalSrc.includes("/vendor/pdfjs/pdf.worker.min.mjs"), "Expected local pdf.js worker configuration");
  assert.ok(modalSrc.includes("isEvalSupported: false"), "Expected isEvalSupported: false on pdfjs getDocument");
  assert.equal(/<iframe\b/i.test(modalSrc), false, "Must not render PDFs inside <iframe> under strict frame-src CSP");
});

test("Cat24.8: PMA Contractors screen modals and grid wire View bill details via ExpenseDetailsContent / ExpenseDetailsModal", () => {
  const appRoot = fs.existsSync(path.resolve("components/OutgoingsEditModal.jsx"))
    ? process.cwd()
    : path.resolve("pulse-management-system");
  const editModalSrc = fs.readFileSync(path.join(appRoot, "components/OutgoingsEditModal.jsx"), "utf8");
  const outgoingsViewSrc = fs.readFileSync(path.join(appRoot, "components/OutgoingsView.jsx"), "utf8");
  const detailModalSrc = fs.readFileSync(path.join(appRoot, "components/OutgoingsDetailModal.jsx"), "utf8");

  assert.ok(editModalSrc.includes("ExpenseDetailsContent"), "OutgoingsEditModal imports ExpenseDetailsContent");
  assert.ok(editModalSrc.includes("View bill details"), "OutgoingsEditModal exposes View bill details button");
  assert.ok(editModalSrc.includes('surface="pma"'), "OutgoingsEditModal passes surface=\"pma\"");

  assert.ok(outgoingsViewSrc.includes("ExpenseDetailsModal"), "OutgoingsView renders ExpenseDetailsModal");
  assert.ok(outgoingsViewSrc.includes("View bill details"), "OutgoingsView exposes View bill details actions");
  assert.match(outgoingsViewSrc, /<OutgoingsEditModal[\s\S]*client=\{resolvedClientForVendor/, "OutgoingsView passes client to OutgoingsEditModal");
  assert.match(outgoingsViewSrc, /<OutgoingsEditModal[\s\S]*isAdmin=\{isAdmin\}/, "OutgoingsView passes isAdmin to OutgoingsEditModal");

  assert.ok(detailModalSrc.includes("ExpenseDetailsContent"), "OutgoingsDetailModal imports ExpenseDetailsContent");
  assert.ok(detailModalSrc.includes("View bill details"), "OutgoingsDetailModal exposes View bill details button");
  assert.ok(detailModalSrc.includes('surface="pma"'), "OutgoingsDetailModal passes surface=\"pma\"");
});
