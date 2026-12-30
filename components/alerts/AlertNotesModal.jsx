import React, { useEffect, useRef, useState } from "react";
import Spinner from "../Spinner";
import { useTasks } from "../../contexts/TaskContext";
import { useTriage } from "../../contexts/TriageContext";
import { useAppGlobals } from "../../hooks/useAppGlobals";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import {
  formatAlertNoteDate,
  getReadableAlertTypeLabel,
  getAlertSummary,
  stripRowInfo,
  sanitizeSpreadsheetTerms,
} from "../../utils/helpers";
import { styles } from "../../utils/styles";

export default function AlertNotesModal() {
  const {
    notesModalTarget,
    setNotesModalTarget,
    getAlertNotesForItem,
    updateLocalAlertNotes,
  } = useTasks();
  const mobileViewport = useMobileVisualViewport(Boolean(notesModalTarget));
  const { sessionId } = useTriage();
  const { user } = useAppGlobals();
  const isAdmin = Boolean(user?.isAdmin || user?.role === "Admin");
  const isReadOnly = Boolean(user?.isReadOnly);

  const [noteInput, setNoteInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [notes, setNotes] = useState([]);

  const cleanText = (txt) => (isAdmin ? String(txt ?? "") : sanitizeSpreadsheetTerms(stripRowInfo(String(txt ?? ""))));

  const notesReqSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++notesReqSeqRef.current;
    if (!notesModalTarget) {
      setNoteInput("");
      setErrorMsg("");
      setNotes([]);
      return;
    }
    const existing = Array.isArray(notesModalTarget.notes) && notesModalTarget.notes.length > 0
      ? notesModalTarget.notes
      : getAlertNotesForItem(notesModalTarget.alert || notesModalTarget);
    setNotes(Array.isArray(existing) ? existing : []);
    setNoteInput("");
    setErrorMsg("");

    const fp = notesModalTarget.fingerprintHash || notesModalTarget.alert?.fingerprintHash || "";
    const cName = notesModalTarget.clientName || notesModalTarget.alert?.clientName || "";
    if (fp) {
      fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_alert_notes",
          hashes: [fp],
          ...(cName ? { clientName: cName } : {}),
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          if (seq !== notesReqSeqRef.current) return;
          if (d?.success) {
            const loaded = d.notesByHash?.[fp] || (notesModalTarget.alertKey ? d.notesByAlertKey?.[notesModalTarget.alertKey] : null);
            if (Array.isArray(loaded)) {
              setNotes(loaded);
              updateLocalAlertNotes([fp, notesModalTarget.alertKey], loaded);
            }
          }
        })
        .catch(() => {});
    }
  }, [notesModalTarget, getAlertNotesForItem, updateLocalAlertNotes]);

  useModalEscape(Boolean(notesModalTarget), () => setNotesModalTarget(null), {
    isSaving: Boolean(submitting),
    hasUnsavedChanges: !isReadOnly && noteInput.trim() !== "",
  });

  if (!notesModalTarget) return null;

  const alertObj = notesModalTarget.alert || notesModalTarget;
  const clientName = notesModalTarget.clientName || alertObj?.clientName || "";
  const rawType = notesModalTarget.alertType || alertObj?.flagType || alertObj?.alertType || alertObj?.type || "";
  const typeLabel = getReadableAlertTypeLabel(rawType, alertObj);
  const summaryText = cleanText(
    notesModalTarget.headline ||
    alertObj?.heading ||
    alertObj?.flagDetail ||
    alertObj?.alertSummary ||
    getAlertSummary(alertObj)
  );

  const handleSubmit = async (e) => {
    e?.preventDefault();
    const trimmed = noteInput.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_alert_note",
          fingerprintHash: notesModalTarget.fingerprintHash || alertObj?.fingerprintHash || "",
          alert: alertObj,
          clientName,
          noteText: trimmed,
          isProactive: Boolean(notesModalTarget.isProactive || alertObj?.isProactive),
          isInfo: Boolean(notesModalTarget.isInfo || alertObj?.isNoAction),
          sessionId: sessionId || "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to add note.");
      }
      const nextNotes = Array.isArray(data.notes) ? data.notes : [...notes, data.note].filter(Boolean);
      setNotes(nextNotes);
      setNoteInput("");
      updateLocalAlertNotes([data.fingerprintHash, notesModalTarget.fingerprintHash, alertObj?.fingerprintHash, notesModalTarget.alertKey, alertObj?.alertKey], nextNotes);
      if (typeof notesModalTarget.onNotesUpdated === "function") {
        notesModalTarget.onNotesUpdated(nextNotes);
      }
    } catch (err) {
      setErrorMsg(cleanText(err?.message || "Failed to add note."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ ...styles.modalOverlay, ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}), padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box", overscrollBehavior: "contain" }} onClick={(e) => { if (e.target === e.currentTarget && !submitting) setNotesModalTarget(null); }}>
      <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ ...styles.modalCard, maxWidth: "560px", maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)", overflowY: "auto", WebkitOverflowScrolling: "touch" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", marginBottom: "10px" }}>
          <div>
            <h3 style={{ ...styles.modalTitle, marginBottom: "4px" }}>Alert notes</h3>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {clientName && <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#0f172a" }}>{clientName}</span>}
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "2px 8px", borderRadius: "999px", background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" }}>
                {typeLabel}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => !submitting && setNotesModalTarget(null)}
            style={{ background: "none", border: "none", fontSize: "var(--pma-text-xl, 18px)", color: "#94a3b8", cursor: "pointer", padding: "2px 6px" }}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {summaryText && (
          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", padding: "8px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", marginBottom: "14px" }}>
            {summaryText}
          </div>
        )}

        <div style={{ maxHeight: "260px", overflowY: "auto", marginBottom: "14px", display: "flex", flexDirection: "column", gap: "8px" }}>
          {notes.length === 0 ? (
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#64748b", padding: "16px", textAlign: "center", background: "#f8fafc", borderRadius: "6px", border: "1px dashed #cbd5e1" }}>
              No notes recorded for this alert yet.
            </div>
          ) : (
            notes.map((n, idx) => (
              <div
                key={idx}
                style={{
                  padding: "9px 12px",
                  borderRadius: "0 6px 6px 0",
                  background: n.system ? "#f0f9ff" : "#faf5ff",
                  borderLeft: `3px solid ${n.system ? "#3b82f6" : "#7c3aed"}`,
                }}
              >
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginBottom: "3px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontWeight: "600", color: "#334155" }}>
                    {n.system ? "System" : (n.authorName || n.authorEmail || "Team member")}
                  </span>
                  <span>·</span>
                  <span>{formatAlertNoteDate(n, true)}</span>
                </div>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#1e293b", whiteSpace: "pre-wrap" }}>
                  {cleanText(n.text)}
                </div>
              </div>
            ))
          )}
        </div>

        {!isReadOnly && (
          <form onSubmit={handleSubmit}>
            <textarea
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
              placeholder="Add a note about this alert (visible to everyone assigned to this client)..."
              style={{ ...styles.modalTextarea, minHeight: "68px", marginBottom: "8px" }}
              maxLength={2000}
              autoFocus
            />
            {errorMsg && <div style={{ ...styles.errorBanner, marginBottom: "8px" }}>{errorMsg}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                className="triage-btn"
                onClick={() => setNotesModalTarget(null)}
                disabled={submitting}
                style={styles.buttonSecondary}
              >
                Close
              </button>
              <button
                type="submit"
                className="triage-btn"
                disabled={submitting || !noteInput.trim()}
                style={{
                  background: "#7c3aed",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  padding: "8px 16px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: "600",
                  cursor: submitting || !noteInput.trim() ? "not-allowed" : "pointer",
                  opacity: submitting || !noteInput.trim() ? 0.55 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {submitting ? <><Spinner size={12} color="#fff" /> Saving...</> : "Add note"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
