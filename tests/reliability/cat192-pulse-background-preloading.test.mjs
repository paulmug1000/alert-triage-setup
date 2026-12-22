import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), "utf8");
}

test("Cat192.1: Pulse portal enforces uncontested Home-first load, defers non-critical calls, and preloads all chunks & 6 dataset waves", () => {
  const portalSrc = readRel("pages/portal/index.jsx");
  const notesSrc = readRel("contexts/PulseNotesContext.jsx");

  // Home-first readiness gate & deferred non-critical requests
  assert.ok(portalSrc.includes("const isPrimaryViewReady = useMemo("), "PortalPage must compute isPrimaryViewReady");
  assert.ok(
    portalSrc.includes("deferInitialLoad={!isPrimaryViewReady && !router.query.noteId}"),
    "PortalPage must defer PulseNotesProvider initial load until primary view is ready"
  );
  assert.ok(
    notesSrc.includes("deferInitialLoad = false") && notesSrc.includes("if (deferInitialLoad && !initialNoteId && !drawerState.isOpen) return;"),
    "PulseNotesProvider must support deferInitialLoad without blocking initial Home paint"
  );
  assert.ok(
    portalSrc.includes('if (isLiveOnly) {\n      // Wait until the primary landing view is ready so Home paint is never contested') ||
      portalSrc.includes("if (!isPrimaryViewReady) {"),
    "PortalPage must defer isLiveOnly setup status check until isPrimaryViewReady"
  );
  assert.ok(
    portalSrc.includes("logAccessTimerRef.current = setTimeout("),
    "PortalPage must defer log-access POST so it does not compete with Home payload"
  );

  // Post-paint rAF gate + Track A dynamic chunk pre-warming + Track B 6-wave dataset preloader
  assert.ok(portalSrc.includes("portalChunkLoaders"), "PortalPage must define portalChunkLoaders for next/dynamic pre-warming");
  assert.ok(portalSrc.includes("requestAnimationFrame"), "PortalPage preloader must wait for post-paint animation frames");
  assert.ok(portalSrc.includes("requestIdleCallback"), "PortalPage chunk pre-warmer must use requestIdleCallback");

  for (const key of [
    "fetchKeyData",
    "fetchCashflow",
    "fetchInvoices",
    "fetchDirectCosts",
    "fetchBudget",
    "fetchSalariesMatrix",
    "fetchNbDetail",
    "fetchLeadSourceAnalysis",
    "/api/portal/taxes?",
    "/api/portal/commissions?",
    "/api/portal/cash-weekly?",
    "/api/portal/customer-payment-stats?",
    "/api/portal/scenarios?",
    "/api/pma/expenses?",
  ]) {
    assert.ok(portalSrc.includes(key), `PortalPage background preloader must include ${key}`);
  }

  // Lifted props passed to child views (no redundant mount spinners)
  assert.ok(portalSrc.includes("matrixData={salariesMatrixData}"), "PortalPage must pass matrixData to PortalSalariesView");
  assert.ok(portalSrc.includes("detailData={nbDetailData}"), "PortalPage must pass detailData to PortalNBToFindView");

  // Bounded LRU per-client snapshot cache across company switches
  assert.ok(portalSrc.includes("portalClientSnapshotsRef"), "PortalPage must retain bounded LRU snapshots across company switches");
  assert.ok(portalSrc.includes("PORTAL_CLIENT_SNAPSHOT_LIMIT"), "PortalPage snapshot cache must be bounded");
  assert.ok(portalSrc.includes("restoreClientSnapshot"), "PortalPage must restore cached company snapshots synchronously");

  // PMA -> Pulse handoff forwards cached payload/performanceData
  const navShellSrc = readRel("components/NavShell.jsx");
  assert.ok(
    navShellSrc.includes("payload: cachedPayloadEntry") && navShellSrc.includes("performanceData: cachedPerfEntry"),
    "NavShell must include fresh cached payload/performanceData in __PULSE_PORTAL_HANDOFF__"
  );
});

test("Cat192.2: Child views (Taxes, Commissions, Cashflow, Scenarios, Outgoings) use role-safe AppGlobals caches", () => {
  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(vatSrc.includes("resolvePortalTaxesCacheType"), "VATView must export role-safe portal taxes cache type helper");
  assert.ok(vatSrc.includes('"portal_taxes_mgr"') && vatSrc.includes('"portal_taxes_sr"') && vatSrc.includes('"portal_taxes_std"'));
  assert.ok(vatSrc.includes("getInFlightPrefetch(`${taxesCacheType}_${cid}`)"), "VATView must promote in-flight portal taxes prefetches");

  const commSrc = readRel("hooks/useClientCommissions.js");
  assert.ok(commSrc.includes("useOptionalAppGlobals"), "useClientCommissions must integrate with AppGlobals cache");
  assert.ok(commSrc.includes("_inFlightCommissions"), "useClientCommissions must deduplicate concurrent requests");
  assert.ok(commSrc.includes("portal_commissions_totals") && commSrc.includes("portal_commissions"));

  const cashSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(cashSrc.includes("portal_cash_weekly_senior") && cashSrc.includes("portal_cash_weekly"));
  assert.ok(cashSrc.includes("portal_payment_stats"), "CashflowView must cache customer payment stats");
  assert.ok(cashSrc.includes("useOptionalAppGlobals"), "CashflowView must use AppGlobals cache");

  const scenSrc = readRel("components/portal/ScenariosView.jsx");
  assert.ok(scenSrc.includes("portal_scenarios_senior") && scenSrc.includes("portal_scenarios"));
  assert.ok(scenSrc.includes("useOptionalAppGlobals"), "ScenariosView must use AppGlobals cache");

  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(outSrc.includes('getCachedClientData(clientId, "expenses")'));
  assert.ok(outSrc.includes('setCachedClientData(clientId, "expenses", json)'));
});

test("Cat192.3: PMA preloader skips /pulse & /portal, aligns with unified views, clears on user change, and wires prefetch promotion", () => {
  const globalsSrc = readRel("hooks/useAppGlobals.js");
  assert.ok(globalsSrc.includes("isPortalSurfacePath()"), "useAppGlobals must skip PMA auto-preload on /pulse and /portal");
  assert.ok(globalsSrc.includes("createPmaClientCacheStore(20)"), "useAppGlobals must size LRU store to 20 clients");
  assert.ok(globalsSrc.includes("prevUserScopeRef"), "useAppGlobals must clear client cache when user/role changes");
  assert.ok(globalsSrc.includes("portal_invoices_${cid}") && globalsSrc.includes("portal_direct_costs_${cid}"));
  assert.ok(globalsSrc.includes("pma_commissions_${cid}"));
  assert.ok(globalsSrc.includes("portal_lead_source_${cid}"));
  assert.ok(!globalsSrc.includes('action: "get_outgoings_inbox"'), "Legacy get_outgoings_inbox prefetch must be removed from PMA queue");
  assert.ok(!globalsSrc.includes('action: "get_invoices_inbox"'), "Legacy get_invoices_inbox prefetch must be removed from PMA queue");

  // Prefetch promotion wired into unified PMA views
  assert.ok(readRel("hooks/useInvoices.js").includes("safeFetchOnce(`portal_invoices_${cid}`"));
  assert.ok(readRel("components/OutgoingsView.jsx").includes("safeFetchOnce(`portal_direct_costs_${cid}`"));
  assert.ok(readRel("components/OutgoingsView.jsx").includes("safeFetchOnce(`portal_key_${cid}`"));
  assert.ok(readRel("components/ExpensesView.jsx").includes("safeFetchOnce(`portal_key_${cid}`"));
  assert.ok(readRel("components/ViewsScreen.jsx").includes("getInFlightPrefetch(`portal_lead_source_${cid}`)"));
  assert.ok(readRel("components/inbox/AlertUnassignedModalHost.jsx").includes("getInFlightPrefetch(prefetchKey)"));
});

test("Cat192.5: PMA background queue stays sequential, deduplicates jobs_All vs portal_key_data, and yields to foreground loads", () => {
  const globalsSrc = readRel("hooks/useAppGlobals.js");
  assert.ok(globalsSrc.includes("const MAX_BG_CONCURRENCY = 1;"), "PMA background queue must stay sequential (MAX_BG_CONCURRENCY = 1)");
  assert.ok(globalsSrc.includes("existing._fgTracked = true;"), "getInFlightPrefetch must pause queue when joining an in-flight background fetch");
  assert.ok(
    globalsSrc.includes('if (task.dataType === "jobs_All")') &&
      globalsSrc.includes('inFlightPrefetchesRef.current.has(`portal_key_${task.clientId}`)'),
    "PMA background queue must skip redundant jobs_All fetch when portal_key_data is already fresh or in flight"
  );
  assert.ok(
    globalsSrc.includes('setCachedClientData(cid, "jobs_All", d.data, fetchEpoch)'),
    "portal_key_data preloader must seed jobs_All when d.data.jobs is present"
  );

  // Active PMA screens must register foreground fetches via safeFetchOnce(..., !silent, ...) and defer notes
  assert.ok(
    readRel("components/OutgoingsView.jsx").includes("deferInitialLoad={Boolean((!isPassThroughScreen && keyLoading && !effectiveKeyData) || (dcLoading && !effectiveDcData))}"),
    "OutgoingsView must defer PulseNotesProvider initial load while Contractors/Pass-through data loads"
  );
  assert.ok(
    readRel("components/InvoicesView.jsx").includes("deferInitialLoad={Boolean(portalInvoicesLoading && !portalInvoicesData)}"),
    "InvoicesView must defer PulseNotesProvider initial load while invoices load"
  );
  assert.ok(
    readRel("components/ViewsScreen.jsx").includes("deferInitialLoad={isForegroundTabLoading}"),
    "ViewsScreen must defer PulseNotesProvider initial load while tab datasets load"
  );
  assert.ok(
    readRel("components/NBToFindView.jsx").includes("deferInitialLoad={Boolean(loading && !nbData && !keyData)}"),
    "NBToFindView must defer PulseNotesProvider initial load while targets load"
  );

  // PortalOutgoingsView loadPmaExpenses must depend on stable callbacks, not the full appGlobals object
  const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    !portalOutSrc.includes("[canManageExpenses, category, clientId, clientName, pmaExpensesData, appGlobals]"),
    "PortalOutgoingsView loadPmaExpenses must not depend on the un-memoized appGlobals object"
  );
  assert.ok(
    portalOutSrc.includes("[canManageExpenses, category, clientId, clientName, pmaExpensesData, getCachedClientData, setCachedClientData, getInFlightPrefetch]"),
    "PortalOutgoingsView loadPmaExpenses must depend on stable destructured callbacks"
  );
});

test("Cat192.4: Backend SWR caching (resolvePortalCache), invalidation keys, and clone-before-redact RBAC safety", async () => {
  for (const rel of [
    "pages/api/portal/salaries.js",
    "pages/api/portal/commissions.js",
    "pages/api/pma/commissions.js",
    "pages/api/portal/cash-weekly.js",
    "services/portalScenariosService.js",
  ]) {
    assert.ok(readRel(rel).includes("resolvePortalCache("), `${rel} must use resolvePortalCache for SWR caching`);
  }

  // Ensure pma/commissions.js stays pure-relational (zero sheetsClient/googleapis imports)
  const pmaCommSrc = readRel("pages/api/pma/commissions.js");
  assert.ok(!/^\s*import\b.*(?:sheetsClient|googleapis)/m.test(pmaCommSrc) && !/\brequire\([^)]*(?:sheetsClient|googleapis)/.test(pmaCommSrc));

  // Ensure cacheService invalidates all new portal SWR keys
  const cacheSrc = readRel("services/cacheService.js");
  for (const keyFrag of [
    "pulse:portal:salaries:",
    "pulse:portal:commissions:",
    "pulse:portal:cashweekly:",
    "pulse:portal:scenarios:",
  ]) {
    assert.ok(cacheSrc.includes(keyFrag), `cacheService.js must invalidate ${keyFrag}`);
  }

  // Behavioral check: portalScenariosService keeps is_private & Senior (Restricted) redaction intact
  const { listClientScenarios } = await import("../../services/portalScenariosService.js");
  const sampleRows = [
    {
      id: "00000000-0000-4000-8000-000000000001",
      client_id: "00000000-0000-4000-8000-000000000099",
      client_name: "TestCo",
      name: "Shared growth",
      description: "",
      is_private: false,
      is_pinned: false,
      created_by_email: "mgr@test.com",
      updated_by_email: "mgr@test.com",
      config: {
        roleHires: [{ id: "r1", title: "Senior Engineer", annualSalary: 95000, category: "delivery", startYm: "2026-01", endYm: "", headcount: 1, enabled: true }],
        recurringAdjustments: [],
        adjsByYear: {},
      },
    },
    {
      id: "00000000-0000-4000-8000-000000000002",
      client_id: "00000000-0000-4000-8000-000000000099",
      client_name: "TestCo",
      name: "Manager private",
      description: "",
      is_private: true,
      is_pinned: false,
      created_by_email: "mgr@test.com",
      updated_by_email: "mgr@test.com",
      config: { roleHires: [], recurringAdjustments: [], adjsByYear: {} },
    },
  ];
  const mockSb = {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: () => ({
            order: () => ({
              limit: async () => ({ data: structuredClone(sampleRows), error: null }),
            }),
          }),
        }),
      }),
    }),
  };

  const seniorRes = await listClientScenarios({
    clientId: "00000000-0000-4000-8000-000000000099",
    sessionUser: { email: "senior@test.com", role: "Senior (Restricted)", isSenior: true, isAdmin: false },
    knownYms: ["2026-01", "2026-02"],
    supabase: mockSb,
  });
  assert.equal(seniorRes.length, 1, "Senior must not see another user's private scenario");
  assert.equal(seniorRes[0].config._staffRedacted, true);
  assert.equal(seniorRes[0].config.roleHires[0].annualSalary, undefined, "Senior must not receive roleHire annualSalary");
  assert.equal(sampleRows[0].config.roleHires[0].annualSalary, 95000, "Source scenario row must remain unmutated");

  const mgrRes = await listClientScenarios({
    clientId: "00000000-0000-4000-8000-000000000099",
    sessionUser: { email: "mgr@test.com", role: "ClientManager", isAdmin: false },
    knownYms: ["2026-01", "2026-02"],
    supabase: mockSb,
  });
  assert.equal(mgrRes.length, 2, "Creator manager must still see private scenario");
  assert.equal(mgrRes[0].config.roleHires[0].annualSalary, 95000);
});
