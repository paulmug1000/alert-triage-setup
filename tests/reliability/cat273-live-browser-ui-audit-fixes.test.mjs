/**
 * ============================================================================
 * CAT273: LIVE BROWSER UI AUDIT REMEDIATION REGRESSION SUITE (`v3.240`)
 * ============================================================================
 * Covers all UI, API serializer, cache-validator, navigation, validation,
 * and runtime bugs caught during the live Chrome walkthrough on APPTEST
 * and Ayefour Design (`v3.239` -> `v3.240`):
 *   1. Group 1A: `extractWave10JobModalFieldsFromRelJob` strips spreadsheet
 *      formula strings (preventing `£343,412.00` digit concatenation & Rule 13
 *      leakage) and computes auto-% `directCosts`/`dcNum` fallback;
 *      `PortalJobsView.jsx` guards `=` strings in `resolveInitialContractorCostsOverride`.
 *   2. Group 1B: `unifiedRetainerService.js` scopes recalcs through
 *      `scheduleOrRunInteractivePureRecalc` instead of synchronously awaiting
 *      `recalculateClientPureRelational` inside HTTP routes.
 *   3. Group 1C: `RetainerLifecycleSection.jsx` keeps un-overridden fields
 *      blank (placeholder-only) and tracks cleared states so revenue-only
 *      overrides never stamp `directCostOverridden = true`.
 *   4. Group 1D: `pages/api/portal/key-data.js`, `PortalJobsView.jsx`, and
 *      `PortalJobDirectCostsSection.jsx` propagate Wave 10 dual / pass-through
 *      flags and `Income`-mode labels.
 *   5. Group 2: `nbToFindService.js`, `NBToFindModals.jsx`,
 *      `PortalNBToFindView.jsx`, and nbtofind API routes expose dual `%`
 *      settings, numeric values, and the `Income`-mode net-income target row.
 *   6. Group 3: `viewsService.js`, `budgetPmaShared.js`,
 *      `computeBudgetViewModel.js`, and `BudgetAssumptionsBar.jsx` propagate
 *      dual direct-cost flags and cache-validation checks.
 *   7. Group 4: Retired legacy fields hidden in UI (preserved in defs for
 *      Cat268), cross-field `Income` + `Contractors` guard in UI & service,
 *      `DirectCostsSettingsFields` `<select>` re-key & clamping,
 *      `ManualCategoryTrackingPanel` Wave 10 flags & badge cleanup,
 *      `ClientSettingsView` `>= 500` label, `NewClientDefaultsSection` note,
 *      provider/enum `optionLabels`, `CommissionsSettingsPanel`
 *      `pct_all_direct_margin` + `wave10DirectCostsActive`, dual-mode
 *      `NavShell` / `triage` / `OutgoingsView` / Portal nav, `HomeView`
 *      `/pma/alerts?tab=snoozed`, and `Income`-mode Dashboard labels.
 *   8. Group 5: `billLineAllocationService` + `BillLineSplitterPanel` dual
 *      category & 2dp formatting, `PortalDirectCostsView` `"Not received"`
 *      chip/badge, `handleClassifyPLCategory("passthrough")`,
 *      `getAlertSnoozePresets` month-end collision deduplication,
 *      `DirectorDividendsPanel` hydration, `ActivityView` & `ScenariosView`
 *      copy, and `MonthView` `-0%` elimination.
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { extractWave10JobModalFieldsFromRelJob } from "../../services/directCostsV2JobReadWriteHelpers.js";
import { FLEET_CORE_SETTING_DEFS } from "../../utils/fleetClientSettingsCoreDefs.js";
import { FLEET_SETTINGS_BY_ID } from "../../utils/fleetClientSettingsCatalog.js";
import { getAlertSnoozePresets } from "../../utils/helpersJobsAndAlerts.js";
import { applyFleetClientSettingsUpdates } from "../../services/fleetClientSettingsService.js";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

function readAppFile(relPath) {
  return fs.readFileSync(path.join(APP_ROOT, relPath), "utf8");
}

test("Cat273.1 — Group 1A: formula-string stripping & auto-% directCosts display fallback", () => {
  const v10Tki = {
    use_direct_contractor_costs: true,
    use_direct_passthrough_costs: false,
    job_costing_pct: 0.25,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "10.0" },
  };
  const cells = [];
  cells[10] = '=IF(AG34="","",AG34*KeyInfo!$D$12)';
  cells[13] = '=IF(AG34="","",AG34*0.25)';
  cells[14] = '=K34-N34';
  cells[16] = '=IF(AH34="","",AH34)';
  cells[32] = "10000";
  cells[33] = '=IF(AG34="","",AG34*KeyInfo!$D$12)';

  const extracted = extractWave10JobModalFieldsFromRelJob(
    {
      revenue: 10000,
      direct_costs: 0,
      jc_contractor_costs: null,
      jc_external_costs: null,
      job_costing_opt_out: false,
    },
    cells,
    v10Tki
  );

  assert.equal(extracted.isDualDirectCostsV2, true);
  assert.equal(extracted.contractorCosts, "", "Formula string in cells[10] must be stripped");
  assert.equal(extracted.externalCosts, "", "Formula string in cells[16] must be stripped");
  assert.equal(extracted.equivContractorCosts, "", "Formula string in cells[13] must be stripped");
  assert.equal(extracted.contractorCostsCheck, "", "Formula string in cells[14] must be stripped");
  assert.equal(extracted.directCosts, "2500", "Auto-% directCosts fallback must compute 25% of £10,000");
  assert.equal(extracted.dcNum, 2500);

  const jobsViewSrc = readAppFile("components/portal/PortalJobsView.jsx");
  assert.ok(
    jobsViewSrc.includes('if (raw.startsWith("=")) return "";'),
    "resolveInitialContractorCostsOverride must reject formula strings"
  );
});

test("Cat273.2 — Group 1B: unifiedRetainerService uses scheduleOrRunInteractivePureRecalc (no sync recalc)", () => {
  const src = readAppFile("services/unifiedRetainerService.js");
  assert.ok(
    src.includes("scheduleOrRunInteractivePureRecalc"),
    "unifiedRetainerService must use scheduleOrRunInteractivePureRecalc"
  );
  assert.ok(
    !src.includes("recalculateClientPureRelational"),
    "unifiedRetainerService must not call recalculateClientPureRelational directly"
  );
  assert.ok(
    src.includes('dirtyDomains: [tabName === "Pipeline" ? "pipeline" : "confirmed"]'),
    "unifiedRetainerService must scope dirtyDomains to pipeline/confirmed"
  );
});

test("Cat273.3 — Group 1C: RetainerLifecycleSection avoids overwriting un-overridden fields on revenue edit", () => {
  const src = readAppFile("components/portal/jobs/RetainerLifecycleSection.jsx");
  assert.ok(
    src.includes("p.revenueOverridden ? String(p.monthlyRevenue ?? 0) : \"\"") &&
      src.includes("p.directCostOverridden ? String(p.monthlyDirectCosts ?? 0) : \"\""),
    "Override inputs must start blank when field is not yet overridden"
  );
  assert.ok(
    src.includes("editRevCleared") && src.includes("editDcCleared"),
    "Cleared override states must be tracked cleanly"
  );
  assert.ok(
    src.includes("placeholder={String(p.monthlyRevenue ?? 0)}") &&
      src.includes("placeholder={String(p.monthlyDirectCosts ?? 0)}"),
    "Override inputs must show current values as placeholders"
  );
});

test("Cat273.4 — Group 1D: key-data & PortalJobsView propagate Wave 10 flags and Income labels", () => {
  const keyDataSrc = readAppFile("pages/api/portal/key-data.js");
  assert.ok(
    keyDataSrc.includes("isDualDirectCostsV2") &&
      keyDataSrc.includes("useDirectContractorCosts") &&
      keyDataSrc.includes("useDirectPassthroughCosts") &&
      keyDataSrc.includes("revenueOrIncomeMode"),
    "key-data.js must expose Wave 10 flags and revenueOrIncomeMode"
  );
  const jobsViewSrc = readAppFile("components/portal/PortalJobsView.jsx");
  assert.equal(
    (jobsViewSrc.match(/isDualDirectCostsV2:/g) || []).length >= 4,
    true,
    "PortalJobsView must seed isDualDirectCostsV2 on new, edit, duplicate, and renewal flows"
  );
  const dcSectionSrc = readAppFile("components/portal/jobs/PortalJobDirectCostsSection.jsx");
  assert.ok(
    dcSectionSrc.includes("Monthly income (excl. VAT) *") &&
      dcSectionSrc.includes("Monthly gross fee / revenue (excl. VAT) *"),
    "PortalJobDirectCostsSection must adapt revenue label for Income mode"
  );
});

test("Cat273.5 — Group 2: NB to Find dual % payload, cache validator & Income-mode net-income row", () => {
  const nbSvc = readAppFile("services/nbToFindService.js");
  assert.ok(
    nbSvc.includes("directContractorCostsPct") &&
      nbSvc.includes("directPassthroughCostsPct") &&
      nbSvc.includes('typeof p.useDirectContractorCosts === "boolean"') &&
      nbSvc.includes("numericValue") &&
      nbSvc.includes("numericTotal"),
    "nbToFindService must expose dual % strings, numeric grid values, and validate cache"
  );
  for (const apiPath of ["pages/api/portal/nbtofind.js", "pages/api/pma/nbtofind.js"]) {
    const apiSrc = readAppFile(apiPath);
    assert.ok(
      apiSrc.includes("directContractorCostsPct") && apiSrc.includes("directPassthroughCostsPct"),
      `${apiPath} must forward dual pcts`
    );
  }
  const nbView = readAppFile("components/portal/PortalNBToFindView.jsx");
  assert.ok(
    nbView.includes("New business still to find (gross revenue)") &&
      nbView.includes("New business still to find (income)"),
    "PortalNBToFindView must show gross + synthesized net-income row in Income + pass-through mode"
  );
  const nbModal = readAppFile("components/nbtofind/NBToFindModals.jsx");
  assert.ok(
    nbModal.includes("Direct pass-through costs (% of gross revenue)") &&
      nbModal.includes("Direct contractor costs (% of revenue)"),
    "NBDirectCostPctModal must use bucket-specific sentence-case labels"
  );
});

test("Cat273.6 — Group 3: Budget dual % exposure, cache validation & BudgetAssumptionsBar", () => {
  const viewsSrc = readAppFile("services/viewsService.js");
  assert.ok(
    viewsSrc.includes("useDirectContractorCosts") &&
      viewsSrc.includes("useDirectPassthroughCosts") &&
      viewsSrc.includes('typeof p.useDirectContractorCosts === "boolean"'),
    "viewsService.js budget payload & cache validator must include dual flags"
  );
  const sharedSrc = readAppFile("services/budgetPmaShared.js");
  assert.ok(
    sharedSrc.includes("useDirectContractorCosts") && sharedSrc.includes("useDirectPassthroughCosts"),
    "budgetPmaShared.js must expose dual flags"
  );
  const barSrc = readAppFile("components/budget/BudgetAssumptionsBar.jsx");
  assert.ok(
    barSrc.includes("Assumed pass-through costs") &&
      barSrc.includes("passthroughPctOfRevenue") &&
      barSrc.includes("effectiveDefaultPct"),
    "BudgetAssumptionsBar must support dual/pass-through-only labels and effectiveDefaultPct placeholder"
  );
});

test("Cat273.7 — Group 4: retired defs preserved, optionLabels, cross-field Income+Contractors guard, Commissions & Nav", async () => {
  for (const id of [
    "customisation.directCostsMode",
    "jobs.jobCostingStyle",
    "jobs.standardChargeOutRate",
    "jobs.contractorDayRate",
  ]) {
    assert.ok(FLEET_SETTINGS_BY_ID[id], `${id} must stay defined for Cat268 compatibility`);
    assert.equal(FLEET_SETTINGS_BY_ID[id].retired, true, `${id} must be marked retired: true`);
  }
  for (const id of ["accounting.toolInUse", "crm.toolInUse", "crm.defaultDealType"]) {
    const opts = FLEET_SETTINGS_BY_ID[id]?.options || [];
    assert.ok(Array.isArray(opts) && opts.every((o) => typeof o === "string"), `${id}.options must stay string[]`);
  }
  assert.equal(FLEET_SETTINGS_BY_ID["accounting.toolInUse"].optionLabels?.Quickbooks, "QuickBooks");
  assert.equal(FLEET_SETTINGS_BY_ID["crm.toolInUse"].optionLabels?.Monday, "Monday.com");
  assert.equal(FLEET_SETTINGS_BY_ID["crm.toolInUse"].optionLabels?.Zoho, "Zoho CRM");

  const matrixSrc = readAppFile("components/FleetClientSettingsMatrixView.jsx");
  assert.ok(matrixSrc.includes("if (field.retired) return false;") && matrixSrc.includes("validationConflicts"));
  const reviewSrc = readAppFile("components/globalSettings/FleetSettingsReviewModal.jsx");
  assert.ok(reviewSrc.includes("validationConflicts"));

  // Backend 400 validation guard when explicitly disabling Pass-through on Income tenant
  resetOfflineHarness();
  await assert.rejects(
    () =>
      applyFleetClientSettingsUpdates({
        updates: [
          {
            clientName: "Ayefour Design",
            changes: {
              "customisation.revenueFocus": "Income",
              "customisation.useDirectPassthroughCosts": "No",
            },
          },
        ],
        supabase: {
          from: () => ({
            select: () => ({
              in: async () => ({ data: [], error: null }),
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          }),
        },
        clients: [
          {
            id: "28f2da61-4040-467c-a380-90538078f8ef",
            clientName: "Ayefour Design",
            revenueFocus: "Income",
            useDirectContractorCosts: "No",
            useDirectPassthroughCosts: "Yes",
          },
        ],
      }),
    (err) => err && (err.statusCode === 400 || /must be enabled when Revenue or income focus is set to Income/i.test(err.message))
  );

  const commPanel = readAppFile("components/commissions/CommissionsSettingsPanel.jsx");
  assert.ok(
    commPanel.includes("getVisibleCommissionBasisOptions") &&
      commPanel.includes("data?.wave10DirectCostsActive"),
    "CommissionsSettingsPanel must derive basis options via getVisibleCommissionBasisOptions and read wave10DirectCostsActive"
  );
  const commSvc = readAppFile("services/commissionsCrudAndReconcileService.js");
  assert.ok(
    commSvc.includes("wave10DirectCostsActive: isWave10DirectCostsV2Active(tenantKeyInfo)"),
    "commissionsCrudAndReconcileService must expose wave10DirectCostsActive"
  );
  const homeSrc = readAppFile("components/HomeView.jsx");
  assert.ok(
    homeSrc.includes("/pma/alerts?tab=snoozed"),
    "HomeView snoozed link must use canonical /pma/alerts?tab=snoozed"
  );
  const onboardingSrc = readAppFile("components/OnboardingChecklistView.jsx");
  assert.ok(
    !onboardingSrc.includes("KeyInfo!AT4:AT40"),
    "OnboardingChecklistView toast must not expose KeyInfo!AT4:AT40"
  );
  const csView = readAppFile("components/ClientSettingsView.jsx");
  assert.ok(csView.includes('"categories" :') || csView.includes('"categories"} selected'), "ClientSettingsView must avoid 0 / 500 slots used");
});

test("Cat273.8 — Group 5: snooze deduplication across 31 Dec, bill split category, recon passthrough & copy polish", () => {
  // 31 Dec 2026: tomorrow is Fri 1 Jan 2027, so Next month must advance & never collide
  const dec31 = new Date("2026-12-31T10:00:00.000Z");
  const presets = getAlertSnoozePresets(dec31);
  assert.equal(presets.length, 5, "Snooze presets on 31 Dec 2026 must keep all 5 presets");
  const isos = presets.map((p) => p.iso);
  assert.equal(new Set(isos).size, isos.length, "Snooze presets on 31 Dec 2026 must have distinct ISO timestamps");
  const nextMonthPreset = presets.find((p) => p.key === "next_month");
  assert.ok(nextMonthPreset, "next_month preset must exist");
  assert.equal(nextMonthPreset.iso, "2027-02-01T07:00:00");
  assert.equal(nextMonthPreset.title, "Following month");

  const billSvc = readAppFile("services/billLineAllocationService.js");
  assert.ok(
    billSvc.includes("useDirectContractorCosts") &&
      billSvc.includes("useDirectPassthroughCosts") &&
      billSvc.includes("account_name, account_code"),
    "billLineAllocationService must return bucket flags and select account_name/account_code"
  );
  const splitter = readAppFile("components/portal/directCosts/BillLineSplitterPanel.jsx");
  assert.ok(
    splitter.includes('aria-label="Category"') && splitter.includes("fmtAmt2"),
    "BillLineSplitterPanel must render Category selector and 2dp formatting"
  );
  const dcView = readAppFile("components/portal/PortalDirectCostsView.jsx");
  assert.ok(dcView.includes("Not received"), "PortalDirectCostsView must display Not received instead of None");

  const reconSvc = readAppFile("services/proactiveOutgoingsAndPartPaidChecks.js");
  assert.ok(
    reconSvc.includes('passthrough: "Track as pass-through"') &&
      reconSvc.includes("passthrough_categories"),
    "handleClassifyPLCategory must support passthrough"
  );
  for (const uiFile of [
    "components/UnmappedPlCategoriesBanner.jsx",
    "components/alerts/AlertSelectionSurfaceSection.jsx",
    "components/NonAdminAlertListView.jsx",
  ]) {
    assert.ok(readAppFile(uiFile).includes('value: "passthrough"'), `${uiFile} must offer Track as pass-through`);
  }

  assert.ok(readAppFile("components/ActivityView.jsx").includes("Filter by activity type:"));
  assert.ok(readAppFile("components/portal/MonthView.jsx").includes("formatGlanceDeltaPct"));
  assert.ok(readAppFile("components/portal/ScenariosView.jsx").includes('isIncomeMode ? "Income" : "Revenue"'));
  assert.ok(readAppFile("components/salaries/DirectorDividendsPanel.jsx").includes("onSchedulesChangeRef"));
  assert.ok(readAppFile("components/portal/PortalSalariesView.jsx").includes("handleDividendSchedulesChange"));
});
