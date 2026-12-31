import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..");
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

const {
  detectRetainerCadence,
  computeRetainerBillingHealth,
  resolvePortalVariableRetainerDisplayRates,
  getRetainerKey,
} = require(path.join(ROOT, "utils/retainersHelpers.js"));
const { VIEW_ALLOWED_PARAM_KEYS, ALL_VIEW_STATE_PARAM_KEYS } = require(path.join(ROOT, "utils/portalUrlState.js"));
const { getPmaPageTitle } = require(path.join(ROOT, "utils/pmaPageTitle.js"));

test("Cat149.1: All 6 retired Retainers files are deleted and nav/prefetch references removed", () => {
  const retiredFiles = [
    "components/RetainersView.jsx",
    "components/RetainerExpandedPanel.jsx",
    "components/RetainersEditModal.jsx",
    "components/CreateRetainerModal.jsx",
    "components/ConvertVariableRetainerModal.jsx",
    "hooks/useRetainers.js",
  ];
  for (const rel of retiredFiles) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }

  const navSrc = readRel("components/NavShell.jsx");
  assert.ok(!navSrc.includes("onRetainers"), "NavShell must not accept onRetainers");
  assert.ok(!navSrc.includes('key: "retainers"'), "NavShell must not render standalone Retainers nav item");

  const triageSrc = readRel("pages/triage.jsx");
  assert.ok(!triageSrc.includes("RetainersView"), "triage.jsx must not import RetainersView");
  assert.ok(!triageSrc.includes("onRetainers"), "triage.jsx must not pass onRetainers");
  assert.ok(triageSrc.includes('navFromState === "retainers"') && triageSrc.includes('type: "retainer"'), "triage.jsx must redirect legacy /pma?nav=retainers to jobs filtered to retainers");
  assert.ok(triageSrc.includes('query.nav === "retainers"'), "triage.jsx initial query effect must redirect nav=retainers to jobs");

  const globalsSrc = readRel("hooks/useAppGlobals.js");
  assert.ok(!globalsSrc.includes("retainer_jobs_"), "useAppGlobals must stop prefetching retainer_jobs");

  const manifestSrc = readRel("config/appManifest.js");
  assert.ok(!manifestSrc.includes('id: "retainers"'), "appManifest must not list standalone Retainers screen");

  assert.equal(getPmaPageTitle({ activeNav: "retainers" }), "PMA - Jobs");
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("mode"), "jobs URL params must allow mode for retainer sub-filters");
  assert.ok(ALL_VIEW_STATE_PARAM_KEYS.includes("mode"), "mode must remain in ALL_VIEW_STATE_PARAM_KEYS");
});

test("Cat149.2: Quarterly invoicing preserves monthly revenue and detects PLACE-INV-QTR-", () => {
  const pipeQtrJob = {
    id: "pipe_1",
    rowNumber: 12,
    type: "Pipeline",
    projectRetainer: "Retainer",
    revenue: "£1,000.00",
    invoices: [
      { amount: "£1,000.00", ref: "PLACE-INV-QTR-Dec-26-1234", sendDate: "28-Dec-26", days: "30", status: "" },
    ],
  };
  const cadence = detectRetainerCadence(pipeQtrJob);
  assert.equal(cadence.intervalMonths, 3);
  assert.equal(cadence.label, "Quarterly");

  const health = computeRetainerBillingHealth({
    type: "Confirmed",
    projectRetainer: "Retainer",
    invoices: [
      { amount: "£3,000.00", ref: "INV-100", sendDate: "01-Oct-26", days: "30", status: "Overdue" },
      { amount: "£3,000.00", ref: "PLACE-INV-Jan-27-1111", sendDate: "01-Jan-27", days: "30", status: "" },
    ],
  }, new Date(2026, 11, 18));
  assert.equal(health.overdueCount, 1);
  assert.equal(health.needsAttention, true);
  assert.equal(getRetainerKey({ id: "job_x", rowNumber: 7 }), "job_x");
  assert.equal(getRetainerKey({ rowNumber: 7 }), "row-7");

  const saveJobSrc = readRel("pages/api/portal/save-job.js");
  assert.ok(saveJobSrc.includes('generateAutoPlaceholderRef_("PLACE-INV-QTR")'), "save-job must write PLACE-INV-QTR ref for quarterly pipeline retainers");
  assert.ok(saveJobSrc.includes("invoiceFrequency: resolvedInvoiceFrequency"), "save-job must pass invoiceFrequency to provisionRetainerChildRows_");

  const relPortalSrc = readRel("services/relationalPortalJobsService.js");
  assert.ok(relPortalSrc.includes('generateAutoPlaceholderRef_("PLACE-INV-QTR")'), "relationalPortalJobsService must write PLACE-INV-QTR ref");
  assert.ok(relPortalSrc.includes('invoiceFrequency: hasQuarterlyPlaceholderOnPipe ? "quarterly" : "monthly"'), "confirmPortalJobDirect must pass quarterly frequency from PLACE-INV-QTR");

  const confirmJobSrc = readRel("pages/api/portal/confirm-job.js");
  assert.ok(confirmJobSrc.includes('invoiceFrequency: hasQuarterlyPlaceholderOnPipe ? "quarterly" : "monthly"'), "confirm-job must pass quarterly frequency from PLACE-INV-QTR");
});

test("Cat149.3: save-job delegates change_retainer_send_dates and change_retainer_monthly_amount with pure-relational CRM check and redaction", () => {
  const saveJobSrc = readRel("pages/api/portal/save-job.js");
  assert.ok(saveJobSrc.includes('bodyAction === "change_retainer_send_dates"'));
  assert.ok(saveJobSrc.includes('bodyAction === "change_retainer_monthly_amount"'));
  assert.ok(saveJobSrc.includes("_liveSessionUser: sessionUser"));
  assert.ok(saveJobSrc.includes("delete sanitized.newParentRowNum"));
  assert.ok(saveJobSrc.includes("delete sanitized.relabelledRows"));
  assert.ok(saveJobSrc.includes("delete sanitized.slotUpdates"));
  assert.ok(saveJobSrc.includes("loadTenantKeyInfo(auth.clientId)"));

  const modalSrc = readRel("components/RetainerChangeSendDatesModal.jsx");
  assert.ok(modalSrc.includes("useOptionalAppGlobals"));
  assert.ok(modalSrc.includes("usePortalApi = false"));
  assert.ok(modalSrc.includes('usePortalApi ? "/api/portal/save-job" : "/api/triage"'));
});

test("Cat149.4: Variable retainer display rate helper resolves current-month overrides", () => {
  const varJob = {
    isVariableRetainer: true,
    baseRevenue: 2000,
    baseDirectCosts: 500,
    varSeriesMonths: [
      { startDate: "2026-11-01", revNum: 2000, costsNum: 500 },
      { startDate: "2026-12-01", revNum: 3200, costsNum: 800 },
    ],
  };
  const dec = resolvePortalVariableRetainerDisplayRates(varJob, "2026-12-18");
  assert.equal(dec.displayRevenue, 3200);
  assert.equal(dec.displayDirectCosts, 800);
  assert.equal(dec.baseRevenue, 2000);
  assert.equal(dec.baseDirectCosts, 500);
  assert.equal(dec.isCurrentMonthOverride, true);
  assert.equal(dec.monthLabel, "Dec 2026");

  const nov = resolvePortalVariableRetainerDisplayRates(varJob, "2026-11-15");
  assert.equal(nov.displayRevenue, 2000);
  assert.equal(nov.isCurrentMonthOverride, false);
});

test("Cat149.5: PortalJobsView enforces Stage 7B forbidden-token ban and exposes unified retainer controls", () => {
  const src = (
    readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") +
    "\n" +
    fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") +
    "\n" +
    fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8") +
    "\n" +
    fs.readFileSync(path.join(process.cwd(), "components/portal/jobs/RetainerLifecycleSection.jsx"), "utf8")
  );
  assert.equal(
    /\b(parentRowNum|sheetRow|rowIndex|colLetter|colIndex|clientSheetId|masterSheetId|reconSheetId)\b/.test(src),
    false,
    "PortalJobsView must contain zero Stage 7B forbidden tokens"
  );
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(src), "PortalJobsView must contain zero decorative emojis");
  assert.ok(src.includes("portal-retainer-subfilters"));
  assert.ok(src.includes("Invoicing frequency"));
  assert.ok(src.includes("Quarterly invoices bill 3 × monthly revenue every 3 months"));
  assert.ok(src.includes("Change send dates"));
  assert.ok(src.includes("Split retainer"));
  assert.ok(src.includes("handleSplitFixedRetainer"));
  assert.ok(src.includes("/mo"));

  const salariesApiSrc = readRel("pages/api/portal/salaries.js");
  assert.ok(
    salariesApiSrc.includes("if (isSenior)") &&
      salariesApiSrc.includes("!isReadPreview && isReadOnlySession(sessionUser)"),
    "POST /api/portal/salaries must block Senior (Restricted) and read-only OTP sessions while allowing non-Senior ClientUsers"
  );
});
