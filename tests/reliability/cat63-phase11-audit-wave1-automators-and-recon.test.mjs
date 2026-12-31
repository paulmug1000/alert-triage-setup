import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const {
  detectCollapsedRepoInvoiceInputs_,
  runPureAuditInvoiceGapsDirect,
  runPureInvoiceSequenceDirect,
} = await import("../../services/automators/pureInvoiceAutomatorService.js");
const {
  auditAllOutgoingsGapsOnRepo,
  runPureAuditAllOutgoingsGapsDirect,
  runPureExpenseSequenceDirect,
} = await import("../../services/automators/pureExpenseAutomatorService.js");
const { buildOutgoingsMatricesFromRepo_ } = await import("../../services/automators/pureOutgoingsAutomatorService.js");
const {
  evaluateRelationalDirDomain,
  buildInvCompLeftRows,
} = await import("../../services/relationalComparisonEngine.js");
const {
  projectPLLinesToGrid,
  synthesizeAccountingInvoiceRow,
} = await import("../../services/relationalMasterService.js");
const { projectReconPeriodToGrid } = await import("../../services/relationalReconService.js");
const { computeExpenseTransactionBreakdownEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function makeMinimalRepo({ accountingTool = "Xero", jobs = [], invoices = [], directCosts = [], outgoingItems = [] } = {}) {
  const confirmedJobs = jobs;
  const pipelineJobs = [];
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }
  const expensesByJobId = new Map();
  const seriesById = new Map();
  const retainerPeriodsByJobId = new Map();
  const tenantKeyInfo = {
    accounting_tool: accountingTool,
    fy_start_date: "2025-04-01",
    automation_config: { invoices: { stalePushDays: 14 }, expenses: { stalePushDays: 14 }, crm: {} },
  };
  let commitCount = 0;

  return {
    clientId: "00000000-0000-4000-8000-000000000001",
    clientName: "Test Tenant",
    tenantKeyInfo,
    scheduleFlags: {},
    sheetBridgeMode: "off",
    confirmedJobs,
    pipelineJobs,
    jobsById,
    seriesById,
    retainerPeriodsByJobId,
    invoicesByJobId,
    expensesByJobId,
    outgoingItems,
    contractorEntries: [],
    vatPeriodActuals: [],
    outgoingPeriodTransactions: [],
    nbToFindRow: { id: "nb-1", outgoings_rollups: { rows: {} }, reconciled_rollups: {} },
    masterBundle: {
      accountingInvoices: [],
      accountingDirectCosts: directCosts,
      config: { inv_headers: [], jnl_headers: [] },
      tenantKeyInfo,
    },
    getCommitsCount: () => commitCount,
    getInvoicesForJob: (jobId) => invoicesByJobId.get(jobId) || [],
    getExpensesForJob: (jobId) => expensesByJobId.get(jobId) || [],
    getPeriodsForJob: (jobId) => retainerPeriodsByJobId.get(jobId) || [],
    getJobs: () => jobs,
    computeJobCalcMeta: () => new Map(),
    getA112Value: () => 0,
    getAllInvoices: () => invoices,
    getAllExpenses: () => [],
    getColIdxForYm: () => null,
    getYmForColIdx: () => null,
    upsertInvoice: () => {},
    upsertExpense: () => {},
    upsertJob: () => {},
    upsertOutgoingItem: () => {},
    upsertSeries: () => {},
    markJobTabDirty: () => {},
    markOutgoingItemsDirty: () => {},
    reconcileContractorEntriesFromItemNotes: () => {},
    refreshOutgoingsRow111InMemory: async () => ({ a112: 0 }),
    buildComparisonEntityInputs: () => ({
      preferEntityInputs: true,
      confirmedJobs,
      pipelineJobs,
      invoicesByJobId,
      expensesByJobId,
      retainerPeriodsByJobId,
      seriesById,
      outgoingItems,
      contractorEntries: [],
      tenantKeyInfo,
    }),
    commit: async () => {
      commitCount++;
      return { hasEntityMutations: false };
    },
  };
}

describe("Cat63 — Phase 11 Forensic Audit Wave 1 (Automators, Comparisons & Recon)", () => {
  it("W1.1/W1.2: runPureInvoiceSequenceDirect & runPureExpenseSequenceDirect keep skipPull logs clean and skip commit on repoOverride", async () => {
    const repo = makeMinimalRepo();
    const ctx = { clientId: repo.clientId, clientName: repo.clientName, masterSheetId: "m1", clientSheetId: "c1" };

    const gapRes = await runPureAuditInvoiceGapsDirect(ctx, { repoOverride: repo, dryRun: true });
    assert.equal(gapRes.count, 0);
    assert.equal(repo.getCommitsCount(), 0);

    const expGapRes = await runPureAuditAllOutgoingsGapsDirect(ctx, { repoOverride: repo, dryRun: true });
    assert.equal(expGapRes.count, 0);
    assert.equal(repo.getCommitsCount(), 0);

    const invSeq = await runPureInvoiceSequenceDirect(ctx, {
      repoOverride: repo,
      skipPull: true,
      dryRun: true,
      nowDate: new Date("2025-10-15T12:00:00Z"),
    });
    assert.equal(invSeq.success, true);
    assert.equal(invSeq.summary, "No changes required.");

    const expSeq = await runPureExpenseSequenceDirect(ctx, {
      repoOverride: repo,
      skipPull: true,
      dryRun: true,
      nowDate: new Date("2025-10-15T12:00:00Z"),
    });
    assert.equal(expSeq.success, true);
    assert.equal(expSeq.summary, "No changes required.");
    assert.equal(expSeq.directCostsPulled, 0);
  });

  it("W1.1: detectCollapsedRepoInvoiceInputs_ uses typed revenue & project_code fields cleanly", () => {
    const repo = makeMinimalRepo({
      jobs: [
        {
          id: "j1",
          customer_name: "Acme",
          job_name: "Build",
          project_code: "ACME-01",
          revenue: "#REF!",
          field_formulas: {},
        },
      ],
    });
    const res = detectCollapsedRepoInvoiceInputs_(repo, { checkConfirmed: true, checkPipeline: false });
    assert.equal(res.collapsed, true);
    assert.match(res.reason, /ACME-01/);
  });

  it("W1.3: unpinned contractor entries never default null row/col to 13 or 6 and Depreciation expense lands at row 224", () => {
    const repoSrc = fs.readFileSync(
      path.join(REPO_ROOT, "services/automators/relationalAutomatorRepo.js"),
      "utf8"
    );
    assert.ok(!repoSrc.includes("Number(e.sheet_row_num) || 13"), "Must not coalesce unpinned sheet_row_num to 13");
    assert.ok(!repoSrc.includes("Number(e.sheet_col_idx) || 6"), "Must not coalesce unpinned sheet_col_idx to 6");

    const crmSrc = fs.readFileSync(
      path.join(REPO_ROOT, "services/automators/pureCrmAutomatorService.js"),
      "utf8"
    );
    assert.ok(!crmSrc.includes("`fr::r${parentJob.sheet_row_num}"), "Must guard null parentJob.sheet_row_num in series_key");

    if (typeof buildOutgoingsMatricesFromRepo_ === "function") {
      const repo = makeMinimalRepo({
        outgoingItems: [
          { id: "exp-other", section: "expense", sheet_row_num: null, name: "Software", raw_scalars: {} },
          { id: "exp-dep", section: "expense", sheet_row_num: null, name: "Depreciation expense", raw_scalars: {} },
        ],
      });
      const mat = buildOutgoingsMatricesFromRepo_(repo);
      assert.equal(mat.slotByItemId.get("exp-dep"), 224);
      assert.equal(mat.slotByItemId.get("exp-other"), 126);
    } else {
      const outSrc = fs.readFileSync(
        path.join(REPO_ROOT, "services/automators/pureOutgoingsAutomatorService.js"),
        "utf8"
      );
      assert.ok(outSrc.includes("depreciation\\s+expense") && outSrc.includes("freeRow = 224"));
    }
  });

  it("W1.3: finalized £0 VAT month in computeExpenseTransactionBreakdownEdits_ triggers row300Changed", async () => {
    const headers = new Array(60).fill("");
    headers[6] = "2025-04-01";
    const outgoingsValues = Array.from({ length: 306 }, () => new Array(60).fill(""));
    outgoingsValues[0] = headers;
    outgoingsValues[125][0] = "Software";

    const outgoingsFormulas = outgoingsValues.map((r) => [...r]);
    const rGrid = Array.from({ length: 5 }, () => new Array(106).fill(""));
    rGrid[0][95] = "04/2025";
    rGrid[1][95] = true; // finalized

    const plCompGrid = Array.from({ length: 95 }, () => new Array(15).fill(""));
    plCompGrid[0][0] = "Category";
    plCompGrid[0][5] = "2025-04-01";

    const res = await computeExpenseTransactionBreakdownEdits_({
      outgoingsValues,
      outgoingsFormulas,
      plCompGrid,
      plFromAppGrid: [["Account", "2025-04-01"]],
      keyInfoGrid: [],
      tenantKeyInfo: { fy_start_date: "2025-04-01", accounting_tool: "Xero" },
      reconTabsMap: { "2504": rGrid },
      expenseRows: [],
      storedFingerprints: {},
      nowDate: new Date("2025-05-10T12:00:00Z"),
    });

    assert.equal(res.success, true);
    const colChange = res.changedMonthColumns.find((c) => c.monthKey === "2025-04");
    assert.ok(colChange, "Finalized £0 month should emit changedMonthColumns entry");
    assert.equal(colChange.row300Changed, true);
    assert.equal(colChange.newCashVat, 0);
    assert.equal(colChange.newAccrualVat, 0);
  });

  it("W1.4: InvComp FX handles QuickBooks * rate vs Xero / rate, proactive bundle selects typed invoice fields, PL lines synthesize & QB recon sign flips", () => {
    const invSeedAppList = [[], [], []];
    invSeedAppList[0] = [];
    invSeedAppList[1] = ["ContactName", "Reference", "", "", "", "InvoiceNumber", "Date", "DueDate", "", "", "Status", "SentToContact", "CurrencyRate", "", "FullyPaidOnDate", "Type", "", "Total", "SubTotal", "TotalTax"];
    invSeedAppList[2] = new Array(85).fill("");
    const invCompSeed = [
      [],
      ["All", "Sent date", "", "", true],
    ];
    const qbBundle = {
      config: { inv_headers: invSeedAppList[1] },
      tenantKeyInfo: { accounting_tool: "QuickBooks", fy_start_date: "2025-01-01" },
      accountingInvoices: [
        {
          id: "i1",
          external_id: "qb-1",
          record_kind: "invoice",
          contact_name: "US Client",
          invoice_number: "INV-10",
          total: 1200,
          sub_total: 1000,
          tax_total: 200,
          currency_code: "USD",
          currency_rate: 0.8,
          status: "AUTHORISED",
        },
      ],
    };
    const leftQb = buildInvCompLeftRows({ masterBundle: qbBundle, invAppListSeed: invSeedAppList, invCompSeed });
    assert.equal(leftQb.invAppLeftRows[0][2], 960);
    assert.equal(leftQb.invAppLeftRows[0][3], 800);

    const xeroBundle = {
      ...qbBundle,
      tenantKeyInfo: { accounting_tool: "Xero", fy_start_date: "2025-01-01" },
      accountingInvoices: [{ ...qbBundle.accountingInvoices[0], currency_rate: 1.25 }],
    };
    const leftXero = buildInvCompLeftRows({ masterBundle: xeroBundle, invAppListSeed: invSeedAppList, invCompSeed });
    assert.equal(leftXero.invAppLeftRows[0][2], 960);
    assert.equal(leftXero.invAppLeftRows[0][3], 800);

    // Typed PL line synthesis when raw_row is missing
    const plGrid = projectPLLinesToGrid({
      headers: ["Account", "Apr 2025", "May 2025"],
      records: [{ source_tab: "PLFromApp", sheet_row_num: 2, account_name: "Software", monthly_amounts: [100, 200] }],
    });
    assert.deepEqual(plGrid[1], ["Software", 100, 200]);

    // QuickBooks unreconciled sign in Recon grid projector (out_amount - in_amount)
    const qbReconGrid = projectReconPeriodToGrid(
      { platform_tag: "QuickBooks", header_meta: { headerRows: [[], [], []] } },
      [{ item_type: "unreconciled", row_index: 4, in_amount: 0, out_amount: 250, payee: "Supplier" }]
    );
    assert.equal(qbReconGrid[3][86], 250);

    // Synthesize typed accounting invoice row with human header aliases
    const humanHeaders = ["Client name", "Invoice No", "Subtotal (Excl VAT)", "Total Tax (VAT)", "Total", "Sent Date"];
    const synthRow = synthesizeAccountingInvoiceRow(
      { contact_name: "Acme", invoice_number: "INV-2", sub_total: 500, tax_total: 100, total: 600, issue_date: "2025-04-01" },
      humanHeaders
    );
    assert.deepEqual(synthRow, ["Acme", "INV-2", 500, 100, 600, "2025-04-01"]);

    // Verify relationalProactiveService selects typed columns & relationalMasterPlTimeService paginates
    const proSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalProactiveService.js"), "utf8");
    assert.ok(proSrc.includes("invoice_number") && proSrc.includes("fully_paid_date"));

    const plTimeSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalMasterPlTimeService.js"), "utf8");
    assert.ok(plTimeSrc.includes("from(\"pulse_pl_adjustments\")") && plTimeSrc.includes(".range(from, from + 999)"));

    // Verify evaluateRelationalDirDomain does not divide Xero direct costs by rate twice
    const dirSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalComparisonEngine.js"), "utf8");
    assert.equal(typeof evaluateRelationalDirDomain, "function");
    assert.ok(dirSrc.includes("isQbDir ? toNumOrZero(v) * rate : toNumOrZero(v)"));

    // Verify automatic tool-based direct cost status mapping & FX conversion across all 4 tools
    const runToolDir = (tool, rate, statuses, staleF2 = "Xero conv") =>
      evaluateRelationalDirDomain({
        clientId: "test-dir-auto",
        clientName: "Dir Auto Test",
        masterBundle: {
          tenantKeyInfo: { accounting_tool: tool, fy_start_date: "2020-01-01" },
          config: { jnl_headers: [] },
          accountingDirectCosts: statuses.map((status, idx) => ({
            id: `${tool}-${idx}`,
            sort_order: idx + 1,
            txn_date: "2026-12-01",
            supplier_name: `Vendor ${idx}`,
            net_amount: 100,
            vat_amount: 0,
            gross_amount: 100,
            currency_code: "USD",
            currency_rate: rate,
            status,
            external_id: `${tool}-tx-${idx}`,
          })),
        },
        jnlAppListSeed: [[], ["", "", "", "", "", staleF2], []],
        dirDashListSeed: [[], []],
        dirCompSeed: [[], ["All", "Rec date", "", "", true], [], [], []],
      });

    // QuickBooks converts by currency_rate even if legacy JnlAppList!F2 says "Xero conv"
    const qbRes = runToolDir("QuickBooks", 0.8, ["UNPAID", "PAID"], "Xero conv");
    assert.deepEqual(
      qbRes.leftBaseRows.map((r) => [r[2], r[5]]),
      [
        [80, "Received"],
        [80, "Paid"],
      ]
    );

    // Xero, FreeAgent, and Sage keep home-currency amounts and map AUTHORISED/PAID identically
    for (const tool of ["Xero", "FreeAgent", "Sage"]) {
      const toolRes = runToolDir(tool, 1.25, ["AUTHORISED", "PAID"], "Actual");
      assert.deepEqual(
        toolRes.leftBaseRows.map((r) => [r[2], r[5]]),
        [
          [100, "Received"],
          [100, "Paid"],
        ],
        `${tool} direct cost status/FX mapping mismatch`
      );
    }
  });
});
