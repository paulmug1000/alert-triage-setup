import {
  getDiscrepancyAlertIdentityKey,
  getProactiveAlertIdentityKey,
} from "./alertIdentityKeys.js";
import { formatSnoozePresetShortDate } from "./helpers.js";

export const ALERT_EXIT_HIGHLIGHT_MS = 180;
export const ALERT_EXIT_COLLAPSE_MS = 300;
export const ALERT_EXIT_TOTAL_MS = 490;
export const TRIAGE_DETAIL_EXIT_HIGHLIGHT_MS = 150;
export const TRIAGE_DETAIL_EXIT_TOTAL_MS = 380;
export const ALERT_UPDATED_PULSE_MS = 1100;

export const ALERT_EXIT_THEMES = Object.freeze({
  acknowledged: Object.freeze({
    defaultLabel: "Acknowledged",
    bg: "#f0fdf4",
    border: "#22c55e",
    ring: "rgba(34, 197, 94, 0.18)",
    badgeBg: "#dcfce7",
    badgeBorder: "#86efac",
    badgeText: "#166534",
    icon: "check",
  }),
  snoozed: Object.freeze({
    defaultLabel: "Snoozed",
    bg: "#fffbeb",
    border: "#f59e0b",
    ring: "rgba(245, 158, 11, 0.22)",
    badgeBg: "#fef3c7",
    badgeBorder: "#fcd34d",
    badgeText: "#92400e",
    icon: "clock",
  }),
  actioned: Object.freeze({
    defaultLabel: "Actioned",
    bg: "#ecfdf5",
    border: "#10b981",
    ring: "rgba(16, 185, 129, 0.2)",
    badgeBg: "#d1fae5",
    badgeBorder: "#6ee7b7",
    badgeText: "#065f46",
    icon: "check",
  }),
  ignored: Object.freeze({
    defaultLabel: "Ignored",
    bg: "#fef2f2",
    border: "#ef4444",
    ring: "rgba(239, 68, 68, 0.18)",
    badgeBg: "#fee2e2",
    badgeBorder: "#fca5a5",
    badgeText: "#991b1b",
    icon: "ban",
  }),
  skipped: Object.freeze({
    defaultLabel: "Skipped",
    bg: "#f8fafc",
    border: "#64748b",
    ring: "rgba(100, 116, 139, 0.18)",
    badgeBg: "#e2e8f0",
    badgeBorder: "#94a3b8",
    badgeText: "#334155",
    icon: "skip",
  }),
  unsnoozed: Object.freeze({
    defaultLabel: "Returned to alerts",
    bg: "#eff6ff",
    border: "#3b82f6",
    ring: "rgba(59, 130, 246, 0.2)",
    badgeBg: "#dbeafe",
    badgeBorder: "#93c5fd",
    badgeText: "#1e40af",
    icon: "undo",
  }),
  restored: Object.freeze({
    defaultLabel: "Restored to alerts",
    bg: "#eff6ff",
    border: "#3b82f6",
    ring: "rgba(59, 130, 246, 0.2)",
    badgeBg: "#dbeafe",
    badgeBorder: "#93c5fd",
    badgeText: "#1e40af",
    icon: "undo",
  }),
});

const addKey = (set, val) => {
  if (val === null || val === undefined) return;
  const s = String(val).trim();
  if (s) set.add(s);
};

/**
 * Collects every possible identity key for one or more alert targets so exit
 * animations match consistently regardless of whether the card is keyed by
 * relational UUID, subjectKey, alertKey, fingerprintHash, or legacy coordinates.
 */
export function collectAlertExitKeys(target, extra = {}) {
  const keys = new Set();
  const list = Array.isArray(target) ? target : [target];

  for (const item of list) {
    if (!item) continue;
    if (typeof item === "string" || typeof item === "number") {
      addKey(keys, item);
      continue;
    }
    if (typeof item === "object") {
      addKey(keys, getProactiveAlertIdentityKey(item));
      addKey(keys, getDiscrepancyAlertIdentityKey(item));
      addKey(keys, item.id);
      addKey(keys, item.alertKey);
      addKey(keys, item.proactiveAlertKey);
      addKey(keys, item.legacyAlertKey);
      addKey(keys, item.metadata?.legacyAlertKey);
      addKey(keys, item.fingerprintHash);
      addKey(keys, item.subjectKey);
      addKey(keys, item.subject_key);

      const typeTag = String(item.alertType || item.flagType || item.type || "").trim();
      const subjectKey = String(item.subjectKey || item.subject_key || "").trim();
      if (typeTag && subjectKey) {
        addKey(keys, `${typeTag}|${subjectKey}`);
      }
      if (item.rowIndex !== null && item.rowIndex !== undefined) {
        addKey(keys, `row-${item.rowIndex}`);
      }
      if (item.flagType) {
        addKey(keys, `${item.flagType}-${item.flagDetail || ""}`);
      }
      if (item.sheetName && item.rowNumber !== null && item.rowNumber !== undefined) {
        addKey(keys, `${item.sheetName}-${item.rowNumber}`);
      }
    }
  }

  if (extra && typeof extra === "object") {
    const e = /** @type {any} */ (extra);
    addKey(keys, e.alertKey);
    addKey(keys, e.fallbackKey);
    if (e.rowIndex !== null && e.rowIndex !== undefined) {
      addKey(keys, `row-${e.rowIndex}`);
    }
  }

  return Array.from(keys);
}

const normalizeExitEntry = (rawEntry) => {
  if (!rawEntry) return null;
  if (typeof rawEntry === "string") {
    const theme = ALERT_EXIT_THEMES[rawEntry] || ALERT_EXIT_THEMES.actioned;
    return {
      kind: rawEntry,
      phase: "highlight",
      label: theme.defaultLabel,
      theme,
    };
  }
  const kind = rawEntry.kind && ALERT_EXIT_THEMES[rawEntry.kind] ? rawEntry.kind : "actioned";
  const theme = ALERT_EXIT_THEMES[kind];
  return {
    kind,
    phase: rawEntry.phase === "collapsing" ? "collapsing" : "highlight",
    label: rawEntry.label || theme.defaultLabel,
    theme,
  };
};

/**
 * Resolves the active exit state for a given alert card from a Map, plain
 * object, or legacy Set of exiting keys.
 */
export function getAlertExitState(exitingCollection, target, fallbackKey = null) {
  if (!exitingCollection) return null;
  const candidateKeys = collectAlertExitKeys(target, fallbackKey ? { fallbackKey } : {});
  if (candidateKeys.length === 0) return null;

  if (exitingCollection instanceof Map) {
    if (exitingCollection.size === 0) return null;
    for (const k of candidateKeys) {
      if (exitingCollection.has(k)) {
        return normalizeExitEntry(exitingCollection.get(k));
      }
    }
    return null;
  }

  if (exitingCollection instanceof Set) {
    if (exitingCollection.size === 0) return null;
    for (const k of candidateKeys) {
      if (exitingCollection.has(k)) {
        return {
          kind: "acknowledged",
          phase: "collapsing",
          label: ALERT_EXIT_THEMES.acknowledged.defaultLabel,
          theme: ALERT_EXIT_THEMES.acknowledged,
        };
      }
    }
    return null;
  }

  if (typeof exitingCollection === "object") {
    for (const k of candidateKeys) {
      if (Object.prototype.hasOwnProperty.call(exitingCollection, k) && exitingCollection[k]) {
        return normalizeExitEntry(exitingCollection[k]);
      }
    }
  }

  return null;
}

/**
 * Builds consistent sentence-case badge and toast copy for snooze actions.
 */
export function formatSnoozeFeedback({ snoozedUntil = null, presetLabel = "", count = 1 } = {}) {
  const safeCount = Number.isFinite(Number(count)) && Number(count) > 0 ? Math.floor(Number(count)) : 1;
  let shortDate = "";
  if (snoozedUntil) {
    const formatted = formatSnoozePresetShortDate(snoozedUntil);
    if (formatted) {
      shortDate = formatted;
    } else {
      const parsed = new Date(snoozedUntil);
      if (!Number.isNaN(parsed.getTime())) {
        shortDate = parsed.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
      }
    }
  }

  const cleanPreset = String(presetLabel || "").trim();
  const badgeLabel = cleanPreset
    ? `Snoozed · ${cleanPreset}`
    : shortDate
      ? `Snoozed until ${shortDate}`
      : "Snoozed";

  const toastMessage = safeCount === 1
    ? (shortDate ? `Alert snoozed until ${shortDate}` : "Alert snoozed")
    : (shortDate ? `${safeCount} alerts snoozed until ${shortDate}` : `${safeCount} alerts snoozed`);

  return { badgeLabel, toastMessage, shortDate };
}
