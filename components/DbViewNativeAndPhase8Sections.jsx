import React from "react";
import Spinner from "./Spinner";
import { actionBtnBase, cardStyle, formatTimestamp } from "./dbViewHelpers";

export default function DbViewNativeAndPhase8Sections({ ctx }) {
  const {
    accountingInvariantsReport,
    activeClientName,
    activeClientObj,
    activeOp,
    allClients,
    copied0016Sql,
    copied0017Sql,
    copied0018Sql,
    copied0019Sql,
    copied0020Sql,
    copied0023Sql,
    copied0024Sql,
    copied0025Sql,
    copied0026Sql,
    copied0027Sql,
    copied0028Sql,
    copied0029Sql,
    gridReadinessReport,
    gridRetirementResult,
    handleBackfillNativeClientCalc,
    handleBackfillNativeConnectors,
    handleBackfillNativeMasterComparisons,
    handleBackfillNativeSync,
    handleBackfillPhase8Foundation,
    handleBackfillRelationalDiscrepancies,
    handleBackfillRelationalFinancials,
    handleCompactClientTabBlueprints,
    handleMigrateBridgeBaselines,
    handlePromotePhase8PureRelational,
    handlePruneLegacyComparisonGrids,
    handleRetireGridStorage,
    handleSetClientCalcExecMode,
    handleSetClientComparisonExecMode,
    handleSetClientComputeMode,
    handleSetClientConnectorPullMode,
    handleSetClientFinancialsMode,
    handleSetClientFinancialsReadMode,
    handleSetClientJobsWriteMode,
    handleSetClientMasterComputeMode,
    handleSetClientPhase8Mode,
    handleSetClientProactiveExecMode,
    handleSetClientSyncOrchestratorMode,
    handleVerifyAccountingInvariants,
    handleVerifyDirectWritesParity,
    handleVerifyGridReadiness,
    handleVerifyNativeClientCalcParity,
    handleVerifyNativeConnectorsParity,
    handleVerifyNativeMasterCompParity,
    handleVerifyNativeSyncParity,
    handleVerifyPhase7eParity,
    handleVerifyPhase8aParity,
    handleVerifyPhase8dParity,
    handleVerifyPhase8eParity,
    handleVerifyPhase8fParity,
    handleVerifyRelationalCalcParity,
    handleVerifyRelationalDiscrepanciesParity,
    handleVerifyRelationalFinancialsParity,
    handleVerifyRelationalFinancialsReadParity,
    handleVerifyRelationalProactiveParity,
    isBusy,
    nativeClientCalcParityReport,
    nativeConnectorsMockReport,
    nativeConnectorsParityReport,
    nativeMasterCompParityReport,
    nativeSyncParityReport,
    nativeSyncReplayReport,
    phase7PruneResult,
    phase7aParityReport,
    phase7bParityReport,
    phase7cParityReport,
    phase7dCompactResult,
    phase7dParityReport,
    phase7eParityReport,
    phase8PromoteResult,
    phase8aBackfillResult,
    phase8aParityReport,
    phase8dParityReport,
    phase8eParityReport,
    phase8fParityReport,
    relationalFinancialsParityReport,
    relationalFinancialsReadParityReport,
    s2Ready,
    setAccountingInvariantsReport,
    setCopied0016Sql,
    setCopied0017Sql,
    setCopied0018Sql,
    setCopied0019Sql,
    setCopied0020Sql,
    setCopied0023Sql,
    setCopied0024Sql,
    setCopied0025Sql,
    setCopied0026Sql,
    setCopied0027Sql,
    setCopied0028Sql,
    setCopied0029Sql,
    setGridReadinessReport,
    setGridRetirementResult,
    setNativeClientCalcParityReport,
    setNativeConnectorsMockReport,
    setNativeConnectorsParityReport,
    setNativeMasterCompParityReport,
    setNativeSyncParityReport,
    setNativeSyncReplayReport,
    setRelationalFinancialsParityReport,
    setRelationalFinancialsReadParityReport,
    stage2Data,
  } = ctx;
  return (
    <>
          {/* SECTION 4d: Native financial calculation engine (Phase 5A + 5B + 5C) */}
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
                  Native financial calculation engine (Phase 5A + 5B + 5C)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  SQL-native monthly job rollups, Year 0 baselines, 3-year P&L and KPI statements, 36-month VAT schedules, and 36-month cash flow forecasts.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase5Financials?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase5Financials?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase5Financials?.schemaReady ? "Schema ready (0016)" : "Migration 0016 required"}
                </span>
                {stage2Data?.phase5Financials?.schemaReady && (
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
                    {`${stage2Data.phase5Financials.financialsModeClientsCount || 0} relational · ${stage2Data.phase5Financials.financialsReadModeClientsCount || 0} SQL reads · ${stage2Data.phase5Financials.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase5Financials?.schemaReady && stage2Data?.phase5Financials?.migrationSql && (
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
                  Run migration 0016 in the Supabase SQL editor to create pulse_job_monthly_rollups, pulse_year0_lines, pulse_financial_statements, pulse_vat_schedules, pulse_cashflow_lines, and pulse_financial_configs.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase5Financials.migrationSql);
                      setCopied0016Sql(true);
                      setTimeout(() => setCopied0016Sql(false), 2500);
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
                  {copied0016Sql ? "Copied migration 0016 SQL" : "Copy migration 0016 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase5Financials?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Job rollups (5A)", value: stage2Data.phase5Financials.totalRollupMonths || 0 },
                  { label: "Year 0 lines (5A)", value: stage2Data.phase5Financials.totalYear0Lines || 0 },
                  { label: "Statements (5B)", value: stage2Data.phase5Financials.totalStatementLines || 0 },
                  { label: "VAT rows (5C)", value: stage2Data.phase5Financials.totalVatRows || 0 },
                  { label: "Cash flow rows (5C)", value: stage2Data.phase5Financials.totalCashflowLines || 0 },
                  { label: "Financial configs", value: stage2Data.phase5Financials.totalFinancialConfigs || 0 },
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
                disabled={!stage2Data?.phase5Financials?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalFinancials(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase5Financials?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase5Financials?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase5Financials?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === `backfill_financials_${activeClientName}` && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase5Financials?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalFinancials(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase5Financials?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase5Financials?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase5Financials?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase5Financials?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_financials_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalFinancialsParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_financials_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify financials parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase5Financials?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientFinancialsMode(
                    activeClientObj?.financialsMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase5Financials?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.financialsMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase5Financials?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.financialsMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase5Financials?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.financialsMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase5Financials?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.financialsMode === "relational"
                    ? `Revert ${activeClientName} to grid financials`
                    : `Switch ${activeClientName} to relational financials`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalFinancialsReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_financials_read_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify financials SQL read parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={
                  !stage2Data?.phase5Financials?.schemaReady ||
                  activeClientObj?.financialsMode !== "relational" ||
                  isBusy
                }
                onClick={() =>
                  handleSetClientFinancialsReadMode(
                    activeClientObj?.financialsReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.financialsReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.financialsReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.financialsReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.financialsReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to SQL financial reads`}
                </span>
              </button>
            </div>

            {relationalFinancialsReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalFinancialsReadParityReport.mismatchClientsCount > 0 || relationalFinancialsReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational financials SQL & Portal read parity (${formatTimestamp(relationalFinancialsReadParityReport.checkedAt)}) — ${relationalFinancialsReadParityReport.matchedClientsCount || 0} of ${relationalFinancialsReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalFinancialsReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalFinancialsReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? `100% match across ${r.tabsChecked || 0} tabs, ${r.statementLinesCount || 0} statement lines, ${r.cashflowLinesCount || 0} cash flow lines & Portal payloads (${r.source})` : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.statementLinesCount || 0}s/${r.cashflowLinesCount || 0}cf (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalFinancialsParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalFinancialsParityReport.mismatchClientsCount > 0 || relationalFinancialsParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational financial calculation parity (${formatTimestamp(relationalFinancialsParityReport.checkedAt)}) — ${relationalFinancialsParityReport.matchedClientsCount || 0} of ${relationalFinancialsParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalFinancialsParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalFinancialsParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Rollups: ${r.rollupMonthsCount}, Year0: ${r.year0LinesCount}, Statements: ${r.statementLinesCount}, VAT: ${r.vatRowsCount}, Cash: ${r.cashflowLinesCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.rollupMonthsCount || 0}r/${r.statementLinesCount || 0}s/${r.cashflowLinesCount || 0}cf (${r.source})` : r.error || `${r.totalMismatchCount || r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4e: Native calculation and master comparison engine (Phase 6A + 6B + Gate 4) */}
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
                  Native calculation, comparison, connector, sync, and grid retirement engine (Phase 6A–6E)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  Decouples client recalculation, master comparisons, connector pulls, and automation sync logs from legacy grid blobs and manages grid storage retirement.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6NativeCompute?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6NativeCompute?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6NativeCompute?.schemaReady ? "Schema ready (0017)" : "Migration 0017 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6NativeConnectors?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6NativeConnectors?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6NativeConnectors?.schemaReady ? "Schema ready (0018)" : "Migration 0018 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6NativeSync?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6NativeSync?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6NativeSync?.schemaReady ? "Schema ready (0019)" : "Migration 0019 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6GridRetirement?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6GridRetirement?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6GridRetirement?.schemaReady ? "Schema ready (0020)" : "Migration 0020 required"}
                </span>
                {stage2Data?.phase6NativeCompute?.schemaReady && (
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
                    {`${stage2Data.phase6NativeCompute.clientComputeNativeCount || 0} native calc · ${stage2Data.phase6NativeCompute.masterComputeNativeCount || 0} native master · ${stage2Data?.phase6NativeConnectors?.connectorNativeCount || 0} native pulls · ${stage2Data?.phase6NativeSync?.syncOrchestratorNativeCount || 0} native sync · ${stage2Data?.phase6GridRetirement?.retiredClientsCount || 0} grid retired`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase6NativeCompute?.schemaReady && stage2Data?.phase6NativeCompute?.migrationSql && (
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
                  Run migration 0017 in the Supabase SQL editor to add client compute mode columns, pulse_client_tab_blueprints, master context columns, and pulse_master_comparisons.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6NativeCompute.migrationSql);
                      setCopied0017Sql(true);
                      setTimeout(() => setCopied0017Sql(false), 2500);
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
                  {copied0017Sql ? "Copied migration 0017 SQL" : "Copy migration 0017 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase6NativeConnectors?.schemaReady && stage2Data?.phase6NativeConnectors?.migrationSql && (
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
                  Run migration 0018 in the Supabase SQL editor to add connector pull mode and bridge state columns for phase 6C native connectors.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6NativeConnectors.migrationSql);
                      setCopied0018Sql(true);
                      setTimeout(() => setCopied0018Sql(false), 2500);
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
                  {copied0018Sql ? "Copied migration 0018 SQL" : "Copy migration 0018 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase6NativeSync?.schemaReady && stage2Data?.phase6NativeSync?.migrationSql && (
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
                  Run migration 0019 in the Supabase SQL editor to add sync orchestrator mode, pulse_automation_logs, pulse_execution_logs, and master auxiliary config columns.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6NativeSync.migrationSql);
                      setCopied0019Sql(true);
                      setTimeout(() => setCopied0019Sql(false), 2500);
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
                  {copied0019Sql ? "Copied migration 0019 SQL" : "Copy migration 0019 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase6GridRetirement?.schemaReady && stage2Data?.phase6GridRetirement?.migrationSql && (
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
                  Run migration 0020 in the Supabase SQL editor to add sheet_bridge_baseline and grid storage retirement tracking for phase 6E.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6GridRetirement.migrationSql);
                      setCopied0020Sql(true);
                      setTimeout(() => setCopied0020Sql(false), 2500);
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
                  {copied0020Sql ? "Copied migration 0020 SQL" : "Copy migration 0020 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase6NativeCompute?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Blueprint tabs (6A)", value: stage2Data.phase6NativeCompute.totalClientBlueprintTabs || 0 },
                  { label: "Master comparisons (6B)", value: stage2Data.phase6NativeCompute.totalMasterComparisons || 0 },
                  { label: "Native client calc", value: stage2Data.phase6NativeCompute.clientComputeNativeCount || 0 },
                  { label: "Native master comp", value: stage2Data.phase6NativeCompute.masterComputeNativeCount || 0 },
                  { label: "6A backfilled clients", value: stage2Data.phase6NativeCompute.clientBackfilledCount || 0 },
                  { label: "6B backfilled clients", value: stage2Data.phase6NativeCompute.masterBackfilledCount || 0 },
                  { label: "Native connectors (6C)", value: stage2Data?.phase6NativeConnectors?.connectorNativeCount || 0 },
                  { label: "6C backfilled clients", value: stage2Data?.phase6NativeConnectors?.backfilledCount || 0 },
                  ...(stage2Data?.phase6NativeSync?.schemaReady
                    ? [
                        { label: "Native sync (6D)", value: stage2Data?.phase6NativeSync?.syncOrchestratorNativeCount || 0 },
                        { label: "6D backfilled clients", value: stage2Data?.phase6NativeSync?.totalBackfilledConfigs || 0 },
                        { label: "Automation log rows", value: stage2Data?.phase6NativeSync?.totalAutoLogs || 0 },
                        { label: "Execution log rows", value: stage2Data?.phase6NativeSync?.totalExecLogs || 0 },
                      ]
                    : []),
                  ...(stage2Data?.phase6GridRetirement?.schemaReady
                    ? [
                        { label: "Grid retired (6E)", value: stage2Data?.phase6GridRetirement?.retiredClientsCount || 0 },
                        { label: "Remaining grid rows", value: stage2Data?.phase6GridRetirement?.remainingGridRows || 0 },
                        { label: "Migrated baselines", value: stage2Data?.phase6GridRetirement?.migratedBaselinesCount || 0 },
                      ]
                    : []),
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

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "8px" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeClientCalc(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_client_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6A blueprints (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeClientCalcParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_client_calc_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify 6A client parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.clientComputeMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientComputeMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.clientComputeMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.clientComputeMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.clientComputeMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.clientComputeMode === "native"
                    ? `Revert ${activeClientName} 6A to grid_gas`
                    : activeClientObj?.clientComputeMode === "shadow"
                      ? `Switch ${activeClientName} 6A to native`
                      : `Switch ${activeClientName} 6A to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeMasterComparisons(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_master_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6B master comparisons (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeMasterCompParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_master_comp_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify 6B master parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.masterComputeMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientMasterComputeMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.masterComputeMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.masterComputeMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.masterComputeMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.masterComputeMode === "native"
                    ? `Revert ${activeClientName} 6B to grid_gas`
                    : activeClientObj?.masterComputeMode === "shadow"
                      ? `Switch ${activeClientName} 6B to native`
                      : `Switch ${activeClientName} 6B to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyAccountingInvariants(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "accounting_invariants" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Run accounting invariants (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeConnectors?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeConnectors(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeConnectors?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeConnectors?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeConnectors?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeConnectors?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_connectors_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6C connectors (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeConnectorsParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_connectors_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify 6C connectors and replay`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeConnectors?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.connectorPullMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientConnectorPullMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeConnectors?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.connectorPullMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeConnectors?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.connectorPullMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeConnectors?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.connectorPullMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeConnectors?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.connectorPullMode === "native"
                    ? `Revert ${activeClientName} 6C to grid_gas`
                    : activeClientObj?.connectorPullMode === "shadow"
                      ? `Switch ${activeClientName} 6C to native`
                      : `Switch ${activeClientName} 6C to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeSync?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeSync(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeSync?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeSync?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeSync?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeSync?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_sync_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6D sync (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeSyncParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_sync_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>Verify 6D sync and replay</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeSync?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.syncOrchestratorMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientSyncOrchestratorMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeSync?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.syncOrchestratorMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeSync?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.syncOrchestratorMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeSync?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.syncOrchestratorMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeSync?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.syncOrchestratorMode === "native"
                    ? `Revert ${activeClientName} 6D to grid_gas`
                    : activeClientObj?.syncOrchestratorMode === "shadow"
                      ? `Switch ${activeClientName} 6D to native`
                      : `Switch ${activeClientName} 6D to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={handleVerifyGridReadiness}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "verify_grid_readiness" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>Verify 6E zero-grid readiness</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6GridRetirement?.schemaReady || isBusy}
                onClick={() => handleMigrateBridgeBaselines(false)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6GridRetirement?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6GridRetirement?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6GridRetirement?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6GridRetirement?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "migrate_bridge_baselines" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>Migrate bridge baselines</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleRetireGridStorage({ dryRun: true, allClients: true })}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "retire_grid_dry_run" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>Preview 6E retirement (dry run)</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6GridRetirement?.schemaReady || isBusy || activeClientObj?.gridStorageRetired}
                onClick={() => handleRetireGridStorage({ dryRun: false, allClients: false, clientOverride: activeClientName })}
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "#f3f4f6"
                      : "#fef2f2",
                  borderColor:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "#cbd5e1"
                      : "#fecaca",
                  color:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "#9ca3af"
                      : "#b91c1c",
                  cursor:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.gridStorageRetired
                    ? `${activeClientName} grid retired`
                    : `Retire ${activeClientName} grid storage`}
                </span>
              </button>
            </div>

            {nativeClientCalcParityReport && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${nativeClientCalcParityReport.mismatchClientsCount > 0 || nativeClientCalcParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Native client calc parity (${formatTimestamp(nativeClientCalcParityReport.checkedAt)}) — ${nativeClientCalcParityReport.matchedClientsCount || 0} of ${nativeClientCalcParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setNativeClientCalcParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeClientCalcParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `100% (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {nativeMasterCompParityReport && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${nativeMasterCompParityReport.mismatchClientsCount > 0 || nativeMasterCompParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Native master comparison parity (${formatTimestamp(nativeMasterCompParityReport.checkedAt)}) — ${nativeMasterCompParityReport.matchedClientsCount || 0} of ${nativeMasterCompParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setNativeMasterCompParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeMasterCompParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `100% (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {accountingInvariantsReport && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${accountingInvariantsReport.mismatchClientsCount > 0 || accountingInvariantsReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Gate 4 SQL accounting invariants (${formatTimestamp(accountingInvariantsReport.checkedAt)}) — ${accountingInvariantsReport.matchedClientsCount || 0} of ${accountingInvariantsReport.clientsChecked || 0} clients passed`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setAccountingInvariantsReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(accountingInvariantsReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `Passed (${r.checksPassed || 0}/${r.checksTotal || 0})` : r.error || `${r.mismatchCount} issue(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(nativeConnectorsParityReport || nativeConnectorsMockReport) && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${(nativeConnectorsParityReport?.mismatchClientsCount || 0) > 0 || (nativeConnectorsMockReport?.suitesFailed || 0) > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Phase 6C native connectors parity — ${nativeConnectorsParityReport?.matchedClientsCount || 0} of ${nativeConnectorsParityReport?.clientsChecked || 0} client(s) · ${nativeConnectorsMockReport?.suitesPassed || 0}/${nativeConnectorsMockReport?.suitesTotal || 0} replay suite(s)`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => {
                      setNativeConnectorsParityReport(null);
                      setNativeConnectorsMockReport(null);
                    }}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeConnectorsMockReport?.suites || []).map((s) => (
                    <span
                      key={s.id}
                      title={JSON.stringify(s.diffs || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: s.matched ? "#dcfce7" : "#fee2e2",
                        color: s.matched ? "#166534" : "#991b1b",
                      }}
                    >
                      {`Suite ${s.id} (${s.name}): ${s.matched ? "Matched" : `${s.diffs?.length || 0} diff(s)`}`}
                    </span>
                  ))}
                  {(nativeConnectorsParityReport?.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dbeafe",
                        color: r.error || !r.matched ? "#991b1b" : "#1e40af",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? "State matched" : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(nativeSyncParityReport || nativeSyncReplayReport) && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${(nativeSyncParityReport?.mismatchClientsCount || 0) > 0 || (nativeSyncReplayReport?.suitesFailed || 0) > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Phase 6D native sync parity — ${nativeSyncParityReport?.matchedClientsCount || 0} of ${nativeSyncParityReport?.clientsChecked || 0} client(s) · ${nativeSyncReplayReport?.suitesPassed || 0}/${nativeSyncReplayReport?.suitesTotal || 0} replay suite(s)`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => {
                      setNativeSyncParityReport(null);
                      setNativeSyncReplayReport(null);
                    }}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeSyncReplayReport?.suites || []).map((s) => (
                    <span
                      key={s.id}
                      title={JSON.stringify(s.diffs || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: s.matched ? "#dcfce7" : "#fee2e2",
                        color: s.matched ? "#166534" : "#991b1b",
                      }}
                    >
                      {`Suite ${s.id} (${s.name}): ${s.matched ? "Matched" : `${s.diffs?.length || 0} diff(s)`}`}
                    </span>
                  ))}
                  {(nativeSyncParityReport?.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dbeafe",
                        color: r.error || !r.matched ? "#991b1b" : "#1e40af",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? "State matched" : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(gridReadinessReport || gridRetirementResult) && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${(gridReadinessReport?.notReadyClientsCount || 0) > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {gridReadinessReport
                      ? `Phase 6E zero-grid readiness — ${gridReadinessReport.readyClientsCount || 0} of ${gridReadinessReport.clientsChecked || 0} ready · ${gridReadinessReport.totalRemainingGridRows || 0} legacy grid row(s) remaining`
                      : `Phase 6E retirement ${gridRetirementResult?.dryRun ? "preview" : "complete"}`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => {
                      setGridReadinessReport(null);
                      setGridRetirementResult(null);
                    }}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                {Array.isArray(gridReadinessReport?.results) && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {gridReadinessReport.results.map((r) => (
                      <span
                        key={r.clientName}
                        title={r.blockers?.length ? r.blockers.join("; ") : `${r.blueprintTabsCount} blueprints, ${r.remainingGridRows} grid rows`}
                        style={{
                          padding: "2px 8px",
                          borderRadius: "999px",
                          fontSize: "10.5px",
                          fontWeight: 600,
                          background: r.gridStorageRetired ? "#dbeafe" : r.ready ? "#dcfce7" : "#fee2e2",
                          color: r.gridStorageRetired ? "#1e40af" : r.ready ? "#166534" : "#991b1b",
                        }}
                      >
                        {`${r.clientName}: ${r.gridStorageRetired ? "Retired" : r.ready ? `Ready (${r.remainingGridRows} grid rows)` : `${r.blockers?.length || 1} blocker(s)`}`}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* SECTION 4f: Phase 7 relational discrepancies & direct writes */}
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
                  Phase 7 relational discrepancies and direct writes
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  Runs InvComp, DirComp, and CRMComp discrepancy detection in Postgres and executes interactive PMA and Portal mutations directly in relational tables.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase7aDiscrepancies?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase7aDiscrepancies?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase7aDiscrepancies?.schemaReady ? "Schema ready (0023)" : "Migration 0023 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase7bDirectWrites?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase7bDirectWrites?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase7bDirectWrites?.schemaReady ? "Schema ready (0024)" : "Migration 0024 required"}
                </span>
              </div>
            </div>

            {!stage2Data?.phase7aDiscrepancies?.schemaReady && stage2Data?.phase7aDiscrepancies?.migrationSql && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  marginBottom: "10px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: "12px", color: "#92400e" }}>
                  Run migration 0023 in the Supabase SQL editor to create pulse_discrepancies and comparison_exec_mode.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase7aDiscrepancies.migrationSql);
                      setCopied0023Sql(true);
                      setTimeout(() => setCopied0023Sql(false), 3000);
                    }
                  }}
                  style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                >
                  {copied0023Sql ? "Copied 0023 SQL" : "Copy 0023 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase7bDirectWrites?.schemaReady && stage2Data?.phase7bDirectWrites?.migrationSql && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  marginBottom: "10px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: "12px", color: "#92400e" }}>
                  Run migration 0024 in the Supabase SQL editor to add jobs_write_mode and pulse_allocate_sheet_rows.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase7bDirectWrites.migrationSql);
                      setCopied0024Sql(true);
                      setTimeout(() => setCopied0024Sql(false), 3000);
                    }
                  }}
                  style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                >
                  {copied0024Sql ? "Copied 0024 SQL" : "Copy 0024 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase7cProactive && !stage2Data.phase7cProactive.schemaReady && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  marginBottom: "10px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: "12px", color: "#92400e" }}>
                  Run migration 0025 in the Supabase SQL editor to add proactive_exec_mode and Phase 7C indexes.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase7cProactive.migrationSql);
                      setCopied0025Sql(true);
                      setTimeout(() => setCopied0025Sql(false), 3000);
                    }
                  }}
                  style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                >
                  {copied0025Sql ? "Copied 0025 SQL" : "Copy 0025 SQL"}
                </button>
              </div>
            )}

            {(() => {
              const active7aMode = activeClientObj?.comparisonExecMode || "grid_virtual";
              const active7bMode = activeClientObj?.jobsWriteMode || "grid_virtual";
              const active7cMode = activeClientObj?.proactiveExecMode || "grid_virtual";
              const label7a =
                active7aMode === "relational"
                  ? "Relational"
                  : active7aMode === "shadow"
                    ? "Shadow"
                    : "Grid virtual";
              const style7a =
                active7aMode === "relational"
                  ? { background: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
                  : active7aMode === "shadow"
                    ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d" }
                    : { background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" };
              const label7b = active7bMode === "relational_direct" ? "Direct writes" : "Grid virtual";
              const style7b =
                active7bMode === "relational_direct"
                  ? { background: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
                  : { background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" };
              const label7c =
                active7cMode === "relational"
                  ? "Relational"
                  : active7cMode === "shadow"
                    ? "Shadow"
                    : "Grid virtual";
              const style7c =
                active7cMode === "relational"
                  ? { background: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
                  : active7cMode === "shadow"
                    ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d" }
                    : { background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" };
              const rel7aCount = allClients.filter((c) => c?.comparisonExecMode === "relational").length;
              const shadow7aCount = allClients.filter((c) => c?.comparisonExecMode === "shadow").length;
              const direct7bCount = allClients.filter((c) => c?.jobsWriteMode === "relational_direct").length;
              const rel7cCount = allClients.filter((c) => c?.proactiveExecMode === "relational").length;
              const shadow7cCount = allClients.filter((c) => c?.proactiveExecMode === "shadow").length;
              return (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span style={{ fontSize: "12px", fontWeight: 600, color: "#0f172a" }}>
                      {`Selected client: ${activeClientName || "None"}`}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        ...style7a,
                      }}
                    >
                      {`Phase 7A: ${label7a}`}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        ...style7b,
                      }}
                    >
                      {`Phase 7B: ${label7b}`}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        ...style7c,
                      }}
                    >
                      {`Phase 7C: ${label7c}`}
                    </span>
                  </div>
                  <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                    {`All clients: ${rel7aCount}/${allClients.length} on 7A relational${shadow7aCount > 0 ? ` (${shadow7aCount} shadow)` : ""} · ${direct7bCount}/${allClients.length} on 7B direct · ${rel7cCount}/${allClients.length} on 7C relational${shadow7cCount > 0 ? ` (${shadow7cCount} shadow)` : ""}`}
                  </span>
                </div>
              );
            })()}

            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase7aDiscrepancies?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalDiscrepancies(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>{`Backfill 7A discrepancies (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalDiscrepanciesParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>Verify 7A discrepancy parity</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7aDiscrepancies?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.comparisonExecMode || "grid_virtual";
                  const next = cur === "grid_virtual" ? "shadow" : cur === "shadow" ? "relational" : "grid_virtual";
                  handleSetClientComparisonExecMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7aDiscrepancies?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.comparisonExecMode === "relational"
                      ? "#dcfce7"
                      : activeClientObj?.comparisonExecMode === "shadow"
                        ? "#fef3c7"
                        : "#ffffff",
                  borderColor: !stage2Data?.phase7aDiscrepancies?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.comparisonExecMode === "relational"
                      ? "#86efac"
                      : activeClientObj?.comparisonExecMode === "shadow"
                        ? "#fcd34d"
                        : "#cbd5e1",
                  color: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.comparisonExecMode === "relational"
                    ? `Switch ${activeClientName} 7A to grid virtual`
                    : activeClientObj?.comparisonExecMode === "shadow"
                      ? `Cut over ${activeClientName} 7A to relational`
                      : `Switch ${activeClientName} 7A to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7aDiscrepancies?.schemaReady || isBusy}
                onClick={() => handlePruneLegacyComparisonGrids(false, false)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>{`Prune legacy comparison blobs (${activeClientName})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyDirectWritesParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>Verify 7B direct write readiness</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7bDirectWrites?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.jobsWriteMode || "grid_virtual";
                  const next = cur === "grid_virtual" ? "relational_direct" : "grid_virtual";
                  handleSetClientJobsWriteMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7bDirectWrites?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.jobsWriteMode === "relational_direct"
                      ? "#dcfce7"
                      : "#ffffff",
                  borderColor: !stage2Data?.phase7bDirectWrites?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.jobsWriteMode === "relational_direct"
                      ? "#86efac"
                      : "#cbd5e1",
                  color: !stage2Data?.phase7bDirectWrites?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase7bDirectWrites?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.jobsWriteMode === "relational_direct"
                    ? `Revert ${activeClientName} 7B to grid virtual`
                    : `Enable ${activeClientName} 7B direct writes`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalProactiveParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>Verify 7C proactive parity</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7cProactive?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.proactiveExecMode || "grid_virtual";
                  const next = cur === "grid_virtual" ? "shadow" : cur === "shadow" ? "relational" : "grid_virtual";
                  handleSetClientProactiveExecMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7cProactive?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.proactiveExecMode === "relational"
                      ? "#dcfce7"
                      : activeClientObj?.proactiveExecMode === "shadow"
                        ? "#fef3c7"
                        : "#ffffff",
                  borderColor: !stage2Data?.phase7cProactive?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.proactiveExecMode === "relational"
                      ? "#86efac"
                      : activeClientObj?.proactiveExecMode === "shadow"
                        ? "#fcd34d"
                        : "#cbd5e1",
                  color: !stage2Data?.phase7cProactive?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase7cProactive?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.proactiveExecMode === "relational"
                    ? `Switch ${activeClientName} 7C to grid virtual`
                    : activeClientObj?.proactiveExecMode === "shadow"
                      ? `Cut over ${activeClientName} 7C to relational`
                      : `Switch ${activeClientName} 7C to shadow`}
                </span>
              </button>
            </div>

            {phase7aParityReport && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <strong>{`Phase 7A discrepancy parity — ${phase7aParityReport.matchedClientsCount || 0} of ${phase7aParityReport.clientsChecked || 0} matched (${phase7aParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
              </div>
            )}

            {phase7PruneResult && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <span>{`Legacy comparison grid pruning (${phase7PruneResult.dryRun ? "dry run" : "applied"}): ${phase7PruneResult.prunedCount || phase7PruneResult.eligibleCount || 0} row(s).`}</span>
              </div>
            )}

            {phase7bParityReport && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <strong>{`Phase 7B direct write readiness — ${phase7bParityReport.passedClients || 0} of ${phase7bParityReport.checkedClients || 0} passed (${phase7bParityReport.failedClients || 0} failed)`}</strong>
              </div>
            )}

            {phase7cParityReport && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <strong>{`Phase 7C proactive parity — ${phase7cParityReport.matchedClientsCount || 0} of ${phase7cParityReport.clientsChecked || 0} matched (${phase7cParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
              </div>
            )}

            {/* Phase 7D: Incremental relational calc & V2 blueprint compaction */}
            <div style={{ borderTop: "1px solid #e2e8f0", marginTop: "12px", paddingTop: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                <div>
                  <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>
                    Phase 7D: Incremental financial calc and blueprint compaction
                  </strong>
                  <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                    Evaluates only the Financial Core tabs cleanly, hydrates derived sheet tabs lazily, and compacts blueprints to V2 format.
                  </p>
                </div>
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background:
                      activeClientObj?.calcExecMode === "relational"
                        ? "#dcfce7"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#fef3c7"
                          : "#f1f5f9",
                    color:
                      activeClientObj?.calcExecMode === "relational"
                        ? "#166534"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#92400e"
                          : "#475569",
                    border: "1px solid #cbd5e1",
                  }}
                >
                  {`Phase 7D: ${activeClientObj?.calcExecMode || "grid_virtual"} · ${stage2Data?.phase7dCalc?.clientsOnRelational || 0}/${allClients.length} relational · ${stage2Data?.phase7dCalc?.v2Blueprints || 0}/${stage2Data?.phase7dCalc?.totalBlueprints || 0} V2 blueprints`}
                </span>
              </div>

              {stage2Data?.phase7dCalc && !stage2Data.phase7dCalc.schemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0026 in the Supabase SQL editor to add calc_exec_mode, V2 blueprint tracking columns, and Phase 7D indexes.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase7dCalc.migrationSql);
                        setCopied0026Sql(true);
                        setTimeout(() => setCopied0026Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0026Sql ? "Copied 0026 SQL" : "Copy 0026 SQL"}
                  </button>
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyRelationalCalcParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify 7D parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyRelationalCalcParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 7D (${activeClientName})`}</span>
                </button>

                <button
                  type="button"
                  disabled={!stage2Data?.phase7dCalc?.schemaReady || isBusy}
                  onClick={() => {
                    const cur = activeClientObj?.calcExecMode || "grid_virtual";
                    const next = cur === "grid_virtual" ? "shadow" : cur === "shadow" ? "relational" : "grid_virtual";
                    handleSetClientCalcExecMode(next, activeClientName);
                  }}
                  style={{
                    ...actionBtnBase,
                    background: !stage2Data?.phase7dCalc?.schemaReady
                      ? "#f3f4f6"
                      : activeClientObj?.calcExecMode === "relational"
                        ? "#dcfce7"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#fef3c7"
                          : "#ffffff",
                    borderColor: !stage2Data?.phase7dCalc?.schemaReady
                      ? "#cbd5e1"
                      : activeClientObj?.calcExecMode === "relational"
                        ? "#86efac"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#fcd34d"
                          : "#cbd5e1",
                    color: !stage2Data?.phase7dCalc?.schemaReady ? "#9ca3af" : "#1e293b",
                    cursor: !stage2Data?.phase7dCalc?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>
                    {activeClientObj?.calcExecMode === "relational"
                      ? `Switch ${activeClientName} 7D to grid virtual`
                      : activeClientObj?.calcExecMode === "shadow"
                        ? `Cut over ${activeClientName} 7D to relational`
                        : `Switch ${activeClientName} 7D to shadow`}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleCompactClientTabBlueprints(true, true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Preview V2 compaction (dry run)</span>
                </button>

                <button
                  type="button"
                  disabled={!stage2Data?.phase7dCalc?.schemaReady || isBusy}
                  onClick={() => handleCompactClientTabBlueprints(true, false)}
                  style={{
                    ...actionBtnBase,
                    background: !stage2Data?.phase7dCalc?.schemaReady ? "#f3f4f6" : "#eff6ff",
                    borderColor: !stage2Data?.phase7dCalc?.schemaReady ? "#cbd5e1" : "#93c5fd",
                    color: !stage2Data?.phase7dCalc?.schemaReady ? "#9ca3af" : "#1e40af",
                    cursor: !stage2Data?.phase7dCalc?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Apply V2 blueprint compaction (all clients)</span>
                </button>
              </div>

              {phase7dParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "8px", fontSize: "12px" }}>
                  <strong>{`Phase 7D parity — ${phase7dParityReport.matchedClientsCount || 0} of ${phase7dParityReport.clientsChecked || 0} matched (${phase7dParityReport.totalBaselineMs || 0}ms -> ${phase7dParityReport.totalIncrementalMs || 0}ms · blueprints ${phase7dParityReport.fleetOrigBlueprintMB || 0} MB -> ${phase7dParityReport.fleetCompactedBlueprintMB || 0} MB, -${phase7dParityReport.fleetSavedPct || 0}%)`}</strong>
                </div>
              )}

              {phase7dCompactResult && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <span>{`V2 blueprint compaction (${phase7dCompactResult.dryRun ? "dry run" : "applied"}): ${phase7dCompactResult.origMB || 0} MB -> ${phase7dCompactResult.compactedMB || 0} MB (-${phase7dCompactResult.savedPct || 0}% across ${phase7dCompactResult.tabsProcessed || 0} tabs, ${phase7dCompactResult.roundTripErrors || 0} round-trip error(s)).`}</span>
                </div>
              )}
            </div>

            {/* Phase 7E: Native automator and GAS VM retirement */}
            <div style={{ borderTop: "1px solid #e2e8f0", marginTop: "12px", paddingTop: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                <div>
                  <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>
                    Phase 7E: Native automator and GAS VM retirement
                  </strong>
                  <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                    Executes full native Invoice, CRM, and Expense sequences (Outgoings pushes, notes pull, expense breakdown, retainer audits, CRM workflow and instant confirmed deals, invoice and expense matching, gap/stale/overdue/part-paid sweeps), all 8 manual actions, and connector pulls without booting the legacy GAS runtime.
                  </p>
                </div>
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: "#dcfce7",
                    color: "#166534",
                    border: "1px solid #86efac",
                  }}
                >
                  {`Phase 7E: ${activeClientObj?.automatorExecMode || "native"} · GAS VM retired · ${stage2Data?.phase7eAutomator?.clientsOnNative || 0}/${allClients.length} native`}
                </span>
              </div>

              {stage2Data?.phase7eAutomator && !stage2Data.phase7eAutomator.schemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0027 in the Supabase SQL editor to add automator_exec_mode for Phase 7E native cutover.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase7eAutomator.migrationSql);
                        setCopied0027Sql(true);
                        setTimeout(() => setCopied0027Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0027Sql ? "Copied 0027 SQL" : "Copy 0027 SQL"}
                  </button>
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase7eParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify 7E parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase7eParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 7E (${activeClientName})`}</span>
                </button>
              </div>

              {phase7eParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "8px", fontSize: "12px" }}>
                  <strong>{`Phase 7E parity — ${phase7eParityReport.matchedClientsCount || 0} of ${phase7eParityReport.clientsChecked || 0} matched (${phase7eParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
                </div>
              )}
            </div>

            {/* Phase 8: Pure relational core and Sheet Bridge */}
            <div style={{ borderTop: "1px solid #e2e8f0", marginTop: "12px", paddingTop: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                <div>
                  <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>
                    Phase 8: Pure relational core and Sheet Bridge
                  </strong>
                  <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                    Separates unlimited domain entities, typed fixed-retainer periods, arithmetic formulas, and YYYY-MM operating inputs from two-way Google Sheet row/slot coordinates and quiet-window auto-repack metadata.
                  </p>
                </div>
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase8Foundation?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase8Foundation?.schemaReady ? "#166534" : "#92400e",
                    border: `1px solid ${stage2Data?.phase8Foundation?.schemaReady ? "#86efac" : "#fcd34d"}`,
                  }}
                >
                  {stage2Data?.phase8Foundation?.schemaReady
                    ? `${stage2Data.phase8Foundation.pureRelationalClientsCount || 0}/${stage2Data.phase8Foundation.totalClientsCount || 0} pure relational · ${stage2Data.phase8Foundation.bridgeLayoutRowsCount || 0} layout rows · ${stage2Data.phase8Foundation.retainerPeriodsCount || 0} retainer periods${(stage2Data.phase8Foundation.legacyComparisonBlobsCount || 0) > 0 ? ` · ${stage2Data.phase8Foundation.legacyComparisonBlobsCount} retired blobs` : ""}`
                    : "Migration 0028 pending"}
                </span>
              </div>

              {stage2Data?.phase8Foundation && !stage2Data.phase8Foundation.schemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0028 in the Supabase SQL editor to create the Bridge layout map, typed retainer periods, and Phase 8 semantic columns.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase8Foundation.migrationSql || "");
                        setCopied0028Sql(true);
                        setTimeout(() => setCopied0028Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0028Sql ? "Copied 0028 SQL" : "Copy 0028 SQL"}
                  </button>
                </div>
              )}

              {stage2Data?.phase8Foundation?.schemaReady && !stage2Data.phase8Foundation.phase8efSchemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0029 in the Supabase SQL editor to enable semantic keys on Cash adjustments and Master ingestion tables.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase8Foundation.migration0029Sql || "");
                        setCopied0029Sql(true);
                        setTimeout(() => setCopied0029Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0029Sql ? "Copied migration 0029 SQL" : "Copy migration 0029 SQL"}
                  </button>
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleBackfillPhase8Foundation(true, true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Preview backfill (dry run)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy || !stage2Data?.phase8Foundation?.schemaReady}
                  onClick={() => handleBackfillPhase8Foundation(true, false)}
                  style={{
                    ...actionBtnBase,
                    background: "#2563eb",
                    borderColor: "#2563eb",
                    color: "#ffffff",
                    cursor: !s2Ready || !stage2Data?.phase8Foundation?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                    opacity: !s2Ready || !stage2Data?.phase8Foundation?.schemaReady ? 0.55 : 1,
                  }}
                >
                  <span>Apply Phase 8A backfill</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8aParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8A parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8aParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 8A (${activeClientName})`}</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8dParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8D parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8dParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 8D (${activeClientName})`}</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8eParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8E parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8fParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8F readiness (all clients)</span>
                </button>

                {(stage2Data?.phase8Foundation?.legacyComparisonBlobsCount || 0) > 0 && (
                  <>
                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => handlePruneLegacyComparisonGrids(true, true)}
                      style={{
                        ...actionBtnBase,
                        background: "#ffffff",
                        borderColor: "#cbd5e1",
                        color: "#1e293b",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>Prune retired comparison blobs (dry run)</span>
                    </button>

                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => handlePruneLegacyComparisonGrids(true, false)}
                      style={{
                        ...actionBtnBase,
                        background: "#ffffff",
                        borderColor: "#f59e0b",
                        color: "#92400e",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>Prune retired comparison blobs</span>
                    </button>
                  </>
                )}

                {stage2Data?.phase8Foundation?.schemaReady && (
                  <>
                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => handlePromotePhase8PureRelational(true, true)}
                      style={{
                        ...actionBtnBase,
                        background: "#ffffff",
                        borderColor: "#cbd5e1",
                        color: "#1e293b",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>Preview pure relational cutover</span>
                    </button>

                    <button
                      type="button"
                      disabled={!s2Ready || isBusy || !stage2Data?.phase8Foundation?.phase8efSchemaReady}
                      onClick={() => handlePromotePhase8PureRelational(true, false)}
                      style={{
                        ...actionBtnBase,
                        background: "#16a34a",
                        borderColor: "#16a34a",
                        color: "#ffffff",
                        cursor: !s2Ready || !stage2Data?.phase8Foundation?.phase8efSchemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                        opacity: !s2Ready || !stage2Data?.phase8Foundation?.phase8efSchemaReady ? 0.55 : 1,
                      }}
                    >
                      <span>Promote all clients to pure relational</span>
                    </button>

                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => {
                        const cur = activeClientObj?.phase8Mode || "legacy_hybrid";
                        const next = cur === "legacy_hybrid" ? "shadow" : cur === "shadow" ? "pure_relational" : "legacy_hybrid";
                        handleSetClientPhase8Mode(next);
                      }}
                      style={{
                        ...actionBtnBase,
                        background: "#f8fafc",
                        borderColor: "#94a3b8",
                        color: "#0f172a",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>{`Phase 8 mode (${activeClientName}): ${activeClientObj?.phase8Mode || "legacy_hybrid"}`}</span>
                    </button>
                  </>
                )}
              </div>

              {phase8aBackfillResult && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "8px", fontSize: "12px" }}>
                  <span>{`Phase 8A backfill (${phase8aBackfillResult.dryRun ? "dry run" : "applied"}): ${phase8aBackfillResult.totals?.layoutMapRows || 0} Bridge layout rows, ${phase8aBackfillResult.totals?.retainerPeriodRows || 0} retainer periods across ${phase8aBackfillResult.succeededCount || 0}/${phase8aBackfillResult.clientsProcessed || 0} client(s).`}</span>
                </div>
              )}

              {phase8aParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8A parity — ${phase8aParityReport.matchedClientsCount || 0} of ${phase8aParityReport.clientsChecked || 0} matched (${phase8aParityReport.mismatchClientsCount || 0} mismatch)${phase8aParityReport.suitesTotal ? ` · ${phase8aParityReport.suitesPassed || 0}/${phase8aParityReport.suitesTotal} suites` : ""}`}</strong>
                </div>
              )}

              {phase8dParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8D parity — ${phase8dParityReport.matchedClientsCount || 0} of ${phase8dParityReport.clientsChecked || 0} matched (${phase8dParityReport.mismatchClientsCount || 0} mismatch)${phase8dParityReport.mockReplayReport?.suitesTotal ? ` · ${phase8dParityReport.mockReplayReport.suitesPassed || 0}/${phase8dParityReport.mockReplayReport.suitesTotal} suites` : ""}`}</strong>
                </div>
              )}

              {phase8eParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8E parity — ${phase8eParityReport.matchedClientsCount || 0} of ${phase8eParityReport.clientsChecked || 0} matched (${phase8eParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
                </div>
              )}

              {phase8fParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8F readiness — ${phase8fParityReport.matchedClientsCount || 0} of ${phase8fParityReport.clientsChecked || 0} ready · Migration 0029 ${phase8fParityReport.schema0029Ready ? "applied" : "pending"} · ${phase8fParityReport.legacyComparisonBlobsTotal || 0} retired blob(s)`}</strong>
                </div>
              )}

              {phase8PromoteResult && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <span>{`Phase 8 cutover (${phase8PromoteResult.dryRun ? "dry run" : "applied"}): ${phase8PromoteResult.dryRun ? `${phase8PromoteResult.eligibleCount || 0} eligible, ${phase8PromoteResult.alreadyPureRelationalCount || 0} already pure relational` : `promoted ${phase8PromoteResult.promotedCount || 0} client(s) (${phase8PromoteResult.pureRelationalClientsCount || 0} total pure relational)`}.`}</span>
                </div>
              )}
            </div>
          </div>

    </>
  );
}
