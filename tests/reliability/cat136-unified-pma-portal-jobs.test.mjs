import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

const { buildPureRelationalPhase9TenantFixture } = await import("./fixtures/format-v2-snapshots.mjs");
const { resolveSupabaseSheetContext, invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { evaluatePortalJobCompletion } = await import("../../utils/portalInvoicesHelpers.js");
const { buildPortalJobsDirectFromBundle } = await import("../../services/relationalJobReadService.js");
const {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  parsePortalJobsFromFormattedRows,
} = await import("../../services/relationalJobsService.js");
const { buildPortalKeyDataPayload } = await import("../../pages/api/portal/key-data.js");
const { expandPmaInvalidationDataTypes } = await import("../../utils/clientDataSync.js");

test("Cat136.1: evaluatePortalJobCompletion computes directCostsTotal, directCostsReceivedTotal, leftToReceive & isCostsFullyReceived accurately", () => {
  const projectPartial = {
    type: "Confirmed",
    projectRetainer: "Project",
    startDate: "01-Oct-26",
    endDate: "30-Nov-26",
    revenue: "5000",
    directCosts: "2000",
    invoices: [{ ref: "INV-100", amount: "5000", status: "Paid", sendDate: "15-Oct-26" }],
    expenses: [
      { appId: "BILL-1", description: "Designer", amount: "750", status: "Paid" },
      { appId: "BILL-DRAFT", description: "Draft bill", amount: "500", status: "Draft" },
      { appId: "PLACE-EXP-1", description: "Placeholder Entry", amount: "1250", status: "" },
    ],
  };

  const resPartial = evaluatePortalJobCompletion(projectPartial, { todayYmd: "2026-12-18" });
  assert.equal(resPartial.directCostsTotal, 2000);
  assert.equal(resPartial.directCostsReceivedTotal, 750);
  assert.equal(resPartial.leftToReceive, 1250);
  assert.equal(resPartial.isCostsFullyReceived, false);

  const projectFull = {
    ...projectPartial,
    expenses: [
      { appId: "BILL-1", description: "Designer", amount: "1200", status: "Paid" },
      { appId: "BILL-2", description: "Developer", amount: "800", status: "Sent" },
    ],
  };
  const resFull = evaluatePortalJobCompletion(projectFull, { todayYmd: "2026-12-18" });
  assert.equal(resFull.directCostsTotal, 2000);
  assert.equal(resFull.directCostsReceivedTotal, 2000);
  assert.equal(resFull.leftToReceive, 0);
  assert.equal(resFull.isCostsFullyReceived, true);

  const pipelineRes = evaluatePortalJobCompletion({ ...projectFull, type: "Pipeline" }, { todayYmd: "2026-12-18" });
  assert.equal(pipelineRes.directCostsTotal, 0);
  assert.equal(pipelineRes.leftToReceive, 0);
  assert.equal(pipelineRes.isCostsFullyReceived, false);
});

test("Cat136.2: Portal job parsers preserve £0 named jobs and honor deletedSigsSet overlay", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  const fixture = buildPureRelationalPhase9TenantFixture();
  const existingConfJobs = fixture.tables.pulse_jobs.filter((j) => j.tab_type === "confirmed");
  const baseConf = existingConfJobs[0];
  const maxRow = Math.max(2, ...existingConfJobs.map((j) => Number(j.sheet_row_num) || 2));
  const zeroRowNum = maxRow + 1;
  const delRowNum = maxRow + 2;
  const nextTables = {
    ...fixture.tables,
    pulse_jobs: [
      ...fixture.tables.pulse_jobs,
      {
        ...baseConf,
        id: "00000000-0000-4000-8000-000000009101",
        sort_order: zeroRowNum,
        sheet_row_num: zeroRowNum,
        customer_name: "Zero Corp",
        job_name: "Pro Bono Advisory",
        revenue: 0,
        direct_costs: 0,
        recharged_expenses: 0,
        raw_scalars: { ...(baseConf.raw_scalars || {}), "0": "Zero Corp", "1": "Pro Bono Advisory", "32": 0, "33": 0, "17": 0 },
      },
      {
        ...baseConf,
        id: "00000000-0000-4000-8000-000000009102",
        sort_order: delRowNum,
        sheet_row_num: delRowNum,
        customer_name: "Ghost Ltd",
        job_name: "Just Deleted",
        revenue: 1500,
        direct_costs: 0,
        recharged_expenses: 0,
        raw_scalars: { ...(baseConf.raw_scalars || {}), "0": "Ghost Ltd", "1": "Just Deleted", "32": 1500, "33": 0, "17": 0 },
      },
    ],
  };

  resetOfflineHarness({
    supabaseSeed: nextTables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  assert.ok(ctx?.clientId, "ctx loaded");
  const bundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });
  assert.ok(bundle, "bundle loaded");
  const deletedSigsConfirmed = new Set([`${delRowNum}:ghost ltd:just deleted`]);

  const direct = buildPortalJobsDirectFromBundle(bundle, "Confirmed", {
    deletedSigsSet: deletedSigsConfirmed,
  });
  const names = (direct || []).map((j) => `${j.client}:${j.jobName}`);
  assert.ok(
    names.includes("Zero Corp:Pro Bono Advisory"),
    `£0 named job must stay visible in direct read (got: ${JSON.stringify(names)})`
  );
  assert.ok(!names.includes("Ghost Ltd:Just Deleted"), "deletedSigsConfirmed entry must be filtered out");

  const formattedRows = buildRelationalFormattedTabRowsFromBundle(bundle, "Confirmed", {
    useCalcsTab: true,
    maxColLimit: 265,
  }).rows;
  const parsed = parsePortalJobsFromFormattedRows({
    rows: formattedRows,
    jobType: "Confirmed",
    relLookup: bundle.relLookup,
    deletedSigsSet: deletedSigsConfirmed,
  });
  const fmtNames = (parsed || []).map((j) => `${j.client}:${j.jobName}`);
  assert.ok(fmtNames.includes("Zero Corp:Pro Bono Advisory"), "£0 named job must stay visible in formatted parser");
  assert.ok(!fmtNames.includes("Ghost Ltd:Just Deleted"), "deletedSigsConfirmed entry must be filtered out in formatted parser");
});

test("Cat136.3: Pure role-based gating across Pulse & PMA + unified PMA container + zero Portal jargon", () => {
  const portalIndexSrc = readRel("pages/portal/index.jsx");
  assert.ok(
    portalIndexSrc.includes("<PortalJobsView\n") &&
      / <PortalJobsView[\s\S]*?user=\{portalUser\}/.test(portalIndexSrc),
    "pages/portal/index.jsx must pass user={portalUser} to PortalJobsView"
  );
  assert.ok(
    /<PortalJobsModalHost[\s\S]*?user=\{portalUser\}/.test(portalIndexSrc),
    "pages/portal/index.jsx must pass user={portalUser} to PortalJobsModalHost"
  );

  const keyDataSrc = readRel("pages/api/portal/key-data.js");
  assert.ok(keyDataSrc.includes('const isJobsOnly = type === "jobs";'), "key-data API must support fast type=jobs mode");
  assert.ok(keyDataSrc.includes("_jobsOnlyV: 1"), "key-data API must tag jobs-only payload");
  assert.ok(
    keyDataSrc.includes("if (!isPulseOnlyUser(sessionUser) && outData?.jobs)") &&
      keyDataSrc.includes("extLinkingEnabled") &&
      keyDataSrc.includes("externalSheetLinkingEnabled") &&
      keyDataSrc.includes("clientMode"),
    "key-data API must attach advanced role fields only via cache-safe cloning for Admin & ClientManager"
  );

  const jobsViewSrc = readRel("components/JobsView.jsx");
  assert.ok(jobsViewSrc.includes("<PulseNotesProvider"), "JobsView must wrap unified PortalJobsView in PulseNotesProvider");
  assert.ok(
    jobsViewSrc.includes("embedded={true}") &&
      jobsViewSrc.includes("syncUrl={false}") &&
      jobsViewSrc.includes('surface="pma"') &&
      jobsViewSrc.includes("user={auth?.user}"),
    "JobsView must configure PortalJobsView as embedded PMA container with role user"
  );
  assert.ok(
    jobsViewSrc.includes("Date.now() - lastVisibilityRefreshAtRef.current < 30_000"),
    "JobsView must preserve 30-second focus revalidation"
  );
  assert.ok(jobsViewSrc.includes("EditClientSelector"), "JobsView must render EditClientSelector when no client is selected");

  const portalJobsSrc = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(
    portalJobsSrc.includes("const isSysAdmin = Boolean(") &&
      portalJobsSrc.includes("const canManageAdvanced = Boolean("),
    "PortalJobsView must derive pure role-based isSysAdmin and canManageAdvanced flags"
  );
  assert.ok(
    portalJobsSrc.includes("Over-allocation warning") &&
      portalJobsSrc.includes("Move to a different job") &&
      portalJobsSrc.includes("Remove direct cost from this job?") &&
      portalJobsSrc.includes("handleMoveExpenseToTarget") &&
      portalJobsSrc.includes("handleUnassignExpense"),
    "PortalJobsView must implement non-blocking over-allocation warnings and direct cost move/unassign"
  );
  assert.ok(
    portalJobsSrc.includes("Recharged ({currencySymbol})") &&
      portalJobsSrc.includes("Contractor ({currencySymbol})") &&
      portalJobsSrc.includes("Pass-through ({currencySymbol})"),
    "PortalJobsView variable retainers must support per-month Recharged expenses and dual Contractor / Pass-through overrides"
  );
  assert.ok(
    portalJobsSrc.includes("data-sum-value={") &&
      portalJobsSrc.includes("visibleRowLimit") &&
      portalJobsSrc.includes("RoleModalExtensionsHost") &&
      portalJobsSrc.includes("Delete from job anyway"),
    "PortalJobsView must wire quick-sum attributes, progressive rendering, RoleModalExtensionsHost, and delete/unassign"
  );
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(portalJobsSrc), "PortalJobsView must not contain decorative emojis");

  const extSrc = readRel("components/jobs/JobsRoleExtensions.jsx");
  assert.ok(
    !extSrc.includes("PullFromSheetToolbarControl") &&
      !portalJobsSrc.includes("PullFromSheetToolbarControl") &&
      !portalJobsSrc.includes("Pull from sheet") &&
      extSrc.includes("CrmModalOverrideBanner") &&
      extSrc.includes("MarkPipelineAlreadyConfirmedButton") &&
      extSrc.includes("AdminCrmDeleteOverrideCheckbox"),
    "JobsRoleExtensions must export Admin & ClientManager helper components without PullFromSheetToolbarControl"
  );
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(extSrc), "JobsRoleExtensions must not contain decorative emojis");
});

test("Cat136.4: key-data type=jobs payload shape, hooks unwrap d.data envelope & expandPmaInvalidationDataTypes covers jobs_All", async () => {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  const fixture = buildPureRelationalPhase9TenantFixture();
  resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();

  const payload = await buildPortalKeyDataPayload({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    type: "jobs",
  });
  assert.equal(payload?._jobsOnlyV, 1, "buildPortalKeyDataPayload(type='jobs') must set _jobsOnlyV = 1");
  assert.ok(payload?.jobs && Array.isArray(payload.jobs.all), "buildPortalKeyDataPayload(type='jobs') must return jobs.all array");

  const useAppGlobalsSrc = readRel("hooks/useAppGlobals.js");
  assert.ok(
    useAppGlobalsSrc.includes("const payload = d?.data && typeof d.data === \"object\" ? d.data : d;") &&
      useAppGlobalsSrc.includes('setCachedClientData(cid, "jobs_All", payload, fetchEpoch)'),
    "useAppGlobals jobsFetcher must unwrap d.data before caching jobs_All"
  );

  const useJobsSrc = readRel("hooks/useJobs.js");
  assert.ok(
    useJobsSrc.includes("const unwrapJobsPayload = (raw) =>") &&
      useJobsSrc.includes("const payload = unwrapJobsPayload(d);") &&
      useJobsSrc.includes("applyLoadedPayload(payload, client, Date.now())") &&
      useJobsSrc.includes("bypassCache=true") &&
      !useJobsSrc.includes("&refresh=true"),
    "useJobs must unwrap d.data via unwrapJobsPayload and send bypassCache=true rather than refresh=true"
  );

  for (const domain of ["invoices", "outgoings", "retainers", "commissions"]) {
    const expanded = expandPmaInvalidationDataTypes(domain);
    assert.ok(expanded.includes("jobs_All"), `expandPmaInvalidationDataTypes(${domain}) must include jobs_All`);
  }
});

test("Cat136.5: Shared PMA views hide 4 KPI cards and PortalJobsView places Sync with CRM & Add job on Status/Type row right edge", () => {
  const jobsViewSrc = readRel("components/JobsView.jsx");
  assert.ok(
    jobsViewSrc.includes("<PortalJobsView") && jobsViewSrc.includes("showKpis={false}"),
    "JobsView.jsx must pass showKpis={false} to PortalJobsView in PMA"
  );

  const invoicesViewSrc = readRel("components/InvoicesView.jsx");
  assert.ok(
    invoicesViewSrc.includes("<PortalInvoicesView") && invoicesViewSrc.includes("showKpis={false}"),
    "InvoicesView.jsx must pass showKpis={false} to PortalInvoicesView in PMA"
  );

  const viewsScreenSrc = readRel("components/ViewsScreen.jsx");
  const viewsKpiFalseCount = (viewsScreenSrc.match(/showKpis=\{false\}/g) || []).length;
  assert.equal(
    viewsKpiFalseCount,
    5,
    `ViewsScreen.jsx must pass showKpis={false} to all 5 embedded Pulse views (got ${viewsKpiFalseCount})`
  );

  const portalJobsSrc = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  const filterStart = portalJobsSrc.indexOf('className="portal-filter-container"');
  const tableStart = portalJobsSrc.indexOf("{/* Main Jobs Table (Fitting desktop width) */}");
  assert.ok(filterStart !== -1 && tableStart > filterStart, "PortalJobsView must render filter container before main table");
  const filterSlice = portalJobsSrc.slice(filterStart, tableStart);
  const typeIdx = filterSlice.indexOf("Type:");
  const crmSyncIdx = filterSlice.indexOf("handleStartCrmSync");
  const addJobIdx = filterSlice.indexOf("handleOpenAddJob");
  assert.ok(
    typeIdx !== -1 && crmSyncIdx > typeIdx && addJobIdx > crmSyncIdx,
    "PortalJobsView must place Sync with CRM and Add job buttons after Type pills inside .portal-filter-container"
  );
  assert.ok(
    filterSlice.includes('marginLeft: "auto"'),
    "PortalJobsView must anchor Sync with CRM & Add job to the right-hand edge of .portal-filter-container"
  );
});

test("Cat136.6: Mobile search-bar full-width input rule excludes checkboxes so checkbox pills stay compact", () => {
  const portalJobsSrc = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(
    portalJobsSrc.includes('.portal-jobs-search-bar :global(input:not([type="checkbox"]))') &&
      !portalJobsSrc.includes(".portal-jobs-search-bar input {"),
    "PortalJobsView mobile search-bar rule must exclude type='checkbox' inputs"
  );

  for (const rel of [
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
  ]) {
    const src = readRel(rel);
    assert.ok(
      src.includes('.portal-list-search-bar :global(input:not([type="checkbox"]))') &&
        !src.includes(".portal-list-search-bar :global(input) {"),
      `${rel} mobile search-bar rule must exclude type='checkbox' inputs`
    );
  }
});

test("Cat136.7: All 6 non-Jobs PMA screens use PmaJobModalHost and retired legacy job modal files are removed", () => {
  for (const retiredRel of [
    "components/JobDetailModal.jsx",
    "components/JobsViewExpandedRow.jsx",
    "components/JobsViewModals.jsx",
    "components/JobsNewJobModal.jsx",
  ]) {
    assert.equal(
      fs.existsSync(path.join(ROOT, retiredRel)),
      false,
      `Retired legacy file ${retiredRel} must be removed from disk`
    );
  }

  for (const pmaScreen of [
    "components/AlertSelectionView.jsx",
    "components/TriageAnalysisView.jsx",
    "components/InvoicesView.jsx",
    "components/OutgoingsView.jsx",
    "components/CommissionsView.jsx",
  ]) {
    const src = readRel(pmaScreen);
    assert.ok(src.includes("PmaJobModalHost"), `${pmaScreen} must import and render PmaJobModalHost`);
    assert.ok(!/\bJobDetailModal\b/.test(src), `${pmaScreen} must not reference retired JobDetailModal`);
  }

  const hostSrc = readRel("components/jobs/PmaJobModalHost.jsx");
  assert.ok(
    hostSrc.includes("<PulseNotesProvider") &&
      hostSrc.includes("<PortalJobsModalHost") &&
      hostSrc.includes("modalOnly={true}") &&
      hostSrc.includes('surface="pma"') &&
      !/[\u{1F300}-\u{1FAFF}]/u.test(hostSrc),
    "PmaJobModalHost must wrap unified PortalJobsView (modalOnly, surface='pma') in PulseNotesProvider with zero emojis"
  );
});
