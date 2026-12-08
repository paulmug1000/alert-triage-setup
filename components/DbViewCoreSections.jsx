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
  SYNC_BUTTONS,
  actionBtnBase,
  cardStyle,
  formatParityValue,
  formatTimestamp,
} from "./dbViewHelpers";

export default function DbViewCoreSections({ ctx }) {
  const {
    user,
    activeClientMode,
    activeClientName,
    activeClientObj,
    activeClientPortalMode,
    activeMigratedOverviewClients,
    activeOp,
    activeOverviewClients,
    activeSheetBridgeMode,
    activeSheetBridgeState,
    allClients,
    bridgedLiveClientsCount,
    formatFreqLabel,
    getEffectiveClientStatus,
    handleAmdAction,
    handleMaterialize,
    handleMigrateClient,
    handleNativeSync,
    handlePushSupabaseToSheet,
    handleSeedClientSheet,
    handleSelectClient,
    handleSetBridgeCodecMode,
    handleSetClientMode,
    handleSetMasterMode,
    handleSetSheetBridgeMode,
    handleSetStage1ReadMode,
    handleSetStage2WriteMode,
    handleSetStage3AutomatorMode,
    handleSheetBridgeSync,
    handleVerifySheetParity,
    hasClientVirtualTabs,
    hasMasterVirtualTabs,
    hasRealClientSheet,
    hasRealMasterSheet,
    hasReconVirtualTabs,
    hasVirtualTabs,
    hiddenArchivedSuspendedCount,
    isArchivedOrSuspendedClient,
    isBusy,
    isMaterialized,
    overviewClientFilter,
    parityReport,
    reconMonthTabs,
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
          {/* SECTION 1: Manage client (First main section) */}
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
                  Inspect virtual tabs, open formatted Google Sheets-style comparison views, run native Supabase syncs, and execute AMD menu actions.
                </p>
              </div>
            </div>

            {(!s2Ready || !hasVirtualTabs) && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "9px 12px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                {activeClientName} does not have virtual workbook tabs synced in Supabase yet. Run step{" "}
                <strong>1. Sync {activeClientName} Master & Recon</strong> in the Migration section below to enable inspection, comparison views, syncs, and AMD actions.
              </div>
            )}

            {/* Sub-group A: Inspectors & Formatted Comparison Sheets */}
            <div style={{ marginBottom: "14px" }}>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                Workbook inspection & formatted comparison tabs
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
                  Open relational & bridge inspector
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setRelationalInspectorTab("bridge");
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
                  Inspect Sheet Bridge projector
                </button>

                <button
                  type="button"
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

              <div style={{ marginTop: "12px", paddingTop: "10px", borderTop: "1px solid #f1f5f9", display: "flex", gap: "16px", flexWrap: "wrap", alignItems: "center" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Direct read mode:
                  </span>
                  {["legacy_grid", "shadow_entity", "pure_entity"].map((modeVal) => {
                    const isCur = (activeClientObj?.stage1ReadMode || "legacy_grid") === modeVal;
                    return (
                      <button
                        key={modeVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetStage1ReadMode?.(modeVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#dbeafe" : "#ffffff",
                          borderColor: isCur ? "#2563eb" : "#cbd5e1",
                          color: isCur ? "#1e40af" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {modeVal}
                      </button>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Direct write mode:
                  </span>
                  {["legacy_grid", "shadow_entity", "pure_entity"].map((modeVal) => {
                    const isCur = (activeClientObj?.stage2WriteMode || "legacy_grid") === modeVal;
                    return (
                      <button
                        key={modeVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetStage2WriteMode?.(modeVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#ede9fe" : "#ffffff",
                          borderColor: isCur ? "#7c3aed" : "#cbd5e1",
                          color: isCur ? "#5b21b6" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {modeVal}
                      </button>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Automator mode:
                  </span>
                  {["legacy_grid", "shadow_entity", "pure_entity"].map((modeVal) => {
                    const isCur = (activeClientObj?.stage3AutomatorMode || "legacy_grid") === modeVal;
                    return (
                      <button
                        key={modeVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetStage3AutomatorMode?.(modeVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#fef3c7" : "#ffffff",
                          borderColor: isCur ? "#d97706" : "#cbd5e1",
                          color: isCur ? "#92400e" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {modeVal}
                      </button>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Bridge codec mode:
                  </span>
                  {["legacy_virtual", "shadow", "direct_sql"].map((codecVal) => {
                    const isCur = (activeClientObj?.bridgeCodecMode || "legacy_virtual") === codecVal;
                    return (
                      <button
                        key={codecVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetBridgeCodecMode?.(codecVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#dcfce7" : "#ffffff",
                          borderColor: isCur ? "#16a34a" : "#cbd5e1",
                          color: isCur ? "#166534" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {codecVal}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Sub-group B: Comparisons & Sync Sequences */}
            <div style={{ marginBottom: "14px" }}>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                Comparisons & native syncs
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

            {/* Sub-group C: AMD Menu Actions */}
            <div>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                AMD master sheet menu actions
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

          {/* SECTION 2: Client engine overview */}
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
                  ? `Client engine overview (${visibleOverviewClients.length} of ${allClients.length} clients shown)`
                  : `Client engine overview (${visibleOverviewClients.length} of ${activeOverviewClients.length} active clients shown${hiddenArchivedSuspendedCount > 0 ? ` · ${hiddenArchivedSuspendedCount} archived/suspended hidden` : ""})`}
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
                  <option value="active_migrated">
                    {`Active migrated & selected (${activeMigratedOverviewClients.length})`}
                  </option>
                  <option value="active_all">
                    {`All active clients (${activeOverviewClients.length})`}
                  </option>
                  <option value="all">
                    {`Show all clients (${allClients.length})`}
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
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Engine mode</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Virtual workbook</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Client sheet links</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Integrations</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Auto sync (Inv / CRM / Exp)</th>
                      <th style={{ padding: "8px 10px", color: "#475569", textAlign: "right" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleOverviewClients.length === 0 && (
                      <tr>
                        <td colSpan={7} style={{ padding: "16px", textAlign: "center", color: "#64748b", fontSize: "12px" }}>
                          No matching clients for this filter. Choose &quot;Show all clients&quot; above to view archived or suspended clients.
                        </td>
                      </tr>
                    )}
                    {visibleOverviewClients.map((c) => {
                      const isSelected =
                        String(c.client_name || "").trim().toUpperCase() ===
                        String(activeClientName || "").trim().toUpperCase();
                      const effectiveStatus = getEffectiveClientStatus(c);
                      const isArchivedOrSuspended = isArchivedOrSuspendedClient(c);
                      const isSupabase = (c.master_mode || "supabase") === "supabase";
                      const isClientSupabase = (c.client_mode || "supabase") === "supabase";
                      const mTabs = c.masterTabCount || 0;
                      const rTabs = c.reconTabCount || 0;
                      const cTabs = c.clientTabCount || 0;
                      const hasTabs = mTabs + rTabs + cTabs > 0;
                      const mat = Boolean(c.materializedAt);
                      const tools = [c.accountingTool, c.crmTool].filter(Boolean).join(" · ") || "—";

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
                                  background: isSupabase ? "#dcfce7" : "#f1f5f9",
                                  color: isSupabase ? "#166534" : "#475569",
                                }}
                              >
                                {isSupabase ? "Master: Supabase" : "Master: Sheets"}
                              </span>
                              <span
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  fontSize: "10px",
                                  background: isClientSupabase ? "#dbeafe" : "#f1f5f9",
                                  color: isClientSupabase ? "#1e40af" : "#475569",
                                }}
                              >
                                {isClientSupabase
                                  ? c.sheetBridgeMode === "live"
                                    ? "Portal: Supabase + Sheet"
                                    : c.sheetBridgeMode === "dry_run"
                                      ? "Portal: Supabase (dry run)"
                                      : "Portal: Supabase"
                                  : "Portal: Sheets"}
                              </span>
                              {isClientSupabase && (c.sheetBridgeMode === "live" || c.sheetBridgeMode === "dry_run") && (() => {
                                const bState = c.sheetBridgeState || {};
                                const hasErr = Boolean(bState.lastError);
                                const hasConflict = Number(bState.recentLogs?.[0]?.conflictCount || 0) > 0;
                                if (hasErr) {
                                  return (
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
                                  );
                                }
                                if (hasConflict) {
                                  return (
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
                                  );
                                }
                                if (c.sheetBridgeMode === "live") {
                                  return (
                                    <span
                                      title={bState.lastSummary || "Sheet bridge active"}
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
                                  );
                                }
                                return null;
                              })()}
                              {c.jobsMode === "relational" && (
                                <span
                                  title={
                                    c.relationalJobsState?.lastBackfilledAt
                                      ? `Backfilled ${c.relationalJobsState.confirmedJobsCount || 0} confirmed / ${c.relationalJobsState.pipelineJobsCount || 0} pipeline jobs`
                                      : "Phase 2 relational jobs enabled"
                                  }
                                  style={{
                                    padding: "2px 7px",
                                    borderRadius: "999px",
                                    fontWeight: 600,
                                    fontSize: "10px",
                                    background: "#e0e7ff",
                                    color: "#3730a3",
                                  }}
                                >
                                  Jobs: relational
                                </span>
                              )}
                            </div>
                          </td>
                          <td style={{ padding: "8px 10px", color: hasTabs ? "#1e293b" : "#94a3b8" }}>
                            {hasTabs ? `${mTabs} master / ${rTabs} recon / ${cTabs} client` : "Not synced"}
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <span
                              style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                fontWeight: 600,
                                fontSize: "10px",
                                background: mat ? "#dcfce7" : "#f8fafc",
                                color: mat ? "#166534" : "#64748b",
                                border: mat ? "none" : "1px solid #e2e8f0",
                              }}
                            >
                              {mat ? "IMPORTRANGEs removed" : "Legacy IMPORTRANGE"}
                            </span>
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
                              {hasTabs && (
                                <>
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
                                      setInspectorInitialRole("executions");
                                      setInspectorOpen(true);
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
                                </>
                              )}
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

          {/* SECTION 3: Migration (Steps/Buttons 1-5) */}
          <div style={cardStyle}>
            <div style={{ marginBottom: "12px" }}>
              <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                Migration — {activeClientName}
              </h2>
              <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                Step-by-step migration controls for moving {activeClientName} Master, Recon, and Client Portal workbooks from Google Sheets to Supabase.
              </p>
            </div>

            {/* Step 1 Banner */}
            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px 14px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "12px",
              }}
            >
              <div>
                <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                  1. {activeClientName} Master & Recon workbook sync ({activeClientObj?.masterTabCount || 0} master / {activeClientObj?.reconTabCount || 0} recon tabs)
                </div>
                <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                  {hasRealMasterSheet
                    ? "Copies all Master & Recon tabs, values, formulas, invoices, and direct costs from Google Sheets into Supabase."
                    : "Provisioned directly in Supabase — no Google Master or Recon sheet exists to sync from."}
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleMigrateClient(activeClientName)}
                disabled={!s2Ready || !hasRealMasterSheet || isBusy}
                style={{
                  padding: "7px 14px",
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "#ffffff",
                  background: !s2Ready || !hasRealMasterSheet || isBusy ? "#94a3b8" : "#1a56db",
                  border: "none",
                  borderRadius: "6px",
                  cursor: !s2Ready || !hasRealMasterSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {activeOp?.key === "migrate" && <Spinner size={12} color="#ffffff" style={{ marginRight: 0 }} />}
                <span>
                  {activeOp?.key === "migrate"
                    ? `Syncing ${activeClientName}...`
                    : `1. Sync ${activeClientName} Master & Recon`}
                </span>
              </button>
            </div>

            {/* Step 2 & Step 3 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
                gap: "12px",
                marginBottom: "12px",
              }}
            >
              {/* Step 2 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    2. {activeClientName} Client Sheet IMPORTRANGE links
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {!hasRealClientSheet
                      ? `Provisioned directly in Supabase — no Google Client Sheet exists.`
                      : !hasRealMasterSheet
                        ? `Client Sheet is already materialized (Master runs natively in Supabase).`
                        : isMaterialized
                          ? `IMPORTRANGEs removed: ${activeClientName} Client Sheet uses direct values (original formulas backed up).`
                          : `Replaces Master Sheet IMPORTRANGE formulas on ${activeClientName} Client Sheet (with 1-click rollback).`}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasRealClientSheet || !hasRealMasterSheet || isBusy}
                    onClick={() => handleMaterialize(false, activeClientName)}
                    style={{
                      padding: "6px 11px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: isMaterialized ? "#dcfce7" : "#ffffff",
                      color: !hasRealClientSheet || !hasRealMasterSheet ? "#94a3b8" : isMaterialized ? "#166534" : "#1e293b",
                      cursor: !s2Ready || !hasRealClientSheet || !hasRealMasterSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "materialize" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                    <span>
                      {activeOp?.key === "materialize"
                        ? "Working..."
                        : isMaterialized
                          ? "Re-sync Client Sheet values"
                          : "2. Remove Master IMPORTRANGEs"}
                    </span>
                  </button>
                  {isMaterialized && hasRealClientSheet && hasRealMasterSheet && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleMaterialize(true, activeClientName)}
                      style={{
                        padding: "6px 10px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#475569",
                        cursor: isBusy ? "wait" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      {activeOp?.key === "restore_ir" && <Spinner size={11} color="#475569" style={{ marginRight: 0 }} />}
                      <span>{activeOp?.key === "restore_ir" ? "Restoring..." : "Restore IMPORTRANGEs"}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Step 3 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    3. {activeClientName} Master & Recon engine mode
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {activeClientMode === "supabase"
                      ? hasRealMasterSheet
                        ? `Active: all ${activeClientName} Master & Recon reads, writes, comparisons, and syncs run on Supabase.`
                        : `Active (Supabase-native): ${activeClientName} Master & Recon run on Supabase (no Google Master Sheet).`
                      : `Legacy: ${activeClientName} is currently reading from its Google Master & Recon sheets.`}
                  </div>
                </div>

                <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
                  <button
                    type="button"
                    disabled={!hasRealMasterSheet || isBusy}
                    title={!hasRealMasterSheet ? "No Google Master Sheet was provisioned for this client." : undefined}
                    onClick={() => handleSetMasterMode("sheet", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !hasRealMasterSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientMode === "sheet" ? "#ffffff" : "transparent",
                      color: !hasRealMasterSheet ? "#94a3b8" : activeClientMode === "sheet" ? "#0f172a" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "master_mode_sheet" && <Spinner size={11} color="#0f172a" style={{ marginRight: 0 }} />}
                    <span>{activeOp?.key === "master_mode_sheet" ? "Switching..." : "Google Sheets"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasVirtualTabs || isBusy}
                    onClick={() => handleSetMasterMode("supabase", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientMode === "supabase" ? "#166534" : "transparent",
                      color: activeClientMode === "supabase" ? "#ffffff" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "master_mode_supabase" && (
                      <Spinner size={11} color={activeClientMode === "supabase" ? "#ffffff" : "#166534"} style={{ marginRight: 0 }} />
                    )}
                    <span>{activeOp?.key === "master_mode_supabase" ? "Switching..." : "Supabase engine"}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Step 4 & Step 5 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
                gap: "12px",
              }}
            >
              {/* Step 4 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    4. {activeClientName} Client Sheet & Supabase data sync ({activeClientObj?.clientTabCount || 0} tabs)
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {!hasRealClientSheet
                      ? `Provisioned directly in Supabase (${activeClientObj?.clientTabCount || 31} virtual Client tabs seeded — no Google Client Sheet exists).`
                      : hasClientVirtualTabs
                        ? `Seeded: ${activeClientObj?.clientTabCount || 31} Client Sheet tabs & cell notes stored in Supabase.`
                        : `Copy ${activeClientName} Client Sheet tabs (values, formulas & cell notes) between Google Sheets and Supabase.`}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
                  {hasClientVirtualTabs && (
                    <button
                      type="button"
                      onClick={() => {
                        setInspectorInitialRole("client");
                        setInspectorOpen(true);
                      }}
                      style={{
                        padding: "6px 10px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        borderRadius: "6px",
                        border: "1px solid #93c5fd",
                        background: "#eff6ff",
                        color: "#1e40af",
                        cursor: "pointer",
                      }}
                    >
                      Inspect client tabs
                    </button>
                  )}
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
                      background: hasClientVirtualTabs ? "#dcfce7" : "#ffffff",
                      color: !hasRealClientSheet ? "#94a3b8" : hasClientVirtualTabs ? "#166534" : "#1e293b",
                      cursor: !s2Ready || !hasRealClientSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "seed_client" && <Spinner size={11} color="#166534" style={{ marginRight: 0 }} />}
                    <span>
                      {activeOp?.key === "seed_client"
                        ? "Pushing to Supabase..."
                        : "Push sheet data to Supabase"}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasRealClientSheet || !hasClientVirtualTabs || isBusy}
                    title={
                      !hasRealClientSheet
                        ? "No Google Client Sheet is linked for this client."
                        : !hasClientVirtualTabs
                          ? "Run Push sheet data to Supabase first so Supabase has Client data to push."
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
                </div>
              </div>

              {/* Step 5 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    5. {activeClientName} Client Portal engine mode
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {activeClientPortalMode === "supabase"
                      ? hasRealClientSheet
                        ? `Active: all ${activeClientName} Pulse Portal views, edits, and formula calculations run 100% on Supabase.`
                        : `Active (Supabase-native): ${activeClientName} Pulse Portal runs on Supabase (no Google Client Sheet).`
                      : `Legacy: ${activeClientName} Pulse Portal is currently reading and writing to its Google Client Sheet.`}
                  </div>
                </div>

                <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
                  <button
                    type="button"
                    disabled={!hasRealClientSheet || isBusy}
                    title={!hasRealClientSheet ? "No Google Client Sheet was provisioned for this client." : undefined}
                    onClick={() => handleSetClientMode("sheet", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !hasRealClientSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientPortalMode === "sheet" ? "#ffffff" : "transparent",
                      color: !hasRealClientSheet ? "#94a3b8" : activeClientPortalMode === "sheet" ? "#0f172a" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "client_mode_sheet" && <Spinner size={11} color="#0f172a" style={{ marginRight: 0 }} />}
                    <span>{activeOp?.key === "client_mode_sheet" ? "Switching..." : "Google Sheets"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasClientVirtualTabs || isBusy}
                    onClick={() => handleSetClientMode("supabase", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !s2Ready || !hasClientVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientPortalMode === "supabase" ? "#1e40af" : "transparent",
                      color: activeClientPortalMode === "supabase" ? "#ffffff" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "client_mode_supabase" && (
                      <Spinner size={11} color={activeClientPortalMode === "supabase" ? "#ffffff" : "#1e40af"} style={{ marginRight: 0 }} />
                    )}
                    <span>{activeOp?.key === "client_mode_supabase" ? "Switching..." : "Supabase engine"}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Step 6: Bidirectional Google Sheet bridge */}
            <div
              style={{
                marginTop: "12px",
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
                      6. {activeClientName} Google Sheet bidirectional bridge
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
                      : activeClientPortalMode !== "supabase" || !hasClientVirtualTabs
                        ? "Requires Step 4 (Push sheet data to Supabase) and Step 5 (Supabase engine) to be active before enabling."
                        : activeSheetBridgeMode === "live"
                          ? `Supabase-primary with automatic 3-way cell sync to and from ${activeClientName}'s editable Google Client Sheet (Drive v${activeSheetBridgeState?.lastSyncedDriveVersion || "?"}).`
                          : activeSheetBridgeMode === "dry_run"
                            ? `Logs exact outbound cell diffs without writing to ${activeClientName}'s Google Sheet (Drive v${activeSheetBridgeState?.lastSyncedDriveVersion || "?"}).`
                            : "Turn on Dry run first to preview diffs safely, then Live sync when verified."}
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
                              ? "Requires Step 4 (Push sheet data to Supabase), Step 5 (Supabase engine), and a linked Google Client Sheet."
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

              <div style={{ marginTop: "12px", paddingTop: "10px", borderTop: "1px solid #f1f5f9", display: "flex", gap: "16px", flexWrap: "wrap", alignItems: "center" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Direct read mode:
                  </span>
                  {["legacy_grid", "shadow_entity", "pure_entity"].map((modeVal) => {
                    const isCur = (activeClientObj?.stage1ReadMode || "legacy_grid") === modeVal;
                    return (
                      <button
                        key={modeVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetStage1ReadMode?.(modeVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#dbeafe" : "#ffffff",
                          borderColor: isCur ? "#2563eb" : "#cbd5e1",
                          color: isCur ? "#1e40af" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {modeVal}
                      </button>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Direct write mode:
                  </span>
                  {["legacy_grid", "shadow_entity", "pure_entity"].map((modeVal) => {
                    const isCur = (activeClientObj?.stage2WriteMode || "legacy_grid") === modeVal;
                    return (
                      <button
                        key={modeVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetStage2WriteMode?.(modeVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#ede9fe" : "#ffffff",
                          borderColor: isCur ? "#7c3aed" : "#cbd5e1",
                          color: isCur ? "#5b21b6" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {modeVal}
                      </button>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Automator mode:
                  </span>
                  {["legacy_grid", "shadow_entity", "pure_entity"].map((modeVal) => {
                    const isCur = (activeClientObj?.stage3AutomatorMode || "legacy_grid") === modeVal;
                    return (
                      <button
                        key={modeVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetStage3AutomatorMode?.(modeVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#fef3c7" : "#ffffff",
                          borderColor: isCur ? "#d97706" : "#cbd5e1",
                          color: isCur ? "#92400e" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {modeVal}
                      </button>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569" }}>
                    Bridge codec mode:
                  </span>
                  {["legacy_virtual", "shadow", "direct_sql"].map((codecVal) => {
                    const isCur = (activeClientObj?.bridgeCodecMode || "legacy_virtual") === codecVal;
                    return (
                      <button
                        key={codecVal}
                        type="button"
                        disabled={!s2Ready || isBusy || isCur}
                        onClick={() => handleSetBridgeCodecMode?.(codecVal)}
                        style={{
                          ...actionBtnBase,
                          padding: "4px 8px",
                          fontSize: "11px",
                          background: isCur ? "#dcfce7" : "#ffffff",
                          borderColor: isCur ? "#16a34a" : "#cbd5e1",
                          color: isCur ? "#166534" : "#334155",
                          cursor: !s2Ready || isBusy || isCur ? "default" : "pointer",
                        }}
                      >
                        {codecVal}
                      </button>
                    );
                  })}
                </div>
              </div>

              <AdminSheetWindowCard
                user={user}
                clientName={activeClientName}
                clientSheetId={activeClientObj?.clientSheetId || ""}
              />
            </div>
          </div>

    </>
  );
}
