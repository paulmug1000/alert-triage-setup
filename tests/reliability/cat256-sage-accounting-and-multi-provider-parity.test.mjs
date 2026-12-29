/**
 * Reliability Suite: cat256 — Sage Business Cloud Accounting (API v3.1)
 * Integration (Stages 5–6) & Multi-Provider Non-Regression Parity
 *
 * Tests behavioral execution of:
 *   Suite 1: Registry, FX polarity, labels, badges, expense source types & buildInvCompLeftRows
 *   Suite 2: Sage OAuth URL, token rotation, 60s expiry buffer, X-Business, 429 Retry-After,
 *            3xx non-follow, $items/$next pagination & maxPages overflow guard
 *   Suite 3: Sage sales invoices & credit notes (0069 line IDs, 0074 tranches, FX)
 *   Suite 4: Sage direct costs across 4 endpoints & Trial Balance monthly P&L polarity
 *   Suite 5: Sage unreconciled bank items, Base64 attachment download + 15 MB guard,
 *            deriveParentEntityId_, and parseSageBalanceSheetChunk sign normalization
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SUPPORTED_ACCOUNTING_TOOL_KEYS,
  SAGE_ACCOUNTING_UI_ENABLED,
  normalizeAccountingToolKey,
  formatAccountingToolCanonical,
  getAccountingOrgIdExtraKey,
  toCanonicalForeignPerHomeRateFromSage,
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
  SAGE_TOKEN_BUFFER_SECONDS,
  buildSageAuthUrl,
  exchangeSageCodeForTokens,
  refreshSageTokens,
  fetchSageWithRetry_,
  fetchSagePaginated_,
  getSageBusinessInfo,
  fetchSageLedgerAccounts,
  fetchSageBankAccounts,
} from "../../services/sageService.js";
import {
  fetchSageInvoicesRows_,
  fetchSageCostTransactions_,
  fetchSageMonthPlLines_,
  fetchSageUnreconciledBankItems_,
} from "../../services/sageAccountingPullService.js";
import {
  deriveParentEntityId_,
  fetchExpenseAttachmentBinaryForClient,
  MAX_ATTACHMENT_BYTES,
} from "../../services/expenseDetailsService.js";
import { parseSageBalanceSheetChunk } from "../../services/accountingBalanceSheetPullService.js";
import {
  classifyInvoiceRechargedLine_,
  summarizeInvoiceLineBreakdown_,
} from "../../services/nativeAccountingPullService.js";

test("cat256 Suite 1.1: Multi-provider registry, labels, badges & Sage source types", () => {
  assert.deepEqual([...SUPPORTED_ACCOUNTING_TOOL_KEYS], ["xero", "quickbooks", "freeagent", "sage"]);
  assert.equal(normalizeAccountingToolKey("Sage"), "sage");
  assert.equal(normalizeAccountingToolKey("Sage Business Cloud Accounting"), "sage");
  assert.equal(formatAccountingToolCanonical("sage"), "Sage");
  assert.equal(getAccountingOrgIdExtraKey("sage"), "sageBusinessId");

  assert.equal(toCanonicalForeignPerHomeRateFromSage(1.25), 1.25);
  assert.equal(toCanonicalForeignPerHomeRateFromSage(null, 0.8), 1.25);
  assert.equal(toCanonicalForeignPerHomeRateFromSage(0, 0), 1);
  assert.equal(convertStoredInvoiceAmountToHome(294, 1.25, "Sage"), 235.2);
  assert.equal(convertStoredDirectCostAmountToHome(235.2, 1.25, "Sage"), 235.2);

  // Non-regression for Xero / QB / FreeAgent
  assert.equal(convertStoredInvoiceAmountToHome(100, 1.25, "Xero"), 80);
  assert.equal(convertStoredInvoiceAmountToHome(100, 0.8, "QuickBooks"), 80);
  assert.equal(convertStoredInvoiceAmountToHome(100, 1.25, "FreeAgent"), 80);

  assert.equal(hasActiveAccountingIntegration("Sage"), true);
  assert.equal(hasActiveAccountingIntegration("None", { sage: { connected: true } }), true);
  assert.equal(formatAccountingToolDisplay("sage"), "Sage");
  assert.equal(formatConnectionToolLabel("Sage"), "Sage");
  assert.equal(getAccountingToolType("Sage"), "sage");
  assert.equal(getAccountingToolType("None", { sage: { connected: true } }), "sage");

  const attn = calculateIntegrationsAttentionCount([
    { clientName: "X", accountingTool: "Xero", crmTool: "None", integrations: { xero: { reconnectRequired: true } } },
    { clientName: "Q", accountingTool: "Quickbooks", crmTool: "None", integrations: { quickbooks: { reconnectRequired: false } } },
    { clientName: "F", accountingTool: "FreeAgent", crmTool: "None", integrations: { freeagent: { reconnectRequired: true } } },
    { clientName: "S", accountingTool: "Sage", crmTool: "None", integrations: { sage: { reconnectRequired: true } } },
  ]);
  assert.equal(attn, 3);

  assert.equal(getExpenseSourceTypeInfo("SAGE_BILL", "Sage").isBill, true);
  assert.equal(getExpenseSourceTypeInfo("SAGE_PCN", "Sage").label, "Supplier credit note");
  assert.equal(getExpenseSourceTypeInfo("SAGE_BANK_SPEND", "Sage").badgeLabel, "Bank spend");
  assert.equal(getExpenseSourceTypeInfo("SAGE_JOURNAL", "Sage").label, "Manual journal");

  const sageInvComp = buildInvCompLeftRows({
    tenantKeyInfo: { accounting_tool: "Sage", fy_start_date: "2026-01-01" },
    invAppListSeed: [[], [], []],
    invCompSeed: [["All", "Sent date", "", "", true]],
    masterBundle: {
      config: { inv_headers: [] },
      accountingInvoices: [
        {
          id: "inv-s1",
          record_kind: "invoice",
          contact_name: "Sage Client Ltd",
          invoice_number: "SI-100",
          reference: "Advisory",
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
  assert.equal(sageInvComp.invAppLeftRows[0][2], 1200);
  assert.equal(sageInvComp.invAppLeftRows[0][3], 1000);
});

test("cat256 Suite 2.1: Sage OAuth URL, rotated refresh token, 60s buffer & 3xx guard", async () => {
  assert.equal(SAGE_TOKEN_BUFFER_SECONDS, 60);

  const prevId = process.env.SAGE_CLIENT_ID;
  const prevSecret = process.env.SAGE_CLIENT_SECRET;
  process.env.SAGE_CLIENT_ID = "sage-id";
  process.env.SAGE_CLIENT_SECRET = "sage-secret";
  try {
    const authUrl = buildSageAuthUrl({
      redirectUri: "https://app.pulsedashboard.co.uk/api/integrations/sage/callback",
      state: "st2.xyz",
    });
    assert.ok(authUrl.startsWith("https://www.sageone.com/oauth2/auth/central?"));
    assert.ok(authUrl.includes("filter=apiv3.1"));
    assert.ok(authUrl.includes("scope=full_access"));

    const ex = await exchangeSageCodeForTokens({
      code: "c1",
      redirectUri: "https://app.pulsedashboard.co.uk/api/integrations/sage/callback",
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, "manual");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: "sa1", refresh_token: "sr1", expires_in: 300 }),
        };
      },
    });
    assert.equal(ex.accessToken, "sa1");
    assert.equal(ex.refreshToken, "sr1");
    assert.equal(ex.expiresIn, 300);

    // Must capture rotated refresh_token
    const ref = await refreshSageTokens("sr1", {
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, "manual");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: "sa2", refresh_token: "sr2-rotated", expires_in: 300 }),
        };
      },
    });
    assert.equal(ref.accessToken, "sa2");
    assert.equal(ref.refreshToken, "sr2-rotated");

    // 3xx rejected
    await assert.rejects(
      () => refreshSageTokens("sr2", { fetchImpl: async () => ({ ok: false, status: 302, text: async () => "" }) }),
      /unexpected redirect/i
    );
  } finally {
    if (prevId === undefined) delete process.env.SAGE_CLIENT_ID;
    else process.env.SAGE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.SAGE_CLIENT_SECRET;
    else process.env.SAGE_CLIENT_SECRET = prevSecret;
  }
});

test("cat256 Suite 2.2: X-Business header, Retry-After 429, pagination & parsers", async () => {
  const sleeps = [];
  let calls = 0;
  const res = await fetchSageWithRetry_(
    "/businesses",
    { headers: { Authorization: "Bearer tok" } },
    {
      businessId: "biz_1234",
      maxRetries: 2,
      sleepImpl: async (ms) => sleeps.push(ms),
      fetchImpl: async (_url, init) => {
        calls++;
        assert.equal(init.headers["X-Business"], "biz_1234");
        assert.equal(init.redirect, "manual");
        if (calls === 1) {
          return {
            ok: false,
            status: 429,
            statusText: "Too Many Requests",
            headers: new Map([["retry-after", "1"]]),
            text: async () => "",
          };
        }
        return { ok: true, status: 200, statusText: "OK", headers: new Map(), text: async () => JSON.stringify({ id: "biz_1234" }) };
      },
    }
  );
  assert.equal(res.ok, true);
  assert.equal(calls, 2);
  assert.equal(sleeps[0], 1500);

  // maxPages truncation guard must throw if $next is still truthy
  await assert.rejects(
    () =>
      fetchSagePaginated_({
        pathOrUrl: "/sales_invoices",
        accessToken: "tok",
        businessId: "biz_1234",
        perPage: 1,
        maxPages: 1,
        sleepImpl: async () => {},
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ $total: 2, $next: "/sales_invoices?page=2", $items: [{ id: "1" }] }),
        }),
      }),
    /exceeded 1-page safety limit/i
  );

  const makeFetch = (routes) => async (url) => {
    for (const [k, v] of Object.entries(routes)) {
      if (String(url).includes(k)) {
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(v) };
      }
    }
    return { ok: false, status: 404, headers: new Map(), text: async () => "{}" };
  };

  const biz = await getSageBusinessInfo("tok", {
    sleepImpl: async () => {},
    fetchImpl: makeFetch({
      "/businesses/biz_1234": { id: "biz_1234", name: "Sage Co Ltd", country: { id: "GB" } },
      "/businesses": { $items: [{ id: "biz_1234", name: "Sage Co Ltd" }, { id: "biz_5678", name: "Sage Sub Ltd" }] },
      "/financial_settings": {
        base_currency: { id: "GBP" },
        year_end_date: "2027-03-31",
        tax_scheme: { id: "CASH", displayed_as: "Cash Accounting" },
      },
    }),
  });
  assert.equal(biz.businessId, "biz_1234");
  assert.equal(biz.availableBusinesses.length, 2);
  assert.equal(biz.taxSchemeId, "CASH");

  const ledger = await fetchSageLedgerAccounts("tok", {
    businessId: "biz_1234",
    sleepImpl: async () => {},
    fetchImpl: makeFetch({
      "/ledger_accounts": {
        $next: null,
        $items: [
          { id: "la-sales", nominal_code: 4000, name: "Sales", ledger_account_type_id: "SALES" },
          { id: "la-cos", nominal_code: 5000, name: "Materials", ledger_account_type_id: "DIRECT_EXPENSES" },
          { id: "la-oh", nominal_code: 7500, name: "Software", ledger_account_type_id: "OVERHEADS" },
        ],
      },
    }),
  });
  assert.equal(ledger.byId.get("la-sales").group, "INCOME");
  assert.equal(ledger.byId.get("la-cos").group, "COST_OF_SALES");
  assert.equal(ledger.byId.get("la-oh").group, "ADMIN_EXPENSES");

  const banks = await fetchSageBankAccounts("tok", {
    businessId: "biz_1234",
    sleepImpl: async () => {},
    fetchImpl: makeFetch({
      "/bank_accounts": {
        $next: null,
        $items: [
          { id: "ba-1", displayed_as: "Current Account", balance: 8500.25, ledger_account: { id: "la-bank", displayed_as: "1200 Bank" } },
        ],
      },
    }),
  });
  assert.equal(banks[0].currentBalance, 8500.25);
  assert.equal(banks[0].code, "1200");
  assert.equal(banks[0].ledgerAccountId, "la-bank");
});

test("cat256 Suite 3.1: Sage sales invoices & credit notes normalize FX, line IDs & payment tranches", async () => {
  const routes = {
    "/ledger_accounts": {
      $next: null,
      $items: [{ id: "la-sales", nominal_code: 4000, name: "Sales", ledger_account_type_id: "SALES" }],
    },
    "/sales_invoices": {
      $next: null,
      $items: [
        {
          id: "inv1",
          invoice_number: "SI-001",
          contact_name: "USD Customer",
          status: { id: "PART_PAID" },
          date: "2026-06-01",
          due_date: "2026-07-01",
          currency: { id: "USD" },
          exchange_rate: "1.25",
          net_amount: "294.00",
          tax_amount: "0.00",
          total_amount: "294.00",
          outstanding_amount: "194.00",
          invoice_lines: [{ id: "line9", description: "Consulting", ledger_account: { id: "la-sales" }, net_amount: "294.00", tax_amount: "0.00" }],
          payments_allocations: [{ id: "pay7", date: "2026-06-10", amount: "100.00" }],
        },
      ],
    },
    "/sales_credit_notes": {
      $next: null,
      $items: [
        {
          id: "cn1",
          credit_note_number: "SCN-001",
          contact_name: "USD Customer",
          status: { id: "UNPAID" },
          date: "2026-06-15",
          currency: { id: "USD" },
          exchange_rate: "1.25",
          net_amount: "25.00",
          tax_amount: "0.00",
          total_amount: "25.00",
          outstanding_amount: "25.00",
          credit_note_lines: [],
        },
      ],
    },
  };

  const rows = await fetchSageInvoicesRows_({
    accessToken: "tok",
    businessId: "biz_1234",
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
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ $next: null, $items: [] }) };
    },
  });

  assert.equal(rows.length, 2);
  const inv = rows[0];
  assert.equal(inv[0], "SAGE-INV-inv1");
  assert.equal(inv[16], 1.25);
  assert.equal(convertStoredInvoiceAmountToHome(inv[13], inv[16], "Sage"), 235.2);
  assert.equal(JSON.parse(inv[18])[0].id, "SAGE-INV-inv1-Lline9");
  assert.equal(JSON.parse(inv[20])[0].amount, 100);
  assert.equal(rows[1][0], "SAGE-CN-cn1");
  assert.equal(rows[1][4], "ACCRECCREDIT");
});

test("cat256 Suite 4.1: Sage direct costs (4 endpoints) & Trial Balance P&L polarity", async () => {
  const routes = {
    "/ledger_accounts": {
      $next: null,
      $items: [
        { id: "la-cos", nominal_code: 5000, name: "Contractors", ledger_account_type_id: "DIRECT_EXPENSES" },
        { id: "la-oh", nominal_code: 7500, name: "Software", ledger_account_type_id: "OVERHEADS" },
      ],
    },
    "/purchase_invoices": {
      $next: null,
      $items: [
        {
          id: "pi1",
          vendor_reference: "BILL-1",
          contact_name: "Cloud Vendor",
          status: { id: "UNPAID" },
          date: "2026-06-05",
          due_date: "2026-07-05",
          currency: { id: "USD" },
          exchange_rate: "1.25",
          net_amount: "125.00",
          tax_amount: "0.00",
          total_amount: "125.00",
          outstanding_amount: "125.00",
          invoice_lines: [{ id: "l1", description: "Hosting", ledger_account: { id: "la-oh" }, net_amount: "125.00", tax_amount: "0.00" }],
        },
      ],
    },
    "/purchase_credit_notes": {
      $next: null,
      $items: [
        {
          id: "pcn1",
          vendor_reference: "PCN-1",
          contact_name: "Cloud Vendor",
          status: { id: "PAID" },
          date: "2026-06-10",
          currency: { id: "GBP" },
          exchange_rate: "1",
          net_amount: "20.00",
          tax_amount: "4.00",
          total_amount: "24.00",
          outstanding_amount: "0.00",
          credit_note_lines: [{ id: "cl1", description: "Rebate", ledger_account: { id: "la-oh" }, net_amount: "20.00", tax_amount: "4.00" }],
        },
      ],
    },
    "/other_payments": {
      $next: null,
      $items: [
        {
          id: "op1",
          transaction_type_id: "OTHER_PAYMENT",
          date: "2026-06-08",
          reference: "SaaS",
          payment_lines: [{ id: "pl1", ledger_account: { id: "la-oh" }, amount: "30.00", tax_amount: "6.00", details: "Tool" }],
        },
        {
          id: "op2",
          transaction_type_id: "OTHER_PAYMENT_REFUND",
          date: "2026-06-09",
          reference: "Refund",
          payment_lines: [{ id: "pl2", ledger_account: { id: "la-oh" }, amount: "10.00", tax_amount: "2.00", details: "Refund" }],
        },
      ],
    },
    "/journals": {
      $next: null,
      $items: [
        {
          id: "j1",
          date: "2026-06-30",
          reference: "JNL-1",
          description: "Accrual",
          journal_lines: [{ id: "jl1", ledger_account: { id: "la-cos" }, debit: "400.00", credit: "0.00", details: "June accrual" }],
        },
      ],
    },
  };

  const rows = await fetchSageCostTransactions_({
    targetCodes: [],
    accessToken: "tok",
    businessId: "biz_1234",
    cutoffDate: new Date("2026-01-01"),
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      for (const [k, v] of Object.entries(routes)) {
        if (String(url).includes(k)) {
          return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(v) };
        }
      }
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ $next: null, $items: [] }) };
    },
  });

  assert.equal(rows.length, 5);
  assert.equal(rows.find((r) => String(r[8]).startsWith("SAGE-BILL-pi1"))[2], 100); // 125 / 1.25
  assert.equal(rows.find((r) => String(r[8]).startsWith("SAGE-PCN-pcn1"))[2], -20);
  assert.equal(rows.find((r) => r[8] === "SAGE-OPAY-op1")[2], 30);
  assert.equal(rows.find((r) => r[8] === "SAGE-OPAY-op2")[2], -10);
  const jnl = rows.find((r) => String(r[8]).startsWith("SAGE-JNL-j1"));
  assert.equal(jnl[2], 400);
  assert.ok(jnl._journalMeta);

  const pl = await fetchSageMonthPlLines_({
    accessToken: "tok",
    businessId: "biz_1234",
    fromStr: "2026-06-01",
    toStr: "2026-06-30",
    ledgerAccountsData: {
      byId: new Map([
        ["s", { name: "Sales", group: "INCOME" }],
        ["c", { name: "Materials", group: "COST_OF_SALES" }],
        ["e", { name: "Software", group: "ADMIN_EXPENSES" }],
      ]),
      byCode: new Map(),
    },
    sleepImpl: async () => {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () =>
        JSON.stringify({
          $items: [
            { id: "s", name: "Sales", debit: "0.00", credit: "10000.00" },
            { id: "c", name: "Materials", debit: "3000.00", credit: "0.00" },
            { id: "e", name: "Software", debit: "1000.00", credit: "0.00" },
          ],
        }),
    }),
  });
  assert.equal(pl.valuesByTitle.get("Sales"), "10000.00");
  assert.equal(pl.valuesByTitle.get("Gross Profit"), "7000.00");
  assert.equal(pl.valuesByTitle.get("Net Profit"), "6000.00");
});

test("cat256 Suite 5.1: Sage unreconciled items, Base64 attachment & 15 MB guard, Balance Sheet parser", async () => {
  assert.equal(deriveParentEntityId_("SAGE-BILL-abc-L1", "", "sage"), "abc");
  assert.equal(deriveParentEntityId_("SAGE-OPAY-xyz", "", "sage"), "xyz");

  const unrecon = await fetchSageUnreconciledBankItems_({
    accessToken: "tok",
    businessId: "biz_1234",
    toDate: "2026-06-30",
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      if (String(url).includes("/bank_accounts")) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ $next: null, $items: [{ id: "ba-1", displayed_as: "Main" }] }),
        };
      }
      if (String(url).includes("/other_payments")) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () =>
            JSON.stringify({
              $next: null,
              $items: [{ id: "op9", reconciled: false, transaction_type_id: "OTHER_PAYMENT", date: "2026-06-12", total_amount: "45.00", reference: "Taxi" }],
            }),
        };
      }
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ $next: null, $items: [] }) };
    },
  });
  assert.equal(unrecon.unreconItems.length, 1);
  assert.equal(unrecon.unreconItems[0].amount, 45);
  assert.equal(unrecon.unreconItems[0].direction, "out");

  // Attachment Base64 download & 15 MB guard
  const chainResult = {
    data: [{
      id: "r1",
      external_id: "SAGE-BILL-pi1-L1",
      source_type: "SAGE_BILL",
      source_id: "SAGE-BILL-pi1",
      bill_details: { provider: "sage", entityType: "SAGE_BILL", parentId: "pi1" },
    }],
    error: null,
  };
  const makeChain = () => {
    const ch = { select: () => ch, eq: () => ch, ilike: () => ch, maybeSingle: async () => ({ data: { accounting_tool: "Sage" }, error: null }), limit: async () => chainResult };
    return ch;
  };
  const baseDeps = {
    sbCtx: { clientId: "cid-1", clientName: "Sage Co", accountingTool: "Sage", masterReadMode: "relational" },
    supabase: { from: () => makeChain() },
    resolveToken: async () => ({ status: 200, body: { accessToken: "satok", tenantId: "biz_1234" } }),
  };

  const dlOk = await fetchExpenseAttachmentBinaryForClient({
    sheets: null,
    clientName: "Sage Co",
    expenseId: "SAGE-BILL-pi1-L1",
    attachmentId: "att1",
    _deps: {
      ...baseDeps,
      fetchImpl: async (_url, init) => {
        assert.equal(init.headers["X-Business"], "biz_1234");
        assert.equal(init.redirect, "manual");
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () =>
            JSON.stringify({
              id: "att1",
              attachment_context_id: "pi1",
              file_name: "invoice.pdf",
              mime_type: "application/pdf",
              file_size: 8,
              file: Buffer.from("%PDF-1.4").toString("base64"),
            }),
        };
      },
    },
  });
  assert.equal(dlOk.ok, true);
  assert.equal(dlOk.fileName, "invoice.pdf");
  assert.equal(dlOk.buffer.toString("utf8"), "%PDF-1.4");

  const dlBig = await fetchExpenseAttachmentBinaryForClient({
    sheets: null,
    clientName: "Sage Co",
    expenseId: "SAGE-BILL-pi1-L1",
    attachmentId: "attBig",
    _deps: {
      ...baseDeps,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () =>
          JSON.stringify({
            id: "attBig",
            attachment_context_id: "pi1",
            file_name: "huge.pdf",
            file_size: MAX_ATTACHMENT_BYTES + 1,
            file: "AAAA",
          }),
      }),
    },
  });
  assert.equal(dlBig.ok, false);
  assert.equal(dlBig.status, 413);

  const snaps = parseSageBalanceSheetChunk({
    ledgerAccountsData: {
      byId: new Map([
        ["la-bank", { id: "la-bank", code: "1200", name: "Main Bank", group: "BANK", typeId: "BANK" }],
        ["la-ar", { id: "la-ar", code: "1100", name: "Trade Debtors", group: "ASSET", typeId: "TRADE_DEBTORS" }],
        ["la-ap", { id: "la-ap", code: "2100", name: "Trade Creditors", group: "LIABILITY", typeId: "TRADE_CREDITORS" }],
        ["la-vat", { id: "la-vat", code: "2202", name: "VAT Liability", group: "LIABILITY", typeId: "CURRENT_LIABILITIES" }],
        ["la-ct", { id: "la-ct", code: "2320", name: "Corporation Tax", group: "LIABILITY", typeId: "CURRENT_LIABILITIES" }],
        ["la-div", { id: "la-div", code: "3200", name: "Dividends", group: "EQUITY", typeId: "EQUITY" }],
        ["la-dla", { id: "la-dla", code: "2300", name: "Directors Loan Account", group: "LIABILITY", typeId: "CURRENT_LIABILITIES" }],
      ]),
      byCode: new Map(),
    },
    bankAccountsList: [{ id: "ba-1", ledgerAccountId: "la-bank", code: "1200", name: "Main Bank" }],
    openTbJson: { $items: [{ id: "la-div", closing_balance: { debit: "1000", credit: "0" } }] },
    monthlyTbJsons: [
      {
        $items: [
          { id: "la-bank", nominal_code: 1200, name: "Main Bank", closing_balance: { debit: "15000", credit: "0" } },
          { id: "la-ar", nominal_code: 1100, name: "Trade Debtors", closing_balance: { debit: "4000", credit: "0" } },
          { id: "la-ap", nominal_code: 2100, name: "Trade Creditors", closing_balance: { debit: "0", credit: "800" } },
          { id: "la-vat", nominal_code: 2202, name: "VAT Liability", closing_balance: { debit: "0", credit: "1200" } },
          { id: "la-ct", nominal_code: 2320, name: "Corporation Tax", closing_balance: { debit: "0", credit: "2500" } },
          { id: "la-div", nominal_code: 3200, name: "Dividends", closing_balance: { debit: "2200", credit: "0" } },
          { id: "la-dla", nominal_code: 2300, name: "Directors Loan Account", closing_balance: { debit: "300", credit: "0" } },
        ],
      },
    ],
    monthYms: ["2026-06"],
    tki: { tracked_bank_accounts: ["Main Bank"] },
    accountingFyStartMonth: 4,
  });
  assert.equal(snaps[0].accounting_tool, "Sage");
  assert.equal(snaps[0].bank_total, 15000);
  assert.equal(snaps[0].ar_total, 4000);
  assert.equal(snaps[0].ap_total, 800);
  assert.equal(snaps[0].vat_liability, 1200);
  assert.equal(snaps[0].corp_tax_liability, 2500);
  assert.equal(snaps[0].dividends_period_movement, 1200);
  assert.equal(snaps[0].dla_period_movement, 300);
});

test("cat256 Suite 1.2: Sage UI feature gate enables Sage across all accounting tool selectors", () => {
  assert.equal(SAGE_ACCOUNTING_UI_ENABLED, true);
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

  const clientSettingsSrc = fs.readFileSync(path.join(rootDir, "components/ClientSettingsView.jsx"), "utf8");
  assert.ok(clientSettingsSrc.includes('const ACCOUNTING_TOOL_OPTIONS = ["None", "Xero", "Quickbooks", "FreeAgent", "Sage"];'));

  for (const rel of [
    "components/OnboardClientModal.jsx",
    "components/OnboardingChecklistView.jsx",
    "components/SetupView.jsx",
  ]) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    assert.ok(src.includes('<option value="Sage">Sage</option>'), `${rel} must expose <option value="Sage">Sage</option> when SAGE_ACCOUNTING_UI_ENABLED is true`);
  }

  const setupSrc = fs.readFileSync(path.join(rootDir, "components/SetupView.jsx"), "utf8");
  assert.ok(setupSrc.includes('const isAccountingOAuth = ["xero", "quickbooks", "freeagent", "sage"].includes(accountingTool.toLowerCase());'));

  const intSrc = fs.readFileSync(path.join(rootDir, "components/IntegrationsView.jsx"), "utf8");
  assert.ok(intSrc.includes('SAGE_ACCOUNTING_UI_ENABLED && accToolType === "sage"'));
  assert.ok(intSrc.includes("<SageCard"));

  const connectSrc = fs.readFileSync(path.join(rootDir, "pages/api/integrations/sage/connect.js"), "utf8");
  assert.ok(connectSrc.includes("if (!SAGE_ACCOUNTING_UI_ENABLED)"));

  const setupSvcSrc = fs.readFileSync(path.join(rootDir, "services/setupService.js"), "utf8");
  assert.ok(setupSvcSrc.includes('...(SAGE_ACCOUNTING_UI_ENABLED ? ["sage"] : []),'));
});

test("cat256 Suite 5.2: live Sage v3.1 nuances (trial_balance ledger_accounts, attachment context type & /file binary, contact_payment.id & bank code)", async () => {
  const { extractSageTrialBalanceItems_, mapSageEntityToAttachmentContextType_ } = await import("../../services/sageService.js");
  assert.equal(extractSageTrialBalanceItems_({ ledger_accounts: [{ id: "1" }] }).length, 1);
  assert.equal(extractSageTrialBalanceItems_({ $items: [{ id: "2" }] }).length, 1);
  assert.equal(mapSageEntityToAttachmentContextType_("SAGE_BILL"), "PURCHASE_INVOICE");
  assert.equal(mapSageEntityToAttachmentContextType_("SAGE_PCN"), "PURCHASE_CREDIT_NOTE");
  assert.equal(mapSageEntityToAttachmentContextType_("SAGE_BANK_SPEND"), "OTHER_PAYMENT");

  // Bank account trailing nominal code (1200)
  const banks = await fetchSageBankAccounts("tok", {
    businessId: "biz_1234",
    sleepImpl: async () => {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () =>
        JSON.stringify({
          $items: [
            {
              id: "ba-uuid",
              displayed_as: "Bank Account (1200)",
              ledger_account: { id: "la-bank-uuid", displayed_as: "Bank Account (1200)" },
              balance: "1860.00",
            },
          ],
          $next: null,
        }),
    }),
  });
  assert.equal(banks[0].code, "1200");
  assert.equal(banks[0].ledgerAccountId, "la-bank-uuid");

  // Trial balance `ledger_accounts` envelope matching `laEntry.code` & `bankByLedgerId`
  const snaps = parseSageBalanceSheetChunk({
    ledgerAccountsData: {
      byId: new Map([
        ["la-bank-uuid", { id: "la-bank-uuid", code: "1200", name: "Bank Account", group: "BANK", typeId: "BANK" }],
        ["la-ar", { id: "la-ar", code: "1100", name: "Trade Debtors", group: "ASSET", typeId: "TRADE_DEBTORS" }],
        ["la-ap", { id: "la-ap", code: "2100", name: "Trade Creditors", group: "LIABILITY", typeId: "TRADE_CREDITORS" }],
        ["la-vat", { id: "la-vat", code: "2200", name: "VAT on Sales", group: "LIABILITY", typeId: "CURRENT_LIABILITIES" }],
      ]),
      byCode: new Map(),
    },
    bankAccountsList: banks,
    openTbJson: null,
    monthlyTbJsons: [
      {
        from_date: "1900-01-01",
        to_date: "2026-11-30",
        ledger_accounts: [
          { id: "la-bank-uuid", displayed_as: "Bank Account (1200)", closing_balance: { debit: "1860", credit: "0" } },
          { id: "la-ar", displayed_as: "Trade Debtors (1100)", closing_balance: { debit: "1500", credit: "0" } },
          { id: "la-ap", displayed_as: "Trade Creditors (2100)", closing_balance: { debit: "0", credit: "120" } },
          { id: "la-vat", displayed_as: "VAT on Sales (2200)", closing_balance: { debit: "0", credit: "570" } },
        ],
      },
    ],
    monthYms: ["2026-11"],
    tki: { tracked_bank_accounts: ["Bank Account (1200)"] },
    accountingFyStartMonth: 1,
  });
  assert.equal(snaps[0].bank_total, 1860);
  assert.equal(snaps[0].bank_accounts_json[0].accountId, "ba-uuid");
  assert.equal(snaps[0].ar_total, 1500);
  assert.equal(snaps[0].ap_total, 120);
  assert.equal(snaps[0].vat_liability, 570);

  // Attachment binary download via `$file_path` (`/attachments/{id}/file`) + `attachment_context.id` check
  const chainResult = {
    data: [
      {
        id: "row-s-att",
        external_id: "SAGE-BILL-pi1-L1",
        source_type: "SAGE_BILL",
        source_id: "SAGE-BILL-pi1",
        bill_details: { provider: "sage", entityType: "SAGE_BILL", parentId: "pi1" },
      },
    ],
    error: null,
  };
  const makeChain = () => {
    const ch = {
      select: () => ch,
      eq: () => ch,
      ilike: () => ch,
      maybeSingle: async () => ({ data: { accounting_tool: "Sage" }, error: null }),
      limit: async () => chainResult,
    };
    return ch;
  };
  const dlFile = await fetchExpenseAttachmentBinaryForClient({
    sheets: null,
    clientName: "Sage Co",
    expenseId: "SAGE-BILL-pi1-L1",
    attachmentId: "att-bin",
    _deps: {
      sbCtx: { clientId: "cid-s", clientName: "Sage Co", accountingTool: "Sage", masterReadMode: "relational" },
      supabase: { from: () => makeChain() },
      resolveToken: async () => ({ status: 200, body: { accessToken: "sg-tok", tenantId: "biz_1234" } }),
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/attachments/att-bin")) {
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            text: async () =>
              JSON.stringify({
                id: "att-bin",
                attachment_context: { id: "pi1" },
                file_name: "bill.pdf",
                mime_type: "application/pdf",
                file_size: 8,
                $file_path: "/attachments/att-bin/file",
              }),
          };
        }
        assert.ok(String(url).endsWith("/attachments/att-bin/file"));
        assert.equal(init.headers["X-Business"], "biz_1234");
        assert.equal(init.redirect, "manual");
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/pdf"]]),
          arrayBuffer: async () => new Uint8Array(Buffer.from("%PDF-1.4")).buffer,
        };
      },
    },
  });
  assert.equal(dlFile.ok, true);
  assert.equal(dlFile.fileName, "bill.pdf");
  assert.equal(dlFile.buffer.toString("utf8"), "%PDF-1.4");
});
