import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  formatAlertNoteDate,
  formatSeenTimestamp,
  normalizeAlertNotesFromSnapshot,
  getReadableAlertTypeLabel,
  getAlertSnoozePresets,
  getRecentCustomSnoozesStorageKey,
  formatRecentCustomSnoozeLabel,
  getRecentCustomSnoozes,
  recordRecentCustomSnooze,
  MAX_RECENT_CUSTOM_SNOOZES,
} from "../../utils/helpers.js";
import { getPmaPageTitle } from "../../utils/pmaPageTitle.js";

const REPO_ROOT = process.cwd();

function readRel(relPath) { return readModuleFamilySource(REPO_ROOT, relPath); }

test("Cat95.1: normalizeAlertNotesFromSnapshot normalizes object notes + preserves taskNote & furtherNotes", () => {
  const snap = {
    taskNote: "Followed up with client about invoice #104",
    snoozedAt: "2026-12-01T09:30:00.000Z",
    snoozedByName: "Alice",
    furtherNotes: [
      {
        text: "Client confirmed payment Friday",
        authorName: "Bob",
        timestamp: "2026-12-05T14:00:00.000Z",
      },
      {
        text: "Snooze expired — returned to active alerts.",
        system: true,
        timestamp: "2026-12-10T07:00:00.000Z",
      },
    ],
  };

  const notes = normalizeAlertNotesFromSnapshot(snap);
  assert.equal(notes.length, 3);
  assert.equal(notes[0].text, "Followed up with client about invoice #104");
  assert.equal(notes[0].authorName, "Alice");
  assert.equal(notes[0].timestamp, "2026-12-01T09:30:00.000Z");
  assert.equal(notes[1].text, "Client confirmed payment Friday");
  assert.equal(notes[1].authorName, "Bob");
  assert.equal(notes[1].timestamp, "2026-12-05T14:00:00.000Z");
  assert.equal(notes[2].text, "Snooze expired — returned to active alerts.");
  assert.equal(notes[2].system, true);
});

test("Cat95.2: formatAlertNoteDate accepts both string timestamps and note objects", () => {
  assert.equal(formatAlertNoteDate(""), "-");
  assert.equal(formatAlertNoteDate(null), "-");
  assert.equal(formatAlertNoteDate("not-a-date"), "-");
  const fromIso = formatAlertNoteDate("2026-12-01T10:15:00.000Z");
  const fromObj = formatAlertNoteDate({ timestamp: "2026-12-01T10:15:00.000Z" });
  assert.ok(fromIso.includes("Dec") && fromIso.includes("2026"), `Unexpected ISO formatted date: ${fromIso}`);
  assert.ok(fromObj.includes("Dec") && fromObj.includes("2026"), `Unexpected obj formatted date: ${fromObj}`);

  assert.equal(getReadableAlertTypeLabel({ alertType: "deleted_invoice" }).length > 0, true);
  assert.equal(getReadableAlertTypeLabel({ flagType: "invoice" }).length > 0, true);
});

test("Cat95.3: getPmaPageTitle resolves titles for every Alerts sub-tab including Snoozed & Actioned", () => {
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "alerts" }), "PMA - Alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "snoozed" }), "PMA - Snoozed alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "actioned" }), "PMA - Actioned alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "overdue" }), "PMA - Alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "stale" }), "PMA - Alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "ignored", isAdmin: true }), "PMA - Ignored alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "ignored", isAdmin: false }), "PMA - Alerts");
});

test("Cat95.4: TasksView & CreateTaskModal retired; AlertsTopTabBar excludes Overdue & Stale", () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "components/TasksView.jsx")), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "components/CreateTaskModal.jsx")), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "components/alerts/OverdueInvoicesTabView.jsx")), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "components/alerts/StalePipelineTabView.jsx")), false);

  const navShell = readRel("components/NavShell.jsx");
  assert.doesNotMatch(navShell, /key:\s*"tasks"/);
  assert.doesNotMatch(navShell, /getNavHref\("tasks"\)/);

  const homeView = readRel("components/HomeView.jsx");
  assert.doesNotMatch(homeView, /Active tasks/);
  assert.doesNotMatch(homeView, /Go to tasks/);
  assert.match(homeView, /snoozedAlertCount/);
  assert.match(homeView, /onGoToSnoozedAlerts/);

  const tabBar = readRel("components/alerts/AlertsTopTabBar.jsx");
  for (const key of ["alerts", "snoozed", "actioned", "ignored"]) {
    assert.ok(tabBar.includes(`key: "${key}"`), `AlertsTopTabBar must include "${key}" tab`);
  }
  assert.equal(tabBar.includes('key: "overdue"'), false);
  assert.equal(tabBar.includes('key: "stale"'), false);
});

test("Cat95.5: Backend triage & tasksController contracts enforce shared client access, admin/salary gating, auto-wake, and read-only safety", () => {
  const triageApi = readRel("pages/api/triage.js");
  for (const act of ["get_snoozed_alerts", "unsnooze_alerts", "add_alert_note", "get_alert_notes", "get_actioned_alerts"]) {
    assert.ok(triageApi.includes(`"${act}"`), `pages/api/triage.js must handle ${act}`);
  }
  const roBlockMatch = triageApi.match(/READ_ONLY_ACTIONS\s*=\s*new Set\(\[[\s\S]*?\]\)/);
  assert.ok(roBlockMatch, "READ_ONLY_ACTIONS Set must exist in pages/api/triage.js");
  for (const roAct of ["get_snoozed_alerts", "get_alert_notes", "get_actioned_alerts"]) {
    assert.ok(roBlockMatch[0].includes(`"${roAct}"`), `${roAct} must be in READ_ONLY_ACTIONS`);
  }

  const ctrl = readRel("services/tasksController.js");
  assert.ok(ctrl.includes("export async function handleGetSnoozedAlerts("));
  assert.ok(ctrl.includes("export async function handleUnsnoozeAlerts("));
  assert.ok(ctrl.includes("export async function handleAddAlertNote("));
  assert.ok(ctrl.includes("export async function handleGetAlertNotes("));
  assert.ok(ctrl.includes("export async function handleGetActionedAlerts("));
  assert.ok(ctrl.includes("isUserAuthorizedForClient"), "Snoozed/Actioned handlers verify client access");
  assert.ok(ctrl.includes("ADMIN_ONLY_ALERT_TYPES"), "Snoozed/Actioned handlers enforce ADMIN_ONLY_ALERT_TYPES");
  assert.ok(ctrl.includes("canViewSalariesAndDividends"), "Snoozed/Actioned handlers enforce salary permissions");
  assert.ok(ctrl.includes("preserveHandledStatus: false"), "handleUnsnoozeAlerts must pass preserveHandledStatus: false");

  const sweep = readRel("services/triageSweepService.js");
  assert.ok(sweep.includes("alertsWoken"), "triageSweepService must track auto-woken expired snoozes");
  assert.ok(sweep.includes("furtherNotes"), "triageSweepService must preserve furtherNotes across sweeps");
});

test("Cat95.6: New Alerts UI components contain zero sheet IDs / ws_ tokens and sanitize non-admin strings", () => {
  const files = [
    "components/alerts/SnoozedAlertsTabView.jsx",
    "components/alerts/ActionedAlertsTabView.jsx",
    "components/alerts/SnoozeAlertModal.jsx",
    "components/alerts/AlertNotesModal.jsx",
  ];
  const forbidden = /\b(clientSheetId|masterSheetId|reconSheetId|automationCommanderSheetId|cleanSheetId)\b|"ws_|'ws_/;

  for (const rel of files) {
    const src = readRel(rel);
    assert.doesNotMatch(src, forbidden, `${rel} must not contain raw sheet IDs or ws_ tokens`);
    assert.ok(src.includes("sanitizeSpreadsheetTerms("), `${rel} must sanitize strings via sanitizeSpreadsheetTerms`);
    assert.ok(src.includes("stripRowInfo("), `${rel} must strip internal row info`);
  }
});

test("Cat95.7: Alerts deep-link auto-selection consumes one-shot deepLinkAlertsClientRef without stale router.query.client fallback", () => {
  const triagePage = readRel("pages/triage.jsx");
  assert.doesNotMatch(
    triagePage,
    /deepLinkAlertsClientRef\.current\s*\|\|\s*router\?\.query\?\.client/,
    "Alerts auto-selection must not fall back to stale router.query.client after history.replaceState changes clients"
  );
  assert.match(triagePage, /deepLinkAlertsClientRef\.current\s*=\s*query\.client/);
});

test("Cat95.8: AlertSnoozeMenu portals menu with viewport-aware upward flip and fixed positioning", () => {
  const menuSrc = readRel("components/alerts/AlertSnoozeMenu.jsx");
  assert.ok(menuSrc.includes("createPortal("), "AlertSnoozeMenu must portal dropdown to document.body");
  assert.ok(menuSrc.includes("getBoundingClientRect()"), "AlertSnoozeMenu must measure trigger bounds");
  assert.ok(menuSrc.includes("window.innerHeight"), "AlertSnoozeMenu must check viewport height for upward flip");
  assert.ok(menuSrc.includes('position: "fixed"'), "AlertSnoozeMenu must use fixed positioning");
  assert.ok(menuSrc.includes("menuRef.current.contains"), "AlertSnoozeMenu must exclude portaled menuRef from outside-click close");
  assert.ok(menuSrc.includes("getAlertSnoozePresets("), "AlertSnoozeMenu must use shared getAlertSnoozePresets helper");
  assert.ok(menuSrc.includes(">\n                  Custom\n"), "AlertSnoozeMenu must render Custom option");

  const modalSrc = readRel("components/alerts/SnoozeAlertModal.jsx");
  assert.ok(modalSrc.includes("getAlertSnoozePresets("), "SnoozeAlertModal must use shared getAlertSnoozePresets helper");
});

test("Cat95.9: ClientSelectionView priority badges condense to compact colour-coded counts on mobile (<= 640px)", () => {
  const clientViewSrc = readRel("components/ClientSelectionView.jsx");
  assert.ok(clientViewSrc.includes("pma-client-alert-header"), "ClientSelectionView must apply pma-client-alert-header");
  assert.ok(clientViewSrc.includes("pma-client-tier-pill"), "ClientSelectionView must apply pma-client-tier-pill");
  assert.ok(clientViewSrc.includes("pma-client-tier-label"), "ClientSelectionView must wrap tier text in pma-client-tier-label");
  assert.ok(clientViewSrc.includes("pma-client-filter-pills"), "ClientSelectionView must apply pma-client-filter-pills");
  assert.ok(clientViewSrc.includes("pma-client-filter-pill"), "ClientSelectionView must apply pma-client-filter-pill");
  assert.match(clientViewSrc, /className="triage-client-card[\s\S]*?display:\s*"block"/);
  assert.match(clientViewSrc, /className="pma-alert-card-title pma-client-alert-header"[^>]*width:\s*"100%"/);

  const navShellSrc = readRel("components/NavShell.jsx");
  assert.ok(
    navShellSrc.includes("<style dangerouslySetInnerHTML={{ __html: GLOBAL_STYLES }} />"),
    "NavShell must emit GLOBAL_STYLES via dangerouslySetInnerHTML for SSR"
  );

  for (const [label, src] of [
    ["components/NavShell.jsx", navShellSrc],
    ["utils/styles.js", readRel("utils/styles.js")],
  ]) {
    assert.match(src, /@media\s*\(\s*max-width:\s*640px\s*\)/, `${label} must define @media (max-width: 640px)`);
    assert.match(src, /\.pma-client-tier-label[\s\S]*?display:\s*none\s*!important/, `${label} must hide .pma-client-tier-label on <= 640px`);
    assert.match(src, /\.pma-client-alert-header[\s\S]*?flex-wrap:\s*nowrap\s*!important/, `${label} must keep .pma-client-alert-header single-row on <= 640px`);
    assert.match(src, /\.pma-client-tier-pill[\s\S]*?min-width:\s*20px\s*!important/, `${label} must style .pma-client-tier-pill on <= 640px`);
    assert.match(src, /\.pma-client-filter-pill[\s\S]*?font-size:\s*11px\s*!important/, `${label} must style .pma-client-filter-pill on <= 640px`);
  }
});

test("Cat95.10: formatSeenTimestamp formats alert first/last seen timestamps in Pulse d-Mmm-yy format and UI views wire seen timestamps through it", () => {
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const expectedLocalFromDate = (d) =>
    `${d.getDate()}-${MONTHS[d.getMonth()]}-${String(d.getFullYear()).slice(-2)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

  assert.equal(formatSeenTimestamp(""), "");
  assert.equal(formatSeenTimestamp(null), "");
  assert.equal(formatSeenTimestamp(undefined), "");

  assert.equal(formatSeenTimestamp("2026-04-05T09:05:12"), "5-Apr-26 09:05");
  assert.equal(formatSeenTimestamp("2026-12-16T14:30:00"), "16-Dec-26 14:30");

  const utcIso = "2026-04-05T09:05:12.345Z";
  assert.equal(formatSeenTimestamp(utcIso), expectedLocalFromDate(new Date(utcIso)));

  assert.equal(formatSeenTimestamp("2026-04-05 09:05:12"), "5-Apr-26 09:05");
  assert.equal(formatSeenTimestamp("2026-04-05 09:05"), "5-Apr-26 09:05");
  assert.equal(
    formatSeenTimestamp("2026-04-05 09:05:12+00"),
    formatSeenTimestamp("2026-04-05T09:05:12+00:00")
  );

  assert.equal(formatSeenTimestamp("05/04/2026 09:05:12"), "5-Apr-26 09:05");
  assert.equal(formatSeenTimestamp("05-Apr-26 09:05"), "5-Apr-26 09:05");

  assert.equal(formatSeenTimestamp("2026-04-05"), "5-Apr-26");
  assert.equal(formatSeenTimestamp("05/04/2026"), "5-Apr-26");
  assert.equal(formatSeenTimestamp("05-Apr-2026"), "5-Apr-26");

  assert.equal(formatSeenTimestamp(new Date(2026, 3, 5, 9, 5)), "5-Apr-26 09:05");

  assert.equal(formatSeenTimestamp("2026-02-31 09:05"), "2026-02-31 09:05");
  assert.equal(formatSeenTimestamp("recently"), "recently");

  const alertSelectionSrc = readRel("components/AlertSelectionView.jsx");
  assert.ok(alertSelectionSrc.includes("formatSeenTimestamp(alert.firstSeen)"));
  assert.ok(alertSelectionSrc.includes("formatSeenTimestamp(alert.lastSeen)"));
  assert.ok(alertSelectionSrc.includes("formatSeenTimestamp(md.timestamp)"));

  const nonAdminSrc = readRel("components/NonAdminAlertListView.jsx");
  assert.ok(nonAdminSrc.includes("formatSeenTimestamp(alert.firstSeen)"));
  assert.ok(nonAdminSrc.includes("formatSeenTimestamp(alert.lastSeen)"));
  assert.ok(nonAdminSrc.includes("formatSeenTimestamp(md.timestamp)"));

  const triageAnalysisSrc = readRel("components/TriageAnalysisView.jsx");
  assert.ok(triageAnalysisSrc.includes("formatSeenTimestamp(alert.firstSeen)"));
  assert.ok(triageAnalysisSrc.includes("formatSeenTimestamp(alert.lastSeen)"));

  const ignoredSrc = readRel("components/IgnoredAlertsView.jsx");
  assert.ok(ignoredSrc.includes("formatSeenTimestamp(a.lastSeen)"));
});

test("Cat95.11: PMA Alerts filter search bar and priority pills hide and reset on mobile portrait (<= 768px and portrait)", () => {
  for (const [label, relPath] of [
    ["ClientSelectionView", "components/ClientSelectionView.jsx"],
    ["AlertSelectionView", "components/AlertSelectionView.jsx"],
  ]) {
    const src = readRel(relPath);
    assert.ok(
      src.includes('className="pma-alerts-filter-bar"'),
      `${label} must apply className="pma-alerts-filter-bar" to its filter bar`
    );
    assert.ok(
      src.includes('window.matchMedia("(max-width: 768px) and (orientation: portrait)")'),
      `${label} must reset filter state on (max-width: 768px) and (orientation: portrait)`
    );
  }

  for (const [label, relPath] of [
    ["components/NavShell.jsx", "components/NavShell.jsx"],
    ["utils/styles.js", "utils/styles.js"],
  ]) {
    const src = readRel(relPath);
    assert.match(
      src,
      /@media\s*\(\s*max-width:\s*768px\s*\)\s*and\s*\(\s*orientation:\s*portrait\s*\)\s*\{[\s\S]*?\.pma-alerts-filter-bar\s*\{[\s\S]*?display:\s*none\s*!important\s*;/,
      `${label} must hide .pma-alerts-filter-bar on @media (max-width: 768px) and (orientation: portrait)`
    );
  }
});

test("Cat95.12: preserveLastSeen helper, sweep timestamp preservation, handleResolveTask actioned metadata, and dry-run backfill script", async () => {
  const { resolveAlertMemoryLastSeen_ } = await import("../../services/alertMemory.js");

  const nowIso = "2026-12-17T19:00:00.000Z";
  const oldIso = "2026-11-09T10:13:17.363Z";

  assert.equal(
    resolveAlertMemoryLastSeen_({ preserveLastSeen: false, preservedHandled: false, existingLastSeen: oldIso, now: nowIso }),
    nowIso
  );
  assert.equal(
    resolveAlertMemoryLastSeen_({ preserveLastSeen: true, preservedHandled: false, existingLastSeen: oldIso, now: nowIso }),
    oldIso
  );
  assert.equal(
    resolveAlertMemoryLastSeen_({ preserveLastSeen: false, preservedHandled: true, existingLastSeen: oldIso, now: nowIso }),
    oldIso
  );
  assert.equal(
    resolveAlertMemoryLastSeen_({ preserveLastSeen: true, preservedHandled: false, existingLastSeen: "", now: nowIso }),
    nowIso
  );

  const memSrc = readRel("services/alertMemory.js");
  assert.match(memSrc, /export async function updateAlertMemoryRow[\s\S]*?preserveLastSeen/);
  assert.match(memSrc, /export async function updateAlertMemoryRowsBatch[\s\S]*?preserveLastSeen/);
  assert.ok(memSrc.includes("preservedHandled"), "alertMemory must track preservedHandled");
  assert.ok(memSrc.includes("resolveAlertMemoryLastSeen_("), "alertMemory must use resolveAlertMemoryLastSeen_");

  const sweepSrc = readRel("services/triageSweepService.js");
  assert.match(
    sweepSrc,
    /exRow\.status === "task_resolved"[\s\S]*?if \(alert\._fingerprint && exRow\.fingerprintHash !== alert\._fingerprint\)[\s\S]*?mergedSnap\.resolvedAt = exRow\.lastSeen[\s\S]*?preserveLastSeen:\s*true/
  );
  assert.match(
    sweepSrc,
    /if \(exRow\.fingerprintHash !== alert\._fingerprint\)[\s\S]*?existingSnap\.actionedAt[\s\S]*?existingSnap\.resolvedAt[\s\S]*?existingSnap\.actionedByEmail[\s\S]*?existingSnap\.actionedByName[\s\S]*?existingSnap\.actionKind[\s\S]*?existingSnap\.actionTaken[\s\S]*?exRow\.status === "accepted" && !mergedSnap\.actionedAt && !mergedSnap\.resolvedAt && exRow\.lastSeen[\s\S]*?preserveLastSeen:\s*true/
  );
  assert.match(
    sweepSrc,
    /stale\.status === "accepted"\s*\?\s*\{\s*preserveLastSeen:\s*true\s*\}\s*:\s*\{\}/
  );

  const ctrlSrc = readRel("services/tasksController.js");
  assert.match(
    ctrlSrc,
    /export async function handleResolveTask[\s\S]*?resolveLiveSessionUser[\s\S]*?mergeActionedSnapshotJson_[\s\S]*?actionKind:\s*"actioned"[\s\S]*?userEmail:\s*sessionUser\.email \|\| ""/
  );

  const backfillPath = path.join(REPO_ROOT, "scripts/backfill-actioned-alert-timestamps.mjs");
  assert.equal(fs.existsSync(backfillPath), true, "Backfill script must exist");
  const backfillSrc = fs.readFileSync(backfillPath, "utf8");
  assert.ok(backfillSrc.includes('process.argv.includes("--apply")'), "Backfill script must default to dry-run with --apply opt-in");
  assert.equal(/\.select\(\s*["']\*["']\s*\)/.test(backfillSrc), false, "Backfill script must never use .select('*')");
});

test("Cat95.13: Ignored alerts sort newest-first across mixed timestamp formats and always render ignored date/time", async () => {
  const { parseIgnoredTimestampMs_ } = await import("../../services/alertState.js");

  const tsNewest = parseIgnoredTimestampMs_("2026-12-17T15:49:27.721Z");
  const tsEarlierToday = parseIgnoredTimestampMs_("2026-12-17T11:23:05.507Z");
  const tsAug = parseIgnoredTimestampMs_("2026-08-23");
  const tsApr = parseIgnoredTimestampMs_("10-Apr-2026");
  const tsMar = parseIgnoredTimestampMs_("25-Mar-2026");
  const tsEmpty = parseIgnoredTimestampMs_("");

  assert.ok(tsNewest > tsEarlierToday, "Later ISO timestamp must sort before earlier ISO timestamp");
  assert.ok(tsEarlierToday > tsAug, "ISO timestamp must sort before older YYYY-MM-DD date");
  assert.ok(tsAug > tsApr, "August date must sort before April d-Mmm-yyyy date");
  assert.ok(tsApr > tsMar, "April date must sort before March d-Mmm-yyyy date");
  assert.equal(tsEmpty, 0);

  const stateSrc = readRel("services/alertState.js");
  assert.match(
    stateSrc,
    /export async function handleBulkIgnoreAlerts[\s\S]*?resolveLiveSessionUser[\s\S]*?ignoredAt:\s*ignoredAtIso[\s\S]*?ignoredByEmail[\s\S]*?ignoredByName[\s\S]*?userEmail:\s*sessionUser\?\.email \|\| ""/
  );
  assert.match(
    stateSrc,
    /export async function handleGetIgnoredAlerts[\s\S]*?ignoredAt[\s\S]*?ignoredBy[\s\S]*?ignoredAlerts\.sort\([\s\S]*?parseIgnoredTimestampMs_/
  );

  const actionsSrc = readRel("services/triageActionsService.js");
  assert.match(
    actionsSrc,
    /option\.matchType === "ignore"[\s\S]*?ignoredAt:\s*ignoredAtIso[\s\S]*?ignoredByEmail[\s\S]*?ignoredByName/
  );

  const sweepSrc = readRel("services/triageSweepService.js");
  assert.match(
    sweepSrc,
    /existingSnap\.ignoredAt[\s\S]*?existingSnap\.ignoredByEmail[\s\S]*?existingSnap\.ignoredByName[\s\S]*?existingSnap\.reviewAfterDate[\s\S]*?exRow\.status === "ignored" && !mergedSnap\.ignoredAt && exRow\.lastSeen[\s\S]*?mergedSnap\.ignoredAt = exRow\.lastSeen/
  );

  const memSrc = readRel("services/alertMemory.js");
  assert.match(
    memSrc,
    /status:\s*oldStatus \|\| "superseded"[\s\S]*?last_seen:\s*lastSeenVal/
  );

  const ignoredViewSrc = readRel("components/IgnoredAlertsView.jsx");
  assert.ok(ignoredViewSrc.includes("formatSeenTimestamp(a.ignoredAt)"), "IgnoredAlertsView must prefer a.ignoredAt");
  assert.ok(ignoredViewSrc.includes("formatSeenTimestamp(a.lastSeen)"), "IgnoredAlertsView must fall back to a.lastSeen");
  assert.ok(ignoredViewSrc.includes("Ignored {ignoredTimestampLabel}"), "IgnoredAlertsView must render ignored timestamp unconditionally");
  assert.doesNotMatch(
    ignoredViewSrc,
    /a\.status === "superseded"\s*\?\s*["']⚠ Data changed since ignored["']/,
    "IgnoredAlertsView must not replace the ignored timestamp with the superseded notice"
  );
});

test("Cat95.14: AlertSnoozeMenu Last used custom snooze history keeps last 2 future timestamps per user and prunes expired entries", () => {
  const createMockStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: (k) => { map.delete(k); },
      _map: map,
    };
  };

  const storage = createMockStorage();
  const baseNow = new Date(2026, 11, 22, 9, 0, 0); // 22 Dec 2026 09:00 local
  const alice = "alice@example.com";
  const bob = "bob@example.com";
  const aliceKey = getRecentCustomSnoozesStorageKey(alice);

  assert.equal(MAX_RECENT_CUSTOM_SNOOZES, 2);

  // Records two custom future date/times (newest first)
  const dt1 = new Date(2026, 11, 24, 14, 30, 0).toISOString();
  const dt2 = new Date(2026, 11, 27, 9, 15, 0).toISOString();
  const dt3 = new Date(2027, 0, 4, 9, 0, 0).toISOString();

  recordRecentCustomSnooze(dt1, { userEmail: alice, now: baseNow, storage });
  const afterTwo = recordRecentCustomSnooze(dt2, { userEmail: alice, now: baseNow, storage });
  assert.equal(afterTwo.length, 2);
  assert.equal(afterTwo[0].iso, new Date(Math.floor(Date.parse(dt2) / 60000) * 60000).toISOString());
  assert.equal(afterTwo[1].iso, new Date(Math.floor(Date.parse(dt1) / 60000) * 60000).toISOString());

  // Re-selecting the 2nd entry deduplicates and promotes it to 1st
  const promoted = recordRecentCustomSnooze(dt1, { userEmail: alice, now: baseNow, storage });
  assert.equal(promoted.length, 2);
  assert.equal(promoted[0].iso, new Date(Math.floor(Date.parse(dt1) / 60000) * 60000).toISOString());
  assert.equal(promoted[1].iso, new Date(Math.floor(Date.parse(dt2) / 60000) * 60000).toISOString());

  // Adding a 3rd evicts the oldest
  const afterThree = recordRecentCustomSnooze(dt3, { userEmail: alice, now: baseNow, storage });
  assert.equal(afterThree.length, 2);
  assert.equal(afterThree[0].iso, new Date(Math.floor(Date.parse(dt3) / 60000) * 60000).toISOString());
  assert.equal(afterThree[1].iso, new Date(Math.floor(Date.parse(dt1) / 60000) * 60000).toISOString());

  // Per-user isolation
  assert.deepEqual(getRecentCustomSnoozes({ userEmail: bob, now: baseNow, storage }), []);
  recordRecentCustomSnooze(dt2, { userEmail: bob, now: baseNow, storage });
  assert.equal(getRecentCustomSnoozes({ userEmail: bob, now: baseNow, storage }).length, 1);
  assert.equal(getRecentCustomSnoozes({ userEmail: alice, now: baseNow, storage }).length, 2);

  // Built-in preset at 07:00 is skipped by default, custom time on preset date is kept, non-preset 07:00 is kept
  const tomorrowPresetIso = getAlertSnoozePresets(baseNow).find((p) => p.key === "tomorrow").iso;
  const charlie = "charlie@example.com";
  recordRecentCustomSnooze(new Date(tomorrowPresetIso).toISOString(), { userEmail: charlie, now: baseNow, storage });
  assert.deepEqual(getRecentCustomSnoozes({ userEmail: charlie, now: baseNow, storage }), []);

  const tomorrowCustomTime = new Date(2026, 11, 23, 14, 30, 0).toISOString();
  const nonPresetSevenAm = new Date(2026, 11, 26, 7, 0, 0).toISOString();
  recordRecentCustomSnooze(tomorrowCustomTime, { userEmail: charlie, now: baseNow, storage });
  recordRecentCustomSnooze(nonPresetSevenAm, { userEmail: charlie, now: baseNow, storage });
  assert.equal(getRecentCustomSnoozes({ userEmail: charlie, now: baseNow, storage }).length, 2);

  // skipBuiltInPresets: false promotes even if matching a built-in preset
  const forcePreset = recordRecentCustomSnooze(new Date(tomorrowPresetIso).toISOString(), {
    userEmail: charlie,
    now: baseNow,
    storage,
    skipBuiltInPresets: false,
  });
  assert.equal(
    forcePreset[0].iso,
    new Date(Math.floor(new Date(tomorrowPresetIso).getTime() / 60000) * 60000).toISOString()
  );

  // Expired entries are dropped immediately and pruned from storage
  const afterDt1Passed = new Date(2026, 11, 24, 14, 31, 0);
  const prunedOne = getRecentCustomSnoozes({ userEmail: alice, now: afterDt1Passed, storage });
  assert.equal(prunedOne.length, 1);
  assert.equal(prunedOne[0].iso, new Date(Math.floor(Date.parse(dt3) / 60000) * 60000).toISOString());
  assert.equal(JSON.parse(storage.getItem(aliceKey)).length, 1);

  const afterAllPassed = new Date(2027, 0, 4, 9, 1, 0);
  assert.deepEqual(getRecentCustomSnoozes({ userEmail: alice, now: afterAllPassed, storage }), []);
  assert.equal(storage.getItem(aliceKey), null);

  // Label formatting: same year omits year, next year includes year, midnight uses 00:00 (not 24:00)
  assert.equal(formatRecentCustomSnoozeLabel(new Date(2026, 11, 27, 14, 30, 0).toISOString(), baseNow), "27 Dec, 14:30");
  assert.equal(formatRecentCustomSnoozeLabel(new Date(2027, 0, 4, 9, 0, 0).toISOString(), baseNow), "4 Jan 2027, 09:00");
  assert.equal(formatRecentCustomSnoozeLabel(new Date(2026, 11, 27, 0, 0, 0).toISOString(), baseNow), "27 Dec, 00:00");

  // Corrupt / non-array JSON handled safely
  storage.setItem(getRecentCustomSnoozesStorageKey("corrupt@example.com"), "{bad json");
  assert.deepEqual(getRecentCustomSnoozes({ userEmail: "corrupt@example.com", now: baseNow, storage }), []);
  assert.equal(storage.getItem(getRecentCustomSnoozesStorageKey("corrupt@example.com")), null);

  storage.setItem(getRecentCustomSnoozesStorageKey("obj@example.com"), JSON.stringify({ not: "an array" }));
  assert.deepEqual(getRecentCustomSnoozes({ userEmail: "obj@example.com", now: baseNow, storage }), []);
  assert.equal(storage.getItem(getRecentCustomSnoozesStorageKey("obj@example.com")), null);

  // Static contract checks across menu & modals
  const menuSrc = readRel("components/alerts/AlertSnoozeMenu.jsx");
  assert.ok(menuSrc.includes("getRecentCustomSnoozes("), "AlertSnoozeMenu must read recent custom snoozes");
  assert.ok(menuSrc.includes("recordRecentCustomSnooze("), "AlertSnoozeMenu must promote re-selected recent custom snoozes");
  assert.ok(menuSrc.includes("useOptionalAppGlobals("), "AlertSnoozeMenu must read session user via useOptionalAppGlobals");
  assert.ok(menuSrc.includes("That snooze time has already passed."), "AlertSnoozeMenu must guard expired entries clicked while open");

  const presetsIdx = menuSrc.indexOf("presets.map(");
  const lastUsedIdx = menuSrc.indexOf("Last used");
  const customIdx = menuSrc.indexOf(">\n                  Custom\n");
  assert.ok(presetsIdx > 0 && lastUsedIdx > presetsIdx && customIdx > lastUsedIdx, "Last used section must sit between presets and Custom");
  assert.equal(/\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|workbook|importrange)\b/i.test(menuSrc), false);
  assert.equal(/[\u{1F300}-\u{1FAFF}\u26A0\u2705\u274C]/u.test(menuSrc), false);

  const modalSrc = readRel("components/alerts/SnoozeAlertModal.jsx");
  assert.ok(modalSrc.includes("recordRecentCustomSnooze("), "SnoozeAlertModal must record custom snoozes");

  const selectionSrc = readRel("components/AlertSelectionView.jsx");
  assert.equal(
    (selectionSrc.match(/recordRecentCustomSnooze\(/g) || []).length,
    3,
    "AlertSelectionView must record custom snoozes in all 3 bulk create handlers"
  );

  const snoozedTabSrc = readRel("components/alerts/SnoozedAlertsTabView.jsx");
  assert.ok(snoozedTabSrc.includes("recordRecentCustomSnooze("), "SnoozedAlertsTabView must record bulk custom snooze date updates");
});

test("Cat95.15: PMA Alerts places Reload and Refresh in the title bar and removes the View ignored alerts footer and Debug controls", () => {
  const clientViewSrc = readRel("components/ClientSelectionView.jsx");
  assert.match(
    clientViewSrc,
    /const headerBarStyle = \{[\s\S]*?display:\s*"flex"[\s\S]*?justifyContent:\s*"space-between"/,
    "ClientSelectionView must define headerBarStyle as a space-between flex bar"
  );
  assert.equal(
    (clientViewSrc.match(/<div style=\{headerBarStyle\}>/g) || []).length,
    3,
    "ClientSelectionView must render headerBarStyle across all 3 non-skeleton states"
  );
  assert.equal(
    (clientViewSrc.match(/\{headerActions\}/g) || []).length,
    3,
    "ClientSelectionView must render headerActions in all 3 non-skeleton state headers"
  );
  assert.ok(clientViewSrc.includes("reloadFromCache(false)"), "ClientSelectionView headerActions must wire Reload to reloadFromCache(false)");
  assert.match(clientViewSrc, /isAdmin && \(\s*<button[\s\S]*?refreshTriage\(true\)/, "ClientSelectionView headerActions must gate Refresh behind isAdmin");
  for (const forbidden of [
    "View ignored alerts",
    "showDebugPanel",
    "debugPanel",
    "cleanup_alert_memory",
    "rehash_alert_memory",
    "🔍 Debug",
    "⚡ Reload",
  ]) {
    assert.equal(clientViewSrc.includes(forbidden), false, `ClientSelectionView must not contain "${forbidden}"`);
  }

  const triageSrc = readRel("pages/triage.jsx");
  assert.equal(triageSrc.includes("showDebugPanel"), false, "pages/triage.jsx must not destructure showDebugPanel");
  assert.equal(triageSrc.includes("runDebug"), false, "pages/triage.jsx must not destructure runDebug");
  assert.equal(
    triageSrc.includes("loadIgnoredAlerts={loadIgnoredAlerts}"),
    false,
    "pages/triage.jsx must not pass unused loadIgnoredAlerts prop to ClientSelectionView"
  );

  const globalsSrc = readRel("hooks/useAppGlobals.js");
  assert.equal(globalsSrc.includes("showDebugPanel"), false, "hooks/useAppGlobals.js must not retain showDebugPanel");
  assert.equal(globalsSrc.includes("runDebug"), false, "hooks/useAppGlobals.js must not retain runDebug");

  const skelSrc = readRel("components/Skeleton.jsx");
  const alertsSkelStart = skelSrc.indexOf("export function PmaAlertsSkeleton()");
  const alertsSkelEnd = skelSrc.indexOf("export function ", alertsSkelStart + 1);
  const alertsSkelSrc = skelSrc.slice(alertsSkelStart, alertsSkelEnd === -1 ? skelSrc.length : alertsSkelEnd);
  assert.equal(alertsSkelSrc.includes("Card footer bar"), false, "PmaAlertsSkeleton must not render a footer bar");
  assert.ok(alertsSkelSrc.includes('justifyContent: "space-between"'), "PmaAlertsSkeleton header must align action skeletons to the right");
});
