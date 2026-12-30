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

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { summarizeInvoiceLineBreakdown_ } = await import("../../services/nativeAccountingPullService.js");
const {
  reconcileInvoiceRechargedFromLines,
  normalizeAccountingInvoiceDbRow,
  buildInvFromAppMetaMap,
  findInvoiceDetailInInvFromApp,
} = await import("../../services/sharedHelpers.js");
const { buildInvoiceMetaLookupFromMasterBundle_ } = await import("../../services/invoiceMatchingHelpers.js");
const { partitionCreditAdjustedInvoiceLines_ } = await import("../../services/utils/retainerCreditAdjustedMatcher.js");
const { resolveEffectiveAlertRechargedAmount, getAlertJobTarget } = await import("../../utils/helpers.js");

const appRoot = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("Cat269.1: SYSTEM_VERSION bumped to >= 3.214", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(
    Number.parseFloat(SYSTEM_VERSION) >= 3.214,
    `Expected SYSTEM_VERSION >= 3.214, got ${SYSTEM_VERSION}`
  );
});

test("Cat269.2: summarizeInvoiceLineBreakdown_ nets negative recharged credit lines on sales invoices and preserves credit-note sign", () => {
  // BTB INV-0112 scenario: £3,000 sales + £2,613.02 recharged - £248.80 BA credit recharged = £2,364.22 net recharged
  const btbLines = [
    { description: "Presentation preparation + facilitation", netAmount: 3000, accountCode: "200", accountName: "Sales", isRecharged: false, reason: "" },
    { description: "Travel expenses + Slido subscription", netAmount: 2613.02, accountCode: "250", accountName: "Recharged Expenses", isRecharged: true, reason: "account" },
    { description: "Less: Credit to be received from BA for cancelled flight", netAmount: -248.8, accountCode: "250", accountName: "Recharged Expenses", isRecharged: true, reason: "account" },
  ];
  const btbRes = summarizeInvoiceLineBreakdown_(btbLines);
  assert.equal(btbRes.rechargedAmount, 2364.22);

  // Net-negative recharged on a regular sales invoice clamps to 0 (allowNegative: false)
  const netNegLines = [
    { description: "Fee", netAmount: 1000, isRecharged: false },
    { description: "Expenses", netAmount: 100, isRecharged: true },
    { description: "Credit adjustment", netAmount: -150, isRecharged: true },
  ];
  assert.equal(summarizeInvoiceLineBreakdown_(netNegLines, { allowNegative: false }).rechargedAmount, 0);

  // Standalone credit note (allowNegative: true) preserves negative total
  const cnLines = [
    { description: "Recharged credit", netAmount: -248.8, isRecharged: true },
  ];
  assert.equal(summarizeInvoiceLineBreakdown_(cnLines, { allowNegative: true }).rechargedAmount, -248.8);
});

test("Cat269.3: Read/normalization helpers reconcile stored recharged_amount against negative recharged lines (BTB INV-0112 & Rascal RV-1088)", () => {
  const btbLineItems = [
    { a: 3000, d: "Presentation preparation + facilitation", r: 0, ac: "200", an: "Sales" },
    { a: 2613.02, d: "Travel expenses + Slido subscription", r: 1, ac: "250", an: "Recharged Expenses" },
    { a: -248.8, d: "Less: Credit to be received from BA for cancelled flight", r: 1, ac: "250", an: "Recharged Expenses" },
  ];
  const rascalLineItems = [
    { a: 589.54, d: "Project Saturn - February 2025 Tooling costs", r: 1, ac: "220", an: "Sales - recharged expenses" },
    { a: -94.35, d: "Project Saturn - reversal of Figma costs incorrectly charged", r: 1, ac: "220", an: "Sales - recharged expenses" },
  ];

  // reconcileInvoiceRechargedFromLines direct
  assert.equal(reconcileInvoiceRechargedFromLines(2613.02, btbLineItems, { isCreditNote: false }), 2364.22);
  assert.equal(reconcileInvoiceRechargedFromLines(589.54, rascalLineItems, { isCreditNote: false }), 495.19);
  assert.equal(reconcileInvoiceRechargedFromLines(-248.8, [{ a: -248.8, r: 1 }], { isCreditNote: true }), -248.8);

  // normalizeAccountingInvoiceDbRow
  const normBtb = normalizeAccountingInvoiceDbRow({
    external_id: "inv-btb-112",
    invoice_number: "INV-0112",
    contact_name: "Google Ireland Ltd",
    invoice_type: "ACCREC",
    currency_code: "GBP",
    currency_rate: 1,
    sub_total: 5364.22,
    tax_total: 0,
    total: 5364.22,
    recharged_amount: 2613.02,
    line_items: btbLineItems,
  });
  assert.equal(normBtb.rechargedAmount, 2364.22);
  assert.equal(normBtb.rechargedAmountGbp, 2364.22);

  // buildInvFromAppMetaMap & findInvoiceDetailInInvFromApp
  const invRows = [
    ["InvoiceID", "ContactName", "InvoiceNumber", "Reference", "Type", "Date", "DueDate", "Status", "AmountDue", "AmountPaid", "Total", "FullyPaidOnDate", "SentToContact", "SubTotal", "TotalTax", "CurrencyCode", "CurrencyRate", "RechargedAmount", "LineBreakdown", "CreditNoteMeta"],
    ["inv-1", "Google Ireland Ltd", "INV-0112", "", "ACCREC", "29-Dec-26", "8-Jan-27", "AUTHORISED", 5364.22, 0, 5364.22, "", "true", 5364.22, 0, "GBP", 1, 2613.02, JSON.stringify(btbLineItems), ""],
  ];
  const metaIdx = buildInvFromAppMetaMap(invRows, "Full");
  assert.equal(metaIdx.exact.get("inv-0112").rechargedAmountGbp, 2364.22);
  const found = findInvoiceDetailInInvFromApp(invRows, "Full", "INV-0112");
  assert.equal(found.rechargedAmount, 2364.22);
  assert.equal(found.rechargedAmountGbp, 2364.22);

  // buildInvoiceMetaLookupFromMasterBundle_
  const bundleLookup = buildInvoiceMetaLookupFromMasterBundle_({
    accountingInvoices: [
      {
        external_id: "inv-1",
        invoice_number: "INV-0112",
        contact_name: "Google Ireland Ltd",
        invoice_type: "ACCREC",
        record_kind: "invoice",
        sub_total: 5364.22,
        recharged_amount: 2613.02,
        currency_rate: 1,
        line_items: btbLineItems,
      },
    ],
  });
  assert.equal(bundleLookup.find("INV-0112").rechargedAmount, 2364.22);

  // partitionCreditAdjustedInvoiceLines_ must NOT treat a negative recharged line as a fee credit
  const partNull = partitionCreditAdjustedInvoiceLines_(
    {
      lineItems: [
        { description: "Presentation", amount: 3000, isRecharged: false },
        { description: "Travel", amount: 2613.02, isRecharged: true },
        { description: "BA credit", amount: -248.8, isRecharged: true },
      ],
    },
    536422
  );
  assert.equal(partNull, null);

  // Mixed invoice WITH a genuine non-recharged fee credit AND a negative recharged line
  const partValid = partitionCreditAdjustedInvoiceLines_(
    {
      lineItems: [
        { description: "Monthly fee", amount: 3000, isRecharged: false },
        { description: "Fee discount", amount: -200, isRecharged: false },
        { description: "Travel", amount: 500, isRecharged: true },
        { description: "Refunded flight", amount: -100, isRecharged: true },
      ],
    },
    320000
  );
  assert.ok(partValid);
  assert.equal(partValid.rechargedSum, 400);
  assert.equal(partValid.netFeeAmount, 2800);
  assert.equal(partValid.negativeSum, -200);

  // resolveEffectiveAlertRechargedAmount on cached alert_memory snapshot
  const cachedBtbAlert = {
    summary: {
      invoiceNo: "INV-0112",
      amount: 5364.22,
      rechargedAmount: 2613.02,
      lineItems: [
        { description: "Presentation preparation + facilitation", amountGbp: 3000, isRecharged: false },
        { description: "Travel expenses + Slido subscription", amountGbp: 2613.02, isRecharged: true },
        { description: "Less: Credit to be received from BA for cancelled flight", amountGbp: -248.8, isRecharged: true },
      ],
    },
    detectedRechargedAmount: 2613.02,
  };
  assert.equal(resolveEffectiveAlertRechargedAmount(cachedBtbAlert, { isCreditNote: false }), 2364.22);
});

test("Cat269.4: AlertSelectionView and TriageAnalysisView show net amount excluding recharged expenses in sentence case", () => {
  const selSrc = readRel("components/AlertSelectionView.jsx");
  assert.match(selSrc, /resolveEffectiveAlertRechargedAmount/);
  assert.ok(selSrc.includes("Excl. recharged:"));

  const triSrc = readRel("components/TriageAnalysisView.jsx");
  assert.match(triSrc, /resolveEffectiveAlertRechargedAmount/);
  assert.ok(triSrc.includes("Amount excl. recharged expenses:"));

  const invDetailSrc = readRel("components/InvoiceDetailsModal.jsx");
  assert.match(invDetailSrc, /Math\.abs\(Number\(detail\?\.rechargedAmountGbp\) \|\| 0\) > 0\.005/);
});

test("Cat269.5: Mobile View job modal zoom/keyboard guards, footer compaction, and UUID wrapping", () => {
  const mvvSrc = readRel("hooks/useMobileVisualViewport.js");
  assert.match(mvvSrc, /const nextHeight = Math\.round\(vv && isUnzoomed \? vv\.height : window\.innerHeight\);/);
  assert.match(mvvSrc, /const nextWidth = Math\.round\(vv && isUnzoomed \? vv\.width : window\.innerWidth\);/);
  assert.match(mvvSrc, /const nextOffsetTop = nextIsKeyboardOpen \? clampedOffsetTop : 0;/);

  const hostSrc = readRel("components/jobs/PmaJobModalHost.jsx");
  assert.match(hostSrc, /active\.blur/);

  const modalSrc = readRel("components/portal/PortalJobEditModal.jsx");
  assert.match(modalSrc, /active\.blur/);
  assert.ok(modalSrc.includes(".portal-job-modal-footer button { padding: 5px 10px !important; }"));

  const surfaceSrc = readRel("components/portal/jobs/PortalJobsSurfaceSection.jsx");
  assert.ok(surfaceSrc.includes(".portal-job-modal-footer :global(button)"));

  const cardSrc = readRel("components/JobMatchCard.jsx");
  assert.match(cardSrc, /overflowWrap:\s*["']anywhere["']/);

  for (const rel of ["components/NavShell.jsx", "utils/styles.js"]) {
    const src = readRel(rel);
    assert.ok(src.includes(".pma-triage-detail-card"), `${rel} must contain .pma-triage-detail-card styles`);
  }
});

test("Cat269.6: View job call sites preserve Pulse tenant clientName separately from endClientName and /api/triage accepts clientId", () => {
  const triSrc = readRel("components/TriageAnalysisView.jsx");
  assert.equal(/clientName:\s*displayClient\s*\|\|/.test(triSrc), false);
  assert.equal(/clientName:\s*job\.client\s*\|\|/.test(triSrc), false);

  const exploreSrc = readRel("components/ExploreJobsModal.jsx");
  assert.equal(/clientName:\s*(?:j|job)\.client\s*\|\|\s*clientName/.test(exploreSrc), false);

  const splitSrc = readRel("components/alerts/MultiLineInvoiceSplitCard.jsx");
  assert.equal(/onViewJob\([\s\S]{0,200}clientName:\s*cfg\.clientName/.test(splitSrc), false);
  assert.equal(/onViewJob\??\.\([\s\S]{0,200}clientName:\s*job\.clientName/.test(splitSrc), false);
  assert.ok(splitSrc.includes("endClientName: cfg.clientName || \"\""));

  // CRM alert getAlertJobTarget keeps tenant clientName separate from endClientName
  const crmTarget = getAlertJobTarget(
    {
      flagType: "crmConfAppDiscr",
      clientName: "Beyond the Blueprint",
      clientId: "08af3ed1-579d-483f-958e-e8840e33dcd1",
      rowNumber: 145,
      data: {
        crmData: ["code-1", "Google", "Presentation"],
        sheetData: ["Google", "Presentation", "code-1"],
      },
    },
    false,
    { clientId: "08af3ed1-579d-483f-958e-e8840e33dcd1", clientName: "Beyond the Blueprint" }
  );
  assert.equal(crmTarget.clientName, "Beyond the Blueprint");
  assert.equal(crmTarget.endClientName, "Google");

  const hostSrc = readRel("components/jobs/PmaJobModalHost.jsx");
  assert.match(
    hostSrc,
    /matchedTenantClient\?\.clientName\s*\|\|\s*matchedTenantClient\?\.name\s*\|\|\s*resolvedJobDetailTarget\?\.clientName/
  );

  const triageApiSrc = readRel("pages/api/triage.js");
  assert.ok(triageApiSrc.includes("const sheetIdsToBind = [b.clientId, b.clientSheetId, b.masterSheetId].filter(Boolean);"));
});
