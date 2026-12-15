import { useEffect, useRef } from "react";
import {
  MODAL_ESCAPE_PRIORITY,
  registerModalEscapeEntry,
} from "../utils/modalEscapeManager";

export { MODAL_ESCAPE_PRIORITY };

/**
 * Registers an active modal, drawer, confirm dialog, or popover with the
 * global LIFO Escape-key manager.
 *
 * Always call unconditionally before any `if (!isOpen) return null;` check.
 *
 * @param {boolean} enabled
 * @param {Function} onClose
 * @param {object} [options]
 */
export function useModalEscape(enabled, onClose, options = {}) {
  const priority =
    typeof options.priority === "number"
      ? options.priority
      : MODAL_ESCAPE_PRIORITY.MODAL;

  const optionsRef = useRef({ onClose, ...options });
  optionsRef.current = { onClose, ...options };

  const isEnabled = Boolean(enabled);

  useEffect(() => {
    if (!isEnabled) return undefined;
    return registerModalEscapeEntry({
      priority,
      getOptions: () => optionsRef.current,
    });
  }, [isEnabled, priority]);
}
