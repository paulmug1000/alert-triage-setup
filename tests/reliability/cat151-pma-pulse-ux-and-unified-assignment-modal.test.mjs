import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

function loadJsxModule(absPath, mocks = {}) {
  const cache = new Map();
  const load = (filePath) => {
    const resolved = path.resolve(filePath);
    if (cache.has(resolved)) return cache.get(resolved).exports;
    const src = fs.readFileSync(resolved, "utf8");
    const { outputText } = ts.transpileModule(src, {
      fileName: resolved,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
    });
    const mod = { exports: {} };
    cache.set(resolved, mod);
    const localRequire = (spec) => {
      if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
      if (spec.startsWith(".")) {
        const base = path.resolve(path.dirname(resolved), spec);
        for (const cand of [base, `${base}.js`, `${base}.jsx`]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            return cand.endsWith(".jsx") ? load(cand) : require(cand);
          }
        }
      }
      return require(spec);
    };
    const fn = new Function("exports", "require", "module", "__filename", "__dirname", outputText);
    fn(mod.exports, localRequire, mod, resolved, path.dirname(resolved));
    return mod.exports;
  };
  return load(absPath);
}

test("Cat151.1: NavShell shows Pass-through costs when no client is selected (and hides Contractors for Pass-through clients), and OutgoingsView filters client picker by mode", () => {
  const navSrc = readRel("components/NavShell.jsx");
  assert.ok(
    navSrc.includes("const showContractorsNav = matchedContextClient?.wave10DirectCostsActive") &&
      navSrc.includes("? Boolean(matchedContextClient.useDirectContractorCosts)") &&
      navSrc.includes(': !matchedContextClient || effectiveContextDcMode !== "Pass-through";') &&
      navSrc.includes("const showPassThroughNav = matchedContextClient?.wave10DirectCostsActive") &&
      navSrc.includes("? Boolean(matchedContextClient.useDirectPassthroughCosts)") &&
      navSrc.includes(': !matchedContextClient || effectiveContextDcMode === "Pass-through";'),
    "NavShell must compute showContractorsNav and showPassThroughNav symmetrically (Wave 10 dual-mode aware)"
  );

  const outWrapSrc = readRel("components/OutgoingsView.jsx");
  assert.ok(
    outWrapSrc.includes("const selectorClients = useMemo(") &&
      outWrapSrc.includes("clients={selectorClients}") &&
      outWrapSrc.includes('"Costs to assign"'),
    "OutgoingsView must filter EditClientSelector clients by directCostsMode and label Pass-through flags cleanly"
  );
});

test("Cat151.2: All 7 PMA Data wrappers provide a title-bar headerActionsEl portal slot and all 7 shared Portal*Views portal toolbar icons without duplicate Refresh buttons", () => {
  const pmaWrappers = [
    "components/JobsView.jsx",
    "components/OutgoingsView.jsx",
    "components/InvoicesView.jsx",
    "components/SalariesView.jsx",
    "components/CommissionsView.jsx",
    "components/ExpensesView.jsx",
    "components/NBToFindView.jsx",
  ];
  for (const rel of pmaWrappers) {
    const src = readRel(rel);
    assert.ok(
      src.includes("data-pma-header-actions=\"true\"") && src.includes("pmaHeaderActionsEl="),
      `${rel} must expose data-pma-header-actions slot and pass pmaHeaderActionsEl`
    );
  }

  for (const rel of ["components/InvoicesView.jsx", "components/NBToFindView.jsx"]) {
    const src = readRel(rel);
    assert.equal(src.includes('Refreshing..." : "Refresh"'), false, `${rel} must remove duplicate outer Refresh text button`);
  }

  const sharedPortalViews = [
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/PortalCommissionsView.jsx",
    "components/portal/PortalNBToFindView.jsx",
  ];
  for (const rel of sharedPortalViews) {
    const src = readRel(rel);
    assert.ok(
      src.includes("createPortal") && src.includes("pmaHeaderActionsEl"),
      `${rel} must accept pmaHeaderActionsEl and render toolbar controls via createPortal`
    );
  }

  const portalJobs = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(
    portalJobs.includes("{embedded && !pmaHeaderActionsEl && renderToolbarUtilityControls()}"),
    "PortalJobsView must not duplicate embedded toolbar controls when portaled into PMA header"
  );
  const portalNb = readRel("components/portal/PortalNBToFindView.jsx");
  assert.ok(
    portalNb.includes('{surface === "pma" && !pmaHeaderActionsEl && ('),
    "PortalNBToFindView must not duplicate CSV/Notes buttons when portaled into PMA header"
  );
});

test("Cat151.3: SalariesView width is 1400px, duplicate Dividends FY selector is hidden, and SalariesPayrollBreakdownTable computes all 7 payroll columns accurately", async () => {
  const salWrap = readRel("components/SalariesView.jsx");
  assert.ok(salWrap.includes('maxWidth: "1400px"'), "SalariesView must align outer maxWidth to 1400px");

  const portalOut = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    portalOut.includes("controlledSelectedYear === null || controlledSelectedYear === undefined"),
    "PortalOutgoingsView must hide embedded FY selector when controlledSelectedYear is provided"
  );

  const portalSal = readRel("components/portal/PortalSalariesView.jsx");
  assert.ok(
    portalSal.includes('{ key: "breakdown", label: "Payroll breakdown" }') &&
      portalSal.includes("(salariesViewMode === \"monthly\" || salariesViewMode === \"breakdown\")") &&
      !portalSal.includes('aria-label="Previous year"'),
    "PortalSalariesView must expose Payroll breakdown pill, fetch matrix for breakdown mode, and avoid top FY selector"
  );

  const salariesPeriodUtils = await import("../../utils/salariesPeriodUtils.js");
  const { buildPayrollBreakdownViewModel } = loadJsxModule(
    path.join(ROOT, "components/salaries/SalariesPayrollBreakdownTable.jsx"),
    { "../../utils/salariesPeriodUtils": salariesPeriodUtils }
  );
  const fyMonths = [
    {
      label: "Apr 26",
      isoMonth: "2026-04",
      isActualMonth: true,
      employeeAmounts: [
        {
          employeeUuid: "emp-1",
          name: "Alice Smith",
          role: "Director",
          deliveryPct: "50%",
          isActual: true,
          numeric: {
            salary: 5000,
            eeNic: 300,
            erNic: 600,
            studentLoan: 100,
            eePension: 200,
            erPension: 150,
            paye: 800,
            netPayment: 3600,
          },
        },
      ],
    },
    {
      label: "May 26",
      isoMonth: "2026-05",
      isActualMonth: false,
      employeeAmounts: [
        {
          employeeUuid: "emp-1",
          name: "Alice Smith",
          role: "Director",
          deliveryPct: "50%",
          isActual: false,
          numeric: {
            salary: 5000,
            eeNic: 300,
            erNic: 600,
            studentLoan: 0,
            eePension: 200,
            erPension: 150,
            paye: 800,
            netPayment: 3700,
          },
        },
      ],
    },
  ];
  const employees = [{ employeeUuid: "emp-1", name: "Alice Smith", role: "Director", deliveryPct: "50%", isFormer: false }];

  const single = buildPayrollBreakdownViewModel({ fyMonths, selectedMonthKey: "2026-04", employees });
  assert.equal(single.rows.length, 1);
  assert.equal(single.totals.salary, 5000);
  assert.equal(single.totals.eeNic, 300);
  assert.equal(single.totals.erNic, 600);
  assert.equal(single.totals.studentLoan, 100);
  assert.equal(single.totals.eePension, 200);
  assert.equal(single.totals.erPension, 150);
  assert.equal(single.totals.paye, 800);
  assert.equal(single.totals.netPayment, 3600);
  assert.equal(single.totals.employerCost, 5750);
  assert.equal(single.totalDueHmrc, 1800);
  assert.equal(single.totalPension, 350);
  assert.equal(single.rows[0].status, "actual");

  const fy = buildPayrollBreakdownViewModel({ fyMonths, selectedMonthKey: "fy", employees });
  assert.equal(fy.isFyTotal, true);
  assert.equal(fy.totals.salary, 10000);
  assert.equal(fy.totals.employerCost, 11500);
  assert.equal(fy.totals.netPayment, 7300);
  assert.equal(fy.rows[0].status, "mixed");

  // Ensure delivery % and role fall back to employee.cells[6] / cells[1] just like SalariesMonthlyMatrix
  const cellFallback = buildPayrollBreakdownViewModel({
    fyMonths: [
      {
        label: "Apr 26",
        isoMonth: "2026-04",
        isActualMonth: true,
        employeeAmounts: [
          { employeeUuid: "emp-2", name: "Bob Jones", isActual: true, numeric: { salary: 4000, eeNic: 200, erNic: 400, studentLoan: 0, eePension: 150, erPension: 120, paye: 500, netPayment: 3150 } },
        ],
      },
    ],
    selectedMonthKey: "2026-04",
    employees: [{ employeeUuid: "emp-2", name: "Bob Jones", cells: ["Bob Jones", "Engineer", "", "", "", "", "75%"] }],
  });
  assert.equal(cellFallback.rows[0].role, "Engineer");
  assert.equal(cellFallback.rows[0].deliveryPct, "75%");
});

test("Cat151.4: Contractors Making up CoS zero months is aligned inside the table and hidden at 0%; unassigned items are excluded from main tables", () => {
  const extSrc = readRel("components/outgoings/ContractorsRoleExtensions.jsx");
  assert.ok(
    extSrc.includes("export function MakingUpCosInlineTargetEditor") &&
      extSrc.includes("export function MakingUpCosZeroMonthsTableRow") &&
      extSrc.includes("making-up-cos-zero-months-row"),
    "ContractorsRoleExtensions must export aligned MakingUpCosZeroMonthsTableRow and inline target editor"
  );

  const portalOut = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    portalOut.includes("canManageMakingUpCos && makingUpCosRow.targetPct > 0") &&
      portalOut.includes("<MakingUpCosZeroMonthsTableRow") &&
      portalOut.includes("canManageMakingUpCos && !(makingUpCosRow?.targetPct > 0)"),
    "PortalOutgoingsView must render zero-months table sub-row only when targetPct > 0"
  );

  const portalDc = readRel("components/portal/PortalDirectCostsView.jsx");
  assert.ok(
    portalDc.includes("const assignedTableItems = useMemo(") &&
      portalDc.includes("filterAndSortPortalDirectCosts(assignedTableItems,") &&
      !portalDc.includes("Unassigned ({filterCounts.unassigned})"),
    "PortalDirectCostsView must exclude unassigned rows from main table and remove Unassigned filter pill"
  );

  const portalInv = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(
    portalInv.includes("const assignedTableInvoices = useMemo(") &&
      portalInv.includes("filterAndSortPortalInvoices(assignedTableInvoices,") &&
      !portalInv.includes("Unassigned ({filterCounts.unassigned})"),
    "PortalInvoicesView must exclude unassigned rows from main table and remove Unassigned filter pill"
  );
});

test("Cat151.5: All KPI card screens use uniform Commissions-height compact styling without minHeight 96px", () => {
  const kpiFiles = [
    "components/portal/PortalCommissionsView.jsx",
    "components/portal/PortalNBToFindView.jsx",
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
    "components/portal/PipelineTrendsSection.jsx",
    "components/portal/CashflowView.jsx",
  ];
  for (const rel of kpiFiles) {
    const src = readRel(rel);
    const kpiStart = src.indexOf("portal-kpi-grid");
    const kpiSlice = kpiStart !== -1 ? src.slice(kpiStart, kpiStart + 4000) : src;
    assert.ok(src.includes('padding: "10px 14px"'), `${rel} must use 10px 14px KPI card padding`);
    assert.equal(src.includes('minHeight: "96px"'), false, `${rel} must not hardcode minHeight: 96px`);
    assert.equal(kpiSlice.includes('fontSize: "1.35rem"'), false, `${rel} must standardize KPI value fontSize to 1.3rem`);
  }
});

test("Cat151.6: Unified UnassignedItemsModal, Jobs-format OptionAJobAssignModal, and lightweight AlertUnassignedModalHost satisfy UX, performance, Escape, and Rule 11 guards", () => {
  const modalSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  assert.ok(modalSrc.includes("useModalEscape("), "UnassignedItemsModal must wire useModalEscape");
  assert.equal(/backdropFilter/.test(modalSrc), false, "UnassignedItemsModal must not use backdropFilter blur");
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(modalSrc), false, "UnassignedItemsModal must contain zero decorative emojis");
  assert.ok(modalSrc.includes("Potential match"), "UnassignedItemsModal must label suggestions 'Potential match'");
  assert.ok(
    modalSrc.includes("Assign to monthly contractor") && modalSrc.includes("Assign to a job"),
    "UnassignedItemsModal must provide both Contractor placement destinations"
  );
  assert.ok(modalSrc.includes('formatInvoiceDateDdMmmYy') && modalSrc.includes('replace(/^0(\\d-)/, "$1")'), "UnassignedItemsModal must format dates as d-Mmm-yy");

  const pickerSrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  assert.equal(/backdropFilter/.test(pickerSrc), false, "OptionAJobAssignModal must not use backdropFilter blur");
  assert.ok(
    pickerSrc.includes("Show jobs with ${currencySymbol}0 remaining") &&
      pickerSrc.includes("Show completed jobs") &&
      pickerSrc.includes("Potential match") &&
      pickerSrc.includes("remainingAmount > 0.005") &&
      pickerSrc.includes("<table"),
    "OptionAJobAssignModal must render Jobs-format table filtered to remaining > 0 with toggle and Potential match badge"
  );

  const globalsSrc = readRel("hooks/useAppGlobals.js");
  assert.ok(
    globalsSrc.includes("pauseBackgroundPreload") && globalsSrc.includes("resumeBackgroundPreload"),
    "useAppGlobals must expose pauseBackgroundPreload and resumeBackgroundPreload"
  );

  const hostSrc = readRel("components/inbox/AlertUnassignedModalHost.jsx");
  assert.ok(
    hostSrc.includes("pauseBackgroundPreload") &&
      hostSrc.includes("resumeBackgroundPreload") &&
      hostSrc.includes("<UnassignedItemsModal"),
    "AlertUnassignedModalHost must pause background preloads and render UnassignedItemsModal directly"
  );

  const triageSrc = readRel("pages/triage.jsx");
  assert.ok(
    triageSrc.includes("<AlertUnassignedModalHost") &&
      !triageSrc.includes('backdropFilter: "blur(3px)"'),
    "pages/triage.jsx must mount AlertUnassignedModalHost without full-viewport backdrop blur"
  );
});

test("Cat151.7: v2.921 polish — Salaries breakdown hides FY bar, bottom padding, Outgoings button order & label, NB mode confirm dialog, and demo pass-through supplier format", async () => {
  const { registerHooks } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !path.extname(specifier) &&
        context.parentURL?.startsWith("file:") &&
        !context.parentURL.includes("/node_modules/")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
        if (fs.existsSync(jsCandidate)) {
          return nextResolve(pathToFileURL(jsCandidate).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });

  // 1. Salaries Payroll breakdown hides separate FY tablist and uses optgroup across FYs
  const bdSrc = readRel("components/salaries/SalariesPayrollBreakdownTable.jsx");
  assert.equal(bdSrc.includes('aria-label="Financial year"'), false, "Payroll breakdown must hide separate FY selector bar");
  assert.ok(
    bdSrc.includes("<optgroup") && bdSrc.includes("total (all 12 months)"),
    "Payroll breakdown month dropdown must group months across FYs with optgroup and FY total options"
  );

  // 2. Bottom white space across Pulse Portal & all 10 PMA Data screen wrappers
  const portalShellSrc = readRel("components/portal/PortalShell.jsx");
  assert.ok(
    portalShellSrc.includes('padding: "1.5rem 2rem 6.5rem"') &&
      portalShellSrc.includes("padding: 0.75rem 1rem 4.5rem !important;"),
    "PortalShell must provide generous bottom whitespace on desktop and mobile"
  );
  for (const rel of [
    "components/SalariesView.jsx",
    "components/CommissionsView.jsx",
    "components/ExpensesView.jsx",
    "components/NBToFindView.jsx",
    "components/JobsView.jsx",
    "components/OutgoingsView.jsx",
    "components/InvoicesView.jsx",
    "components/BudgetView.jsx",
    "components/CashEditView.jsx",
    "components/VATView.jsx",
  ]) {
    const src = readRel(rel);
    assert.ok(src.includes("110px"), `${rel} must include 110px bottom whitespace padding`);
  }

  // 3. Contractors & Expenses toolbar button ordering and Collapse all categories label
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const expAddIdx = outSrc.indexOf("Add new expense category");
  assert.ok(expAddIdx !== -1, "Expenses Add new expense category button must exist");
  const expAfterAdd = outSrc.slice(expAddIdx, expAddIdx + 400);
  assert.ok(expAfterAdd.includes("renderShowUnusedPill()"), "Expenses Show unused must sit to the right of Add new expense category");

  const manageCatsIdx = outSrc.indexOf("Manage categories");
  assert.ok(manageCatsIdx !== -1, "Contractors Manage categories button must exist");
  const afterManageCats = outSrc.slice(manageCatsIdx, manageCatsIdx + 1200);
  assert.ok(afterManageCats.includes("renderShowUnusedPill()"), "Contractors Show unused must sit to the right of Manage categories");
  assert.ok(
    outSrc.includes('"Expand all categories" : "Collapse all categories"'),
    "Contractors collapse button must use sentence-case 'Collapse all categories' / 'Expand all categories'"
  );

  // 4. NB to find 3-way mode switch confirmation dialog
  const nbModalsSrc = readRel("components/nbtofind/NBToFindModals.jsx");
  assert.ok(
    nbModalsSrc.includes("export function NBModeSwitchConfirmModal") &&
      nbModalsSrc.includes("MODAL_ESCAPE_PRIORITY.CONFIRM") &&
      nbModalsSrc.includes("Do you want to switch to this calculation mode?"),
    "NBModeSwitchConfirmModal must be exported with CONFIRM escape priority and clear confirmation prompt"
  );
  const nbViewSrc = readRel("components/portal/PortalNBToFindView.jsx");
  assert.ok(
    nbViewSrc.includes("setPendingModeSwitch(targetMode)") &&
      nbViewSrc.includes("<NBModeSwitchConfirmModal"),
    "PortalNBToFindView must open NBModeSwitchConfirmModal instead of switching immediately"
  );

  // 5. Demo client pass-through supplier/description parsing & month-keyed bill IDs
  const { generateDemoClientDataset } = await import("../../services/demoClients/demoClientDataGenerator.js");
  const { extractDirectCostVendorInfo } = await import("../../services/deepDiveHelper.js");
  const ayefour = generateDemoClientDataset({
    clientId: "28f2da61-4040-467c-a380-90538078f8ef",
    clientName: "Ayefour Design",
    tenantKeyInfo: {
      fy_start_date: "1-Apr-2025",
      fy_count: 3,
      revenue_or_income_mode: "Income",
      direct_costs_mode: "Pass-through",
      cashflow_contractors_method: "Cell values",
      making_up_cos_pct: 0.5,
      profit_share_pct: 0.1,
      vat_rate: 0.2,
      vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
      vat_payment_scheme: "Accrual",
      tax_payment_method: "Standard",
      corporation_tax_rate: 0.25,
    },
    nowDate: new Date("2026-12-18T12:00:00Z"),
    mode: "full_rebuild",
  });
  const jobsById = new Map(ayefour.jobs.map((j) => [j.id, j]));
  const dcRows = ayefour.jobExpenses || [];
  assert.ok(dcRows.length > 0, "Ayefour Design demo dataset must include pass-through direct cost rows");
  const seenBillIds = new Set();
  for (const row of dcRows) {
    const job = jobsById.get(row.job_id);
    const parsed = extractDirectCostVendorInfo({ description: row.description }, true);
    assert.ok(parsed.hasVendor && parsed.vendor && !/pass-through|direct cost/i.test(parsed.vendor), `Expected real demo supplier, got: ${parsed.vendor}`);
    assert.ok(parsed.billDesc && !/pass-through|direct cost/i.test(parsed.vendor), `Expected work description, got: ${parsed.billDesc}`);
    if (job?.customer_name) {
      assert.notEqual(
        parsed.billDesc.trim().toLowerCase(),
        String(job.customer_name).trim().toLowerCase(),
        "Demo pass-through description must not use the assigned job's customer name"
      );
    }
    const extId = String(row.external_app_id || "");
    if (extId.startsWith("BILL-")) {
      assert.match(extId, /^BILL-\d{6}-\d+$/, `Real demo bill ID should be month-keyed, got: ${extId}`);
      assert.equal(seenBillIds.has(extId), false, `Duplicate demo bill ID detected: ${extId}`);
      seenBillIds.add(extId);
    }
  }
});

test("Cat151.8: v2.923 — extendSalariesDataFromSeries multi-FY horizon, standard < FY27 > selector, and 12-month Use NB to find? row", async () => {
  const { extendSalariesDataFromSeries } = await import("../../services/metricSeriesService.js");

  const calMonths = [];
  for (let i = 0; i < 60; i++) {
    const dt = new Date(Date.UTC(2025, 3 + i, 1));
    calMonths.push({ ym: `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}` });
  }
  const baseMonths = calMonths.slice(0, 36).map((m, idx) => ({
    monthIndex: idx,
    fyIndex: Math.floor(idx / 12),
    fyLabel: `FY${26 + Math.floor(idx / 12)}`,
    label: `M${idx + 1}`,
    isoMonth: m.ym,
    isActualMonth: idx === 0,
    colTotals: { all: ["£1,000.00", "£0.00", "£0.00", "£0.00", "£0.00", "£0.00", "£0.00"], delivery: [], nonDelivery: [] },
    summary: { totalLeavingBankPayroll: "£1,000.00" },
    summaryNum: { totalDeliveryStaffCostPostEA: 500, totalNonDeliveryStaffCostPostEA: 500 },
    employeeAmounts: [{ employeeUuid: "emp-1", name: "Alice", isActual: idx === 0, numeric: { salary: 1000, eeNic: 0, erNic: 0, studentLoan: 0, eePension: 0, erPension: 0, paye: 0, netPayment: 1000 } }],
  }));
  const baseSalariesData = {
    success: true,
    defaultMonthIndex: 20,
    employees: [{ employeeUuid: "emp-1", sheetRow: 4, name: "Alice", role: "Director", deliveryPct: "50%", isSystemCommissionRow: false }],
    months: baseMonths,
  };
  const monthlyRollups = calMonths.map((m, idx) => ({
    ym: m.ym,
    totals: { salary: 2000 + idx, ee_nic: 100, er_nic: 200, student_loan: 0, ee_pension: 80, er_pension: 60, paye: 300 },
    deliveryTotals: { salary: 1000, ee_nic: 50, er_nic: 100, student_loan: 0, ee_pension: 40, er_pension: 30, paye: 150 },
    nonDeliveryTotals: { salary: 1000 + idx, ee_nic: 50, er_nic: 100, student_loan: 0, ee_pension: 40, er_pension: 30, paye: 150 },
    grossStaffCost: 2260 + idx,
    eaAvailable: 0,
    eaClaimed: 0,
    erNicPayable: 200,
    netDeliveryStaffCost: 1130,
    netNonDeliveryStaffCost: 1130 + idx,
    statutoryRecoveryClaimed: 0,
    hmrcPayable: 600,
    netPayCash: 1520 + idx,
    hmrcCash: 600,
    pensionCash: 140,
    totalSalariesCash: 2260 + idx,
  }));
  const series = {
    fyCount: 5,
    bridgeOffsetYears: 0,
    fyCalendar: { months: calMonths },
    salariesResult: {
      monthlyRollups,
      employeeBreakdowns: [
        {
          id: "emp-1",
          employeeName: "Alice",
          months: calMonths.map((m, idx) => ({
            ym: m.ym,
            effective: { salary: 2000 + idx, ee_nic: 100, er_nic: 200, student_loan: 0, ee_pension: 80, er_pension: 60, paye: 300 },
            forecast: { hasSalaryIncrease: false },
          })),
        },
      ],
    },
    outgoingsResult: {},
  };

  const extended = extendSalariesDataFromSeries(series, baseSalariesData);
  assert.equal(extended.months.length, 60, "Extended salaries payload must contain all 60 months (5 FYs)");
  assert.equal(extended.horizonFyCount, 5);
  assert.equal(extended.defaultMonthIndex, 20);
  // Bridge month preserved verbatim
  assert.equal(extended.months[0].isActualMonth, true);
  assert.equal(extended.months[0].employeeAmounts[0].numeric.salary, 1000);
  // Extended FY5 month synthesized cleanly
  const m59 = extended.months[59];
  assert.equal(m59.isExtendedHorizonMonth, true);
  assert.equal(m59.fyLabel, "FY30");
  assert.equal(m59.employeeAmounts[0].numeric.salary, 2059);
  assert.equal(m59.employeeAmounts[0].numeric.netPayment, 1579);
  assert.equal(m59.summaryNum.totalCostBeforeEA, 2319);
  // Base object never mutated
  assert.equal(baseSalariesData.months.length, 36);

  // SalariesMonthlyMatrix uses standard < FY.. > arrows and PortalSalariesView syncs FY index
  const matrixSrc = readRel("components/salaries/SalariesMonthlyMatrix.jsx");
  assert.ok(
    matrixSrc.includes('aria-label="Previous year"') &&
      matrixSrc.includes('aria-label="Next year"') &&
      matrixSrc.includes("controlledSelectedFyIdx") &&
      !matrixSrc.includes('aria-label="Financial year"'),
    "SalariesMonthlyMatrix must replace pill bar with standard < FY > arrow selector and support controlledSelectedFyIdx"
  );
  const salViewSrc = readRel("components/portal/PortalSalariesView.jsx");
  assert.ok(
    salViewSrc.includes("controlledSelectedFyIdx={Math.max(0, selectedYear - 1)}") &&
      salViewSrc.includes("onChangeSelectedFyIdx={(idx) => setSelectedYear(idx + 1)}"),
    "PortalSalariesView must sync SalariesMonthlyMatrix FY index with selectedYear"
  );

  // PortalNBToFindView renders 12-month Use NB to find? switch row and removes single-month subbar checkbox
  const nbViewSrc = readRel("components/portal/PortalNBToFindView.jsx");
  assert.ok(
    nbViewSrc.includes("Use NB to find?") &&
      nbViewSrc.includes('role="switch"') &&
      !nbViewSrc.includes("<span>Include {monthLbl}</span>"),
    "PortalNBToFindView must render 12-month Use NB to find? toggle row and remove single-month checkbox"
  );
});

test("Cat151.9: Shared Portal/PMA Data views have zero toolbar pencil Edit buttons", () => {
  const sharedViews = [
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/PortalCommissionsView.jsx",
    "components/portal/PortalNBToFindView.jsx",
  ];
  for (const rel of sharedViews) {
    const src = readRel(rel);
    assert.ok(!src.includes("onClick={handleStartEdit}"), `${rel} must not contain a toolbar handleStartEdit button`);
    assert.ok(!src.includes("M18.5 2.5a2.121"), `${rel} must not render the toolbar Edit pencil icon`);
    assert.ok(!src.includes('title="Edit salaries"'), `${rel} must not render an Edit salaries toolbar button`);
    assert.ok(!src.includes("Edit ${pageTitle.toLowerCase()}"), `${rel} must not render an Edit outgoings toolbar button`);
  }
});

test("Cat151.10: MonthlyContractorCostsGrid model, modal wiring, hygiene, and direct-costs _schemaV alignment", () => {
  const { buildMonthlyContractorCostsGridModel, scoreMonthlyContractorMatch } = loadJsxModule(
    path.join(ROOT, "components/inbox/MonthlyContractorCostsGrid.jsx")
  );

  // Build 24 months across 2 FYs (Apr 25 -> Mar 26, Apr 26 -> Mar 27)
  const makeMonths = (startYear) => {
    const labels = ["Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar"];
    return labels.map((lbl, idx) => {
      const m1 = ((idx + 3) % 12) + 1;
      const yr = m1 >= 4 ? startYear : startYear + 1;
      const ym = `${yr}-${String(m1).padStart(2, "0")}`;
      return { ym, label: `${lbl} ${String(yr).slice(-2)}`, isReconciled: startYear === 2025 && idx < 6 };
    });
  };
  const months = [...makeMonths(2025), ...makeMonths(2026)];

  const contractors = [
    {
      outgoingItemUuid: "c-header",
      name: "Design",
      rowType: "header",
      isCategoryHeader: true,
    },
    {
      outgoingItemUuid: "c-acme",
      name: "Acme Design",
      categoryName: "Design",
      amountsByYm: { "2026-04": 2500, "2026-05": 1500 },
      blocksByYm: {
        "2026-04": [{ appId: "PLACE-CON-1", amount: "2500", description: "Placeholder", status: "Placeholder" }],
        "2026-05": [{ appId: "BILL-1", amount: "1500", description: "Invoice", status: "Received" }],
      },
    },
    {
      outgoingItemUuid: "c-fallback-alloc",
      name: "Beta Dev",
      categoryName: "Development",
      rawAllocations: { 2: [1000, 0, 2000, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      blocksByYm: {},
    },
    {
      outgoingItemUuid: "c-fallback-blocks",
      name: "Gamma Studio",
      categoryName: "Design",
      blocksByYm: {
        "2026-06": [{ appId: "BILL-2", amount: "800", description: "Sprint", status: "Paid" }],
      },
    },
    {
      outgoingItemUuid: "c-zero-selected",
      name: "Delta Zero",
      categoryName: "Ops",
      amountsByYm: {},
      blocksByYm: {},
    },
    {
      outgoingItemUuid: "c-zero-match",
      name: "Zeta Consulting",
      categoryName: "Ops",
      amountsByYm: {},
      blocksByYm: {},
    },
    {
      outgoingItemUuid: "c-zero-hidden",
      name: "Omega Idle",
      categoryName: "Ops",
      amountsByYm: {},
      blocksByYm: {},
    },
  ];

  assert.equal(scoreMonthlyContractorMatch("Acme Design", "Acme Design Ltd"), 85);
  assert.equal(scoreMonthlyContractorMatch("Acme Design", "Acme Design"), 100);
  assert.equal(scoreMonthlyContractorMatch("Omega Idle", "Zeta Consulting Ltd"), 0);

  // FY clamping + multi-FY chunking (selectedFyIdx = 99 clamps to FY27 index 1)
  const model = buildMonthlyContractorCostsGridModel({
    monthlyContractors: contractors,
    availableContractorMonths: months,
    selectedFyIdx: 99,
    selectedContractorId: "c-zero-selected",
    selectedYm: "2026-04",
    hideZeroRows: true,
    supplierHint: "Zeta Consulting Ltd",
  });

  assert.equal(model.fyGroups.length, 2);
  assert.equal(model.activeFyIdx, 1);
  assert.equal(model.activeFy.fyLabel, "FY27");
  assert.equal(model.anyPlaceholderVisible, true);

  // Header row excluded; Omega Idle hidden; Delta Zero (selected) & Zeta Consulting (match) preserved
  const allRows = model.sections.flatMap((s) => s.rows);
  assert.deepEqual(
    allRows.map((r) => r.id),
    ["c-acme", "c-fallback-blocks", "c-fallback-alloc", "c-zero-selected", "c-zero-match"]
  );

  // Category grouping preserves order: Design, Development, Ops
  assert.deepEqual(
    model.sections.map((s) => s.categoryName),
    ["Design", "Development", "Ops"]
  );

  // Amount resolution across amountsByYm, rawAllocations, and blocksByYm
  const acme = allRows.find((r) => r.id === "c-acme");
  assert.equal(acme.cells[0].amount, 2500);
  assert.equal(acme.cells[0].hasPlaceholder, true);
  assert.equal(acme.cells[0].placeholderTotal, 2500);
  assert.equal(acme.cells[1].amount, 1500);
  assert.equal(acme.cells[1].placedBillCount, 1);
  assert.equal(acme.rowTotal, 4000);

  const beta = allRows.find((r) => r.id === "c-fallback-alloc");
  assert.equal(beta.cells[0].amount, 1000);
  assert.equal(beta.cells[2].amount, 2000);
  assert.equal(beta.rowTotal, 3000);

  const gamma = allRows.find((r) => r.id === "c-fallback-blocks");
  assert.equal(gamma.cells[2].amount, 800);
  assert.equal(gamma.rowTotal, 800);

  const zeta = allRows.find((r) => r.id === "c-zero-match");
  assert.ok(zeta.matchScore >= 75);

  // Column totals & grand total
  assert.equal(model.monthTotals[0], 3500);
  assert.equal(model.monthTotals[1], 1500);
  assert.equal(model.monthTotals[2], 2800);
  assert.equal(model.grandTotal, 7800);

  // Modal wiring, Rule 11 sentence case, zero emojis, zero forbidden tokens
  const gridSrc = readRel("components/inbox/MonthlyContractorCostsGrid.jsx");
  const modalSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  const detailSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");

  assert.ok(modalSrc.includes("MonthlyContractorCostsGrid"));
  assert.ok(modalSrc.includes("View monthly costs") && modalSrc.includes("Hide monthly costs"));
  assert.ok(detailSrc.includes("MonthlyContractorCostsGrid"));
  assert.ok(detailSrc.includes("View monthly costs") && detailSrc.includes("Hide monthly costs"));

  const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;
  const forbiddenTokens = ["clientSheetId", "masterSheetId", "reconSheetId", "sheetRow", "colLetter"];
  for (const [label, src] of [
    ["MonthlyContractorCostsGrid.jsx", gridSrc],
    ["UnassignedItemsModal.jsx", modalSrc],
    ["PortalDirectCostDetailModal.jsx", detailSrc],
  ]) {
    assert.ok(!emojiRegex.test(src), `${label} must not contain decorative emojis`);
    for (const tok of forbiddenTokens) {
      assert.ok(!src.includes(tok), `${label} must not contain forbidden token ${tok}`);
    }
  }

  // Direct costs _schemaV alignment
  const dcSvcSrc = readRel("services/portalDirectCostsService.js");
  const dcApiSrc = readRel("pages/api/portal/direct-costs.js");
  const portalIdxSrc = readRel("pages/portal/index.jsx");
  const match = dcSvcSrc.match(/_schemaV:\s*(\d+)/);
  assert.ok(match, "portalDirectCostsService.js must declare _schemaV");
  const expectedSchemaV = Number(match[1]);
  assert.equal(expectedSchemaV, 2);
  assert.ok(dcApiSrc.includes(`p._schemaV === ${expectedSchemaV}`));
  assert.ok(portalIdxSrc.includes(`directCostsData._schemaV !== ${expectedSchemaV}`));
});

test("Cat151.11: Restored unified split workspace, curly-brace contractor parser, synthetic forecast placeholders, and use_up math", async () => {
  const { parseOutgoingsBlocksLocal } = await import("../../services/portalDirectCostsService.js");

  // 1. Canonical curly-brace OutgNotes parser (multi-block + placeholder + dates)
  const noteStr =
    "{App ID: PLACE-EXP-Apr-26-Acme-EST}{Amt: 1000}{Status: Placeholder}{Rec date: }{Pay date: }{Description: Placeholder entry - Acme}" +
    "{App ID: BILL-123}{Amt: 450.50}{Status: Paid}{Rec date: 05/04/2026}{Pay date: 19/04/2026}{Description: Acme sprint}";
  const parsed = parseOutgoingsBlocksLocal(noteStr);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].appId, "PLACE-EXP-Apr-26-Acme-EST");
  assert.equal(parsed[0].amount, "1000");
  assert.equal(parsed[0].status, "Placeholder");
  assert.equal(parsed[1].appId, "BILL-123");
  assert.equal(parsed[1].amount, "450.50");
  assert.equal(parsed[1].recDate, "05/04/2026");
  assert.equal(parsed[1].payDate, "19/04/2026");

  // 2. Synthetic forecast placeholder detection & use_up partial vs full consumption
  const noop = () => null;
  const {
    resolveEffectiveContractorMonthState,
    executeMonthlyContractorBillPlacement,
  } = loadJsxModule(path.join(ROOT, "components/outgoings/ContractorsRoleExtensions.jsx"), {
    "../Spinner": noop,
    "../../hooks/useModalEscape": { useModalEscape: noop, MODAL_ESCAPE_PRIORITY: { CONFIRM: 20 } },
    "../../hooks/useMobileVisualViewport": { useMobileVisualViewport: () => null, getSafeAreaOverlayPadding: () => "16px" },
    "../../utils/toastManager": { toast: { loading: noop, success: noop, error: noop } },
  });

  const cellOnlyContractor = {
    outgoingItemUuid: "out-acme",
    name: "Acme Design",
    vat: "Yes",
    amountsByYm: { "2026-04": 1000 },
    blocksByYm: {},
  };
  const cellOnlyState = resolveEffectiveContractorMonthState(cellOnlyContractor, "2026-04", "Apr 26");
  assert.equal(cellOnlyState.hasPlaceholder, true);
  assert.equal(cellOnlyState.placeholderTotal, 1000);
  assert.equal(cellOnlyState.effectiveBlocks.length, 1);

  const gapContractor = {
    outgoingItemUuid: "out-beta",
    name: "Beta Dev",
    vat: "No",
    amountsByYm: { "2026-04": 1500 },
    blocksByYm: {
      "2026-04": [{ appId: "BILL-1", amount: "500", status: "Received", description: "Beta part 1" }],
    },
  };
  const gapState = resolveEffectiveContractorMonthState(gapContractor, "2026-04", "Apr 26");
  assert.equal(gapState.hasPlaceholder, true);
  assert.equal(gapState.realBillsTotal, 500);
  assert.equal(gapState.placeholderTotal, 1000);
  assert.equal(gapState.currentMonthTotal, 1500);

  // Capture fetch payloads for use_up partial (£700 vs £1,000 -> £300 left) & full (£1,200 vs £1,000 -> £0 placeholder left + £1,200 bill)
  const capturedBodies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ success: true }) };
  };
  try {
    await executeMonthlyContractorBillPlacement({
      clientId: "cid-1",
      clientName: "TestCo",
      contractor: cellOnlyContractor,
      periodYm: "2026-04",
      existingBlocks: cellOnlyState.effectiveBlocks,
      bills: [{ rawAppId: "BILL-700", netAmount: 700, status: "Received", supplier: "Acme Design", rawDescription: "Work" }],
      mode: "use_up",
    });
    await executeMonthlyContractorBillPlacement({
      clientId: "cid-1",
      clientName: "TestCo",
      contractor: cellOnlyContractor,
      periodYm: "2026-04",
      existingBlocks: cellOnlyState.effectiveBlocks,
      bills: [{ rawAppId: "BILL-1200", netAmount: 1200, status: "Received", supplier: "Acme Design", rawDescription: "Full work" }],
      mode: "use_up",
    });
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(capturedBodies.length, 2);
  const partialBlocks = capturedBodies[0].blocks;
  assert.equal(partialBlocks.length, 2);
  assert.equal(partialBlocks[0].amount, 300);
  assert.equal(partialBlocks[1].amount, 700);
  const overBlocks = capturedBodies[1].blocks;
  assert.equal(overBlocks.length, 1);
  assert.equal(overBlocks[0].appId, "BILL-1200");
  assert.equal(overBlocks[0].amount, 1200);

  // 3. Unified split workspace & rich job workspace wiring + mobile + hygiene checks
  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  const optionASrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  assert.ok(unassignedSrc.includes("JobAssignmentWorkspace"), "UnassignedItemsModal must embed JobAssignmentWorkspace");
  assert.ok(unassignedSrc.includes("resolveEffectiveContractorMonthState"), "UnassignedItemsModal must resolve synthetic contractor forecasts");
  assert.ok(unassignedSrc.includes("useMobileVisualViewport") && unassignedSrc.includes("createPortal"), "UnassignedItemsModal must be mobile viewport aware and portaled");
  assert.ok(unassignedSrc.includes("useState(true)"), "UnassignedItemsModal must show monthly costs grid by default on desktop");

  assert.ok(optionASrc.includes("export function JobAssignmentWorkspace"), "OptionAJobAssignModal must export JobAssignmentWorkspace");
  assert.ok(optionASrc.includes("groupAssignmentJobsForDisplay"), "JobAssignmentWorkspace must group variable retainer series");
  assert.ok(optionASrc.includes("<PlaceInvoiceModal"), "JobAssignmentWorkspace must route invoice confirmation through PlaceInvoiceModal");
  assert.ok(optionASrc.includes("<RetainerSplitInvoiceModal"), "JobAssignmentWorkspace must wire RetainerSplitInvoiceModal");
  assert.ok(optionASrc.includes("<PmaJobModalHost"), "JobAssignmentWorkspace must wire Open job via PmaJobModalHost");
  assert.ok(optionASrc.includes("Search pipeline"), "JobAssignmentWorkspace must expose Search pipeline checkbox");
  assert.ok(!/Select item to place/.test(optionASrc), "JobAssignmentWorkspace must not render Select item to place dropdown");
  assert.ok(optionASrc.includes('maxWidth: isMobile ? "100%" : "540px"'), "Expanded job slot list must constrain width on desktop");
  assert.ok(optionASrc.includes("useMobileVisualViewport") && optionASrc.includes("createPortal"), "OptionAJobAssignModal must be mobile viewport aware and portaled");
  assert.ok(!/backdropFilter/.test(optionASrc), "OptionAJobAssignModal must not use backdropFilter");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(optionASrc), "OptionAJobAssignModal must contain zero decorative emojis");
  for (const tok of ["clientSheetId", "masterSheetId", "reconSheetId", "sheetRow", "colLetter"]) {
    assert.ok(!optionASrc.includes(tok), `OptionAJobAssignModal must not contain forbidden token ${tok}`);
  }
});

test("Cat151.12: Retainer monthly assignment metrics, open-only month pills, fixed table columns, live retainer save payload, and target month toggle", () => {
  const noop = () => null;
  const { getFixedRetainerPeriodRows, computeAssignmentEntryMetrics } = loadJsxModule(
    path.join(ROOT, "components/inbox/OptionAJobAssignModal.jsx"),
    {
      "../Spinner": noop,
      "../DeferredSearchInput": noop,
      "../PlaceholderChoiceModal": noop,
      "../PlaceInvoiceModal": noop,
      "../RetainerSplitInvoiceModal": noop,
      "../jobs/PmaJobModalHost": noop,
      "../portal/PortalInvoiceDetailModal": noop,
      "../portal/PortalDirectCostDetailModal": noop,
      "../PlaceholderPill": { isAutoPlaceholder: (r) => /^PLACE-/i.test(String(r || "")) },
      "../../hooks/useModalEscape": { useModalEscape: noop, MODAL_ESCAPE_PRIORITY: { MODAL: 10, CONFIRM: 20 } },
      "../../hooks/useMobileVisualViewport": { useMobileVisualViewport: () => null, scrollFieldIntoViewOnMobile: noop },
      "../../hooks/useAppGlobals": { useOptionalAppGlobals: () => null },
      "../../contexts/TriageContext": { useTriage: () => null },
      "../../hooks/useAuth": { useAuth: () => ({ user: null }) },
      "../../utils/toastManager": { toast: { loading: noop, success: noop, error: noop } },
    }
  );

  // Build an Italia Conti-style fixed retainer: parent row 10 + 10 invoiced child rows (Feb–Nov) + 1 uninvoiced Dec-26 child row
  const childRowNumbers = [];
  const invoices = [];
  for (let i = 0; i < 11; i++) {
    const rn = 11 + i;
    childRowNumbers.push(rn);
    const mo = String(2 + i).padStart(2, "0");
    const isOpenDec = i === 10;
    invoices.push({
      num: i + 1,
      ref: isOpenDec ? "" : `480${i}-1`,
      amount: "1100",
      status: isOpenDec ? "" : "Paid",
      sendDate: `2026-${mo}-28`,
      days: "30",
      isChild: true,
      childRowNum: rn,
    });
  }

  const italiaExtended = {
    id: "confirmed-10",
    rowNumber: 10,
    type: "Confirmed",
    client: "Italia Conti",
    jobName: "Retainer",
    projectRetainer: "Retainer",
    revenue: "1100",
    directCosts: "0",
    startDate: "2026-02-01",
    endDate: "2026-12-31",
    childRowNumbers,
    invoices,
    directExpenses: [],
  };

  const periodRows = getFixedRetainerPeriodRows(italiaExtended, "invoice", ",");
  assert.equal(periodRows.length, 11, "Master parent row with no slots must be excluded from fixed retainer period rows");
  assert.equal(periodRows[0].monthLabel, "Feb-26");
  assert.equal(periodRows[10].monthLabel, "Dec-26");

  const extendedMetrics = computeAssignmentEntryMetrics("invoice", italiaExtended, new Set(["2026-12"]), ",");
  assert.equal(extendedMetrics.isRecurringMonthly, true);
  assert.equal(extendedMetrics.focusMonthLabel, "Dec-26");
  assert.equal(extendedMetrics.limitAmount, 1100);
  assert.equal(extendedMetrics.committedAmount, 0);
  assert.equal(extendedMetrics.remainingAmount, 1100);
  assert.equal(extendedMetrics.openPeriodRows.length, 1);
  assert.equal(extendedMetrics.openPeriodRows[0].monthLabel, "Dec-26");

  // All 10 months invoiced (Feb–Nov) -> shows Nov-26 with £1,100 invoiced, £0 remaining
  const italiaFull = {
    ...italiaExtended,
    endDate: "2026-11-30",
    childRowNumbers: childRowNumbers.slice(0, 10),
    invoices: invoices.slice(0, 10),
  };
  const fullMetrics = computeAssignmentEntryMetrics("invoice", italiaFull, null, ",");
  assert.equal(fullMetrics.focusMonthLabel, "Nov-26");
  assert.equal(fullMetrics.limitAmount, 1100);
  assert.equal(fullMetrics.committedAmount, 1100);
  assert.equal(fullMetrics.remainingAmount, 0);
  assert.equal(fullMetrics.openPeriodRows.length, 0);

  // Source guards for fixed table layout, open-only month pills, Target month conditional rendering, and post-schedule save-job payloads
  const optionASrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  assert.ok(optionASrc.includes('tableLayout: "fixed"') && optionASrc.includes("<colgroup>"), "OptionAJobAssignModal table must use fixed layout + colgroup");
  assert.ok(optionASrc.includes('scrollbarGutter: "stable"'), "OptionAJobAssignModal scroll container must reserve stable scrollbar gutter");
  assert.ok(optionASrc.includes("openRetainerRows.length > 1"), "Choose retainer month must only render when 2+ open months remain");

  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  const targetCondIdx = unassignedSrc.indexOf("{!showMonthlyCostsGrid && (");
  const toggleBtnIdx = unassignedSrc.indexOf('data-testid="toggle-view-monthly-costs"');
  assert.ok(targetCondIdx !== -1 && toggleBtnIdx !== -1 && targetCondIdx < toggleBtnIdx, "Target month selector must render only when !showMonthlyCostsGrid, immediately before View monthly costs button");

  const relSaveSrc = readRel("services/relationalPortalJobsService.js");
  assert.ok(relSaveSrc.includes("postScheduleInvoices") && relSaveSrc.includes("of_which_recharged"), "savePortalJobDirect must return fresh post-schedule invoices after retainer end date change");
  const apiSaveSrc = readRel("pages/api/portal/save-job.js");
  assert.ok(apiSaveSrc.includes("responseInvoices") && apiSaveSrc.includes("didPortalRetainerEndChange"), "save-job.js must update responseInvoices when extending or trimming a retainer");

  const invViewHookSrc = readRel("hooks/useInvoices.js");
  assert.ok(invViewHookSrc.includes("effectiveBypass = Boolean(bypassCache || cached?.isStale)"), "useInvoices must bypass server cache when client cache entry is stale");
  const invViewSrc = readRel("components/InvoicesView.jsx");
  assert.ok(invViewSrc.includes("subscribeClientDataChanged"), "InvoicesView must subscribe to cross-view client data changes");

  // Header close button must stay pinned top-right on mobile portrait without a duplicate header "Done" button
  const headerStart = unassignedSrc.indexOf("{/* Header */}");
  const headerEnd = unassignedSrc.indexOf("{/* Empty / loading states */}");
  assert.ok(headerStart !== -1 && headerEnd !== -1 && headerEnd > headerStart, "UnassignedItemsModal header markers must exist");
  const headerSlice = unassignedSrc.slice(headerStart, headerEnd);
  assert.ok(headerSlice.includes('flexWrap: "nowrap"'), "UnassignedItemsModal header must use flexWrap: nowrap so close button stays top-right");
  assert.ok(headerSlice.includes('aria-label="Close modal"') && headerSlice.includes("flexShrink: 0"), "UnassignedItemsModal header close button must not shrink");
  assert.equal(/\bDone\b/.test(headerSlice), false, "UnassignedItemsModal header must not render a duplicate Done button");
  assert.ok(unassignedSrc.slice(headerEnd).includes("Done"), "UnassignedItemsModal empty state should keep its Done button");
});

test("Cat151.14: Invoice, contractor expense, and pass-through placement modals display non-duplicated Saving feedback and clear saving state on unmount/finish", () => {
  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  assert.ok(unassignedSrc.includes('data-testid="unassigned-modal-saving-banner"'), "UnassignedItemsModal must render pinned saving banner");
  assert.ok(
    unassignedSrc.includes("isBusySaving && !hasChildModal && !isMobile"),
    "UnassignedItemsModal saving banner must hide on mobile or when a child modal already shows Saving..."
  );
  assert.ok(
    unassignedSrc.includes("Saving invoice assignment...") &&
      unassignedSrc.includes("Saving pass-through cost assignment...") &&
      unassignedSrc.includes("Saving contractor cost assignment..."),
    "UnassignedItemsModal saving banner must cover invoices, pass-through costs, and contractor costs"
  );
  assert.ok(unassignedSrc.includes("<span>Saving...</span>"), "UnassignedItemsModal monthly contractor confirm button must show Saving...");
  assert.ok(
    unassignedSrc.includes("showLoadingToast: false"),
    "UnassignedItemsModal must suppress duplicate loading toast during monthly contractor placement"
  );
  const runExecIdx = unassignedSrc.indexOf("const runExecuteContractor =");
  const runExecSlice = unassignedSrc.slice(runExecIdx, runExecIdx + 950);
  assert.ok(
    runExecSlice.includes("await onMutated?.()") &&
      runExecSlice.includes("finally {") &&
      runExecSlice.indexOf("await onMutated?.()") < runExecSlice.indexOf("finally {"),
    "UnassignedItemsModal must keep isPlacing active until onMutated completes"
  );
  assert.ok(
    unassignedSrc.includes("isJobWorkspaceMounted") &&
      unassignedSrc.includes("if (!isJobWorkspaceMounted)"),
    "UnassignedItemsModal must clear jobWorkspaceSaving/ChildOpen when JobAssignmentWorkspace unmounts"
  );
  const mobileOnAssignedIdx = unassignedSrc.indexOf('setMobileStep("inbox");', unassignedSrc.indexOf("onAssigned={async () => {"));
  const mobileAwaitIdx = unassignedSrc.indexOf("await onMutated?.();", unassignedSrc.indexOf("onAssigned={async () => {"));
  assert.ok(
    mobileAwaitIdx !== -1 && mobileOnAssignedIdx !== -1 && mobileAwaitIdx < mobileOnAssignedIdx,
    "UnassignedItemsModal mobile onAssigned must await onMutated before switching back to inbox"
  );
  assert.ok(
    unassignedSrc.includes("setJobWorkspaceSaving(false);") &&
      unassignedSrc.includes("setJobWorkspaceChildOpen(false);"),
    "UnassignedItemsModal onAssigned must always clear jobWorkspaceSaving and jobWorkspaceChildOpen in finally"
  );

  const optionASrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  const execBatchIdx = optionASrc.indexOf("const executeBatchAssign =");
  const execBatchEnd = optionASrc.indexOf("const continueDirectCostAfterPlaceholder =");
  const execBatchSlice = optionASrc.slice(execBatchIdx, execBatchEnd);
  assert.equal(
    execBatchSlice.includes("toast.loading("),
    false,
    "OptionAJobAssignModal executeBatchAssign must not show duplicate toast.loading alongside Save button spinner"
  );
  assert.ok(optionASrc.includes("await onAssigned?.(json, job)"), "OptionAJobAssignModal must await onAssigned before clearing saving state");
  assert.ok(optionASrc.includes("onSavingChange?.(saving)"), "JobAssignmentWorkspace must propagate saving state to host modal");
  assert.ok(
    optionASrc.includes("onSavingChangeRef.current?.(false)") &&
      optionASrc.includes("onChildModalChangeRef.current?.(false)"),
    "JobAssignmentWorkspace must clear host saving/child flags on unmount"
  );
  assert.ok(
    optionASrc.includes("saving && !embedded && !hasOpenChildModal && !isMobile"),
    "OptionAJobAssignModal standalone saving banner must hide on mobile or when a child modal is open"
  );

  const extSrc = readRel("components/outgoings/ContractorsRoleExtensions.jsx");
  assert.ok(
    extSrc.includes("showLoadingToast = true") && extSrc.includes("if (showLoadingToast)"),
    "executeMonthlyContractorBillPlacement must gate toast.loading behind showLoadingToast (default true)"
  );
  const replaceIdx = extSrc.indexOf("export function ContractorPlaceholderReplaceModal(");
  const makingUpIdx = extSrc.indexOf("export function MakingUpCosInlineTargetEditor(");
  const replaceSlice = extSrc.slice(replaceIdx, makingUpIdx);
  assert.ok(replaceSlice.includes("<span>Saving...</span>") && replaceSlice.includes("<Spinner"), "ContractorPlaceholderReplaceModal must render Spinner + Saving... feedback");
  const mismatchIdx = extSrc.indexOf("export function VendorMismatchConfirmModal(");
  const mismatchSlice = extSrc.slice(mismatchIdx, replaceIdx);
  assert.ok(mismatchSlice.includes("<span>Saving...</span>") && mismatchSlice.includes("<Spinner"), "VendorMismatchConfirmModal must render Spinner + Saving... feedback");

  const placeInvSrc = readRel("components/PlaceInvoiceModal.jsx");
  assert.ok(placeInvSrc.includes("<span>Saving...</span>"), "PlaceInvoiceModal must show Saving... while placing");

  const dcDetailSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");
  assert.equal(dcDetailSrc.includes("toast.loading("), false, "PortalDirectCostDetailModal must not show duplicate toast.loading");
  assert.ok(
    dcDetailSrc.includes("<span>Saving...</span>") && dcDetailSrc.includes("<Spinner"),
    "PortalDirectCostDetailModal must show inline Spinner + Saving... during assignment"
  );

  const invDetailSrc = readRel("components/portal/PortalInvoiceDetailModal.jsx");
  assert.equal(invDetailSrc.includes("toast.loading("), false, "PortalInvoiceDetailModal must not show duplicate toast.loading");
  assert.ok(
    invDetailSrc.includes("<span>Saving...</span>") && invDetailSrc.includes("<Spinner"),
    "PortalInvoiceDetailModal must show inline Spinner + Saving... during assignment"
  );
});

test("Cat151.15: Expandable contractor month details (real bills + explicit/synthetic placeholders + ExpenseDetailsModal) and mobile landscape layout", () => {
  const { buildContractorMonthDetailEntries, buildMonthlyContractorCostsGridModel } = loadJsxModule(
    path.join(ROOT, "components/inbox/MonthlyContractorCostsGrid.jsx")
  );

  // 1. Real placed bill enriched with accounting metadata
  const realEntries = buildContractorMonthDetailEntries({
    blocks: [
      {
        appId: "BILL-42",
        amount: "1200",
        status: "Paid",
        description: "Acme monthly retainer",
        supplier: "Acme Design Ltd",
        reference: "INV-042",
        accountName: "Freelancers",
        recDate: "2026-04-05",
        dueDate: "2026-04-19",
        payDate: "2026-04-18",
        vatAmount: 240,
        grossAmount: 1440,
        hasAttachment: true,
      },
    ],
    amount: 1200,
    contractorName: "Acme Design",
    contractorVat: "Yes",
  });
  assert.equal(realEntries.length, 1);
  assert.equal(realEntries[0].isPlaceholder, false);
  assert.equal(realEntries[0].supplier, "Acme Design Ltd");
  assert.equal(realEntries[0].reference, "INV-042");
  assert.equal(realEntries[0].dueDate, "2026-04-19");
  assert.equal(realEntries[0].vatAmount, 240);
  assert.equal(realEntries[0].hasAttachment, true);

  // 2. Synthetic cell-value-only forecast placeholder
  const syntheticEntries = buildContractorMonthDetailEntries({
    blocks: [],
    amount: 1000,
    contractorName: "Beta Dev",
  });
  assert.equal(syntheticEntries.length, 1);
  assert.equal(syntheticEntries[0].isPlaceholder, true);
  assert.equal(syntheticEntries[0].isSyntheticForecast, true);
  assert.equal(syntheticEntries[0].amount, 1000);

  // 3. Mixed real bill + positive forecast gap
  const mixedEntries = buildContractorMonthDetailEntries({
    blocks: [{ appId: "BILL-500", amount: "500", status: "Received", description: "Part 1" }],
    amount: 1500,
    contractorName: "Gamma Studio",
  });
  assert.equal(mixedEntries.length, 2);
  assert.equal(mixedEntries[0].isPlaceholder, false);
  assert.equal(mixedEntries[0].amount, 500);
  assert.equal(mixedEntries[1].isPlaceholder, true);
  assert.equal(mixedEntries[1].isSyntheticForecast, true);
  assert.equal(mixedEntries[1].amount, 1000);

  // 4. Grid model includes cell entries and anyPlacedBillVisible flag
  const gridModel = buildMonthlyContractorCostsGridModel({
    monthlyContractors: [
      {
        outgoingItemUuid: "c-mix",
        name: "Gamma Studio",
        vat: "Yes",
        amountsByYm: { "2026-04": 1500 },
        blocksByYm: {
          "2026-04": [{ appId: "BILL-500", amount: "500", status: "Received", description: "Part 1" }],
        },
      },
    ],
    availableContractorMonths: [{ ym: "2026-04", label: "Apr 26", fyIndex: 1, fyLabel: "FY27", isReconciled: false }],
    selectedContractorId: "c-mix",
    selectedYm: "2026-04",
  });
  assert.equal(gridModel.anyPlacedBillVisible, true);
  assert.equal(gridModel.anyPlaceholderVisible, true);
  assert.equal(gridModel.sections[0].rows[0].cells[0].entries.length, 2);

  // 5. Source wiring & mobile landscape checks
  const dcSvcSrc = readRel("services/portalDirectCostsService.js");
  assert.ok(dcSvcSrc.includes("acctByAppIdKey") && dcSvcSrc.includes("vatAmount: Number.isFinite"), "portalDirectCostsService must enrich contractor blocks with accounting metadata");

  const gridSrc = readRel("components/inbox/MonthlyContractorCostsGrid.jsx");
  assert.ok(gridSrc.includes("export function ContractorMonthEntriesPanel") && gridSrc.includes('data-testid="contractor-month-details-drawer"'));
  assert.equal(gridSrc.includes("activeMonths"), false, "ContractorMonthEntriesPanel must not render duplicate month-by-month pills");
  assert.ok(gridSrc.includes("isLandscapeWide") && gridSrc.includes("isShortMobile"));

  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  assert.ok(unassignedSrc.includes("ContractorMonthEntriesPanel") && unassignedSrc.includes("ExpenseDetailsModal"));
  assert.ok(unassignedSrc.includes("isShortMobile") && unassignedSrc.includes("min(180px, 25vh)"));
  assert.equal(/backdropFilter/.test(unassignedSrc), false, "UnassignedItemsModal must not use backdropFilter blur");

  const dcDetailSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");
  assert.ok(dcDetailSrc.includes("ExpenseDetailsModal") && dcDetailSrc.includes("onInspectBill="));

  const hookSrc = readRel("hooks/useMobileVisualViewport.js");
  assert.ok(hookSrc.includes("isShortLandscape") && hookSrc.includes("window.innerHeight <= 540") && hookSrc.includes("isLandscape: nextIsLandscape"));

  const optionASrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  assert.ok(optionASrc.includes("isLandscapeWide") && optionASrc.includes("isShortMobile") && optionASrc.includes("isMobile && !isLandscapeWide"));
  assert.equal(/backdropFilter/.test(optionASrc), false, "OptionAJobAssignModal must not use backdropFilter blur");

  const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;
  const forbiddenTokens = ["clientSheetId", "masterSheetId", "reconSheetId", "sheetRow", "colLetter"];
  for (const [label, src] of [
    ["MonthlyContractorCostsGrid.jsx", gridSrc],
    ["UnassignedItemsModal.jsx", unassignedSrc],
    ["OptionAJobAssignModal.jsx", optionASrc],
  ]) {
    assert.ok(!emojiRegex.test(src), `${label} must not contain decorative emojis`);
    for (const tok of forbiddenTokens) {
      assert.ok(!src.includes(tok), `${label} must not contain forbidden token ${tok}`);
    }
  }
});

test("Cat151.16: ANRPR replace-placeholder no-op fix & explicit selection + Confirm button in ContractorPlaceholderReplaceModal", async () => {
  const extSrc = readRel("components/outgoings/ContractorsRoleExtensions.jsx");
  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const outWrapSrc = readRel("components/OutgoingsView.jsx");
  const apiSrc = readRel("pages/api/portal/update-outgoing-note.js");

  // 1. Source wiring checks
  assert.ok(
    unassignedSrc.includes("checkPlaceholderAndRun(ctx.contractor, ctx.periodYm, ctx.monthLabel, ctx.bills)"),
    "UnassignedItemsModal must forward ctx.bills from VendorMismatchConfirmModal"
  );
  assert.ok(
    unassignedSrc.includes("bills: replacePrompt.bills") &&
      unassignedSrc.includes("return runExecuteContractor({"),
    "UnassignedItemsModal must forward replacePrompt.bills and return promise from onSelectMode"
  );
  assert.ok(
    unassignedSrc.includes("if (isPlacing || Boolean(replacePrompt) || Boolean(mismatchPrompt) || (isLoading && items.length === 0))"),
    "UnassignedItemsModal must not prune selectedKeys while prompts or saves are active"
  );
  assert.ok(
    portalOutSrc.includes("return executePlacementWithMode({ ...contractorReplacePrompt, mode, showLoadingToast: false });") &&
      portalOutSrc.includes("return res;"),
    "PortalOutgoingsView must return placement result to ContractorPlaceholderReplaceModal"
  );
  assert.ok(
    outWrapSrc.includes("const resolvedRenderClientId =") &&
      outWrapSrc.includes("clientId={resolvedRenderClientId}"),
    "OutgoingsView must pass resolvedRenderClientId to child views"
  );
  assert.ok(
    apiSrc.includes('!String(reqClientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()'),
    "update-outgoing-note API must accept clientName when clientId is absent"
  );

  // Rule 13 forbidden tokens & emoji checks on touched UI files
  const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;
  for (const [label, src] of [
    ["ContractorsRoleExtensions.jsx", extSrc],
    ["UnassignedItemsModal.jsx", unassignedSrc],
    ["PortalOutgoingsView.jsx", portalOutSrc],
  ]) {
    assert.ok(!emojiRegex.test(src), `${label} must not contain decorative emojis`);
    for (const tok of ["clientSheetId", "masterSheetId", "reconSheetId", "sheetRow", "colLetter"]) {
      assert.ok(!src.includes(tok), `${label} must not contain forbidden token ${tok}`);
    }
  }

  // 2. Behavioral test: ContractorPlaceholderReplaceModal two-step select + Confirm
  const stateSlots = [];
  let cursor = 0;
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    Fragment: Symbol("Fragment"),
    useState: (init) => {
      const idx = cursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === "function" ? init() : init;
      const setState = (val) => {
        stateSlots[idx] = typeof val === "function" ? val(stateSlots[idx]) : val;
      };
      return [stateSlots[idx], setState];
    },
    useEffect: () => {},
  };
  const findNodes = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      node.forEach((n) => findNodes(n, pred, out));
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props?.children) findNodes(node.props.children, pred, out);
    return out;
  };
  const toastCalls = [];
  const fakeToast = {
    loading: (msg, opts) => toastCalls.push({ kind: "loading", msg, opts }),
    success: (msg, opts) => toastCalls.push({ kind: "success", msg, opts }),
    error: (msg, opts) => toastCalls.push({ kind: "error", msg, opts }),
  };

  const extMod = loadJsxModule(path.join(ROOT, "components/outgoings/ContractorsRoleExtensions.jsx"), {
    react: fakeReact,
    "react-dom": { createPortal: (el) => el },
    "../Spinner": () => null,
    "../../hooks/useModalEscape": { useModalEscape: () => {}, MODAL_ESCAPE_PRIORITY: { CONFIRM: 3 } },
    "../../hooks/useMobileVisualViewport": { useMobileVisualViewport: () => null, getSafeAreaOverlayPadding: () => "16px" },
    "../../utils/toastManager": { toast: fakeToast },
  });

  const selectedCalls = [];
  const promptObj = {
    contractor: { outgoingItemUuid: "3b7808f8-7c52-464f-bbba-fe510397e0a2", name: "Flavia FC" },
    periodYm: "2026-12",
    monthLabel: "Dec 26",
    placeholderTotal: 335,
    existingBlocks: [
      { appId: "4155", amount: "855", status: "Paid", description: "Flavia 141" },
      { appId: "PLACE-EXP-Dec-26-Flavi-3954", amount: "335", status: "", description: "Placeholder Entry - Flavia FC" },
      { appId: "4181-L0001", amount: "810", status: "Paid", description: "Flavia 143" },
    ],
    bills: [{ appId: "4193-L0001", netAmount: 630, supplier: "Flavia" }],
  };
  const renderModal = (onSelectMode) => {
    cursor = 0;
    return extMod.ContractorPlaceholderReplaceModal({
      prompt: promptObj,
      currencySymbol: "£",
      thousandsSeparator: ",",
      saving: false,
      onSelectMode,
      onCancel: () => {},
    });
  };

  const onSelectMode = async (mode) => {
    selectedCalls.push(mode);
    return { success: false, error: "Simulated API failure" };
  };

  // Initially nothing selected & Confirm disabled
  let tree = renderModal(onSelectMode);
  let confirmBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "contractor-placeholder-confirm-btn")[0];
  let replaceBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "contractor-placeholder-option-replace")[0];
  assert.ok(confirmBtn, "Confirm button must exist");
  assert.equal(confirmBtn.props.disabled, true, "Confirm must be disabled until an option is selected");
  assert.equal(replaceBtn.props.role, "radio");
  assert.equal(replaceBtn.props["aria-checked"], false);

  // Clicking "Replace placeholder" selects it with thick black outline, does NOT submit yet
  replaceBtn.props.onClick();
  assert.equal(selectedCalls.length, 0, "Clicking an option card must NOT submit immediately");
  tree = renderModal(onSelectMode);
  replaceBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "contractor-placeholder-option-replace")[0];
  confirmBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "contractor-placeholder-confirm-btn")[0];
  assert.equal(replaceBtn.props["aria-checked"], true);
  assert.equal(replaceBtn.props.style.border, "2.5px solid #0f172a");
  assert.equal(confirmBtn.props.disabled, false);

  // Clicking Confirm fires onSelectMode("replace") and renders inline error alert on failure
  await confirmBtn.props.onClick();
  assert.deepEqual(selectedCalls, ["replace"]);
  tree = renderModal(onSelectMode);
  const alertBanner = findNodes(tree, (n) => n.props?.role === "alert")[0];
  assert.ok(alertBanner, "Inline error banner must render when placement returns failure");
  assert.ok(String(alertBanner.props.children).includes("Simulated API failure"));

  // 3. executeMonthlyContractorBillPlacement: never silent on missing details; allows clientName without clientId; parses formatted amounts
  const missingRes = await extMod.executeMonthlyContractorBillPlacement({
    clientId: "",
    clientName: "",
    contractor: null,
    periodYm: "2026-12",
    bills: [],
  });
  assert.equal(missingRes.success, false);
  assert.ok(toastCalls.some((c) => c.kind === "error"), "Missing placement details must emit toast.error");

  const origFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    capturedBody = { url, body: JSON.parse(init.body) };
    return { ok: true, json: async () => ({ success: true }) };
  };
  try {
    const okRes = await extMod.executeMonthlyContractorBillPlacement({
      clientId: "",
      clientName: "ANRPR",
      contractor: { outgoingItemUuid: "3b7808f8-7c52-464f-bbba-fe510397e0a2", name: "Flavia FC" },
      periodYm: "2026-12",
      existingBlocks: [{ appId: "PLACE-EXP-Dec-26-Flavi-3954", amount: "1,000.00", status: "", description: "Placeholder Entry" }],
      bills: [{ appId: "4193-L0001", netAmount: "630.00", supplier: "Flavia" }],
      mode: "use_up",
      thousandsSeparator: ",",
    });
    assert.equal(okRes.success, true);
    assert.equal(capturedBody.url, "/api/portal/update-outgoing-note");
    assert.equal(capturedBody.body.clientName, "ANRPR");
    assert.equal(capturedBody.body.blocks.length, 2);
    assert.equal(capturedBody.body.blocks[0].amount, 370);
    assert.equal(capturedBody.body.blocks[1].amount, 630);
  } finally {
    globalThis.fetch = origFetch;
  }
});
