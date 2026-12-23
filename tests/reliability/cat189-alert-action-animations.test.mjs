import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  ALERT_EXIT_HIGHLIGHT_MS,
  ALERT_EXIT_COLLAPSE_MS,
  ALERT_EXIT_TOTAL_MS,
  TRIAGE_DETAIL_EXIT_HIGHLIGHT_MS,
  TRIAGE_DETAIL_EXIT_TOTAL_MS,
  ALERT_UPDATED_PULSE_MS,
  ALERT_EXIT_THEMES,
  collectAlertExitKeys,
  getAlertExitState,
  formatSnoozeFeedback,
} from "../../utils/alertExitAnimation.js";
import { getProactiveAlertIdentityKey } from "../../utils/alertIdentityKeys.js";

const REPO_ROOT = process.cwd();
const readRel = (relPath) => readModuleFamilySource(REPO_ROOT, relPath);

test("Cat189.1: ALERT_EXIT_THEMES defines all 7 action kinds with valid colors and sentence-case defaults", () => {
  const expectedKinds = [
    "acknowledged",
    "snoozed",
    "actioned",
    "ignored",
    "skipped",
    "unsnoozed",
    "restored",
  ];
  assert.deepEqual(Object.keys(ALERT_EXIT_THEMES), expectedKinds);

  for (const kind of expectedKinds) {
    const theme = ALERT_EXIT_THEMES[kind];
    assert.ok(theme.defaultLabel && theme.defaultLabel.length > 0, `${kind} needs defaultLabel`);
    assert.match(theme.defaultLabel, /^[A-Z][a-z\s]+$/, `${kind} defaultLabel must be plain sentence case`);
    assert.match(theme.bg, /^#[0-9a-f]{6}$/i);
    assert.match(theme.border, /^#[0-9a-f]{6}$/i);
    assert.match(theme.badgeBg, /^#[0-9a-f]{6}$/i);
    assert.match(theme.badgeBorder, /^#[0-9a-f]{6}$/i);
    assert.match(theme.badgeText, /^#[0-9a-f]{6}$/i);
    assert.match(theme.ring, /^rgba\(/);
    assert.ok(["check", "clock", "ban", "skip", "undo"].includes(theme.icon));
  }

  assert.ok(ALERT_EXIT_HIGHLIGHT_MS > 0 && ALERT_EXIT_TOTAL_MS >= ALERT_EXIT_HIGHLIGHT_MS + ALERT_EXIT_COLLAPSE_MS);
  assert.ok(TRIAGE_DETAIL_EXIT_HIGHLIGHT_MS > 0 && TRIAGE_DETAIL_EXIT_TOTAL_MS > TRIAGE_DETAIL_EXIT_HIGHLIGHT_MS);
  assert.ok(ALERT_UPDATED_PULSE_MS >= 800);
});

test("Cat189.2: collectAlertExitKeys & getAlertExitState match relational proactive, info, discrepancy, snoozed, and ignored alerts across key formats", () => {
  // Relational proactive alert whose cardKey is alert.id UUID, exited via alertKey or rowIndex
  const relProactive = {
    id: "uuid-proactive-101",
    alertType: "uninvoiced_revenue",
    subjectKey: "job:abc-123",
    alertKey: "uninvoiced_revenue::Acme::JobA",
    legacyAlertKey: "leg-job-abc",
    fingerprintHash: "fp-proactive-101",
    rowIndex: 7,
  };
  const cardKey = getProactiveAlertIdentityKey(relProactive);
  assert.equal(cardKey, "uuid-proactive-101");

  const keysFromObj = collectAlertExitKeys(relProactive);
  assert.ok(keysFromObj.includes("uuid-proactive-101"));
  assert.ok(keysFromObj.includes("uninvoiced_revenue|job:abc-123"));
  assert.ok(keysFromObj.includes("uninvoiced_revenue::Acme::JobA"));
  assert.ok(keysFromObj.includes("leg-job-abc"));
  assert.ok(keysFromObj.includes("fp-proactive-101"));
  assert.ok(keysFromObj.includes("row-7"));

  // Map lookup succeeds even if exit was registered under alertKey or row-7
  const exitByAlertKey = new Map([
    ["uninvoiced_revenue::Acme::JobA", { kind: "snoozed", phase: "highlight", label: "Snoozed until 23 Dec" }],
  ]);
  const stateByCard = getAlertExitState(exitByAlertKey, relProactive, cardKey);
  assert.equal(stateByCard?.kind, "snoozed");
  assert.equal(stateByCard?.phase, "highlight");
  assert.equal(stateByCard?.label, "Snoozed until 23 Dec");
  assert.equal(stateByCard?.theme.bg, ALERT_EXIT_THEMES.snoozed.bg);

  // Info alert matching by flagType-flagDetail fallback
  const infoAlert = {
    flagType: "invoiceStaleUnsentChanges",
    flagDetail: "Client A - Invoice #42",
    fingerprintHash: "fp-info-42",
  };
  const infoExitMap = new Map([["fp-info-42", { kind: "acknowledged", phase: "collapsing" }]]);
  assert.equal(getAlertExitState(infoExitMap, infoAlert)?.kind, "acknowledged");
  assert.equal(getAlertExitState(infoExitMap, infoAlert)?.phase, "collapsing");
  assert.equal(getAlertExitState(infoExitMap, infoAlert)?.label, "Acknowledged");

  // Discrepancy alert matching by sheetName-rowNumber
  const discAlert = { sheetName: "InvComp", rowNumber: 14, flagType: "invoiceDashboardDiscr" };
  const discMap = new Map([["InvComp-14", { kind: "ignored", phase: "highlight", label: "Ignored" }]]);
  assert.equal(getAlertExitState(discMap, discAlert)?.kind, "ignored");

  // Backwards-compatible Set fallback
  const legacySet = new Set(["fp-info-42"]);
  const setState = getAlertExitState(legacySet, infoAlert);
  assert.equal(setState?.kind, "acknowledged");
  assert.equal(setState?.phase, "collapsing");

  // Non-matching alert returns null
  assert.equal(getAlertExitState(exitByAlertKey, { id: "other-id", alertKey: "other-key" }), null);
  assert.equal(getAlertExitState(null, relProactive), null);
});

test("Cat189.3: formatSnoozeFeedback formats clean sentence-case labels without decorative emojis", () => {
  const withPreset = formatSnoozeFeedback({
    snoozedUntil: "2026-12-23T07:00:00.000Z",
    presetLabel: "Tomorrow (23 Dec)",
    count: 1,
  });
  assert.equal(withPreset.badgeLabel, "Snoozed · Tomorrow (23 Dec)");
  assert.equal(withPreset.toastMessage, "Alert snoozed until 23 Dec");
  assert.equal(withPreset.shortDate, "23 Dec");

  const bulkCustom = formatSnoozeFeedback({
    snoozedUntil: "2027-01-05T07:00:00.000Z",
    count: 3,
  });
  assert.equal(bulkCustom.badgeLabel, "Snoozed until 5 Jan");
  assert.equal(bulkCustom.toastMessage, "3 alerts snoozed until 5 Jan");

  const fallback = formatSnoozeFeedback({ count: 2 });
  assert.equal(fallback.badgeLabel, "Snoozed");
  assert.equal(fallback.toastMessage, "2 alerts snoozed");
});

test("Cat189.4: All alert views, snooze menu/modal, triage engine, and global CSS wire unified exit animations", () => {
  const appSrc = readRel("pages/_app.jsx");
  assert.ok(appSrc.includes("@keyframes pma-alert-badge-pop"));
  assert.ok(appSrc.includes("@keyframes pma-alert-updated-pulse"));
  assert.ok(appSrc.includes(".pma-alert-exit-wrapper"));
  assert.ok(appSrc.includes(".pma-triage-detail-card"));
  assert.ok(appSrc.includes("prefers-reduced-motion: reduce"));

  const engineSrc = readRel("hooks/useTriageEngine.js");
  assert.ok(engineSrc.includes("useAlertExitMap"));
  assert.ok(engineSrc.includes("useTriageCardExit"));
  assert.ok(engineSrc.includes("animateTriageCardExit("));
  assert.ok(engineSrc.includes("clearAllAlertExits()"));

  const snoozeMenuSrc = readRel("components/alerts/AlertSnoozeMenu.jsx");
  assert.ok(snoozeMenuSrc.includes("onSnoozed(alert, data, preset)"));
  assert.ok(snoozeMenuSrc.includes("exitState = null"));

  const snoozeModalSrc = readRel("components/alerts/SnoozeAlertModal.jsx");
  assert.ok(snoozeModalSrc.includes("formatSnoozeFeedback"));
  assert.ok(snoozeModalSrc.includes("animateAlertExit"));
  assert.ok(snoozeModalSrc.includes("animateTriageCardExit"));

  const selSrc = readRel("components/AlertSelectionView.jsx");
  assert.ok(selSrc.includes("AnimatedAlertExitWrapper"));
  assert.ok(selSrc.includes("beginAlertExit("));
  assert.ok(selSrc.includes("animateAlertExit("));
  assert.ok(selSrc.includes("pulseUpdatedAlerts("));
  assert.ok(selSrc.includes('exitState?.kind === "acknowledged"'));
  assert.doesNotMatch(selSrc, /setExitingAlertKeys/);

  const nonAdminSrc = readRel("components/NonAdminAlertListView.jsx");
  assert.ok(nonAdminSrc.includes("AnimatedAlertExitWrapper"));
  assert.ok(nonAdminSrc.includes("getAlertExitState("));
  assert.ok(nonAdminSrc.includes("onPulseUpdatedAlert?.(alert)"));
  assert.ok(nonAdminSrc.includes('exitState?.kind === "acknowledged"'));

  const detailSrc = readRel("components/TriageAnalysisView.jsx");
  assert.ok(detailSrc.includes("pma-triage-detail-card"));
  assert.ok(detailSrc.includes("AlertActionStatusBadge"));
  assert.ok(detailSrc.includes("animateTriageCardExit"));

  const snoozedTabSrc = readRel("components/alerts/SnoozedAlertsTabView.jsx");
  assert.ok(snoozedTabSrc.includes("AnimatedAlertExitWrapper"));
  assert.ok(snoozedTabSrc.includes('kind: "unsnoozed"'));
  assert.ok(snoozedTabSrc.includes("pulseUpdatedAlerts("));

  const ignoredSrc = readRel("components/IgnoredAlertsView.jsx");
  assert.ok(ignoredSrc.includes("AnimatedAlertExitWrapper"));
  assert.ok(ignoredSrc.includes('kind: "restored"'));

  const ignoredHookSrc = readRel("hooks/useIgnoredAlerts.js");
  assert.ok(ignoredHookSrc.includes("beforeRemove"));
  assert.doesNotMatch(ignoredHookSrc, /setAcceptError\(/);
});

test("Cat189.5: Alert detail modals portal to document.body and idle exit wrappers avoid transform containing blocks", () => {
  const exploreSrc = readRel("components/ExploreJobsModal.jsx");
  assert.ok(exploreSrc.includes("createPortal("), "ExploreJobsModal must render via createPortal");
  assert.ok(exploreSrc.includes("document.body"), "ExploreJobsModal must portal to document.body");

  const pickerSrc = readRel("components/OutgoingsContractorPickerModal.jsx");
  assert.ok(pickerSrc.includes("createPortal("), "OutgoingsContractorPickerModal must render via createPortal");
  assert.ok(pickerSrc.includes("document.body"), "OutgoingsContractorPickerModal must portal to document.body");

  const detailSrc = readRel("components/TriageAnalysisView.jsx");
  assert.ok(!detailSrc.includes("translateX(0) scale(1)"), "TriageAnalysisView detail card must not keep an idle transform");
  assert.match(detailSrc, /triageCardExit\?\.phase === "collapsing" \? "translateX\(24px\) scale\(0\.985\)" : "none"/);
  assert.match(detailSrc, /\)\(\)\}\r?\n\s*<\/div>\r?\n\r?\n\s*\{\/\* Ignore reason modal \*\/\}/);

  const wrapperSrc = readRel("components/alerts/AnimatedAlertExitWrapper.jsx");
  assert.ok(!wrapperSrc.includes("translateX(0)"), "AnimatedAlertExitWrapper must not keep an idle transform");
  assert.match(wrapperSrc, /isCollapsing \? "translateX\(28px\)" : "none"/);
});
