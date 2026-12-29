import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resetOfflineHarness,
} from "./helpers/offline-harness.mjs";

const {
  normalizePasswordInput,
  validatePasswordStrength,
} = await import("../../utils/passwordPolicy.js");
const {
  encodeQrMatrix,
  generateQrCodeSvg,
} = await import("../../utils/qrCodeSvg.js");
const {
  base32Encode,
  base32Decode,
  generateTotpSecret,
  formatTotpManualKey,
  buildTotpUri,
  computeTotpCode,
  verifyTotpCode,
  encryptTotpSecret,
  decryptTotpSecret,
  generateRecoveryCodes,
  verifyAndConsumeRecoveryCode,
} = await import("../../services/totpUtils.js");
const {
  hashPassword,
  verifyPasswordHash,
  getCanonicalResetBaseUrl,
  loginWithPassword,
  verifyPasswordMfa,
  requestPasswordSetupOrReset,
  inspectPasswordResetToken,
  completePasswordReset,
  startMfaEnrollment,
  confirmMfaEnrollment,
  getAccountSecurityStatus,
  changeAuthenticatedPassword,
  regenerateAuthenticatedRecoveryCodes,
  adminResetUserMfa,
  getUsersCredentialSummaryMap,
  _resetPasswordAuthMemoryForTest,
} = await import("../../services/passwordAuthService.js");
const {
  enrollMobileDeviceSession,
  refreshMobileDeviceSession,
  issueMobileBrowserBridgeTicket,
  consumeMobileBrowserBridgeTicket,
  revokeAllUserMobileDeviceSessions,
  _resetMobileAuthMemoryForTest,
} = await import("../../services/mobileAuthService.js");
const {
  getEffectiveUserRevokedAt,
  _clearSessionRevocationL1ForTest,
} = await import("../../services/sessionRevocationStore.js");
const { _resetMemoryRateLimitForTest, resolveLiveSessionUser } = await import("../../services/authService.js");
const { resetPasswordAuthSchemaStatusCache } = await import("../../services/passwordAuthSchemaStatus.js");
const { resetMobileSchemaStatusCache } = await import("../../services/mobileSchemaStatus.js");
const { invalidateUsersCache } = await import("../../services/userPermissions.js");
const sendCodeHandler = (await import("../../pages/api/auth/send-code.js")).default;
const verifyCodeHandler = (await import("../../pages/api/auth/verify-code.js")).default;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function makeMockRes(reqHeaders = { host: "localhost:3000" }) {
  const headers = {};
  const res = {
    req: { headers: { ...reqHeaders } },
    statusCode: 200,
    body: null,
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[String(k).toLowerCase()];
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    end() {
      return this;
    },
    getSetCookies() {
      const sc = headers["set-cookie"];
      if (!sc) return [];
      return Array.isArray(sc) ? sc : [String(sc)];
    },
    toCookieHeader() {
      return this.getSetCookies()
        .map((c) => c.split(";")[0])
        .join("; ");
    },
  };
  return res;
}

function makeUsersSupabaseSeed(initialUsers = []) {
  return {
    users: initialUsers.map((u, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      email: u.email,
      full_name: u.name || u.email.split("@")[0],
      role: u.role || "ClientUser",
      assigned_clients: u.assignedClients || ["Acme"],
      status: u.status || "Active",
      daily_alerts_email: "Yes",
      sheet_row_index: idx + 2,
      created_at: new Date().toISOString(),
      last_login_at: null,
    })),
    user_credentials: [],
    password_reset_tokens: [],
    system_config: [],
    mobile_device_sessions: [],
    activity_logs: [],
  };
}

function resetAllAuthTestState() {
  _resetPasswordAuthMemoryForTest();
  _resetMobileAuthMemoryForTest();
  _clearSessionRevocationL1ForTest();
  _resetMemoryRateLimitForTest();
  resetPasswordAuthSchemaStatusCache();
  resetMobileSchemaStatusCache();
}

test("Cat248.1: scrypt hashing, random salts, NFKC passphrase normalization, and password policy", async () => {
  const passphrase = "maple harbour riverstone bridge";
  const h1 = await hashPassword(passphrase);
  const h2 = await hashPassword(passphrase);

  assert.match(h1, /^scrypt\$16384\$8\$1\$/);
  assert.notEqual(h1, h2, "Each password hash must use a unique random salt");
  assert.equal(await verifyPasswordHash(passphrase, h1), true);
  assert.equal(await verifyPasswordHash("maple harbour riverstone bridgE", h1), false);
  assert.equal(await verifyPasswordHash(passphrase, "bad-hash"), false);

  // NFKC normalization without stripping spaces
  assert.equal(normalizePasswordInput("  ﬀoo bar  "), "  ffoo bar  ");
  const nfkcHash = await hashPassword("café harbour riverstone");
  assert.equal(await verifyPasswordHash("cafe\u0301 harbour riverstone", nfkcHash), true);

  // Policy checks
  assert.equal(validatePasswordStrength("shortpass").valid, false);
  assert.equal(validatePasswordStrength("a".repeat(129)).valid, false);
  assert.equal(validatePasswordStrength("aaaaaaaaaaaa").valid, false);
  assert.equal(validatePasswordStrength("123456789012").valid, false);
  assert.equal(validatePasswordStrength("qwerty123456").valid, false);
  assert.equal(validatePasswordStrength("password12345").valid, false);
  assert.equal(validatePasswordStrength("correct horse battery staple").valid, false);
  assert.equal(
    validatePasswordStrength("my-pulse-secret-passphrase", { email: "alice@example.com" }).valid,
    false
  );
  assert.equal(
    validatePasswordStrength("riverstone-alice-2029", {
      email: "alice@acmecreative.co.uk",
      name: "Alice Smith",
      assignedClients: ["Acme Creative"],
    }).valid,
    false
  );
  assert.equal(
    validatePasswordStrength("riverstone-acmecreative-99", {
      email: "user@gmail.com",
      name: "Bob Jones",
      assignedClients: ["Acme Creative"],
    }).valid,
    false
  );
  assert.equal(
    validatePasswordStrength("valid-gmail-passphrase-one", {
      email: "user@gmail.com",
      name: "Bob Jones",
      assignedClients: ["Beta Studio"],
    }).valid,
    true
  );
});

test("Cat248.2: QR code SVG encoder produces valid Version 1 and Version 7+ matrices without external URLs", () => {
  const m1 = encodeQrMatrix("HELLO");
  assert.equal(m1.length, 21, "Short payload should fit Version 1 (21x21)");
  assert.equal(m1[0].length, 21);
  // Top-left finder corners dark
  assert.equal(m1[0][0], 1);
  assert.equal(m1[0][6], 1);
  assert.equal(m1[6][0], 1);
  assert.equal(m1[6][6], 1);
  assert.equal(m1[13][8], 1, "Dark module must be set at (4*1+9, 8)");

  const uri = buildTotpUri({
    email: "very.long.email.address.for.testing@some-creative-agency-domain.co.uk",
    secret: generateTotpSecret(),
    issuer: "Pulse",
  });
  const mLong = encodeQrMatrix(uri);
  assert.ok(mLong.length >= 45 && mLong.length <= 57, `Expected V7–V10 QR size, got ${mLong.length}`);
  const svg = generateQrCodeSvg(uri, { size: 196, margin: 4 });
  assert.ok(svg.startsWith("<svg "));
  assert.ok(svg.endsWith("</svg>"));
  assert.ok(!/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(svg), "QR SVG must contain zero external URLs");
});

test("Cat248.3: TOTP RFC 6238 vector, AES-256-GCM AAD binding, replay guard, and single-use recovery codes", () => {
  // RFC 6238 SHA-1 test seed "12345678901234567890"
  const rfcSecret = base32Encode(Buffer.from("12345678901234567890", "ascii"));
  assert.equal(base32Decode(rfcSecret).toString("ascii"), "12345678901234567890");
  // Time = 59s -> step = 1 -> expected 6-digit code 287082
  assert.equal(computeTotpCode(rfcSecret, 1), "287082");
  // Time = 1111111109s -> step = 37037036 -> expected 081804
  assert.equal(computeTotpCode(rfcSecret, Math.floor(1111111109 / 30)), "081804");

  const secret = generateTotpSecret();
  assert.ok(formatTotpManualKey(secret).includes(" "));
  const enc = encryptTotpSecret(secret, "owner@agency.test");
  assert.equal(decryptTotpSecret(enc, "owner@agency.test"), secret);
  assert.throws(
    () => decryptTotpSecret(enc, "other@agency.test"),
    "Cross-email AAD decryption must fail"
  );

  const nowMs = Date.now();
  const curStep = Math.floor(nowMs / 1000 / 30);
  const curCode = computeTotpCode(secret, curStep);
  const firstVerify = verifyTotpCode(secret, curCode, { nowMs, lastUsedStep: 0 });
  assert.equal(firstVerify.valid, true);
  assert.equal(firstVerify.matchedStep, curStep);

  const replayVerify = verifyTotpCode(secret, curCode, {
    nowMs,
    lastUsedStep: firstVerify.matchedStep,
  });
  assert.equal(replayVerify.valid, false);
  assert.equal(replayVerify.replayed, true);

  const { codes, hashes } = generateRecoveryCodes(8);
  assert.equal(codes.length, 8);
  assert.equal(hashes.length, 8);
  const consumed = verifyAndConsumeRecoveryCode(codes[0].toLowerCase(), hashes);
  assert.equal(consumed.matched, true);
  assert.equal(consumed.nextRecords.length, 7);
  const reused = verifyAndConsumeRecoveryCode(codes[0], consumed.nextRecords);
  assert.equal(reused.matched, false);
});

test("Cat248.4: full onboarding, returning login, 30-day trust invalidation, inbox-compromise guard, and admin MFA reset", async () => {
  resetAllAuthTestState();
  const savedUrl = process.env.NEXT_PUBLIC_APP_URL;
  const savedEmailPass = process.env.PMA_EMAIL_APP_PASSWORD;
  delete process.env.PMA_EMAIL_APP_PASSWORD;
  process.env.NEXT_PUBLIC_APP_URL = "https://evil-attacker.example";
  assert.equal(
    getCanonicalResetBaseUrl(),
    "http://localhost:3000",
    "Untrusted NEXT_PUBLIC_APP_URL must be rejected"
  );
  if (savedUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
  else process.env.NEXT_PUBLIC_APP_URL = savedUrl;

  const seed = makeUsersSupabaseSeed([
    { email: "admin@agency.test", name: "Alex Admin", role: "Admin", assignedClients: ["*"] },
    { email: "cm@agency.test", name: "Casey Manager", role: "ClientManager", assignedClients: ["Acme"] },
    { email: "client@acme.test", name: "Dana Client", role: "ClientUser", assignedClients: ["Acme"] },
    { email: "senior@acme.test", name: "Sam Senior", role: "Senior (Restricted)", assignedClients: ["Acme"] },
  ]);

  resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });
  await invalidateUsersCache();
  try {
    for (const userEmail of [
      "admin@agency.test",
      "cm@agency.test",
      "client@acme.test",
      "senior@acme.test",
    ]) {
      resetAllAuthTestState();
      // 1. Request setup link
      const reqRes = await requestPasswordSetupOrReset({
        email: userEmail,
        clientIp: "127.0.0.10",
      });
      assert.equal(reqRes.success, true);
      assert.ok(reqRes.devResetUrl?.includes("/pulse?reset_token="));
      const rawToken = new URL(reqRes.devResetUrl).searchParams.get("reset_token");

      // 2. Inspect token
      const inspectRes = await inspectPasswordResetToken({ token: rawToken, clientIp: "127.0.0.10" });
      assert.equal(inspectRes.success, true);
      assert.equal(inspectRes.totpEnabled, false);

      // 3. Complete password setup -> must advance to mfa_setup
      const initialPassword = "ocean lantern meadow compass";
      const completeRes = await completePasswordReset({
        token: rawToken,
        newPassword: initialPassword,
        clientIp: "127.0.0.10",
      });
      assert.equal(completeRes.success, true);
      assert.equal(completeRes.step, "mfa_setup");
      assert.ok(completeRes.setupToken);

      // Single-use token cannot be reused
      const reuseRes = await inspectPasswordResetToken({ token: rawToken, clientIp: "127.0.0.10" });
      assert.equal(reuseRes.success, false);

      // 4. Start & confirm MFA enrollment
      const startMfa = await startMfaEnrollment({ setupToken: completeRes.setupToken });
      assert.equal(startMfa.success, true);
      assert.ok(startMfa.qrSvg.startsWith("<svg "));
      const secret = startMfa.manualKey.replace(/\s+/g, "");
      const enrollStep = Math.floor(Date.now() / 1000 / 30) - 1;
      const enrollCode = computeTotpCode(secret, enrollStep);

      const confirmRes = makeMockRes();
      const confirmed = await confirmMfaEnrollment({
        setupToken: completeRes.setupToken,
        code: enrollCode,
        res: confirmRes,
        clientIp: "127.0.0.10",
      });
      assert.equal(confirmed.success, true);
      assert.equal(confirmed.step, "recovery_codes");
      assert.equal(confirmed.recoveryCodes.length, 8);
      assert.equal(confirmed.user.authProvider, "Password");
      assert.equal(confirmed.user.isReadOnly, false, "Password + MFA must grant full read/write permissions");
      assert.ok(confirmRes.toCookieHeader().includes("pma_session="));

      const liveUser = await resolveLiveSessionUser(
        { headers: { cookie: confirmRes.toCookieHeader() } },
        makeMockRes()
      );
      assert.ok(liveUser, "Freshly minted Password + MFA session must pass resolveLiveSessionUser immediately");
      assert.equal(liveUser.authProvider, "Password");
      assert.equal(liveUser.isReadOnly, false);

      // Admin summary map reflects status cleanly without leaking hashes
      const summaryMap = await getUsersCredentialSummaryMap([userEmail]);
      assert.deepEqual(summaryMap[userEmail], { hasPassword: true, totpEnabled: true });

      if (userEmail === "admin@agency.test") {
        // 5. Returning login -> mfa_challenge -> recovery code + remember device
        const loginStep1 = await loginWithPassword({
          email: userEmail,
          password: initialPassword,
          clientIp: "127.0.0.11",
        });
        assert.equal(loginStep1.success, true);
        assert.equal(loginStep1.step, "mfa_challenge");

        const mfaRes = makeMockRes();
        const mfaStep2 = await verifyPasswordMfa({
          challengeToken: loginStep1.challengeToken,
          code: confirmed.recoveryCodes[0],
          useRecoveryCode: true,
          rememberDevice: true,
          res: mfaRes,
          clientIp: "127.0.0.11",
        });
        assert.equal(mfaStep2.success, true);
        assert.equal(mfaStep2.recoveryCodesRemaining, 7);
        const trustCookies = mfaRes.toCookieHeader();
        assert.ok(trustCookies.includes("pma_mfa_trust="));

        // Subsequent login with trusted browser cookie skips MFA challenge
        const trustedLogin = await loginWithPassword({
          email: userEmail,
          password: initialPassword,
          req: { headers: { cookie: trustCookies } },
          res: makeMockRes(),
          clientIp: "127.0.0.11",
        });
        assert.equal(trustedLogin.success, true);
        assert.equal(trustedLogin.step, "authenticated");

        // 6. Password reset while totp_enabled === true MUST keep 2FA active & invalidate trust cookie
        const resetReq2 = await requestPasswordSetupOrReset({
          email: userEmail,
          clientIp: "127.0.0.12",
          purpose: "admin_invite",
          actorEmail: "admin@agency.test",
        });
        const tok2 = new URL(resetReq2.devResetUrl).searchParams.get("reset_token");
        const newPassword = "timber canyon harbour lantern";
        const resetComplete2 = await completePasswordReset({
          token: tok2,
          newPassword,
          clientIp: "127.0.0.12",
        });
        assert.equal(resetComplete2.success, true);
        assert.equal(
          resetComplete2.step,
          "mfa_challenge",
          "Email reset must preserve active 2FA and require mfa_challenge"
        );
        assert.ok((await getEffectiveUserRevokedAt(userEmail)) > 0);

        // Old 30-day trust cookie must no longer bypass MFA after password change
        const loginAfterReset = await loginWithPassword({
          email: userEmail,
          password: newPassword,
          req: { headers: { cookie: trustCookies } },
          res: makeMockRes(),
          clientIp: "127.0.0.12",
        });
        assert.equal(loginAfterReset.step, "mfa_challenge");

        // 7. Authenticated change password & regenerate recovery codes (strictly advancing steps within ±1 window)
        const changeStep = Math.floor(Date.now() / 1000 / 30);
        const freshTotp = computeTotpCode(secret, changeStep);
        const chgRes = await changeAuthenticatedPassword({
          sessionUser: confirmed.user,
          currentPassword: newPassword,
          newPassword: "cobalt forest anchor compass",
          totpCode: freshTotp,
          res: makeMockRes(),
          clientIp: "127.0.0.13",
        });
        assert.equal(chgRes.success, true);

        const regenTotp = computeTotpCode(secret, changeStep + 1);
        const regenRes = await regenerateAuthenticatedRecoveryCodes({
          sessionUser: confirmed.user,
          currentPassword: "cobalt forest anchor compass",
          totpCode: regenTotp,
          clientIp: "127.0.0.13",
        });
        assert.equal(regenRes.success, true);
        assert.equal(regenRes.recoveryCodes.length, 8);

        // 8. Admin MFA reset clears 2FA & revokes sessions
        const mfaReset = await adminResetUserMfa({
          targetEmail: userEmail,
          actorEmail: "admin@agency.test",
        });
        assert.equal(mfaReset.success, true);
        const secAfter = await getAccountSecurityStatus(userEmail);
        assert.equal(secAfter.hasPassword, true);
        assert.equal(secAfter.totpEnabled, false);
        assert.equal(secAfter.recoveryCodesRemaining, 0);

        // 9. Lockout after 5 failed password attempts
        for (let i = 0; i < 4; i++) {
          const bad = await loginWithPassword({
            email: userEmail,
            password: "wrong-password-12345",
            clientIp: "127.0.0.14",
          });
          assert.equal(bad.success, false);
          assert.equal(bad.status, 401);
        }
        const fifth = await loginWithPassword({
          email: userEmail,
          password: "wrong-password-12345",
          clientIp: "127.0.0.14",
        });
        assert.equal(fifth.success, false);
        assert.equal(fifth.locked, true);
        assert.equal(fifth.status, 429);
      }
    }
  } finally {
    if (savedEmailPass !== undefined) process.env.PMA_EMAIL_APP_PASSWORD = savedEmailPass;
  }
});

test("Cat248.5: mobileAuthService preserves Password provider and revokes all user device sessions", async () => {
  resetAllAuthTestState();
  const enrolled = await enrollMobileDeviceSession({
    email: "client@acme.test",
    authProvider: "Password",
    platform: "ios",
    deviceName: "iPhone",
  });
  assert.equal(enrolled.authProvider, "Password");

  const bridgeTicket = await issueMobileBrowserBridgeTicket({
    email: "client@acme.test",
    authProvider: "Password",
    targetPath: "/api/integrations/xero/connect?client=Acme",
  });
  const consumed = await consumeMobileBrowserBridgeTicket({ ticket: bridgeTicket });
  assert.equal(consumed.valid, true);
  assert.equal(consumed.authProvider, "Password");

  let seenProvider = "";
  const refreshed = await refreshMobileDeviceSession({
    deviceToken: enrolled.deviceToken,
    res: makeMockRes(),
    sessionCreator: async (email, _res, provider) => {
      seenProvider = provider;
      return { success: true, user: { email, authProvider: provider, isReadOnly: false } };
    },
  });
  assert.equal(refreshed.success, true);
  assert.equal(seenProvider, "Password");

  const revoked = await revokeAllUserMobileDeviceSessions("client@acme.test");
  assert.ok(revoked.revoked >= 1);

  const afterRevoke = await refreshMobileDeviceSession({
    deviceToken: refreshed.deviceToken,
    res: makeMockRes(),
    sessionCreator: async () => ({ success: true }),
  });
  assert.equal(afterRevoke.success, false);
});

test("Cat248.6: legacy Email OTP endpoints return HTTP 410 Gone and AuthGateView uses password + 2FA", async () => {
  const sendRes = makeMockRes({ host: "localhost:3000", origin: "http://localhost:3000" });
  await sendCodeHandler({ method: "POST", headers: { host: "localhost:3000", origin: "http://localhost:3000" }, body: { email: "a@b.com" } }, sendRes);
  assert.equal(sendRes.statusCode, 410);
  assert.equal(sendRes.body.retired, true);

  const verifyRes = makeMockRes({ host: "localhost:3000", origin: "http://localhost:3000" });
  await verifyCodeHandler({ method: "POST", headers: { host: "localhost:3000", origin: "http://localhost:3000" }, body: { email: "a@b.com", code: "123456" } }, verifyRes);
  assert.equal(verifyRes.statusCode, 410);
  assert.equal(verifyRes.body.retired, true);

  const authGateSrc = fs.readFileSync(path.join(ROOT, "components/AuthGateView.jsx"), "utf8");
  assert.ok(!authGateSrc.includes("Use email address and one-time password"));
  assert.ok(authGateSrc.includes("Two-factor verification"));
  assert.ok(authGateSrc.includes("Copy setup key"));
  assert.ok(authGateSrc.includes("Remember this browser for 30 days"));
});

test("Cat248.7: App Store reviewer env-var password skips 2FA, stays strictly read-only, and blocks staff roles", async () => {
  resetAllAuthTestState();
  const savedEnabled = process.env.APP_STORE_REVIEW_ENABLED;
  const savedEmail = process.env.APP_STORE_REVIEW_EMAIL;
  const savedPassword = process.env.APP_STORE_REVIEW_PASSWORD;
  const savedEmailPass = process.env.PMA_EMAIL_APP_PASSWORD;

  const seed = makeUsersSupabaseSeed([
    { email: "appreview@pulsedashboard.co.uk", name: "App Reviewer", role: "ClientUser", assignedClients: ["Demo"] },
    { email: "admin@agency.test", name: "Alex Admin", role: "Admin", assignedClients: ["*"] },
    { email: "cm@agency.test", name: "Casey Manager", role: "ClientManager", assignedClients: ["Demo"] },
  ]);
  resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
  });
  await invalidateUsersCache();

  try {
    delete process.env.PMA_EMAIL_APP_PASSWORD;
    process.env.APP_STORE_REVIEW_EMAIL = "appreview@pulsedashboard.co.uk";
    process.env.APP_STORE_REVIEW_PASSWORD = "demo-reviewer-password-2026";
    process.env.APP_STORE_REVIEW_ENABLED = "false";

    // Disabled flag must reject sign-in
    const disabledRes = await loginWithPassword({
      email: "appreview@pulsedashboard.co.uk",
      password: "demo-reviewer-password-2026",
      clientIp: "127.0.0.21",
    });
    assert.equal(disabledRes.success, false);
    assert.equal(disabledRes.status, 401);

    // Enable review mode: skips 2FA, returns read-only AppReview session without DB credentials row
    resetAllAuthTestState();
    process.env.APP_STORE_REVIEW_ENABLED = "true";
    const mockRes = makeMockRes();
    const okRes = await loginWithPassword({
      email: "appreview@pulsedashboard.co.uk",
      password: "demo-reviewer-password-2026",
      res: mockRes,
      clientIp: "127.0.0.22",
    });
    assert.equal(okRes.success, true);
    assert.equal(okRes.step, "authenticated");
    assert.equal(okRes.user.authProvider, "AppReview");
    assert.equal(okRes.user.isReadOnly, true);

    const liveReviewer = await resolveLiveSessionUser(
      { headers: { cookie: mockRes.toCookieHeader() } },
      makeMockRes()
    );
    assert.ok(liveReviewer);
    assert.equal(liveReviewer.authProvider, "AppReview");
    assert.equal(liveReviewer.isReadOnly, true);

    // Mobile Keychain refresh preserves AppReview + isReadOnly; browser bridge stays blocked
    const enrolled = await enrollMobileDeviceSession({
      email: "appreview@pulsedashboard.co.uk",
      authProvider: "AppReview",
      platform: "ios",
      deviceName: "Review iPhone",
    });
    assert.equal(enrolled.authProvider, "AppReview");
    let seenProvider = "";
    const refreshed = await refreshMobileDeviceSession({
      deviceToken: enrolled.deviceToken,
      res: makeMockRes(),
      sessionCreator: async (email, _res, provider) => {
        seenProvider = provider;
        return { success: true, user: { email, authProvider: provider, isReadOnly: provider === "AppReview" } };
      },
    });
    assert.equal(refreshed.success, true);
    assert.equal(seenProvider, "AppReview");
    await assert.rejects(() =>
      issueMobileBrowserBridgeTicket({
        email: "appreview@pulsedashboard.co.uk",
        authProvider: "AppReview",
        targetPath: "/api/integrations/xero/connect?client=Demo",
      })
    );

    // Password reset emails must be suppressed for the reviewer email while review mode is enabled
    const selfReset = await requestPasswordSetupOrReset({
      email: "appreview@pulsedashboard.co.uk",
      clientIp: "127.0.0.23",
    });
    assert.equal(selfReset.success, true);
    assert.equal(selfReset.devResetUrl, undefined);

    const adminInvite = await requestPasswordSetupOrReset({
      email: "appreview@pulsedashboard.co.uk",
      clientIp: "127.0.0.23",
      purpose: "admin_invite",
      actorEmail: "admin@agency.test",
    });
    assert.equal(adminInvite.success, false);
    assert.equal(adminInvite.status, 400);

    // Admin and ClientManager roles must NEVER be allowed via APP_STORE_REVIEW_EMAIL
    for (const staffEmail of ["admin@agency.test", "cm@agency.test"]) {
      resetAllAuthTestState();
      process.env.APP_STORE_REVIEW_EMAIL = staffEmail;
      const blocked = await loginWithPassword({
        email: staffEmail,
        password: "demo-reviewer-password-2026",
        clientIp: "127.0.0.24",
      });
      assert.equal(blocked.success, false);
      assert.equal(blocked.status, 401);
    }

    // 5 wrong password attempts must trigger 429 lockout
    resetAllAuthTestState();
    process.env.APP_STORE_REVIEW_EMAIL = "appreview@pulsedashboard.co.uk";
    for (let i = 0; i < 4; i++) {
      const bad = await loginWithPassword({
        email: "appreview@pulsedashboard.co.uk",
        password: "wrong-password-123",
        clientIp: "127.0.0.25",
      });
      assert.equal(bad.success, false);
      assert.equal(bad.status, 401);
    }
    const fifth = await loginWithPassword({
      email: "appreview@pulsedashboard.co.uk",
      password: "wrong-password-123",
      clientIp: "127.0.0.25",
    });
    assert.equal(fifth.success, false);
    assert.equal(fifth.status, 429);
    assert.equal(fifth.locked, true);
  } finally {
    if (savedEnabled === undefined) delete process.env.APP_STORE_REVIEW_ENABLED;
    else process.env.APP_STORE_REVIEW_ENABLED = savedEnabled;
    if (savedEmail === undefined) delete process.env.APP_STORE_REVIEW_EMAIL;
    else process.env.APP_STORE_REVIEW_EMAIL = savedEmail;
    if (savedPassword === undefined) delete process.env.APP_STORE_REVIEW_PASSWORD;
    else process.env.APP_STORE_REVIEW_PASSWORD = savedPassword;
    if (savedEmailPass === undefined) delete process.env.PMA_EMAIL_APP_PASSWORD;
    else process.env.PMA_EMAIL_APP_PASSWORD = savedEmailPass;
  }
});
