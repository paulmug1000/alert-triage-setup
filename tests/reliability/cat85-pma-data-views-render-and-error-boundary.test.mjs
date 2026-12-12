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
