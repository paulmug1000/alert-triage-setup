import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(process.cwd());

const {
  compileSearchQuery,
  findFirstSearchMatchIndex,
  findSearchHighlightRanges,
  matchesCompiledSearchQuery,
  matchesSearchQuery,
  parseSearchQuery,
  textContainsExactPhrase,
  tokenizeJobSearchQuery,
} = await import("../../utils/searchHelpers.js");

const {
  filterAndSortPortalInvoices,
  getPortalJobNestedMatchSummary,
  getPortalJobSearchScore,
  matchesPortalJobSearch,
} = await import("../../utils/portalInvoicesHelpers.js");

const {
  filterAndSortPortalDirectCosts,
} = await import("../../utils/portalDirectCostsHelpers.js");

const {
  filterNonCashAdditions,
} = await import("../../utils/cashflowComparisonHelpers.js");

const { searchPortalHelp } = await import("../../config/portalHelpContent.js");
const { searchPmaHelp } = await import("../../config/pmaHelpContent.js");
const { searchClientSettings } = await import("../../config/clientSettingsSearchIndex.js");

test("Cat280.1: parseSearchQuery handles straight/curly quotes, mixed terms, separators, apostrophes, and unclosed quotes", () => {
  // Straight double quotes preserving internal punctuation & spaces
  const q1 = parseSearchQuery('"GC : S&M : Sep"');
  assert.deepEqual(q1.phrases, ["gc : s&m : sep"]);
  assert.deepEqual(q1.tokens, []);
  assert.equal(q1.hasQuotes, true);
  assert.equal(q1.isEmpty, false);

  // Curly/smart double quotes
  const q2 = parseSearchQuery("\u201CRSC - 296\u201D \u201CGong cha\u201D");
  assert.deepEqual(q2.phrases, ["rsc - 296", "gong cha"]);
  assert.deepEqual(q2.tokens, []);
  assert.equal(q2.hasQuotes, true);

  // Mixed phrases + unquoted tokens + standalone separator dropped
  const q3 = parseSearchQuery('"Gong cha" - Sep : Q4');
  assert.deepEqual(q3.phrases, ["gong cha"]);
  assert.deepEqual(q3.tokens, ["sep", "q4"]);
  assert.deepEqual(tokenizeJobSearchQuery('"Gong cha" - Sep : Q4'), ["gong cha", "sep", "q4"]);

  // Unclosed opening quote while typing
  const q4 = parseSearchQuery('"Gong cha');
  assert.deepEqual(q4.phrases, ["gong cha"]);
  assert.deepEqual(q4.tokens, []);
  assert.equal(q4.hasQuotes, true);

  // Empty and quote-only queries
  assert.equal(parseSearchQuery("").isEmpty, true);
  assert.equal(parseSearchQuery("   ").isEmpty, true);
  assert.equal(parseSearchQuery('"').isEmpty, true);
  assert.equal(parseSearchQuery('""').isEmpty, true);
  assert.equal(parseSearchQuery("\u201C\u201D").isEmpty, true);

  // Single quotes / apostrophes and mid-word inch marks preserved verbatim
  const q5 = parseSearchQuery("O'Brien's Nando's 12\" monitor");
  assert.deepEqual(q5.phrases, []);
  assert.deepEqual(q5.tokens, ["o'brien's", "nando's", '12"', "monitor"]);
  assert.equal(q5.hasQuotes, false);

  // Punctuation-only fallback
  const q6 = parseSearchQuery("-");
  assert.deepEqual(q6.tokens, ["-"]);
  assert.equal(q6.isEmpty, false);

  // compileSearchQuery returns already-compiled object cleanly
  const compiled = compileSearchQuery('"Acme Media" build');
  assert.equal(compileSearchQuery(compiled), compiled);
});

test("Cat280.2: Exact-phrase matching enforces alphanumeric boundaries, field isolation, and numeric amounts", () => {
  // Alphanumeric boundary enforcement
  assert.equal(textContainsExactPhrase("gc : s&m : sep", "sep"), true);
  assert.equal(textContainsExactPhrase("1-sep-26", "sep"), true);
  assert.equal(textContainsExactPhrase("september", "sep"), false);
  assert.equal(textContainsExactPhrase("inv-100", "inv-100"), true);
  assert.equal(textContainsExactPhrase("inv-1001", "inv-100"), false);
  assert.equal(textContainsExactPhrase("gong cha ltd", "gong cha"), true);
  assert.equal(textContainsExactPhrase("£2,500.00", "£2,500"), true);
  assert.equal(textContainsExactPhrase("£2,5000.00", "£2,500"), false);
  assert.equal(textContainsExactPhrase("web design agency", "web design"), true);
  assert.equal(textContainsExactPhrase("web designer", "web design"), false);

  // Field boundary isolation
  assert.equal(matchesSearchQuery(["Acme Media", "Website Redesign"], '"Media Website"'), false);
  assert.equal(matchesSearchQuery(["Acme Media", "Website Redesign"], "Media Website"), true);
  assert.equal(matchesSearchQuery(["Acme Media", "Website Redesign"], '"Acme Media" "Website Redesign"'), true);

  // Empty / quote-only defaults vs emptyReturnsFalse
  assert.equal(matchesSearchQuery("anything", '"'), true);
  assert.equal(matchesSearchQuery("anything", '"', { emptyReturnsFalse: true }), false);

  // Numeric amount matching for cashflow searches
  const parsedAmt = compileSearchQuery("250.5");
  assert.equal(
    matchesCompiledSearchQuery(["Supplier Ltd", "Monthly fee"], parsedAmt, {
      numericAmounts: [250.5],
    }),
    true
  );
  assert.equal(
    matchesCompiledSearchQuery(["Supplier Ltd", "Monthly fee"], compileSearchQuery("£1,250.00"), {
      numericAmounts: [1250],
    }),
    true
  );
  assert.equal(
    matchesCompiledSearchQuery(["Supplier Ltd", "Monthly fee"], compileSearchQuery('"250"'), {
      numericAmounts: [250],
    }),
    false
  );
});

test("Cat280.3: findSearchHighlightRanges & findFirstSearchMatchIndex highlight exact phrases accurately", () => {
  // Boundary-aware exact phrase highlight ("Sep" inside "September - Sep" highlights only trailing Sep)
  const text = "September - Sep";
  const ranges = findSearchHighlightRanges(text, '"Sep"');
  assert.deepEqual(ranges, [[12, 15]]);
  assert.equal(text.slice(ranges[0][0], ranges[0][1]), "Sep");

  // Full contiguous phrase highlight
  const full = "Gong cha Ltd — GC : S&M : Sep";
  const fullRanges = findSearchHighlightRanges(full, '"GC : S&M : Sep"');
  assert.deepEqual(fullRanges, [[15, 29]]);
  assert.equal(full.slice(fullRanges[0][0], fullRanges[0][1]), "GC : S&M : Sep");

  // Overlapping ranges merge cleanly
  const merged = findSearchHighlightRanges("Web Design Studio", '"Web Design" design');
  assert.deepEqual(merged, [[0, 10]]);

  // First match index respects exact-phrase boundary
  assert.equal(findFirstSearchMatchIndex("september - sep", '"Sep"'), 12);
  assert.equal(findFirstSearchMatchIndex("september only", '"Sep"'), -1);
});

test("Cat280.4: End-to-end Pulse & PMA helper integration with quoted exact phrases", () => {
  const sepJob = {
    id: "gc-sep",
    type: "Confirmed",
    client: "Gong cha Ltd",
    jobName: "GC : S&M : Sep",
    projectCode: "RSC - 296",
    productLine: "PL1 - Big & Corporate",
    invoices: [{ ref: "INV-100", amount: "£2,500.00", status: "Paid", sendDate: "2026-09-30" }],
  };
  const augJob = {
    id: "gc-aug",
    type: "Confirmed",
    client: "Gong cha Ltd",
    jobName: "GC : S&M : Aug",
    projectCode: "RSC - 296",
    productLine: "PL1 - Big & Corporate",
    invoices: [{ ref: "INV-1001", amount: "£2,500.00", status: "Paid", sendDate: "2026-09-05" }],
  };

  // Quoted job name matches Sep job only (excludes Aug job that only had a Sep invoice date)
  assert.equal(matchesPortalJobSearch(sepJob, '"GC : S&M : Sep"'), true);
  assert.equal(matchesPortalJobSearch(augJob, '"GC : S&M : Sep"'), false);

  // Quoted invoice ref enforces trailing boundary (INV-100 != INV-1001)
  assert.equal(matchesPortalJobSearch(sepJob, '"INV-100"'), true);
  assert.equal(matchesPortalJobSearch(augJob, '"INV-100"'), false);

  // Cross-field quoted phrase must NOT match across client + jobName boundary
  assert.equal(matchesPortalJobSearch(sepJob, '"Ltd GC"'), false);
  assert.equal(matchesPortalJobSearch(sepJob, '"Gong cha Ltd" "GC : S&M : Sep"'), true);
  assert.equal(getPortalJobSearchScore(sepJob, '"Gong cha Ltd" "GC : S&M : Sep"'), 500);
  assert.equal(getPortalJobNestedMatchSummary(sepJob, '"Gong cha Ltd" "GC : S&M : Sep"').collapseToSummary, true);

  // Quoted code surfaces only the Code pill
  const codeSummary = getPortalJobNestedMatchSummary(sepJob, '"RSC - 296"');
  assert.equal(codeSummary.collapseToSummary, false);
  assert.equal(codeSummary.items.length, 1);
  assert.equal(codeSummary.items[0].label, "Code");

  // Invoices helper
  const invRows = [
    { id: "i1", status: "Sent", sendDate: "2026-12-01", _searchText: "inv-100\nacme media\nweb design agency" },
    { id: "i2", status: "Sent", sendDate: "2026-12-02", _searchText: "inv-1001\nacme media\nweb designer" },
  ];
  assert.deepEqual(
    filterAndSortPortalInvoices(invRows, { period: "all", q: '"Web Design"' }).map((r) => r.id),
    ["i1"]
  );
  assert.deepEqual(
    filterAndSortPortalInvoices(invRows, { period: "all", q: '"INV-100"' }).map((r) => r.id),
    ["i1"]
  );
  assert.deepEqual(
    filterAndSortPortalInvoices(invRows, { period: "all", q: '"media web"' }).map((r) => r.id),
    []
  );

  // Direct costs helper
  const dcRows = [
    { id: "d1", status: "Paid", recDate: "2026-12-01", _searchText: "po-42\nprint hub\nlitho run" },
    { id: "d2", status: "Paid", recDate: "2026-12-02", _searchText: "po-420\nprint hub\ndigital litho" },
  ];
  assert.deepEqual(
    filterAndSortPortalDirectCosts(dcRows, { period: "all", q: '"PO-42"' }).map((r) => r.id),
    ["d1"]
  );
  assert.deepEqual(
    filterAndSortPortalDirectCosts(dcRows, { period: "all", q: '"print" "litho run"' }).map((r) => r.id),
    ["d1"]
  );

  // Cashflow non-cash filter preserves numeric matching & keyword prefix matching
  const nonCash = [
    { payee: "Acme Corp", particulars: "Depreciation charge", amount: "500.00", date: "2026-12-01" },
    { payee: "Beta Ltd", particulars: "Charge depreciation", amount: "250.00", date: "2026-12-02" },
  ];
  assert.equal(filterNonCashAdditions(nonCash, { searchTerm: '"Depreciation charge"' }).length, 1);
  assert.equal(filterNonCashAdditions(nonCash, { searchTerm: '"Depreciation" 500' }).length, 1);
  assert.equal(filterNonCashAdditions(nonCash, { searchTerm: "non-cash" }).length, 2);

  // Help & settings search respect quoted exact phrases vs empty quote-only queries
  assert.equal(searchPortalHelp('"').articles.length, 0);
  assert.equal(searchPmaHelp('"').articles.length, 0);
  assert.equal(searchClientSettings('"').length, 0);

  const exactHelp = searchPmaHelp('"cashflow timing"', { isAdmin: true });
  const scatteredHelp = searchPmaHelp('"zzzz nonexistent phrase"', { isAdmin: true });
  assert.equal(scatteredHelp.articles.length, 0);
  assert.equal(scatteredHelp.settings.length, 0);
  assert.ok(exactHelp.articles.length + exactHelp.settings.length > 0);

  // Settings exact phrase enforces word boundaries ("bank accounts" matches; singular "bank account" does not)
  const unquotedSettings = searchClientSettings("bank account", { isAdmin: true });
  const exactPluralSettings = searchClientSettings('"bank accounts"', { isAdmin: true });
  const exactSingularSettings = searchClientSettings('"bank account"', { isAdmin: true });
  assert.ok(unquotedSettings.length > 0);
  assert.ok(exactPluralSettings.length > 0);
  assert.ok(exactPluralSettings.length <= unquotedSettings.length);
  assert.equal(exactSingularSettings.length, 0);
});

test("Cat280.5: Coverage guard — every Portal, PMA, modal, and backend search site uses searchHelpers", () => {
  const mustUseSearchHelpers = [
    "utils/jobSearchHelpers.js",
    "utils/portalInvoicesHelpers.js",
    "utils/portalDirectCostsHelpers.js",
    "utils/cashflowComparisonHelpers.js",
    "components/jobsViewHelpers.jsx",
    "config/portalHelpContent.js",
    "config/pmaHelpContent.js",
    "config/clientSettingsSearchIndex.js",
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalJobEditModal.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalInvoiceDetailModal.jsx",
    "components/portal/PortalDirectCostDetailModal.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/PortalCommissionsView.jsx",
    "components/portal/CompanyChooser.jsx",
    "components/portal/PulseNotesDrawer.jsx",
    "components/portal/PulseCompareDrawer.jsx",
    "components/portal/DeepDivePopover.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
    "components/portal/PipelineTrendsSection.jsx",
    "components/NavShell.jsx",
    "components/HomeView.jsx",
    "components/AlertSelectionView.jsx",
    "components/alerts/ActionedAlertsTabView.jsx",
    "components/alerts/SnoozedAlertsTabView.jsx",
    "components/IgnoredAlertsView.jsx",
    "components/ClientSelectionView.jsx",
    "components/ClientRegistryCard.jsx",
    "components/ClientSettingsView.jsx",
    "components/FleetClientSettingsMatrixView.jsx",
    "components/BudgetView.jsx",
    "components/budget/BudgetExpensesModals.jsx",
    "components/budget/BudgetSalaryModals.jsx",
    "components/CashflowWorkbenchView.jsx",
    "components/cash/recon/ReconStep2TransactionsTable.jsx",
    "components/CrossCheckView.jsx",
    "components/eomCrossCheck/EomCrossCheckStep1Revenue.jsx",
    "components/EditClientSelector.jsx",
    "components/EditSetupProcessView.jsx",
    "components/SetupView.jsx",
    "components/SettingsView.jsx",
    "components/settings/PmaAlertDefinitionsSection.jsx",
    "components/IntegrationsView.jsx",
    "components/UserManagementCard.jsx",
    "components/AdminWorkbookInspectorModal.jsx",
    "components/AssignAccountingItemsModal.jsx",
    "components/DirectCostsEditModal.jsx",
    "components/ExploreJobsModal.jsx",
    "components/FormattedVirtualSheetModal.jsx",
    "components/inbox/OptionAJobAssignModal.jsx",
    "components/inbox/UnassignedItemsModal.jsx",
    "components/integrations/CrmSourcePickerModal.jsx",
    "components/InvoicesEditModal.jsx",
    "components/JobCommissionsModal.jsx",
    "components/MasterComparisonSheetModal.jsx",
    "components/OnboardClientModal.jsx",
    "components/OutgoingsContractorPickerModal.jsx",
    "components/setup/CategoryMappingSuggestionModal.jsx",
    "components/setup/SelectBankAccountsModal.jsx",
    "services/pulseNotesService.js",
    "pages/api/setup/drive-folders.js",
    "services/alertMemory.js",
    "services/relationalAdminInspectorService.js",
  ];

  for (const rel of mustUseSearchHelpers) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(src.includes("searchHelpers"), `${rel} must import from searchHelpers`);
  }
});
