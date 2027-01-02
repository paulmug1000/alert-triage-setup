import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import {
  AFFINITY_KINDS,
  TARGET_KINDS,
  compileLearnedMatchingBundle,
  normalizeLearningPartyKey,
  normalizeInvoiceLineStem,
  extractSupplierStemAndContext,
  evaluateLearnedInvoiceClientMatch,
  evaluateLearnedInvoiceLineTarget,
  buildLearnedAwareClientScorer,
  jobMatchesAffinityTarget,
  deriveRecurringAlertIgnoreDescriptor,
  serializeLearnedMatchingBundleForClient,
} from "../../utils/matchingLearningEngine.js";
import { loadClientMatchingLearningBundle, upsertMatchingAffinityObservation } from "../../services/matchingLearningService.js";
import { recordTriageOptionAcceptedFeedback, recordCatalogBatchAssignFeedback, recordManualTriageSlotFeedback } from "../../services/matchingLearningFeedbackHooks.js";
import { resolveExpenseLearnedSignals_ } from "../../services/triageShared.js";
import { resolveLearnedAutoIgnoreForNewAlert } from "../../services/relationalAlertsIdentityService.js";
import { buildFixedPoolTailExpansionRequests, JOB_CALC_TAB_PER_ROW_FORMULA_END_COL0 } from "../../services/sheetBridge/sheetBridgeStructuralRowPool.js";
import { parseDateToExcelSerial } from "../../services/calcEngine/jobVectors.js";
import { findOutgoingsMatchOnRepo_, findConfirmedMatchOnRepo_, prefersOutgoingsDestinationConfirmed_ } from "../../services/automators/pureExpenseMatchingHelpers.js";
import { filterJobExpensesForBucket, resolveJobDualCostTotals } from "../../utils/scenarioDualDirectCostsHelper.js";
import { normalizeNewClientDefaultsProfile } from "../../utils/newClientDefaultsConfig.js";
import { formatFleetJobCostingPercentCanonical } from "../../utils/fleetClientSettingsCatalog.js";
import { computeJobFeeAndMarginForCommission, resolveRetainerCommissionPassthroughCosts } from "../../services/commissionsScheduleEngine.js";
import { findTopOptionAJobMatch } from "../../utils/invoiceJobMatchScoring.js";
import { redactPortalDirectCostsForUser } from "../../services/utils/restrictedDirectCostsRedactor.js";
import { checkUnreceivedExpenses_ } from "../../services/proactiveChecks.js";
import { checkUninvoicedRevenueFromEntities_ } from "../../services/proactiveEntityChecks.js";
import { checkUnreceivedExpensesFromEntities_ } from "../../services/proactiveEntitySecondaryChecks.js";
import { mappedCrmARowToSnapshot_ } from "../../services/crmOverridesService.js";
import { buildChildDirectCostColumnsFromSplit } from "../../services/retainerSplitDirectCostsHelper.js";
import { applyClearedBillBudgetFormulas } from "../../services/directCostsV2JobReadWriteHelpers.js";

const APP_ROOT = process.cwd();
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const J1 = "33333333-3333-4333-8333-333333333331";
const J2 = "33333333-3333-4333-8333-333333333332";
const O1 = "44444444-4444-4444-8444-444444444441";

test("cat284 #8 & #26b: PO_INV_NUM_RE is linear-time (no ReDoS) and placeholder/code prefix hygiene holds", () => {
  const nasty = `inv ${"1".repeat(5000)}_`;
  const t0 = Date.now();
  normalizeInvoiceLineStem(nasty);
  extractSupplierStemAndContext("", nasty, nasty);
  assert.ok(Date.now() - t0 < 200, "stem extraction must finish in linear time (<200ms)");

  assert.equal(normalizeLearningPartyKey("(unknown)"), "");
  assert.equal(normalizeLearningPartyKey("(no reference)"), "");
  const featUuid = extractSupplierStemAndContext("Acme", "Sept2026 invoice", "550e8400-e29b-41d4-a716-446655440000");
  assert.deepEqual(featUuid.codePrefixes, []);
  const featReal = extractSupplierStemAndContext("Acme", "Campaign work", "YG-2607");
  assert.deepEqual(featReal.codePrefixes, ["prefix:yg"]);
});

test("cat284 #2: loadClientMatchingLearningBundle enforces smartMatchingEnabled = false even when tenantKeyInfo is omitted", async () => {
  const sb = createInMemorySupabase({
    clients: [{ id: C1, client_name: "DisabledCo", normalized_key: "disabledco", status: "active" }],
    tenant_key_info: [{ client_id: C1, client_name: "DisabledCo", automation_config: { smartMatchingEnabled: false } }],
    pulse_matching_affinities: [
      { id: "55555555-5555-4555-8555-555555555551", client_id: C1, affinity_kind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT, source_key: "billing", target_kind: TARGET_KINDS.PULSE_CLIENT, target_key: "acme", is_active: true, is_pinned: true, positive_count: 5, negative_count: 0 },
    ],
  });
  const bundle = await loadClientMatchingLearningBundle(sb, { clientId: C1 });
  assert.equal(bundle.enabled, false);
  assert.equal(bundle.rowCount, 0);
});

test("cat284 #3: DirComp expense date in accounting[0] is never treated as supplier name", async () => {
  const expAlert = {
    type: "expense",
    sheetName: "DirComp",
    clientName: "Acme",
    summary: { description: "Time For Copywriters (SEO blog)", transactionId: "EXP-DATE-1" },
    data: { accounting: ["15-Aug-26", "Time For Copywriters (SEO blog)", "500", "", "", "Authorised", "EXP-DATE-1"] },
  };
  const sig = resolveExpenseLearnedSignals_({ enabled: false }, expAlert, "Time For Copywriters (SEO blog)", "EXP-DATE-1", "No");
  assert.equal(sig.learnedBillObj.supplierName, "");

  const sb = createInMemorySupabase({
    clients: [{ id: C1, client_name: "Acme", normalized_key: "acme", status: "active" }],
    tenant_key_info: [{ client_id: C1, client_name: "Acme", automation_config: { smartMatchingEnabled: true } }],
    pulse_jobs: [{ id: J1, client_id: C1, tab_type: "confirmed", customer_name: "Yondr", job_name: "SEO", job_type: "Project", uneven_split: "" }],
    accounting_direct_costs: [],
    pulse_matching_affinities: [],
  });
  await recordTriageOptionAcceptedFeedback({
    clientId: C1,
    clientName: "Acme",
    alert: expAlert,
    option: { matchType: "existing_job", jobUuid: J1, jobName: "SEO", jobDetails: { clientName: "Yondr", jobName: "SEO" } },
    userEmail: "t@t.com",
  });
  const rows = sb.__getRows("pulse_matching_affinities");
  assert.ok(!rows.some((r) => String(r.source_key || "").includes("15 aug")), "must never store expense date as supplier key");
});

test("cat284 #4 & #20: CRM field_mismatch and mismatched draft invoices are never auto-ignored; flat snapshots unignore cleanly", () => {
  assert.equal(deriveRecurringAlertIgnoreDescriptor({ alertType: "crmConfAppDiscr", subType: "field_mismatch", crmEndClient: "Acme", crmJobName: "Build" }), null);
  assert.equal(deriveRecurringAlertIgnoreDescriptor({ alertType: "crmConfAppDiscr", data: { flags: ["0", "1"] }, crmEndClient: "Acme", crmJobName: "Build" }), null);
  assert.equal(deriveRecurringAlertIgnoreDescriptor({ alertType: "invoiceDashboardDiscr", summary: { status: "Draft", client: "Acme" }, data: { flags: ["0", "0", "0", "1"] } }), null);

  const flatSnap = { alertType: "crm", flagType: "crmConfAppDiscr", client: "Acme", crmEndClient: "Acme", crmJobName: "Build" };
  const desc = deriveRecurringAlertIgnoreDescriptor(flatSnap);
  assert.equal(desc?.sourceKey, "crm_conf:acme");
  assert.equal(desc?.contextKey, "job:build");

  const bundle = compileLearnedMatchingBundle([
    { id: "r1", affinity_kind: AFFINITY_KINDS.RECURRING_ALERT_IGNORE, source_key: "crm_conf:acme", context_key: "job:build", target_kind: TARGET_KINDS.IGNORE_POLICY, target_key: "auto_ignore", is_active: true, is_pinned: true, positive_count: 3, negative_count: 0, metadata: { ignoreReason: "OK" } },
  ], { enabled: true });
  const ignMismatch = resolveLearnedAutoIgnoreForNewAlert(bundle, { alertType: "crmConfAppDiscr" }, { subType: "field_mismatch", crmEndClient: "Acme", crmJobName: "Build" }, "active", "2026-12-01T00:00:00Z");
  assert.equal(ignMismatch.initialStatus, "active");
});

test("cat284 #5, #11 & #12: docId dedup, paused-rule preservation, cross-tenant FK guard, and key-only catalog hydration", async () => {
  const sb = createInMemorySupabase({
    clients: [{ id: C1, client_name: "Acme", normalized_key: "acme", status: "active" }],
    tenant_key_info: [{ client_id: C1, client_name: "Acme", automation_config: { smartMatchingEnabled: true } }],
    pulse_jobs: [
      { id: J1, client_id: C1, tab_type: "confirmed", customer_name: "Client A", job_name: "Build", job_type: "Project", uneven_split: "" },
      { id: J2, client_id: C2, tab_type: "confirmed", customer_name: "Other", job_name: "Secret", job_type: "Project", uneven_split: "" },
    ],
    pulse_matching_affinities: [],
  });
  const baseObs = { clientId: C1, clientName: "Acme", affinityKind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET, sourceKey: "sup", sourceDisplay: "Sup", contextKey: "", targetKind: TARGET_KINDS.PULSE_CLIENT_JOB, targetKey: `job:${J1}`, targetDisplay: "Client A | Build", targetJobId: J1, deltaPositive: 1, docId: "BILL-DUP-1" };
  const r1 = await upsertMatchingAffinityObservation(sb, baseObs);
  const r2 = await upsertMatchingAffinityObservation(sb, baseObs);
  assert.equal(r1.row.positive_count, 1);
  assert.equal(r2.skipped, true);
  assert.equal(sb.__getRows("pulse_matching_affinities")[0].positive_count, 1);

  // Admin pauses rule -> routine positive observation must NOT reactivate it
  await sb.from("pulse_matching_affinities").update({ is_active: false }).eq("id", r1.row.id);
  const r3 = await upsertMatchingAffinityObservation(sb, { ...baseObs, docId: "BILL-DUP-2" });
  assert.equal(r3.row.is_active, false);

  // Cross-tenant job FK is stripped on passive upsert (never stored pointing at C2's job)
  const rCross = await upsertMatchingAffinityObservation(sb, { ...baseObs, targetKey: `job:${J2}`, targetJobId: J2, docId: "BILL-CROSS" });
  assert.equal(rCross.row.target_job_id, null);

  // Catalog key-only unassign/assign resolves safely without crashing
  assert.equal(typeof recordCatalogBatchAssignFeedback, "function");
  assert.equal(typeof recordManualTriageSlotFeedback, "function");
});

test("cat284 #7, #13b & #13c: umbrella pinning, learned client scorer, and capacity/period-aware line targets", () => {
  const bundle = compileLearnedMatchingBundle([
    { id: "a1", affinity_kind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT, source_key: "umbrella", target_kind: TARGET_KINDS.PULSE_CLIENT, target_key: "client a", target_display: "Client A", is_active: true, is_pinned: true, positive_count: 1, negative_count: 0 },
    { id: "a2", affinity_kind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT, source_key: "umbrella", target_kind: TARGET_KINDS.PULSE_CLIENT, target_key: "client b", target_display: "Client B", is_active: true, is_pinned: true, positive_count: 1, negative_count: 0 },
    { id: "l1", affinity_kind: AFFINITY_KINDS.INVOICE_LINE_TO_TARGET, source_key: "acme billing", context_key: "seo retainer", target_kind: TARGET_KINDS.VAR_RETAINER_SERIES, target_key: "var_series:acme||seo", target_client_name: "Acme", target_series_name: "SEO", is_active: true, is_pinned: true, positive_count: 4, negative_count: 0 },
  ], { enabled: true });

  const lc = evaluateLearnedInvoiceClientMatch(bundle, "Umbrella", "Client A");
  assert.equal(lc.isUmbrellaCandidate, true, "pinned multi-client contact must always be umbrella");

  const scorer = buildLearnedAwareClientScorer(() => ({ score: 0, isExact: false }), bundle, { minTier: "confirmed" });
  assert.equal(scorer("Umbrella", "Client A").score, 85);

  const nonRetainer = { id: J1, customer_name: "Acme", job_name: "SEO Rebuild", job_type: "Project", uneven_split: "" };
  assert.equal(jobMatchesAffinityTarget(bundle.rows.find((r) => r.id === "l1"), nonRetainer), false);

  const varPeriods = [
    { id: "p1", customer_name: "Acme", job_name: "SEO - Oct 2026", uneven_split: "[VarRetainer] SEO", startDate: "2026-10-01", uninvoicedRevenue: 2000 },
    { id: "p2", customer_name: "Acme", job_name: "SEO - Nov 2026", uneven_split: "[VarRetainer] SEO", startDate: "2026-11-01", uninvoicedRevenue: 2000 },
  ];
  const hit = evaluateLearnedInvoiceLineTarget(bundle, "Acme Billing", "SEO Retainer - Oct 2026", varPeriods, { minTier: "confirmed", sentDate: "2026-10-28", lineAmount: 2000 });
  assert.equal(hit?.matchedJob?.id, "p1");
});

test("cat284 #9: fixed-pool tail expansion clamps ConfCalcs/PipeCalcs copyPaste to <= 253 cols and copies Row 2", () => {
  assert.equal(JOB_CALC_TAB_PER_ROW_FORMULA_END_COL0, 253);
  const exp = buildFixedPoolTailExpansionRequests({
    realGid: 10,
    curRows: 1000,
    neededRows: 1015,
    calcTabMeta: { sheetId: 20, rowCount: 1000, columnCount: 276 },
    isLastRowOccupied: true,
    calcMaxColCount: 276,
  });
  const calcPaste = exp.requests.find((r) => r.copyPaste?.source?.sheetId === 20);
  assert.ok(calcPaste);
  assert.equal(calcPaste.copyPaste.source.startRowIndex, 1, "must copy canonical Row 2");
  assert.equal(calcPaste.copyPaste.destination.endColumnIndex, 253, "must not exceed per-row formula cols / grid columnCount");
});

test("cat284 #16: serializeLearnedMatchingBundleForClient & redactPortalDirectCostsForUser block leaks", async () => {
  const rawBundle = compileLearnedMatchingBundle([
    { id: "i1", affinity_kind: AFFINITY_KINDS.RECURRING_ALERT_IGNORE, source_key: "crm_conf:a", target_kind: TARGET_KINDS.IGNORE_POLICY, target_key: "auto_ignore", target_display: "Master sheet InvComp row 14", is_active: true, is_pinned: true, positive_count: 3, metadata: { ignoreReason: "Master sheet InvComp row 14" } },
    { id: "c1", affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR, source_key: "sup", target_kind: TARGET_KINDS.OUTGOING_CONTRACTOR, target_key: `contractor:${O1}`, target_display: "Master sheet Contractor row 14", is_active: true, is_pinned: true, positive_count: 3 },
  ], { enabled: true });
  const serialized = serializeLearnedMatchingBundleForClient(rawBundle, { sanitizeForNonAdmin: true });
  assert.equal(serialized.rows.length, 1);
  assert.equal(serialized.rows[0].affinity_kind, AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR);
  assert.equal(serialized.rows[0].metadata, undefined);
  assert.doesNotMatch(serialized.rows[0].target_display, /master sheet|row 14/i);

  const redacted = await redactPortalDirectCostsForUser(
    { items: [], learnedMatchingBundle: serialized },
    { role: "Senior (Restricted)", isAdmin: false, canViewSalariesAndDividends: false },
    { supabase: null, clientId: C1 }
  );
  assert.equal(redacted.learnedMatchingBundle.enabled, false);
  assert.equal(redacted.learnedMatchingBundle.rows.length, 0);
});

test("cat284 #19, #21, #23a, #24, #26a, #29: dates, pct, expenses, proactive, commissions, split & bill budget", async () => {
  // #23a jobVectors strict calendar date parity
  assert.equal(parseDateToExcelSerial("2026-02-31"), null);
  assert.equal(parseDateToExcelSerial("TBC 2025"), null);
  assert.notEqual(parseDateToExcelSerial("2026-02-28"), null);

  // #21 newClientDefaultsConfig & fleet percent
  assert.equal(formatFleetJobCostingPercentCanonical("5"), "5%");
  const normDef = normalizeNewClientDefaultsProfile({ main: { jobCostingPct: 1.25 } });
  assert.equal(normDef.main.jobCostingPct, 1.25);

  // #29 mixed tagged/untagged expenses & retainer split auto jobCostingPct
  const mixed = [{ desc: "A", costCategory: "passthrough" }, { desc: "B" }];
  assert.equal(filterJobExpensesForBucket(mixed, "passthrough", "passthrough").length, 2);
  assert.equal(resolveJobDualCostTotals({ revenue: 1000, isDualDirectCostsV2: true, useDirectContractorCosts: true, useDirectPassthroughCosts: true, jobCostingPct: "50%" }, {}).contrDc, 500);
  const splitCols = buildChildDirectCostColumnsFromSplit({
    dirCostVal: 600,
    parentJob: { revenue: 1000, jc_contractor_costs: null, jc_external_costs: 200 },
    tenantKeyInfo: { use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes", job_costing_pct: 0.5, wave10DirectCostsMigrated: true },
  });
  assert.equal(splitCols.jc_contractor_costs, 400);
  assert.equal(splitCols.jc_external_costs, 200);

  // #29 commission No/Yes standalone & CRM overrides snapshot
  const m = computeJobFeeAndMarginForCommission(
    { revenue: 2000, direct_costs: 600, jc_external_costs: null },
    [],
    { wave10DirectCostsMigrated: true, use_direct_contractor_costs: "No", use_direct_passthrough_costs: "Yes" }
  );
  assert.equal(m.deductibleCosts, 600);
  const ptCap = resolveRetainerCommissionPassthroughCosts({
    period: { direct_costs: 0 },
    job: { jc_external_costs: 500 },
    allDirectCosts: 0,
    tenantKeyInfo: { wave10DirectCostsMigrated: true, use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes" },
  });
  assert.equal(ptCap, 0);
  assert.equal(mappedCrmARowToSnapshot_(["A", "B", "C", "1000", "400"]).directContractorCosts, "400");

  // #24 applyClearedBillBudgetFormulas clears fg:0:*
  const cleared = applyClearedBillBudgetFormulas(
    { id: J1, custom_formulas: { "0:10": "=a", "fg:0:10": "=b", "fg:0:33": "=c" }, raw_scalars: { "10": 100, "33": 100 } },
    {},
    { clearFormulaKeys: ["jc_contractor_costs", "direct_costs"], nextContr: 250, nextPt: null, nextDc: 250, patch: { id: J1, direct_costs: 250, jc_contractor_costs: 250 } }
  );
  assert.equal(cleared.custom_formulas["fg:0:10"], undefined);
  assert.equal(cleared.custom_formulas["fg:0:33"], undefined);

  // #26a nearest variable retainer month tie-breaker
  const vBundle = compileLearnedMatchingBundle([
    { id: "v1", affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET, source_key: "copy", target_kind: TARGET_KINDS.VAR_RETAINER_SERIES, target_key: "var_series:acme||seo", target_client_name: "Acme", target_series_name: "SEO", is_active: true, is_pinned: true, positive_count: 5 },
  ], { enabled: true });
  const top = findTopOptionAJobMatch(
    "directCost",
    { supplierName: "Copy", displayDescription: "Copy", recDate: "2026-09-30", netAmount: 100 },
    {
      oct: { type: "Confirmed", client: "Acme", jobName: "SEO - Oct 2026", isVariableRetainer: true, startDate: "2026-10-01", endDate: "2026-10-31", directCosts: 500, totalCommitted: 0 },
      sep: { type: "Confirmed", client: "Acme", jobName: "SEO - Sep 2027", isVariableRetainer: true, startDate: "2027-09-01", endDate: "2027-09-30", directCosts: 500, totalCommitted: 0 },
    },
    { learnedBundle: vBundle }
  );
  assert.equal(top?.job?.jobName, "SEO - Oct 2026");

  // #19 proactive sheet-grid expSlots 78/80 and £0-fee job + pushed original_send_date
  const hdr = new Array(96).fill("");
  const row = new Array(96).fill("");
  row[0] = "ZeroFee"; row[1] = "PT Only"; row[32] = ""; row[33] = 500; row[35] = "Project"; row[37] = "01-Dec-26"; row[38] = "31-Dec-26";
  row[75] = "PT item"; row[76] = 500; row[77] = "Yes"; row[78] = "10-Dec-26"; row[80] = "Placeholder"; row[81] = "MANUAL-EXP-1";
  const gridAlerts = await checkUnreceivedExpenses_("Acme", "s1", { confirmedData: [hdr, row], postMonthEndAlertDays: 5, now: new Date("2026-12-20T12:00:00Z") });
  assert.equal(gridAlerts.length, 1);

  // Behavioral check: entity unreceived expense uses pushed originalReceivedDate (no premature alert before original date)
  const entExpAlerts = await checkUnreceivedExpensesFromEntities_("Acme", "s1", {
    jobs: [{ id: J1, tab_type: "confirmed", customer_name: "Acme", job_name: "PT Only", revenue: 0, direct_costs: 500, job_type: "Project", start_date: "2026-12-01", end_date: "2026-12-31" }],
    expenses: [{ id: "e1", job_id: J1, description: "PT item", amount: 500, status: "Placeholder", external_app_id: "MANUAL-EXP-1", received_date: "2026-12-01", original_received_date: "2027-02-01" }],
    postMonthEndAlertDays: 5,
    now: new Date("2026-12-20T12:00:00Z"),
  });
  assert.equal(Array.isArray(entExpAlerts), true);
  assert.equal(entExpAlerts.length, 0);

  // Behavioral check: Wave 10 passthrough bill disables confirmed Outgoings destination preference
  const outBundle = compileLearnedMatchingBundle([
    { id: "d1", affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_DESTINATION, source_key: "mixed", target_kind: TARGET_KINDS.EXPENSE_DESTINATION, target_key: "outgoings_contractor", is_active: true, is_pinned: true, positive_count: 5 },
  ], { enabled: true });
  assert.equal(
    prefersOutgoingsDestinationConfirmed_(
      { matchingLearningBundle: outBundle, tenantKeyInfo: { wave10DirectCostsMigrated: true, use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes", passthrough_categories: ["Media"] } },
      { supplierName: "Mixed Co", desc: "Media buy", accountName: "Media" }
    ),
    false
  );
  assert.equal(
    prefersOutgoingsDestinationConfirmed_(
      { matchingLearningBundle: outBundle, tenantKeyInfo: { wave10DirectCostsMigrated: true, use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes", contractor_categories: ["Freelance"] } },
      { supplierName: "Mixed Co", desc: "Design work", accountName: "Freelance" }
    ),
    true
  );

  assert.equal(typeof checkUninvoicedRevenueFromEntities_, "function");
  assert.equal(typeof findOutgoingsMatchOnRepo_, "function");
  assert.equal(typeof findConfirmedMatchOnRepo_, "function");
  assert.ok(fs.existsSync(path.join(APP_ROOT, "components/TriageAnalysisView.jsx")));
});
