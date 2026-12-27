import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const { buildSafeAttachmentHeaders_ } = await import("../../services/expenseDetailsService.js");
const { applyAlertRemovalToTriageData } = await import("../../services/alertState.js");
const { isOAuthReconnectError, refreshWithConcurrencyLock } = await import("../../services/vaultService.js");
const { redisClient } = await import("../../services/redisClient.js");

test("P0-9e: buildSafeAttachmentHeaders_ produces pure ASCII HTTP headers + RFC 5987 UTF-8 filename for non-ASCII names", () => {
  const raw = 'Facture — Café €120 ’26\r\n"test".pdf';
  const hInline = buildSafeAttachmentHeaders_(raw, "inline", true);
  assert.match(hInline.contentDisposition, /^inline; filename="[^"]+"; filename\*=UTF-8''/);
  assert.ok(/^[\x20-\x7e]+$/.test(hInline.contentDisposition), "Content-Disposition must be pure printable ASCII");
  assert.ok(/^[\x20-\x7e]+$/.test(hInline.headerFilename), "X-Pulse-Attachment-Filename must be pure printable ASCII");
  assert.ok(!hInline.headerFilename.includes("\r") && !hInline.headerFilename.includes("\n"));

  const hAttach = buildSafeAttachmentHeaders_("Rechnung_März.pdf", "inline", false);
  assert.ok(hAttach.contentDisposition.startsWith('attachment; filename="Rechnung_M_rz.pdf"; filename*=UTF-8\'\'Rechnung_M%C3%A4rz.pdf'));

  for (const route of ["pages/api/portal/expense-attachment.js", "pages/api/pma/expense-attachment.js"]) {
    const src = readRel(route);
    assert.ok(src.includes("buildSafeAttachmentHeaders_("), `${route} must use buildSafeAttachmentHeaders_`);
  }
});

test("P0-6: refreshWithConcurrencyLock refuses unlocked fallback on contention and contention never marks reconnect_required", async () => {
  const contentionErr = new Error('OAuth token refresh already in progress for "xero:shared"; retry shortly.');
  contentionErr.code = "TOKEN_REFRESH_CONTENTION";
  contentionErr.retryable = true;
  assert.equal(isOAuthReconnectError(contentionErr), false, "Contention error must never trigger reconnect_required");

  // Patch redisClient to simulate another worker holding the lock forever (without hitting live Redis)
  const origIsOpen = Object.getOwnPropertyDescriptor(redisClient, "isOpen");
  const origSet = redisClient.set;
  const origGet = redisClient.get;
  const origDel = redisClient.del;
  const origEval = redisClient.eval;

  let refreshCalled = false;
  let waitAttempts = 0;
  try {
    Object.defineProperty(redisClient, "isOpen", { configurable: true, get: () => true });
    redisClient.set = async () => null; // lock always held by another worker
    redisClient.get = async () => null;
    redisClient.del = async () => 0;
    redisClient.eval = async () => 0;

    // Speed up sleep for unit test by checking source or temporarily stubbing global setTimeout
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, _ms, ...args) => origSetTimeout(fn, 0, ...args);
    try {
      await assert.rejects(
        () =>
          refreshWithConcurrencyLock(
            "xero:shared-test-lock",
            async () => {
              refreshCalled = true;
              return { accessToken: "should-not-run", expiresIn: 1800 };
            },
            async () => {
              waitAttempts++;
              return null;
            }
          ),
        (err) => err?.code === "TOKEN_REFRESH_CONTENTION" && err?.retryable === true
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    assert.equal(refreshCalled, false, "refreshFn must NEVER execute unlocked after lock wait timeout");
    assert.ok(waitAttempts >= 60, `Expected full spin-wait before contention error, saw ${waitAttempts}`);
  } finally {
    if (origIsOpen) Object.defineProperty(redisClient, "isOpen", origIsOpen);
    else delete redisClient.isOpen;
    redisClient.set = origSet;
    redisClient.get = origGet;
    redisClient.del = origDel;
    redisClient.eval = origEval;
  }

  const notifierSrc = readRel("services/dailyAlertsNotifier.js");
  assert.ok(
    notifierSrc.includes('st === "reconnect_required"'),
    "dailyAlertsNotifier health check must detect reconnect_required Vault status"
  );
});

test("P0-10: dailyAlertsNotifier no longer dispatches retired client_calc_part or legacy calcShardA workers", () => {
  const notifierSrc = readRel("services/dailyAlertsNotifier.js");
  assert.ok(!notifierSrc.includes("calcShardA"), "Legacy 2-shard calcShardA must be removed");
  assert.ok(
    !notifierSrc.includes('suiteGroup: "client_calc_part"'),
    "Retired client_calc_part HTTP shards must no longer be dispatched in Stage 6"
  );
  assert.ok(
    notifierSrc.includes('if (suiteGroup === "client_calc_part") {\n    return { suiteGroup, suiteFailures, report: { results: [] } };'),
    "client_calc_part remains a backward-compatible no-op in runParityMonitorWorkerSuite"
  );
});

test("P0-5: /api/portal/notes enforces expectedClientName cross-client note binding across all mutations", () => {
  const svcSrc = readRel("services/pulseNotesService.js");
  assert.ok(svcSrc.includes("expectedClientName"), "pulseNotesService must accept expectedClientName");
  assert.ok(
    svcSrc.includes("Access denied: note does not belong to this workspace."),
    "fetchAuthorizedNote must reject cross-client noteId access"
  );
  const apiSrc = readRel("pages/api/portal/notes.js");
  for (const fn of ["addPulseNoteReply", "setPulseNoteStatus", "editPulseNote", "deletePulseNote"]) {
    const idx = apiSrc.indexOf(fn + "(");
    assert.ok(idx > 0, `Missing ${fn} call in /api/portal/notes`);
    const callSlice = apiSrc.slice(idx, idx + 260);
    assert.ok(
      callSlice.includes("expectedClientName: verifiedClientName"),
      `${fn} must receive expectedClientName: verifiedClientName`
    );
  }
});

test("P0-8a: client-scoped alert removal prevents cross-client rowIndex / sheet-row collisions", () => {
  const data = {
    alerts: [
      { clientName: "Client A", sheetName: "InvComp", rowNumber: 12, flagType: "invoice" },
      { clientName: "Client B", sheetName: "InvComp", rowNumber: 12, flagType: "invoice" },
    ],
    noActionAlerts: [],
    proactiveAlerts: [
      { clientName: "Client A", rowIndex: 42, alertKey: "k-a-42" },
      { clientName: "Client B", rowIndex: 42, alertKey: "k-b-42" },
    ],
    totalAlerts: 2,
  };

  const res = applyAlertRemovalToTriageData(data, ["Client A:::InvComp-12", "Client A:::row:42"]);
  assert.equal(res.removedCount, 2);
  assert.equal(data.alerts.length, 1);
  assert.equal(data.alerts[0].clientName, "Client B");
  assert.equal(data.proactiveAlerts.length, 1);
  assert.equal(data.proactiveAlerts[0].clientName, "Client B");

  const hookSrc = readRel("hooks/useTriageEngine.js");
  assert.ok(
    hookSrc.includes("if (cName) set.add(`row:${cName}:::${rIdx}`);\n      else set.add(`row:${rIdx}`);") ||
      hookSrc.includes("if (cName) set.add(`row:${cName}:::${rIdx}`);\r\n      else set.add(`row:${rIdx}`);"),
    "useTriageEngine must never emit unscoped row:${rIdx} when clientName is known"
  );
});

test("P0-3, P0-8b/c/d, P0-9: Portal & PMA hotfixes invariants hold in source", () => {
  // P0-3: MonthView keeps Other expenses - delivery on i === 12
  const monthSrc = readRel("components/portal/MonthView.jsx");
  assert.ok(
    monthSrc.includes('lowerLabel !== "other expenses - delivery"'),
    "MonthView must not hide Other expenses - delivery when splitEnabled is active"
  );

  // P0-8b: GlobalSettingsView does not re-fetch on activeTaxYear switch
  const gsSrc = readRel("components/GlobalSettingsView.jsx");
  assert.ok(gsSrc.includes("activeTaxYearRef"), "GlobalSettingsView must read activeTaxYear via ref");
  assert.ok(!gsSrc.includes("[effectiveIsAdmin, activeTaxYear]"), "activeTaxYear must not be in loadGlobalSettings deps");

  // P0-8c: PortalOutgoingsView + pages/portal/index.jsx preserve edits & invalidate stale slices
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(outSrc.includes("if (!inlineContractorEditRef.current && !isEditing)"), "PortalOutgoingsView must guard active edits");
  const portalIdxSrc = readRel("pages/portal/index.jsx");
  assert.ok(portalIdxSrc.includes("isEditingInput || hasOpenDialog"), "Portal 60s poll must skip while editing or modal open");

  // P0-8d: Expense & CRM pure automators resolve relational config via resolvePureAutomatorConfig
  const expAutoSrc = readRel("services/automators/pureExpenseAutomatorService.js");
  assert.ok(expAutoSrc.includes("resolvePureAutomatorConfig(repo,") || expAutoSrc.includes("resolvePureAutomatorConfig(repo)"));
  const crmAutoSrc = readRel("services/automators/pureCrmAutomatorService.js");
  assert.ok(crmAutoSrc.includes("resolvePureAutomatorConfig(repo,"));

  // P0-9a: SnoozedAlertsTabView safe note date formatting & triageSweepService timestamp/text schema
  const sweepSrc = readRel("services/triageSweepService.js");
  assert.ok(!sweepSrc.includes("detected again on sheet"), "triageSweepService must not emit sheet term in auto-reopen note");
  assert.ok(sweepSrc.includes("timestamp: detectedAtIso"), "triageSweepService auto-reopen note must emit timestamp");
  const helpersSrc = readRel("utils/helpers.js");
  assert.ok(helpersSrc.includes("export function formatAlertNoteDate("), "utils/helpers must export formatAlertNoteDate");
  const snoozedSrc = readRel("components/alerts/SnoozedAlertsTabView.jsx");
  assert.ok(snoozedSrc.includes("formatAlertNoteDate("), "SnoozedAlertsTabView must use formatAlertNoteDate");
  assert.ok(snoozedSrc.includes("sanitizeSpreadsheetTerms(stripRowInfo("), "SnoozedAlertsTabView must sanitize alert text for non-admins");

  // P0-9b: Portal budget empty state & BudgetView/BudgetVarianceView check order
  const budgetApiSrc = readRel("pages/api/portal/budget.js");
  assert.ok(budgetApiSrc.includes("data: {\n          hasBudget: false,") || budgetApiSrc.includes("data: {\r\n          hasBudget: false,"));
  for (const bv of ["components/portal/BudgetView.jsx", "components/portal/BudgetVarianceView.jsx"]) {
    const src = bv === "components/portal/BudgetView.jsx"
      ? readRel(bv) + "\n" + readRel("components/BudgetView.jsx")
      : readRel(bv);
    const emptyIdx = src.indexOf("data.hasBudget === false");
    const skelIdx = src.indexOf("return <BudgetSkeleton />;");
    assert.ok(emptyIdx > 0 && skelIdx > emptyIdx, `${bv} must check hasBudget === false before BudgetSkeleton`);
    assert.ok(!src.includes("Try Again"), `${bv} must use sentence case "Try again"`);
  }

  // P0-9c: PerformanceYTDView CSV uses getYtdRowDisplay
  const ytdSrc = readRel("components/portal/PerformanceYTDView.jsx");
  assert.ok(ytdSrc.includes("getYtdRowDisplay(r, { forCsv: true })"), "YTD CSV must compute percentage row totals");

  // P0-9d: Pipedrive update_time mapped
  const crmPullSrc = readRel("services/nativeCrmPullService.js");
  assert.ok(crmPullSrc.includes("update_time: deal.update_time,"), "Pipedrive deal object must include update_time");

  // P0-9f: userPermissions empty string filter fixed
  const permSrc = readRel("services/userPermissions.js");
  assert.ok(!permSrc.includes("Boolean && (c =>"), "Broken Boolean && fn operator precedence must be removed");
  assert.ok(permSrc.includes("Boolean(c) && c !== \"*\""));

  // P0-9h: CashEditView sticky section headers & hidden literal VAT / duplicate section rows
  const cashEditSrc = readRel("components/CashEditView.jsx");
  assert.ok(cashEditSrc.includes('cleanRowLbl === "excluding pipeline"') && cashEditSrc.includes('cleanRowLbl === "vat"'));

  // P0-7: Excel secret not written to KeyInfo!X35 & stored in Vault
  const excelSrc = readRel("services/excelIntegrationService.js");
  assert.ok(!excelSrc.includes('range: "KeyInfo!X35"'), "Plaintext secret must not be written to KeyInfo!X35");
  const testSourceSrc = readRel("pages/api/integrations/test-source.js");
  assert.ok(testSourceSrc.includes("vaultAzureSecret || clientSecret"), "test-source must read azureClientSecret from Vault");
});

test("P0-11: Automator sequences pass skipComparisonRecompute: true to inner pulls/sub-steps", () => {
  const accPull = readRel("services/nativeAccountingPullService.js");
  const crmPull = readRel("services/nativeCrmPullService.js");
  const outSync = readRel("services/nativeOutgoingsSyncService.js");
  const invAuto = readRel("services/automators/pureInvoiceAutomatorService.js");
  const expAuto = readRel("services/automators/pureExpenseAutomatorService.js");
  const crmAuto = readRel("services/automators/pureCrmAutomatorService.js");

  assert.ok(accPull.includes("skipComparisonRecompute = false"));
  assert.ok(crmPull.includes("skipComparisonRecompute = false"));
  assert.ok(outSync.includes("skipComparisonRecompute = false"));
  assert.ok(invAuto.includes("skipComparisonRecompute: true"));
  assert.ok(expAuto.includes("skipComparisonRecompute: true"));
  assert.ok(crmAuto.includes("skipComparisonRecompute: true"));
});

test("P0-12: Migration 0033 drops 14 redundant indexes and adds hot-path + FK indexes", () => {
  const sql = readRel("supabase/migrations/0033_phase0_index_hygiene.sql");
  const dropped = [
    "idx_pulse_job_monthly_rollups_client_id",
    "idx_pulse_job_monthly_rollups_client_month",
    "idx_pulse_year0_lines_client_id",
    "idx_pulse_financial_statements_client_type",
    "idx_pulse_financial_statements_client_type_row",
    "idx_pulse_vat_schedules_client_id",
    "idx_pulse_vat_schedules_client_row",
    "idx_pulse_cashflow_lines_client_id",
    "idx_pulse_cashflow_lines_client_row",
    "idx_pulse_cash_bank_balances_client",
    "idx_pulse_client_tab_blueprints_client_id",
    "idx_pulse_master_comparisons_client_id",
    "idx_bank_recon_periods_client_id_month",
    "idx_bank_recon_items_client_id_month",
  ];
  for (const idx of dropped) {
    assert.ok(sql.includes(`DROP INDEX IF EXISTS public.${idx};`), `Missing drop for ${idx}`);
  }
  for (const created of [
    "idx_pulse_automation_logs_client_seq",
    "idx_pulse_job_invoices_client_id_id",
    "idx_pulse_job_expenses_client_id_id",
    "idx_pulse_notes_client_id_id",
    "idx_pulse_discrepancies_client_side",
    "idx_pulse_discrepancies_job_invoice_id",
  ]) {
    assert.ok(sql.includes(`CREATE INDEX IF NOT EXISTS ${created}`), `Missing create for ${created}`);
  }
});
