import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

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
    navSrc.includes('const showContractorsNav = !matchedContextClient || effectiveContextDcMode !== "Pass-through";') &&
      navSrc.includes('const showPassThroughNav = !matchedContextClient || effectiveContextDcMode === "Pass-through";'),
    "NavShell must compute showContractorsNav and showPassThroughNav symmetrically"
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
    portalOut.includes("canManageContractors && makingUpCosRow.targetPct > 0") &&
      portalOut.includes("<MakingUpCosZeroMonthsTableRow") &&
      portalOut.includes("canManageContractors && !(makingUpCosRow?.targetPct > 0)"),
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
