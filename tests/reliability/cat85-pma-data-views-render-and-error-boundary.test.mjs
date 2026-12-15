import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { Linter } from "eslint";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);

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

  // Silence styled-jsx non-boolean <style jsx> / <style global> SSR warnings during smoke render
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

test("Cat85: PMA ErrorBoundary wiring in pages/triage.jsx resets on navigation and passes admin visibility", () => {
  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/triage.jsx"), "utf8");
  const match = triageSrc.match(/<ErrorBoundary[\s\S]{0,400}>/);
  assert.ok(match, "Expected <ErrorBoundary> in pages/triage.jsx");
  const tag = match[0];

  assert.match(tag, /key=\{\s*`[^`]*activeNav[^`]*`\s*\}/, "ErrorBoundary must key on activeNav so switching screens clears prior error state");
  assert.match(tag, /fallbackTitle="This view encountered an unexpected error"/, "ErrorBoundary must use fallbackTitle prop");
  assert.match(tag, /isAdmin=\{isAdmin\}/, "ErrorBoundary must receive isAdmin={isAdmin}");
});

test("Cat85: ErrorBoundary renders admin details, redacts for non-admins, and prompts reload on ChunkLoadError", () => {
  withMockedFrontendLoader(() => {
    const React = require("react");
    const ReactDOMServer = require("react-dom/server");
    const ErrorBoundary = require(path.join(ROOT, "components/ErrorBoundary.jsx")).default;

    const runtimeErr = new ReferenceError("Cannot access 'filteredSalaryRows' before initialization");

    // 1. Admin sees actual error message + fallbackTitle
    const adminState = ErrorBoundary.getDerivedStateFromError(runtimeErr);
    assert.equal(adminState.hasError, true);
    assert.equal(adminState.isChunkError, false);
    const adminBoundary = new ErrorBoundary({
      fallbackTitle: "This view encountered an unexpected error",
      isAdmin: true,
      children: React.createElement("div", null, "ok"),
    });
    adminBoundary.state = adminState;
    const adminHtml = ReactDOMServer.renderToStaticMarkup(adminBoundary.render());
    assert.match(adminHtml, /This view encountered an unexpected error/);
    assert.match(adminHtml, /filteredSalaryRows/);

    // 2. Non-admin sees redacted generic display message
    const nonAdminBoundary = new ErrorBoundary({
      fallbackTitle: "This view encountered an unexpected error",
      isAdmin: false,
      children: React.createElement("div", null, "ok"),
    });
    nonAdminBoundary.state = adminState;
    const nonAdminHtml = ReactDOMServer.renderToStaticMarkup(nonAdminBoundary.render());
    assert.match(nonAdminHtml, /We encountered a display problem loading this section\./);
    assert.doesNotMatch(nonAdminHtml, /filteredSalaryRows/);

    // 3. ChunkLoadError prompts reload
    const chunkErr = new Error("Loading chunk 412 failed.");
    chunkErr.name = "ChunkLoadError";
    const chunkState = ErrorBoundary.getDerivedStateFromError(chunkErr);
    assert.equal(chunkState.isChunkError, true);
    const chunkBoundary = new ErrorBoundary({
      fallbackTitle: "This view encountered an unexpected error",
      isAdmin: true,
      children: React.createElement("div", null, "ok"),
    });
    chunkBoundary.state = chunkState;
    const chunkHtml = ReactDOMServer.renderToStaticMarkup(chunkBoundary.render());
    assert.match(chunkHtml, /Update available/);
    assert.match(chunkHtml, /Please reload the page to load this section\./);
  });
});

test("Cat85: all 10 PMA Data screens and ViewsScreen render without TDZ or ReferenceError crashes", () => {
  withMockedFrontendLoader(() => {
    const React = require("react");
    const ReactDOMServer = require("react-dom/server");
    const { AppGlobalsProvider } = require(path.join(ROOT, "hooks/useAppGlobals.js"));
    const { TriageProvider } = require(path.join(ROOT, "contexts/TriageContext.js"));
    const { TaskProvider } = require(path.join(ROOT, "contexts/TaskContext.js"));
    const { styles } = require(path.join(ROOT, "utils/styles.js"));

    const mockTriage = {
      clientsWithFlags: [],
      proactiveAlerts: [],
      proactiveCountsByClient: {},
      sessionId: "sess-cat85",
      selectedClient: null,
      clientAlerts: [],
      liveAlertCount: 0,
      triageComplete: true,
      refreshTriage: () => {},
      reloadFromCache: () => {},
      setSelectedClient: () => {},
      selectClient: () => {},
    };

    const mockClients = [
      {
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "Acme Agency",
        directCostsMode: "Contractors",
      },
    ];

    const views = [
      ["JobsView", "components/JobsView.jsx", { isAdmin: true }],
      ["OutgoingsView (contractors)", "components/OutgoingsView.jsx", { screenMode: "contractors", isAdmin: true, withModal: (x) => x }],
      ["OutgoingsView (passthrough)", "components/OutgoingsView.jsx", { screenMode: "passthrough", isAdmin: true, withModal: (x) => x }],
      ["InvoicesView", "components/InvoicesView.jsx", { isAdmin: true }],
      ["RetainersView", "components/RetainersView.jsx", { isAdmin: true, withModal: (x) => x }],
      ["SalariesView", "components/SalariesView.jsx", {}],
      ["ExpensesView", "components/ExpensesView.jsx", {}],
      ["NBToFindView", "components/NBToFindView.jsx", {}],
      ["BudgetView", "components/BudgetView.jsx", {}],
      ["CashEditView", "components/CashEditView.jsx", {}],
      ["VATView", "components/VATView.jsx", {}],
      ["ViewsScreen", "components/ViewsScreen.jsx", { allClients: mockClients, isAdmin: true, activeTab: "fyPerformance" }],
    ];

    for (const [label, relFile, extraProps] of views) {
      const Comp = require(path.join(ROOT, relFile)).default;
      for (const mode of ["no-client", "managed-client"]) {
        const managedClient = mode === "managed-client" ? mockClients[0] : null;
        const props = {
          allOutgoingsClients: mockClients,
          styles,
          managedClient,
          onClearManagedClient: () => {},
          initialClient: null,
          onSelectClient: () => {},
          ...extraProps,
        };
        const tree = React.createElement(
          AppGlobalsProvider,
          null,
          React.createElement(
            TaskProvider,
            { managedClient },
            React.createElement(
              TriageProvider,
              { value: mockTriage },
              React.createElement(Comp, props)
            )
          )
        );
        const html = ReactDOMServer.renderToStaticMarkup(tree);
        assert.ok(typeof html === "string" && html.length > 0, `${label} [${mode}] should render non-empty HTML`);
      }
    }
  });
});

test("Cat85: all PMA Alerts screens, sub-tabs, and HomeView render without TDZ or ReferenceError crashes", () => {
  withMockedFrontendLoader(() => {
    const React = require("react");
    const ReactDOMServer = require("react-dom/server");
    const { AppGlobalsProvider } = require(path.join(ROOT, "hooks/useAppGlobals.js"));
    const { TriageProvider } = require(path.join(ROOT, "contexts/TriageContext.js"));
    const { TaskProvider } = require(path.join(ROOT, "contexts/TaskContext.js"));
    const { styles } = require(path.join(ROOT, "utils/styles.js"));

    const mockClient = {
      clientId: "11111111-1111-4111-8111-111111111111",
      clientName: "Acme Agency",
      directCostsMode: "Contractors",
      flags: { crm: true },
      alertCounts: { crm: 1 },
    };
    const mockClients = [mockClient];
    const sampleActionableAlert = {
      rowIndex: 1,
      alertKey: "a1",
      fingerprintHash: "fp1",
      type: "crm",
      flagType: "crm",
      clientName: "Acme Agency",
      heading: "Job mismatch",
      alertSummary: "Job mismatch",
      data: { crm: [], sheets: [] },
      options: [],
    };
    const sampleInfoAlert = {
      flagType: "crmCopiedConfChecked",
      flagName: "CRM confirmation",
      flagDetail: "Job checked",
      fingerprintHash: "fp_na1",
      clientName: "Acme Agency",
    };
    const sampleProactiveAlert = {
      rowIndex: 2,
      alertKey: "pa1",
      fingerprintHash: "fp_pa1",
      alertType: "deleted_invoice",
      clientName: "Acme Agency",
      heading: "Deleted invoice",
      detail: "Invoice #101",
    };

    const mockTriage = {
      clientsWithFlags: [mockClient],
      proactiveAlerts: [sampleProactiveAlert],
      proactiveCountsByClient: { "Acme Agency": 1 },
      sessionId: "sess-cat85-alerts",
      selectedClient: mockClient,
      clientAlerts: [sampleActionableAlert],
      clientNoActionAlerts: [sampleInfoAlert],
      groupedAlerts: { crm: [sampleActionableAlert] },
      currentClientAlertIndex: 0,
      liveAlertCount: 3,
      triageComplete: true,
      proactiveLoadedAt: Date.now(),
      isLoading: false,
      selectingClient: false,
      acceptError: "",
      resolvedNoActionFlags: new Set(),
      processedAlerts: new Set(),
      noActionAnalysis: {},
      noActionAnalysisLoading: {},
      refreshTriage: () => {},
      reloadFromCache: () => {},
      setSelectedClient: () => {},
      selectClient: () => {},
      selectAlert: () => {},
      setClientAlerts: () => {},
      setProactiveAlerts: () => {},
      setProactiveCountsByClient: () => {},
      setClientsWithFlags: () => {},
      setResolvedNoActionFlags: () => {},
      setAcceptError: () => {},
      setProcessedAlerts: () => {},
      setCurrentClientAlertIndex: () => {},
      setClaudeAnalysis: () => {},
      setPreviousIgnoreReason: () => {},
      setIsAnalyzing: () => {},
      setShowIgnoreModal: () => {},
      setIgnoreReason: () => {},
      setIgnoreReviewAfterDate: () => {},
      setFromCache: () => {},
      analyzeNoActionFlag: () => {},
      allNoActionResolved: () => false,
      handlePostClear: () => {},
      loadProactiveAlerts: () => {},
      markProactiveAlertDismissed: () => {},
      navigateAlertByDelta: () => {},
      autoClearFlags: () => {},
    };

    const AlertsTopTabBar = require(path.join(ROOT, "components/alerts/AlertsTopTabBar.jsx")).default;
    const topTabsBar = React.createElement(AlertsTopTabBar, {
      activeTab: "alerts",
      onSelectTab: () => {},
      alertsCount: 3,
      snoozedCount: 1,
      isAdmin: true,
    });

    const getFlagName = (k) => String(k || "Alert");
    const getAlertSummary = (a) => a?.heading || a?.alertSummary || "Alert";
    const adminUser = { email: "admin@thrive.test", isAdmin: true, role: "Admin" };
    const managerUser = { email: "mgr@thrive.test", isAdmin: false, role: "ClientManager", assignedClients: ["Acme Agency"] };

    const views = [
      ["ClientSelectionView (populated)", "components/ClientSelectionView.jsx", {
        topTabsBar,
        getFlagName,
        PROACTIVE_TYPE_LABELS: {},
        setScreen: () => {},
        loadIgnoredAlerts: () => {},
        user: adminUser,
      }],
      ["AlertSelectionView (admin)", "components/AlertSelectionView.jsx", {
        setScreen: () => {},
        getFlagName,
        getAlertSummary,
        PROACTIVE_TYPE_LABELS: {},
        setActiveNav: () => {},
        isAdmin: true,
        user: adminUser,
        allClients: mockClients,
      }],
      ["AlertSelectionView (non-admin)", "components/AlertSelectionView.jsx", {
        setScreen: () => {},
        getFlagName,
        getAlertSummary,
        PROACTIVE_TYPE_LABELS: {},
        setActiveNav: () => {},
        isAdmin: false,
        user: managerUser,
        allClients: mockClients,
      }],
      ["TriageAnalysisView", "components/TriageAnalysisView.jsx", {
        setScreen: () => {},
        getFlagName,
        setActiveNav: () => {},
        isAdmin: true,
        user: adminUser,
      }],
      ["SnoozedAlertsTabView", "components/alerts/SnoozedAlertsTabView.jsx", {
        topTabsBar,
        allClients: mockClients,
        isAdmin: true,
        user: adminUser,
      }],
      ["ActionedAlertsTabView", "components/alerts/ActionedAlertsTabView.jsx", {
        topTabsBar,
        allClients: mockClients,
        isAdmin: true,
      }],
      ["OverdueInvoicesTabView", "components/alerts/OverdueInvoicesTabView.jsx", {
        topTabsBar,
        allClients: mockClients,
        isAdmin: true,
        user: adminUser,
      }],
      ["StalePipelineTabView", "components/alerts/StalePipelineTabView.jsx", {
        topTabsBar,
        allClients: mockClients,
        isAdmin: true,
        user: adminUser,
      }],
      ["IgnoredAlertsView", "components/IgnoredAlertsView.jsx", {
        topTabsBar,
        getFlagName,
        PROACTIVE_TYPE_LABELS: {},
        ignoredAlerts: [],
        setScreen: () => {},
      }],
      ["HomeView", "components/HomeView.jsx", {
        clients: mockClients,
        clientsWithFlags: [mockClient],
        proactiveAlerts: [sampleProactiveAlert],
        proactiveCountsByClient: { "Acme Agency": 1 },
        snoozedAlertCount: 1,
        notesCount: 0,
        user: adminUser,
        isAdmin: true,
        triageComplete: true,
      }],
    ];

    for (const [label, relFile, extraProps] of views) {
      const Comp = require(path.join(ROOT, relFile)).default;
      const tree = React.createElement(
        AppGlobalsProvider,
        null,
        React.createElement(
          TaskProvider,
          { managedClient: null },
          React.createElement(
            TriageProvider,
            { value: mockTriage },
            React.createElement(Comp, { styles, ...extraProps })
          )
        )
      );
      const html = ReactDOMServer.renderToStaticMarkup(tree);
      assert.ok(typeof html === "string" && html.length > 0, `${label} should render non-empty HTML without TDZ/ReferenceError`);
    }
  });
});

test("Cat85: EoM (ToolsView + sub-tabs) and ClientSettingsView render without TDZ or ReferenceError crashes", () => {
  withMockedFrontendLoader(() => {
    const React = require("react");
    const ReactDOMServer = require("react-dom/server");
    const { AppGlobalsProvider } = require(path.join(ROOT, "hooks/useAppGlobals.js"));
    const { TriageProvider } = require(path.join(ROOT, "contexts/TriageContext.js"));
    const { TaskProvider } = require(path.join(ROOT, "contexts/TaskContext.js"));
    const { styles } = require(path.join(ROOT, "utils/styles.js"));

    const mockTriage = {
      clientsWithFlags: [],
      proactiveAlerts: [],
      proactiveCountsByClient: {},
      sessionId: "sess-cat85-eom",
      selectedClient: null,
      clientAlerts: [],
      liveAlertCount: 0,
      triageComplete: true,
      computeAlertCheckCount: () => 0,
      isLoading: false,
      startTriage: () => {},
      refreshTriage: () => {},
      reloadFromCache: () => {},
      setSelectedClient: () => {},
      selectClient: () => {},
    };

    const mockClients = [
      {
        clientId: "11111111-1111-4111-8111-111111111111",
        clientName: "Acme Agency",
        directCostsMode: "Contractors",
      },
    ];

    const renderWithProviders = (Comp, props, managedClient = null) => {
      const tree = React.createElement(
        AppGlobalsProvider,
        null,
        React.createElement(
          TaskProvider,
          { managedClient },
          React.createElement(
            TriageProvider,
            { value: mockTriage },
            React.createElement(Comp, props)
          )
        )
      );
      return ReactDOMServer.renderToStaticMarkup(tree);
    };

    const ToolsView = require(path.join(ROOT, "components/ToolsView.jsx")).default;
    for (const activeSubView of ["overview", "payroll", "time", "cash"]) {
      for (const managedClient of [null, mockClients[0]]) {
        for (const isAdmin of [true, false]) {
          const html = renderWithProviders(
            ToolsView,
            {
              allOutgoingsClients: mockClients,
              allClientsLoaded: true,
              styles,
              managedClient,
              onClearManagedClient: () => {},
              isAdmin,
              activeSubView,
              onSelectSubView: () => {},
            },
            managedClient
          );
          assert.ok(
            typeof html === "string" && html.length > 0,
            `ToolsView [${activeSubView}, ${managedClient ? "managed" : "all"}, admin=${isAdmin}] should render non-empty HTML`
          );
        }
      }
    }

    const subTabs = [
      ["PushOutgoingsTab", "components/PushOutgoingsTab.jsx"],
      ["CashflowReconTab", "components/CashflowReconTab.jsx"],
      ["RevenueCheckTab", "components/RevenueCheckTab.jsx"],
      ["ReportingTab", "components/ReportingTab.jsx"],
    ];
    for (const [label, relFile] of subTabs) {
      const SubComp = require(path.join(ROOT, relFile)).default;
      const html = renderWithProviders(SubComp, {
        allOutgoingsClients: mockClients,
        eomMonthKey: "2026-12",
        styles,
        isAdmin: true,
        managedClient: null,
      });
      assert.ok(
        typeof html === "string" && html.length > 0,
        `${label} should render non-empty HTML without TDZ/ReferenceError`
      );
    }

    const ClientSettingsView = require(path.join(ROOT, "components/ClientSettingsView.jsx")).default;
    const adminUser = { email: "admin@thrive.test", isAdmin: true, role: "Admin" };
    const managerUser = { email: "mgr@thrive.test", isAdmin: false, role: "ClientManager", assignedClients: ["Acme Agency"] };
    for (const managedClient of [null, mockClients[0]]) {
      for (const [isAdmin, user] of [
        [true, adminUser],
        [false, managerUser],
      ]) {
        const html = renderWithProviders(
          ClientSettingsView,
          {
            allClients: mockClients,
            managedClient,
            initialHighlightSettingId: "company_name",
            user,
            isAdmin,
          },
          managedClient
        );
        assert.ok(
          typeof html === "string" && html.length > 0,
          `ClientSettingsView [${managedClient ? "managed" : "all"}, admin=${isAdmin}] should render non-empty HTML`
        );
      }
    }
  });
});

test("Cat85: zero synchronous TDZ (use-before-define) bugs across frontend components, pages, hooks, and contexts", () => {
  const dirs = ["components", "pages", "hooks", "contexts"];
  const files = [];
  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(js|jsx|mjs)$/.test(entry.name)) files.push(p);
    }
  }
  for (const d of dirs) {
    const absDir = path.join(ROOT, d);
    if (fs.existsSync(absDir)) walk(absDir);
  }

  const SYNC_ARRAY_METHODS = new Set([
    "map",
    "filter",
    "reduce",
    "reduceRight",
    "find",
    "findIndex",
    "some",
    "every",
    "forEach",
    "flatMap",
    "sort",
  ]);

  function isSyncCallback(fnNode) {
    const parent = fnNode.parent;
    if (!parent || parent.type !== "CallExpression") return false;
    if (parent.callee === fnNode) return true; // IIFE
    const callee = parent.callee;
    let name = null;
    if (callee.type === "Identifier") {
      name = callee.name;
    } else if (
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.type === "Identifier"
    ) {
      name = callee.property.name;
    }
    if ((name === "useMemo" || name === "useState") && parent.arguments[0] === fnNode) return true;
    if (SYNC_ARRAY_METHODS.has(name) && parent.arguments[0] === fnNode) return true;
    return false;
  }

  const syncTdzRule = {
    create(context) {
      const sourceCode = context.sourceCode || context.getSourceCode();
      return {
        "Program:exit"() {
          for (const scope of sourceCode.scopeManager.scopes) {
            for (const ref of scope.references) {
              const def = ref.resolved;
              if (!def || !def.defs || def.defs.length === 0) continue;
              const d = def.defs[0];
              if (d.type === "FunctionName" || d.type === "Parameter" || d.type === "ImportBinding") continue;
              if (d.type === "Variable" && d.parent && d.parent.kind === "var") continue;
              const defNode = d.name;
              const refNode = ref.identifier;
              if (refNode.range[0] >= defNode.range[0]) continue;
              let cur = ref.from;
              let crossedDeferredFn = false;
              while (cur && cur !== def.scope) {
                if (cur.type === "function" && !isSyncCallback(cur.block)) {
                  crossedDeferredFn = true;
                  break;
                }
                cur = cur.upper;
              }
              if (!crossedDeferredFn) {
                context.report({
                  node: refNode,
                  message: `Synchronous TDZ: "${refNode.name}" used at L${refNode.loc.start.line} before declaration at L${defNode.loc.start.line}`,
                });
              }
            }
          }
        },
      };
    },
  };

  const linter = new Linter({ configType: "flat" });
  const config = [
    {
      files: ["**/*.{js,jsx,mjs}"],
      plugins: { local: { rules: { "sync-tdz": syncTdzRule } } },
      languageOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
      rules: { "local/sync-tdz": "error" },
    },
  ];

  const violations = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    const msgs = linter
      .verify(src, config, { filename: f })
      .filter((m) => m.ruleId === "local/sync-tdz");
    for (const m of msgs) {
      const rel = path.relative(ROOT, f).replace(/\\/g, "/");
      violations.push(`${rel}:${m.line}:${m.column} ${m.message}`);
    }
  }

  assert.deepEqual(violations, [], `Expected zero synchronous TDZ bugs, found:\n${violations.join("\n")}`);
});
