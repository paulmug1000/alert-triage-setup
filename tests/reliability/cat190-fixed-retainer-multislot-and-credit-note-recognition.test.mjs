import test from "node:test";
import assert from "node:assert/strict";

import {
  computeJobVectors,
  computeCalcsRollups,
  computeJobPeriodRecognitions,
  computeMonthlyClientBreakdown,
} from "../../services/calcEngine/jobVectors.js";
import { DAG_VECTORS_VERSION } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { synthesizeJobCalcsGrid } from "../../services/sheetBridge/sheetBridgeCalcsSynthesizer.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import {
  rewriteConfCalcsRow2Formulas,
  rewriteChildMaskFormula,
} from "../../scripts/migrate-fixed-retainer-multislot-recognition.mjs";

const FY_START = "2026-04-01";
const TENANT_KI = { fy_start_date: FY_START, vat_rate: 0.2 };
const FY_CAL = computeFyCalendar(FY_START);

function makeMonthsForTest(count = 12) {
  return FY_CAL.months.slice(0, count);
}

test("Cat190.1: Part-paid retainer invoice across Slot 1 (£1,000) + Slot 2 (£3,000) recognises £4,000 and keeps Dec anchored", () => {
  assert.ok(DAG_VECTORS_VERSION >= 5, `Expected DAG_VECTORS_VERSION >= 5, got ${DAG_VECTORS_VERSION}`);
  const jobId = "10000000-0000-4000-8000-000000000001";
  const jobs = [{
    id: jobId,
    tab_type: "confirmed",
    customer_name: "Health Nag",
    job_name: "Ecommerce Retainer",
    job_type: "Retainer",
    product_line: "PL1",
    revenue: 4000,
    direct_costs: 0,
    vat_applicable: "No",
    start_date: "1-Oct-26",
    end_date: "31-Dec-26",
  }];
  const periods = [
    { id: "p1", job_id: jobId, period_index: 0, vat_applicable: "No", metadata: { sourceRowOffset: 1 } },
    { id: "p2", job_id: jobId, period_index: 1, vat_applicable: "No", metadata: { sourceRowOffset: 2 } },
    { id: "p3", job_id: jobId, period_index: 2, vat_applicable: "No", metadata: { sourceRowOffset: 3 } },
  ];
  const invoices = [
    { id: "i1", job_id: jobId, retainer_period_id: "p1", row_offset: 1, slot_index: 0, amount: 4000, of_which_recharged: 0, send_date: "1-Oct-26", status: "Paid" },
    { id: "i2", job_id: jobId, retainer_period_id: "p2", row_offset: 2, slot_index: 0, amount: 1000, of_which_recharged: 0, send_date: "1-Nov-26", status: "Part-paid (received)" },
    { id: "i3", job_id: jobId, retainer_period_id: "p2", row_offset: 2, slot_index: 1, amount: 3000, of_which_recharged: 0, send_date: "1-Nov-26", status: "Part-paid (balance)" },
    { id: "i4", job_id: jobId, retainer_period_id: "p3", row_offset: 3, slot_index: 0, amount: 4000, of_which_recharged: 0, send_date: "1-Dec-26", status: "Sent" },
  ];

  const vecs = computeJobVectors({ jobs, invoices, expenses: [], retainerPeriods: periods, tenantKeyInfo: TENANT_KI });
  const c2 = vecs.find((v) => v.isChildRow && v.rowOffset === 2);
  const c3 = vecs.find((v) => v.isChildRow && v.rowOffset === 3);
  assert.equal(c2.slot1InvAmount, 1000, "slot1InvAmount must stay 1000 for backwards compatibility");
  assert.equal(c2.periodInvNetAmount, 4000);
  assert.equal(c2.etRevPm, 4000);
  assert.equal(c2.esMonths, 1);
  assert.equal(c3.etRevPm, 4000);
  assert.ok(c3.eqSerial > c2.eqSerial, "Dec child must stay after Nov child (zero backward shift)");

  const months = makeMonthsForTest(12);
  const octIdx = months.findIndex((m) => m.ym === "2026-10");
  const novIdx = months.findIndex((m) => m.ym === "2026-11");
  const decIdx = months.findIndex((m) => m.ym === "2026-12");

  const rollups = computeCalcsRollups({ confirmedVectors: vecs, pipelineVectors: [], tenantKeyInfo: TENANT_KI, fyCalendar: FY_CAL });
  assert.equal(rollups[octIdx].confirmed_revenue, 4000);
  assert.equal(rollups[novIdx].confirmed_revenue, 4000);
  assert.equal(rollups[decIdx].confirmed_revenue, 4000);

  const recs = computeJobPeriodRecognitions({ confirmedVectors: vecs, pipelineVectors: [], tenantKeyInfo: TENANT_KI, fyCalendar: FY_CAL });
  assert.equal(recs.find((r) => r.period_ym === "2026-11")?.recognised_revenue, 4000);
  assert.equal(recs.find((r) => r.period_ym === "2026-12")?.recognised_revenue, 4000);

  const revTab = computeMonthlyClientBreakdown({ confirmedVectors: vecs, pipelineVectors: [], tenantKeyInfo: TENANT_KI, fyCalendar: FY_CAL });
  assert.equal(revTab[novIdx].confirmedItems.reduce((s, x) => s + x.revenue, 0), 4000);
  assert.equal(revTab[decIdx].confirmedItems.reduce((s, x) => s + x.revenue, 0), 4000);

  // Sheet Bridge ConfCalcs synthesizer parity
  const hdr = new Array(108).fill("");
  hdr[0] = "Client"; hdr[1] = "Job name"; hdr[32] = "Revenue"; hdr[35] = "Project / Retainer"; hdr[37] = "Start date"; hdr[38] = "End date";
  const rParent = new Array(108).fill("");
  rParent[0] = "Health Nag"; rParent[1] = "Ecommerce Retainer"; rParent[32] = 4000; rParent[35] = "Retainer"; rParent[37] = "1-Oct-26"; rParent[38] = "31-Dec-26";
  const rC1 = new Array(108).fill(""); rC1[0] = "Health Nag"; rC1[1] = "Ecommerce Retainer"; rC1[41] = 4000;
  const rC2 = new Array(108).fill(""); rC2[0] = "Health Nag"; rC2[1] = "Ecommerce Retainer"; rC2[41] = 1000; rC2[48] = 3000;
  const rC3 = new Array(108).fill(""); rC3[0] = "Health Nag"; rC3[1] = "Ecommerce Retainer"; rC3[41] = 4000;
  const grid = synthesizeJobCalcsGrid({ sourceValuesGrid: [hdr, rParent, rC1, rC2, rC3], tabName: "ConfCalcs", tenantKeyInfo: TENANT_KI });
  assert.equal(grid[3][149], 4000); // ET on child 2
  assert.equal(grid[3][225], 4000); // HR on child 2
  assert.equal(grid[4][146], c3.eqSerial); // EQ on child 3 stays anchored in Dec
});

test("Cat190.2: Partial credit note in Slot 2 (£1,800 + -£450) nets to £1,350 across 1 month", () => {
  const jobId = "10000000-0000-4000-8000-000000000002";
  const jobs = [{
    id: jobId,
    tab_type: "confirmed",
    customer_name: "Growth Society",
    job_name: "Judge Retainer",
    job_type: "Retainer",
    product_line: "PL1",
    revenue: 1350,
    vat_applicable: "Yes",
    start_date: "1-Apr-26",
    end_date: "30-Apr-26",
  }];
  const periods = [{ id: "pc1", job_id: jobId, period_index: 0, vat_applicable: "Yes", metadata: { sourceRowOffset: 1 } }];
  const invoices = [
    { id: "ic1", job_id: jobId, retainer_period_id: "pc1", row_offset: 1, slot_index: 0, amount: 1800, of_which_recharged: 0, send_date: "1-Apr-26", status: "Paid" },
    { id: "ic2", job_id: jobId, retainer_period_id: "pc1", row_offset: 1, slot_index: 1, amount: -450, of_which_recharged: 0, send_date: "30-Apr-26", status: "Paid" },
  ];

  const vecs = computeJobVectors({ jobs, invoices, expenses: [], retainerPeriods: periods, tenantKeyInfo: TENANT_KI });
  const c1 = vecs.find((v) => v.isChildRow);
  assert.equal(c1.esMonths, 1);
  assert.equal(c1.etRevPm, 1350);
  assert.equal(c1.hasActiveChildInvoice, true);

  const hdr = new Array(108).fill("");
  const rParent = new Array(108).fill("");
  rParent[0] = "Growth Society"; rParent[1] = "Judge Retainer"; rParent[32] = 1350; rParent[35] = "Retainer"; rParent[37] = "1-Apr-26"; rParent[38] = "30-Apr-26";
  const rC1 = new Array(108).fill(""); rC1[0] = "Growth Society"; rC1[1] = "Judge Retainer"; rC1[41] = 1800; rC1[48] = -450;
  const grid = synthesizeJobCalcsGrid({ sourceValuesGrid: [hdr, rParent, rC1], tabName: "ConfCalcs", tenantKeyInfo: TENANT_KI });
  assert.equal(grid[2][148], 1); // ES
  assert.equal(grid[2][149], 1350); // ET
  assert.equal(grid[2][225], 1350); // HR
});

test("Cat190.3: 100%-credited Month 2 (+£1,250 + -£1,250 = £0) recognises £0 in Nov, suppresses fallback, and keeps Dec anchored", () => {
  const jobId = "10000000-0000-4000-8000-000000000003";
  const jobs = [{
    id: jobId,
    tab_type: "confirmed",
    customer_name: "ZeroCred Co",
    job_name: "Monthly",
    job_type: "Retainer",
    product_line: "PL1",
    revenue: 1250,
    vat_applicable: "No",
    start_date: "1-Oct-26",
    end_date: "31-Dec-26",
  }];
  const periods = [
    { id: "pz1", job_id: jobId, period_index: 0, metadata: { sourceRowOffset: 1 } },
    { id: "pz2", job_id: jobId, period_index: 1, metadata: { sourceRowOffset: 2 } },
    { id: "pz3", job_id: jobId, period_index: 2, metadata: { sourceRowOffset: 3 } },
  ];
  const invoices = [
    { id: "iz1", job_id: jobId, retainer_period_id: "pz1", row_offset: 1, slot_index: 0, amount: 1250, send_date: "1-Oct-26", status: "Paid" },
    { id: "iz2", job_id: jobId, retainer_period_id: "pz2", row_offset: 2, slot_index: 0, amount: 1250, send_date: "1-Nov-26", status: "Paid" },
    { id: "iz3", job_id: jobId, retainer_period_id: "pz2", row_offset: 2, slot_index: 1, amount: -1250, send_date: "15-Nov-26", status: "Paid" },
    { id: "iz4", job_id: jobId, retainer_period_id: "pz3", row_offset: 3, slot_index: 0, amount: 1250, send_date: "1-Dec-26", status: "Sent" },
  ];

  const vecs = computeJobVectors({ jobs, invoices, expenses: [], retainerPeriods: periods, tenantKeyInfo: TENANT_KI });
  const c2 = vecs.find((v) => v.isChildRow && v.rowOffset === 2);
  assert.equal(c2.esMonths, 1);
  assert.equal(c2.etRevPm, 0);
  assert.equal(c2.hasActiveChildInvoice, true);

  const months = makeMonthsForTest(12);
  const octIdx = months.findIndex((m) => m.ym === "2026-10");
  const novIdx = months.findIndex((m) => m.ym === "2026-11");
  const decIdx = months.findIndex((m) => m.ym === "2026-12");

  const rollups = computeCalcsRollups({ confirmedVectors: vecs, pipelineVectors: [], tenantKeyInfo: TENANT_KI, fyCalendar: FY_CAL });
  assert.equal(rollups[octIdx].confirmed_revenue, 1250);
  assert.equal(rollups[novIdx].confirmed_revenue, 0, "100%-credited Nov must recognise £0 (parent fallback suppressed)");
  assert.equal(rollups[decIdx].confirmed_revenue, 1250, "Dec must stay anchored in Dec");

  // Sheet Bridge ConfCalcs synthesizer parity
  const hdr = new Array(108).fill("");
  const rParent = new Array(108).fill("");
  rParent[0] = "ZeroCred Co"; rParent[1] = "Monthly"; rParent[32] = 1250; rParent[35] = "Retainer"; rParent[37] = "1-Oct-26"; rParent[38] = "31-Dec-26";
  const rC1 = new Array(108).fill(""); rC1[0] = "ZeroCred Co"; rC1[1] = "Monthly"; rC1[41] = 1250;
  const rC2 = new Array(108).fill(""); rC2[0] = "ZeroCred Co"; rC2[1] = "Monthly"; rC2[41] = 1250; rC2[48] = -1250;
  const rC3 = new Array(108).fill(""); rC3[0] = "ZeroCred Co"; rC3[1] = "Monthly"; rC3[41] = 1250;
  const grid = synthesizeJobCalcsGrid({ sourceValuesGrid: [hdr, rParent, rC1, rC2, rC3], tabName: "ConfCalcs", tenantKeyInfo: TENANT_KI });
  assert.equal(grid[3][148], 1); // ES stays 1
  assert.equal(grid[3][149], 0); // ET is 0
  assert.ok(grid[4][146] > grid[3][146], "Child 3 EQ stays in Dec");
});

test("Cat190.4: Uncapped 1:N (4+ tranches) sums all slots, and useLegacyRetainerSlot1Only preserves v4 baseline", () => {
  const jobId = "10000000-0000-4000-8000-000000000004";
  const jobs = [{
    id: jobId,
    tab_type: "confirmed",
    customer_name: "FourSlot Co",
    job_name: "Monthly",
    job_type: "Retainer",
    product_line: "PL1",
    revenue: 2000,
    start_date: "1-May-26",
    end_date: "31-May-26",
  }];
  const periods = [{ id: "p4", job_id: jobId, period_index: 0, metadata: { sourceRowOffset: 1 } }];
  const invoices = [
    { id: "s0", job_id: jobId, retainer_period_id: "p4", row_offset: 1, slot_index: 0, amount: 500, of_which_recharged: 100 },
    { id: "s1", job_id: jobId, retainer_period_id: "p4", row_offset: 1, slot_index: 1, amount: 600, of_which_recharged: 0 },
    { id: "s2", job_id: jobId, retainer_period_id: "p4", row_offset: 1, slot_index: 2, amount: 700, of_which_recharged: 0 },
    { id: "s3", job_id: jobId, retainer_period_id: "p4", row_offset: 1, slot_index: 3, amount: 500, of_which_recharged: 0 },
    { id: "s4", job_id: jobId, retainer_period_id: "p4", row_offset: 1, slot_index: 4, amount: -200, of_which_recharged: 0 },
  ];

  const vecsV5 = computeJobVectors({ jobs, invoices, expenses: [], retainerPeriods: periods, tenantKeyInfo: TENANT_KI });
  const cV5 = vecsV5.find((v) => v.isChildRow);
  assert.equal(cV5.periodInvNetAmount, 2000);
  assert.equal(cV5.etRevPm, 2000);

  const vecsV4 = computeJobVectors({
    jobs,
    invoices,
    expenses: [],
    retainerPeriods: periods,
    tenantKeyInfo: TENANT_KI,
    useLegacyRetainerSlot1Only: true,
  });
  const cV4 = vecsV4.find((v) => v.isChildRow);
  assert.equal(cV4.periodInvNetAmount, 400);
  assert.equal(cV4.etRevPm, 400);
});

test("Cat190.5: Migration formula rewriter preserves parent tail, is idempotent, and leaves SUMIF(AP) untouched", () => {
  const sampleEq = '=IF(AJ2="", IF((AP2-N(AU2))>0, "old", ""), IF(AL2="", "", "PARENT_EQ_TAIL"))';
  const sampleEs = '=IF(AJ2="", IFERROR(0, 0), IF(OR(EQ2="", ER2=""), 0, "PARENT_ES_TAIL"))';
  const first = rewriteConfCalcsRow2Formulas({ eq2: sampleEq, es2: sampleEs, et2: "=0", hp2: "=0", hr2: "=0" });
  assert.equal(first.changed, true);
  assert.ok(first.eq2.includes('IF(AL2="", "", "PARENT_EQ_TAIL")'));
  assert.ok(first.eq2.includes("ARRAYFORMULA(ROW($A$1:A1))"), "EQ2 must wrap ROW range inside ARRAYFORMULA");
  assert.ok(
    first.eq2.includes('ARRAYFORMULA(($A$1:A1=A2)*($B$1:B1=B2)*($AJ$1:AJ1="")*(ROW($A$1:A1)>p_row))'),
    "EQ2 must wrap m_cond range math inside ARRAYFORMULA"
  );
  assert.ok(first.eq2.includes("SUMPRODUCT(m_cond"), "EQ2 must accumulate prev_span via SUMPRODUCT");
  assert.ok(!first.eq2.includes("HSTACK(ROW("), "EQ2 must not use un-wrapped HSTACK(ROW(...))");
  assert.ok(first.es2.includes('IF(OR(EQ2="", ER2=""), 0, "PARENT_ES_TAIL")'));
  assert.ok(first.hp2.includes("$ES2>0"));
  assert.ok(first.hr2.includes("$ES2>0"));

  const second = rewriteConfCalcsRow2Formulas(first);
  assert.equal(second.changed, false, "Rewrite must be idempotent");

  const maskFormula = '=LET(c_mask, (ConfCalcs!$AJ$2:$AJ$5002="")*(ConfCalcs!$AP$2:$AP$5002>0), SUMIFS(ConfCalcs!$ET$2:$ET$5002, ConfCalcs!$AP$2:$AP$5002, ">0"))';
  const rwMask = rewriteChildMaskFormula(maskFormula);
  assert.equal(rwMask.changed, true);
  assert.ok(rwMask.formula.includes("ConfCalcs!$ES$2:$ES$5002>0"));
  assert.ok(rwMask.formula.includes('ConfCalcs!$ES$2:$ES$5002, ">0"'));
  assert.equal(rewriteChildMaskFormula(rwMask.formula).changed, false);

  const sumifTotal = '=SUMIF(ConfCalcs!$GG$2:$GG$5502, ">="&B2, ConfCalcs!$AP$2:$AP$5502)';
  const rwSumif = rewriteChildMaskFormula(sumifTotal);
  assert.equal(rwSumif.changed, false, "SUMIF invoice-method total must NOT be rewritten");
});
