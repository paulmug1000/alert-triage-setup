import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hasForbiddenInternalPulseTabs } from "../../services/googleSheetService.js";
import { checkAlertMemoryRowOwnership_ } from "../../services/triageActionsService.js";
import { isRestrictedPayrollOrDividendCategory } from "../../services/userPermissions.js";
import {
  sanitizeCsvCell,
  assertTrustedOrigin,
  sanitizeNonAdminServerErrorMessage,
} from "../../utils/helpers.js";
import { sanitizeGoogleApiError } from "../../services/sheetsClient.js";
import {
  MAX_PAYROLL_PAGES,
  MAX_PAYROLL_UPLOAD_SLOTS_PER_USER,
} from "../../services/importTools.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function walkDirFiles(dir, exts = [".js", ".jsx", ".mjs"]) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkDirFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

function makeMockRes() {
  const headers = {};
  const state = { statusCode: 200, payload: null, ended: false };
  return {
    statusCode: 200,
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[String(k).toLowerCase()];
    },
    status(code) {
      state.statusCode = code;
      this.statusCode = code;
      return this;
    },
    json(obj) {
      state.payload = obj;
      state.ended = true;
      return this;
    },
    send(body) {
      state.payload = body;
      state.ended = true;
      return this;
    },
    _state: state,
  };
}

test("Cat89 HIGH-01 & HIGH-08: Internal Pulse workbook tabs blocked and SA email + admin notes excluded from components", () => {
  assert.equal(hasForbiddenInternalPulseTabs(["KeyInfo", "InvComp"]), true);
  assert.equal(hasForbiddenInternalPulseTabs(["Confirmed", "NBtoFind"]), true);
  assert.equal(hasForbiddenInternalPulseTabs(["PLComp"]), true);
  assert.equal(hasForbiddenInternalPulseTabs(["Deals", "Contacts", "Pipeline Summary"]), false);

  const componentFiles = walkDirFiles(path.join(ROOT, "components"), [".js", ".jsx"]);
  for (const file of componentFiles) {
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    assert.equal(
      src.includes("alert-triage-backend@"),
      false,
      `Hardcoded service account email found in component: ${rel}`
    );
    assert.equal(
      /masterSheetSettingNotes["']|\bMASTER_SHEET_SETTING_NOTES\b/.test(src),
      false,
      `Admin masterSheetSettingNotes module import or constant found in client component: ${rel}`
    );
  }
});

test("Cat89 HIGH-02: Triage alert-memory ownership check rejects cross-tenant rows and allows owned rows", () => {
  const mismatched = checkAlertMemoryRowOwnership_(
    { clientName: "Tenant B", masterSheetId: "sheet-b" },
    { alertClientName: "Tenant A", isSystemAuthorized: true }
  );
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.status, 403);

  const matchedByName = checkAlertMemoryRowOwnership_(
    { clientName: "Tenant A", masterSheetId: "sheet-a" },
    { alertClientName: "Tenant A", isSystemAuthorized: true }
  );
  assert.equal(matchedByName.ok, true);

  const deniedCaller = checkAlertMemoryRowOwnership_(
    { clientName: "Tenant A", masterSheetId: "sheet-a" },
    {
      alertClientName: "Tenant A",
      isSystemAuthorized: false,
      callerUser: { isAdmin: false, assignedClients: ["Tenant B"] },
    }
  );
  assert.equal(deniedCaller.ok, false);
  assert.equal(deniedCaller.status, 403);
});

test("Cat89 HIGH-03: OAuth connect and sheet/excel link routes enforce portal policy and navigation checks", () => {
  const providers = [
    "xero",
    "quickbooks",
    "freeagent",
    "sage",
    "hubspot",
    "google-sheet",
    "excel",
    "capsule",
    "clickup",
    "close",
    "monday",
    "pipedrive",
    "attio",
    "zoho",
    "notion",
    "airtable",
    "asana",
  ];
  for (const p of providers) {
    const connectPath = path.join(ROOT, "pages/api/integrations", p, "connect.js");
    const connectSrc = fs.readFileSync(connectPath, "utf8");
    assert.match(connectSrc, /assertTrustedOrigin/, `${p}/connect.js missing assertTrustedOrigin`);
    assert.match(
      connectSrc,
      /assertTrustedOAuthConnectNavigation/,
      `${p}/connect.js missing assertTrustedOAuthConnectNavigation`
    );
    assert.match(
      connectSrc,
      /assertPortalClientIntegrationConnectAllowed/,
      `${p}/connect.js missing assertPortalClientIntegrationConnectAllowed`
    );

    const callbackPath = path.join(ROOT, "pages/api/integrations", p, "callback.js");
    const callbackSrc = fs.readFileSync(callbackPath, "utf8");
    assert.match(
      callbackSrc,
      /verifyCallbackSessionInitiator\(/,
      `${p}/callback.js missing verifyCallbackSessionInitiator`
    );
    const expectedTool = p === "google-sheet" ? "googlesheet" : p;
    assert.ok(
      callbackSrc.includes(`tool: "${expectedTool}"`) || callbackSrc.includes(`tool: '${expectedTool}'`),
      `${p}/callback.js must pass tool: "${expectedTool}" to verifyCallbackSessionInitiator`
    );
  }

  const authServiceSrc = fs.readFileSync(path.join(ROOT, "services/authService.js"), "utf8");
  assert.match(
    authServiceSrc,
    /assertPortalClientIntegrationConnectAllowed/,
    "authService.js verifyCallbackSessionInitiator must enforce assertPortalClientIntegrationConnectAllowed"
  );

  for (const linkProvider of ["google-sheet", "excel"]) {
    const linkSrc = fs.readFileSync(
      path.join(ROOT, "pages/api/integrations", linkProvider, "link.js"),
      "utf8"
    );
    assert.match(
      linkSrc,
      /assertPortalClientIntegrationConnectAllowed/,
      `${linkProvider}/link.js missing assertPortalClientIntegrationConnectAllowed`
    );
  }
});

test("Cat89 HIGH-04 & HIGH-05: Triage route enforces method allowlist & AI calls route through invokeClaude + wrapUntrustedData", () => {
  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/api/triage.js"), "utf8");
  assert.match(triageSrc, /405/);
  assert.match(triageSrc, /forceAI\s*=\s*false/);

  for (const rel of ["services/triageAnalyzerService.js", "services/eomNarrativeService.js"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(
      src.includes("anthropic.messages.create"),
      false,
      `Direct anthropic.messages.create call must not exist in ${rel}`
    );
    assert.match(src, /invokeClaude/, `${rel} must use invokeClaude`);
    assert.match(src, /wrapUntrustedData/, `${rel} must use wrapUntrustedData`);
  }
});

test("Cat89 HIGH-06..HIGH-08: Resource bounds and Google error sanitization behave securely", () => {
  assert.equal(MAX_PAYROLL_PAGES, 25);
  assert.equal(MAX_PAYROLL_UPLOAD_SLOTS_PER_USER, 3);

  const calcSrc = fs.readFileSync(
    path.join(ROOT, "services/calcEngine/pureRelationalCalcEngine.js"),
    "utf8"
  );
  assert.match(calcSrc, /maxOutputLength/);

  const backupSrc = fs.readFileSync(path.join(ROOT, "services/supabaseBackupService.js"), "utf8");
  assert.match(backupSrc, /MAX_FORMAT_V2_ROWS/);
  assert.match(backupSrc, /assertSafeBackupStoragePath_/);

  const rawErr = Object.assign(new Error("Request failed with status code 401"), {
    config: {
      headers: { Authorization: "Bearer super-secret-token", Cookie: "sid=abc" },
      data: { refresh_token: "secret-rt" },
    },
    response: {
      status: 401,
      headers: { "set-cookie": "secret" },
      config: { headers: { Authorization: "Bearer nested-secret" } },
      data: { error: "invalid_grant" },
    },
  });
  const sanitized = sanitizeGoogleApiError(rawErr);
  const serialized = JSON.stringify({
    message: sanitized?.message,
    config: sanitized?.config,
    response: sanitized?.response,
  });
  assert.equal(serialized.includes("super-secret-token"), false);
  assert.equal(serialized.includes("nested-secret"), false);
  assert.equal(serialized.includes("secret-rt"), false);
  assert.equal(serialized.includes("sid=abc"), false);
});

test("Cat89 MED-01..MED-08 & LOW-01..LOW-05: Category restrictions, CSV neutralization, Sec-Fetch-Site, error redaction, migrations, & hygiene", () => {
  assert.equal(isRestrictedPayrollOrDividendCategory("Director Salaries"), true);
  assert.equal(isRestrictedPayrollOrDividendCategory("PAYE & NIC"), true);
  assert.equal(isRestrictedPayrollOrDividendCategory("Staff Wages"), true);
  assert.equal(isRestrictedPayrollOrDividendCategory("Dividends"), true);
  assert.equal(isRestrictedPayrollOrDividendCategory("Software Subscriptions"), false);

  for (const dangerous of ["=1+1", "+cmd|' /C calc'!A0", "-2+3", "@SUM(A1)", "\t=1", "\r\n=1"]) {
    const out = sanitizeCsvCell(dangerous);
    assert.ok(out.startsWith("'") || out.startsWith('"\''), `Expected formula neutralization for ${JSON.stringify(dangerous)}, got ${out}`);
  }

  // MED-03: No CSV modals use raw un-sanitized Blob CSV exports
  for (const modalRel of [
    "components/MasterComparisonSheetModal.jsx",
    "components/FormattedVirtualSheetModal.jsx",
    "components/AdminRelationalInspectorModal.jsx",
    "components/AdminWorkbookInspectorModal.jsx",
  ]) {
    const modalSrc = fs.readFileSync(path.join(ROOT, modalRel), "utf8");
    assert.match(modalSrc, /downloadCsv\(/, `${modalRel} must use downloadCsv helper`);
  }

  // MED-05: Sec-Fetch-Site: same-site must be rejected for cookie-authenticated mutations
  const mockReq = {
    method: "POST",
    headers: {
      host: "app.pulsedashboard.co.uk",
      "sec-fetch-site": "same-site",
      cookie: "pulse_session=fake",
    },
  };
  const mockRes = makeMockRes();
  assert.equal(assertTrustedOrigin(mockReq, mockRes), false);
  assert.equal(mockRes._state.statusCode, 403);

  // MED-08: DB internals redacted for non-admins, safe business error preserved
  const redactedPg = sanitizeNonAdminServerErrorMessage(
    'insert or update on table "pulse_outgoings" violates foreign key constraint "fk_x" in supabase'
  );
  assert.equal(redactedPg.toLowerCase().includes("pulse_outgoings"), false);
  assert.equal(redactedPg.toLowerCase().includes("supabase"), false);
  assert.equal(redactedPg.toLowerCase().includes("foreign key"), false);

  const safeBusiness = sanitizeNonAdminServerErrorMessage("Selected month cannot be in the past.");
  assert.equal(safeBusiness, "Selected month cannot be in the past.");

  // MED-07: Duplicate 0044 migration resolved cleanly
  assert.equal(
    fs.existsSync(path.join(ROOT, "supabase/migrations/0044_actual_tax_bills.sql")),
    false,
    "0044_actual_tax_bills.sql collision must not exist"
  );
  assert.equal(
    fs.existsSync(path.join(ROOT, "supabase/migrations/0046_actual_tax_bills.sql")),
    true,
    "0046_actual_tax_bills.sql must exist"
  );
  assert.equal(
    fs.existsSync(path.join(ROOT, "supabase/migrations/0047_security_rls_and_storage_hardening.sql")),
    true,
    "0047_security_rls_and_storage_hardening.sql must exist"
  );

  // LOW-01, LOW-05, & MED-06: No hardcoded dev vault secrets, static ws secret, alert recipient emails, or hardcoded reporting webapp URL
  const serviceFiles = walkDirFiles(path.join(ROOT, "services"), [".js", ".mjs"]);
  for (const file of serviceFiles) {
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const forbiddenLiterals = [
      "pulse_dev_local_vault_key_2026",
      "pulse-local-dev-ws-token-secret",
      "AKfycbzHt00OpXWt8ztCDLC81bnYYUAlbQlAUG6o4fcfH8r5aFGL83j-l39Sd-v4pzJcCSZD",
    ];
    if (rel !== "services/sheetBridge/sheetBridgeProtectionService.js") {
      forbiddenLiterals.push("paul@gothrive.uk");
    }
    for (const forbidden of forbiddenLiterals) {
      assert.equal(src.includes(forbidden), false, `Forbidden hardcoded literal ${forbidden} in ${rel}`);
    }
  }

  // LOW-04: Track 1 git parity audit uses shell-less execFileSync
  const track1Src = fs.readFileSync(path.join(ROOT, "scripts/audit-track1-git-parity-matrix.mjs"), "utf8");
  assert.equal(track1Src.includes("execSync"), false);
  assert.match(track1Src, /execFileSync\("git"/);

  // MED-08: Supported Next.js >=16, React >=19 & locally vendored xlsx tarball
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const nextRange = String(pkg?.dependencies?.next || "");
  const nextMajorMatch = nextRange.match(/(\d+)/);
  assert.ok(nextMajorMatch && Number(nextMajorMatch[1]) >= 16, `Expected next >= 16, found ${nextRange}`);
  for (const reactPkg of ["react", "react-dom"]) {
    const rRange = String(pkg?.dependencies?.[reactPkg] || "");
    const rMajorMatch = rRange.match(/(\d+)/);
    assert.ok(rMajorMatch && Number(rMajorMatch[1]) >= 19, `Expected ${reactPkg} >= 19, found ${rRange}`);
  }
  assert.equal(pkg?.dependencies?.xlsx, "file:./vendor/xlsx-0.20.3.tgz");
  assert.equal(
    fs.existsSync(path.join(ROOT, "vendor/xlsx-0.20.3.tgz")),
    true,
    "Vendored vendor/xlsx-0.20.3.tgz must exist"
  );
});
