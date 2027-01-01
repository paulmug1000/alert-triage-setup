import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const { mutateFYDataForScenarios, parseMoney } = await import("../../services/deepDiveHelper.js");
const { stripCurrency } = await import("../../utils/helpers.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

function buildMaskedSeniorActiveYear() {
  const monthLabels = [
    "Apr-26", "May-26", "Jun-26", "Jul-26", "Aug-26", "Sep-26",
    "Oct-26", "Nov-26", "Dec-26", "Jan-27", "Feb-27", "Mar-27",
  ];
  const rows = [];
  for (let i = 0; i <= 35; i++) {
    rows.push({
      label: `Row ${i}`,
      monthlyValues: new Array(12).fill("£0"),
      monthlyMath: new Array(12).fill(0),
      totalVal: "£0",
      totalMath: 0,
    });
  }
  const setSeries = (idx, label, arr) => {
    const tot = arr.reduce((a, b) => a + b, 0);
    rows[idx] = {
      label,
      monthlyValues: arr.map((v) => `£${Math.round(v).toLocaleString("en-GB")}`),
      monthlyMath: [...arr],
      totalVal: `£${Math.round(tot).toLocaleString("en-GB")}`,
      totalMath: tot,
    };
  };
  const setPctSeries = (idx, label, arr) => {
    rows[idx] = {
      label,
      monthlyValues: arr.map((v) => `${Math.round(v * 100)}%`),
      monthlyMath: [...arr],
      totalVal: `${Math.round((arr.reduce((a, b) => a + b, 0) / 12) * 100)}%`,
      totalMath: arr.reduce((a, b) => a + b, 0) / 12,
    };
  };
  const maskRow = (idx, label) => {
    rows[idx] = {
      label,
      monthlyValues: new Array(12).fill("—"),
      monthlyMath: new Array(12).fill(null),
      totalVal: "—",
      totalMath: null,
    };
  };

  // Revenue: 80k conf + 20k pipe + 0 NB = 100k/mo
  const conf = new Array(12).fill(80000);
  const pipe = new Array(12).fill(20000);
  const nb = new Array(12).fill(0);
  const totalRev = new Array(12).fill(100000);
  // Real staff del = 40k, other del exp = 10k -> totalCoS = 50k -> GP = 50k (50%)
  // Real staff nonDel = 20k, other nonDel exp = 10k -> totalOverheads = 30k (30%) -> OP = 20k (20%)
  const otherDelExp = new Array(12).fill(10000);
  const totalCoS = new Array(12).fill(50000);
  const gp = new Array(12).fill(50000);
  const otherNonDelExp = new Array(12).fill(10000);
  const totalOverheads = new Array(12).fill(30000);
  const op = new Array(12).fill(20000);

  setSeries(3, "Confirmed revenue", conf);
  setSeries(4, "Pipeline revenue", pipe);
  setSeries(5, "New business to find revenue", nb);
  setSeries(8, "Total revenue", totalRev);
  maskRow(11, "Staff costs - delivery");
  setSeries(12, "Other expenses - delivery", otherDelExp);
  setSeries(15, "Total costs of sale", totalCoS);
  setSeries(17, "Gross profit", gp);
  setPctSeries(19, "Gross profit margin %", new Array(12).fill(0.5));
  maskRow(22, "Staff costs - non-delivery");
  setSeries(23, "Other expenses - non-delivery", otherNonDelExp);
  setSeries(25, "Total overheads", totalOverheads);
  setSeries(29, "Operating profit", op);
  setPctSeries(31, "Operating profit %", new Array(12).fill(0.2));
  maskRow(33, "Staff costs to revenue %");

  return { monthLabels, rows };
}

test("FE-P-H1 (Scenarios runtime): Senior (Restricted) masked staff rows keep '—' and derive CoS/Overheads without payroll explosion", () => {
  const activeYear = buildMaskedSeniorActiveYear();
  const baseOutgoingsMeta = {
    makingUpCosPct: 0.5,
    profitShareSwitch: "Off",
    profitSharePct: 0,
    salariesDel: [],
    salariesNonDel: [],
    salaryDelRatio: [new Array(12).fill(0.6667)],
    makingUpCosBase: [new Array(12).fill(0)],
    profitShareBaseDel: [new Array(12).fill(0)],
    profitShareBaseNonDel: [new Array(12).fill(0)],
    makingUpCosHardZero: [new Array(12).fill(false)],
    directCostsAsContractors: [new Array(12).fill(0)],
  };

  // Zero-delta run must NOT overwrite '—' with '£0' or '0%'
  const zeroOut = mutateFYDataForScenarios(activeYear, {
    yearIndex: 1,
    isSenior: true,
    outgoingsMeta: baseOutgoingsMeta,
    jobs: [],
    adjs: {
      rev: new Array(12).fill(0),
      delStaff: new Array(12).fill(0),
      delExp: new Array(12).fill(0),
      nonDelStaff: new Array(12).fill(0),
      nonDelExp: new Array(12).fill(0),
      nbChecked: new Array(12).fill(true),
    },
    currencySymbol: "£",
    thousandsSeparator: ",",
  });

  assert.equal(zeroOut.rows[11].monthlyValues[0], "—");
  assert.equal(zeroOut.rows[11].totalVal, "—");
  assert.equal(zeroOut.rows[22].monthlyValues[0], "—");
  assert.equal(zeroOut.rows[22].totalVal, "—");
  assert.equal(zeroOut.rows[33].monthlyValues[0], "—");
  assert.equal(zeroOut.rows[33].totalVal, "—");
  assert.equal(zeroOut.rows[17].monthlyValues[0], "£50,000");
  assert.equal(zeroOut.rows[29].monthlyValues[0], "£20,000");

  // Uncheck a £20k pipeline job (all pipeline revenue in April): trueBaseCoS = 50k, targetCoS = 40k -> M=0 (not 40k explosion!)
  const disabledJobs = new Set([101]);
  const toggledOut = mutateFYDataForScenarios(activeYear, {
    yearIndex: 1,
    isSenior: true,
    disabledJobs,
    outgoingsMeta: baseOutgoingsMeta,
    jobs: [
      {
        id: 101,
        parentId: 101,
        revenue: "240000",
        startDate: "2026-04-01",
        endDate: "2027-03-31",
        likelihoodNum: 1,
      },
    ],
    adjs: {
      rev: new Array(12).fill(0),
      delStaff: new Array(12).fill(0),
      delExp: new Array(12).fill(0),
      nonDelStaff: new Array(12).fill(0),
      nonDelExp: new Array(12).fill(0),
      nbChecked: new Array(12).fill(true),
    },
    currencySymbol: "£",
    thousandsSeparator: ",",
  });

  // Total rev becomes 80k; CoS stays 50k (M=0 because trueBaseCoS=50k >= targetCoS=40k), so GP=30k, OP=0
  assert.equal(toggledOut.rows[8].monthlyValues[0], "£80,000");
  assert.equal(toggledOut.rows[15].monthlyValues[0], "£50,000");
  assert.equal(toggledOut.rows[17].monthlyValues[0], "£30,000");
  assert.equal(toggledOut.rows[29].monthlyValues[0], "£0");
  assert.equal(toggledOut.rows[11].monthlyValues[0], "—");
  assert.equal(toggledOut.rows[22].monthlyValues[0], "—");
  assert.equal(toggledOut.rows[33].monthlyValues[0], "—");
});

test("FE-P-H1 & FE-P-H3 (Budget & Variance views): pass isSenior, display '—' for redacted staff, and fix CSV export properties", () => {
  const portalIdx = readRel("pages/portal/index.jsx");
  assert.ok(portalIdx.includes("isSenior={isSeniorRestricted}"), "portal/index.jsx passes isSenior");

  const budView = readRel("components/portal/BudgetView.jsx") + "\n" + readRel("components/BudgetView.jsx");
  assert.ok(budView.includes("isStaffRedacted") && budView.includes("isSenior = false"), "Portal BudgetView checks isStaffRedacted");
  assert.ok(budView.includes('r.isRedacted ? "—"') || budView.includes('if (r.isRedacted)'), "Portal BudgetView renders/exports '—'");

  const budVar = readRel("components/portal/BudgetVarianceView.jsx");
  assert.ok(budVar.includes("isStaffRedacted") && budVar.includes("computeRowDisplay"), "BudgetVarianceView uses computeRowDisplay & isStaffRedacted");
  assert.ok(!budVar.includes("r.varPounds") && !budVar.includes("r.varPct") && !budVar.includes("r.actSum") && !budVar.includes("r.budSum"), "Broken CSV row property reads removed");

  const scenarios = readRel("components/portal/ScenariosView.jsx");
  const scenDualHelper = readRel("utils/scenarioDualDirectCostsHelper.js");
  assert.ok(scenarios.includes("isSenior: Boolean(isSenior)"), "ScenariosView forwards isSenior to mutateFYDataForScenarios");
  assert.ok(
    scenarios.includes("buildScenarioManualAdjRows(") &&
      scenDualHelper.includes('!isSenior ? [{ key: "delStaff"') &&
      scenDualHelper.includes('!isSenior ? [{ key: "nonDelStaff"'),
    "ScenariosView hides staff adjustment inputs for Senior"
  );
});

test("FE-P-H2, FE-P-H4, FE-P-H5: ContractorExpenseModal locks, PortalJobsView rollback, and EU currency parsing", () => {
  assert.equal(stripCurrency("€10.000,00", "."), "10000.00");
  assert.equal(stripCurrency("€1.250.000", "."), "1250000");
  assert.equal(parseMoney("€10.000,00", "."), 10000);
  assert.equal(parseMoney("£10,500.25", ","), 10500.25);

  const outView = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(outView.includes("isMonthLocked: isMonthLockedForNonAdmin"));
  assert.ok(outView.includes("isReadOnly={isReadOnly}"));
  assert.ok(outView.includes("isMonthLocked={Boolean(contractorModalConfig.isMonthLocked)}"));

  const modal = readRel("components/portal/ContractorExpenseModal.jsx");
  assert.ok(modal.includes("const isReadOnlyBlocked = Boolean(isReadOnly || isMonthLocked)"));
  assert.ok(modal.includes("const isSaveBlocked = isPaid || isReadOnlyBlocked"));
  assert.ok(modal.includes("parseMoney(amount, thousandsSeparator)"));
  assert.ok(!modal.includes('parseFloat(String(amount).replace(/[£$€'));

  const jobsView = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(jobsView.includes("removeRes.ok || !removeData?.success"), "Second save-job status verified before closing");
  assert.ok(!jobsView.includes("parseFloat(stripCurrency("), "All parseFloat(stripCurrency) calls replaced by parseMoney");
  assert.ok(!jobsView.includes("${currencySymbol}{formatSummaryNum"), "Broken template interpolation fixed");
});

test("FE-W-H1..H5: JobsView move check, retry-loop guards, recon error card, OutgoingsView rollback, sticky client resolution", () => {
  const jobsView = readRel("components/JobsView.jsx");
  const portalJobsView = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(jobsView.includes("<PortalJobsView"), "JobsView embeds unified PortalJobsView");
  assert.ok(portalJobsView.includes("!moveRes.ok || !moveData?.success"), "handleMoveInvoicesThenDelete / remove invoice aborts on failed move");
  assert.ok(jobsView.includes('typeof initialClient === "string"'));

  assert.ok(
    portalJobsView.includes('(j?.type || "Confirmed") !== sourceTab') &&
      portalJobsView.includes('(j.type || "Confirmed") !== sourceTab'),
    "Move and bulk-delete target candidates restricted to sourceTab"
  );

  const year0 = readRel("components/Year0EditView.jsx");
  assert.ok(year0.includes("dividendDetectAttemptedKeyRef"), "Year0EditView prevents infinite detect_dividends retry loop");

  const wb = readRel("components/CashflowWorkbenchView.jsx");
  assert.ok(wb.includes("autoProvisionAttemptedKeyRef"), "CashflowWorkbenchView prevents infinite ensure_recon_tab retry loop");
  assert.ok(wb.includes("Try again"), "CashflowWorkbenchView provides manual retry button on tabError");

  const recon = readRel("components/CashflowReconTab.jsx");
  assert.ok(recon.includes(") : loading ? (") && recon.includes(") : !reconData ? ("), "CashflowReconTab separates error retry UI from spinner");

  const outView = readRel("components/portal/PortalOutgoingsView.jsx");
  const outExt = readRel("components/outgoings/ContractorsRoleExtensions.jsx");
  assert.ok(outView.includes("setSelectedContractorBillKeys") && outView.includes("if (res?.success)"), "PortalOutgoingsView preserves selected inbox bills on placement error");
  assert.ok(outExt.includes("new AbortController()") && !outExt.includes("client.clientSheetId)"), "ContractorsRoleExtensions guards placement timeout and uses semantic clientId");

  const triage = readRel("pages/triage.jsx");
  assert.ok(triage.includes("resolveFullClient({ clientName: clientName.trim() })"), "handleNavBudget resolves full client object");
  assert.ok(!triage.includes("setEditStickyClient(clientName.trim())"));

  for (const p of ["components/OutgoingsView.jsx", "components/InvoicesView.jsx"]) {
    assert.ok(readRel(p).includes('typeof initialClient === "string"'), `${p} handles string initialClient safely`);
  }
});

test("FE-W-H6 & FE-W-H7: Request-sequence guards across workspaces & enforced isAdmin/readOnly guards", () => {
  for (const p of [
    "components/ExpensesView.jsx",
    "components/NBToFindView.jsx",
    "components/BudgetView.jsx",
    "components/CashEditView.jsx",
    "components/VATView.jsx",
    "components/CashflowReconTab.jsx",
  ]) {
    const src = readRel(p);
    assert.ok(src.includes("ReqSeqRef"), `${p} has monotonic request sequence ref`);
  }

  const cashEdit = readRel("components/CashEditView.jsx");
  assert.ok(cashEdit.includes("pendingClientRef"), "CashEditView flushes pending batch against captured outgoing client");
  assert.ok(cashEdit.includes("const readOnly = !isAdmin"), "CashEditView passes readOnly = !isAdmin to CashRow and CellNoteModal");
  assert.ok(cashEdit.includes("if (!isAdmin) return"), "CashEditView enforces !isAdmin in key/double-click/drag/commit handlers");

  const budEdit = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  assert.ok(budEdit.includes("if (!isAdmin) return null;"), "BudgetView gates getEditableOpts by isAdmin");
  assert.ok(budEdit.includes("{isAdmin && r.isEditable &&"), "BudgetView gates Spread button & Editable badge by isAdmin");
  assert.ok(budEdit.includes("isAdmin && isEditingCosTarget"), "BudgetView gates CoS target editor by isAdmin");

  const engine = readRel("hooks/useTriageEngine.js");
  assert.ok(engine.includes("selectClientSeqRef") && engine.includes("selectAlertSeqRef"), "useTriageEngine guards selectClient/selectAlert");
});

test("FE-M-H4..H7: PushOutgoingsTab banner & keys, SnoozedAlertsTabView sanitization & unsnooze check, UnevenSplitModal & Outgoings modals", () => {
  const pushTab = readRel("components/PushOutgoingsTab.jsx");
  assert.ok(pushTab.includes("{ keepStatus = false }"), "loadPlCompData supports keepStatus");
  assert.ok(pushTab.includes("{ keepStatus: true }"), "Push/Pull preserve status banner across reload");
  assert.ok(!pushTab.includes("currentChecked[colLetter]") && !pushTab.includes("key={pm.colLetter}"), "No stripped colLetter indexing or keys");

  const snoozed = readRel("components/alerts/SnoozedAlertsTabView.jsx");
  assert.ok(snoozed.includes("sanitizeSpreadsheetTerms(stripRowInfo("), "SnoozedAlertsTabView routes non-admin strings through sanitizeSpreadsheetTerms(stripRowInfo(...))");
  assert.ok(snoozed.includes("if (!res.ok || !data?.success)") && snoozed.includes("catch (err)"), "SnoozedAlertsTabView checks unsnooze response & catches errors");

  const split = readRel("components/UnevenSplitModal.jsx");
  assert.ok(split.includes("if (isActive && validationError) return;"), "UnevenSplitModal only blocks Save on client validationError");
  assert.ok(split.includes("disabled={saving || (isActive && !!validationError)}"));
  assert.ok(split.includes("sanitizeSpreadsheetTerms(rawMsg)"), "UnevenSplitModal sanitizes serverError for non-admins");

  const editModal = readRel("components/OutgoingsEditModal.jsx");
  assert.ok(editModal.includes("const ok = await updateCell(") && editModal.includes("if (ok === false)"), "OutgoingsEditModal checks updateCell/batch return");

  const estModal = readRel("components/OutgoingsEstimateModal.jsx");
  assert.ok(estModal.includes("isValidPositiveAmount") && estModal.includes("if (ok === false)"), "OutgoingsEstimateModal enforces amount > 0 & checks updateCell return");
  assert.ok(estModal.includes("if (e.target === e.currentTarget && !saving) onClose()"), "Backdrop click blocked while saving");
});
