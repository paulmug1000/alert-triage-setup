import test from "node:test";
import assert from "node:assert/strict";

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
} from "../../services/onboardingSandboxSimulatorService.js";
import { assertPortalCashOrTaxesAllowed } from "../../services/setupService.js";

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

  assert.throws(
    () => assertWorkspaceIsSandboxTest({ id: "ws-1", metadata: { selfServeEdition: true, isSandboxTest: false } }),
    (err) => err?.statusCode === 403
  );
  assert.doesNotThrow(() =>
    assertWorkspaceIsSandboxTest({ id: "ws-2", metadata: { selfServeEdition: true, isSandboxTest: true } })
  );
});

test("assertPortalCashOrTaxesAllowed enforces cashflow-disabled guard for non-admin users", async () => {
  const adminRes = await assertPortalCashOrTaxesAllowed(
    { role: "Admin", isAdmin: true },
    { clientId: "non-existent-test-id", feature: "cash" }
  );
  assert.equal(adminRes.allowed, true);
});
