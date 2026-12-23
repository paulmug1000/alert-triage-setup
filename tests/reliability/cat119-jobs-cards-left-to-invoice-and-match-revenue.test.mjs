import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const {
  computeMatchInvoicedRevenueTarget,
  sumRealReceivedJobExpenses,
  computeJobCostingContractorFromBills,
  computeMatchBilledDirectCostsTarget,
  computeMatchBilledContractorCostsTarget,
} = await import("../../utils/jobItemsHelpers.js");
const { mergePreservedGridExtraFields } = await import("../../services/relationalJobsService.js");
const { mergePreservedJobExtraFields_ } = await import("../../services/relationalWorkspaceJobsCoreService.js");
const { syncAndEvaluatePureJobFormulas_ } = await import("../../services/relationalJobWriteEngine.js");
const {
  ALL_VIEW_STATE_PARAM_KEYS,
  VIEW_ALLOWED_PARAM_KEYS,
  buildPortalViewSwitchUrl,
} = await import("../../utils/portalUrlState.js");

test("Cat119.1: computeMatchInvoicedRevenueTarget handles confirmed projects, recharged expenses, blank edits, and exclusions", () => {
  // Partial invoiced project
  assert.deepEqual(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      isRetainer: false,
      isVariableRetainer: false,
      revenue: 5000,
      rechargedExpenses: 0,
      realInvoiced: 3250,
      leftToInvoice: 1750,
    }),
    {
      targetRevenue: 3250,
      realInvoiced: 3250,
      rechargedExpenses: 0,
      leftToInvoice: 1750,
      reducedBy: 1750,
    }
  );

  // Project with recharged expenses subtracts recharged from real invoiced so total billable matches invoiced
  assert.deepEqual(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      isRetainer: false,
      isVariableRetainer: false,
      revenue: 5000,
      rechargedExpenses: 500,
      realInvoiced: 4000,
      leftToInvoice: 1500,
    }),
    {
      targetRevenue: 3500,
      realInvoiced: 4000,
      rechargedExpenses: 500,
      leftToInvoice: 1500,
      reducedBy: 1500,
    }
  );

  // Mid-edit when user clears revenue input (persistedLeftToInvoice still > 0)
  assert.deepEqual(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      isRetainer: false,
      isVariableRetainer: false,
      revenue: 0,
      rechargedExpenses: 0,
      realInvoiced: 2400,
      leftToInvoice: 0,
      persistedLeftToInvoice: 600,
      isRevenueBlank: true,
    }),
    {
      targetRevenue: 2400,
      realInvoiced: 2400,
      rechargedExpenses: 0,
      leftToInvoice: 600,
      reducedBy: -2400,
    }
  );

  // Already matched -> null
  assert.equal(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      revenue: 3250,
      realInvoiced: 3250,
      leftToInvoice: 0,
      persistedLeftToInvoice: 0,
    }),
    null
  );

  // Lowered below invoiced while persistedLeftToInvoice > 0 still offers snapping back to invoiced
  assert.deepEqual(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      revenue: 2000,
      realInvoiced: 3250,
      leftToInvoice: 0,
      persistedLeftToInvoice: 1750,
    }),
    {
      targetRevenue: 3250,
      realInvoiced: 3250,
      rechargedExpenses: 0,
      leftToInvoice: 1750,
      reducedBy: -1250,
    }
  );

  // Zero invoiced -> null
  assert.equal(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      revenue: 5000,
      realInvoiced: 0,
      leftToInvoice: 5000,
    }),
    null
  );

  // Pipeline, Retainer, Variable Retainer, or Disabled -> null
  assert.equal(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: false,
      revenue: 5000,
      realInvoiced: 2000,
      leftToInvoice: 3000,
    }),
    null
  );
  assert.equal(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      isRetainer: true,
      revenue: 5000,
      realInvoiced: 2000,
      leftToInvoice: 3000,
    }),
    null
  );
  assert.equal(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      isVariableRetainer: true,
      revenue: 5000,
      realInvoiced: 2000,
      leftToInvoice: 3000,
    }),
    null
  );
  assert.equal(
    computeMatchInvoicedRevenueTarget({
      isConfirmed: true,
      isDisabled: true,
      revenue: 5000,
      realInvoiced: 2000,
      leftToInvoice: 3000,
    }),
    null
  );
});

test("Cat119.2: portalUrlState registers leftToInv on jobs and strips it cleanly on view switches", () => {
  assert.ok(ALL_VIEW_STATE_PARAM_KEYS.includes("leftToInv"), "ALL_VIEW_STATE_PARAM_KEYS must include leftToInv");
  assert.equal(
    new Set(ALL_VIEW_STATE_PARAM_KEYS).size,
    ALL_VIEW_STATE_PARAM_KEYS.length,
    "ALL_VIEW_STATE_PARAM_KEYS must not contain duplicates"
  );
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("leftToInv"), "VIEW_ALLOWED_PARAM_KEYS.jobs must include leftToInv");
  assert.equal(
    buildPortalViewSwitchUrl("/pulse", "?client=Acme&view=jobs&leftToInv=1&filter=confirmed", "invoices"),
    "/pulse?client=Acme&view=invoices"
  );
});

test("Cat119.3: PMA JobsView embeds PortalJobsView, PmaJobModalHost delegates modal rendering to PortalJobsView, and PortalJobsView wires mobile card parity, Left to invoice only filter, Left to rec badges, and Match invoiced revenue shortcut", () => {
  const pmaJobsSrc = readRel("components/JobsView.jsx");
  assert.ok(pmaJobsSrc.includes("<PortalJobsView") && pmaJobsSrc.includes("embedded={true}") && pmaJobsSrc.includes('surface="pma"'), "JobsView must embed unified PortalJobsView");

  const hostSrc = readRel("components/jobs/PmaJobModalHost.jsx");
  assert.ok(hostSrc.includes("modalOnly={true}") && hostSrc.includes("PortalJobsModalHost"), "PmaJobModalHost must render unified PortalJobsModalHost");

  const portalJobsSrc = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(portalJobsSrc.includes("onlyLeftToInvoice"), "PortalJobsView must implement onlyLeftToInvoice state");
  assert.ok(portalJobsSrc.includes("leftToInv"), "PortalJobsView must sync leftToInv URL param");
  assert.ok(portalJobsSrc.includes("Show left to invoice only ("), "PortalJobsView must render Show left to invoice only toggle");
  assert.ok(portalJobsSrc.includes("computeMatchInvoicedRevenueTarget"), "PortalJobsView must compute match-invoiced target");
  assert.ok(portalJobsSrc.includes("Match invoiced ("), "PortalJobsView must render Match invoiced button in edit modal");
  assert.ok(portalJobsSrc.includes("To inv: {formatGBP(rowLeftToInv)}"), "PortalJobsView desktop table must display To inv badge");
  assert.ok(portalJobsSrc.includes("To inv: {formatGBP(mLeftToInv)}"), "PortalJobsView mobile cards must display To inv badge");
  assert.ok(portalJobsSrc.includes("Left to rec: {formatGBP(rowLeftToRec)}"), "PortalJobsView desktop table must display Left to rec badge");
  assert.ok(portalJobsSrc.includes("Left to rec: {formatGBP(mLeftToRec)}"), "PortalJobsView mobile cards must display Left to rec badge");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(portalJobsSrc), "PortalJobsView must not contain decorative emojis");
});

test("Cat119.4: bill-matching helpers sum real attached bills accurately and compute Job Costing and Standard targets", () => {
  const realTotal = sumRealReceivedJobExpenses([
    { id: "11111111-1111-4111-8111-111111111111", amount: 1200, description: "Contractor A", status: "Paid", external_app_id: "BILL-1", is_placeholder: false },
    { id: "22222222-2222-4222-8222-222222222222", amount: "£350.50", description: "Print supplier", status: "Received", external_app_id: "BILL-2", is_placeholder: false },
    { id: "33333333-3333-4333-8333-333333333333", amount: 500, description: "Draft bill", status: "Draft", external_app_id: "BILL-DRAFT", is_placeholder: false },
    { id: "44444444-4444-4444-8444-444444444444", amount: 900, description: "Placeholder Entry", status: "", external_app_id: "PLACE-EXP-123", is_placeholder: true },
    { transactionId: "PLACE-EXP-999", amount: 800, description: "Auto slot", status: "" },
    { transactionId: "BILL-SLOT-2", amount: 100, description: "Extra slot", status: "AUTHORISED" },
  ]);
  assert.equal(realTotal, 1650.5);

  // Job Costing contractor cost deducts external costs and legacy prop success fee, clamped at 0
  assert.equal(
    computeJobCostingContractorFromBills({ realAttachedBills: 1650.5, externalCosts: 350.5, legacyPropSuccFeeAmt: 100 }),
    1200
  );
  assert.equal(
    computeJobCostingContractorFromBills({ realAttachedBills: 300, externalCosts: 500, legacyPropSuccFeeAmt: 0 }),
    0
  );

  // Standard mode confirmed project target
  assert.deepEqual(
    computeMatchBilledDirectCostsTarget({
      isConfirmed: true,
      isRetainer: false,
      isVariableRetainer: false,
      isJobCostingStyle: false,
      directCosts: 2500,
      realAttachedBills: 1650.5,
    }),
    { targetDirectCosts: 1650.5, realAttachedBills: 1650.5, delta: -849.5 }
  );
  assert.equal(
    computeMatchBilledDirectCostsTarget({
      isConfirmed: true,
      isJobCostingStyle: true,
      directCosts: 2500,
      realAttachedBills: 1650.5,
    }),
    null
  );
  assert.equal(
    computeMatchBilledDirectCostsTarget({
      isConfirmed: false,
      isJobCostingStyle: false,
      directCosts: 2500,
      realAttachedBills: 1650.5,
    }),
    null
  );
  assert.equal(
    computeMatchBilledDirectCostsTarget({
      isConfirmed: true,
      isRetainer: true,
      isJobCostingStyle: false,
      directCosts: 2500,
      realAttachedBills: 1650.5,
    }),
    null
  );
  assert.equal(
    computeMatchBilledDirectCostsTarget({
      isConfirmed: true,
      isJobCostingStyle: false,
      directCosts: 1650.5,
      realAttachedBills: 1650.5,
    }),
    null
  );

  // Job Costing confirmed project target
  assert.deepEqual(
    computeMatchBilledContractorCostsTarget({
      isConfirmed: true,
      isRetainer: false,
      isVariableRetainer: false,
      isJobCostingStyle: true,
      contractorCosts: 2000,
      externalCosts: 350.5,
      legacyPropSuccFeeAmt: 0,
      realAttachedBills: 1650.5,
      isContractorCostsBlank: true,
    }),
    {
      targetContractorCosts: 1300,
      realAttachedBills: 1650.5,
      externalCosts: 350.5,
      legacyPropSuccFeeAmt: 0,
      delta: -700,
    }
  );
  assert.equal(
    computeMatchBilledContractorCostsTarget({
      isConfirmed: true,
      isJobCostingStyle: true,
      contractorCosts: 1300,
      externalCosts: 350.5,
      legacyPropSuccFeeAmt: 0,
      realAttachedBills: 1650.5,
      isContractorCostsBlank: false,
    }),
    null
  );
});

test("Cat119.5: extra_fields persistence preserves _matchContractorToBills across bridge syncs and evaluates Job Costing direct_costs", () => {
  const bridged = mergePreservedGridExtraFields({ _matchContractorToBills: true, _externalLinks: { x: 1 } }, {});
  assert.equal(bridged._matchContractorToBills, true);

  const kept = mergePreservedJobExtraFields_({ _matchContractorToBills: true }, {});
  assert.equal(kept._matchContractorToBills, true);

  const turnedOff = mergePreservedJobExtraFields_({ _matchContractorToBills: true }, {}, { matchContractorToBills: false });
  assert.equal(turnedOff._matchContractorToBills, undefined);

  const clearedByColK = mergePreservedJobExtraFields_({ _matchContractorToBills: true }, {}, { explicitColKWritten: true });
  assert.equal(clearedByColK._matchContractorToBills, undefined);

  const reEnabled = mergePreservedJobExtraFields_({}, {}, { matchContractorToBills: true });
  assert.equal(reEnabled._matchContractorToBills, true);

  // Semantic formula evaluation for Job Costing direct_costs (=K2+Q2+U2) when K is locked to bills minus external costs
  const evalOut = syncAndEvaluatePureJobFormulas_({
    tabName: "Confirmed",
    job: {
      id: "job-jc-1",
      tab_type: "confirmed",
      is_job_costing: true,
      jc_contractor_costs: 1300,
      jc_external_costs: 350.5,
      jc_prop_succ_fee_pct: 0,
      jc_job_revenue: 4000,
      direct_costs: 0,
      raw_scalars: { "10": 1300, "16": 350.5 },
      field_formulas: {
        direct_costs: "=K2+Q2+U2",
      },
      custom_formulas: {},
      semantic_formulas: {},
    },
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: { job_costing_style: "JobCosting", standard_charge_out_rate: 2750, contractor_day_rate: 2000 },
    realParentRow1: 2,
  });
  assert.equal(evalOut.job.jc_contractor_costs, 1300);
  assert.equal(evalOut.job.direct_costs, 1650.5);
});

test("Cat119.6: UI and backend services wire Auto-match attached bills and Match billed across Portal, PMA, Bridge, and Expense Automator", () => {
  const src = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(src.includes("Auto-match attached bills"), "components/portal/PortalJobsView.jsx must render Auto-match attached bills toggle");
  assert.ok(src.includes("Match billed ("), "components/portal/PortalJobsView.jsx must render Match billed button");
  assert.ok(src.includes("Reset to day-rate"), "components/portal/PortalJobsView.jsx must render Reset to day-rate control");

  const pmaJobsSrc = readRel("components/JobsView.jsx");
  const portalJobsSrc = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(pmaJobsSrc.includes("<PortalJobsView") && pmaJobsSrc.includes('surface="pma"'), "JobsView must embed unified PortalJobsView");
  assert.ok(portalJobsSrc.includes("computeMatchBilledDirectCostsTarget"), "PortalJobsView must compute Standard match-billed target");
  assert.ok(portalJobsSrc.includes("computeMatchBilledContractorCostsTarget"), "PortalJobsView must compute Job Costing match-billed target");
  assert.ok(portalJobsSrc.includes("Auto-matching"), "PortalJobsView must show Auto-matching status copy for Job Costing jobs");

  const writeEngSrc = readRel("services/relationalJobWriteEngine.js");
  assert.ok(writeEngSrc.includes("_matchContractorToBills"), "relationalJobWriteEngine must recompute locked contractor costs");

  const portalSvcSrc = readRel("services/relationalPortalJobsService.js");
  assert.ok(portalSvcSrc.includes("_matchContractorToBills"), "relationalPortalJobsService must persist/clear _matchContractorToBills");

  const expAutoSrc = readRel("services/automators/pureExpenseAutomatorService.js");
  assert.ok(expAutoSrc.includes("applyLockedContractorCostsOnRepoJob_"), "pureExpenseAutomatorService must auto-update matched contractor costs");

  const inboundSrc = readRel("services/sheetBridge/sheetBridgeInboundCommitter.js");
  assert.ok(inboundSrc.includes("col0 === 10"), "sheetBridgeInboundCommitter must clear _matchContractorToBills when Col K changes inbound");
});
