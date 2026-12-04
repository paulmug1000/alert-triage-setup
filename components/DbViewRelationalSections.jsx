import React from "react";
import Spinner from "./Spinner";
import {
  CLOCK_SCHEDULE_OPTIONS,
  actionBtnBase,
  cardStyle,
  formatCronScheduleLabel,
  formatTimestamp,
} from "./dbViewHelpers";

export default function DbViewRelationalSections({ ctx }) {
  const {
    activeAndRunning,
    activeClientName,
    activeClientObj,
    activeOp,
    allClients,
    clockEnabled,
    copied0012Sql,
    copied0013Sql,
    copied0014Sql,
    copied0015Sql,
    cs,
    handleBackfillRelationalInputs,
    handleBackfillRelationalJobs,
    handleBackfillRelationalMaster,
    handleBackfillRelationalRecon,
    handleSetClientInputsMode,
    handleSetClientInputsReadMode,
    handleSetClientJobsMode,
    handleSetClientJobsReadMode,
    handleSetClientMasterIngestionMode,
    handleSetClientMasterReadMode,
    handleSetClientReconMode,
    handleSetClientReconReadMode,
    handleSetClockEnabled,
    handleSetClockSchedule,
    handleTriggerClockNow,
    handleVerifyRelationalInputsParity,
    handleVerifyRelationalInputsReadParity,
    handleVerifyRelationalMasterParity,
    handleVerifyRelationalMasterReadParity,
    handleVerifyRelationalParity,
    handleVerifyRelationalReadParity,
    handleVerifyRelationalReconParity,
    handleVerifyRelationalReconReadParity,
    isBusy,
    relationalInputsParityReport,
    relationalInputsReadParityReport,
    relationalMasterParityReport,
    relationalMasterReadParityReport,
    relationalParityReport,
    relationalReconParityReport,
    relationalReconReadParityReport,
    rpcReady,
    s2Ready,
    setCopied0012Sql,
    setCopied0013Sql,
    setCopied0014Sql,
    setCopied0015Sql,
    setRelationalInputsParityReport,
    setRelationalInputsReadParityReport,
    setRelationalMasterParityReport,
    setRelationalMasterReadParityReport,
    setRelationalParityReport,
    setRelationalReconParityReport,
    setRelationalReconReadParityReport,
    stage2Data,
  } = ctx;
  return (
    <>
          {/* SECTION 4: Supabase 30-minute cron scheduler */}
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

          {/* SECTION 4.5: Phase 2 Relational Jobs Engine */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational jobs engine (Phase 2)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  UUID-backed storage for jobs, retainer series, unlimited invoices, and direct expenses with lossless projection back into virtual grids.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase2Jobs?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase2Jobs?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase2Jobs?.schemaReady ? "Schema ready (0012)" : "Migration 0012 required"}
                </span>
                {stage2Data?.phase2Jobs?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase2Jobs.relationalModeClientsCount || 0} relational · ${stage2Data.phase2Jobs.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase2Jobs?.schemaReady && stage2Data?.phase2Jobs?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0012 in the Supabase SQL editor to create pulse_retainer_series, pulse_jobs, pulse_job_invoices, and pulse_job_expenses.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase2Jobs.migrationSql);
                      setCopied0012Sql(true);
                      setTimeout(() => setCopied0012Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0012Sql ? "Copied migration 0012 SQL" : "Copy migration 0012 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase2Jobs?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Relational jobs", value: stage2Data.phase2Jobs.totalJobs || 0 },
                  { label: "Retainer series", value: stage2Data.phase2Jobs.totalSeries || 0 },
                  { label: "Job invoices", value: stage2Data.phase2Jobs.totalInvoices || 0 },
                  { label: "Direct expenses", value: stage2Data.phase2Jobs.totalExpenses || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalJobs(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase2Jobs?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase2Jobs?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase2Jobs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_backfill_one" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalJobs(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase2Jobs?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase2Jobs?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase2Jobs?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase2Jobs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_backfill_all" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify relational parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientJobsMode(
                    activeClientObj?.jobsMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase2Jobs?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.jobsMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase2Jobs?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.jobsMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase2Jobs?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.jobsMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase2Jobs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.jobsMode === "relational"
                    ? `Revert ${activeClientName} to grid jobs`
                    : `Switch ${activeClientName} to relational jobs`}
                </span>
              </button>

              {activeClientObj?.jobsMode === "relational" && (
                <button
                  type="button"
                  disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                  onClick={() =>
                    handleSetClientJobsReadMode(
                      activeClientObj?.jobsReadMode === "relational" ? "grid" : "relational",
                      activeClientName
                    )
                  }
                  style={{
                    ...actionBtnBase,
                    background: activeClientObj?.jobsReadMode === "relational" ? "#fff7ed" : "#ecfeff",
                    borderColor: activeClientObj?.jobsReadMode === "relational" ? "#fed7aa" : "#67e8f9",
                    color: activeClientObj?.jobsReadMode === "relational" ? "#9a3412" : "#155e75",
                    cursor: isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>
                    {activeClientObj?.jobsReadMode === "relational"
                      ? `Revert ${activeClientName} to grid reads`
                      : `Switch ${activeClientName} to direct relational reads`}
                  </span>
                </button>
              )}

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_read_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify read payload parity (${allClients.length})`}</span>
              </button>
            </div>

            {relationalParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalParityReport.mismatchClientsCount > 0 || relationalParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational jobs parity (${formatTimestamp(relationalParityReport.checkedAt)}) — ${relationalParityReport.matchedClientsCount || 0} of ${relationalParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Confirmed: ${r.confirmedJobsCount}, Pipeline: ${r.pipelineJobsCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.confirmedJobsCount || 0}c/${r.pipelineJobsCount || 0}p (${r.source})` : r.error || `${r.totalMismatchCount} diffs`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4.6: Phase 3 Relational Operating Inputs Engine */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational operating inputs engine (Phase 3)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  Zero-cap UUID tables for salaries, outgoings, contractor OutgNotes blocks, NB to find, budgets, cash overrides, and per-bank balances.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase3Inputs?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase3Inputs?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase3Inputs?.schemaReady ? "Schema ready (0013)" : "Migration 0013 required"}
                </span>
                {stage2Data?.phase3Inputs?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase3Inputs.inputsModeClientsCount || 0} relational · ${stage2Data.phase3Inputs.inputsReadModeClientsCount || 0} direct reads · ${stage2Data.phase3Inputs.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase3Inputs?.schemaReady && stage2Data?.phase3Inputs?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0013 in the Supabase SQL editor to create the 7 Phase 3 operating input tables and notes foreign keys.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase3Inputs.migrationSql);
                      setCopied0013Sql(true);
                      setTimeout(() => setCopied0013Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0013Sql ? "Copied migration 0013 SQL" : "Copy migration 0013 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase3Inputs?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Employees", value: stage2Data.phase3Inputs.totalEmployees || 0 },
                  { label: "Outgoing items", value: stage2Data.phase3Inputs.totalOutgoingItems || 0 },
                  { label: "Contractor entries", value: stage2Data.phase3Inputs.totalContractorEntries || 0 },
                  { label: "Budget lines", value: stage2Data.phase3Inputs.totalBudgetItems || 0 },
                  { label: "Cash adjustments", value: stage2Data.phase3Inputs.totalCashAdjustments || 0 },
                  { label: "Bank balances", value: stage2Data.phase3Inputs.totalCashBankBalances || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalInputs(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase3Inputs?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase3Inputs?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_backfill_one" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalInputs(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase3Inputs?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase3Inputs?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase3Inputs?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_backfill_all" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalInputsParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify inputs parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientInputsMode(
                    activeClientObj?.inputsMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase3Inputs?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.inputsMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase3Inputs?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.inputsMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase3Inputs?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.inputsMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.inputsMode === "relational"
                    ? `Revert ${activeClientName} to grid inputs`
                    : `Switch ${activeClientName} to relational inputs`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() => handleVerifyRelationalInputsReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_read_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify read payload parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational" || isBusy}
                onClick={() =>
                  handleSetClientInputsReadMode(
                    activeClientObj?.inputsReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.inputsReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.inputsReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.inputsReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.inputsReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to direct relational reads`}
                </span>
              </button>
            </div>

            {relationalInputsReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalInputsReadParityReport.mismatchClientsCount > 0 || relationalInputsReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational operating inputs read parity (${formatTimestamp(relationalInputsReadParityReport.checkedAt)}) — ${relationalInputsReadParityReport.matchedClientsCount || 0} of ${relationalInputsReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalInputsReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalInputsReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? "100% match across all 11 PMA & Portal operating-input endpoints" : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? "100% match" : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalInputsParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalInputsParityReport.mismatchClientsCount > 0 || relationalInputsParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational operating inputs parity (${formatTimestamp(relationalInputsParityReport.checkedAt)}) — ${relationalInputsParityReport.matchedClientsCount || 0} of ${relationalInputsParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalInputsParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalInputsParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Employees: ${r.employeesCount}, Outgoings: ${r.outgoingItemsCount}, Entries: ${r.contractorEntriesCount}, Budget: ${r.budgetItemsCount}, Cash: ${r.cashAdjustmentsCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.employeesCount || 0}e/${r.outgoingItemsCount || 0}o/${r.contractorEntriesCount || 0}n (${r.source})` : r.error || `${r.totalMismatchCount} diffs`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4b: Relational Master Ingestion & Comparison Engine (Phase 4A + 4B) */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational master ingestion & comparison engine (Phase 4A + 4B)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  UUID-keyed relational tables for accounting invoices, direct costs, P&L lines, CRM deals, time tracking, and SQL-backed master comparison views.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase4Master?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase4Master?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase4Master?.schemaReady ? "Schema ready (0014)" : "Migration 0014 required"}
                </span>
                {stage2Data?.phase4Master?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase4Master.masterIngestionModeClientsCount || 0} relational · ${stage2Data.phase4Master.masterReadModeClientsCount || 0} SQL reads · ${stage2Data.phase4Master.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase4Master?.schemaReady && stage2Data?.phase4Master?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0014 in the Supabase SQL editor to upgrade the 5 Phase 4 ingestion tables, foreign keys, and master sync config table.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase4Master.migrationSql);
                      setCopied0014Sql(true);
                      setTimeout(() => setCopied0014Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0014Sql ? "Copied migration 0014 SQL" : "Copy migration 0014 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase4Master?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Accounting invoices", value: stage2Data.phase4Master.totalInvoices || 0 },
                  { label: "Direct costs", value: stage2Data.phase4Master.totalDirectCosts || 0 },
                  { label: "P&L lines", value: stage2Data.phase4Master.totalPlLines || 0 },
                  { label: "CRM deals", value: stage2Data.phase4Master.totalCrmDeals || 0 },
                  { label: "Time entries", value: stage2Data.phase4Master.totalTimeEntries || 0 },
                  { label: "Sync configs", value: stage2Data.phase4Master.totalConfigTabs || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase4Master?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalMaster(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Master?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase4Master?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase4Master?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === `backfill_master_${activeClientName}` && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Master?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalMaster(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Master?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase4Master?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase4Master?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase4Master?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_master_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalMasterParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_master_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify master parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Master?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientMasterIngestionMode(
                    activeClientObj?.masterIngestionMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Master?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.masterIngestionMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase4Master?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.masterIngestionMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase4Master?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.masterIngestionMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase4Master?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.masterIngestionMode === "relational"
                    ? `Revert ${activeClientName} to grid master`
                    : `Switch ${activeClientName} to relational master`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalMasterReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_master_read_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify comparison SQL parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={
                  !stage2Data?.phase4Master?.schemaReady ||
                  activeClientObj?.masterIngestionMode !== "relational" ||
                  isBusy
                }
                onClick={() =>
                  handleSetClientMasterReadMode(
                    activeClientObj?.masterReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.masterReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.masterReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.masterReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.masterReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to SQL comparison reads`}
                </span>
              </button>
            </div>

            {relationalMasterReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalMasterReadParityReport.mismatchClientsCount > 0 || relationalMasterReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational comparison SQL read parity (${formatTimestamp(relationalMasterReadParityReport.checkedAt)}) — ${relationalMasterReadParityReport.matchedClientsCount || 0} of ${relationalMasterReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalMasterReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalMasterReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? `100% match across InvComp, DirComp, PLComp, CRMList, CRMComp, TimeComp (${r.source})` : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `100% match (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalMasterParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalMasterParityReport.mismatchClientsCount > 0 || relationalMasterParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational master ingestion parity (${formatTimestamp(relationalMasterParityReport.checkedAt)}) — ${relationalMasterParityReport.matchedClientsCount || 0} of ${relationalMasterParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalMasterParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalMasterParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Invoices: ${r.invoicesCount}, Costs: ${r.directCostsCount}, P&L: ${r.plLinesCount}, CRM: ${r.crmDealsCount}, Time: ${r.timeEntriesCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.invoicesCount || 0}i/${r.directCostsCount || 0}d/${r.plLinesCount || 0}p/${r.crmDealsCount || 0}c/${r.timeEntriesCount || 0}t (${r.source})` : r.error || `${r.totalMismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4c: Relational bank reconciliation engine (Phase 4C) */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational bank reconciliation engine (Phase 4C)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  SQL-native monthly reconciliation periods, bank transaction items, unreconciled items, auto-categorization learning maps, and recon configuration tables.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase4Recon?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase4Recon?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase4Recon?.schemaReady ? "Schema ready (0015)" : "Migration 0015 required"}
                </span>
                {stage2Data?.phase4Recon?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase4Recon.reconModeClientsCount || 0} relational · ${stage2Data.phase4Recon.reconReadModeClientsCount || 0} SQL reads · ${stage2Data.phase4Recon.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase4Recon?.schemaReady && stage2Data?.phase4Recon?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0015 in the Supabase SQL editor to upgrade bank_recon_periods, bank_recon_items, and bank_recon_learning_map and create pulse_recon_configs.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase4Recon.migrationSql);
                      setCopied0015Sql(true);
                      setTimeout(() => setCopied0015Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0015Sql ? "Copied migration 0015 SQL" : "Copy migration 0015 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase4Recon?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Recon periods", value: stage2Data.phase4Recon.totalPeriods || 0 },
                  { label: "Completed periods", value: stage2Data.phase4Recon.completedPeriods || 0 },
                  { label: "Bank transactions", value: stage2Data.phase4Recon.totalReconciledItems || 0 },
                  { label: "Unreconciled items", value: stage2Data.phase4Recon.totalUnreconciledItems || 0 },
                  { label: "Learning rules", value: stage2Data.phase4Recon.totalLearningRules || 0 },
                  { label: "Recon configs", value: stage2Data.phase4Recon.totalReconConfigs || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase4Recon?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalRecon(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Recon?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase4Recon?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase4Recon?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === `backfill_recon_${activeClientName}` && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Recon?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalRecon(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Recon?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase4Recon?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase4Recon?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase4Recon?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_recon_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalReconParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_recon_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify recon parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Recon?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientReconMode(
                    activeClientObj?.reconMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Recon?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.reconMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase4Recon?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.reconMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase4Recon?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.reconMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase4Recon?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.reconMode === "relational"
                    ? `Revert ${activeClientName} to grid recon`
                    : `Switch ${activeClientName} to relational recon`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalReconReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_recon_read_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify recon SQL read parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={
                  !stage2Data?.phase4Recon?.schemaReady ||
                  activeClientObj?.reconMode !== "relational" ||
                  isBusy
                }
                onClick={() =>
                  handleSetClientReconReadMode(
                    activeClientObj?.reconReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.reconReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.reconReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.reconReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.reconReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to SQL recon reads`}
                </span>
              </button>
            </div>

            {relationalReconReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalReconReadParityReport.mismatchClientsCount > 0 || relationalReconReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational bank recon SQL read parity (${formatTimestamp(relationalReconReadParityReport.checkedAt)}) — ${relationalReconReadParityReport.matchedClientsCount || 0} of ${relationalReconReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalReconReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalReconReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? `100% match across ${r.periodsCount || 0} period tabs, learning map (${r.learningRulesCount || 0}), and config tabs (${r.source})` : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.periodsCount || 0}m / ${r.learningRulesCount || 0}l (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalReconParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalReconParityReport.mismatchClientsCount > 0 || relationalReconParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational bank recon parity (${formatTimestamp(relationalReconParityReport.checkedAt)}) — ${relationalReconParityReport.matchedClientsCount || 0} of ${relationalReconParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalReconParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalReconParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Periods: ${r.periodsCount}, Items: ${(r.reconciledItemsCount || 0) + (r.unreconciledItemsCount || 0)}, Learning: ${r.learningRulesCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.periodsCount || 0}m/${(r.reconciledItemsCount || 0) + (r.unreconciledItemsCount || 0)}it/${r.learningRulesCount || 0}l (${r.source})` : r.error || `${r.totalMismatchCount || r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

    </>
  );
}
