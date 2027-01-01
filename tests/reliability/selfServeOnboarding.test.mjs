import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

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
import { assertPortalCashOrTaxesAllowed, assertPortalBudgetAllowed } from "../../services/setupService.js";
import { isValidFrequency } from "../../services/triageShared.js";
import {
  completeOnboardingInviteOAuthCallback,
  hashOnboardingInviteToken,
  maskEmailHint_,
} from "../../services/workspaceMembershipService.js";
import { invalidateUsersCache, clearUserPermissionsClientMappingCache } from "../../services/userPermissions.js";
import { invalidateSheetContextCache, invalidateMasterEngineCache } from "../../services/masterEngineCore.js";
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
import portalBudgetHandler from "../../pages/api/portal/budget.js";
import portalSalariesHandler from "../../pages/api/portal/salaries.js";
import portalSalaryBonusesHandler from "../../pages/api/portal/salary-bonuses.js";
import portalAccountingCatalogHandler from "../../pages/api/portal/accounting-catalog.js";
import portalIgnoredItemsHandler from "../../pages/api/portal/ignored-items.js";
import portalSplitDirectCostHandler from "../../pages/api/portal/split-direct-cost.js";
import portalNbToFindHandler from "../../pages/api/portal/nbtofind.js";
import portalMakingUpCosHandler from "../../pages/api/portal/making-up-cos.js";
import portalBookingAdjustmentsHandler from "../../pages/api/portal/booking-adjustments.js";
import logoutHandler from "../../pages/api/auth/logout.js";
import { saveIntegrationTokens } from "../../services/vaultService.js";
import { suggestCategoryMappings } from "../../services/accountingSuggestionsService.js";
import { resolveSupabaseSheetContext } from "../../services/masterEngineService.js";
import { runNativeCrmSequenceDirect } from "../../services/nativeCrmAutomatorService.js";
import {
  createSelfServeWorkspace,
  runSelfServeAccountingSetup,
  inspectSelfServeCrm,
  applySelfServeCrm,
  finalizeSelfServeGoLive,
} from "../../services/selfServeOnboardingService.js";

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
  clearUserPermissionsClientMappingCache();
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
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

  const clientId = "77777777-7777-4777-8777-777777777777";
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: "Flagged Self Serve Co",
          normalized_key: "flagged_self_serve_co",
          status: "live",
          metadata: { selfServeEdition: true, cashflowEnabled: false },
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: "Flagged Self Serve Co",
          normalized_key: "flagged_self_serve_co",
          portal_feature_flags: { showCashMenu: "No", showTaxes: "No", showBudget: "No" },
        },
      ],
    },
    supabaseOptions: { strictSchema: true },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });
  const nonAdminUser = {
    email: "member@flagged.co.uk",
    role: "ClientUser",
    isAdmin: false,
    isSenior: false,
    isClientUser: true,
    isReadOnly: false,
    assignedClients: ["Flagged Self Serve Co"],
  };
  const cashDenied = await assertPortalCashOrTaxesAllowed(nonAdminUser, {
    clientId,
    clientName: "Flagged Self Serve Co",
    feature: "cash",
  });
  assert.equal(cashDenied.allowed, false);
  assert.equal(cashDenied.status, 403);

  const taxesDenied = await assertPortalCashOrTaxesAllowed(nonAdminUser, {
    clientId,
    clientName: "Flagged Self Serve Co",
    feature: "taxes",
  });
  assert.equal(taxesDenied.allowed, false);
  assert.equal(taxesDenied.status, 403);

  const budgetDenied = await assertPortalBudgetAllowed(nonAdminUser, {
    clientId,
    clientName: "Flagged Self Serve Co",
  });
  assert.equal(budgetDenied.allowed, false);
  assert.equal(budgetDenied.status, 403);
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
  assert.equal(tkiRow.portal_feature_flags.showBudget, "No");
  assert.equal(tkiRow.portal_feature_flags.showCashflowChart, "No");
  assert.equal(tkiRow.automation_config.crm.pipelineAddJobsToConf, "Yes");
  assert.equal(tkiRow.automation_config.invoices.handlingMethod, "Look for slot");
  assert.equal(tkiRow.automation_config.expenses.handlingMethod, "Look for slot");
  assert.equal(tkiRow.vat_quarters, "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec");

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
  assert.equal(tkiAfterAcc.portal_feature_flags.showBudget, "No");

  const { data: sbxBudRows } = await supabase.from("pulse_budget_items").select("id").eq("client_id", clientId);
  assert.equal(sbxBudRows.length, 0, "Self-serve sandbox workspace must not seed budget items");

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

  const { data: tkiAfterCrm } = await supabase.from("tenant_key_info").select("automation_config").eq("client_id", clientId).maybeSingle();
  assert.equal(tkiAfterCrm.automation_config.crm.pipelineAddJobsToConf, "Yes");
  const preWon = tkiAfterCrm.automation_config.crm.preOnboardingWonCodes || [];
  for (const wonCode of ["SBX-DEAL-110", "SBX-DEAL-111", "SBX-DEAL-117"]) {
    assert.ok(preWon.includes(wonCode), `Expected preOnboardingWonCodes to include ${wonCode}, got ${JSON.stringify(preWon)}`);
  }
  const crmPipeMissingRule = (tkiAfterCrm.automation_config.crm.rules?.crmPipe || []).find((r) => /missing\s*job/i.test(r?.label || ""));
  assert.deepEqual(
    crmPipeMissingRule && { gasAction: crmPipeMissingRule.gasAction, pmaAction: crmPipeMissingRule.pmaAction },
    { gasAction: "Include", pmaAction: "Ignore" }
  );
  const crmPipeProdLineRule = (tkiAfterCrm.automation_config.crm.rules?.crmPipe || []).find((r) => /product\s*line/i.test(r?.label || ""));
  assert.deepEqual(
    crmPipeProdLineRule && { gasAction: crmPipeProdLineRule.gasAction, pmaAction: crmPipeProdLineRule.pmaAction },
    { gasAction: "Ignore", pmaAction: "Ignore" }
  );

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
  assert.equal(livePayloadCall.res.body.payload.clientInfo.hasBudget, false);

  const budgetBlocked = createMockReqRes({
    method: "GET",
    query: { clientId, clientName },
    sessionUser: founderSession,
  });
  await portalBudgetHandler(budgetBlocked.req, budgetBlocked.res);
  assert.equal(budgetBlocked.res.statusCode, 403);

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
  assert.equal(Number(updatedEmp.delivery_pct), 0.6);

  const refGetAfter = createMockReqRes({
    method: "GET",
    query: { clientId },
    sessionUser: founderSession,
  });
  await refineHandler(refGetAfter.req, refGetAfter.res);
  assert.equal(refGetAfter.res.statusCode, 200);
  const staffEmpAfter = refGetAfter.res.body.employees.find((e) => e.id === staffEmp.id);
  assert.equal(Number(staffEmpAfter.deliveryPct), 60);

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
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      users: [
        {
          id: "u-admin-s2",
          email: ADMIN_SESSION.email,
          full_name: ADMIN_SESSION.name,
          role: "Admin",
          status: "Active",
          assigned_clients: ["*"],
          daily_alerts_email: "No",
        },
        {
          id: "u-real-alice",
          email: "alice@realagency.co.uk",
          full_name: "Alice Founder",
          role: "ClientUser",
          status: "Active",
          assigned_clients: [],
          daily_alerts_email: "No",
        },
      ],
    },
    redisOpen: true,
    controlPlaneSource: "supabase",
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
  const { error: synthInsErr } = await supabase.from("users").insert({
    id: "u-synth-s2",
    email: syntheticEmail,
    full_name: "Sandbox Founder",
    role: "ClientUser",
    status: "Active",
    assigned_clients: [clientName],
    daily_alerts_email: "No",
  });
  assert.equal(synthInsErr, null, `Synthetic user insert failed: ${synthInsErr?.message || ""}`);
  const { error: synthMemErr } = await supabase.from("client_workspace_memberships").insert({
    client_id: clientId,
    user_email: syntheticEmail,
    membership_role: "owner",
    invited_by: ADMIN_SESSION.email,
  });
  assert.equal(synthMemErr, null, `Synthetic membership insert failed: ${synthMemErr?.message || ""}`);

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

test("E2E Dry Run 4: live non-sandbox mocked-HTTP Xero + HubSpot orchestration (strictSchema)", async () => {
  resetAllCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: makeSeedAdmin(),
    supabaseOptions: { strictSchema: true },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  const wsCall = createMockReqRes({
    method: "POST",
    body: { companyName: "Live Mocked Agency Ltd", isSandboxTest: false },
    sessionUser: ADMIN_SESSION,
  });
  await createWorkspaceHandler(wsCall.req, wsCall.res);
  assert.equal(wsCall.res.statusCode, 200, JSON.stringify(wsCall.res.body));
  const { clientId, clientName } = wsCall.res.body;

  const { data: clientRow } = await supabase.from("clients").select("*").eq("id", clientId).maybeSingle();
  const masterSheetId = clientRow.master_sheet_id;
  await supabase
    .from("clients")
    .update({
      metadata: { ...clientRow.metadata, accountingTool: "Xero", crmTool: "HubSpot", crmDrives: "Pipeline" },
    })
    .eq("id", clientId);
  await supabase
    .from("tenant_key_info")
    .update({ accounting_tool: "Xero", crm_tool: "HubSpot", crm_drives: "Pipeline" })
    .eq("client_id", clientId);

  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const farFuture = Date.now() + 3600 * 1000;
  await saveIntegrationTokens({
    clientKey: clientName,
    clientName,
    masterSheetId,
    tool: "xero",
    tokens: {
      accessToken: "mock-xero-access",
      refreshToken: "mock-xero-refresh",
      expiresAt: farFuture,
      tenantId: "11111111-1111-4111-8111-111111111111",
    },
    metadata: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      tenantName: "Live Mocked Agency Ltd",
      authorizedByPulseEmail: ADMIN_SESSION.email,
    },
  });
  await saveIntegrationTokens({
    clientKey: clientName,
    clientName,
    masterSheetId,
    tool: "hubspot",
    tokens: {
      accessToken: "mock-hubspot-access",
      refreshToken: "mock-hubspot-refresh",
      expiresAt: farFuture,
    },
    metadata: {
      portalId: "999888777",
      authorizedByPulseEmail: ADMIN_SESSION.email,
    },
  });

  const makeJsonRes = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const todayIso = new Date().toISOString().slice(0, 10);
  const lastMonthDate = new Date();
  lastMonthDate.setUTCMonth(lastMonthDate.getUTCMonth() - 1);
  const invDate = lastMonthDate.toISOString().slice(0, 10);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("api.xero.com/api.xro/2.0/Organisation")) {
      return makeJsonRes({
        Organisations: [
          {
            Name: "Live Mocked Agency Ltd",
            BaseCurrency: "GBP",
            FinancialYearEndDay: 31,
            FinancialYearEndMonth: 3,
            SalesTaxBasis: "ACCRUAL",
            SalesTaxPeriod: "QUARTERLY1",
          },
        ],
      });
    }
    if (url.includes("api.xero.com/api.xro/2.0/Accounts")) {
      return makeJsonRes({
        Accounts: [
          { AccountID: "a-200", Code: "200", Name: "Sales Revenue", Class: "REVENUE", Type: "SALES", Status: "ACTIVE" },
          { AccountID: "a-310", Code: "310", Name: "Freelancers & Subcontractors", Class: "EXPENSE", Type: "DIRECTCOSTS", Status: "ACTIVE" },
          { AccountID: "a-400", Code: "400", Name: "Salaries & Wages", Class: "EXPENSE", Type: "OVERHEADS", Status: "ACTIVE" },
          { AccountID: "a-405", Code: "405", Name: "Directors Remuneration", Class: "EXPENSE", Type: "OVERHEADS", Status: "ACTIVE" },
          { AccountID: "a-420", Code: "420", Name: "Software & Subscriptions", Class: "EXPENSE", Type: "OVERHEADS", Status: "ACTIVE" },
        ],
      });
    }
    if (url.includes("api.xero.com/api.xro/2.0/Reports/ProfitAndLoss")) {
      return makeJsonRes({
        Reports: [
          {
            Rows: [
              {
                RowType: "Header",
                Cells: [{ Value: "" }, { Value: "Apr 2026" }],
              },
              {
                RowType: "Section",
                Title: "Income",
                Rows: [{ RowType: "Row", Cells: [{ Value: "Sales Revenue" }, { Value: "50000" }] }],
              },
              {
                RowType: "Section",
                Title: "Less Cost of Sales",
                Rows: [{ RowType: "Row", Cells: [{ Value: "Freelancers & Subcontractors" }, { Value: "8000" }] }],
              },
              {
                RowType: "Section",
                Title: "Less Operating Expenses",
                Rows: [
                  { RowType: "Row", Cells: [{ Value: "Salaries & Wages" }, { Value: "12000" }] },
                  { RowType: "Row", Cells: [{ Value: "Directors Remuneration" }, { Value: "5000" }] },
                  { RowType: "Row", Cells: [{ Value: "Software & Subscriptions" }, { Value: "1000" }] },
                ],
              },
            ],
          },
        ],
      });
    }
    if (url.includes("api.xero.com/api.xro/2.0/Reports/BalanceSheet")) {
      return makeJsonRes({ Reports: [{ Rows: [] }] });
    }
    if (url.includes("api.xero.com/api.xro/2.0/Invoices")) {
      if (url.includes("ACCPAY")) {
        return makeJsonRes({ Invoices: [] });
      }
      return makeJsonRes({
        Invoices: [
          {
            InvoiceID: "inv-live-1",
            InvoiceNumber: "INV-1001",
            Type: "ACCREC",
            Status: "AUTHORISED",
            DateString: `${invDate}T00:00:00`,
            DueDateString: `${todayIso}T00:00:00`,
            Contact: { Name: "Northstar Retail" },
            CurrencyCode: "GBP",
            SubTotal: 15000,
            TotalTax: 3000,
            Total: 18000,
            LineItems: [{ Description: "Brand Strategy Sprint", Quantity: 1, UnitAmount: 15000, LineAmount: 15000, AccountCode: "200" }],
          },
        ],
      });
    }
    if (url.includes("api.xero.com/api.xro/2.0/CreditNotes")) {
      return makeJsonRes({ CreditNotes: [] });
    }
    if (url.includes("api.xero.com/api.xro/2.0/BankTransactions")) {
      return makeJsonRes({ BankTransactions: [] });
    }
    if (url.includes("api.xero.com/api.xro/2.0/ManualJournals")) {
      return makeJsonRes({ ManualJournals: [] });
    }
    if (url.includes("api.hubapi.com/crm/v3/properties/deals")) {
      return makeJsonRes({
        results: [
          { name: "dealname", label: "Deal Name", type: "string" },
          { name: "amount", label: "Amount", type: "number" },
          { name: "dealstage", label: "Deal Stage", type: "enumeration", options: [{ value: "qualified", label: "Qualified" }, { value: "closedwon", label: "Closed Won" }, { value: "closedlost", label: "Closed Lost" }] },
          { name: "closedate", label: "Close Date", type: "datetime" },
        ],
      });
    }
    if (url.includes("api.hubapi.com/crm/v3/pipelines/deals")) {
      return makeJsonRes({
        results: [
          {
            id: "default",
            label: "Sales Pipeline",
            stages: [
              { id: "qualified", label: "Qualified", metadata: { probability: "0.5" } },
              { id: "closedwon", label: "Closed Won", metadata: { probability: "1.0" } },
              { id: "closedlost", label: "Closed Lost", metadata: { probability: "0.0" } },
            ],
          },
        ],
      });
    }
    if (url.includes("api.hubapi.com/crm/v3/objects/deals/search")) {
      return makeJsonRes({
        results: [
          {
            id: "hs-1",
            properties: {
              dealname: "Q1 Digital Campaign",
              amount: "22000",
              dealstage: "qualified",
              closedate: `${todayIso}T00:00:00.000Z`,
              hs_deal_stage_probability: "0.5",
            },
            associations: {},
          },
        ],
      });
    }
    throw new Error(`Unexpected mocked fetch URL: ${url}`);
  };

  try {
    const { data: refreshedClient } = await supabase.from("clients").select("*").eq("id", clientId).maybeSingle();
    const accResult = await runSelfServeAccountingSetup({
      clientRow: refreshedClient,
      sandboxPreset: "",
    });
    assert.equal(accResult.status, "completed", JSON.stringify(accResult));

    const { data: tkiLive } = await supabase.from("tenant_key_info").select("*").eq("client_id", clientId).maybeSingle();
    assert.equal(tkiLive.vat_quarters, "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec");
    assert.equal(tkiLive.portal_feature_flags.showBudget, "No");
    assert.equal(tkiLive.portal_feature_flags.showCashMenu, "No");
    assert.equal(tkiLive.portal_feature_flags.showTaxes, "No");

    const { data: budRows } = await supabase.from("pulse_budget_items").select("id").eq("client_id", clientId);
    assert.equal(budRows.length, 0, "Live self-serve onboarding must not seed budget items");

    const { data: postAccClient } = await supabase.from("clients").select("*").eq("id", clientId).maybeSingle();
    const crmInspection = await inspectSelfServeCrm({ clientRow: postAccClient });
    assert.equal(crmInspection.totalRecordsAnalysed, 1);

    await applySelfServeCrm({
      clientRow: postAccClient,
      fieldMappings: crmInspection.fieldMappings,
      jobDefinitions: crmInspection.jobDefinitions,
      crmDrives: "Pipeline",
    });

    const { data: preLiveClient } = await supabase.from("clients").select("*").eq("id", clientId).maybeSingle();
    const liveRes = await finalizeSelfServeGoLive({
      clientRow: preLiveClient,
      userEmail: ADMIN_SESSION.email,
    });
    assert.equal(liveRes.live, true);

    const { data: schedLive } = await supabase
      .from("sync_schedules")
      .select("automation_enabled, inv_freq, crm_freq, exp_freq")
      .eq("client_id", clientId)
      .maybeSingle();
    assert.equal(schedLive.automation_enabled, true);
    assert.equal(schedLive.inv_freq, "2 hrs");
    assert.equal(schedLive.crm_freq, "1 hr");
    assert.equal(schedLive.exp_freq, "2 hrs");

    const { data: tkiLiveAfter } = await supabase
      .from("tenant_key_info")
      .select("automation_config")
      .eq("client_id", clientId)
      .maybeSingle();
    assert.deepEqual(tkiLiveAfter.automation_config.frequencies, {
      invoices: "2 hrs",
      crm: "1 hr",
      expenses: "2 hrs",
    });
  } finally {
    globalThis.fetch = origFetch;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});

test("E2E Dry Run 5: post-Go-Live ClientUser API permission matrix (self-serve vs managed)", async () => {
  resetAllCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      users: [
        ...makeSeedAdmin().users,
        {
          id: "u-ss-owner",
          email: "owner@selfserve.co.uk",
          full_name: "SS Owner",
          role: "ClientUser",
          assigned_clients: ["SelfServe Perm Co"],
          status: "Active",
          daily_alerts_email: "No",
        },
        {
          id: "u-mgd-user",
          email: "user@managed.co.uk",
          full_name: "Managed User",
          role: "ClientUser",
          assigned_clients: ["Managed Perm Co"],
          status: "Active",
          daily_alerts_email: "No",
        },
      ],
    },
    supabaseOptions: { strictSchema: true },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  // Create live self-serve workspace owned by owner@selfserve.co.uk
  const ssWsCall = createMockReqRes({
    method: "POST",
    body: { companyName: "SelfServe Perm Co", isSandboxTest: true },
    sessionUser: ADMIN_SESSION,
  });
  await createWorkspaceHandler(ssWsCall.req, ssWsCall.res);
  assert.equal(ssWsCall.res.statusCode, 200);
  const ssClientId = ssWsCall.res.body.clientId;
  const ssClientName = ssWsCall.res.body.clientName;

  await supabase.from("client_workspace_memberships").insert({
    client_id: ssClientId,
    user_email: "owner@selfserve.co.uk",
    membership_role: "owner",
    invited_by: ADMIN_SESSION.email,
  });
  await accountingRunHandler(
    createMockReqRes({
      method: "POST",
      body: { clientId: ssClientId, sandboxPreset: "clean_uk_agency" },
      sessionUser: ADMIN_SESSION,
    }).req,
    createMockReqRes({ method: "POST" }).res
  );
  await goLiveHandler(
    createMockReqRes({
      method: "POST",
      body: { clientId: ssClientId },
      sessionUser: ADMIN_SESSION,
    }).req,
    createMockReqRes({ method: "POST" }).res
  );

  const ssOwnerSession = {
    email: "owner@selfserve.co.uk",
    name: "SS Owner",
    role: "ClientUser",
    assignedClients: [ssClientName],
    isAdmin: false,
    isSenior: false,
    isClientUser: true,
    isReadOnly: false,
    authProvider: "Google",
  };

  // Seed managed live workspace directly in Supabase
  const mgdClientId = "22222222-2222-4222-8222-222222222222";
  await supabase.from("clients").insert({
    id: mgdClientId,
    client_name: "Managed Perm Co",
    normalized_key: "managed_perm_co",
    status: "live",
    client_sheet_id: "sb-client-managed_perm_co",
    master_sheet_id: "sb-master-managed_perm_co",
    metadata: {
      setupMode: false,
      pulseLive: true,
      selfServeEdition: false,
      phase9_calc_mode: "pure_relational",
      sheet_bridge_mode: "off",
    },
  });
  await supabase.from("tenant_key_info").insert({
    client_id: mgdClientId,
    client_name: "Managed Perm Co",
    normalized_key: "managed_perm_co",
    fy_start_date: "2026-04-01",
    fy_count: 3,
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    accounting_tool: "Xero",
    crm_tool: "None",
    crm_drives: "NA",
    primary_currency: "GBP",
    currency_symbol: "£",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    vat_payment_months: "Feb, May, Aug, Nov, Feb",
    vat_payment_scheme: "Accrual",
    vat_rate: 0.2,
    paye_cycle: "Monthly",
    portal_feature_flags: { showBudget: "Yes", showCashMenu: "Yes", showTaxes: "Yes" },
  });
  await supabase.from("pulse_employees").insert({
    client_id: mgdClientId,
    client_name: "Managed Perm Co",
    employee_name: "Sam Managed",
    role_title: "Designer",
    fte: 1,
    fte_salary: 45000,
    delivery_pct: 100,
    pension_pct: "3%",
    start_date: "2025-04-01",
    sort_order: 1,
  });

  const mgdUserSession = {
    email: "user@managed.co.uk",
    name: "Managed User",
    role: "ClientUser",
    assignedClients: ["Managed Perm Co"],
    isAdmin: false,
    isSenior: false,
    isClientUser: true,
    isReadOnly: false,
    authProvider: "Google",
  };

  resetAllCaches();

  // --- Self-serve Owner Checks ---
  // 1) Salaries: add, forecast override, bonuses batch/delete, delete employee -> 200
  const ssAddEmp = createMockReqRes({
    method: "POST",
    body: {
      action: "add_employee",
      clientId: ssClientId,
      clientName: ssClientName,
      employeeData: { name: "New Hire", role: "Developer", fteSalary: "50000", fte: "1", startDate: "2026-04-01", deliveryPct: "100%" },
    },
    sessionUser: ssOwnerSession,
  });
  await portalSalariesHandler(ssAddEmp.req, ssAddEmp.res);
  assert.equal(ssAddEmp.res.statusCode, 200, JSON.stringify(ssAddEmp.res.body));
  const addedEmpUuid = ssAddEmp.res.body.employeeUuid;
  assert.ok(addedEmpUuid);

  const ssForecast = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientId: ssClientId,
      clientName: ssClientName,
      employeeUuid: addedEmpUuid,
      employeeName: "New Hire",
      monthKeys: ["2026-12"],
      salaryAmount: "4500",
    },
    sessionUser: ssOwnerSession,
  });
  await portalSalariesHandler(ssForecast.req, ssForecast.res);
  assert.equal(ssForecast.res.statusCode, 200, JSON.stringify(ssForecast.res.body));

  const ssBonusGet = createMockReqRes({
    method: "GET",
    query: { clientId: ssClientId, clientName: ssClientName },
    sessionUser: ssOwnerSession,
  });
  await portalSalaryBonusesHandler(ssBonusGet.req, ssBonusGet.res);
  assert.equal(ssBonusGet.res.statusCode, 200, JSON.stringify(ssBonusGet.res.body));
  assert.equal(ssBonusGet.res.body.budgetFyContext, null, "Self-serve bonuses must omit budget context");

  const ssBonusSave = createMockReqRes({
    method: "POST",
    body: {
      action: "save_bonuses_batch",
      clientId: ssClientId,
      clientName: ssClientName,
      monthKey: "2026-12",
      label: "Year-end bonus",
      source: "manual",
      entries: [{ employeeId: addedEmpUuid, amount: 1500, note: "Great work" }],
    },
    sessionUser: ssOwnerSession,
  });
  await portalSalaryBonusesHandler(ssBonusSave.req, ssBonusSave.res);
  assert.equal(ssBonusSave.res.statusCode, 200, JSON.stringify(ssBonusSave.res.body));

  const savedBatchId = ssBonusSave.res.body.batchId || null;
  const savedBonusId = ssBonusSave.res.body.bonuses?.[0]?.id || null;
  if (savedBonusId || savedBatchId) {
    const ssBonusDel = createMockReqRes({
      method: "POST",
      body: {
        action: "delete_bonus",
        clientId: ssClientId,
        clientName: ssClientName,
        ...(savedBonusId ? { bonusId: savedBonusId } : { batchId: savedBatchId }),
      },
      sessionUser: ssOwnerSession,
    });
    await portalSalaryBonusesHandler(ssBonusDel.req, ssBonusDel.res);
    assert.equal(ssBonusDel.res.statusCode, 200, JSON.stringify(ssBonusDel.res.body));
  }

  const ssDelEmp = createMockReqRes({
    method: "POST",
    body: { action: "delete_employee", clientId: ssClientId, clientName: ssClientName, employeeUuid: addedEmpUuid },
    sessionUser: ssOwnerSession,
  });
  await portalSalariesHandler(ssDelEmp.req, ssDelEmp.res);
  assert.equal(ssDelEmp.res.statusCode, 200, JSON.stringify(ssDelEmp.res.body));

  // 2) Budget -> 403
  const ssBudget = createMockReqRes({
    method: "GET",
    query: { clientId: ssClientId, clientName: ssClientName },
    sessionUser: ssOwnerSession,
  });
  await portalBudgetHandler(ssBudget.req, ssBudget.res);
  assert.equal(ssBudget.res.statusCode, 403);

  // 3) Accounting assignment routes -> allowed (not 403)
  const ssCatalog = createMockReqRes({
    method: "POST",
    body: { action: "get", clientId: ssClientId, clientName: ssClientName, itemType: "invoice" },
    sessionUser: ssOwnerSession,
  });
  await portalAccountingCatalogHandler(ssCatalog.req, ssCatalog.res);
  assert.equal(ssCatalog.res.statusCode, 200, JSON.stringify(ssCatalog.res.body));

  const ssIgnored = createMockReqRes({
    method: "GET",
    query: { clientId: ssClientId, clientName: ssClientName },
    sessionUser: ssOwnerSession,
  });
  await portalIgnoredItemsHandler(ssIgnored.req, ssIgnored.res);
  assert.equal(ssIgnored.res.statusCode, 200, JSON.stringify(ssIgnored.res.body));

  const ssSplit = createMockReqRes({
    method: "GET",
    query: { clientId: ssClientId, clientName: ssClientName, externalAppId: "bill-123" },
    sessionUser: ssOwnerSession,
  });
  await portalSplitDirectCostHandler(ssSplit.req, ssSplit.res);
  assert.notEqual(ssSplit.res.statusCode, 403, `Self-serve owner should pass auth on split-direct-cost, got ${ssSplit.res.statusCode}`);

  // 4) NB to Find, Making up CoS, Booking Adjustments -> 403
  const ssNb = createMockReqRes({
    method: "POST",
    body: { clientId: ssClientId, clientName: ssClientName, mode: "custom" },
    sessionUser: ssOwnerSession,
  });
  await portalNbToFindHandler(ssNb.req, ssNb.res);
  assert.equal(ssNb.res.statusCode, 403);

  const ssCos = createMockReqRes({
    method: "POST",
    body: { clientId: ssClientId, clientName: ssClientName, targetPct: 10 },
    sessionUser: ssOwnerSession,
  });
  await portalMakingUpCosHandler(ssCos.req, ssCos.res);
  assert.equal(ssCos.res.statusCode, 403);

  const ssBook = createMockReqRes({
    method: "GET",
    query: { clientId: ssClientId, clientName: ssClientName },
    sessionUser: ssOwnerSession,
  });
  await portalBookingAdjustmentsHandler(ssBook.req, ssBook.res);
  assert.equal(ssBook.res.statusCode, 403);

  // --- Managed ClientUser Checks ---
  // 1) Salaries & bonuses -> 200 (Dec 19 regression fixed for ALL client users)
  const mgdAddEmp = createMockReqRes({
    method: "POST",
    body: {
      action: "add_employee",
      clientId: mgdClientId,
      clientName: "Managed Perm Co",
      employeeData: { name: "Managed Hire", role: "Designer", fteSalary: "42000", fte: "1", startDate: "2026-04-01", deliveryPct: "80%" },
    },
    sessionUser: mgdUserSession,
  });
  await portalSalariesHandler(mgdAddEmp.req, mgdAddEmp.res);
  assert.equal(mgdAddEmp.res.statusCode, 200, JSON.stringify(mgdAddEmp.res.body));
  const mgdEmpUuid = mgdAddEmp.res.body.employeeUuid;
  assert.ok(mgdEmpUuid);

  const mgdForecast = createMockReqRes({
    method: "POST",
    body: {
      action: "save_forecast_override",
      clientId: mgdClientId,
      clientName: "Managed Perm Co",
      employeeUuid: mgdEmpUuid,
      employeeName: "Managed Hire",
      monthKeys: ["2026-12"],
      salaryAmount: "3600",
    },
    sessionUser: mgdUserSession,
  });
  await portalSalariesHandler(mgdForecast.req, mgdForecast.res);
  assert.equal(mgdForecast.res.statusCode, 200, JSON.stringify(mgdForecast.res.body));

  const mgdBonusGet = createMockReqRes({
    method: "GET",
    query: { clientId: mgdClientId, clientName: "Managed Perm Co" },
    sessionUser: mgdUserSession,
  });
  await portalSalaryBonusesHandler(mgdBonusGet.req, mgdBonusGet.res);
  assert.equal(mgdBonusGet.res.statusCode, 200, JSON.stringify(mgdBonusGet.res.body));

  // 2) Accounting assignment routes remain 403 for managed ClientUser
  const mgdCatalog = createMockReqRes({
    method: "POST",
    body: { action: "get", clientId: mgdClientId, clientName: "Managed Perm Co", itemType: "invoice" },
    sessionUser: mgdUserSession,
  });
  await portalAccountingCatalogHandler(mgdCatalog.req, mgdCatalog.res);
  assert.equal(mgdCatalog.res.statusCode, 403);

  const mgdIgnored = createMockReqRes({
    method: "GET",
    query: { clientId: mgdClientId, clientName: "Managed Perm Co" },
    sessionUser: mgdUserSession,
  });
  await portalIgnoredItemsHandler(mgdIgnored.req, mgdIgnored.res);
  assert.equal(mgdIgnored.res.statusCode, 403);

  const mgdSplit = createMockReqRes({
    method: "GET",
    query: { clientId: mgdClientId, clientName: "Managed Perm Co", externalAppId: "bill-123" },
    sessionUser: mgdUserSession,
  });
  await portalSplitDirectCostHandler(mgdSplit.req, mgdSplit.res);
  assert.equal(mgdSplit.res.statusCode, 403);
});

test("Self-serve sweep 3 regressions: Daily sync, sandbox delete/invite guards, workspace name validation, 4 accounting + 13 CRM tools, Sage select-org, refine salary redaction, UI wiring", async () => {
  // 1. "Daily", "2 hrs", and "1 hr" sync frequencies accepted by both triageShared and masterSyncEngine
  assert.equal(isValidFrequency("Daily"), true);
  assert.equal(isValidFrequency("daily"), true);
  assert.equal(isValidFrequency("2 hrs"), true);
  assert.equal(isValidFrequency("1 hr"), true);
  const mseSrc = fs.readFileSync(path.resolve("services/masterSyncEngine.js"), "utf8");
  assert.ok(mseSrc.includes('const validKeywords = ["24", "daily",'), "masterSyncEngine validKeywords must include daily");
  assert.ok(mseSrc.includes('freq.includes("daily")'), "masterSyncEngine isScheduled/getFreqIntervalMs must include daily");

  resetAllCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: makeSeedAdmin(),
    supabaseOptions: { strictSchema: true },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  // 2. createSelfServeWorkspace rejects commas, asterisks, and reserved names
  for (const badName of ["Acme, Ltd", "Acme * Co", "Advisor", "Central Advisor Account", "Admin"]) {
    await assert.rejects(
      () =>
        createSelfServeWorkspace({
          ownerEmail: "bad@example.co.uk",
          ownerName: "Bad Test",
          companyName: badName,
          isSandboxTest: false,
        }),
      (err) => err?.statusCode === 400,
      `Expected 400 for invalid workspace name: ${badName}`
    );
  }

  // 3. resetAndDeleteSelfServeTestWorkspace strictly refuses non-sandbox self-serve workspaces
  const liveWs = await createSelfServeWorkspace({
    ownerEmail: "founder-live@example.co.uk",
    ownerName: "Live Founder",
    companyName: "Protected Live SelfServe Ltd",
    isSandboxTest: false,
  });
  await assert.rejects(
    () => resetAndDeleteSelfServeTestWorkspace({ clientId: liveWs.clientId }),
    (err) => err?.statusCode === 403
  );

  // 4. simulate_accept_invite blocks Admin / PMA staff target accounts
  const sbWs = await createSelfServeWorkspace({
    ownerEmail: "sandbox-founder-12345678@sandbox.pulsedashboard.local",
    ownerName: "Sandbox Founder",
    companyName: "Sandbox Guard Test Ltd",
    isSandboxTest: true,
  });
  const staffToken = "a".repeat(64);
  const { error: staffInvErr } = await supabase.from("workspace_onboarding_invites").insert({
    client_id: sbWs.clientId,
    invited_email: ADMIN_SESSION.email,
    invited_name: "Admin Target",
    scope: "connect_accounting",
    token_hash: hashOnboardingInviteToken(staffToken),
    invited_by_email: "sandbox-founder-12345678@sandbox.pulsedashboard.local",
    status: "pending",
    expires_at: new Date(Date.now() + 86400 * 1000).toISOString(),
  });
  assert.equal(staffInvErr, null, staffInvErr?.message || "");
  const simStaffCall = createMockReqRes({
    method: "POST",
    body: { action: "simulate_accept_invite", token: staffToken },
    sessionUser: ADMIN_SESSION,
  });
  await sandboxHandler(simStaffCall.req, simStaffCall.res);
  assert.equal(simStaffCall.res.statusCode, 403);

  // 5. /api/onboarding/state accepts ALL 4 accounting tools and ALL 13 CRM tools
  const accTools = ["Xero", "QuickBooks", "FreeAgent", "Sage"];
  const crmTools = [
    "HubSpot", "Pipedrive", "Monday", "Capsule", "Close", "ClickUp",
    "Zoho", "Attio", "Notion", "Airtable", "Asana", "Google Sheet", "Excel",
  ];
  for (const accountingTool of accTools) {
    const call = createMockReqRes({
      method: "POST",
      body: { clientId: sbWs.clientId, accountingTool },
      sessionUser: ADMIN_SESSION,
    });
    await onboardingStateHandler(call.req, call.res);
    assert.equal(call.res.statusCode, 200, `Expected 200 for accountingTool=${accountingTool}: ${JSON.stringify(call.res.body)}`);
    assert.equal(call.res.body.state.accountingTool, accountingTool);
  }
  for (const crmTool of crmTools) {
    const call = createMockReqRes({
      method: "POST",
      body: { clientId: sbWs.clientId, crmTool },
      sessionUser: ADMIN_SESSION,
    });
    await onboardingStateHandler(call.req, call.res);
    assert.equal(call.res.statusCode, 200, `Expected 200 for crmTool=${crmTool}: ${JSON.stringify(call.res.body)}`);
    assert.equal(call.res.body.state.crmTool, crmTool);
  }

  // 6. /api/onboarding/select-org supports Sage multi-org selection
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  try {
    await saveIntegrationTokens({
      clientKey: sbWs.clientName,
      clientName: sbWs.clientName,
      masterSheetId: sbWs.masterSheetId,
      tool: "sage",
      tokens: {
        accessToken: "mock-sage-access",
        refreshToken: "mock-sage-refresh",
        expiresAt: Date.now() + 3600 * 1000,
      },
      metadata: {
        availableTenants: [
          { tenantId: "sage-biz-001", tenantName: "Sage Alpha Ltd" },
          { tenantId: "sage-biz-002", tenantName: "Sage Beta Ltd" },
        ],
        authorizedByPulseEmail: ADMIN_SESSION.email,
      },
    });
    const sagePickCall = createMockReqRes({
      method: "POST",
      body: { clientId: sbWs.clientId, tool: "sage", businessId: "sage-biz-002", companyName: "Sage Beta Ltd" },
      sessionUser: ADMIN_SESSION,
    });
    await selectOrgHandler(sagePickCall.req, sagePickCall.res);
    assert.equal(sagePickCall.res.statusCode, 200, JSON.stringify(sagePickCall.res.body));
    assert.equal(sagePickCall.res.body.tenantName, "Sage Beta Ltd");
  } finally {
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }

  // 7. refine.js redacts fteSalary for Senior (Restricted) while still returning 0..100 deliveryPct
  const { data: empInserted, error: empInsErr } = await supabase
    .from("pulse_employees")
    .insert({
      client_id: sbWs.clientId,
      client_name: sbWs.clientName,
      employee_name: "Restricted Check Emp",
      fte_salary: 55000,
      delivery_pct: 0.75,
      raw_scalars: { "2": "55000", "6": "75%" },
      metadata: { isDirector: false },
    })
    .select("id")
    .maybeSingle();
  assert.equal(empInsErr, null, empInsErr?.message || "");
  assert.ok(empInserted?.id);
  const seniorSession = {
    email: "senior-viewer@sandbox.pulsedashboard.local",
    name: "Senior Viewer",
    role: "Senior (Restricted)",
    assignedClients: [sbWs.clientName],
    isAdmin: false,
    isSenior: true,
    isClientUser: false,
    isReadOnly: false,
  };
  await supabase.from("client_workspace_memberships").insert({
    client_id: sbWs.clientId,
    user_email: seniorSession.email,
    membership_role: "collaborator",
    onboarding_scope: "full_setup",
    invited_by: ADMIN_SESSION.email,
  });
  const refSeniorGet = createMockReqRes({
    method: "GET",
    query: { clientId: sbWs.clientId },
    sessionUser: seniorSession,
  });
  await refineHandler(refSeniorGet.req, refSeniorGet.res);
  assert.equal(refSeniorGet.res.statusCode, 200);
  assert.equal(refSeniorGet.res.body.canViewSalaries, false);
  const foundEmp = refSeniorGet.res.body.employees.find((e) => e.id === empInserted.id);
  assert.equal(foundEmp?.deliveryPct, 75);
  assert.equal(foundEmp?.fteSalary, null);

  // 8. Static source checks: UI renders all 4 accounting + all 13 CRM tools and uses navigateToIntegrationConnect
  const accUiPath = path.resolve("components/onboarding/OnboardingAccountingStep.jsx");
  const crmUiPath = path.resolve("components/onboarding/OnboardingCrmStep.jsx");
  const accSrc = fs.readFileSync(accUiPath, "utf8");
  const crmSrc = fs.readFileSync(crmUiPath, "utf8");
  assert.ok(accSrc.includes("navigateToIntegrationConnect"), "OnboardingAccountingStep must use navigateToIntegrationConnect");
  for (const label of ["Xero", "QuickBooks Online", "FreeAgent", "Sage Accounting"]) {
    assert.ok(accSrc.includes(label), `OnboardingAccountingStep missing provider: ${label}`);
  }
  assert.ok(crmSrc.includes("navigateToIntegrationConnect"), "OnboardingCrmStep must use navigateToIntegrationConnect");
  for (const label of [
    "HubSpot", "Pipedrive", "Monday.com", "Capsule", "Close", "ClickUp",
    "Zoho CRM", "Attio", "Airtable", "Notion", "Asana", "Google Sheet", "Microsoft Excel",
  ]) {
    assert.ok(crmSrc.includes(label), `OnboardingCrmStep missing provider: ${label}`);
  }
});

test("Self-serve v3.202: directors' salaries stay non-CoS, won pipeline deals auto-promote, pre-onboarding won do not duplicate, and removed open deals auto-delete", async () => {
  resetAllCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: makeSeedAdmin(),
    supabaseOptions: { strictSchema: true },
    redisOpen: true,
    controlPlaneSource: "supabase",
  });

  // Create isolated sandbox workspace
  const wsCall = createMockReqRes({
    method: "POST",
    body: { companyName: "CRM Lifecycle Agency Ltd", isSandboxTest: true },
    sessionUser: ADMIN_SESSION,
  });
  await createWorkspaceHandler(wsCall.req, wsCall.res);
  assert.equal(wsCall.res.statusCode, 200);
  const clientId = wsCall.res.body.clientId;
  const clientName = wsCall.res.body.clientName;
  const masterSheetId = `sb-master-${clientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`;

  // 1) Director salary category classification: nonCosStaffPattern runs before cosStaffPattern
  await supabase
    .from("tenant_key_info")
    .update({
      chart_of_accounts: [
        { name: "470 - Directors' Salaries", code: "470", type: "OVERHEADS" },
        { name: "471 - Director's Salary", code: "471", type: "OVERHEADS" },
        { name: "477 - Staff Salaries", code: "477", type: "OVERHEADS" },
        { name: "478 - Directors' Remuneration", code: "478", type: "OVERHEADS" },
      ],
      pl_categories: [
        "470 - Directors' Salaries",
        "471 - Director's Salary",
        "477 - Staff Salaries",
        "478 - Directors' Remuneration",
      ],
    })
    .eq("client_id", clientId);
  invalidateTenantKeyInfoCache(clientId);

  const catRes = await suggestCategoryMappings({ clientName, masterSheetId, isAdmin: true });
  assert.ok(catRes.suggested.nonCosStaffCosts.includes("470 - Directors' Salaries"));
  assert.ok(catRes.suggested.nonCosStaffCosts.includes("471 - Director's Salary"));
  assert.ok(catRes.suggested.nonCosStaffCosts.includes("478 - Directors' Remuneration"));
  assert.ok(catRes.suggested.cosStaffCosts.includes("477 - Staff Salaries"));
  assert.ok(!catRes.suggested.cosStaffCosts.includes("470 - Directors' Salaries"));
  assert.ok(!catRes.suggested.cosStaffCosts.includes("471 - Director's Salary"));

  // 2) Full accounting + CRM onboarding + Go-Live
  await accountingRunHandler(
    createMockReqRes({
      method: "POST",
      body: { clientId, sandboxPreset: "clean_uk_agency" },
      sessionUser: ADMIN_SESSION,
    }).req,
    createMockReqRes({ method: "POST" }).res
  );
  await sandboxHandler(
    createMockReqRes({
      method: "POST",
      body: { action: "simulate_crm_connect", clientId, crmTool: "HubSpot", preset: "crm_happy_path" },
      sessionUser: ADMIN_SESSION,
    }).req,
    createMockReqRes({ method: "POST" }).res
  );
  const inspectRes = createMockReqRes({
    method: "GET",
    query: { clientId },
    sessionUser: ADMIN_SESSION,
  });
  await crmSetupHandler(inspectRes.req, inspectRes.res);
  assert.equal(inspectRes.res.statusCode, 200);

  const applyRes = createMockReqRes({
    method: "POST",
    body: {
      clientId,
      action: "apply",
      fieldMappings: inspectRes.res.body.fieldMappings,
      jobDefinitions: inspectRes.res.body.jobDefinitions,
      crmDrives: "Pipeline",
    },
    sessionUser: ADMIN_SESSION,
  });
  await crmSetupHandler(applyRes.req, applyRes.res);
  assert.equal(applyRes.res.statusCode, 200);

  await goLiveHandler(
    createMockReqRes({
      method: "POST",
      body: { clientId },
      sessionUser: ADMIN_SESSION,
    }).req,
    createMockReqRes({ method: "POST" }).res
  );

  // Confirm baseline counts before Day-2 CRM mutations
  const { data: baseConfJobs } = await supabase
    .from("pulse_jobs")
    .select("id, project_code")
    .eq("client_id", clientId)
    .eq("tab_type", "confirmed");
  const { data: basePipeJobs } = await supabase
    .from("pulse_jobs")
    .select("id, project_code, customer_name")
    .eq("client_id", clientId)
    .eq("tab_type", "pipeline");
  assert.ok(basePipeJobs.some((j) => j.project_code === "SBX-DEAL-100"));
  assert.ok(basePipeJobs.some((j) => j.project_code === "SBX-DEAL-102"));

  // 3) Simulate Day-2 CRM changes:
  //    a) SBX-DEAL-100 (Verdant Sustainability) moves from Proposal Sent (60%) -> Closed Won (100%)
  //    b) SBX-DEAL-102 (Hartwell Watches) is deleted from CRM
  //    c) SBX-DEAL-999 (brand-new post-onboarding deal) lands straight at Closed Won (100%)
  const { data: d100 } = await supabase
    .from("crm_deals_raw")
    .select("*")
    .eq("client_id", clientId)
    .eq("project_code", "SBX-DEAL-100")
    .maybeSingle();
  assert.ok(d100);
  const nextRaw100 = [...(d100.raw_row || [])];
  nextRaw100[7] = "100";
  nextRaw100[8] = "Closed Won";
  await supabase
    .from("crm_deals_raw")
    .update({
      likelihood: "100",
      status: "Closed Won",
      raw_row: nextRaw100,
      raw_payload: { ...(d100.raw_payload || {}), Probability: "100", "Deal stage": "Closed Won" },
    })
    .eq("id", d100.id);

  await supabase
    .from("crm_deals_raw")
    .delete()
    .eq("client_id", clientId)
    .eq("project_code", "SBX-DEAL-102");

  const now = new Date();
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const nextMonthEnd = new Date(now.getFullYear(), now.getMonth() + 3, 28);
  const fmtIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const start999 = fmtIso(nextMonth);
  const end999 = fmtIso(nextMonthEnd);
  const todayIso = fmtIso(now);
  await supabase.from("crm_deals_raw").insert({
    client_id: clientId,
    client_name: clientName,
    sheet_row_num: 99,
    source_record_key: "SBX-DEAL-999",
    external_id: "SBX-DEAL-999",
    company_name: "Post-Launch Client Ltd",
    deal_name: "Brand New Won Project",
    project_code: "SBX-DEAL-999",
    revenue: 18000,
    direct_costs: 0,
    start_date: start999,
    end_date: end999,
    likelihood: "100",
    status: "Closed Won",
    lead_source: "Referral",
    date_added: todayIso,
    sort_order: 99,
    raw_row: ["Post-Launch Client Ltd", "Brand New Won Project", "SBX-DEAL-999", "18000", "0", start999, end999, "100", "Closed Won", "Referral"],
    crm_list_row: ["Post-Launch Client Ltd", "Brand New Won Project", "SBX-DEAL-999", 18000, 0, start999, end999, 1, "Closed Won", "Project", "Referral", todayIso, "", "Yes", ""],
    raw_payload: {
      Client: "Post-Launch Client Ltd",
      "Deal name": "Brand New Won Project",
      "Deal ID": "SBX-DEAL-999",
      Amount: "18000",
      "Direct costs": "0",
      "Start date": start999,
      "End date": end999,
      Probability: "100",
      "Deal stage": "Closed Won",
      "Lead source": "Referral",
    },
  });

  invalidateClientRelationalMasterCache(clientName);
  invalidateTenantKeyInfoCache(clientId);
  const ctx = await resolveSupabaseSheetContext({ clientId, clientName });
  const day2Res = await runNativeCrmSequenceDirect(ctx, {
    skipPull: true,
    allowCrmSwingOverride: true,
    userEmail: "SelfServeDay2Test",
  });
  assert.equal(day2Res.success, true, JSON.stringify(day2Res));

  const { data: day2ConfJobs } = await supabase
    .from("pulse_jobs")
    .select("id, project_code, customer_name")
    .eq("client_id", clientId)
    .eq("tab_type", "confirmed");
  const { data: day2PipeJobs } = await supabase
    .from("pulse_jobs")
    .select("id, project_code, copied_to_confirmed, likelihood_pct")
    .eq("client_id", clientId)
    .eq("tab_type", "pipeline");

  // Pre-existing won deals MUST NOT duplicate onto Confirmed
  for (const preWonCode of ["SBX-DEAL-110", "SBX-DEAL-111", "SBX-DEAL-117"]) {
    assert.ok(!day2ConfJobs.some((j) => j.project_code === preWonCode), `Pre-onboarding won deal ${preWonCode} must not duplicate onto Confirmed`);
  }

  // Promoted pipeline deal SBX-DEAL-100 & brand-new won deal SBX-DEAL-999 MUST be in Confirmed and copied_to_confirmed='Yes' in Pipeline
  assert.ok(day2ConfJobs.some((j) => j.project_code === "SBX-DEAL-100"), "SBX-DEAL-100 must auto-promote to Confirmed");
  assert.ok(day2ConfJobs.some((j) => j.project_code === "SBX-DEAL-999"), "SBX-DEAL-999 must auto-create as Confirmed");
  assert.equal(day2ConfJobs.length, baseConfJobs.length + 2, `Expected exactly +2 Confirmed jobs, got ${day2ConfJobs.length - baseConfJobs.length}`);

  const pipe100 = day2PipeJobs.find((j) => j.project_code === "SBX-DEAL-100");
  assert.ok(pipe100, "Promoted 100% Pipeline row SBX-DEAL-100 must remain in Pipeline history");
  assert.equal(String(pipe100.copied_to_confirmed || "").toLowerCase(), "yes");
  const pipe999 = day2PipeJobs.find((j) => j.project_code === "SBX-DEAL-999");
  assert.ok(pipe999, "Instant-won Pipeline row SBX-DEAL-999 must exist in Pipeline");
  assert.equal(String(pipe999.copied_to_confirmed || "").toLowerCase(), "yes");

  // Removed open pipeline deal SBX-DEAL-102 MUST be auto-deleted from Pulse
  assert.ok(!day2PipeJobs.some((j) => j.project_code === "SBX-DEAL-102"), "Removed open pipeline deal SBX-DEAL-102 must be auto-deleted from Pulse");
});
