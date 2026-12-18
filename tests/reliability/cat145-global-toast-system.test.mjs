import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

const {
  TOAST_TYPES,
  DEFAULT_TOAST_DURATIONS,
  MAX_VISIBLE_TOASTS,
  MAX_TOTAL_TOASTS,
  normalizeToastMessage,
  resolveToastDuration,
  dismissToast,
  dismissAllToasts,
  pauseAllToasts,
  resumeAllToasts,
  setToastBottomOffset,
  getToastBottomOffset,
  subscribeToasts,
  getToastSnapshot,
  toast,
  _resetToastManagerForTests,
} = await import("../../utils/toastManager.js");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 400, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function assertNoUseState(relPath, stateNames) {
  const src = readRel(relPath);
  for (const stateName of stateNames) {
    const re = new RegExp(`\\[\\s*${stateName}\\s*,\\s*set[A-Z]\\w*\\s*\\]\\s*=\\s*useState\\b`);
    assert.equal(
      re.test(src),
      false,
      `Expected ${relPath} not to declare useState for removed banner state "${stateName}"`
    );
  }
}

test("cat145.1 resolveToastDuration scales by type, length, action, and error overrides", () => {
  assert.equal(DEFAULT_TOAST_DURATIONS.success, 4000);
  assert.equal(DEFAULT_TOAST_DURATIONS.info, 4500);
  assert.equal(DEFAULT_TOAST_DURATIONS.warning, 6000);
  assert.equal(DEFAULT_TOAST_DURATIONS.error, 0);
  assert.equal(DEFAULT_TOAST_DURATIONS.loading, 0);

  assert.equal(resolveToastDuration(TOAST_TYPES.SUCCESS, "Saved."), 4000);
  assert.equal(resolveToastDuration(TOAST_TYPES.SUCCESS, "x".repeat(81)), 5500);
  assert.equal(resolveToastDuration(TOAST_TYPES.SUCCESS, "x".repeat(141)), 7000);

  assert.equal(resolveToastDuration(TOAST_TYPES.INFO, "Updated."), 4500);
  assert.equal(resolveToastDuration(TOAST_TYPES.INFO, "x".repeat(81)), 6000);
  assert.equal(resolveToastDuration(TOAST_TYPES.INFO, "x".repeat(141)), 7500);
  assert.equal(resolveToastDuration(TOAST_TYPES.INFO, "x".repeat(250)), 7500);

  assert.equal(resolveToastDuration(TOAST_TYPES.WARNING, "Check input."), 6000);
  assert.equal(resolveToastDuration(TOAST_TYPES.WARNING, "x".repeat(101)), 7500);

  const action = { label: "View", onClick: () => {} };
  assert.equal(resolveToastDuration(TOAST_TYPES.SUCCESS, "Short", { action }), 7500);
  assert.equal(resolveToastDuration(TOAST_TYPES.WARNING, "x".repeat(101), { action }), 7500);

  assert.equal(resolveToastDuration(TOAST_TYPES.ERROR, "x".repeat(200), { action }), 0);
  assert.equal(resolveToastDuration(TOAST_TYPES.ERROR, "Override", { duration: 2500 }), 2500);
  assert.equal(resolveToastDuration(TOAST_TYPES.LOADING, "Working", { duration: 1000, action }), 0);
});

test("cat145.2 short auto-dismiss toasts clear while error and loading remain until dismissed", async () => {
  _resetToastManagerForTests();
  try {
    toast.success("Saved quickly", { duration: 25 });
    toast.error("Persistent error");
    toast.loading("Running background sync");

    assert.equal(getToastSnapshot().toasts.length, 3);

    const dismissed = await waitFor(
      () => getToastSnapshot().toasts.length === 2,
      250,
      10
    );
    assert.equal(dismissed, true);

    await sleep(60);
    const remaining = getToastSnapshot().toasts;
    assert.equal(remaining.length, 2);
    assert.deepEqual(
      remaining.map((t) => t.type),
      ["error", "loading"]
    );
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.3 keyed id updates toast in place without duplicating entries", () => {
  _resetToastManagerForTests();
  try {
    const id1 = toast.loading("Saving...", { id: "op-1", startedAt: 1000 });
    assert.equal(id1, "op-1");
    assert.equal(getToastSnapshot().toasts.length, 1);

    const id2 = toast.success("Saved", { id: "op-1" });
    assert.equal(id2, "op-1");
    let snap = getToastSnapshot();
    assert.equal(snap.toasts.length, 1);
    assert.equal(snap.toasts[0].type, "success");
    assert.equal(snap.toasts[0].message, "Saved");
    assert.equal(snap.toasts[0].duration, 4000);

    const id3 = toast.error("Failed", { id: "op-1" });
    assert.equal(id3, "op-1");
    snap = getToastSnapshot();
    assert.equal(snap.toasts.length, 1);
    assert.equal(snap.toasts[0].type, "error");
    assert.equal(snap.toasts[0].message, "Failed");
    assert.equal(snap.toasts[0].duration, 0);
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.4 unkeyed identical (type, message) deduplicates instead of stacking", () => {
  _resetToastManagerForTests();
  try {
    toast.success("Copied to clipboard");
    toast.success("Copied to clipboard");
    assert.equal(getToastSnapshot().toasts.length, 1);

    toast.info("Copied to clipboard");
    toast.success("Different message");
    assert.equal(getToastSnapshot().toasts.length, 3);
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.5 stack caps preserve persistent error/loading ahead of transient entries up to MAX_TOTAL_TOASTS", () => {
  assert.equal(MAX_VISIBLE_TOASTS, 3);
  assert.equal(MAX_TOTAL_TOASTS, 5);

  _resetToastManagerForTests();
  try {
    toast.success("First", { duration: 10000 });
    toast.success("Second", { duration: 10000 });
    toast.success("Third", { duration: 10000 });
    toast.success("Fourth", { duration: 10000 });

    let list = getToastSnapshot().toasts;
    assert.equal(list.length, 3);
    assert.deepEqual(
      list.map((t) => t.message),
      ["Second", "Third", "Fourth"]
    );

    _resetToastManagerForTests();
    toast.loading("Busy job");
    toast.error("Persistent problem");
    toast.success("Old transient", { duration: 10000 });
    toast.success("New transient", { duration: 10000 });

    list = getToastSnapshot().toasts;
    assert.equal(list.length, 3);
    assert.deepEqual(
      list.map((t) => t.message),
      ["Busy job", "Persistent problem", "New transient"]
    );

    _resetToastManagerForTests();
    toast.loading("Active operation");
    for (let i = 1; i <= 6; i += 1) {
      toast.error(`Error ${i}`);
    }

    list = getToastSnapshot().toasts;
    assert.equal(list.length, 5);
    assert.equal(list[0].type, "loading");
    assert.deepEqual(
      list.slice(1).map((t) => t.message),
      ["Error 3", "Error 4", "Error 5", "Error 6"]
    );
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.6 pauseAllToasts / resumeAllToasts work cleanly and reset pause when stack empties", async () => {
  _resetToastManagerForTests();
  try {
    const id = toast.success("Pausable toast", { duration: 90 });
    await sleep(15);
    pauseAllToasts();
    await sleep(120);
    assert.equal(
      getToastSnapshot().toasts.some((t) => t.id === id),
      true,
      "Toast should stay visible while paused"
    );

    resumeAllToasts();
    const cleared = await waitFor(
      () => getToastSnapshot().toasts.length === 0,
      1100,
      20
    );
    assert.equal(cleared, true, "Toast should auto-dismiss after resume");

    // Verify dismissing the last toast while paused resets isStackPaused (dismissToast path).
    const hoveredId = toast.error("Hover error");
    pauseAllToasts();
    assert.equal(dismissToast(hoveredId), true);
    toast.success("Post-dismiss toast", { duration: 25 });
    const clearedAfterDismiss = await waitFor(
      () => getToastSnapshot().toasts.length === 0,
      250,
      10
    );
    assert.equal(clearedAfterDismiss, true);

    // Verify dismissAllToasts while paused also resets isStackPaused when stack empties.
    toast.error("Hover error 2");
    pauseAllToasts();
    dismissAllToasts();
    toast.success("Post-dismissAll toast", { duration: 25 });
    const clearedAfterDismissAll = await waitFor(
      () => getToastSnapshot().toasts.length === 0,
      250,
      10
    );
    assert.equal(clearedAfterDismissAll, true);
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.7 normalizeToastMessage strips legacy glyphs and toast.fromMessage infers severity", () => {
  _resetToastManagerForTests();
  try {
    assert.equal(normalizeToastMessage(null), "");
    assert.equal(normalizeToastMessage(undefined), "");
    assert.equal(normalizeToastMessage("   "), "");
    assert.equal(normalizeToastMessage("\u2705  Saved changes "), "Saved changes");
    assert.equal(normalizeToastMessage("\u26A0\uFE0F Check row values"), "Check row values");
    assert.equal(normalizeToastMessage("\u274C\u2713 Mixed prefix"), "Mixed prefix");

    assert.equal(toast.fromMessage(""), null);
    assert.equal(toast.fromMessage(null), null);

    toast.fromMessage("\u274C Save error");
    toast.fromMessage("Failed to update settings");
    toast.fromMessage("Error: connection timed out");
    toast.fromMessage("\u26A0\uFE0F Missing tax code");
    toast.fromMessage("Warning: stale quote");
    toast.fromMessage("\u2705 Budget updated");
    toast.fromMessage("\u2139\uFE0F Sync started");
    toast.fromMessage("Plain notice", { defaultType: "success", id: "plain-1" });

    // Only check types/messages of what fits in stack (plus reset check for others).
    _resetToastManagerForTests();
    const cases = [
      ["\u274C Save error", "error", "Save error"],
      ["Failed to update settings", "error", "Failed to update settings"],
      ["Error: connection timed out", "error", "Error: connection timed out"],
      ["\u26A0\uFE0F Missing tax code", "warning", "Missing tax code"],
      ["Warning: stale quote", "warning", "Warning: stale quote"],
      ["\u2705 Budget updated", "success", "Budget updated"],
      ["\u2139\uFE0F Sync started", "info", "Sync started"],
      ["Plain notice", "info", "Plain notice"],
    ];

    for (const [raw, expectedType, expectedMsg] of cases) {
      _resetToastManagerForTests();
      const id = toast.fromMessage(raw);
      const entry = getToastSnapshot().toasts.find((t) => t.id === id);
      assert.equal(entry?.type, expectedType, `Raw "${raw}" should infer ${expectedType}`);
      assert.equal(entry?.message, expectedMsg);
    }

    _resetToastManagerForTests();
    const customId = toast.fromMessage("Saved via defaultType", { defaultType: TOAST_TYPES.SUCCESS });
    assert.equal(getToastSnapshot().toasts.find((t) => t.id === customId)?.type, "success");
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.8 dismissToast catches onDismiss errors and dismissAllToasts respects includeLoading", () => {
  _resetToastManagerForTests();
  try {
    let called = false;
    const id1 = toast.success("Will throw onDismiss", {
      onDismiss: () => {
        called = true;
        throw new Error("Cleanup failed");
      },
    });
    assert.doesNotThrow(() => dismissToast(id1));
    assert.equal(called, true);
    assert.equal(dismissToast("non-existent-id"), false);

    toast.loading("Still loading");
    toast.success("Done");
    toast.error("Error");

    dismissAllToasts();
    let list = getToastSnapshot().toasts;
    assert.equal(list.length, 1);
    assert.equal(list[0].type, "loading");

    dismissAllToasts({ includeLoading: true });
    assert.equal(getToastSnapshot().toasts.length, 0);
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.9 setToastBottomOffset tracks max active offset and keeps snapshot referentially stable", () => {
  _resetToastManagerForTests();
  try {
    let notifications = 0;
    const unsub = subscribeToasts(() => {
      notifications += 1;
    });

    const snap0 = getToastSnapshot();
    assert.equal(getToastSnapshot() === snap0, true);
    assert.equal(getToastBottomOffset(), 0);

    setToastBottomOffset("bar-a", 48);
    assert.equal(getToastBottomOffset(), 48);
    assert.equal(notifications, 1);

    const snapAfterA = getToastSnapshot();
    setToastBottomOffset("bar-b", 32);
    assert.equal(getToastBottomOffset(), 48);
    assert.equal(notifications, 1);
    assert.equal(getToastSnapshot() === snapAfterA, true);

    setToastBottomOffset("bar-b", 72);
    assert.equal(getToastBottomOffset(), 72);
    assert.equal(notifications, 2);

    setToastBottomOffset("bar-b", 0);
    assert.equal(getToastBottomOffset(), 48);
    assert.equal(notifications, 3);

    setToastBottomOffset("bar-a", -10);
    assert.equal(getToastBottomOffset(), 0);
    assert.equal(notifications, 4);

    unsub();
  } finally {
    _resetToastManagerForTests();
  }
});

test("cat145.10 pages/_app.jsx wires ToastHost inside AppGlobalsProvider and defines reduced-motion styles", () => {
  const src = readRel("pages/_app.jsx");
  assert.match(src, /import\s+ToastHost\s+from\s+["']\.\.\/components\/ToastHost["']/);
  assert.match(
    src,
    /<AppGlobalsProvider>[\s\S]*<ToastHost\s*\/>[\s\S]*<\/AppGlobalsProvider>/
  );
  assert.match(src, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(src, /\.pulse-toast-host/);
  assert.match(src, /\.pulse-toast-item/);
});

test("cat145.11 ToastHost.jsx and toastManager.js satisfy accessibility, mobile viewport, and Rule 11/13 contracts", () => {
  const hostSrc = readRel("components/ToastHost.jsx");
  const managerSrc = readRel("utils/toastManager.js");

  const forbiddenTermsRe = /\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|workbook|importrange)\b/i;
  const decorativeEmojiRe = /[\u{1F300}-\u{1FAFF}\u26A0\u2705\u274C]/u;

  assert.equal(forbiddenTermsRe.test(hostSrc), false);
  assert.equal(forbiddenTermsRe.test(managerSrc), false);
  assert.equal(decorativeEmojiRe.test(hostSrc), false);
  assert.equal(decorativeEmojiRe.test(managerSrc), false);

  assert.match(hostSrc, /\bsanitizeSpreadsheetTerms\b/);
  assert.match(hostSrc, /\buseMobileVisualViewport\b/);
  assert.match(hostSrc, /position:\s*["']fixed["']/);
  assert.match(hostSrc, /aria-live=/);
  assert.match(hostSrc, /role=/);
});

test("cat145.12 unified floating toast hosts no longer retain ad-hoc overlay state", () => {
  const modalEscapeSrc = readRel("components/ModalEscapeHost.jsx");
  assert.match(modalEscapeSrc, /\btoast\b/);
  assert.equal(/\bbusyNotice\b/.test(modalEscapeSrc), false);

  assertNoUseState("components/DbView.jsx", ["toastMsg"]);
  assertNoUseState("components/OutgoingsView.jsx", ["reorderSavedToast", "dcPlacementToast"]);
  assertNoUseState("components/portal/PortalOutgoingsView.jsx", ["reorderSavedToast"]);
});

test("cat145.13 bottom-edge sticky bars coordinate offset with useToastBottomOffset", () => {
  assert.match(readRel("components/PmaQuickSumBar.jsx"), /\buseToastBottomOffset\b/);
  assert.match(readRel("components/portal/PulseCompareBar.jsx"), /\buseToastBottomOffset\b/);
});

test("cat145.14 migrated Portal and PMA views no longer declare removed inline banner useState", () => {
  for (const relPath of [
    "components/BudgetView.jsx",
    "components/ExpensesView.jsx",
    "components/SalariesView.jsx",
    "components/NBToFindView.jsx",
    "components/Year0EditView.jsx",
    "components/ClientSettingsView.jsx",
    "components/GlobalSettingsView.jsx",
  ]) {
    assertNoUseState(relPath, ["saveSuccessMsg"]);
  }

  assertNoUseState("components/InvoicesView.jsx", ["placementToast"]);
  assertNoUseState("components/VATView.jsx", ["taxBillToast"]);
  assertNoUseState("components/portal/PortalShell.jsx", ["portalBanner"]);
  assertNoUseState("components/portal/PortalSalariesView.jsx", ["gridNotice"]);

  for (const relPath of [
    "components/portal/PortalCommissionsView.jsx",
    "components/CommissionsView.jsx",
    "components/BtbTasksWorkspace.jsx",
  ]) {
    assertNoUseState(relPath, ["banner"]);
  }

  assertNoUseState("components/portal/PulseNotesDrawer.jsx", ["toastMsg"]);
  assertNoUseState("components/RetainersView.jsx", ["bannerState"]);

  for (const relPath of [
    "components/IntegrationsView.jsx",
    "components/SetupView.jsx",
  ]) {
    assertNoUseState(relPath, ["feedback"]);
  }

  assertNoUseState("components/SettingsView.jsx", [
    "prefSavedMsg",
    "triggerProactiveMsg",
    "triggeringProactive",
  ]);
});
