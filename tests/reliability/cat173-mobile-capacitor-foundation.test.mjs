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
