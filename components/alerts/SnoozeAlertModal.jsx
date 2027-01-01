import React, { useEffect, useRef } from "react";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import ErrorBoundary from "../ErrorBoundary";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useTasks } from "../../contexts/TaskContext";
import { useTriage } from "../../contexts/TriageContext";
import { useAppGlobals } from "../../hooks/useAppGlobals";
import {
  getAlertSummary,
  getFlagName,
  stripRowInfo,
  sanitizeSpreadsheetTerms,
  computeSnoozePresetIso,
  getAlertSnoozePresets,
  recordRecentCustomSnooze,
} from "../../utils/helpers";
import { styles } from "../../utils/styles";
import { formatSnoozeFeedback } from "../../utils/alertExitAnimation";
import { getDiscrepancyAlertIdentityKey, alertsShareIdentity, buildAlertRemovalIds } from "../../utils/alertIdentityKeys";
import { toast } from "../../utils/toastManager";
import { writeScopedLocalCache } from "../../utils/pmaClientCacheStore";

export default function SnoozeAlertModal({ onSnoozeUpdated }) {
  const mobileViewport = useMobileVisualViewport(true);
  const {
    setSnoozedTaskCount,
    showTaskModal, setShowTaskModal, taskModalAlert,
    taskModalIsProactive, taskModalIsInfo, taskModalNote, setTaskModalNote,
    taskModalSnoozeDate, setTaskModalSnoozeDate, taskModalSnoozeTime, setTaskModalSnoozeTime,
    taskModalSubmitting, setTaskModalSubmitting, taskActionError, setTaskActionError,
    snoozeModalEditMeta, setSnoozeModalEditMeta,
    refreshTaskCount, loadTasks,
  } = useTasks();

  const {
    sessionId, selectedClient, clientAlerts, setClientAlerts, setProcessedAlerts,
    setClientsWithFlags, resolvedNoActionFlags, setResolvedNoActionFlags, setScreen,
    handlePostClear, proactiveAlerts, setProactiveAlerts, setProactiveCountsByClient, clientNoActionAlerts,
    setCurrentClientAlertIndex, markProactiveAlertDismissed,
    animateAlertExit, animateTriageCardExit,
  } = useTriage();

  const { user } = useAppGlobals();
  const isAdmin = Boolean(user?.isAdmin || user?.role === "Admin");
  const isReadOnly = Boolean(user?.isReadOnly);
  const effectiveUserEmail =
    user?.email ||
    (typeof window !== "undefined" ? window.__PULSE_SESSION_USER__?.email : "") ||
    "";
  const cleanText = (txt) => (isAdmin ? String(txt ?? "") : sanitizeSpreadsheetTerms(stripRowInfo(String(txt ?? ""))));

  const closeModal = () => {
    setShowTaskModal(false);
    setTaskModalNote("");
    setTaskModalSnoozeDate("");
    setTaskModalSnoozeTime("07:00");
    setSnoozeModalEditMeta(null);
    setTaskActionError("");
  };

  const snoozeBaselineRef = useRef("");
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (showTaskModal && !prevOpenRef.current) {
      snoozeBaselineRef.current = JSON.stringify({
        note: taskModalNote || "",
        date: taskModalSnoozeDate || "",
        time: taskModalSnoozeTime || "07:00",
      });
    }
    prevOpenRef.current = Boolean(showTaskModal);
  }, [showTaskModal, taskModalNote, taskModalSnoozeDate, taskModalSnoozeTime]);

  useModalEscape(Boolean(showTaskModal), closeModal, {
    isSaving: Boolean(taskModalSubmitting),
    hasUnsavedChanges: () =>
      Boolean(
        showTaskModal &&
          (taskModalNote.trim() !== "" ||
            JSON.stringify({
              note: taskModalNote || "",
              date: taskModalSnoozeDate || "",
              time: taskModalSnoozeTime || "07:00",
            }) !== snoozeBaselineRef.current)
      ),
  });

  if (!showTaskModal) return null;

  const isEditingExisting = Boolean(snoozeModalEditMeta?.fingerprintHash);
  const isInfo = !taskModalIsProactive && !!(taskModalIsInfo || (taskModalAlert && (taskModalAlert.isNoAction || taskModalAlert.noAction || (!taskModalAlert.sheetName && taskModalAlert.flagType))));

  const applyPreset = (presetOrKey) => {
    const iso = typeof presetOrKey === "string"
      ? computeSnoozePresetIso(presetOrKey)
      : (presetOrKey?.iso || computeSnoozePresetIso(presetOrKey?.key));
    if (iso) {
      setTaskModalSnoozeDate(iso.slice(0, 10));
      setTaskModalSnoozeTime("07:00");
    }
  };

  const submitSnooze = async () => {
    if (isReadOnly) return;
    if (!taskModalAlert || !taskModalSnoozeDate) {
      setTaskActionError("Please select a snooze date.");
      return;
    }
    try {
      setTaskModalSubmitting(true);
      setTaskActionError("");

      const snoozedUntil = new Date(`${taskModalSnoozeDate}T${taskModalSnoozeTime || "07:00"}:00`).toISOString();

      if (isEditingExisting) {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "snooze_task",
            fingerprintHash: snoozeModalEditMeta.fingerprintHash,
            snoozedUntil,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) {
          setTaskActionError(cleanText(data?.error || "Failed to update snooze date."));
          return;
        }
        const prevMs = snoozeModalEditMeta?.snoozedUntil
          ? Date.parse(snoozeModalEditMeta.snoozedUntil)
          : NaN;
        const nextMs = Date.parse(snoozedUntil);
        if (
          !Number.isFinite(prevMs) ||
          !Number.isFinite(nextMs) ||
          Math.floor(prevMs / 60000) !== Math.floor(nextMs / 60000)
        ) {
          recordRecentCustomSnooze(snoozedUntil, { userEmail: effectiveUserEmail });
        }
        if (taskModalNote.trim()) {
          try {
            const noteRes = await fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "add_alert_note",
                fingerprintHash: snoozeModalEditMeta.fingerprintHash,
                clientName: taskModalAlert.clientName || "",
                noteText: taskModalNote.trim(),
              }),
            });
            const noteData = await noteRes.json().catch(() => ({}));
            if (!noteRes.ok || noteData?.success === false) {
              toast.error(cleanText(noteData?.error || "Snooze updated, but the note could not be saved."));
            }
          } catch (noteErr) {
            toast.error(cleanText(noteErr?.message || "Snooze updated, but the note could not be saved."));
          }
        }
        const { shortDate } = formatSnoozeFeedback({ snoozedUntil });
        closeModal();
        toast.success(
          shortDate ? `Snooze updated until ${shortDate}` : "Snooze date updated",
          { id: "alert-action-feedback", duration: 3000 }
        );
        void loadTasks("snoozed", true);
        refreshTaskCount?.(true);
        if (typeof onSnoozeUpdated === "function") onSnoozeUpdated(snoozeModalEditMeta.fingerprintHash, snoozedUntil);
        return;
      }

      const payloadAlert = isInfo && !taskModalAlert.heading
        ? {
            ...taskModalAlert,
            heading: taskModalAlert.flagName || taskModalAlert.flagType,
            detail: taskModalAlert.flagDetail,
            summary: { summary: taskModalAlert.flagDetail || taskModalAlert.flagName || taskModalAlert.flagType },
          }
        : taskModalAlert;

      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_task",
          alert: payloadAlert,
          taskNote: taskModalNote.trim(),
          snoozedUntil,
          sessionId,
          clientId: taskModalAlert?.pulseClientId || taskModalAlert?.clientId || selectedClient?.clientId || "",
          clientName: taskModalAlert?.clientName || selectedClient?.clientName || "",
          isProactive: taskModalIsProactive,
          proactiveAlertKey: taskModalIsProactive ? taskModalAlert.alertKey : undefined,
          isInfo,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setTaskActionError(cleanText(data.error || "Failed to snooze alert."));
        return;
      }

      recordRecentCustomSnooze(snoozedUntil, { userEmail: effectiveUserEmail });

      if (snoozedUntil && data.fingerprintHash && !data.snoozedHandled) {
        try {
          const snoozeRes = await fetch("/api/triage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "snooze_task", fingerprintHash: data.fingerprintHash, snoozedUntil }),
          });
          const snoozeData = await snoozeRes.json().catch(() => ({}));
          if (!snoozeRes.ok || snoozeData?.success === false) {
            toast.error(cleanText(snoozeData?.error || "Alert saved, but the snooze date could not be applied."));
          }
        } catch (snoozeErr) {
          toast.error(cleanText(snoozeErr?.message || "Alert saved, but the snooze date could not be applied."));
        }
      }

      const snoozeFeedback = formatSnoozeFeedback({ snoozedUntil });
      const runListExit = (target, onComplete) => {
        if (typeof animateAlertExit === "function") {
          return animateAlertExit(target, {
            kind: "snoozed",
            label: snoozeFeedback.badgeLabel,
            toastMessage: snoozeFeedback.toastMessage,
            onComplete,
          });
        }
        toast.success(snoozeFeedback.toastMessage, { id: "alert-action-feedback", duration: 3000 });
        onComplete();
        return undefined;
      };
      const runDetailExit = (onComplete) => {
        if (typeof animateTriageCardExit === "function") {
          return animateTriageCardExit({
            kind: "snoozed",
            label: snoozeFeedback.badgeLabel,
            toastMessage: snoozeFeedback.toastMessage,
            onComplete,
          });
        }
        toast.success(snoozeFeedback.toastMessage, { id: "alert-action-feedback", duration: 3000 });
        onComplete();
        return undefined;
      };

      if (isInfo) {
        const na = taskModalAlert;
        const infoKey = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
        const newResolved = new Set(resolvedNoActionFlags);
        newResolved.add(infoKey);
        if (na.fingerprintHash) newResolved.add(na.fingerprintHash);
        if (na.id) newResolved.add(na.id);
        if (na.flagDetail) newResolved.add(`${na.flagType}-${na.flagDetail}`);

        const typesToClear = new Set();
        (clientNoActionAlerts || []).forEach(n => {
          if (n.flagType !== na.flagType) return;
          const remainingOfType = (clientNoActionAlerts || []).filter(item =>
            item.flagType === na.flagType && !newResolved.has(item.fingerprintHash || `${item.flagType}-${item.flagDetail || ""}`)
          );
          if (remainingOfType.length === 0) {
            typesToClear.add(na.flagType);
            newResolved.add(na.flagType);
          }
        });

        if (sessionId && selectedClient) {
          fetch("/api/triage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve_noaction_flag",
              sessionId,
              clientId: selectedClient.clientId || "",
              clientName: selectedClient.clientName,
              flagType: na.flagType,
              fingerprintHash: na.fingerprintHash,
              preserveTaskStatus: true,
            }),
          }).catch(() => {});

          if (typesToClear.size > 0) {
            fetch("/api/triage", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "update_session_flags", sessionId, clientName: selectedClient.clientName, clearedFlagKeys: Array.from(typesToClear) }),
            }).catch(() => {});
          }
        }

        closeModal();
        setSnoozedTaskCount(prev => prev + 1);
        refreshTaskCount?.(true);

        runListExit(na, () => {
          setClientsWithFlags(prev => (prev || []).map(c => {
            if (c.clientName !== selectedClient?.clientName) return c;
            const updatedCounts = { ...c.alertCounts };
            const updatedFlags = { ...c.flags };
            if (updatedCounts[na.flagType] > 0) updatedCounts[na.flagType]--;
            if (typesToClear.has(na.flagType)) updatedFlags[na.flagType] = false;
            return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
          }));
          setResolvedNoActionFlags(newResolved);

          const checkInfoDone = (resolvedSet) => (clientNoActionAlerts || []).every(item => {
            const alertId = item.fingerprintHash || `${item.flagType}-${item.flagDetail || ""}`;
            return (
              resolvedSet.has(alertId) ||
              (item.fingerprintHash && resolvedSet.has(item.fingerprintHash)) ||
              (item.id && resolvedSet.has(item.id)) ||
              (item.flagDetail && resolvedSet.has(`${item.flagType}-${item.flagDetail}`)) ||
              resolvedSet.has(item.flagType)
            );
          });

          const allResolved = checkInfoDone(newResolved);
          const remainingProactiveCount = (proactiveAlerts || []).filter(a => (a.clientName || a.metadata?.clientName || a.metadata?.endClientName) === selectedClient?.clientName).length;
          if (allResolved && remainingProactiveCount === 0 && (clientAlerts || []).length === 0) {
            handlePostClear([], newResolved);
          } else {
            setScreen("alertSelection");
          }
        });
      } else if (!taskModalIsProactive) {
        const uniqueId = getDiscrepancyAlertIdentityKey(taskModalAlert);
        const alertIds = buildAlertRemovalIds(taskModalAlert);

        if (sessionId) {
          fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "remove_alert",
              sessionId,
              alertIds,
              ...(taskModalAlert.subjectKey ? { subjectKey: taskModalAlert.subjectKey } : {}),
            }),
          }).catch(() => {});
        }

        closeModal();
        setSnoozedTaskCount(prev => prev + 1);
        refreshTaskCount?.(true);

        runDetailExit(() => {
          setProcessedAlerts(prev => new Set([...prev, uniqueId, ...alertIds].filter(Boolean)));
          const updatedAlerts = (clientAlerts || []).filter(a => !alertsShareIdentity(a, taskModalAlert));
          setClientAlerts(updatedAlerts);

          let ft = taskModalAlert.flagType || taskModalAlert.alertType || taskModalAlert.type || "";
          if (ft === "invoice") ft = "invoiceDashboardDiscr";
          if (ft === "expense" || ft === "expenseDashboardDiscr") {
            ft = taskModalAlert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
          }
          if (ft === "crm") ft = "crmPipeAppDiscr";

          setClientsWithFlags(prev => (prev || []).map(c => {
            if (c.clientName !== selectedClient?.clientName) return c;
            const updatedCounts = { ...c.alertCounts };
            const updatedFlags = { ...c.flags };
            if (updatedCounts[ft] > 0) updatedCounts[ft]--;
            if ((updatedCounts[ft] || 0) === 0) updatedFlags[ft] = false;
            return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
          }));

          const checkInfoDone = (resolvedSet) => (clientNoActionAlerts || []).every(na => {
            const aId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
            return (
              resolvedSet.has(aId) ||
              (na.fingerprintHash && resolvedSet.has(na.fingerprintHash)) ||
              (na.id && resolvedSet.has(na.id)) ||
              (na.flagDetail && resolvedSet.has(`${na.flagType}-${na.flagDetail}`)) ||
              resolvedSet.has(na.flagType)
            );
          });
          const infoDone = checkInfoDone(resolvedNoActionFlags);
          const remainingProactiveCount = (proactiveAlerts || []).filter(a => (a.clientName || a.metadata?.clientName || a.metadata?.endClientName) === selectedClient?.clientName).length;

          setCurrentClientAlertIndex?.(0);
          if (updatedAlerts.length === 0 && infoDone && remainingProactiveCount === 0) {
            handlePostClear([], resolvedNoActionFlags);
          } else {
            setScreen("alertSelection");
          }
        });
      } else {
        const isAlertMatch = (a) => {
          if (!a || !taskModalAlert) return false;
          if (taskModalAlert.fingerprintHash && a.fingerprintHash && a.fingerprintHash === taskModalAlert.fingerprintHash) return true;
          if (taskModalAlert.alertKey && a.alertKey && a.alertKey === taskModalAlert.alertKey) return true;
          if (taskModalAlert.rowIndex != null && a.rowIndex != null && String(a.rowIndex) === String(taskModalAlert.rowIndex)) return true;
          if (taskModalAlert.id && a.id && a.id === taskModalAlert.id) return true;
          return false;
        };

        markProactiveAlertDismissed?.(taskModalAlert, taskModalAlert?.rowIndex);

        if (sessionId) {
          const alertIds = [
            taskModalAlert.alertKey,
            taskModalAlert.legacyAlertKey,
            taskModalAlert.metadata?.legacyAlertKey,
            taskModalAlert.fingerprintHash,
            taskModalAlert.rowIndex != null ? String(taskModalAlert.rowIndex) : null,
          ].filter(Boolean);
          fetch("/api/triage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "remove_alert", sessionId, alertIds })
          }).catch(() => {});
        }

        closeModal();
        setSnoozedTaskCount(prev => prev + 1);
        refreshTaskCount?.(true);

        runListExit(taskModalAlert, () => {
          const remainingProactiveForClient = (proactiveAlerts || []).filter(a => {
            if (isAlertMatch(a)) return false;
            return (a.clientName || a.metadata?.clientName || a.metadata?.endClientName) === selectedClient?.clientName;
          }).length;

          setProactiveAlerts(prev => {
            const remaining = (prev || []).filter(a => !isAlertMatch(a));
            const counts = {};
            remaining.forEach(a => { const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName; if (cName) counts[cName] = (counts[cName] || 0) + 1; });
            setProactiveCountsByClient(counts);
            writeScopedLocalCache("pulse_cached_proactive_alerts", user, remaining);
            return remaining;
          });

          const checkInfoDone = (resolvedSet) => (clientNoActionAlerts || []).every(na => {
            const aId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
            return (
              resolvedSet.has(aId) ||
              (na.fingerprintHash && resolvedSet.has(na.fingerprintHash)) ||
              (na.id && resolvedSet.has(na.id)) ||
              (na.flagDetail && resolvedSet.has(`${na.flagType}-${na.flagDetail}`)) ||
              resolvedSet.has(na.flagType)
            );
          });
          const infoDone = checkInfoDone(resolvedNoActionFlags);
          const actionableDone = (clientAlerts || []).length === 0;

          if (actionableDone && infoDone && remainingProactiveForClient === 0) {
            handlePostClear([], resolvedNoActionFlags);
          } else {
            setScreen("alertSelection");
          }
        });
      }
    } catch (e) {
      setTaskActionError(cleanText(e?.message || "Failed to snooze alert."));
    } finally {
      setTaskModalSubmitting(false);
    }
  };

  const quickPresets = getAlertSnoozePresets();

  return (
    <div style={{ ...styles.modalOverlay, ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}), padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box", overscrollBehavior: "contain" }} onClick={e => { if (e.target === e.currentTarget && !taskModalSubmitting) closeModal(); }}>
      <ErrorBoundary fallbackTitle="Unable to display dialog" isAdmin={isAdmin} onReset={closeModal}>
      <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ ...styles.modalCard, maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)", overflowY: "auto", WebkitOverflowScrolling: "touch" }}>
        <h3 style={styles.modalTitle}>{isEditingExisting ? "Update snooze" : "Snooze alert"}</h3>
        <p style={styles.modalSubtitle}>
          {isEditingExisting
            ? "Choose a new date for this alert to return to active alerts."
            : "Temporarily hide this alert until the selected date. It will automatically return to active alerts when the snooze expires."}
        </p>

        {taskModalAlert && (
          <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#475569", marginBottom: "14px", padding: "9px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
            <strong style={{ color: "#0f172a" }}>{taskModalAlert.clientName}</strong>
            {taskModalIsProactive
              ? ` · ${cleanText(taskModalAlert.heading || taskModalAlert.alertSummary || taskModalAlert.alertType || "Proactive alert")}`
              : isInfo
              ? ` · ${taskModalAlert.flagDetail ? `${getFlagName(taskModalAlert.flagType, taskModalAlert)}: ${cleanText(taskModalAlert.flagDetail)}` : (getFlagName(taskModalAlert.flagType, taskModalAlert) || taskModalAlert.flagType)}`
              : ` · ${cleanText(taskModalAlert.heading || taskModalAlert.alertSummary || getAlertSummary(taskModalAlert))}`}
          </div>
        )}

        <div style={{ marginBottom: "14px" }}>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", marginBottom: "6px" }}>Quick presets</div>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {quickPresets.map((p) => (
              <button
                key={p.key}
                type="button"
                className="triage-btn"
                disabled={isReadOnly || taskModalSubmitting}
                onClick={() => applyPreset(p)}
                style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "5px 10px", borderRadius: "6px", background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", fontWeight: "600", cursor: isReadOnly ? "not-allowed" : "pointer", opacity: isReadOnly ? 0.6 : 1 }}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ marginBottom: "14px" }}>
          <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
            Snooze until
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
            <DateInput
              outputFormat="iso"
              disabled={isReadOnly || taskModalSubmitting}
              value={taskModalSnoozeDate}
              min={new Date().toISOString().split("T")[0]}
              onChange={e => setTaskModalSnoozeDate(e.target.value)}
              style={{ width: "auto", fontSize: "var(--pma-text-input, 13px)", padding: "6px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", color: "#1e293b" }}
            />
            <input
              type="time"
              disabled={isReadOnly || taskModalSubmitting}
              value={taskModalSnoozeTime}
              onChange={e => setTaskModalSnoozeTime(e.target.value)}
              style={{ fontSize: "var(--pma-text-input, 13px)", padding: "6px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", width: "110px", color: "#1e293b" }}
            />
          </div>
          {taskModalSnoozeDate && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b45309", marginTop: "6px" }}>
              Alert will return on {new Date(`${taskModalSnoozeDate}T${taskModalSnoozeTime || "07:00"}:00`).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
            </div>
          )}
        </div>

        <textarea
          disabled={isReadOnly || taskModalSubmitting}
          value={taskModalNote}
          onChange={e => setTaskModalNote(e.target.value)}
          placeholder="Add an optional note (visible to everyone assigned to this client)..."
          style={styles.modalTextarea}
        />

        {taskActionError && <div style={{ ...styles.errorBanner, marginTop: "8px" }}>{taskActionError}</div>}
        <div style={styles.modalButtons}>
          <button type="button" className="triage-btn" onClick={closeModal} disabled={taskModalSubmitting} style={styles.buttonSecondary}>Cancel</button>
          <button
            type="button"
            className="triage-btn"
            onClick={submitSnooze}
            disabled={isReadOnly || taskModalSubmitting || !taskModalSnoozeDate}
            style={{
              background: !isReadOnly && taskModalSnoozeDate ? "#d97706" : "#cbd5e1",
              color: "white",
              border: "none",
              borderRadius: "6px",
              padding: "9px 18px",
              fontWeight: "600",
              fontSize: "var(--pma-text-base, 13px)",
              cursor: isReadOnly || taskModalSubmitting || !taskModalSnoozeDate ? "not-allowed" : "pointer",
              opacity: isReadOnly || taskModalSubmitting ? 0.6 : 1,
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {taskModalSubmitting ? <><Spinner size={12} color="#fff" /> Saving...</> : isEditingExisting ? "Update snooze" : "Snooze alert"}
          </button>
        </div>
      </div>
      </ErrorBoundary>
    </div>
  );
}
