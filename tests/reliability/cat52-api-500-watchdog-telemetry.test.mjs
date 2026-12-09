import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import EventEmitter from "node:events";
import test from "node:test";
import assert from "node:assert/strict";

const {
  API_500_EVENTS_REDIS_KEY,
  API_500_ACK_REDIS_KEY,
  isApi500TelemetryEnabled,
  normalizeApiRoute_,
  extractSafeAction_,
  sanitizeApi500ErrorMessage_,
  shouldRecordApi500Response_,
  recordApi500Event,
  readApi500TelemetryState,
  clearApi500Telemetry,
  evaluateApi500Events_,
  installApi500TelemetryHook,
  _resetApi500FallbackForTest,
} = await import("../../services/apiErrorTelemetryService.js");

const {
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");

const appRoot = path.resolve(process.cwd());

function createMockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headersSent = false;
  res.sentPayloads = [];
  res.jsonPayloads = [];
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.send = (body) => {
    res.sentPayloads.push(body);
    res.headersSent = true;
    res.emit("finish");
    return res;
  };
  res.json = (body) => {
    res.jsonPayloads.push(body);
    return res.send(JSON.stringify(body));
  };
  return res;
}

test("Cat52.1: normalizeApiRoute_, extractSafeAction_, and sanitizeApi500ErrorMessage_ strip PII, IDs, tokens, and URL queries", () => {
  assert.equal(
    normalizeApiRoute_("/api/portal/clients/123e4567-e89b-12d3-a456-426614174000/dashboard?token=secret&foo=bar#hash"),
    "/api/portal/clients/:id/dashboard"
  );
  assert.equal(
    normalizeApiRoute_("/api/integrations/xero/1234567890abcdefghijklmnop/status?code=abc"),
    "/api/integrations/xero/:id/status"
  );
  assert.equal(normalizeApiRoute_(""), "/api/unknown");

  assert.equal(extractSafeAction_({ body: { action: "save_budget_item" } }), "save_budget_item");
  assert.equal(extractSafeAction_({ query: { action: "get_system_health" } }), "get_system_health");
  assert.equal(extractSafeAction_({ body: { action: "bad action <script>" } }), "");

  const fakeJwt = [
    Buffer.from('{"alg":"HS256"}').toString("base64url"),
    Buffer.from('{"sub":"test-user"}').toString("base64url"),
    "dummyTestSig000",
  ].join(".");
  const dirty =
    `Auth failed\n\tfor user alice@example.com with Bearer superSecretBearerToken123, token ws_abcDEF1234567890, jwt ${fakeJwt} at https://api.xero.com/cb?code=secret&state=xyz`;
  const cleaned = sanitizeApi500ErrorMessage_(dirty);
  assert.doesNotMatch(cleaned, /alice@example\.com/);
  assert.doesNotMatch(cleaned, /superSecretBearerToken123/);
  assert.doesNotMatch(cleaned, /ws_abcDEF1234567890/);
  assert.ok(!cleaned.includes(fakeJwt));
  assert.doesNotMatch(cleaned, /code=secret/);
  assert.match(cleaned, /\[redacted-email\]/);
  assert.match(cleaned, /Bearer \[redacted\]/);
  assert.match(cleaned, /\[redacted-token\]/);
  assert.match(cleaned, /\[redacted-jwt\]/);
  assert.match(cleaned, /https:\/\/api\.xero\.com\/cb\?\[redacted\]/);
});

test("Cat52.2: shouldRecordApi500Response_ excludes expected pause/verification statuses and honors production env gate", () => {
  assert.equal(shouldRecordApi500Response_(200, { success: true }), false);
  assert.equal(shouldRecordApi500Response_(403, { error: "Forbidden" }), false);
  assert.equal(shouldRecordApi500Response_(404, { error: "Not found" }), false);
  assert.equal(shouldRecordApi500Response_(500, { error: "Database failure" }), true);
  assert.equal(shouldRecordApi500Response_(503, { error: "Service unavailable" }), true);
  assert.equal(shouldRecordApi500Response_(504, "Gateway timeout"), true);
  assert.equal(shouldRecordApi500Response_(503, { pausedByGlobalControl: true, error: "Paused" }), false);
  assert.equal(shouldRecordApi500Response_(502, { verified: false, error: "Bad gateway" }), false);
  assert.equal(shouldRecordApi500Response_(502, { verified: true, error: "Proxy failure" }), true);

  const prevVercelEnv = process.env.VERCEL_ENV;
  const prevOverride = process.env.PULSE_ENABLE_API_500_TELEMETRY;
  try {
    delete process.env.VERCEL_ENV;
    delete process.env.PULSE_ENABLE_API_500_TELEMETRY;
    assert.equal(isApi500TelemetryEnabled(), false);

    process.env.VERCEL_ENV = "preview";
    assert.equal(isApi500TelemetryEnabled(), false);

    process.env.VERCEL_ENV = "production";
    assert.equal(isApi500TelemetryEnabled(), true);

    process.env.PULSE_ENABLE_API_500_TELEMETRY = "false";
    assert.equal(isApi500TelemetryEnabled(), false);

    process.env.VERCEL_ENV = "development";
    process.env.PULSE_ENABLE_API_500_TELEMETRY = "true";
    assert.equal(isApi500TelemetryEnabled(), true);
  } finally {
    if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevVercelEnv;
    if (prevOverride === undefined) delete process.env.PULSE_ENABLE_API_500_TELEMETRY;
    else process.env.PULSE_ENABLE_API_500_TELEMETRY = prevOverride;
  }
});

test("Cat52.3: installApi500TelemetryHook captures json, send, and finish 5xx responses without double-recording or skipping filters", async () => {
  resetOfflineHarness();
  _resetApi500FallbackForTest();

  const prevOverride = process.env.PULSE_ENABLE_API_500_TELEMETRY;
  process.env.PULSE_ENABLE_API_500_TELEMETRY = "true";

  try {
    // 1. res.status(500).json({ error }) -> invokes res.send + emit("finish") internally -> single event
    const req1 = {
      method: "POST",
      url: "/api/pma/budget?debug=1",
      body: { action: "save_budget", secret: "ignored" },
      _liveSessionUser: { role: "Admin", email: "admin@example.com" },
    };
    const res1 = createMockRes();
    installApi500TelemetryHook(req1, res1, req1._liveSessionUser);
    // Calling hook again must remain idempotent
    installApi500TelemetryHook(req1, res1, { role: "ClientManager" });
    res1.status(500).json({ error: "Budget write failed for admin@example.com" });

    // 2. res.status(502).send(...) directly
    const req2 = { method: "GET", url: "/api/portal/summary" };
    const res2 = createMockRes();
    installApi500TelemetryHook(req2, res2);
    res2.status(502).send("Upstream timeout");

    // 3. Unhandled 500 ended via raw emit('finish') without res.json/res.send
    const req3 = { method: "POST", url: "/api/cron", isCronAuthorized: true };
    const res3 = createMockRes();
    installApi500TelemetryHook(req3, res3);
    res3.statusCode = 500;
    res3.emit("finish");

    // 4. Global pause 503 via res.json -> must NOT be recorded even on downstream send/finish
    const req4 = { method: "POST", url: "/api/portal/sync-crm" };
    const res4 = createMockRes();
    installApi500TelemetryHook(req4, res4);
    res4.status(503).json({ success: false, pausedByGlobalControl: true, error: "Paused" });

    // Allow microtasks from recordApi500Event to finish
    await new Promise((r) => setTimeout(r, 25));

    const { events } = await readApi500TelemetryState();
    assert.equal(events.length, 3);
    assert.equal(events[0].route, "/api/cron");
    assert.equal(events[0].role, "System/Cron");
    assert.match(events[0].error, /Unhandled server error \(HTTP 500\)/);

    assert.equal(events[1].route, "/api/portal/summary");
    assert.equal(events[1].status, 502);
    assert.equal(events[1].role, "Anonymous");

    assert.equal(events[2].route, "/api/pma/budget");
    assert.equal(events[2].action, "save_budget");
    assert.equal(events[2].role, "ClientManager");
    assert.doesNotMatch(events[2].error, /admin@example\.com/);
    assert.match(events[2].error, /\[redacted-email\]/);
  } finally {
    if (prevOverride === undefined) delete process.env.PULSE_ENABLE_API_500_TELEMETRY;
    else process.env.PULSE_ENABLE_API_500_TELEMETRY = prevOverride;
  }
});

test("Cat52.4: Watchdog Check #18 (api_500_errors) escalates warning -> critical, ignores stale events, and supports clear + subsequent alert", async () => {
  const now = Date.parse("2026-12-09T09:00:00.000Z");

  // 1 occurrence within 2h -> warning, immediateEmail=false
  const single = evaluateApi500Events_({
    now,
    events: [
      {
        at: "2026-12-09T08:45:00.000Z",
        status: 500,
        method: "POST",
        route: "/api/triage",
        action: "save_rule",
        error: "Boom",
      },
      // Older than 2h -> ignored
      {
        at: "2026-12-09T06:30:00.000Z",
        status: 500,
        method: "GET",
        route: "/api/old",
        error: "Stale",
      },
    ],
  });
  assert.ok(single);
  assert.equal(single.id, "api_500_errors");
  assert.equal(single.severity, "warning");
  assert.equal(single.immediateEmail, false);
  assert.equal(single.needsEmail, true);
  assert.equal(single.totalCount, 1);

  // >= 3 occurrences -> critical, immediateEmail=true
  const burst = evaluateApi500Events_({
    now,
    events: [
      { at: "2026-12-09T08:40:00.000Z", status: 500, method: "POST", route: "/api/triage", action: "save_rule", error: "E1" },
      { at: "2026-12-09T08:45:00.000Z", status: 500, method: "POST", route: "/api/triage", action: "save_rule", error: "E2" },
      { at: "2026-12-09T08:50:00.000Z", status: 500, method: "POST", route: "/api/triage", action: "save_rule", error: "E3" },
    ],
  });
  assert.equal(burst.severity, "critical");
  assert.equal(burst.immediateEmail, true);

  // >= 2 distinct endpoints -> critical, immediateEmail=true
  const multiEndpoint = evaluateApi500Events_({
    now,
    events: [
      { at: "2026-12-09T08:45:00.000Z", status: 500, method: "POST", route: "/api/a", error: "EA" },
      { at: "2026-12-09T08:50:00.000Z", status: 500, method: "POST", route: "/api/b", error: "EB" },
    ],
  });
  assert.equal(multiEndpoint.severity, "critical");
  assert.equal(multiEndpoint.immediateEmail, true);

  // End-to-end with getSystemHealthSummary + clearApi500Telemetry
  resetOfflineHarness({
    supabaseSeed: {
      system_config: [
        { key: "system_integrity_telemetry", value: { checkedAt: new Date().toISOString() } },
      ],
    },
  });
  _resetApi500FallbackForTest();
  invalidateSystemHealthCache();

  const recorded = await recordApi500Event(
    {
      at: new Date(Date.now() - 60000).toISOString(),
      status: 500,
      method: "POST",
      route: "/api/pma/expenses",
      action: "update_expense",
      error: "Unhandled SQL error",
      role: "Admin",
    },
    { forceRecord: true }
  );
  assert.equal(recorded, true);

  const summaryWithErr = await getSystemHealthSummary({ bypassCache: true });
  const issue = summaryWithErr.issues.find((i) => i.id === "api_500_errors");
  assert.ok(issue, "Expected Watchdog Check #18 api_500_errors issue");
  assert.equal(issue.severity, "warning");
  assert.equal(summaryWithErr.api500Count, 1);

  const cleared = await clearApi500Telemetry({ now: Date.now() });
  assert.ok(cleared.clearedAt);
  invalidateSystemHealthCache();

  const summaryAfterClear = await getSystemHealthSummary({ bypassCache: true });
  assert.equal(summaryAfterClear.issues.some((i) => i.id === "api_500_errors"), false);
  assert.equal(summaryAfterClear.api500Count, 0);
  assert.ok(globalThis._redisClient.__store.get(API_500_ACK_REDIS_KEY));
  assert.equal(globalThis._redisClient.__lists.has(API_500_EVENTS_REDIS_KEY), false);

  // Subsequent error strictly after ack re-triggers banner
  await recordApi500Event(
    {
      at: new Date(Date.now() + 2000).toISOString(),
      status: 500,
      method: "POST",
      route: "/api/pma/expenses",
      error: "Fresh error",
    },
    { forceRecord: true }
  );
  invalidateSystemHealthCache();
  const summaryRetriggered = await getSystemHealthSummary({ bypassCache: true });
  assert.equal(summaryRetriggered.issues.some((i) => i.id === "api_500_errors"), true);
});

test("Cat52.5: Security, boundary, and hook ordering checks across triage.js, authService.js, and apiErrorTelemetryService.js", () => {
  const triageSrc = fs.readFileSync(path.join(appRoot, "pages", "api", "triage.js"), "utf8");
  const authSrc = fs.readFileSync(path.join(appRoot, "services", "authService.js"), "utf8");
  const telemetrySrc = fs.readFileSync(path.join(appRoot, "services", "apiErrorTelemetryService.js"), "utf8");

  assert.doesNotMatch(telemetrySrc, /sheetsClient|googleapis|authService|systemHealthWatchdog/);

  // clear_api_500_errors must be Admin-only, fast (no sheets), and NEVER in READ_ONLY_ACTIONS
  const readOnlyMatch = triageSrc.match(/const READ_ONLY_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(readOnlyMatch);
  assert.doesNotMatch(readOnlyMatch[1], /clear_api_500_errors/);

  const fastMatch = triageSrc.match(/const FAST_NO_SHEETS_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(fastMatch);
  assert.match(fastMatch[1], /"clear_api_500_errors"/);

  const adminMatch = triageSrc.match(/const ADMIN_ONLY_TRIAGE_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(adminMatch);
  assert.match(adminMatch[1], /"clear_api_500_errors"/);

  // authService installs telemetry hook before sheet ID boundary
  const hookIdx = authSrc.indexOf("installApi500TelemetryHook(req, activeRes, refreshed)");
  const boundaryIdx = authSrc.indexOf("installSheetIdBoundary(req, activeRes, refreshed)");
  assert.ok(hookIdx > 0 && boundaryIdx > hookIdx);
});
