import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  formatAlertNoteDate,
  normalizeAlertNotesFromSnapshot,
  getReadableAlertTypeLabel,
} from "../../utils/helpers.js";
import { getPmaPageTitle } from "../../utils/pmaPageTitle.js";

const REPO_ROOT = process.cwd();

function readRel(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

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
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "overdue" }), "PMA - Overdue invoices");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "stale" }), "PMA - Stale pipeline");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "ignored", isAdmin: true }), "PMA - Ignored alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", alertsTab: "ignored", isAdmin: false }), "PMA - Alerts");
});

test("Cat95.4: TasksView & CreateTaskModal retired; NavShell & HomeView consolidated into Alerts", () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "components/TasksView.jsx")), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "components/CreateTaskModal.jsx")), false);

  const navShell = readRel("components/NavShell.jsx");
  assert.doesNotMatch(navShell, /key:\s*"tasks"/);
  assert.doesNotMatch(navShell, /getNavHref\("tasks"\)/);

  const homeView = readRel("components/HomeView.jsx");
  assert.doesNotMatch(homeView, /Active tasks/);
  assert.doesNotMatch(homeView, /Go to tasks/);
  assert.match(homeView, /snoozedAlertCount/);
  assert.match(homeView, /onGoToSnoozedAlerts/);

  const tabBar = readRel("components/alerts/AlertsTopTabBar.jsx");
  for (const key of ["alerts", "snoozed", "actioned", "overdue", "stale", "ignored"]) {
    assert.ok(tabBar.includes(`key: "${key}"`), `AlertsTopTabBar must include "${key}" tab`);
  }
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
