import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const {
  CRM_AUTOMATION_PRESETS,
  EXPENSE_AUTOMATION_PRESETS,
  INVOICE_AUTOMATION_PRESETS,
  applyAllRecommendedPresets,
  applyCrmPreset,
  applyExpensePreset,
  applyInvoicePreset,
  areAllRecommendedPresetsActive,
  describeCrmAutomationBehaviour,
  describeExpenseAutomationBehaviour,
  describeInvoiceAutomationBehaviour,
  detectActiveCrmPreset,
  detectActiveExpensePreset,
  detectActiveInvoicePreset,
  getAvailableCrmPresets,
  recommendCrmPreset,
  recommendExpensePreset,
  recommendInvoicePreset,
} = await import("../../utils/automationPresets.js");
const { buildUnifiedCrmStageRuleViewModel } = await import("../../utils/crmSyncPermissions.js");
const {
  DEFAULT_SETUP_TASKS_CATALOG,
  getSetupProcessTemplate,
} = await import("../../services/setupService.js");
const { buildPureRelationalPhase9TenantFixture } = await import("./fixtures/format-v2-snapshots.mjs");

const FORBIDDEN_SPREADSHEET_RE =
  /\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|static sheet|keyinfo|invcomp|dircomp|crmcomp|plcomp|timecomp|confcalcs|pipecalcs|outgnotes|datachgalert|importrange|open in sheets|cell ref)\b|![A-Z]+\d+/i;

test("Cat118.1: All Invoice, Expense, and CRM presets round-trip via detectActive*Preset and detect single-rule Custom edits", () => {
  for (const preset of INVOICE_AUTOMATION_PRESETS) {
    const applied = applyInvoicePreset({ monthsToCompare: "6", defaultDaysToPay: "45" }, preset.id);
    assert.equal(applied.defaultDaysToPay, "45");
    const detected = detectActiveInvoicePreset(applied);
    assert.equal(detected.activePresetId, preset.id, `Expected Invoice preset ${preset.id} to match cleanly`);
    assert.equal(detected.diffCount, 0);
  }

  const invModified = applyInvoicePreset({}, "accounting_led_slots");
  invModified.discrepancies.invAmtMismatch = "Exclude";
  const invCustom = detectActiveInvoicePreset(invModified);
  assert.equal(invCustom.activePresetId, "slot_review_amounts");
  invModified.discrepancies.clientMismatch = "Ignore";
  const invTrulyCustom = detectActiveInvoicePreset(invModified);
  assert.equal(invTrulyCustom.activePresetId, null);
  assert.equal(invTrulyCustom.diffCount, 1);

  assert.equal(EXPENSE_AUTOMATION_PRESETS.some((p) => p.id === "auto_create_expenses"), true);
  for (const preset of EXPENSE_AUTOMATION_PRESETS) {
    const applied = applyExpensePreset({ monthsToCompare: "6" }, preset.id);
    const detected = detectActiveExpensePreset(applied);
    assert.equal(detected.activePresetId, preset.id, `Expected Expense preset ${preset.id} to match cleanly`);
    assert.equal(detected.diffCount, 0);
  }

  const expPromoted = applyExpensePreset({}, "accounting_led");
  expPromoted.handlingMethod = "Look then create";
  assert.equal(detectActiveExpensePreset(expPromoted).activePresetId, "auto_create_expenses");

  const expAutoCreateAmtEdit = applyExpensePreset({}, "auto_create_expenses");
  expAutoCreateAmtEdit.discrepancies.amountMismatch = "Exclude";
  const expAutoCreateCustom = detectActiveExpensePreset(expAutoCreateAmtEdit);
  assert.equal(expAutoCreateCustom.activePresetId, null);
  assert.equal(expAutoCreateCustom.closestPresetId, "auto_create_expenses");
  assert.equal(expAutoCreateCustom.diffCount, 1);
  assert.deepEqual(expAutoCreateCustom.diffLabels, ["Net amount"]);

  const expModified = applyExpensePreset({}, "accounting_led");
  expModified.discrepancies.vatMismatch = "Exclude";
  const expCustom = detectActiveExpensePreset(expModified);
  assert.equal(expCustom.activePresetId, null);
  assert.equal(expCustom.diffCount, 1);
  assert.deepEqual(expCustom.diffLabels, ["VAT"]);

  const pipeAndConfCtx = {
    crmTool: "HubSpot",
    crmDrives: "PipeAndConf",
    isJobCosting: false,
    crmFieldMappings: [
      { key: "client", crmField: "Company" },
      { key: "jobName", crmField: "Deal Name" },
    ],
  };
  for (const preset of CRM_AUTOMATION_PRESETS) {
    const applied = applyCrmPreset({ monthsToCompare: "6" }, preset.id, pipeAndConfCtx);
    const detected = detectActiveCrmPreset(applied, pipeAndConfCtx);
    assert.equal(detected.activePresetId, preset.id, `Expected CRM preset ${preset.id} to match cleanly`);
    assert.equal(detected.diffCount, 0);
  }

  const crmEdited = applyCrmPreset({}, "crm_led_protected_confirmed", pipeAndConfCtx);
  crmEdited.rules.crmConf = crmEdited.rules.crmConf.map((r) =>
    /revenue/i.test(r.label) ? { ...r, gasAction: "Include", pmaAction: "Include" } : r
  );
  crmEdited.rules.dashConf = crmEdited.rules.dashConf.map((r) =>
    /revenue/i.test(r.label) ? { ...r, gasAction: "Include", pmaAction: "Include" } : r
  );
  const crmNowMirror = detectActiveCrmPreset(crmEdited, pipeAndConfCtx);
  assert.equal(crmNowMirror.activePresetId, "full_crm_mirror");
  crmEdited.rules.crmConf = crmEdited.rules.crmConf.map((r) =>
    /start\s*date/i.test(r.label) ? { ...r, gasAction: "Exclude", pmaAction: "Include" } : r
  );
  const crmCustom = detectActiveCrmPreset(crmEdited, pipeAndConfCtx);
  assert.equal(crmCustom.activePresetId, null);
  assert.equal(crmCustom.diffCount, 1);
});

test("Cat118.2: CRM presets mute unmapped fields & job costing directCosts, clamp Confirmed project/retainer, and filter Pipeline-only presets", () => {
  const jcCtx = {
    crmTool: "Excel",
    crmDrives: "PipeAndConf",
    isJobCosting: true,
    crmFieldMappings: [
      { key: "client", crmField: "Client" },
      { key: "jobName", crmField: "Project" },
      { key: "projectRetainer", crmField: "Type" },
    ],
  };

  const pipeOnlyPresets = getAvailableCrmPresets({ crmDrives: "Pipeline" });
  assert.equal(pipeOnlyPresets.some((p) => p.id === "full_crm_mirror"), false);
  assert.equal(pipeOnlyPresets.length, 3);

  const appliedPipeOnly = applyCrmPreset({}, "crm_led_protected_confirmed", { crmDrives: "Pipeline", crmTool: "HubSpot" });
  assert.equal(detectActiveCrmPreset(appliedPipeOnly, { crmDrives: "Pipeline", crmTool: "HubSpot" }).activePresetId, "crm_led_protected_confirmed");

  const appliedJc = applyCrmPreset({}, "full_crm_mirror", jcCtx);
  const pipeVm = buildUnifiedCrmStageRuleViewModel("Pipeline", appliedJc.rules, jcCtx);
  const confVm = buildUnifiedCrmStageRuleViewModel("Confirmed", appliedJc.rules, jcCtx);

  const pipeDirectCosts = pipeVm.fieldRows.find((r) => r.fieldKey === "directCosts");
  const pipeProdLine = pipeVm.fieldRows.find((r) => r.fieldKey === "prodLine");
  const confProjRet = confVm.fieldRows.find((r) => r.fieldKey === "projectRetainer");

  assert.equal(pipeDirectCosts.unifiedPair, "Ignore|Ignore");
  assert.equal(pipeProdLine.unifiedPair, "Ignore|Ignore");
  assert.equal(confProjRet.unifiedPair, "Exclude|Include");
  assert.equal(confVm.missingInCrmRow.pair, "Exclude|Include");
});

test("Cat118.3: Context-aware recommendations steer Invoice, Expense, and CRM presets cleanly", () => {
  const jcCtx = { crmTool: "Excel", crmDrives: "PipeAndConf", isJobCosting: true };
  assert.equal(recommendInvoicePreset(jcCtx).presetId, "forecast_protected");
  assert.equal(recommendCrmPreset(jcCtx).presetId, "crm_led_protected_confirmed");
  assert.match(recommendCrmPreset(jcCtx).reason, /won \(100%\).*lost \(0%\)/i);

  const noCrmCtx = { crmTool: "None", crmDrives: "NA", isJobCosting: false };
  assert.equal(recommendInvoicePreset(noCrmCtx).presetId, "auto_create_jobs");
  assert.equal(recommendCrmPreset(noCrmCtx).presetId, null);

  const hubspotCtx = { crmTool: "HubSpot", crmDrives: "Pipeline", isJobCosting: false };
  assert.equal(recommendInvoicePreset(hubspotCtx, { crm: { pipelineAddJobsToConf: "Yes" } }).presetId, "accounting_led_slots");
  assert.equal(recommendInvoicePreset(hubspotCtx, { crm: { pipelineAddJobsToConf: "No" } }).presetId, "auto_create_jobs");
  assert.equal(recommendExpensePreset(hubspotCtx).presetId, "accounting_led");
  assert.equal(recommendExpensePreset({ ...hubspotCtx, directCostsMode: "Contractors", revenueFocus: "Revenue" }).presetId, "accounting_led");
  assert.equal(recommendExpensePreset({ ...hubspotCtx, directCostsMode: "Pass-through", revenueFocus: "Income" }).presetId, "accounting_led");

  const recommended = applyAllRecommendedPresets({ invoices: { monthsToCompare: "6" }, expenses: {}, crm: {} }, hubspotCtx);
  assert.equal(areAllRecommendedPresetsActive(recommended, hubspotCtx), true);
  assert.equal(detectActiveInvoicePreset(recommended.invoices).activePresetId, "accounting_led_slots");
  assert.equal(detectActiveExpensePreset(recommended.expenses).activePresetId, "accounting_led");
  assert.equal(detectActiveCrmPreset(recommended.crm, hubspotCtx).activePresetId, "crm_led_protected_confirmed");
});

test("Cat118.4: Plain-English 'What happens in practice' summaries reflect live rule edits and obey Rule 13", () => {
  const ctx = {
    crmTool: "Excel",
    crmDrives: "PipeAndConf",
    isJobCosting: false,
    invoiceMethod: "Lines",
  };
  const invForecast = describeInvoiceAutomationBehaviour(applyInvoicePreset({}, "forecast_protected"), ctx);
  assert.equal(invForecast.length, 3);
  assert.match(invForecast[0].outcome, /Held in Triage/i);
  assert.match(invForecast[1].outcome, /5p/);
  assert.match(invForecast[2].outcome, /Split line-item invoices/i);

  const invCreate = describeInvoiceAutomationBehaviour(applyInvoicePreset({}, "auto_create_jobs"), ctx);
  assert.match(invCreate[0].outcome, /creates a new 1-month Confirmed job/i);

  const expSup = describeExpenseAutomationBehaviour(applyExpensePreset({}, "supervised_costs"));
  assert.equal(expSup.length, 3);
  assert.match(expSup[0].outcome, /Held in Triage/i);
  assert.match(expSup[1].outcome, /Holds the bill in Triage/i);

  const expCreate = describeExpenseAutomationBehaviour(applyExpensePreset({}, "auto_create_expenses"));
  assert.equal(expCreate.length, 3);
  assert.match(expCreate[0].outcome, /creates a new contractor entry in Expenses/i);
  assert.match(expCreate[1].outcome, /Auto-syncs the net amount/i);

  const crmClean = describeCrmAutomationBehaviour(applyCrmPreset({}, "clean_pipeline_protected_confirmed", ctx), ctx);
  assert.equal(crmClean.length, 4);
  assert.match(crmClean[2].outcome, /100%.*0%/i);
  assert.match(crmClean[3].outcome, /auto-deleted with an info-only alert/i);
  assert.match(crmClean[3].outcome, /Confirmed keeps missing jobs/i);

  const crmProtected = describeCrmAutomationBehaviour(applyCrmPreset({}, "crm_led_protected_confirmed", ctx), ctx);
  assert.match(crmProtected[3].outcome, /table\/board CRMs/i);

  for (const row of [...invForecast, ...invCreate, ...expSup, ...expCreate, ...crmClean, ...crmProtected]) {
    assert.equal(FORBIDDEN_SPREADSHEET_RE.test(`${row.scenario} ${row.outcome}`), false);
  }
});

test("Cat118.5: Setup task p4_datachg_flags moves into Phase 4 after p4_crm_list_tab and migrates legacy templates", async () => {
  const catalogIdxMap = new Map(DEFAULT_SETUP_TASKS_CATALOG.map((t, idx) => [t.id, idx]));
  const p4CrmListTask = DEFAULT_SETUP_TASKS_CATALOG.find((t) => t.id === "p4_crm_list_tab");
  const p4FlagsTask = DEFAULT_SETUP_TASKS_CATALOG.find((t) => t.id === "p4_datachg_flags");
  const p4ReviewTask = DEFAULT_SETUP_TASKS_CATALOG.find((t) => t.id === "p4_review_crm");

  assert.equal(p4FlagsTask.phaseId, "phase_4");
  assert.equal(p4FlagsTask.title, "Configure automation presets and sync rules");
  assert.equal(p4CrmListTask.phaseId, "phase_4");
  assert.equal(p4ReviewTask.phaseId, "phase_4");
  assert.ok(catalogIdxMap.get("p4_crm_list_tab") < catalogIdxMap.get("p4_datachg_flags"));
  assert.ok(catalogIdxMap.get("p4_datachg_flags") < catalogIdxMap.get("p4_review_crm"));

  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.system_config = [
    {
      key: "setup_process_template",
      value: {
        phases: [
          { id: "phase_1", title: "Step 0", order: 1 },
          { id: "phase_2", title: "Step 1", order: 2 },
          { id: "phase_3", title: "Step 2", order: 3 },
          { id: "phase_4", title: "Step 3", order: 4 },
          { id: "phase_5", title: "Step 4", order: 5 },
        ],
        tasks: [
          { id: "p2_keyinfo_settings", phaseId: "phase_2", title: "KeyInfo", order: 50, active: true },
          { id: "p4_datachg_flags", phaseId: "phase_2", title: "Update other DataChgAlert flags as required", order: 60, active: true },
          { id: "p4_crm_list_tab", phaseId: "phase_4", title: "CRMList", order: 100, active: true },
          { id: "p4_review_crm", phaseId: "phase_4", title: "Review CRM", order: 110, active: true },
        ],
      },
    },
  ];
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  const migrated = await getSetupProcessTemplate(null, true);
  const phase4Tasks = migrated.tasks.filter((t) => t.phaseId === "phase_4");
  const ids = phase4Tasks.map((t) => t.id);
  const crmIdx = ids.indexOf("p4_crm_list_tab");
  const flagsIdx = ids.indexOf("p4_datachg_flags");
  const reviewIdx = ids.indexOf("p4_review_crm");

  assert.ok(crmIdx >= 0 && flagsIdx >= 0 && reviewIdx >= 0);
  assert.ok(crmIdx < flagsIdx && flagsIdx < reviewIdx);
  assert.equal(phase4Tasks[flagsIdx].title, "Configure automation presets and sync rules");
});
