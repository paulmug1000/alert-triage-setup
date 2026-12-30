// Split surface component from components/ReportingTab.jsx — verbatim extraction (no logic changes).
import React from "react";
import { CHART_SPEAKER_NOTE_CODES } from "../../config/mgmtRepChartCodes";
import ReportStyleEditorModal from "../ReportStyleEditorModal";
import Spinner from "../Spinner";
import { toSafeExternalHref } from "../../utils/helpers";

export default function ReportingTabSurfaceSection({
  FlagIcon,
  actionInProgress,
  activeSlideNumber,
  addingBudgetCategory,
  batchDraftProgress,
  chartRefs,
  clientStatuses,
  clients,
  configuredCount,
  copiedChartCode,
  copiedClient,
  defaultReportMonthKey,
  editingRef,
  emailForm,
  emailModalClient,
  emailSaving,
  error,
  formatMonthKey,
  generatingSlideNum,
  handleAddZeroBudgetCategories,
  handleApplyNarrativeToDeck,
  handleApplySuggestedOverheadItems,
  handleCancelAction,
  handleConfirmOverheadExpenses,
  handleCopyReportUrl,
  handleDeleteChartRef,
  handleDraftAllSlides,
  handleDraftSingleSlide,
  handleRunBatchAction,
  handleSaveChartRef,
  handleSaveEmailTemplate,
  handleSaveNarrativeDrafts,
  handleToggleOverheadRow,
  handleToggleSlideFlag,
  handleUncheckDeliveryOverheadItems,
  handleUpdateSlideLocalField,
  isOverridden,
  loading,
  narrativeApplying,
  narrativeDirty,
  narrativeError,
  narrativeLoading,
  narrativeModalClient,
  narrativeSaving,
  narrativeWorkbench,
  openEmailModal,
  openNarrativeModal,
  openOverheadModal,
  openReportPreviewModal,
  overheadConfirming,
  overheadData,
  overheadError,
  overheadLoading,
  overheadModalClient,
  overheadPreviewing,
  refDeletingCode,
  refSaving,
  refsModalTab,
  reportMonthLabel,
  reportPreviewClient,
  reportPreviewData,
  reportPreviewError,
  reportPreviewLoading,
  reportPreviewTab,
  runProgress,
  selectedClients,
  selectedReportMonthKey,
  setActiveSlideNumber,
  setCopiedChartCode,
  setEditingRef,
  setEmailForm,
  setEmailModalClient,
  setNarrativeError,
  setNarrativeModalClient,
  setOverheadModalClient,
  setRefsModalTab,
  setReportPreviewClient,
  setReportPreviewTab,
  setRunProgress,
  setSelectedReportMonthKey,
  setShowChartRefsModal,
  setShowConfiguredOnly,
  setShowLogModal,
  setShowStyleEditorModal,
  setZoomedSlidePreview,
  shiftMonthKey,
  showChartRefsModal,
  showConfiguredOnly,
  showLogModal,
  showStyleEditorModal,
  toggleClientSelection,
  toggleSelectAll,
  visibleClients,
  zoomedSlidePreview,
}) {
  return (
    <div style={{ padding: "10px 0 40px" }}>
      {/* ── HEADER CARD ────────────────────────────────────────────────────────── */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "10px",
        padding: "20px 24px",
        marginBottom: "20px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.04)"
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "16px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", marginBottom: "4px" }}>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>
                Reporting
              </h1>

              {/* Month selector pill */}
              <div style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "2px",
                background: "#f8fafc",
                padding: "2px 6px",
                borderRadius: "8px",
                border: "1px solid #e2e8f0"
              }}>
                <button
                  type="button"
                  onClick={() => setSelectedReportMonthKey(prev => shiftMonthKey(prev, -1))}
                  title="Previous report month"
                  aria-label="Previous report month"
                  style={{
                    background: "transparent",
                    border: "none",
                    borderRadius: "4px",
                    width: "24px",
                    height: "24px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                    color: "#475569",
                    padding: 0
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = "#e2e8f0"}
                  onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="15 18 9 12 15 6"></polyline>
                  </svg>
                </button>

                <div style={{ display: "flex", alignItems: "center", gap: "6px", padding: "0 6px" }}>
                  <span style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap" }}>
                    Report covers: {reportMonthLabel}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setSelectedReportMonthKey(prev => shiftMonthKey(prev, 1))}
                  title="Next report month"
                  aria-label="Next report month"
                  style={{
                    background: "transparent",
                    border: "none",
                    borderRadius: "4px",
                    width: "24px",
                    height: "24px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                    color: "#475569",
                    padding: 0
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = "#e2e8f0"}
                  onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
              </div>

              {isOverridden && (
                <button
                  type="button"
                  onClick={() => setSelectedReportMonthKey(defaultReportMonthKey)}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#2563eb",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                    textDecoration: "underline",
                    padding: "2px 4px"
                  }}
                >
                  Reset to default ({formatMonthKey(defaultReportMonthKey)})
                </button>
              )}
            </div>
            <p style={{ margin: 0, fontSize: "13px", color: "#64748b" }}>
              Managing monthly reporting presentation decks plus month-end email drafting.
            </p>
          </div>

          {/* Quick auxiliary controls */}
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              onClick={() => setShowLogModal(true)}
              style={{
                padding: "7px 12px",
                fontSize: "12px",
                fontWeight: 600,
                color: "#334155",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer"
              }}
            >
              Reports log
            </button>
            <button
              onClick={() => setShowChartRefsModal(true)}
              style={{
                padding: "7px 12px",
                fontSize: "12px",
                fontWeight: 600,
                color: "#334155",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer"
              }}
            >
              Chart references
            </button>
            <button
              type="button"
              onClick={() => setShowStyleEditorModal(true)}
              style={{
                padding: "7px 12px",
                fontSize: "12px",
                fontWeight: 600,
                color: "#334155",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer"
              }}
            >
              Table formatting
            </button>
          </div>
        </div>

        {/* Action Toolbar */}
        <div style={{
          marginTop: "18px",
          paddingTop: "16px",
          borderTop: "1px solid #f1f5f9",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px"
        }}>
          {/* Main Action Buttons (strictly Sentence Case) */}
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <button
              disabled={actionInProgress !== null || selectedClients.size === 0}
              onClick={() => handleRunBatchAction("GENERATE")}
              style={{
                padding: "8px 16px",
                background: actionInProgress === "GENERATE" ? "#93c5fd" : "#0066cc",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: actionInProgress !== null || selectedClients.size === 0 ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
              }}
            >
              {actionInProgress === "GENERATE" && <Spinner size="14px" color="#ffffff" />}
              <span>Create report(s)</span>
            </button>

            <button
              disabled={actionInProgress !== null || selectedClients.size === 0}
              onClick={() => handleRunBatchAction("UPDATE")}
              style={{
                padding: "8px 16px",
                background: "#ffffff",
                color: "#0369a1",
                border: "1px solid #0284c7",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: actionInProgress !== null || selectedClients.size === 0 ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px"
              }}
            >
              {actionInProgress === "UPDATE" && <Spinner size="14px" color="#0369a1" />}
              <span>Update report(s)</span>
            </button>

            <button
              disabled={actionInProgress !== null || selectedClients.size === 0}
              onClick={() => handleRunBatchAction("EMAIL")}
              style={{
                padding: "8px 16px",
                background: "#ffffff",
                color: "#334155",
                border: "1px solid #94a3b8",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: actionInProgress !== null || selectedClients.size === 0 ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px"
              }}
            >
              {actionInProgress === "EMAIL" && <Spinner size="14px" color="#334155" />}
              <span>Draft emails</span>
            </button>

            {actionInProgress && (
              <button
                type="button"
                onClick={handleCancelAction}
                style={{
                  padding: "8px 16px",
                  background: "#dc2626",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="4" y="4" width="16" height="16" rx="2" ry="2" />
                </svg>
                <span>Stop task</span>
              </button>
            )}
          </div>

          {/* Filter & selection controls */}
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            <label style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "12px",
              color: "#475569",
              cursor: "pointer",
              userSelect: "none"
            }}>
              <input
                type="checkbox"
                checked={showConfiguredOnly}
                onChange={(e) => setShowConfiguredOnly(e.target.checked)}
                style={{ cursor: "pointer" }}
              />
              <span>Show configured decks only ({configuredCount})</span>
            </label>

            <span style={{ fontSize: "12px", color: "#64748b" }}>
              {selectedClients.size} of {visibleClients.length} selected
            </span>
            <button
              onClick={toggleSelectAll}
              style={{
                padding: "6px 10px",
                background: "none",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "12px",
                color: "#334155",
                cursor: "pointer"
              }}
            >
              {visibleClients.length > 0 && visibleClients.every(c => selectedClients.has(c.clientName)) ? "Deselect all" : "Select all"}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div style={{
          marginBottom: "16px",
          padding: "10px 16px",
          borderRadius: "8px",
          fontSize: "13px",
          backgroundColor: "#fef2f2",
          border: "1px solid #fecaca",
          color: "#991b1b"
        }}>
          {error}
        </div>
      )}

      {/* ── DETAILED EXECUTION PROGRESS PANEL ──────────────────────────────────── */}
      {runProgress && (
        <div style={{
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRadius: "10px",
          padding: "18px 20px",
          marginBottom: "18px",
          boxShadow: "0 2px 6px rgba(15, 23, 42, 0.06)"
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px", marginBottom: "10px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              {runProgress.isRunning && <Spinner size="16px" color="#0284c7" />}
              <span style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                {runProgress.mode === "GENERATE"
                  ? "Generating new management reports"
                  : (runProgress.mode === "UPDATE" ? "Updating existing decks" : "Drafting end of month emails")}
              </span>
              <span style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: "999px",
                background: "#f1f5f9",
                color: "#334155"
              }}>
                Client {runProgress.currentClientIdx + 1} of {runProgress.totalClients}: {runProgress.currentClientName}
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ fontSize: "12px", fontWeight: 600, color: "#475569", fontFamily: "monospace" }}>
                Elapsed: {Math.floor((runProgress.elapsedSec || 0) / 60)}:{String((runProgress.elapsedSec || 0) % 60).padStart(2, "0")}
              </span>
              <span style={{ fontSize: "13px", fontWeight: 700, color: "#0284c7" }}>
                {runProgress.overallPercent || 0}%
              </span>
              {!runProgress.isRunning && (
                <button
                  type="button"
                  onClick={() => setRunProgress(null)}
                  style={{
                    background: "none",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "2px 8px",
                    fontSize: "11px",
                    color: "#64748b",
                    cursor: "pointer"
                  }}
                >
                  Dismiss
                </button>
              )}
            </div>
          </div>

          {/* Progress Bar */}
          <div style={{
            width: "100%",
            height: "8px",
            background: "#f1f5f9",
            borderRadius: "999px",
            overflow: "hidden",
            marginBottom: "10px"
          }}>
            <div style={{
              width: `${Math.min(100, Math.max(0, runProgress.overallPercent || 0))}%`,
              height: "100%",
              background: runProgress.isRunning ? "linear-gradient(90deg, #0284c7, #2563eb)" : "#16a34a",
              transition: "width 0.4s ease"
            }} />
          </div>

          {/* Live Sub-step Ticker */}
          <div style={{
            fontSize: "12px",
            color: "#0369a1",
            fontWeight: 600,
            background: "#f0f9ff",
            border: "1px solid #bae6fd",
            borderRadius: "6px",
            padding: "7px 12px",
            marginBottom: "14px",
            display: "flex",
            alignItems: "center",
            gap: "8px"
          }}>
            <span style={{ display: "inline-block", width: "6px", height: "6px", borderRadius: "50%", background: runProgress.isRunning ? "#0284c7" : "#16a34a", flexShrink: 0 }} />
            <span>{runProgress.subStepLabel}</span>
          </div>

          {/* Step-by-step Stages Grid */}
          <div style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "10px",
            marginBottom: "12px"
          }}>
            {(runProgress.stages || []).map((st, idx) => {
              const isDone = st.status === "done";
              const isRunning = st.status === "running";
              const isErr = st.status === "error";
              return (
                <div
                  key={st.id || idx}
                  style={{
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: `1px solid ${isRunning ? "#38bdf8" : (isDone ? "#bbf7d0" : (isErr ? "#fecaca" : "#e2e8f0"))}`,
                    background: isRunning ? "#f0f9ff" : (isDone ? "#f0fdf4" : (isErr ? "#fef2f2" : "#f8fafc"))
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                    {isRunning ? (
                      <Spinner size="12px" color="#0284c7" />
                    ) : isDone ? (
                      <span style={{ color: "#16a34a", fontWeight: 700, fontSize: "13px" }}>✓</span>
                    ) : isErr ? (
                      <span style={{ color: "#dc2626", fontWeight: 700, fontSize: "13px" }}>✕</span>
                    ) : (
                      <span style={{ color: "#94a3b8", fontSize: "12px" }}>○</span>
                    )}
                    <span style={{
                      fontSize: "12px",
                      fontWeight: 700,
                      color: isRunning ? "#0369a1" : (isDone ? "#15803d" : (isErr ? "#b91c1c" : "#475569"))
                    }}>
                      {st.title}
                    </span>
                  </div>
                  <div style={{ fontSize: "11px", color: "#64748b", lineHeight: 1.35 }}>
                    {st.detail}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Compact Live Activity Feed */}
          {runProgress.logs && runProgress.logs.length > 0 && (
            <div style={{
              maxHeight: "110px",
              overflowY: "auto",
              background: "#0f172a",
              color: "#e2e8f0",
              borderRadius: "6px",
              padding: "8px 12px",
              fontFamily: "monospace",
              fontSize: "11px",
              lineHeight: 1.5
            }}>
              {runProgress.logs.map((logItem, lIdx) => (
                <div
                  key={lIdx}
                  style={{
                    color: logItem.type === "error" ? "#fca5a5" : (logItem.type === "success" ? "#86efac" : (logItem.type === "warning" ? "#fde047" : "#cbd5e1"))
                  }}
                >
                  <span style={{ color: "#64748b", marginRight: "8px" }}>[{logItem.time}]</span>
                  <span>{logItem.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── CLIENT TABLE ───────────────────────────────────────────────────────── */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "10px",
        overflow: "hidden",
        boxShadow: "0 1px 3px rgba(0,0,0,0.04)"
      }}>
        {loading ? (
          <div style={{ padding: "40px", textAlign: "center", color: "#64748b" }}>
            <Spinner size="24px" />
            <div style={{ marginTop: "10px", fontSize: "13px" }}>Loading reporting clients and configurations...</div>
          </div>
        ) : visibleClients.length === 0 ? (
          <div style={{ padding: "40px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
            {showConfiguredOnly
              ? "No clients with configured decks found. Uncheck 'Show configured decks only' to view all clients."
              : "No clients found."}
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "13px" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", fontWeight: 600 }}>
                  <th style={{ padding: "12px 16px", width: "40px" }}>
                    <input
                      type="checkbox"
                      checked={visibleClients.length > 0 && visibleClients.every(c => selectedClients.has(c.clientName))}
                      onChange={toggleSelectAll}
                      style={{ cursor: "pointer" }}
                    />
                  </th>
                  <th style={{ padding: "12px 16px" }}>Client</th>
                  <th style={{ padding: "12px 16px" }}>Latest report</th>
                  <th style={{ padding: "12px 16px" }}>Overhead expenses</th>
                  <th style={{ padding: "12px 16px" }}>Narrative</th>
                  <th style={{ padding: "12px 16px" }}>Quick links</th>
                  <th style={{ padding: "12px 16px" }}>Email template</th>
                  <th style={{ padding: "12px 16px" }}>Execution status</th>
                </tr>
              </thead>
              <tbody>
                {visibleClients.map(client => {
                  const isChecked = selectedClients.has(client.clientName);
                  const statusInfo = clientStatuses[client.clientName];
                  const latestReport = client.latestReport;
                  const activeReportUrl = statusInfo?.reportUrl || latestReport?.reportUrl || "";

                  return (
                    <tr
                      key={client.clientName}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        backgroundColor: isChecked ? "#f0fdf4" : "transparent",
                        transition: "background-color 0.15s ease"
                      }}
                    >
                      {/* Checkbox */}
                      <td style={{ padding: "12px 16px" }}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleClientSelection(client.clientName)}
                          style={{ cursor: "pointer" }}
                        />
                      </td>

                      {/* Client Name */}
                      <td style={{ padding: "12px 16px" }}>
                        <div style={{ fontWeight: 600, color: "#0f172a" }}>
                          {client.clientName}
                        </div>
                      </td>

                      {/* Latest Report */}
                      <td style={{ padding: "12px 16px" }}>
                        {activeReportUrl ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              <a
                                href={toSafeExternalHref(activeReportUrl) || "#"}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px",
                                  padding: "3px 8px",
                                  background: "#f0fdf4",
                                  color: "#15803d",
                                  border: "1px solid #bbf7d0",
                                  borderRadius: "4px",
                                  fontSize: "12px",
                                  fontWeight: 600,
                                  textDecoration: "none",
                                  width: "fit-content"
                                }}
                              >
                                <span>Open deck</span>
                                <span style={{ fontSize: "10px" }}>↗</span>
                              </a>
                              <button
                                type="button"
                                onClick={() => handleCopyReportUrl(client.clientName, activeReportUrl)}
                                title="Copy latest report link"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px",
                                  padding: "3px 8px",
                                  background: copiedClient === client.clientName ? "#f0fdf4" : "#f8fafc",
                                  color: copiedClient === client.clientName ? "#15803d" : "#475569",
                                  border: `1px solid ${copiedClient === client.clientName ? "#bbf7d0" : "#cbd5e1"}`,
                                  borderRadius: "4px",
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  cursor: "pointer"
                                }}
                              >
                                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                                </svg>
                                <span>{copiedClient === client.clientName ? "Copied" : "Copy link"}</span>
                              </button>
                              {(() => {
                                const isUpdatingThisClient = actionInProgress === "UPDATE" && runProgress?.currentClientName === client.clientName;
                                return (
                                  <button
                                    type="button"
                                    disabled={actionInProgress !== null}
                                    onClick={() => handleRunBatchAction("UPDATE", [client])}
                                    title={`Run deck update for ${client.clientName}`}
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "4px",
                                      padding: "3px 8px",
                                      background: isUpdatingThisClient ? "#e0f2fe" : "#ffffff",
                                      color: "#0369a1",
                                      border: "1px solid #0284c7",
                                      borderRadius: "4px",
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      cursor: actionInProgress !== null ? "not-allowed" : "pointer",
                                      opacity: actionInProgress !== null && !isUpdatingThisClient ? 0.55 : 1
                                    }}
                                  >
                                    {isUpdatingThisClient && <Spinner size="10px" color="#0369a1" />}
                                    <span>Update</span>
                                  </button>
                                );
                              })()}
                            </div>
                            {latestReport?.month && (
                              <span style={{
                                fontSize: "11px",
                                color: latestReport.month === selectedReportMonthKey ? "#16a34a" : "#64748b",
                                fontWeight: latestReport.month === selectedReportMonthKey ? 600 : 400
                              }}>
                                {latestReport.month === selectedReportMonthKey
                                  ? `${formatMonthKey(latestReport.month)}`
                                  : `Last run: ${formatMonthKey(latestReport.month)}`}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: "#94a3b8", fontSize: "12px" }}>None yet</span>
                        )}
                      </td>

                      {/* Overhead Expenses */}
                      <td style={{ padding: "12px 16px" }}>
                        {(() => {
                          const finalisedIso = client.overheadFinalisedByMonth?.[selectedReportMonthKey]
                            || (client.isOverheadFinalised ? client.overheadFinalisedAt : null);
                          const isFinalisedForMonth = Boolean(finalisedIso);
                          const formattedFinalisedTime = finalisedIso
                            ? new Date(finalisedIso).toLocaleString("en-GB", {
                              day: "2-digit",
                              month: "short",
                              hour: "2-digit",
                              minute: "2-digit"
                            })
                            : "";

                          return (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <button
                                type="button"
                                disabled={!client.clientId && !client.clientName}
                                onClick={() => openOverheadModal(client)}
                                style={{
                                  background: "#f8fafc",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "4px",
                                  padding: "4px 10px",
                                  fontSize: "12px",
                                  fontWeight: 600,
                                  color: (!client.clientId && !client.clientName) ? "#94a3b8" : "#334155",
                                  cursor: (!client.clientId && !client.clientName) ? "not-allowed" : "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px"
                                }}
                              >
                                <span>Manage</span>
                              </button>

                              {isFinalisedForMonth && (
                                <span
                                  title={formattedFinalisedTime ? `Finalised for ${reportMonthLabel} (${formattedFinalisedTime})` : `Finalised for ${reportMonthLabel}`}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "4px",
                                    padding: "3px 8px",
                                    borderRadius: "999px",
                                    background: "#f0fdf4",
                                    border: "1px solid #bbf7d0",
                                    color: "#15803d",
                                    fontSize: "11px",
                                    fontWeight: 600
                                  }}
                                >
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="20 6 9 17 4 12" />
                                  </svg>
                                  <span>Finalised</span>
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </td>

                      {/* Narrative */}
                      <td style={{ padding: "12px 16px" }}>
                        {(() => {
                          const narInfo = client.narrativeStatusByMonth?.[selectedReportMonthKey] || client.narrativeStatusForMonth || null;
                          const narStatus = narInfo?.status || null;
                          const canOpenNarrative = Boolean(activeReportUrl || client.folderUrl || client.hasDeckConfigured);
                          const formattedNarTime = narInfo?.updatedAt
                            ? new Date(narInfo.updatedAt).toLocaleString("en-GB", {
                              day: "2-digit",
                              month: "short",
                              hour: "2-digit",
                              minute: "2-digit"
                            })
                            : "";

                          return (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <button
                                type="button"
                                disabled={!canOpenNarrative}
                                onClick={() => openNarrativeModal(client)}
                                style={{
                                  background: "#f8fafc",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "4px",
                                  padding: "4px 10px",
                                  fontSize: "12px",
                                  fontWeight: 600,
                                  color: !canOpenNarrative ? "#94a3b8" : "#334155",
                                  cursor: !canOpenNarrative ? "not-allowed" : "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "5px"
                                }}
                              >
                                <span>Draft / review</span>
                              </button>

                              {narStatus === "applied" && (
                                <span
                                  title={formattedNarTime ? `Applied to deck for ${reportMonthLabel} (${formattedNarTime})` : `Applied to deck for ${reportMonthLabel}`}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "4px",
                                    padding: "3px 8px",
                                    borderRadius: "999px",
                                    background: "#f0fdf4",
                                    border: "1px solid #bbf7d0",
                                    color: "#15803d",
                                    fontSize: "11px",
                                    fontWeight: 600
                                  }}
                                >
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="20 6 9 17 4 12" />
                                  </svg>
                                  <span>Applied</span>
                                </span>
                              )}

                              {narStatus === "drafted" && (
                                <span
                                  title={formattedNarTime ? `Draft saved for ${reportMonthLabel} (${formattedNarTime})` : `Draft saved for ${reportMonthLabel}`}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "4px",
                                    padding: "3px 8px",
                                    borderRadius: "999px",
                                    background: "#eff6ff",
                                    border: "1px solid #bfdbfe",
                                    color: "#1d4ed8",
                                    fontSize: "11px",
                                    fontWeight: 600
                                  }}
                                >
                                  <span>
                                    Drafted{narInfo?.draftedCount ? ` (${narInfo.draftedCount}/${narInfo.totalSlides || narInfo.draftedCount})` : ""}
                                  </span>
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </td>

                      {/* Quick Links */}
                      <td style={{ padding: "12px 16px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "12px", flexWrap: "wrap" }}>
                          {Boolean(client.clientId || client.clientName) && (
                            <button
                              type="button"
                              onClick={() => openReportPreviewModal(client)}
                              style={{
                                background: "#eff6ff",
                                border: "1px solid #bfdbfe",
                                borderRadius: "4px",
                                padding: "3px 8px",
                                fontSize: "12px",
                                fontWeight: 600,
                                color: "#1d4ed8",
                                cursor: "pointer"
                              }}
                            >
                              Preview report
                            </button>
                          )}
                          {client.folderUrl && (
                            <a
                              href={toSafeExternalHref(client.folderUrl) || "#"}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ color: "#0284c7", textDecoration: "none" }}
                            >
                              Reports folder
                            </a>
                          )}
                        </div>
                      </td>

                      {/* Email Template Preview / Edit Trigger */}
                      <td style={{ padding: "12px 16px" }}>
                        <button
                          onClick={() => openEmailModal(client)}
                          style={{
                            background: "none",
                            border: "1px solid #e2e8f0",
                            borderRadius: "4px",
                            padding: "4px 8px",
                            fontSize: "12px",
                            color: client.emailTo ? "#0f172a" : "#94a3b8",
                            cursor: "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px"
                          }}
                        >
                          <span>{client.emailTo ? "Edit email" : "Configure"}</span>
                        </button>
                      </td>

                      {/* Execution Status */}
                      <td style={{ padding: "12px 16px", minWidth: "220px" }}>
                        {statusInfo ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                            <div style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "5px",
                              fontSize: "12px",
                              fontWeight: 600,
                              padding: "3px 8px",
                              borderRadius: "4px",
                              width: "fit-content",
                              background: statusInfo.status === "success" ? "#f0fdf4" : (statusInfo.status === "error" ? "#fef2f2" : (statusInfo.status === "cancelled" ? "#fffbeb" : "#f1f5f9")),
                              color: statusInfo.status === "success" ? "#15803d" : (statusInfo.status === "error" ? "#b91c1c" : (statusInfo.status === "cancelled" ? "#b45309" : "#0284c7"))
                            }}>
                              {statusInfo.status === "running" && <Spinner size="12px" />}
                              <span>{statusInfo.message}</span>
                              {statusInfo.status === "running" && typeof statusInfo.percent === "number" && (
                                <span style={{ marginLeft: "4px", fontWeight: 700 }}>({statusInfo.percent}%)</span>
                              )}
                            </div>
                            {statusInfo.status === "running" && typeof statusInfo.percent === "number" && (
                              <div style={{ width: "100%", maxWidth: "220px", height: "4px", background: "#e2e8f0", borderRadius: "999px", overflow: "hidden" }}>
                                <div style={{ width: `${Math.min(100, Math.max(0, statusInfo.percent))}%`, height: "100%", background: "#0284c7", transition: "width 0.4s ease" }} />
                              </div>
                            )}
                            {statusInfo.completedAt && (
                              <div style={{ fontSize: "11px", fontWeight: 600, color: "#475569" }}>
                                Completed at {statusInfo.completedAt}
                              </div>
                            )}
                            {statusInfo.subDetail && (
                              <div style={{ fontSize: "11px", color: statusInfo.status === "error" ? "#b91c1c" : "#64748b", maxWidth: "260px", lineHeight: 1.3 }}>
                                {statusInfo.subDetail}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: "#94a3b8", fontSize: "12px" }}>Ready</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── EMAIL TEMPLATE MODAL ──────────────────────────────────────────────── */}
      {emailModalClient && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(0,0,0,0.5)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "10px",
            width: "100%",
            maxWidth: "560px",
            padding: "24px",
            boxShadow: "0 10px 25px rgba(0,0,0,0.15)"
          }}>
            <h2 style={{ margin: "0 0 16px", fontSize: "18px", fontWeight: 700, color: "#0f172a" }}>
              Email template: {emailModalClient.clientName}
            </h2>

            <div style={{ marginBottom: "12px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                Send to (comma-separated email addresses):
              </label>
              <input
                type="text"
                value={emailForm.to}
                onChange={(e) => setEmailForm({ ...emailForm, to: e.target.value })}
                placeholder="name@example.com"
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  fontSize: "13px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  boxSizing: "border-box"
                }}
              />
            </div>

            <div style={{ marginBottom: "12px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                Subject line:
              </label>
              <input
                type="text"
                value={emailForm.subj}
                onChange={(e) => setEmailForm({ ...emailForm, subj: e.target.value })}
                placeholder="End of month queries"
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  fontSize: "13px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  boxSizing: "border-box"
                }}
              />
            </div>

            <div style={{ marginBottom: "20px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                Email body:
              </label>
              <textarea
                rows={7}
                value={emailForm.body}
                onChange={(e) => setEmailForm({ ...emailForm, body: e.target.value })}
                placeholder="Hi..."
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  fontSize: "13px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  boxSizing: "border-box",
                  fontFamily: "inherit",
                  resize: "vertical"
                }}
              />
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button
                onClick={() => setEmailModalClient(null)}
                style={{
                  padding: "8px 16px",
                  background: "none",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: "13px",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                disabled={emailSaving}
                onClick={handleSaveEmailTemplate}
                style={{
                  padding: "8px 16px",
                  background: "#0066cc",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: emailSaving ? "default" : "pointer"
                }}
              >
                {emailSaving ? "Saving..." : "Save template"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── REPORTS LOG MODAL ─────────────────────────────────────────────────── */}
      {showLogModal && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(0,0,0,0.5)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "10px",
            width: "100%",
            maxWidth: "760px",
            maxHeight: "min(85vh, 100%)",
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 10px 25px rgba(0,0,0,0.15)",
            overflow: "hidden"
          }}>
            <div style={{ padding: "18px 24px", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h2 style={{ margin: 0, fontSize: "18px", fontWeight: 700, color: "#0f172a" }}>
                Historical reports log
              </h2>
              <button
                onClick={() => setShowLogModal(false)}
                style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}
              >
                ✕
              </button>
            </div>

            <div style={{ padding: "20px 24px", overflowY: "auto", flex: 1 }}>
              <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "13px" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                    <th style={{ padding: "10px 12px" }}>Client</th>
                    <th style={{ padding: "10px 12px" }}>Month</th>
                    <th style={{ padding: "10px 12px" }}>Report presentation</th>
                    <th style={{ padding: "10px 12px" }}>Logged date</th>
                  </tr>
                </thead>
                <tbody>
                  {clients.flatMap(c => (c.reportHistory || []).map(h => ({ clientName: c.clientName, ...h }))).length === 0 ? (
                    <tr>
                      <td colSpan={4} style={{ padding: "24px", textAlign: "center", color: "#94a3b8" }}>
                        No generated reports recorded in log yet.
                      </td>
                    </tr>
                  ) : (
                    clients.flatMap(c => (c.reportHistory || []).map(h => ({ clientName: c.clientName, ...h }))).map((item, idx) => (
                      <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "10px 12px", fontWeight: 600 }}>{item.clientName}</td>
                        <td style={{ padding: "10px 12px" }}>{item.month}</td>
                        <td style={{ padding: "10px 12px" }}>
                          <a href={toSafeExternalHref(item.reportUrl) || "#"} target="_blank" rel="noopener noreferrer" style={{ color: "#0066cc", textDecoration: "none" }}>
                            {item.reportName || "Open presentation"} ↗
                          </a>
                        </td>
                        <td style={{ padding: "10px 12px", color: "#64748b", fontSize: "12px" }}>
                          {item.createdAt ? new Date(item.createdAt).toLocaleDateString("en-GB") : "-"}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div style={{ padding: "14px 24px", borderTop: "1px solid #e2e8f0", textAlign: "right" }}>
              <button
                onClick={() => setShowLogModal(false)}
                style={{ padding: "7px 16px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "13px", cursor: "pointer" }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── CHART REFERENCES MODAL ────────────────────────────────────────────── */}
      {showChartRefsModal && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(0,0,0,0.5)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "10px",
            width: "100%",
            maxWidth: "680px",
            maxHeight: "min(85vh, 100%)",
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 10px 25px rgba(0,0,0,0.15)",
            overflow: "hidden"
          }}>
            <div style={{ padding: "18px 24px", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h2 style={{ margin: "0 0 2px", fontSize: "18px", fontWeight: 700, color: "#0f172a" }}>
                  Chart &amp; table references
                </h2>
                <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
                  Speaker notes codes for report tables and charts.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                {refsModalTab === "tables" && !editingRef && (
                  <button
                    type="button"
                    onClick={() => setEditingRef({ code: "", range: "", label: "", isNew: true })}
                    style={{
                      padding: "6px 12px",
                      background: "#0066cc",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px"
                    }}
                  >
                    + Add reference
                  </button>
                )}
                <button
                  onClick={() => { setShowChartRefsModal(false); setEditingRef(null); setRefsModalTab("tables"); }}
                  style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#64748b" }}
                >
                  ✕
                </button>
              </div>
            </div>

            <div style={{ display: "flex", gap: "8px", padding: "10px 24px 0", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
              <button
                type="button"
                onClick={() => setRefsModalTab("tables")}
                style={{
                  padding: "8px 14px",
                  background: "none",
                  border: "none",
                  borderBottom: refsModalTab === "tables" ? "2px solid #0066cc" : "2px solid transparent",
                  fontSize: "13px",
                  fontWeight: refsModalTab === "tables" ? 600 : 500,
                  color: refsModalTab === "tables" ? "#0066cc" : "#64748b",
                  cursor: "pointer"
                }}
              >
                Table references ({chartRefs.length})
              </button>
              <button
                type="button"
                onClick={() => { setRefsModalTab("charts"); setEditingRef(null); }}
                style={{
                  padding: "8px 14px",
                  background: "none",
                  border: "none",
                  borderBottom: refsModalTab === "charts" ? "2px solid #0066cc" : "2px solid transparent",
                  fontSize: "13px",
                  fontWeight: refsModalTab === "charts" ? 600 : 500,
                  color: refsModalTab === "charts" ? "#0066cc" : "#64748b",
                  cursor: "pointer"
                }}
              >
                Chart codes ({CHART_SPEAKER_NOTE_CODES.length})
              </button>
            </div>

            <div style={{ padding: "16px 24px", overflowY: "auto", flex: 1 }}>
              {refsModalTab === "charts" ? (
                <>
                  <p style={{ margin: "0 0 12px", fontSize: "12px", color: "#475569", lineHeight: 1.5 }}>
                    Add a code below to a slide&apos;s speaker notes to specify exactly which chart should be rendered on that slide. Chart codes work alongside table codes (such as <code style={{ fontFamily: "monospace", color: "#0f172a" }}>[Cashflow]</code>) without conflict.
                  </p>
                  <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "13px" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                        <th style={{ padding: "8px 12px" }}>Speaker notes code</th>
                        <th style={{ padding: "8px 12px" }}>Chart</th>
                        <th style={{ padding: "8px 12px" }}>Type</th>
                        <th style={{ padding: "8px 12px", width: "90px", textAlign: "right" }}>Copy</th>
                      </tr>
                    </thead>
                    <tbody>
                      {CHART_SPEAKER_NOTE_CODES.map((item) => (
                        <tr key={item.code} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "8px 12px", fontWeight: 600, color: "#0066cc", fontFamily: "monospace" }}>{item.code}</td>
                          <td style={{ padding: "8px 12px", color: "#0f172a" }}>{item.label}</td>
                          <td style={{ padding: "8px 12px", color: "#64748b" }}>{item.chartType}</td>
                          <td style={{ padding: "8px 12px", textAlign: "right" }}>
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(item.code);
                                  setCopiedChartCode(item.code);
                                  setTimeout(() => {
                                    setCopiedChartCode(prev => (prev === item.code ? "" : prev));
                                  }, 1800);
                                } catch (_) { }
                              }}
                              style={{
                                padding: "3px 10px",
                                background: copiedChartCode === item.code ? "#f0fdf4" : "none",
                                border: `1px solid ${copiedChartCode === item.code ? "#bbf7d0" : "#cbd5e1"}`,
                                borderRadius: "4px",
                                fontSize: "11px",
                                color: copiedChartCode === item.code ? "#15803d" : "#0369a1",
                                cursor: "pointer"
                              }}
                            >
                              {copiedChartCode === item.code ? "Copied" : "Copy"}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              ) : (
                <>
                  {editingRef && (
                <div style={{
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  borderRadius: "8px",
                  padding: "16px",
                  marginBottom: "16px"
                }}>
                  <div style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a", marginBottom: "12px" }}>
                    {editingRef.isNew ? "Add new chart reference" : `Edit reference: ${editingRef.originalCode || editingRef.code}`}
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1.5fr", gap: "12px", marginBottom: "12px" }}>
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                        Speaker notes code:
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. [MonthSnapshot]"
                        value={editingRef.code}
                        onChange={(e) => setEditingRef({ ...editingRef, code: e.target.value })}
                        style={{ width: "100%", padding: "7px 10px", fontSize: "12px", border: "1px solid #cbd5e1", borderRadius: "6px", fontFamily: "monospace", boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                        MgmtRep cell range:
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. C31:J47"
                        value={editingRef.range}
                        onChange={(e) => setEditingRef({ ...editingRef, range: e.target.value })}
                        style={{ width: "100%", padding: "7px 10px", fontSize: "12px", border: "1px solid #cbd5e1", borderRadius: "6px", fontFamily: "monospace", boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                        Description:
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. Month snapshot table"
                        value={editingRef.label}
                        onChange={(e) => setEditingRef({ ...editingRef, label: e.target.value })}
                        style={{ width: "100%", padding: "7px 10px", fontSize: "12px", border: "1px solid #cbd5e1", borderRadius: "6px", boxSizing: "border-box" }}
                      />
                    </div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                    <button
                      type="button"
                      onClick={() => setEditingRef(null)}
                      style={{ padding: "6px 12px", background: "none", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "12px", cursor: "pointer" }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={refSaving}
                      onClick={handleSaveChartRef}
                      style={{
                        padding: "6px 14px",
                        background: "#0066cc",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: refSaving ? "default" : "pointer"
                      }}
                    >
                      {refSaving ? "Saving..." : "Save reference"}
                    </button>
                  </div>
                </div>
              )}

              <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "13px" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                    <th style={{ padding: "8px 12px" }}>Speaker notes code</th>
                    <th style={{ padding: "8px 12px" }}>MgmtRep cell range</th>
                    <th style={{ padding: "8px 12px" }}>Description</th>
                    <th style={{ padding: "8px 12px", width: "110px", textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {chartRefs.length === 0 ? (
                    <tr>
                      <td colSpan={4} style={{ padding: "24px", textAlign: "center", color: "#94a3b8" }}>
                        No chart references found. Click &quot;+ Add reference&quot; to create one.
                      </td>
                    </tr>
                  ) : (
                    chartRefs.map((ref, idx) => (
                      <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "8px 12px", fontWeight: 600, color: "#0066cc", fontFamily: "monospace" }}>{ref.code}</td>
                        <td style={{ padding: "8px 12px", fontFamily: "monospace" }}>{ref.range}</td>
                        <td style={{ padding: "8px 12px", color: "#64748b" }}>{ref.label || "-"}</td>
                        <td style={{ padding: "8px 12px", textAlign: "right" }}>
                          <div style={{ display: "inline-flex", gap: "6px", justifyContent: "flex-end" }}>
                            <button
                              type="button"
                              onClick={() => setEditingRef({ code: ref.code, range: ref.range, label: ref.label || "", originalCode: ref.code, isNew: false })}
                              style={{
                                padding: "3px 8px",
                                background: "none",
                                border: "1px solid #cbd5e1",
                                borderRadius: "4px",
                                fontSize: "11px",
                                color: "#0369a1",
                                cursor: "pointer"
                              }}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              disabled={refDeletingCode === ref.code}
                              onClick={() => handleDeleteChartRef(ref.code)}
                              style={{
                                padding: "3px 8px",
                                background: "none",
                                border: "1px solid #fecaca",
                                borderRadius: "4px",
                                fontSize: "11px",
                                color: "#b91c1c",
                                cursor: refDeletingCode === ref.code ? "default" : "pointer"
                              }}
                            >
                              {refDeletingCode === ref.code ? "..." : "Delete"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
                </>
              )}
            </div>

            <div style={{ padding: "14px 24px", borderTop: "1px solid #e2e8f0", textAlign: "right" }}>
              <button
                onClick={() => { setShowChartRefsModal(false); setEditingRef(null); setRefsModalTab("tables"); }}
                style={{ padding: "7px 16px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "13px", cursor: "pointer" }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── OVERHEAD EXPENSES MODAL ───────────────────────────────────────────── */}
      {overheadModalClient && (() => {
        const analysis = overheadData.analysis;
        const getOhRowKey_ = (item) =>
          item?.outgoingItemUuid ||
          item?.id ||
          (item?.sheetRow !== null && item?.sheetRow !== undefined
            ? `row:${item.sheetRow}`
            : `cat:${String(item?.category || "").trim().toLowerCase()}`);
        const suggestedRowKeys = new Set((analysis?.suggestedItems || []).map(item => getOhRowKey_(item)));
        const divZeroCategories = analysis?.divZeroCategories || [];
        const unsavedChangesCount = (overheadData.leftRows || []).filter(r => !r.isTotalRow && Boolean(r.checked) !== Boolean(r.sheetChecked)).length;

        return (
          <div style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10000,
            padding: "calc(10px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(10px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
          }}>
            <div style={{
              background: "#ffffff",
              borderRadius: "12px",
              width: "100%",
              maxWidth: "1360px",
              height: "min(96vh, 100%)",
              maxHeight: "min(96vh, 100%)",
              display: "flex",
              flexDirection: "column",
              boxShadow: "0 20px 40px rgba(15, 23, 42, 0.25)",
              overflow: "hidden"
            }}>
              {/* Modal Header */}
              <div style={{
                padding: "16px 24px",
                borderBottom: "1px solid #e2e8f0",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                background: "#f8fafc"
              }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <h2 style={{ margin: 0, fontSize: "18px", fontWeight: 700, color: "#0f172a" }}>
                      Overhead expenses: {overheadModalClient.clientName}
                    </h2>
                    <span style={{
                      fontSize: "12px",
                      fontWeight: 600,
                      padding: "3px 10px",
                      borderRadius: "999px",
                      background: "#e0f2fe",
                      color: "#0369a1",
                      border: "1px solid #bae6fd"
                    }}>
                      Report covers: {overheadData.currentMonthFormatted || reportMonthLabel}
                    </span>
                    {overheadPreviewing && (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#0284c7", fontWeight: 600 }}>
                        <Spinner size="12px" color="#0284c7" />
                        <span>Updating table...</span>
                      </span>
                    )}
                  </div>
                  <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#64748b" }}>
                    Check or uncheck non-delivery categories on the left to preview the report table on the right. Only non-delivery (0% delivery) expenses are compared against the report total. Click Confirm when ready to save.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={overheadConfirming}
                  onClick={() => setOverheadModalClient(null)}
                  style={{
                    background: "none",
                    border: "none",
                    fontSize: "20px",
                    cursor: overheadConfirming ? "default" : "pointer",
                    color: "#64748b",
                    padding: "4px 8px"
                  }}
                >
                  ✕
                </button>
              </div>

              {/* Modal Body */}
              <div style={{ padding: "16px 24px", overflowY: "auto", flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: "14px" }}>
                {overheadError && (
                  <div style={{
                    padding: "10px 14px",
                    borderRadius: "8px",
                    background: "#fef2f2",
                    border: "1px solid #fecaca",
                    color: "#991b1b",
                    fontSize: "13px"
                  }}>
                    {overheadError}
                  </div>
                )}

                {overheadLoading ? (
                  <div style={{ padding: "60px 20px", textAlign: "center", color: "#64748b", display: "flex", flexDirection: "column", alignItems: "center", gap: "12px" }}>
                    <Spinner size="28px" color="#0284c7" />
                    <div style={{ fontSize: "14px", fontWeight: 600, color: "#334155" }}>
                      Loading overhead expenses...
                    </div>
                  </div>
                ) : (
                  <>
                    {/* Reconciliation & #DIV/0! Status Banners */}
                    {analysis && analysis.hasNonDelTarget && (
                      <div style={{
                        padding: "12px 16px",
                        borderRadius: "8px",
                        background: analysis.isMatched ? "#f0fdf4" : "#fffbeb",
                        border: `1px solid ${analysis.isMatched ? "#bbf7d0" : "#fde68a"}`,
                        color: analysis.isMatched ? "#166534" : "#92400e",
                        fontSize: "13px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px"
                      }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            <span style={{
                              display: "inline-block",
                              width: "8px",
                              height: "8px",
                              borderRadius: "50%",
                              background: analysis.isMatched ? "#16a34a" : "#d97706"
                            }} />
                            {analysis.isMatched ? (
                              <span style={{ fontWeight: 600 }}>
                                Actual total on the right ({analysis.rightTotalActualFormatted}) matches &ldquo;{analysis.nonDelLabel}&rdquo; ({analysis.targetNonDelFormatted}).
                              </span>
                            ) : (
                              <span style={{ fontWeight: 600 }}>
                                Actual total on the right ({analysis.rightTotalActualFormatted}) does not match &ldquo;{analysis.nonDelLabel}&rdquo; ({analysis.targetNonDelFormatted}) — difference of{" "}
                                <strong style={{ color: "#b45309", textDecoration: "underline" }}>
                                  {analysis.differenceFormatted}
                                </strong>
                                {analysis.differenceNum > 0
                                  ? ` (${analysis.absDifferenceFormatted} not yet checked on the left)`
                                  : ` (${analysis.absDifferenceFormatted} checked in excess of non-delivery total)`}.
                              </span>
                            )}
                          </div>

                          {!analysis.isMatched && Array.isArray(analysis.suggestedItems) && analysis.suggestedItems.length > 0 && (
                            <button
                              type="button"
                              onClick={handleApplySuggestedOverheadItems}
                              style={{
                                padding: "5px 12px",
                                background: "#d97706",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "6px",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: "pointer",
                                whiteSpace: "nowrap"
                              }}
                            >
                              {analysis.suggestionDirection === "uncheck"
                                ? `Uncheck suggested (${analysis.suggestedItems.length})`
                                : `Check suggested (${analysis.suggestedItems.length})`}
                            </button>
                          )}
                        </div>

                        {!analysis.isMatched && Array.isArray(analysis.suggestedItems) && analysis.suggestedItems.length > 0 && (
                          <div style={{ fontSize: "12px", color: "#78350f", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            <span style={{ fontWeight: 600 }}>
                              Suggested item(s) to {analysis.suggestionDirection === "uncheck" ? "uncheck" : "check"} to match totals:
                            </span>
                            {analysis.suggestedItems.map((item) => (
                              <span
                                key={getOhRowKey_(item)}
                                onClick={() => handleToggleOverheadRow(item)}
                                title="Click to toggle this item"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px",
                                  padding: "2px 8px",
                                  background: "#fef3c7",
                                  border: "1px solid #f59e0b",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  color: "#92400e",
                                  cursor: "pointer"
                                }}
                              >
                                <span>{item.category}</span>
                                <span style={{ fontFamily: "monospace" }}>({item.actualFormatted})</span>
                              </span>
                            ))}
                          </div>
                        )}

                        {!analysis.isMatched && (!analysis.suggestedItems || analysis.suggestedItems.length === 0) && Array.isArray(analysis.fallbackCandidates) && analysis.fallbackCandidates.length > 0 && (
                          <div style={{ fontSize: "12px", color: "#78350f", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            <span style={{ fontWeight: 600 }}>Unchecked non-delivery items with actual amounts:</span>
                            {analysis.fallbackCandidates.map((item) => (
                              <span
                                key={getOhRowKey_(item)}
                                onClick={() => handleToggleOverheadRow(item)}
                                title="Click to toggle this item"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px",
                                  padding: "2px 8px",
                                  background: "#fef3c7",
                                  border: "1px solid #fcd34d",
                                  borderRadius: "999px",
                                  color: "#92400e",
                                  cursor: "pointer"
                                }}
                              >
                                <span>{item.category}</span>
                                <span style={{ fontFamily: "monospace" }}>({item.actualFormatted})</span>
                              </span>
                            ))}
                          </div>
                        )}

                        {analysis.checkedDeliveryCount > 0 && Array.isArray(analysis.checkedDeliveryItems) && (
                          <div style={{
                            fontSize: "12px",
                            color: "#92400e",
                            background: "#fef3c7",
                            border: "1px solid #fcd34d",
                            borderRadius: "6px",
                            padding: "6px 10px",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            flexWrap: "wrap",
                            gap: "8px"
                          }}>
                            <div>
                              <strong>{analysis.checkedDeliveryCount} delivery expense(s)</strong> (100% delivery) currently checked:{" "}
                              <span style={{ fontWeight: 600 }}>
                                {analysis.checkedDeliveryItems.map(item => item.category).join(", ")}
                              </span>
                              . Delivery expenses are normally excluded from the overhead report table.
                            </div>
                            <button
                              type="button"
                              onClick={handleUncheckDeliveryOverheadItems}
                              style={{
                                padding: "3px 10px",
                                background: "#ffffff",
                                color: "#b45309",
                                border: "1px solid #f59e0b",
                                borderRadius: "6px",
                                fontSize: "11px",
                                fontWeight: 600,
                                cursor: "pointer",
                                whiteSpace: "nowrap"
                              }}
                            >
                              Uncheck delivery items ({analysis.checkedDeliveryCount})
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* #DIV/0! Warning Banner with Bulk Action */}
                    {divZeroCategories.length > 0 && (
                      <div style={{
                        padding: "10px 16px",
                        borderRadius: "8px",
                        background: "#fef2f2",
                        border: "1px solid #fecaca",
                        color: "#991b1b",
                        fontSize: "13px",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: "10px"
                      }}>
                        <div>
                          <strong>{divZeroCategories.length} checked category(s)</strong> have a <code style={{ background: "#fee2e2", padding: "1px 5px", borderRadius: "4px" }}>#DIV/0!</code> error in the % column because they have no matching budget category:{" "}
                          <span style={{ fontWeight: 600 }}>{divZeroCategories.join(", ")}</span>.
                        </div>
                        {divZeroCategories.length > 1 && (
                          <button
                            type="button"
                            disabled={addingBudgetCategory !== null}
                            onClick={() => handleAddZeroBudgetCategories(divZeroCategories)}
                            style={{
                              padding: "5px 12px",
                              background: "#dc2626",
                              color: "#ffffff",
                              border: "none",
                              borderRadius: "6px",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor: addingBudgetCategory !== null ? "not-allowed" : "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              whiteSpace: "nowrap"
                            }}
                          >
                            {addingBudgetCategory === "__ALL__" && <Spinner size="12px" color="#ffffff" />}
                            <span>Add all {overheadData?.currencySymbol || "£"}0 budget categories ({divZeroCategories.length})</span>
                          </button>
                        )}
                      </div>
                    )}

                    {/* Two Side-by-Side Sections */}
                    <div style={{
                      display: "grid",
                      gridTemplateColumns: "1.08fr 1fr",
                      gap: "18px",
                      alignItems: "start"
                    }}>
                      {/* LEFT SECTION: Split into Non-delivery (0%) and Delivery (100%) */}
                      <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                        {(() => {
                          const allLeft = overheadData.leftRows || [];
                          const nonDelItems = allLeft.filter(r => !r.isTotalRow && !r.isDelivery);
                          const nonDelTotalRow = allLeft.find(r => r.isNonDelTotalRow);
                          const delItems = allLeft.filter(r => !r.isTotalRow && r.isDelivery);
                          const delTotalRow = allLeft.find(r => r.isDeliveryTotalRow);

                          const leftSections = [
                            {
                              key: "nonDelivery",
                              title: "Non-delivery expenses (0% delivery)",
                              subtitleTag: "Compared to report table",
                              items: nonDelItems,
                              totalRow: nonDelTotalRow,
                              minHeight: "calc(96vh - 140px)",
                              borderColor: "#bae6fd",
                              headerBg: "#f0f9ff",
                              emptyText: "No non-delivery expense categories found.",
                              statusText: `${nonDelItems.filter(r => r.checked).length} of ${nonDelItems.length} checked`,
                              statusColor: "#0369a1"
                            },
                            {
                              key: "delivery",
                              title: "Delivery expenses (100% delivery)",
                              subtitleTag: "Excluded from overhead comparison",
                              items: delItems,
                              totalRow: delTotalRow,
                              borderColor: "#e2e8f0",
                              headerBg: "#f8fafc",
                              emptyText: "No delivery expense categories found.",
                              statusText: delItems.some(r => r.checked)
                                ? `${delItems.filter(r => r.checked).length} of ${delItems.length} checked`
                                : `${delItems.length} categories`,
                              statusColor: delItems.some(r => r.checked) ? "#b45309" : "#64748b"
                            }
                          ];

                          return leftSections.map((sec) => {
                            const sectionRows = [...sec.items, ...(sec.totalRow ? [sec.totalRow] : [])];
                            return (
                              <div
                                key={sec.key}
                                style={{
                                  border: `1px solid ${sec.borderColor}`,
                                  borderRadius: "8px",
                                  background: "#ffffff",
                                  display: "flex",
                                  flexDirection: "column",
                                  ...(sec.minHeight ? { minHeight: sec.minHeight } : {})
                                }}
                              >
                                <div style={{
                                  padding: "9px 14px",
                                  background: sec.headerBg,
                                  borderBottom: `1px solid ${sec.borderColor}`,
                                  borderRadius: "7px 7px 0 0",
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  gap: "8px",
                                  flexWrap: "wrap"
                                }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                    <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                                      {sec.title}
                                    </span>
                                    <span style={{
                                      fontSize: "10px",
                                      fontWeight: 600,
                                      padding: "1px 7px",
                                      borderRadius: "999px",
                                      background: sec.key === "nonDelivery" ? "#e0f2fe" : "#f1f5f9",
                                      color: sec.key === "nonDelivery" ? "#0369a1" : "#64748b"
                                    }}>
                                      {sec.subtitleTag}
                                    </span>
                                  </div>
                                  <span style={{ fontSize: "11px", fontWeight: 600, color: sec.statusColor }}>
                                    {sec.statusText}
                                  </span>
                                </div>

                                <div style={{ flex: 1 }}>
                                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                                    <thead>
                                      <tr style={{ position: "sticky", top: 0, background: "#f1f5f9", borderBottom: "1px solid #cbd5e1", color: "#475569", zIndex: 1 }}>
                                        <th style={{ padding: "8px 10px", width: "34px", textAlign: "center" }}>Inc.</th>
                                        <th style={{ padding: "8px 10px", textAlign: "left" }}>Category</th>
                                        <th style={{ padding: "8px 10px", textAlign: "right" }}>Actual</th>
                                        <th style={{ padding: "8px 10px", textAlign: "right" }}>Budget</th>
                                        <th style={{ padding: "8px 10px", textAlign: "right" }}>Variance</th>
                                        <th style={{ padding: "8px 10px", textAlign: "right" }}>%</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {sectionRows.length === 0 ? (
                                        <tr>
                                          <td colSpan={6} style={{ padding: "20px 14px", textAlign: "center", color: "#94a3b8" }}>
                                            {sec.emptyText}
                                          </td>
                                        </tr>
                                      ) : (
                                        sectionRows.map((row) => {
                                          const isSuggested = suggestedRowKeys.has(getOhRowKey_(row));
                                          const isModified = !row.isTotalRow && Boolean(row.checked) !== Boolean(row.sheetChecked);

                                          return (
                                            <tr
                                              key={getOhRowKey_(row)}
                                              onClick={() => !row.isTotalRow && handleToggleOverheadRow(row)}
                                              style={{
                                                borderBottom: "1px solid #f1f5f9",
                                                borderTop: row.isTotalRow ? "2px solid #cbd5e1" : "none",
                                                background: row.isNonDelTotalRow
                                                  ? "#eff6ff"
                                                  : (row.isTotalRow
                                                    ? "#f8fafc"
                                                    : (isSuggested
                                                      ? "#fffbeb"
                                                      : (row.checked ? (sec.key === "delivery" ? "#fef3c7" : "#f0fdf4") : "#ffffff"))),
                                                fontWeight: row.isTotalRow ? 700 : 400,
                                                cursor: row.isTotalRow ? "default" : "pointer"
                                              }}
                                            >
                                              <td
                                                style={{ padding: "7px 10px", textAlign: "center" }}
                                                onClick={(e) => e.stopPropagation()}
                                              >
                                                {!row.isTotalRow && (
                                                  <input
                                                    type="checkbox"
                                                    checked={Boolean(row.checked)}
                                                    onChange={() => handleToggleOverheadRow(row)}
                                                    style={{ cursor: "pointer" }}
                                                  />
                                                )}
                                              </td>
                                              <td style={{ padding: "7px 10px", color: "#0f172a" }}>
                                                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                                  <span>{row.category}</span>
                                                  {isSuggested && (
                                                    <span style={{
                                                      fontSize: "10px",
                                                      fontWeight: 700,
                                                      padding: "1px 6px",
                                                      borderRadius: "999px",
                                                      background: "#fef3c7",
                                                      color: "#b45309",
                                                      border: "1px solid #f59e0b"
                                                    }}>
                                                      Suggested
                                                    </span>
                                                  )}
                                                  {isModified && (
                                                    <span style={{
                                                      fontSize: "10px",
                                                      fontWeight: 600,
                                                      color: "#0284c7"
                                                    }}>
                                                      • edited
                                                    </span>
                                                  )}
                                                </div>
                                              </td>
                                              <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace", fontWeight: row.isTotalRow || row.actualNum !== 0 ? 600 : 400, color: row.isNonDelTotalRow ? "#0369a1" : "#0f172a" }}>
                                                {row.actualFormatted}
                                              </td>
                                              <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace", color: row.budgetNum === null ? "#94a3b8" : "#334155" }}>
                                                {row.budgetFormatted || "—"}
                                              </td>
                                              <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace", color: row.varianceNum < 0 ? "#b91c1c" : "#334155" }}>
                                                {row.varianceFormatted}
                                              </td>
                                              <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace", color: "#475569" }}>
                                                {row.pctFormatted || "—"}
                                              </td>
                                            </tr>
                                          );
                                        })
                                      )}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            );
                          });
                        })()}
                      </div>

                      {/* RIGHT SECTION: MgmtRep!AB371:AG493 */}
                      <div style={{
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        background: "#ffffff"
                      }}>
                        <div style={{
                          padding: "10px 14px",
                          background: "#f8fafc",
                          borderBottom: "1px solid #e2e8f0",
                          borderRadius: "7px 7px 0 0",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center"
                        }}>
                          <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                            Report overhead table (MgmtRep!AB371:AG493)
                          </span>
                          <span style={{ fontSize: "11px", color: "#64748b" }}>
                            {(overheadData.rightRows || []).length} categories included
                          </span>
                        </div>

                        <div>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ position: "sticky", top: 0, background: "#f1f5f9", borderBottom: "1px solid #cbd5e1", color: "#475569", zIndex: 1 }}>
                                <th style={{ padding: "8px 10px", textAlign: "left" }}>Category</th>
                                <th style={{ padding: "8px 10px", textAlign: "right" }}>Actual</th>
                                <th style={{ padding: "8px 10px", textAlign: "right" }}>Budget</th>
                                <th style={{ padding: "8px 10px", textAlign: "right" }}>Var.</th>
                                <th style={{ padding: "8px 10px", textAlign: "right" }}>%</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(overheadData.rightRows || []).length === 0 ? (
                                <tr>
                                  <td colSpan={5} style={{ padding: "32px 16px", textAlign: "center", color: "#94a3b8" }}>
                                    No categories checked on the left.
                                  </td>
                                </tr>
                              ) : (
                                (overheadData.rightRows || []).map((row) => (
                                  <tr
                                    key={getOhRowKey_(row)}
                                    style={{
                                      borderBottom: "1px solid #f1f5f9",
                                      background: row.hasDivZeroError ? "#fef2f2" : (row.isDelivery ? "#fffbeb" : "#ffffff")
                                    }}
                                  >
                                    <td style={{ padding: "7px 10px", color: "#0f172a" }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                        <span>{row.category}</span>
                                        {row.isDelivery && (
                                          <span style={{
                                            fontSize: "10px",
                                            fontWeight: 600,
                                            padding: "1px 6px",
                                            borderRadius: "999px",
                                            background: "#fef3c7",
                                            color: "#b45309",
                                            border: "1px solid #fcd34d"
                                          }}>
                                            100% delivery
                                          </span>
                                        )}
                                      </div>
                                    </td>
                                    <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace", fontWeight: row.actualNum !== 0 ? 600 : 400 }}>
                                      {row.actualFormatted}
                                    </td>
                                    <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace", color: row.budgetNum === null ? "#b91c1c" : "#334155" }}>
                                      {row.budgetFormatted || "—"}
                                    </td>
                                    <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace", color: row.varNum < 0 ? "#b91c1c" : "#334155" }}>
                                      {row.varFormatted}
                                    </td>
                                    <td style={{ padding: "7px 10px", textAlign: "right", fontFamily: "monospace" }}>
                                      {row.hasDivZeroError ? (
                                        <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "flex-end", flexWrap: "wrap" }}>
                                          <span style={{
                                            padding: "1px 6px",
                                            borderRadius: "4px",
                                            background: "#fee2e2",
                                            color: "#b91c1c",
                                            fontWeight: 700,
                                            fontSize: "11px"
                                          }}>
                                            #DIV/0!
                                          </span>
                                          <button
                                            type="button"
                                            disabled={addingBudgetCategory !== null}
                                            onClick={() => handleAddZeroBudgetCategories([row.category])}
                                            style={{
                                              padding: "2px 8px",
                                              background: "#ffffff",
                                              color: "#b91c1c",
                                              border: "1px solid #f87171",
                                              borderRadius: "4px",
                                              fontSize: "11px",
                                              fontWeight: 600,
                                              fontFamily: "inherit",
                                              cursor: addingBudgetCategory !== null ? "not-allowed" : "pointer",
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "4px",
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            {addingBudgetCategory === row.category && <Spinner size="10px" color="#b91c1c" />}
                                            <span>Add {overheadData?.currencySymbol || "£"}0 budget category</span>
                                          </button>
                                        </div>
                                      ) : (
                                        <span style={{ color: "#475569" }}>{row.pctFormatted}</span>
                                      )}
                                    </td>
                                  </tr>
                                ))
                              )}

                              {overheadData.rightTotal && (
                                <tr style={{
                                  borderTop: "2px solid #cbd5e1",
                                  background: analysis?.isMatched ? "#f0fdf4" : "#fffbeb",
                                  fontWeight: 700
                                }}>
                                  <td style={{ padding: "9px 10px", color: "#0f172a" }}>
                                    {overheadData.rightTotal.category}
                                  </td>
                                  <td style={{
                                    padding: "9px 10px",
                                    textAlign: "right",
                                    fontFamily: "monospace",
                                    color: analysis?.isMatched ? "#15803d" : "#b45309"
                                  }}>
                                    {overheadData.rightTotal.actualFormatted}
                                  </td>
                                  <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "monospace", color: "#0f172a" }}>
                                    {overheadData.rightTotal.budgetFormatted}
                                  </td>
                                  <td style={{
                                    padding: "9px 10px",
                                    textAlign: "right",
                                    fontFamily: "monospace",
                                    color: overheadData.rightTotal.varNum < 0 ? "#b91c1c" : "#0f172a"
                                  }}>
                                    {overheadData.rightTotal.varFormatted}
                                  </td>
                                  <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "monospace", color: "#0f172a" }}>
                                    {overheadData.rightTotal.pctFormatted}
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Modal Footer */}
              <div style={{
                padding: "14px 24px",
                borderTop: "1px solid #e2e8f0",
                background: "#f8fafc",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "12px"
              }}>
                <div style={{ fontSize: "12px", color: "#64748b" }}>
                  {unsavedChangesCount > 0 ? (
                    <span style={{ color: "#0369a1", fontWeight: 600 }}>
                      {unsavedChangesCount} checkbox change(s) ready to save.
                    </span>
                  ) : (
                    <span>Checkboxes are anchored to each category and match your saved selections.</span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <button
                    type="button"
                    disabled={overheadConfirming}
                    onClick={() => setOverheadModalClient(null)}
                    style={{
                      padding: "8px 16px",
                      background: "#ffffff",
                      color: "#334155",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: overheadConfirming ? "not-allowed" : "pointer"
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={overheadLoading || overheadConfirming}
                    onClick={handleConfirmOverheadExpenses}
                    style={{
                      padding: "8px 20px",
                      background: "#0066cc",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: (overheadLoading || overheadConfirming) ? "not-allowed" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px"
                    }}
                  >
                    {overheadConfirming && <Spinner size="14px" color="#ffffff" />}
                    <span>Confirm</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── NARRATIVE WORKBENCH MODAL ─────────────────────────────────────────── */}
      {narrativeModalClient && (() => {
        const slides = narrativeWorkbench?.slides || [];
        const activeSlide = slides.find(s => s.slideNumber === activeSlideNumber) || slides[0] || null;
        const draftedSlidesCount = slides.filter(s => Boolean(s.draftText && s.draftText.trim())).length;
        const flagChangedSlidesCount = slides.filter(s => Boolean(s.hasFlag) !== Boolean(s.deckHasFlag)).length;
        const actionableSlidesCount = slides.filter(
          s => Boolean(s.draftText && s.draftText.trim()) || (Boolean(s.hasFlag) !== Boolean(s.deckHasFlag))
        ).length;
        const isBusy = Boolean(generatingSlideNum || narrativeSaving || narrativeApplying);

        const countWords = (str) => {
          if (!str || !String(str).trim()) return 0;
          return String(str).trim().split(/\s+/).filter(Boolean).length;
        };

        const countBullets = (str) => {
          if (!str || !String(str).trim()) return 0;
          const lines = String(str).split("\n").map(l => l.trim()).filter(Boolean);
          const bullets = lines.filter(l => /^[•\-\*]/.test(l));
          return bullets.length || lines.length;
        };

        const activeDraftWords = countWords(activeSlide?.draftText);
        const prevMonthWords = countWords(activeSlide?.previousNarratives?.[0]?.text);
        const prevMonthBullets = countBullets(activeSlide?.previousNarratives?.[0]?.text);
        const guideMaxWords = prevMonthWords > 0
          ? (activeSlide?.isTakeawaysSlide ? Math.round(prevMonthWords * 1.15) : Math.max(prevMonthWords + 6, Math.round(prevMonthWords * 1.2)))
          : 60;

        return (
          <div style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10000,
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
          }}>
            <div style={{
              background: "#ffffff",
              borderRadius: "12px",
              width: "100%",
              maxWidth: "1520px",
              height: "min(92vh, 100%)",
              display: "flex",
              flexDirection: "column",
              boxShadow: "0 20px 45px rgba(0,0,0,0.28)",
              overflow: "hidden"
            }}>
              {/* Modal Top Bar */}
              <div style={{
                padding: "14px 22px",
                borderBottom: "1px solid #e2e8f0",
                background: "#f8fafc",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap"
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <h2 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
                    Report narrative: {narrativeModalClient.clientName}
                  </h2>
                  <span style={{
                    fontSize: "12px",
                    fontWeight: 600,
                    padding: "3px 10px",
                    borderRadius: "999px",
                    background: "#e0f2fe",
                    color: "#0369a1",
                    border: "1px solid #bae6fd"
                  }}>
                    Report covers: {formatMonthKey(narrativeWorkbench?.reportMonthKey || selectedReportMonthKey)}
                  </span>
                  {slides.length > 0 && (
                    <span
                      title="Shows how many of the presentation's commentary slides have a fresh narrative draft for this reporting month (as opposed to still holding last month's cloned commentary)"
                      style={{
                        fontSize: "12px",
                        fontWeight: 600,
                        padding: "3px 10px",
                        borderRadius: "999px",
                        background: draftedSlidesCount === slides.length ? "#dcfce7" : "#f1f5f9",
                        color: draftedSlidesCount === slides.length ? "#15803d" : "#475569",
                        border: `1px solid ${draftedSlidesCount === slides.length ? "#bbf7d0" : "#cbd5e1"}`,
                        cursor: "help"
                      }}
                    >
                      {draftedSlidesCount} of {slides.length} narrative slides drafted
                    </span>
                  )}
                  {narrativeWorkbench?.priorMonthsLoaded?.length > 0 && (
                    <span style={{
                      fontSize: "11px",
                      fontWeight: 500,
                      padding: "3px 9px",
                      borderRadius: "999px",
                      background: "#f8fafc",
                      color: "#64748b",
                      border: "1px solid #e2e8f0"
                    }}>
                      Style context: {narrativeWorkbench.priorMonthsLoaded.map(formatMonthKey).join(", ")}
                    </span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  {narrativeWorkbench?.reportUrl && (
                    <a
                      href={toSafeExternalHref(narrativeWorkbench.reportUrl) || "#"}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        padding: "6px 12px",
                        background: "#ffffff",
                        color: "#334155",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 600,
                        textDecoration: "none"
                      }}
                    >
                      <span>Open deck</span>
                      <span style={{ fontSize: "11px" }}>↗</span>
                    </a>
                  )}

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => openNarrativeModal(narrativeModalClient, true)}
                    title="Reload fresh slide tables and preview thumbnails directly from Google Slides"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                      padding: "6px 12px",
                      background: "#ffffff",
                      color: "#334155",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: isBusy ? "not-allowed" : "pointer"
                    }}
                  >
                    <span>↻ Reload deck</span>
                  </button>

                  {slides.length > 0 && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={handleDraftAllSlides}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        padding: "7px 14px",
                        background: generatingSlideNum === "__ALL__" ? "#1e40af" : "#2563eb",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: isBusy ? "not-allowed" : "pointer",
                        opacity: isBusy && generatingSlideNum !== "__ALL__" ? 0.65 : 1
                      }}
                    >
                      {generatingSlideNum === "__ALL__" && <Spinner size="13px" color="#ffffff" />}
                      <span>
                        {generatingSlideNum === "__ALL__" && batchDraftProgress
                          ? `Drafting slide ${batchDraftProgress.current}/${batchDraftProgress.total}: ${batchDraftProgress.slideTitle}...`
                          : "Draft all slides"}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setNarrativeModalClient(null)}
                    style={{
                      background: "none",
                      border: "none",
                      fontSize: "22px",
                      lineHeight: 1,
                      color: "#64748b",
                      cursor: isBusy ? "not-allowed" : "pointer",
                      padding: "2px 6px"
                    }}
                  >
                    ×
                  </button>
                </div>
              </div>

              {/* Alerts / Notices Banner */}
              {(narrativeError || narrativeWorkbench?.overheadMismatchWarning) && (
                <div style={{
                  padding: "10px 22px",
                  borderBottom: "1px solid #e2e8f0",
                  background: "#ffffff",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px"
                }}>
                  {narrativeError && (
                    <div style={{
                      padding: "9px 12px",
                      borderRadius: "6px",
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      color: "#b91c1c",
                      fontSize: "12px",
                      fontWeight: 500,
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center"
                    }}>
                      <span>{narrativeError}</span>
                      <button
                        type="button"
                        onClick={() => setNarrativeError("")}
                        style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontWeight: 700 }}
                      >
                        ×
                      </button>
                    </div>
                  )}

                  {narrativeWorkbench?.overheadMismatchWarning && (
                    <div style={{
                      padding: "9px 12px",
                      borderRadius: "6px",
                      background: "#fffbeb",
                      border: "1px solid #fde68a",
                      color: "#92400e",
                      fontSize: "12px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "12px",
                      flexWrap: "wrap"
                    }}>
                      <span>{narrativeWorkbench.overheadMismatchWarning.message}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const clientObj = narrativeModalClient;
                          setNarrativeModalClient(null);
                          openOverheadModal(clientObj);
                        }}
                        style={{
                          padding: "4px 10px",
                          background: "#ffffff",
                          color: "#92400e",
                          border: "1px solid #fcd34d",
                          borderRadius: "5px",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer"
                        }}
                      >
                        Manage overhead expenses
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Main 3-Pane Body */}
              {narrativeLoading ? (
                <div style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#64748b",
                  padding: "40px"
                }}>
                  <Spinner size="30px" />
                  <div style={{ marginTop: "14px", fontSize: "14px", fontWeight: 600, color: "#334155" }}>
                    Reading presentation slides, embedded charts, tables, prior decks, and supplier transactions...
                  </div>
                  <div style={{ marginTop: "4px", fontSize: "12px", color: "#64748b" }}>
                    This typically takes 3 to 5 seconds.
                  </div>
                </div>
              ) : slides.length === 0 ? (
                <div style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#64748b",
                  fontSize: "13px",
                  padding: "40px"
                }}>
                  No narrative slides found in this presentation.
                </div>
              ) : (
                <div style={{
                  flex: 1,
                  display: "grid",
                  gridTemplateColumns: "255px minmax(420px, 1.15fr) minmax(390px, 1fr)",
                  minHeight: 0,
                  overflow: "hidden"
                }}>
                  {/* ── LEFT PANE: SLIDE NAVIGATOR ──────────────────────────────── */}
                  <div style={{
                    borderRight: "1px solid #e2e8f0",
                    background: "#f8fafc",
                    overflowY: "auto",
                    padding: "12px 10px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px"
                  }}>
                    <div style={{
                      fontSize: "11px",
                      fontWeight: 700,
                      color: "#64748b",
                      padding: "2px 8px 6px",
                      letterSpacing: "0.02em"
                    }}>
                      Narrative slides ({slides.length})
                    </div>

                    {slides.map(slide => {
                      const isSelected = activeSlide?.slideNumber === slide.slideNumber;
                      const isGeneratingThis = generatingSlideNum === slide.slideNumber || (generatingSlideNum === "__ALL__" && batchDraftProgress?.slideNumber === slide.slideNumber);
                      const hasDraft = Boolean(slide.draftText && slide.draftText.trim());

                      let badgeLabel = "Empty";
                      let badgeBg = "#f1f5f9";
                      let badgeColor = "#64748b";
                      let badgeBorder = "#cbd5e1";

                      if (slide.status === "applied") {
                        badgeLabel = "Applied";
                        badgeBg = "#dcfce7";
                        badgeColor = "#15803d";
                        badgeBorder = "#bbf7d0";
                      } else if (hasDraft || slide.status === "drafted") {
                        badgeLabel = "Drafted";
                        badgeBg = "#dbeafe";
                        badgeColor = "#1d4ed8";
                        badgeBorder = "#bfdbfe";
                      } else if (slide.isUneditedClone) {
                        badgeLabel = "Cloned";
                        badgeBg = "#fef3c7";
                        badgeColor = "#b45309";
                        badgeBorder = "#fde68a";
                      } else if (slide.deckText) {
                        badgeLabel = "In deck";
                        badgeBg = "#f1f5f9";
                        badgeColor = "#475569";
                        badgeBorder = "#cbd5e1";
                      }

                      return (
                        <div
                          key={slide.slideNumber}
                          onClick={() => setActiveSlideNumber(slide.slideNumber)}
                          style={{
                            textAlign: "left",
                            padding: "10px 11px",
                            borderRadius: "8px",
                            border: isSelected ? "1.5px solid #2563eb" : "1px solid #e2e8f0",
                            background: isSelected ? "#eff6ff" : "#ffffff",
                            cursor: "pointer",
                            display: "flex",
                            flexDirection: "column",
                            gap: "5px",
                            transition: "all 0.12s ease"
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                            <span style={{
                              fontSize: "11px",
                              fontWeight: 700,
                              color: isSelected ? "#1d4ed8" : "#64748b"
                            }}>
                              Slide {slide.slideNumber}
                            </span>

                            <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                              <button
                                type="button"
                                onClick={(e) => handleToggleSlideFlag(slide.slideNumber, e)}
                                title={slide.hasFlag ? "Red flag is ON for this slide (click to turn off)" : "No red flag on this slide (click to turn on)"}
                                style={{
                                  fontSize: "10px",
                                  fontWeight: 700,
                                  padding: "1px 6px",
                                  borderRadius: "999px",
                                  background: slide.hasFlag ? "#fef2f2" : "#f8fafc",
                                  color: slide.hasFlag ? "#b91c1c" : "#94a3b8",
                                  border: `1px solid ${slide.hasFlag ? "#fecaca" : "#e2e8f0"}`,
                                  cursor: "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "3px"
                                }}
                              >
                                <FlagIcon active={Boolean(slide.hasFlag)} />
                                <span>{slide.hasFlag ? "Flag" : "Off"}</span>
                              </button>
                              <span style={{
                                fontSize: "10px",
                                fontWeight: 600,
                                padding: "1px 7px",
                                borderRadius: "999px",
                                background: badgeBg,
                                color: badgeColor,
                                border: `1px solid ${badgeBorder}`,
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "4px"
                              }}>
                                {isGeneratingThis && <Spinner size="9px" />}
                                <span>{isGeneratingThis ? "Drafting" : badgeLabel}</span>
                              </span>
                            </div>
                          </div>

                          <div style={{
                            fontSize: "12.5px",
                            fontWeight: 600,
                            color: "#0f172a",
                            lineHeight: 1.3
                          }}>
                            {slide.slideTitle}
                          </div>

                          {slide.chartCode && (
                            <div style={{
                              fontSize: "10.5px",
                              fontFamily: "monospace",
                              color: "#64748b"
                            }}>
                              {slide.chartCode}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* ── MIDDLE PANE: ACTUAL SLIDE PREVIEW + TRANSACTIONS + HISTORY ── */}
                  {activeSlide && (
                    <div style={{
                      borderRight: "1px solid #e2e8f0",
                      background: "#ffffff",
                      overflowY: "auto",
                      padding: "18px 20px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "18px"
                    }}>
                      {/* 1. Full Actual Google Slide Preview */}
                      {activeSlide.slidePreviewBase64 ? (
                        <div style={{
                          flexShrink: 0,
                          border: "1px solid #cbd5e1",
                          borderRadius: "8px",
                          overflow: "hidden",
                          background: "#f8fafc",
                          boxShadow: "0 1px 3px rgba(15, 23, 42, 0.06)"
                        }}>
                          <div style={{
                            padding: "8px 12px",
                            background: "#f1f5f9",
                            borderBottom: "1px solid #e2e8f0",
                            fontSize: "12px",
                            fontWeight: 600,
                            color: "#334155",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: "8px"
                          }}>
                            <span>
                              Slide {activeSlide.slideNumber} preview: {activeSlide.slideTitle}
                            </span>
                            <button
                              type="button"
                              onClick={() => setZoomedSlidePreview({
                                slideNumber: activeSlide.slideNumber,
                                slideTitle: activeSlide.slideTitle,
                                base64: activeSlide.slidePreviewBase64
                              })}
                              style={{
                                background: "#ffffff",
                                border: "1px solid #cbd5e1",
                                borderRadius: "4px",
                                padding: "2px 8px",
                                fontSize: "11px",
                                fontWeight: 600,
                                color: "#334155",
                                cursor: "pointer"
                              }}
                            >
                              Enlarge slide
                            </button>
                          </div>
                          <div
                            onClick={() => setZoomedSlidePreview({
                              slideNumber: activeSlide.slideNumber,
                              slideTitle: activeSlide.slideTitle,
                              base64: activeSlide.slidePreviewBase64
                            })}
                            title="Click to enlarge slide preview"
                            style={{
                              padding: "10px",
                              background: "#e2e8f0",
                              display: "flex",
                              justifyContent: "center",
                              alignItems: "center",
                              cursor: "zoom-in"
                            }}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={`data:image/png;base64,${activeSlide.slidePreviewBase64}`}
                              alt={`Slide ${activeSlide.slideNumber}: ${activeSlide.slideTitle}`}
                              style={{
                                width: "100%",
                                height: "auto",
                                display: "block",
                                borderRadius: "4px",
                                background: "#ffffff",
                                boxShadow: "0 2px 8px rgba(15, 23, 42, 0.12)"
                              }}
                            />
                          </div>
                        </div>
                      ) : (
                        <>
                          {/* Fallback if slide PNG preview is unavailable: show embedded chart and raw table */}
                          {activeSlide.chartImages?.length > 0 && (
                            <div style={{
                              flexShrink: 0,
                              border: "1px solid #e2e8f0",
                              borderRadius: "8px",
                              overflow: "hidden",
                              background: "#ffffff"
                            }}>
                              <div style={{
                                padding: "8px 12px",
                                background: "#f8fafc",
                                borderBottom: "1px solid #e2e8f0",
                                fontSize: "12px",
                                fontWeight: 600,
                                color: "#334155",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center"
                              }}>
                                <span>Slide chart visual ({activeSlide.chartImages.length})</span>
                              </div>
                              <div style={{
                                padding: "12px",
                                display: "flex",
                                flexDirection: "column",
                                gap: "10px",
                                alignItems: "center",
                                background: "#ffffff"
                              }}>
                                {activeSlide.chartImages.map((img, idx) => (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img
                                    key={idx}
                                    src={`data:${img.mimeType || "image/png"};base64,${img.base64}`}
                                    alt={`${activeSlide.slideTitle} chart ${idx + 1}`}
                                    style={{
                                      maxWidth: "100%",
                                      maxHeight: "290px",
                                      objectFit: "contain",
                                      borderRadius: "4px",
                                      border: "1px solid #f1f5f9"
                                    }}
                                  />
                                ))}
                              </div>
                            </div>
                          )}

                          {activeSlide.tables?.length > 0 && activeSlide.tables.map((tbl, tIdx) => (
                            <div
                              key={tIdx}
                              style={{
                                flexShrink: 0,
                                border: "1px solid #e2e8f0",
                                borderRadius: "8px",
                                overflow: "hidden",
                                background: "#ffffff"
                              }}
                            >
                              <div style={{
                                padding: "8px 12px",
                                background: "#f8fafc",
                                borderBottom: "1px solid #e2e8f0",
                                fontSize: "12px",
                                fontWeight: 600,
                                color: "#334155",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "8px"
                              }}>
                                <span>
                                  Slide data table{activeSlide.tables.length > 1 ? ` ${tIdx + 1}` : ""} ({Math.max(0, tbl.length - 1)} rows)
                                </span>
                              </div>
                              <div style={{ overflowX: "auto", overflowY: "auto", maxHeight: "560px" }}>
                                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                                  <tbody>
                                    {tbl.map((row, rIdx) => {
                                      const isHeader = rIdx === 0;
                                      const firstCell = String(row[0] || "").trim();
                                      const isSummaryRow =
                                        !isHeader &&
                                        (/^(total|gross profit|operating profit|net profit|ebitda)/i.test(firstCell));

                                      return (
                                        <tr
                                          key={rIdx}
                                          style={{
                                            background: isHeader ? "#f1f5f9" : (isSummaryRow ? "#f8fafc" : "#ffffff"),
                                            borderBottom: "1px solid #f1f5f9",
                                            fontWeight: isHeader || isSummaryRow ? 700 : 400
                                          }}
                                        >
                                          {row.map((cell, cIdx) => (
                                            <td
                                              key={cIdx}
                                              style={{
                                                padding: "6px 10px",
                                                textAlign: cIdx === 0 ? "left" : "right",
                                                fontFamily: cIdx === 0 || isHeader ? "inherit" : "monospace",
                                                color: String(cell || "").trim().startsWith("-") || String(cell || "").trim().startsWith("(")
                                                  ? "#b91c1c"
                                                  : "#0f172a",
                                                whiteSpace: cIdx === 0 ? "normal" : "nowrap"
                                              }}
                                            >
                                              {cell}
                                            </td>
                                          ))}
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          ))}
                        </>
                      )}

                      {/* 2. Supplier Transactions Breakdown (Overheads Slide) */}
                      {activeSlide.slideTransactions && (() => {
                        const matchedByCat = activeSlide.slideTransactions.matchedByCategory || {};
                        const catEntries = Object.entries(matchedByCat).filter(([, list]) => Array.isArray(list) && list.length > 0);
                        const topTxs = activeSlide.slideTransactions.topTransactions || [];
                        const totalTxCount = catEntries.reduce((acc, [, list]) => acc + list.length, 0) || topTxs.length;

                        return (
                          <div style={{
                            flexShrink: 0,
                            border: "1px solid #bae6fd",
                            borderRadius: "8px",
                            overflow: "hidden",
                            background: "#f8fafc"
                          }}>
                            <div style={{
                              padding: "8px 12px",
                              background: "#e0f2fe",
                              borderBottom: "1px solid #bae6fd",
                              fontSize: "12px",
                              fontWeight: 600,
                              color: "#0369a1",
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "8px"
                            }}>
                              <span>
                                Supplier transactions ({activeSlide.slideTransactions.yyMm} · {totalTxCount} items across {catEntries.length} categories)
                              </span>
                              <span style={{ fontSize: "11px", fontWeight: 500 }}>
                                Included in AI prompt
                              </span>
                            </div>
                            <div style={{
                              padding: "10px 12px",
                              maxHeight: "360px",
                              overflowY: "auto",
                              display: "flex",
                              flexDirection: "column",
                              gap: "8px"
                            }}>
                              {catEntries.length > 0 ? (
                                catEntries.map(([cat, items]) => (
                                  <div key={cat} style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px" }}>
                                    <div style={{
                                      fontSize: "11.5px",
                                      fontWeight: 700,
                                      color: "#0f172a",
                                      marginBottom: "5px",
                                      display: "flex",
                                      justifyContent: "space-between",
                                      alignItems: "center"
                                    }}>
                                      <span>{cat}</span>
                                      <span style={{ fontSize: "10.5px", fontWeight: 500, color: "#64748b" }}>
                                        {items.length} item{items.length === 1 ? "" : "s"}
                                      </span>
                                    </div>
                                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                                      {items.map((t, idx) => (
                                        <div key={idx} style={{ display: "flex", justifyContent: "space-between", fontSize: "11px", color: "#475569", gap: "8px", borderTop: idx > 0 ? "1px dashed #f1f5f9" : "none", paddingTop: idx > 0 ? "3px" : 0 }}>
                                          <span>
                                            <strong>{t.payee}</strong>
                                            {t.description ? ` - ${t.description}` : ""}
                                            {t.date ? <span style={{ color: "#94a3b8", marginLeft: "4px" }}>({t.date})</span> : null}
                                          </span>
                                          <span style={{ fontFamily: "monospace", fontWeight: 600, color: "#0f172a", whiteSpace: "nowrap" }}>
                                            {t.netFormatted}
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                ))
                              ) : topTxs.length > 0 ? (
                                topTxs.slice(0, 20).map((t, idx) => (
                                  <div key={idx} style={{ display: "flex", justifyContent: "space-between", fontSize: "11.5px", color: "#334155", borderBottom: "1px solid #e2e8f0", paddingBottom: "4px" }}>
                                    <span>
                                      <span style={{ color: "#0369a1", fontWeight: 600 }}>[{t.category}]</span>{" "}
                                      <strong>{t.payee}</strong>
                                      {t.description ? ` - ${t.description}` : ""}
                                    </span>
                                    <span style={{ fontFamily: "monospace", fontWeight: 600 }}>{t.netFormatted}</span>
                                  </div>
                                ))
                              ) : (
                                <div style={{ fontSize: "12px", color: "#64748b", padding: "6px 2px" }}>
                                  No itemised supplier transactions found for {activeSlide.slideTransactions.yyMm}.
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })()}

                      {/* 4. Historical Narrative Reference (T-1 .. T-4) */}
                      <div style={{
                        flexShrink: 0,
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        overflow: "hidden",
                        background: "#f8fafc"
                      }}>
                        <div style={{
                          padding: "8px 12px",
                          background: "#f1f5f9",
                          borderBottom: "1px solid #e2e8f0",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "#334155",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center"
                        }}>
                          <span>Previous months&apos; commentary for this slide ({activeSlide.previousNarratives?.length || 0})</span>
                          {prevMonthWords > 0 && (
                            <span style={{ fontSize: "11px", fontWeight: 600, color: "#0369a1" }}>
                              Guide length: ~{prevMonthWords} words ({prevMonthBullets} bullet{prevMonthBullets === 1 ? "" : "s"})
                            </span>
                          )}
                        </div>
                        <div style={{
                          padding: "12px",
                          maxHeight: "360px",
                          overflowY: "auto",
                          display: "flex",
                          flexDirection: "column",
                          gap: "12px"
                        }}>
                          {activeSlide.previousNarratives?.length > 0 ? (
                            activeSlide.previousNarratives.map((prev, idx) => {
                              const pWords = countWords(prev.text);
                              const pBullets = countBullets(prev.text);
                              return (
                                <div
                                  key={idx}
                                  style={{
                                    background: "#ffffff",
                                    border: "1px solid #e2e8f0",
                                    borderRadius: "6px",
                                    padding: "10px 12px",
                                    flexShrink: 0
                                  }}
                                >
                                  <div style={{
                                    display: "flex",
                                    justifyContent: "space-between",
                                    alignItems: "center",
                                    marginBottom: "6px",
                                    gap: "8px",
                                    flexWrap: "wrap"
                                  }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span style={{ fontSize: "11.5px", fontWeight: 700, color: "#0f172a" }}>
                                        {formatMonthKey(prev.monthKey)} (slide {prev.slideNumber})
                                      </span>
                                      {prev.hasFlag && (
                                        <span style={{
                                          fontSize: "10px",
                                          fontWeight: 700,
                                          padding: "1px 6px",
                                          borderRadius: "999px",
                                          background: "#fef2f2",
                                          color: "#b91c1c",
                                          border: "1px solid #fecaca",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "4px"
                                        }}>
                                          <FlagIcon active />
                                          <span>Flagged</span>
                                        </span>
                                      )}
                                      <span style={{
                                        fontSize: "10.5px",
                                        fontWeight: 600,
                                        padding: "1px 7px",
                                        borderRadius: "999px",
                                        background: "#f1f5f9",
                                        color: "#475569"
                                      }}>
                                        {pWords} words · {pBullets} bullet{pBullets === 1 ? "" : "s"}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => handleUpdateSlideLocalField(activeSlide.slideNumber, "draftText", prev.text)}
                                      style={{
                                        background: "none",
                                        border: "1px solid #cbd5e1",
                                        borderRadius: "4px",
                                        padding: "2px 8px",
                                        fontSize: "11px",
                                        color: "#475569",
                                        cursor: "pointer"
                                      }}
                                    >
                                      Copy to editor
                                    </button>
                                  </div>
                                  <div style={{
                                    fontSize: "12px",
                                    color: "#334155",
                                    whiteSpace: "pre-wrap",
                                    lineHeight: 1.5
                                  }}>
                                    {prev.text}
                                  </div>
                                </div>
                              );
                            })
                          ) : (
                            <div style={{ fontSize: "12px", color: "#64748b" }}>
                              No prior month narrative found for this slide.
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* ── RIGHT PANE: NARRATIVE EDITOR & STEER CONTROLS ───────────── */}
                  {activeSlide && (
                    <div style={{
                      background: "#ffffff",
                      padding: "18px 20px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "14px",
                      overflowY: "auto"
                    }}>
                      {/* Slide Header + Interactive Red Flag Toggle */}
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap" }}>
                        <div>
                          <div style={{ fontSize: "11px", fontWeight: 700, color: "#2563eb" }}>
                            Slide {activeSlide.slideNumber} {activeSlide.chartCode ? `· ${activeSlide.chartCode}` : ""}
                          </div>
                          <h3 style={{ margin: "2px 0 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                            {activeSlide.slideTitle}
                          </h3>
                        </div>

                        <button
                          type="button"
                          onClick={(e) => handleToggleSlideFlag(activeSlide.slideNumber, e)}
                          title="Click to turn the red flag on or off for this slide (updates both the 'The flag:' bullet and the slide flag indicator when applied)"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            fontSize: "11.5px",
                            fontWeight: 600,
                            padding: "5px 11px",
                            borderRadius: "999px",
                            background: activeSlide.hasFlag ? "#fef2f2" : "#f8fafc",
                            color: activeSlide.hasFlag ? "#b91c1c" : "#475569",
                            border: `1px solid ${activeSlide.hasFlag ? "#fecaca" : "#cbd5e1"}`,
                            cursor: "pointer",
                            transition: "all 0.12s ease"
                          }}
                        >
                          <FlagIcon active={Boolean(activeSlide.hasFlag)} />
                          <span>
                            {activeSlide.hasFlag
                              ? "Red flag: On (includes 'The flag:' bullet)"
                              : "Red flag: Off (click to add flag)"}
                          </span>
                        </button>
                      </div>

                      {activeSlide.isUneditedClone && !activeSlide.draftText && (
                        <div style={{
                          padding: "8px 12px",
                          borderRadius: "6px",
                          background: "#fffbeb",
                          border: "1px solid #fde68a",
                          color: "#92400e",
                          fontSize: "12px"
                        }}>
                          This slide in the presentation currently contains last month&apos;s cloned text. Click <strong>Draft this slide</strong> to write fresh commentary for {formatMonthKey(narrativeWorkbench?.reportMonthKey || selectedReportMonthKey)}.
                        </div>
                      )}

                      {/* Steer / Context Box + Regenerate / Shorten Buttons */}
                      <div style={{
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        padding: "12px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px"
                      }}>
                        <label style={{ fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                          Optional steer or context for this slide:
                        </label>
                        <textarea
                          rows={2}
                          value={activeSlide.steerText || ""}
                          onChange={(e) => handleUpdateSlideLocalField(activeSlide.slideNumber, "steerText", e.target.value)}
                          placeholder="e.g. Mention that the £3k legal fee in G&A was a one-off trademark renewal, or keep to 1 short bullet..."
                          style={{
                            width: "100%",
                            padding: "8px 10px",
                            fontSize: "12.5px",
                            border: "1px solid #cbd5e1",
                            borderRadius: "6px",
                            boxSizing: "border-box",
                            fontFamily: "inherit",
                            resize: "vertical"
                          }}
                        />
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "11px", color: "#64748b" }}>
                            {prevMonthWords > 0
                              ? `Target guide from last month: ~${prevMonthWords} words across ${prevMonthBullets} bullet${prevMonthBullets === 1 ? "" : "s"} (max ${guideMaxWords} words).`
                              : (activeSlide.isTakeawaysSlide
                                ? "Synthesises headline performance and key takeaways across all slides."
                                : "Analyses the slide table, chart visual, and prior months' tone.")}
                          </span>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                            {activeSlide.draftText && activeSlide.draftText.trim() && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleDraftSingleSlide(activeSlide.slideNumber, "shorten")}
                                title="Condense and tighten the current draft to match last month's exact brevity"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "5px",
                                  padding: "6px 11px",
                                  background: "#ffffff",
                                  color: "#334155",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "6px",
                                  fontSize: "12px",
                                  fontWeight: 600,
                                  cursor: isBusy ? "not-allowed" : "pointer",
                                  opacity: isBusy ? 0.7 : 1
                                }}
                              >
                                <span>Shorten draft</span>
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDraftSingleSlide(activeSlide.slideNumber, "single")}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                                padding: "6px 14px",
                                background: "#0f172a",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "6px",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: isBusy ? "not-allowed" : "pointer",
                                opacity: isBusy ? 0.7 : 1
                              }}
                            >
                              {generatingSlideNum === activeSlide.slideNumber && <Spinner size="12px" color="#ffffff" />}
                              <span>
                                {generatingSlideNum === activeSlide.slideNumber
                                  ? "Drafting..."
                                  : (activeSlide.draftText ? "Regenerate slide" : "Draft this slide")}
                              </span>
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* Narrative Textarea */}
                      <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: "6px", minHeight: "260px" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                          <label style={{ fontSize: "12px", fontWeight: 600, color: "#334155" }}>
                            Slide narrative commentary:
                          </label>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                            <button
                              type="button"
                              onClick={() => {
                                const cur = activeSlide.draftText || "";
                                const prefix = cur && !cur.endsWith("\n") ? "\n• " : "• ";
                                handleUpdateSlideLocalField(activeSlide.slideNumber, "draftText", cur + prefix);
                              }}
                              style={{
                                background: "#f8fafc",
                                border: "1px solid #cbd5e1",
                                borderRadius: "4px",
                                padding: "2px 8px",
                                fontSize: "11px",
                                fontWeight: 600,
                                color: "#475569",
                                cursor: "pointer"
                              }}
                            >
                              + Bullet
                            </button>
                            {activeSlide.deckText && (
                              <button
                                type="button"
                                onClick={() => handleUpdateSlideLocalField(activeSlide.slideNumber, "draftText", activeSlide.deckText)}
                                style={{
                                  background: "#f8fafc",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "4px",
                                  padding: "2px 8px",
                                  fontSize: "11px",
                                  color: "#64748b",
                                  cursor: "pointer"
                                }}
                              >
                                Load current deck text
                              </button>
                            )}
                          </div>
                        </div>

                        <textarea
                          value={activeSlide.draftText || ""}
                          onChange={(e) => handleUpdateSlideLocalField(activeSlide.slideNumber, "draftText", e.target.value)}
                          placeholder={
                            activeSlide.isTakeawaysSlide
                              ? "Month in review\n• ...\n\nKey takeaways from this report\n• ... (see slide 6)"
                              : "• First observation...\n• Second observation..."
                          }
                          style={{
                            flex: 1,
                            width: "100%",
                            minHeight: "240px",
                            padding: "12px 14px",
                            fontSize: "13.5px",
                            lineHeight: 1.6,
                            color: "#0f172a",
                            border: "1px solid #cbd5e1",
                            borderRadius: "8px",
                            boxSizing: "border-box",
                            fontFamily: "inherit",
                            resize: "vertical"
                          }}
                        />

                        <div style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          fontSize: "11.5px",
                          color: "#64748b",
                          flexWrap: "wrap",
                          gap: "8px"
                        }}>
                          <span style={{
                            color: prevMonthWords > 0 && activeDraftWords > guideMaxWords ? "#b45309" : "#64748b",
                            fontWeight: prevMonthWords > 0 && activeDraftWords > guideMaxWords ? 600 : 400
                          }}>
                            {activeDraftWords} words
                            {prevMonthWords > 0
                              ? ` · last month: ${prevMonthWords} words (${prevMonthBullets} bullet${prevMonthBullets === 1 ? "" : "s"}, guide max: ${guideMaxWords} words)`
                              : ""}
                          </span>
                          <button
                            type="button"
                            disabled={isBusy || (!activeSlide.draftText?.trim() && Boolean(activeSlide.hasFlag) === Boolean(activeSlide.deckHasFlag))}
                            onClick={() => handleApplyNarrativeToDeck(activeSlide.slideNumber)}
                            style={{
                              background: "none",
                              border: "none",
                              color: (!isBusy && (activeSlide.draftText?.trim() || Boolean(activeSlide.hasFlag) !== Boolean(activeSlide.deckHasFlag))) ? "#2563eb" : "#94a3b8",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor: (!isBusy && (activeSlide.draftText?.trim() || Boolean(activeSlide.hasFlag) !== Boolean(activeSlide.deckHasFlag))) ? "pointer" : "not-allowed",
                              padding: 0
                            }}
                          >
                            Apply this slide only to deck →
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Modal Footer */}
              <div style={{
                padding: "14px 22px",
                borderTop: "1px solid #e2e8f0",
                background: "#f8fafc",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "12px"
              }}>
                <div style={{ fontSize: "12px", color: "#64748b" }}>
                  {narrativeDirty ? (
                    <span style={{ color: "#0369a1", fontWeight: 600 }}>
                      Unsaved edits in workbench - click &apos;Save draft&apos; or &apos;Apply all to presentation&apos;.
                    </span>
                  ) : narrativeWorkbench?.updatedAt ? (
                    <span>
                      Last saved: {new Date(narrativeWorkbench.updatedAt).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}
                    </span>
                  ) : (
                    <span>Bullets starting with &apos;• &apos; are automatically formatted into native Google Slides bullet lists.</span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setNarrativeModalClient(null)}
                    style={{
                      padding: "8px 16px",
                      background: "#ffffff",
                      color: "#334155",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: isBusy ? "not-allowed" : "pointer"
                    }}
                  >
                    Close
                  </button>

                  <button
                    type="button"
                    disabled={isBusy || actionableSlidesCount === 0}
                    onClick={handleSaveNarrativeDrafts}
                    style={{
                      padding: "8px 16px",
                      background: "#ffffff",
                      color: actionableSlidesCount === 0 ? "#94a3b8" : "#0f172a",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: (isBusy || actionableSlidesCount === 0) ? "not-allowed" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px"
                    }}
                  >
                    {narrativeSaving && <Spinner size="13px" />}
                    <span>Save draft</span>
                  </button>

                  <button
                    type="button"
                    disabled={isBusy || actionableSlidesCount === 0}
                    onClick={() => handleApplyNarrativeToDeck(null)}
                    style={{
                      padding: "8px 20px",
                      background: actionableSlidesCount === 0 ? "#94a3b8" : "#16a34a",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: (isBusy || actionableSlidesCount === 0) ? "not-allowed" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px"
                    }}
                  >
                    {narrativeApplying && <Spinner size="14px" color="#ffffff" />}
                    <span>Apply all to presentation ({actionableSlidesCount})</span>
                  </button>
                </div>
              </div>
            </div>

            {zoomedSlidePreview && (
              <div
                onClick={() => setZoomedSlidePreview(null)}
                style={{
                  position: "fixed",
                  inset: 0,
                  background: "rgba(15, 23, 42, 0.82)",
                  zIndex: 10050,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: "calc(24px + env(safe-area-inset-top, 0px)) calc(24px + env(safe-area-inset-right, 0px)) calc(24px + env(safe-area-inset-bottom, 0px)) calc(24px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
                  cursor: "zoom-out"
                }}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    maxWidth: "1280px",
                    width: "100%",
                    background: "#ffffff",
                    borderRadius: "10px",
                    overflow: "hidden",
                    boxShadow: "0 25px 50px rgba(0,0,0,0.45)"
                  }}
                >
                  <div style={{
                    padding: "10px 16px",
                    background: "#0f172a",
                    color: "#ffffff",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: "13px",
                    fontWeight: 600
                  }}>
                    <span>Slide {zoomedSlidePreview.slideNumber}: {zoomedSlidePreview.slideTitle}</span>
                    <button
                      type="button"
                      onClick={() => setZoomedSlidePreview(null)}
                      style={{
                        background: "rgba(255,255,255,0.15)",
                        border: "none",
                        color: "#ffffff",
                        borderRadius: "4px",
                        padding: "4px 10px",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer"
                      }}
                    >
                      Close preview
                    </button>
                  </div>
                  <div style={{ padding: "14px", background: "#cbd5e1", display: "flex", justifyContent: "center" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={`data:image/png;base64,${zoomedSlidePreview.base64}`}
                      alt={`Slide ${zoomedSlidePreview.slideNumber}: ${zoomedSlidePreview.slideTitle}`}
                      style={{
                        maxWidth: "100%",
                        maxHeight: "82vh",
                        objectFit: "contain",
                        borderRadius: "4px",
                        background: "#ffffff"
                      }}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* ── REPORT TABLES & SIDE-BY-SIDE CHARTS PREVIEW MODAL ──────────────── */}
      {reportPreviewClient && (
        <div
          onClick={() => setReportPreviewClient(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.65)",
            zIndex: 9998,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#f8fafc",
              borderRadius: "12px",
              width: "100%",
              maxWidth: "1420px",
              maxHeight: "min(92vh, 100%)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              boxShadow: "0 25px 50px -12px rgba(0,0,0,0.35)"
            }}
          >
            {/* Header */}
            <div style={{
              background: "#ffffff",
              borderBottom: "1px solid #e2e8f0",
              padding: "16px 24px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "16px",
              flexWrap: "wrap"
            }}>
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <h2 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
                    Management report preview — {reportPreviewClient.clientName}
                  </h2>
                  <span style={{
                    padding: "2px 10px",
                    borderRadius: "999px",
                    fontSize: "12px",
                    fontWeight: 600,
                    background: "#eff6ff",
                    color: "#1d4ed8",
                    border: "1px solid #bfdbfe"
                  }}>
                    {reportMonthLabel}
                  </span>
                </div>
                <div style={{ fontSize: "12px", color: "#64748b", marginTop: "3px" }}>
                  Side-by-side comparison of current deck charts against the native Pulse SVG Chart Engine, plus all styled report tables.
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  type="button"
                  onClick={() => setReportPreviewTab("charts")}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    border: reportPreviewTab === "charts" ? "1px solid #2563eb" : "1px solid #cbd5e1",
                    background: reportPreviewTab === "charts" ? "#2563eb" : "#ffffff",
                    color: reportPreviewTab === "charts" ? "#ffffff" : "#334155",
                    cursor: "pointer"
                  }}
                >
                  Charts comparison ({reportPreviewData?.charts?.length || 0})
                </button>
                <button
                  type="button"
                  onClick={() => setReportPreviewTab("tables")}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    border: reportPreviewTab === "tables" ? "1px solid #2563eb" : "1px solid #cbd5e1",
                    background: reportPreviewTab === "tables" ? "#2563eb" : "#ffffff",
                    color: reportPreviewTab === "tables" ? "#ffffff" : "#334155",
                    cursor: "pointer"
                  }}
                >
                  Styled tables ({reportPreviewData?.tables?.length || 0})
                </button>
                <button
                  type="button"
                  onClick={() => setReportPreviewClient(null)}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    cursor: "pointer"
                  }}
                >
                  Close
                </button>
              </div>
            </div>

            {/* Body */}
            <div style={{ padding: "20px 24px", overflowY: "auto", flex: 1 }}>
              {reportPreviewLoading && (
                <div style={{ padding: "60px 20px", textAlign: "center", color: "#475569" }}>
                  <Spinner size="24px" />
                  <div style={{ marginTop: "12px", fontSize: "13px", fontWeight: 600 }}>
                    Loading management report tables and rendering side-by-side charts...
                  </div>
                </div>
              )}

              {reportPreviewError && (
                <div style={{ padding: "16px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#b91c1c", fontSize: "13px" }}>
                  {reportPreviewError}
                </div>
              )}

              {!reportPreviewLoading && reportPreviewData && reportPreviewTab === "charts" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
                  {(reportPreviewData.charts || []).map((ch) => (
                    <div
                      key={ch.id}
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "18px 20px"
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                        <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                          Slide {ch.slideNumber} — {ch.title}
                        </div>
                        <span style={{ fontSize: "11px", color: "#64748b" }}>
                          Native SVG chart engine
                        </span>
                      </div>

                      {ch.subSparklines && ch.subSparklines.length > 0 ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                          {ch.subSparklines.map((sp) => (
                            <div
                              key={sp.chartId}
                              style={{
                                display: "grid",
                                gridTemplateColumns: sp.legacyPngDataUri ? "180px 1fr 1fr" : "180px 1fr",
                                alignItems: "center",
                                gap: "16px",
                                padding: "8px 0",
                                borderTop: "1px solid #f1f5f9"
                              }}
                            >
                              <div style={{ fontSize: "12px", fontWeight: 600, color: "#334155" }}>{sp.label}</div>
                              {sp.legacyPngDataUri && (
                                <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "6px", textAlign: "center" }}>
                                  <div style={{ fontSize: "10px", color: "#64748b", marginBottom: "4px" }}>Current deck chart</div>
                                  {/* eslint-disable-next-line @next/next/no-img-element */}
                                  <img src={sp.legacyPngDataUri} alt={sp.label} style={{ height: "44px", objectFit: "contain" }} />
                                </div>
                              )}
                              <div style={{ background: "#ffffff", border: "1px solid #bfdbfe", borderRadius: "6px", padding: "6px", textAlign: "center" }}>
                                <div style={{ fontSize: "10px", color: "#1d4ed8", marginBottom: "4px", fontWeight: 600 }}>New native Pulse SVG</div>
                                <div dangerouslySetInnerHTML={{ __html: sp.svg }} style={{ display: "inline-block" }} />
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div style={{
                          display: "grid",
                          gridTemplateColumns: ch.legacyPngDataUri ? "1fr 1fr" : "1fr",
                          gap: "20px"
                        }}>
                          {ch.legacyPngDataUri && (
                            <div>
                              <div style={{ fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "6px" }}>
                                Current Google Sheets chart (from Google Slides deck)
                              </div>
                              <div style={{
                                background: "#ffffff",
                                border: "1px solid #cbd5e1",
                                borderRadius: "8px",
                                padding: "12px",
                                display: "flex",
                                justifyContent: "center",
                                alignItems: "center"
                              }}>
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src={ch.legacyPngDataUri} alt={ch.title} style={{ maxWidth: "100%", maxHeight: "360px", objectFit: "contain" }} />
                              </div>
                            </div>
                          )}
                          <div>
                            <div style={{ fontSize: "12px", fontWeight: 600, color: "#1d4ed8", marginBottom: "6px" }}>
                              New native Pulse SVG chart (100% spreadsheet-free)
                            </div>
                            <div
                              style={{
                                background: "#ffffff",
                                border: "2px solid #93c5fd",
                                borderRadius: "8px",
                                padding: "12px",
                                display: "flex",
                                justifyContent: "center",
                                alignItems: "center"
                              }}
                              dangerouslySetInnerHTML={{
                                __html: ch.svg.replace(/width="\d+" height="\d+"/, 'style="width:100%;height:auto;max-height:360px;"')
                              }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {!reportPreviewLoading && reportPreviewData && reportPreviewTab === "tables" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
                  {(reportPreviewData.tables || []).map((tbl) => (
                    <div
                      key={tbl.code}
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "18px 20px"
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
                        <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
                          {tbl.label} <span style={{ color: "#2563eb", fontFamily: "monospace", fontSize: "12px", marginLeft: "6px" }}>{tbl.code}</span>
                        </div>
                        <span style={{ fontSize: "11px", color: "#64748b" }}>{tbl.range}</span>
                      </div>
                      <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                          <tbody>
                            {(tbl.rows || []).map((row, rIdx) => {
                              const isCollapsedRow =
                                Array.isArray(row) &&
                                row.length > 0 &&
                                row.every((c) => !String(c?.v || "").trim() && Number(c?.fontSize) === 1);
                              return (
                                <tr key={rIdx} style={isCollapsedRow ? { height: "2px", lineHeight: "2px" } : undefined}>
                                  {(row || []).map((cell, cIdx) => (
                                    <td
                                      key={cIdx}
                                      style={{
                                        background: cell.bg || "#ffffff",
                                        color: cell.fg || "#000000",
                                        fontWeight: cell.b ? 700 : 400,
                                        fontStyle: cell.i ? "italic" : "normal",
                                        textAlign: cell.a === "right" ? "right" : (cell.a === "center" ? "center" : "left"),
                                        padding: isCollapsedRow ? "1px 8px" : "5px 8px",
                                        fontSize: isCollapsedRow ? "1px" : undefined,
                                        lineHeight: isCollapsedRow ? "2px" : undefined,
                                        height: isCollapsedRow ? "2px" : undefined,
                                        border: "1px solid #e2e8f0",
                                        whiteSpace: "nowrap"
                                      }}
                                    >
                                      {isCollapsedRow ? "" : (cell.v || "\u00A0")}
                                    </td>
                                  ))}
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <ReportStyleEditorModal
        isOpen={showStyleEditorModal}
        onClose={() => setShowStyleEditorModal(false)}
      />
    </div>
  );
}
