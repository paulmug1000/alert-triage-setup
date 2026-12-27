import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { SYSTEM_VERSION } from "../../config/version.js";
import { validateClientGasMirrorParity } from "../../scripts/check-stage-static-guards.mjs";

const APP_ROOT = fs.existsSync(path.join(process.cwd(), "gas-mirrors"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const MIRROR_PATH = path.join(APP_ROOT, "gas-mirrors", "client-Code.gs");
const UPSTREAM_MOBILE_ROOT = path.resolve(APP_ROOT, "..", "pulse-mobile");

function loadGasMirrorSandbox() {
  const code = fs.readFileSync(MIRROR_PATH, "utf8");
  const context = {
    console,
    Math,
    Date,
    String,
    Number,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    parseFloat,
    parseInt,
    isNaN,
    SpreadsheetApp: {
      getActiveSheet: () => ({ expandAllRowGroups() {}, collapseAllRowGroups() {} }),
      getActiveSpreadsheet: () => ({ getSheetByName: () => null }),
      getUi: () => ({ createMenu: () => ({ addItem() {}, addToUi() {} }), alert() {}, ButtonSet: { OK: "OK" } }),
      flush() {},
    },
    CacheService: { getDocumentCache: () => null },
    LockService: { getDocumentLock: () => null },
  };
  vm.createContext(context);
  vm.runInContext(code, context, { filename: "gas-mirrors/client-Code.gs" });
  return context;
}

test("Cat235.1: SYSTEM_VERSION is 3.130 and validateClientGasMirrorParity enforces mirror presence & parity", () => {
  assert.ok(Number(SYSTEM_VERSION) >= 3.130, `Expected SYSTEM_VERSION >= 3.130, got ${SYSTEM_VERSION}`);
  assert.equal(validateClientGasMirrorParity(APP_ROOT).length, 0, "Live gas-mirrors/client-Code.gs must match ../client-GAS-scripts/Code.gs");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-stage10-gas-"));
  try {
    const appDir = path.join(tmpRoot, "pulse-management-system");
    const gasDir = path.join(tmpRoot, "client-GAS-scripts");
    fs.mkdirSync(path.join(appDir, "gas-mirrors"), { recursive: true });
    fs.mkdirSync(gasDir, { recursive: true });

    // Missing mirror
    const missing = validateClientGasMirrorParity(appDir);
    assert.equal(missing.length, 1);
    assert.equal(missing[0].rule, "GAS_MIRROR_MISSING");

    // Drifted mirror when upstream exists
    fs.writeFileSync(path.join(appDir, "gas-mirrors", "client-Code.gs"), "function a() { return 1; }\n", "utf8");
    fs.writeFileSync(path.join(gasDir, "Code.gs"), "function a() { return 2; }\n", "utf8");
    const drifted = validateClientGasMirrorParity(appDir);
    assert.equal(drifted.length, 1);
    assert.equal(drifted[0].rule, "GAS_MIRROR_DRIFT");

    // Standalone checkout (no ../client-GAS-scripts/Code.gs) passes cleanly
    fs.rmSync(gasDir, { recursive: true, force: true });
    assert.equal(validateClientGasMirrorParity(appDir).length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Cat235.2: gas-mirrors/client-Code.gs executes cleanly in node:vm and handles all 11 error tokens safely", () => {
  const ctx = loadGasMirrorSandbox();

  // All 11 spreadsheet error tokens must be detected
  const errorTokens = [
    "#REF!",
    "#ERROR!",
    "#NAME?",
    "#VALUE!",
    "#N/A",
    "#NUM!",
    "#DIV/0!",
    "#NULL!",
    "#CALC!",
    "#SPILL!",
    "#GETTING_DATA",
  ];
  for (const tok of errorTokens) {
    assert.equal(ctx.isSheetErrorToken_(tok), true, `Expected isSheetErrorToken_("${tok}") === true`);
  }
  for (const nonErr of ["#104", "#INV-99", "1250", "", null, 42]) {
    assert.equal(ctx.isSheetErrorToken_(nonErr), false, `Expected isSheetErrorToken_(${JSON.stringify(nonErr)}) === false`);
  }

  const realNote = "{App ID: XERO-1}{Amt: 1000.00}{Status: Authorised}{Rec date: 5-Nov-26}{Pay date: 28-Nov-26}{Description: Acme}";

  // Contractor sync skips #CALC! and #SPILL! without wiping notes
  assert.equal(ctx.computeContractorCellSync_(["Acme", "", "Curr", "Curr"], "Nov-26", "#CALC!", "", realNote).skip, true);
  assert.equal(ctx.computeContractorCellSync_(["Acme", "", "Curr", "Curr"], "Nov-26", "#SPILL!", "", realNote).skip, true);

  // Underflow preserves evaluative formula, snaps static numeric value
  const formulaRes = ctx.computeContractorCellSync_(["Acme", "", "Curr", "Curr"], "Nov-26", 500, "=200+300", realNote);
  assert.equal(formulaRes.skip, false);
  assert.equal(formulaRes.snappedValue, null, "Formula cell must never be overwritten with static snappedValue");

  const staticRes = ctx.computeContractorCellSync_(["Acme", "", "Curr", "Curr"], "Nov-26", 500, "", realNote);
  assert.equal(staticRes.snappedValue, 1000);

  // Making up CoS skips #GETTING_DATA and #CALC!
  assert.equal(ctx.computeMakingUpCosNote_("#GETTING_DATA", "=SUM(G13:G110)", realNote, "Nov-26", ["Curr", "Curr"], false), null);
  assert.equal(ctx.computeMakingUpCosNote_("#CALC!", "=SUM(G13:G110)", realNote, "Nov-26", ["Curr", "Curr"], false), null);
  assert.equal(
    ctx.computeMakingUpCosNote_(
      150,
      "=SUM(G13:G110)",
      "{App ID: PLACE-EXP-Nov-26-Makin-1234}{Amt: 150.00}{Status: }{Rec date: 5-Nov-26}{Pay date: 28-Nov-26}{Description: Placeholder}",
      "Nov-26",
      ["Curr", "Curr"],
      true
    ),
    ""
  );

  // OutgNotes sanitization & idempotent matching
  assert.equal(ctx.sanitizeOutgNotesCell_("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(ctx.sanitizeOutgNotesCell_("+1+2"), "'+1+2");
  assert.equal(ctx.sanitizeOutgNotesCell_("-100"), "'-100");
  assert.equal(ctx.sanitizeOutgNotesCell_("@foo"), "'@foo");
  assert.equal(ctx.sanitizeOutgNotesCell_("'quoted"), "''quoted");
  assert.equal(ctx.outgNotesCellMatches_("'=SUM(A1:A2)", "=SUM(A1:A2)"), true);
  assert.equal(ctx.outgNotesCellMatches_("''quoted", "'quoted"), true);
});

test("Cat235.3: pulse-management-system/.github/workflows/ci.yml is repo-root scoped, Node 22, and enforces npm audit", () => {
  const ciPath = path.join(APP_ROOT, ".github", "workflows", "ci.yml");
  assert.ok(fs.existsSync(ciPath), "Missing pulse-management-system/.github/workflows/ci.yml");
  const ci = fs.readFileSync(ciPath, "utf8");
  assert.equal(/working-directory:\s*pulse-management-system/.test(ci), false, "Repo-root CI must not set working-directory: pulse-management-system");
  assert.ok(ci.includes('node-version: "22"'), "CI must target Node 22");
  assert.ok(ci.includes("npm run verify:stage:offline"));
  assert.ok(ci.includes("npx next build"));
  assert.ok(ci.includes("npm audit --omit=dev --audit-level=high"));
  assert.equal(/continue-on-error:\s*true/.test(ci), false, "npm audit must not be suppressed with continue-on-error");
});

test("Cat235.4: pulse-mobile CI, asset dependency, and iOS/Android WebView crash recovery invariants hold", () => {
  if (!fs.existsSync(UPSTREAM_MOBILE_ROOT)) {
    return;
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(UPSTREAM_MOBILE_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts?.verify, "node scripts/verify-mobile-shell.mjs");
  assert.ok(pkg.devDependencies?.["@resvg/resvg-js"], "@resvg/resvg-js must be declared in pulse-mobile/package.json");

  const mobileCi = fs.readFileSync(path.join(UPSTREAM_MOBILE_ROOT, ".github", "workflows", "mobile-build.yml"), "utf8");
  assert.equal(/working-directory:\s*pulse-mobile/.test(mobileCi), false, "pulse-mobile CI must not set working-directory: pulse-mobile");
  assert.ok(mobileCi.includes("verify-shell:"));
  assert.ok(mobileCi.includes("npm run verify"));

  const swift = fs.readFileSync(path.join(UPSTREAM_MOBILE_ROOT, "ios", "App", "App", "CapacitorView.swift"), "utf8");
  assert.ok(swift.includes("PulseBridgeViewController") && swift.includes("willEnterForegroundNotification"));

  const java = fs.readFileSync(
    path.join(UPSTREAM_MOBILE_ROOT, "android", "app", "src", "main", "java", "uk", "co", "pulsedashboard", "app", "MainActivity.java"),
    "utf8"
  );
  assert.ok(java.includes("onRenderProcessGone") && java.includes("MAX_RECOVERIES_PER_WINDOW"));
});
