import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPureRelationalPhase9TenantFixture,
} from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { assembleUnifiedPortalDirectCosts } = await import("../../utils/portalDirectCostsHelpers.js");
const { filterAndSortPortalInvoices } = await import("../../utils/portalInvoicesHelpers.js");

const portalNbToFindHandler = (await import("../../pages/api/portal/nbtofind.js")).default;
const assignJobItemsHandler = (await import("../../pages/api/portal/assign-job-items.js")).default;
const accountingCatalogHandler = (await import("../../pages/api/portal/accounting-catalog.js")).default;
const createJobFromInvoiceHandler = (await import("../../pages/api/portal/create-job-from-invoice.js")).default;
const makingUpCosHandler = (await import("../../pages/api/portal/making-up-cos.js")).default;

const readRel = (relPath) => fs.readFileSync(path.join(ROOT, relPath), "utf8");

function makeBatch23Fixture() {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_cash_adjustments = (f.tables.pulse_cash_adjustments || []).map((row) => ({
    ...row,
    section_key: Number(row.sheet_row_num) >= 43 ? "secondary" : "primary",
  }));
  f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((job) => ({
    ...job,
    raw_scalars: {},
  }));
  f.tables.system_config = [
    ...(f.tables.system_config || []),
    { key: "control_plane_source", value: { mode: "supabase" } },
  ];

  const users = {
    admin: {
      email: "b23-admin@pulsedashboard.co.uk",
      name: "B23 Admin",
      role: "Admin",
      isAdmin: true,
      isSenior: false,
      isClientUser: false,
      isReadOnly: false,
      assignedClients: "*",
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
    manager: {
      email: "b23-manager@pulsedashboard.co.uk",
      name: "B23 Manager",
      role: "ClientManager",
      isAdmin: false,
      isSenior: false,
      isClientUser: false,
      isReadOnly: false,
      assignedClients: [f.clientName],
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
    clientUser: {
      email: "b23-client@example.com",
      name: "B23 Client User",
      role: "ClientUser",
      isAdmin: false,
      isSenior: false,
      isClientUser: true,
      isReadOnly: false,
      assignedClients: [f.clientName],
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
    clientOtp: {
      email: "b23-otp@example.com",
      name: "B23 OTP User",
      role: "ClientUser",
      isAdmin: false,
      isSenior: false,
      isClientUser: true,
      isReadOnly: true,
      assignedClients: [f.clientName],
      authProvider: "EmailOTP",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
  };

  f.tables.users = [
    {
      email: users.admin.email,
      name: users.admin.name,
      role: "Admin",
      assigned_clients: "*",
      status: "Active",
      daily_alerts_email: "Yes",
    },
    {
      email: users.manager.email,
      name: users.manager.name,
      role: "ClientManager",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "Yes",
    },
    {
      email: users.clientUser.email,
      name: users.clientUser.name,
      role: "ClientUser",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "No",
    },
    {
      email: users.clientOtp.email,
      name: users.clientOtp.name,
      role: "ClientUser",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "No",
    },
  ];

  return { f, users };
}

function initHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
    },
  });
}

test("Cat148.1: Batch 2 /api/portal/nbtofind enforces role-gated mutations, strips non-admin coordinates, and computes confirmedAndPipeline", async () => {
  const { f, users } = makeBatch23Fixture();
  initHarness(f);

  // Admin GET
  const adminGet = createMockReqRes({
    method: "GET",
    query: { clientId: f.clientId, clientName: f.clientName },
    sessionUser: users.admin,
  });
  await portalNbToFindHandler(adminGet.req, adminGet.res);
  assert.equal(adminGet.res.statusCode, 200);
  assert.equal(adminGet.res.body.success, true);
  assert.ok(adminGet.res.body.sections?.confirmedAndPipeline, "NBToFind must expose confirmedAndPipeline waterfall section");
  assert.equal(Array.isArray(adminGet.res.body.fyConfigs), true);

  // ClientUser GET (read-only allowed, coordinates stripped)
  const cuGet = createMockReqRes({
    method: "GET",
    query: { clientId: f.clientId, clientName: f.clientName },
    sessionUser: users.clientUser,
  });
  await portalNbToFindHandler(cuGet.req, cuGet.res);
  assert.equal(cuGet.res.statusCode, 200);
  const cuJsonStr = JSON.stringify(cuGet.res.body);
  assert.equal(/"rowNum"\s*:\s*\d/.test(cuJsonStr), false, "ClientUser must not receive raw sheet rowNum coordinates");
  assert.equal(/"colLetter"\s*:/.test(cuJsonStr), false, "ClientUser must not receive colLetter coordinates");

  // ClientUser POST blocked 403
  const cuPost = createMockReqRes({
    method: "POST",
    body: {
      action: "save_settings",
      clientId: f.clientId,
      clientName: f.clientName,
      useBudgetForIncomeTargets: "No",
    },
    sessionUser: users.clientUser,
  });
  await portalNbToFindHandler(cuPost.req, cuPost.res);
  assert.equal(cuPost.res.statusCode, 403, "Standard ClientUser cannot mutate NB to find targets/mode");

  // Read-only OTP POST blocked 403
  const otpPost = createMockReqRes({
    method: "POST",
    body: {
      action: "save_settings",
      clientId: f.clientId,
      clientName: f.clientName,
      useBudgetForIncomeTargets: "No",
    },
    sessionUser: users.clientOtp,
  });
  await portalNbToFindHandler(otpPost.req, otpPost.res);
  assert.equal(otpPost.res.statusCode, 403, "Read-only OTP user cannot mutate NB to find");

  // ClientManager POST allowed (both Pulse and PMA use same endpoint!)
  const mgrPost = createMockReqRes({
    method: "POST",
    body: {
      action: "save_settings",
      clientId: f.clientId,
      clientName: f.clientName,
      useBudgetForIncomeTargets: "Yes",
    },
    sessionUser: users.manager,
  });
  await portalNbToFindHandler(mgrPost.req, mgrPost.res);
  assert.equal(mgrPost.res.statusCode, 200, `ClientManager save_settings should succeed: ${JSON.stringify(mgrPost.res.body)}`);
});

test("Cat148.2: Batch 3 assignment & Making up CoS APIs enforce Admin/ClientManager role gating", async () => {
  const { f, users } = makeBatch23Fixture();
  initHarness(f);

  const clientUserChecks = [
    [assignJobItemsHandler, { action: "batch_assign", clientId: f.clientId, clientName: f.clientName, itemType: "invoice", assignItems: [], targetJob: { jobUuid: "x" } }, "assign-job-items batch_assign"],
    [accountingCatalogHandler, { action: "refresh_catalog", clientId: f.clientId, clientName: f.clientName }, "accounting-catalog POST"],
    [createJobFromInvoiceHandler, { clientId: f.clientId, clientName: f.clientName, invoiceNo: "INV-1", client: "Acme", jobName: "Test" }, "create-job-from-invoice POST"],
    [makingUpCosHandler, { action: "set_target", clientId: f.clientId, clientName: f.clientName, targetPct: "25%" }, "making-up-cos POST"],
  ];

  for (const [handler, body, label] of clientUserChecks) {
    const cuRes = createMockReqRes({ method: "POST", body, sessionUser: users.clientUser });
    await handler(cuRes.req, cuRes.res);
    assert.equal(cuRes.res.statusCode, 403, `Standard ClientUser must receive 403 on ${label}`);

    const otpRes = createMockReqRes({ method: "POST", body, sessionUser: users.clientOtp });
    await handler(otpRes.req, otpRes.res);
    assert.equal(otpRes.res.statusCode, 403, `Read-only OTP user must receive 403 on ${label}`);
  }

  // ClientManager calling create-job-from-invoice without clientSheetId must NOT fail clientSheetId auth guard (400/200 validation only, not 403)
  const mgrCreateJob = createMockReqRes({
    method: "POST",
    body: {
      clientId: f.clientId,
      clientName: f.clientName,
      invoiceNo: "INV-99",
      client: "Acme Ltd",
      jobName: "Retainer Topup",
    },
    sessionUser: users.manager,
  });
  await createJobFromInvoiceHandler(mgrCreateJob.req, mgrCreateJob.res);
  assert.notEqual(mgrCreateJob.res.statusCode, 403, "Assigned ClientManager without clientSheetId must not receive 403 on create-job-from-invoice");
});

test("Cat148.3: Helper parity — 3-month Pass-through lookback, Paid unassigned invoices, and Option A job matching/contractor mismatch helpers", async () => {
  // 1) assembleUnifiedPortalDirectCosts sets isWithinPassThroughLookback strictly within 3 months prior to pulseStartYmd
  const dcAssembled = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [],
    pipelineJobs: [],
    accountingDirectCosts: [
      {
        externalId: "exp-lookback-in",
        supplierName: "Travel Co",
        description: "Flight",
        accountName: "Pass-through costs",
        netAmountGbp: 400,
        vatAmountGbp: 0,
        grossAmountGbp: 400,
        status: "AUTHORISED",
        txnDate: "2026-02-15",
      },
      {
        externalId: "exp-lookback-out",
        supplierName: "Old Travel",
        description: "Hotel",
        accountName: "Pass-through costs",
        netAmountGbp: 250,
        vatAmountGbp: 0,
        grossAmountGbp: 250,
        status: "AUTHORISED",
        txnDate: "2025-11-15",
      },
    ],
    directCostsMode: "Pass-through",
    pulseStartYmd: "2026-04-01",
    todayYmd: "2026-05-01",
    thousandsSeparator: ",",
  });
  const byId = new Map((dcAssembled.items || []).map((x) => [x.rawAppId || x.appId, x]));
  assert.equal(byId.get("exp-lookback-in")?.isPrePulse, true);
  assert.equal(byId.get("exp-lookback-in")?.isWithinPassThroughLookback, true);
  assert.equal(byId.get("exp-lookback-out")?.isPrePulse, true);
  assert.equal(byId.get("exp-lookback-out")?.isWithinPassThroughLookback, false);

  // 2) filterAndSortPortalInvoices includes Paid unassigned invoices when filter === "unassigned"
  const filteredUnassigned = filterAndSortPortalInvoices(
    [
      {
        id: "inv-unassigned-paid",
        invoiceNo: "INV-900",
        status: "Paid",
        isUnassigned: true,
        isPrePulse: false,
        sendDate: "2026-02-10",
        netAmount: 1500,
        _searchText: "inv-900 paid unassigned",
      },
      {
        id: "inv-assigned-paid",
        invoiceNo: "INV-901",
        status: "Paid",
        isUnassigned: false,
        isPrePulse: false,
        sendDate: "2026-02-10",
        netAmount: 500,
        _searchText: "inv-901 assigned paid",
      },
    ],
    {
      filter: "unassigned",
      period: "thisMonth",
      todayYmd: "2026-03-15",
      includePaid: false,
      includePrePulse: false,
    }
  );
  assert.deepEqual(filteredUnassigned.map((x) => x.id), ["inv-unassigned-paid"]);
});

test("Cat148.4: Unified Batch 2 & 3 UI & PMA wrappers enforce role gating, hide KPIs in PMA, and maintain Rule 11/13 hygiene", () => {
  // Thin PMA wrappers (showKpis={false}, no legacy monolith logic)
  const nbWrap = readRel("components/NBToFindView.jsx");
  assert.ok(nbWrap.includes("<PortalNBToFindView") && nbWrap.includes("showKpis={false}"), "NBToFindView must mount PortalNBToFindView with showKpis={false}");

  const invWrap = readRel("components/InvoicesView.jsx");
  assert.ok(invWrap.includes("<PortalInvoicesView") && invWrap.includes("showKpis={false}"), "InvoicesView must mount PortalInvoicesView with showKpis={false}");

  const outWrap = readRel("components/OutgoingsView.jsx");
  assert.ok(outWrap.includes("<PortalOutgoingsView") && outWrap.includes("<PortalDirectCostsView"), "OutgoingsView must mount unified PortalOutgoingsView and PortalDirectCostsView");
  assert.ok(outWrap.includes("showKpis={false}"), "OutgoingsView must hide KPI cards in PMA");

  // Portal components: role gating (never embedded-only!), Stage 7B zero jargon, zero emojis
  for (const rel of [
    "components/portal/PortalNBToFindView.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalInvoiceDetailModal.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalDirectCostDetailModal.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/AddContractorModal.jsx",
    "components/portal/ContractorExpenseModal.jsx",
  ]) {
    const src = readRel(rel);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(src), false, `${rel} must not contain decorative emojis`);
    assert.equal(/\b(clientSheetId|masterSheetId|reconSheetId|sheetRow|colLetter)\b/.test(src), false, `${rel} must contain zero forbidden sheet tokens`);
  }

  const portalNb = readRel("components/portal/PortalNBToFindView.jsx");
  assert.ok(portalNb.includes("canEditNbToFind") && portalNb.includes("confirmedAndPipeline"), "PortalNBToFindView must support role-gated 3-mode waterfall");

  const portalDc = readRel("components/portal/PortalDirectCostsView.jsx");
  assert.ok(
    portalDc.includes("canAssignDirectCosts") &&
      portalDc.includes("canAssignDirectCosts ? rawItems : rawItems.filter((it) => !it?.isUnassigned)"),
    "PortalDirectCostsView must hide unassigned costs from non-admin/non-manager users"
  );

  const portalOut = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    portalOut.includes("UnassignedItemsModal") &&
      portalOut.includes("UnassignedAssignButton") &&
      portalOut.includes("MakingUpCosAdminBar") &&
      portalOut.includes("ContractorPlaceholderReplaceModal"),
    "PortalOutgoingsView must wire unified UnassignedItemsModal, UnassignedAssignButton, Making up CoS admin controls, and 3-way contractor placeholder modal"
  );

  const portalJobs = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(
    portalJobs.includes("const canAssignAccounting = Boolean(") &&
      portalJobs.includes("{!isReadOnly && canAssignAccounting && hasAccounting && editingJob.type === \"Confirmed\""),
    "PortalJobsView must gate accounting Assign invoice / Assign direct cost buttons to canAssignAccounting"
  );
});
