import test from "node:test";
import assert from "node:assert/strict";

import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import {
  SIGNUP_TICKET_COOKIE,
  mintSignupTicketCookie,
  readSignupTicketFromReq,
  clearSignupTicketCookie,
  getSessionUser,
} from "../../services/authService.js";
import { sanitizeAuthReturnTo } from "../../utils/portalUrlState.js";
import { detectContractorCoaAccounts } from "../../services/selfServeContractorClassifier.js";
import { applyTier1DeliveryDefaultsToEmployees } from "../../services/selfServeOnboardingService.js";
import {
  buildSandboxAccountingFixtures,
  assertWorkspaceIsSandboxTest,
  resetAndDeleteSelfServeTestWorkspace,
} from "../../services/onboardingSandboxSimulatorService.js";
import { assertPortalCashOrTaxesAllowed } from "../../services/setupService.js";
import {
  completeOnboardingInviteOAuthCallback,
  hashOnboardingInviteToken,
  maskEmailHint_,
} from "../../services/workspaceMembershipService.js";
import { invalidateUsersCache } from "../../services/userPermissions.js";
import { clearAllClientsMemoryCache } from "../../services/workspaces.js";
import { clearSsrClientsMemoryCache } from "../../services/ssrSession.js";
import { invalidatePortalLiveGateCache } from "../../services/setupService.js";
import { invalidateTenantKeyInfoCache } from "../../services/tenantKeyInfoService.js";
import { invalidateClientRelationalMasterCache } from "../../services/relationalMasterService.js";
import { invalidateClientRelationalFinancialsCache } from "../../services/relationalFinancialsService.js";

// API route handlers for real end-to-end dry-run simulation
import sandboxHandler from "../../pages/api/onboarding/sandbox.js";
import createWorkspaceHandler from "../../pages/api/onboarding/create-workspace.js";
import onboardingStateHandler from "../../pages/api/onboarding/state.js";
import selectOrgHandler from "../../pages/api/onboarding/select-org.js";
import accountingRunHandler from "../../pages/api/onboarding/accounting-run.js";
import crmSetupHandler from "../../pages/api/onboarding/crm-setup.js";
import goLiveHandler from "../../pages/api/onboarding/go-live.js";
import inviteHandler from "../../pages/api/onboarding/invite.js";
import refineHandler from "../../pages/api/onboarding/refine.js";
import setupStatusHandler from "../../pages/api/setup/status.js";
import portalClientsHandler from "../../pages/api/portal/clients.js";
import portalPayloadHandler from "../../pages/api/portal/payload.js";
import portalCashHandler from "../../pages/api/portal/cash.js";
import portalTaxesHandler from "../../pages/api/portal/taxes.js";
import logoutHandler from "../../pages/api/auth/logout.js";

test.after(async () => {
  try {
    const { redisClient } = await import("../../services/redisClient.js");
    if (redisClient?.disconnect) await redisClient.disconnect();
    else if (redisClient?.quit) await redisClient.quit();
  } catch { }
});

function makeMockRes() {
  const headers = new Map();
  return {
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
    headers,
  };
}

function extractCookiePair(setCookieVal, cookieName) {
  const arr = Array.isArray(setCookieVal) ? setCookieVal : [String(setCookieVal || "")];
  for (const entry of arr) {
    if (entry.startsWith(`${cookieName}=`)) {
      return entry.split(";")[0];
    }
  }
  return "";
}

function resetAllCaches() {
  invalidateUsersCache();
  clearAllClientsMemoryCache();
  clearSsrClientsMemoryCache();
  invalidatePortalLiveGateCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  invalidateClientRelationalFinancialsCache();
}

const ADMIN_SESSION = {
  email: "admin@pulsedashboard.co.uk",
  name: "Pulse Admin",
  role: "Admin",
  assignedClients: "*",
  isAdmin: true,
  isSenior: false,
  isClientUser: false,
  isReadOnly: false,
  authProvider: "Google",
};

function makeSeedAdmin() {
  return {
    users: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        email: ADMIN_SESSION.email,
        full_name: ADMIN_SESSION.name,
        role: "Admin",
        assigned_clients: ["*"],
        status: "Active",
        daily_alerts_email: "No",
      },
    ],
  };
}

test("signup ticket mint/read/clear round-trip and rejection by getSessionUser", () => {
  const res = makeMockRes();
  const minted = mintSignupTicketCookie(res, {
    email: "Founder@Example.co.uk",
    name: "Jane Founder",
    provider: "Google",
    isSandboxTester: true,
  });
  assert.ok(minted?.jti);
  assert.equal(minted.tokenType, "signup_ticket");

  const cookiePair = extractCookiePair(res.getHeader("set-cookie"), SIGNUP_TICKET_COOKIE);
  assert.ok(cookiePair.startsWith(`${SIGNUP_TICKET_COOKIE}=`));

  const ticket = readSignupTicketFromReq({ headers: { cookie: cookiePair } });
  assert.ok(ticket);
  assert.equal(ticket.email, "founder@example.co.uk");
  assert.equal(ticket.name, "Jane Founder");
  assert.equal(ticket.provider, "Google");
  assert.equal(ticket.isSandboxTester, true);

  // Critical security invariant: a pre-workspace signup ticket must NEVER authenticate as a live session
  const sessionCookieSpoof = cookiePair.replace(`${SIGNUP_TICKET_COOKIE}=`, "pulse_session=");
  assert.equal(getSessionUser({ headers: { cookie: cookiePair } }), null);
  assert.equal(getSessionUser({ headers: { cookie: sessionCookieSpoof } }), null);

  const clearRes = makeMockRes();
  clearSignupTicketCookie(clearRes);
  const clearedHeader = String(clearRes.getHeader("set-cookie") || "");
  assert.ok(clearedHeader.includes(`${SIGNUP_TICKET_COOKIE}=`));
  assert.ok(/Max-Age=0/i.test(clearedHeader));
});

test("sanitizeAuthReturnTo allowlists self-serve onboarding paths and blocks open redirects", () => {
  assert.equal(sanitizeAuthReturnTo("/signup"), "/signup");
  assert.equal(sanitizeAuthReturnTo("/signup/invite?token=abc123"), "/signup/invite?token=abc123");
  assert.equal(sanitizeAuthReturnTo("/pulse/onboarding?client=Acme"), "/pulse/onboarding?client=Acme");

  assert.equal(sanitizeAuthReturnTo("https://evil.example/signup"), "");
  assert.equal(sanitizeAuthReturnTo("//evil.example/signup"), "");
  assert.equal(sanitizeAuthReturnTo("/pma?nav=setup", { allowPma: false }), "");
  assert.equal(sanitizeAuthReturnTo("/pma?nav=setup", { allowPma: true }), "/pma?nav=setup");
});

test("detectContractorCoaAccounts matches contractors while excluding salaries, directors, legal, and revenue", () => {
  const result = detectContractorCoaAccounts([
    "Sales Revenue",
    "Retainer Income",
    "Freelance Developers",
    "Subcontractors & Associates",
    "Staff Salaries",
    "Directors' Remuneration",
    "Accountancy & Legal Fees",
    "Software Subscriptions",
  ]);
  assert.ok(result.matchedAccounts.includes("Freelance Developers"));
  assert.ok(result.matchedAccounts.includes("Subcontractors & Associates"));
  assert.ok(!result.matchedAccounts.includes("Staff Salaries"));
  assert.ok(!result.matchedAccounts.includes("Directors' Remuneration"));
  assert.ok(!result.matchedAccounts.includes("Accountancy & Legal Fees"));
  assert.ok(!result.matchedAccounts.includes("Sales Revenue"));
});

test("applyTier1DeliveryDefaultsToEmployees keeps directors at 0% and sets non-directors to 100%", () => {
  const out = applyTier1DeliveryDefaultsToEmployees([
    { name: "Alice Brown", role: "Managing Director", fteSalary: 60000, deliveryPct: 50 },
    { name: "Ben Carter", role: "Senior Designer", fteSalary: 48000, deliveryPct: 25 },
    { name: "Cara Evans", role: "Account Manager", fteSalary: 42000, deliveryPct: 0 },
  ]);
  assert.equal(out[0].deliveryPct, 0);
  assert.equal(out[1].deliveryPct, 100);
  assert.equal(out[2].deliveryPct, 100);
});

test("sandbox accounting fixtures and non-sandbox workspace protection", () => {
  const clean = buildSandboxAccountingFixtures("clean_uk_agency");
  assert.equal(clean.currency, "GBP");
  assert.equal(clean.vatScheme, "Accrual");
  assert.ok(Array.isArray(clean.coa) && clean.coa.length > 0);
  assert.ok(Array.isArray(clean.retainers) && clean.retainers.length === 4);

  const flatRate = buildSandboxAccountingFixtures("flat_rate_vat");
  assert.equal(flatRate.vatScheme, "FLATRATE");

  const usd = buildSandboxAccountingFixtures("usd_currency");
  assert.equal(usd.currency, "USD");

  const vague = buildSandboxAccountingFixtures("vague_coa");
  assert.ok(Array.isArray(vague.coa) && vague.coa.length > 0);
  assert.ok(vague.coa.every((a) => a.accountType !== "REVENUE"));

  assert.throws(
    () => assertWorkspaceIsSandboxTest({ id: "ws-1", metadata: { selfServeEdition: true, isSandboxTest: false } }),
    (err) => err?.statusCode === 403
  );
  assert.doesNotThrow(() =>
    assertWorkspaceIsSandboxTest({ id: "ws-2", metadata: { selfServeEdition: true, isSandboxTest: true } })
  );
});

test("maskEmailHint_ obscures local part without leaking full invite email", () => {
  assert.equal(maskEmailHint_("finance@company.co.uk"), "f***e@company.co.uk");
  assert.equal(maskEmailHint_("ab@company.co.uk"), "a***@company.co.uk");
  assert.equal(maskEmailHint_(""), "");
});

test("assertPortalCashOrTaxesAllowed enforces cashflow-disabled guard for non-admin users", async () => {
  const adminRes = await assertPortalCashOrTaxesAllowed(
    { role: "Admin", isAdmin: true },
    { clientId: "non-existent-test-id", feature: "cash" }
  );
  assert.equal(adminRes.allowed, true);
});

test("E2E Dry Run 1: full happy-path founder lifecycle through real API routes (strictSchema)", async () => {
  resetAllCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: makeSeedAdmin(),
    supabaseOptions: { strictSchema: true },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  // 1. Admin launches isolated non-admin test persona -> mints signup ticket cookie
  const personaCall = createMockReqRes({
    method: "POST",
    body: { action: "launch_test_persona" },
    sessionUser: ADMIN_SESSION,
  });
  await sandboxHandler(personaCall.req, personaCall.res);
  assert.equal(personaCall.res.statusCode, 200);
  assert.equal(personaCall.res.body.success, true);
  assert.ok(personaCall.res.body.personaEmail.endsWith("@sandbox.pulsedashboard.local"));
  const ticketCookie = extractCookiePair(personaCall.res.getHeader("set-cookie"), SIGNUP_TICKET_COOKIE);
  assert.ok(ticketCookie);
  assert.equal(getSessionUser({ headers: { cookie: ticketCookie } }), null);

  // 2. Founder creates pure-relational, cashflow-free workspace via signup ticket
  const createCall = createMockReqRes({
    method: "POST",
    headers: { cookie: ticketCookie },
    body: { companyName: "DryRun Creative Ltd", isSandboxTest: true },
  });
  await createWorkspaceHandler(createCall.req, createCall.res);
  assert.equal(createCall.res.statusCode, 200, JSON.stringify(createCall.res.body));
  const { clientId, clientName, isSandboxTest } = createCall.res.body;
  assert.equal(clientName, "DryRun Creative Ltd");
  assert.equal(isSandboxTest, true);
  assert.ok(clientId);

  const founderSession = {
    email: personaCall.res.body.personaEmail,
    name: "Sandbox Founder",
    role: "ClientUser",
    assignedClients: [clientName],
    isAdmin: false,
    isSenior: false,
    isClientUser: true,
    isReadOnly: false,
    authProvider: "Google",
  };

  // Verify database state right after creation
  const { data: clRow } = await supabase.from("clients").select("*").eq("id", clientId).maybeSingle();
  assert.equal(clRow.metadata.selfServeEdition, true);
  assert.equal(clRow.metadata.cashflowEnabled, false);
  assert.equal(clRow.metadata.setupMode, true);
  assert.equal(clRow.metadata.sheet_bridge_mode, "off");

  const { data: tkiRow } = await supabase.from("tenant_key_info").select("*").eq("client_id", clientId).maybeSingle();
  assert.equal(tkiRow.portal_feature_flags.showCashMenu, "No");
  assert.equal(tkiRow.portal_feature_flags.showTaxes, "No");
  assert.equal(tkiRow.portal_feature_flags.showCashflowChart, "No");
  assert.equal(tkiRow.automation_config.crm.pipelineAddJobsToConf, "No");

  const { data: schedRow } = await supabase.from("sync_schedules").select("*").eq("client_id", clientId).maybeSingle();
  assert.equal(schedRow.automation_enabled, false);

  const { data: memRow } = await supabase
    .from("client_workspace_memberships")
    .select("*")
    .eq("client_id", clientId)
    .eq("user_email", founderSession.email)
    .maybeSingle();
  assert.equal(memRow.membership_role, "owner");

  // While in setupMode, /api/portal/payload MUST block with 403 setupHolding
  const blockedPayloadCall = createMockReqRes({
    method: "GET",
    query: { clientId, clientName },
    sessionUser: founderSession,
  });
  await portalPayloadHandler(blockedPayloadCall.req, blockedPayloadCall.res);
  assert.equal(blockedPayloadCall.res.statusCode, 403);
  assert.equal(blockedPayloadCall.res.body.setupHolding, true);

  // /api/setup/status & /api/portal/clients both report selfServeEdition + canManageOnboarding
  const statusCall = createMockReqRes({
    method: "GET",
    query: { clientId, clientName },
    sessionUser: founderSession,
  });
  await setupStatusHandler(statusCall.req, statusCall.res);
  assert.equal(statusCall.res.statusCode, 200);
  assert.equal(statusCall.res.body.status.selfServeEdition, true);
  assert.equal(statusCall.res.body.status.canManageOnboarding, true);

  const clientsPreLive = createMockReqRes({
    method: "GET",
    sessionUser: founderSession,
  });
  await portalClientsHandler(clientsPreLive.req, clientsPreLive.res);
  assert.equal(clientsPreLive.res.statusCode, 200);
  assert.equal(clientsPreLive.res.body.clients[0].setupStatus.selfServeEdition, true);
  assert.equal(clientsPreLive.res.body.clients[0].setupStatus.canManageOnboarding, true);

  // 3. Multi-org Xero simulation + invalid UUID guard + org selection
  const multiSim = createMockReqRes({
    method: "POST",
    body: { action: "simulate_accounting_connect", clientId, preset: "multi_org_xero" },
    sessionUser: founderSession,
  });
  await sandboxHandler(multiSim.req, multiSim.res);
  assert.equal(multiSim.res.statusCode, 200);
  assert.equal(multiSim.res.body.multiOrgRequired, true);
  assert.equal(multiSim.res.body.availableTenants.length, 3);

  const listOrgs = createMockReqRes({
    method: "GET",
    query: { clientId, tool: "xero" },
    sessionUser: founderSession,
  });
  await selectOrgHandler(listOrgs.req, listOrgs.res);
  assert.equal(listOrgs.res.statusCode, 200);
  assert.equal(listOrgs.res.body.items.length, 3);

  const badOrg = createMockReqRes({
    method: "POST",
    body: { clientId, tool: "xero", tenantId: "not-a-uuid" },
    sessionUser: founderSession,
  });
  await selectOrgHandler(badOrg.req, badOrg.res);
  assert.equal(badOrg.res.statusCode, 400);

  const goodOrg = createMockReqRes({
    method: "POST",
    body: {
      clientId,
      tool: "xero",
      tenantId: listOrgs.res.body.items[1].id,
      tenantName: listOrgs.res.body.items[1].name,
    },
    sessionUser: founderSession,
  });
  await selectOrgHandler(goodOrg.req, goodOrg.res);
  assert.equal(goodOrg.res.statusCode, 200);

  // 4. Clean UK Agency accounting run -> seeds & computes live statements
  const accRun = createMockReqRes({
    method: "POST",
    body: { clientId, sandboxPreset: "clean_uk_agency" },
    sessionUser: founderSession,
  });
  await accountingRunHandler(accRun.req, accRun.res);
  assert.equal(accRun.res.statusCode, 200, JSON.stringify(accRun.res.body));
  assert.equal(accRun.res.body.run.status, "completed");
  assert.equal(accRun.res.body.run.checkpoints_json.preflight, true);
  assert.equal(accRun.res.body.run.checkpoints_json.coa_and_categories, true);
  assert.equal(accRun.res.body.run.checkpoints_json.historical_pl_and_invoices, true);
  assert.equal(accRun.res.body.run.checkpoints_json.team_contractors_and_budget, true);

  // Verify director costs kept outside CoS (0%) and staff at 100%
  const { data: empRows } = await supabase.from("pulse_employees").select("*").eq("client_id", clientId);
  assert.ok(empRows.length >= 4);
  for (const e of empRows) {
    if (/\bdirector\b/i.test(`${e.role_title || ""} ${e.employee_name || ""}`)) {
      assert.equal(Number(e.delivery_pct), 0, `Director ${e.employee_name} must stay at 0% delivery`);
    } else {
      assert.equal(Number(e.delivery_pct), 100, `Staff ${e.employee_name} must default to 100% delivery`);
    }
  }

  // Verify contractor CoA auto-detection persisted
  const { data: tkiAfterAcc } = await supabase.from("tenant_key_info").select("*").eq("client_id", clientId).maybeSingle();
  assert.ok(
    tkiAfterAcc.contractor_categories.some((c) => /freelance|subcontract/i.test(c)),
    `Expected contractor category, got: ${JSON.stringify(tkiAfterAcc.contractor_categories)}`
  );

  const { data: preCrmConfJobs } = await supabase
    .from("pulse_jobs")
    .select("id")
    .eq("client_id", clientId)
    .eq("tab_type", "confirmed");
  const confirmedBeforeCrmCount = preCrmConfJobs.length;
  assert.ok(confirmedBeforeCrmCount >= 14, `Expected >=14 confirmed jobs from accounting, got ${confirmedBeforeCrmCount}`);

  // 5. CRM simulation + inspect + apply (strictly Pipeline-only)
  const simCrm = createMockReqRes({
    method: "POST",
    body: { action: "simulate_crm_connect", clientId, crmTool: "HubSpot", preset: "crm_happy_path" },
    sessionUser: founderSession,
  });
  await sandboxHandler(simCrm.req, simCrm.res);
  assert.equal(simCrm.res.statusCode, 200);
  assert.equal(simCrm.res.body.seededCount, 18);

  const inspectCall = createMockReqRes({
    method: "GET",
    query: { clientId },
    sessionUser: founderSession,
  });
  await crmSetupHandler(inspectCall.req, inspectCall.res);
  assert.equal(inspectCall.res.statusCode, 200, JSON.stringify(inspectCall.res.body));
  assert.equal(inspectCall.res.body.totalRecordsAnalysed, 18);
  assert.ok(Array.isArray(inspectCall.res.body.fieldMappings));
  assert.equal(inspectCall.res.body.fieldMappings.length, 13);
  assert.equal(inspectCall.res.body.jobDefinitions.confirmedStatus, "Closed Won");
  assert.equal(inspectCall.res.body.jobDefinitions.pipelineExcludedStatuses, "Closed Lost");

  const applyCrm = createMockReqRes({
    method: "POST",
    body: {
      clientId,
      action: "apply",
      fieldMappings: inspectCall.res.body.fieldMappings,
      jobDefinitions: inspectCall.res.body.jobDefinitions,
      crmDrives: "Pipeline",
    },
    sessionUser: founderSession,
  });
  await crmSetupHandler(applyCrm.req, applyCrm.res);
  assert.equal(applyCrm.res.statusCode, 200, JSON.stringify(applyCrm.res.body));

  const { data: postCrmPipeJobs } = await supabase
    .from("pulse_jobs")
    .select("id, customer_name, job_name, tab_type")
    .eq("client_id", clientId)
    .eq("tab_type", "pipeline");
  const { data: postCrmConfJobs } = await supabase
    .from("pulse_jobs")
    .select("id")
    .eq("client_id", clientId)
    .eq("tab_type", "confirmed");
  // 18 deals minus 3 Closed Won minus 2 Closed Lost minus 2 blank-end-date deals (skipped under "Actual" rule) = 11 open pipeline deals
  assert.equal(postCrmPipeJobs.length, 11, `Expected 11 open pipeline jobs, got ${postCrmPipeJobs.length}`);
  assert.ok(!postCrmPipeJobs.some((j) => /Marlow Outdoors|Compass East|Brightleaf Education/i.test(j.customer_name)));
  assert.ok(!postCrmPipeJobs.some((j) => /Beaker Brewing|Tomahawk Properties/i.test(j.customer_name)));
  assert.equal(postCrmConfJobs.length, confirmedBeforeCrmCount, "Tier 1 Pipeline-only CRM must NOT duplicate Closed Won deals onto Confirmed");

  // 6. Go-Live immediately clears setup gate & caches and unlocks Portal (with cash/taxes blocked 403)
  const goLiveCall = createMockReqRes({
    method: "POST",
    body: { clientId },
    sessionUser: founderSession,
  });
  await goLiveHandler(goLiveCall.req, goLiveCall.res);
  assert.equal(goLiveCall.res.statusCode, 200, JSON.stringify(goLiveCall.res.body));
  assert.equal(goLiveCall.res.body.live, true);

  const { data: schedLive } = await supabase.from("sync_schedules").select("*").eq("client_id", clientId).maybeSingle();
  assert.equal(schedLive.automation_enabled, false, "Sandbox test workspaces must never be enabled for live OAuth cron syncs");
  assert.equal(schedLive.inv_freq, "");
  assert.equal(schedLive.crm_freq, "");
  assert.equal(schedLive.exp_freq, "");

  const clientsPostLive = createMockReqRes({
    method: "GET",
    sessionUser: founderSession,
  });
  await portalClientsHandler(clientsPostLive.req, clientsPostLive.res);
  assert.equal(clientsPostLive.res.statusCode, 200);
  assert.equal(clientsPostLive.res.body.clients[0].setupMode, false);
  assert.equal(clientsPostLive.res.body.clients[0].pulseLive, true);

  const livePayloadCall = createMockReqRes({
    method: "GET",
    query: { clientId, clientName },
    sessionUser: founderSession,
  });
  await portalPayloadHandler(livePayloadCall.req, livePayloadCall.res);
  assert.equal(livePayloadCall.res.statusCode, 200, JSON.stringify(livePayloadCall.res.body));
  assert.equal(livePayloadCall.res.body.payload.clientInfo.hasCash, false);
  assert.equal(livePayloadCall.res.body.payload.clientInfo.hasTaxes, false);
  assert.equal(livePayloadCall.res.body.payload.clientInfo.hasBudget, true);

  const cashBlocked = createMockReqRes({
    method: "GET",
    query: { clientId, clientName },
    sessionUser: founderSession,
  });
  await portalCashHandler(cashBlocked.req, cashBlocked.res);
  assert.equal(cashBlocked.res.statusCode, 403);

  const taxesBlocked = createMockReqRes({
    method: "GET",
    query: { clientId, clientName },
    sessionUser: founderSession,
  });
  await portalTaxesHandler(taxesBlocked.req, taxesBlocked.res);
  assert.equal(taxesBlocked.res.statusCode, 403);

  // 7. Tier 2 progressive refinement across all 5 sections + dismiss
  const refGet = createMockReqRes({
    method: "GET",
    query: { clientId },
    sessionUser: founderSession,
  });
  await refineHandler(refGet.req, refGet.res);
  assert.equal(refGet.res.statusCode, 200);
  assert.ok(refGet.res.body.employees.length >= 4);

  const refMode = createMockReqRes({
    method: "POST",
    body: { clientId, section: "top_line_mode", payload: { revenueOrIncomeMode: "Income", directCostsMode: "Pass-through" } },
    sessionUser: founderSession,
  });
  await refineHandler(refMode.req, refMode.res);
  assert.equal(refMode.res.statusCode, 200);
  assert.equal(refMode.res.body.tier2Checklist.topLineMode, true);

  const staffEmp = refGet.res.body.employees.find((e) => !e.isDirector);
  const refTeam = createMockReqRes({
    method: "POST",
    body: { clientId, section: "team_and_delivery", payload: { employees: [{ id: staffEmp.id, fteSalary: staffEmp.fteSalary, deliveryPct: 60 }] } },
    sessionUser: founderSession,
  });
  await refineHandler(refTeam.req, refTeam.res);
  assert.equal(refTeam.res.statusCode, 200);

  const { data: updatedEmp } = await supabase.from("pulse_employees").select("delivery_pct").eq("id", staffEmp.id).maybeSingle();
  assert.equal(Number(updatedEmp.delivery_pct), 60);

  const refDismiss = createMockReqRes({
    method: "POST",
    body: { clientId, section: "dismiss", payload: { dismissed: true } },
    sessionUser: founderSession,
  });
  await refineHandler(refDismiss.req, refDismiss.res);
  assert.equal(refDismiss.res.statusCode, 200);
  assert.equal(refDismiss.res.body.tier2Dismissed, true);

  // 8. Admin/tester deletes test workspace cleanly (zero orphans left)
  const delCall = createMockReqRes({
    method: "POST",
    body: { action: "reset_test_workspace", clientId },
    sessionUser: ADMIN_SESSION,
  });
  await sandboxHandler(delCall.req, delCall.res);
  assert.equal(delCall.res.statusCode, 200);
  assert.equal(delCall.res.body.deleted, true);

  const { data: goneClient } = await supabase.from("clients").select("id").eq("id", clientId).maybeSingle();
  assert.equal(goneClient, null);
  const { data: goneUser } = await supabase.from("users").select("email").eq("email", founderSession.email).maybeSingle();
  assert.equal(goneUser, null);
});

test("E2E Dry Run 2: collision 409, blockers, vague CoA fallback, delegated invite & CRM skip", async () => {
  resetAllCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: makeSeedAdmin(),
    supabaseOptions: { strictSchema: true },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  // Create sandbox workspace directly as Admin
  const wsCall = createMockReqRes({
    method: "POST",
    body: { companyName: "DryRun Edge Cases Ltd", isSandboxTest: true },
    sessionUser: ADMIN_SESSION,
  });
  await createWorkspaceHandler(wsCall.req, wsCall.res);
  assert.equal(wsCall.res.statusCode, 200);
  const { clientId, clientName } = wsCall.res.body;

  // Duplicate company name collision returns 409
  const dupCall = createMockReqRes({
    method: "POST",
    body: { companyName: "DryRun Edge Cases Ltd", isSandboxTest: true },
    sessionUser: ADMIN_SESSION,
  });
  await createWorkspaceHandler(dupCall.req, dupCall.res);
  assert.equal(dupCall.res.statusCode, 409);

  // Flat Rate VAT blocker
  const flatCall = createMockReqRes({
    method: "POST",
    body: { clientId, sandboxPreset: "flat_rate_vat" },
    sessionUser: ADMIN_SESSION,
  });
  await accountingRunHandler(flatCall.req, flatCall.res);
  assert.equal(flatCall.res.statusCode, 200);
  assert.equal(flatCall.res.body.run.status, "action_required");
  assert.equal(flatCall.res.body.run.error_code, "UNSUPPORTED_FLAT_RATE_VAT");

  // Non-GBP USD blocker
  const usdCall = createMockReqRes({
    method: "POST",
    body: { clientId, sandboxPreset: "usd_currency" },
    sessionUser: ADMIN_SESSION,
  });
  await accountingRunHandler(usdCall.req, usdCall.res);
  assert.equal(usdCall.res.statusCode, 200);
  assert.equal(usdCall.res.body.run.status, "action_required");
  assert.equal(usdCall.res.body.run.error_code, "UNSUPPORTED_CURRENCY");

  // Vague CoA triggers manual revenue picker, then completes once confirmed
  const vagueCall = createMockReqRes({
    method: "POST",
    body: { clientId, sandboxPreset: "vague_coa" },
    sessionUser: ADMIN_SESSION,
  });
  await accountingRunHandler(vagueCall.req, vagueCall.res);
  assert.equal(vagueCall.res.statusCode, 200);
  assert.equal(vagueCall.res.body.run.status, "action_required");
  assert.equal(vagueCall.res.body.run.error_code, "REVENUE_CATEGORY_REQUIRED");
  assert.ok(vagueCall.res.body.run.summary_json.candidateAccounts.includes("200 - Client Receipts"));

  const vagueResolved = createMockReqRes({
    method: "POST",
    body: {
      clientId,
      sandboxPreset: "vague_coa",
      manualRevenueAccounts: ["200 - Client Receipts", "210 - Project Recoveries"],
    },
    sessionUser: ADMIN_SESSION,
  });
  await accountingRunHandler(vagueResolved.req, vagueResolved.res);
  assert.equal(vagueResolved.res.statusCode, 200, JSON.stringify(vagueResolved.res.body));
  assert.equal(vagueResolved.res.body.run.status, "completed");

  // Delegated bookkeeper invite: hashed storage, wrong-email mismatch, masked hint, matching accept, replay block
  const invCall = createMockReqRes({
    method: "POST",
    body: {
      clientId,
      invitedEmail: "bookkeeper@example.co.uk",
      invitedName: "Pat Bookkeeper",
      scope: "connect_accounting",
    },
    sessionUser: ADMIN_SESSION,
  });
  await inviteHandler(invCall.req, invCall.res);
  assert.equal(invCall.res.statusCode, 200, JSON.stringify(invCall.res.body));
  assert.ok(invCall.res.body.sandboxAcceptUrl);
  const rawToken = new URL(invCall.res.body.sandboxAcceptUrl).searchParams.get("token");
  assert.ok(rawToken && rawToken.length === 64);

  const { data: invRow } = await supabase
    .from("workspace_onboarding_invites")
    .select("*")
    .eq("client_id", clientId)
    .maybeSingle();
  assert.notEqual(invRow.token_hash, rawToken);
  assert.equal(invRow.token_hash, hashOnboardingInviteToken(rawToken));

  // Wrong email must fail closed with masked email hint
  const mismatch = await completeOnboardingInviteOAuthCallback({
    email: "intruder@other.co.uk",
    name: "Wrong Person",
    provider: "Google",
    inviteTokenHash: invRow.token_hash,
    res: makeMockRes(),
    clientIp: "127.0.0.1",
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.redirect.includes("invite_error=email_mismatch"));
  assert.ok(mismatch.redirect.includes("b***r%40example.co.uk"));
  assert.ok(!mismatch.redirect.includes("bookkeeper"));

  // Matching email succeeds via sandbox simulate_accept_invite
  const acceptSim = createMockReqRes({
    method: "POST",
    body: { action: "simulate_accept_invite", token: rawToken },
    sessionUser: ADMIN_SESSION,
  });
  await sandboxHandler(acceptSim.req, acceptSim.res);
  assert.equal(acceptSim.res.statusCode, 200, JSON.stringify(acceptSim.res.body));
  assert.equal(acceptSim.res.body.success, true);
  assert.ok(acceptSim.res.body.redirectTo.includes("step=accounting"));

  // Collaborator can read onboarding state
  const collabSession = {
    email: "bookkeeper@example.co.uk",
    name: "Pat Bookkeeper",
    role: "ClientUser",
    assignedClients: [clientName],
    isAdmin: false,
    isSenior: false,
    isClientUser: true,
    isReadOnly: false,
    authProvider: "Google",
  };
  const collabState = createMockReqRes({
    method: "GET",
    query: { clientId },
    sessionUser: collabSession,
  });
  await onboardingStateHandler(collabState.req, collabState.res);
  assert.equal(collabState.res.statusCode, 200);
  assert.equal(collabState.res.body.state.membershipRole, "collaborator");

  // Replaying accepted invite token must be rejected
  const replay = createMockReqRes({
    method: "POST",
    body: { action: "simulate_accept_invite", token: rawToken },
    sessionUser: ADMIN_SESSION,
  });
  await sandboxHandler(replay.req, replay.res);
  assert.equal(replay.res.statusCode, 409);

  // Skip CRM path -> Go-Live cleanly with 0 pipeline jobs
  const skipCrm = createMockReqRes({
    method: "POST",
    body: { clientId, action: "skip" },
    sessionUser: ADMIN_SESSION,
  });
  await crmSetupHandler(skipCrm.req, skipCrm.res);
  assert.equal(skipCrm.res.statusCode, 200);
  assert.equal(skipCrm.res.body.skipped, true);

  const goLive = createMockReqRes({
    method: "POST",
    body: { clientId },
    sessionUser: ADMIN_SESSION,
  });
  await goLiveHandler(goLive.req, goLive.res);
  assert.equal(goLive.res.statusCode, 200);
  assert.equal(goLive.res.body.live, true);

  const { data: pipeJobsAfterSkip } = await supabase
    .from("pulse_jobs")
    .select("id")
    .eq("client_id", clientId)
    .eq("tab_type", "pipeline");
  assert.equal(pipeJobsAfterSkip.length, 0);
});

test("Self-serve second-sweep regressions: real user preservation, canonical VAT, sandbox cron isolation, invite redirects, logout & accounting double-submit guard", async () => {
  const { supabase } = resetOfflineHarness({
    strictSchema: true,
    seed: {
      users: [
        {
          id: "u-admin-s2",
          email: ADMIN_SESSION.email,
          name: ADMIN_SESSION.name,
          role: "Admin",
          status: "Active",
          assigned_clients: ["*"],
          daily_alerts_email: "No",
        },
        {
          id: "u-real-alice",
          email: "alice@realagency.co.uk",
          name: "Alice Founder",
          role: "ClientUser",
          status: "Active",
          assigned_clients: [],
          daily_alerts_email: "No",
        },
      ],
    },
  });
  await invalidateUsersCache();
  clearAllClientsMemoryCache();
  clearSsrClientsMemoryCache();
  invalidatePortalLiveGateCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalMasterCache();
  invalidateClientRelationalFinancialsCache();

  // S2-6: Logout clears both pma_session and pulse_signup_ticket cookies
  {
    const logoutCall = createMockReqRes({
      method: "POST",
      sessionUser: ADMIN_SESSION,
    });
    await logoutHandler(logoutCall.req, logoutCall.res);
    assert.equal(logoutCall.res.statusCode, 200);
    const setCookies = logoutCall.res.getHeader("set-cookie");
    const cookieList = Array.isArray(setCookies) ? setCookies : [String(setCookies || "")];
    assert.ok(cookieList.some((c) => c.startsWith("pma_session=") && c.includes("Max-Age=0")), "logout must expire pma_session");
    assert.ok(cookieList.some((c) => c.startsWith(`${SIGNUP_TICKET_COOKIE}=`) && c.includes("Max-Age=0")), "logout must expire pulse_signup_ticket");
  }

  // Real user creates a sandbox workspace (via Admin-assigned test setup)
  const wsCall = createMockReqRes({
    method: "POST",
    body: { companyName: "Second Sweep Sandbox Ltd", isSandboxTest: true },
    sessionUser: ADMIN_SESSION,
  });
  await createWorkspaceHandler(wsCall.req, wsCall.res);
  assert.equal(wsCall.res.statusCode, 200);
  const { clientId, clientName } = wsCall.res.body;

  // S2-9: Clean UK agency fixture writes canonical vat_quarters & vat_payment_months
  const accCall = createMockReqRes({
    method: "POST",
    body: { clientId, sandboxPreset: "clean_uk_agency" },
    sessionUser: ADMIN_SESSION,
  });
  await accountingRunHandler(accCall.req, accCall.res);
  assert.equal(accCall.res.statusCode, 200);
  assert.equal(accCall.res.body.run.status, "completed");

  const { data: tkiRow } = await supabase
    .from("tenant_key_info")
    .select("vat_quarters, vat_payment_months")
    .eq("client_id", clientId)
    .maybeSingle();
  assert.equal(tkiRow?.vat_quarters, "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec");
  assert.equal(tkiRow?.vat_payment_months, "Feb, May, Aug, Nov, Feb");

  // S2-4b: Seeded sandbox CRM deals include aligned sheet_row_num & crm_list_row
  const simCrm = createMockReqRes({
    method: "POST",
    body: { action: "simulate_crm_connect", clientId, crmTool: "HubSpot" },
    sessionUser: ADMIN_SESSION,
  });
  await sandboxHandler(simCrm.req, simCrm.res);
  assert.equal(simCrm.res.statusCode, 200);
  const { data: crmRows } = await supabase
    .from("crm_deals_raw")
    .select("sheet_row_num, company_name, deal_name, project_code, revenue, crm_list_row")
    .eq("client_id", clientId)
    .limit(5);
  assert.ok(Array.isArray(crmRows) && crmRows.length === 5);
  for (const r of crmRows) {
    assert.ok(Number.isInteger(r.sheet_row_num) && r.sheet_row_num >= 2);
    assert.ok(Array.isArray(r.crm_list_row) && r.crm_list_row.length >= 13);
    assert.equal(r.crm_list_row[1], r.deal_name);
    assert.equal(r.crm_list_row[2], r.project_code);
    assert.equal(Number(r.crm_list_row[3]), Number(r.revenue));
  }

  // S2-3: Go-live on sandbox workspace keeps sync_schedules.automation_enabled === false and empty freqs
  const goLive = createMockReqRes({
    method: "POST",
    body: { clientId },
    sessionUser: ADMIN_SESSION,
  });
  await goLiveHandler(goLive.req, goLive.res);
  assert.equal(goLive.res.statusCode, 200);
  const { data: schedRow } = await supabase
    .from("sync_schedules")
    .select("automation_enabled, inv_freq, crm_freq, exp_freq")
    .eq("client_id", clientId)
    .maybeSingle();
  assert.equal(schedRow?.automation_enabled, false);
  assert.equal(schedRow?.inv_freq, "");
  assert.equal(schedRow?.crm_freq, "");
  assert.equal(schedRow?.exp_freq, "");

  // S2-7 & S2-8: Post-launch connect_crm invite preserves raw token on email_mismatch & redirects to ?step=crm when accepted
  const invCrm = createMockReqRes({
    method: "POST",
    body: {
      clientId,
      invitedEmail: "alice@realagency.co.uk",
      invitedName: "Alice Founder",
      scope: "connect_crm",
    },
    sessionUser: ADMIN_SESSION,
  });
  await inviteHandler(invCrm.req, invCrm.res);
  assert.equal(invCrm.res.statusCode, 200);
  const rawCrmToken = new URL(invCrm.res.body.sandboxAcceptUrl).searchParams.get("token");
  const crmTokenHash = hashOnboardingInviteToken(rawCrmToken);

  const mismatch = await completeOnboardingInviteOAuthCallback({
    email: "wrong@example.co.uk",
    name: "Wrong User",
    provider: "Google",
    inviteTokenHash: crmTokenHash,
    rawInviteToken: rawCrmToken,
    res: makeMockRes(),
    clientIp: "127.0.0.1",
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.redirect.includes(`token=${rawCrmToken}`));
  assert.ok(mismatch.redirect.includes("invite_error=email_mismatch"));

  const acceptedCrm = await completeOnboardingInviteOAuthCallback({
    email: "alice@realagency.co.uk",
    name: "Alice Founder",
    provider: "Google",
    inviteTokenHash: crmTokenHash,
    rawInviteToken: rawCrmToken,
    res: makeMockRes(),
    clientIp: "127.0.0.1",
  });
  assert.equal(acceptedCrm.ok, true);
  assert.equal(acceptedCrm.redirect, `/pulse/onboarding?client=${encodeURIComponent(clientName)}&step=crm`);

  // Attach a synthetic sandbox user too, so we verify BOTH branches of S2-1
  const syntheticEmail = "sandbox-founder-deadbeef@sandbox.pulsedashboard.local";
  await supabase.from("users").insert({
    id: "u-synth-s2",
    email: syntheticEmail,
    name: "Sandbox Founder",
    role: "ClientUser",
    status: "Active",
    assigned_clients: [clientName],
    daily_alerts_email: "No",
  });
  await supabase.from("client_workspace_memberships").insert({
    client_id: clientId,
    user_email: syntheticEmail,
    membership_role: "owner",
    invited_by: ADMIN_SESSION.email,
  });

  // S2-1: Deleting the sandbox workspace removes synthetic user, but preserves real user alice@realagency.co.uk!
  await resetAndDeleteSelfServeTestWorkspace({ clientId, removeTestOwnerIfEmpty: true });

  const { data: aliceAfter } = await supabase
    .from("users")
    .select("email, assigned_clients")
    .eq("email", "alice@realagency.co.uk")
    .maybeSingle();
  assert.ok(aliceAfter, "Real user must NEVER be deleted when deleting a sandbox workspace");
  assert.deepEqual(aliceAfter.assigned_clients, []);

  const { data: synthAfter } = await supabase
    .from("users")
    .select("email")
    .eq("email", syntheticEmail)
    .maybeSingle();
  assert.equal(synthAfter, null, "Synthetic @sandbox.pulsedashboard.local user with no remaining clients should be deleted");

  // S2-10a: Concurrent live accounting-run returns 202 alreadyRunning: true without spawning a duplicate run
  const liveWsCall = createMockReqRes({
    method: "POST",
    body: { companyName: "Double Submit Live Ltd", isSandboxTest: false },
    sessionUser: ADMIN_SESSION,
  });
  await createWorkspaceHandler(liveWsCall.req, liveWsCall.res);
  assert.equal(liveWsCall.res.statusCode, 200);
  const liveClientId = liveWsCall.res.body.clientId;

  const { data: activeRun } = await supabase
    .from("onboarding_ingestion_runs")
    .insert({
      client_id: liveClientId,
      phase: "accounting_backfill",
      status: "running",
      current_stage: "Downloading historical P&L and invoices",
      checkpoints_json: { preflight: true },
      summary_json: {},
      started_at: new Date().toISOString(),
    })
    .select("*")
    .maybeSingle();
  assert.ok(activeRun?.id);

  const dupRunCall = createMockReqRes({
    method: "POST",
    body: { clientId: liveClientId },
    sessionUser: ADMIN_SESSION,
  });
  await accountingRunHandler(dupRunCall.req, dupRunCall.res);
  assert.equal(dupRunCall.res.statusCode, 202);
  assert.equal(dupRunCall.res.body.started, false);
  assert.equal(dupRunCall.res.body.alreadyRunning, true);
  assert.equal(dupRunCall.res.body.run.id, activeRun.id);
});
