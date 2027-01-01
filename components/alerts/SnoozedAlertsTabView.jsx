import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useAlertExitMap } from "../../hooks/useAlertExitMap";
import { useTasks } from "../../contexts/TaskContext";
import { useTriage } from "../../contexts/TriageContext";
import AnimatedAlertExitWrapper from "./AnimatedAlertExitWrapper";
import { collectAlertExitKeys, getAlertExitState } from "../../utils/alertExitAnimation";
import {
  stripRowInfo,
  sanitizeSpreadsheetTerms,
  parseRetroactiveOutgoingsDetail,
  formatAlertNoteDate,
  computeSnoozePresetIso,
  recordRecentCustomSnooze,
  ALERT_PRIORITY_META,
} from "../../utils/helpers";
import { toast, dismissToast } from "../../utils/toastManager";

export default function SnoozedAlertsTabView({
  styles,
  topTabsBar,
  allClients = [],
  managedClient = null,
  isAdmin = false,
  user = null,
  onSwitchToActiveAlerts,
  refreshKey = 0,
  lastUpdatedSnooze = null,
}) {
  const isReadOnly = Boolean(user?.isReadOnly);
  const {
    openSnoozeModal,
    openAlertNotesModal,
    getAlertNotesForItem,
    setSnoozedTaskCount,
    refreshTaskCount,
  } = useTasks();

  const { sessionId, reloadFromCache } = useTriage();

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const setNotice = useCallback((next) => {
    if (!next || !next.message) {
      dismissToast("snoozed-alerts-notice");
      return;
    }
    toast.success(next.message, {
      id: "snoozed-alerts-notice",
      duration: 7500,
      ...(typeof onSwitchToActiveAlerts === "function"
        ? {
            action: {
              label: "View in alerts",
              onClick: () => onSwitchToActiveAlerts(next.clientName),
            },
          }
        : {}),
    });
  }, [onSwitchToActiveAlerts]);

  const [searchQuery, setSearchQuery] = useState("");
  const [clientFilter, setClientFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all"); // all | due | scheduled
  const [typeFilter, setTypeFilter] = useState("all");

  const [selectedHashes, setSelectedHashes] = useState(new Set());
  const [unsnoozingHash, setUnsnoozingHash] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const {
    exitingAlerts,
    updatedPulseKeys,
    animateAlertExit,
    pulseUpdatedAlerts,
  } = useAlertExitMap();

  useEffect(() => {
    if (lastUpdatedSnooze?.hash) {
      pulseUpdatedAlerts(lastUpdatedSnooze.hash);
    }
  }, [lastUpdatedSnooze?.hash, lastUpdatedSnooze?.at, pulseUpdatedAlerts]);

  const [showBulkDateModal, setShowBulkDateModal] = useState(false);
  const mobileViewport = useMobileVisualViewport(Boolean(showBulkDateModal));
  const [bulkSnoozeDate, setBulkSnoozeDate] = useState(() => computeSnoozePresetIso("1_week").slice(0, 10));
  const [bulkSnoozeTime, setBulkSnoozeTime] = useState("07:00");
  const [bulkSnoozeNote, setBulkSnoozeNote] = useState("");
  const bulkBaselineRef = useRef("");
  const prevBulkOpenRef = useRef(false);

  useEffect(() => {
    if (showBulkDateModal && !prevBulkOpenRef.current) {
      bulkBaselineRef.current = JSON.stringify({
        date: bulkSnoozeDate || "",
        time: bulkSnoozeTime || "07:00",
        note: bulkSnoozeNote || "",
      });
    }
    prevBulkOpenRef.current = Boolean(showBulkDateModal);
  }, [showBulkDateModal, bulkSnoozeDate, bulkSnoozeTime, bulkSnoozeNote]);

  useModalEscape(Boolean(showBulkDateModal), () => setShowBulkDateModal(false), {
    isSaving: Boolean(bulkBusy),
    hasUnsavedChanges: () =>
      Boolean(
        showBulkDateModal &&
          (bulkSnoozeNote.trim() !== "" ||
            JSON.stringify({
              date: bulkSnoozeDate || "",
              time: bulkSnoozeTime || "07:00",
              note: bulkSnoozeNote || "",
            }) !== bulkBaselineRef.current)
      ),
  });

  const cleanText = useCallback(
    (txt) => {
      const s = String(txt ?? "");
      return isAdmin ? s : sanitizeSpreadsheetTerms(stripRowInfo(s));
    },
    [isAdmin]
  );

  const loadSeqRef = useRef(0);

  const loadSnoozed = useCallback(
    async (silent = false) => {
      const reqSeq = ++loadSeqRef.current;
      try {
        if (!silent) setLoading(true);
        setError("");
        const payload = {
          action: "get_snoozed_alerts",
          ...(managedClient?.clientName ? { clientName: managedClient.clientName } : {}),
        };
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (loadSeqRef.current !== reqSeq) return;
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to load snoozed alerts.");
        }
        const list = Array.isArray(data.snoozedAlerts) ? data.snoozedAlerts : [];
        setItems(list);
        if (!managedClient?.clientName) {
          setSnoozedTaskCount?.(list.length);
        }
      } catch (err) {
        if (loadSeqRef.current !== reqSeq) return;
        setError(cleanText(err?.message || "Failed to load snoozed alerts."));
      } finally {
        if (loadSeqRef.current === reqSeq && !silent) setLoading(false);
      }
    },
    [managedClient?.clientName, setSnoozedTaskCount, cleanText]
  );

  useEffect(() => {
    void loadSnoozed(refreshKey > 0);
  }, [loadSnoozed, refreshKey]);

  const effectiveClientFilter = managedClient?.clientName ? managedClient.clientName : clientFilter;

  const clientOptions = useMemo(() => {
    const names = new Set();
    items.forEach((it) => {
      if (it?.clientName) names.add(it.clientName);
    });
    if (managedClient?.clientName) names.add(managedClient.clientName);
    else if (names.size === 0 && Array.isArray(allClients)) {
      allClients.forEach((c) => {
        if (c?.clientName) names.add(c.clientName);
      });
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [items, allClients, managedClient?.clientName]);

  const typeOptions = useMemo(() => {
    const types = new Set();
    items.forEach((it) => {
      if (it?.readableType) types.add(it.readableType);
    });
    return Array.from(types).sort((a, b) => a.localeCompare(b));
  }, [items]);

  const getMergedNotes = useCallback(
    (item) => {
      const ctxNotes = getAlertNotesForItem ? getAlertNotesForItem(item) : [];
      const rowNotes = Array.isArray(item?.notes) ? item.notes : [];
      if (ctxNotes.length >= rowNotes.length && ctxNotes.length > 0) return ctxNotes;
      return rowNotes;
    },
    [getAlertNotesForItem]
  );

  const filteredItems = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchQuery);
    return items.filter((item) => {
      if (effectiveClientFilter !== "all") {
        if (String(item.clientName || "").toLowerCase() !== String(effectiveClientFilter).toLowerCase()) {
          return false;
        }
      }
      if (statusFilter === "due" && !item.isDueNow) return false;
      if (statusFilter === "scheduled" && item.isDueNow) return false;
      if (typeFilter !== "all" && item.readableType !== typeFilter) return false;

      if (!parsedSearch.isEmpty) {
        const notes = getMergedNotes(item);
        const fields = [
          item.clientName,
          cleanText(item.readableType),
          cleanText(item.heading),
          cleanText(item.alertSummary),
          cleanText(item.detail),
          item.snoozedByName,
          ...notes.flatMap((n) => [n.authorName || n.author, cleanText(n.text)]),
        ];
        if (!matchesCompiledSearchQuery(fields, parsedSearch)) return false;
      }
      return true;
    });
  }, [items, effectiveClientFilter, statusFilter, typeFilter, searchQuery, getMergedNotes, cleanText]);

  const dueCount = useMemo(() => items.filter((i) => i.isDueNow).length, [items]);
  const scheduledCount = Math.max(0, items.length - dueCount);

  const toggleSelected = (hash) => {
    if (!hash) return;
    setSelectedHashes((prev) => {
      const next = new Set(prev);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  };

  const handleUnsnoozeSingle = async (item) => {
    if (!item?.fingerprintHash || isReadOnly || unsnoozingHash) return;
    try {
      setUnsnoozingHash(item.fingerprintHash);
      setError("");
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unsnooze_alerts",
          fingerprintHash: item.fingerprintHash,
          sessionId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to unsnooze alert.");
      }

      await animateAlertExit(item, {
        kind: "unsnoozed",
        label: "Returned to alerts",
      });
      setItems((prev) => prev.filter((x) => x.fingerprintHash !== item.fingerprintHash));
      setSelectedHashes((prev) => {
        if (!prev.has(item.fingerprintHash)) return prev;
        const next = new Set(prev);
        next.delete(item.fingerprintHash);
        return next;
      });
      setSnoozedTaskCount?.((prev) => Math.max(0, (prev || 0) - 1));
      refreshTaskCount?.(true);
      void reloadFromCache?.(true);
      setNotice({
        message: `Returned "${cleanText(item.heading || item.alertSummary || item.readableType || "alert")}" to active alerts${item.clientName ? ` for ${item.clientName}` : ""}.`,
        clientName: item.clientName || "",
      });
    } catch (err) {
      setError(cleanText(err?.message || "Failed to unsnooze alert."));
    } finally {
      setUnsnoozingHash("");
    }
  };

  const handleBulkUnsnooze = async () => {
    const hashes = Array.from(selectedHashes).filter(Boolean);
    if (!hashes.length || isReadOnly || bulkBusy) return;
    try {
      setBulkBusy(true);
      setError("");
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unsnooze_alerts",
          fingerprintHashes: hashes,
          sessionId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to unsnooze selected alerts.");
      }

      const removedSet = new Set(hashes);
      const selectedItems = items.filter((x) => removedSet.has(x.fingerprintHash));
      await animateAlertExit(selectedItems.length > 0 ? selectedItems : hashes, {
        kind: "unsnoozed",
        label: "Returned to alerts",
      });
      setItems((prev) => prev.filter((x) => !removedSet.has(x.fingerprintHash)));
      setSelectedHashes(new Set());
      setSnoozedTaskCount?.((prev) => Math.max(0, (prev || 0) - hashes.length));
      refreshTaskCount?.(true);
      void reloadFromCache?.(true);
      setNotice({
        message: `Returned ${hashes.length} alert${hashes.length === 1 ? "" : "s"} to active alerts.`,
        clientName: "",
      });
    } catch (err) {
      setError(cleanText(err?.message || "Failed to unsnooze selected alerts."));
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkChangeDate = async () => {
    const hashes = Array.from(selectedHashes).filter(Boolean);
    if (!hashes.length || !bulkSnoozeDate || isReadOnly || bulkBusy) return;
    try {
      setBulkBusy(true);
      setError("");
      const snoozedUntil = new Date(`${bulkSnoozeDate}T${bulkSnoozeTime || "07:00"}:00`).toISOString();
      const noteText = bulkSnoozeNote.trim();
      const itemByHash = new Map(items.map((it) => [it.fingerprintHash, it]));

      let succeededCount = 0;
      const succeededHashes = [];
      let firstErrMsg = "";

      for (let i = 0; i < hashes.length; i += 5) {
        const chunk = hashes.slice(i, i + 5);
        const chunkRes = await Promise.all(
          chunk.map(async (h) => {
            try {
              const res = await fetch("/api/triage", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "snooze_task",
                  fingerprintHash: h,
                  snoozedUntil,
                }),
              });
              const data = await res.json().catch(() => ({}));
              if (!res.ok || !data?.success) {
                return { h, ok: false, error: data?.error || "Failed to update snooze date for selected alerts." };
              }
              if (noteText) {
                const item = itemByHash.get(h);
                const noteRes = await fetch("/api/triage", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    action: "add_alert_note",
                    fingerprintHash: h,
                    clientName: item?.clientName || "",
                    noteText,
                  }),
                });
                const noteData = await noteRes.json().catch(() => ({}));
                if (!noteRes.ok || !noteData?.success) {
                  return { h, ok: false, error: noteData?.error || "Updated snooze date, but failed to save note." };
                }
              }
              return { h, ok: true };
            } catch (itemErr) {
              return { h, ok: false, error: itemErr?.message || "Failed to update snooze date." };
            }
          })
        );
        for (const r of chunkRes) {
          if (r.ok) {
            succeededCount++;
            succeededHashes.push(r.h);
          } else if (!firstErrMsg) {
            firstErrMsg = r.error;
          }
        }
      }

      if (succeededCount === 0) {
        throw new Error(firstErrMsg || "Failed to update snooze dates.");
      }

      recordRecentCustomSnooze(snoozedUntil, {
        userEmail:
          user?.email ||
          (typeof window !== "undefined" ? window.__PULSE_SESSION_USER__?.email : "") ||
          "",
      });

      setShowBulkDateModal(false);
      setBulkSnoozeNote("");
      setBulkSnoozeDate(computeSnoozePresetIso("1_week").slice(0, 10));
      setBulkSnoozeTime("07:00");
      setSelectedHashes(new Set());
      await loadSnoozed(true);
      pulseUpdatedAlerts(succeededHashes);
      refreshTaskCount?.(true);
      if (firstErrMsg) {
        setError(cleanText(`Updated ${succeededCount} of ${hashes.length} alerts. ${firstErrMsg}`));
      }
      setNotice({
        message: `Updated snooze date for ${succeededCount} alert${succeededCount === 1 ? "" : "s"}.`,
        clientName: "",
      });
    } catch (err) {
      setError(cleanText(err?.message || "Failed to update snooze dates."));
    } finally {
      setBulkBusy(false);
    }
  };

  const handleOpenChangeDate = (item) => {
    if (!openSnoozeModal || !item) return;
    const initialDate = item.snoozedUntil
      ? String(item.snoozedUntil).slice(0, 10)
      : computeSnoozePresetIso("1_week").slice(0, 10);
    openSnoozeModal(
      {
        ...item,
        heading: item.heading || item.alertSummary || item.readableType,
        detail: item.detail,
      },
      Boolean(item.isProactive),
      Boolean(item.isInfo),
      {
        fingerprintHash: item.fingerprintHash,
        snoozedUntil: item.snoozedUntil,
        initialDate,
      }
    );
  };

  const formatSnoozeTarget = (iso) => {
    if (!iso) return "No return date";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const allFilteredSelected =
    filteredItems.length > 0 && filteredItems.every((it) => it.fingerprintHash && selectedHashes.has(it.fingerprintHash));

  return (
    <div className="pma-page-container" style={styles.container}>
      <div style={styles.header}>
        <h1 style={styles.title}>
          Snoozed alerts{managedClient ? ` — ${managedClient.clientName}` : ""}
        </h1>
        <p style={styles.subtitle}>
          Shared with everyone assigned to each client. Snoozed alerts return to active alerts automatically on their due date.
        </p>
      </div>

      {topTabsBar}

      <div style={styles.card}>
        {error && <div style={styles.errorBanner}>{error}</div>}

        {/* Filter toolbar */}
        <div
          style={{
            display: "flex",
            gap: "10px",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: "16px",
            padding: "10px 12px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
          }}
        >
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", flex: "1 1 auto" }}>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search client, alert, person, or note..."
              style={{
                flex: "1 1 220px",
                minWidth: 0,
                maxWidth: "100%",
                boxSizing: "border-box",
                fontSize: "var(--pma-text-input, 13px)",
                padding: "6px 10px",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                background: "#ffffff",
              }}
            />

            <div style={{ display: "flex", gap: "5px", flexWrap: "wrap" }}>
              {[
                { key: "all", label: `All (${items.length})` },
                { key: "due", label: `Due now (${dueCount})` },
                { key: "scheduled", label: `Scheduled (${scheduledCount})` },
              ].map((opt) => {
                const active = statusFilter === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setStatusFilter(opt.key)}
                    style={{
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: active ? "700" : "500",
                      padding: "5px 10px",
                      borderRadius: "6px",
                      border: `1px solid ${active ? "#d97706" : "#cbd5e1"}`,
                      background: active ? "#fef3c7" : "#ffffff",
                      color: active ? "#92400e" : "#475569",
                      cursor: "pointer",
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {!managedClient && clientOptions.length > 1 && (
              <select
                value={clientFilter}
                onChange={(e) => setClientFilter(e.target.value)}
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  padding: "6px 10px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  background: "#ffffff",
                  color: "#334155",
                  maxWidth: "min(200px, 100%)",
                  minWidth: 0,
                  boxSizing: "border-box",
                }}
              >
                <option value="all">All clients</option>
                {clientOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            )}

            {typeOptions.length > 1 && (
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  padding: "6px 10px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  background: "#ffffff",
                  color: "#334155",
                  maxWidth: "min(220px, 100%)",
                  minWidth: 0,
                  boxSizing: "border-box",
                }}
              >
                <option value="all">All alert types</option>
                {typeOptions.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            )}
          </div>

          <button
            type="button"
            className="triage-btn"
            disabled={loading}
            onClick={() => void loadSnoozed(false)}
            style={{
              ...styles.buttonSecondary,
              fontSize: "var(--pma-text-sm, 12.5px)",
              padding: "6px 12px",
              opacity: loading ? 0.6 : 1,
            }}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>

        {/* Bulk select toolbar */}
        {!isReadOnly && filteredItems.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              flexWrap: "wrap",
              marginBottom: "12px",
              padding: "6px 10px",
              background: selectedHashes.size > 0 ? "#fffbeb" : "#f8fafc",
              border: `1px solid ${selectedHashes.size > 0 ? "#fcd34d" : "#e2e8f0"}`,
              borderRadius: "6px",
            }}
          >
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer", fontWeight: "600" }}>
              <input
                type="checkbox"
                checked={allFilteredSelected}
                onChange={(e) => {
                  if (e.target.checked) {
                    setSelectedHashes(new Set(filteredItems.map((i) => i.fingerprintHash).filter(Boolean)));
                  } else {
                    setSelectedHashes(new Set());
                  }
                }}
              />
              <span>
                {selectedHashes.size > 0
                  ? `${selectedHashes.size} selected`
                  : `Select all (${filteredItems.length})`}
              </span>
            </label>

            {selectedHashes.size > 0 && (
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={bulkBusy}
                  onClick={() => setShowBulkDateModal(true)}
                  style={{
                    ...styles.buttonSecondary,
                    fontSize: "var(--pma-text-sm, 12px)",
                    padding: "5px 12px",
                    color: "#b45309",
                    borderColor: "#fcd34d",
                    background: "#ffffff",
                  }}
                >
                  Change date ({selectedHashes.size})
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={bulkBusy}
                  onClick={() => void handleBulkUnsnooze()}
                  style={{
                    background: "#d97706",
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "6px",
                    padding: "5px 12px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "600",
                    cursor: bulkBusy ? "not-allowed" : "pointer",
                    opacity: bulkBusy ? 0.6 : 1,
                  }}
                >
                  {bulkBusy ? "Updating..." : `Unsnooze (${selectedHashes.size})`}
                </button>
              </div>
            )}
          </div>
        )}

        {loading && items.length === 0 ? (
          <div style={{ textAlign: "center", padding: "40px 16px", color: "#64748b" }}>
            <Spinner size={24} color="#d97706" />
            <div style={{ marginTop: "10px", fontSize: "var(--pma-text-base, 13px)" }}>Loading snoozed alerts...</div>
          </div>
        ) : filteredItems.length === 0 ? (
          <div
            style={{
              textAlign: "center",
              padding: "40px 20px",
              color: "#64748b",
              background: "#f8fafc",
              border: "1px dashed #cbd5e1",
              borderRadius: "8px",
            }}
          >
            <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
              {items.length === 0 ? "No snoozed alerts" : "No snoozed alerts match these filters"}
            </div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)" }}>
              {items.length === 0
                ? "When you snooze an alert, it appears here so anyone assigned to the client can review, add notes, or unsnooze it."
                : "Try clearing your search or changing the client or status filter."}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-10px" }}>
            {filteredItems.map((item) => {
              const hash = item.fingerprintHash || item.alertKey;
              const isSelected = Boolean(item.fingerprintHash && selectedHashes.has(item.fingerprintHash));
              const isUnsnoozing = unsnoozingHash === item.fingerprintHash;
              const exitState = getAlertExitState(exitingAlerts, item, hash);
              const isPulseUpdated = collectAlertExitKeys(item).some((k) => updatedPulseKeys.has(k));
              const notes = getMergedNotes(item);
              const latestNotes = notes.slice(-2);
              const priorityMeta = item.priorityTier ? ALERT_PRIORITY_META[item.priorityTier] : null;
              const rawHeadline = String(item.heading || item.alertSummary || item.readableType || "Alert");
              const headline = cleanText(
                item.alertType === "retroactive_outgoings_update"
                  ? rawHeadline.replace(/\(\s*Δ\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\)/g, "($1)")
                  : rawHeadline
              );
              const rawDetailText = item.alertType === "retroactive_outgoings_update"
                ? parseRetroactiveOutgoingsDetail(item.detail || "", item.heading || item.alertSummary || "").basicText || (item.detail || "")
                : (item.detail || "");
              const detailText = cleanText(rawDetailText);

              return (
                <AnimatedAlertExitWrapper key={hash} exitState={exitState} gapPx={10} pulseHighlight={isPulseUpdated}>
                  {({ badge, cardExitStyle, cardClassName }) => (
                    <div
                      className={cardClassName}
                      style={{
                        border: `1px solid ${item.isDueNow ? "#fca5a5" : isSelected ? "#f59e0b" : "#e2e8f0"}`,
                        borderLeft: `4px solid ${item.isDueNow ? "#ef4444" : "#f59e0b"}`,
                        borderRadius: "8px",
                        padding: "12px 14px",
                        background: item.isDueNow ? "#fffafa" : "#ffffff",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                        width: "100%",
                        maxWidth: "100%",
                        minWidth: 0,
                        boxSizing: "border-box",
                        overflowWrap: "anywhere",
                        ...cardExitStyle,
                      }}
                    >
                      {badge}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "flex-start", gap: "10px", flex: "1 1 320px", minWidth: 0 }}>
                      {!isReadOnly && item.fingerprintHash && (
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelected(item.fingerprintHash)}
                          style={{ marginTop: "3px", cursor: "pointer" }}
                        />
                      )}
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginBottom: "5px" }}>
                          {item.clientName && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "700",
                                background: "#f1f5f9",
                                color: "#1e293b",
                                border: "1px solid #cbd5e1",
                                borderRadius: "10px",
                                padding: "1px 8px",
                              }}
                            >
                              {item.clientName}
                            </span>
                          )}
                          {item.readableType && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "600",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                border: "1px solid #bfdbfe",
                                borderRadius: "10px",
                                padding: "1px 8px",
                              }}
                            >
                              {cleanText(item.readableType)}
                            </span>
                          )}
                          {priorityMeta && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "700",
                                background: priorityMeta.bg,
                                color: priorityMeta.color,
                                border: `1px solid ${priorityMeta.border}`,
                                borderRadius: "10px",
                                padding: "1px 7px",
                              }}
                            >
                              {priorityMeta.label}
                            </span>
                          )}
                          {isAdmin && item.isAdminOnly && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "700",
                                background: "#f1f5f9",
                                color: "#64748b",
                                border: "1px solid #cbd5e1",
                                borderRadius: "10px",
                                padding: "1px 7px",
                              }}
                            >
                              Admin only
                            </span>
                          )}
                          <span
                            style={{
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "600",
                              background: item.isDueNow ? "#fee2e2" : "#fef3c7",
                              color: item.isDueNow ? "#b91c1c" : "#92400e",
                              border: `1px solid ${item.isDueNow ? "#fecaca" : "#fcd34d"}`,
                              borderRadius: "10px",
                              padding: "1px 8px",
                            }}
                          >
                            {item.isDueNow
                              ? "Due now — returns automatically on next refresh"
                              : `Snoozed until ${formatSnoozeTarget(item.snoozedUntil)}`}
                          </span>
                        </div>

                        <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", color: "#0f172a", wordBreak: "break-word" }}>
                          {headline}
                        </div>

                        {detailText && detailText !== headline && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", marginTop: "3px", lineHeight: "1.45", wordBreak: "break-word", whiteSpace: item.alertType === "retroactive_outgoings_update" ? "pre-line" : undefined }}>
                            {detailText}
                          </div>
                        )}

                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "5px" }}>
                          Snoozed by {item.snoozedByName || "Team member"}
                          {item.snoozedAt ? ` · ${formatAlertNoteDate(item.snoozedAt)}` : ""}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="triage-btn"
                        onClick={() => openAlertNotesModal?.(item, Boolean(item.isProactive), Boolean(item.isInfo))}
                        style={{
                          ...styles.buttonSecondary,
                          fontSize: "var(--pma-text-sm, 12px)",
                          padding: "5px 10px",
                          color: notes.length > 0 ? "#4338ca" : "#475569",
                          background: notes.length > 0 ? "#eef2ff" : "#ffffff",
                          borderColor: notes.length > 0 ? "#c7d2fe" : "#cbd5e1",
                        }}
                      >
                        {notes.length > 0 ? `Notes (${notes.length})` : "Notes"}
                      </button>

                      {!isReadOnly && (
                        <>
                          <button
                            type="button"
                            className="triage-btn"
                            disabled={isUnsnoozing || bulkBusy}
                            onClick={() => handleOpenChangeDate(item)}
                            style={{
                              ...styles.buttonSecondary,
                              fontSize: "var(--pma-text-sm, 12px)",
                              padding: "5px 10px",
                              color: "#b45309",
                              borderColor: "#fcd34d",
                              background: "#fffbeb",
                            }}
                          >
                            Change date
                          </button>
                          <button
                            type="button"
                            className="triage-btn"
                            disabled={isUnsnoozing || bulkBusy}
                            onClick={() => void handleUnsnoozeSingle(item)}
                            style={{
                              background: "#ffffff",
                              color: "#0f172a",
                              border: "1px solid #cbd5e1",
                              borderRadius: "6px",
                              padding: "5px 12px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: "600",
                              cursor: isUnsnoozing ? "not-allowed" : "pointer",
                              opacity: isUnsnoozing ? 0.6 : 1,
                            }}
                          >
                            {isUnsnoozing ? "Returning..." : "Unsnooze"}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {latestNotes.length > 0 && (
                    <div
                      style={{
                        background: "#f5f3ff",
                        border: "1px solid #e0e7ff",
                        borderRadius: "6px",
                        padding: "7px 10px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "4px",
                      }}
                    >
                      {latestNotes.map((n, idx) => (
                        <div key={n.id || `${n.timestamp || idx}`} style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#312e81", lineHeight: "1.4" }}>
                          <span style={{ fontWeight: "600" }}>{n.system ? "System" : (n.authorName || n.author || n.authorEmail || "Team")}</span>
                          {n.timestamp || n.createdAt ? (
                            <span style={{ color: "#6366f1", fontSize: "var(--pma-text-xs, 11px)" }}> · {formatAlertNoteDate(n.timestamp || n.createdAt)}</span>
                          ) : null}
                          <span>: {cleanText(n.text)}</span>
                        </div>
                      ))}
                      {notes.length > 2 && (
                        <button
                          type="button"
                          onClick={() => openAlertNotesModal?.(item, Boolean(item.isProactive), Boolean(item.isInfo))}
                          style={{
                            alignSelf: "flex-start",
                            background: "none",
                            border: "none",
                            padding: 0,
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            color: "#4338ca",
                            fontWeight: "600",
                            cursor: "pointer",
                          }}
                        >
                          View all {notes.length} notes
                        </button>
                      )}
                    </div>
                  )}
                    </div>
                  )}
                </AnimatedAlertExitWrapper>
              );
            })}
          </div>
        )}
      </div>

      {/* Bulk change snooze date modal */}
      {showBulkDateModal && (
        <div
          style={{
            ...styles.modalOverlay,
            ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
            padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
            boxSizing: "border-box",
            overscrollBehavior: "contain",
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !bulkBusy) setShowBulkDateModal(false);
          }}
        >
          <div
            onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
            style={{ ...styles.modalCard, maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)", overflowY: "auto", WebkitOverflowScrolling: "touch" }}
          >
            <h3 style={styles.modalTitle}>
              Update snooze date for {selectedHashes.size} alert{selectedHashes.size === 1 ? "" : "s"}
            </h3>
            <p style={styles.modalSubtitle}>
              Choose a new wake date for the selected snoozed alerts and optionally append a shared note.
            </p>
            <div style={{ marginTop: "10px" }}>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#334155", marginBottom: "8px" }}>
                Snooze until
              </div>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                <DateInput
                  outputFormat="iso"
                  value={bulkSnoozeDate}
                  min={new Date().toISOString().split("T")[0]}
                  onChange={(e) => setBulkSnoozeDate(e.target.value)}
                  style={{ width: "auto", fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px" }}
                />
                <input
                  type="time"
                  value={bulkSnoozeTime}
                  onChange={(e) => setBulkSnoozeTime(e.target.value)}
                  style={{ fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px", width: "105px" }}
                />
              </div>
            </div>
            <textarea
              value={bulkSnoozeNote}
              onChange={(e) => setBulkSnoozeNote(e.target.value)}
              placeholder="Optional note explaining why the snooze was extended..."
              style={{ ...styles.modalTextarea, marginTop: "12px" }}
            />
            <div style={styles.modalButtons}>
              <button
                type="button"
                className="triage-btn"
                disabled={bulkBusy}
                onClick={() => setShowBulkDateModal(false)}
                style={styles.buttonSecondary}
              >
                Cancel
              </button>
              <button
                type="button"
                className="triage-btn"
                disabled={bulkBusy || !bulkSnoozeDate}
                onClick={() => void handleBulkChangeDate()}
                style={{
                  background: "#d97706",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  padding: "9px 18px",
                  fontWeight: "600",
                  fontSize: "var(--pma-text-base, 13px)",
                  cursor: bulkBusy || !bulkSnoozeDate ? "not-allowed" : "pointer",
                  opacity: bulkBusy || !bulkSnoozeDate ? 0.6 : 1,
                }}
              >
                {bulkBusy ? "Updating..." : "Save snooze date"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
