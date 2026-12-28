// Split surface component from components/VATView.jsx — verbatim extraction (no logic changes).
import React from "react";
import ActualTaxBillModal from "../ActualTaxBillModal";
import DeepDivePopover from "../portal/DeepDivePopover";
import EditClientSelector from "../EditClientSelector";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import InitialTaxPaymentsModal from "../setup/InitialTaxPaymentsModal";
import PerformanceKpiCard from "../portal/PerformanceKpiCard";
import PmaPortalVisibilityPill from "../PmaPortalVisibilityPill";
import { PmaVatSkeleton } from "../Skeleton";
import { createPortal } from "react-dom";
import { formatUkFullDate } from "../../utils/taxesKpiHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export default function VATViewSurfaceSection({
  activePopover,
  allOutgoingsClients,
  canManageTaxes,
  cancelTaxPopoverClose,
  currencySymbol,
  currentFy,
  deletingTransferId,
  effectiveClient,
  error,
  fetchVatData,
  formatMoney,
  formulaOverridePrompt,
  fyConfigs,
  fyDateRangeLabel,
  getClientId,
  handleBackToClients,
  handleDeleteTaxTransfer,
  handleOpenTransferForm,
  handleRecordTaxTransfer,
  handleTaxBillSaved,
  invalidateAllTaxesCaches,
  isPortal,
  isSysAdmin,
  kpiCards,
  loading,
  managedClient,
  maxFyIdx,
  onSelectClient,
  openTaxBreakdownPopover,
  renderCorpTaxSection,
  renderHmrcPaymentScheduleCard,
  renderTaxBillsCard,
  renderUnifiedCorpTaxCard,
  renderVatTable,
  savingSection,
  savingTransfer,
  scheduleTaxPopoverClose,
  selectedFyIdx,
  setActivePopover,
  setCachedClientData,
  setError,
  setFormulaOverridePrompt,
  setLoading,
  setSaveFeedback,
  setSelectedClient,
  setSelectedFyIdx,
  setShowInitialTaxModal,
  setShowOtherVatScheme,
  setShowTransferForm,
  setTaxBillModalCtx,
  setTaxHoverPopover,
  setTransferAccountDraft,
  setTransferAmountDraft,
  setTransferDateDraft,
  setTransferRefDraft,
  setVatData,
  showInitialTaxModal,
  showKpis,
  showOtherVatScheme,
  showTransferForm,
  taxBillModalCtx,
  taxHoverPopover,
  taxPopoverRef,
  taxesCacheType,
  taxesRootRef,
  thousandsSeparator,
  toolbarActionsJsx,
  transferAccountDraft,
  transferAmountDraft,
  transferDateDraft,
  transferRefDraft,
  vatData,
  visibleVatSections,
}) {
  return (
    <div
      ref={taxesRootRef}
      className={isPortal ? "taxes-view-root is-portal-taxes" : "taxes-view-root is-portal-taxes pma-taxes-page-container"}
      style={
        isPortal
          ? { display: "flex", flexDirection: "column", gap: "1rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }
          : { maxWidth: "1400px", margin: "0 auto", padding: "20px 16px 110px", boxSizing: "border-box" }
      }
    >
      {/* ── HEADER BAR ── */}
      {isPortal ? (
        <div
          className="portal-page-header"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "0.25rem 0",
          }}
        >
          <div
            className="portal-title-row"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px 12px",
              width: "100%",
            }}
          >
            <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
              Taxes
            </h2>
            {toolbarActionsJsx}
          </div>
        </div>
      ) : (
        <div
          className="pma-host-header-card"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "16px",
            marginBottom: "16px",
            background: "#ffffff",
            padding: "16px 20px",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
            border: "1px solid #e2e8f0",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            {effectiveClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
              <button
                type="button"
                onClick={handleBackToClients}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  padding: "6px 12px",
                  fontSize: "var(--pma-text-lg, 16px)",
                  color: "#475569",
                  lineHeight: 1,
                  boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div>
              <h1 style={{ margin: 0, fontSize: "var(--pma-text-title, 20px)", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span>Taxes</span>
                {effectiveClient && vatData && (
                  <PmaPortalVisibilityPill
                    clientId={getClientId(effectiveClient)}
                    clientName={effectiveClient.clientName || ""}
                    pageKey="taxes"
                    pageLabel="Taxes"
                    isVisibleInPortal={vatData?.showTaxesInPortal}
                    canManage={canManageTaxes}
                    onMadeVisible={() => {
                      setVatData((prev) => {
                        if (!prev) return prev;
                        const next = { ...prev, showTaxesInPortal: true };
                        const cid = getClientId(effectiveClient);
                        if (cid) {
                          invalidateAllTaxesCaches(cid);
                          setCachedClientData(cid, taxesCacheType, next);
                        }
                        return next;
                      });
                    }}
                  />
                )}
              </h1>
              {effectiveClient && (
                <div style={{ margin: "3px 0 0", fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#0047AB" }}>
                  {effectiveClient.clientName}
                </div>
              )}
            </div>
          </div>

          <div
            data-pma-header-actions="true"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              flexWrap: "wrap",
              marginLeft: "auto",
            }}
          >
            {toolbarActionsJsx}
          </div>
        </div>
      )}

      {/* ── CLIENT SELECTOR (WHEN NO CLIENT SELECTED IN PMA) ── */}
      {!isPortal && !effectiveClient && !managedClient && (
        <EditClientSelector
          clients={allOutgoingsClients}
          onSelectClient={(c) => {
            setVatData(null);
            setError(null);
            setLoading(true);
            setShowOtherVatScheme(false);
            setSaveFeedback({});
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view taxes:"
        />
      )}

      {/* ── ERROR BANNER ── */}
      {effectiveClient && error && (
        <div
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            padding: "10px 14px",
            borderRadius: "6px",
            fontSize: "var(--pma-text-base, 13px)",
            marginBottom: "16px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{sanitizeSpreadsheetTerms(error)}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "var(--pma-text-md, 14px)" }}
            aria-label="Dismiss error"
          >
            ✕
          </button>
        </div>
      )}

      {/* ── SKELETON LOADING STATE ── */}
      {(effectiveClient || managedClient) && loading && !vatData && !error && (
        <PmaVatSkeleton />
      )}

      {/* ── MAIN TAXES CONTENT ── */}
      {effectiveClient && vatData && currentFy && (
        <>
          {/* ── 4 PULSE KPI CARDS ── */}
          {showKpis && kpiCards.length > 0 && (
            <div className="taxes-kpi-section" style={{ marginBottom: isPortal ? "2px" : "16px" }}>
              <div
                className="portal-kpi-grid"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                  gap: "12px",
                  width: "100%",
                }}
              >
                {kpiCards.map((card) => (
                  <PerformanceKpiCard key={card.key} card={card} />
                ))}
              </div>
            </div>
          )}

          {/* ── FINANCIAL YEAR & SETTINGS SUBBAR ── */}
          {fyConfigs.length > 0 && (
            <div
              className="portal-subbar-row"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "10px 14px",
                marginBottom: isPortal ? "2px" : "16px",
                width: "100%",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px 12px" }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                  <button
                    type="button"
                    onClick={() => setSelectedFyIdx((prev) => Math.max(0, prev - 1))}
                    disabled={selectedFyIdx <= 0}
                    aria-label="Previous financial year"
                    title="Previous financial year"
                    style={{
                      width: "26px",
                      height: "26px",
                      border: "none",
                      borderRadius: "4px",
                      background: "transparent",
                      color: selectedFyIdx > 0 ? "#0047AB" : "#94a3b8",
                      cursor: selectedFyIdx > 0 ? "pointer" : "default",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="15 18 9 12 15 6" />
                    </svg>
                  </button>
                  <select
                    value={selectedFyIdx}
                    onChange={(e) => setSelectedFyIdx(parseInt(e.target.value, 10))}
                    aria-label="Select financial year"
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "none",
                      background: "transparent",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 700,
                      color: "#0047AB",
                      cursor: "pointer",
                      outline: "none",
                    }}
                  >
                    {fyConfigs.map((fy, idx) => (
                      <option key={fy.id} value={idx}>
                        {fy.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setSelectedFyIdx((prev) => Math.min(maxFyIdx, prev + 1))}
                    disabled={selectedFyIdx >= maxFyIdx}
                    aria-label="Next financial year"
                    title="Next financial year"
                    style={{
                      width: "26px",
                      height: "26px",
                      border: "none",
                      borderRadius: "4px",
                      background: "transparent",
                      color: selectedFyIdx < maxFyIdx ? "#0047AB" : "#94a3b8",
                      cursor: selectedFyIdx < maxFyIdx ? "pointer" : "default",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="9 18 15 12 9 6" />
                    </svg>
                  </button>
                </div>
                {fyDateRangeLabel && (
                  <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#64748b" }}>
                    {fyDateRangeLabel}
                  </span>
                )}
              </div>

              <div className="taxes-regime-pills-desktop" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                {vatData.vatScheme && (
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 700,
                      padding: "3px 10px",
                      borderRadius: "999px",
                      background: vatData.vatScheme === "Cash" ? "#f0fdf4" : "#eff6ff",
                      color: vatData.vatScheme === "Cash" ? "#166534" : "#0047AB",
                      border: `1px solid ${vatData.vatScheme === "Cash" ? "#bbf7d0" : "#bfdbfe"}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {vatData.vatScheme} VAT
                  </span>
                )}
                {vatData.vatQuarters && (
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 600,
                      padding: "3px 10px",
                      borderRadius: "999px",
                      background: "#f8fafc",
                      color: "#334155",
                      border: "1px solid #e2e8f0",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Quarters: {vatData.vatQuarters}
                  </span>
                )}
                {vatData.isTransfersMode && (
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 700,
                      padding: "3px 10px",
                      borderRadius: "999px",
                      background: "#fef3c7",
                      color: "#92400e",
                      border: "1px solid #fde68a",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Transfers mode
                  </span>
                )}
              </div>
              {isPortal && (
                <div className="taxes-regime-subtitle-mobile">
                  {[
                    vatData.vatScheme ? `${vatData.vatScheme} VAT` : "",
                    vatData.isTransfersMode ? "Transfers mode" : "",
                    vatData.vatQuarters ? `Quarters: ${vatData.vatQuarters}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              )}
            </div>
          )}

          {/* ── 1. VAT SECTION ── */}
          <div style={{ marginBottom: "28px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "10px", flexWrap: "wrap" }}>
              <h2 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                VAT
              </h2>

              {canManageTaxes && vatData.otherScheme && Array.isArray(vatData.otherSections) && vatData.otherSections.length > 0 && (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "7px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    color: "#334155",
                    cursor: "pointer",
                    userSelect: "none",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={showOtherVatScheme}
                    onChange={(e) => setShowOtherVatScheme(e.target.checked)}
                    style={{ width: "15px", height: "15px", accentColor: "#0047AB", cursor: "pointer" }}
                  />
                  <span>Show {vatData.otherScheme.toLowerCase()} scheme VAT calculations</span>
                </label>
              )}
            </div>

            <div className="portal-table-scroll-hint">
              Scroll sideways to view all months →
            </div>

            {/* Active scheme VAT tables */}
            {visibleVatSections.map((section) => renderVatTable(section, "primary"))}

            {/* Actual VAT bills & payment schedule */}
            {canManageTaxes && renderTaxBillsCard("vat")}

            {/* Other scheme VAT tables when checkbox checked (Admin & Client Manager only) */}
            {canManageTaxes && showOtherVatScheme && Array.isArray(vatData.otherSections) && vatData.otherSections.length > 0 && (
              <div style={{ marginTop: "24px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px" }}>
                  <h3 style={{ margin: 0, fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#334155" }}>
                    VAT calculations — {vatData.otherScheme} scheme
                  </h3>
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11px)",
                      background: vatData.otherScheme === "Cash" ? "#f0fdf4" : "#eff6ff",
                      color: vatData.otherScheme === "Cash" ? "#166534" : "#1d4ed8",
                      padding: "2px 8px",
                      borderRadius: "12px",
                      fontWeight: 700,
                      border: `1px solid ${vatData.otherScheme === "Cash" ? "#bbf7d0" : "#bfdbfe"}`,
                    }}
                  >
                    {vatData.otherScheme}
                  </span>
                </div>
                {vatData.otherSections.map((section) => renderVatTable(section, "other"))}
              </div>
            )}
          </div>

          {/* ── 2. CORPORATION TAX SECTION ── */}
          {vatData.corpTax && (
            <div style={{ marginTop: "4px", paddingTop: "22px", borderTop: "1px solid #e2e8f0" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "10px", flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                  Corporation tax
                </h2>
              </div>

              <div className="portal-table-scroll-hint">
                Scroll sideways to view all months →
              </div>

              {renderUnifiedCorpTaxCard()}

              {vatData.isTransfersMode &&
                Array.isArray(vatData.corpTax.sections) &&
                vatData.corpTax.sections
                  .filter((sec) => sec.key === "cashflow")
                  .map((section) => renderCorpTaxSection(section, "Monthly transfer set-aside (cashflow)"))}

              {/* Actual corporation tax bills & payment schedule */}
              {canManageTaxes && renderTaxBillsCard("corp_tax")}
            </div>
          )}

          {/* ── 3. TAX SAVINGS ACCOUNT SUMMARY & ANALYSIS (TRANSFERS MODE) OR STANDALONE HMRC SCHEDULE (STANDARD MODE) ── */}
          {(() => {
            const shouldShow = Boolean(vatData?.isTransfersMode);
            if (!shouldShow) return renderHmrcPaymentScheduleCard({ embedded: false });

            const pot = vatData?.taxPotSummary;
            const adequacy = pot?.adequacy || null;
            const accounts = Array.isArray(pot?.accounts) ? pot.accounts : [];
            const hasSavedBal = Boolean(pot?.hasSavedTaxReserveBalance);
            const accruedItems = Array.isArray(adequacy?.accruedItems) ? adequacy.accruedItems : [];
            const transfersInfo = pot?.currentMonthTransfers || null;
            const transferItems = Array.isArray(transfersInfo?.items) ? transfersInfo.items : [];
            const postAsOfTransfersTotal = Number(adequacy?.postAsOfTransfersTotal ?? transfersInfo?.total ?? 0);
            const pendingTransferTotal = Number(adequacy?.pendingTransferTotal ?? transfersInfo?.pendingTotal ?? 0);
            const actualTransfersTotal = Math.max(0, postAsOfTransfersTotal - pendingTransferTotal);
            const paidAfterAsOfOutflow = Number(adequacy?.paidAfterAsOfOutflow || 0);
            const closingReserveCash = Number(adequacy?.closingTaxReserveCash ?? adequacy?.taxReserveCash ?? 0);
            const taxReserveCash = Number(adequacy?.taxReserveCash || 0);
            const accruedTotal = Number(adequacy?.accruedUnpaidTotal || 0);
            const accruedVat = Number(adequacy?.accruedUnpaidVat || 0);
            const accruedCt = Number(adequacy?.accruedUnpaidCorpTax || 0);
            const diff = Number(adequacy?.surplusOrShortfall || 0);
            const coverPct = Number.isFinite(Number(adequacy?.coverRatioPct)) ? Number(adequacy.coverRatioPct) : 0;
            const hasEffectiveReserve = hasSavedBal || postAsOfTransfersTotal > 0.005;
            const status = !hasEffectiveReserve ? "awaiting" : (adequacy?.status || "clear");
            const nextTransfer = pot?.nextMonthForecastTransfer || vatData?.kpiSummary?.nextMonthForecastTransfer || null;

            const sourceBadgeLabel_ = (item) => {
              if (item?.source === "pending" || item?.isPendingTransfer) return "Transfer to be made";
              if (item?.source === "manual") return "Recorded";
              if (item?.source === "xero_bank_feed") return "Xero bank feed";
              if (item?.source === "quickbooks") return "QuickBooks";
              return "Xero";
            };
            const sourceBadgeStyle_ = (item) => {
              if (item?.source === "pending" || item?.isPendingTransfer) {
                return { bg: "#ffedd5", color: "#c2410c", border: "1px solid #fdba74" };
              }
              if (item?.source === "manual") return { bg: "#dbeafe", color: "#1d4ed8", border: "none" };
              if (item?.source === "xero_bank_feed") return { bg: "#fef3c7", color: "#92400e", border: "none" };
              return { bg: "#dcfce7", color: "#166534", border: "none" };
            };

            const statusBorder =
              status === "awaiting"
                ? "#e2e8f0"
                : status === "clear" || coverPct > 90
                  ? "#bbf7d0"
                  : coverPct > 75
                    ? "#fdba74"
                    : "#fecaca";
            const statusBg =
              status === "awaiting"
                ? "#f8fafc"
                : status === "clear" || coverPct > 90
                  ? "#f0fdf4"
                  : coverPct > 75
                    ? "#fff7ed"
                    : "#fef2f2";
            const statusText =
              status === "awaiting"
                ? "#475569"
                : status === "clear" || coverPct > 90
                  ? "#166534"
                  : coverPct > 75
                    ? "#c2410c"
                    : "#b91c1c";

            const setAsidePopoverCfg = {
              key: "kpi_set_aside",
              title: "Set aside in tax accounts",
              subtitle: pot?.asOfLabel ? `Balance bridge since ${pot.asOfLabel}` : "Effective tax reserve balance",
              lines: [
                ...(accounts.length > 0
                  ? accounts.map((acc) => ({
                      label: `${acc.name}${pot?.asOfLabel ? ` (${pot.asOfLabel} close)` : ""}`,
                      amount: acc.hasSavedBalance && acc.balance !== null ? Number(acc.balance) : 0,
                      isInfo: !acc.hasSavedBalance,
                      displayText: acc.hasSavedBalance && acc.balance !== null ? undefined : "Not recorded",
                    }))
                  : [{ label: pot?.asOfLabel ? `${pot.asOfLabel} closing balance` : "Closing balance", amount: closingReserveCash }]),
                ...transferItems.map((it) => {
                  const isPending = Boolean(it.isPendingTransfer || it.source === "pending");
                  return {
                    label: isPending
                      ? `Pending transfer (${it.reference || "to be made"})`
                      : `${it.transferDate ? formatUkFullDate(it.transferDate) : it.transferYm} (${sourceBadgeLabel_(it)})`,
                    amount: Number(it.amount) || 0,
                    signedPrefix: "+",
                  };
                }),
                ...(paidAfterAsOfOutflow > 0.005
                  ? [{
                      label: pot?.asOfLabel ? `Tax bills paid since ${pot.asOfLabel}` : "Tax bills paid since close",
                      amount: -paidAfterAsOfOutflow,
                    }]
                  : []),
              ],
              totalLabel: "Effective tax pot",
              totalAmount: hasEffectiveReserve ? taxReserveCash : null,
            };

            const accruedKpiPopoverCfg = {
              key: "kpi_accrued_total",
              title: "Accrued unpaid tax liability",
              subtitle: pot?.asOfLabel ? `Unpaid VAT & corporation tax as of ${pot.asOfLabel}` : "Unpaid VAT & corporation tax",
              lines: accruedItems.length > 0
                ? accruedItems.map((it) => ({
                    label: `${it.taxType === "vat" ? "VAT" : "Corp tax"} · ${it.periodLabel}`,
                    amount: Number(it.accruedAmount) || 0,
                  }))
                : [{ label: "No unpaid tax accrued", amount: 0 }],
              totalLabel: "Total accrued unpaid tax",
              totalAmount: accruedTotal,
            };

            const fundingPopoverCfg = {
              key: "kpi_funding_status",
              title: "Funding status",
              subtitle: "Effective tax pot vs. accrued unpaid tax",
              lines: [
                { label: "Effective tax pot", amount: hasEffectiveReserve ? taxReserveCash : 0 },
                { label: "Accrued unpaid tax liability", amount: -accruedTotal },
                {
                  label: diff < -0.005 ? "Shortfall" : diff > 0.005 ? "Excess" : "Difference",
                  amount: diff,
                  signedPrefix: diff > 0.005 ? "+" : "",
                },
              ],
              note: "Green when > 90% funded, orange when > 75% funded, red when 75% or below.",
              totalLabel: "Coverage",
              totalDisplayText:
                status === "awaiting"
                  ? "Awaiting balance"
                  : status === "clear"
                    ? "100% funded"
                    : `${coverPct}% funded`,
            };

            const nextTransferPopoverCfg = nextTransfer?.hasData
              ? {
                  key: "kpi_next_transfer",
                  title: "Next month's forecast transfer",
                  subtitle: nextTransfer.sourceMonthLabel
                    ? `${nextTransfer.targetMonthLabel || "Next month"} transfer (for ${nextTransfer.sourceMonthLabel})`
                    : `${nextTransfer.targetMonthLabel || "Next month"} forecast`,
                  lines: [
                    { label: "VAT", amount: Number(nextTransfer.vatAmount) || 0 },
                    { label: "Corporation tax", amount: Number(nextTransfer.corpTaxAmount) || 0 },
                    ...(Math.abs(Number(nextTransfer.rebalanceAmount) || 0) >= 0.005
                      ? [{
                          label: "Scheduled rebalance adjustment",
                          amount: Number(nextTransfer.rebalanceAmount) || 0,
                          signedPrefix: Number(nextTransfer.rebalanceAmount) > 0 ? "+" : "",
                        }]
                      : []),
                  ],
                  note: "Forward-looking estimate only. Not included in Effective tax pot or Funding status.",
                  totalLabel: "Total forecast transfer",
                  totalAmount: Number(nextTransfer.totalAmount) || 0,
                }
              : null;

            const makeAccruedRowPopoverCfg = (it) => {
              const rawLines = Array.isArray(it.breakdownLines) && it.breakdownLines.length > 0
                ? it.breakdownLines
                : [{ label: it.basisLabel || it.periodLabel, amount: Number(it.accruedAmount) || 0 }];
              let note = it.breakdownNote || "";
              const hasRawNeg = Number.isFinite(Number(it.rawAccruedTotal)) && Number(it.rawAccruedTotal) < -0.005;
              const isNetNegNote = note.toLowerCase().includes("net negative");
              if (hasRawNeg || isNetNegNote) {
                const netNegVal = hasRawNeg
                  ? Number(it.rawAccruedTotal)
                  : rawLines.reduce((sum, l) => sum + (l?.isInfo ? 0 : (Number(l?.amount) || 0)), 0);
                if (netNegVal < -0.005) {
                  note = `Cumulative monthly accruals are net negative (${formatMoney(netNegVal)}), so zero is required in the tax savings account.`;
                }
              }
              return {
                key: `accrued_${it.taxType}_${it.periodKey}`,
                title: `${it.taxType === "vat" ? "VAT" : "Corporation tax"} · ${it.periodLabel}`,
                subtitle: `${it.dueLabel ? `Due ${it.dueLabel} · ` : ""}${it.basisLabel || "Breakdown"}`,
                lines: rawLines,
                note,
                totalLabel: "Amount needed",
                totalAmount: Number(it.accruedAmount) || 0,
              };
            };

            const totalAccruedPopoverCfg = {
              key: "accrued_table_total",
              title: "Total accrued unpaid tax",
              subtitle: pot?.asOfLabel ? `Combined unpaid total as of ${pot.asOfLabel}` : "Combined unpaid tax",
              lines: [
                { label: "VAT accrued unpaid", amount: accruedVat },
                { label: "Corporation tax accrued unpaid", amount: accruedCt },
              ],
              totalLabel: "Total accrued unpaid tax",
              totalAmount: accruedTotal,
            };

            const bindPopover = (cfg) =>
              cfg
                ? {
                    "data-tax-popover-trigger": "true",
                    tabIndex: 0,
                    onMouseEnter: (e) => openTaxBreakdownPopover(e.currentTarget, cfg, { pin: false }),
                    onMouseLeave: scheduleTaxPopoverClose,
                    onClick: (e) => {
                      e.stopPropagation();
                      openTaxBreakdownPopover(e.currentTarget, cfg, { pin: true });
                    },
                    onKeyDown: (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openTaxBreakdownPopover(e.currentTarget, cfg, { pin: true });
                      }
                    },
                  }
                : {};

            return (
              <div style={{ marginTop: "24px", paddingTop: "22px", borderTop: "1px solid #e2e8f0" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "14px", flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <h2 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                      Tax transfers overview
                    </h2>
                  </div>
                </div>

                {/* Summary KPI strip */}
                <div className="taxes-pot-summary-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px", marginBottom: "14px" }}>
                  <div
                    {...bindPopover(setAsidePopoverCfg)}
                    style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "12px 14px", cursor: "help" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", marginBottom: "4px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569" }}>
                        Set aside in tax accounts
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#94a3b8", lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: hasEffectiveReserve ? "#0f172a" : "#94a3b8", fontVariantNumeric: "tabular-nums" }}>
                      {hasEffectiveReserve ? formatMoney(taxReserveCash) : "Not yet recorded"}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "3px" }}>
                      {postAsOfTransfersTotal > 0.005 || paidAfterAsOfOutflow > 0.005
                        ? [
                          pot?.asOfLabel ? `${pot.asOfLabel} closing ${formatMoney(closingReserveCash)}` : `Closing ${formatMoney(closingReserveCash)}`,
                          actualTransfersTotal > 0.005 ? `+${formatMoney(actualTransfersTotal)} transferred` : null,
                          pendingTransferTotal > 0.005 ? `+${formatMoney(pendingTransferTotal)} pending` : null,
                          paidAfterAsOfOutflow > 0.005 ? `-${formatMoney(paidAfterAsOfOutflow)} paid` : null,
                        ].filter(Boolean).join(" · ")
                        : accounts.length > 0
                          ? `${accounts.length} tax reserve ${accounts.length === 1 ? "account" : "accounts"} tracked`
                          : "No tax reserve accounts configured"}
                    </div>
                  </div>

                  <div
                    {...bindPopover(accruedKpiPopoverCfg)}
                    style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "12px 14px", cursor: "help" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", marginBottom: "4px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569" }}>
                        Accrued unpaid tax liability
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#94a3b8", lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                      {adequacy ? formatMoney(accruedTotal) : "—"}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "3px" }}>
                      VAT {formatMoney(accruedVat)} · Corporation tax {formatMoney(accruedCt)}
                    </div>
                  </div>

                  <div
                    {...bindPopover(fundingPopoverCfg)}
                    style={{ background: statusBg, border: `1px solid ${statusBorder}`, borderRadius: "10px", padding: "12px 14px", cursor: "help" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", marginBottom: "4px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: statusText }}>
                        Funding status
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: statusText, opacity: 0.7, lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: statusText, fontVariantNumeric: "tabular-nums" }}>
                      {status === "awaiting"
                        ? "Awaiting closing balance"
                        : status === "clear"
                          ? "100% funded"
                          : `${coverPct}% funded`}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: status === "awaiting" ? "#64748b" : statusText, marginTop: "3px", fontVariantNumeric: "tabular-nums" }}>
                      {status === "awaiting"
                        ? (canManageTaxes
                          ? "Save a month-end balance in EoM Cash balances or Cash → Bank balances"
                          : "Awaiting recorded month-end balance")
                        : status === "clear"
                          ? "No unpaid VAT or corporation tax accrued"
                          : diff < -0.005
                            ? `${formatMoney(Math.abs(diff))} shortfall`
                            : diff > 0.005
                              ? `+${formatMoney(diff)} excess`
                              : "Exact match to accrued liability"}
                    </div>
                  </div>

                  <div
                    {...bindPopover(nextTransferPopoverCfg)}
                    style={{
                      background: "#f8fbff",
                      border: "1px solid #bfdbfe",
                      borderRadius: "10px",
                      padding: "12px 14px",
                      cursor: nextTransferPopoverCfg ? "help" : "default",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap", marginBottom: "4px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#1e3a8a" }}>
                        Next month&apos;s forecast transfer
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                        {nextTransfer?.targetMonthLabel && (
                          <span
                            style={{
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 700,
                              padding: "1px 7px",
                              borderRadius: "999px",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              border: "1px solid #bfdbfe",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {nextTransfer.targetMonthLabel}
                          </span>
                        )}
                        <span
                          style={{
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: 600,
                            padding: "1px 7px",
                            borderRadius: "999px",
                            background: "#ffffff",
                            color: "#475569",
                            border: "1px solid #cbd5e1",
                            whiteSpace: "nowrap",
                          }}
                        >
                          Forecast
                        </span>
                        {nextTransferPopoverCfg && (
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                        )}
                      </span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                      {nextTransfer?.hasData ? formatMoney(nextTransfer.totalAmount) : "—"}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "3px", fontVariantNumeric: "tabular-nums" }}>
                      {nextTransfer?.hasData
                        ? `VAT ${formatMoney(nextTransfer.vatAmount)} · Corp tax ${formatMoney(nextTransfer.corpTaxAmount)}${
                          Math.abs(Number(nextTransfer.rebalanceAmount) || 0) >= 0.005
                            ? ` · Rebal. ${Number(nextTransfer.rebalanceAmount) > 0 ? "+" : ""}${formatMoney(nextTransfer.rebalanceAmount)}`
                            : ""
                        }${nextTransfer.sourceMonthLabel ? ` (for ${nextTransfer.sourceMonthLabel})` : ""}`
                        : "No forecast transfer for next month"}
                    </div>
                  </div>
                </div>

                {/* Two-column detail breakdown */}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "14px" }}>
                  {/* Left: Tax reserve accounts + current-month transfers */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.06)" }}>
                    <div
                      style={{
                        padding: "9px 14px",
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                        Tax reserve accounts
                      </span>
                      {canManageTaxes && (
                        <button
                          type="button"
                          onClick={() => (showTransferForm ? setShowTransferForm(false) : handleOpenTransferForm())}
                          style={{
                            padding: "4px 10px",
                            borderRadius: "6px",
                            border: "1px solid #0047AB",
                            background: showTransferForm ? "#0047AB" : "#eff6ff",
                            color: showTransferForm ? "#ffffff" : "#0047AB",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 700,
                            cursor: "pointer",
                          }}
                        >
                          {showTransferForm ? "Close" : "+ Record transfer"}
                        </button>
                      )}
                    </div>

                    {isSysAdmin && transfersInfo && transfersInfo.schemaReady === false && (
                      <div style={{ padding: "8px 14px", background: "#fffbeb", borderBottom: "1px solid #fde68a", fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e" }}>
                        Migration 0066 (`pulse_tax_transfers`) is not yet applied. Run it in Supabase to enable manual transfer recording; accounting auto-detection remains active.
                      </div>
                    )}

                    {canManageTaxes && showTransferForm && (
                      <form
                        onSubmit={handleRecordTaxTransfer}
                        style={{
                          padding: "12px 14px",
                          background: "#f8fbff",
                          borderBottom: "1px solid #bfdbfe",
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                        }}
                      >
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#0047AB" }}>
                          Record mid-month transfer into tax savings
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(125px, 1fr))", gap: "8px" }}>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569" }}>
                            <span>Amount ({currencySymbol})</span>
                            <input
                              type="number"
                              min="0.01"
                              step="0.01"
                              required
                              value={transferAmountDraft}
                              onChange={(e) => setTransferAmountDraft(e.target.value)}
                              placeholder="18050.00"
                              style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#0f172a", background: "#ffffff" }}
                            />
                          </label>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569" }}>
                            <span>Transfer date</span>
                            <input
                              type="date"
                              required
                              value={transferDateDraft}
                              onChange={(e) => setTransferDateDraft(e.target.value)}
                              style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#0f172a", background: "#ffffff" }}
                            />
                          </label>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569" }}>
                            <span>Account</span>
                            {accounts.length > 0 ? (
                              <select
                                value={transferAccountDraft}
                                onChange={(e) => setTransferAccountDraft(e.target.value)}
                                style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#0f172a", background: "#ffffff" }}
                              >
                                {accounts.map((acc, idx) => (
                                  <option key={`opt_${acc.id || acc.name}_${idx}`} value={acc.name}>
                                    {acc.name}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type="text"
                                value={transferAccountDraft}
                                onChange={(e) => setTransferAccountDraft(e.target.value)}
                                placeholder="Tax reserve"
                                style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#0f172a", background: "#ffffff" }}
                              />
                            )}
                          </label>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569" }}>
                            <span>Reference (optional)</span>
                            <input
                              type="text"
                              value={transferRefDraft}
                              onChange={(e) => setTransferRefDraft(e.target.value)}
                              placeholder="Monthly tax transfer"
                              style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#0f172a", background: "#ffffff" }}
                            />
                          </label>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            onClick={() => setShowTransferForm(false)}
                            style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={savingTransfer}
                            style={{ padding: "5px 12px", borderRadius: "5px", border: "1px solid #0047AB", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, cursor: savingTransfer ? "not-allowed" : "pointer" }}
                          >
                            {savingTransfer ? "Saving..." : "Save transfer"}
                          </button>
                        </div>
                      </form>
                    )}

                    {accounts.length === 0 && transferItems.length === 0 ? (
                      <div style={{ padding: "16px 14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
                        {canManageTaxes
                          ? "No tax reserve accounts are configured yet. Add dedicated tax savings accounts in Client settings → Accounting → Bank accounts."
                          : "No tax reserve accounts are configured yet."}
                      </div>
                    ) : (
                      <>
                        <div className="portal-desktop-table">
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                                <th style={{ padding: "7px 14px", textAlign: "left", fontWeight: 700 }}>Account</th>
                                <th style={{ padding: "7px 14px", textAlign: "right", fontWeight: 700 }}>Balance</th>
                              </tr>
                            </thead>
                            <tbody>
                              {accounts.map((acc, idx) => (
                                <tr key={`${acc.id || acc.name}_${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "8px 14px", fontWeight: 600, color: "#0f172a" }}>
                                    {acc.name}
                                  </td>
                                  <td style={{ padding: "8px 14px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: acc.hasSavedBalance ? "#0f172a" : "#94a3b8", fontWeight: acc.hasSavedBalance ? 600 : 400 }}>
                                    {acc.hasSavedBalance && acc.balance !== null ? formatMoney(acc.balance) : "Not yet recorded"}
                                  </td>
                                </tr>
                              ))}
                              {(transferItems.length > 0 || paidAfterAsOfOutflow > 0.005) && (
                                <tr style={{ background: "#f8fafc", borderTop: "1px solid #e2e8f0" }}>
                                  <td style={{ padding: "7px 14px", fontWeight: 600, color: "#475569" }}>
                                    {pot?.asOfLabel ? `Closing subtotal (${pot.asOfLabel})` : "Closing subtotal"}
                                  </td>
                                  <td style={{ padding: "7px 14px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums", color: "#475569" }}>
                                    {hasSavedBal ? formatMoney(closingReserveCash) : "—"}
                                  </td>
                                </tr>
                              )}
                              {transferItems.length > 0 && (
                                <>
                                  <tr style={{ background: "#f0f7ff", borderTop: "1px solid #dbeafe" }}>
                                    <td colSpan={2} style={{ padding: "5px 14px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#0047AB" }}>
                                      {pot?.asOfLabel ? `Transfers since ${pot.asOfLabel}` : "Mid-month transfers"}
                                    </td>
                                  </tr>
                                  {transferItems.map((it) => {
                                    const badge = sourceBadgeStyle_(it);
                                    const isPending = Boolean(it.isPendingTransfer || it.source === "pending");
                                    const detailParts = isPending
                                      ? [
                                        it.reference,
                                        Number(it.vatAmount) > 0.005 ? `VAT ${formatMoney(it.vatAmount)}` : null,
                                        Number(it.corpTaxAmount) > 0.005 ? `Corp tax ${formatMoney(it.corpTaxAmount)}` : null,
                                      ].filter(Boolean)
                                      : [it.accountName, it.reference].filter(Boolean);
                                    return (
                                      <tr key={`tx_${it.source}_${it.id}`} style={{ borderBottom: "1px solid #f1f5f9", background: isPending ? "#fffaf5" : "#fbfdff" }}>
                                        <td style={{ padding: "7px 14px", color: "#0f172a" }}>
                                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                            {!isPending && (
                                              <span style={{ fontWeight: 600 }}>
                                                {it.transferDate ? formatUkFullDate(it.transferDate) : it.transferYm}
                                              </span>
                                            )}
                                            <span
                                              style={{
                                                fontSize: "var(--pma-text-2xs, 10px)",
                                                fontWeight: 700,
                                                padding: "1px 7px",
                                                borderRadius: "999px",
                                                background: badge.bg,
                                                color: badge.color,
                                                border: badge.border,
                                              }}
                                            >
                                              {sourceBadgeLabel_(it)}
                                            </span>
                                            {canManageTaxes && isPending && (
                                              <button
                                                type="button"
                                                onClick={() => handleOpenTransferForm(it.amount)}
                                                style={{
                                                  padding: "1px 5px",
                                                  border: "none",
                                                  background: "transparent",
                                                  color: "#0047AB",
                                                  fontSize: "var(--pma-text-2xs, 10.5px)",
                                                  fontWeight: 600,
                                                  cursor: "pointer",
                                                  textDecoration: "underline",
                                                }}
                                              >
                                                Mark transferred
                                              </button>
                                            )}
                                            {canManageTaxes && it.source === "manual" && it.id && (
                                              <button
                                                type="button"
                                                disabled={deletingTransferId === it.id}
                                                onClick={() => handleDeleteTaxTransfer(it.id)}
                                                style={{
                                                  padding: "1px 5px",
                                                  border: "none",
                                                  background: "transparent",
                                                  color: "#b91c1c",
                                                  fontSize: "var(--pma-text-2xs, 10.5px)",
                                                  fontWeight: 600,
                                                  cursor: deletingTransferId === it.id ? "not-allowed" : "pointer",
                                                  textDecoration: "underline",
                                                }}
                                              >
                                                {deletingTransferId === it.id ? "Removing..." : "Remove"}
                                              </button>
                                            )}
                                          </div>
                                          {detailParts.length > 0 && (
                                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "1px" }}>
                                              {detailParts.join(" · ")}
                                            </div>
                                          )}
                                        </td>
                                        <td style={{ padding: "7px 14px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: isPending ? "#c2410c" : "#15803d", whiteSpace: "nowrap" }}>
                                          +{formatMoney(it.amount)}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </>
                              )}
                              {paidAfterAsOfOutflow > 0.005 && (
                                <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "7px 14px", fontWeight: 600, color: "#475569" }}>
                                    {pot?.asOfLabel ? `Tax bills paid since ${pot.asOfLabel}` : "Tax bills paid since close"}
                                  </td>
                                  <td style={{ padding: "7px 14px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: "#b91c1c", whiteSpace: "nowrap" }}>
                                    -{formatMoney(paidAfterAsOfOutflow)}
                                  </td>
                                </tr>
                              )}
                              <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1" }}>
                                <td style={{ padding: "8px 14px", fontWeight: 700, color: "#0f172a" }}>
                                  {pendingTransferTotal > 0.005 ? "Effective tax pot (incl. pending transfer)" : "Effective tax pot"}
                                </td>
                                <td style={{ padding: "8px 14px", textAlign: "right", fontWeight: 800, fontVariantNumeric: "tabular-nums", color: hasEffectiveReserve ? "#0047AB" : "#94a3b8" }}>
                                  {hasEffectiveReserve ? formatMoney(taxReserveCash) : "—"}
                                </td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                        <div className="portal-mobile-card-list" style={{ padding: "10px 12px", flexDirection: "column", gap: "8px" }}>
                          {accounts.map((acc, idx) => (
                            <div
                              key={`m_acc_${acc.id || acc.name}_${idx}`}
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "10px",
                                padding: "8px 10px",
                                borderRadius: "8px",
                                border: "1px solid #e2e8f0",
                                background: "#ffffff",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                              }}
                            >
                              <span style={{ fontWeight: 600, color: "#0f172a" }}>{acc.name}</span>
                              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700, color: acc.hasSavedBalance ? "#0f172a" : "#94a3b8" }}>
                                {acc.hasSavedBalance && acc.balance !== null ? formatMoney(acc.balance) : "Not yet recorded"}
                              </span>
                            </div>
                          ))}
                          {transferItems.map((it) => {
                            const badge = sourceBadgeStyle_(it);
                            const isPending = Boolean(it.isPendingTransfer || it.source === "pending");
                            const detailParts = isPending
                              ? [
                                it.reference,
                                Number(it.vatAmount) > 0.005 ? `VAT ${formatMoney(it.vatAmount)}` : null,
                                Number(it.corpTaxAmount) > 0.005 ? `Corp tax ${formatMoney(it.corpTaxAmount)}` : null,
                              ].filter(Boolean)
                              : [it.accountName, it.reference].filter(Boolean);
                            return (
                              <div
                                key={`m_tx_${it.source}_${it.id}`}
                                style={{
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  gap: "10px",
                                  padding: "8px 10px",
                                  borderRadius: "8px",
                                  border: isPending ? "1px solid #fdba74" : "1px solid #dbeafe",
                                  background: isPending ? "#fffaf5" : "#f8fbff",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                }}
                              >
                                <div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                    {!isPending && (
                                      <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                        {it.transferDate ? formatUkFullDate(it.transferDate) : it.transferYm}
                                      </span>
                                    )}
                                    <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 7px", borderRadius: "999px", background: badge.bg, color: badge.color, border: badge.border }}>
                                      {sourceBadgeLabel_(it)}
                                    </span>
                                  </div>
                                  {detailParts.length > 0 && (
                                    <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "2px" }}>
                                      {detailParts.join(" · ")}
                                    </div>
                                  )}
                                  {canManageTaxes && isPending && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenTransferForm(it.amount)}
                                      style={{
                                        marginTop: "2px",
                                        padding: 0,
                                        border: "none",
                                        background: "transparent",
                                        color: "#0047AB",
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        textDecoration: "underline",
                                      }}
                                    >
                                      Mark transferred
                                    </button>
                                  )}
                                  {canManageTaxes && it.source === "manual" && it.id && (
                                    <button
                                      type="button"
                                      disabled={deletingTransferId === it.id}
                                      onClick={() => handleDeleteTaxTransfer(it.id)}
                                      style={{
                                        marginTop: "2px",
                                        padding: 0,
                                        border: "none",
                                        background: "transparent",
                                        color: "#b91c1c",
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 600,
                                        cursor: deletingTransferId === it.id ? "not-allowed" : "pointer",
                                        textDecoration: "underline",
                                      }}
                                    >
                                      {deletingTransferId === it.id ? "Removing..." : "Remove"}
                                    </button>
                                  )}
                                </div>
                                <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700, color: isPending ? "#c2410c" : "#15803d", whiteSpace: "nowrap" }}>
                                  +{formatMoney(it.amount)}
                                </span>
                              </div>
                            );
                          })}
                          {paidAfterAsOfOutflow > 0.005 && (
                            <div
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "10px",
                                padding: "8px 10px",
                                borderRadius: "8px",
                                border: "1px solid #fecaca",
                                background: "#fef2f2",
                                fontSize: "var(--pma-text-sm, 12px)",
                              }}
                            >
                              <span style={{ fontWeight: 600, color: "#475569" }}>
                                {pot?.asOfLabel ? `Tax bills paid since ${pot.asOfLabel}` : "Tax bills paid since close"}
                              </span>
                              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700, color: "#b91c1c" }}>
                                -{formatMoney(paidAfterAsOfOutflow)}
                              </span>
                            </div>
                          )}
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "10px",
                              padding: "8px 10px",
                              borderRadius: "8px",
                              background: "#f8fafc",
                              border: "1px solid #cbd5e1",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              fontWeight: 700,
                            }}
                          >
                            <span style={{ color: "#0f172a" }}>Effective tax pot</span>
                            <span style={{ fontVariantNumeric: "tabular-nums", color: hasEffectiveReserve ? "#0047AB" : "#94a3b8" }}>
                              {hasEffectiveReserve ? formatMoney(taxReserveCash) : "—"}
                            </span>
                          </div>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Right: Accrued unpaid tax breakdown */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.06)" }}>
                    <div
                      style={{
                        padding: "10px 14px",
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                        Accrued unpaid tax breakdown
                      </span>
                      {accruedItems.length > 0 && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                          Hover or click amounts for breakdown
                        </span>
                      )}
                    </div>
                    {accruedItems.length === 0 ? (
                      <div style={{ padding: "16px 14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
                        {`No unpaid VAT or Corporation tax accrued${pot?.asOfLabel ? ` as of ${pot.asOfLabel}` : ""}.`}
                      </div>
                    ) : (
                      <>
                        <div className="portal-desktop-table" style={{ overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Tax</th>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Period</th>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Due</th>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Basis</th>
                                <th style={{ padding: "7px 12px", textAlign: "right", fontWeight: 700 }}>Amount needed</th>
                              </tr>
                            </thead>
                            <tbody>
                              {accruedItems.map((it) => (
                                <tr key={`${it.taxType}_${it.periodKey}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "7px 10px", whiteSpace: "nowrap" }}>
                                    <span
                                      style={{
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 700,
                                        padding: "2px 6px",
                                        borderRadius: "4px",
                                        background: it.taxType === "vat" ? "#eff6ff" : "#fef3c7",
                                        color: it.taxType === "vat" ? "#1d4ed8" : "#92400e",
                                      }}
                                    >
                                      {it.taxType === "vat" ? "VAT" : "Corp tax"}
                                    </span>
                                  </td>
                                  <td style={{ padding: "7px 10px", fontWeight: 600, color: "#0f172a", whiteSpace: "nowrap" }}>
                                    {it.periodLabel}
                                  </td>
                                  <td style={{ padding: "7px 10px", color: "#334155", whiteSpace: "nowrap" }}>
                                    {it.dueLabel || "—"}
                                  </td>
                                  <td style={{ padding: "7px 10px", color: "#64748b" }}>
                                    {it.basisLabel}
                                  </td>
                                  <td style={{ padding: "7px 12px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums", color: "#0f172a", whiteSpace: "nowrap" }}>
                                    <span
                                      {...bindPopover(makeAccruedRowPopoverCfg(it))}
                                      style={{
                                        cursor: "help",
                                        borderBottom: "1px dotted #94a3b8",
                                        paddingBottom: "1px",
                                      }}
                                    >
                                      {formatMoney(it.accruedAmount)}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                              <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1" }}>
                                <td colSpan={4} style={{ padding: "8px 10px", fontWeight: 700, color: "#0f172a" }}>
                                  Total accrued unpaid tax
                                </td>
                                <td style={{ padding: "8px 12px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: "#0047AB", whiteSpace: "nowrap" }}>
                                  <span
                                    {...bindPopover(totalAccruedPopoverCfg)}
                                    style={{
                                      cursor: "help",
                                      borderBottom: "1px dotted #0047AB",
                                      paddingBottom: "1px",
                                    }}
                                  >
                                    {formatMoney(accruedTotal)}
                                  </span>
                                </td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                        <div className="portal-mobile-card-list" style={{ padding: "10px 12px", flexDirection: "column", gap: "8px" }}>
                          {accruedItems.map((it) => (
                            <div
                              key={`m_item_${it.taxType}_${it.periodKey}`}
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                gap: "4px",
                                padding: "9px 10px",
                                borderRadius: "8px",
                                border: "1px solid #e2e8f0",
                                background: "#ffffff",
                                fontSize: "var(--pma-text-sm, 12px)",
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 700,
                                      padding: "2px 6px",
                                      borderRadius: "4px",
                                      background: it.taxType === "vat" ? "#eff6ff" : "#fef3c7",
                                      color: it.taxType === "vat" ? "#1d4ed8" : "#92400e",
                                    }}
                                  >
                                    {it.taxType === "vat" ? "VAT" : "Corp tax"}
                                  </span>
                                  <span style={{ fontWeight: 600, color: "#0f172a" }}>{it.periodLabel}</span>
                                </div>
                                <span
                                  {...bindPopover(makeAccruedRowPopoverCfg(it))}
                                  style={{
                                    fontWeight: 700,
                                    color: "#0047AB",
                                    fontVariantNumeric: "tabular-nums",
                                    cursor: "help",
                                    borderBottom: "1px dotted #0047AB",
                                  }}
                                >
                                  {formatMoney(it.accruedAmount)}
                                </span>
                              </div>
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                                {it.dueLabel ? `Due ${it.dueLabel}` : "Due —"}{it.basisLabel ? ` · ${it.basisLabel}` : ""}
                              </div>
                            </div>
                          ))}
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "10px",
                              padding: "8px 10px",
                              borderRadius: "8px",
                              background: "#f8fafc",
                              border: "1px solid #cbd5e1",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              fontWeight: 700,
                            }}
                          >
                            <span style={{ color: "#0f172a" }}>Total accrued unpaid tax</span>
                            <span
                              {...bindPopover(totalAccruedPopoverCfg)}
                              style={{
                                color: "#0047AB",
                                fontVariantNumeric: "tabular-nums",
                                cursor: "help",
                                borderBottom: "1px dotted #0047AB",
                              }}
                            >
                              {formatMoney(accruedTotal)}
                            </span>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Embedded HMRC payment schedule (next 18 months) */}
                {renderHmrcPaymentScheduleCard({ embedded: true })}
              </div>
            );
          })()}
        </>
      )}

      <DeepDivePopover
        isOpen={Boolean(activePopover?.isOpen)}
        targetRect={activePopover?.targetRect}
        title={activePopover?.title}
        period={activePopover?.period}
        total={activePopover?.total}
        items={activePopover?.items || []}
        sections={activePopover?.sections || null}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        isLoading={Boolean(activePopover?.isLoading)}
        disableJobLinks
        onClose={() => setActivePopover(null)}
      />

      {taxHoverPopover && typeof document !== "undefined" && createPortal(
        (() => {
          const popWidth = Math.min(340, Math.max(240, window.innerWidth - 24));
          const r = taxHoverPopover.rect || { top: 0, bottom: 0, left: 0, width: 0 };
          const pad = 12;
          const spaceBelow = window.innerHeight - r.bottom - pad;
          const spaceAbove = r.top - pad;
          const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
          let left = r.left + r.width / 2 - popWidth / 2;
          if (left < pad) left = pad;
          if (left + popWidth > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - popWidth - pad);
          const posStyle = openAbove
            ? { bottom: `${Math.max(pad, window.innerHeight - r.top + 8)}px`, left: `${left}px` }
            : { top: `${Math.max(pad, r.bottom + 8)}px`, left: `${left}px` };

          return (
            <div
              ref={taxPopoverRef}
              role="tooltip"
              onMouseEnter={cancelTaxPopoverClose}
              onMouseLeave={scheduleTaxPopoverClose}
              style={{
                position: "fixed",
                ...posStyle,
                width: `${popWidth}px`,
                zIndex: 10050,
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "10px",
                boxShadow: "0 12px 30px rgba(15, 23, 42, 0.16)",
                overflow: "hidden",
                fontFamily: "var(--font-pulse-sans)",
              }}
            >
              <div
                style={{
                  padding: "9px 12px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <div>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0f172a" }}>
                    {taxHoverPopover.title}
                  </div>
                  {taxHoverPopover.subtitle && (
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "1px" }}>
                      {taxHoverPopover.subtitle}
                    </div>
                  )}
                </div>
                {taxHoverPopover.pinned && (
                  <button
                    type="button"
                    aria-label="Close breakdown"
                    onClick={() => setTaxHoverPopover(null)}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#64748b",
                      cursor: "pointer",
                      fontSize: "var(--pma-text-md, 14px)",
                      lineHeight: 1,
                      padding: "0 2px",
                    }}
                  >
                    ×
                  </button>
                )}
              </div>

              <div style={{ maxHeight: "220px", overflowY: "auto", padding: "6px 12px" }}>
                {(taxHoverPopover.lines || []).map((line, idx) => {
                  const hasAmt = line.displayText === undefined && Number.isFinite(Number(line.amount));
                  const amtNum = hasAmt ? Number(line.amount) : 0;
                  const formatted = hasAmt
                    ? `${line.signedPrefix || ""}${formatMoney(amtNum)}`
                    : line.displayText || "—";
                  return (
                    <div
                      key={`${line.label}_${idx}`}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "baseline",
                        gap: "12px",
                        padding: "4px 0",
                        borderBottom: idx < (taxHoverPopover.lines || []).length - 1 ? "1px solid #f1f5f9" : "none",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                      }}
                    >
                      <span style={{ color: line.isInfo ? "#64748b" : "#334155", fontStyle: line.isInfo ? "italic" : "normal" }}>
                        {line.label}
                      </span>
                      <span
                        style={{
                          fontVariantNumeric: "tabular-nums",
                          fontWeight: line.isInfo ? 500 : 600,
                          color: line.isInfo ? "#64748b" : amtNum < -0.005 ? "#b91c1c" : "#0f172a",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatted}
                      </span>
                    </div>
                  );
                })}
                {taxHoverPopover.note && (
                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", paddingTop: "6px", lineHeight: 1.35 }}>
                    {taxHoverPopover.note}
                  </div>
                )}
              </div>

              {(taxHoverPopover.totalLabel || taxHoverPopover.totalDisplayText) && (
                <div
                  style={{
                    padding: "8px 12px",
                    background: "#f8fafc",
                    borderTop: "1px solid #cbd5e1",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 700,
                  }}
                >
                  <span style={{ color: "#0f172a" }}>{taxHoverPopover.totalLabel || "Total"}</span>
                  <span style={{ color: "#0047AB", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {taxHoverPopover.totalDisplayText
                      ? taxHoverPopover.totalDisplayText
                      : taxHoverPopover.totalAmount === null || taxHoverPopover.totalAmount === undefined
                        ? "—"
                        : formatMoney(Number(taxHoverPopover.totalAmount))}
                  </span>
                </div>
              )}
            </div>
          );
        })(),
        document.body
      )}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={Boolean(savingSection)}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      {canManageTaxes && (
        <>
          <ActualTaxBillModal
            isOpen={Boolean(taxBillModalCtx)}
            onClose={() => setTaxBillModalCtx(null)}
            clientId={getClientId(effectiveClient)}
            clientName={effectiveClient?.clientName || ""}
            billContext={taxBillModalCtx}
            taxPaymentMethod={vatData?.taxBills?.taxPaymentMethod || vatData?.taxPaymentMethod || "Standard"}
            currencySymbol={currencySymbol}
            thousandsSeparator={thousandsSeparator}
            horizonMonths={vatData?.taxBills?.horizonMonths || []}
            isSysAdmin={isSysAdmin}
            onSaved={(resJson) => handleTaxBillSaved(resJson, "Actual tax bill saved")}
          />

          <InitialTaxPaymentsModal
            isOpen={showInitialTaxModal}
            onClose={() => setShowInitialTaxModal(false)}
            clientId={getClientId(effectiveClient)}
            clientName={effectiveClient?.clientName || ""}
            isAdmin={isSysAdmin}
            onCompleted={() => {
              if (effectiveClient) fetchVatData(effectiveClient, true, true);
            }}
          />
        </>
      )}

      <style jsx>{`
        .taxes-view-root :global(.portal-table-scroll-hint),
        .taxes-view-root :global(.taxes-regime-subtitle-mobile),
        .taxes-view-root :global(.taxes-ct-settings-toggle-mobile) {
          display: none;
        }
        .taxes-view-root :global(.portal-mobile-card-list) {
          display: none !important;
        }
        @media (max-width: 1024px) {
          .taxes-view-root :global(.portal-kpi-grid) {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
          }
        }
        @media (max-width: 768px), (orientation: landscape) and (max-height: 520px) and (max-width: 1024px) {
          .taxes-view-root :global(.taxes-kpi-section) {
            display: none !important;
          }
        }
        @media (max-width: 768px) {
          .taxes-view-root :global(.portal-table-scroll-hint) {
            display: block;
            font-size: 11.5px;
            color: #64748b;
            font-weight: 500;
            margin-bottom: 6px;
          }
          .is-portal-taxes :global(.portal-table-scroll-hint) {
            display: none !important;
          }
          .taxes-view-root :global(.portal-desktop-table) {
            display: none !important;
          }
          .taxes-view-root :global(.portal-mobile-card-list) {
            display: flex !important;
          }
          .taxes-view-root :global(.taxes-sticky-col) {
            width: 134px !important;
            max-width: 134px !important;
          }
          .is-portal-taxes :global(.taxes-regime-pills-desktop) {
            display: none !important;
          }
          .is-portal-taxes :global(.taxes-regime-subtitle-mobile) {
            display: block !important;
            font-size: 12px;
            color: #64748b;
            font-weight: 500;
            line-height: 1.35;
          }
        }
        @media (max-width: 640px) {
          .taxes-view-root :global(.portal-title-row h2) {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .is-portal-taxes :global(.taxes-matrix-table) {
            width: max-content !important;
            min-width: 0 !important;
          }
          .is-portal-taxes :global(.taxes-sticky-col) {
            width: 134px !important;
            min-width: 134px !important;
            max-width: 134px !important;
            padding: 7px 8px !important;
            font-size: 11px !important;
            line-height: 1.25 !important;
          }
          .is-portal-taxes :global(.taxes-month-col) {
            width: 74px !important;
            min-width: 74px !important;
            max-width: 74px !important;
          }
          .is-portal-taxes :global(.taxes-total-col) {
            width: 86px !important;
            min-width: 86px !important;
            max-width: 86px !important;
          }
          .is-portal-taxes :global(.taxes-bills-transfers-pill) {
            display: none !important;
          }
          .is-portal-taxes :global(.taxes-ct-settings-toggle-mobile) {
            display: inline-flex !important;
            align-items: center;
          }
          .is-portal-taxes :global(.taxes-ct-settings-controls) {
            display: none !important;
            width: 100%;
          }
          .is-portal-taxes :global(.taxes-ct-settings-controls.is-open) {
            display: flex !important;
          }
          .is-portal-taxes :global(.taxes-pot-summary-grid) {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
        }
      `}</style>
    </div>
  );
}
