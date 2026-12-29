/**
 * Reliability Suite: cat255 — FreeAgent Accounting Integration (Stages 1–4)
 * & Strict Xero / QuickBooks Golden Non-Regression Parity
 *
 * Tests behavioral execution of:
 *   Suite 1: Xero & QuickBooks Golden Non-Regression Parity (helpers, badges, FX, comparisons)
 *   Suite 2: FreeAgent Service (OAuth, User-Agent, Retry-After 429, 3xx manual redirect guard, parsers)
 *   Suite 3: FreeAgent Core Ingestion (invoices, credit notes, direct costs, FX normalization, P&L)
 *   Suite 4: FreeAgent Recon, Onboarding, Attachments (SSRF + S3 no-auth), Balance Sheet
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  SUPPORTED_ACCOUNTING_TOOL_KEYS,
  normalizeAccountingToolKey,
  isSupportedAccountingTool,
  isQuickBooksAccountingTool,
  formatAccountingToolCanonical,
  getAccountingOrgIdExtraKey,
  toCanonicalForeignPerHomeRateFromFreeAgent,
  convertStoredInvoiceAmountToHome,
  convertStoredDirectCostAmountToHome,
} from "../../utils/accountingProviderRegistry.js";
import {
  hasActiveAccountingIntegration,
  getExpenseSourceTypeInfo,
} from "../../utils/helpers.js";
import {
  formatAccountingToolDisplay,
  formatConnectionToolLabel,
} from "../../utils/helpersJobsAndAlerts.js";
import {
  getAccountingToolType,
  calculateIntegrationsAttentionCount,
} from "../../utils/integrationsBadge.js";
import { buildInvCompLeftRows } from "../../services/relationalComparisonEngine.js";
import {
  FREEAGENT_USER_AGENT,
  buildFreeAgentAuthUrl,
  exchangeFreeAgentCodeForTokens,
  refreshFreeAgentTokens,
  fetchFreeAgentWithRetry_,
  getFreeAgentCompanyInfo,
  fetchFreeAgentCategories,
  fetchFreeAgentContactsMap,
  fetchFreeAgentBankAccounts,
  isAllowedFreeAgentDownloadUrl,
  extractFreeAgentIdFromUrl,
} from "../../services/freeagentService.js";
import {
  fetchFreeAgentInvoicesRows_,
  fetchFreeAgentCostTransactions_,
  fetchFreeAgentMonthPlLines_,
  fetchFreeAgentUnexplainedBankItems_,
} from "../../services/freeagentAccountingPullService.js";
import {
  deriveParentEntityId_,
  fetchExpenseAttachmentBinaryForClient,
} from "../../services/expenseDetailsService.js";
import { parseFreeAgentBalanceSheetChunk } from "../../services/accountingBalanceSheetPullService.js";
import {
  classifyInvoiceRechargedLine_,
  summarizeInvoiceLineBreakdown_,
} from "../../services/nativeAccountingPullService.js";

test("cat255 Suite 1.1: Provider registry preserves Xero & QuickBooks verbatim and adds FreeAgent", () => {
  assert.deepEqual([...SUPPORTED_ACCOUNTING_TOOL_KEYS], ["xero", "quickbooks", "freeagent", "sage"]);

  assert.equal(normalizeAccountingToolKey("Xero"), "xero");
  assert.equal(normalizeAccountingToolKey("Quickbooks"), "quickbooks");
  assert.equal(normalizeAccountingToolKey("QuickBooks Online"), "quickbooks");
  assert.equal(normalizeAccountingToolKey("QB"), "quickbooks");
  assert.equal(normalizeAccountingToolKey("qbo"), "quickbooks");
  assert.equal(normalizeAccountingToolKey("FreeAgent"), "freeagent");
  assert.equal(normalizeAccountingToolKey("free_agent"), "freeagent");
  assert.equal(normalizeAccountingToolKey("None"), "");
  assert.equal(normalizeAccountingToolKey(""), "");
  assert.equal(normalizeAccountingToolKey("Sage"), "sage");
  assert.equal(normalizeAccountingToolKey("Sage Business Cloud"), "sage");

  assert.equal(isSupportedAccountingTool("Xero"), true);
  assert.equal(isSupportedAccountingTool("QuickBooks"), true);
  assert.equal(isSupportedAccountingTool("FreeAgent"), true);
  assert.equal(isSupportedAccountingTool("None"), false);

  assert.equal(isQuickBooksAccountingTool("QuickBooks"), true);
  assert.equal(isQuickBooksAccountingTool("Xero"), false);
  assert.equal(isQuickBooksAccountingTool("FreeAgent"), false);

  assert.equal(formatAccountingToolCanonical("xero"), "Xero");
  assert.equal(formatAccountingToolCanonical("quickbooks"), "QuickBooks");
  assert.equal(formatAccountingToolCanonical("freeagent"), "FreeAgent");
  assert.equal(formatAccountingToolCanonical(""), "None");

  assert.equal(getAccountingOrgIdExtraKey("xero"), "xeroTenantId");
  assert.equal(getAccountingOrgIdExtraKey("quickbooks"), "qbRealmId");
  assert.equal(getAccountingOrgIdExtraKey("freeagent"), "freeagentSubdomain");
});

test("cat255 Suite 1.2: FX conversion helpers match Xero & QuickBooks 1:1 and normalize FreeAgent", () => {
  // Xero: CurrencyRate is foreign-per-home (1.25 USD per GBP) -> 100 / 1.25 = 80.00
  assert.equal(convertStoredInvoiceAmountToHome(100, 1.25, "Xero"), 80);
  // QuickBooks: ExchangeRate is home-per-foreign (0.80 GBP per USD) -> 100 * 0.80 = 80.00
  assert.equal(convertStoredInvoiceAmountToHome(100, 0.8, "QuickBooks"), 80);
  // FreeAgent normalized at ingestion: 0.80 -> 1.25 -> 100 / 1.25 = 80.00
  const faRate = toCanonicalForeignPerHomeRateFromFreeAgent(0.8);
  assert.equal(faRate, 1.25);
  assert.equal(convertStoredInvoiceAmountToHome(100, faRate, "FreeAgent"), 80);
  assert.equal(toCanonicalForeignPerHomeRateFromFreeAgent(1), 1);
  assert.equal(toCanonicalForeignPerHomeRateFromFreeAgent("1.0"), 1);
  assert.equal(toCanonicalForeignPerHomeRateFromFreeAgent(0), 1);

  // Direct costs: Xero & FreeAgent store pre-converted home currency; QuickBooks stores native
  assert.equal(convertStoredDirectCostAmountToHome(80, 1.25, "Xero"), 80);
  assert.equal(convertStoredDirectCostAmountToHome(100, 0.8, "QuickBooks"), 80);
  assert.equal(convertStoredDirectCostAmountToHome(80, faRate, "FreeAgent"), 80);
});

test("cat255 Suite 1.3: Active integration, display labels, badges & expense source types", () => {
  assert.equal(hasActiveAccountingIntegration("Xero"), true);
  assert.equal(hasActiveAccountingIntegration("Quickbooks"), true);
  assert.equal(hasActiveAccountingIntegration("FreeAgent"), true);
  assert.equal(hasActiveAccountingIntegration("None", { freeagent: { connected: true } }), true);
  assert.equal(hasActiveAccountingIntegration("None", {}), false);

  assert.equal(formatAccountingToolDisplay("quickbooks"), "QuickBooks");
  assert.equal(formatAccountingToolDisplay("freeagent"), "FreeAgent");
  assert.equal(formatAccountingToolDisplay("Xero"), "Xero");
  assert.equal(formatConnectionToolLabel("Quickbooks"), "QuickBooks Online");
  assert.equal(formatConnectionToolLabel("FreeAgent"), "FreeAgent");
  assert.equal(formatConnectionToolLabel("Monday"), "Monday.com");

  assert.equal(getAccountingToolType("Xero"), "xero");
  assert.equal(getAccountingToolType("Quickbooks"), "quickbooks");
  assert.equal(getAccountingToolType("FreeAgent"), "freeagent");
  assert.equal(getAccountingToolType("None", { freeagent: { connected: true } }), "freeagent");

  const attn = calculateIntegrationsAttentionCount([
    { clientName: "X", accountingTool: "Xero", crmTool: "None", integrations: { xero: { reconnectRequired: true } } },
    { clientName: "Q", accountingTool: "Quickbooks", crmTool: "None", integrations: { quickbooks: { reconnectRequired: false } } },
    { clientName: "F", accountingTool: "FreeAgent", crmTool: "None", integrations: { freeagent: { reconnectRequired: true } } },
  ]);
  assert.equal(attn, 2);

  // Xero/QB source types unchanged
  assert.equal(getExpenseSourceTypeInfo("ACCPAY", "Xero").isBill, true);
  assert.equal(getExpenseSourceTypeInfo("BILL", "QuickBooks").isBill, true);
  assert.equal(getExpenseSourceTypeInfo("SPEND", "Xero").isNonBill, true);
  // FreeAgent source types
  assert.equal(getExpenseSourceTypeInfo("FA_BILL", "FreeAgent").isBill, true);
  assert.equal(getExpenseSourceTypeInfo("FA_EXPENSE", "FreeAgent").label, "Out-of-pocket expense");
  assert.equal(getExpenseSourceTypeInfo("FA_BANK_SPEND", "FreeAgent").badgeLabel, "Bank spend");
  assert.equal(getExpenseSourceTypeInfo("FA_JOURNAL", "FreeAgent").label, "Manual journal");
  assert.equal(getExpenseSourceTypeInfo("", "FreeAgent").label, "Bill");
});

test("cat255 Suite 1.4: buildInvCompLeftRows Xero & QuickBooks multi-currency parity", () => {
  const xeroRes = buildInvCompLeftRows({
    tenantKeyInfo: { accounting_tool: "Xero", fy_start_date: "2026-01-01" },
    invAppListSeed: [[], [], []],
    invCompSeed: [["All", "Sent date", "", "", true]],
    masterBundle: {
      config: { inv_headers: [] },
      accountingInvoices: [
        {
          id: "inv-x1",
          record_kind: "invoice",
          contact_name: "Acme Ltd",
          invoice_number: "INV-1001",
          reference: "Retainer",
          invoice_type: "ACCREC",
          issue_date: "2026-05-01",
          due_date: "2026-05-31",
          status: "AUTHORISED",
          sent_to_contact: true,
          sub_total: 1250,
          tax_total: 250,
          total: 1500,
          currency_code: "USD",
          currency_rate: 1.25,
          sort_order: 1,
        },
      ],
    },
  });
  assert.equal(xeroRes.invAppLeftRows.length, 1);
  assert.equal(xeroRes.invAppLeftRows[0][2], 1200); // 1500 / 1.25
  assert.equal(xeroRes.invAppLeftRows[0][3], 1000); // 1250 / 1.25
  assert.equal(xeroRes.invAppLeftRows[0][9], "Sent");

  const qbRes = buildInvCompLeftRows({
    tenantKeyInfo: { accounting_tool: "QuickBooks", fy_start_date: "2026-01-01" },
    invAppListSeed: [[], [], []],
    invCompSeed: [["All", "Sent date", "", "", true]],
    masterBundle: {
      config: { inv_headers: [] },
      accountingInvoices: [
        {
          id: "inv-q1",
          record_kind: "invoice",
          contact_name: "Beta Inc",
          invoice_number: "1002",
          reference: "Project",
          invoice_type: "INVOICE",
          issue_date: "2026-05-01",
          due_date: "2026-05-31",
          status: "AWAITING_PAYMENT",
          sent_to_contact: true,
          sub_total: 1250,
          tax_total: 250,
          total: 1500,
          currency_code: "USD",
          currency_rate: 0.8,
          sort_order: 1,
        },
      ],
    },
  });
  assert.equal(qbRes.invAppLeftRows.length, 1);
  assert.equal(qbRes.invAppLeftRows[0][2], 1200); // 1500 * 0.80
  assert.equal(qbRes.invAppLeftRows[0][3], 1000); // 1250 * 0.80
  assert.equal(qbRes.invAppLeftRows[0][9], "Sent");
});

// ============================================================================
// SUITE 2: FreeAgent OAuth, User-Agent, 429 Retry-After, 3xx Guard & Parsers
// ============================================================================

test("cat255 Suite 2.1: FreeAgent OAuth URL, exchange, refresh token preservation & 3xx guard", async () => {
  const prevId = process.env.FREEAGENT_CLIENT_ID;
  const prevSecret = process.env.FREEAGENT_CLIENT_SECRET;
  const prevSandbox = process.env.FREEAGENT_USE_SANDBOX;
  process.env.FREEAGENT_CLIENT_ID = "fa-test-id";
  process.env.FREEAGENT_CLIENT_SECRET = "fa-test-secret";
  process.env.FREEAGENT_USE_SANDBOX = "true";
  try {
    const authUrl = buildFreeAgentAuthUrl({
      redirectUri: "https://app.pulsedashboard.co.uk/api/integrations/freeagent/callback",
      state: "st2.abc",
    });
    assert.ok(authUrl.startsWith("https://api.sandbox.freeagent.com/v2/approve_app?"));
    assert.ok(authUrl.includes("client_id=fa-test-id"));
    assert.ok(authUrl.includes("state=st2.abc"));

    const captured = [];
    const exRes = await exchangeFreeAgentCodeForTokens({
      code: "code-123",
      redirectUri: "https://app.pulsedashboard.co.uk/api/integrations/freeagent/callback",
      fetchImpl: async (url, init) => {
        captured.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: "acc-1", refresh_token: "ref-1", expires_in: 3600 }),
        };
      },
    });
    assert.equal(exRes.accessToken, "acc-1");
    assert.equal(exRes.refreshToken, "ref-1");
    assert.equal(captured[0].init.headers["User-Agent"], FREEAGENT_USER_AGENT);
    assert.equal(captured[0].init.redirect, "manual");

    // Non-rotated refresh token must be preserved
    const refRes = await refreshFreeAgentTokens("ref-orig", {
      fetchImpl: async (_url, init) => {
        assert.equal(init.headers["User-Agent"], FREEAGENT_USER_AGENT);
        assert.equal(init.redirect, "manual");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: "acc-2", expires_in: 3600 }),
        };
      },
    });
    assert.equal(refRes.accessToken, "acc-2");
    assert.equal(refRes.refreshToken, "ref-orig");

    // 3xx redirect must fail closed
    await assert.rejects(
      () =>
        refreshFreeAgentTokens("ref-orig", {
          fetchImpl: async () => ({ ok: false, status: 302, text: async () => "" }),
        }),
      /unexpected redirect/i
    );
  } finally {
    if (prevId === undefined) delete process.env.FREEAGENT_CLIENT_ID;
    else process.env.FREEAGENT_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.FREEAGENT_CLIENT_SECRET;
    else process.env.FREEAGENT_CLIENT_SECRET = prevSecret;
    if (prevSandbox === undefined) delete process.env.FREEAGENT_USE_SANDBOX;
    else process.env.FREEAGENT_USE_SANDBOX = prevSandbox;
  }
});

test("cat255 Suite 2.2: fetchFreeAgentWithRetry_ enforces User-Agent, Retry-After 429 & 3xx non-follow", async () => {
  const sleeps = [];
  let calls = 0;
  const res = await fetchFreeAgentWithRetry_(
    "/company",
    { headers: { Authorization: "Bearer tok" } },
    {
      maxRetries: 2,
      sleepImpl: async (ms) => sleeps.push(ms),
      fetchImpl: async (_url, init) => {
        calls++;
        assert.equal(init.headers["User-Agent"], FREEAGENT_USER_AGENT);
        assert.equal(init.redirect, "manual");
        if (calls === 1) {
          return {
            ok: false,
            status: 429,
            statusText: "Too Many Requests",
            headers: new Map([["retry-after", "2"]]),
            text: async () => "rate limited",
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Map(),
          text: async () => JSON.stringify({ company: { name: "Acme FA" } }),
        };
      },
    }
  );
  assert.equal(res.ok, true);
  assert.equal(calls, 2);
  assert.equal(sleeps[0], 2500);

  // 302 must be returned immediately without retrying
  let redirCalls = 0;
  const redirRes = await fetchFreeAgentWithRetry_(
    "/company",
    {},
    {
      maxRetries: 2,
      sleepImpl: async () => { throw new Error("must not sleep on 3xx"); },
      fetchImpl: async () => {
        redirCalls++;
        return { ok: false, status: 302, statusText: "Found", headers: new Map(), text: async () => "" };
      },
    }
  );
  assert.equal(redirCalls, 1);
  assert.equal(redirRes.status, 302);
});

test("cat255 Suite 2.3: FreeAgent company, categories, contacts & bank accounts parsers", async () => {
  const makeFetch = (routes) => async (url) => {
    for (const [substr, payload] of Object.entries(routes)) {
      if (String(url).includes(substr)) {
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(payload) };
      }
    }
    return { ok: false, status: 404, headers: new Map(), text: async () => "{}" };
  };

  const info = await getFreeAgentCompanyInfo("tok", {
    sleepImpl: async () => {},
    fetchImpl: makeFetch({
      "/company": {
        company: {
          name: "Studio FA Ltd",
          subdomain: "studio-fa",
          currency: "GBP",
          company_start_date: "2020-04-01",
          first_accounting_year_end: "2021-03-31",
          initial_vat_basis: "Cash",
          initially_on_frs: true,
          vat_frs_type: "Computer and IT consultancy",
        },
      },
    }),
  });
  assert.equal(info.companyName, "Studio FA Ltd");
  assert.equal(info.subdomain, "studio-fa");
  assert.equal(info.initialVatBasis, "Cash");
  assert.equal(info.initiallyOnFrs, true);

  const cats = await fetchFreeAgentCategories("tok", {
    sleepImpl: async () => {},
    fetchImpl: makeFetch({
      "/categories": {
        income_categories: [{ url: "https://api.freeagent.com/v2/categories/001", nominal_code: "001", description: "Sales" }],
        cost_of_sales_categories: [{ url: "https://api.freeagent.com/v2/categories/101", nominal_code: "101", description: "Materials" }],
        admin_expenses_categories: [{ url: "https://api.freeagent.com/v2/categories/285", nominal_code: "285", description: "Software" }],
        general_categories: [],
      },
    }),
  });
  assert.equal(cats.all.length, 3);
  assert.equal(cats.byCode.get("001").group, "INCOME");
  assert.equal(cats.byCode.get("101").group, "COST_OF_SALES");
  assert.equal(cats.byCode.get("285").group, "ADMIN_EXPENSES");

  const contacts = await fetchFreeAgentContactsMap("tok", {
    sleepImpl: async () => {},
    fetchImpl: makeFetch({
      "/contacts": {
        contacts: [
          { url: "https://api.freeagent.com/v2/contacts/42", organisation_name: "Client Alpha", email: "a@alpha.test" },
          { url: "https://api.freeagent.com/v2/contacts/43", first_name: "Jane", last_name: "Doe" },
        ],
      },
    }),
  });
  assert.equal(contacts.get("https://api.freeagent.com/v2/contacts/42").name, "Client Alpha");
  assert.equal(contacts.get("https://api.freeagent.com/v2/contacts/43").name, "Jane Doe");

  const banks = await fetchFreeAgentBankAccounts("tok", {
    sleepImpl: async () => {},
    fetchImpl: makeFetch({
      "/bank_accounts": {
        bank_accounts: [
          { url: "https://api.freeagent.com/v2/bank_accounts/10", name: "Main Bank", nominal_code: "750-1", type: "StandardBankAccount", status: "Active", current_balance: "12345.67" },
          { url: "https://api.freeagent.com/v2/bank_accounts/11", name: "Old Card", nominal_code: "750-2", type: "CreditCardAccount", status: "Hidden", current_balance: "-250.00" },
        ],
      },
    }),
  });
  assert.equal(banks.length, 2);
  assert.equal(banks[0].currentBalance, 12345.67);
  assert.equal(banks[0].status, "ACTIVE");
  assert.equal(banks[1].type, "CREDIT_CARD");
  assert.equal(banks[1].status, "ARCHIVED");
  assert.equal(extractFreeAgentIdFromUrl(banks[0].url), "10");
});

// ============================================================================
// SUITE 3: FreeAgent Invoices, Credit Notes, 0069 Line IDs, 0074 Tranches & FX
// ============================================================================

test("cat255 Suite 3.1: FreeAgent invoices & credit notes normalize FX, line IDs & payment tranches", async () => {
  const routes = {
    "/categories": {
      income_categories: [{ url: "https://api.freeagent.com/v2/categories/001", nominal_code: "001", description: "Sales" }],
      cost_of_sales_categories: [],
      admin_expenses_categories: [],
      general_categories: [],
    },
    "/contacts": {
      contacts: [{ url: "https://api.freeagent.com/v2/contacts/9", organisation_name: "Global USD Co" }],
    },
    "/invoices": {
      invoices: [
        {
          url: "https://api.freeagent.com/v2/invoices/501",
          contact: "https://api.freeagent.com/v2/contacts/9",
          reference: "INV-0501",
          status: "Open",
          dated_on: "2026-06-01",
          due_on: "2026-07-01",
          currency: "USD",
          exchange_rate: "0.80", // home-per-foreign -> canonicalRate 1.25 -> 100 / 1.25 = £80
          net_value: "100.00",
          sales_tax_value: "0.00",
          total_value: "100.00",
          paid_value: "40.00",
          due_value: "60.00",
          invoice_items: [
            {
              url: "https://api.freeagent.com/v2/invoice_items/9001",
              category: "https://api.freeagent.com/v2/categories/001",
              description: "Consulting sprint",
              quantity: "1",
              price: "100.00",
              sales_tax_rate: "0",
            },
          ],
        },
      ],
    },
    "/credit_notes": {
      credit_notes: [
        {
          url: "https://api.freeagent.com/v2/credit_notes/601",
          contact: "https://api.freeagent.com/v2/contacts/9",
          reference: "CN-0601",
          status: "Sent",
          dated_on: "2026-06-15",
          currency: "USD",
          exchange_rate: "0.80",
          net_value: "25.00",
          sales_tax_value: "0.00",
          total_value: "25.00",
          due_value: "25.00",
          credit_note_items: [],
        },
      ],
    },
    "/bank_transaction_explanations": {
      bank_transaction_explanations: [
        {
          url: "https://api.freeagent.com/v2/bank_transaction_explanations/7001",
          paid_invoice: "https://api.freeagent.com/v2/invoices/501",
          dated_on: "2026-06-10",
          gross_value: "40.00",
          exchange_rate: "0.80",
        },
      ],
    },
  };

  const rows = await fetchFreeAgentInvoicesRows_({
    accessToken: "tok",
    cutoffDate: new Date("2026-01-01"),
    classifyInvoiceRechargedLineFn: classifyInvoiceRechargedLine_,
    summarizeInvoiceLineBreakdownFn: summarizeInvoiceLineBreakdown_,
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      for (const [k, v] of Object.entries(routes)) {
        if (String(url).includes(k)) {
          return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(v) };
        }
      }
      return { ok: true, status: 200, headers: new Map(), text: async () => "{}" };
    },
  });

  assert.equal(rows.length, 2);
  const inv = rows[0];
  assert.equal(inv[0], "FA-INV-501");
  assert.equal(inv[1], "Global USD Co");
  assert.equal(inv[15], "USD");
  assert.equal(inv[16], 1.25); // 1 / 0.80
  assert.equal(convertStoredInvoiceAmountToHome(inv[13], inv[16], "FreeAgent"), 80);
  const breakdown = JSON.parse(inv[18]);
  assert.equal(breakdown[0].id, "FA-INV-501-L9001");
  const payments = JSON.parse(inv[20]);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].date, "2026-06-10");
  assert.equal(payments[0].amount, 40);

  const cn = rows[1];
  assert.equal(cn[0], "FA-CN-601");
  assert.equal(cn[4], "ACCRECCREDIT");
  assert.equal(cn[16], 1.25);
});

// ============================================================================
// SUITE 4: FreeAgent Direct Costs (4 Endpoints) & Trial Balance P&L Polarity
// ============================================================================

test("cat255 Suite 4.1: FreeAgent direct costs negate outflows & attach _journalMeta", async () => {
  const metaMap = new Map();
  const routes = {
    "/categories": {
      income_categories: [],
      cost_of_sales_categories: [{ url: "https://api.freeagent.com/v2/categories/101", nominal_code: "101", description: "Freelancers" }],
      admin_expenses_categories: [{ url: "https://api.freeagent.com/v2/categories/285", nominal_code: "285", description: "Software" }],
      general_categories: [],
    },
    "/contacts": {
      contacts: [{ url: "https://api.freeagent.com/v2/contacts/55", organisation_name: "Cloud Vendor" }],
    },
    "/bills": {
      bills: [
        {
          url: "https://api.freeagent.com/v2/bills/100",
          contact: "https://api.freeagent.com/v2/contacts/55",
          reference: "BILL-100",
          status: "Open",
          dated_on: "2026-06-05",
          due_on: "2026-07-05",
          currency: "USD",
          exchange_rate: "0.80",
          total_value: "120.00",
          sales_tax_value: "20.00",
          due_value: "120.00",
          bill_items: [
            {
              url: "https://api.freeagent.com/v2/bill_items/1",
              category: "https://api.freeagent.com/v2/categories/285",
              description: "Annual hosting",
              total_value: "120.00",
              sales_tax_value: "20.00",
            },
          ],
        },
      ],
    },
    "/expenses": {
      expenses: [
        {
          url: "https://api.freeagent.com/v2/expenses/200",
          category: "https://api.freeagent.com/v2/categories/285",
          dated_on: "2026-06-06",
          description: "Train ticket",
          gross_value: "-60.00", // negative outflow in FreeAgent
          sales_tax_value: "-10.00",
          currency: "GBP",
          exchange_rate: "1.0",
        },
      ],
    },
    "/bank_transaction_explanations": {
      bank_transaction_explanations: [
        {
          url: "https://api.freeagent.com/v2/bank_transaction_explanations/300",
          category: "https://api.freeagent.com/v2/categories/285",
          dated_on: "2026-06-07",
          description: "SaaS fee",
          gross_value: "-24.00", // negative outflow in FreeAgent
          sales_tax_value: "-4.00",
        },
      ],
    },
    "/journal_sets": {
      journal_sets: [
        {
          url: "https://api.freeagent.com/v2/journal_sets/400",
          dated_on: "2026-06-30",
          description: "Accrual",
          journal_entries: [
            {
              url: "https://api.freeagent.com/v2/journal_entries/401",
              category: "https://api.freeagent.com/v2/categories/101",
              description: "June accrual",
              debit_value: "500.00",
            },
          ],
        },
      ],
    },
  };

  const rows = await fetchFreeAgentCostTransactions_({
    targetCodes: [],
    accessToken: "tok",
    cutoffDate: new Date("2026-01-01"),
    metaByExternalId: metaMap,
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      for (const [k, v] of Object.entries(routes)) {
        if (String(url).includes(k)) {
          return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(v) };
        }
      }
      return { ok: true, status: 200, headers: new Map(), text: async () => "{}" };
    },
  });

  assert.equal(rows.length, 4);
  const bill = rows.find((r) => String(r[8]).startsWith("FA-BILL-100"));
  assert.equal(bill[2], 80); // (120 - 20) * 0.80 = £80 home net
  assert.equal(bill[3], 16); // 20 * 0.80 = £16 home VAT
  assert.equal(bill[11], 1.25); // canonical rate

  const exp = rows.find((r) => String(r[8]) === "FA-EXP-200");
  assert.equal(exp[2], 50); // negated -50 -> +50
  assert.equal(exp[3], 10); // negated -10 -> +10

  const btx = rows.find((r) => String(r[8]) === "FA-BTX-300");
  assert.equal(btx[2], 20); // negated -20 -> +20
  assert.equal(btx[3], 4); // negated -4 -> +4

  const jnl = rows.find((r) => String(r[8]).startsWith("FA-JNL-400"));
  assert.equal(jnl[2], 500);
  assert.ok(jnl._journalMeta, "Journal row must attach non-enumerable _journalMeta");
});

test("cat255 Suite 4.2: FreeAgent Trial Balance P&L negates credit-normal income", async () => {
  const cats = {
    byUrl: new Map([
      ["https://api.freeagent.com/v2/categories/001", { name: "Sales", displayCode: "001", group: "INCOME" }],
      ["https://api.freeagent.com/v2/categories/101", { name: "Subcontractors", displayCode: "101", group: "COST_OF_SALES" }],
      ["https://api.freeagent.com/v2/categories/285", { name: "Software", displayCode: "285", group: "ADMIN_EXPENSES" }],
    ]),
    byCode: new Map(),
  };
  const res = await fetchFreeAgentMonthPlLines_({
    accessToken: "tok",
    fromStr: "2026-06-01",
    toStr: "2026-06-30",
    categoriesData: cats,
    sleepImpl: async () => {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () =>
        JSON.stringify({
          trial_balance_summary: [
            { category: "https://api.freeagent.com/v2/categories/001", name: "Sales", total: "-10000.00" },
            { category: "https://api.freeagent.com/v2/categories/101", name: "Subcontractors", total: "3000.00" },
            { category: "https://api.freeagent.com/v2/categories/285", name: "Software", total: "1000.00" },
          ],
        }),
    }),
  });
  assert.equal(res.valuesByTitle.get("Sales"), "10000.00");
  assert.equal(res.valuesByTitle.get("Total Cost of Sales"), "3000.00");
  assert.equal(res.valuesByTitle.get("Gross Profit"), "7000.00");
  assert.equal(res.valuesByTitle.get("Net Profit"), "6000.00");
});

// ============================================================================
// SUITE 5: Bank Recon, Attachments SSRF + No-Auth S3 & Balance Sheet Parser
// ============================================================================

test("cat255 Suite 5.1: FreeAgent unexplained bank items, SSRF guard & S3 no-auth download", async () => {
  assert.equal(isAllowedFreeAgentDownloadUrl("https://freeagent-attachments.s3.amazonaws.com/file.pdf"), true);
  assert.equal(isAllowedFreeAgentDownloadUrl("https://api.freeagent.com/v2/attachments/1"), true);
  assert.equal(isAllowedFreeAgentDownloadUrl("http://freeagent-attachments.s3.amazonaws.com/file.pdf"), false);
  assert.equal(isAllowedFreeAgentDownloadUrl("https://evil.example.com/file.pdf"), false);
  assert.equal(isAllowedFreeAgentDownloadUrl("https://user:pass@freeagent-attachments.s3.amazonaws.com/file.pdf"), false);

  assert.equal(deriveParentEntityId_("FA-BILL-123-L9", "", "freeagent"), "123");
  assert.equal(deriveParentEntityId_("FA-EXP-456", "", "freeagent"), "456");
  assert.equal(deriveParentEntityId_("FA-BTX-789", "", "freeagent"), "789");

  const unexp = await fetchFreeAgentUnexplainedBankItems_({
    accessToken: "tok",
    toDate: "2026-06-30",
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      if (String(url).includes("/bank_accounts")) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () =>
            JSON.stringify({
              bank_accounts: [
                { url: "https://api.freeagent.com/v2/bank_accounts/10", name: "Main", status: "Active", current_balance: "5000" },
              ],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () =>
          JSON.stringify({
            bank_transactions: [
              { url: "https://api.freeagent.com/v2/bank_transactions/99", dated_on: "2026-06-15", description: "Mystery spend", unexplained_amount: "-75.50" },
            ],
          }),
      };
    },
  });
  assert.equal(unexp.unreconItems.length, 1);
  assert.equal(unexp.unreconItems[0].amount, 75.5);
  assert.equal(unexp.unreconItems[0].direction, "out");

  // Attachment binary download must NOT forward Authorization header to pre-signed S3 content_src
  let s3Init = null;
  const chainResult = {
    data: [
      {
        id: "row-1",
        external_id: "FA-BILL-123-L1",
        source_type: "FA_BILL",
        source_id: "FA-BILL-123",
        bill_details: { provider: "freeagent", entityType: "FA_BILL", parentId: "123" },
      },
    ],
    error: null,
  };
  const makeChain = () => {
    const ch = {
      select: () => ch,
      eq: () => ch,
      ilike: () => ch,
      maybeSingle: async () => ({ data: { accounting_tool: "FreeAgent" }, error: null }),
      limit: async () => chainResult,
    };
    return ch;
  };
  const mockSb = { from: () => makeChain() };
  const dlRes = await fetchExpenseAttachmentBinaryForClient({
    sheets: null,
    clientName: "FA Client",
    expenseId: "FA-BILL-123-L1",
    attachmentId: "777",
    _deps: {
      sbCtx: { clientId: "cid-1", clientName: "FA Client", accountingTool: "FreeAgent", masterReadMode: "relational" },
      supabase: mockSb,
      resolveToken: async () => ({ status: 200, body: { accessToken: "secret-fa-bearer" } }),
      fetchImpl: async (url, init) => {
        if (String(url).includes("/v2/bills/123")) {
          assert.equal(init.headers.Authorization, "Bearer secret-fa-bearer");
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            text: async () =>
              JSON.stringify({
                bill: {
                  attachment: {
                    url: "https://api.freeagent.com/v2/attachments/777",
                    content_src: "https://freeagent-attachments.s3.amazonaws.com/receipt.pdf?sig=abc",
                    content_type: "application/pdf",
                    file_name: "receipt.pdf",
                  },
                },
              }),
          };
        }
        s3Init = init;
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/pdf"]]),
          arrayBuffer: async () => Buffer.from("%PDF-1.4").buffer,
        };
      },
    },
  });
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.fileName, "receipt.pdf");
  assert.equal(s3Init.redirect, "manual");
  assert.equal(s3Init.headers?.Authorization, undefined, "S3 download must NOT include Authorization header");
});

test("cat255 Suite 5.2: parseFreeAgentBalanceSheetChunk normalizes total_debit_value signs", () => {
  const snaps = parseFreeAgentBalanceSheetChunk({
    bankAccountsList: [{ id: "10", code: "750-1", name: "Main Bank Account" }],
    openBsJson: {
      balance_sheet: {
        current_assets: { accounts: [{ name: "Main Bank Account", nominal_code: "750-1", total_debit_value: 10000 }] },
        current_liabilities: { accounts: [] },
        owners_equity: { accounts: [{ name: "Dividends", nominal_code: "908", total_debit_value: 1000 }] },
      },
    },
    monthlyBsJsons: [
      {
        balance_sheet: {
          current_assets: {
            accounts: [
              { name: "Main Bank Account", nominal_code: "750-1", total_debit_value: 12350 },
              { name: "Trade Debtors", nominal_code: "671", total_debit_value: 4500 },
            ],
          },
          current_liabilities: {
            accounts: [
              { name: "Trade Creditors", nominal_code: "731", total_debit_value: -650 },
              { name: "VAT", nominal_code: "818", total_debit_value: -1200 },
              { name: "Corporation Tax", nominal_code: "820", total_debit_value: -3000 },
              { name: "Director Loan Account", nominal_code: "907", total_debit_value: 500 },
            ],
          },
          owners_equity: {
            accounts: [{ name: "Dividends", nominal_code: "908", total_debit_value: 2500 }],
          },
        },
      },
    ],
    monthYms: ["2026-06"],
    tki: { tracked_bank_accounts: ["Main Bank Account"] },
    accountingFyStartMonth: 4,
  });

  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].accounting_tool, "FreeAgent");
  assert.equal(snaps[0].bank_total, 12350);
  assert.equal(snaps[0].ar_total, 4500);
  assert.equal(snaps[0].ap_total, 650);
  assert.equal(snaps[0].vat_liability, 1200);
  assert.equal(snaps[0].corp_tax_liability, 3000);
  assert.equal(snaps[0].dividends_period_movement, 1500); // 2500 - 1000
  assert.equal(snaps[0].dla_period_movement, 500);
});

test("cat255 Suite 5.3: live FreeAgent API nuances (per-bank explanations, transfer/user skip, stub attachment hydration & Bank Account prefix)", async () => {
  const metaMap = new Map();
  const seenUrls = [];
  const routes = {
    "/categories": {
      income_categories: [],
      cost_of_sales_categories: [],
      admin_expenses_categories: [{ url: "https://api.freeagent.com/v2/categories/269", nominal_code: "269", description: "Computer Software" }],
      general_categories: [],
    },
    "/contacts": { contacts: [] },
    "/bills": { bills: [] },
    "/expenses": { expenses: [] },
    "/journal_sets": { journal_sets: [] },
    "/bank_accounts": {
      bank_accounts: [
        { url: "https://api.freeagent.com/v2/bank_accounts/1240877", name: "Natwest Business Current Account", type: "StandardBankAccount", status: "Active", current_balance: "100.00" },
      ],
    },
    "/bank_transaction_explanations": {
      bank_transaction_explanations: [
        {
          url: "https://api.freeagent.com/v2/bank_transaction_explanations/801",
          category: "https://api.freeagent.com/v2/categories/269",
          dated_on: "2026-10-02",
          description: "Google Workspace",
          gross_value: "-28.00",
          sales_tax_value: "0.00",
          type: "Payment",
          attachments: [{ url: "https://api.freeagent.com/v2/attachments/991" }],
        },
        {
          url: "https://api.freeagent.com/v2/bank_transaction_explanations/802",
          category: "https://api.freeagent.com/v2/categories/269",
          dated_on: "2026-10-02",
          description: "Transfer to Savings",
          gross_value: "-500.00",
          type: "Transfer to Another Account",
          linked_transfer_explanation: "https://api.freeagent.com/v2/bank_transaction_explanations/803",
        },
        {
          url: "https://api.freeagent.com/v2/bank_transaction_explanations/804",
          category: "https://api.freeagent.com/v2/categories/269",
          dated_on: "2026-10-02",
          description: "Salary",
          gross_value: "-1000.00",
          type: "Money Paid to User",
          is_money_paid_to_user: true,
        },
      ],
    },
  };

  const rows = await fetchFreeAgentCostTransactions_({
    targetCodes: [],
    accessToken: "tok",
    cutoffDate: new Date("2026-09-01T00:00:00Z"),
    metaByExternalId: metaMap,
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      for (const [k, v] of Object.entries(routes)) {
        if (String(url).includes(k)) {
          return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(v) };
        }
      }
      return { ok: true, status: 200, headers: new Map(), text: async () => "{}" };
    },
  });

  assert.ok(seenUrls.some((u) => u.includes("/bank_transaction_explanations?bank_account=")));
  assert.equal(rows.length, 1);
  assert.equal(rows[0][8], "FA-BTX-801");
  assert.equal(metaMap.get("FA-BTX-801")?.billDetails?.hasAttachments, true);

  // Stub `attachments: [{ url }]` hydration via `/attachments/991`
  const chainResult = {
    data: [
      {
        id: "row-btx",
        external_id: "FA-BTX-801",
        source_type: "FA_BANK_SPEND",
        source_id: "FA-BTX-801",
        bill_details: { provider: "freeagent", entityType: "FA_BANK_SPEND", parentId: "801" },
      },
    ],
    error: null,
  };
  const makeChain = () => {
    const ch = {
      select: () => ch,
      eq: () => ch,
      ilike: () => ch,
      maybeSingle: async () => ({ data: { accounting_tool: "FreeAgent" }, error: null }),
      limit: async () => chainResult,
    };
    return ch;
  };
  const mockSb = { from: () => makeChain() };
  let hydratedAttCalled = false;
  const dlRes = await fetchExpenseAttachmentBinaryForClient({
    sheets: null,
    clientName: "FA Co",
    expenseId: "FA-BTX-801",
    attachmentId: "991",
    _deps: {
      sbCtx: { clientId: "c1", clientName: "FA Co", accountingTool: "FreeAgent", masterReadMode: "relational" },
      supabase: mockSb,
      resolveToken: async () => ({ status: 200, body: { accessToken: "fa-tok" } }),
      fetchImpl: async (url, init) => {
        const s = String(url);
        if (s.includes("/bank_transaction_explanations/801")) {
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            text: async () => JSON.stringify({ bank_transaction_explanation: { attachments: [{ url: "https://api.freeagent.com/v2/attachments/991" }] } }),
          };
        }
        if (s.includes("/attachments/991")) {
          hydratedAttCalled = true;
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            text: async () =>
              JSON.stringify({
                attachment: {
                  url: "https://api.freeagent.com/v2/attachments/991",
                  content_src: "https://freeagent-attachments.s3.amazonaws.com/btx-receipt.pdf?sig=xyz",
                  content_type: "application/pdf",
                  file_name: "btx-receipt.pdf",
                },
              }),
          };
        }
        assert.equal(init.headers?.Authorization, undefined);
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/pdf"]]),
          arrayBuffer: async () => Buffer.from("%PDF-1.4").buffer,
        };
      },
    },
  });
  assert.equal(hydratedAttCalled, true);
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.fileName, "btx-receipt.pdf");

  // "Bank Account: <Name>" prefix stripping in Balance Sheet parser
  const snaps = parseFreeAgentBalanceSheetChunk({
    bankAccountsList: [{ id: "1240877", code: "", name: "Natwest Business Current Account" }],
    openBsJson: null,
    monthlyBsJsons: [
      {
        balance_sheet: {
          current_assets: {
            accounts: [{ name: "Bank Account: Natwest Business Current Account", nominal_code: "750-1", total_debit_value: 2472 }],
          },
          current_liabilities: { accounts: [] },
          owners_equity: { accounts: [] },
        },
      },
    ],
    monthYms: ["2026-11"],
    tki: { tracked_bank_accounts: ["Natwest Business Current Account"] },
    accountingFyStartMonth: 3,
  });
  assert.equal(snaps[0].bank_accounts_json[0].accountId, "1240877");
  assert.equal(snaps[0].bank_accounts_json[0].name, "Natwest Business Current Account");
  assert.equal(snaps[0].bank_accounts_json[0].included, true);
  assert.equal(snaps[0].bank_total, 2472);
});
