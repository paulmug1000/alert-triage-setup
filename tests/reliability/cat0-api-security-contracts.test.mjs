import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const API_ROOT = path.join(ROOT, "pages", "api");

function walkApiFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkApiFiles(full));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out.sort();
}

function resolveReexportSource(absPath) {
  const visited = new Set();
  let cur = absPath;
  while (!visited.has(cur)) {
    visited.add(cur);
    const src = fs.readFileSync(cur, "utf8");
    const hasDefaultHandler = /\bexport\s+default\s+/.test(src);
    const reexportMatch = src.match(/export\s+\{\s*default\s*\}\s+from\s+["']([^"']+)["'];?/);
    if (hasDefaultHandler || !reexportMatch) {
      return { relPath: path.relative(API_ROOT, cur).replace(/\\/g, "/"), src };
    }
    cur = path.resolve(path.dirname(cur), reexportMatch[1]);
  }
  return { relPath: path.relative(API_ROOT, absPath).replace(/\\/g, "/"), src: fs.readFileSync(absPath, "utf8") };
}

const PUBLIC_AUTH_ROUTES = new Set([
  "auth/password.js",
  "auth/send-code.js",
  "auth/verify-code.js",
  "auth/logout.js",
  "auth/sso-verify.js",
  "auth/mobile-bridge.js",
  "well-known/apple-app-site-association.js",
  "well-known/assetlinks.js",
  "dev-login.js",
]);

test("Cat0: every Next.js API route enforces authentication, CSRF origin, portal suspension, or cron/OAuth verification", () => {
  const files = walkApiFiles(API_ROOT);
  assert.ok(files.length >= 110, `Expected >=110 API routes, found ${files.length}`);

  const failures = [];
  for (const absPath of files) {
    const origRel = path.relative(API_ROOT, absPath).replace(/\\/g, "/");
    const { relPath, src } = resolveReexportSource(absPath);

    if (PUBLIC_AUTH_ROUTES.has(relPath)) {
      if (relPath === "dev-login.js") {
        assert.match(src, /NODE_ENV\s*===\s*["']production["']/, "dev-login must fail closed in production");
      }
      if (relPath === "auth/sso-verify.js") {
        assert.match(src, /410/, "sso-verify must remain retired (410)");
      }
      if (relPath === "auth/send-code.js" || relPath === "auth/verify-code.js") {
        assert.match(src, /410/, `${relPath} must remain retired (410)`);
        assert.match(src, /assertTrustedOrigin/, `${relPath} must enforce assertTrustedOrigin`);
        assert.match(src, /checkRateLimit/, `${relPath} must enforce checkRateLimit`);
      }
      if (relPath === "auth/password.js") {
        assert.match(src, /req\.method\s*!==\s*["']POST["']/, "auth/password.js must be POST-only");
        assert.match(src, /assertTrustedOrigin/, "auth/password.js must enforce assertTrustedOrigin");
        assert.match(src, /checkRateLimit/, "auth/password.js must enforce checkRateLimit");
      }
      if (relPath === "auth/mobile-bridge.js") {
        assert.match(src, /consumeMobileBrowserBridgeTicket/, "mobile-bridge must consume a single-use ticket");
        assert.match(src, /checkRateLimit/, "mobile-bridge must enforce rate limiting");
      }
      if (relPath.startsWith("well-known/")) {
        assert.doesNotMatch(src, /POST|PUT|PATCH|DELETE/, `${relPath} must remain read-only`);
      }
      continue;
    }

    const isCronRoute = relPath === "cron.js" || relPath.startsWith("cron/");
    const isOAuthCallback = /callback\.js$/.test(relPath) || relPath.startsWith("auth/oauth");

    if (isCronRoute) {
      if (!/CRON_SECRET|x-cron-secret|verifyCron|isCronAuthorized|safeCompareSecret/.test(src)) {
        failures.push(`${origRel}: cron route missing cron secret authorization guard`);
      }
      continue;
    }

    if (isOAuthCallback) {
      if (!/oauthState|decryptState|verifyState|state/i.test(src)) {
        failures.push(`${origRel}: OAuth callback missing state verification`);
      }
      continue;
    }

    // Standard authenticated route: must verify live session user
    if (!/resolveLiveSessionUser\s*\(/.test(src)) {
      failures.push(`${origRel}: missing resolveLiveSessionUser(...) check`);
    }

    // State-changing routes must call assertTrustedOrigin (or enforce explicit method guard on GET-only handlers)
    const acceptsMutation = /["'`](POST|PUT|PATCH|DELETE)["'`]/.test(src) || /req\.method\s*!==\s*["'`]POST["'`]/.test(src);
    if (acceptsMutation && !/assertTrustedOrigin\s*\(/.test(src)) {
      failures.push(`${origRel}: mutating route missing assertTrustedOrigin(...)`);
    }

    // All /api/portal/* routes targeting client portal data (except workspace list) must check suspension
    if (origRel.startsWith("portal/") && origRel !== "portal/clients.js") {
      if (!/assertClientPortalLive\s*\(/.test(src)) {
        failures.push(`${origRel}: portal route missing assertClientPortalLive(...)`);
      }
    }
  }

  assert.deepEqual(failures, [], `API security contract violations:\n${failures.join("\n")}`);
});

test("Cat0: sensitive auth & triage routes apply checkRateLimit and bounded fallback rate limiter fails closed", () => {
  const passwordRouteSrc = fs.readFileSync(path.join(API_ROOT, "auth/password.js"), "utf8");
  const accountSecSrc = fs.readFileSync(path.join(API_ROOT, "auth/account-security.js"), "utf8");
  const pwdSvcSrc = fs.readFileSync(path.join(ROOT, "services/passwordAuthService.js"), "utf8");
  const authSvcSrc = fs.readFileSync(path.join(ROOT, "services/authService.js"), "utf8");
  assert.ok(passwordRouteSrc.includes("checkRateLimit"), "auth/password.js must enforce checkRateLimit");
  assert.ok(accountSecSrc.includes("checkRateLimit"), "auth/account-security.js must enforce checkRateLimit");
  assert.ok(accountSecSrc.includes("resolveLiveSessionUser"), "auth/account-security.js must verify live session");
  assert.ok(
    pwdSvcSrc.includes('checkRateLimit("pwd_login_ip"') &&
      pwdSvcSrc.includes('checkRateLimit("pwd_mfa_ip"') &&
      pwdSvcSrc.includes('checkRateLimit("pwd_reset_ip"') &&
      pwdSvcSrc.includes("INCR_WITH_TTL_LUA"),
    "passwordAuthService.js must enforce per-IP rate limiting and atomic per-account lockout"
  );
  assert.ok(
    authSvcSrc.includes('checkRateLimit("otp_ip"') &&
      authSvcSrc.includes("RATE_LIMIT_LUA") &&
      authSvcSrc.includes("VERIFY_OTP_LUA"),
    "authService.js must enforce atomic Lua OTP lockout + fallback checkRateLimit for otp_ip"
  );
  for (const rel of ["triage.js", "pma/notes.js", "portal/notes.js"]) {
    const src = fs.readFileSync(path.join(API_ROOT, rel), "utf8");
    assert.ok(
      src.includes("checkRateLimit"),
      `${rel} must enforce rate limiting`
    );
  }
});
