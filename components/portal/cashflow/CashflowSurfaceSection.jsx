// Split surface component from components/portal/CashflowView.jsx — verbatim extraction (no logic changes).
import React from "react";
import { CASH_HORIZON_DEFAULT, CASH_PIPELINE_BASIS_OPTIONS, formatPulseDateDmy, formatPulseMonthYm } from "../../../utils/cashflowHorizonAndBasisHelper";
import CashRoleExtensions from "../../cash/CashRoleExtensions";
import CashWhatIfSandboxBar from "../../cash/CashWhatIfSandboxBar";
import { CompareSelectionBadge, getCompareCellOverlayStyle } from "../PulseCompareTrigger";
import DeepDivePopover from "../DeepDivePopover";
import { PerformanceExpandedRows, SubtleExpansionArrow } from "../PerformanceExpandedRows";
import { PortalMobileDrawer } from "../PortalMobileDrawer";
import WeeklyCashflowView, { WeeklyKpiStrip } from "../../cash/WeeklyCashflowView";
import { computePortalCashflowKpis } from "../../../utils/portalKeyDataKpis";
import { createFigureSnapshot, normalizeComparisonMetric } from "../../../services/figureComparisonHelper";
import { formatMoney as universalFormatMoney } from "../../../services/deepDiveHelper";
import { formatClientNameDisplay } from "../../../utils/noClientNameHelpers";

export default function CashflowSurfaceSection({
  CASH_DDTYPE_TO_ADJ_CATS,
  KEY_DATA_CASH_TYPES,
  activeAdjCount,
  activeData,
  activePopover,
  activeWeeklyModel,
  applyDaysToPayMode,
  availableHorizons,
  availableScenarioOptions,
  axisFontSize,
  bankPotSummary,
  baselineExclPath,
  baselineInclPath,
  baselineNbPath,
  basisModel,
  buildCashCompareSnapshot,
  canExpandCashDetail,
  canManageCash,
  chartContainerRef,
  chartExclNums,
  chartInclLabel,
  chartInclNums,
  chartNbNums,
  clientId,
  clientName,
  compareApi,
  currencySymbol,
  customAmountInput,
  customPeriodKey,
  customPeriodOptions,
  data,
  dataCellStyle,
  displayExclClosing,
  displayExclNet,
  displayExclNetNums,
  displayExclOpening,
  displayExclOpeningNums,
  displayInclClosing,
  displayInclNet,
  displayInclNetNums,
  displayInclOpening,
  displayInclOpeningNums,
  effectiveInvoiceShiftsById,
  effectiveScenarioKey,
  exclArea,
  exclClosingNums,
  exclDetails,
  exclOpen,
  exclPath,
  expandedRows,
  expandedSubNodes,
  formatMoney,
  formatShortMoney,
  formatTroughBadge,
  getCashRowExpNodes,
  getX,
  getY,
  habitOverlayActive,
  habitSummary,
  handleCashSummaryCellClick,
  handleCellClick,
  handleExpandedCashCellClick,
  handleRefreshAll,
  hasActualClosingForLatest,
  hasMonthlySandbox,
  hasNewBusinessSeriesDiff,
  hideToolbarTip,
  horizonKey,
  hoveredPoint,
  inclArea,
  inclClosingNums,
  inclDetails,
  inclOpen,
  inclPath,
  isHighProbSelected,
  isLoading,
  isNbHighProbSelected,
  isNbSelected,
  isRowEmpty,
  isSenior,
  isStackedHorizon,
  keyData,
  managerMeta,
  maxVal,
  minVal,
  mobileManageOpen,
  mobileOptionsOpen,
  nbArea,
  nbPath,
  padBottom,
  padLeft,
  padRight,
  padTop,
  parseMoney,
  paymentStatsState,
  pipelineSubKey,
  pmaHeaderActionsEl,
  pmaToolbarPortal,
  propCurrencySymbol,
  propThousandsSeparator,
  renderUtilityIcons,
  reserveBasisText,
  reserveHoverPos,
  reserveThreshold,
  roleExtRef,
  rollingMonthKeys,
  rollingMonths,
  sandboxCandidateInvoices,
  sandboxLowestDelta,
  sandboxOpen,
  sandboxWeekly,
  setActivePopover,
  setCustomAmountInput,
  setCustomPeriodKey,
  setExclOpen,
  setExpandedRows,
  setExpandedSubNodes,
  setHabitOverlayActive,
  setHorizonKey,
  setHoveredPoint,
  setInclOpen,
  setInvoiceShiftsById,
  setManagerMeta,
  setMobileManageOpen,
  setMobileOptionsOpen,
  setPipelineSubKey,
  setReserveHoverPos,
  setSandboxOpen,
  setScenarioKey,
  setSubTab,
  setUnscheduledOpen,
  setWeeklyRefreshTick,
  showKpis,
  showManagerActionsRow,
  showToolbarTip,
  stickyColStyle,
  subTab,
  surface,
  svgHeight,
  svgWidth,
  thousandsSeparator,
  toolbarTip,
  unscheduledOpen,
  useHighProbPipeline,
  user,
  usesNbToFind,
  weeklyError,
  weeklyLoading,
  yTicks,
}) {
  const compareRenderActive = Boolean(compareApi?.isCompareMode || (compareApi?.selectedFigures?.length || 0) > 0);
  return (
    <div
      data-surface={surface}
      className="is-portal-cashflow"
      style={{ display: "flex", flexDirection: "column", gap: "1.5rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}
    >
      {pmaToolbarPortal}
      {/* Deep Dive Popover */}
      <DeepDivePopover
        isOpen={Boolean(activePopover?.isOpen)}
        targetRect={activePopover?.targetRect}
        title={activePopover?.title}
        period={activePopover?.period}
        total={activePopover?.total}
        items={activePopover?.items || []}
        sections={activePopover?.sections}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        onClose={() => setActivePopover(null)}
        isLoading={Boolean(!keyData || isLoading || activePopover?.isLoading)}
        compareSnapshot={activePopover?.compareSnapshot || null}
        footerContent={
          canManageCash && activePopover?._clickParams?.ddType && roleExtRef.current ? (
            (() => {
              const p = activePopover._clickParams;
              const mk = rollingMonthKeys[p.mIdx] || data?.allMonthKeys?.[p.mIdx] || "";
              const mappedCats = CASH_DDTYPE_TO_ADJ_CATS?.[p.ddType] || [p.ddType];
              const mgrItems = (managerMeta?.items || []).filter(
                (it) => it.periodYm === mk && (it.categoryKey === p.ddType || mappedCats.includes(it.categoryKey)) && it.internalNote
              );
              const isTaxCat = p.ddType === "vatCash" || p.ddType === "taxCash";
              const isCombinedTaxCat = p.ddType === "cashTaxes";
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {mgrItems.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                      {mgrItems.map((it) => (
                        <div
                          key={it.id}
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            color: "#92400e",
                            background: "#fffbeb",
                            border: "1px solid #fde68a",
                            borderRadius: "5px",
                            padding: "4px 8px",
                          }}
                        >
                          Internal note ({it.title}): {it.internalNote}
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      onClick={() => {
                        setActivePopover(null);
                        roleExtRef.current?.openAddAdjustment({
                          categoryKey: mappedCats[0] || p.ddType,
                          monthKey: mk,
                          mode: "one_off",
                        });
                      }}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "none",
                        background: "#0047AB",
                        color: "#fff",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Add adjustment
                    </button>
                    {isTaxCat && (
                      <button
                        type="button"
                        onClick={() => {
                          setActivePopover(null);
                          roleExtRef.current?.openTaxBillForMonth(p.ddType, mk);
                        }}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "6px",
                          border: "1px solid #bfdbfe",
                          background: "#eff6ff",
                          color: "#1d4ed8",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Manage tax bill
                      </button>
                    )}
                    {isCombinedTaxCat && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setActivePopover(null);
                            roleExtRef.current?.openTaxBillForMonth("vatCash", mk);
                          }}
                          style={{
                            padding: "5px 10px",
                            borderRadius: "6px",
                            border: "1px solid #bfdbfe",
                            background: "#eff6ff",
                            color: "#1d4ed8",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Manage VAT bill
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActivePopover(null);
                            roleExtRef.current?.openTaxBillForMonth("taxCash", mk);
                          }}
                          style={{
                            padding: "5px 10px",
                            borderRadius: "6px",
                            border: "1px solid #bfdbfe",
                            background: "#eff6ff",
                            color: "#1d4ed8",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Manage corp tax bill
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setActivePopover(null);
                        roleExtRef.current?.openDrawer();
                      }}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#fff",
                        color: "#334155",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      View all
                    </button>
                  </div>
                </div>
              );
            })()
          ) : canManageCash && activePopover?._expandedAdjItem && roleExtRef.current ? (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {activePopover._expandedAdjItem.id && !String(activePopover._expandedAdjItem.id).startsWith("legacy_") && (
                <button
                  type="button"
                  onClick={() => {
                    const adjIt = activePopover._expandedAdjItem;
                    setActivePopover(null);
                    roleExtRef.current?.openEditItem(adjIt);
                  }}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#0047AB",
                    color: "#fff",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Edit adjustment
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setActivePopover(null);
                  roleExtRef.current?.openDrawer();
                }}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                  color: "#334155",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                View all
              </button>
            </div>
          ) : null
        }
      />

      {canManageCash && (clientId || clientName) && (
        <CashRoleExtensions
          ref={roleExtRef}
          user={user}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          usesNbToFind={usesNbToFind}
          onRefresh={handleRefreshAll}
          onMetaLoaded={setManagerMeta}
        />
      )}

      {data?.unscheduledJobsWarning?.totalCount > 0 && (() => {
        const uw = data.unscheduledJobsWarning;
        const jobWord = uw.totalCount === 1 ? "job" : "jobs";
        const fmtAmt = universalFormatMoney(uw.totalUnscheduledRevenue || 0, 0, currencySymbol || propCurrencySymbol || data?.currencySymbol || "£", propThousandsSeparator || data?.thousandsSeparator || ",");
        return (
          <div
            style={{
              width: "100%",
              boxSizing: "border-box",
              borderRadius: "8px",
              border: "1px solid #fde68a",
              background: "#fffbeb",
              color: "#92400e",
              fontSize: "var(--pma-text-sm, 12.5px)",
              marginBottom: "0.65rem",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                padding: "8px 12px",
                flexWrap: "wrap",
              }}
            >
              <span>
                <strong>{uw.totalCount} active {jobWord}</strong> ({fmtAmt}) excluded from cashflow timing due to missing start or end dates.
              </span>
              {Array.isArray(uw.sampleJobs) && uw.sampleJobs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setUnscheduledOpen((p) => !p)}
                  style={{
                    background: "none",
                    border: "1px solid #f59e0b",
                    borderRadius: "6px",
                    color: "#92400e",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    padding: "2px 8px",
                    cursor: "pointer",
                  }}
                >
                  {unscheduledOpen ? "Hide details" : "Show details"}
                </button>
              )}
            </div>
            {unscheduledOpen && Array.isArray(uw.sampleJobs) && uw.sampleJobs.length > 0 && (
              <div
                style={{
                  borderTop: "1px solid #fde68a",
                  background: "#ffffff",
                  padding: "8px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                }}
              >
                {uw.sampleJobs.map((sj) => (
                  <div
                    key={sj.jobId || `${sj.section}-${sj.customerName}-${sj.jobName}`}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "10px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      color: "#334155",
                      flexWrap: "wrap",
                    }}
                  >
                    <span>
                      <strong>{formatClientNameDisplay(sj.customerName)}</strong>
                      {sj.jobName ? ` — ${sj.jobName}` : ""}
                      <span style={{ color: "#64748b" }}>
                        {" "}({sj.section === "pipeline" ? "Pipeline" : "Confirmed"} · missing {sj.missingField})
                      </span>
                    </span>
                    <span style={{ fontWeight: 600, color: "#92400e" }}>
                      {universalFormatMoney(sj.unscheduledAmount || 0, 0, currencySymbol || propCurrencySymbol || data?.currencySymbol || "£", propThousandsSeparator || data?.thousandsSeparator || ",")}
                    </span>
                  </div>
                ))}
                {uw.totalCount > uw.sampleJobs.length && (
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                    Showing first {uw.sampleJobs.length} of {uw.totalCount} affected {jobWord}.
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* 1. Page Title Row (Portal only — PMA renders its own page header) */}
      {surface !== "pma" && (
        <div
          className="cashflow-action-bar"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            width: "100%",
            padding: "0.25rem 0",
          }}
        >
          <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
            Cashflow forecast
          </h2>
          {renderUtilityIcons()}
        </div>
      )}
      {surface === "pma" && !pmaHeaderActionsEl && (
        <div style={{ display: "flex", justifyContent: "flex-end", width: "100%", marginBottom: "-8px" }}>
          {renderUtilityIcons(Boolean(data))}
        </div>
      )}

      {/* 2. KPI Cards Strip (first item visible under the page title) */}
      {showKpis && subTab === "weekly" && Array.isArray(sandboxWeekly?.weeks) && sandboxWeekly.weeks.length > 0 && (
        <WeeklyKpiStrip
          weeklyData={sandboxWeekly}
          reserveThreshold={reserveThreshold}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
        />
      )}
      {showKpis && subTab === "monthly" && (() => {
        const useInclForKpi = !basisModel.showExcl && basisModel.showIncl;
        const activeClosingForKpi = useInclForKpi ? inclClosingNums : exclClosingNums;
        const activeNetForKpi = useInclForKpi ? displayInclNetNums : displayExclNetNums;
        const activeDetailsForKpi = useInclForKpi
          ? inclDetails.map((d) => d.rawValues || [])
          : exclDetails.map((d) => d.rawValues || []);
        const cashKpis = computePortalCashflowKpis({
          rollingMonths,
          rollingMonthKeys,
          currentMonth: formatPulseMonthYm(activeData.currentMonth || ""),
          currentMonthIdx: activeData.currentMonthIdx,
          exclClosingNums,
          inclClosingNums,
          exclRawNet: displayExclNetNums,
          inclRawNet: displayInclNetNums,
          exclDetailRawSeries: exclDetails.map((d) => d.rawValues || []),
          inclDetailRawSeries: inclDetails.map((d) => d.rawValues || []),
          reserveThreshold,
          activeClosingNums: activeClosingForKpi,
          activeRawNet: activeNetForKpi,
          activeDetailRawSeries: activeDetailsForKpi,
          activeBasisLabel: basisModel.label,
        });
        if (!cashKpis) return null;

        const formatSignedMoney = (val) => {
          const rounded = Math.round(Number(val) || 0);
          if (rounded === 0) return formatMoney(0);
          return rounded > 0 ? `+${formatMoney(rounded)}` : `-${formatMoney(Math.abs(rounded))}`;
        };

        const currVal = cashKpis.latestClosing.amount;
        const netRounded = Math.round(Number(cashKpis.thisMonthNet.amount) || 0);
        const netColor = netRounded < 0 ? "#dc2626" : netRounded > 0 ? "#15803d" : "#0f172a";
        const minBalance = cashKpis.lowestProjected.amount;
        const maxBalance = cashKpis.peakProjected.amount;
        const reserveInfo = cashKpis.reserve || null;

        return (
          <div className="cashflow-kpi-strip" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px" }}>
            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {hasActualClosingForLatest ? "Latest closing" : "Latest closing (forecast)"}
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: currVal < 0 ? "#dc2626" : "#0047AB", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(currVal)}
              </div>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.latestClosing.monthLabel}
              </div>
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {"This month's net movement"}
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: netColor, lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatSignedMoney(cashKpis.thisMonthNet.amount)}
              </div>
              <div
                title={
                  cashKpis.thisMonthNet.hasInflowOutflow
                    ? `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel}) · ${formatMoney(cashKpis.thisMonthNet.inflows)} in · ${formatMoney(cashKpis.thisMonthNet.outflows)} out`
                    : `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel})`
                }
                style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
              >
                {cashKpis.thisMonthNet.hasInflowOutflow
                  ? `${cashKpis.thisMonthNet.monthLabel} · ${formatMoney(cashKpis.thisMonthNet.inflows)} in · ${formatMoney(cashKpis.thisMonthNet.outflows)} out`
                  : `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel})`}
              </div>
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: minBalance < 0 ? "1px solid #fecaca" : reserveInfo?.isBreached ? "1px solid #fcd34d" : "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Lowest projected balance
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: minBalance < 0 ? "#dc2626" : reserveInfo?.isBreached ? "#b45309" : "#0f172a", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(minBalance)}
              </div>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: minBalance < 0 ? "#b91c1c" : "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.lowestProjected.monthLabel} ({cashKpis.basisLabel})
              </div>
              {reserveInfo && (
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: reserveInfo.isBreached ? "#b45309" : "#15803d", lineHeight: "15px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {reserveInfo.isBreached
                    ? `Below ${formatShortMoney(reserveInfo.threshold)} reserve${reserveInfo.firstBreachMonthLabel ? ` (${reserveInfo.firstBreachMonthLabel})` : ""}`
                    : `${formatSignedMoney(reserveInfo.headroom)} above ${formatShortMoney(reserveInfo.threshold)} reserve`}
                </div>
              )}
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Peak projected balance
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: maxBalance < 0 ? "#dc2626" : "#15803d", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(maxBalance)}
              </div>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.peakProjected.monthLabel} ({cashKpis.basisLabel})
              </div>
            </div>
          </div>
        );
      })()}

      {/* 3. Control Row 1: Five action buttons on right (Admins & ClientManagers only) */}
      {showManagerActionsRow && (
        <div
          className="cf-desktop-inline-only"
          style={{
            display: "flex",
            justifyContent: "flex-end",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "10px",
            width: "100%",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openDrawer();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Cashflow adjustments",
                  "View, pause, edit, or delete forecast adjustments, timing shifts, and recurring items."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Cashflow adjustments",
                  "View, pause, edit, or delete forecast adjustments, timing shifts, and recurring items."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#0f172a",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Adjustments{activeAdjCount > 0 ? ` (${activeAdjCount})` : ""}
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openBankBreakdown();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Actual bank balances",
                  "View or update verified month-end closing bank balances by account."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Actual bank balances",
                  "View or update verified month-end closing bank balances by account."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#334155",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Bank balances
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openReserveSettings();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Minimum reserve target",
                  "Configure a fixed or overhead-multiple cash reserve line shown on the chart."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Minimum reserve target",
                  "Configure a fixed or overhead-multiple cash reserve line shown on the chart."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#334155",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Reserve target
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                setSandboxOpen((prev) => !prev);
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "What-if timing planner",
                  "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "What-if timing planner",
                  "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                background: sandboxOpen ? "#eff6ff" : "#fff",
                color: sandboxOpen ? "#0047AB" : "#334155",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              What-if planner
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openAddAdjustment();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Add cashflow adjustment",
                  "Create a dated one-off adjustment, timing shift, or recurring forecast schedule."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Add cashflow adjustment",
                  "Create a dated one-off adjustment, timing shift, or recurring forecast schedule."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 12px",
                borderRadius: "7px",
                border: "none",
                background: "#0047AB",
                color: "#fff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Add adjustment
            </button>
          </div>
        </div>
      )}

      {/* 4. Control Row 2: View mode + Scenario selectors on left + Time period selector on right */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "10px",
          width: "100%",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <div
            role="group"
            aria-label="Forecast view"
            style={{
              display: "inline-flex",
              background: "#f1f5f9",
              padding: "3px",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              gap: "2px",
            }}
          >
            {[
              {
                key: "monthly",
                label: "Monthly",
                tipTitle: "Monthly forecast",
                tipBody: "Month-by-month cashflow table and closing balance trajectory.",
              },
              {
                key: "weekly",
                label: "Weekly",
                tipTitle: "13-week weekly forecast",
                tipBody: "91-day daily-simulated balance curve highlighting intra-week cash lows.",
              },
            ].map((tab) => {
              const active = subTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => {
                    hideToolbarTip();
                    setSubTab(tab.key);
                    setCustomPeriodKey("");
                  }}
                  onMouseEnter={(e) => showToolbarTip(e, tab.tipTitle, tab.tipBody)}
                  onMouseLeave={hideToolbarTip}
                  onFocus={(e) => showToolbarTip(e, tab.tipTitle, tab.tipBody)}
                  onBlur={hideToolbarTip}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "6px",
                    border: "none",
                    background: active ? "#ffffff" : "transparent",
                    color: active ? "#0047AB" : "#475569",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: active ? 700 : 600,
                    cursor: "pointer",
                    boxShadow: active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="Forecast scenario"
            style={{
              display: "inline-flex",
              background: "#f1f5f9",
              padding: "3px",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              gap: "2px",
              flexWrap: "wrap",
            }}
          >
            {availableScenarioOptions.map((opt) => {
              const active = effectiveScenarioKey === opt.key;
              const activeColor =
                opt.key === "excl_pipeline"
                  ? "#7e22ce"
                  : opt.key === "incl_pipeline"
                    ? "#b45309"
                    : "#0f766e";
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => {
                    hideToolbarTip();
                    setScenarioKey(opt.key);
                  }}
                  onMouseEnter={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                  onMouseLeave={hideToolbarTip}
                  onFocus={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                  onBlur={hideToolbarTip}
                  style={{
                    padding: "5px 11px",
                    borderRadius: "6px",
                    border: "none",
                    background: active ? "#ffffff" : "transparent",
                    color: active ? activeColor : "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: active ? 700 : 600,
                    cursor: "pointer",
                    boxShadow: active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {(effectiveScenarioKey === "incl_pipeline" || effectiveScenarioKey === "incl_new_business") && (
            <div
              role="group"
              aria-label="Pipeline confidence"
              style={{
                display: "inline-flex",
                background: "#fffbeb",
                padding: "3px",
                borderRadius: "8px",
                border: "1px solid #fde68a",
                gap: "2px",
                flexWrap: "wrap",
              }}
            >
              {CASH_PIPELINE_BASIS_OPTIONS.map((opt) => {
                const active = pipelineSubKey === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => {
                      hideToolbarTip();
                      setPipelineSubKey(opt.key);
                    }}
                    onMouseEnter={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                    onMouseLeave={hideToolbarTip}
                    onFocus={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                    onBlur={hideToolbarTip}
                    style={{
                      padding: "5px 10px",
                      borderRadius: "6px",
                      border: "none",
                      background: active ? "#d97706" : "transparent",
                      color: active ? "#ffffff" : "#92400e",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: active ? 700 : 600,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          <div
            role="group"
            aria-label="Payment terms mode"
            className="cf-desktop-inline-only"
            style={{
              display: "inline-flex",
              background: "#f1f5f9",
              padding: "3px",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              gap: "2px",
              flexWrap: "wrap",
            }}
          >
            {(() => {
              const savedMode =
                paymentStatsState?.expectedPaymentDateMode === "terms" ? "terms" : "predicted";
              const isPredSaved = savedMode === "predicted";
              const baseOpt = isPredSaved
                ? {
                    key: "default",
                    label: "Client history",
                    active: !habitOverlayActive,
                    disabled: false,
                    tipTitle: "Client payment history (default)",
                    tipBody: "Projects invoice receipts using each customer's historical payment timing (plus any custom dates).",
                  }
                : {
                    key: "default",
                    label: "Invoice terms",
                    active: !habitOverlayActive,
                    disabled: false,
                    tipTitle: "Invoice payment terms (default)",
                    tipBody: "Projects invoice receipts using each invoice's contractual payment terms (plus any custom dates).",
                  };
              const altOpt = isPredSaved
                ? {
                    key: "historical",
                    label: "Invoice terms",
                    active: habitOverlayActive,
                    disabled: paymentStatsState.loading || habitSummary.matchedCount === 0,
                    tipTitle: "Compare with invoice terms",
                    tipBody: paymentStatsState.loading
                      ? "Loading customer payment history..."
                      : habitSummary.matchedCount > 0
                        ? `Previews non-overridden invoices on contractual terms (${habitSummary.matchedCount} matched: ${habitSummary.acceleratedCount} earlier, ${habitSummary.delayedCount} later).`
                        : "All upcoming invoices already match their contractual terms or have custom dates.",
                  }
                : {
                    key: "historical",
                    label: "Client history",
                    active: habitOverlayActive,
                    disabled: paymentStatsState.loading || habitSummary.matchedCount === 0,
                    tipTitle: "Compare with client history",
                    tipBody: paymentStatsState.loading
                      ? "Loading customer payment history..."
                      : habitSummary.matchedCount > 0
                        ? `Previews non-overridden invoices using each customer's median paid timing (${habitSummary.matchedCount} matched: ${habitSummary.acceleratedCount} earlier, ${habitSummary.delayedCount} later).`
                        : "No matching paid invoice history found for upcoming customer invoices.",
                  };
              return [baseOpt, altOpt];
            })().map((opt) => (
              <span
                key={opt.key}
                style={{ display: "inline-flex" }}
                onMouseEnter={(e) => showToolbarTip(e, opt.tipTitle, opt.tipBody)}
                onMouseLeave={hideToolbarTip}
              >
                <button
                  type="button"
                  disabled={opt.disabled}
                  onClick={() => {
                    hideToolbarTip();
                    applyDaysToPayMode(opt.key === "historical");
                  }}
                  onFocus={(e) => showToolbarTip(e, opt.tipTitle, opt.tipBody)}
                  onBlur={hideToolbarTip}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "none",
                    background: opt.active ? "#ffffff" : "transparent",
                    color: opt.disabled ? "#94a3b8" : opt.active ? "#0047AB" : "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: opt.active ? 700 : 600,
                    cursor: opt.disabled ? "not-allowed" : "pointer",
                    boxShadow: opt.active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {opt.label}
                </button>
              </span>
            ))}
          </div>
        </div>

        <div className="cf-mobile-btns">
            <button
              type="button"
              onClick={() => setMobileOptionsOpen(true)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 10px",
                borderRadius: "7px",
                border: `1px solid ${habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen ? "#0047AB" : "#cbd5e1"}`,
                background: habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen ? "#eff6ff" : "#ffffff",
                color: habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen ? "#0047AB" : "#334155",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
                fontFamily: "inherit",
              }}
            >
              <span>Options</span>
              {(habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen) && (
                <span aria-hidden="true" style={{ width: "6px", height: "6px", borderRadius: "999px", background: "#0047AB" }} />
              )}
            </button>
            {showManagerActionsRow && (
              <button
                type="button"
                onClick={() => setMobileManageOpen(true)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "5px 10px",
                  borderRadius: "7px",
                  border: "1px solid #0047AB",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  fontFamily: "inherit",
                }}
              >
                <span>Manage</span>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>
            )}
          </div>

        {(!showManagerActionsRow || subTab === "monthly") && (
          <div className="cf-desktop-inline-only" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
            {!showManagerActionsRow && (
              <button
                type="button"
                onClick={() => {
                  hideToolbarTip();
                  setSandboxOpen((prev) => !prev);
                }}
                onMouseEnter={(e) =>
                  showToolbarTip(
                    e,
                    "What-if timing planner",
                    "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                  )
                }
                onMouseLeave={hideToolbarTip}
                onFocus={(e) =>
                  showToolbarTip(
                    e,
                    "What-if timing planner",
                    "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                  )
                }
                onBlur={hideToolbarTip}
                style={{
                  padding: "5px 11px",
                  borderRadius: "7px",
                  border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: sandboxOpen ? "#eff6ff" : "#fff",
                  color: sandboxOpen ? "#0047AB" : "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                What-if planner
              </button>
            )}
            {subTab === "monthly" && (
              <div
                role="group"
                aria-label="Time period"
                style={{
                  display: "inline-flex",
                  background: "#f8fafc",
                  padding: "2px",
                  borderRadius: "7px",
                  border: "1px solid #e2e8f0",
                  gap: "2px",
                  flexWrap: "wrap",
                }}
              >
                {availableHorizons.map((h) => {
                  const active = horizonKey === h.key;
                  return (
                    <button
                      key={h.key}
                      type="button"
                      onClick={() => {
                        hideToolbarTip();
                        setHorizonKey(h.key);
                      }}
                      onMouseEnter={(e) => showToolbarTip(e, h.title || h.label, h.description)}
                      onMouseLeave={hideToolbarTip}
                      onFocus={(e) => showToolbarTip(e, h.title || h.label, h.description)}
                      onBlur={hideToolbarTip}
                      style={{
                        padding: "4px 9px",
                        borderRadius: "5px",
                        border: "none",
                        background: active ? "#0047AB" : "transparent",
                        color: active ? "#ffffff" : "#475569",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {h.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {sandboxOpen && (
        <CashWhatIfSandboxBar
          candidateInvoices={sandboxCandidateInvoices}
          invoiceShiftsById={effectiveInvoiceShiftsById}
          onShiftInvoice={(id, days) => {
            if (habitOverlayActive) {
              setHabitOverlayActive(false);
              setInvoiceShiftsById({ ...habitSummary.shiftsById, [id]: Number(days) || 0 });
            } else {
              setInvoiceShiftsById((prev) => ({ ...prev, [id]: Number(days) || 0 }));
            }
          }}
          habitOverlayActive={habitOverlayActive}
          habitMatchCount={habitSummary.matchedCount}
          habitDelayedCount={habitSummary.delayedCount}
          habitAcceleratedCount={habitSummary.acceleratedCount}
          habitStatsLoading={paymentStatsState.loading}
          onTogglePaymentHabits={() => applyDaysToPayMode(!habitOverlayActive)}
          customPeriodOptions={customPeriodOptions}
          customPeriodKey={customPeriodKey}
          customAmountInput={customAmountInput}
          onChangeCustomPeriod={setCustomPeriodKey}
          onChangeCustomAmount={setCustomAmountInput}
          onReset={() => {
            setHabitOverlayActive(false);
            setInvoiceShiftsById({});
            setCustomPeriodKey("");
            setCustomAmountInput("");
          }}
          onExit={() => setSandboxOpen(false)}
          canManageCash={canManageCash}
          onApplyAsAdjustment={() => {
            const firstPeriod =
              subTab === "monthly" && customPeriodKey
                ? customPeriodKey
                : rollingMonthKeys[1] || rollingMonthKeys[0] || "";
            roleExtRef.current?.openAddAdjustment({
              monthKey: firstPeriod,
              mode: "one_off",
            });
          }}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          lowestBalanceDelta={sandboxLowestDelta}
        />
      )}

      {subTab === "weekly" ? (
        <WeeklyCashflowView
          weeklyData={sandboxWeekly}
          baselineWeeklyData={sandboxWeekly?.hasSandboxOverlay ? activeWeeklyModel : null}
          activeScenarioKey={effectiveScenarioKey}
          activeScenarioLabel={basisModel.label}
          isLoading={weeklyLoading}
          error={weeklyError}
          reserveThreshold={reserveThreshold}
          reserveBasisText={reserveBasisText}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          showKpis={false}
          keyData={keyData}
          isSenior={isSenior}
          isTransfersMode={Boolean(
            sandboxWeekly?.isTransfersMode ??
              data?.isTransfersMode ??
              String(keyData?.outgoingsMeta?.taxPaymentMethod || keyData?.taxPaymentMethod || "")
                .trim()
                .toLowerCase()
                .includes("transfer")
          )}
          taxBillMetaByMonth={data?.taxBillMetaByMonth || null}
          onRetry={() => setWeeklyRefreshTick((t) => t + 1)}
        />
      ) : (
        <>
      {/* Mobile horizontal scroll hint */}
      <div className="cashflow-scroll-hint">Scroll sideways to view all months →</div>

      {/* 2-Column Responsive Cashflow Workspace Grid (stacked for horizons != Rolling 7m) */}
      <div className={`cashflow-workspace-grid${isStackedHorizon ? " cashflow-workspace-stacked" : ""}`}>
        {/* Left Column: Cashflow Table */}
        <div className="cashflow-col-left">
          <div
            className="cashflow-table-card"
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              overflow: "hidden",
              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
              width: "fit-content",
              maxWidth: "100%",
            }}
          >
            <div style={{ overflowX: "auto", width: "100%", WebkitOverflowScrolling: "touch" }}>
              <table
                className="cashflow-main-table"
                style={{
                  width: `calc(var(--cf-first-col-w, 204px) + ${rollingMonths.length} * var(--cf-month-col-w, 88px))`,
                  minWidth: `calc(var(--cf-first-col-w, 204px) + ${rollingMonths.length} * var(--cf-month-col-w, 88px))`,
                  maxWidth: `calc(var(--cf-first-col-w, 204px) + ${rollingMonths.length} * var(--cf-month-col-w, 88px))`,
                  tableLayout: "fixed",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  fontSize: "var(--pma-text-sm, 13px)",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <colgroup>
                  <col
                    className="cashflow-col-first"
                    style={{
                      width: "var(--cf-first-col-w, 204px)",
                      minWidth: "var(--cf-first-col-w, 204px)",
                      maxWidth: "var(--cf-first-col-w, 204px)",
                    }}
                  />
                  {rollingMonths.map((_, idx) => (
                    <col
                      key={idx}
                      className="cashflow-col-month"
                      style={{
                        width: "var(--cf-month-col-w, 88px)",
                        minWidth: "var(--cf-month-col-w, 88px)",
                        maxWidth: "var(--cf-month-col-w, 88px)",
                      }}
                    />
                  ))}
                </colgroup>
                <thead>
                  <tr style={{ background: "#0047AB", color: "#ffffff", height: "56px" }}>
                    <th
                      className="cashflow-col-first"
                      style={{
                        background: "#0047AB",
                        color: "#ffffff",
                        padding: "16px 12px",
                        lineHeight: "18px",
                        textAlign: "left",
                        position: "sticky",
                        left: 0,
                        zIndex: 20,
                        fontWeight: 700,
                        width: "var(--cf-first-col-w, 204px)",
                        minWidth: "var(--cf-first-col-w, 204px)",
                        maxWidth: "var(--cf-first-col-w, 204px)",
                        boxSizing: "border-box",
                        borderBottom: "1px solid #0047AB",
                        borderRight: "2px solid rgba(255, 255, 255, 0.2)",
                      }}
                    />
                    {rollingMonths.map((m, idx) => (
                      <th
                        key={idx}
                        className="cashflow-col-month"
                        style={{
                          background: "#0047AB",
                          color: "#ffffff",
                          padding: "16px 10px",
                          lineHeight: "18px",
                          textAlign: "right",
                          fontWeight: 700,
                          fontSize: "var(--pma-text-xs, 12px)",
                          whiteSpace: "nowrap",
                          borderBottom: "1px solid #0047AB",
                          width: "var(--cf-month-col-w, 88px)",
                          minWidth: "var(--cf-month-col-w, 88px)",
                          maxWidth: "var(--cf-month-col-w, 88px)",
                          boxSizing: "border-box",
                        }}
                      >
                        {m}
                      </th>
                    ))}
                  </tr>
                </thead>

                <tbody>
                  {/* 1. EXCLUDING PIPELINE SECTION */}
                  {basisModel.showExcl && (
                    <>
                  <tr style={{ background: "#f0f5fc", borderTop: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1", height: "52px" }}>
                    <td
                      colSpan={rollingMonths.length + 1}
                      style={{
                        background: "#f0f5fc",
                        fontWeight: 700,
                        color: "#0047AB",
                        padding: "15px 16px",
                        lineHeight: "16px",
                        boxSizing: "border-box",
                        borderTop: "1px solid #cbd5e1",
                        borderBottom: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-xs, 11px)",
                        letterSpacing: "0.8px",
                        textTransform: "uppercase",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      <span style={{ position: "sticky", left: "14px", display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span
                          style={{
                            width: "8px",
                            height: "8px",
                            borderRadius: "50%",
                            background: isNbHighProbSelected
                              ? "#0d9488"
                              : isHighProbSelected
                                ? "#e69138"
                                : "#9900ff",
                          }}
                        />
                        {isNbHighProbSelected
                          ? "Including new business — all 75%+"
                          : isHighProbSelected
                            ? "Including pipeline — all 75%+"
                            : "Excluding pipeline"}
                      </span>
                    </td>
                  </tr>

                  {/* Opening balance */}
                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "60px" }}>
                    <td className="cashflow-col-first" style={{ ...stickyColStyle, background: "#ffffff", color: "#334155" }}>Opening balance</td>
                    {displayExclOpening.map((val, idx) => {
                      const snap = compareRenderActive ? buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Opening balance",
                        mIdx: idx,
                        rawVal: idx === 0 ? displayExclOpeningNums[0] ?? parseMoney(val) : exclClosingNums[idx - 1] ?? parseMoney(val),
                        displayVal: val,
                      }) : null;
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => {
                            if (snap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(snap);
                            }
                          }}
                          style={{
                            ...dataCellStyle,
                            color: "#334155",
                            background: "#ffffff",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Net cash movement accordion */}
                  <tr
                    onClick={() => setExclOpen((prev) => !prev)}
                    style={{
                      cursor: "pointer",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                      borderBottom: "1px solid #e2e8f0",
                      height: "62px",
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#f1f5f9")}
                    onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#f8fafc")}
                  >
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "inherit",
                        fontWeight: 700,
                        color: "#0047AB",
                      }}
                    >
                      <svg
                        width="9"
                        height="9"
                        viewBox="0 0 10 10"
                        style={{
                          display: "inline-block",
                          marginRight: "8px",
                          verticalAlign: "middle",
                          transition: "transform 0.2s ease",
                          transform: exclOpen ? "rotate(90deg)" : "rotate(0deg)",
                          transformOrigin: "center center",
                        }}
                      >
                        <polygon points="1.5,1 8.5,5 1.5,9" fill="#0047AB" />
                      </svg>
                      Net cash movement
                    </td>
                    {displayExclNet.map((val, idx) => {
                      const rawV = displayExclNetNums[idx] ?? parseMoney(val);
                      const snap = compareRenderActive ? buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Net cash movement",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      }) : null;
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "excl", "Net cash movement", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 600,
                            background: "inherit",
                            cursor: "pointer",
                            textDecoration: !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                            textUnderlineOffset: "2px",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Sub-rows when open */}
                  {exclOpen &&
                    exclDetails.map((detail, dIdx) => {
                      if (isRowEmpty(detail.values)) return null;
                      const detailKey = `excl:${dIdx}:${detail.ddType || detail.label}`;
                      const canExpand = canExpandCashDetail(detail, "excl", detailKey);
                      const isDetailExpanded = Boolean(canExpand && expandedRows[detailKey]);
                      const toggleDetail = () =>
                        setExpandedRows((prev) => ({ ...prev, [detailKey]: !prev[detailKey] }));
                      const expNodes = isDetailExpanded ? getCashRowExpNodes(detail, "excl", detailKey) : [];

                      return (
                        <React.Fragment key={dIdx}>
                          <tr
                            style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "44px" }}
                            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#fafcff")}
                            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#ffffff")}
                          >
                            <td
                              className="cashflow-col-first"
                              onClick={canExpand ? toggleDetail : undefined}
                              style={{
                                ...stickyColStyle,
                                background: "inherit",
                                paddingLeft: "34px",
                                paddingTop: "12px",
                                paddingBottom: "12px",
                                lineHeight: "18px",
                                color: "#475569",
                                fontSize: "var(--pma-text-xs, 12px)",
                                fontWeight: 400,
                                cursor: canExpand ? "pointer" : "default",
                              }}
                            >
                              {canExpand && (
                                <SubtleExpansionArrow
                                  isExpanded={isDetailExpanded}
                                  onToggle={toggleDetail}
                                  leftPx="19px"
                                  label={detail.label}
                                />
                              )}
                              {detail.label}
                            </td>
                            {detail.values.map((val, mIdx) => {
                              const isClickable = Boolean(detail.ddType && val && val !== "—" && Math.abs(parseMoney(val)) >= 0.001);
                              const rawV = detail.rawValues?.[mIdx] ?? parseMoney(val);
                              const snap = compareRenderActive && val && val !== "—" ? buildCashCompareSnapshot({
                                sectionKey: "excl",
                                rowLabel: detail.label,
                                mIdx,
                                rawVal: rawV,
                                displayVal: val,
                                ddType: detail.ddType,
                                detail,
                              }) : null;
                              const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                              const canCompare = Boolean(compareApi?.isCompareMode && snap);
                              const compareStyle = getCompareCellOverlayStyle({
                                isSelected: selOrder > 0,
                                isMajor: false,
                                isCompareMode: Boolean(compareApi?.isCompareMode),
                                isSelectable: Boolean(snap),
                              });

                              return (
                                <td
                                  key={mIdx}
                                  onMouseDown={(e) => {
                                    if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                                  }}
                                  onClick={(e) => {
                                    if (snap && compareApi?.shouldInterceptCellClick(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(snap);
                                      return;
                                    }
                                    if (isClickable) {
                                      handleCellClick(e, detail.label, val, mIdx, detail.ddType, detail.getNote ? detail.getNote(mIdx) : "", detail.getBreakdown ? detail.getBreakdown(mIdx) : null, detail.rawValues?.[mIdx], "excl", detail);
                                    }
                                  }}
                                  style={{
                                    ...dataCellStyle,
                                    paddingTop: "12px",
                                    paddingBottom: "12px",
                                    lineHeight: "18px",
                                    background: "inherit",
                                    color: isClickable ? "#0047AB" : "#475569",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                                    textUnderlineOffset: isClickable ? "2px" : "initial",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  {val}
                                </td>
                              );
                            })}
                          </tr>
                          {isDetailExpanded && (
                            <PerformanceExpandedRows
                              nodes={expNodes}
                              openMap={expandedSubNodes}
                              onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                              colCount={rollingMonths.length}
                              hasTotalCol={false}
                              isAllActual={false}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              isLoading={KEY_DATA_CASH_TYPES.includes(detail.ddType) && !keyData}
                              compareApi={compareApi}
                              buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                                const parentNorm = normalizeComparisonMetric(detail.label, { ddType: detail.ddType, isCash: true });
                                const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
                                return createFigureSnapshot({
                                  sourceType: "cash_excl",
                                  sourceBadge: "Cashflow (excl. pipeline)",
                                  label: node.label,
                                  isExpandedSub: true,
                                  parentMetricKey: parentNorm.metricKey,
                                  subClient: node.clientLabel || "",
                                  subStaffKind: node.staffKind || "",
                                  periodLabel: monthLabel,
                                  periodKey: `cash_excl::m_${mIdx}`,
                                  rawValue: rawVal,
                                  periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
                                  monthIdx: mIdx,
                                  currencySymbol,
                                  thousandsSeparator,
                                  isSenior,
                                });
                              }}
                              onCellPopoverClick={handleExpandedCashCellClick}
                              underlineColor="#0047AB"
                              firstColClassName="cashflow-col-first"
                              firstColBaseStyle={{
                                width: "var(--cf-first-col-w, 204px)",
                                minWidth: "var(--cf-first-col-w, 204px)",
                                maxWidth: "var(--cf-first-col-w, 204px)",
                                boxSizing: "border-box",
                                borderRight: "2px solid #cbd5e1",
                              }}
                              baseIndentPx={46}
                              cellPadding="5px 6px"
                            />
                          )}
                        </React.Fragment>
                      );
                    })}

                  {exclOpen &&
                    basisModel.isSynthetic &&
                    basisModel.showExcl &&
                    basisModel.extraRows.map((er) => (
                      <tr key={er.label} style={{ background: "#faf5ff", borderBottom: "1px solid #f1f5f9", height: "44px" }}>
                        <td
                          className="cashflow-col-first"
                          style={{
                            ...stickyColStyle,
                            background: "#faf5ff",
                            paddingLeft: "34px",
                            paddingTop: "12px",
                            paddingBottom: "12px",
                            lineHeight: "18px",
                            color: "#6b21a8",
                            fontSize: "var(--pma-text-xs, 12px)",
                            fontWeight: 500,
                          }}
                        >
                          {er.label}
                        </td>
                        {er.values.map((ev, eIdx) => (
                          <td
                            key={rollingMonthKeys[eIdx] || eIdx}
                            style={{
                              ...dataCellStyle,
                              paddingTop: "12px",
                              paddingBottom: "12px",
                              lineHeight: "18px",
                              background: "#faf5ff",
                              color: "#6b21a8",
                              fontSize: "var(--pma-text-xs, 12px)",
                              fontWeight: 500,
                            }}
                          >
                            {ev}
                          </td>
                        ))}
                      </tr>
                    ))}

                  {/* Closing balance (Milestone row) */}
                  <tr style={{ background: "rgba(0, 71, 171, 0.04)", borderTop: "2px solid #cbd5e1", borderBottom: "2px solid #cbd5e1", height: "68px" }}>
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "#f5f8fc",
                        fontWeight: 800,
                        color: "#0047AB",
                        fontSize: "var(--pma-text-base, 13.5px)",
                        borderTop: "2px solid #cbd5e1",
                        borderBottom: "2px solid #cbd5e1",
                        padding: "16px 14px",
                        lineHeight: "18px",
                      }}
                    >
                      Closing balance
                    </td>
                    {displayExclClosing.map((val, idx) => {
                      const isNeg = parseMoney(val) < -0.001;
                      const rawV = exclClosingNums[idx] ?? parseMoney(val);
                      const trough = formatTroughBadge(rollingMonthKeys[idx], rawV);
                      const snap = compareRenderActive ? buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Closing balance",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      }) : null;
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "excl", "Closing balance", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 800,
                            color: isNeg ? "#dc2626" : "#0047AB",
                            fontSize: "var(--pma-text-base, 13.5px)",
                            background: isNeg ? "rgba(220, 38, 38, 0.05)" : "rgba(0, 71, 171, 0.04)",
                            borderTop: "2px solid #cbd5e1",
                            borderBottom: "2px solid #cbd5e1",
                            padding: trough ? "9px 10px" : "16px 10px",
                            lineHeight: "18px",
                            cursor: "pointer",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          <div>{val}</div>
                          {trough && (
                            <button
                              type="button"
                              title={`Intra-month low ${formatMoney(trough.minDailyBalance)}${trough.minDateYmd ? ` on ${formatPulseDateDmy(trough.minDateYmd)}` : ""} — click to open 13-week view`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSubTab("weekly");
                              }}
                              style={{
                                marginTop: "2px",
                                padding: "1px 5px",
                                borderRadius: "4px",
                                border: trough.dipsZero ? "1px solid #fca5a5" : "1px solid #fcd34d",
                                background: trough.dipsZero ? "#fef2f2" : "#fffbeb",
                                color: trough.dipsZero ? "#b91c1c" : "#92400e",
                                fontSize: "var(--pma-text-2xs, 9.5px)",
                                fontWeight: 700,
                                cursor: "pointer",
                                lineHeight: 1.25,
                              }}
                            >
                              Low {formatShortMoney(trough.minDailyBalance)}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                    </>
                  )}

                  {/* Generous 3x spacer row between scenarios */}
                  {basisModel.showExcl && basisModel.showIncl && (
                  <tr style={{ height: "54px", background: "#ffffff" }}>
                    <td colSpan={rollingMonths.length + 1} style={{ height: "54px", border: "none", background: "#ffffff" }} />
                  </tr>
                  )}

                  {/* 2. INCLUDING PIPELINE SECTION */}
                  {basisModel.showIncl && (
                    <>
                  <tr style={{ background: "#f0f5fc", borderTop: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1", height: "52px" }}>
                    <td
                      colSpan={rollingMonths.length + 1}
                      style={{
                        background: "#f0f5fc",
                        fontWeight: 700,
                        color: "#0047AB",
                        padding: "15px 16px",
                        lineHeight: "16px",
                        boxSizing: "border-box",
                        borderTop: "1px solid #cbd5e1",
                        borderBottom: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-xs, 11px)",
                        letterSpacing: "0.8px",
                        textTransform: "uppercase",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      <span style={{ position: "sticky", left: "14px", display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: isNbSelected ? "#0d9488" : "#e69138" }} />
                        {isNbSelected
                          ? "Including new business"
                          : "Including pipeline"}
                      </span>
                    </td>
                  </tr>

                  {/* Opening balance */}
                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "60px" }}>
                    <td className="cashflow-col-first" style={{ ...stickyColStyle, background: "#ffffff", color: "#334155" }}>Opening balance</td>
                    {displayInclOpening.map((val, idx) => {
                      const snap = compareRenderActive ? buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Opening balance",
                        mIdx: idx,
                        rawVal: idx === 0 ? displayInclOpeningNums[0] ?? parseMoney(val) : inclClosingNums[idx - 1] ?? parseMoney(val),
                        displayVal: val,
                      }) : null;
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => {
                            if (snap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(snap);
                            }
                          }}
                          style={{
                            ...dataCellStyle,
                            color: "#334155",
                            background: "#ffffff",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Net cash movement accordion */}
                  <tr
                    onClick={() => setInclOpen((prev) => !prev)}
                    style={{
                      cursor: "pointer",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                      borderBottom: "1px solid #e2e8f0",
                      height: "62px",
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#f1f5f9")}
                    onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#f8fafc")}
                  >
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "inherit",
                        fontWeight: 700,
                        color: "#0047AB",
                      }}
                    >
                      <svg
                        width="9"
                        height="9"
                        viewBox="0 0 10 10"
                        style={{
                          display: "inline-block",
                          marginRight: "8px",
                          verticalAlign: "middle",
                          transition: "transform 0.2s ease",
                          transform: inclOpen ? "rotate(90deg)" : "rotate(0deg)",
                          transformOrigin: "center center",
                        }}
                      >
                        <polygon points="1.5,1 8.5,5 1.5,9" fill="#0047AB" />
                      </svg>
                      Net cash movement
                    </td>
                    {displayInclNet.map((val, idx) => {
                      const rawV = displayInclNetNums[idx] ?? parseMoney(val);
                      const snap = compareRenderActive ? buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Net cash movement",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      }) : null;
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "incl", "Net cash movement", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 600,
                            background: "inherit",
                            cursor: "pointer",
                            textDecoration: !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                            textUnderlineOffset: "2px",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Sub-rows when open */}
                  {inclOpen &&
                    inclDetails.map((detail, dIdx) => {
                      if (isRowEmpty(detail.values)) return null;
                      const detailKey = `incl:${dIdx}:${detail.ddType || detail.label}`;
                      const canExpand = canExpandCashDetail(detail, "incl", detailKey);
                      const isDetailExpanded = Boolean(canExpand && expandedRows[detailKey]);
                      const toggleDetail = () =>
                        setExpandedRows((prev) => ({ ...prev, [detailKey]: !prev[detailKey] }));
                      const expNodes = isDetailExpanded ? getCashRowExpNodes(detail, "incl", detailKey) : [];

                      return (
                        <React.Fragment key={dIdx}>
                          <tr
                            style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "44px" }}
                            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#fafcff")}
                            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#ffffff")}
                          >
                            <td
                              className="cashflow-col-first"
                              onClick={canExpand ? toggleDetail : undefined}
                              style={{
                                ...stickyColStyle,
                                background: "inherit",
                                paddingLeft: "34px",
                                paddingTop: "12px",
                                paddingBottom: "12px",
                                lineHeight: "18px",
                                color: "#334155",
                                fontSize: "var(--pma-text-xs, 12px)",
                                fontWeight: 400,
                                cursor: canExpand ? "pointer" : "default",
                              }}
                            >
                              {canExpand && (
                                <SubtleExpansionArrow
                                  isExpanded={isDetailExpanded}
                                  onToggle={toggleDetail}
                                  leftPx="19px"
                                  label={detail.label}
                                />
                              )}
                              {detail.label}
                            </td>
                            {detail.values.map((val, mIdx) => {
                              const isClickable = Boolean(detail.ddType && val && val !== "—" && Math.abs(parseMoney(val)) >= 0.001);
                              const rawV = detail.rawValues?.[mIdx] ?? parseMoney(val);
                              const snap = compareRenderActive && val && val !== "—" ? buildCashCompareSnapshot({
                                sectionKey: "incl",
                                rowLabel: detail.label,
                                mIdx,
                                rawVal: rawV,
                                displayVal: val,
                                ddType: detail.ddType,
                                detail,
                              }) : null;
                              const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                              const canCompare = Boolean(compareApi?.isCompareMode && snap);
                              const compareStyle = getCompareCellOverlayStyle({
                                isSelected: selOrder > 0,
                                isMajor: false,
                                isCompareMode: Boolean(compareApi?.isCompareMode),
                                isSelectable: Boolean(snap),
                              });

                              return (
                                <td
                                  key={mIdx}
                                  onMouseDown={(e) => {
                                    if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                                  }}
                                  onClick={(e) => {
                                    if (snap && compareApi?.shouldInterceptCellClick(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(snap);
                                      return;
                                    }
                                    if (isClickable) {
                                      handleCellClick(e, detail.label, val, mIdx, detail.ddType, detail.getNote ? detail.getNote(mIdx) : "", detail.getBreakdown ? detail.getBreakdown(mIdx) : null, detail.rawValues?.[mIdx], "incl", detail);
                                    }
                                  }}
                                  style={{
                                    ...dataCellStyle,
                                    paddingTop: "12px",
                                    paddingBottom: "12px",
                                    lineHeight: "18px",
                                    background: "inherit",
                                    color: isClickable ? "#0047AB" : "#475569",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                                    textUnderlineOffset: isClickable ? "2px" : "initial",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  {val}
                                </td>
                              );
                            })}
                          </tr>
                          {isDetailExpanded && (
                            <PerformanceExpandedRows
                              nodes={expNodes}
                              openMap={expandedSubNodes}
                              onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                              colCount={rollingMonths.length}
                              hasTotalCol={false}
                              isAllActual={false}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              isLoading={KEY_DATA_CASH_TYPES.includes(detail.ddType) && !keyData}
                              compareApi={compareApi}
                              buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                                const parentNorm = normalizeComparisonMetric(detail.label, { ddType: detail.ddType, isCash: true });
                                const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
                                return createFigureSnapshot({
                                  sourceType: "cash_incl",
                                  sourceBadge: "Cashflow (incl. pipeline)",
                                  label: node.label,
                                  isExpandedSub: true,
                                  parentMetricKey: parentNorm.metricKey,
                                  subClient: node.clientLabel || "",
                                  subStaffKind: node.staffKind || "",
                                  periodLabel: monthLabel,
                                  periodKey: `cash_incl::m_${mIdx}`,
                                  rawValue: rawVal,
                                  periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
                                  monthIdx: mIdx,
                                  currencySymbol,
                                  thousandsSeparator,
                                  isSenior,
                                });
                              }}
                              onCellPopoverClick={handleExpandedCashCellClick}
                              underlineColor="#0047AB"
                              firstColClassName="cashflow-col-first"
                              firstColBaseStyle={{
                                width: "var(--cf-first-col-w, 204px)",
                                minWidth: "var(--cf-first-col-w, 204px)",
                                maxWidth: "var(--cf-first-col-w, 204px)",
                                boxSizing: "border-box",
                                borderRight: "2px solid #cbd5e1",
                              }}
                              baseIndentPx={46}
                              cellPadding="5px 6px"
                            />
                          )}
                        </React.Fragment>
                      );
                    })}

                  {inclOpen &&
                    basisModel.isSynthetic &&
                    basisModel.showIncl &&
                    basisModel.extraRows.map((er) => (
                      <tr key={er.label} style={{ background: "#fffbeb", borderBottom: "1px solid #f1f5f9", height: "44px" }}>
                        <td
                          className="cashflow-col-first"
                          style={{
                            ...stickyColStyle,
                            background: "#fffbeb",
                            paddingLeft: "34px",
                            paddingTop: "12px",
                            paddingBottom: "12px",
                            lineHeight: "18px",
                            color: "#92400e",
                            fontSize: "var(--pma-text-xs, 12px)",
                            fontWeight: 500,
                          }}
                        >
                          {er.label}
                        </td>
                        {er.values.map((ev, eIdx) => (
                          <td
                            key={rollingMonthKeys[eIdx] || eIdx}
                            style={{
                              ...dataCellStyle,
                              paddingTop: "12px",
                              paddingBottom: "12px",
                              lineHeight: "18px",
                              background: "#fffbeb",
                              color: "#92400e",
                              fontSize: "var(--pma-text-xs, 12px)",
                              fontWeight: 500,
                            }}
                          >
                            {ev}
                          </td>
                        ))}
                      </tr>
                    ))}

                  {/* Closing balance (Milestone row) */}
                  <tr style={{ background: "rgba(0, 71, 171, 0.04)", borderTop: "2px solid #cbd5e1", borderBottom: "2px solid #cbd5e1", height: "68px" }}>
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "#f5f8fc",
                        fontWeight: 800,
                        color: "#0047AB",
                        fontSize: "var(--pma-text-base, 13.5px)",
                        borderTop: "2px solid #cbd5e1",
                        borderBottom: "2px solid #cbd5e1",
                        padding: "16px 14px",
                        lineHeight: "18px",
                      }}
                    >
                      Closing balance
                    </td>
                    {displayInclClosing.map((val, idx) => {
                      const isNeg = parseMoney(val) < -0.001;
                      const rawV = inclClosingNums[idx] ?? parseMoney(val);
                      const trough = formatTroughBadge(rollingMonthKeys[idx], rawV);
                      const snap = compareRenderActive ? buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Closing balance",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      }) : null;
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "incl", "Closing balance", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 800,
                            color: isNeg ? "#dc2626" : "#0047AB",
                            fontSize: "var(--pma-text-base, 13.5px)",
                            background: isNeg ? "rgba(220, 38, 38, 0.05)" : "rgba(0, 71, 171, 0.04)",
                            borderTop: "2px solid #cbd5e1",
                            borderBottom: "2px solid #cbd5e1",
                            padding: trough ? "9px 10px" : "16px 10px",
                            lineHeight: "18px",
                            cursor: "pointer",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          <div>{val}</div>
                          {trough && (
                            <button
                              type="button"
                              title={`Intra-month low ${formatMoney(trough.minDailyBalance)}${trough.minDateYmd ? ` on ${formatPulseDateDmy(trough.minDateYmd)}` : ""} — click to open 13-week view`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSubTab("weekly");
                              }}
                              style={{
                                marginTop: "2px",
                                padding: "1px 5px",
                                borderRadius: "4px",
                                border: trough.dipsZero ? "1px solid #fca5a5" : "1px solid #fcd34d",
                                background: trough.dipsZero ? "#fef2f2" : "#fffbeb",
                                color: trough.dipsZero ? "#b91c1c" : "#92400e",
                                fontSize: "var(--pma-text-2xs, 9.5px)",
                                fontWeight: 700,
                                cursor: "pointer",
                                lineHeight: 1.25,
                              }}
                            >
                              Low {formatShortMoney(trough.minDailyBalance)}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                    </>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Right Column: Chart */}
        {data?.showChart !== false && (
          <div className="cashflow-col-right">
            <div
              className="cashflow-chart-card"
              style={{
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #e2e8f0",
                padding: "12px 18px 10px 18px",
                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                display: "flex",
                flexDirection: "column",
                boxSizing: "border-box",
                justifyContent: "space-between",
              }}
            >
              {/* Chart Header & Legend */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "12px",
                  marginBottom: "4px",
                }}
              >
                <div
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 700,
                    letterSpacing: "0.8px",
                    textTransform: "uppercase",
                    color: "#64748b",
                    fontFamily: "var(--font-pulse-sans)",
                  }}
                >
                  CASHFLOW TRAJECTORY
                </div>

                {/* Legend — all 3 scenarios always shown */}
                <div style={{ display: "flex", alignItems: "center", gap: "14px", fontSize: "var(--pma-text-xs, 11px)", flexWrap: "wrap", fontFamily: "var(--font-pulse-sans)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#9900ff",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      Excluding pipeline
                    </span>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#e69138",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      {chartInclLabel}
                    </span>
                  </div>

                  {usesNbToFind && (
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#0d9488",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      Including new business
                    </span>
                  </div>
                  )}

                  {reserveThreshold && reserveThreshold > 0 && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        position: "relative",
                        cursor: reserveBasisText ? "help" : "default",
                      }}
                      onMouseEnter={() => reserveBasisText && setReserveHoverPos({ source: "legend" })}
                      onMouseLeave={() => setReserveHoverPos((p) => (p?.source === "legend" ? null : p))}
                    >
                      <span
                        style={{
                          display: "inline-block",
                          width: "16px",
                          height: "0",
                          borderTop: "2px dashed #d97706",
                        }}
                      />
                      <span style={{ fontWeight: 600, color: "#92400e" }}>
                        Reserve ({formatShortMoney(reserveThreshold)})
                      </span>
                      {reserveHoverPos?.source === "legend" && reserveBasisText && (
                        <div
                          role="tooltip"
                          style={{
                            position: "absolute",
                            top: "100%",
                            right: 0,
                            marginTop: "6px",
                            background: "#0f172a",
                            color: "#ffffff",
                            padding: "6px 10px",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-xs, 11px)",
                            boxShadow: "0 4px 12px rgba(15, 23, 42, 0.22)",
                            border: "1px solid rgba(255, 255, 255, 0.12)",
                            whiteSpace: "nowrap",
                            zIndex: 25,
                            pointerEvents: "none",
                            lineHeight: 1.4,
                          }}
                        >
                          <div style={{ fontWeight: 700, color: "#fcd34d" }}>
                            Reserve target: {formatMoney(reserveThreshold)}
                          </div>
                          <div style={{ color: "#e2e8f0" }}>{reserveBasisText}</div>
                        </div>
                      )}
                    </div>
                  )}

                  {hasMonthlySandbox && (
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <span
                        style={{
                          display: "inline-block",
                          width: "16px",
                          height: "0",
                          borderTop: "2px dashed #64748b",
                        }}
                      />
                      <span style={{ fontWeight: 600, color: "#64748b" }}>
                        Baseline
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* SVG Line Chart */}
              <div ref={chartContainerRef} style={{ width: "100%", flex: 1, minHeight: 0, position: "relative" }}>
                <svg
                  viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                  style={{ width: "100%", height: "100%", display: "block" }}
                >
                  <defs>
                    <linearGradient id="cfExclGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#9900ff" stopOpacity="0.18" />
                      <stop offset="100%" stopColor="#9900ff" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id="cfInclGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#e69138" stopOpacity="0.15" />
                      <stop offset="100%" stopColor="#e69138" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id="cfNbGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#0d9488" stopOpacity="0.12" />
                      <stop offset="100%" stopColor="#0d9488" stopOpacity="0.0" />
                    </linearGradient>
                  </defs>

                  {/* Horizontal Gridlines & Y-axis labels (Aligned left with heading, 16px font) */}
                  {yTicks.map((yVal, idx) => {
                    const yPos = getY(yVal);
                    return (
                      <g key={idx}>
                        <line
                          x1={padLeft}
                          y1={yPos}
                          x2={svgWidth - padRight}
                          y2={yPos}
                          stroke="#f1f5f9"
                          strokeWidth="1"
                        />
                        <text
                          x={0}
                          y={yPos + 4}
                          textAnchor="start"
                          fontSize={axisFontSize}
                          fontWeight="600"
                          fill="#64748b"
                          style={{ fontFamily: "var(--font-pulse-sans)" }}
                        >
                          {formatShortMoney(yVal)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Zero baseline + sub-zero shading when forecast crosses zero */}
                  {minVal < 0 && (
                    <rect
                      x={padLeft}
                      y={getY(Math.min(0, maxVal))}
                      width={Math.max(0, svgWidth - padLeft - padRight)}
                      height={Math.max(0, (svgHeight - padBottom) - getY(Math.min(0, maxVal)))}
                      fill="rgba(220, 38, 38, 0.08)"
                    />
                  )}
                  {minVal <= 0 && maxVal >= 0 && (
                    <line
                      x1={padLeft}
                      y1={getY(0)}
                      x2={svgWidth - padRight}
                      y2={getY(0)}
                      stroke="#dc2626"
                      strokeOpacity="0.45"
                      strokeWidth="1.5"
                      strokeDasharray="4 4"
                    />
                  )}

                  {/* Minimum cash reserve threshold line */}
                  {reserveThreshold && reserveThreshold > 0 && reserveThreshold >= minVal && reserveThreshold <= maxVal && (
                    <g>
                      <line
                        x1={padLeft}
                        y1={getY(reserveThreshold)}
                        x2={svgWidth - padRight}
                        y2={getY(reserveThreshold)}
                        stroke="#d97706"
                        strokeOpacity="0.8"
                        strokeWidth="1.75"
                        strokeDasharray="6 4"
                      />
                      <text
                        x={svgWidth - padRight - 4}
                        y={getY(reserveThreshold) - 6}
                        textAnchor="end"
                        fontSize="12"
                        fontWeight="700"
                        fill="#b45309"
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        Reserve {formatShortMoney(reserveThreshold)}
                      </text>
                    </g>
                  )}

                  {/* Area Gradient Glows under curves (green NB before orange incl. pipeline so orange sits above) */}
                  {exclArea && <path d={exclArea} fill="url(#cfExclGrad)" />}
                  {usesNbToFind && hasNewBusinessSeriesDiff && nbArea && <path d={nbArea} fill="url(#cfNbGrad)" />}
                  {inclArea && <path d={inclArea} fill="url(#cfInclGrad)" />}

                  {/* Hover guide line */}
                  {hoveredPoint && (
                    <line
                      x1={hoveredPoint.cx}
                      y1={padTop}
                      x2={hoveredPoint.cx}
                      y2={svgHeight - padBottom}
                      stroke="#94a3b8"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                  )}

                  {/* X-axis Month Labels (padded right to prevent cutoff) */}
                  {rollingMonths.map((m, idx) => (
                    <text
                      key={idx}
                      x={getX(idx)}
                      y={svgHeight - 5}
                      textAnchor="middle"
                      fontSize={axisFontSize}
                      fontWeight="600"
                      fill="#64748b"
                      style={{ fontFamily: "var(--font-pulse-sans)" }}
                    >
                      {m}
                    </text>
                  ))}

                  {/* Trajectory Lines — all 3 scenarios always displayed (orange rendered above green) */}
                  {baselineExclPath && (
                    <path
                      d={baselineExclPath}
                      fill="none"
                      stroke="#94a3b8"
                      strokeWidth="1.75"
                      strokeDasharray="5 4"
                      strokeLinecap="round"
                    />
                  )}
                  {usesNbToFind && baselineNbPath && (
                    <path
                      d={baselineNbPath}
                      fill="none"
                      stroke="#99f6e4"
                      strokeWidth="1.75"
                      strokeDasharray="5 4"
                      strokeLinecap="round"
                    />
                  )}
                  {baselineInclPath && (
                    <path
                      d={baselineInclPath}
                      fill="none"
                      stroke="#cbd5e1"
                      strokeWidth="1.75"
                      strokeDasharray="5 4"
                      strokeLinecap="round"
                    />
                  )}
                  {/* Excluding Pipeline Line (Purple Solid) */}
                  <path
                    d={exclPath}
                    fill="none"
                    stroke="#9900ff"
                    strokeWidth={effectiveScenarioKey === "excl_pipeline" ? "3.2" : "2.4"}
                    strokeOpacity="1"
                    strokeLinecap="round"
                  />

                  {/* Including New Business Line (Teal Solid — painted beneath orange Including Pipeline) */}
                  {usesNbToFind && (
                  <path
                    d={nbPath}
                    fill="none"
                    stroke="#0d9488"
                    strokeWidth={hasNewBusinessSeriesDiff && effectiveScenarioKey === "incl_new_business" ? "3.2" : "2.4"}
                    strokeOpacity="1"
                    strokeLinecap="round"
                  />
                  )}

                  {/* Including Pipeline Line (Amber Solid — painted on top so zero-NB curves stay orange) */}
                  <path
                    d={inclPath}
                    fill="none"
                    stroke="#e69138"
                    strokeWidth={effectiveScenarioKey === "incl_pipeline" || (usesNbToFind && !hasNewBusinessSeriesDiff && effectiveScenarioKey === "incl_new_business") ? "3.2" : "2.4"}
                    strokeOpacity="1"
                    strokeLinecap="round"
                  />

                  {/* Data Points & full-column hit targets for desktop hover + mobile tap */}
                  {rollingMonths.map((_, idx) => {
                    const exVal = chartExclNums[idx];
                    const inVal = chartInclNums[idx];
                    const nbVal = chartNbNums[idx];
                    const cx = getX(idx);
                    const cyEx = getY(exVal);
                    const cyIn = getY(inVal);
                    const cyNb = getY(nbVal);
                    const stepW = (svgWidth - padLeft - padRight) / Math.max(1, rollingMonths.length - 1);
                    const hitX = Math.max(padLeft - 8, cx - stepW / 2);
                    const hitW = Math.min(svgWidth - padRight + 8 - hitX, stepW);
                    const hoverY = usesNbToFind ? Math.min(cyEx, cyIn, cyNb) : Math.min(cyEx, cyIn);

                    return (
                      <g key={idx}>
                        <circle
                          cx={cx}
                          cy={cyEx}
                          r={hoveredPoint?.idx === idx ? "6" : "4"}
                          fill={exVal < 0 ? "#dc2626" : "#9900ff"}
                          stroke="#ffffff"
                          strokeWidth="1.8"
                        />
                        {usesNbToFind && (
                        <circle
                          cx={cx}
                          cy={cyNb}
                          r={hoveredPoint?.idx === idx ? "6" : "4"}
                          fill={nbVal < 0 ? "#dc2626" : "#0d9488"}
                          stroke="#ffffff"
                          strokeWidth="1.8"
                        />
                        )}
                        <circle
                          cx={cx}
                          cy={cyIn}
                          r={hoveredPoint?.idx === idx ? "6" : "4"}
                          fill={inVal < 0 ? "#dc2626" : "#e69138"}
                          stroke="#ffffff"
                          strokeWidth="1.8"
                        />
                        <rect
                          x={hitX}
                          y={padTop}
                          width={Math.max(16, hitW)}
                          height={svgHeight - padTop - padBottom}
                          fill="transparent"
                          style={{ cursor: "pointer" }}
                          onMouseEnter={() => setHoveredPoint({ idx, month: rollingMonths[idx], exVal, inVal, nbVal, cx, cy: hoverY })}
                          onMouseLeave={() => setHoveredPoint(null)}
                          onClick={() => setHoveredPoint((prev) => (prev?.idx === idx ? null : { idx, month: rollingMonths[idx], exVal, inVal, nbVal, cx, cy: hoverY }))}
                        />
                      </g>
                    );
                  })}

                  {/* Reserve label hover hit target rendered above month column hit rects */}
                  {reserveThreshold && reserveThreshold > 0 && reserveThreshold >= minVal && reserveThreshold <= maxVal && reserveBasisText && (
                    <rect
                      x={Math.max(padLeft, svgWidth - padRight - 140)}
                      y={Math.max(0, getY(reserveThreshold) - 22)}
                      width={140}
                      height={24}
                      fill="transparent"
                      style={{ cursor: "help" }}
                      onMouseEnter={() => {
                        setHoveredPoint(null);
                        setReserveHoverPos({ source: "svg", yPct: (getY(reserveThreshold) / svgHeight) * 100 });
                      }}
                      onMouseLeave={() => setReserveHoverPos((p) => (p?.source === "svg" ? null : p))}
                    />
                  )}
                </svg>

                {/* Reserve label SVG hover popup */}
                {reserveHoverPos?.source === "svg" && reserveBasisText && reserveThreshold && reserveThreshold > 0 && (
                  <div
                    role="tooltip"
                    style={{
                      position: "absolute",
                      right: "16px",
                      top: `${Math.max(14, Math.min(82, reserveHoverPos.yPct))}%`,
                      transform: "translateY(-115%)",
                      background: "#0f172a",
                      color: "#ffffff",
                      padding: "6px 10px",
                      borderRadius: "6px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      pointerEvents: "none",
                      boxShadow: "0 4px 12px rgba(15, 23, 42, 0.22)",
                      border: "1px solid rgba(255, 255, 255, 0.12)",
                      zIndex: 25,
                      whiteSpace: "nowrap",
                      lineHeight: 1.4,
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#fcd34d" }}>
                      Reserve target: {formatMoney(reserveThreshold)}
                    </div>
                    <div style={{ color: "#e2e8f0" }}>{reserveBasisText}</div>
                  </div>
                )}

                {/* Tooltip on point hover/tap (clamped horizontally inside chart container) */}
                {hoveredPoint && (() => {
                  const pctX = (hoveredPoint.cx / svgWidth) * 100;
                  const pctY = (hoveredPoint.cy / svgHeight) * 100;
                  const clampedLeft = `${Math.max(14, Math.min(86, pctX))}%`;
                  const clampedTop = `${Math.max(18, Math.min(78, pctY))}%`;
                  return (
                  <div
                    style={{
                      position: "absolute",
                      left: clampedLeft,
                      top: clampedTop,
                      transform: pctY < 26 ? "translate(-50%, 16px)" : "translate(-50%, -115%)",
                      background: "#0f172a",
                      color: "#ffffff",
                      padding: "8px 12px",
                      borderRadius: "6px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      pointerEvents: "none",
                      boxShadow: "0 4px 12px rgba(0, 0, 0, 0.2)",
                      border: "1px solid rgba(255, 255, 255, 0.1)",
                      zIndex: 10,
                      whiteSpace: "nowrap",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#e2e8f0", borderBottom: "1px solid rgba(255, 255, 255, 0.15)", paddingBottom: "2px" }}>
                      {hoveredPoint.month}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.exVal < 0 ? "#fca5a5" : "#d8b4fe" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.exVal < 0 ? "#dc2626" : "#9900ff" }} />
                      <span>Excl. pipeline: <strong>{formatMoney(hoveredPoint.exVal)}</strong></span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.inVal < 0 ? "#fca5a5" : "#fde68a" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.inVal < 0 ? "#dc2626" : "#e69138" }} />
                      <span>{useHighProbPipeline ? "Incl. pipeline (all 75%+)" : "Incl. pipeline"}: <strong>{formatMoney(hoveredPoint.inVal)}</strong></span>
                    </div>
                    {usesNbToFind && (
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.nbVal < 0 ? "#fca5a5" : "#5eead4" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.nbVal < 0 ? "#dc2626" : "#0d9488" }} />
                      <span>Incl. new business: <strong>{formatMoney(hoveredPoint.nbVal)}</strong></span>
                    </div>
                    )}
                    {hoveredPoint.idx === 0 && bankPotSummary?.hasRoleSplit && (
                      <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#cbd5e1", borderTop: "1px solid rgba(255, 255, 255, 0.12)", paddingTop: "3px" }}>
                        Op: {formatMoney(bankPotSummary.operatingCash)} · Tax pot: {formatMoney(bankPotSummary.taxReserveCash)}
                      </div>
                    )}
                  </div>
                  );
                })()}
              </div>
            </div>
          </div>
        )}
      </div>
        </>
      )}

      {toolbarTip && (
        <div
          role="tooltip"
          style={{
            position: "fixed",
            left: `${toolbarTip.left}px`,
            top: `${toolbarTip.top}px`,
            transform: toolbarTip.showBelow ? "translate(-50%, 0)" : "translate(-50%, -100%)",
            maxWidth: "260px",
            background: "#0f172a",
            color: "#ffffff",
            padding: "7px 10px",
            borderRadius: "7px",
            fontSize: "var(--pma-text-xs, 11.5px)",
            lineHeight: 1.4,
            boxShadow: "0 6px 16px rgba(15, 23, 42, 0.25)",
            border: "1px solid rgba(255, 255, 255, 0.12)",
            zIndex: 10050,
            pointerEvents: "none",
            boxSizing: "border-box",
          }}
        >
          {toolbarTip.heading && (
            <div style={{ fontWeight: 700, color: "#f8fafc", marginBottom: toolbarTip.body ? "2px" : 0 }}>
              {toolbarTip.heading}
            </div>
          )}
          {toolbarTip.body && <div style={{ color: "#cbd5e1" }}>{toolbarTip.body}</div>}
        </div>
      )}

      {/* Mobile Options & Manage Bottom Drawers */}
      <PortalMobileDrawer
        isOpen={mobileOptionsOpen}
          onClose={() => setMobileOptionsOpen(false)}
          title="Forecast view options"
          footer={
            <button
              type="button"
              onClick={() => setMobileOptionsOpen(false)}
              style={{
                marginLeft: "auto",
                background: "#0047AB",
                border: "none",
                color: "#ffffff",
                borderRadius: "7px",
                padding: "7px 18px",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 700,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              Done
            </button>
          }
        >
          {subTab === "monthly" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Time period</span>
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {availableHorizons.map((h) => {
                  const active = horizonKey === h.key;
                  return (
                    <button
                      key={h.key}
                      type="button"
                      onClick={() => setHorizonKey(h.key)}
                      style={{
                        padding: "7px 12px",
                        borderRadius: "8px",
                        border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                        background: active ? "#0047AB" : "#f8fafc",
                        color: active ? "#ffffff" : "#334155",
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: 600,
                        cursor: "pointer",
                        fontFamily: "inherit",
                      }}
                    >
                      {h.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Payment terms</span>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
              <button
                type="button"
                onClick={() => applyDaysToPayMode(false)}
                style={{
                  padding: "9px 12px",
                  borderRadius: "8px",
                  border: !habitOverlayActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: !habitOverlayActive ? "#eff6ff" : "#f8fafc",
                  color: !habitOverlayActive ? "#0047AB" : "#334155",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                {paymentStatsState?.expectedPaymentDateMode === "terms" ? "Invoice terms" : "Client history"}
              </button>
              <button
                type="button"
                disabled={paymentStatsState.loading || habitSummary.matchedCount === 0}
                onClick={() => applyDaysToPayMode(true)}
                style={{
                  padding: "9px 12px",
                  borderRadius: "8px",
                  border: habitOverlayActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: habitOverlayActive ? "#eff6ff" : "#f8fafc",
                  color: paymentStatsState.loading || habitSummary.matchedCount === 0 ? "#94a3b8" : habitOverlayActive ? "#0047AB" : "#334155",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: paymentStatsState.loading || habitSummary.matchedCount === 0 ? "not-allowed" : "pointer",
                  fontFamily: "inherit",
                }}
              >
                {paymentStatsState?.expectedPaymentDateMode === "terms" ? "Client history" : "Invoice terms"}
              </button>
            </div>
          </div>

          {!showManagerActionsRow && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
              <button
                type="button"
                onClick={() => {
                  setSandboxOpen((prev) => !prev);
                  setMobileOptionsOpen(false);
                }}
                style={{
                  padding: "10px 14px",
                  borderRadius: "8px",
                  border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: sandboxOpen ? "#eff6ff" : "#ffffff",
                  color: sandboxOpen ? "#0047AB" : "#0f172a",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  textAlign: "left",
                  fontFamily: "inherit",
                }}
              >
                {sandboxOpen ? "Close what-if planner" : "Open what-if planner"}
              </button>
            </div>
          )}
        </PortalMobileDrawer>

      {showManagerActionsRow && (
        <PortalMobileDrawer
          isOpen={mobileManageOpen}
          onClose={() => setMobileManageOpen(false)}
          title="Manage cashflow"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openAddAdjustment();
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 700,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              Add adjustment
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openDrawer();
              }}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <span>Adjustments</span>
              {activeAdjCount > 0 && (
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, background: "#eff6ff", color: "#0047AB", borderRadius: "999px", padding: "1px 7px" }}>
                  {activeAdjCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openBankBreakdown();
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              Bank balances
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openReserveSettings();
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              Reserve target
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                setSandboxOpen((prev) => !prev);
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                background: sandboxOpen ? "#eff6ff" : "#ffffff",
                color: sandboxOpen ? "#0047AB" : "#0f172a",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              {sandboxOpen ? "Close what-if planner" : "What-if planner"}
            </button>
          </div>
        </PortalMobileDrawer>
      )}

      <style jsx>{`
        .cf-mobile-btns {
          display: none;
        }
        .cashflow-main-table {
          --cf-first-col-w: 204px;
          --cf-month-col-w: 88px;
        }
        .cashflow-workspace-grid {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr);
          column-gap: 28px;
          row-gap: 24px;
          align-items: start;
          width: 100%;
          box-sizing: border-box;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked {
          display: flex;
          flex-direction: column;
          gap: 24px;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked .cashflow-col-left {
          width: 100%;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked .cashflow-col-right {
          width: 100%;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked .cashflow-chart-card {
          height: 390px;
          min-height: 360px;
          max-height: none;
        }
        .cashflow-col-left {
          display: flex;
          flex-direction: column;
          width: fit-content;
          max-width: 100%;
          min-width: 0;
        }
        .cashflow-col-right {
          display: flex;
          flex-direction: column;
          width: 100%;
          min-width: 0;
          align-self: start;
        }
        .cashflow-chart-card {
          height: 300px;
          min-height: 300px;
          max-height: 300px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }

        .cashflow-scroll-hint {
          display: none;
        }
        @media (max-width: 1150px) {
          .cashflow-main-table {
          --cf-first-col-w: 204px;
          --cf-month-col-w: 88px;
        }
        .cashflow-workspace-grid {
            display: flex;
            flex-direction: column;
            gap: 18px;
          }
          .cashflow-col-left {
            width: 100%;
          }
          .cashflow-col-right {
            height: auto !important;
          }
          .cashflow-chart-card {
            height: 360px !important;
            min-height: 320px !important;
            max-height: none !important;
          }
        }
        @media (max-width: 768px) {
          .is-portal-cashflow .cf-desktop-inline-only {
            display: none !important;
          }
          .is-portal-cashflow .cf-mobile-btns {
            display: inline-flex !important;
            align-items: center;
            gap: 6px;
          }
          .cashflow-scroll-hint {
            display: block;
            font-size: 11.5px;
            color: #64748b;
            font-weight: 500;
            margin-bottom: -10px;
          }
          .cashflow-table-card {
            position: relative;
          }
          .cashflow-table-card::after {
            content: "";
            position: absolute;
            top: 0;
            right: 0;
            bottom: 0;
            width: 18px;
            pointer-events: none;
            background: linear-gradient(to left, rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0));
          }
          .cashflow-chart-card {
            height: 300px !important;
            min-height: 260px !important;
            padding: 12px 14px !important;
          }
        }
        @media (max-width: 640px) {
          .cashflow-scroll-hint {
            height: 0 !important;
            overflow: hidden !important;
            opacity: 0 !important;
            margin: 0 !important;
          }
          .cashflow-action-bar h2 {
            font-size: 1.25rem !important;
          }
          .cashflow-kpi-strip {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .cashflow-main-table {
            --cf-first-col-w: 132px;
            --cf-month-col-w: 78px;
          }
          .cashflow-col-first,
          :global(.cashflow-col-first) {
            width: 132px !important;
            min-width: 132px !important;
            max-width: 132px !important;
            font-size: 11.5px !important;
            white-space: normal !important;
            line-height: 1.25 !important;
            padding: 11px 8px !important;
          }
        }
      `}</style>
    </div>
  );
}
