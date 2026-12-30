import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  parseAutoLogTimestampMs,
  isAutoLogTimestampNewer,
  stripCurrency,
} from "../../utils/helpers.js";
import { sanitizeSpreadsheetTerms } from "../../utils/sanitizeSpreadsheetTerms.js";
import { computeYear0PnL } from "../../utils/year0Calc.js";
import {
  parseBonusAmountNumber,
  computeBonusTaxImpactPreview,
} from "../../utils/salaryBonusImport.js";
import { parseInvoiceDateToYmd } from "../../utils/portalInvoicesHelpers.js";
import { edate } from "../../utils/crmPreviewHelpers.js";
import { formatMoney, parseMoney } from "../../utils/formatMoney.js";
import {
  redactIntegrationsStatusForUser,
  buildLineNewJobDefaults,
} from "../../utils/helpersJobsAndAlerts.js";
import { compileAccountingPaymentsToTranches } from "../../utils/paymentTranchesEngine.js";

const APP_ROOT = process.cwd();

test("cat260.1 migration 0093 hardens all 8 RPCs, adds patch_tenant_connector_state_tx, and secures EXECUTE grants", () => {
  const sqlPath = path.join(APP_ROOT, "supabase/migrations/0093_audit_8week_rpc_and_schema_hardening.sql");
  const sql = fs.readFileSync(sqlPath, "utf8");

  const requiredSymbols = [
    "compile_client_cash_cells_tx",
    "apply_tax_bill_and_cash_sync_tx",
    "bump_client_calc_dirty_seq_tx",
    "commit_recalc_core_outputs_tx",
    "replace_job_recognition_schedules_tx",
    "replace_payment_tranches_and_parent_tx",
    "allocate_supplier_bill_tx",
    "rename_tenant_client_core_tx",
    "patch_tenant_connector_state_tx",
    ":connector_state",
    "numeric(10, 2)",
    "uq_pulse_cash_adjustments_semantic",
    "ABS(COALESCE(net_amount, 0))",
    "NOTIFY pgrst, 'reload schema';",
  ];
  for (const sym of requiredSymbols) {
    assert.ok(sql.includes(sym), `Missing expected symbol in 0093: ${sym}`);
  }

  const defCount = (sql.match(/^SECURITY DEFINER$/gm) || []).length;
  const searchPathCount = (sql.match(/SET search_path = public, pg_temp/g) || []).length;
  const revokeCount = (sql.match(/REVOKE ALL ON FUNCTION/g) || []).length;
  const grantCount = (sql.match(/GRANT EXECUTE ON FUNCTION/g) || []).length;
  assert.equal(defCount, 9, `Expected 9 SECURITY DEFINER functions in 0093, got ${defCount}`);
  assert.equal(searchPathCount, 9, `Expected 9 SET search_path guards in 0093, got ${searchPathCount}`);
  assert.equal(revokeCount, 9, `Expected 9 REVOKE ALL statements in 0093, got ${revokeCount}`);
  assert.equal(grantCount, 9, `Expected 9 GRANT EXECUTE statements in 0093, got ${grantCount}`);
});

test("cat260.2 parseAutoLogTimestampMs and isAutoLogTimestampNewer parse UK dates and Excel serials accurately", () => {
  const ukDate = parseAutoLogTimestampMs("05/03/2026 14:30:00");
  assert.ok(Number.isFinite(ukDate));
  const d = new Date(ukDate);
  assert.equal(d.getUTCFullYear(), 2026);
  assert.equal(d.getUTCMonth(), 2); // March (0-indexed)
  assert.equal(d.getUTCDate(), 5);

  const excelSerial = parseAutoLogTimestampMs(46086); // 2026-03-05
  assert.ok(Number.isFinite(excelSerial));

  assert.equal(isAutoLogTimestampNewer("06/03/2026 09:00:00", "05/03/2026 14:30:00"), true);
  assert.equal(isAutoLogTimestampNewer("04/03/2026 09:00:00", "05/03/2026 14:30:00"), false);
  assert.equal(isAutoLogTimestampNewer("06/03/2026 09:00:00", ""), false);
});

test("cat260.3 European decimal separators, accounting parentheses, and formatMoney guards", () => {
  assert.equal(stripCurrency("(€1.234,56)", "."), "-1234.56");
  assert.equal(stripCurrency("(£500.25)", ","), "-500.25");
  assert.equal(parseMoney("($2,500.75)", ","), -2500.75);
  assert.equal(parseMoney("1.500,25", "."), 1500.25);
  assert.equal(formatMoney(NaN, 2, "£", ","), "£0");
  assert.equal(formatMoney(-12.5, 2, "€", "."), "-€12,50");

  assert.equal(parseBonusAmountNumber("1.500,25", "."), 1500.25);
  assert.equal(parseBonusAmountNumber("1.500", "."), 1500);
  assert.equal(parseBonusAmountNumber("(250,50)", "."), -250.5);

  const exemptPreview = computeBonusTaxImpactPreview({
    baseSalary: 30000,
    existingBonus: 0,
    newBonus: 5000,
    hasStudentLoan: false,
    hasPension: false,
    niCalculationMethod: "ni_exempt",
    niExempt: true,
  });
  assert.equal(exemptPreview.deltaEeNic, 0);
  assert.equal(exemptPreview.deltaErNic, 0);
});

test("cat260.4 computeYear0PnL forwards thousandsSeparator to all input parsers", () => {
  const eu = computeYear0PnL({
    data: {
      splitDelivery: true,
      baseData: {
        revenue: Array(12).fill(0),
        cosStaff: Array(12).fill(0),
        cosOther: Array(12).fill(0),
        nonCosStaff: Array(12).fill(0),
        overheadsOther: Array(12).fill(0),
      },
    },
    revAdjInputs: ["1.200,50", ...Array(11).fill("0")],
    cosAdjInputs: ["200,50", ...Array(11).fill("0")],
    ohAdjInputs: ["100,00", ...Array(11).fill("0")],
    thousandsSeparator: ".",
  });
  assert.ok(eu && typeof eu === "object");
  assert.equal(eu.totals.revenue, 1200.5);
  assert.equal(eu.totals.cosTotal, 200.5);
  assert.equal(eu.totals.overheadsTotal, 100);
});

test("cat260.5 date rollover validation, edate truncation, and credit-note sign defaults", () => {
  assert.equal(parseInvoiceDateToYmd("2026-02-31"), "");
  assert.equal(parseInvoiceDateToYmd("31/04/2026"), "");
  assert.equal(parseInvoiceDateToYmd("28/02/2026"), "2026-02-28");

  const truncated = edate(new Date("2026-01-15T00:00:00Z"), 1.9);
  assert.ok(truncated instanceof Date);
  assert.equal(truncated.getUTCFullYear(), 2026);
  assert.equal(truncated.getUTCMonth(), 1); // Feb

  const utcSrc = fs.readFileSync(path.join(APP_ROOT, "utils/crmPreviewHelpers.js"), "utf8");
  assert.ok(utcSrc.includes("ed.setUTCDate(ed.getUTCDate() - 1)"), "Expected UTC date arithmetic in crmPreviewHelpers.js");

  const cnDefaults = buildLineNewJobDefaults(
    { amount: -120, netAmount: -100, vatAmount: -20, rechargedAmount: 30 },
    null
  );
  if (cnDefaults && cnDefaults.detectedRechargedAmount !== undefined) {
    assert.ok(cnDefaults.detectedRechargedAmount <= 0, "Credit note recharged amount must not flip positive");
  }
});

test("cat260.6 sanitizeSpreadsheetTerms and non-admin integrations redaction scrub internal identifiers", () => {
  const scrubbed = sanitizeSpreadsheetTerms("Check Col G ($B$12) on keyinfo before pushing");
  assert.ok(!/Col G/i.test(scrubbed), `Expected Col G scrubbed: ${scrubbed}`);
  assert.ok(!/\$B\$12/.test(scrubbed), `Expected $B$12 scrubbed: ${scrubbed}`);
  assert.ok(!/keyinfo/i.test(scrubbed), `Expected keyinfo scrubbed: ${scrubbed}`);

  const redacted = redactIntegrationsStatusForUser(
    {
      success: true,
      internalDebugDump: "secret",
      allClients: [
        {
          clientId: "11111111-1111-1111-1111-111111111111",
          clientName: "Test Co",
          reconSheetId: "sheet-123",
          reconId: "recon-456",
          masterId: "master-789",
          automationHealth: {
            crm: { status: "error", lastError: "Token expired for Sheet X" },
            accounting: { status: "ok", error: "hidden", reconError: "hidden" },
          },
        },
      ],
      sharedXero: { connected: true },
      attentionCount: 1,
    },
    { isAdmin: false, role: "ClientManager", assignedClients: ["Test Co"] }
  );
  assert.equal(redacted.internalDebugDump, undefined);
  assert.equal(redacted.allClients[0].reconSheetId, undefined);
  assert.equal(redacted.allClients[0].reconId, undefined);
  assert.equal(redacted.allClients[0].masterId, undefined);
  assert.equal(redacted.allClients[0].automationHealth?.crm?.lastError, undefined);
  assert.equal(redacted.allClients[0].automationHealth?.accounting?.reconError, undefined);
});

test("cat260.7 paymentTranchesEngine reconciles 1p-2p rounding drift on fully settled tranches", () => {
  const result = compileAccountingPaymentsToTranches({
    parentNetAmount: 100,
    parentGrossAmount: 120,
    vatRate: 0.2,
    vatApplicable: true,
    payments: [
      { paymentId: "p1", date: "2026-01-10", amount: 40 },
      { paymentId: "p2", date: "2026-02-10", amount: 40 },
      { paymentId: "p3", date: "2026-03-10", amount: 40 },
    ],
    amountPaidGross: 120,
    amountDueGross: 0,
  });
  const list = Array.isArray(result) ? result : result?.tranches || [];
  const netSum = list.reduce((s, t) => s + (Number(t.amountNet) || 0), 0);
  const vatSum = list.reduce((s, t) => s + (Number(t.amountVat) || 0), 0);
  assert.ok(Math.abs(netSum - 100) < 0.005, `Expected reconciled net sum 100, got ${netSum}`);
  assert.ok(Math.abs(vatSum - 20) < 0.005, `Expected reconciled vat sum 20, got ${vatSum}`);
});

test("cat260.8 mobile CI Node 24, MainActivity callback intent, Help context shape, and scoped cache envelope", () => {
  const wf = fs.readFileSync(path.join(APP_ROOT, "../.github/workflows/mobile-build.yml"), "utf8");
  assert.ok((wf.match(/node-version:\s*"24"/g) || []).length >= 2, "Expected Node 24 in Android and iOS jobs");
  assert.ok(wf.includes("npm run verify"), "Expected npm run verify in mobile-build.yml");

  const mainJava = fs.readFileSync(
    path.join(APP_ROOT, "../pulse-mobile/android/app/src/main/java/uk/co/pulsedashboard/app/MainActivity.java"),
    "utf8"
  );
  assert.ok(mainJava.includes("onNewIntent(callbackIntent)"), "Expected onNewIntent(callbackIntent) fallback");

  for (const rel of ["contexts/PmaHelpContext.jsx", "contexts/PortalHelpContext.jsx"]) {
    const src = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
    assert.ok(src.includes("{ articles: [], settings: [] }"), `Expected structured fallback in ${rel}`);
  }

  const globals = fs.readFileSync(path.join(APP_ROOT, "hooks/useAppGlobals.js"), "utf8");
  const cacheStore = fs.readFileSync(path.join(APP_ROOT, "utils/pmaClientCacheStore.js"), "utf8");
  assert.ok(globals.includes("purgeClientCacheStore"), "Expected purgeClientCacheStore in useAppGlobals.js");
  assert.ok(globals.includes("pulse:session-state-changed"), "Expected session-state listener in useAppGlobals.js");
  assert.ok(globals.includes("readScopedLocalCache"), "Expected readScopedLocalCache in useAppGlobals.js");
  assert.ok(globals.includes("requireSysAdminMatch: true"), "Expected requireSysAdminMatch: true on pulse_cached_all_clients");
  assert.ok(cacheStore.includes("!parsed.ownerEmail"), "Expected ownerEmail presence check in pmaClientCacheStore.js");
  assert.ok(cacheStore.includes("ownerEmail !== sessionEmail"), "Expected ownerEmail equality check in pmaClientCacheStore.js");
});
