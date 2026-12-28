import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { SYSTEM_VERSION } from "../../config/version.js";
import {
  issueMobileOAuthTicket,
  consumeMobileOAuthTicket,
  issueMobileBrowserBridgeTicket,
  consumeMobileBrowserBridgeTicket,
  isValidMobileIntegrationTarget,
  enrollMobileDeviceSession,
  refreshMobileDeviceSession,
  revokeMobileDeviceSession,
  _resetMobileAuthMemoryForTest,
} from "../../services/mobileAuthService.js";
import { isAppStoreReviewerAccount } from "../../services/authService.js";
import {
  addCapacitorListener,
  callCapacitorMethod,
  requestAndRegisterNativePush,
  startNativeSystemOAuth,
  syncNativeStatusBar,
  notifyNativeStatusBarMode,
} from "../../utils/capacitorBridge.js";
import appleAasaHandler from "../../pages/api/well-known/apple-app-site-association.js";
import assetLinksHandler from "../../pages/api/well-known/assetlinks.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(APP_ROOT, "..");

function readAppFile(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
}

function makeMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return this.headers[k.toLowerCase()];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test("Cat173.1: SYSTEM_VERSION bumped to >= 3.033", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(Number.parseFloat(SYSTEM_VERSION) >= 3.033, `Expected >= 3.033, got ${SYSTEM_VERSION}`);
});

test("Cat173.2: Migration 0064 defines mobile tables with default-deny RLS", () => {
  const sql = readAppFile("supabase/migrations/0064_mobile_devices_and_push.sql");
  for (const tbl of ["public.mobile_device_sessions", "public.mobile_push_devices"]) {
    assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `Missing table ${tbl}`);
    assert.ok(sql.includes(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY;`), `Missing RLS enable on ${tbl}`);
    assert.ok(sql.includes(`ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY;`), `Missing RLS force on ${tbl}`);
    assert.ok(sql.includes(`REVOKE ALL ON TABLE ${tbl} FROM PUBLIC, anon, authenticated;`), `Missing revoke on ${tbl}`);
  }
  assert.ok(sql.includes("NOTIFY pgrst, 'reload schema';"));
});

test("Cat173.3: PKCE OAuth handoff tickets are single-use and verifier-bound", async () => {
  _resetMobileAuthMemoryForTest();
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const wrongVerifier = crypto.randomBytes(32).toString("base64url");

  const ticket = await issueMobileOAuthTicket({
    email: "admin@pulsedashboard.co.uk",
    provider: "Google",
    mobileChallenge: challenge,
    returnTo: "/pma?nav=tasks",
  });

  // Wrong verifier consumes ticket and rejects
  const bad = await consumeMobileOAuthTicket({ ticket, mobileVerifier: wrongVerifier });
  assert.equal(bad.valid, false);

  // Replay fails because ticket was single-use
  const replay = await consumeMobileOAuthTicket({ ticket, mobileVerifier: verifier });
  assert.equal(replay.valid, false);

  // Fresh ticket with matching verifier succeeds once and preserves /pma destination
  const ticket2 = await issueMobileOAuthTicket({
    email: "director@agency.co.uk",
    provider: "Microsoft",
    mobileChallenge: challenge,
    returnTo: "/pulse?client=Acme",
  });
  const ok = await consumeMobileOAuthTicket({ ticket: ticket2, mobileVerifier: verifier });
  assert.equal(ok.valid, true);
  assert.equal(ok.email, "director@agency.co.uk");
  assert.equal(ok.provider, "Microsoft");
  assert.equal(ok.returnTo, "/pulse?client=Acme");

  const secondTry = await consumeMobileOAuthTicket({ ticket: ticket2, mobileVerifier: verifier });
  assert.equal(secondTry.valid, false);
});

test("Cat173.4: Integration browser bridge validates targetPath strictly", async () => {
  _resetMobileAuthMemoryForTest();
  assert.equal(isValidMobileIntegrationTarget("/api/integrations/xero/connect?clientName=Acme"), true);
  assert.equal(isValidMobileIntegrationTarget("https://evil.example/steal"), false);
  assert.equal(isValidMobileIntegrationTarget("//evil.example/api/integrations/xero/connect"), false);
  assert.equal(isValidMobileIntegrationTarget("/pma"), false);
  assert.equal(isValidMobileIntegrationTarget("/api/integrations/xero/connect\r\nX-Test: 1"), false);

  await assert.rejects(() =>
    issueMobileBrowserBridgeTicket({
      email: "user@agency.co.uk",
      authProvider: "EmailOTP",
      targetPath: "/api/integrations/xero/connect?clientName=Acme",
    })
  );

  const ticket = await issueMobileBrowserBridgeTicket({
    email: "admin@pulsedashboard.co.uk",
    authProvider: "Google",
    targetPath: "/api/integrations/xero/connect?clientName=Acme",
  });
  const ok = await consumeMobileBrowserBridgeTicket({ ticket });
  assert.equal(ok.valid, true);
  assert.equal(ok.targetPath, "/api/integrations/xero/connect?clientName=Acme");

  const replay = await consumeMobileBrowserBridgeTicket({ ticket });
  assert.equal(replay.valid, false);
});

test("Cat173.5: Device refresh tokens rotate, revoke, and never escalate EmailOTP read-only", async () => {
  _resetMobileAuthMemoryForTest();
  const enrolled = await enrollMobileDeviceSession({
    email: "client@agency.co.uk",
    authProvider: "EmailOTP",
    platform: "ios",
    deviceName: "Test iPhone",
  });
  assert.match(enrolled.deviceToken, /^mdt_/);
  assert.equal(enrolled.authProvider, "EmailOTP");

  const seenProviders = [];
  const fakeCreator = async (email, _res, provider) => {
    seenProviders.push({ email, provider });
    return {
      success: true,
      user: { email, role: "ClientUser", authProvider: provider, isReadOnly: provider === "EmailOTP" },
    };
  };

  const refreshed = await refreshMobileDeviceSession({
    deviceToken: enrolled.deviceToken,
    res: makeMockRes(),
    sessionCreator: fakeCreator,
  });
  assert.equal(refreshed.success, true);
  assert.equal(seenProviders[0].provider, "EmailOTP");
  assert.equal(refreshed.user.isReadOnly, true);
  assert.notEqual(refreshed.deviceToken, enrolled.deviceToken);

  // Old token cannot be replayed after rotation
  const oldReplay = await refreshMobileDeviceSession({
    deviceToken: enrolled.deviceToken,
    res: makeMockRes(),
    sessionCreator: fakeCreator,
  });
  assert.equal(oldReplay.success, false);

  // Revocation blocks the rotated token
  const rev = await revokeMobileDeviceSession({
    deviceToken: refreshed.deviceToken,
    expectedEmail: "client@agency.co.uk",
  });
  assert.equal(rev.revoked, true);
  const afterRevoke = await refreshMobileDeviceSession({
    deviceToken: refreshed.deviceToken,
    res: makeMockRes(),
    sessionCreator: fakeCreator,
  });
  assert.equal(afterRevoke.success, false);
});

test("Cat173.6: App Store reviewer demo account is disabled unless explicitly toggled", () => {
  const savedEnabled = process.env.APP_STORE_REVIEW_ENABLED;
  const savedEmail = process.env.APP_STORE_REVIEW_EMAIL;
  const savedCode = process.env.APP_STORE_REVIEW_OTP_CODE;

  try {
    process.env.APP_STORE_REVIEW_ENABLED = "false";
    process.env.APP_STORE_REVIEW_EMAIL = "appreview@pulsedashboard.co.uk";
    process.env.APP_STORE_REVIEW_OTP_CODE = "123456";
    assert.equal(isAppStoreReviewerAccount("appreview@pulsedashboard.co.uk"), false);

    process.env.APP_STORE_REVIEW_ENABLED = "true";
    assert.equal(isAppStoreReviewerAccount("appreview@pulsedashboard.co.uk"), true);
    assert.equal(isAppStoreReviewerAccount("other@pulsedashboard.co.uk"), false);

    process.env.APP_STORE_REVIEW_OTP_CODE = "bad";
    assert.equal(isAppStoreReviewerAccount("appreview@pulsedashboard.co.uk"), false);
  } finally {
    if (savedEnabled === undefined) delete process.env.APP_STORE_REVIEW_ENABLED;
    else process.env.APP_STORE_REVIEW_ENABLED = savedEnabled;
    if (savedEmail === undefined) delete process.env.APP_STORE_REVIEW_EMAIL;
    else process.env.APP_STORE_REVIEW_EMAIL = savedEmail;
    if (savedCode === undefined) delete process.env.APP_STORE_REVIEW_OTP_CODE;
    else process.env.APP_STORE_REVIEW_OTP_CODE = savedCode;
  }
});

test("Cat173.7: Well-known association endpoints and next.config.js rewrites cover /pma and /pulse", () => {
  const savedTeam = process.env.APPLE_TEAM_ID;
  const savedFp = process.env.ANDROID_SHA256_CERT_FINGERPRINTS;
  try {
    process.env.APPLE_TEAM_ID = "ABCDE12345";
    process.env.ANDROID_SHA256_CERT_FINGERPRINTS = "AA:BB:CC:DD";

    const aasaRes = makeMockRes();
    appleAasaHandler({ method: "GET" }, aasaRes);
    assert.equal(aasaRes.statusCode, 200);
    assert.ok(aasaRes.body.applinks.details[0].appIDs.includes("ABCDE12345.uk.co.pulsedashboard.app"));
    assert.ok(aasaRes.body.applinks.details[0].paths.includes("/pma"));
    assert.ok(aasaRes.body.applinks.details[0].paths.includes("/pulse"));

    const alRes = makeMockRes();
    assetLinksHandler({ method: "GET" }, alRes);
    assert.equal(alRes.statusCode, 200);
    assert.equal(alRes.body[0].target.package_name, "uk.co.pulsedashboard.app");
    assert.deepEqual(alRes.body[0].target.sha256_cert_fingerprints, ["AA:BB:CC:DD"]);
  } finally {
    if (savedTeam === undefined) delete process.env.APPLE_TEAM_ID;
    else process.env.APPLE_TEAM_ID = savedTeam;
    if (savedFp === undefined) delete process.env.ANDROID_SHA256_CERT_FINGERPRINTS;
    else process.env.ANDROID_SHA256_CERT_FINGERPRINTS = savedFp;
  }

  const nextCfg = readAppFile("next.config.js");
  assert.ok(nextCfg.includes("/.well-known/apple-app-site-association"));
  assert.ok(nextCfg.includes("/.well-known/assetlinks.json"));
});

test("Cat173.8: Multi-role Capacitor shells, offline SW, and pulse-mobile project config are intact", () => {
  const portalShell = readAppFile("components/portal/PortalShell.jsx");
  const navShell = readAppFile("components/NavShell.jsx");
  const authGate = readAppFile("components/AuthGateView.jsx");
  const mobileControls = readAppFile("components/mobile/MobileProfileControls.jsx");

  assert.ok(portalShell.includes("MobileProfileControls"));
  assert.ok(portalShell.includes("portal-native-bottom-tabs"));
  assert.ok(portalShell.includes("canAccessPma"));
  assert.ok(navShell.includes("MobileProfileControls"));
  assert.ok(navShell.includes("env(safe-area-inset-top"));
  assert.ok(authGate.includes("startNativeSystemOAuth"));
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(mobileControls));

  const capConfig = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "pulse-mobile/capacitor.config.json"), "utf8")
  );
  assert.equal(capConfig.appId, "uk.co.pulsedashboard.app");
  assert.equal(capConfig.server.url, "https://app.pulsedashboard.co.uk/pma");
  assert.equal(capConfig.server.cleartext, false);

  const manifest = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/android/app/src/main/AndroidManifest.xml"),
    "utf8"
  );
  assert.ok(manifest.includes('android:autoVerify="true"'));
  assert.ok(manifest.includes("USE_BIOMETRIC"));
  assert.ok(manifest.includes("POST_NOTIFICATIONS"));

  const plist = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App/Info.plist"),
    "utf8"
  );
  assert.ok(plist.includes("NSFaceIDUsageDescription"));
  assert.ok(plist.includes("pulsedashboard"));

  const ent = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App/App.entitlements"),
    "utf8"
  );
  assert.ok(ent.includes("aps-environment"));
  assert.ok(ent.includes("applinks:app.pulsedashboard.co.uk"));

  assert.ok(fs.existsSync(path.join(REPO_ROOT, "docs/MOBILE_APP_STORE_SETUP.md")));
});

test("Cat173.9: Brand store assets are opaque 24-bit RGB, iOS is iPhone-only, and /support page is public", () => {
  const checkPng = (relPath, expectedW, expectedH, expectedColorType) => {
    const full = path.join(REPO_ROOT, relPath);
    assert.ok(fs.existsSync(full), `Missing asset: ${relPath}`);
    const buf = fs.readFileSync(full);
    assert.equal(buf.readUInt32BE(16), expectedW, `${relPath} width mismatch`);
    assert.equal(buf.readUInt32BE(20), expectedH, `${relPath} height mismatch`);
    assert.equal(buf[25], expectedColorType, `${relPath} colorType mismatch`);
  };

  checkPng("pulse-mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png", 1024, 1024, 2);
  checkPng("pulse-mobile/store-assets/apple-app-store-icon-1024.png", 1024, 1024, 2);
  checkPng("pulse-mobile/store-assets/google-play-icon-512.png", 512, 512, 2);
  checkPng("pulse-mobile/store-assets/google-play-feature-graphic-1024x500.png", 1024, 500, 2);

  const pbxproj = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App.xcodeproj/project.pbxproj"),
    "utf8"
  );
  assert.ok(pbxproj.includes("TARGETED_DEVICE_FAMILY = 1;"), "iOS must target iPhone-only (1)");
  assert.ok(!pbxproj.includes('TARGETED_DEVICE_FAMILY = "1,2";'), "iPad device family should be removed for v1.0");

  const plist = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App/Info.plist"),
    "utf8"
  );
  assert.ok(!plist.includes("UISupportedInterfaceOrientations~ipad"), "iPad orientation block should be removed");

  const supportPage = readAppFile("pages/support.jsx");
  assert.ok(supportPage.includes("support@pulsedashboard.co.uk"), "Support page must list support@pulsedashboard.co.uk");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(supportPage), "Support page must contain zero emojis");
});

test("Cat173.10: Capacitor bridge handles sync native-bridge handles and async Promise handles safely", async () => {
  // 1. Synchronous plain { remove } handle (real Capacitor 9 native-bridge.js shape, no .then/.catch)
  let syncRemoved = 0;
  let syncReceived = null;
  let syncCallback = null;
  const syncPlugin = {
    addListener(eventName, cb) {
      assert.equal(eventName, "networkStatusChange");
      syncCallback = cb;
      return {
        remove: async () => {
          syncRemoved += 1;
        },
      };
    },
  };
  const syncCleanup = addCapacitorListener(syncPlugin, "networkStatusChange", (data) => {
    syncReceived = data;
  });
  syncCallback({ connected: false });
  assert.deepEqual(syncReceived, { connected: false });
  syncCleanup();
  syncCleanup(); // idempotent
  assert.equal(syncRemoved, 1);

  // 2. Async Promise<{ remove }> handle cleaned up BEFORE resolution
  let asyncRemoved = 0;
  let resolveHandle;
  const asyncPlugin = {
    addListener() {
      return new Promise((resolve) => {
        resolveHandle = resolve;
      });
    },
  };
  const asyncCleanup = addCapacitorListener(asyncPlugin, "appStateChange", () => {});
  asyncCleanup();
  resolveHandle({
    remove: async () => {
      asyncRemoved += 1;
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(asyncRemoved, 1);

  // 3. callCapacitorMethod handles non-Promise (RETURN_NONE callbackId), Promise, and sync throw
  const mixedPlugin = {
    fireAndForget: () => "-1",
    asyncOk: async () => ({ connected: true }),
    syncBoom: () => {
      throw new Error("boom");
    },
  };
  assert.equal(await callCapacitorMethod(mixedPlugin, "fireAndForget"), "-1");
  assert.deepEqual(await callCapacitorMethod(mixedPlugin, "asyncOk"), { connected: true });
  await assert.rejects(() => callCapacitorMethod(mixedPlugin, "syncBoom"), /boom/);
  assert.equal(await callCapacitorMethod(mixedPlugin, "missingMethod"), undefined);

  // 4. requestAndRegisterNativePush against real native-bridge.js synchronous addListener shape
  const savedWindow = globalThis.window;
  let pushRemoved = 0;
  const pushCallbacks = new Map();
  let gotToken = "";
  try {
    globalThis.window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "android",
        Plugins: {
          PushNotifications: {
            checkPermissions: async () => ({ receive: "granted" }),
            requestPermissions: async () => ({ receive: "granted" }),
            addListener(eventName, cb) {
              pushCallbacks.set(eventName, cb);
              return {
                remove: async () => {
                  pushRemoved += 1;
                },
              };
            },
            register: () => "42",
          },
        },
      },
    };
    const res = await requestAndRegisterNativePush({
      onToken: (tok) => {
        gotToken = tok;
      },
    });
    assert.equal(res.supported, true);
    assert.equal(res.granted, true);
    pushCallbacks.get("registration")({ value: "fcm_test_token_123" });
    assert.equal(gotToken, "fcm_test_token_123");
    assert.equal(pushRemoved, 2);
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }

  // 5. Static guard: no direct .addListener(...).then / .catch chaining & silent ErrorBoundary wrapper
  const runtimeSrc = readAppFile("components/mobile/MobileNativeRuntime.jsx");
  const bridgeSrc = readAppFile("utils/capacitorBridge.js");
  const appSrc = readAppFile("pages/_app.jsx");
  const badChainRe = /\.addListener\s*\((?:[^)(]|\((?:[^)(]|\([^)(]*\))*\))*\)\s*\.(?:then|catch)\s*\(/;
  assert.equal(badChainRe.test(runtimeSrc), false, "MobileNativeRuntime.jsx must not chain .then/.catch onto addListener()");
  assert.equal(badChainRe.test(bridgeSrc), false, "capacitorBridge.js must not chain .then/.catch onto addListener()");
  assert.ok(runtimeSrc.includes("addCapacitorListener("), "MobileNativeRuntime.jsx must use addCapacitorListener()");
  assert.ok(appSrc.includes("<ErrorBoundary silent"), "pages/_app.jsx must isolate MobileNativeRuntime in silent ErrorBoundary");
});

test("Cat173.11: Native OS PulseAuth flow (direct=1, AuthTabIntent, ASWebAuthenticationSession) and zero-flash web handoff", async () => {
  const savedWindow = globalThis.window;
  try {
    const dispatched = [];
    const openedBrowserArgs = [];
    const authCalls = [];
    let closedCount = 0;

    // Mock window + CustomEvent + storage + crypto
    const makeStorage = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        removeItem: (k) => m.delete(k),
      };
    };
    const listeners = new Map();
    globalThis.window = {
      location: { origin: "https://app.pulsedashboard.co.uk", pathname: "/pma", search: "", href: "https://app.pulsedashboard.co.uk/pma" },
      sessionStorage: makeStorage(),
      localStorage: makeStorage(),
      crypto: crypto.webcrypto,
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
      },
      removeEventListener(name, fn) {
        if (!listeners.has(name)) return;
        listeners.set(name, listeners.get(name).filter((f) => f !== fn));
      },
      dispatchEvent(ev) {
        dispatched.push(ev);
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "android",
        Plugins: {
          PulseAuth: {
            isNativeAuthAvailable: async () => ({ supported: true, mode: "android_auth_tab" }),
            authenticate: async (opts) => {
              authCalls.push(opts);
              assert.equal(dispatched[0]?.type, "pulse:native-auth-start", "overlay must start BEFORE PulseAuth.authenticate launches");
              return { url: "pulsedashboard://auth-callback?ticket=tkt_abc" };
            },
          },
          Browser: {
            addListener: () => ({ remove: async () => {} }),
            open: async (opts) => openedBrowserArgs.push(opts),
          },
        },
      },
    };

    // 1. Direct native auth succeeds with direct=1 and #0047AB toolbar
    const ok = await startNativeSystemOAuth("/api/auth/oauth/google");
    assert.equal(ok, true);
    assert.equal(authCalls.length, 1);
    const sentUrl = new URL(authCalls[0].url);
    assert.equal(sentUrl.searchParams.get("mobile"), "1");
    assert.equal(sentUrl.searchParams.get("direct"), "1");
    assert.ok(sentUrl.searchParams.get("mc"));
    assert.equal(authCalls[0].callbackScheme, "pulsedashboard");
    assert.equal(authCalls[0].toolbarColor, "#0047AB");
    assert.equal(openedBrowserArgs.length, 0);
    assert.equal(dispatched[0]?.type, "pulse:native-auth-start");
    assert.equal(dispatched[1]?.type, "pulse:native-auth-callback");
    assert.equal(dispatched[1]?.detail?.url, "pulsedashboard://auth-callback?ticket=tkt_abc");

    // 2. Cancelled native auth dispatches reset, calls onBrowserClosed, and does not open Browser fallback
    dispatched.length = 0;
    globalThis.window.Capacitor.Plugins.PulseAuth.authenticate = async () => ({ cancelled: true });
    const cancelledOk = await startNativeSystemOAuth("/api/auth/oauth/microsoft", {
      onBrowserClosed: () => {
        closedCount += 1;
      },
    });
    assert.equal(cancelledOk, false);
    assert.equal(closedCount, 1);
    assert.equal(openedBrowserArgs.length, 0);
    assert.equal(dispatched[0]?.type, "pulse:native-auth-start");
    assert.equal(dispatched[1]?.type, "pulse:native-auth-reset");

    // 3. Fallback from PulseAuth routes to tinted Browser.open without direct=1
    globalThis.window.Capacitor.Plugins.PulseAuth.authenticate = async () => ({ fallback: true });
    const fbOk = await startNativeSystemOAuth("/api/auth/oauth/google");
    assert.equal(fbOk, true);
    assert.equal(openedBrowserArgs.length, 1);
    assert.equal(openedBrowserArgs[0].toolbarColor, "#0047AB");
    const fbUrl = new URL(openedBrowserArgs[0].url);
    assert.equal(fbUrl.searchParams.get("mobile"), "1");
    assert.equal(fbUrl.searchParams.get("direct"), null);
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }

  // 4. Backend OAuth routes support direct=1 -> pulsedashboard://auth-callback
  for (const rel of [
    "pages/api/auth/oauth/google.js",
    "pages/api/auth/oauth/microsoft.js",
  ]) {
    const src = readAppFile(rel);
    assert.ok(src.includes('req.query?.direct === "1"'), `${rel} must parse direct=1`);
    assert.ok(src.includes("direct: true"), `${rel} must sign direct: true into OAuth state`);
  }
  for (const rel of [
    "pages/api/auth/oauth/google/callback.js",
    "pages/api/auth/oauth/microsoft/callback.js",
  ]) {
    const src = readAppFile(rel);
    assert.ok(src.includes("isDirectNative"), `${rel} must branch on isDirectNative`);
    assert.ok(src.includes("pulsedashboard://auth-callback?ticket="), `${rel} must support direct scheme redirect`);
  }

  // 5. Web UI polish: real logo (no ALL CAPS >PULSE< text) and in-place auth event
  const callbackPage = readAppFile("pages/mobile-auth-callback.jsx");
  assert.ok(callbackPage.includes("/pulselogo-transparent.png"), "mobile-auth-callback.jsx must render Pulse logo image");
  assert.equal(/>\s*PULSE\s*</.test(callbackPage), false, "mobile-auth-callback.jsx must not render ALL CAPS PULSE text");
  assert.ok(callbackPage.includes("window.location.replace(target)"), "mobile-auth-callback.jsx must redirect immediately");

  const runtimeSrc = readAppFile("components/mobile/MobileNativeRuntime.jsx");
  assert.ok(runtimeSrc.includes("/pulselogo-transparent.png"), "MobileNativeRuntime.jsx must render Pulse logo image");
  assert.equal(/>\s*PULSE\s*</.test(runtimeSrc), false, "MobileNativeRuntime.jsx must not render ALL CAPS PULSE text");
  assert.ok(runtimeSrc.includes("Signing you in..."), "MobileNativeRuntime.jsx must show calm signing-in overlay");
  assert.ok(runtimeSrc.includes("pulse:native-auth-start"), "MobileNativeRuntime.jsx must listen for pulse:native-auth-start");
  assert.ok(runtimeSrc.includes("pulse:native-auth-reset"), "MobileNativeRuntime.jsx must listen for pulse:native-auth-reset");

  const useAuthSrc = readAppFile("hooks/useAuth.js");
  assert.ok(useAuthSrc.includes("pulse:mobile-auth-complete"), "useAuth.js must handle in-place mobile auth completion");

  // 6. Native shell files present and wired
  const androidPlugin = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/android/app/src/main/java/uk/co/pulsedashboard/app/PulseAuthPlugin.java"),
    "utf8"
  );
  assert.ok(androidPlugin.includes("AuthTabIntent"));
  const mainActivity = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/android/app/src/main/java/uk/co/pulsedashboard/app/MainActivity.java"),
    "utf8"
  );
  assert.ok(mainActivity.includes("registerPlugin(PulseAuthPlugin.class)"));
  assert.ok(mainActivity.includes("isAuthTabSupported"));
  const iosPlugin = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App/PulseAuthPlugin.swift"),
    "utf8"
  );
  assert.ok(iosPlugin.includes("ASWebAuthenticationSession"));
  const capView = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App/CapacitorView.swift"),
    "utf8"
  );
  assert.ok(capView.includes("registerPluginInstance(PulseAuthPlugin())"));
  const pbxproj = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App.xcodeproj/project.pbxproj"),
    "utf8"
  );
  assert.ok(pbxproj.includes("PulseAuthPlugin.swift"));
  const proguard = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/android/app/proguard-rules.pro"),
    "utf8"
  );
  assert.ok(proguard.includes("PulseAuthPlugin"));

  // 7. iOS CFBundleName shows "Pulse" (not "App") in ASWebAuthenticationSession dialog
  const infoPlist = fs.readFileSync(
    path.join(REPO_ROOT, "pulse-mobile/ios/App/App/Info.plist"),
    "utf8"
  );
  assert.ok(
    /<key>CFBundleName<\/key>\s*<string>Pulse<\/string>/.test(infoPlist),
    "Info.plist must set CFBundleName to Pulse"
  );

  // 8. Native bottom tab bar bottom padding overrides mobile wrapper padding and hides in tight landscape
  const portalShellSrc = readAppFile("components/portal/PortalShell.jsx");
  const mobilePadIdx = portalShellSrc.indexOf("padding: 0.75rem 1rem 4.5rem !important;");
  const nativePadIdx = portalShellSrc.indexOf(".portal-main-content-wrapper.portal-main-has-native-tabs");
  assert.ok(mobilePadIdx !== -1 && nativePadIdx > mobilePadIdx, "Native tabs padding rule must appear after @media (max-width: 768px) wrapper padding");
  assert.ok(portalShellSrc.includes("calc(6.75rem + env(safe-area-inset-bottom, 0px)) !important;"));
  assert.ok(portalShellSrc.includes("@media (orientation: landscape) and (max-height: 520px)"));
});

test("Cat173.12: iOS Dynamic Island status bar syncing and zero-tap automatic biometric unlock", async () => {
  const savedWindow = globalThis.window;
  const savedDocument = globalThis.document;
  try {
    let metaContent = "";
    const statusCalls = [];
    const makeMockDoc = () => ({
      documentElement: { style: { backgroundColor: "" } },
      body: { style: { backgroundColor: "" } },
      querySelector(sel) {
        if (sel === 'meta[name="theme-color"]') {
          return {
            setAttribute(name, value) {
              if (name === "content") metaContent = value;
            },
          };
        }
        return null;
      },
    });
    const makeMockStatusBar = () => ({
      setBackgroundColor: async (opts) => statusCalls.push(["setBackgroundColor", opts]),
      setStyle: async (opts) => statusCalls.push(["setStyle", opts]),
      setOverlaysWebView: async (opts) => statusCalls.push(["setOverlaysWebView", opts]),
    });

    // 1. iOS mode: pulse (default), pma, and auth
    globalThis.document = makeMockDoc();
    globalThis.window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
        Plugins: { StatusBar: makeMockStatusBar() },
      },
    };

    await syncNativeStatusBar();
    assert.deepEqual(statusCalls, [
      ["setBackgroundColor", { color: "#0047AB" }],
      ["setStyle", { style: "DARK" }],
      ["setOverlaysWebView", { overlay: false }],
    ]);
    assert.equal(globalThis.document.documentElement.style.backgroundColor, "#0047AB");
    assert.equal(globalThis.document.body.style.backgroundColor, "#0047AB");
    assert.equal(metaContent, "#0047AB");

    statusCalls.length = 0;
    await syncNativeStatusBar({ isPma: true });
    assert.deepEqual(statusCalls, [
      ["setBackgroundColor", { color: "#A2C4C9" }],
      ["setStyle", { style: "LIGHT" }],
      ["setOverlaysWebView", { overlay: false }],
    ]);
    assert.equal(globalThis.document.documentElement.style.backgroundColor, "#A2C4C9");
    assert.equal(globalThis.document.body.style.backgroundColor, "#A2C4C9");
    assert.equal(metaContent, "#A2C4C9");

    statusCalls.length = 0;
    await syncNativeStatusBar({ mode: "auth" });
    assert.deepEqual(statusCalls, [
      ["setBackgroundColor", { color: "#FFFFFF" }],
      ["setStyle", { style: "LIGHT" }],
      ["setOverlaysWebView", { overlay: false }],
    ]);
    assert.equal(globalThis.document.documentElement.style.backgroundColor, "#FFFFFF");
    assert.equal(globalThis.document.body.style.backgroundColor, "#FFFFFF");
    assert.equal(metaContent, "#FFFFFF");

    // 2. Android must NOT call setOverlaysWebView
    statusCalls.length = 0;
    globalThis.window.Capacitor.getPlatform = () => "android";
    await syncNativeStatusBar({ mode: "pulse" });
    assert.deepEqual(statusCalls, [
      ["setBackgroundColor", { color: "#0047AB" }],
      ["setStyle", { style: "DARK" }],
    ]);
    assert.equal(globalThis.document.documentElement.style.backgroundColor, "#0047AB");
    assert.equal(globalThis.document.body.style.backgroundColor, "#0047AB");
    assert.equal(metaContent, "#0047AB");
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
    if (savedDocument === undefined) delete globalThis.document;
    else globalThis.document = savedDocument;
  }

  // 3. Static assertions for automatic biometric unlock & live session state syncing
  const runtimeSrc = readAppFile("components/mobile/MobileNativeRuntime.jsx");
  assert.ok(runtimeSrc.includes("autoPromptedForLockRef"), "MobileNativeRuntime must guard auto-prompt with autoPromptedForLockRef");
  assert.ok(runtimeSrc.includes("unlockInFlightRef"), "MobileNativeRuntime must guard concurrent unlock calls with unlockInFlightRef");
  assert.ok(runtimeSrc.includes("unlockFailed"), "MobileNativeRuntime must track unlockFailed state");
  assert.ok(runtimeSrc.includes("Unlocking Pulse..."), "MobileNativeRuntime must show calm auto-unlock message");
  assert.ok(runtimeSrc.includes("!unlockFailed ?"), "Fallback unlock button must be gated behind unlockFailed");
  assert.ok(runtimeSrc.includes("pulse:session-state-changed"), "MobileNativeRuntime must listen for pulse:session-state-changed");
  assert.ok(
    runtimeSrc.includes('new CustomEvent("pulse:mobile-auth-complete"'),
    "Biometric session refresh must complete in-place via pulse:mobile-auth-complete"
  );
  assert.equal(
    runtimeSrc.includes("window.location.reload()"),
    true,
    "Offline retry button may keep reload, check refresh path separately"
  );
  const unlockFnStart = runtimeSrc.indexOf("const handleBiometricUnlock = useCallback");
  const unlockFnEnd = runtimeSrc.indexOf("}, [router]);", unlockFnStart);
  assert.ok(unlockFnStart !== -1 && unlockFnEnd > unlockFnStart);
  const unlockFnSlice = runtimeSrc.slice(unlockFnStart, unlockFnEnd);
  assert.equal(
    unlockFnSlice.includes("window.location.reload()"),
    false,
    "Biometric unlock must not call window.location.reload()"
  );

  const useAuthSrc = readAppFile("hooks/useAuth.js");
  assert.ok(useAuthSrc.includes("pulse:session-state-changed"), "useAuth.js must dispatch pulse:session-state-changed");

  assert.ok(runtimeSrc.includes("pulse-native-top-seam-guard"), "MobileNativeRuntime must render top seam guard");
  assert.ok(
    runtimeSrc.includes("routeChangeStart") &&
      runtimeSrc.includes("routeChangeComplete") &&
      runtimeSrc.includes("routeChangeError") &&
      runtimeSrc.includes("pulse:native-status-bar-mode"),
    "MobileNativeRuntime must sync status bar on routeChangeStart and pulse:native-status-bar-mode"
  );
  const portalShellSrc = readAppFile("components/portal/PortalShell.jsx");
  assert.ok(portalShellSrc.includes("0 -8px 0 0 #0047AB"), "PortalShell header must seal top native hairline");
  assert.ok(portalShellSrc.includes('notifyNativeStatusBarMode("pma")'), "PortalShell must hint pma mode immediately");
  const navShellSrc = readAppFile("components/NavShell.jsx");
  assert.ok(navShellSrc.includes('notifyNativeStatusBarMode("pulse")'), "NavShell must hint pulse mode immediately");

  // 4. Runtime check for notifyNativeStatusBarMode sanitization
  const savedWindow2 = globalThis.window;
  const emittedModes = [];
  try {
    globalThis.window = {
      dispatchEvent(ev) {
        if (ev?.type === "pulse:native-status-bar-mode") emittedModes.push(ev.detail?.mode);
      },
    };
    notifyNativeStatusBarMode("pma");
    notifyNativeStatusBarMode("pulse");
    notifyNativeStatusBarMode("auth");
    notifyNativeStatusBarMode("invalid");
    notifyNativeStatusBarMode(null);
    assert.deepEqual(emittedModes, ["pma", "pulse", "auth", null, null]);
  } finally {
    if (savedWindow2 === undefined) delete globalThis.window;
    else globalThis.window = savedWindow2;
  }
});

test("Cat173.13: Zero-flash biometric pre-paint cover and pixel-aligned PMA <-> Pulse transition skeletons", () => {
  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;

  // 1. Pre-paint biometric lock cover in _document.js
  const docSrc = readAppFile("pages/_document.js");
  assert.ok(docSrc.includes("pulse-prepaint-lock-cover"), "_document.js must inject pulse-prepaint-lock-cover");
  assert.ok(docSrc.includes("pulse_mobile_biometric_enabled"), "_document.js must check biometric flag synchronously");
  assert.ok(docSrc.includes("Unlocking Pulse..."), "_document.js must show calm Unlocking Pulse... copy");
  assert.equal(emojiRe.test(docSrc), false, "_document.js must contain zero decorative emojis");

  // 2. MobileNativeRuntime uses layout effect & cleans up pre-paint cover
  const runtimeSrc = readAppFile("components/mobile/MobileNativeRuntime.jsx");
  assert.ok(runtimeSrc.includes("useIsomorphicLayoutEffect"), "MobileNativeRuntime must use useIsomorphicLayoutEffect");
  assert.ok(runtimeSrc.includes("removePrepaintLockCover"), "MobileNativeRuntime must remove pre-paint lock cover");

  // 3. NavShell renders synchronous PulseTransitionSkeleton & pre-paint isMobile
  const navSrc = readAppFile("components/NavShell.jsx");
  assert.ok(navSrc.includes("<PulseTransitionSkeleton"), "NavShell must render PulseTransitionSkeleton synchronously");
  assert.equal(navSrc.includes('dynamic(() => import("./portal/PortalShell")'), false, "NavShell must not lazy-load PortalShell during transition");
  assert.equal(navSrc.includes("loading: () => <MonthViewSkeleton />"), false, "NavShell must not flash bare MonthViewSkeleton");
  assert.ok(navSrc.includes("useIsomorphicLayoutEffect(() => {\n    const check = () => setIsMobile(window.innerWidth <= 840);"), "NavShell must detect isMobile before paint");

  // 4. PortalShell uses layout effect for isNativeApp
  const portalSrc = readAppFile("components/portal/PortalShell.jsx");
  assert.ok(
    portalSrc.includes("useIsomorphicLayoutEffect(() => {\n    setIsNativeApp(isNativeCapacitorApp());\n  }, []);"),
    "PortalShell must detect isNativeApp before paint"
  );

  // 5. Skeleton.jsx transition skeletons match mobile geometry & Rule 11/13
  const skelSrc = readAppFile("components/Skeleton.jsx");
  const pmaSkelStart = skelSrc.indexOf("export function PmaTransitionSkeleton");
  const pulseSkelStart = skelSrc.indexOf("export function PulseTransitionSkeleton");
  assert.ok(pmaSkelStart !== -1 && pulseSkelStart > pmaSkelStart, "PulseTransitionSkeleton must follow PmaTransitionSkeleton");
  const pmaSkelSlice = skelSrc.slice(skelSrc.indexOf("const PMA_TRANSITION_SKELETON_STYLES"), pulseSkelStart);
  assert.ok(pmaSkelSlice.includes("env(safe-area-inset-top, 0px)"), "PmaTransitionSkeleton must include safe-area-inset-top");
  assert.ok(pmaSkelSlice.includes("@media (max-width: 600px)"), "PmaTransitionSkeleton must mirror 2-row mobile topbar");
  assert.ok(pmaSkelSlice.includes("box-shadow: 0 -8px 0 0 #A2C4C9;"), "PmaTransitionSkeleton must seal top sage hairline");
  assert.ok(pmaSkelSlice.includes("Manage client"), "PmaTransitionSkeleton must match NavShell button copy");

  const pulseSkelSlice = skelSrc.slice(pulseSkelStart);
  assert.ok(pulseSkelSlice.includes("portal-native-bottom-tabs"), "PulseTransitionSkeleton must render persistent native bottom tabs");
  assert.equal(emojiRe.test(pulseSkelSlice), false, "PulseTransitionSkeleton must contain zero decorative emojis");
  assert.equal(
    /\b(spreadsheet|google sheet|sheet|tab|cell|workbook|importrange)\b/i.test(pulseSkelSlice),
    false,
    "PulseTransitionSkeleton must contain zero Rule 13 spreadsheet terms"
  );
});
