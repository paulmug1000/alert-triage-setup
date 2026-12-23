import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const appRoot = path.resolve(process.cwd());

function readRel(relPath) { return readModuleFamilySource(appRoot, relPath); }

const {
  ALL_VIEW_STATE_PARAM_KEYS,
  buildPortalViewSwitchUrl,
  readPortalSearchParams,
  syncPortalViewParams,
} = await import("../../utils/portalUrlState.js");

test("Cat114.1: ALL_VIEW_STATE_PARAM_KEYS includes 'tab', has no duplicates, and strips view params on switch", () => {
  assert.ok(ALL_VIEW_STATE_PARAM_KEYS.includes("tab"), "ALL_VIEW_STATE_PARAM_KEYS must include 'tab'");
  assert.equal(
    new Set(ALL_VIEW_STATE_PARAM_KEYS).size,
    ALL_VIEW_STATE_PARAM_KEYS.length,
    "ALL_VIEW_STATE_PARAM_KEYS must not contain duplicate keys"
  );

  const switched = buildPortalViewSwitchUrl(
    "/pulse",
    "?client=ClientB&view=contractors&tab=jobs&q=Acme&filter=confirmed",
    "month"
  );
  assert.equal(switched, "/pulse?client=ClientB");
});

test("Cat114.2: readPortalSearchParams & syncPortalViewParams are scoped to /pulse and /portal paths", () => {
  const prevWindow = globalThis.window;
  const replaceCalls = [];
  try {
    globalThis.window = {
      location: { pathname: "/pma", search: "?nav=views&tab=contractors&q=leak&filter=confirmed" },
      history: { state: {}, replaceState: (...args) => replaceCalls.push(args) },
    };
    const pmaParams = readPortalSearchParams();
    assert.equal(pmaParams.toString(), "", "readPortalSearchParams must return empty params on /pma");

    syncPortalViewParams("month", { period: "2026-03" });
    assert.equal(replaceCalls.length, 0, "syncPortalViewParams must not mutate /pma URLs");

    globalThis.window = {
      location: { pathname: "/pulse", search: "?view=jobs&q=Acme&filter=confirmed" },
      history: { state: {}, replaceState: (...args) => replaceCalls.push(args) },
    };
    const pulseParams = readPortalSearchParams();
    assert.equal(pulseParams.get("q"), "Acme");
    assert.equal(pulseParams.get("filter"), "confirmed");

    syncPortalViewParams("jobs", { q: "" });
    assert.equal(replaceCalls.length, 1, "syncPortalViewParams should update /pulse URLs");
    assert.equal(replaceCalls[0][2], "/pulse?view=jobs&filter=confirmed");
  } finally {
    globalThis.window = prevWindow;
  }
});

test("Cat114.3: DeferredSearchInput supports resetKey and cancels pending debounced commits", () => {
  const src = readRel("components/DeferredSearchInput.jsx");
  assert.ok(src.includes("resetKey = undefined"), "DeferredSearchInput must accept resetKey");
  assert.ok(src.includes("lastResetKeyRef"), "DeferredSearchInput must track lastResetKeyRef");
  assert.ok(
    /resetKey === lastResetKeyRef\.current[\s\S]*?clearPendingTimer\(\)/.test(src),
    "DeferredSearchInput resetKey effect must cancel pending debounce timer"
  );
  assert.ok(
    /resetKey === lastResetKeyRef\.current[\s\S]*?committedQueueRef\.current = \[\]/.test(src),
    "DeferredSearchInput resetKey effect must clear committedQueueRef"
  );
});

test("Cat114.4: All PMA edit, alert, tool, setup, settings, and shell views reset search/filter state on client switch", () => {
  const contracts = [
    ["components/portal/PortalOutgoingsView.jsx", ["setSelectedContractorBillKeys(new Set())", "setTrayDetailItemId(null)", "setJobAssignModalState(null)"]],
    ["hooks/useOutgoings.js", ["setDirectCostsShowAll(false)"]],
    ["components/portal/PortalInvoicesView.jsx", ["setUnassignedModalOpen(false)", "setAssignModalCtx(null)"]],
    ["components/OutgoingsView.jsx", ["keyFetchSeqRef", "dcFetchSeqRef", "setKeyDataState({ cid: \"\", data: null })"]],
    ["components/InvoicesView.jsx", ["lastFetchedKeyRef", "setPortalInvoicesData(null)", "setPortalInvoicesError(null)"]],
    ["components/JobsView.jsx", ["key={jobsClient.clientId}", "setJobsClient(null)", "setJobsData(null)", "setJobsKeyData(null)"]],
    ["components/SalariesView.jsx", ["key={`${activeClientId || selectedClient.clientName}_salaries`}", "setSelectedClient(null)", "setKeyData(null)", "setSalariesData(null)"]],
    ["components/CommissionsView.jsx", ["key={selectedClient?.clientId || selectedClient?.clientName || \"none\"}", "setViewingJobTarget(null)"]],
    ["components/ExpensesView.jsx", ["key={`${activeClientId || selectedClient.clientName}_expenses`}", "setSelectedClient(null)", "setKeyData(null)"]],
    ["components/BudgetView.jsx", ["setSalariesSearch(\"\")", "setContractorsSearch(\"\")", "setExpensesSearch(\"\")", "setExpensesFilter(\"all\")", "resetKey={selectedClient?.clientId || selectedClient?.clientName || \"\"}"]],
    ["components/budget/BudgetSalaryModals.jsx", ["setIncludeLeavers(false)"]],
    ["components/VATView.jsx", ["setShowAllVatBillFys(false)", "setShowOtherVatScheme(false)"]],
    ["components/AlertSelectionView.jsx", ["setAlertSearchQuery(\"\")", "setAlertPriorityFilter(\"all\")", "setAlertTypeFilter(\"all\")"]],
    ["components/RevenueCheckTab.jsx", ["setFilterMode(\"all\")", "setSearchQuery(\"\")", "resetKey={selectedClient || \"\"}"]],
    ["components/CashflowReconTab.jsx", ["key={selectedClient || \"none\"}"]],
    ["components/CashflowWorkbenchView.jsx", ["setFilterCategory(\"ALL\")", "setFilterAccount(\"ALL\")", "setGroupByAccount(false)", "setSearchTerm(\"\")", "setGuidedReviewSearch(\"\")", "setFilterOnlyUnreconSection(true)", "resetKey={selectedClient || \"\"}"]],
    ["components/ClientSettingsView.jsx", ["setSettingsSearchQuery(\"\")", "setBankSearchQuery(\"\")", "setPreviewJobTab(\"confirmed\")", "setShowClientSecret(false)", "setShowBankModal(false)", "resetKey={selectedClientName || \"\"}"]],
    ["components/SetupView.jsx", ["setOverviewSearch(\"\")", "setOverviewFilter(\"all\")", "setShowChecklistHistory(false)", "selectedClient?.clientId || selectedClient?.clientName"]],
    ["components/CrossCheckView.jsx", ["prevCrossCheckClientRef", "setPeriodPreset(\"all\")", "setIncludeYear0(false)", "setFleetSearch(\"\")", "setFleetFilter(\"all\")"]],
    ["components/NavShell.jsx", ["if (!manageDropdownOpen) setManageClientSearch(\"\")", "if (!pulseDropdownOpen) setClientSearch(\"\")"]],
    ["components/PmaClientNoteBadge.jsx", ["setDrawerOpen(false)"]],
    ["components/portal/PulseNotesDrawer.jsx", ["setSearchTerm(\"\")", "setReplyOpenMap({})", "setReplyDrafts({})"]],
    ["components/portal/PortalCommissionsView.jsx", ["setPayeeFilter(py || \"all\")", "setMonthFilter(mo || \"all\")", "setSearchTerm(q || \"\")"]],
    ["pages/triage.jsx", ["managedClient?.clientId || managedClient?.clientName || \"\""]],
    ["pages/portal/index.jsx", ["selectedClientRef.current?.clientId || selectedClientRef.current?.clientName", "setHelpInitialTarget({ articleId: \"\", categoryId: \"\", nonce: 0 })"]],
  ];

  for (const [relPath, snippets] of contracts) {
    const src = readRel(relPath);
    for (const snippet of snippets) {
      assert.ok(src.includes(snippet), `${relPath} must include ${snippet}`);
    }
  }
});

test("Cat114.5: Outgoings/Invoices placing setters are memoized and OutgoingsView reset effect only runs on client change", () => {
  const useOutgoingsSrc = readRel("hooks/useOutgoings.js");
  assert.match(
    useOutgoingsSrc,
    /const setOutgoingsPlacing = useCallback\(\(val\) => \{[\s\S]*?\}, \[\]\);/,
    "useOutgoings.js must memoize setOutgoingsPlacing with an empty dependency array"
  );

  const useInvoicesSrc = readRel("hooks/useInvoices.js");
  assert.match(
    useInvoicesSrc,
    /const setInvoicesPlacing = useCallback\(\(val\) => \{[\s\S]*?\}, \[\]\);/,
    "useInvoices.js must memoize setInvoicesPlacing with an empty dependency array"
  );

  const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    portalOutSrc.includes("contractorsSubModeExplicitRef"),
    "PortalOutgoingsView.jsx must track contractorsSubModeExplicitRef for client-switch & mode reset"
  );
  assert.match(
    portalOutSrc,
    /useEffect\(\(\) => \{\s*setShowUnusedItems\(false\);[\s\S]*?setSelectedContractorBillKeys\(new Set\(\)\);[\s\S]*?\}, \[clientId, category/,
    "PortalOutgoingsView.jsx client-switch reset effect must clear selection and drawer state on client switch"
  );

  const invoicesViewSrc = readRel("components/InvoicesView.jsx");
  assert.ok(
    invoicesViewSrc.includes("prevClientKeyRef"),
    "InvoicesView.jsx must track prevClientKeyRef for client-switch reset"
  );
});
