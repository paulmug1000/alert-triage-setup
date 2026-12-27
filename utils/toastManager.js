/**
 * Centralized global toast notification store for Pulse and PMA.
 *
 * Pure ESM with zero JSX/DOM hard dependencies so it works identically in
 * Next.js client components and Node reliability tests.
 */

export const TOAST_TYPES = Object.freeze({
  SUCCESS: "success",
  ERROR: "error",
  WARNING: "warning",
  INFO: "info",
  LOADING: "loading",
});

export const DEFAULT_TOAST_DURATIONS = Object.freeze({
  success: 4000,
  info: 4500,
  warning: 6000,
  error: 0,
  loading: 0,
});

export const MAX_VISIBLE_TOASTS = 3;
export const MAX_TOTAL_TOASTS = 5;

const VALID_TYPES = new Set(Object.values(TOAST_TYPES));
const LEADING_GLYPH_RE = /^(?:[\u2713\u2714\u2705\u26A0\u274C\u2716\u2715\u2139\u2757]\uFE0F?\s*)+/;

let toasts = [];
let nextId = 1;
let isStackPaused = false;
const timers = new Map();
const listeners = new Set();
const bottomOffsets = new Map();

/** @type {Readonly<{ toasts: ReadonlyArray<any>, bottomOffsetPx: number }>} */
const SERVER_SNAPSHOT = Object.freeze({
  toasts: Object.freeze([]),
  bottomOffsetPx: 0,
});

let snapshot = SERVER_SNAPSHOT;

export function getToastBottomOffset() {
  if (bottomOffsets.size === 0) return 0;
  let max = 0;
  for (const val of bottomOffsets.values()) {
    if (val > max) max = val;
  }
  return max;
}

function buildSnapshot() {
  if (toasts.length === 0 && bottomOffsets.size === 0) {
    return SERVER_SNAPSHOT;
  }
  return Object.freeze({
    toasts: Object.freeze(toasts.map((t) => ({ ...t }))),
    bottomOffsetPx: getToastBottomOffset(),
  });
}

function emit() {
  snapshot = buildSnapshot();
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Never allow one subscriber failure to break other subscribers.
    }
  }
}

export function normalizeToastMessage(raw) {
  if (raw === null || raw === undefined) return "";
  const str = String(raw).trim();
  if (!str) return "";
  return str.replace(LEADING_GLYPH_RE, "").trim();
}

export function resolveToastDuration(type, message, options = {}) {
  if (type === TOAST_TYPES.LOADING) return 0;
  if (type === TOAST_TYPES.ERROR) {
    if (typeof options.duration === "number" && Number.isFinite(options.duration) && options.duration >= 0) {
      return options.duration;
    }
    return 0;
  }

  let duration;
  if (typeof options.duration === "number" && Number.isFinite(options.duration) && options.duration >= 0) {
    duration = options.duration;
  } else {
    duration = DEFAULT_TOAST_DURATIONS[type] ?? 4000;
    const len = typeof message === "string" ? message.length : 0;
    if (type === TOAST_TYPES.SUCCESS || type === TOAST_TYPES.INFO) {
      if (len > 80) duration += 1500;
      if (len > 140) duration += 1500;
      if (duration > 8000) duration = 8000;
    } else if (type === TOAST_TYPES.WARNING && len > 100) {
      duration = 7500;
    }
  }

  if (duration > 0 && options.action) {
    duration = Math.max(duration, 7500);
  }

  return duration;
}

function normalizeAction(rawAction) {
  if (!rawAction || typeof rawAction.onClick !== "function" || !rawAction.label) {
    return null;
  }
  return {
    label: String(rawAction.label),
    onClick: rawAction.onClick,
    dismissOnClick: rawAction.dismissOnClick !== false,
  };
}

function clearTimer(id) {
  const handle = timers.get(id);
  if (handle !== undefined) {
    clearTimeout(handle);
    timers.delete(id);
  }
}

function scheduleTimer(entry) {
  if (!entry || entry.duration <= 0 || entry.paused || isStackPaused) return;
  clearTimer(entry.id);
  entry.timerStartedAt = Date.now();
  const delay = Math.max(0, entry.remainingMs);
  const handle = setTimeout(() => {
    timers.delete(entry.id);
    dismissToast(entry.id);
  }, delay);
  timers.set(entry.id, handle);
}

function invokeOnDismissSafely(entry) {
  if (typeof entry?.onDismiss !== "function") return;
  try {
    entry.onDismiss();
  } catch {
    // Ignore errors from caller cleanup callbacks.
  }
}

function enforceStackCaps() {
  while (toasts.length > MAX_VISIBLE_TOASTS) {
    const idx = toasts.findIndex((t) => t.duration > 0 && t.type !== TOAST_TYPES.LOADING);
    if (idx === -1) break;
    const [removed] = toasts.splice(idx, 1);
    clearTimer(removed.id);
    invokeOnDismissSafely(removed);
  }

  while (toasts.length > MAX_TOTAL_TOASTS) {
    let idx = toasts.findIndex((t) => t.type !== TOAST_TYPES.LOADING && t.type !== TOAST_TYPES.ERROR);
    if (idx === -1) {
      idx = toasts.findIndex((t) => t.type !== TOAST_TYPES.LOADING);
    }
    if (idx === -1) break;
    const [removed] = toasts.splice(idx, 1);
    clearTimer(removed.id);
    invokeOnDismissSafely(removed);
  }

  if (toasts.length === 0) isStackPaused = false;
}

export function showToast(messageOrOpts, maybeOpts = {}) {
  const opts =
    messageOrOpts && typeof messageOrOpts === "object"
      ? { ...messageOrOpts }
      : { ...(maybeOpts || {}), message: messageOrOpts };

  const type = VALID_TYPES.has(opts.type) ? opts.type : TOAST_TYPES.INFO;
  const message = normalizeToastMessage(opts.message);
  if (!message) return null;

  const duration = resolveToastDuration(type, message, opts);
  const action = normalizeAction(opts.action);
  const onDismiss = typeof opts.onDismiss === "function" ? opts.onDismiss : null;
  const startedAt = typeof opts.startedAt === "number" ? opts.startedAt : null;
  const now = Date.now();

  const explicitId =
    opts.id !== undefined && opts.id !== null && String(opts.id).trim() !== ""
      ? String(opts.id)
      : null;

  let existing = explicitId
    ? toasts.find((t) => t.id === explicitId)
    : toasts.find((t) => t.type === type && t.message === message);

  if (existing) {
    clearTimer(existing.id);
    existing.type = type;
    existing.message = message;
    existing.duration = duration;
    existing.remainingMs = duration;
    existing.startedAt = startedAt;
    existing.action = action;
    existing.onDismiss = onDismiss;
    existing.updatedAt = now;
    existing.paused = isStackPaused;
    existing.timerStartedAt = null;
    scheduleTimer(existing);
    emit();
    return existing.id;
  }

  const entry = {
    id: explicitId || `toast_${nextId++}`,
    type,
    message,
    duration,
    remainingMs: duration,
    startedAt,
    action,
    onDismiss,
    createdAt: now,
    updatedAt: now,
    paused: isStackPaused,
    timerStartedAt: null,
  };

  toasts.push(entry);
  enforceStackCaps();
  if (toasts.includes(entry)) {
    scheduleTimer(entry);
  }
  emit();
  return entry.id;
}

export function dismissToast(id) {
  if (id === undefined || id === null) return false;
  const key = String(id);
  const idx = toasts.findIndex((t) => t.id === key);
  if (idx === -1) return false;

  clearTimer(key);
  const [removed] = toasts.splice(idx, 1);
  if (toasts.length === 0) isStackPaused = false;
  invokeOnDismissSafely(removed);
  emit();
  return true;
}

export function dismissAllToasts({ includeLoading = false } = {}) {
  if (toasts.length === 0) return;
  const removed = [];
  const kept = [];

  for (const entry of toasts) {
    if (!includeLoading && entry.type === TOAST_TYPES.LOADING) {
      kept.push(entry);
    } else {
      clearTimer(entry.id);
      removed.push(entry);
    }
  }

  if (removed.length === 0) return;
  toasts = kept;
  if (toasts.length === 0) isStackPaused = false;
  for (const entry of removed) {
    invokeOnDismissSafely(entry);
  }
  emit();
}

export function pauseAllToasts() {
  if (isStackPaused) return;
  isStackPaused = true;
  const now = Date.now();
  for (const entry of toasts) {
    if (timers.has(entry.id)) {
      clearTimer(entry.id);
      const elapsed = now - (entry.timerStartedAt || now);
      entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
    }
    entry.paused = true;
    entry.timerStartedAt = null;
  }
}

export function resumeAllToasts() {
  if (!isStackPaused) return;
  isStackPaused = false;
  for (const entry of toasts) {
    entry.paused = false;
    if (entry.duration > 0) {
      if (entry.remainingMs <= 0) {
        entry.remainingMs = 800;
      }
      scheduleTimer(entry);
    }
  }
}

export function setToastBottomOffset(key, px) {
  if (!key) return;
  const k = String(key);
  const val = Math.max(0, Math.round(Number(px) || 0));
  const prevMax = getToastBottomOffset();

  if (val <= 0) {
    bottomOffsets.delete(k);
  } else {
    bottomOffsets.set(k, val);
  }

  if (getToastBottomOffset() !== prevMax) {
    emit();
  }
}

export function subscribeToasts(listener) {
  if (typeof listener !== "function") return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getToastSnapshot() {
  return snapshot;
}

export function getServerToastSnapshot() {
  return SERVER_SNAPSHOT;
}

export function toast(messageOrOpts, maybeOpts) {
  return showToast(messageOrOpts, maybeOpts);
}

toast.success = (message, opts = {}) =>
  showToast({ ...(opts || {}), type: TOAST_TYPES.SUCCESS, message });
toast.error = (message, opts = {}) =>
  showToast({ ...(opts || {}), type: TOAST_TYPES.ERROR, message });
toast.warning = (message, opts = {}) =>
  showToast({ ...(opts || {}), type: TOAST_TYPES.WARNING, message });
toast.info = (message, opts = {}) =>
  showToast({ ...(opts || {}), type: TOAST_TYPES.INFO, message });
toast.loading = (message, opts = {}) =>
  showToast({ ...(opts || {}), type: TOAST_TYPES.LOADING, message });
toast.dismiss = dismissToast;
toast.dismissAll = dismissAllToasts;
toast.fromMessage = (raw, opts = {}) => {
  const str = raw === null || raw === undefined ? "" : String(raw).trim();
  if (!str) return null;

  let type = opts.defaultType || TOAST_TYPES.INFO;
  if (/^(?:\u274C|\u2716|\u2715)\uFE0F?/.test(str) || /^(?:error|failed)\b/i.test(str)) {
    type = TOAST_TYPES.ERROR;
  } else if (/^\u26A0\uFE0F?/.test(str) || /^warning\b/i.test(str)) {
    type = TOAST_TYPES.WARNING;
  } else if (/^(?:\u2713|\u2714|\u2705)\uFE0F?/.test(str)) {
    type = TOAST_TYPES.SUCCESS;
  } else if (/^\u2139\uFE0F?/.test(str)) {
    type = TOAST_TYPES.INFO;
  }

  return showToast({ ...(opts || {}), type, message: str });
};

export function _resetToastManagerForTests() {
  for (const id of [...timers.keys()]) {
    clearTimer(id);
  }
  toasts = [];
  nextId = 1;
  isStackPaused = false;
  listeners.clear();
  bottomOffsets.clear();
  snapshot = SERVER_SNAPSHOT;
}
