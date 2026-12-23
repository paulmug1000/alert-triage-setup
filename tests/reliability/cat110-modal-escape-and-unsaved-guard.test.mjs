import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MODAL_ESCAPE_PRIORITY,
  registerModalEscapeHost,
  registerModalEscapeEntry,
  dispatchModalEscapeEvent,
  getActiveModalEscapeCount,
  _resetModalEscapeManagerForTests,
} from "../../utils/modalEscapeManager.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createEscapeEvent(overrides = {}) {
  const calls = {
    preventDefault: 0,
    stopPropagation: 0,
    stopImmediatePropagation: 0,
  };
  return {
    key: "Escape",
    defaultPrevented: false,
    isComposing: false,
    keyCode: 27,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    preventDefault() {
      calls.preventDefault += 1;
    },
    stopPropagation() {
      calls.stopPropagation += 1;
    },
    stopImmediatePropagation() {
      calls.stopImmediatePropagation += 1;
    },
    calls,
    ...overrides,
  };
}

function collectFiles(dir, predicate) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(fullPath, predicate));
    } else if (predicate(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

test("Cat110.1: LIFO stack closes only topmost modal on Escape and suppresses propagation", () => {
  _resetModalEscapeManagerForTests();
  try {
    const closed = [];
    const unregisterBottom = registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({ onClose: () => closed.push("bottom") }),
    });
    const unregisterTop = registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({ onClose: () => closed.push("top") }),
    });

    assert.equal(getActiveModalEscapeCount(), 2);

    const firstEvt = createEscapeEvent();
    const firstHandled = dispatchModalEscapeEvent(firstEvt);
    assert.equal(firstHandled, true);
    assert.deepEqual(closed, ["top"]);
    assert.equal(firstEvt.calls.preventDefault, 1);
    assert.equal(firstEvt.calls.stopPropagation, 1);
    assert.equal(firstEvt.calls.stopImmediatePropagation, 1);

    unregisterTop();
    assert.equal(getActiveModalEscapeCount(), 1);

    const secondEvt = createEscapeEvent();
    const secondHandled = dispatchModalEscapeEvent(secondEvt);
    assert.equal(secondHandled, true);
    assert.deepEqual(closed, ["top", "bottom"]);

    unregisterBottom();
    assert.equal(getActiveModalEscapeCount(), 0);
  } finally {
    _resetModalEscapeManagerForTests();
  }
});

test("Cat110.2: Priority ordering targets highest priority overlay regardless of registration order", () => {
  _resetModalEscapeManagerForTests();
  try {
    const closed = [];
    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.HOST_CONFIRM,
      getOptions: () => ({ onClose: () => closed.push("host_confirm") }),
    });
    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.OVERLAY,
      getOptions: () => ({ onClose: () => closed.push("overlay") }),
    });
    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.POPOVER,
      getOptions: () => ({ onClose: () => closed.push("popover") }),
    });
    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
      getOptions: () => ({ onClose: () => closed.push("confirm") }),
    });
    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({ onClose: () => closed.push("modal") }),
    });

    dispatchModalEscapeEvent(createEscapeEvent());
    assert.deepEqual(closed, ["host_confirm"]);
  } finally {
    _resetModalEscapeManagerForTests();
  }
});

test("Cat110.3: isSaving (boolean and getter) blocks closing and invokes busy notice toast", () => {
  _resetModalEscapeManagerForTests();
  try {
    const notices = [];
    let closedCount = 0;
    let savingFlag = true;

    registerModalEscapeHost({
      onShowBusyNotice: (msg) => notices.push(msg),
      onRequestUnsavedConfirm: () => {
        throw new Error("Should not prompt unsaved confirm while saving");
      },
    });

    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({
        isSaving: () => savingFlag,
        hasUnsavedChanges: true,
        onClose: () => {
          closedCount += 1;
        },
      }),
    });

    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), true);
    assert.equal(closedCount, 0);
    assert.deepEqual(notices, [
      "A save is currently in progress. Please wait for it to finish before closing.",
    ]);

    savingFlag = false;
    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({
        isSaving: true,
        savingMessage: "Custom busy notice.",
        onClose: () => {
          closedCount += 1;
        },
      }),
    });

    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), true);
    assert.equal(closedCount, 0);
    assert.equal(notices[1], "Custom busy notice.");
  } finally {
    _resetModalEscapeManagerForTests();
  }
});

test("Cat110.4: hasUnsavedChanges opens confirm dialog and onDiscard delegates appropriately", () => {
  _resetModalEscapeManagerForTests();
  try {
    const prompts = [];
    let closeCalls = 0;
    let discardCalls = 0;

    registerModalEscapeHost({
      onShowBusyNotice: () => {},
      onRequestUnsavedConfirm: (payload) => prompts.push(payload),
    });

    const unregisterFirst = registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({
        hasUnsavedChanges: true,
        onClose: () => {
          closeCalls += 1;
        },
      }),
    });

    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), true);
    assert.equal(closeCalls, 0);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].title, "Unsaved changes");
    assert.equal(prompts[0].keepLabel, "Keep editing");
    assert.equal(prompts[0].discardLabel, "Discard and close");

    prompts[0].onDiscard();
    assert.equal(closeCalls, 1);
    unregisterFirst();

    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({
        hasUnsavedChanges: () => true,
        onClose: () => {
          closeCalls += 1;
        },
        onDiscard: () => {
          discardCalls += 1;
        },
      }),
    });

    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), true);
    assert.equal(prompts.length, 2);
    prompts[1].onDiscard();
    assert.equal(discardCalls, 1);
    assert.equal(closeCalls, 1);
  } finally {
    _resetModalEscapeManagerForTests();
  }
});

test("Cat110.5: onBeforeEscape true intercepts Escape; false falls through", () => {
  _resetModalEscapeManagerForTests();
  try {
    let intercept = true;
    let closedCount = 0;

    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({
        onBeforeEscape: () => {
          if (intercept) {
            intercept = false;
            return true;
          }
          return false;
        },
        onClose: () => {
          closedCount += 1;
        },
      }),
    });

    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), true);
    assert.equal(closedCount, 0);

    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), true);
    assert.equal(closedCount, 1);
  } finally {
    _resetModalEscapeManagerForTests();
  }
});

test("Cat110.6: Ignores non-Escape, defaultPrevented, IME composing, modifiers, and visible Drive Picker", () => {
  _resetModalEscapeManagerForTests();
  const prevDocument = globalThis.document;
  try {
    let closedCount = 0;
    registerModalEscapeEntry({
      priority: MODAL_ESCAPE_PRIORITY.MODAL,
      getOptions: () => ({
        onClose: () => {
          closedCount += 1;
        },
      }),
    });

    assert.equal(dispatchModalEscapeEvent(createEscapeEvent({ key: "Enter" })), false);
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent({ defaultPrevented: true })), false);
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent({ isComposing: true })), false);
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent({ keyCode: 229 })), false);
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent({ altKey: true })), false);
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent({ ctrlKey: true })), false);
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent({ metaKey: true })), false);

    globalThis.document = {
      querySelector: (selector) => (selector === ".picker-dialog" ? {} : null),
    };
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), false);

    globalThis.document = {
      querySelector: () => null,
    };
    assert.equal(dispatchModalEscapeEvent(createEscapeEvent()), true);
    assert.equal(closedCount, 1);
  } finally {
    if (prevDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDocument;
    }
    _resetModalEscapeManagerForTests();
  }
});

test("Cat110.7: All Modal and Drawer components (except pure wrappers/host) use useModalEscape", () => {
  const exemptBasenames = new Set([
    "ClientSheetModal.jsx",
    "ReconSheetModal.jsx",
    "TimeCompSheetModal.jsx",
    "ModalEscapeHost.jsx",
    "SalariesBreakdownDrawer.jsx",
    "TaxTransferBreakdownDrawer.jsx",
    "AlertUnassignedModalHost.jsx",
    "BudgetLowerSectionsAndModals.jsx",
    "BudgetMobileDrawersAndStyles.jsx",
    "OutgoingsSurfaceAndModals.jsx",
    "PortalJobEditModal.jsx",
    "PortalJobModalItemsSection.jsx",
  ]);
  const componentsDir = path.join(ROOT, "components");
  const modalFiles = collectFiles(
    componentsDir,
    (fullPath) => /(Modal|Drawer).*\.jsx$/.test(path.basename(fullPath))
  );

  assert.ok(modalFiles.length >= 45, `Expected at least 45 modal/drawer files, found ${modalFiles.length}`);

  for (const filePath of modalFiles) {
    const base = path.basename(filePath);
    if (exemptBasenames.has(base)) continue;
    const src = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(ROOT, filePath).replace(/\\/g, "/");
    assert.match(src, /import\s*\{[^}]*\buseModalEscape\b[^}]*\}\s*from\s*["'][^"']*useModalEscape["']/, `${rel} missing useModalEscape import`);
    assert.match(src, /\buseModalEscape\s*\(/, `${rel} missing useModalEscape(...) call`);
  }
});

test("Cat110.8: All inline-modal views, popovers, and pages/triage.jsx use useModalEscape", () => {
  const requiredFiles = [
    "components/AlertSelectionView.jsx",
    "components/NonAdminAlertListView.jsx",
    "components/TriageAnalysisView.jsx",
    "components/ToolsView.jsx",
    "components/ClientRegistryCard.jsx",
    "components/ClientSettingsView.jsx",
    "components/GlobalSettingsView.jsx",
    "components/Year0EditView.jsx",
    "components/EditSetupProcessView.jsx",
    "components/IntegrationsView.jsx",
    "components/ReportingTab.jsx",
    "components/PushOutgoingsTab.jsx",
    "components/CrossCheckView.jsx",
    "components/CashEditView.jsx",
    "components/CashflowReconTab.jsx",
    "components/CashflowWorkbenchView.jsx",
    "components/BudgetView.jsx",
    "components/expenses/ExpensesRoleExtensions.jsx",
    "components/nbtofind/NBToFindModals.jsx",
    "components/salaries/SalariesPayrollModals.jsx",
    "components/salaries/SalaryCellBreakdownPopover.jsx",
    "components/outgoings/ContractorsRoleExtensions.jsx",
    "components/inbox/OptionAJobAssignModal.jsx",
    "components/EditableSheetEditor.jsx",
    "components/HelpTooltip.jsx",
    "components/AdminSettingNoteTooltip.jsx",
    "components/CellNoteIndicator.jsx",
    "components/alerts/AlertSnoozeMenu.jsx",
    "components/alerts/SnoozedAlertsTabView.jsx",
    "components/portal/DeepDivePopover.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
    "components/portal/PipelineTrendsSection.jsx",
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalShell.jsx",
    "components/portal/PulseCompareTrigger.jsx",
    "pages/triage.jsx",
  ];

  for (const rel of requiredFiles) {
    const absPath = path.join(ROOT, rel);
    const src = fs.readFileSync(absPath, "utf8");
    assert.match(src, /import\s*\{[^}]*\buseModalEscape\b[^}]*\}\s*from\s*["'][^"']*useModalEscape["']/, `${rel} missing useModalEscape import`);
    assert.match(src, /\buseModalEscape\s*\(/, `${rel} missing useModalEscape(...) call`);
  }
});

test("Cat110.9: pages/_app.jsx mounts ModalEscapeHost and ModalEscapeHost satisfies Rule 11 & Rule 13", () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "pages/_app.jsx"), "utf8");
  assert.match(appSrc, /import\s+ModalEscapeHost\s+from\s+["'][^"']*ModalEscapeHost["']/);
  assert.match(appSrc, /<ModalEscapeHost\s*\/>/);

  const hostSrc = fs.readFileSync(path.join(ROOT, "components/ModalEscapeHost.jsx"), "utf8");
  const forbiddenSpreadsheetRe =
    /\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|workbook|importrange)\b/i;
  assert.equal(forbiddenSpreadsheetRe.test(hostSrc), false, "ModalEscapeHost must not contain spreadsheet terms");

  const decorativeEmojiRe = /[\u{1F300}-\u{1FAFF}\u26A0\u2705\u274C]/u;
  assert.equal(decorativeEmojiRe.test(hostSrc), false, "ModalEscapeHost must not contain decorative emojis");
});

test("Cat110.10: No component under components/ retains a capture-phase Escape addEventListener", () => {
  const componentsDir = path.join(ROOT, "components");
  const jsxFiles = collectFiles(componentsDir, (fullPath) => /\.jsx?$/.test(path.basename(fullPath)));

  for (const filePath of jsxFiles) {
    const src = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(ROOT, filePath).replace(/\\/g, "/");
    if (!src.includes("useModalEscape")) continue;

    // Look for addEventListener("keydown", handler, true) paired with an Escape check
    const captureAddRe = /(?:window|document)\.addEventListener\s*\(\s*["']keydown["']\s*,\s*([A-Za-z0-9_$]+)\s*,\s*true\s*\)/g;
    let m;
    while ((m = captureAddRe.exec(src)) !== null) {
      const handlerName = m[1];
      const windowBefore = src.slice(Math.max(0, m.index - 600), m.index);
      if (new RegExp(`(?:const|function)\\s+${handlerName}\\b[\\s\\S]{0,400}Escape`).test(windowBefore)) {
        assert.fail(`${rel} retains a capture-phase keydown Escape listener (${handlerName})`);
      }
    }
  }
});
