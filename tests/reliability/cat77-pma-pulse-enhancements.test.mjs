import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { formatJobEndDateDisplay, sanitizeSpreadsheetTerms } = await import("../../utils/helpers.js");
const {
  DeepDiveEngine,
  extractDirectCostVendorInfo,
  buildDeepDiveData,
} = await import("../../services/deepDiveHelper.js");
const {
  resolveSpreadsheetKeyAction,
  resolveReadyCellKeyAction,
  findNextGridCoordinate,
  isPrintableQuickEntryKey,
  scrollGridCellIntoView,
} = await import("../../utils/spreadsheetNav.js");
const { parseBudgetSpreadsheetRows } = await import("../../utils/budgetSpreadsheetImport.js");
const {
  parseExpensesSpreadsheetRows,
  parseExpenseVatCell,
  parseExpenseDeliveryPctCell,
} = await import("../../utils/expensesSpreadsheetImport.js");
const { buildClearedBudgetRowPatch_ } = await import("../../services/budgetPmaService.js");
const {
  classifyActivityEventType,
  matchesActivityEventType,
  getSparseSupabaseCategoriesForEventType,
} = await import("../../utils/activityEventTypes.js");
const { SYSTEM_VERSION } = await import("../../config/version.js");

test("Phase 3: No-end-date sentinel displays 'No end date' across helpers and DeepDiveEngine", () => {
  assert.equal(formatJobEndDateDisplay("31-Dec-2050"), "No end date");
  assert.equal(formatJobEndDateDisplay("31-Dec-50"), "No end date");
  assert.equal(formatJobEndDateDisplay("2050-12-31"), "No end date");
  assert.equal(formatJobEndDateDisplay("31/12/2050"), "No end date");
  assert.equal(formatJobEndDateDisplay("15-Nov-2026"), "15-Nov-2026");

  assert.equal(DeepDiveEngine.formatShortDate("31-Dec-2050"), "No end date");
  assert.equal(DeepDiveEngine.formatShortDate("2050-12-31"), "No end date");
  assert.equal(DeepDiveEngine.formatShortDate("2026-07-05"), "5-Jul-26");

  const retainerJobs = [
    {
      id: 1,
      type: "confirmed",
      projectRetainer: "Retainer",
      client: "Acme Ltd",
      jobName: "Ongoing Advisory",
      revenue: 2500,
      directCosts: 0,
      startDate: "2025-01-01",
      endDate: "31-Dec-2050",
    },
  ];
  const monthItems = DeepDiveEngine.getJobsForMonth(retainerJobs, new Date(2026, 3, 1), "confRev");
  assert.equal(monthItems.length, 1);
  assert.equal(monthItems[0].endStr, "No end date");
  assert.ok(monthItems[0].detail.includes("to No end date"));
});

test("Phase 4: Direct costs display vendor name primarily with job secondary and exact TBC fallbacks", () => {
  const withVendor = extractDirectCostVendorInfo({
    vendor: "Studio Pixel",
    desc: "Studio Pixel (Motion graphics)",
    costType: "contractor",
  });
  assert.equal(withVendor.vendor, "Studio Pixel");
  assert.equal(withVendor.hasVendor, true);
  assert.equal(withVendor.isVendorTbc, false);
  assert.equal(withVendor.billDesc, "Motion graphics");

  const inferredFromDesc = extractDirectCostVendorInfo({
    desc: "Alex Rivera (Design sprint)",
  });
  assert.equal(inferredFromDesc.vendor, "Alex Rivera");
  assert.equal(inferredFromDesc.hasVendor, true);
  assert.equal(inferredFromDesc.isVendorTbc, false);

  const placeholderContractor = extractDirectCostVendorInfo({
    desc: "Placeholder entry",
    costType: "contractor",
  });
  assert.equal(placeholderContractor.vendor, "Contractor TBC");
  assert.equal(placeholderContractor.hasVendor, false);
  assert.equal(placeholderContractor.isVendorTbc, true);

  const placeholderPassThrough = extractDirectCostVendorInfo(
    { desc: "Direct cost (Month 1)", costType: "pass_through" },
    true
  );
  assert.equal(placeholderPassThrough.vendor, "Pass-through vendor TBC");
  assert.equal(placeholderPassThrough.hasVendor, false);
  assert.equal(placeholderPassThrough.isVendorTbc, true);

  const keyData = {
    vatRate: 20,
    directCostsMode: "Contractors",
    jobs: {
      confirmed: [
        {
          id: 10,
          type: "confirmed",
          client: "Natasha's Foundation",
          jobName: "Thinkery Case Studies",
          revenue: 5000,
          directCosts: 1500,
          startDate: "2026-04-01",
          endDate: "2026-04-30",
          directExpenses: [
            {
              vendor: "Freelance Lab",
              desc: "Freelance Lab (Video edit)",
              amount: 1000,
              month: "2026-04-01",
              costType: "contractor",
            },
            {
              desc: "Placeholder",
              amount: 500,
              month: "2026-04-01",
              costType: "contractor",
            },
          ],
        },
      ],
      pipeline: [],
    },
    salaries: [],
    employees: [],
    contractors: [],
    expenses: [],
    outgoings: { headers: [], rows: [], contractors: [], dividends: [] },
    outgoingsMeta: { mode: "Cost", directCostsMode: "Contractors" },
  };

  const dd = buildDeepDiveData({
    ddType: "staffDel",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: 1500,
    yearIndex: 1,
    targetDate: new Date(2026, 3, 1),
    keyData,
  });

  const dcSection = (dd.sections || []).find((s) =>
    (s.items || []).some((it) => it.isJobDirectCost)
  );
  assert.ok(dcSection, "Expected Direct Costs / Contractors section in staffDel breakdown");
  const vendors = (dcSection.items || []).map((i) => i.vendor);
  assert.ok(vendors.includes("Freelance Lab"));
  assert.ok(vendors.includes("Contractor TBC"));
  const labItem = dcSection.items.find((i) => i.vendor === "Freelance Lab");
  assert.equal(labItem.client, "Natasha's Foundation");
  assert.equal(labItem.jobName, "Thinkery Case Studies");
  assert.equal(labItem.name, "Freelance Lab");
});

test("Phase 7: Spreadsheet keyboard navigation commits and moves correctly across grid coordinates", () => {
  const makeEvent = (key, extras = {}) => ({
    key,
    shiftKey: Boolean(extras.shiftKey),
    ctrlKey: Boolean(extras.ctrlKey),
    metaKey: Boolean(extras.metaKey),
    altKey: Boolean(extras.altKey),
    isComposing: false,
    target: {
      tagName: extras.tagName || "INPUT",
      type: extras.inputType || "text",
      value: extras.value ?? "1200",
      selectionStart: extras.selectionStart ?? 0,
      selectionEnd: extras.selectionEnd ?? 4,
    },
  });

  assert.deepEqual(resolveSpreadsheetKeyAction(makeEvent("Tab")), {
    action: "move",
    dir: "right",
    shouldCommit: true,
  });
  assert.deepEqual(resolveSpreadsheetKeyAction(makeEvent("Tab", { shiftKey: true })), {
    action: "move",
    dir: "left",
    shouldCommit: true,
  });
  assert.deepEqual(resolveSpreadsheetKeyAction(makeEvent("Enter")), {
    action: "move",
    dir: "down",
    shouldCommit: true,
  });
  assert.deepEqual(resolveSpreadsheetKeyAction(makeEvent("Enter", { shiftKey: true })), {
    action: "move",
    dir: "up",
    shouldCommit: true,
  });
  assert.deepEqual(resolveSpreadsheetKeyAction(makeEvent("Escape")), { action: "cancel" });

  // ArrowRight with full text selection commits & navigates right
  assert.deepEqual(resolveSpreadsheetKeyAction(makeEvent("ArrowRight")), {
    action: "move",
    dir: "right",
    shouldCommit: true,
  });
  // ArrowRight inside mid-string edit does not hijack cursor movement unless quickEntryMode=true
  assert.equal(
    resolveSpreadsheetKeyAction(makeEvent("ArrowRight", { selectionStart: 2, selectionEnd: 2 })),
    null
  );
  assert.deepEqual(
    resolveSpreadsheetKeyAction(makeEvent("ArrowRight", { selectionStart: 2, selectionEnd: 2 }), {
      quickEntryMode: true,
    }),
    { action: "move", dir: "right", shouldCommit: true }
  );

  // Grid navigation skips missing/gapped coordinates cleanly
  const editableSet = new Set(["1:0", "1:2", "2:0", "2:1"]);
  const isEditable = (r, c) => editableSet.has(`${r}:${c}`);
  assert.deepEqual(
    findNextGridCoordinate({ row: 1, col: 0, rowCount: 3, colCount: 3, dir: "right", isEditable }),
    { row: 1, col: 2 }
  );
  assert.deepEqual(
    findNextGridCoordinate({ row: 1, col: 0, rowCount: 3, colCount: 3, dir: "down", isEditable }),
    { row: 2, col: 0 }
  );
  assert.deepEqual(
    findNextGridCoordinate({ row: 2, col: 1, rowCount: 3, colCount: 3, dir: "left", isEditable }),
    { row: 2, col: 0 }
  );
  assert.deepEqual(
    findNextGridCoordinate({ row: 2, col: 0, rowCount: 3, colCount: 3, dir: "up", isEditable }),
    { row: 1, col: 0 }
  );

  assert.equal(isPrintableQuickEntryKey({ key: "5", ctrlKey: false, metaKey: false, altKey: false }), true);
  assert.equal(isPrintableQuickEntryKey({ key: "Tab", ctrlKey: false, metaKey: false, altKey: false }), false);
  assert.equal(isPrintableQuickEntryKey({ key: "c", ctrlKey: true, metaKey: false, altKey: false }), false);
});

test("Phase 8: Budget spreadsheet parser & row clearing patch keep fixed sheet_row_num coordinates", () => {
  const fyMonths = [
    "Apr-26", "May-26", "Jun-26", "Jul-26", "Aug-26", "Sep-26",
    "Oct-26", "Nov-26", "Dec-26", "Jan-27", "Feb-27", "Mar-27",
  ];
  const rows = [
    ["Budget FY 2026/27"],
    ["Item", "Section", "Delivery %", ...fyMonths],
    ["Revenue", "Overview — revenue", "", 10000, 11000, 12000, 12000, 12000, 12000, 13000, 13000, 13000, 14000, 14000, 15000],
    ["Jane Doe (Delivery)", "Contractor", "85%", 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000],
    ["Software licences", "Other expense", "", "£450.50", 450.5, 450.5, 450.5, 450.5, 450.5, 450.5, 450.5, 450.5, 450.5, 450.5, 450.5],
    ["Total expenses", "", "", 450.5, 450.5, 450.5],
    ["Jane Smith (Salary)", "Salary", "", 3000, 3000, 3000],
  ];

  const parsed = parseBudgetSpreadsheetRows(rows, { fyMonthLabels: fyMonths });
  assert.equal(parsed.matchedMonths.length, 12);
  const itemsByName = new Map(parsed.items.map((it) => [it.name, it]));
  assert.equal(itemsByName.get("Revenue")?.section, "overview_revenue");
  assert.equal(itemsByName.get("Revenue")?.months[0], 10000);
  assert.equal(itemsByName.get("Jane Doe (Delivery)")?.section, "contractor");
  assert.equal(itemsByName.get("Jane Doe (Delivery)")?.deliveryPct, 85);
  assert.equal(itemsByName.get("Software licences")?.section, "expense");
  assert.equal(itemsByName.get("Software licences")?.months[0], 450.5);
  // Summary total rows ignored & salary rows skipped with explanatory warning
  assert.equal(itemsByName.has("Total expenses"), false);
  assert.equal(itemsByName.has("Jane Smith (Salary)"), false);
  assert.ok(parsed.warnings.some((w) => /Skipped 1 salary row/i.test(w)));

  // Row clearing patch preserves row coordinates (never shifts sibling sheet_row_num)
  const expPatch = buildClearedBudgetRowPatch_(163, "expense");
  assert.equal(expPatch.sheet_row_num, 163);
  assert.equal(expPatch.sort_order, 163);
  assert.equal(expPatch.section, "expense");
  assert.equal(expPatch.name, "");
  assert.deepEqual(expPatch.monthly_values, {});

  // Budget import modal displays month-by-month preview columns alongside FY total
  const budgetModalSrc = fs.readFileSync(
    path.join(ROOT, "components/budget/ImportBudgetSpreadsheetModal.jsx"),
    "utf8"
  );
  assert.ok(budgetModalSrc.includes("displayMonthLabels"));
  assert.ok(budgetModalSrc.includes("item.months?.[mIdx]"));
  assert.ok(budgetModalSrc.includes("1440px"));
  assert.ok(budgetModalSrc.includes('useState("replace")'));
  assert.ok(budgetModalSrc.includes("Start from scratch"));
  assert.ok(budgetModalSrc.includes("sanitizeSpreadsheetTerms"));
  assert.match(budgetModalSrc, /\buseModalEscape\s*\(/);

  // BudgetView removes Cost/mth column, formats Del % as %, and narrows Name column by 10%
  const budgetViewSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  assert.equal(budgetViewSrc.includes("<span>Cost/mth</span>"), false);
  assert.ok(
    budgetViewSrc.includes("colSpan={isAdmin ? (isSalaryParityFy ? 22 : 20) : (isSalaryParityFy ? 20 : 18)}")
  );
  assert.ok(budgetViewSrc.includes("--sal-name-max-w: 110px"));
  assert.ok(budgetViewSrc.includes("formatBudgetPctDisplay"));
});

test("Phase 10: Activity event-type classifier and sparse Supabase categories cover Logins & access", () => {
  const pulseLogin = { category: "AUTH", action: "LOGIN_SUCCESS", summary: "User logged in via OTP" };
  const pmaUserCrud = { category: "SECURITY", action: "USER_CREATED", summary: "Created portal user" };
  const crmSync = { category: "CRM", action: "CRM_SYNC", summary: "Updated 2 pipeline jobs" };
  const salaryEdit = { category: "SALARIES", action: "COPY_SALARY_MONTH", summary: "Copied Apr-26 salaries to May-26" };

  assert.equal(classifyActivityEventType(pulseLogin), "logins");
  assert.equal(classifyActivityEventType(pmaUserCrud), "logins");
  assert.equal(classifyActivityEventType(crmSync), "crm");
  assert.equal(classifyActivityEventType(salaryEdit), "salaries");

  assert.equal(matchesActivityEventType(pulseLogin, "logins"), true);
  assert.equal(matchesActivityEventType(crmSync, "logins"), false);
  assert.equal(matchesActivityEventType(crmSync, "all"), true);

  const loginCats = getSparseSupabaseCategoriesForEventType("logins");
  assert.ok(Array.isArray(loginCats));
  assert.ok(loginCats.includes("AUTH"));
  assert.ok(loginCats.includes("PORTAL"));
  assert.ok(loginCats.includes("SECURITY"));
  assert.equal(getSparseSupabaseCategoriesForEventType("all"), null);
});

test("Phase 11 & Rule 7/13: Version bumped cleanly and EoM sub-tabs shown in manage-as mode", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.688, `Expected SYSTEM_VERSION >= 2.688, got ${SYSTEM_VERSION}`);

  // Verify ToolsView no longer hides .eom-subview-tabs behind {!managedClient && (
  const toolsSrc = readModuleFamilySource(ROOT, "components/ToolsView.jsx");
  assert.ok(toolsSrc.includes('className="eom-subview-tabs"'));
  assert.equal(toolsSrc.includes("{!managedClient && (\n            <div className=\"eom-subview-tabs\""), false);

  // Verify sanitizeSpreadsheetTerms handles non-admin messaging cleanly
  assert.equal(sanitizeSpreadsheetTerms("Master sheet synced for Row 14").toLowerCase().includes("master sheet"), false);
});

test("Nuanced iPhone auto-zoom guard and PMA Jobs date/likelihood layout hardening", () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "pages/_app.jsx"), "utf8");
  assert.ok(appSrc.includes("DEFAULT_VIEWPORT = \"width=device-width, initial-scale=1, viewport-fit=cover\""));
  assert.ok(appSrc.includes("IPHONE_NO_ZOOM_VIEWPORT = \"width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover\""));
  assert.ok(appSrc.includes("/iPhone|iPod/i.test"));
  assert.equal(/font-size:\s*16px\s*!important/i.test(appSrc), false);

  const portalJobsSrc = readModuleFamilySource(ROOT, "components/portal/PortalJobsView.jsx");
  assert.ok(portalJobsSrc.includes("minmax(0, 1fr)"));

  const helpersSrc = fs.readFileSync(path.join(ROOT, "components/jobsViewHelpers.jsx"), "utf8");
  assert.ok(helpersSrc.includes("minWidth: 0"));
  assert.ok(helpersSrc.includes("maxWidth: \"100%\""));
});

test("Budget month-header Copy from expenses option and single-month targetMonthIndices safety", async () => {
  const budgetViewSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  assert.ok(budgetViewSrc.includes("Copy from expenses ({expColMenu.label})"));
  assert.ok(budgetViewSrc.includes("targetMonthIdx={pullCurrentExpensesTarget?.monthIdx ?? null}"));

  const modalsSrc = fs.readFileSync(path.join(ROOT, "components/budget/BudgetExpensesModals.jsx"), "utf8");
  assert.ok(modalsSrc.includes("targetMonthIndices: [targetMonthIdx]"));
  assert.ok(modalsSrc.includes("removeUnusedUnlistedCategories: false"));
  assert.ok(modalsSrc.includes("Zero budget categories not in expenses for ${activeMonthLabel}"));

  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/budget.js"), "utf8");
  assert.ok(apiSrc.includes("targetMonthIndices must be a non-empty array of integers between 0 and 11."));

  const { applyPullExpensesToBudget } = await import("../../services/budgetPmaService.js");
  await assert.rejects(
    () =>
      applyPullExpensesToBudget({
        clientName: "Test Client",
        targetMonthIndices: [99],
        items: [],
      }),
    /targetMonthIndices must contain valid month indices between 0 and 11/i
  );

  const svcSrc = readModuleFamilySource(ROOT, "services/budgetPmaService.js");
  assert.ok(svcSrc.includes("const isPartialMonthCopy = activeMonthIndices.length < 12;"));
  assert.ok(svcSrc.includes("const allowRowRemoval = Boolean(removeUnusedUnlistedCategories && !isPartialMonthCopy);"));
});

test("Dropdowns and floating menus across Pulse & PMA dismiss on Escape key", () => {
  const expectedCaptureFiles = [
    "components/BudgetView.jsx",
    "components/expenses/ExpensesRoleExtensions.jsx",
    "components/outgoings/ContractorsRoleExtensions.jsx",
    "components/inbox/OptionAJobAssignModal.jsx",
    "components/NavShell.jsx",
    "components/portal/PortalShell.jsx",
    "components/portal/SetupHoldingGate.jsx",
    "components/salaries/SalariesPayrollModals.jsx",
    "components/salaries/SalaryCellBreakdownPopover.jsx",
    "components/portal/PulseCompareTrigger.jsx",
    "components/CellNoteIndicator.jsx",
    "components/budget/BudgetExpensesModals.jsx",
  ];
  for (const rel of expectedCaptureFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(
      src,
      /(?:useModalEscape\s*\(|addEventListener\(\s*"keydown",\s*\w+,\s*true\s*\))/,
      `Expected Escape handler (useModalEscape or capture-phase keydown listener) in ${rel}`
    );
  }
});

test("Expenses spreadsheet parser handles VAT, Delivery %, reconciled locks, sections, and 99-slot limits", async () => {
  assert.equal(parseExpenseVatCell("Yes"), "Yes");
  assert.equal(parseExpenseVatCell("20%"), "Yes");
  assert.equal(parseExpenseVatCell("Exempt"), "No");
  assert.equal(parseExpenseVatCell("0%"), "No");
  assert.equal(parseExpenseVatCell("-"), null);

  assert.equal(parseExpenseDeliveryPctCell("100%"), 100);
  assert.equal(parseExpenseDeliveryPctCell(0.5), 50);
  assert.equal(parseExpenseDeliveryPctCell("Delivery"), 100);
  assert.equal(parseExpenseDeliveryPctCell("Non-delivery"), 0);
  assert.equal(parseExpenseDeliveryPctCell(""), null);

  const fyMonthCols = [
    { label: "Apr 26", isoMonth: "2026-04", isReconciled: true },
    { label: "May 26", isoMonth: "2026-05", isReconciled: true },
    { label: "Jun 26", isoMonth: "2026-06", isReconciled: false },
    { label: "Jul 26", isoMonth: "2026-07", isReconciled: false },
    { label: "Aug 26", isoMonth: "2026-08", isReconciled: false },
    { label: "Sep 26", isoMonth: "2026-09", isReconciled: false },
    { label: "Oct 26", isoMonth: "2026-10", isReconciled: false },
    { label: "Nov 26", isoMonth: "2026-11", isReconciled: false },
    { label: "Dec 26", isoMonth: "2026-12", isReconciled: false },
    { label: "Jan 27", isoMonth: "2027-01", isReconciled: false },
    { label: "Feb 27", isoMonth: "2027-02", isReconciled: false },
    { label: "Mar 27", isoMonth: "2027-03", isReconciled: false },
  ];

  const existingExpenses = [
    { category: "Software & Subscriptions", vat: "Yes", deliveryPct: "0%", isDelivery: false, isSystemRow: false },
  ];

  const rows = [
    ["FY 2026/27 Expenses Upload"],
    ["Expense category", "VAT", "Delivery %", "Apr 26", "May 26", "Jun 26", "Jul 26"],
    ["Delivery expenses"],
    ["Freelance Design", "20%", "", 500, 600, 750, "£800.00"],
    ["Non-delivery expenses"],
    ["  software  &  subscriptions ", "", "", 100, 100, 200, 250],
    ["New Office Supplies", "No", "0%", 0, 0, 50, 75],
    ["Recharged expenses", "No", "0%", 10, 10, 10, 10],
    ["Total other expenses", "", "", 600, 700, 1000, 1125],
    ["Salaries"],
    ["John Doe", "", "", 3000, 3000, 3000, 3000],
  ];

  const parsed = parseExpensesSpreadsheetRows(rows, { fyMonthCols, existingExpenses });
  assert.equal(parsed.matchedMonths.length, 4);
  assert.equal(parsed.stats.reconciledMonthsCount, 2);
  assert.equal(parsed.stats.unlockedMonthsCount, 2);
  assert.ok(parsed.warnings.some((w) => /2 reconciled months.*locked and will be skipped/i.test(w)));
  assert.ok(parsed.warnings.some((w) => /Skipped 1 non-expense row/i.test(w)));

  const byName = new Map(parsed.items.map((it) => [it.name, it]));
  assert.equal(byName.has("Recharged expenses"), false);
  assert.equal(byName.has("Total other expenses"), false);
  assert.equal(byName.has("John Doe"), false);

  const freelance = byName.get("Freelance Design");
  assert.ok(freelance);
  assert.equal(freelance.vat, "Yes");
  assert.equal(freelance.deliveryPct, 100);
  assert.equal(freelance.lockedTotal, 1100);
  assert.equal(freelance.unlockedTotal, 1550);

  const software = byName.get("software  &  subscriptions");
  assert.ok(software);
  assert.equal(software.matchedExisting, true);
  assert.equal(software.vat, "Yes");
  assert.equal(software.deliveryPct, 0);
  assert.equal(software.unlockedTotal, 450);

  // Left-to-right fallback + duplicate detection + 99-slot warning (using unlocked FY months)
  const genericRows = [
    ["Category", "May 29", "Jun 29"],
    ["Travel", 100, 200],
    ["Travel", 150, 250],
  ];
  const unlockedFyCols = fyMonthCols.map((m) => ({ ...m, isReconciled: false }));
  const manyExisting = Array.from({ length: 99 }, (_, i) => ({
    category: `Existing Cat ${i + 1}`,
    vat: "No",
    deliveryPct: "0%",
    isSystemRow: false,
  }));
  const fallbackParsed = parseExpensesSpreadsheetRows(genericRows, {
    fyMonthCols: unlockedFyCols,
    existingExpenses: manyExisting,
  });
  assert.ok(fallbackParsed.warnings.some((w) => /mapped left-to-right/i.test(w)));
  assert.ok(fallbackParsed.warnings.some((w) => /Duplicate category name detected/i.test(w)));
  assert.ok(fallbackParsed.warnings.some((w) => /Up to 99 expense categories are supported/i.test(w)));
});

test("Expenses spreadsheet import API, service, and UI contracts satisfy hardening guards", () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/expenses.js"), "utf8");
  assert.ok(apiSrc.includes('action === "import_expenses_spreadsheet"'));
  assert.ok(apiSrc.includes("Cannot import more than 99 expense categories in one request."));
  assert.ok(apiSrc.includes("Monthly values per category cannot exceed 12."));
  assert.ok(apiSrc.includes("result?.requiresFormulaOverride"));
  assert.ok(apiSrc.includes("sanitizeExpResult(result)"));

  const svcSrc = fs.readFileSync(path.join(ROOT, "services/expensesService.js"), "utf8");
  assert.ok(svcSrc.includes("export async function importExpensesFySpreadsheet("));
  assert.ok(svcSrc.includes("if (mc.isReconciled)"));
  assert.ok(svcSrc.includes("All matched months in this financial year are reconciled and locked for editing."));

  const modalSrc = fs.readFileSync(
    path.join(ROOT, "components/expenses/ImportExpensesSpreadsheetModal.jsx"),
    "utf8"
  );
  assert.ok(modalSrc.includes("MAX_UPLOAD_BYTES"));
  assert.ok(modalSrc.includes("FormulaOverrideConfirmModal"));
  assert.ok(modalSrc.includes("displayMonthCols"));
  assert.ok(modalSrc.includes("item.months?.[mIdx]"));
  assert.ok(modalSrc.includes("monthlyTotals"));
  assert.ok(modalSrc.includes("1480px"));
  assert.ok(modalSrc.includes("useState(true)"));
  assert.ok(modalSrc.includes("When checked, matched existing categories update their VAT and delivery %"));
  assert.ok(modalSrc.includes("sanitizeSpreadsheetTerms"));
  assert.match(modalSrc, /\buseModalEscape\s*\(/);

  const viewSrc = readModuleFamilySource(ROOT, "components/portal/PortalOutgoingsView.jsx");
  const extSrc = fs.readFileSync(path.join(ROOT, "components/expenses/ExpensesRoleExtensions.jsx"), "utf8");
  assert.ok(viewSrc.includes("ImportExpensesSpreadsheetModal"));
  assert.ok(extSrc.includes("Import from file") || extSrc.includes("Import spreadsheet"));
});

test("Ready-mode cell navigation & commit-without-auto-edit across Pulse & PMA grids", () => {
  const mkKey = (key, extras = {}) => ({
    key,
    shiftKey: Boolean(extras.shiftKey),
    ctrlKey: Boolean(extras.ctrlKey),
    metaKey: Boolean(extras.metaKey),
    altKey: Boolean(extras.altKey),
    isComposing: Boolean(extras.isComposing),
  });

  // Escape, Tab, Arrows, Enter, F2, Delete/Backspace
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("Escape")), { action: "clearSelection" });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("Tab")), {
    action: "move",
    dir: "right",
    wrapHorizontal: true,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("Tab", { shiftKey: true })), {
    action: "move",
    dir: "left",
    wrapHorizontal: true,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("ArrowRight")), {
    action: "move",
    dir: "right",
    wrapHorizontal: false,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("ArrowLeft")), {
    action: "move",
    dir: "left",
    wrapHorizontal: false,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("ArrowDown")), {
    action: "move",
    dir: "down",
    wrapHorizontal: false,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("ArrowUp")), {
    action: "move",
    dir: "up",
    wrapHorizontal: false,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("Enter")), {
    action: "edit",
    quickEntry: true,
    selectAllOnOpen: true,
    caretAtEnd: false,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("F2")), {
    action: "edit",
    quickEntry: false,
    selectAllOnOpen: false,
    caretAtEnd: true,
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("Delete")), { action: "clearValue" });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("Backspace")), { action: "clearValue" });

  // Numeric mode + Rule 13 formula gating
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("5"), { mode: "numeric" }), {
    action: "type",
    initialValue: "5",
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("."), { mode: "numeric" }), {
    action: "type",
    initialValue: ".",
  });
  assert.equal(resolveReadyCellKeyAction(mkKey("-"), { mode: "numeric", allowNegative: false }), null);
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("-"), { mode: "numeric", allowNegative: true }), {
    action: "type",
    initialValue: "-",
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("£"), { mode: "numeric", currencySymbol: "£" }), {
    action: "type",
    initialValue: "",
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("€"), { mode: "numeric", currencySymbol: "€" }), {
    action: "type",
    initialValue: "",
  });
  assert.equal(resolveReadyCellKeyAction(mkKey("="), { mode: "numeric", allowFormula: false }), null);
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("="), { mode: "numeric", allowFormula: true }), {
    action: "type",
    initialValue: "=",
  });

  // Percent, Text, Yes/No modes + modifier/IME guards
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("8"), { mode: "percent" }), {
    action: "type",
    initialValue: "8",
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("%"), { mode: "percent" }), {
    action: "type",
    initialValue: "",
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("A"), { mode: "text" }), {
    action: "type",
    initialValue: "A",
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("y"), { mode: "yesno" }), {
    action: "toggleYesNo",
    value: "Yes",
  });
  assert.deepEqual(resolveReadyCellKeyAction(mkKey("n"), { mode: "yesno" }), {
    action: "toggleYesNo",
    value: "No",
  });
  assert.equal(resolveReadyCellKeyAction(mkKey("5", { ctrlKey: true })), null);
  assert.equal(resolveReadyCellKeyAction(mkKey("5", { metaKey: true })), null);
  assert.equal(resolveReadyCellKeyAction(mkKey("5", { altKey: true })), null);
  assert.equal(resolveReadyCellKeyAction(mkKey("5", { isComposing: true })), null);

  // scrollGridCellIntoView handles Node without DOM and mock scopes safely
  assert.equal(scrollGridCellIntoView('[data-test="missing"]'), null);
  let scrolledOpts = null;
  const mockEl = {
    scrollIntoView: (opts) => {
      scrolledOpts = opts;
    },
  };
  const mockScope = {
    querySelector: (sel) => (sel === '[data-test="active"]' ? mockEl : null),
  };
  assert.equal(scrollGridCellIntoView('[data-test="active"]', mockScope), mockEl);
  assert.deepEqual(scrolledOpts, { block: "nearest", inline: "nearest" });

  // Source regression checks across all 9 Pulse & PMA grid components
  const gridFiles = [
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/CashEditView.jsx",
    "components/portal/PortalNBToFindView.jsx",
    "components/BudgetView.jsx",
    "components/EditableSheetEditor.jsx",
  ];
  for (const rel of gridFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(src.includes("scrollGridCellIntoView"), `Expected scrollGridCellIntoView in ${rel}`);
  }

  const portalOutSrc = readModuleFamilySource(ROOT, "components/portal/PortalOutgoingsView.jsx");
  const commitPortalOutBlock = portalOutSrc.slice(
    portalOutSrc.indexOf("const commitInlineCellEdit ="),
    portalOutSrc.indexOf("const commitInlineCellEdit =") + 2400
  );
  assert.equal(commitPortalOutBlock.includes("startInlineCellEdit("), false);

  const portalSalSrc = fs.readFileSync(path.join(ROOT, "components/portal/PortalSalariesView.jsx"), "utf8");
  const commitPortalSalBlock = portalSalSrc.slice(
    portalSalSrc.indexOf("const commitInlineSalaryEdit ="),
    portalSalSrc.indexOf("const commitInlineSalaryEdit =") + 2400
  );
  assert.equal(commitPortalSalBlock.includes("startInlineSalaryEdit("), false);

  const nbSrc = fs.readFileSync(path.join(ROOT, "components/NBToFindView.jsx"), "utf8");
  const commitNbBlock = nbSrc.slice(
    nbSrc.indexOf("const commitInlineNbEditAndMove ="),
    nbSrc.indexOf("const commitInlineNbEditAndMove =") + 1600
  );
  assert.equal(commitNbBlock.includes("startInlineNbCellEdit("), false);

  assert.ok(portalSalSrc.includes('<PortalOutgoingsView'));
  assert.ok(portalSalSrc.includes('category="dividends"'));

  const budSrc = (readModuleFamilySource(process.cwd(), "components/BudgetView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetLowerSectionsAndModals.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/budget/BudgetEditableCells.jsx"), "utf8"));
  assert.ok(budSrc.includes("editableOpts?.selectAllOnFocus !== false"));

  const sheetEdSrc = fs.readFileSync(path.join(ROOT, "components/EditableSheetEditor.jsx"), "utf8");
  assert.ok(sheetEdSrc.includes("editableOpts?.selectAllOnOpen !== false"));
});
