import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);

function createSupabasePayloadStub({
  tenantKeyInfo = null,
  employees = [],
  contractors = [],
  agreements = [],
  instalments = [],
  aliases = [],
  jobs = [],
  series = [],
} = {}) {
  const tables = {
    pulse_tenant_key_info: tenantKeyInfo ? [tenantKeyInfo] : [],
    pulse_employees: employees,
    pulse_outgoing_items: contractors,
    pulse_job_commissions: agreements,
    pulse_job_commission_instalments: instalments,
    pulse_commission_payee_aliases: aliases,
    pulse_jobs: jobs,
    pulse_retainer_series: series,
  };

  function makeQuery(tableName) {
    let rows = [...(tables[tableName] || [])];
    let rangeBounds = null;
    const filters = [];

    const runFilter = () => {
      let out = [...rows];
      for (const f of filters) {
        if (f.op === "eq") out = out.filter((r) => r?.[f.col] === f.val);
      }
      if (rangeBounds) {
        out = out.slice(rangeBounds[0], rangeBounds[1] + 1);
      }
      return out;
    };

    const q = {
      select: () => q,
      eq: (col, val) => {
        filters.push({ op: "eq", col, val });
        return q;
      },
      order: () => q,
      limit: (n) => {
        rows = rows.slice(0, n);
        return q;
      },
      range: (from, to) => {
        rangeBounds = [from, to];
        return q;
      },
      maybeSingle: async () => {
        const res = runFilter();
        return { data: res[0] || null, error: null };
      },
      single: async () => {
        const res = runFilter();
        return { data: res[0] || null, error: null };
      },
      then: (resolve, reject) => Promise.resolve({ data: runFilter(), error: null }).then(resolve, reject),
    };
    return q;
  }

  return {
    from: (tableName) => makeQuery(tableName),
  };
}

function withMockedFrontendLoader(fn) {
  const origResolve = Module._resolveFilename;
  const origLoad = Module._load;
  const origJsx = require.extensions[".jsx"];
  const origJs = require.extensions[".js"];
  const origConsoleError = console.error;
  const loadedFiles = [];

  const compileFile = (mod, filename) => {
    const src = fs.readFileSync(filename, "utf8");
    const out = ts.transpileModule(src, {
      fileName: filename,
      compilerOptions: {
        jsx: ts.JsxEmit.React,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
        allowJs: true,
      },
    });
    loadedFiles.push(filename);
    mod._compile(out.outputText, filename);
  };

  Module._resolveFilename = function (request, parent, isMain, options) {
    if (
      request === "next/router" ||
      request === "next/head" ||
      request === "next/link" ||
      request === "next/dynamic" ||
      request.endsWith("/hooks/useAuth") ||
      request.endsWith("/hooks/useAppGlobals")
    ) {
      return `__mock_${request}__`;
    }
    try {
      return origResolve.call(this, request, parent, isMain, options);
    } catch (err) {
      if (request.startsWith(".") && parent?.filename) {
        const base = path.resolve(path.dirname(parent.filename), request);
        for (const ext of [".jsx", ".js", "/index.jsx", "/index.js"]) {
          if (fs.existsSync(base + ext)) return base + ext;
        }
      }
      throw err;
    }
  };

  Module._load = function (request, parent, isMain) {
    if (request === "next/router") {
      return {
        useRouter: () => ({
          isReady: true,
          pathname: "/portal",
          asPath: "/portal",
          query: {},
          push: () => Promise.resolve(),
          replace: () => Promise.resolve(),
          prefetch: () => Promise.resolve(),
        }),
      };
    }
    if (request === "next/head" || request === "next/link") {
      return ({ children }) => children || null;
    }
    if (request === "next/dynamic") {
      return () => () => null;
    }
    if (request === "./jobs/PmaJobModalHost" || request.endsWith("/PmaJobModalHost")) {
      return () => null;
    }
    if (request.endsWith("/hooks/useClientCommissions")) {
      return {
        useClientCommissions: () => ({
          data: {
            schemaReady: true,
            settings: {},
            agreements: [
              {
                id: "agr-ssr-1",
                jobId: "job-ssr-1",
                tabType: "confirmed",
                payeeType: "contractor",
                payeeDisplayName: "Noughts & Ones",
                calcBasis: "pct_fee_revenue",
                ratePct: 0.1,
                fixedAmount: 0,
                calculatedTotal: 500,
                paymentTrigger: "on_client_payment",
                retainerDurationMode: "ongoing",
                source: "manual",
                customerName: "Alpha Ltd",
                jobName: "Website Rebuild",
                projectCode: "WEB-1",
                jobRevenue: 5000,
                jobStartDate: "2026-11-05",
                jobEndDate: "2026-12-31",
                jobNoEndDate: false,
                isRetainer: false,
                isVariableRetainer: false,
                instalmentCount: 1,
              },
              {
                id: "agr-ssr-2",
                jobId: "job-ssr-2",
                retainerSeriesId: "ser-ssr-2",
                tabType: "confirmed",
                payeeType: "contractor",
                payeeDisplayName: "Noughts & Ones",
                calcBasis: "pct_fee_revenue",
                ratePct: 0.1,
                fixedAmount: 0,
                calculatedTotal: 250,
                paymentTrigger: "on_client_payment",
                retainerDurationMode: "ongoing",
                source: "manual",
                customerName: "Beta Co",
                jobName: "Monthly Support",
                projectCode: "RET-2",
                jobRevenue: 2500,
                jobStartDate: "2026-11-01",
                jobEndDate: "No end date",
                jobNoEndDate: true,
                isRetainer: true,
                isVariableRetainer: false,
                instalmentCount: 1,
              },
            ],
            instalments: [
              {
                id: "inst-ssr-1",
                commissionId: "agr-ssr-1",
                jobId: "job-ssr-1",
                scheduledYm: "2027-01",
                paymentDate: "2027-01-31",
                payeeType: "contractor",
                payeeDisplayName: "Noughts & Ones",
                customerName: "Alpha Ltd",
                jobName: "Website Rebuild",
                jobRevenue: 5000,
                isRetainer: false,
                isVariableRetainer: false,
                effectiveAmount: 500,
                likelihoodPct: 1,
                status: "payable",
              },
              {
                id: "inst-ssr-2",
                commissionId: "agr-ssr-2",
                jobId: "job-ssr-2",
                retainerSeriesId: "ser-ssr-2",
                scheduledYm: "2027-01",
                paymentDate: "2027-01-31",
                payeeType: "contractor",
                payeeDisplayName: "Noughts & Ones",
                customerName: "Beta Co",
                jobName: "Monthly Support",
                jobRevenue: 2500,
                isRetainer: true,
                isVariableRetainer: false,
                effectiveAmount: 250,
                likelihoodPct: 1,
                status: "scheduled",
              },
            ],
            deals: [],
            aliases: [],
            employees: [],
            contractors: [],
            expenseCategories: [],
            externalPayees: [
              { id: "ep-1", name: "Noughts & Ones", vatApplicable: "Yes", defaultCostType: "delivery", source: "saved" },
              { id: "dc-1", name: "Tune In Limited", vatApplicable: "Yes", defaultCostType: "delivery", source: "direct_cost" },
            ],
            discoveredCrmPayees: [
              { name: "Patrick", normalized: "patrick", dealCount: 4, status: "unmapped", resolvedPayeeType: "", resolvedPayeeName: "" },
              { name: "N&O", normalized: "n&o", dealCount: 2, status: "aliased", resolvedPayeeType: "contractor", resolvedPayeeName: "Noughts & Ones" },
            ],
            summary: { totalPayable: 500, totalScheduled: 0, totalPipelineWeighted: 0, totalPaid: 0, unlinkedCount: 0 },
          },
          loading: false,
          error: null,
          reload: () => Promise.resolve(),
        }),
      };
    }
    if (request.endsWith("/hooks/useAuth")) {
      return {
        useAuth: () => ({
          user: { email: "admin@pulse.test", role: "Admin", isAdmin: true, isReadOnly: false },
          isAuthenticated: true,
          authChecking: false,
        }),
      };
    }
    if (request.endsWith("/hooks/useAppGlobals")) {
      return {
        useAppGlobals: () => ({
          invalidateCachedClientData: () => {},
          activePmaClient: null,
        }),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  require.extensions[".jsx"] = compileFile;
  require.extensions[".js"] = function (mod, filename) {
    if (filename.includes("node_modules")) return origJs(mod, filename);
    return compileFile(mod, filename);
  };

  console.error = (...args) => {
    const first = String(args[0] || "");
    if (first.includes("non-boolean attribute `jsx`") || first.includes("non-boolean attribute `global`")) {
      return;
    }
    origConsoleError(...args);
  };

  try {
    return fn();
  } finally {
    console.error = origConsoleError;
    Module._resolveFilename = origResolve;
    Module._load = origLoad;
    if (origJsx) require.extensions[".jsx"] = origJsx;
    else delete require.extensions[".jsx"];
    require.extensions[".js"] = origJs;
    for (const f of loadedFiles) {
      delete require.cache[f];
    }
  }
}

test("Cat103: loadClientCommissionsPayload builds seriesTotalsBySeriesId, collapses series deals, and Senior (Restricted) redacts details", async () => {
  const { loadClientCommissionsPayload, redactCommissionsPayloadForUser } = await import(
    "../../services/commissionsService.js"
  );

  const clientId = "11111111-1111-4111-8111-111111111111";
  const seriesId = "22222222-2222-4222-8222-222222222222";
  const jobInSeriesId = "33333333-3333-4333-8333-333333333333";
  const standardJobId = "44444444-4444-4444-8444-444444444444";
  const copiedPipelineJobId = "55555555-5555-4555-8555-555555555555";
  const empId = "66666666-6666-4666-8666-666666666666";
  const agrSeriesId = "77777777-7777-4777-8777-777777777777";
  const agrJobId = "88888888-8888-4888-8888-888888888888";

  const supabaseStub = createSupabasePayloadStub({
    tenantKeyInfo: {
      client_id: clientId,
      client_name: "Acme Studio",
      key_info_extra: { commissions: { enabled: true, portalMenuVisible: "auto" } },
    },
    employees: [{ id: empId, client_id: clientId, employee_name: "Sam Jones", role_title: "BD Lead", delivery_pct: 0 }],
    contractors: [],
    series: [
      {
        id: seriesId,
        client_id: clientId,
        tab_type: "confirmed",
        series_type: "variable",
        customer_name: "Alpha Corp",
        series_name: "Monthly Advisory",
        project_code: "AC-01",
        base_revenue: 5000,
        base_direct_costs: 500,
      },
    ],
    jobs: [
      {
        id: jobInSeriesId,
        client_id: clientId,
        tab_type: "confirmed",
        customer_name: "Alpha Corp",
        job_name: "Monthly Advisory - Jan",
        revenue: 5000,
        direct_costs: 500,
        recharged_expenses: 0,
        retainer_series_id: seriesId,
        copied_to_confirmed: "",
      },
      {
        id: standardJobId,
        client_id: clientId,
        tab_type: "pipeline",
        customer_name: "Beta Ltd",
        job_name: "Website Overhaul",
        project_code: "BL-02",
        revenue: 20000,
        direct_costs: 2000,
        recharged_expenses: 0,
        likelihood_pct: 0.5,
        copied_to_confirmed: "",
      },
      {
        id: copiedPipelineJobId,
        client_id: clientId,
        tab_type: "pipeline",
        customer_name: "Beta Ltd",
        job_name: "Copied Pipeline Job",
        revenue: 1000,
        direct_costs: 0,
        recharged_expenses: 0,
        likelihood_pct: 0.5,
        copied_to_confirmed: "Yes",
      },
    ],
    agreements: [
      {
        id: agrSeriesId,
        client_id: clientId,
        job_id: null,
        retainer_series_id: seriesId,
        tab_type: "confirmed",
        payee_type: "employee",
        employee_id: empId,
        outgoing_item_id: null,
        payee_display_name: "Sam Jones",
        calc_basis: "pct_fee_revenue",
        rate_pct: 0.1,
        fixed_amount: 0,
        payment_trigger: "on_confirmation",
        retainer_duration_mode: "ongoing",
        sort_order: 1,
      },
      {
        id: agrJobId,
        client_id: clientId,
        job_id: standardJobId,
        retainer_series_id: null,
        tab_type: "pipeline",
        payee_type: "employee",
        employee_id: empId,
        outgoing_item_id: null,
        payee_display_name: "Sam Jones",
        calc_basis: "fixed_amount",
        rate_pct: 0,
        fixed_amount: 1000,
        payment_trigger: "on_confirmation",
        sort_order: 2,
      },
    ],
    instalments: [
      {
        id: "99999999-9999-4999-8999-999999999991",
        client_id: clientId,
        commission_id: agrSeriesId,
        job_id: jobInSeriesId,
        status: "scheduled",
        scheduled_ym: "2026-06",
        unweighted_amount: 500,
        likelihood_pct: 1,
        effective_amount: 500,
      },
      {
        id: "99999999-9999-4999-8999-999999999992",
        client_id: clientId,
        commission_id: agrJobId,
        job_id: standardJobId,
        status: "pipeline",
        scheduled_ym: "2026-07",
        unweighted_amount: 1000,
        likelihood_pct: 0.5,
        effective_amount: 500,
      },
    ],
  });

  const payload = await loadClientCommissionsPayload({
    clientId,
    clientName: "Acme Studio",
    supabase: supabaseStub,
  });

  assert.equal(payload.schemaReady, true);
  assert.equal(payload.seriesTotalsBySeriesId[seriesId].totalEffectiveCommission, 500);
  assert.equal(payload.seriesTotalsBySeriesId[seriesId].agreementCount, 1);
  assert.equal(payload.jobTotalsByJobId[standardJobId].totalUnweightedCommission, 1000);
  assert.equal(payload.jobTotalsByJobId[standardJobId].totalEffectiveCommission, 500);

  // Deals list must collapse variable retainer jobs under series and omit copied-to-confirmed pipeline jobs
  assert.equal(payload.deals.length, 2);
  assert.ok(payload.deals.some((d) => d.dealKey === `series:${seriesId}` && d.isVariableRetainer === true));
  assert.ok(payload.deals.some((d) => d.dealKey === `job:${standardJobId}`));
  assert.ok(!payload.deals.some((d) => d.jobId === copiedPipelineJobId));

  // Senior (Restricted) redaction keeps aggregate totals only
  const seniorView = redactCommissionsPayloadForUser(payload, {
    role: "Senior (Restricted)",
    isSenior: true,
    isAdmin: false,
  });
  assert.equal(seniorView.restricted, true);
  assert.equal(seniorView.agreements, undefined);
  assert.equal(seniorView.instalments, undefined);
  assert.equal(seniorView.deals, undefined);
  assert.equal(seniorView.employees, undefined);
  assert.equal(seniorView.seriesTotalsBySeriesId[seriesId].totalEffectiveCommission, 500);
  assert.equal(seniorView.jobTotalsByJobId[standardJobId].totalEffectiveCommission, 500);

  // Full Standard user retains agreements/deals without Admin-only mutation of original payload
  const standardView = redactCommissionsPayloadForUser(payload, {
    role: "Standard",
    isAdmin: false,
  });
  assert.equal(standardView.agreements.length, 2);
  assert.equal(standardView.deals.length, 2);
  const stdSeriesAgr = standardView.agreements.find((a) => a.retainerSeriesId === seriesId);
  assert.equal(stdSeriesAgr.jobRevenue, 5000);
  assert.equal(stdSeriesAgr.isRetainer, true);
  assert.equal(stdSeriesAgr.isVariableRetainer, true);
  const stdJobAgr = standardView.agreements.find((a) => a.jobId === standardJobId);
  assert.equal(stdJobAgr.jobRevenue, 20000);
  assert.equal(stdJobAgr.isRetainer, false);
  const stdSeriesInst = standardView.instalments.find((i) => i.commissionId === agrSeriesId);
  assert.equal(stdSeriesInst.isRetainer, true);
  assert.equal(stdSeriesInst.isVariableRetainer, true);
  assert.equal(stdSeriesInst.jobRevenue, 5000);
  const stdJobInst = standardView.instalments.find((i) => i.commissionId === agrJobId);
  assert.equal(stdJobInst.isRetainer, false);
  assert.equal(stdJobInst.isVariableRetainer, false);
  assert.equal(stdJobInst.jobRevenue, 20000);
});

test("Cat103: PMA page title and Portal URL state support commissions", async () => {
  const { getPmaPageTitle } = await import("../../utils/pmaPageTitle.js");
  const { normalizePortalViewSlug, VIEW_ALLOWED_PARAM_KEYS } = await import("../../utils/portalUrlState.js");

  assert.equal(getPmaPageTitle({ isAuthenticated: true, activeNav: "commissions" }), "PMA - Commissions");
  assert.equal(normalizePortalViewSlug("commissions"), "commissions");
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.commissions.includes("section"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.commissions.includes("status"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.commissions.includes("payee"));
});

test("Cat103: Stage 2 UI components render cleanly via SSR", () => {
  const htmlResults = withMockedFrontendLoader(() => {
    const React = require("react");
    const ReactDOMServer = require("react-dom/server");
    const CommissionsView = require(path.join(ROOT, "components/CommissionsView.jsx")).default;
    const PortalCommissionsView = require(path.join(ROOT, "components/portal/PortalCommissionsView.jsx")).default;
    const JobCommissionsModal = require(path.join(ROOT, "components/JobCommissionsModal.jsx")).default;

    const pmaNoClientHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(CommissionsView, {
        allOutgoingsClients: [{ clientId: "c1", clientName: "Acme" }, { clientId: "c2", clientName: "Beta" }],
        styles: { button: {}, buttonSecondary: {} },
      })
    );

    const portalStandardHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(PortalCommissionsView, {
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "Acme Studio",
        syncUrl: false,
      })
    );

    const portalRestrictedHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(PortalCommissionsView, {
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "Acme Studio",
        isSeniorRestricted: true,
        syncUrl: false,
      })
    );

    const pmaWithClientHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(CommissionsView, {
        allOutgoingsClients: [{ clientId: "11111111-1111-4111-8111-111111111111", clientName: "Acme Studio" }],
        managedClient: { clientId: "11111111-1111-4111-8111-111111111111", clientName: "Acme Studio" },
        styles: { button: {}, buttonSecondary: {} },
      })
    );

    const pmaScheduleHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(CommissionsView, {
        allOutgoingsClients: [{ clientId: "11111111-1111-4111-8111-111111111111", clientName: "Acme Studio" }],
        managedClient: { clientId: "11111111-1111-4111-8111-111111111111", clientName: "Acme Studio" },
        styles: { button: {}, buttonSecondary: {} },
        initialTab: "instalments",
      })
    );

    const pmaSettingsHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(CommissionsView, {
        allOutgoingsClients: [{ clientId: "11111111-1111-4111-8111-111111111111", clientName: "Acme Studio" }],
        managedClient: { clientId: "11111111-1111-4111-8111-111111111111", clientName: "Acme Studio" },
        styles: { button: {}, buttonSecondary: {} },
        initialTab: "settings",
      })
    );

    const portalScheduleHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(PortalCommissionsView, {
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "Acme Studio",
        syncUrl: false,
        initialSection: "schedule",
      })
    );

    const modalHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(JobCommissionsModal, {
        isOpen: true,
        onClose: () => {},
        surface: "portal",
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "Acme Studio",
        deal: {
          jobId: "44444444-4444-4444-8444-444444444444",
          tabType: "confirmed",
          customerName: "Alpha Corp",
          jobName: "Brand Sprint",
          feeRevenue: 10000,
          directCosts: 1000,
        },
        commissionsData: {
          schemaReady: true,
          settings: { defaultPaymentTrigger: "on_client_payment" },
          agreements: [],
          instalments: [],
          employees: [{ id: "e1", name: "Sam Jones" }],
          contractors: [{ id: "c1", name: "Partner Co" }],
          deals: [],
          jobTotalsByJobId: {},
          seriesTotalsBySeriesId: {},
        },
      })
    );

    const jcModalHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(JobCommissionsModal, {
        isOpen: true,
        onClose: () => {},
        surface: "pma",
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "BtB Test",
        deal: {
          jobId: "55555555-5555-4555-8555-555555555555",
          tabType: "confirmed",
          customerName: "Transform UK",
          jobName: "Domains Dialogue",
          isJobCosting: true,
          feeRevenue: 6000,
          directCosts: 4800,
          externalCosts: 1540,
        },
        commissionsData: {
          schemaReady: true,
          isJobCosting: true,
          settings: {
            defaultPaymentTrigger: "on_client_invoice",
            defaultCalcBasis: "pct_gross_margin",
            defaultRatePct: 0.1,
          },
          agreements: [],
          instalments: [],
          employees: [],
          contractors: [],
          deals: [],
          jobTotalsByJobId: {},
          seriesTotalsBySeriesId: {},
        },
      })
    );

    return { pmaNoClientHtml, pmaWithClientHtml, pmaScheduleHtml, pmaSettingsHtml, portalStandardHtml, portalScheduleHtml, portalRestrictedHtml, modalHtml, jcModalHtml };
  });

  assert.match(htmlResults.pmaNoClientHtml, /Commissions/);
  assert.match(htmlResults.portalStandardHtml, /Commissions/);
  assert.match(htmlResults.portalRestrictedHtml, /unavailable for your permission level/i);
  assert.match(htmlResults.pmaWithClientHtml, /Job &amp; customer.*Revenue.*Start date.*End date.*Stage.*Payee.*Basis &amp; rate.*Retainer rule.*Payment trigger/s);
  assert.match(htmlResults.pmaWithClientHtml, /5-Nov-26/);
  assert.match(htmlResults.pmaWithClientHtml, /31-Dec-26/);
  assert.match(htmlResults.pmaWithClientHtml, /1 instalment<\/div>/);
  assert.match(htmlResults.pmaWithClientHtml, />Project<\/span>.*£5,000/s);
  assert.match(htmlResults.pmaWithClientHtml, />Retainer<\/span>.*£2,500/s);
  assert.match(htmlResults.pmaScheduleHtml, /£5,000.*>Project<\/span>/s);
  assert.match(htmlResults.pmaScheduleHtml, /£2,500.*>Retainer<\/span>/s);
  assert.match(htmlResults.portalStandardHtml, /Job &amp; customer.*Revenue.*Start date.*End date.*Stage.*Payee.*Basis &amp; rate.*Retainer rule.*Payment trigger/s);
  assert.match(htmlResults.portalStandardHtml, /5-Nov-26/);
  assert.match(htmlResults.portalStandardHtml, /31-Dec-26/);
  assert.match(htmlResults.portalStandardHtml, /1 instalment<\/div>/);
  assert.match(htmlResults.portalStandardHtml, />Project<\/span>.*£5,000/s);
  assert.match(htmlResults.portalStandardHtml, />Retainer<\/span>.*£2,500/s);
  assert.match(htmlResults.portalScheduleHtml, /£5,000.*>Project<\/span>/s);
  assert.match(htmlResults.portalScheduleHtml, /£2,500.*>Retainer<\/span>/s);
  assert.match(htmlResults.modalHtml, /Job commissions|Brand Sprint/);
  assert.match(htmlResults.modalHtml, /Fee revenue/);
  assert.match(htmlResults.modalHtml, /Direct costs/);
  assert.match(htmlResults.modalHtml, /Total commission/);
  assert.match(htmlResults.modalHtml, /Commission payable on/);
  assert.match(htmlResults.modalHtml, /Full revenue \(£10,000\)/);
  assert.match(htmlResults.modalHtml, /Revenue minus pass-through costs \(£9,000\)/);
  assert.doesNotMatch(htmlResults.modalHtml, /Gross margin|Margin after commission/);

  assert.match(htmlResults.jcModalHtml, /External costs/);
  assert.match(htmlResults.jcModalHtml, /£1,540/);
  assert.match(htmlResults.jcModalHtml, /Full revenue \(£6,000\)/);
  assert.match(htmlResults.jcModalHtml, /Revenue minus pass-through costs \(£4,460\)/);
  assert.match(htmlResults.pmaSettingsHtml, /Names imported from CRM/);
  assert.match(htmlResults.pmaSettingsHtml, /Patrick \(4\)/);
  assert.match(htmlResults.pmaSettingsHtml, /Direct cost contractors/);
  assert.match(htmlResults.pmaSettingsHtml, /Tune In Limited/);
});

test("Cat103: computeJobFeeAndMarginForCommission deducts jc_external_costs (not contractor day-rates) for Job Costing jobs", async () => {
  const { computeJobFeeAndMarginForCommission } = await import("../../services/commissionsScheduleEngine.js");
  const stdRes = computeJobFeeAndMarginForCommission({
    revenue: 10000,
    direct_costs: 2500,
    is_job_costing: false,
  });
  assert.equal(stdRes.deductibleCosts, 2500);
  assert.equal(stdRes.grossMargin, 7500);

  const jcRes = computeJobFeeAndMarginForCommission({
    revenue: 6000,
    direct_costs: 4800,
    is_job_costing: true,
    jc_job_revenue: 6000,
    jc_contractor_costs: 3260,
    jc_external_costs: 1540,
  });
  assert.equal(jcRes.isJobCosting, true);
  assert.equal(jcRes.externalCosts, 1540);
  assert.equal(jcRes.deductibleCosts, 1540);
  assert.equal(jcRes.grossMargin, 4460);
});

test("Cat103: Rule 11/13/15 security & UI invariants across Stage 2 files", async () => {
  const EMOJI_RE = /[\u{1F300}-\u{1FAFF}]/u;
  const PORTAL_SPREAD_RE = /\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|keyinfo|invcomp|dircomp|crmcomp|plcomp|timecomp|confcalcs|pipecalcs|outgnotes|datachgalert|open in sheets)\b/i;

  const newUiFiles = [
    "components/CommissionsView.jsx",
    "components/commissions/CommissionsSettingsPanel.jsx",
    "components/JobCommissionsModal.jsx",
    "components/portal/PortalCommissionsView.jsx",
  ];
  for (const rel of newUiFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(EMOJI_RE.test(src), false, `${rel} must not contain decorative emojis (Rule 11)`);
  }

  const portalCommissionSrc = fs.readFileSync(
    path.join(ROOT, "components/portal/PortalCommissionsView.jsx"),
    "utf8"
  );
  assert.equal(
    PORTAL_SPREAD_RE.test(portalCommissionSrc),
    false,
    "PortalCommissionsView.jsx must contain zero Rule 13 spreadsheet jargon"
  );

  // Verify Senior (Restricted) gating and Portal hasCommissions / showCommissions wiring
  const portalShellSrc = fs.readFileSync(path.join(ROOT, "components/portal/PortalShell.jsx"), "utf8");
  const portalIndexSrc = fs.readFileSync(path.join(ROOT, "pages/portal/index.jsx"), "utf8");
  assert.ok(portalShellSrc.includes("hasCommissions") && portalShellSrc.includes("!isSeniorRestricted"));
  assert.ok(portalIndexSrc.includes('activeView === "commissions" && !isSeniorRestricted'));
  assert.ok(portalIndexSrc.includes("payload.clientInfo?.hasCommissions") && portalIndexSrc.includes("payload.hasCommissions"));

  const { buildPortalPayloadFromGrids } = await import("../../services/portalDataService.js");
  const gridPayload = buildPortalPayloadFromGrids({
    keyInfoData: [["2.766"], [], [], [], [], [], [], [], [], [], []],
    dashDisp: [],
    dashMath: [],
    year0Disp: [],
    year0Math: [],
    thresholdsRaw: {},
    featureFlags: { commissionsEnabled: "Yes", showCommissions: "Yes" },
    clientName: "Acme Studio",
  });
  assert.equal(gridPayload.hasCommissions, true);
  assert.equal(gridPayload.showCommissions, true);
  assert.equal(gridPayload.clientInfo.hasCommissions, true);
  assert.equal(gridPayload.clientInfo.showCommissions, true);

  // Verify PLACE-COMM- managed blocks are locked from accidental edit/delete in Portal & Extension Contractors views
  for (const rel of [
    "components/outgoings/ContractorsRoleExtensions.jsx",
    "components/OutgoingsEditModal.jsx",
    "components/OutgoingsDetailModal.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/ContractorExpenseModal.jsx",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(src.includes("PLACE-COMM-"), `${rel} must handle PLACE-COMM- managed commission entries`);
  }

  // Verify job-level margin column / After comm summaries are removed across Portal & PMA Jobs and Retainers
  for (const rel of [
    "components/portal/PortalJobsView.jsx",
    "components/JobsView.jsx",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(src.includes("After comm:"), false, `${rel} must not render "After comm:"`);
    assert.equal(src.includes("Margin after commission"), false, `${rel} must not render "Margin after commission"`);
  }
  const portalJobsSrc = readModuleFamilySource(ROOT, "components/portal/PortalJobsView.jsx");
  const pmaJobsSrc = fs.readFileSync(path.join(ROOT, "components/JobsView.jsx"), "utf8");
  assert.equal(/base:\s*"margin"/.test(portalJobsSrc), false, "PortalJobsView must not define Margin column");
  assert.equal(/colBase:\s*"margin"/.test(pmaJobsSrc), false, "JobsView must not define Margin column");

  // Verify JobCommissionsModal mobile responsiveness & Rule 13 jargon hygiene
  const jobCommModalSrc = fs.readFileSync(path.join(ROOT, "components/JobCommissionsModal.jsx"), "utf8");
  assert.equal(PORTAL_SPREAD_RE.test(jobCommModalSrc), false, "JobCommissionsModal.jsx must contain zero Rule 13 spreadsheet jargon");
  assert.ok(jobCommModalSrc.includes("mobileViewport.offsetTop"), "JobCommissionsModal must bind visualViewport offsetTop");
  assert.ok(jobCommModalSrc.includes("mobileViewport.height"), "JobCommissionsModal must bind visualViewport height");
  assert.equal(/font-size:\s*16px/i.test(jobCommModalSrc), false, "JobCommissionsModal must not inflate input/select font-size to 16px on mobile");
  assert.ok(jobCommModalSrc.includes("@media (max-width: 640px)"), "JobCommissionsModal must stack multi-column grids on <= 640px");
  for (const cls of [
    ".job-comm-payee-grid",
    ".job-comm-ext-routing-grid",
    ".job-comm-calc-grid",
    ".job-comm-trigger-grid",
    ".job-comm-milestone-row",
    ".job-comm-inst-mobile",
  ]) {
    assert.ok(jobCommModalSrc.includes(cls), `JobCommissionsModal must include responsive rule for ${cls}`);
  }
  assert.ok(jobCommModalSrc.includes('WebkitOverflowScrolling: "touch"'), "JobCommissionsModal must enable touch scrolling");

  // Verify layout & responsiveness fixes across Portal & PMA Commissions
  const settingsPanelSrc = fs.readFileSync(path.join(ROOT, "components/commissions/CommissionsSettingsPanel.jsx"), "utf8");
  assert.ok(
    portalCommissionSrc.includes('initialSection = "agreements"') &&
      portalCommissionSrc.includes("resolveSection(initialSection)"),
    "PortalCommissionsView must default to Agreements by deal and support schedule/settings initialSection"
  );
  assert.ok(portalCommissionSrc.includes(".portal-mobile-card-list {\n          display: none;"), "PortalCommissionsView must hide mobile card list on desktop");
  const pmaCommSrc = fs.readFileSync(path.join(ROOT, "components/CommissionsView.jsx"), "utf8");
  assert.ok(
    pmaCommSrc.includes('initialTab = "agreements"') &&
      pmaCommSrc.includes('<PortalCommissionsView') &&
      pmaCommSrc.includes('showKpis={false}') &&
      pmaCommSrc.includes('surface="pma"'),
    "CommissionsView must delegate to unified PortalCommissionsView with showKpis={false} and surface='pma'"
  );
  assert.ok(settingsPanelSrc.includes(".pma-comm-defaults-grid"), "CommissionsSettingsPanel must define responsive Defaults & aliases grid styles");
  assert.ok(pmaCommSrc.includes("<PmaJobModalHost"), "CommissionsView must support opening PmaJobModalHost directly");
  assert.ok(portalJobsSrc.includes("modalOnly = false"), "PortalJobsView must support modalOnly direct job modal rendering");

  // Verify deleting final commission auto-closes JobCommissionsModal & avoids redundant reloads
  const { countRemainingAgreementsForDeal } = withMockedFrontendLoader(() =>
    require(path.join(ROOT, "components/JobCommissionsModal.jsx"))
  );
  const twoAgreementsOnJob = [
    { id: "a1", jobId: "j1", retainerSeriesId: null },
    { id: "a2", jobId: "j1", retainerSeriesId: null },
    { id: "a3", jobId: "j2", retainerSeriesId: null },
    { id: "s1", jobId: null, retainerSeriesId: "ser-1" },
  ];
  assert.equal(countRemainingAgreementsForDeal(twoAgreementsOnJob, { jobId: "j1" }, "a1"), 1);
  assert.equal(countRemainingAgreementsForDeal([{ id: "a1", jobId: "j1" }, { id: "a3", jobId: "j2" }], { jobId: "j1" }, "a1"), 0);
  assert.equal(countRemainingAgreementsForDeal(twoAgreementsOnJob, { retainerSeriesId: "ser-1" }, "s1"), 0);
  assert.equal(countRemainingAgreementsForDeal(twoAgreementsOnJob, { jobId: "j2" }, "a1"), 1);

  assert.ok(
    jobCommModalSrc.includes("closingAfterDeleteRef.current = true;") &&
      jobCommModalSrc.includes("if (closingAfterDeleteRef.current) return;") &&
      jobCommModalSrc.includes("if (activeDeal && remainingCount === 0)"),
    "JobCommissionsModal must auto-close when final commission on a deal is deleted without flashing Add form"
  );
  assert.equal(/\bawait\s+onSaved\b/.test(jobCommModalSrc), false, "postCommissionMutation must not block modal saving spinner on parent background reloads");

  const jobsModalSection = pmaJobsSrc.slice(pmaJobsSrc.indexOf("<JobCommissionsModal"));
  assert.equal(jobsModalSection.includes("loadJobsData("), false, "JobsView JobCommissionsModal.onSaved must not reload all client jobs");

  const pmaRouteSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/commissions.js"), "utf8");
  const portalRouteSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/commissions.js"), "utf8");
  const bridgeSrc = readModuleFamilySource(ROOT, "services/clientSheetBridgeService.js");
  assert.ok(pmaRouteSrc.includes("markClientRecentDirectEdit"), "/api/pma/commissions must stamp markClientRecentDirectEdit");
  assert.ok(portalRouteSrc.includes("markClientRecentDirectEdit"), "/api/portal/commissions must stamp markClientRecentDirectEdit");
  assert.ok(bridgeSrc.includes("markClientRecentDirectEdit(cleanName)"), "scheduleOutboundSheetBridgeSync must stamp markClientRecentDirectEdit");
});
