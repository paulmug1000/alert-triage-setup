import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

const { computeMatchInvoicedRevenueTarget } = await import("../../utils/jobItemsHelpers.js");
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

test("Cat119.3: PMA JobsView, JobDetailModal, and Pulse PortalJobsView wire mobile card parity, Left to invoice only filter, and Match invoiced revenue shortcut", () => {
  const pmaJobsSrc = readRel("components/JobsView.jsx");
  assert.ok(pmaJobsSrc.includes("onlyLeftToInvoice"), "JobsView must implement onlyLeftToInvoice state");
  assert.ok(pmaJobsSrc.includes("Left to invoice only"), "JobsView must render Left to invoice only toggle");
  assert.ok(pmaJobsSrc.includes("computeMatchInvoicedRevenueTarget"), "JobsView must compute match-invoiced target");
  assert.ok(pmaJobsSrc.includes("Match invoiced ("), "JobsView must offer inline Match invoiced revenue button");
  assert.ok(pmaJobsSrc.includes("onMouseDown={(e) => e.preventDefault()}"), "JobsView inline Match invoiced button must prevent blur before click");
  assert.ok(pmaJobsSrc.includes("Left to inv: {formatCurrency(metrics.leftToInvoice)}"), "JobsView mobile and desktop must display Left to inv badge");
  assert.ok(pmaJobsSrc.includes("Left to rec: {formatCurrency(metrics.costsLeftToReceive)}"), "JobsView mobile and desktop must display Left to rec badge");
  assert.ok(pmaJobsSrc.includes("isRetainer ? (formatCurrency(revVal)"), "JobsView mobile cards must display monthly fee for retainers");

  const modalSrc = readRel("components/JobDetailModal.jsx");
  assert.ok(modalSrc.includes("computeMatchInvoicedRevenueTarget"), "JobDetailModal must compute match-invoiced target");
  assert.ok(modalSrc.includes("Match invoiced ("), "JobDetailModal must render Match invoiced revenue button");
  assert.ok(modalSrc.includes("modalLiveLeftToInvoice"), "JobDetailModal must compute live left-to-invoice state");

  const portalJobsSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(portalJobsSrc.includes("onlyLeftToInvoice"), "PortalJobsView must implement onlyLeftToInvoice state");
  assert.ok(portalJobsSrc.includes("leftToInv"), "PortalJobsView must sync leftToInv URL param");
  assert.ok(portalJobsSrc.includes("Left to invoice only ("), "PortalJobsView must render Left to invoice only toggle");
  assert.ok(portalJobsSrc.includes("computeMatchInvoicedRevenueTarget"), "PortalJobsView must compute match-invoiced target");
  assert.ok(portalJobsSrc.includes("Match invoiced ("), "PortalJobsView must render Match invoiced button in edit modal");
  assert.ok(portalJobsSrc.includes("Left to inv: {formatGBP(rowLeftToInv)}"), "PortalJobsView desktop table must display Left to inv badge");
  assert.ok(portalJobsSrc.includes("Left to inv: {formatGBP(mLeftToInv)}"), "PortalJobsView mobile cards must display Left to inv badge");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(portalJobsSrc), "PortalJobsView must not contain decorative emojis");
});
