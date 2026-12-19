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

const {
  hasMonthlyContractorsInOutgoings,
  resolveDefaultOutgoingsSubTab,
} = await import("../../utils/contractorCategoriesHelpers.js");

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
      request === "next/font/google"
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
          pathname: "/pma",
          asPath: "/pma",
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
    if (request === "next/font/google") {
      return {
        Kumbh_Sans: () => ({
          className: "",
          variable: "",
          style: { fontFamily: "sans-serif" },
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

test("Cat101: hasMonthlyContractorsInOutgoings & resolveDefaultOutgoingsSubTab handle empty, header-only, hidden, real, and pass-through cases", () => {
  assert.equal(hasMonthlyContractorsInOutgoings(null), false);
  assert.equal(hasMonthlyContractorsInOutgoings({ contractors: [] }), false);
  assert.equal(resolveDefaultOutgoingsSubTab({ contractors: [] }), "directCosts");

  // Explicit category headers only -> no real monthly contractors -> "By job"
  const explicitHeadersOnly = {
    contractors: [
      { name: "Design", rowType: "header", isCategoryHeader: true },
      { name: "Dev", row_type: "header" },
    ],
    contractorCategories: [{ name: "Design" }, { name: "Dev" }],
  };
  assert.equal(hasMonthlyContractorsInOutgoings(explicitHeadersOnly), false);
  assert.equal(resolveDefaultOutgoingsSubTab(explicitHeadersOnly), "directCosts");

  // Legacy category headers only (blank VAT/timing, zero amounts/notes) -> "By job"
  const legacyHeadersOnly = {
    contractors: [
      { name: "Pipeline Resource", vatFlag: "", invTiming: "", payTiming: "", cells: {} },
    ],
  };
  assert.equal(hasMonthlyContractorsInOutgoings(legacyHeadersOnly), false);
  assert.equal(resolveDefaultOutgoingsSubTab(legacyHeadersOnly), "directCosts");

  // Hidden "Hide" and blank-name rows only -> "By job"
  const hiddenOnly = {
    contractors: [
      { name: "Hide", vatFlag: "No", invTiming: "Curr", payTiming: "Curr", cells: {} },
      { name: "   ", vatFlag: "Yes", invTiming: "Curr", payTiming: "Curr", cells: {} },
    ],
  };
  assert.equal(hasMonthlyContractorsInOutgoings(hiddenOnly), false);
  assert.equal(resolveDefaultOutgoingsSubTab(hiddenOnly), "directCosts");

  // At least one real contractor item (even with zero amounts) -> "By month"
  const withRealContractor = {
    contractors: [
      { name: "Design", rowType: "header", isCategoryHeader: true },
      { name: "Jane Doe", rowType: "item", vatFlag: "No", invTiming: "Curr", payTiming: "Curr", deliveryPct: "100%", cells: {} },
    ],
  };
  assert.equal(hasMonthlyContractorsInOutgoings(withRealContractor), true);
  assert.equal(resolveDefaultOutgoingsSubTab(withRealContractor), "contractors");

  // Pass-through clients never default to directCosts on Contractors screen
  assert.equal(
    resolveDefaultOutgoingsSubTab({ contractors: [], directCostsMode: "Pass-through" }, "directCosts"),
    "contractors"
  );

  // Explicit URL subtab override is honored for non-Pass-through clients
  assert.equal(resolveDefaultOutgoingsSubTab({ contractors: [] }, "contractors"), "contractors");
  assert.equal(resolveDefaultOutgoingsSubTab(withRealContractor, "directCosts"), "directCosts");
});

test("Cat101: OutgoingsView SSR defaults to By job when client has no By month contractors (screen and assign modal) and By month when real contractors exist", () => {
  withMockedFrontendLoader(() => {
    const React = require("react");
    const ReactDOMServer = require("react-dom/server");
    const { AppGlobalsProvider, useAppGlobals } = require(path.join(ROOT, "hooks/useAppGlobals.js"));
    const { TriageProvider } = require(path.join(ROOT, "contexts/TriageContext.js"));
    const { TaskProvider } = require(path.join(ROOT, "contexts/TaskContext.js"));
    const { styles } = require(path.join(ROOT, "utils/styles.js"));
    const OutgoingsView = require(path.join(ROOT, "components/OutgoingsView.jsx")).default;

    const clientId = "22222222-2222-4222-8222-222222222222";
    const mockClient = {
      clientId,
      clientName: "Job Only Agency",
      directCostsMode: "Contractors",
    };

    const mockTriage = {
      clientsWithFlags: [],
      proactiveAlerts: [],
      proactiveCountsByClient: {},
      sessionId: "sess-cat101",
      selectedClient: null,
      clientAlerts: [],
      liveAlertCount: 0,
      triageComplete: true,
      refreshTriage: () => {},
      reloadFromCache: () => {},
      setSelectedClient: () => {},
      selectClient: () => {},
    };

    const sampleMonths = [
      { colIndex: 6, colLetter: "G", label: "Jan-26", isoMonth: "2026-01" },
    ];

    function CacheSeeder({ outgoingsPayload, jobsPayload = [], children }) {
      const { setCachedClientData } = useAppGlobals();
      setCachedClientData(clientId, "outgoings", outgoingsPayload);
      setCachedClientData(clientId, "outgoings_inbox", { success: true, inbox: [] });
      setCachedClientData(clientId, "direct_costs_jobs_active", { success: true, jobs: jobsPayload });
      setCachedClientData(clientId, "portal_key_data", {
        success: true,
        outgoings: {
          currentYear: 1,
          headers: { 1: ["Jan-26"] },
          monthYms: { 1: ["2026-01"] },
          fyLabels: { 1: "FY26" },
          contractors: outgoingsPayload.contractors || [],
          contractorCategories: outgoingsPayload.contractorCategories || [],
          directCostsMode: outgoingsPayload.directCostsMode || "Contractors",
        },
        outgoingsMeta: {},
      });
      setCachedClientData(clientId, "portal_direct_costs", {
        success: true,
        items: [],
        jobEntriesCount: (outgoingsPayload.contractors || []).length === 0 ? 1 : 0,
        jobsById: {},
        directCostsMode: outgoingsPayload.directCostsMode || "Contractors",
        hasAccountingIntegration: true,
      });
      return children;
    }

    const renderOutgoings = ({ contractors, contractorCategories = [], isModalOverlay = false }) => {
      const tree = React.createElement(
        AppGlobalsProvider,
        null,
        React.createElement(
          CacheSeeder,
          {
            outgoingsPayload: {
              success: true,
              contractors,
              contractorCategories,
              months: sampleMonths,
              directCostsMode: "Contractors",
            },
          },
          React.createElement(
            TaskProvider,
            { managedClient: mockClient },
            React.createElement(
              TriageProvider,
              { value: mockTriage },
              React.createElement(OutgoingsView, {
                screenMode: "contractors",
                allOutgoingsClients: [mockClient],
                styles,
                isAdmin: true,
                managedClient: mockClient,
                initialClient: mockClient,
                isModalOverlay,
              })
            )
          )
        )
      );
      return ReactDOMServer.renderToStaticMarkup(tree);
    };

    // 1. Full Contractors screen with no monthly contractors -> defaults to "Job-based contractors"
    const screenEmptyHtml = renderOutgoings({ contractors: [], isModalOverlay: false });
    assert.match(screenEmptyHtml, /Search supplier, description, reference or job\.\.\./, "Full screen with no monthly contractors should render Job-based contractors search bar");
    assert.doesNotMatch(screenEmptyHtml, /Making up CoS/, "Full screen with no monthly contractors should not render Monthly contractors table");

    // 2. Assign contractor costs modal with no monthly contractors -> defaults to "Job-based contractors"
    const modalEmptyHtml = renderOutgoings({ contractors: [], isModalOverlay: true });
    assert.match(modalEmptyHtml, /Search supplier, description, reference or job\.\.\./, "Assign modal with no monthly contractors should render Job-based contractors search bar");
    assert.doesNotMatch(modalEmptyHtml, /Making up CoS/, "Assign modal with no monthly contractors should not render Monthly contractors table");

    // 3. Category headers / Hide rows only -> still defaults to "Job-based contractors"
    const headersOnlyHtml = renderOutgoings({
      contractors: [
        { name: "Pipeline", rowType: "header", isCategoryHeader: true, deliveryPct: "", cells: {} },
        { name: "Hide", rowType: "item", vatFlag: "No", invTiming: "Curr", payTiming: "Curr", deliveryPct: "100%", cells: {} },
      ],
      contractorCategories: [{ name: "Pipeline" }],
      isModalOverlay: false,
    });
    assert.match(headersOnlyHtml, /Search supplier, description, reference or job\.\.\./, "Headers/Hide only should still default to Job-based contractors");
    assert.doesNotMatch(headersOnlyHtml, /Making up CoS/, "Headers/Hide only should not default to Monthly contractors");

    // 4. Client with at least one real monthly contractor -> defaults to "Monthly contractors"
    const withContractorHtml = renderOutgoings({
      contractors: [
        {
          outgoingItemUuid: "item-jane-doe",
          name: "Jane Doe",
          rowType: "item",
          vat: "No",
          invoiceTiming: "Curr",
          paymentTiming: "Curr",
          deliveryPct: "100%",
          fyVisibility: { "2026-01": "pinned" },
          allocations: { 1: ["£0"] },
          totals: { 1: "£0" },
        },
      ],
      isModalOverlay: false,
    });
    assert.match(withContractorHtml, /Jane Doe/, "Client with real contractor should default to Monthly contractors table");
    assert.doesNotMatch(withContractorHtml, /Search supplier, description, reference or job\.\.\./, "Client with real contractor should not default to Job-based contractors");
  });
});

test("Cat101: OutgoingsView and PortalOutgoingsView preserve modal overlay scoping, client-switch resets, and manual tab locks", () => {
  const outgoingsViewSrc = fs.readFileSync(path.join(ROOT, "components/OutgoingsView.jsx"), "utf8");
  const portalOutSrc = fs.readFileSync(path.join(ROOT, "components/portal/PortalOutgoingsView.jsx"), "utf8");
  const useOutgoingsSrc = fs.readFileSync(path.join(ROOT, "hooks/useOutgoings.js"), "utf8");

  assert.match(
    outgoingsViewSrc,
    /<PortalOutgoingsView[\s\S]*isModalOverlay=\{Boolean\(isModalOverlay\)\}/,
    "OutgoingsView must pass isModalOverlay into PortalOutgoingsView"
  );
  assert.ok(
    portalOutSrc.includes("contractorsSubModeExplicitRef") &&
      portalOutSrc.includes("disableUrlSync") &&
      portalOutSrc.includes("hasRealMonthlyContractors"),
    "PortalOutgoingsView must track explicit tab selection, suppress URL sync in embedded/PMA mode, and derive default sub-mode from hasRealMonthlyContractors"
  );
  assert.match(useOutgoingsSrc, /!isModalOverlay && typeof window !== "undefined"/, "useOutgoings must ignore URL subtab in modal overlay");
  assert.match(useOutgoingsSrc, /userSelectedSubTabClientKeyRef\.current = "";/, "setOutgoingsClient must reset manual tab lock on client switch");
  assert.match(useOutgoingsSrc, /tabResolvedClientKeyRef\.current = "";/, "setOutgoingsClient must reset resolved client tracking on client switch");
});
