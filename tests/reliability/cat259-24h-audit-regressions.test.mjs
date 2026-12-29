/**
 * Cat259: Regression tests for the 2026-12-29 24-hour deep audit fixes
 * across all 5 workstreams:
 *   Suite 1 — Auth, MFA, sessions & PMA routing
 *   Suite 2 — Vault, broker lock & multi-provider accounting parity
 *   Suite 3 — CRM connectors, source picker, OAuth callbacks & badge counts
 *   Suite 4 — Credit-note tranches, automators, recalc lock, setup alerts & Pulse Notes
 *   Suite 5 — Mobile Capacitor OAuth bridge, StatusBar & safe-area modal contracts
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MOBILE_ROOT = path.resolve(ROOT, "../pulse-mobile");

const readRepo = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const { verifyTotpCode, generateTotpSecret, computeTotpCode } = await import("../../services/totpUtils.js");
const { validatePasswordStrength } = await import("../../utils/passwordPolicy.js");
const { renderQrCodeSvg } = await import("../../utils/qrCodeSvg.js");
const { normalizeFreeAgentResourceUrl } = await import("../../services/freeagentService.js");
const { hasLinkedCrmSourceConfig } = await import("../../services/crmSourcePickerService.js");
const { calculateIntegrationsAttentionCount } = await import("../../utils/integrationsBadge.js");
const { isClientRecordInSetupMode } = await import("../../services/masterSyncEngine.js");
const { runPureUpdatePartPaidInvoicesDirect } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { runPureUpdatePartPaidExpensesDirect } = await import("../../services/automators/pureExpenseAutomatorService.js");
const { makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");

function makeMinimalRepo({
  clientId,
  clientName = "Audit Co",
  accountingTool = "Xero",
  confirmedJobs = [],
  invoicesByJob = new Map(),
  expensesByJob = new Map(),
  accountingInvoices = [],
  accountingDirectCosts = [],
  initialTranches = [],
}) {
  const tranchesByKey = new Map();
  for (const t of initialTranches) {
    const pId =
      t.domain === "ar_invoice"
        ? t.job_invoice_id
        : t.domain === "ap_job_expense"
          ? t.job_expense_id
          : t.contractor_entry_id;
    const k = `${t.domain}::${pId}`;
    if (!tranchesByKey.has(k)) tranchesByKey.set(k, []);
    tranchesByKey.get(k).push({ ...t });
  }
  return {
    clientId,
    clientName,
    paymentTranchesReady: true,
    tenantKeyInfo: {
      vat_rate: 0.2,
      accounting_tool: accountingTool,
      fy_start_date: "2026-04-01",
      key_info_extra: {},
      automation_config: {},
    },
    masterBundle: {
      config: {
        jnl_headers: [],
        inv_headers: [],
        inv_app_list_meta: { headerRows: [["", "", "", "", "", "Full"]] },
      },
      accountingDirectCosts,
      accountingInvoices,
    },
    confirmedJobs,
    pipelineJobs: [],
    outgoingItems: [],
    contractorEntries: [],
    seriesById: new Map(),
    keyInfoGrid: Array.from({ length: 60 }, () => new Array(50).fill("")),
    alertGrid: Array.from({ length: 120 }, () => new Array(60).fill("")),
    getExpensesForJob: (jobId) => expensesByJob.get(jobId) || [],
    getInvoicesForJob: (jobId) => invoicesByJob.get(jobId) || [],
    getPeriodsForJob: () => [],
    upsertExpense(exp) {
      const list = expensesByJob.get(exp.job_id) || [];
      const idx = list.findIndex((e) => e.id === exp.id);
      if (idx >= 0) list[idx] = exp;
      else list.push(exp);
      expensesByJob.set(exp.job_id, list);
    },
    removeExpense(jobId, expId) {
      expensesByJob.set(jobId, (expensesByJob.get(jobId) || []).filter((e) => e.id !== expId));
    },
    syncExpenseRawCells(exp) {
      exp.raw_cells = [exp.description, exp.amount, exp.vat_applicable, exp.received_date, exp.days_to_pay, exp.status, exp.external_app_id];
    },
    upsertInvoice(inv) {
      const list = invoicesByJob.get(inv.job_id) || [];
      const idx = list.findIndex((i) => i.id === inv.id);
      if (idx >= 0) list[idx] = inv;
      else list.push(inv);
      invoicesByJob.set(inv.job_id, list);
    },
    removeInvoice(jobId, invId) {
      invoicesByJob.set(jobId, (invoicesByJob.get(jobId) || []).filter((i) => i.id !== invId));
    },
    syncInvoiceRawCells(inv) {
      inv.raw_cells = [inv.amount, inv.invoice_ref, inv.send_date, inv.days_to_pay, inv.status];
    },
    upsertJob() {},
    markJobTabDirty() {},
    markOutgoingItemsDirty() {},
    getTranchesForParent(domain, parentId) {
      return (tranchesByKey.get(`${domain}::${parentId}`) || []).map((t) => ({ ...t }));
    },
    setTranchesForParent(domain, parentId, rows) {
      tranchesByKey.set(`${domain}::${parentId}`, rows.map((r) => ({ ...r })));
    },
    getYmForColIdx: () => "2026-12",
  };
}

test("Cat259.1: Auth, MFA, password policy, QR sanitization & logout trust cookie clearing", () => {
  // TOTP window: 0 must strictly reject adjacent step
  const secret = generateTotpSecret();
  const baseMs = 1_760_000_000_000;
  const curStep = Math.floor(baseMs / 30_000);
  const curCode = computeTotpCode(secret, curStep);
  const prevCode = computeTotpCode(secret, curStep - 1);
  assert.equal(verifyTotpCode(secret, curCode, { nowMs: baseMs, window: 0 }).valid, true);
  assert.equal(verifyTotpCode(secret, prevCode, { nowMs: baseMs, window: 0 }).valid, false);

  // Word-boundary check so short name "Sam" does not block unrelated word "sesame"
  const pwRes = validatePasswordStrength("Open$Sesame99!Rocket", { email: "sam@example.com", name: "Sam" });
  assert.equal(pwRes.valid, true);

  // QR SVG rejects non-hex CSS injection colors
  assert.throws(() => renderQrCodeSvg("otpauth://totp/Pulse:u@e.co?secret=JBSWY3DPEHPK3PXP", { fgColor: "red;background:url(x)" }));

  // Transient auth params include reset_token & next
  const portalUrlSrc = readRepo("utils/portalUrlState.js");
  assert.match(portalUrlSrc, /"reset_token"/);
  assert.match(portalUrlSrc, /"next"/);

  // Both logout endpoints clear MFA trust cookie
  assert.match(readRepo("pages/api/auth/logout.js"), /clearMfaTrustCookie/);
  assert.match(readRepo("pages/api/triage.js"), /clearMfaTrustCookie/);
});

test("Cat259.2: Vault, FreeAgent URL normalization & Sage multi-business safety contracts", () => {
  assert.equal(
    normalizeFreeAgentResourceUrl("https://api.sandbox.freeagent.com/v2/invoices/123?view=all#top"),
    "https://api.freeagent.com/v2/invoices/123"
  );
  const sageCb = readRepo("pages/api/integrations/sage/callback.js");
  assert.match(sageCb, /tenant_selection_required/);
  assert.match(sageCb, /availableBusinesses\.length > 1 && !matchedExistingBiz/);

  const setTenant = readRepo("pages/api/integrations/set-tenant.js");
  assert.match(setTenant, /cleanTool === "sage" && !isTenantAllowed\(availableFromRecord\)/);
  assert.match(setTenant, /assertSetupClientSheetBinding\(sessionUser/);
  assert.match(setTenant, /if \(!isAdmin && !resolvedClientKey\)/);

  const compSrc = readRepo("services/relationalComparisonEngine.js");
  assert.match(compSrc, /gsEq\(accountingSystem, "FreeAgent"\) \|\| gsEq\(accountingSystem, "Sage"\)/);
});

test("Cat259.3: CRM HubSpot filter regression, date-only TZ safety, OAuth callbacks & badge count", () => {
  // HubSpot must not apply Pipedrive pipeline_id filter
  const crmPull = readRepo("services/nativeCrmPullService.js");
  const hsStart = crmPull.indexOf("async function fetchHubSpotCrm_");
  const pdStart = crmPull.indexOf("async function fetchPipedriveCrm_");
  assert.ok(hsStart > 0 && pdStart > hsStart);
  assert.equal(crmPull.slice(hsStart, pdStart).includes("pipedrivePipelineFilter"), false);
  assert.equal(crmPull.slice(pdStart).includes("pipedrivePipelineFilter"), true);

  // Date-only regex guard in both CRM pull modules prevents western-TZ -1 day shift
  assert.match(crmPull, /if \(m\) return `\$\{m\[3\]\}\/\$\{m\[2\]\}\/\$\{m\[1\]\}`;/);
  const crmExp = readRepo("services/nativeCrmConnectorsExpanded.js");
  assert.match(crmExp, /if \(m\) return `\$\{m\[3\]\}\/\$\{m\[2\]\}\/\$\{m\[1\]\}`;/);

  // All 11 CRM callbacks read statePayload?.initiatedBy and preserve refreshToken
  for (const tool of ["airtable", "asana", "attio", "capsule", "clickup", "close", "hubspot", "monday", "notion", "pipedrive", "zoho"]) {
    const src = readRepo(`pages/api/integrations/${tool}/callback.js`);
    assert.match(src, /statePayload\?\.initiatedBy/, `${tool} callback must read statePayload?.initiatedBy`);
    assert.match(src, /existingGrant\?\.tokens\?\.refreshToken/, `${tool} callback must preserve refreshToken`);
    assert.match(src, /clientIdParam/, `${tool} callback must forward clientIdParam`);
  }

  // Airtable URL satisfies hasLinkedCrmSourceConfig
  assert.equal(
    hasLinkedCrmSourceConfig({
      toolKey: "airtable",
      crmConn: { airtableBaseId: "https://airtable.com/appABC12345678/tblXYZ98765432", airtableTableId: "" },
    }),
    true
  );

  // Attention badge counts unlinked CRM sources
  assert.equal(
    calculateIntegrationsAttentionCount([
      {
        clientName: "Alpha",
        accountingTool: "None",
        crmTool: "Notion",
        integrations: { notion: { connected: true, hasLinkedSource: false } },
      },
    ]),
    1
  );
  assert.equal(
    calculateIntegrationsAttentionCount([
      {
        clientName: "Beta",
        accountingTool: "None",
        crmTool: "HubSpot",
        integrations: { hubspot: { connected: true, metadata: { awaitingSourceSelection: true } } },
      },
    ]),
    1
  );
});

test("Cat259.4: AR credit-note cross-month offset, multi-line AP FX scaling, setup mode precedence & PMA notes mark_read", async () => {
  // Setup-mode precedence: explicit setupMode:true overrides stale pulseLive:true
  assert.equal(isClientRecordInSetupMode({ metadata: { setupMode: true, pulseLive: true } }, null), true);
  assert.equal(isClientRecordInSetupMode({ metadata: { setupMode: false } }, { setup_status: "IN_PROGRESS" }), false);
  assert.equal(isClientRecordInSetupMode({ metadata: {} }, { setup_status: "IN_PROGRESS" }), true);

  // AR invoice £1,500 net (£1,800 gross) settled via £1,200 cash in Nov + £600 standalone credit note in Dec
  const clientId = makeSyntheticUuid(25901);
  const jobId = makeSyntheticUuid(25902);
  const invId = makeSyntheticUuid(25903);
  const inv = {
    id: invId,
    job_id: jobId,
    invoice_ref: "INV-2591",
    amount: 1500,
    of_which_recharged: 0,
    vat_applicable: "Yes",
    send_date: "2026-11-01",
    days_to_pay: 30,
    status: "Part-paid",
    row_offset: 0,
    slot_index: 0,
    accounting_invoice_id: "ai-259",
    field_formulas: {},
    custom_formulas: {},
    semantic_formulas: {},
  };
  const invRepo = makeMinimalRepo({
    clientId,
    confirmedJobs: [{ id: jobId, customer_name: "Acme", job_name: "Retainer", vat_applicable: "Yes" }],
    invoicesByJob: new Map([[jobId, [inv]]]),
    accountingInvoices: [
      {
        record_kind: "invoice",
        invoice_type: "ACCREC",
        invoice_number: "INV-2591",
        status: "PAID",
        sub_total: 1500,
        total: 1800,
        amount_paid: 1200,
        amount_due: 0,
        currency_rate: 1,
        fully_paid_date: "2026-12-05",
        payments: [{ PaymentID: "p-nov", Date: "2026-11-15", Amount: 1200 }],
      },
    ],
    initialTranches: [
      { domain: "ar_invoice", job_invoice_id: invId, amount_net: 1000, amount_gross: 1200, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-11-15" },
      { domain: "ar_invoice", job_invoice_id: invId, amount_net: 500, amount_gross: 600, status: "scheduled", tranche_kind: "remaining_balance", expected_or_paid_date: "2026-12-01" },
    ],
  });
  await runPureUpdatePartPaidInvoicesDirect({ clientId, clientName: "Audit Co" }, { repoOverride: invRepo });
  const arTranches = invRepo.getTranchesForParent("ar_invoice", invId);
  assert.equal(arTranches.length, 2);
  assert.equal(arTranches.reduce((s, t) => s + t.amount_net, 0), 1500);
  assert.equal(arTranches[0].expected_or_paid_date, "2026-11-15");
  assert.equal(arTranches[1].external_payment_id, "credit_note_offset");
  assert.equal(arTranches[1].expected_or_paid_date, "2026-12-05");

  // Multi-line foreign-currency AP bill (Xero EUR, rate=1.2, parent gross €2400 -> £2000; this line net £500 gross £600)
  const expId = makeSyntheticUuid(25904);
  const exp = {
    id: expId,
    job_id: jobId,
    description: "EUR supplier line",
    amount: 500,
    vat_applicable: "Yes",
    received_date: "2026-11-01",
    days_to_pay: 30,
    status: "Part-paid",
    external_app_id: "xero-eur-1",
    accounting_direct_cost_id: "dc-eur-1",
    field_formulas: {},
    custom_formulas: {},
    semantic_formulas: {},
  };
  const expRepo = makeMinimalRepo({
    clientId,
    accountingTool: "Xero",
    confirmedJobs: [{ id: jobId, customer_name: "Acme", job_name: "Retainer" }],
    expensesByJob: new Map([[jobId, [exp]]]),
    accountingDirectCosts: [
      {
        external_id: "xero-eur-1",
        status: "PAID",
        net_amount: 500,
        gross_amount: 600,
        amount_paid: 600,
        amount_due: 0,
        currency_rate: 1.2,
        txn_date: "2026-11-01",
        paid_date: "2026-12-05",
        description: "EUR supplier line",
        payments: [
          { paymentId: "ep-1", date: "2026-11-10", amount: 960, currencyRate: 1.2 },
          { paymentId: "ep-2", date: "2026-12-05", amount: 1440, currencyRate: 1.2 },
        ],
        bill_details: { parentTotals: { total: 2400, currencyRate: 1.2 } },
      },
    ],
    initialTranches: [
      { domain: "ap_job_expense", job_expense_id: expId, amount_net: 200, amount_gross: 240, status: "paid", tranche_kind: "actual_settled", expected_or_paid_date: "2026-11-10" },
      { domain: "ap_job_expense", job_expense_id: expId, amount_net: 300, amount_gross: 360, status: "scheduled", tranche_kind: "remaining_balance", expected_or_paid_date: "2026-12-05" },
    ],
  });
  await runPureUpdatePartPaidExpensesDirect({ clientId, clientName: "Audit Co" }, { repoOverride: expRepo });
  const apTranches = expRepo.getTranchesForParent("ap_job_expense", expId);
  assert.equal(apTranches.length, 2);
  assert.equal(apTranches.reduce((s, t) => s + t.amount_net, 0), 500);
  assert.equal(apTranches[0].amount_gross, 240);
  assert.equal(apTranches[1].amount_gross, 360);

  // PMA notes route supports mark_read and expectedClientName binding
  const pmaNotesSrc = readRepo("pages/api/pma/notes.js");
  assert.match(pmaNotesSrc, /action === "mark_read"/);
  assert.match(pmaNotesSrc, /expectedClientName/);
});

test("Cat259.5: Mobile OAuth connect bridge wired to all triggers & Capacitor shell hardened", () => {
  const bridgeSrc = readRepo("utils/capacitorBridge.js");
  assert.match(bridgeSrc, /export async function navigateToIntegrationConnect/);

  for (const rel of [
    "components/IntegrationsView.jsx",
    "components/portal/PortalShell.jsx",
    "components/portal/SetupHoldingGate.jsx",
    "components/integrations/CrmSourcePickerModal.jsx",
    "components/integrations/ExcelLinkModal.jsx",
    "components/integrations/GoogleSheetLinkModal.jsx",
  ]) {
    const src = readRepo(rel);
    assert.match(src, /navigateToIntegrationConnect\(/, `${rel} must use navigateToIntegrationConnect`);
    assert.equal(/window\.location\.href\s*=.*\/api\/integrations\/.*\/connect/.test(src), false, `${rel} must not bypass bridge via window.location.href`);
  }

  const capCfg = JSON.parse(fs.readFileSync(path.join(MOBILE_ROOT, "capacitor.config.json"), "utf8"));
  assert.equal(capCfg?.plugins?.StatusBar?.overlaysWebView, false);

  const swiftSrc = fs.readFileSync(path.join(MOBILE_ROOT, "ios/App/App/CapacitorView.swift"), "utf8");
  assert.match(swiftSrc, /cachedStatusBarBg/);
  assert.match(swiftSrc, /statusBarBgObservation/);
});
