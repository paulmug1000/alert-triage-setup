import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import { buildSaveClientSettingsPatch_ } from "../../services/fleetClientSettingsService.js";
import { deriveWave10NbDualDirectCostsPcts, normalizeNewClientDefaultsProfile } from "../../utils/newClientDefaultsConfig.js";
import { normalizeFleetSettingValue } from "../../utils/fleetClientSettingsCatalog.js";
import { parseDateToExcelSerial } from "../../services/calcEngine/jobVectors.js";
import {
  AFFINITY_KINDS,
  TARGET_KINDS,
  compileLearnedMatchingBundle,
  normalizeLearningPartyKey,
  normalizeSupplierContextRuleKey,
  extractSupplierStemAndContext,
  evaluateLearnedExpenseJobMatch,
} from "../../utils/matchingLearningEngine.js";
import { saveExplicitMatchingAffinityRule } from "../../services/matchingLearningService.js";
import { normalizeClientMatchText } from "../../utils/invoiceJobMatchScoring.js";
import { findConfirmedMatchOnRepo_, findOutgoingsMatchOnRepo_ } from "../../services/automators/pureExpenseMatchingHelpers.js";
import { resolveCrmTabFieldLocks, isCrmJobFieldLocked } from "../../utils/crmSyncPermissions.js";
import { resolveRetainerCommissionPassthroughCosts } from "../../services/commissionsScheduleEngine.js";
import { isUnassignedLabel } from "../../services/performanceExpansionHelper.js";
import { normalizeJobClientFieldsForSave, NO_CLIENT_NAME_LABEL } from "../../utils/noClientNameHelpers.js";
import { buildJobNoteLabel, buildJobNoteKey } from "../../utils/pulseNotesKeys.js";
import { PulseMath } from "../../services/deepDiveHelper.js";
import { lookupCustomerPaymentStatPure } from "../../utils/invoicePaymentDateEngine.js";

const APP_ROOT = process.cwd();
const C1 = "11111111-1111-4111-8111-111111111111";
const J1 = "33333333-3333-4333-8333-333333333331";
const J2 = "33333333-3333-4333-8333-333333333332";
const S1 = "55555555-5555-4555-8555-555555555551";

test("cat288 #1 & #5: Fleet Matrix partial saves preserve Income/Pass-through mode and monthsForOthers", () => {
  const tki = {
    revenue_or_income_mode: "Income",
    direct_costs_mode: "Pass-through",
    automation_config: {
      invoices: { monthsToCompare: "6", monthsForOthers: "12" },
      expenses: { monthsToCompare: "6", monthsForOthers: "18" },
    },
  };
  const patch = buildSaveClientSettingsPatch_(
    {
      "customisation.profitSharePercent": "10%",
      "automation.invoices.monthsToCompare": "3",
      "automation.expenses.monthsToCompare": "4",
    },
    tki,
    {}
  );
  assert.equal(patch._partialPatch, true);
  assert.equal(patch.customisation.revenueFocus, "Income");
  assert.equal(patch.customisation.directCostsMode, "Pass-through");
  assert.equal(patch.automation.invoices.monthsForOthers, "12");
  assert.equal(patch.automation.expenses.monthsForOthers, "18");
});

test("cat288 #4 & #24: Wave 10 NB-to-Find dual pcts derivation and frequency allowlist", () => {
  const incSplit = deriveWave10NbDualDirectCostsPcts({
    directCostsPct: "25%",
    useDirectContractorCosts: true,
    useDirectPassthroughCosts: true,
    revenueOrIncomeMode: "Income",
  });
  assert.equal(incSplit.directContractorCostsPct, "0%");
  assert.equal(incSplit.directPassthroughCostsPct, "25%");

  const ptOnly = deriveWave10NbDualDirectCostsPcts({
    directCostsPct: "20%",
    useDirectContractorCosts: false,
    useDirectPassthroughCosts: true,
    revenueOrIncomeMode: "Revenue",
  });
  assert.equal(ptOnly.directContractorCostsPct, "0%");
  assert.equal(ptOnly.directPassthroughCostsPct, "20%");

  const norm = normalizeNewClientDefaultsProfile({
    main: { useDirectContractorCosts: "Yes", useDirectPassthroughCosts: "No", revenueOrIncomeMode: "Revenue" },
    nbToFind: { directCostsPct: "30%", directContractorCostsPct: "0%", directPassthroughCostsPct: "0%" },
  });
  assert.equal(norm.nbToFind.directContractorCostsPct, "30%");
  assert.equal(norm.nbToFind.directPassthroughCostsPct, "0%");

  assert.notEqual(
    normalizeFleetSettingValue({ id: "automation.frequencies.invoices", kind: "select", options: ["Daily", "Weekly", ""] }, "BOGUS_FREQ", "Daily", { allowLegacyRead: false }),
    "BOGUS_FREQ"
  );
  assert.equal(
    normalizeFleetSettingValue({ id: "automation.frequencies.invoices", kind: "select", options: ["Daily", "Weekly", ""] }, "Every 2 hours", "Daily", { allowLegacyRead: true }),
    "Every 2 hours"
  );
});

test("cat288 #2: parseDateToExcelSerial handles YYYY-MM, timestamped DMY, JS Date.toString(), weekday US dates, Xero /Date/, and 2050-12-31", () => {
  const expectedApr26 = parseDateToExcelSerial("2026-04-01");
  assert.equal(parseDateToExcelSerial("2026-04"), expectedApr26);
  assert.equal(parseDateToExcelSerial("2026/04"), expectedApr26);
  assert.equal(parseDateToExcelSerial("04/2026"), expectedApr26);
  const expectedMay15 = parseDateToExcelSerial("2026-05-15");
  assert.equal(parseDateToExcelSerial("15/05/2026 14:30:00"), expectedMay15);
  assert.equal(parseDateToExcelSerial("Fri, May 15, 2026"), expectedMay15);
  assert.equal(parseDateToExcelSerial("Fri May 15 2026 00:00:00 GMT+0000 (Coordinated Universal Time)"), expectedMay15);
  assert.equal(parseDateToExcelSerial("/Date(1711929600000+0000)/"), parseDateToExcelSerial("2024-04-01"));
  assert.equal(parseDateToExcelSerial("2050-12-31"), 55153);
  assert.equal(parseDateToExcelSerial("No end date"), null);
  assert.equal(parseDateToExcelSerial("TBC 2025"), null);
  assert.equal(parseDateToExcelSerial("Q2 2025"), null);
  assert.equal(parseDateToExcelSerial("2026-02-31"), null);
});

test("cat288 #3, #17 & #18: expense learned affinity metadata, Variable/Fixed Retainer month proximity, and multi-FY outgoings visibility", () => {
  const bundle = compileLearnedMatchingBundle([
    {
      id: "e1",
      affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET,
      source_key: "studio x",
      target_kind: TARGET_KINDS.PULSE_CLIENT_JOB,
      target_key: `job:${J1}`,
      target_job_id: J1,
      is_active: true,
      is_pinned: true,
      positive_count: 5,
    },
    {
      id: "e2",
      affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET,
      source_key: "copywriter",
      target_kind: TARGET_KINDS.VAR_RETAINER_SERIES,
      target_key: "var_series:acme||seo",
      target_client_name: "Acme",
      target_series_name: "SEO",
      is_active: true,
      is_pinned: true,
      positive_count: 5,
    },
  ], { enabled: true });

  const jobMatch = evaluateLearnedExpenseJobMatch(bundle, { supplierName: "Studio X", description: "Creative work" }, { id: J1, customer_name: "Acme", job_name: "Q1 Project" });
  assert.equal(jobMatch.matched, true);
  assert.equal(jobMatch.targetKind, TARGET_KINDS.PULSE_CLIENT_JOB);
  assert.equal(jobMatch.affinity?.id, "e1");

  const makeDeps = () => ({
    parseDateAnyLocal_: (v) => {
      if (!v) return null;
      const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
      return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
    },
    parseMoneyLocal_: (v) => Number(v) || 0,
    isFuzzyMatch_: (hay, needle) => String(hay || "").toLowerCase().includes(String(needle || "").toLowerCase()),
    getContractorItems_: (r) => (r.outgoingItems || []).filter((x) => x.section === "contractor"),
    getOutgoingsMonthHeaders_: () => new Map([[12, new Date(2025, 6, 1)]]),
    readOutgoingNote_: (_r, item, c) => item.cell_notes?.[String(c)] || "",
    readOutgoingAmount_: (_r, item) => item.monthly_ym_amounts?.["2025-07"] ?? 0,
    isPlaceholderExpenseId_: (id) => /^PLACE-|^MANUAL-/i.test(String(id || "")),
    getExpRecDateNote_: () => null,
    extractJobExpenseOriginalReceivedDate: () => null,
    checkDateTolerance_: (a, b, tol) => {
      if (!a || !b) return false;
      const diff = Math.abs((a.getFullYear() * 12 + a.getMonth()) - (b.getFullYear() * 12 + b.getMonth()));
      return diff <= (tol || 0);
    },
    checkExpenseStaleNoteDateGrace_: () => false,
  });

  // #3: out-of-window standalone job:<uuid> auto-placeholder must NOT auto-match even with rolled-forward slot date
  const standaloneRepo = {
    matchingLearningBundle: bundle,
    tenantKeyInfo: {},
    confirmedJobs: [{ id: J1, tab_type: "confirmed", customer_name: "Acme", job_name: "Q1 Project", job_type: "Project", start_date: "2026-01-01", end_date: "2026-03-31" }],
    getExpensesForJob: () => [{ id: "x1", external_app_id: "PLACE-EXP-1", is_placeholder: true, description: "Budget", amount: 500, received_date: "2026-10-15", slot_order: 1 }],
    getPeriodsForJob: () => [],
    outgoingItems: [],
  };
  assert.equal(
    findConfirmedMatchOnRepo_(standaloneRepo, { supplierName: "Studio X", desc: "Studio X - creative", amt: 500, date: "2026-10-18", id: "BILL-1" }, 1, makeDeps()),
    null
  );

  // #17: Variable retainer narrows Oct vs Nov tie to exact Oct month
  const varRepo = {
    matchingLearningBundle: bundle,
    tenantKeyInfo: {},
    confirmedJobs: [
      { id: J1, tab_type: "confirmed", customer_name: "Acme", job_name: "SEO - Oct 2026", job_type: "Retainer", uneven_split: "[VarRetainer] SEO", start_date: "2026-10-01", end_date: "2026-10-31" },
      { id: J2, tab_type: "confirmed", customer_name: "Acme", job_name: "SEO - Nov 2026", job_type: "Retainer", uneven_split: "[VarRetainer] SEO", start_date: "2026-11-01", end_date: "2026-11-30" },
    ],
    getExpensesForJob: (id) => [{ id: `x-${id}`, external_app_id: "PLACE-EXP", is_placeholder: true, description: "Copy", amount: 500, received_date: id === J1 ? "2026-10-31" : "2026-11-30", slot_order: 1 }],
    getPeriodsForJob: () => [],
    outgoingItems: [],
  };
  const varHit = findConfirmedMatchOnRepo_(varRepo, { supplierName: "Copywriter", desc: "Copywriter", amt: 500, date: "2026-10-28", id: "BILL-2" }, 1, makeDeps());
  assert.equal(varHit?.job?.id, J1);

  // #18: Hidden FY1 (2024-04) does NOT hide FY2 (2025-07) contractor row
  const outRepo = {
    matchingLearningBundle: null,
    tenantKeyInfo: {},
    fyCalendar: { months: [{ ym: "2025-07", startDate: "2025-07-01" }] },
    getYmForColIdx: () => "2025-07",
    outgoingItems: [{ id: "out-1", section: "contractor", name: "Jane Doe", fy_visibility: { "2024-04": "hidden", "2025-04": "pinned" }, monthly_ym_amounts: { "2025-07": 1000 }, cell_notes: {} }],
  };
  const outHit = findOutgoingsMatchOnRepo_(outRepo, { desc: "Jane Doe", amt: 1000, date: "2025-07-15", id: "BILL-3" }, 0, "Look then create", makeDeps());
  assert.equal(outHit?.item?.id, "out-1");
});

test("cat288 #7, #11, #12, #27 & #37: (No client name) normalization across matching, notes, sort & payment stats", () => {
  assert.equal(normalizeLearningPartyKey("(No client name)"), "");
  assert.equal(normalizeLearningPartyKey("(No client)"), "");
  assert.equal(normalizeClientMatchText("(No client name)"), "");
  assert.equal(normalizeClientMatchText("(No client)"), "");
  assert.equal(isUnassignedLabel(NO_CLIENT_NAME_LABEL), true);
  assert.equal(isUnassignedLabel(`${NO_CLIENT_NAME_LABEL} – Strategy`), true);

  const normJob = normalizeJobClientFieldsForSave({
    client: "(No client name)",
    originalClient: "(No client)",
    varSeriesMonths: [{ client: "(No client name)", jobName: "SEO - Oct 2026" }],
  });
  assert.equal(normJob.client, "");
  assert.equal(normJob.originalClient, "");
  assert.equal(normJob.varSeriesMonths[0].client, "");

  assert.equal(buildJobNoteKey({ clientName: "Acme Ltd", jobName: "Audit" }), "job:acme ltd::audit");
  assert.equal(buildJobNoteLabel({ clientName: "Acme Ltd", jobName: "Audit" }), "Acme Ltd · Audit");
  assert.equal(lookupCustomerPaymentStatPure({ "no client name": { medianDays: 5 } }, "(No client name)"), null);
});

test("cat288 #14, #29 & #35: explicit supplier phrase matches runtime extraction, empty stems throw 400, and in-memory-supabase checks upsert/update/delete FK", async () => {
  assert.equal(normalizeSupplierContextRuleKey("SEO retainer"), "phrase:seo");
  assert.equal(normalizeSupplierContextRuleKey("Channel 4"), "phrase:channel");
  assert.equal(normalizeSupplierContextRuleKey("The Body Shop"), "phrase:body shop");
  assert.equal(normalizeSupplierContextRuleKey("YG-2607"), "prefix:yg");
  const runtimeCtx = extractSupplierStemAndContext("Lucidity", "Lucidity (SEO retainer)", "");
  assert.ok(runtimeCtx.allContextKeys.some((c) => c.key === normalizeSupplierContextRuleKey("SEO retainer")));

  const sb = createInMemorySupabase({
    clients: [{ id: C1, client_name: "Acme" }],
    pulse_jobs: [{ id: J1, client_id: C1, tab_type: "confirmed", customer_name: "Acme", job_name: "Retainer" }],
    pulse_retainer_series: [{ id: S1, client_id: C1, series_name: "SEO" }],
    pulse_outgoing_items: [],
    pulse_matching_affinities: [],
  });

  const saved = await saveExplicitMatchingAffinityRule(
    sb,
    { clientId: C1, clientName: "Acme" },
    {
      affinityKind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
      sourceDisplay: "Lucidity",
      contextDisplay: "SEO retainer",
      targetKind: TARGET_KINDS.PULSE_CLIENT_JOB,
      targetJobId: J1,
      targetDisplay: "Acme — Retainer",
    }
  );
  assert.equal(saved.context_key, "phrase:seo");

  await assert.rejects(
    () => saveExplicitMatchingAffinityRule(
      sb,
      { clientId: C1, clientName: "Acme" },
      {
        affinityKind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
        sourceDisplay: "Lucidity",
        contextDisplay: "retainer monthly",
        targetKind: TARGET_KINDS.PULSE_CLIENT_JOB,
        targetJobId: J1,
      }
    ),
    (err) => err.statusCode === 400
  );

  await assert.rejects(
    () => saveExplicitMatchingAffinityRule(
      sb,
      { clientId: C1, clientName: "Acme" },
      {
        affinityKind: AFFINITY_KINDS.PARTY_VAT_DEFAULT,
        sourceDisplay: "Unknown",
        targetKind: TARGET_KINDS.VAT_APPLICABLE,
        targetKey: "Yes",
      }
    ),
    (err) => err.statusCode === 400
  );

  // #35: ON DELETE SET NULL emulation + atomic insert validation
  await sb.from("pulse_jobs").delete().eq("id", J1);
  const { data: afterDel } = await sb.from("pulse_matching_affinities").select("target_job_id").eq("id", saved.id).single();
  assert.equal(afterDel.target_job_id, null);

  const { error: fkUpsertErr } = await sb.from("pulse_matching_affinities").upsert({
    client_id: C1,
    affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET,
    source_key: "bad",
    context_key: "",
    target_kind: TARGET_KINDS.PULSE_CLIENT_JOB,
    target_key: `job:${J2}`,
    target_job_id: J2,
  });
  assert.equal(fkUpsertErr?.code, "23503");

  const { error: atomicErr } = await sb.from("pulse_matching_affinities").insert([
    { client_id: C1, affinity_kind: AFFINITY_KINDS.PARTY_VAT_DEFAULT, source_key: "inv_contact:ok", context_key: "", target_kind: TARGET_KINDS.VAT_APPLICABLE, target_key: "Yes" },
    { client_id: C1, affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET, source_key: "bad2", context_key: "", target_kind: TARGET_KINDS.PULSE_CLIENT_JOB, target_key: `job:${J2}`, target_job_id: J2 },
  ]);
  assert.equal(atomicErr?.code, "23503");
  const { data: shouldNotExist } = await sb.from("pulse_matching_affinities").select("source_key").eq("source_key", "inv_contact:ok");
  assert.equal(shouldNotExist.length, 0);
});

test("cat288 #21, #22 & #34: Wave 10 CRM locks, retainer commission passthrough precedence, and rate-tier default-0 fallback", () => {
  const { lockedFields } = resolveCrmTabFieldLocks({
    tabType: "confirmed",
    crmTool: "HubSpot",
    crmDrives: { confirmed: true },
    crmFieldRules: { directCosts: "Ignore|Ignore" },
  });
  assert.equal(lockedFields.directContractorCosts, false);
  assert.equal(lockedFields.directPassthroughCosts, false);
  assert.equal(isCrmJobFieldLocked({ type: "Confirmed" }, "directContractorCosts", { crmTool: "HubSpot", crmDrives: { confirmed: true }, crmFieldLocks: { confirmed: lockedFields } }), false);
  assert.equal(isCrmJobFieldLocked({ type: "Confirmed" }, "directPassthroughCosts", { crmTool: "HubSpot", crmDrives: { confirmed: true }, crmFieldLocks: { confirmed: lockedFields } }), false);

  const pt = resolveRetainerCommissionPassthroughCosts({
    retainerSeries: { base_passthrough_costs: 0 },
    job: { jc_external_costs: 750 },
    srcJob: { jc_external_costs: 750 },
    tenantKeyInfo: { wave10DirectCostsMigrated: true, use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes" },
  });
  assert.equal(pt, 750);

  const dcOut = PulseMath.calcMonthly(
    {
      id: J1,
      customerName: "Acme",
      jobName: "SEO",
      projectRetainer: "Retainer",
      revenue: 2000,
      directCosts: 500,
      startDate: "2026-04-01",
      endDate: "2026-06-30",
      isDualDirectCostsV2: true,
      retainerRateTiers: [{
        id: "t1",
        effective_from_ym: "2026-04",
        monthly_revenue: 2000,
        monthly_direct_costs: 500,
        monthly_contractor_costs: 0,
        monthly_passthrough_costs: 0,
      }],
    },
    new Date(2026, 3, 15),
    "directCosts",
    false,
    false,
    true,
    "EvenByMonth",
    null,
    { isWave10: true, useContr: true, usePt: true }
  );
  assert.equal(dcOut, 500, "tier monthly_direct_costs=500 must not be zeroed by SQL default 0 dual columns");

  // Confirm LearnedMappingsDrawer deadlock fix uses clientEpochRef
  const drawerSrc = fs.readFileSync(path.join(APP_ROOT, "components/matching/LearnedMappingsDrawer.jsx"), "utf8");
  assert.match(drawerSrc, /clientEpochRef/);
  assert.match(drawerSrc, /if \(epoch === clientEpochRef\.current\) setSaving\(false\)/);
});
