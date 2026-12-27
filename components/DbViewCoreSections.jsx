import React from "react";
import Spinner from "./Spinner";
import AdminSheetWindowCard from "./AdminSheetWindowCard";
import {
  prefetchComparisonTab,
  prefetchClientSheetTab,
  prefetchReconSheetTab,
  prefetchTimeCompTab,
} from "../utils/sheetModalCache";
import { CLIENT_SHEET_TABS, CLIENT_SHEET_SPECS } from "../utils/clientSheetSpecs";
import {
  AMD_BUTTONS,
  CLOCK_SCHEDULE_OPTIONS,
  SYNC_BUTTONS,
  actionBtnBase,
  cardStyle,
  formatCronScheduleLabel,
  formatParityValue,
  formatTimestamp,
} from "./dbViewHelpers";

export default function DbViewCoreSections({ ctx }) {
  const {
    user,
    activeAndRunning,
    activeClientName,
    activeClientObj,
    activeClientPortalMode,
    activeOp,
    activeOverviewClients,
    activeSheetBridgeMode,
    activeSheetBridgeState,
    allClients,
    bridgedLiveClientsCount,
    clockEnabled,
    cs,
    formatFreqLabel,
    getEffectiveClientStatus,
    handleAmdAction,
    handleNativeSync,
    handlePushSupabaseToSheet,
    handleSeedClientSheet,
    handleSelectClient,
    handleSetClockEnabled,
    handleSetClockSchedule,
    handleSetSheetBridgeMode,
    handleSheetBridgeSync,
    handleTriggerClockNow,
    handleVerifySheetParity,
    hasClientVirtualTabs,
    hasMasterVirtualTabs,
    hasRealClientSheet,
    hasReconVirtualTabs,
    hasVirtualTabs,
    hiddenArchivedSuspendedCount,
    isArchivedOrSuspendedClient,
    isBusy,
    overviewClientFilter,
    parityReport,
    reconMonthTabs,
    rpcReady,
    s2Ready,
    setClientSheetModalOpen,
    setClientSheetModalTab,
    setComparisonModalOpen,
    setComparisonModalTab,
    setInspectorInitialRole,
    setInspectorOpen,
    setOverviewClientFilter,
    setParityReport,
    setReconModalOpen,
    setRelationalInspectorOpen,
    setRelationalInspectorTab,
    setTimeCompModalOpen,
    visibleOverviewClients,
  } = ctx;

  return (
    <>
      {/* SECTION 1: Manage client */}
      <div style={cardStyle}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
            marginBottom: "12px",
            paddingBottom: "10px",
            borderBottom: "1px solid #e2e8f0",
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
              Manage client — {activeClientName}
            </h2>
            <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
              Inspect Supabase tables, open formatted comparison and client views, run native syncs, and execute master actions.
            </p>
          </div>
        </div>

        {/* Sub-group A: Inspectors & formatted views */}
        <div style={{ marginBottom: "14px" }}>
          <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
            Database inspection &amp; formatted views
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => {
                setRelationalInspectorTab("relational");
                setRelationalInspectorOpen(true);
              }}
              disabled={!s2Ready}
              style={{
                ...actionBtnBase,
                color: !s2Ready ? "#9ca3af" : "#1e40af",
                background: !s2Ready ? "#f3f4f6" : "#eff6ff",
                borderColor: !s2Ready ? "#e5e7eb" : "#93c5fd",
                cursor: !s2Ready ? "not-allowed" : "pointer",
              }}
            >
              Open database inspector
            </button>

            <button
              type="button"
              title="Spreadsheet-style grid viewer and cell editor reconstructed live from Supabase relational tables across Master, Bank recon, Client portal, and execution logs."
              onClick={() => {
                setInspectorInitialRole("master");
                setInspectorOpen(true);
              }}
              disabled={!s2Ready || !hasVirtualTabs}
              style={{
                ...actionBtnBase,
                color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : "#1e40af",
                background: !s2Ready || !hasVirtualTabs ? "#f3f4f6" : "#eff6ff",
                borderColor: !s2Ready || !hasVirtualTabs ? "#e5e7eb" : "#93c5fd",
                cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : "pointer",
              }}
            >
              Open workbook inspector
            </button>

            <button
              type="button"
              onClick={() => {
                setRelationalInspectorTab("logs");
                setRelationalInspectorOpen(true);
              }}
              disabled={!s2Ready}
              style={{
                ...actionBtnBase,
                color: !s2Ready ? "#9ca3af" : "#0f172a",
                background: !s2Ready ? "#f3f4f6" : "#ffffff",
                cursor: !s2Ready ? "not-allowed" : "pointer",
              }}
            >
              View execution logs
            </button>

            {[
              { tab: "InvComp", label: "View InvComp" },
              { tab: "DirComp", label: "View DirComp" },
              { tab: "CRMComp", label: "View CRMComp" },
            ].map((item) => {
              const disabled = !s2Ready || !hasMasterVirtualTabs;
              return (
                <button
                  key={item.tab}
                  type="button"
                  disabled={disabled}
                  onMouseEnter={() => {
                    if (!disabled) prefetchComparisonTab(activeClientName, item.tab);
                  }}
                  onClick={() => {
                    setComparisonModalTab(item.tab);
                    setComparisonModalOpen(true);
                  }}
                  style={{
                    ...actionBtnBase,
                    color: disabled ? "#9ca3af" : "#1e3a8a",
                    background: disabled ? "#f3f4f6" : "#ffffff",
                    borderColor: disabled ? "#e5e7eb" : "#93c5fd",
                    cursor: disabled ? "not-allowed" : "pointer",
                  }}
                >
                  <span
                    style={{
                      display: "inline-block",
                      width: "7px",
                      height: "7px",
                      borderRadius: "2px",
                      background: disabled ? "#cbd5e1" : "#0000ff",
                    }}
                  />
                  <span>{item.label}</span>
                </button>
              );
            })}

            {(() => {
              const timeCompDisabled = !s2Ready || !hasMasterVirtualTabs;
              return (
                <button
                  type="button"
                  disabled={timeCompDisabled}
                  onMouseEnter={() => {
                    if (!timeCompDisabled) prefetchTimeCompTab(activeClientName);
                  }}
                  onClick={() => setTimeCompModalOpen(true)}
                  style={{
                    ...actionBtnBase,
                    color: timeCompDisabled ? "#9ca3af" : "#1e3a8a",
                    background: timeCompDisabled ? "#f3f4f6" : "#ffffff",
                    borderColor: timeCompDisabled ? "#e5e7eb" : "#93c5fd",
                    cursor: timeCompDisabled ? "not-allowed" : "pointer",
                  }}
                >
                  <span
                    style={{
                      display: "inline-block",
                      width: "7px",
                      height: "7px",
                      borderRadius: "2px",
                      background: timeCompDisabled ? "#cbd5e1" : "#0000ff",
                    }}
                  />
                  <span>View TimeComp</span>
                </button>
              );
            })()}

            {(() => {
              const reconDisabled = !s2Ready || !hasReconVirtualTabs;
              return (
                <button
                  type="button"
                  disabled={reconDisabled}
                  onMouseEnter={() => {
                    if (!reconDisabled) prefetchReconSheetTab(activeClientName, reconMonthTabs[0]);
                  }}
                  onClick={() => setReconModalOpen(true)}
                  style={{
                    ...actionBtnBase,
                    color: reconDisabled ? "#9ca3af" : "#115e59",
                    background: reconDisabled ? "#f3f4f6" : "#ffffff",
                    borderColor: reconDisabled ? "#e5e7eb" : "#5eead4",
                    cursor: reconDisabled ? "not-allowed" : "pointer",
                  }}
                >
                  <span
                    style={{
                      display: "inline-block",
                      width: "7px",
                      height: "7px",
                      borderRadius: "2px",
                      background: reconDisabled ? "#cbd5e1" : "#0f766e",
                    }}
                  />
                  <span>View recon</span>
                </button>
              );
            })()}
          </div>

          {(hasClientVirtualTabs || activeClientPortalMode === "supabase") && (
            <div style={{ marginTop: "10px" }}>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                Formatted client sheet tabs (Supabase)
              </div>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                {CLIENT_SHEET_TABS.map((tab) => {
                  const disabled = !s2Ready || !hasClientVirtualTabs;
                  const accent = CLIENT_SHEET_SPECS[tab]?.tabColor || "#2563eb";
                  return (
                    <button
                      key={tab}
                      type="button"
                      disabled={disabled}
                      onMouseEnter={() => {
                        if (!disabled) prefetchClientSheetTab(activeClientName, tab);
                      }}
                      onClick={() => {
                        setClientSheetModalTab(tab);
                        setClientSheetModalOpen(true);
                      }}
                      style={{
                        ...actionBtnBase,
                        color: disabled ? "#9ca3af" : "#0f172a",
                        background: disabled ? "#f3f4f6" : "#ffffff",
                        borderColor: disabled ? "#e5e7eb" : "#cbd5e1",
                        cursor: disabled ? "not-allowed" : "pointer",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-block",
                          width: "7px",
                          height: "7px",
                          borderRadius: "2px",
                          background: disabled ? "#cbd5e1" : accent,
                        }}
                      />
                      <span>{`View ${tab}`}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Sub-group B: Comparisons & sync sequences */}
        <div style={{ marginBottom: "14px" }}>
          <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
            Comparisons &amp; native syncs
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {SYNC_BUTTONS.map((btn) => {
              const isRunningThis = activeOp?.key === `sync_${btn.type}`;
              const disabled = !s2Ready || !hasVirtualTabs || isBusy;
              return (
                <button
                  key={btn.type}
                  type="button"
                  disabled={disabled}
                  onClick={() => handleNativeSync(btn.type, btn.label, activeClientName)}
                  style={{
                    ...actionBtnBase,
                    background: isRunningThis
                      ? "#eff6ff"
                      : btn.type === "recompute" && !disabled
                        ? "#fffbeb"
                        : !s2Ready || !hasVirtualTabs
                          ? "#f3f4f6"
                          : "#ffffff",
                    borderColor: isRunningThis
                      ? "#60a5fa"
                      : btn.type === "recompute" && !disabled
                        ? "#fcd34d"
                        : "#cbd5e1",
                    color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : isRunningThis ? "#1e40af" : "#1e293b",
                    cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  {isRunningThis && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                  <span>{isRunningThis ? "Running..." : btn.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Sub-group C: Master sync actions */}
        <div>
          <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
            Master sync actions
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {AMD_BUTTONS.map((btn) => {
              const isRunningThis = activeOp?.key === `amd_${btn.amdAction}`;
              const disabled = !s2Ready || !hasVirtualTabs || isBusy;
              return (
                <button
                  key={btn.amdAction}
                  type="button"
                  disabled={disabled}
                  onClick={() => handleAmdAction(btn.amdAction, btn.label, activeClientName)}
                  style={{
                    ...actionBtnBase,
                    background: isRunningThis
                      ? "#eff6ff"
                      : !s2Ready || !hasVirtualTabs
                        ? "#f3f4f6"
                        : "#f8fafc",
                    borderColor: isRunningThis ? "#60a5fa" : "#cbd5e1",
                    color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : isRunningThis ? "#1e40af" : "#1e293b",
                    cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  {isRunningThis && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                  <span>{isRunningThis ? "Running..." : btn.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* SECTION 2: Client overview */}
      <div style={cardStyle}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "8px",
            flexWrap: "wrap",
            marginBottom: "10px",
          }}
        >
          <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
            {overviewClientFilter === "all"
              ? `Client overview (${visibleOverviewClients.length} of ${allClients.length} clients shown)`
              : `Client overview (${visibleOverviewClients.length} of ${activeOverviewClients.length} active clients shown${hiddenArchivedSuspendedCount > 0 ? ` · ${hiddenArchivedSuspendedCount} archived/suspended hidden` : ""})`}
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              disabled={!s2Ready || bridgedLiveClientsCount === 0 || isBusy}
              onClick={() => handleVerifySheetParity(true)}
              title={
                bridgedLiveClientsCount === 0
                  ? "No clients currently have Google Sheet live or dry-run bridge enabled."
                  : "Compare live Google Sheet Dashboard & Cash figures against Supabase for all bridged clients."
              }
              style={{
                padding: "5px 10px",
                fontSize: "11.5px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid #93c5fd",
                background: !s2Ready || bridgedLiveClientsCount === 0 ? "#f3f4f6" : "#eff6ff",
                color: !s2Ready || bridgedLiveClientsCount === 0 ? "#9ca3af" : "#1e40af",
                cursor: !s2Ready || bridgedLiveClientsCount === 0 ? "not-allowed" : isBusy ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              {activeOp?.key === "verify_bridge_parity" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
              <span>
                {activeOp?.key === "verify_bridge_parity"
                  ? "Checking parity..."
                  : `Verify sheet parity (${bridgedLiveClientsCount})`}
              </span>
            </button>

            <select
              aria-label="Filter clients in overview"
              value={overviewClientFilter}
              onChange={(e) => setOverviewClientFilter(e.target.value)}
              style={{
                padding: "5px 10px",
                fontSize: "11.5px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                cursor: "pointer",
              }}
            >
              <option value="active_all">
                {`Active clients (${activeOverviewClients.length})`}
              </option>
              <option value="all">
                {`All clients (${allClients.length})`}
              </option>
            </select>
          </div>
        </div>

        {parityReport && (
          <div
            style={{
              marginBottom: "12px",
              padding: "12px 14px",
              borderRadius: "8px",
              background: "#f8fafc",
              border: `1px solid ${parityReport.errorClientsCount > 0 ? "#fecaca" : parityReport.mismatchClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "10px",
                flexWrap: "wrap",
                marginBottom: "8px",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a" }}>
                {`Sheet parity check (${formatTimestamp(parityReport.checkedAt)}) — ${parityReport.matchedClientsCount || 0} of ${parityReport.clientsChecked || 0} bridged clients match 100% on Dashboard & Cash`}
              </div>
              <button
                type="button"
                onClick={() => setParityReport(null)}
                style={{
                  padding: "3px 8px",
                  fontSize: "11px",
                  fontWeight: 600,
                  borderRadius: "5px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  cursor: "pointer",
                }}
              >
                Hide report
              </button>
            </div>

            {Array.isArray(parityReport.results) && parityReport.results.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {parityReport.results.map((r) => {
                  const hasErr = Boolean(r.error || r.lastError);
                  const hasDiff = r.totalMismatchCount > 0;
                  const badgeBg = hasErr ? "#fee2e2" : hasDiff ? "#fef3c7" : "#dcfce7";
                  const badgeFg = hasErr ? "#991b1b" : hasDiff ? "#92400e" : "#166534";
                  const badgeText = hasErr
                    ? "Error"
                    : hasDiff
                      ? `Dashboard ${r.dashboardMismatchCount} · Cash ${r.cashMismatchCount} diff(s)`
                      : "Dashboard & Cash match";
                  return (
                    <div
                      key={r.clientName}
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "6px",
                        padding: "8px 10px",
                        fontSize: "11.5px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                          <strong style={{ color: "#0f172a" }}>{r.clientName}</strong>
                          <span
                            style={{
                              padding: "1px 7px",
                              borderRadius: "999px",
                              fontSize: "10.5px",
                              fontWeight: 600,
                              background: badgeBg,
                              color: badgeFg,
                            }}
                          >
                            {badgeText}
                          </span>
                          <span style={{ fontSize: "10.5px", color: r.driveInSync ? "#64748b" : "#b45309", fontWeight: r.driveInSync ? 500 : 600 }}>
                            {r.driveInSync
                              ? `Drive v${r.driveVersion || "?"}`
                              : `Pending sheet edit (live v${r.driveVersion || "?"} vs synced v${r.lastSyncedDriveVersion || "?"})`}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleSelectClient(r.clientName)}
                          style={{
                            padding: "2px 8px",
                            fontSize: "10.5px",
                            fontWeight: 600,
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: "#f8fafc",
                            color: "#334155",
                            cursor: "pointer",
                          }}
                        >
                          Select
                        </button>
                      </div>
                      {(r.error || r.lastError) && (
                        <div style={{ marginTop: "4px", color: "#b91c1c", fontSize: "11px" }}>
                          {r.error || r.lastError}
                        </div>
                      )}
                      {Array.isArray(r.sampleMismatches) && r.sampleMismatches.length > 0 && (
                        <div style={{ marginTop: "5px", display: "flex", flexDirection: "column", gap: "2px", fontSize: "11px", color: "#475569" }}>
                          {r.sampleMismatches.slice(0, 5).map((m, mIdx) => (
                            <div key={mIdx}>
                              <strong>{`${m.tab}!${m.cell}`}</strong>
                              {` (${m.rowLabel} · ${m.colLabel}): Sheet ${formatParityValue(m.sheetValue)} vs Supabase ${formatParityValue(m.supabaseValue)}`}
                            </div>
                          ))}
                          {r.totalMismatchCount > 5 && (
                            <div style={{ color: "#64748b", fontSize: "10.5px" }}>
                              {`+${r.totalMismatchCount - 5} more difference(s)`}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                No bridged clients found to check.
              </div>
            )}
          </div>
        )}

        {allClients.length === 0 ? (
          <div
            style={{
              padding: "16px",
              borderRadius: "6px",
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              fontSize: "12px",
              color: "#64748b",
              textAlign: "center",
            }}
          >
            No Supabase client records returned yet. Click Refresh above or check Supabase connectivity.
          </div>
        ) : (
          <div
            style={{
              maxHeight: "280px",
              overflowY: "auto",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
            }}
          >
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
              <thead>
                <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                  <th style={{ padding: "8px 10px", color: "#475569" }}>Client</th>
                  <th style={{ padding: "8px 10px", color: "#475569" }}>Sheet Bridge</th>
                  <th style={{ padding: "8px 10px", color: "#475569" }}>Integrations</th>
                  <th style={{ padding: "8px 10px", color: "#475569" }}>Auto sync (Inv / CRM / Exp)</th>
                  <th style={{ padding: "8px 10px", color: "#475569", textAlign: "right" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visibleOverviewClients.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ padding: "16px", textAlign: "center", color: "#64748b", fontSize: "12px" }}>
                      No matching clients for this filter. Choose &quot;All clients&quot; above to view archived or suspended clients.
                    </td>
                  </tr>
                )}
                {visibleOverviewClients.map((c) => {
                  const isSelected =
                    String(c.client_name || "").trim().toUpperCase() ===
                    String(activeClientName || "").trim().toUpperCase();
                  const effectiveStatus = getEffectiveClientStatus(c);
                  const isArchivedOrSuspended = isArchivedOrSuspendedClient(c);
                  const tools = [c.accountingTool, c.crmTool].filter(Boolean).join(" · ") || "—";
                  const bState = c.sheetBridgeState || {};
                  const hasErr = Boolean(bState.lastError);
                  const hasConflict = Number(bState.recentLogs?.[0]?.conflictCount || 0) > 0;

                  return (
                    <tr
                      key={c.id || c.client_name}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        background: isSelected ? "#eff6ff" : "#ffffff",
                      }}
                    >
                      <td style={{ padding: "8px 10px", fontWeight: 700, color: "#0f172a" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span>{c.client_name}</span>
                          {isSelected && (
                            <span
                              style={{
                                fontSize: "10px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                borderRadius: "4px",
                                background: "#dbeafe",
                                color: "#1e40af",
                              }}
                            >
                              Selected
                            </span>
                          )}
                          {isArchivedOrSuspended && (
                            <span
                              style={{
                                fontSize: "10px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                borderRadius: "4px",
                                background: effectiveStatus === "suspended" ? "#f3e8ff" : "#f1f5f9",
                                color: effectiveStatus === "suspended" ? "#6b21a8" : "#475569",
                              }}
                            >
                              {effectiveStatus === "suspended"
                                ? "Suspended"
                                : effectiveStatus === "archived"
                                  ? "Archived"
                                  : "Inactive"}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: "8px 10px" }}>
                        <div style={{ display: "inline-flex", gap: "4px", flexWrap: "wrap" }}>
                          <span
                            style={{
                              padding: "2px 7px",
                              borderRadius: "999px",
                              fontWeight: 600,
                              fontSize: "10px",
                              background:
                                c.sheetBridgeMode === "live"
                                  ? "#dbeafe"
                                  : c.sheetBridgeMode === "dry_run"
                                    ? "#fef3c7"
                                    : "#f1f5f9",
                              color:
                                c.sheetBridgeMode === "live"
                                  ? "#1e40af"
                                  : c.sheetBridgeMode === "dry_run"
                                    ? "#92400e"
                                    : "#475569",
                            }}
                          >
                            {c.sheetBridgeMode === "live"
                              ? "Live"
                              : c.sheetBridgeMode === "dry_run"
                                ? "Dry run"
                                : "Supabase only"}
                          </span>
                          {(c.sheetBridgeMode === "live" || c.sheetBridgeMode === "dry_run") && (
                            hasErr ? (
                              <span
                                title={bState.lastError}
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  fontSize: "10px",
                                  background: "#fee2e2",
                                  color: "#991b1b",
                                  border: "1px solid #fecaca",
                                }}
                              >
                                Bridge error
                              </span>
                            ) : hasConflict ? (
                              <span
                                title={bState.lastSummary || "Same-cell conflict recorded"}
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  fontSize: "10px",
                                  background: "#fef3c7",
                                  color: "#92400e",
                                  border: "1px solid #fde68a",
                                }}
                              >
                                Conflict
                              </span>
                            ) : c.sheetBridgeMode === "live" ? (
                              <span
                                title={bState.lastSummary || "Sheet Bridge active"}
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  fontSize: "10px",
                                  background: "#dcfce7",
                                  color: "#166534",
                                }}
                              >
                                In sync
                              </span>
                            ) : null
                          )}
                          {(c.sheetBridgeMode === "live" || c.sheetBridgeMode === "dry_run") &&
                            Number(c.sheetBridgeOverflow?.totalOverflowCount || 0) > 0 && (
                              <span
                                title={c.sheetBridgeOverflow.detailsText || "One or more records exceed Google Sheet tab capacity"}
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  fontSize: "10px",
                                  background: "#ffedd5",
                                  color: "#9a3412",
                                  border: "1px solid #fed7aa",
                                }}
                              >
                                {`${c.sheetBridgeOverflow.totalOverflowCount} sheet overflow`}
                              </span>
                            )}
                        </div>
                      </td>
                      <td style={{ padding: "8px 10px", color: "#334155" }}>{tools}</td>
                      <td style={{ padding: "8px 10px", color: "#334155", fontFamily: "monospace", fontSize: "10.5px" }}>
                        {`${formatFreqLabel(c.invFreq)} / ${formatFreqLabel(c.crmFreq)} / ${formatFreqLabel(c.expFreq)}`}
                      </td>
                      <td style={{ padding: "8px 10px", textAlign: "right" }}>
                        <div style={{ display: "inline-flex", gap: "5px", alignItems: "center" }}>
                          <button
                            type="button"
                            onClick={() => handleSelectClient(c.client_name)}
                            style={{
                              padding: "3px 8px",
                              fontSize: "10.5px",
                              fontWeight: 600,
                              borderRadius: "4px",
                              border: `1px solid ${isSelected ? "#93c5fd" : "#cbd5e1"}`,
                              background: isSelected ? "#dbeafe" : "#ffffff",
                              color: isSelected ? "#1e40af" : "#334155",
                              cursor: "pointer",
                            }}
                          >
                            {isSelected ? "Active" : "Select"}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (!isSelected) handleSelectClient(c.client_name);
                              setRelationalInspectorTab("relational");
                              setRelationalInspectorOpen(true);
                            }}
                            style={{
                              padding: "3px 7px",
                              fontSize: "10.5px",
                              fontWeight: 600,
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              background: "#f8fafc",
                              color: "#1e40af",
                              cursor: "pointer",
                            }}
                          >
                            DB
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (!isSelected) handleSelectClient(c.client_name);
                              setInspectorInitialRole("master");
                              setInspectorOpen(true);
                            }}
                            style={{
                              padding: "3px 7px",
                              fontSize: "10.5px",
                              fontWeight: 600,
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              background: "#f8fafc",
                              color: "#1e40af",
                              cursor: "pointer",
                            }}
                          >
                            Tabs
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (!isSelected) handleSelectClient(c.client_name);
                              setRelationalInspectorTab("logs");
                              setRelationalInspectorOpen(true);
                            }}
                            style={{
                              padding: "3px 7px",
                              fontSize: "10.5px",
                              fontWeight: 600,
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              background: "#f8fafc",
                              color: "#0f172a",
                              cursor: "pointer",
                            }}
                          >
                            Logs
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* SECTION 3: Google Sheet Bridge */}
      <div style={cardStyle}>
        <div style={{ marginBottom: "12px" }}>
          <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
            Google Sheet Bridge — {activeClientName}
          </h2>
          <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
            Bidirectional sync controls, manual full sheet resync, and sliding 3-FY Google Sheet window management.
          </p>
        </div>

        {/* Bidirectional sync controls */}
        <div
          style={{
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
            padding: "12px 14px",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ flex: "1 1 260px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                  Bidirectional sync ({activeClientName})
                </span>
                <span
                  style={{
                    padding: "2px 7px",
                    borderRadius: "999px",
                    fontSize: "10.5px",
                    fontWeight: 600,
                    background:
                      activeSheetBridgeMode === "live"
                        ? "#dcfce7"
                        : activeSheetBridgeMode === "dry_run"
                          ? "#fef3c7"
                          : "#e2e8f0",
                    color:
                      activeSheetBridgeMode === "live"
                        ? "#166534"
                        : activeSheetBridgeMode === "dry_run"
                          ? "#92400e"
                          : "#475569",
                  }}
                >
                  {activeSheetBridgeMode === "live"
                    ? "Live sync"
                    : activeSheetBridgeMode === "dry_run"
                      ? "Dry run"
                      : "Off"}
                </span>
              </div>
              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "3px", lineHeight: 1.45 }}>
                {!hasRealClientSheet
                  ? "No Google Client Sheet is linked for this tenant."
                  : activeSheetBridgeMode === "live"
                    ? `Supabase-primary with automatic 3-way cell sync to and from ${activeClientName}'s editable Google Client Sheet (Drive v${activeSheetBridgeState?.lastSyncedDriveVersion || "?"}).`
                    : activeSheetBridgeMode === "dry_run"
                      ? `Logs exact outbound cell diffs without writing to ${activeClientName}'s Google Sheet (Drive v${activeSheetBridgeState?.lastSyncedDriveVersion || "?"}).`
                      : "Turn on Dry run first to preview diffs safely, or Live sync to keep the paired Google Client Sheet in sync."}
              </div>
              {activeSheetBridgeState?.lastSummary && (
                <div style={{ fontSize: "11px", color: "#334155", marginTop: "4px" }}>
                  <strong>Latest status:</strong> {activeSheetBridgeState.lastSummary}
                  {activeSheetBridgeState.lastInboundAt && (
                    <span> · Inbound {formatTimestamp(activeSheetBridgeState.lastInboundAt)}</span>
                  )}
                  {activeSheetBridgeState.lastOutboundAt && (
                    <span> · Outbound {formatTimestamp(activeSheetBridgeState.lastOutboundAt)}</span>
                  )}
                </div>
              )}
              {activeSheetBridgeState?.lastError && (
                <div style={{ fontSize: "11px", color: "#dc2626", marginTop: "3px" }}>
                  <strong>Last error:</strong> {activeSheetBridgeState.lastError}
                </div>
              )}
              {(activeSheetBridgeMode === "live" || activeSheetBridgeMode === "dry_run") &&
                Number(activeClientObj?.sheetBridgeOverflow?.totalOverflowCount || 0) > 0 && (
                  <div
                    style={{
                      fontSize: "11px",
                      color: "#9a3412",
                      background: "#ffedd5",
                      border: "1px solid #fed7aa",
                      borderRadius: "6px",
                      padding: "6px 9px",
                      marginTop: "6px",
                    }}
                  >
                    <strong>Sheet capacity warning:</strong>{" "}
                    {activeClientObj.sheetBridgeOverflow.detailsText ||
                      `${activeClientObj.sheetBridgeOverflow.totalOverflowCount} record(s) exceed Google Sheet tab capacity and remain stored in Supabase only.`}
                  </div>
                )}
            </div>

            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
              <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
                {[
                  { id: "off", label: "Off" },
                  { id: "dry_run", label: "Dry run" },
                  { id: "live", label: "Live sync" },
                ].map((opt) => {
                  const canEnable = s2Ready && hasRealClientSheet && hasClientVirtualTabs && activeClientPortalMode === "supabase";
                  const disabledOpt = (opt.id !== "off" && !canEnable) || isBusy;
                  const isActive = activeSheetBridgeMode === opt.id;
                  const activeBg =
                    opt.id === "live" ? "#166534" : opt.id === "dry_run" ? "#b45309" : "#ffffff";
                  const activeFg = opt.id === "off" ? "#0f172a" : "#ffffff";
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={disabledOpt}
                      title={
                        opt.id !== "off" && !canEnable
                          ? "Requires a linked Google Client Sheet."
                          : undefined
                      }
                      onClick={() => handleSetSheetBridgeMode(opt.id, activeClientName)}
                      style={{
                        padding: "5px 10px",
                        fontSize: "12px",
                        fontWeight: 600,
                        borderRadius: "5px",
                        border: "none",
                        cursor: disabledOpt && !isBusy ? "not-allowed" : isBusy ? "wait" : "pointer",
                        background: isActive ? activeBg : "transparent",
                        color: disabledOpt && opt.id !== "off" && !isActive ? "#94a3b8" : isActive ? activeFg : "#475569",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      {activeOp?.key === `bridge_mode_${opt.id}` && (
                        <Spinner size={11} color={isActive ? activeFg : "#475569"} style={{ marginRight: 0 }} />
                      )}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>

              {activeSheetBridgeMode !== "off" && (
                <>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => handleSheetBridgeSync("inbound", false, activeClientName)}
                    style={{
                      padding: "6px 10px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#1e293b",
                      cursor: isBusy ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "bridge_inbound" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                    <span>
                      {activeSheetBridgeMode === "dry_run" ? "Preview inbound diff" : "Pull from sheet now"}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => handleSheetBridgeSync("outbound", false, activeClientName)}
                    style={{
                      padding: "6px 10px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      borderRadius: "6px",
                      border: "1px solid #93c5fd",
                      background: "#eff6ff",
                      color: "#1e40af",
                      cursor: isBusy ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "bridge_outbound" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                    <span>
                      {activeSheetBridgeMode === "dry_run" ? "Preview outbound diff" : "Push diff to sheet now"}
                    </span>
                  </button>
                </>
              )}
            </div>
          </div>

          {Array.isArray(activeSheetBridgeState?.recentLogs) && activeSheetBridgeState.recentLogs.length > 0 && (
            <div
              style={{
                marginTop: "10px",
                borderTop: "1px solid #e2e8f0",
                paddingTop: "8px",
                maxHeight: "190px",
                overflowY: "auto",
              }}
            >
              <div style={{ fontSize: "11px", fontWeight: 700, color: "#475569", marginBottom: "5px" }}>
                Recent bridge activity
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                {activeSheetBridgeState.recentLogs.slice(0, 8).map((log, idx) => (
                  <div
                    key={`${log.timestamp || idx}-${idx}`}
                    style={{
                      fontSize: "11px",
                      background: "#ffffff",
                      border: `1px solid ${log.error ? "#fecaca" : "#e2e8f0"}`,
                      borderRadius: "5px",
                      padding: "5px 8px",
                      color: log.error ? "#b91c1c" : "#334155",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                      <span>
                        <strong style={{ textTransform: "uppercase", fontSize: "10px", marginRight: "6px" }}>
                          [{log.mode === "dry_run" ? "Dry run" : log.mode || "Bridge"}]
                        </strong>
                        {log.summary}
                      </span>
                      <span style={{ color: "#64748b", fontSize: "10px" }}>
                        {formatTimestamp(log.timestamp)}
                      </span>
                    </div>
                    {Array.isArray(log.readableRows) && log.readableRows.length > 0 ? (
                      <div style={{ marginTop: "4px", display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", color: "#334155" }}>
                        {log.readableRows.slice(0, 8).map((rowItem, rIdx) => (
                          <div key={rIdx} style={{ lineHeight: 1.4 }}>
                            <strong style={{ color: "#0f172a" }}>
                              {rowItem.directionLabel} · {rowItem.tab} · {rowItem.rowLabel}:
                            </strong>{" "}
                            <span>{rowItem.changesText}</span>
                            {rowItem.moreCount > 0 && (
                              <span style={{ color: "#64748b" }}> (+{rowItem.moreCount} more)</span>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : Array.isArray(log.sampleDiffs) && log.sampleDiffs.length > 0 ? (
                      <div style={{ marginTop: "3px", fontFamily: "monospace", fontSize: "10px", color: "#475569" }}>
                        {log.sampleDiffs.slice(0, 5).map((d, dIdx) => (
                          <span key={dIdx} style={{ marginRight: "10px" }}>
                            {d.direction === "in" ? "Sheet→SB" : "SB→Sheet"} {d.tab}!{d.cell}: {JSON.stringify(d.from ?? "")} → {JSON.stringify(d.to ?? "")}
                          </span>
                        ))}
                        {log.sampleDiffs.length > 5 && <span>+{log.sampleDiffs.length - 5} more</span>}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Manual full sheet resync */}
          <div
            style={{
              marginTop: "12px",
              paddingTop: "10px",
              borderTop: "1px solid #e2e8f0",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ flex: "1 1 240px" }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#1e293b" }}>
                Manual full sheet resync
              </div>
              <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                {!hasRealClientSheet
                  ? "No Google Client Sheet is linked for this client."
                  : "Overwrite editable cells between Supabase and the paired Google Client Sheet (Google Sheet formulas remain protected)."}
              </div>
            </div>

            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={!s2Ready || !hasRealClientSheet || !hasClientVirtualTabs || isBusy}
                title={
                  !hasRealClientSheet
                    ? "No Google Client Sheet is linked for this client."
                    : "Overwrite editable cells and notes on the Google Client Sheet to match Supabase (formulas stay intact)."
                }
                onClick={() => handlePushSupabaseToSheet(activeClientName)}
                style={{
                  padding: "6px 11px",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  borderRadius: "6px",
                  border: "1px solid #93c5fd",
                  background: !s2Ready || !hasRealClientSheet || !hasClientVirtualTabs ? "#f1f5f9" : "#ffffff",
                  color: !s2Ready || !hasRealClientSheet || !hasClientVirtualTabs ? "#94a3b8" : "#1e40af",
                  cursor:
                    !s2Ready || !hasRealClientSheet || !hasClientVirtualTabs
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {activeOp?.key === "push_supabase_to_sheet" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>
                  {activeOp?.key === "push_supabase_to_sheet"
                    ? "Pushing to sheet..."
                    : "Push Supabase data to sheet"}
                </span>
              </button>
              <button
                type="button"
                disabled={!s2Ready || !hasRealClientSheet || isBusy}
                onClick={() => handleSeedClientSheet(activeClientName, hasClientVirtualTabs)}
                style={{
                  padding: "6px 11px",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: !hasRealClientSheet ? "#94a3b8" : "#1e293b",
                  cursor: !s2Ready || !hasRealClientSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {activeOp?.key === "seed_client" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>
                  {activeOp?.key === "seed_client"
                    ? "Pushing to Supabase..."
                    : "Push sheet data to Supabase"}
                </span>
              </button>
            </div>
          </div>

          <AdminSheetWindowCard
            user={user}
            clientName={activeClientName}
            clientSheetId={activeClientObj?.clientSheetId || ""}
          />
        </div>
      </div>

      {/* SECTION 4: Supabase cron scheduler */}
      <div style={cardStyle}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
              Supabase {formatCronScheduleLabel(cs?.schedule).adjective} cron scheduler
            </h2>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: "999px",
                background: activeAndRunning ? "#dcfce7" : "#fef3c7",
                color: activeAndRunning ? "#166534" : "#92400e",
              }}
            >
              {activeAndRunning ? `Active (${formatCronScheduleLabel(cs?.schedule).interval})` : "Paused"}
            </span>
            {cs?.lastWebhookReceivedAt && (
              <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                Last run: <b>{new Date(cs.lastWebhookReceivedAt).toLocaleString("en-GB")}</b>
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {(() => {
              const rawSched = String(cs?.schedule || "*/10 * * * *").trim();
              const normSched = rawSched === "*/1 * * * *" ? "* * * * *" : rawSched;
              const hasKnownOption = CLOCK_SCHEDULE_OPTIONS.some((o) => o.value === normSched);
              return (
                <select
                  aria-label="Wake-clock interval"
                  disabled={!rpcReady || isBusy}
                  value={normSched}
                  onChange={(e) => handleSetClockSchedule(e.target.value)}
                  style={{
                    padding: "6px 10px",
                    fontSize: "12px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: !rpcReady ? "#9ca3af" : "#1e293b",
                    cursor: !rpcReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  {!hasKnownOption && normSched && (
                    <option value={normSched}>{normSched}</option>
                  )}
                  {CLOCK_SCHEDULE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              );
            })()}

            <button
              type="button"
              disabled={!rpcReady || isBusy}
              onClick={handleTriggerClockNow}
              style={{
                padding: "6px 12px",
                fontSize: "12px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: !rpcReady ? "#9ca3af" : "#1e293b",
                cursor: !rpcReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              {activeOp?.key === "clock_trigger" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
              <span>{activeOp?.key === "clock_trigger" ? "Triggering..." : "Run scheduler now"}</span>
            </button>

            <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => handleSetClockEnabled(false)}
                style={{
                  padding: "5px 10px",
                  fontSize: "12px",
                  fontWeight: 600,
                  borderRadius: "5px",
                  border: "none",
                  cursor: isBusy ? "wait" : "pointer",
                  background: !clockEnabled ? "#ffffff" : "transparent",
                  color: !clockEnabled ? "#0f172a" : "#475569",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {activeOp?.key === "clock_pause" && <Spinner size={11} color="#0f172a" style={{ marginRight: 0 }} />}
                <span>Paused</span>
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => handleSetClockEnabled(true)}
                style={{
                  padding: "5px 10px",
                  fontSize: "12px",
                  fontWeight: 600,
                  borderRadius: "5px",
                  border: "none",
                  cursor: isBusy ? "wait" : "pointer",
                  background: clockEnabled ? "#166534" : "transparent",
                  color: clockEnabled ? "#ffffff" : "#475569",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {activeOp?.key === "clock_enable" && (
                  <Spinner size={11} color={clockEnabled ? "#ffffff" : "#166534"} style={{ marginRight: 0 }} />
                )}
                <span>Enabled</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
