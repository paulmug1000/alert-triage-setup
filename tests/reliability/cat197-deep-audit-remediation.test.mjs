/**
 * ============================================================================
 * Cat195: Deep Code & Logic Audit Remediation (Phases 1–4)
 * ============================================================================
 * Regression checks for silent data-integrity, Redis gz64 decoding, redaction,
 * pagination, sequence locks, recalc split-brain, frontend hooks/providers/CSS,
 * bundle-splitting imports, Sheet Bridge/Code.gs, Vercel config, and mobile.
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const ECOSYSTEM_ROOT = path.resolve(ROOT, "..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("Cat195.1: Calc engine preserves employeeAdjustments, Redis lock connects, and superseded runs skip all DB writes", () => {
  const calcSrc = readRel("services/calcEngine/pureRelationalCalcEngine.js");
  // Confirm both narrow DAG and full-load returns include employeeAdjustments
  const matches = calcSrc.match(/^\s*employees,\s*\r?\n\s*employeeAdjustments,\s*\r?\n\s*outgoingItems,/gm) || [];
  assert.ok(matches.length >= 2, `Expected employeeAdjustments in both DAG and full-load returns (found ${matches.length})`);
  assert.ok(calcSrc.includes("await ensureRedisConnected(250)"), "Recalc Redis helpers must ensure Redis connection");

  const runnerSrc = readRel("services/calcEngine/pureRelationalRecalcRunner.js");
  assert.ok(
    runnerSrc.includes("latestDirtySeq > observedDirtySeq") && runnerSrc.includes("if (supersededByNewerRun)"),
    "Superseded recalc runs must check latestDirtySeq and return early without persisting derived tables"
  );
  assert.ok(
    runnerSrc.includes("commTki.key_info_extra?.commissions?.enabled !== true"),
    "Recalc must skip 15-table commission sync when client has commissions disabled"
  );
});

test("Cat195.2: Redis gz64 readers/writers, Senior redaction on type=outgoings, and PostgREST pagination guards", () => {
  const ssrSrc = readRel("services/ssrSession.js");
  assert.ok(ssrSrc.includes("decodeRedisPayload(rawP)") && ssrSrc.includes("decodeRedisPayload(rawPerf)"));

  const portalSrc = readRel("services/portalDataService.js");
  assert.ok(
    portalSrc.includes("encodeRedisPayload(payload)") &&
      portalSrc.includes("decodeRedisPayload(pair[0])") &&
      portalSrc.includes("decodeRedisPayload(raw)"),
    "portalDataService must encode/decode gz64 Redis payloads consistently"
  );

  const keyDataSrc = readRel("pages/api/portal/key-data.js");
  assert.ok(
    keyDataSrc.includes("_restrictedStaffNames") && keyDataSrc.includes("for (const nm of data._restrictedStaffNames || [])"),
    "key-data?type=outgoings must preserve employee names for Senior (Restricted) redaction and strip _restrictedStaffNames"
  );
  assert.ok(keyDataSrc.includes("if (!isOutgoingsOnlyMode && !isNbToFindOnlyMode)"), "key-data must skip salaries.deepDive on slim slices");

  for (const rel of [
    "services/cashAdjustmentsService.js",
    "services/commissionsService.js",
    "services/taxBillsService.js",
    "services/budgetPmaService.js",
  ]) {
    const s = readRel(rel);
    assert.ok(!/\.limit\((?:2000|5000)\)/.test(s), `${rel} must not use PostgREST-truncating .limit(2000|5000)`);
    assert.ok(!/\.range\(\s*0\s*,\s*1999\s*\)/.test(s), `${rel} must not use single-shot .range(0, 1999)`);
  }

  const schemaParserSrc = readRel("scripts/lib/supabaseSchemaParser.mjs");
  assert.ok(schemaParserSrc.includes('"pulse_job_commissions"') && schemaParserSrc.includes('"pulse_cash_adjustment_items"'));
});

test("Cat195.3: Fail-closed accounting pulls, sequence locks, broken signatures/imports, and Sheet Bridge/Code.gs", () => {
  const outAutoSrc = readRel("services/automators/pureOutgoingsAutomatorService.js");
  assert.ok(outAutoSrc.includes("skippedOnPullFailure: true"), "Failed cost-transaction pull must fail closed without wiping Row 300/304/305");

  const plSrc = readRel("services/nativeAccountingPlAndJournalsService.js");
  assert.ok(plSrc.includes("succeededMonths === 0"), "Monthly P&L pull must match Cat23B.21/Rule 14 verbatim tolerance (fail only when all months fail)");

  const tokenSrc = readRel("pages/api/integrations/token.js");
  assert.ok(tokenSrc.includes("isPermanentAuthError") && tokenSrc.includes("isPermanentCloseAuthError"));

  const lockSrc = readRel("services/automators/sequenceLockService.js");
  assert.ok(lockSrc.includes("pulse:seq_lock:") && lockSrc.includes('reason: "already_locked"'));

  const custStatsSrc = readRel("pages/api/portal/customer-payment-stats.js");
  assert.ok(custStatsSrc.includes("upsertTenantKeyInfo(") && custStatsSrc.includes("if (!upRes?.ok)"));

  const bridgeSrc = readRel("services/clientSheetBridgeService.js");
  const retainerGuardSrc = readRel("services/sheetBridge/retainerInboundGuard.js");
  assert.ok(
    retainerGuardSrc.includes('import("../pulseAlertsSchemaStatus.js")'),
    "Retainer guard must import checkPulseAlertsSchemaStatus from pulseAlertsSchemaStatus.js"
  );
  assert.ok(bridgeSrc.includes("const chunkSize = 24;"));

  const committerSrc = readRel("services/sheetBridge/sheetBridgeInboundCommitter.js");
  assert.ok(committerSrc.includes("inboundCellChanges"));

  const codeGs = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "client-GAS-scripts/Code.gs"), "utf8");
  assert.ok(codeGs.includes("Version 1.34") || codeGs.includes("Version 1.33"), "Code.gs version must be bumped to 1.33+");
  assert.ok(codeGs.includes("expectedDisplay") && codeGs.includes("LockService.getDocumentLock()"));
});

test("Cat195.4: Frontend hooks/providers/CSS, bundle splits, Vercel configs, migration 0067, and iOS APNs", () => {
  const focusViews = [
    "components/ExpensesView.jsx",
    "components/InvoicesView.jsx",
    "components/NBToFindView.jsx",
    "components/OutgoingsView.jsx",
    "components/SalariesView.jsx",
    "components/BudgetView.jsx",
    "components/CashEditView.jsx",
    "components/VATView.jsx",
    "components/ViewsScreen.jsx",
    "components/Year0EditView.jsx",
  ];
  for (const rel of focusViews) {
    const src = readRel(rel);
    assert.ok(src.includes("useFocusRevalidate({") && src.includes("client:"), `${rel} must pass { client } options object to useFocusRevalidate`);
  }

  for (const rel of [
    "components/JobsView.jsx",
    "components/CashView.jsx",
    "components/ExpensesView.jsx",
    "components/SalariesView.jsx",
  ]) {
    const src = readRel(rel);
    assert.ok(src.includes("<PulseNotesProvider") && src.includes("clientName="), `${rel} must pass clientName to PulseNotesProvider`);
  }

  const outCss = readRel("components/portal/outgoings/OutgoingsSurfaceAndModals.jsx");
  assert.ok(outCss.includes(":global(.contractors-ignored-pill-desktop)") && outCss.includes(":global(.fy-table-scroll-wrapper::after)"));

  const errBoundary = readRel("components/ErrorBoundary.jsx");
  assert.ok(errBoundary.includes("../utils/sanitizeSpreadsheetTerms"), "ErrorBoundary must import lightweight sanitizeSpreadsheetTerms module");

  const homeView = readRel("components/HomeView.jsx");
  assert.ok(homeView.includes("../utils/formatMoney"), "HomeView must import lightweight formatMoney module");

  const setupSrc = readRel("services/setupService.js");
  assert.ok(!/^import\s.*masterSyncEngine\.js/m.test(setupSrc), "setupService must dynamically import masterSyncEngine");

  const masterSyncSrc = readRel("services/masterSyncEngine.js");
  assert.ok(!/^import\s.*mgmtRepEngine\.js/m.test(masterSyncSrc), "masterSyncEngine must dynamically import mgmtRepEngine");

  for (const rel of [
    "pages/api/pma/btb-tasks.js",
    "pages/api/pma/cross-check.js",
    "pages/api/pma/eom-cross-check.js",
  ]) {
    const src = readRel(rel);
    assert.ok(src.includes("export const config = { maxDuration:"), `${rel} must use Pages Router export const config`);
  }

  const mig0067 = readRel("supabase/migrations/0067_performance_indexes_and_row_alloc_hardening.sql");
  assert.ok(
    mig0067.includes("idx_pulse_notes_job_id_fk") &&
      mig0067.includes("SET search_path = pg_catalog, public") &&
      mig0067.includes("pulse_sheet_bridge_layout_map"),
    "Migration 0067 must add non-partial pulse_notes FK indexes, pin search_path, and check layout_map in pulse_allocate_sheet_rows"
  );

  const appDelegate = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "pulse-mobile/ios/App/App/AppDelegate.swift"), "utf8");
  assert.ok(
    appDelegate.includes("didRegisterForRemoteNotificationsWithDeviceToken") &&
      appDelegate.includes("didFailToRegisterForRemoteNotificationsWithError"),
    "iOS AppDelegate must forward APNs delegate callbacks to Capacitor"
  );

  const pushSrc = readRel("services/mobilePushService.js");
  assert.ok(pushSrc.includes("BadDeviceToken") && pushSrc.includes("DeviceTokenNotForTopic"));
});
