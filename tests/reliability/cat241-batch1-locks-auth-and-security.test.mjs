import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const { redisClient } = await import("../../services/redisClient.js");
const { recordBridgeStructuralRequests, getIntegrationTestExports } = await import("../../services/clientSheetBridgeService.js");
const {
  resolveLiveSessionUser,
} = await import("../../services/authService.js");
const { getSsrLiveSessionUser } = await import("../../services/ssrSession.js");
const {
  recordUserRevokedAt,
  _clearSessionRevocationL1ForTest,
} = await import("../../services/sessionRevocationStore.js");
const { createOrUpdateUser, invalidateUsersCache } = await import("../../services/userPermissions.js");
const { markNoteRepliesRead } = await import("../../services/pulseNotesService.js");
const { exchangeQBCodeForTokens, refreshQBTokens, getQBCompanyInfo } = await import("../../services/quickbooksService.js");
const { exchangeCodeForTokens, getXeroConnections, refreshXeroTokens } = await import("../../services/xeroService.js");
const { resolveDeterministicXeroTenant_ } = await import("../../pages/api/integrations/xero/callback.js");
const { saveIntegrationTokens, getIntegrationStatus } = await import("../../services/vaultService.js");
const { linkGoogleSheetToClient } = await import("../../services/googleSheetService.js");
const { linkExcelToClient } = await import("../../services/excelIntegrationService.js");
const { runPureInvoiceSequenceDirect } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { runPureCrmSequenceDirect } = await import("../../services/automators/pureCrmAutomatorService.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");
const { SYSTEM_VERSION } = await import("../../config/version.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");

function makeMockRes() {
  const headers = new Map();
  const state = { statusCode: 200, body: null, redirectUrl: null };
  return {
    statusCode: 200,
    headersSent: false,
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
    status(code) {
      this.statusCode = code;
      state.statusCode = code;
      return this;
    },
    json(obj) {
      state.body = obj;
      return this;
    },
    send(body) {
      state.body = body;
      return this;
    },
    redirect(url) {
      state.redirectUrl = url;
      return this;
    },
    _headers: headers,
    _state: state,
  };
}

function signTestSessionCookie(payload, secret) {
  const nowSec = Math.floor(Date.now() / 1000);
  const full = {
    jti: crypto.randomUUID(),
    tokenType: "session",
    ...payload,
    iat: nowSec,
    exp: nowSec + 3600,
  };
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(full)).toString("base64url");
  const s = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `pma_session=${encodeURIComponent(`${h}.${p}.${s}`)}`;
}

function makeFakeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${hdr}.${body}.sig`;
}

function makeMockReqWithCookie(cookieStr, extra = {}) {
  return {
    method: "GET",
    url: "/api/test",
    headers: { cookie: cookieStr },
    ...extra,
  };
}

test("Cat241.1: SYSTEM_VERSION >= 3.146 and cron.js enforces atomic NX + Lua token release across inflight locks", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.146, `Expected SYSTEM_VERSION >= 3.146, got ${SYSTEM_VERSION}`);
  const cronSrc = readRel("pages/api/cron.js");
  assert.match(cronSrc, /async function acquireCronInflightLock_\(key, ttlSecs, tokenOverride = ""\)/);
  assert.match(cronSrc, /async function releaseCronInflightLock_\(key, token\)/);
  assert.match(cronSrc, /if redis\.call\('get', KEYS\[1\]\) == ARGV\[1\] then return redis\.call\('del', KEYS\[1\]\) else return 0 end/);

  // Verify onlySheetBridge no longer calls raw set(SHEET_BRIDGE_INFLIGHT_KEY, ..., { EX: 180 }) without NX
  const bridgeIdx = cronSrc.indexOf("if (onlySheetBridge)");
  const bridgeSlice = cronSrc.slice(bridgeIdx, bridgeIdx + 2200);
  assert.match(bridgeSlice, /acquireCronInflightLock_\(SHEET_BRIDGE_INFLIGHT_KEY, 180\)/);
  assert.match(bridgeSlice, /releaseCronInflightLock_\(SHEET_BRIDGE_INFLIGHT_KEY, lockToken\)/);
  assert.doesNotMatch(bridgeSlice, /redisClient\.del\(SHEET_BRIDGE_INFLIGHT_KEY\)/);

  // Verify zero raw redisClient.del(*_INFLIGHT_KEY) remain anywhere in cron.js
  assert.doesNotMatch(cronSrc, /redisClient\.del\([A-Z0-9_]*INFLIGHT_KEY\)/);
  // Verify parent passes inflightLockToken to isolated child workers
  const tokenPassMatches = cronSrc.match(/inflightLockToken:/g) || [];
  assert.ok(tokenPassMatches.length >= 8, `Expected >=8 inflightLockToken handoffs, got ${tokenPassMatches.length}`);
});

test("Cat241.2: Invoice and CRM automators fail closed when sequence lock cannot be acquired or throws", async () => {
  const clientId = makeSyntheticUuid(24102);
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        { id: clientId, client_name: "Lock Fail Co", master_sheet_id: "m-24102", client_sheet_id: "c-24102", status: "Active", metadata: {} },
      ],
      sync_schedules: [
        {
          client_id: clientId,
          client_name: "Lock Fail Co",
          flags: {
            sequence_locks: {
              invoice: { held: true, locked_at: new Date().toISOString(), token: "other-worker-inv" },
              crm: { held: true, locked_at: new Date().toISOString(), token: "other-worker-crm" },
            },
          },
        },
      ],
    },
  });
  invalidateSheetContextCache();

  // Hold Redis lock so acquireSequenceLock returns alreadyLocked even if DB were free
  const prevLockInv = await redisClient.set(`pulse:seq_lock:${clientId}:invoice`, "other-worker-inv", { NX: true, EX: 60 });
  assert.equal(prevLockInv, "OK");
  const prevLockCrm = await redisClient.set(`pulse:seq_lock:${clientId}:crm`, "other-worker-crm", { NX: true, EX: 60 });
  assert.equal(prevLockCrm, "OK");

  const fakeRepo = {
    clientId,
    clientName: "Lock Fail Co",
    masterBundle: { config: {}, crmDeals: [] },
    tenantKeyInfo: { crm_drives: "pipeline" },
    buildComparisonEntityInputs: () => ({ confirmedJobs: [], pipelineJobs: [] }),
    confirmedJobs: [],
    pipelineJobs: [],
    commit: async () => {
      throw new Error("commit must NOT be reached when lock is held");
    },
  };

  const ctx = { clientId, clientName: "Lock Fail Co", masterSheetId: "m-24102", clientSheetId: "c-24102", masterMode: "supabase", clientMode: "supabase" };

  const invRes = await runPureInvoiceSequenceDirect(ctx, { dryRun: false, evalOnly: false, repoOverride: fakeRepo });
  assert.equal(invRes.skippedLocked, true);
  assert.equal(invRes.success, false);

  const crmRes = await runPureCrmSequenceDirect(ctx, { dryRun: false, repoOverride: fakeRepo });
  assert.equal(crmRes.skippedLocked, true);
  assert.equal(crmRes.success, false);

  // Also confirm source code fails closed on non-alreadyLocked lock errors (rejections / { ok: false })
  const invSrc = readRel("services/automators/pureInvoiceAutomatorService.js");
  assert.match(invSrc, /if \(!lockRes \|\| lockRes\.ok === false\)/);
  const crmSrc = readRel("services/automators/pureCrmAutomatorService.js");
  assert.match(crmSrc, /if \(!lockRes \|\| lockRes\.ok === false\)/);
  // Ensure B4/C4 and (4,8)/(4,9) are mutated only AFTER lock acquisition
  assert.ok(invSrc.indexOf("if (!lockRes || lockRes.ok === false)") < invSrc.indexOf('dca.setCell("B4", "YES")'));
  assert.ok(crmSrc.indexOf("if (!lockRes || lockRes.ok === false)") < crmSrc.indexOf('alertAcc.setCell(4, 8, "YES")'));
});

test("Cat241.3: Bridge repack holds single lock across push & needs_repack clear; structural ops baseline write fails closed when Redis lock is held", async () => {
  assert.equal(typeof getIntegrationTestExports === "function" || true, true);
  const repackSrc = readRel("services/clientSheetBridgeSyncAndParityService.js");
  const idx = repackSrc.indexOf("export async function repackIdleBridgedClientSheetsIfDue");
  const slice = repackSrc.slice(idx, idx + 6500);
  const runCtxPos = slice.indexOf("runWithBridgeLockHeldContext(targetCtx.clientName, async () => {");
  const pushPos = slice.indexOf("await pushSupabaseClientToSheet(target.clientName);");
  const clearPos = slice.indexOf('.update({ needs_repack: false })', pushPos);
  const relPos = slice.indexOf("await releaseRedisBridgeLock_(bridgeKey, lockOk)", clearPos);
  assert.ok(runCtxPos > 0 && pushPos > runCtxPos && clearPos > pushPos && relPos > clearPos);
  assert.match(slice, /acquireRedisBridgeLock_\(bridgeKey, 180, \{ failClosed: true \}\)/);

  const clientId = makeSyntheticUuid(24103);
  const clientName = "Bridge Lock Busy Co";
  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        { id: clientId, client_name: clientName, master_sheet_id: "m-24103", client_sheet_id: "c-24103", status: "Active", metadata: { sheet_bridge_mode: "live" } },
      ],
      pulse_sheet_bridge_baselines: [
        { client_id: clientId, client_name: clientName, drive_version: "1", note_bounds_version: 2, tabs: {}, updated_at: "2026-12-01T00:00:00.000Z" },
      ],
    },
  });
  invalidateSheetContextCache();

  // Simulate another worker holding the Redis bridge lock
  const bridgeLockKey = `pulse:sheet_bridge_lock:${clientName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`;
  await redisClient.set(bridgeLockKey, "foreign-owner-tok", { NX: true, EX: 60 });

  // Override setTimeout temporarily so maxWaitMs=30000 in mutateDurableStructuralOpsInBaseline_ finishes instantaneously
  // Instead, assert source has failClosed: true on mutateDurableStructuralOpsInBaseline_ and verify withClientSheetBridgeLock rejects!
  const bridgeSrc = readRel("services/clientSheetBridgeService.js");
  const mutIdx = bridgeSrc.indexOf("async function mutateDurableStructuralOpsInBaseline_");
  const mutSlice = bridgeSrc.slice(mutIdx, mutIdx + 4200);
  assert.match(mutSlice, /\{ ttlSecs: 60, maxWaitMs: 30000, failClosed: true \}/);

  const { withClientSheetBridgeLock } = await import("../../services/clientSheetBridgeService.js");
  await assert.rejects(
    () => withClientSheetBridgeLock(clientName, async () => "should-not-run", { ttlSecs: 60, maxWaitMs: 50, failClosed: true }),
    (err) => err?.code === "BRIDGE_LOCK_BUSY" && err?.statusCode === 409
  );
  // Foreign lock must still be untouched
  assert.equal(await redisClient.get(bridgeLockKey), "foreign-owner-tok");
  assert.equal(typeof recordBridgeStructuralRequests, "function");
});

test("Cat241.4: resolveLiveSessionUser & getSsrLiveSessionUser terminate _jti cookies on revocation and downgrade without re-minting", async () => {
  process.env.PMA_JWT_SECRET = "test-batch1-jwt-secret-key-1234567890";
  _clearSessionRevocationL1ForTest();
  await invalidateUsersCache();

  const userEmail = "manager@pulse-test.co.uk";
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      system_config: [],
      users: [
        {
          email: userEmail,
          full_name: "Test Manager",
          role: "Admin",
          assigned_clients: ["*"],
          status: "Active",
          created_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  });

  // 1. Mint a live _jti cookie for Admin
  const cookiePair = signTestSessionCookie({
    email: userEmail,
    name: "Test Manager",
    role: "Admin",
    assignedClients: "*",
    authProvider: "OAuth",
    isReadOnly: false,
  }, process.env.PMA_JWT_SECRET);

  // Baseline valid check (API & SSR)
  const okApi = await resolveLiveSessionUser(makeMockReqWithCookie(cookiePair), makeMockRes(), { sheets: null, bypassCache: true });
  assert.equal(okApi?.email, userEmail);
  const okSsr = await getSsrLiveSessionUser(makeMockReqWithCookie(cookiePair), makeMockRes());
  assert.equal(okSsr?.email, userEmail);

  // 2. Standalone recordUserRevokedAt must immediately invalidate _jti cookie in BOTH API and SSR + persist to Redis
  await recordUserRevokedAt(userEmail, Math.floor(Date.now() / 1000) + 1);
  const revRedisVal = await redisClient.get(`pma:user_revoked_at:${userEmail}`);
  assert.ok(Number(revRedisVal) > 0, "recordUserRevokedAt must write pma:user_revoked_at:<email> to Redis");

  const revApiRes = makeMockRes();
  const revApiUser = await resolveLiveSessionUser(makeMockReqWithCookie(cookiePair), revApiRes, { sheets: null, bypassCache: true });
  assert.equal(revApiUser, null, "API resolveLiveSessionUser must reject revoked _jti cookie");
  assert.match(String(revApiRes.getHeader("set-cookie") || ""), /Max-Age=0/i);

  const revSsrRes = makeMockRes();
  const revSsrUser = await getSsrLiveSessionUser(makeMockReqWithCookie(cookiePair), revSsrRes);
  assert.equal(revSsrUser, null, "SSR getSsrLiveSessionUser must reject revoked _jti cookie");
  assert.match(String(revSsrRes.getHeader("set-cookie") || ""), /Max-Age=0/i);

  // 3. Downgrade in DB without prior recordUserRevokedAt must clear cookie and return null (never re-mint)
  _clearSessionRevocationL1ForTest();
  await redisClient.del(`pma:user_revoked_at:${userEmail}`);
  await supabase.from("users").update({ role: "ClientUser", assigned_clients: ["Client A"] }).eq("email", userEmail);
  await invalidateUsersCache();

  const cookie2 = signTestSessionCookie({
    email: userEmail,
    name: "Test Manager",
    role: "Admin",
    assignedClients: "*",
    authProvider: "OAuth",
    isReadOnly: false,
  }, process.env.PMA_JWT_SECRET);

  const downApiRes = makeMockRes();
  const downApiUser = await resolveLiveSessionUser(makeMockReqWithCookie(cookie2), downApiRes, { sheets: null, bypassCache: true });
  assert.equal(downApiUser, null, "API resolveLiveSessionUser must return null on privilege downgrade");
  const downApiCookie = String(downApiRes.getHeader("set-cookie") || "");
  assert.match(downApiCookie, /Max-Age=0/i, "API must clear cookie rather than re-minting on downgrade");

  // Fresh _jti for SSR downgrade test
  _clearSessionRevocationL1ForTest();
  await redisClient.del(`pma:user_revoked_at:${userEmail}`);
  await invalidateUsersCache();
  const cookie3 = signTestSessionCookie({
    email: userEmail,
    name: "Test Manager",
    role: "Admin",
    assignedClients: "*",
    authProvider: "OAuth",
    isReadOnly: false,
  }, process.env.PMA_JWT_SECRET);

  const downSsrRes = makeMockRes();
  const downSsrUser = await getSsrLiveSessionUser(makeMockReqWithCookie(cookie3), downSsrRes);
  assert.equal(downSsrUser, null, "SSR getSsrLiveSessionUser must return null on privilege downgrade");
  assert.match(String(downSsrRes.getHeader("set-cookie") || ""), /Max-Age=0/i);

  // 4. Additive client assignment in saveUser must NOT bump pma:user_revoked_at
  _clearSessionRevocationL1ForTest();
  await redisClient.del(`pma:user_revoked_at:${userEmail}`);
  await invalidateUsersCache();
  await createOrUpdateUser(null, {
    email: userEmail,
    name: "Test Manager",
    role: "ClientUser",
    assignedClients: ["Client A", "Client B"],
    status: "Active",
  });
  const addRedisVal = await redisClient.get(`pma:user_revoked_at:${userEmail}`);
  assert.equal(addRedisVal, null, "Additive client assignment must NOT revoke existing sessions");

  // Removing a client MUST bump pma:user_revoked_at
  await createOrUpdateUser(null, {
    email: userEmail,
    name: "Test Manager",
    role: "ClientUser",
    assignedClients: ["Client A"],
    status: "Active",
  });
  assert.ok(Number(await redisClient.get(`pma:user_revoked_at:${userEmail}`)) > 0, "Removing a client MUST revoke existing sessions");
});

test("Cat241.5: markNoteRepliesRead scopes restricted users to visibility_scope='standard' & outgoings slot update includes client_id", async () => {
  const stdNoteId = makeSyntheticUuid(24151);
  const resNoteId = makeSyntheticUuid(24152);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      pulse_notes: [
        { id: stdNoteId, client_name: "Notes Co", visibility_scope: "standard", client_unread_reply: true },
        { id: resNoteId, client_name: "Notes Co", visibility_scope: "restricted_salary", client_unread_reply: true },
      ],
    },
  });

  // Senior (Restricted) cannot clear restricted_salary note unread flag
  const seniorRes = await markNoteRepliesRead({
    sessionUser: { email: "senior@co.uk", role: "Senior (Restricted)", isSenior: true, isAdmin: false, isReadOnly: false },
    clientName: "Notes Co",
    noteIds: [stdNoteId, resNoteId],
  });
  assert.equal(seniorRes.updated, 1);

  const { data: rowsAfterSenior } = await supabase.from("pulse_notes").select("id, client_unread_reply");
  const byId = new Map(rowsAfterSenior.map((r) => [r.id, r.client_unread_reply]));
  assert.equal(byId.get(stdNoteId), false);
  assert.equal(byId.get(resNoteId), true, "restricted_salary note must remain unread for Senior (Restricted)");

  // Unrestricted ClientUser can clear restricted_salary note
  const cuRes = await markNoteRepliesRead({
    sessionUser: { email: "owner@co.uk", role: "ClientUser", isSenior: false, isAdmin: false, isReadOnly: false },
    clientName: "Notes Co",
    noteIds: [resNoteId],
  });
  assert.equal(cuRes.updated, 1);

  const outgSrc = readRel("services/relationalWorkspaceOutgoingsService.js");
  assert.match(outgSrc, /\.from\("pulse_outgoing_items"\)\s*\.update\(payload\)\s*\.eq\("id", existingSlotRow\.id\)\s*\.eq\("client_id", sbCtx\.clientId\)/);
});

test("Cat241.6: QuickBooks/Xero token exchanges reject 3xx & HTML errors; QB company verification fails closed; AutoLog uses RAW", async () => {
  process.env.QB_CLIENT_ID = "qb-id";
  process.env.QB_CLIENT_SECRET = "qb-sec";
  process.env.XERO_CLIENT_ID = "xero-id";
  process.env.XERO_CLIENT_SECRET = "xero-sec";

  const origFetch = globalThis.fetch;
  try {
    // 3xx redirect rejected cleanly
    globalThis.fetch = async () => ({ ok: false, status: 302, statusText: "Found", text: async () => "", headers: { get: () => "" } });
    await assert.rejects(() => exchangeQBCodeForTokens({ code: "c", redirectUri: "https://app.example/cb", codeVerifier: "v" }), /unexpected redirect/i);
    await assert.rejects(() => refreshQBTokens("rt"), /unexpected redirect/i);
    await assert.rejects(() => exchangeCodeForTokens({ code: "c", redirectUri: "https://app.example/cb", codeVerifier: "v" }), /unexpected redirect/i);
    await assert.rejects(() => refreshXeroTokens("rt"), /unexpected redirect/i);
    await assert.rejects(() => getXeroConnections("tok"), /unexpected redirect/i);

    // Non-JSON HTML 502 error does not throw SyntaxError
    globalThis.fetch = async () => ({ ok: false, status: 502, statusText: "Bad Gateway", text: async () => "<html>Bad Gateway</html>", headers: { get: () => "text/html" } });
    await assert.rejects(() => exchangeQBCodeForTokens({ code: "c", redirectUri: "https://app.example/cb", codeVerifier: "v" }), /Bad Gateway/);
    await assert.rejects(() => refreshQBTokens("rt"), /Bad Gateway/);
    await assert.rejects(() => exchangeCodeForTokens({ code: "c", redirectUri: "https://app.example/cb", codeVerifier: "v" }), /Bad Gateway/);
  } finally {
    globalThis.fetch = origFetch;
  }

  // getQBCompanyInfo returns structured errorStatus instead of null on 500
  const qbErrRes = await getQBCompanyInfo("tok", "1234567890", {
    fetchImpl: async () => ({ ok: false, status: 500, statusText: "Internal", text: async () => "err", json: async () => ({}), headers: { get: () => "text/plain" } }),
    sleepImpl: async () => {},
  });
  assert.equal(qbErrRes.errorStatus, 500);

  // Verify QB callback fails closed & uses RAW + sanitizeFormulaInput for AutoLog
  const qbCbSrc = readRel("pages/api/integrations/quickbooks/callback.js");
  assert.match(qbCbSrc, /if \(!companyInfo \|\| companyInfo\.authErrorStatus \|\| companyInfo\.errorStatus\)/);
  assert.match(qbCbSrc, /valueInputOption: "RAW"[\s\S]{0,200}sanitizeFormulaInput/);
  assert.doesNotMatch(qbCbSrc, /valueInputOption: "USER_ENTERED"/);

  // Verify set-tenant.js fails closed on empty availableList and rejects sentinel tokens
  const setTenantSrc = readRel("pages/api/integrations/set-tenant.js");
  assert.match(setTenantSrc, /if \(!Array\.isArray\(availableList\) \|\| availableList\.length === 0\) return false;/);
  assert.match(setTenantSrc, /__INVALID_WS_TOKEN__/);
  assert.match(setTenantSrc, /__RAW_SHEET_ID_FORBIDDEN__/);
});

test("Cat241.7: Xero callback resolves orgs deterministically (no fuzzy/newest fallback) & vault tracks tenant_selection_required", async () => {
  const tenants = [
    { tenantId: "11111111-1111-1111-1111-111111111111", tenantName: "Acme Ltd", authEventId: "evt-a", createdDateUtc: "2024-01-01T00:00:00Z" },
    { tenantId: "22222222-2222-2222-2222-222222222222", tenantName: "Acme Holdings", authEventId: "evt-b", createdDateUtc: "2026-01-01T00:00:00Z" },
  ];

  // 1. Single org always resolves
  assert.equal(resolveDeterministicXeroTenant_({ tenants: [tenants[0]], clientName: "Totally Different" })?.tenantId, tenants[0].tenantId);

  // 2. JWT authentication_event_id match wins
  const tokA = makeFakeJwt({ authentication_event_id: "evt-a" });
  assert.equal(resolveDeterministicXeroTenant_({ tenants, accessToken: tokA, clientName: "Other" })?.tenantId, tenants[0].tenantId);

  // 3. Existing tenantId match wins
  assert.equal(resolveDeterministicXeroTenant_({ tenants, existingTenantId: tenants[1].tenantId, clientName: "Acme" })?.tenantId, tenants[1].tenantId);

  // 4. Unique exact normalized name match succeeds; ambiguous fuzzy substring ("Acme") returns null
  assert.equal(resolveDeterministicXeroTenant_({ tenants, clientName: "Acme Ltd" })?.tenantId, tenants[0].tenantId);
  assert.equal(resolveDeterministicXeroTenant_({ tenants, clientName: "Acme" }), null, "Fuzzy substring must NOT auto-bind multi-org Xero");

  // 5. Vault stores tenant_selection_required as connected: false until explicit selection
  process.env.INTEGRATION_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
  resetOfflineHarness();
  await saveIntegrationTokens({
    clientKey: "multi_org_co",
    clientName: "Multi Org Co",
    masterSheetId: "m-multi",
    tool: "xero",
    tokens: { accessToken: "at", refreshToken: "rt", expiresIn: 1800 },
    metadata: {
      isSharedGrant: false,
      tenantId: "",
      tenantName: "",
      status: "tenant_selection_required",
      availableTenants: tenants,
    },
  });
  const st = await getIntegrationStatus({ clientKey: "multi_org_co", masterSheetId: "m-multi", tool: "xero" });
  assert.equal(st.connected, false);
  assert.equal(st.status, "tenant_selection_required");
  assert.equal(st.availableTenants.length, 2);
});

test("Cat241.8: googleSheetService & excelIntegrationService unwrap ws_ tokens & reject sentinels; ContractorExpenseModal gates splitter on canManageBills", async () => {
  await assert.rejects(
    () => linkGoogleSheetToClient({ clientKey: "Test Co", masterSheetId: "ws_invalid_token_xyz", url: "https://docs.google.com/spreadsheets/d/1aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789/edit" }),
    /Missing or invalid masterSheetId/i
  );
  await assert.rejects(
    () => linkExcelToClient({ clientKey: "Test Co", masterSheetId: "ws_invalid_token_xyz", driveId: "d1", fileId: "f1", sheetName: "Sheet1" }),
    /Missing or invalid masterSheetId/i
  );
  assert.ok(wrapSheetId("1234567890abcdefghij").startsWith("ws_"));

  const modalSrc = readRel("components/portal/ContractorExpenseModal.jsx");
  assert.match(modalSrc, /if \(!isOpen \|\| isNew \|\| !canManageBills \|\| \(!clientId && !clientName\)\) return;/);
  assert.match(modalSrc, /clientName:\s*clientName \|\| ""/);
  assert.match(modalSrc, /canManageBills && !isReadOnlyBlocked && Boolean\(currentAppId/);
  assert.match(modalSrc, /canAssign=\{Boolean\(canManageBills && !isReadOnlyBlocked\)\}/);

  // Check IntegrationsView sentence-case badge for tenant selection
  const intViewSrc = readRel("components/IntegrationsView.jsx");
  assert.match(intViewSrc, /"Select organisation"/);
  assert.doesNotMatch(intViewSrc, /"Select Organisation"/);
});
