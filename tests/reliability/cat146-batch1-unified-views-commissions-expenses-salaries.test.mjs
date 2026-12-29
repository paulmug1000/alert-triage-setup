import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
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

const saveTableDataHandler = (await import("../../pages/api/portal/save-table-data.js")).default;
const updateExpenseCategoryHandler = (await import("../../pages/api/portal/update-expense-category.js")).default;
const portalSalariesHandler = (await import("../../pages/api/portal/salaries.js")).default;

const readRel = (relPath) => readModuleFamilySource(ROOT, relPath);

function makeBatch1Fixture() {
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
      email: "batch1-admin@pulsedashboard.co.uk",
      name: "Batch1 Admin",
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
      email: "batch1-manager@pulsedashboard.co.uk",
      name: "Batch1 Manager",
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
      email: "batch1-client@example.com",
      name: "Batch1 Client User",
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
      email: "batch1-otp@example.com",
      name: "Batch1 OTP User",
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
    senior: {
      email: "batch1-senior@example.com",
      name: "Batch1 Senior",
      role: "Senior (Restricted)",
      isAdmin: false,
      isSenior: true,
      isClientUser: true,
      isReadOnly: false,
      assignedClients: [f.clientName],
      authProvider: "Google",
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
    {
      email: users.senior.email,
      name: users.senior.name,
      role: "Senior (Restricted)",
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

function findLeakedKeys(obj, forbiddenKeys, currentPath = "") {
  const hits = [];
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      hits.push(...findLeakedKeys(item, forbiddenKeys, `${currentPath}[${idx}]`));
    });
    return hits;
  }
  if (!obj || typeof obj !== "object") return hits;
  for (const [k, v] of Object.entries(obj)) {
    const nextPath = currentPath ? `${currentPath}.${k}` : k;
    if (forbiddenKeys.has(k)) {
      hits.push(nextPath);
    }
    if (v && typeof v === "object") {
      hits.push(...findLeakedKeys(v, forbiddenKeys, nextPath));
    }
  }
  return hits;
}

test("Cat146.1: PMA Views menu exposes the 6 approved views, removes retired tabs, and hides top KPIs", () => {
  const navSrc = readRel("components/NavShell.jsx");
  const viewsSrc = readRel("components/ViewsScreen.jsx");

  for (const label of [
    "Performance",
    "Cash",
    "Scenarios",
    "Bookings & pipeline",
    "Lead source analysis",
    "Budget variance analysis",
  ]) {
    assert.ok(navSrc.includes(label) || viewsSrc.includes(label), `Missing approved view label: ${label}`);
  }

  for (const retiredKey of ['"contractors"', '"expenses"', '"salaries"', '"dividends"', '"nbtofind"']) {
    assert.equal(viewsSrc.includes(retiredKey), false, `ViewsScreen must not render retired tab ${retiredKey}`);
  }

  for (const cmpTag of ["<LeadSourceAnalysisView", "<ScenariosView", "<BudgetVarianceView"]) {
    assert.ok(viewsSrc.includes(cmpTag), `ViewsScreen must mount ${cmpTag}`);
  }
  assert.ok(viewsSrc.includes("showKpis={false}"), "ViewsScreen must hide top KPI cards in PMA");
});

test("Cat146.2: Commissions unifies onto PortalCommissionsView with role-gated Defaults & aliases and hidden PMA KPIs", () => {
  const pmaCommSrc = readRel("components/CommissionsView.jsx");
  const portalCommSrc = readRel("components/portal/PortalCommissionsView.jsx");
  const settingsSrc = readRel("components/commissions/CommissionsSettingsPanel.jsx");

  assert.ok(pmaCommSrc.includes("<PortalCommissionsView"));
  assert.ok(pmaCommSrc.includes("showKpis={false}"));
  assert.ok(portalCommSrc.includes("canManageConfig"));
  assert.ok(portalCommSrc.includes("Defaults & aliases") || portalCommSrc.includes("Defaults &amp; aliases"));
  assert.ok(portalCommSrc.includes("<CommissionsSettingsPanel"));
  assert.ok(settingsSrc.includes("useState"));
});

test("Cat146.3: Expenses API enforces reconciled month locks for Admin and role-redacted metadata updates", async () => {
  const { f, users } = makeBatch1Fixture();
  initHarness(f);

  const expenseItem = f.tables.pulse_outgoing_items.find((i) => i.section === "expense");
  assert.ok(expenseItem, "Expected seeded expense item in fixture");

  // Reconciled month 2026-11 must block Admin as well as non-Admin
  const { req: reqLocked, res: resLocked } = createMockReqRes({
    method: "POST",
    body: {
      clientId: f.clientId,
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      section: "Outgoings",
      entityWrites: [
        {
          outgoingItemUuid: expenseItem.id,
          monthlyYmValues: { "2026-11": "650" },
        },
      ],
    },
    sessionUser: { ...users.admin },
  });
  await saveTableDataHandler(reqLocked, resLocked);
  assert.equal(resLocked.statusCode, 403);
  assert.match(resLocked.body?.error || "", /Cannot modify expenses for a reconciled month/i);

  // Unlocked month 2026-12 succeeds for Admin
  const { req: reqUnlocked, res: resUnlocked } = createMockReqRes({
    method: "POST",
    body: {
      clientId: f.clientId,
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      section: "Outgoings",
      entityWrites: [
        {
          outgoingItemUuid: expenseItem.id,
          monthlyYmValues: { "2026-12": "650" },
        },
      ],
    },
    sessionUser: { ...users.admin },
  });
  await saveTableDataHandler(reqUnlocked, resUnlocked);
  assert.equal(resUnlocked.statusCode, 200);
  assert.equal(resUnlocked.body?.success, true);

  // POST /api/portal/update-expense-category role gating & sheetRow redaction
  const portalMetaBody = {
    clientId: f.clientId,
    clientName: f.clientName,
    outgoingItemUuid: expenseItem.id,
    category: "600 - Software & Tools",
    vat: "Yes",
    deliveryPct: "25%",
  };
  const adminMetaBody = {
    ...portalMetaBody,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
  };

  const { req: reqOtp, res: resOtp } = createMockReqRes({
    method: "POST",
    body: portalMetaBody,
    sessionUser: { ...users.clientOtp },
  });
  await updateExpenseCategoryHandler(reqOtp, resOtp);
  assert.equal(resOtp.statusCode, 403);

  const { req: reqClient, res: resClient } = createMockReqRes({
    method: "POST",
    body: portalMetaBody,
    sessionUser: { ...users.clientUser },
  });
  await updateExpenseCategoryHandler(reqClient, resClient);
  assert.equal(resClient.statusCode, 200);
  assert.equal(resClient.body?.success, true);
  assert.equal("sheetRow" in (resClient.body || {}), false, "ClientUser must not receive sheetRow");

  const { req: reqMgr, res: resMgr } = createMockReqRes({
    method: "POST",
    body: portalMetaBody,
    sessionUser: { ...users.manager },
  });
  await updateExpenseCategoryHandler(reqMgr, resMgr);
  assert.equal(resMgr.statusCode, 200);
  assert.equal(resMgr.body?.success, true);
  assert.equal("sheetRow" in (resMgr.body || {}), false, "ClientManager must not receive sheetRow in /api/portal/update-expense-category");

  const { req: reqAdm, res: resAdm } = createMockReqRes({
    method: "POST",
    body: adminMetaBody,
    sessionUser: { ...users.admin },
  });
  await updateExpenseCategoryHandler(reqAdm, resAdm);
  assert.equal(resAdm.statusCode, 200);
  assert.equal(resAdm.body?.success, true);
  assert.equal(resAdm.body?.sheetRow, expenseItem.sheet_row_num);
});

test("Cat146.4: /api/portal/salaries enforces GET role redaction and POST statutory recovery role gates", async () => {
  const { f, users } = makeBatch1Fixture();
  initHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  const forbiddenForStandard = new Set([
    "masterSheetId",
    "clientSheetId",
    "sheetRow",
    "colLetter",
    "colStartLetter",
    "colEndLetter",
    "totalColLetter",
  ]);

  // Senior must be blocked (403)
  const { req: reqSenior, res: resSenior } = createMockReqRes({
    method: "GET",
    query: { clientId: f.clientId, clientName: f.clientName },
    sessionUser: { ...users.senior },
  });
  await portalSalariesHandler(reqSenior, resSenior);
  assert.equal(resSenior.statusCode, 403);

  // ClientUser & OTP read-only get 200 with all sheet/coordinate keys stripped
  for (const sessionUser of [users.clientUser, users.clientOtp]) {
    const { req, res } = createMockReqRes({
      method: "GET",
      query: { clientId: f.clientId, clientName: f.clientName },
      sessionUser: { ...sessionUser },
    });
    await portalSalariesHandler(req, res);
    assert.equal(res.statusCode, 200, `Unexpected status for ${sessionUser.email}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body?.success, true);
    assert.ok(Array.isArray(res.body?.months));
    const leaks = findLeakedKeys(res.body, forbiddenForStandard);
    assert.deepEqual(leaks, [], `Standard/OTP user leaked forbidden keys: ${leaks.join(", ")}`);
  }

  // ClientManager gets 200 without masterSheetId/clientSheetId
  const { req: reqMgr, res: resMgr } = createMockReqRes({
    method: "GET",
    query: { clientId: f.clientId, clientName: f.clientName },
    sessionUser: { ...users.manager },
  });
  await portalSalariesHandler(reqMgr, resMgr);
  assert.equal(resMgr.statusCode, 200);
  const mgrLeaks = findLeakedKeys(resMgr.body, new Set(["masterSheetId", "clientSheetId"]));
  assert.deepEqual(mgrLeaks, []);

  // Admin gets 200
  const { req: reqAdm, res: resAdm } = createMockReqRes({
    method: "GET",
    query: { clientId: f.clientId, clientName: f.clientName },
    sessionUser: { ...users.admin },
  });
  await portalSalariesHandler(reqAdm, resAdm);
  assert.equal(resAdm.statusCode, 200);
  assert.equal(resAdm.body?.success, true);

  // POST action=save_statutory_recovery_actual: Senior (Restricted) & Read-Only OTP 403; ClientUser, ClientManager & Admin 200
  const statRecovBody = {
    action: "save_statutory_recovery_actual",
    clientId: f.clientId,
    clientName: f.clientName,
    monthKey: "2026-11",
    amount: 425,
    source: "manual",
  };

  for (const blockedUser of [users.senior, users.clientOtp]) {
    const { req: reqBlocked, res: resBlocked } = createMockReqRes({
      method: "POST",
      body: statRecovBody,
      sessionUser: { ...blockedUser },
    });
    await portalSalariesHandler(reqBlocked, resBlocked);
    assert.equal(resBlocked.statusCode, 403, `Expected 403 for ${blockedUser.email}`);
  }

  for (const allowedUser of [users.clientUser, users.manager, users.admin]) {
    const { req, res } = createMockReqRes({
      method: "POST",
      body: statRecovBody,
      sessionUser: { ...allowedUser },
    });
    await portalSalariesHandler(req, res);
    assert.equal(res.statusCode, 200, `Unexpected status for ${allowedUser.email}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body?.success, true);
    assert.equal(res.body?.amount, 425);
  }
});

test("Cat146.5: Unified Expenses & Salaries UI enforce hidden PMA KPIs, role gating, and breakdown popover", () => {
  const expensesViewSrc = readRel("components/ExpensesView.jsx");
  const salariesViewSrc = readRel("components/SalariesView.jsx");
  const portalSalSrc = readRel("components/portal/PortalSalariesView.jsx");
  const popoverSrc = readRel("components/salaries/SalaryCellBreakdownPopover.jsx");

  for (const [name, src] of [
    ["ExpensesView.jsx", expensesViewSrc],
    ["SalariesView.jsx", salariesViewSrc],
  ]) {
    assert.ok(src.includes("showKpis={false}"), `${name} must pass showKpis={false}`);
    assert.ok(src.includes("showQuickSumBar={false}"), `${name} must pass showQuickSumBar={false}`);
    assert.ok(src.includes('surface="pma"'), `${name} must pass surface="pma"`);
  }

  assert.ok(portalSalSrc.includes("Monthly costs"));
  assert.ok(portalSalSrc.includes("Team roster"));
  assert.ok(portalSalSrc.includes("canManagePayroll &&"));
  assert.ok(portalSalSrc.includes("<OneOffBonusesModal"));
  assert.ok(portalSalSrc.includes("<SalaryCellBreakdownPopover"));
  assert.ok(portalSalSrc.includes("<SalariesPayrollModals"));

  assert.ok(popoverSrc.includes("Payroll &amp; HMRC breakdown"));
  assert.ok(popoverSrc.includes("canManagePayroll &&"));
  assert.ok(popoverSrc.includes("Edit month actuals"));
});

test("Cat146.6: All EditClientSelector invocations pass onSelectClient, EditClientSelector guards fallback, and Expenses/Salaries match PMA header pattern", () => {
  const selectorSrc = readRel("components/EditClientSelector.jsx");
  assert.ok(selectorSrc.includes("handleSelect?.("), "EditClientSelector must safely guard client selection callback");
  assert.ok(selectorSrc.includes("onSelectClient") && selectorSrc.includes("onSelect"), "EditClientSelector must support onSelectClient and onSelect fallback");

  const compDir = path.join(ROOT, "components");
  const jsxFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsx")) jsxFiles.push(full);
    }
  };
  walk(compDir);

  let foundCount = 0;
  for (const file of jsxFiles) {
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const tagRegex = /<EditClientSelector\b([\s\S]*?)\/>/g;
    let m;
    while ((m = tagRegex.exec(src)) !== null) {
      foundCount += 1;
      assert.ok(
        m[1].includes("onSelectClient="),
        `${rel} <EditClientSelector /> must pass onSelectClient prop`
      );
    }
  }
  assert.ok(foundCount >= 10, `Expected at least 10 EditClientSelector usages, found ${foundCount}`);

  for (const rel of ["components/ExpensesView.jsx", "components/SalariesView.jsx"]) {
    const src = readRel(rel);
    const matches = src.match(/<EditClientSelector\b/g) || [];
    assert.equal(matches.length, 1, `${rel} must render EditClientSelector only when no client is selected`);
    assert.ok(src.includes('title="Back to client list"'), `${rel} must provide canonical back button in header`);
  }
});

test("Cat146.7: Pulse Contractors places switcher on its own row with 14px labels in both monthly and job-based modes", () => {
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const dcSrc = readRel("components/portal/PortalDirectCostsView.jsx");

  const switcherStart = outSrc.indexOf("const renderContractorsSwitcher");
  const switcherEnd = outSrc.indexOf("const renderFySelector", switcherStart);
  assert.ok(switcherStart > 0 && switcherEnd > switcherStart);
  const switcherBlock = outSrc.slice(switcherStart, switcherEnd);
  assert.ok(switcherBlock.includes('fontSize: "14px"'), "Contractors switcher button labels must use larger 14px font");

  const monthlyToolbarStart = outSrc.indexOf("className=\"portal-contractors-switcher-row\"");
  const monthlySubbarStart = outSrc.indexOf('className="portal-subbar-row"', monthlyToolbarStart);
  assert.ok(monthlyToolbarStart > 0 && monthlySubbarStart > monthlyToolbarStart, "Monthly contractors switcher must occupy its own row before .portal-subbar-row");
  const monthlySubbarRowEnd = outSrc.indexOf("</div>", monthlySubbarStart);
  const monthlyFirstGroup = outSrc.slice(monthlySubbarStart, monthlySubbarRowEnd);
  assert.equal(monthlyFirstGroup.includes("renderContractorsSwitcher"), false, ".portal-subbar-row must not inline renderContractorsSwitcher");

  const dcSwitcherRowIdx = dcSrc.indexOf('className="portal-contractors-switcher-row"');
  const dcPeriodBarIdx = dcSrc.indexOf('className="portal-dc-period-bar"');
  assert.ok(dcSwitcherRowIdx > 0 && dcPeriodBarIdx > dcSwitcherRowIdx, "Job-based contractors switcher must occupy its own row above Time period bar");
});

test("Cat146.8: SalariesView & ExpensesView unwrap /api/portal/key-data envelope before caching or setting state", () => {
  const salViewSrc = readRel("components/SalariesView.jsx");
  const expViewSrc = readRel("components/ExpensesView.jsx");
  const portalSalSrc = readRel("components/portal/PortalSalariesView.jsx");
  const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");

  for (const [name, src] of [
    ["SalariesView.jsx", salViewSrc],
    ["ExpensesView.jsx", expViewSrc],
  ]) {
    assert.ok(src.includes("function unwrapPortalKeyData("), `${name} must define unwrapPortalKeyData`);
    assert.ok(src.includes("setKeyData(kdPayload)"), `${name} must set unwrapped kdPayload`);
    assert.ok(
      src.includes('setCachedClientData(cid, "portal_key_data", kdPayload') ||
        (name === "ExpensesView.jsx" && src.includes('setCachedClientData(cid, "portal_key_outgoings", kdPayload')),
      `${name} must cache unwrapped kdPayload`
    );
    assert.equal(src.includes('setCachedClientData(cid, "portal_key_data", kdJson)'), false, `${name} must not cache raw kdJson envelope`);
    assert.equal(src.includes('setCachedClientData(cid, "portal_key_data", json)'), false, `${name} must not cache raw json envelope`);
  }

  assert.ok(portalSalSrc.includes("rawDataProp.data"), "PortalSalariesView must defensively unwrap rawDataProp.data");
  assert.ok(portalSalSrc.includes("!propMatrixLoading"), "PortalSalariesView must not duplicate fetchMonthlyMatrix while propMatrixLoading is true");
  assert.ok(portalOutSrc.includes("rawDataProp.data"), "PortalOutgoingsView must defensively unwrap rawDataProp.data");
});
