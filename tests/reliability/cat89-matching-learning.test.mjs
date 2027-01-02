import test from "node:test";
import assert from "node:assert/strict";
import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import {
  AFFINITY_KINDS,
  TARGET_KINDS,
  compileLearnedMatchingBundle,
  computeAffinityTier,
  describeLearnedCandidateBadge,
  evaluateLearnedExpenseDestination,
  evaluateLearnedExpenseJobMatch,
  evaluateLearnedInvoiceClientMatch,
  evaluateLearnedInvoiceLineTarget,
  evaluateLearnedPartyVatDefault,
  evaluateLearnedRecurringIgnore,
  evaluateLearnedSupplierContractorMatch,
  isSmartMatchingEnabled,
  normalizeInvoiceLineStem,
  normalizeLearningPartyKey,
} from "../../utils/matchingLearningEngine.js";
import {
  scoreMonthlyContractorMatch,
  scoreOptionAJobCandidate,
} from "../../utils/invoiceJobMatchScoring.js";
import { buildTriageSplitInvoiceRecommendation_ } from "../../services/invoiceMatchingHelpers.js";
import { maybeRenameJobClientOnRepo_ } from "../../services/automators/pureInvoiceAutomatorService.js";
import {
  findConfirmedMatchOnRepo_,
  findOutgoingsMatchOnRepo_,
  prefersOutgoingsDestinationConfirmed_,
} from "../../services/automators/pureExpenseMatchingHelpers.js";
import { resolveLearnedAutoIgnoreForNewAlert } from "../../services/relationalAlertsIdentityService.js";
import {
  seedClientMatchingAffinitiesFromHistory,
  upsertMatchingAffinityObservation,
} from "../../services/matchingLearningService.js";
import { recordInvoicePlacementFeedback } from "../../services/matchingLearningFeedbackHooks.js";
import { invalidateMatchingLearningSchemaCache } from "../../services/matchingLearningSchemaStatus.js";

const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const JOB_A_ID = "22222222-2222-4222-8222-222222222222";
const JOB_B_ID = "33333333-3333-4333-8333-333333333333";
const CONTRACTOR_ID = "44444444-4444-4444-8444-444444444444";
const SERIES_ID = "55555555-5555-4555-8555-555555555555";
const ACCT_INV_ID = "66666666-6666-4666-8666-666666666666";
const ACCT_DC_ID = "77777777-7777-4777-8777-777777777777";

function makeStrictSb(seed = {}) {
  invalidateMatchingLearningSchemaCache();
  return createInMemorySupabase(seed, { strictSchema: true });
}

test("Cat89.1: Graduated confidence lifecycle, pinning, and negative feedback suppression", () => {
  assert.equal(computeAffinityTier({ positive_count: 1, negative_count: 0, is_pinned: false }, 1).tier, "emerging");
  assert.equal(computeAffinityTier({ positive_count: 2, negative_count: 0, is_pinned: false }, 2).tier, "high");
  assert.equal(computeAffinityTier({ positive_count: 3, negative_count: 0, is_pinned: false }, 3).tier, "confirmed");
  // Any negative feedback prevents unattended Tier C promotion without explicit pin
  assert.equal(computeAffinityTier({ positive_count: 5, negative_count: 1, is_pinned: false }, 6).tier, "high");
  // Explicit pin unlocks confirmed immediately
  assert.equal(computeAffinityTier({ positive_count: 1, negative_count: 0, is_pinned: true }, 1).tier, "confirmed");
  // Too many negatives suppresses suggestion completely
  assert.equal(computeAffinityTier({ positive_count: 1, negative_count: 2, is_pinned: false }, 3).tier, "suppressed");
  // Disabled flag / paused row yields suppressed
  assert.equal(computeAffinityTier({ positive_count: 10, negative_count: 0, is_active: false }, 10).tier, "suppressed");
});

test("Cat89.2: Domain A 1:1 & 1:N umbrella client aliases, no customer_name overwrite, and zero-score regression", () => {
  const bundle = compileLearnedMatchingBundle([
    {
      id: "a1",
      affinity_kind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
      source_key: normalizeLearningPartyKey("Lazy Tan Pty Ltd"),
      source_display: "Lazy Tan Pty Ltd",
      target_kind: TARGET_KINDS.PULSE_CLIENT,
      target_key: normalizeLearningPartyKey("TRIP DRINK LTD"),
      target_display: "TRIP DRINK LTD",
      target_client_name: "TRIP DRINK LTD",
      positive_count: 6,
      negative_count: 0,
      is_pinned: false,
      is_active: true,
    },
    {
      id: "a2",
      affinity_kind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
      source_key: normalizeLearningPartyKey("Lazy Tan Pty Ltd"),
      source_display: "Lazy Tan Pty Ltd",
      target_kind: TARGET_KINDS.PULSE_CLIENT,
      target_key: normalizeLearningPartyKey("Comsource Pty Ltd"),
      target_display: "Comsource Pty Ltd",
      target_client_name: "Comsource Pty Ltd",
      positive_count: 5,
      negative_count: 0,
      is_pinned: false,
      is_active: true,
    },
  ]);

  const trip = evaluateLearnedInvoiceClientMatch(bundle, "Lazy Tan Pty Ltd", "TRIP DRINK LTD");
  assert.equal(trip.matched, true);
  assert.equal(trip.isUmbrellaCandidate, true);

  const unrelated = evaluateLearnedInvoiceClientMatch(bundle, "Lazy Tan Pty Ltd", "Completely Different Ltd");
  assert.equal(unrelated.matched, false);

  // Critical regression: unmatched learned evaluator MUST add +0 points in Option A scoring
  const invItem = { client: "Lazy Tan Pty Ltd", netAmount: 1000, sendDate: "2026-04-01" };
  const unrelatedJob = {
    id: JOB_B_ID,
    type: "Confirmed",
    client: "Unrelated Corp",
    jobName: "Website",
    revenue: 5000,
    invoices: [],
    directExpenses: [],
  };
  const scoreWithBundle = scoreOptionAJobCandidate("invoice", invItem, unrelatedJob, { learnedBundle: bundle });
  const scoreWithoutBundle = scoreOptionAJobCandidate("invoice", invItem, unrelatedJob, { learnedBundle: null });
  assert.equal(scoreWithBundle, scoreWithoutBundle);

  // Matched alias boosts Option A score
  const tripJob = { ...unrelatedJob, id: JOB_A_ID, client: "TRIP DRINK LTD" };
  assert.ok(scoreOptionAJobCandidate("invoice", invItem, tripJob, { learnedBundle: bundle }) >= 40);

  // Badge helper returns sentence-case pill only when matched
  assert.match(describeLearnedCandidateBadge("invoice", invItem, tripJob, bundle), /Known billing contact/);
  assert.equal(describeLearnedCandidateBadge("invoice", invItem, unrelatedJob, bundle), "");

  // Automator MUST never overwrite pulse_jobs.customer_name on a learned alias
  const repo = { matchingLearningBundle: bundle };
  const job = { customer_name: "TRIP DRINK LTD" };
  assert.equal(maybeRenameJobClientOnRepo_(repo, job, "Lazy Tan Pty Ltd", new Map()), false);
  assert.equal(job.customer_name, "TRIP DRINK LTD");
});

test("Cat89.3: Domains B & C supplier routing, contractor UUID-first, phrase rules, and £5 guardrail", () => {
  const bundle = compileLearnedMatchingBundle([
    {
      id: "b1",
      affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR,
      source_key: normalizeLearningPartyKey("Hayley Goodlich"),
      source_display: "Hayley Goodlich",
      target_kind: TARGET_KINDS.OUTGOING_CONTRACTOR,
      target_key: `contractor:${CONTRACTOR_ID}`,
      target_display: "Hayley Goodrich",
      target_outgoing_item_id: CONTRACTOR_ID,
      positive_count: 5,
      negative_count: 0,
      is_active: true,
    },
    {
      id: "c1",
      affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_DESTINATION,
      source_key: normalizeLearningPartyKey("Hayley Goodlich"),
      source_display: "Hayley Goodlich",
      target_kind: TARGET_KINDS.EXPENSE_DESTINATION,
      target_key: "outgoings_contractor",
      target_display: "Outgoings contractors",
      positive_count: 5,
      negative_count: 0,
      is_active: true,
    },
    {
      id: "c2",
      affinity_kind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
      source_key: normalizeLearningPartyKey("Lucidity"),
      source_display: "Lucidity",
      context_key: "phrase:yondr",
      context_display: "yondr",
      target_kind: TARGET_KINDS.PULSE_CLIENT_JOB,
      target_key: `job:${JOB_A_ID}`,
      target_display: "Yondr | Editorial",
      target_job_id: JOB_A_ID,
      target_client_name: "Yondr",
      positive_count: 4,
      negative_count: 0,
      is_active: true,
    },
  ]);

  assert.equal(prefersOutgoingsDestinationConfirmed_({ matchingLearningBundle: bundle }, { supplier: "Hayley Goodlich", desc: "Hayley Goodlich" }), true);
  assert.equal(evaluateLearnedExpenseDestination(bundle, { supplier: "Unknown" }).preferredDestination, null);
  assert.equal(evaluateLearnedSupplierContractorMatch(bundle, { supplierName: "Hayley Goodlich" }, { outgoingItemUuid: CONTRACTOR_ID, name: "Hayley Goodrich" }).matched, true);
  assert.equal(evaluateLearnedSupplierContractorMatch(bundle, { supplierName: "Hayley Goodlich" }, { outgoingItemUuid: "99999999-9999-4999-8999-999999999999", name: "Someone Else" }).matched, false);

  // Unmatched contractor score stays 0
  assert.equal(scoreMonthlyContractorMatch("Someone Else", "Hayley Goodlich", "", { learnedBundle: bundle, outgoingItemUuid: "99999999-9999-4999-8999-999999999999" }), 0);
  assert.ok(scoreMonthlyContractorMatch("Hayley Goodrich", "Hayley Goodlich", "", { learnedBundle: bundle, outgoingItemUuid: CONTRACTOR_ID }) >= 90);

  // Phrase match routes to Confirmed job ONLY when within £5 guardrail
  const deps = {
    parseDateAnyLocal_: (v) => (v ? new Date(v) : null),
    parseMoneyLocal_: (v) => Number(v) || 0,
    getContractorItems_: () => [{ id: CONTRACTOR_ID, name: "Hayley Goodrich", invoice_timing: "Curr" }],
    getOutgoingsMonthHeaders_: () => new Map([[6, new Date(2026, 3, 1)]]),
    isFuzzyMatch_: (hay, ndl) => String(hay || "").toLowerCase().includes(String(ndl || "").toLowerCase()),
    isPlaceholderExpenseId_: (id) => !id || /^PLACE-EXP/i.test(id),
    getExpRecDateNote_: () => "",
    extractJobExpenseOriginalReceivedDate: () => "",
    checkDateTolerance_: (a, b) => Math.abs(a.getTime() - b.getTime()) <= 45 * 86400000,
    checkExpenseStaleNoteDateGrace_: () => false,
    readOutgoingNote_: () => "",
    readOutgoingAmount_: () => 1000,
  };
  const expRepo = {
    matchingLearningBundle: bundle,
    confirmedJobs: [{ id: JOB_A_ID, customer_name: "Yondr", job_name: "Editorial", start_date: "2026-04-01", end_date: "2026-04-30" }],
    getExpensesForJob: () => [{ id: "e1", amount: 500, external_app_id: "PLACE-EXP-1", description: "", received_date: "2026-04-10" }],
  };
  assert.ok(findConfirmedMatchOnRepo_(expRepo, { id: "x1", amt: 503, date: "2026-04-10", supplier: "Lucidity", desc: "Lucidity (Yondr)" }, 1, deps));
  // Outside £5 tolerance -> blocked even with confirmed learned rule!
  assert.equal(findConfirmedMatchOnRepo_(expRepo, { id: "x2", amt: 550, date: "2026-04-10", supplier: "Lucidity", desc: "Lucidity (Yondr)" }, 1, deps), null);
  // Outgoings UUID-first alias match
  const outHit = findOutgoingsMatchOnRepo_(expRepo, { id: "x3", amt: 1000, date: "2026-04-15", supplier: "Hayley Goodlich", desc: "Hayley Goodlich freelance" }, 1, "Look for slot", deps);
  assert.equal(outHit?.item?.id, CONTRACTOR_ID);
});

test("Cat89.4: Domains D1 line-stem split, D2 VAT default, and D3 sweep auto-ignore", () => {
  const stem = normalizeInvoiceLineStem("SEO Support - April 2026");
  assert.ok(stem.length >= 3);

  const bundle = compileLearnedMatchingBundle([
    {
      id: "d1a",
      affinity_kind: AFFINITY_KINDS.INVOICE_LINE_TO_TARGET,
      source_key: normalizeLearningPartyKey("Umbrella Co"),
      source_display: "Umbrella Co",
      context_key: stem,
      context_display: stem,
      target_kind: TARGET_KINDS.PULSE_CLIENT_JOB,
      target_key: `job:${JOB_A_ID}`,
      target_display: "Alpha | SEO",
      target_job_id: JOB_A_ID,
      positive_count: 3,
      negative_count: 0,
      is_active: true,
    },
    {
      id: "d1b",
      affinity_kind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
      source_key: normalizeLearningPartyKey("Umbrella Co"),
      source_display: "Umbrella Co",
      target_kind: TARGET_KINDS.PULSE_CLIENT,
      target_key: normalizeLearningPartyKey("Alpha"),
      target_display: "Alpha",
      target_client_name: "Alpha",
      positive_count: 3,
      negative_count: 0,
      is_active: true,
    },
    {
      id: "d2",
      affinity_kind: AFFINITY_KINDS.PARTY_VAT_DEFAULT,
      source_key: `exp_supplier:${normalizeLearningPartyKey("NoVat Contractor")}`,
      source_display: "NoVat Contractor",
      target_kind: TARGET_KINDS.VAT_APPLICABLE,
      target_key: "no",
      target_display: "No",
      positive_count: 4,
      negative_count: 0,
      is_active: true,
    },
    {
      id: "d3",
      affinity_kind: AFFINITY_KINDS.RECURRING_ALERT_IGNORE,
      source_key: `crm_pipe:${normalizeLearningPartyKey("Internal Admin")}`,
      source_display: "Internal Admin",
      context_key: "",
      target_kind: TARGET_KINDS.IGNORE_POLICY,
      target_key: "auto_ignore",
      target_display: "Not tracked in Pulse",
      positive_count: 1,
      negative_count: 0,
      is_pinned: true,
      is_active: true,
      metadata: { ignoreReason: "Not tracked in Pulse" },
    },
  ]);

  const candJobs = [
    {
      parentRowNum: 2,
      jobUuid: JOB_A_ID,
      client: "Alpha",
      jobName: "SEO",
      projectCode: "",
      revenueNum: 1000,
      uninvoicedRevenue: 1000,
      nonRealSlots: [{ sheetRow: 2, slotNum: 1, amt: 500, isManualPlaceholder: false }],
    },
    {
      parentRowNum: 5,
      jobUuid: JOB_B_ID,
      client: "Umbrella Co",
      jobName: "PR Campaign",
      projectCode: "PR99",
      revenueNum: 1000,
      uninvoicedRevenue: 1000,
      nonRealSlots: [{ sheetRow: 5, slotNum: 1, amt: 500, isManualPlaceholder: false }],
    },
  ];
  assert.ok(evaluateLearnedInvoiceLineTarget(bundle, "Umbrella Co", "SEO Support - May 2026", candJobs, { minTier: "confirmed" }));
  const split = buildTriageSplitInvoiceRecommendation_({
    invoiceRef: "INV-100",
    invoiceClient: "Umbrella Co",
    invoiceAmount: 1000,
    lineItems: [
      { description: "SEO Support - May 2026", amount: 500, lineId: "l1" },
      { description: "PR99 retainer", amount: 500, lineId: "l2" },
    ],
    candidateJobs: candJobs,
    scoreClientMatchFn: (a, b) => ({ score: String(a).toLowerCase() === String(b).toLowerCase() ? 100 : 0 }),
    learnedBundle: bundle,
    learnedLineMinTier: "confirmed",
  });
  assert.ok(split);
  assert.equal(split.isFullSplit, true);
  assert.equal(split.splitAllocations.find((a) => a.jobUuid === JOB_A_ID)?.updateClientName, false);

  assert.equal(evaluateLearnedPartyVatDefault(bundle, "exp_supplier", "NoVat Contractor").vatApplicable, "No");
  assert.equal(evaluateLearnedPartyVatDefault(bundle, "exp_supplier", "Unknown").vatApplicable, null);

  const ignRes = evaluateLearnedRecurringIgnore(bundle, {
    alertType: "crmPipeAppDiscr",
    data: { sheetData: ["Internal Admin", "Annual Retainer"] },
  });
  assert.equal(ignRes.shouldAutoIgnore, true);
  const autoMeta = resolveLearnedAutoIgnoreForNewAlert(
    bundle,
    { alertType: "crmPipeAppDiscr" },
    { data: { sheetData: ["Internal Admin", "Annual Retainer"] } },
    "active",
    "2026-04-01T00:00:00.000Z"
  );
  assert.equal(autoMeta.initialStatus, "ignored");
  assert.match(autoMeta.ignoreReason, /^\[Auto-ignored by learned rule\]/);
});

test("Cat89.5: Per-client smartMatchingEnabled toggle disables consumption and passive recording", async () => {
  assert.equal(isSmartMatchingEnabled(null), true);
  assert.equal(isSmartMatchingEnabled({ automation_config: {} }), true);
  assert.equal(isSmartMatchingEnabled({ automation_config: { smartMatchingEnabled: false } }), false);

  const sb = makeStrictSb({
    clients: [{ id: CLIENT_ID, client_name: "Acme", normalized_key: "acme", status: "active", metadata: {} }],
    tenant_key_info: [{ client_id: CLIENT_ID, client_name: "Acme", normalized_key: "acme", automation_config: { smartMatchingEnabled: false } }],
    pulse_matching_affinities: [],
  });
  await recordInvoicePlacementFeedback({
    supabase: sb,
    clientId: CLIENT_ID,
    clientName: "Acme",
    invoice: { client: "Billing Agent Ltd", lineItems: [] },
    targetJob: { id: JOB_A_ID, client: "Actual Client Ltd", jobName: "Build" },
    userEmail: "user@test.com",
  });
  const rows = await sb.from("pulse_matching_affinities").select("*").eq("client_id", CLIENT_ID);
  assert.equal((rows.data || []).length, 0);
});

test("Cat89.6: Historical backfill miner runs dry-run cleanly, applies idempotently, and respects explicit pins", async () => {
  const sb = makeStrictSb({
    clients: [{ id: CLIENT_ID, client_name: "Acme", normalized_key: "acme", status: "active", metadata: {} }],
    pulse_jobs: [{ id: JOB_A_ID, client_id: CLIENT_ID, client_name: "Acme", tab_type: "confirmed", customer_name: "TRIP DRINK LTD", job_name: "Brand", retainer_series_id: SERIES_ID }],
    pulse_job_invoices: [{ id: "88888888-8888-4888-8888-888888888881", client_id: CLIENT_ID, job_id: JOB_A_ID, accounting_invoice_id: ACCT_INV_ID, invoice_ref: "INV-1", amount: 1000, is_placeholder: false, accounting_line_ids: [] }],
    accounting_invoices: [{ id: ACCT_INV_ID, client_id: CLIENT_ID, invoice_number: "INV-1", contact_name: "Lazy Tan Pty Ltd", sub_total: 1000, tax_total: 200, currency_code: "GBP", currency_rate: 1, status: "PAID", record_kind: "invoice", line_items: [] }],
    pulse_outgoing_items: [{ id: CONTRACTOR_ID, client_id: CLIENT_ID, section: "contractor", name: "Hayley Goodrich", vat_applicable: "No" }],
    pulse_contractor_entries: [{ id: "88888888-8888-4888-8888-888888888882", client_id: CLIENT_ID, outgoing_item_id: CONTRACTOR_ID, accounting_direct_cost_id: ACCT_DC_ID, external_app_id: "BILL-1", amount: 500, description: "Hayley Goodlich" }],
    pulse_job_expenses: [],
    accounting_direct_costs: [{ id: ACCT_DC_ID, client_id: CLIENT_ID, external_id: "BILL-1", supplier_name: "Hayley Goodlich", description: "Hayley Goodlich", reference: "R1", account_name: "Contractors", net_amount: 500, vat_amount: 0, currency_code: "GBP", currency_rate: 1 }],
    pulse_alerts: [],
    pulse_matching_affinities: [],
  });

  // Dry run performs zero writes
  const dry = await seedClientMatchingAffinitiesFromHistory(sb, { clientId: CLIENT_ID, clientName: "Acme", dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.candidates.length >= 2);
  const afterDry = await sb.from("pulse_matching_affinities").select("*").eq("client_id", CLIENT_ID);
  assert.equal((afterDry.data || []).length, 0);

  // Pin an existing rule first, then apply backfill -> pinned rule preserved
  await upsertMatchingAffinityObservation(sb, {
    clientId: CLIENT_ID,
    clientName: "Acme",
    affinityKind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
    sourceKey: normalizeLearningPartyKey("Lazy Tan Pty Ltd"),
    sourceDisplay: "Lazy Tan Pty Ltd",
    contextKey: "",
    targetKind: TARGET_KINDS.PULSE_CLIENT,
    targetKey: normalizeLearningPartyKey("TRIP DRINK LTD"),
    targetDisplay: "TRIP DRINK LTD",
    targetClientName: "TRIP DRINK LTD",
    pinExplicit: true,
    origin: "explicit_rule",
  });
  const applied = await seedClientMatchingAffinitiesFromHistory(sb, { clientId: CLIENT_ID, clientName: "Acme", dryRun: false });
  assert.equal(applied.applied, true);
  assert.ok(applied.skippedExisting >= 1);
  assert.ok(applied.upsertedCount >= 1);
  const rows = await sb.from("pulse_matching_affinities").select("*").eq("client_id", CLIENT_ID);
  const pinnedRow = (rows.data || []).find((r) => r.affinity_kind === AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT);
  assert.equal(pinnedRow?.is_pinned, true);
  assert.equal(pinnedRow?.origin, "explicit_rule");
});

test("Cat89.7: /api/pma/matching-learning enforces Admin/ClientManager-only access and Rule 13 source contract", async () => {
  const fs = await import("node:fs");
  const routeSrc = fs.readFileSync(new URL("../../pages/api/pma/matching-learning.js", import.meta.url), "utf8");
  assert.match(routeSrc, /resolveLiveSessionUser\(req,\s*res\)/);
  assert.match(routeSrc, /assertTrustedOrigin\(req,\s*res\)/);
  assert.match(routeSrc, /isReadOnlySession\(sessionUser\)/);
  assert.match(routeSrc, /checkRateLimit\(/);
  assert.match(routeSrc, /resolveAuthorizedApiTenant\(/);
  assert.match(routeSrc, /sanitizeSpreadsheetTerms\(/);
  assert.match(routeSrc, /canManageLearnedMappings_\(sessionUser\)/);
  assert.match(routeSrc, /isPulseOnlyUser\(u\)/);
  assert.match(routeSrc, /listClientMatchingAffinities\(supabase,\s*clientId\)/);

  const drawerSrc = fs.readFileSync(new URL("../../components/matching/LearnedMappingsDrawer.jsx", import.meta.url), "utf8");
  assert.match(drawerSrc, /useModalEscape/);
  assert.match(drawerSrc, /useMobileVisualViewport/);
  assert.match(drawerSrc, /safe-area-inset-top|getSafeAreaOverlayPadding/);
  assert.doesNotMatch(drawerSrc, /\binset:\s*0\b/);
  assert.doesNotMatch(drawerSrc, /Google Sheets|IMPORTRANGE|KeyInfo|InvComp|DirComp/i);
});

test("Cat89.8: Manual slot/outgoings feedback pins on rememberMapping and UI pop-ups wire checkboxes", async () => {
  const { recordManualTriageSlotFeedback } = await import("../../services/matchingLearningFeedbackHooks.js");
  const sb = makeStrictSb({
    clients: [{ id: CLIENT_ID, client_name: "Acme", normalized_key: "acme", status: "active", metadata: {} }],
    tenant_key_info: [{ client_id: CLIENT_ID, client_name: "Acme", normalized_key: "acme", automation_config: { smartMatchingEnabled: true } }],
    pulse_jobs: [{ id: JOB_A_ID, client_id: CLIENT_ID, tab_type: "confirmed", customer_name: "Yondr", job_name: "Editorial", job_type: "Project", uneven_split: "" }],
    pulse_outgoing_items: [{ id: CONTRACTOR_ID, client_id: CLIENT_ID, section: "contractor", name: "Hayley Goodrich" }],
    accounting_direct_costs: [
      { id: "99999999-9999-4999-8999-999999999901", client_id: CLIENT_ID, external_id: "EXP-900", supplier_name: "Time For Copywriters", description: "Time For Copywriters", reference: "EXP-900" },
      { id: "99999999-9999-4999-8999-999999999902", client_id: CLIENT_ID, external_id: "BILL-900", supplier_name: "Hayley Goodlich", description: "Nov work", reference: "BILL-900" },
    ],
    pulse_matching_affinities: [],
  });
  const fs = await import("node:fs");
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");

  // Verify source contracts for inline fast-track checkboxes across all pop-ups/cards
  for (const [label, relPath] of [
    ["PlaceInvoiceModal", "../../components/PlaceInvoiceModal.jsx"],
    ["MultiLineInvoiceSplitCard", "../../components/alerts/MultiLineInvoiceSplitCard.jsx"],
    ["UnassignedItemsModal", "../../components/inbox/UnassignedItemsModal.jsx"],
    ["ContractorsRoleExtensions", "../../components/outgoings/ContractorsRoleExtensions.jsx"],
    ["OptionAJobAssignModal", "../../components/inbox/OptionAJobAssignModal.jsx"],
    ["TriageAnalysisView", "../../components/TriageAnalysisView.jsx"],
    ["pages/api/triage.js", "../../pages/api/triage.js"],
  ]) {
    assert.match(read(relPath), /rememberMapping/, `${label} must wire rememberMapping`);
  }
  assert.match(read("../../components/PlaceInvoiceModal.jsx"), /Remember this mapping for future matches/);
  assert.match(read("../../components/alerts/MultiLineInvoiceSplitCard.jsx"), /Remember this mapping for future matches/);
  assert.match(read("../../components/inbox/UnassignedItemsModal.jsx"), /Remember this mapping/);
  assert.match(read("../../components/TriageAnalysisView.jsx"), /initialRememberMapping=\{rememberMapping\}/);

  await recordManualTriageSlotFeedback({
    supabase: sb,
    action: "update_invoice_slot",
    body: {
      clientId: CLIENT_ID,
      clientName: "Acme",
      invoiceClient: "Billing Agent Ltd",
      jobUuid: JOB_A_ID,
      jobClient: "Actual Client Ltd",
      jobName: "Build",
      rememberMapping: true,
      invoice: { invoiceNo: "INV-900" },
    },
    userEmail: "user@test.com",
  });
  await recordManualTriageSlotFeedback({
    supabase: sb,
    action: "update_expense_slot",
    body: {
      clientId: CLIENT_ID,
      clientName: "Acme",
      supplierName: "Time For Copywriters",
      jobUuid: JOB_A_ID,
      jobClient: "Yondr",
      jobName: "Editorial",
      rememberMapping: true,
      expense: { description: "Time For Copywriters", transactionId: "EXP-900" },
    },
    userEmail: "user@test.com",
  });
  await recordManualTriageSlotFeedback({
    supabase: sb,
    action: "update_outgoing_note",
    body: {
      clientId: CLIENT_ID,
      clientName: "Acme",
      contractorName: "Hayley Goodrich",
      outgoingItemUuid: CONTRACTOR_ID,
      rememberMapping: true,
      blocks: [{ appId: "BILL-900", description: "Nov work" }],
      addedBlocks: [{ appId: "BILL-900", description: "Nov work" }],
    },
    userEmail: "user@test.com",
  });
  const pinnedRes = await sb.from("pulse_matching_affinities").select("*").eq("client_id", CLIENT_ID);
  const pinnedRows = pinnedRes.data || [];
  assert.ok(pinnedRows.some((r) => r.affinity_kind === AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT && r.is_pinned === true));
  assert.ok(pinnedRows.some((r) => r.affinity_kind === AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET && r.is_pinned === true));
  assert.ok(pinnedRows.some((r) => r.affinity_kind === AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR && r.is_pinned === true));
});
