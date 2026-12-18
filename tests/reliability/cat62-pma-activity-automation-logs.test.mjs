import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  fetchClientActivity,
  fetchAllClientsActivity,
  handleGetActivity,
  appendLiveActivityToCache,
} = await import("../../services/activityService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { clearAllClientsMemoryCache } = await import("../../services/workspacesShared.js");
const { clearClientMappingCaches, invalidateUsersCache } = await import("../../services/userPermissions.js");
const {
  buildAdminActivityMatcher,
  isAdminActivityEvent,
} = await import("../../utils/activityEventTypes.js");
const { logPmaActivity } = await import("../../services/pmaLogger.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const CLIENT_A_ID = makeSyntheticUuid(62001);
const CLIENT_B_ID = makeSyntheticUuid(62002);
const CLIENT_A_NAME = "Alpha Studio";
const CLIENT_B_NAME = "Beta Creative";
const REAL_MASTER_A = "1RealMasterSheetIdA000000000000000000000001";
const REAL_CLIENT_A = "1RealClientSheetIdA000000000000000000000001";
const REAL_MASTER_B = "1RealMasterSheetIdB000000000000000000000002";
const REAL_CLIENT_B = "1RealClientSheetIdB000000000000000000000002";

function buildActivitySeed() {
  const fA = buildPureRelationalPhase9TenantFixture({
    clientId: CLIENT_A_ID,
    clientName: CLIENT_A_NAME,
    clientSheetId: REAL_CLIENT_A,
    masterSheetId: REAL_MASTER_A,
    reconSheetId: "1RealReconSheetIdA000000000000000000000001",
    includeTabHeaders: false,
  });
  const fB = buildPureRelationalPhase9TenantFixture({
    clientId: CLIENT_B_ID,
    clientName: CLIENT_B_NAME,
    clientSheetId: REAL_CLIENT_B,
    masterSheetId: REAL_MASTER_B,
    reconSheetId: "1RealReconSheetIdB000000000000000000000002",
    includeTabHeaders: false,
  });

  const now = Date.now();
  const iso1h = new Date(now - 3600_000).toISOString();
  const iso2h = new Date(now - 2 * 3600_000).toISOString();
  const iso3h = new Date(now - 3 * 3600_000).toISOString();
  const iso4h = new Date(now - 4 * 3600_000).toISOString();

  return {
    system_config: [
      { key: "control_plane_source", value: { mode: "supabase" }, description: "test", updated_by: "test" },
    ],
    users: [
      {
        id: makeSyntheticUuid(62101),
        email: "admin@pulsedashboard.co.uk",
        full_name: "Admin User",
        role: "Admin",
        assigned_clients: [],
        status: "Active",
        daily_alerts_email: "Yes",
      },
      {
        id: makeSyntheticUuid(62102),
        email: "cm@alphastudio.co.uk",
        full_name: "Alpha CM",
        role: "ClientManager",
        assigned_clients: [CLIENT_A_NAME],
        status: "Active",
        daily_alerts_email: "No",
      },
    ],
    clients: [...fA.tables.clients, ...fB.tables.clients],
    tenant_key_info: [...fA.tables.tenant_key_info, ...fB.tables.tenant_key_info],
    pulse_automation_logs: [
      {
        id: makeSyntheticUuid(62201),
        client_id: CLIENT_A_ID,
        client_name: CLIENT_A_NAME,
        sort_seq: 20,
        logged_at: iso1h,
        raw_timestamp_cell: iso1h,
        timestamp_display: "10-Dec-26 12:00",
        category: "INVOICES",
        summary: "Pulled: 1 new, 0 updated | Pushed: 1 | Discrepancies: 0 dash / 0 app",
        details: "[Accounting Download]\nNew Invoices (1):\n• Inv #INV-101 (Client X | Project Y) - Amount: £1,200.00\nMatched/Updated 1 Invoices:\n• [Confirmed] Updated Invoice INV-101: Row 12, Client X | Project Y, Slot 1 - Status: 'Draft' -> 'Sent'",
        source: "automator",
      },
      {
        id: makeSyntheticUuid(62202),
        client_id: CLIENT_A_ID,
        client_name: CLIENT_A_NAME,
        sort_seq: 10,
        logged_at: iso2h,
        raw_timestamp_cell: iso2h,
        timestamp_display: "10-Dec-26 11:00",
        category: "CRM",
        summary: "Routine CRM sync (no updates)",
        details: "No new or updated opportunities\nNo updates found in Pipeline",
        source: "automator",
      },
      {
        id: makeSyntheticUuid(62203),
        client_id: CLIENT_B_ID,
        client_name: CLIENT_B_NAME,
        sort_seq: 15,
        logged_at: iso3h,
        raw_timestamp_cell: iso3h,
        timestamp_display: "10-Dec-26 10:00",
        category: "EXPENSES",
        summary: "P&L outgoings updated: 2026-12 (Δ +£250.00)",
        details: "[Expenses Download]\nNew Expenses (1):\n• [ID: 99] Cloud Host - Hosting - Amount: £250.00",
        source: "automator",
      },
    ],
    activity_logs: [
      {
        id: 1,
        logged_at: iso4h,
        source: "PMA",
        client_name: CLIENT_A_NAME,
        category: "INVOICES",
        action: "Flag Resolved",
        summary: "Resolved invoice date on Confirmed tab Row 12",
        details: { sheetRow: 12, note: "Confirmed tab updated" },
        user_email: "admin@pulsedashboard.co.uk",
        fingerprint_hash: "",
        alert_key: "",
      },
      {
        id: 2,
        logged_at: iso4h,
        source: "PULSE",
        client_name: CLIENT_B_NAME,
        category: "JOB",
        action: "JOB_CREATED",
        summary: "Created new job: Launch Campaign",
        details: { jobName: "Launch Campaign" },
        user_email: "user@betacreative.co.uk",
        fingerprint_hash: "",
        alert_key: "",
      },
    ],
  };
}

function setupTestContext(options = {}) {
  invalidateSheetContextCache();
  clearAllClientsMemoryCache();
  clearClientMappingCaches();
  const harness = resetOfflineHarness({
    supabaseSeed: buildActivitySeed(),
    supabaseOptions: { strictSchema: true, ...(options.supabaseOptions || {}) },
    controlPlaneSource: "supabase",
  });
  let sheetsCalls = 0;
  const throwingSheets = {
    spreadsheets: {
      values: {
        async get(params) {
          sheetsCalls++;
          throw new Error(`Unexpected Google Sheets read (${params?.spreadsheetId} ${params?.range})`);
        },
      },
    },
  };
  return { ...harness, throwingSheets, getSheetsCalls: () => sheetsCalls };
}

test("Cat62.1: fetchClientActivity reads pulse_automation_logs with zero Sheets calls (with or without masterSheetId)", async () => {
  const { throwingSheets, getSheetsCalls } = setupTestContext();

  const resWithMasterId = await fetchClientActivity(
    throwingSheets,
    { clientName: CLIENT_A_NAME, masterSheetId: REAL_MASTER_A, clientSheetId: REAL_CLIENT_A },
    false,
    true
  );
  assert.equal(getSheetsCalls(), 0);
  const autoEventsA = resWithMasterId.events.filter((e) => e.source === "auto");
  assert.equal(autoEventsA.length, 1);
  assert.equal(autoEventsA[0].category, "INVOICES");

  // Also works when caller provides only { clientId, clientName } (stripped payload)
  const resStripped = await fetchClientActivity(
    throwingSheets,
    { clientId: CLIENT_A_ID, clientName: CLIENT_A_NAME },
    true,
    true
  );
  assert.equal(getSheetsCalls(), 0);
  const autoWithRoutine = resStripped.events.filter((e) => e.source === "auto");
  assert.equal(autoWithRoutine.length, 2);
});

test("Cat62.2: fetchAllClientsActivity batch-loads automation logs for all Supabase tenants and caches v2 keys", async () => {
  const { throwingSheets, getSheetsCalls, redis } = setupTestContext();

  const res = await fetchAllClientsActivity(
    throwingSheets,
    [
      { clientId: CLIENT_A_ID, clientName: CLIENT_A_NAME, masterSheetId: REAL_MASTER_A, clientSheetId: REAL_CLIENT_A },
      { clientId: CLIENT_B_ID, clientName: CLIENT_B_NAME, masterSheetId: REAL_MASTER_B, clientSheetId: REAL_CLIENT_B },
    ],
    true,
    false
  );

  assert.equal(getSheetsCalls(), 0);
  const autoA = res.clients[CLIENT_A_NAME].events.filter((e) => e.source === "auto");
  const autoB = res.clients[CLIENT_B_NAME].events.filter((e) => e.source === "auto");
  assert.equal(autoA.length, 1);
  assert.equal(autoB.length, 1);
  assert.equal(res.allEvents.filter((e) => e.source === "auto").length, 2);
  assert.ok(await redis.get("pulse:activity:v2:all:normal"), "Expected v2 global cache key populated");
  assert.ok(await redis.get(`pulse:activity:v2:client:${CLIENT_A_NAME}:normal`), "Expected v2 client cache key populated");
});

test("Cat62.3: handleGetActivity hydrates stripped admin clients array and preserves global cache semantics", async () => {
  const { throwingSheets, getSheetsCalls, redis } = setupTestContext();
  const adminUser = { email: "admin@pulsedashboard.co.uk", isAdmin: true, role: "Admin", assignedClients: "*" };

  // Full stripped list (mirrors hooks/useActivity.js payload after Stage 11-3)
  const { req: reqAll, res: resAll } = createMockReqRes({
    body: {
      action: "get_activity",
      clientName: "ALL",
      forceRefresh: true,
      includeRoutine: false,
      clients: [
        { clientId: CLIENT_A_ID, clientName: CLIENT_A_NAME },
        { clientId: CLIENT_B_ID, clientName: CLIENT_B_NAME },
      ],
    },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqAll, resAll, throwingSheets);
  assert.equal(resAll.statusCode, 200);
  assert.equal(resAll.body.success, true);
  assert.equal(getSheetsCalls(), 0);
  assert.equal(resAll.body.data.clients[CLIENT_A_NAME].events.filter((e) => e.source === "auto").length, 1);
  assert.equal(resAll.body.data.clients[CLIENT_B_NAME].events.filter((e) => e.source === "auto").length, 1);
  assert.ok(await redis.get("pulse:activity:v2:all:normal"), "Full canonical list should populate global v2 cache");

  // Single-client admin view with stripped client payload
  const { req: reqSingle, res: resSingle } = createMockReqRes({
    body: {
      action: "get_activity",
      clientName: CLIENT_A_NAME,
      forceRefresh: true,
      includeRoutine: false,
      clients: [{ clientId: CLIENT_A_ID, clientName: CLIENT_A_NAME }],
    },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqSingle, resSingle, throwingSheets);
  assert.equal(resSingle.statusCode, 200);
  assert.equal(resSingle.body.data.events.filter((e) => e.source === "auto").length, 1);
  assert.equal(getSheetsCalls(), 0);

  // Subset clients list should NOT overwrite global v2 cache
  await redis.del("pulse:activity:v2:all:normal");
  const { req: reqSubset, res: resSubset } = createMockReqRes({
    body: {
      action: "get_activity",
      clientName: "ALL",
      forceRefresh: true,
      includeRoutine: false,
      clients: [{ clientId: CLIENT_A_ID, clientName: CLIENT_A_NAME }],
    },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqSubset, resSubset, throwingSheets);
  assert.equal(resSubset.statusCode, 200);
  assert.equal(await redis.get("pulse:activity:v2:all:normal"), null, "Subset request must not write global cache");
});

test("Cat62.4: handleGetActivity for non-admin filters assigned clients and sanitizes spreadsheet terms", async () => {
  const { throwingSheets, getSheetsCalls } = setupTestContext();
  const cmUser = {
    email: "cm@alphastudio.co.uk",
    isAdmin: false,
    role: "ClientManager",
    assignedClients: [CLIENT_A_NAME],
  };

  const { req, res } = createMockReqRes({
    body: {
      action: "get_activity",
      clientName: "ALL",
      forceRefresh: true,
      includeRoutine: false,
    },
    sessionUser: cmUser,
  });
  await handleGetActivity(req, res, throwingSheets);
  assert.equal(res.statusCode, 200);
  assert.equal(getSheetsCalls(), 0);
  assert.ok(res.body.data.clients[CLIENT_A_NAME], "Assigned client should be present");
  assert.equal(res.body.data.clients[CLIENT_B_NAME], undefined, "Unassigned client must be excluded");
  for (const ev of res.body.data.allEvents) {
    assert.equal(ev.clientName, CLIENT_A_NAME);
    assert.equal(ev.rawDetails, undefined);
    assert.equal(/\bConfirmed tab\b/i.test(ev.summary || ""), false, "Spreadsheet terms must be sanitized");
  }
});

test("Cat62.5: Supabase AutoLog query errors never fall back to Sheets or poison Redis with empty arrays", async () => {
  const { supabase, throwingSheets, getSheetsCalls, redis } = setupTestContext();

  supabase.__failNext({ table: "pulse_automation_logs", op: "select", error: "simulated outage" });
  const singleRes = await fetchClientActivity(
    throwingSheets,
    { clientId: CLIENT_A_ID, clientName: CLIENT_A_NAME, masterSheetId: REAL_MASTER_A },
    false,
    true
  );
  assert.equal(getSheetsCalls(), 0);
  assert.equal(singleRes.events.filter((e) => e.source === "auto").length, 0);
  assert.equal(await redis.get(`pulse:activity:v2:autolog:${CLIENT_A_NAME}:normal`), null);
  assert.equal(await redis.get(`pulse:activity:v2:client:${CLIENT_A_NAME}:normal`), null);

  supabase.__failNext({ table: "pulse_automation_logs", op: "select", error: "simulated batch outage" });
  await fetchAllClientsActivity(
    throwingSheets,
    [
      { clientId: CLIENT_A_ID, clientName: CLIENT_A_NAME, masterSheetId: REAL_MASTER_A, clientSheetId: REAL_CLIENT_A },
      { clientId: CLIENT_B_ID, clientName: CLIENT_B_NAME, masterSheetId: REAL_MASTER_B, clientSheetId: REAL_CLIENT_B },
    ],
    true,
    false
  );
  assert.equal(getSheetsCalls(), 0);
  assert.equal(await redis.get("pulse:activity:v2:all:normal"), null);
  assert.equal(await redis.get(`pulse:activity:v2:autolog:${CLIENT_A_NAME}:normal`), null);
  assert.equal(await redis.get(`pulse:activity:v2:client:${CLIENT_A_NAME}:normal`), null);
});

test("Cat62.6: buildAdminActivityMatcher and isAdminActivityEvent classify actors safely without false positives", () => {
  const matcher = buildAdminActivityMatcher([
    { email: "admin@pulsedashboard.co.uk", name: "Admin User", role: "Admin", isAdmin: true },
    { email: "second.admin@pulsedashboard.co.uk", name: "Alex", role: "Admin", isAdmin: true },
    { email: "cm@alphastudio.co.uk", name: "Alpha CM", role: "ClientManager", isAdmin: false },
    { email: "alex.client@betacreative.co.uk", name: "Alex", role: "ClientUser", isAdmin: false },
  ]);

  // Direct email attribution
  assert.equal(isAdminActivityEvent({ source: "PMA", userEmail: "admin@pulsedashboard.co.uk" }, matcher), true);
  assert.equal(isAdminActivityEvent({ source: "PMA", userEmail: "second.admin@pulsedashboard.co.uk" }, matcher), true);
  assert.equal(isAdminActivityEvent({ source: "user", userEmail: "cm@alphastudio.co.uk" }, matcher), false);

  // Unique admin display name vs colliding display name ("Alex")
  assert.equal(isAdminActivityEvent({ source: "user", userEmail: "Admin User" }, matcher), true);
  assert.equal(
    isAdminActivityEvent({ source: "user", category: "JOBS", action: "JOB_MODIFIED", userEmail: "Alex" }, matcher),
    false,
    "Colliding display name must not be blindly treated as admin"
  );
  assert.equal(
    isAdminActivityEvent(
      {
        source: "user",
        category: "AUTH",
        action: "LOGIN_SUCCESS",
        userEmail: "Alex",
        summary: "User signed in: Alex (second.admin@pulsedashboard.co.uk) via Google",
        structuredDetails: { role: "Admin" },
      },
      matcher
    ),
    true
  );
  assert.equal(
    isAdminActivityEvent(
      {
        source: "user",
        category: "PORTAL",
        action: "PORTAL_ENTERED",
        userEmail: "Alex",
        structuredDetails: { role: "ClientUser" },
      },
      matcher
    ),
    false
  );

  // Target user details on USER_CREATED must NOT override the actor
  assert.equal(
    isAdminActivityEvent(
      {
        source: "PMA",
        category: "SECURITY",
        action: "USER_CREATED",
        userEmail: "admin@pulsedashboard.co.uk",
        structuredDetails: { email: "alex.client@betacreative.co.uk", role: "ClientUser" },
      },
      matcher
    ),
    true
  );

  // Generic "PMA Admin" fallback vs historical details.userEmail
  assert.equal(isAdminActivityEvent({ source: "PMA", userEmail: "PMA Admin" }, matcher), true);
  assert.equal(
    isAdminActivityEvent(
      { source: "PMA", userEmail: "PMA Admin", structuredDetails: { userEmail: "cm@alphastudio.co.uk" } },
      matcher
    ),
    false
  );
  assert.equal(
    isAdminActivityEvent(
      { source: "PMA", userEmail: "PMA Admin", structuredDetails: { userEmail: "admin@pulsedashboard.co.uk" } },
      matcher
    ),
    true
  );

  // Automated syncs & system actors are preserved (not treated as admin user activity)
  assert.equal(isAdminActivityEvent({ source: "auto", category: "INVOICES", userEmail: null }, matcher), false);
  assert.equal(isAdminActivityEvent({ source: "user", userEmail: "Pulse System" }, matcher), false);
  assert.equal(isAdminActivityEvent({ source: "PMA", userEmail: "System (Scheduled Sync)" }, matcher), false);
  assert.equal(isAdminActivityEvent({ source: "PMA", userEmail: "system@cron" }, matcher), false);

  // USER_LOGIN raw details string fallback
  assert.equal(
    isAdminActivityEvent(
      {
        source: "PMA",
        category: "AUTH",
        action: "USER_LOGIN",
        userEmail: "Alex",
        structuredDetails: { raw: "Role: Admin, Assigned Clients: *" },
      },
      matcher
    ),
    true
  );
  assert.equal(
    isAdminActivityEvent(
      {
        source: "PMA",
        category: "AUTH",
        action: "USER_LOGIN",
        userEmail: "Alpha CM",
        structuredDetails: { raw: "Role: ClientManager, Assigned Clients: Alpha Studio" },
      },
      matcher
    ),
    false
  );
});

test("Cat62.7: handleGetActivity tags isAdminActivity, supports excludeAdmin without mutating cache, and ignores it for non-admins", async () => {
  const { supabase, throwingSheets, getSheetsCalls } = setupTestContext();
  await invalidateUsersCache();

  const now = Date.now();
  const iso10m = new Date(now - 600_000).toISOString();
  const iso20m = new Date(now - 1200_000).toISOString();
  const iso30m = new Date(now - 1800_000).toISOString();

  await supabase.from("activity_logs").insert([
    {
      id: 3,
      logged_at: iso10m,
      source: "PMA",
      client_name: CLIENT_A_NAME,
      category: "BUDGET",
      action: "Budget Batch Updated",
      summary: "CM updated budget",
      details: { userEmail: "cm@alphastudio.co.uk" },
      user_email: "PMA Admin",
      fingerprint_hash: "",
      alert_key: "",
    },
    {
      id: 4,
      logged_at: iso20m,
      source: "PMA",
      client_name: "System",
      category: "AUTH",
      action: "USER_LOGIN",
      summary: "User signed in: Admin User (admin@pulsedashboard.co.uk) via Google",
      details: { raw: "Role: Admin, Assigned Clients: *" },
      user_email: "Admin User",
      fingerprint_hash: "",
      alert_key: "",
    },
    {
      id: 5,
      logged_at: iso30m,
      source: "PULSE",
      client_name: "System",
      category: "AUTH",
      action: "LOGIN_SUCCESS",
      summary: "User signed in: Alpha CM (cm@alphastudio.co.uk) via Google",
      details: { role: "ClientManager", email: "cm@alphastudio.co.uk" },
      user_email: "Alpha CM",
      fingerprint_hash: "",
      alert_key: "",
    },
  ]);

  const adminUser = { email: "admin@pulsedashboard.co.uk", name: "Admin User", isAdmin: true, role: "Admin", assignedClients: "*" };

  // 1. ALL view with excludeAdmin: false -> tags isAdminActivity and returns everything
  const { req: reqAllInc, res: resAllInc } = createMockReqRes({
    body: { action: "get_activity", clientName: "ALL", forceRefresh: true, includeRoutine: false, excludeAdmin: false },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqAllInc, resAllInc, throwingSheets);
  assert.equal(resAllInc.statusCode, 200);
  assert.equal(getSheetsCalls(), 0);
  assert.equal(resAllInc.body.excludeAdmin, false);
  assert.ok(resAllInc.body.data.allEvents.every((ev) => typeof ev.isAdminActivity === "boolean"));
  assert.ok(resAllInc.body.data.allEvents.some((ev) => ev.isAdminActivity === true));
  assert.ok(resAllInc.body.data.allEvents.some((ev) => ev.isAdminActivity === false));

  // 2. ALL view with excludeAdmin: true -> excludes admin events, preserves CM + ClientUser + auto
  const { req: reqAllExc, res: resAllExc } = createMockReqRes({
    body: { action: "get_activity", clientName: "ALL", forceRefresh: false, includeRoutine: false, excludeAdmin: true },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqAllExc, resAllExc, throwingSheets);
  assert.equal(resAllExc.statusCode, 200);
  assert.equal(resAllExc.body.excludeAdmin, true);
  assert.ok(resAllExc.body.data.allEvents.every((ev) => ev.isAdminActivity === false));
  assert.ok(resAllExc.body.data.allEvents.some((ev) => ev.source === "auto" && ev.clientName === CLIENT_A_NAME));
  assert.ok(resAllExc.body.data.allEvents.some((ev) => ev.action === "Budget Batch Updated"));
  assert.ok(resAllExc.body.data.allEvents.some((ev) => ev.action === "JOB_CREATED"));
  assert.equal(resAllExc.body.data.allEvents.some((ev) => ev.action === "Flag Resolved"), false);
  assert.equal(resAllExc.body.data.clients[CLIENT_A_NAME].events.some((ev) => ev.action === "Flag Resolved"), false);
  assert.ok(resAllExc.body.data.clients[CLIENT_A_NAME].events.some((ev) => ev.action === "Budget Batch Updated"));
  assert.equal(resAllExc.body.data.clients.SYSTEM.events.some((ev) => ev.action === "USER_LOGIN"), false);
  assert.ok(resAllExc.body.data.clients.SYSTEM.events.some((ev) => ev.action === "LOGIN_SUCCESS"));

  // 3. Subsequent ALL view with excludeAdmin: false (cache hit) STILL includes admin events (cache was not mutated)
  const { req: reqAllVerify, res: resAllVerify } = createMockReqRes({
    body: { action: "get_activity", clientName: "ALL", forceRefresh: false, includeRoutine: false, excludeAdmin: false },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqAllVerify, resAllVerify, throwingSheets);
  assert.equal(resAllVerify.statusCode, 200);
  assert.ok(resAllVerify.body.data.allEvents.some((ev) => ev.action === "Flag Resolved"));

  // 4. Single-client and SYSTEM views with excludeAdmin: true
  const { req: reqSingleExc, res: resSingleExc } = createMockReqRes({
    body: { action: "get_activity", clientName: CLIENT_A_NAME, forceRefresh: true, includeRoutine: false, excludeAdmin: true },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqSingleExc, resSingleExc, throwingSheets);
  assert.equal(resSingleExc.statusCode, 200);
  assert.equal(resSingleExc.body.data.events.some((ev) => ev.action === "Flag Resolved"), false);
  assert.ok(resSingleExc.body.data.events.some((ev) => ev.action === "Budget Batch Updated"));

  const { req: reqSysExc, res: resSysExc } = createMockReqRes({
    body: { action: "get_activity", clientName: "SYSTEM", forceRefresh: true, includeRoutine: false, excludeAdmin: true },
    sessionUser: adminUser,
  });
  await handleGetActivity(reqSysExc, resSysExc, throwingSheets);
  assert.equal(resSysExc.statusCode, 200);
  assert.equal(resSysExc.body.data.events.some((ev) => ev.action === "USER_LOGIN"), false);
  assert.ok(resSysExc.body.data.events.some((ev) => ev.action === "LOGIN_SUCCESS"));

  // 5. Non-admin request ignores excludeAdmin and never exposes isAdminActivity
  const cmUser = { email: "cm@alphastudio.co.uk", isAdmin: false, role: "ClientManager", assignedClients: [CLIENT_A_NAME] };
  const { req: reqCm, res: resCm } = createMockReqRes({
    body: { action: "get_activity", clientName: "ALL", forceRefresh: false, includeRoutine: false, excludeAdmin: true },
    sessionUser: cmUser,
  });
  await handleGetActivity(reqCm, resCm, throwingSheets);
  assert.equal(resCm.statusCode, 200);
  assert.equal(resCm.body.excludeAdmin, undefined);
  assert.ok(resCm.body.data.allEvents.some((ev) => ev.action === "Flag Resolved"));
  for (const ev of resCm.body.data.allEvents) {
    assert.equal(ev.isAdminActivity, undefined);
  }
});

test("Cat62.8: logPmaActivity falls back to details.userEmail and ActivityView gates Exclude all admin activity to admins", async () => {
  const { supabase } = setupTestContext();
  await invalidateUsersCache();

  await logPmaActivity(null, {
    clientName: CLIENT_A_NAME,
    category: "BUDGET",
    action: "Budget Batch Updated",
    summary: "Updated 1 budget field",
    details: { updateCount: 1, userEmail: "cm@alphastudio.co.uk" },
  });

  const { data: rows } = await supabase
    .from("activity_logs")
    .select("*")
    .eq("action", "Budget Batch Updated");
  assert.ok(Array.isArray(rows) && rows.length >= 1);
  assert.equal(rows[rows.length - 1].user_email, "cm@alphastudio.co.uk");

  const viewSrc = fs.readFileSync(path.join(ROOT, "components/ActivityView.jsx"), "utf8");
  assert.ok(viewSrc.includes("Exclude all admin activity"));
  assert.ok(viewSrc.includes("pma-activity-exclude-admin"));
  assert.ok(viewSrc.includes("effectiveIsAdmin && ("));
});

test("Cat62.9: handleGetActivity refreshes relativeTime, appendLiveActivityToCache updates SYSTEM, and UI has loading spinners without Google Sheets copy", async () => {
  const { throwingSheets, redis } = setupTestContext();
  await invalidateUsersCache();

  const adminUser = { email: "admin@pulsedashboard.co.uk", name: "Admin User", isAdmin: true, role: "Admin", assignedClients: "*" };
  const oldTs = Date.now() - 3 * 86400_000;
  const cachedPayload = {
    clients: {
      [CLIENT_A_NAME]: {
        events: [
          {
            id: "cached_ev_1",
            clientName: CLIENT_A_NAME,
            source: "PMA",
            category: "INVOICES",
            action: "Flag Resolved",
            timestamp: new Date(oldTs).toISOString(),
            timestampMs: oldTs,
            relativeTime: "STALE_TODAY_LABEL",
            userEmail: "cm@alphastudio.co.uk",
            summary: "Cached event",
            isRoutine: false,
          },
        ],
        totalEvents: 1,
      },
      SYSTEM: { events: [], totalEvents: 0 },
    },
    allEvents: [
      {
        id: "cached_ev_1",
        clientName: CLIENT_A_NAME,
        source: "PMA",
        category: "INVOICES",
        action: "Flag Resolved",
        timestamp: new Date(oldTs).toISOString(),
        timestampMs: oldTs,
        relativeTime: "STALE_TODAY_LABEL",
        userEmail: "cm@alphastudio.co.uk",
        summary: "Cached event",
        isRoutine: false,
      },
    ],
    cachedAt: new Date().toISOString(),
  };

  await redis.set("pulse:activity:v2:all:normal", JSON.stringify(cachedPayload), { EX: 300 });

  const { req, res } = createMockReqRes({
    body: { action: "get_activity", clientName: "ALL", forceRefresh: false, includeRoutine: false },
    sessionUser: adminUser,
  });
  await handleGetActivity(req, res, throwingSheets);
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.body.data.allEvents[0].relativeTime, "STALE_TODAY_LABEL");
  assert.notEqual(res.body.data.clients[CLIENT_A_NAME].events[0].relativeTime, "STALE_TODAY_LABEL");

  // Cached Redis payload must remain untouched
  const stillCached = JSON.parse(await redis.get("pulse:activity:v2:all:normal"));
  assert.equal(stillCached.allEvents[0].relativeTime, "STALE_TODAY_LABEL");

  // appendLiveActivityToCache routes System / AUTH events into clients.SYSTEM
  const liveAuthEvent = {
    id: "live_sys_auth_1",
    clientName: "System",
    source: "user",
    category: "AUTH",
    action: "LOGIN_SUCCESS",
    timestamp: new Date().toISOString(),
    timestampMs: Date.now(),
    relativeTime: "Today 09:00 am",
    userEmail: "Alpha CM",
    summary: "User signed in",
    isRoutine: false,
  };
  await appendLiveActivityToCache(liveAuthEvent, "System");
  const updatedCache = JSON.parse(await redis.get("pulse:activity:v2:all:normal"));
  assert.equal(updatedCache.clients.SYSTEM.events[0].id, "live_sys_auth_1");
  assert.equal(updatedCache.allEvents[0].id, "live_sys_auth_1");

  // UI & hook source assertions
  const viewSrc = fs.readFileSync(path.join(ROOT, "components/ActivityView.jsx"), "utf8");
  assert.equal(viewSrc.includes("Checking Google Sheets for updates"), false);
  assert.ok(viewSrc.includes("Loading activity..."));
  assert.ok(viewSrc.includes("showAllLoadingState"));

  const hookSrc = fs.readFileSync(path.join(ROOT, "hooks/useActivity.js"), "utf8");
  assert.ok(hookSrc.includes("function hasRenderableEvents("));
  assert.ok(hookSrc.includes("useState(() => !hasRenderableEvents(activityData, \"ALL\"))"));
});
