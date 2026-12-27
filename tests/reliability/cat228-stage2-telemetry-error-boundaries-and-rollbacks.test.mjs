import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { installSheetIdBoundary } from "../../services/sheetTokenService.js";
import {
  installApi500TelemetryHook,
  recordApi500Event,
  readApi500TelemetryState,
  clearApi500Telemetry,
  _resetApi500FallbackForTest,
  normalizeUiRoute_,
  sanitizeUiStackTop_,
  evaluateUiCrashEvents_,
  recordUiCrashEvent,
  readUiCrashTelemetryState,
  clearUiCrashTelemetry,
  _resetUiCrashFallbackForTest,
  trackBackgroundPromise,
} from "../../services/apiErrorTelemetryService.js";
import { redisClient } from "../../services/redisClient.js";
import {
  toast,
  getToastSnapshot,
  MAX_TOTAL_TOASTS,
  TOAST_TYPES,
  _resetToastManagerForTests,
} from "../../utils/toastManager.js";

const ROOT = process.cwd();

function makeMockReqRes({ url = "/api/pma/budget", method = "POST" } = {}) {
  const listeners = new Map();
  const req = {
    url,
    method,
    headers: { host: "app.pulsedashboard.co.uk" },
    body: {},
    query: {},
  };
  let capturedBody = null;
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader() {},
    getHeader() {},
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      capturedBody = payload;
      res.headersSent = true;
      const fns = listeners.get("finish") || [];
      for (const fn of fns) fn();
      return res;
    },
    send(payload) {
      capturedBody = payload;
      res.headersSent = true;
      const fns = listeners.get("finish") || [];
      for (const fn of fns) fn();
      return res;
    },
    once(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    getBody: () => capturedBody,
  };
  return { req, res };
}

test("cat228: SYSTEM_VERSION >= 3.123 and non-admin 5xx error stays masked while telemetry captures raw error", async () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.123, `Expected SYSTEM_VERSION >= 3.123, got ${SYSTEM_VERSION}`);

  const prevEnv = process.env.PULSE_ENABLE_API_500_TELEMETRY;
  process.env.PULSE_ENABLE_API_500_TELEMETRY = "true";
  resetOfflineHarness({ redisOpen: true });
  _resetApi500FallbackForTest();
  await clearApi500Telemetry();

  try {
    const nonAdmin = { email: "cm@example.com", role: "ClientManager", isAdmin: false, isReadOnly: false };
    const { req, res } = makeMockReqRes({ url: "/api/pma/budget?secret=abc", method: "POST" });
    installApi500TelemetryHook(req, res, nonAdmin);
    installSheetIdBoundary(req, res, nonAdmin);

    res.status(500).json({ error: "Postgres deadlock on Master sheet KeyInfo!B2" });
    await new Promise((r) => setTimeout(r, 30));

    // Client payload MUST remain masked (Rule 13/15)
    assert.deepEqual(res.getBody(), { error: "An unexpected error occurred." });

    // Server telemetry MUST record the underlying unmasked message (sanitized for secrets)
    const state = await readApi500TelemetryState();
    assert.ok(state.events.length >= 1, "Expected at least 1 recorded API 500 event");
    assert.match(state.events[0].error, /Postgres deadlock on Master sheet KeyInfo!B2/);
    assert.equal(state.events[0].route, "/api/pma/budget");
    assert.equal(state.events[0].role, "ClientManager");
  } finally {
    if (prevEnv === undefined) delete process.env.PULSE_ENABLE_API_500_TELEMETRY;
    else process.env.PULSE_ENABLE_API_500_TELEMETRY = prevEnv;
  }
});

test("cat228: L1 fallback events flush to Redis on reconnect and use multi() pipeline when available", async () => {
  const prevEnv = process.env.PULSE_ENABLE_API_500_TELEMETRY;
  process.env.PULSE_ENABLE_API_500_TELEMETRY = "true";
  resetOfflineHarness({ redisOpen: false });
  _resetApi500FallbackForTest();

  const origMulti = redisClient.multi;
  let multiCalls = 0;

  try {
    // Record while Redis is disconnected -> stored in L1 fallback buffer
    const ok1 = await recordApi500Event({
      status: 500,
      method: "GET",
      route: "/api/portal/cash",
      error: "Offline transient failure",
      role: "Admin",
    });
    assert.equal(ok1, true);

    // Reconnect Redis with a spy multi() pipeline
    redisClient.isOpen = true;
    redisClient.isReady = true;
    const txOps = [];
    redisClient.multi = () => {
      multiCalls += 1;
      return {
        lPush: (k, v) => {
          txOps.push({ op: "lPush", k, v });
          return this;
        },
        lTrim: (k, s, e) => {
          txOps.push({ op: "lTrim", k, s, e });
          return this;
        },
        expire: (k, ttl) => {
          txOps.push({ op: "expire", k, ttl });
          return this;
        },
        exec: async () => {
          for (const op of txOps) {
            if (op.op === "lPush") await redisClient.lPush(op.k, op.v);
            if (op.op === "lTrim") await redisClient.lTrim(op.k, op.s, op.e);
            if (op.op === "expire") await redisClient.expire(op.k, op.ttl);
          }
          return [];
        },
      };
    };

    const ok2 = await recordApi500Event({
      status: 502,
      method: "POST",
      route: "/api/pma/vat",
      error: "Reconnect flush trigger",
      role: "Admin",
    });
    assert.equal(ok2, true);
    assert.equal(multiCalls, 1, "Expected Redis write to use multi() pipeline");

    const state = await readApi500TelemetryState();
    const msgs = state.events.map((e) => e.error);
    assert.ok(msgs.some((m) => m.includes("Reconnect flush trigger")), "Missing live event");
    assert.ok(msgs.some((m) => m.includes("Offline transient failure")), "Expected buffered L1 event to flush on reconnect");
  } finally {
    if (origMulti === undefined) delete redisClient.multi;
    else redisClient.multi = origMulti;
    await clearApi500Telemetry();
    if (prevEnv === undefined) delete process.env.PULSE_ENABLE_API_500_TELEMETRY;
    else process.env.PULSE_ENABLE_API_500_TELEMETRY = prevEnv;
  }
});

test("cat228: normalizeUiRoute_, sanitizeUiStackTop_, and Anonymous Watchdog paging guard", async () => {
  assert.equal(
    normalizeUiRoute_("/pma?nav=setup&token=secret123&view=cashflow&client=Acme"),
    "/pma?nav=setup&view=cashflow"
  );
  assert.equal(
    normalizeUiRoute_("/pulse/550e8400-e29b-41d4-a716-446655440000?tab=invoices&evil=drop"),
    "/pulse/:id?tab=invoices"
  );

  const stack = sanitizeUiStackTop_(
    "TypeError: cannot read foo\n  at renderCard (https://app.pulsedashboard.co.uk/_next/static/chunks/app.js?v=123:42:9)\n  at list (webpack-internal:///./components/Budget.jsx:10:2)"
  );
  assert.ok(stack.includes("renderCard") && stack.includes("app.js"), `Unexpected stack: ${stack}`);
  assert.ok(!stack.includes("?v=123"), "Stack must strip query strings");

  // Explicit Anonymous events must NEVER escalate to critical/immediateEmail paging
  const nowMs = Date.now();
  const anonOnly = evaluateUiCrashEvents_({
    events: [
      { at: new Date(nowMs - 30_000).toISOString(), route: "/pma?nav=setup", error: "Bot spam 1", role: "Anonymous" },
      { at: new Date(nowMs - 20_000).toISOString(), route: "/pma?nav=setup", error: "Bot spam 2", role: "Anonymous" },
      { at: new Date(nowMs - 10_000).toISOString(), route: "/pma?nav=setup", error: "Bot spam 3", role: "Anonymous" },
    ],
    now: nowMs,
    ackedAtMs: 0,
  });
  assert.equal(anonOnly.severity, "warning");
  assert.equal(anonOnly.immediateEmail, false);

  resetOfflineHarness({ redisOpen: true });
  _resetUiCrashFallbackForTest();
  await clearUiCrashTelemetry();
  await recordUiCrashEvent(
    {
      route: "/pma?nav=budget&token=xyz",
      error: "Cannot read properties of undefined",
      stack: "TypeError\n  at BudgetCell (https://example.com/budget.js?s=1:12:3)",
      role: "Admin",
    },
    { forceRecord: true }
  );
  const uiState = await readUiCrashTelemetryState();
  assert.equal(uiState.events[0].route, "/pma?nav=budget");
  assert.ok(uiState.events[0].stack.includes("BudgetCell"));

  // trackBackgroundPromise captures unhandled rejection cleanly
  await trackBackgroundPromise(Promise.reject(new Error("BG test boom")), {
    route: "/api/test-bg",
    action: "bg_unit",
    forceRecord: true,
  });
  const apiState = await readApi500TelemetryState();
  assert.ok(apiState.events.some((e) => e.error.includes("BG test boom")));
});

test("cat228: toastManager preserves sticky error toasts when MAX_TOTAL_TOASTS overflows", () => {
  _resetToastManagerForTests();
  toast.error("Critical save failure");
  for (let i = 1; i <= MAX_TOTAL_TOASTS + 2; i++) {
    toast.info(`Info notice ${i}`);
  }
  const snap = getToastSnapshot();
  assert.ok(snap.toasts.length <= MAX_TOTAL_TOASTS);
  assert.ok(
    snap.toasts.some((t) => t.type === TOAST_TYPES.ERROR && t.message === "Critical save failure"),
    "Sticky error toast must not be evicted when non-error toasts can be dropped"
  );
  _resetToastManagerForTests();
});

test("cat228: API hooks, OAuth callbacks, client-error auth gate, useTriageEngine Rule 13, and outgoings lock guard", () => {
  const mustInstallHook = [
    "pages/api/pma/master-engine.js",
    "pages/api/integrations/token.js",
    "pages/api/integrations/import.js",
  ];
  for (const rel of mustInstallHook) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(src, /installApi500TelemetryHook\(req,\s*res\)/, `${rel} must install API 500 telemetry hook at top of handler`);
  }

  const callbacks = [
    "pages/api/auth/oauth/google/callback.js",
    "pages/api/auth/oauth/microsoft/callback.js",
    "pages/api/integrations/capsule/callback.js",
    "pages/api/integrations/clickup/callback.js",
    "pages/api/integrations/close/callback.js",
    "pages/api/integrations/excel/callback.js",
    "pages/api/integrations/google-sheet/callback.js",
    "pages/api/integrations/hubspot/callback.js",
    "pages/api/integrations/monday/callback.js",
    "pages/api/integrations/pipedrive/callback.js",
    "pages/api/integrations/quickbooks/callback.js",
    "pages/api/integrations/xero/callback.js",
  ];
  for (const rel of callbacks) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(src, /recordApi500Event\(/, `${rel} must record OAuth callback failures in API 500 telemetry`);
  }

  const clientErrSrc = fs.readFileSync(path.join(ROOT, "pages/api/client-error.js"), "utf8");
  assert.match(clientErrSrc, /ignored:\s*"unauthenticated"/, "client-error.js must reject anonymous Watchdog pollution");

  const appSrc = fs.readFileSync(path.join(ROOT, "pages/_app.jsx"), "utf8");
  assert.match(appSrc, /addEventListener\("error"/);
  assert.match(appSrc, /addEventListener\("unhandledrejection"/);

  const triageHookSrc = fs.readFileSync(path.join(ROOT, "hooks/useTriageEngine.js"), "utf8");
  assert.match(triageHookSrc, /formatTriageErr\(/);
  assert.doesNotMatch(triageHookSrc, /setError\(err\.message\)/);
  assert.doesNotMatch(triageHookSrc, /setAcceptError\(`Failed to select client: \$\{err\.message\}`\)/);

  const outgoingsSrc = fs.readFileSync(path.join(ROOT, "services/automators/pureOutgoingsAutomatorService.js"), "utf8");
  assert.match(outgoingsSrc, /alreadyLocked:\s*true/);
  assert.match(outgoingsSrc, /skippedLocked:\s*true/);
});
