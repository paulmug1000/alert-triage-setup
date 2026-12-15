/**
 * Centralized LIFO Escape-key stack for all Pulse Portal and PMA modals,
 * drawers, confirm dialogs, and modal-layer popovers.
 *
 * Keeps registration order stable across re-renders while letting the active
 * modal read fresh `isSaving`, `hasUnsavedChanges`, and `onBeforeEscape` state.
 */

export const MODAL_ESCAPE_PRIORITY = {
  OVERLAY: -10,
  MODAL: 0,
  CONFIRM: 10,
  POPOVER: 20,
  HOST_CONFIRM: 100,
};

let entries = [];
let nextId = 1;
let nextSeq = 1;
let documentListenerAttached = false;
let hostCallbacks = null;

function isGoogleDrivePickerOpen() {
  if (typeof document === "undefined") return false;
  const pickerEl = document.querySelector(".picker-dialog");
  if (!pickerEl) return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(pickerEl);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

export function dispatchModalEscapeEvent(event) {
  if (!event || event.key !== "Escape") return false;
  if (event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  if (isGoogleDrivePickerOpen()) return false;
  if (entries.length === 0) return false;

  const sorted = [...entries].sort((a, b) => b.priority - a.priority || b.seq - a.seq);
  const top = sorted[0];
  if (!top) return false;

  event.preventDefault?.();
  event.stopPropagation?.();
  event.stopImmediatePropagation?.();

  const opts = (typeof top.getOptions === "function" ? top.getOptions() : null) || {};

  if (typeof opts.onBeforeEscape === "function") {
    const handled = opts.onBeforeEscape(event);
    if (handled === true) return true;
  }

  const saving =
    typeof opts.isSaving === "function" ? Boolean(opts.isSaving()) : Boolean(opts.isSaving);
  if (saving) {
    hostCallbacks?.onShowBusyNotice?.(
      opts.savingMessage ||
        "A save is currently in progress. Please wait for it to finish before closing."
    );
    return true;
  }

  const dirty =
    typeof opts.hasUnsavedChanges === "function"
      ? Boolean(opts.hasUnsavedChanges())
      : Boolean(opts.hasUnsavedChanges);
  if (dirty) {
    hostCallbacks?.onRequestUnsavedConfirm?.({
      title: opts.unsavedTitle || "Unsaved changes",
      message:
        opts.unsavedMessage ||
        "You have unsaved changes. If you close now, your pending changes will be lost.",
      keepLabel: opts.keepLabel || "Keep editing",
      discardLabel: opts.discardLabel || "Discard and close",
      onDiscard: () => {
        if (typeof opts.onDiscard === "function") {
          opts.onDiscard();
        } else {
          opts.onClose?.();
        }
      },
    });
    return true;
  }

  opts.onClose?.();
  return true;
}

function handleDocumentKeyDown(event) {
  dispatchModalEscapeEvent(event);
}

function syncDocumentListener() {
  if (typeof document === "undefined") return;
  if (entries.length > 0 && !documentListenerAttached) {
    document.addEventListener("keydown", handleDocumentKeyDown, false);
    documentListenerAttached = true;
  } else if (entries.length === 0 && documentListenerAttached) {
    document.removeEventListener("keydown", handleDocumentKeyDown, false);
    documentListenerAttached = false;
  }
}

export function registerModalEscapeHost(callbacks) {
  hostCallbacks = callbacks || null;
  return () => {
    if (hostCallbacks === callbacks) {
      hostCallbacks = null;
    }
  };
}

export function registerModalEscapeEntry({ priority = MODAL_ESCAPE_PRIORITY.MODAL, getOptions }) {
  const id = nextId++;
  const seq = nextSeq++;
  entries.push({ id, seq, priority, getOptions });
  syncDocumentListener();

  return () => {
    entries = entries.filter((entry) => entry.id !== id);
    syncDocumentListener();
  };
}

export function getActiveModalEscapeCount() {
  return entries.length;
}

export function _resetModalEscapeManagerForTests() {
  entries = [];
  nextId = 1;
  nextSeq = 1;
  hostCallbacks = null;
  if (typeof document !== "undefined" && documentListenerAttached) {
    document.removeEventListener("keydown", handleDocumentKeyDown, false);
  }
  documentListenerAttached = false;
}
