import React from "react";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import InvoiceCostMonthControl from "../InvoiceCostMonthControl";
import { parseMoney } from "../../services/deepDiveHelper";
import { isPlaceholderInvoice, isPlaceholderExpense, INVOICE_STATUS_OPTIONS, EXPENSE_STATUS_OPTIONS, canonicalizeInvoiceStatus, canonicalizeExpenseStatus, calculatePaymentDate, groupInvoicesForDisplay, groupExpensesForDisplay, getStatusPill, toSheetDateFormat, buildPipelineRetainerRecurrenceLabel, formatInvoiceRefForDisplay, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { CrmSyncIcon } from "../CrmSyncBadge";
import PlaceholderPill, { isAutoPlaceholder, generatePlaceholderInvoiceRef, generatePlaceholderExpenseId } from "../PlaceholderPill";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { buildJobNoteKey, buildInvoiceNoteKey, buildInvoiceNoteLabel, buildJobExpenseNoteKey, buildJobExpenseNoteLabel, normalizeAmountFingerprint, normalizeDateFingerprint } from "../../utils/pulseNotesKeys";
import { buildRetainerItemMonthLookups, partitionRetainerDisplayItems } from "../../utils/retainerModalItemsGrouping";
import { formInputStyle, formSelectStyle } from "./PortalJobEditModal";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";

export default function PortalJobModalItemsSection({ ctx }) {
  const {
    addExpense,
    addInvoice,
    canAssignAccounting: canAssignAccountingProp,
    canManageAdvanced,
    candidateTargetJobs,
    clientId,
    clientName,
    clientPlaceholderDefaults,
    computeJobCostingTotals,
    currencySymbol,
    deletePromptExpense,
    deletePromptInvoice,
    editingJob,
    editingJobChildMatches,
    formatGBP,
    formatSummaryNum,
    getEntitySummary,
    handleMoveExpenseToTarget,
    handleMoveInvoiceToTarget,
    handleUnassignExpense,
    hasAccounting,
    hasAnyNonEmptyExpenses,
    hasAnyNonEmptyInvoices,
    hasNonEmptyExpenseItem,
    hasNonEmptyInvoiceItem,
    hasRealOrManualExpenses,
    hasRealOrManualInvoices,
    invoiceNumberFormatting,
    isClientJobCosting,
    isMovingExpense,
    isMovingInvoice,
    isPassThroughMode,
    isPersistedEditingJob,
    isPortalAutoExpenseItem,
    isPortalAutoInvoiceItem,
    isReadOnly,
    isRechargedActiveForJob,
    isSysAdmin,
    moveJobSearch,
    movingPromptExpense,
    movingPromptInvoice,
    onNavigateToDirectCost,
    onNavigateToInvoice,
    onRefresh,
    openNotes,
    parseDate,
    pipelineCustomExpensesMode,
    pipelineCustomInvoicesMode,
    pipelineExpensesExpanded,
    pipelineInvoicesExpanded,
    removeExpense,
    removeInvoice,
    resolveDefaultExpenseVatForJob,
    setAssignModalType,
    setDeletePromptExpense,
    setDeletePromptInvoice,
    setEditingJob,
    setMoveJobSearch,
    setMovingPromptExpense,
    setMovingPromptInvoice,
    setNewJobFromInvoice,
    setPipelineCustomExpensesMode,
    setPipelineCustomInvoicesMode,
    setPipelineExpensesExpanded,
    setPipelineInvoicesExpanded,
    setSendDatesTarget,
    setVarItemMonthFilter,
    setViewingExpenseDetails,
    setViewingInvoiceDetails,
    sheetBridgeMode,
    thousandsSeparator,
    todayYmd,
    updateExpense,
    updateInvoice,
    varItemMonthFilter,
  } = ctx;

  const canAssignAccounting = Boolean(canAssignAccountingProp ?? canManageAdvanced);
  const [retainerInvoicesShowAll, setRetainerInvoicesShowAll] = React.useState(false);
  const [retainerExpensesShowAll, setRetainerExpensesShowAll] = React.useState(false);
  const editingJobIdentityKey = `${editingJob?.jobUuid || ""}|${editingJob?.id || ""}|${editingJob?.rowNumber || ""}`;
  React.useEffect(() => {
    setRetainerInvoicesShowAll(false);
    setRetainerExpensesShowAll(false);
  }, [editingJobIdentityKey]);

  const resolvePaidDateLabel = (baseDateStr, daysVal, explicitPaidDate = "") => {
    if (explicitPaidDate) {
      const fmt = toSheetDateFormat(explicitPaidDate);
      if (fmt) return fmt;
    }
    if (daysVal !== undefined && daysVal !== null && String(daysVal).trim() !== "") {
      return calculatePaymentDate(baseDateStr, daysVal) || "";
    }
    return "";
  };

  const renderMonthDivider = (grp, groupIdx) => (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "8px",
        marginTop: groupIdx === 0 ? 0 : "4px",
        marginBottom: "1px",
      }}
    >
      <span
        style={{
          fontSize: "var(--pma-text-2xs, 10.5px)",
          fontWeight: 600,
          color: grp.isCurrentMonth ? "#0047AB" : "#64748b",
          whiteSpace: "nowrap",
        }}
      >
        {grp.monthLabel}
      </span>
      <div style={{ flex: 1, height: "1px", background: "#e2e8f0" }} />
    </div>
  );

  return (
    <>
                  {/* Invoices & Direct Costs Sections */}
                  {(() => {
                    const isPipelineModalJob = String(editingJob?.type || "").toLowerCase() === "pipeline";
                    const isRetainerItemsJob = Boolean(
                      String(editingJob?.projectRetainer || "").toLowerCase() === "retainer" ||
                        editingJob?.isVariableRetainerSeries
                    );
                    const bypassRetainerWindow = Boolean(
                      editingJob?.isVariableRetainerSeries &&
                        varItemMonthFilter &&
                        String(varItemMonthFilter) !== "all"
                    );
                    const retainerItemMonthLookups = isRetainerItemsJob
                      ? buildRetainerItemMonthLookups(editingJob)
                      : null;
                    const pinnedInvIndices = new Set(
                      [deletePromptInvoice, movingPromptInvoice]
                        .flatMap((p) => (p ? (Array.isArray(p.slotIndices) ? p.slotIndices : [p.idx]) : []))
                        .filter((n) => Number.isInteger(n))
                    );
                    const pinnedExpIndices = new Set(
                      [deletePromptExpense, movingPromptExpense]
                        .flatMap((p) => (p ? (Array.isArray(p.slotIndices) ? p.slotIndices : [p.idx]) : []))
                        .filter((n) => Number.isInteger(n))
                    );
                    const filteredGroupedInvs = groupInvoicesForDisplay(editingJob.invoices || []).filter((inv) => {
                      if (!editingJob.isVariableRetainerSeries || !varItemMonthFilter || varItemMonthFilter === "all") return true;
                      const src = inv.isComposite ? (inv.receivedTranches?.[0] ?? inv.balanceTranche) : inv;
                      const itemKey = String(src?.monthJobUuid || src?.monthKey || src?.monthRowNumber || "");
                      return itemKey === String(varItemMonthFilter);
                    });
                    const invPartition = isRetainerItemsJob
                      ? partitionRetainerDisplayItems(filteredGroupedInvs, {
                          isInvoice: true,
                          todayYmd,
                          showAll: retainerInvoicesShowAll || bypassRetainerWindow,
                          lookups: retainerItemMonthLookups,
                          parseDateFn: parseDate,
                          pinnedOriginalIndices: pinnedInvIndices,
                        })
                      : null;
                    const filteredGroupedExps = groupExpensesForDisplay(editingJob.directExpenses || []).filter((exp) => {
                      if (!editingJob.isVariableRetainerSeries || !varItemMonthFilter || varItemMonthFilter === "all") return true;
                      const src = exp.isComposite ? (exp.paidTranches?.[0] ?? exp.balanceTranche) : exp;
                      const itemKey = String(src?.monthJobUuid || src?.monthKey || src?.monthRowNumber || "");
                      return itemKey === String(varItemMonthFilter);
                    });
                    const expPartition = isRetainerItemsJob
                      ? partitionRetainerDisplayItems(filteredGroupedExps, {
                          isInvoice: false,
                          todayYmd,
                          showAll: retainerExpensesShowAll || bypassRetainerWindow,
                          lookups: retainerItemMonthLookups,
                          parseDateFn: parseDate,
                          pinnedOriginalIndices: pinnedExpIndices,
                        })
                      : null;
                    const isPipelineFixedRetainerModal = Boolean(
                      isPipelineModalJob &&
                      String(editingJob?.projectRetainer || "").toLowerCase() === "retainer" &&
                      !editingJob?.isVariableRetainer &&
                      !editingJob?.isVariableRetainerSeries
                    );
                    const effectiveModalRevNum = Math.max(0, parseMoney(editingJob?.revenue, thousandsSeparator) || 0);
                    const effectiveModalDirectCostsNum = Boolean(editingJob?.isJobCosting || isClientJobCosting)
                      ? Math.max(0, Number(computeJobCostingTotals(editingJob).totalDcNum) || 0)
                      : Math.max(0, parseMoney(editingJob?.directCosts, thousandsSeparator) || 0);
                    const modalHasRealOrManualInvs = hasRealOrManualInvoices(editingJob?.invoices);
                    const modalHasRealOrManualExps = hasRealOrManualExpenses(editingJob?.directExpenses);
                    const modalHasAnyNonEmptyInvs = hasAnyNonEmptyInvoices(editingJob?.invoices);
                    const modalHasAnyNonEmptyExps = hasAnyNonEmptyExpenses(editingJob?.directExpenses);
                    const showPipelineAutoInvCard = Boolean(isPipelineModalJob && !modalHasAnyNonEmptyInvs && !pipelineCustomInvoicesMode);
                    const showPipelineAutoExpCard = Boolean(isPipelineModalJob && !modalHasAnyNonEmptyExps && !pipelineCustomExpensesMode);
                    const isModalNoNo = Boolean(
                      editingJob?.isDualDirectCostsV2 &&
                      !editingJob?.useDirectContractorCosts &&
                      !editingJob?.useDirectPassthroughCosts
                    );
                    const modalDcHeading = editingJob?.isDualDirectCostsV2
                      ? (editingJob.useDirectContractorCosts && editingJob.useDirectPassthroughCosts
                          ? "Direct costs"
                          : editingJob.useDirectContractorCosts
                            ? "Contractor costs"
                            : editingJob.useDirectPassthroughCosts
                              ? "Pass-through costs"
                              : "Direct costs")
                      : "Direct expenses";
                    const modalRouteToPt = editingJob?.isDualDirectCostsV2
                      ? Boolean(editingJob.useDirectPassthroughCosts && !editingJob.useDirectContractorCosts)
                      : Boolean(isPassThroughMode);
                    const hidePipelineDirectCostsSection = Boolean(
                      (isModalNoNo && effectiveModalDirectCostsNum <= 0.005 && !modalHasAnyNonEmptyExps) ||
                      (isPipelineModalJob && effectiveModalDirectCostsNum <= 0.005 && !modalHasRealOrManualExps)
                    );
                    const pipelineRetainerRecurrenceText = isPipelineFixedRetainerModal
                      ? buildPipelineRetainerRecurrenceLabel({
                          startDate: editingJob?.startDate,
                          endDate: editingJob?.endDate,
                          noEndDate: editingJob?.noEndDate,
                          likelihood: editingJob?.likelihood,
                        })
                      : "";

                    const updateInheritedPlaceholderField = (patch) => {
                      setEditingJob((prev) => ({
                        ...prev,
                        inheritedPlaceholderDefaults: {
                          ...(prev?.inheritedPlaceholderDefaults || {}),
                          ...patch,
                        },
                        ...(patch.directCostVat !== undefined ? { _copiedDirectCostVatFromSource: false } : {}),
                      }));
                    };

                    const extractDomDay = (dateStr) => {
                      if (!dateStr) return null;
                      const s = String(dateStr).trim();
                      const isoM = s.match(/^\d{4}-\d{2}-(\d{2})/);
                      if (isoM) return parseInt(isoM[1], 10);
                      const ukM = s.match(/^(\d{1,2})\//);
                      return ukM ? parseInt(ukM[1], 10) : null;
                    };

                    const existingAutoInv = (editingJob?.invoices || []).find((inv) => hasNonEmptyInvoiceItem(inv) && isPortalAutoInvoiceItem(inv)) || null;
                    const existingAutoExp = (editingJob?.directExpenses || []).find((exp) => hasNonEmptyExpenseItem(exp) && isPortalAutoExpenseItem(exp)) || null;

                    const effInvDay = editingJob?.inheritedPlaceholderDefaults?.invoiceSendDay
                      || extractDomDay(existingAutoInv?.sendDate)
                      || clientPlaceholderDefaults.retainerInvoiceDay;
                    const effInvDays = editingJob?.inheritedPlaceholderDefaults?.invoiceDaysToPay
                      ?? (existingAutoInv && existingAutoInv.days !== "" && !Number.isNaN(parseInt(existingAutoInv.days, 10))
                        ? parseInt(existingAutoInv.days, 10)
                        : clientPlaceholderDefaults.defaultDaysToPay);
                    const effExpDay = editingJob?.inheritedPlaceholderDefaults?.expenseRecDay
                      || extractDomDay(existingAutoExp?.recDate)
                      || clientPlaceholderDefaults.retainerExpenseDay;
                    const effExpDays = editingJob?.inheritedPlaceholderDefaults?.expenseDaysToPay
                      ?? (existingAutoExp && existingAutoExp.days !== "" && !Number.isNaN(parseInt(existingAutoExp.days, 10))
                        ? parseInt(existingAutoExp.days, 10)
                        : clientPlaceholderDefaults.defaultDaysToPay);
                    const effExpVat = (editingJob?.id !== "new" && existingAutoExp && (existingAutoExp.vat === "Yes" || existingAutoExp.vat === "No"))
                      ? existingAutoExp.vat
                      : resolveDefaultExpenseVatForJob(editingJob);

                    const realOrManualInvCount = modalHasRealOrManualInvs
                      ? (editingJob?.invoices || []).filter((inv) => hasNonEmptyInvoiceItem(inv) && !isPortalAutoInvoiceItem(inv)).length
                      : 0;
                    const realOrManualExpCount = modalHasRealOrManualExps
                      ? (editingJob?.directExpenses || []).filter((exp) => hasNonEmptyExpenseItem(exp) && !isPortalAutoExpenseItem(exp)).length
                      : 0;

                    const pipelineInvSummaryText = modalHasRealOrManualInvs
                      ? `${realOrManualInvCount} ${realOrManualInvCount === 1 ? "entry" : "entries"} added${pipelineRetainerRecurrenceText ? ` · ${pipelineRetainerRecurrenceText}` : ""}`
                      : isPipelineFixedRetainerModal
                        ? `${formatGBP(effectiveModalRevNum)}/month · ${editingJob?.invoiceFrequency === "quarterly" ? "Quarterly invoicing" : `Day ${effInvDay}`} · ${effInvDays} days${pipelineRetainerRecurrenceText ? ` · ${pipelineRetainerRecurrenceText}` : ""}`
                        : `${formatGBP(effectiveModalRevNum)} · ${clientPlaceholderDefaults.invoiceLogicMode} · ${effInvDays} days`;

                    const pipelineExpSummaryText = modalHasRealOrManualExps
                      ? `${realOrManualExpCount} ${realOrManualExpCount === 1 ? "entry" : "entries"} added · VAT: ${effExpVat}${pipelineRetainerRecurrenceText ? ` · ${pipelineRetainerRecurrenceText}` : ""}`
                      : `${formatGBP(effectiveModalDirectCostsNum)}${isPipelineFixedRetainerModal ? "/month" : ""} · VAT: ${effExpVat}${editingJob.id === "new" && editingJob._copiedDirectCostVatFromSource ? " (copied from source)" : ""} · ${isPipelineFixedRetainerModal ? `Day ${effExpDay} · ` : ""}${effExpDays} days`;

                    const hasCopiedInvDefaults = Boolean(
                      editingJob.id === "new" &&
                      (editingJob._creationOrigin === "duplicate" || editingJob._creationOrigin === "renewal") &&
                      editingJob.inheritedPlaceholderDefaults &&
                      (editingJob.inheritedPlaceholderDefaults.invoiceSendDay || editingJob.inheritedPlaceholderDefaults.invoiceDaysToPay !== undefined)
                    );
                    const hasCopiedExpDefaults = Boolean(
                      editingJob.id === "new" &&
                      (editingJob._creationOrigin === "duplicate" || editingJob._creationOrigin === "renewal") &&
                      (editingJob._copiedDirectCostVatFromSource ||
                        editingJob.inheritedPlaceholderDefaults?.expenseRecDay ||
                        editingJob.inheritedPlaceholderDefaults?.expenseDaysToPay !== undefined)
                    );

                    const renderRecurrenceBanner = () =>
                      isPipelineFixedRetainerModal && pipelineRetainerRecurrenceText ? (
                        <div
                          style={{
                            padding: "8px 10px",
                            borderRadius: "6px",
                            background: "#eff6ff",
                            border: "1px solid #bfdbfe",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            color: "#1e40af",
                            lineHeight: 1.45,
                            marginBottom: "8px",
                          }}
                        >
                          <div style={{ fontWeight: 600 }}>{pipelineRetainerRecurrenceText}</div>
                          <div style={{ color: "#1d4ed8", fontSize: "var(--pma-text-xs, 11px)" }}>
                            Only the first month is scheduled below — it repeats automatically each month across the retainer dates.
                          </div>
                        </div>
                      ) : null;

                    return (
                      <>
                        {/* Invoices Section */}
                        <div
                          style={{
                            marginTop: isPipelineModalJob ? "0.15rem" : "0.5rem",
                            borderTop: isPipelineModalJob ? "1px solid #f1f5f9" : "1px solid #e2e8f0",
                            paddingTop: isPipelineModalJob ? "0.45rem" : "0.75rem",
                          }}
                        >
                          {isPipelineModalJob ? (
                            <button
                              type="button"
                              onClick={() => setPipelineInvoicesExpanded((v) => !v)}
                              aria-expanded={pipelineInvoicesExpanded}
                              style={{
                                width: "100%",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "8px",
                                padding: "5px 8px",
                                borderRadius: "6px",
                                border: pipelineInvoicesExpanded ? "1px solid #dbeafe" : "1px solid transparent",
                                background: pipelineInvoicesExpanded ? "#f8fafc" : "transparent",
                                cursor: "pointer",
                                textAlign: "left",
                                marginBottom: pipelineInvoicesExpanded ? "0.5rem" : 0,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                                <svg
                                  width="12"
                                  height="12"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="#64748b"
                                  strokeWidth="2.2"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  style={{ transform: pipelineInvoicesExpanded ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform 0.15s ease", flexShrink: 0 }}
                                >
                                  <polyline points="6 9 12 15 18 9" />
                                </svg>
                                <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0047AB" }}>
                                  Invoices
                                </span>
                                {modalHasRealOrManualInvs && (
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      padding: "1px 6px",
                                      borderRadius: "8px",
                                      background: "#fef3c7",
                                      color: "#92400e",
                                    }}
                                  >
                                    Customised
                                  </span>
                                )}
                                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", fontWeight: 400 }}>
                                  {modalHasRealOrManualInvs ? `· ${pipelineInvSummaryText}` : `· Auto-scheduled · ${pipelineInvSummaryText}`}
                                </span>
                              </div>
                              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500, color: "#64748b", flexShrink: 0 }}>
                                {pipelineInvoicesExpanded ? "Hide" : "Show"}
                              </span>
                            </button>
                          ) : (
                            <div
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                flexWrap: "wrap",
                                gap: "8px",
                                marginBottom: "0.6rem",
                              }}
                            >
                              <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0047AB", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <span>Invoices</span>
                                {editingJob.type === "Confirmed" && isRechargedActiveForJob(editingJob) && (() => {
                                  const targetRech = Math.max(0, parseMoney(editingJob.rechargedExpenses, thousandsSeparator) || 0);
                                  const allocRech = (editingJob.invoices || []).reduce(
                                    (s, item) => s + Math.max(0, parseMoney(item.ofWhichRechgd, thousandsSeparator) || 0),
                                    0
                                  );
                                  const rechMatched = Math.abs(allocRech - targetRech) <= 0.01;
                                  return (
                                    <span
                                      style={{
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: 600,
                                        padding: "2px 8px",
                                        borderRadius: "10px",
                                        background: rechMatched ? "#dcfce7" : "#fef3c7",
                                        color: rechMatched ? "#166534" : "#92400e",
                                        border: rechMatched ? "1px solid #bbf7d0" : "1px solid #fde68a",
                                      }}
                                    >
                                      Recharged allocated: {currencySymbol}{formatSummaryNum(allocRech)} / {currencySymbol}{formatSummaryNum(targetRech)}
                                    </span>
                                  );
                                })()}
                                {hasAccounting && (
                                  <span
                                    title="Invoices are syncing with your accounting software."
                                    style={{
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: "normal",
                                      color: "#64748b",
                                      background: "#f1f5f9",
                                      padding: "2px 7px",
                                      borderRadius: "4px",
                                      border: "1px solid #e2e8f0",
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "5px",
                                    }}
                                  >
                                    <CrmSyncIcon size={11} color="#64748b" />
                                    <span>Syncing with accounting</span>
                                  </span>
                                )}
                              </h4>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                {editingJob.isVariableRetainerSeries && Array.isArray(editingJob.varMonthForecasts) && editingJob.varMonthForecasts.length > 0 && (() => {
                                  const curYm = String(todayYmd || "").slice(0, 7);
                                  const curMonthEntry = editingJob.varMonthForecasts.find((mf) => mf.monthKey === curYm) || null;
                                  const curMonthId = curMonthEntry ? String(curMonthEntry.jobUuid || curMonthEntry.monthKey || curMonthEntry.rowNumber || "") : "";
                                  const isCurActive = Boolean(curMonthId && String(varItemMonthFilter) === curMonthId);
                                  return (
                                    <>
                                      {curMonthEntry && (
                                        <button
                                          type="button"
                                          onClick={() => setVarItemMonthFilter(isCurActive ? "all" : curMonthId)}
                                          style={{
                                            padding: "3px 8px",
                                            borderRadius: "5px",
                                            border: isCurActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                                            background: isCurActive ? "#eff6ff" : "#ffffff",
                                            color: isCurActive ? "#0047AB" : "#475569",
                                            fontSize: "var(--pma-text-xs, 11px)",
                                            fontWeight: 600,
                                            cursor: "pointer",
                                          }}
                                        >
                                          {isCurActive ? "All months" : "Current month"}
                                        </button>
                                      )}
                                      <select
                                        value={varItemMonthFilter}
                                        onChange={(e) => setVarItemMonthFilter(e.target.value)}
                                        disabled={false}
                                        aria-label="Filter invoices by month"
                                        style={{
                                          ...formSelectStyle,
                                          width: "auto",
                                          minWidth: "125px",
                                          padding: "3px 8px",
                                          fontSize: "var(--pma-text-sm, 11.5px)",
                                          fontWeight: 600,
                                        }}
                                      >
                                        <option value="all">All months</option>
                                        {editingJob.varMonthForecasts.map((mf) => {
                                          const mfId = String(mf.jobUuid || mf.monthKey || mf.rowNumber || "");
                                          return (
                                            <option key={mfId} value={mfId}>
                                              {mf.monthLabel}
                                            </option>
                                          );
                                        })}
                                      </select>
                                    </>
                                  );
                                })()}
                                {!isReadOnly &&
                                  isPersistedEditingJob &&
                                  editingJob.type === "Confirmed" &&
                                  String(editingJob.projectRetainer || "").toLowerCase() === "retainer" &&
                                  !editingJob.isVariableRetainerSeries && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setSendDatesTarget({
                                          clientId,
                                          clientName,
                                          client: editingJob.client || "",
                                          jobName: editingJob.jobName || "",
                                          rowNumber: editingJob.rowNumber,
                                          jobUuid: editingJob.jobUuid || null,
                                          retainerSeriesId: editingJob.retainerSeriesId || null,
                                        })
                                      }
                                      style={{
                                        background: "#f8fafc",
                                        border: "1px solid #cbd5e1",
                                        color: "#334155",
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: 600,
                                        padding: "4px 10px",
                                        borderRadius: "5px",
                                        cursor: "pointer",
                                      }}
                                    >
                                      Change send dates
                                    </button>
                                  )}
                                {isRetainerItemsJob && !bypassRetainerWindow && invPartition && invPartition.hiddenCount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setRetainerInvoicesShowAll((v) => !v)}
                                    style={{
                                      background: retainerInvoicesShowAll ? "#eff6ff" : "#f8fafc",
                                      border: `1px solid ${retainerInvoicesShowAll ? "#bfdbfe" : "#cbd5e1"}`,
                                      color: retainerInvoicesShowAll ? "#0047AB" : "#475569",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 600,
                                      padding: "4px 9px",
                                      borderRadius: "5px",
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {retainerInvoicesShowAll ? "Show 3-month window" : `Show all (${invPartition.totalCount})`}
                                  </button>
                                )}
                                {!isReadOnly && canAssignAccounting && hasAccounting && editingJob.type === "Confirmed" && (
                                  <button
                                    type="button"
                                    onClick={() => isPersistedEditingJob && setAssignModalType("invoice")}
                                    disabled={!isPersistedEditingJob}
                                    title={!isPersistedEditingJob ? "Save this job first to assign invoices" : "Assign or reassign invoices from accounting"}
                                    style={{
                                      background: isPersistedEditingJob ? "#eff6ff" : "#f1f5f9",
                                      border: `1px solid ${isPersistedEditingJob ? "#bfdbfe" : "#e2e8f0"}`,
                                      color: isPersistedEditingJob ? "#1d4ed8" : "#94a3b8",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 700,
                                      padding: "4px 10px",
                                      borderRadius: "5px",
                                      cursor: isPersistedEditingJob ? "pointer" : "not-allowed",
                                    }}
                                  >
                                    Assign invoice
                                  </button>
                                )}
                              </div>
                            </div>
                          )}

                          {(!isPipelineModalJob || pipelineInvoicesExpanded) && (
                            <>
                              {isSysAdmin &&
                                isPipelineModalJob &&
                                String(sheetBridgeMode || "live").toLowerCase() !== "off" &&
                                (editingJob?.invoices || []).filter((it) => it && !it._deleted && (String(it.ref || "").trim() || parseFloat(String(it.amount || "").replace(/[£$€,\s]/g, "")) > 0)).length > 3 && (
                                  <div
                                    style={{
                                      marginBottom: "8px",
                                      padding: "7px 10px",
                                      borderRadius: "6px",
                                      background: "#fffbeb",
                                      border: "1px solid #fde68a",
                                      color: "#92400e",
                                      fontSize: "var(--pma-text-xs, 11.5px)",
                                      lineHeight: 1.4,
                                    }}
                                  >
                                    Pulse includes all {(editingJob?.invoices || []).filter((it) => it && !it._deleted && (String(it.ref || "").trim() || parseFloat(String(it.amount || "").replace(/[£$€,\s]/g, "")) > 0)).length} pipeline invoices in cash flow and VAT. Paired Google Sheets only display the first 3 invoices per pipeline row.
                                  </div>
                                )}
                              {isPipelineModalJob && renderRecurrenceBanner()}
                              {showPipelineAutoInvCard ? (
                                <div
                                  style={{
                                    background: "#f8fafc",
                                    border: "1px solid #cbd5e1",
                                    borderRadius: "8px",
                                    padding: "10px 12px",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "8px",
                                  }}
                                >
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                                        Auto-scheduled forecast
                                      </span>
                                      {hasCopiedInvDefaults && (
                                        <span
                                          style={{
                                            fontSize: "var(--pma-text-2xs, 10.5px)",
                                            fontWeight: 600,
                                            padding: "1px 7px",
                                            borderRadius: "10px",
                                            background: "#dbeafe",
                                            color: "#1e40af",
                                          }}
                                        >
                                          Copied from source
                                        </span>
                                      )}
                                    </div>
                                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
                                      {formatGBP(effectiveModalRevNum)}{isPipelineFixedRetainerModal ? " / month" : ""}
                                    </span>
                                  </div>
                                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                                    {isPipelineFixedRetainerModal
                                      ? (editingJob?.invoiceFrequency === "quarterly"
                                        ? `Quarterly invoicing on day ${effInvDay} (bills 3 × monthly revenue)`
                                        : `Monthly on day ${effInvDay}`)
                                      : `Project schedule rule: ${clientPlaceholderDefaults.invoiceLogicMode}`}
                                  </div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                                    {isPipelineFixedRetainerModal && (
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                        <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: 600 }}>
                                          Invoice send day (1–28)
                                        </label>
                                        <input
                                          type="number"
                                          min="1"
                                          max="28"
                                          disabled={isReadOnly}
                                          value={effInvDay}
                                          onChange={(e) => {
                                            const raw = parseInt(e.target.value, 10);
                                            if (!Number.isNaN(raw)) {
                                              updateInheritedPlaceholderField({ invoiceSendDay: Math.min(28, Math.max(1, raw)) });
                                            }
                                          }}
                                          style={{ ...formInputStyle, width: "64px", padding: "3px 6px", fontSize: "var(--pma-text-sm, 11.5px)", textAlign: "center" }}
                                        />
                                      </div>
                                    )}
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: 600 }}>
                                        Days to pay
                                      </label>
                                      <input
                                        type="number"
                                        min="0"
                                        max="365"
                                        disabled={isReadOnly}
                                        value={effInvDays}
                                        onChange={(e) => {
                                          const raw = parseInt(e.target.value, 10);
                                          if (!Number.isNaN(raw)) {
                                            updateInheritedPlaceholderField({ invoiceDaysToPay: Math.min(365, Math.max(0, raw)) });
                                          }
                                        }}
                                        style={{ ...formInputStyle, width: "64px", padding: "3px 6px", fontSize: "var(--pma-text-sm, 11.5px)", textAlign: "center" }}
                                      />
                                    </div>
                                    {!isPipelineFixedRetainerModal && !isReadOnly && (
                                      <button
                                        type="button"
                                        onClick={() => setPipelineCustomInvoicesMode(true)}
                                        style={{
                                          marginLeft: "auto",
                                          padding: "4px 10px",
                                          borderRadius: "5px",
                                          border: "1px solid #cbd5e1",
                                          background: "#ffffff",
                                          color: "#334155",
                                          fontSize: "var(--pma-text-xs, 11px)",
                                          fontWeight: 600,
                                          cursor: "pointer",
                                        }}
                                      >
                                        Add custom invoices
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ) : (
                                <>
                                  {!isPipelineFixedRetainerModal && isPipelineModalJob && !modalHasAnyNonEmptyInvs && pipelineCustomInvoicesMode && !isReadOnly && (
                                    <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: "6px" }}>
                                      <button
                                        type="button"
                                        onClick={() => setPipelineCustomInvoicesMode(false)}
                                        style={{
                                          padding: "3px 9px",
                                          borderRadius: "5px",
                                          border: "1px solid #cbd5e1",
                                          background: "#f8fafc",
                                          color: "#475569",
                                          fontSize: "var(--pma-text-xs, 11px)",
                                          fontWeight: 600,
                                          cursor: "pointer",
                                        }}
                                      >
                                        Use automatic schedule
                                      </button>
                                    </div>
                                  )}
                                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                      {(() => {
                        const renderInvoiceDisplayCard = (inv, displayIdx) => {
                        if (inv.isComposite) {
                          const isLocked = Boolean(hasAccounting && inv.ref && String(inv.ref).trim() !== "");
                          const compMonthLabel = inv.receivedTranches?.[0]?.monthLabel || inv.balanceTranche?.monthLabel || "";
                          return (
                            <div
                              key={`comp_inv_${inv.ref || displayIdx}`}
                              style={{
                                background: "#ffffff",
                                border: "1px solid #bfdbfe",
                                borderRadius: "8px",
                                padding: "7px 10px",
                                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.04)",
                                display: "flex",
                                flexDirection: "column",
                                gap: "5px",
                              }}
                            >
                              {/* Header */}
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  {(() => {
                                    const rawRef = String(inv.ref || "").replace(/^#/, "");
                                    const dispRef = formatInvoiceRefForDisplay(rawRef, invoiceNumberFormatting || "Full") || rawRef;
                                    return (
                                      <span
                                        style={{ fontWeight: 700, fontSize: "var(--pma-text-base, 13px)", color: "#0047AB" }}
                                        title={dispRef !== rawRef ? `Full reference: ${rawRef}` : undefined}
                                      >
                                        {dispRef}
                                      </span>
                                    );
                                  })()}
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      background: inv.isFullyPaid ? "#dcfce7" : "#eff6ff",
                                      color: inv.isFullyPaid ? "#166534" : "#1d4ed8",
                                      border: inv.isFullyPaid ? "1px solid #bbf7d0" : "1px solid #bfdbfe",
                                      borderRadius: "10px",
                                      padding: "1px 7px",
                                    }}
                                  >
                                    {inv.isFullyPaid ? `Paid in full (${inv.receivedTranches.length} payments)` : `Part-paid (${inv.percentPaid.toFixed(1)}% received)`}
                                  </span>
                                  {editingJob.isVariableRetainerSeries && compMonthLabel && (
                                    <span
                                      style={{
                                        fontSize: "var(--pma-text-2xs, 10px)",
                                        fontWeight: 600,
                                        background: "#f0f9ff",
                                        color: "#0369a1",
                                        border: "1px solid #bae6fd",
                                        borderRadius: "10px",
                                        padding: "1px 7px",
                                      }}
                                    >
                                      {compMonthLabel}
                                    </span>
                                  )}
                                  {isLocked && (
                                    <span
                                      title="Synced from accounting software"
                                      style={{ display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}
                                    >
                                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                      </svg>
                                      <span>Synced</span>
                                    </span>
                                  )}
                                  {inv.ref && String(inv.ref).trim() !== "" && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setViewingInvoiceDetails({
                                          invoiceNo: inv.ref,
                                          clientId,
                                          clientName,
                                          surface: "portal",
                                          fallbackSummary: {
                                            client: editingJob.client || "",
                                            jobName: editingJob.jobName || "",
                                            amount: inv.totalAmount,
                                            sentDate: inv.receivedTranches?.[0]?.sendDate || "",
                                            status: inv.isFullyPaid ? "Paid" : "Part-paid",
                                          },
                                        })
                                      }
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "5px",
                                        border: "1px solid #cbd5e1",
                                        background: "#ffffff",
                                        color: "#475569",
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      View details
                                    </button>
                                  )}
                                  {inv.ref && String(inv.ref).trim() !== "" && onNavigateToInvoice && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingJob(null);
                                        onNavigateToInvoice(inv.ref);
                                      }}
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "5px",
                                        border: "1px solid #bfdbfe",
                                        background: "#eff6ff",
                                        color: "#0047AB",
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      View in invoices →
                                    </button>
                                  )}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                  {isPersistedEditingJob && (() => {
                                    const compIdx = inv.receivedTranches?.[0]?.originalIndex ?? inv.balanceTranche?.originalIndex ?? 0;
                                    const matchedList = editingJobChildMatches.invoiceMatched.get(compIdx) || [];
                                    const directKey = buildInvoiceNoteKey(editingJob, inv, compIdx + 1);
                                    const primaryMatchKey = matchedList[0]?.entityKey || directKey;
                                    const invSum = getEntitySummary(primaryMatchKey) || (matchedList.length > 0 ? {
                                      count: matchedList.length,
                                      openNotifyCount: matchedList.filter((m) => m.notifyManager && m.status === "open").length,
                                      unreadReplyCount: matchedList.filter((m) => m.clientUnreadReply).length,
                                      latestSnippet: matchedList[0]?.body || "",
                                    } : null);
                                    const jobKey = buildJobNoteKey(editingJob);
                                    return (
                                      <PulseNoteTrigger
                                        variant="inline"
                                        label=""
                                        count={invSum?.count || 0}
                                        openNotifyCount={invSum?.openNotifyCount || 0}
                                        unreadReplyCount={invSum?.unreadReplyCount || 0}
                                        latestSnippet={invSum?.latestSnippet || ""}
                                        onClick={() =>
                                          openNotes({
                                            scopeType: "entity",
                                            entityType: "invoice",
                                            entityKey: primaryMatchKey,
                                            parentEntityKey: jobKey,
                                            entityLabel: buildInvoiceNoteLabel(editingJob, inv, compIdx + 1, currencySymbol),
                                            drawerTitle: "Invoice notes",
                                            contextMeta: {
                                              jobKey,
                                              slotNum: compIdx + 1,
                                              ref: inv.ref || "",
                                              amount: normalizeAmountFingerprint(inv.totalAmount),
                                              sendDate: normalizeDateFingerprint(inv.receivedTranches?.[0]?.sendDate || ""),
                                            },
                                          })
                                        }
                                      />
                                    );
                                  })()}
                                  <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                                    Total: {currencySymbol}{formatSummaryNum(inv.totalAmount)}
                                  </div>
                                  {!isReadOnly && canAssignAccounting && (() => {
                                    const compIndices = [
                                      ...(inv.receivedTranches || []).map((t) => t.originalIndex),
                                      ...(inv.balanceTranche ? [inv.balanceTranche.originalIndex] : []),
                                    ].filter((n) => Number.isInteger(n));
                                    const compIdx = compIndices[0] ?? 0;
                                    const firstSlot = (editingJob.invoices || [])[compIdx] || {};
                                    return (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setDeletePromptInvoice({
                                            idx: compIdx,
                                            slotIndices: compIndices.length > 0 ? compIndices : [compIdx],
                                            inv: { ...firstSlot, ref: inv.ref || firstSlot.ref, amount: String(inv.totalAmount) },
                                            isComposite: true,
                                          });
                                          setMovingPromptInvoice(null);
                                        }}
                                        title="Move or remove invoice from this job"
                                        style={{
                                          background: "transparent",
                                          border: "none",
                                          color: "#94a3b8",
                                          cursor: "pointer",
                                          fontSize: "var(--pma-text-md, 14px)",
                                          padding: "2px",
                                          display: "flex",
                                          alignItems: "center",
                                        }}
                                        onMouseEnter={(e) => { e.currentTarget.style.color = "#ef4444"; }}
                                        onMouseLeave={(e) => { e.currentTarget.style.color = "#94a3b8"; }}
                                      >
                                        ✕
                                      </button>
                                    );
                                  })()}
                                </div>
                              </div>

                              {/* Progress Bar (part-paid only) */}
                              {!inv.isFullyPaid && (
                                <div style={{ width: "100%", height: "5px", background: "#f1f5f9", borderRadius: "3px", overflow: "hidden", display: "flex" }}>
                                  <div
                                    style={{
                                      width: `${Math.min(100, Math.max(0, inv.percentPaid))}%`,
                                      background: "#10b981",
                                      borderRadius: "3px 0 0 3px",
                                      transition: "width 0.3s ease",
                                    }}
                                    title={`Received: ${currencySymbol}${formatSummaryNum(inv.receivedAmount)}`}
                                  />
                                </div>
                              )}

                              {/* Compact Tranches Strip */}
                              {inv.isFullyPaid ? (
                                <div style={{ display: "flex", flexDirection: "column", gap: "4px", background: "#f8fafc", padding: "5px 8px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                  {inv.receivedTranches.map((t, tIdx) => {
                                    const tPaidDate = resolvePaidDateLabel(t.sendDate, t.days, t.paidDate || t.fullyPaidDate || "");
                                    return (
                                      <div key={tIdx} style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#166534" }}>
                                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#166534" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                            <polyline points="20 6 9 17 4 12" />
                                          </svg>
                                          Payment {tIdx + 1}
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                          {currencySymbol}{formatSummaryNum(parseMoney(t.amount, thousandsSeparator))}
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>Sent: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(t.sendDate) || "-"}</strong></span>
                                        {tPaidDate && (
                                          <>
                                            <span style={{ color: "#cbd5e1" }}>·</span>
                                            <span style={{ color: "#64748b" }}>Paid: <strong style={{ color: "#166534", fontWeight: 600 }}>{tPaidDate}</strong></span>
                                          </>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : (
                                <div style={{ display: "flex", flexDirection: "column", gap: "5px", background: "#f8fafc", padding: "5px 8px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                  {(() => {
                                    const firstR = inv.receivedTranches[0];
                                    const rPaidDate = resolvePaidDateLabel(firstR?.sendDate, firstR?.days, firstR?.paidDate || firstR?.fullyPaidDate || "");
                                    return (
                                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#166534" }}>
                                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#166534" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                            <polyline points="20 6 9 17 4 12" />
                                          </svg>
                                          Payment received
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ fontWeight: 600, color: "#0f172a" }}>{currencySymbol}{formatSummaryNum(inv.receivedAmount)}</span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>Sent: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(firstR?.sendDate) || "-"}</strong></span>
                                        {rPaidDate && (
                                          <>
                                            <span style={{ color: "#cbd5e1" }}>·</span>
                                            <span style={{ color: "#64748b" }}>Paid: <strong style={{ color: "#166534", fontWeight: 600 }}>{rPaidDate}</strong></span>
                                          </>
                                        )}
                                      </div>
                                    );
                                  })()}
                                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)", paddingTop: "3px", borderTop: "1px dashed #e2e8f0" }}>
                                    <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 8px" }}>
                                      <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#b45309" }}>
                                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#b45309" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                          <circle cx="12" cy="12" r="10" />
                                          <polyline points="12 6 12 12 16 14" />
                                        </svg>
                                        Remaining balance
                                      </span>
                                      <span style={{ color: "#cbd5e1" }}>·</span>
                                      <span style={{ fontWeight: 600, color: "#b45309" }}>{currencySymbol}{formatSummaryNum(inv.balanceAmount)}</span>
                                    </div>
                                    {inv.balanceTranche ? (
                                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                        <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                                          Days to pay:
                                        </label>
                                        <input
                                          type="number"
                                          value={inv.balanceTranche.days !== undefined && inv.balanceTranche.days !== null ? inv.balanceTranche.days : ""}
                                          onChange={(e) => updateInvoice(inv.balanceTranche.originalIndex, "days", e.target.value)}
                                          disabled={isReadOnly}
                                          style={{
                                            ...formInputStyle,
                                            width: "55px",
                                            padding: "2px 5px",
                                            fontSize: "var(--pma-text-sm, 11px)",
                                            textAlign: "center",
                                            background: "#ffffff",
                                          }}
                                        />
                                        {calculatePaymentDate(inv.balanceTranche.sendDate, inv.balanceTranche.days) && (
                                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", whiteSpace: "normal" }}>
                                            Expected payment date: <strong style={{ color: "#0f172a" }}>{calculatePaymentDate(inv.balanceTranche.sendDate, inv.balanceTranche.days)}</strong>
                                          </span>
                                        )}
                                      </div>
                                    ) : (
                                      <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", marginTop: "2px" }}>Fully paid</div>
                                    )}
                                  </div>
                                </div>
                              )}
                              {editingJob.type === "Confirmed" && isRechargedActiveForJob(editingJob) && (() => {
                                const compIdx = inv.receivedTranches?.[0]?.originalIndex ?? inv.balanceTranche?.originalIndex;
                                if (compIdx === undefined) return null;
                                const compSlot = (editingJob.invoices || [])[compIdx] || {};
                                const compOfWhichNum = Math.max(0, parseMoney(compSlot.ofWhichRechgd, thousandsSeparator) || 0);
                                return (
                                  <div style={{ borderTop: "1px dashed #cbd5e1", paddingTop: "8px", display: "flex", flexDirection: "column", gap: "6px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                      <label style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#475569", fontWeight: 600, whiteSpace: "nowrap" }}>
                                        Of which recharged ({currencySymbol}):
                                      </label>
                                      <input
                                        type="text"
                                        placeholder="0"
                                        value={compSlot.ofWhichRechgd || ""}
                                        onChange={(e) => updateInvoice(compIdx, "ofWhichRechgd", e.target.value)}
                                        disabled={isReadOnly}
                                        style={{ ...formInputStyle, width: "95px", padding: "2px 6px", fontSize: "var(--pma-text-sm, 11px)", fontWeight: 600 }}
                                      />
                                    </div>
                                    {(compOfWhichNum > 0 || Boolean(compSlot.costMonth)) && (
                                      <div>
                                        <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#475569", fontWeight: 600, marginBottom: "3px" }}>Cost month</div>
                                        <InvoiceCostMonthControl
                                          value={compSlot.costMonth || ""}
                                          onChange={(nextVal) => updateInvoice(compIdx, "costMonth", nextVal)}
                                          totalAmount={compOfWhichNum}
                                          invoiceSentDate={inv.receivedTranches?.[0]?.sendDate || compSlot.sendDate || ""}
                                          jobStartDate={editingJob.startDate || ""}
                                          currencySymbol={currencySymbol}
                                          disabled={isReadOnly}
                                          compact
                                        />
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}
                            </div>
                          );
                        }

                        const idx = inv.originalIndex;
                        const isPlaceholder = isPlaceholderInvoice(inv.ref, inv.status);
                        const isAuto = isPlaceholder && isAutoPlaceholder(inv.ref);
                        const isLocked = Boolean(hasAccounting && !isPlaceholder && inv.ref && String(inv.ref).trim() !== "");
                        const isAutoLocked = isPlaceholder && isAuto;
                        const isFieldLocked = isLocked || isAutoLocked;
                        const isPaid = String(inv.status || "").trim().toLowerCase() === "paid";
                        const fieldLockTitle = isAutoLocked
                          ? "Automatic placeholder. Convert to manual placeholder to edit."
                          : isLocked
                            ? "Synced from accounting software. To modify invoice number, amount, or sent date, update directly in your accounting software."
                            : undefined;

                        const currentStatus = canonicalizeInvoiceStatus(inv.status);
                        const pillStyle = getStatusPill(currentStatus);
                        const hasRef = Boolean(inv.ref && String(inv.ref).trim() !== "");
                        const hasAmount = Boolean(inv.amount && String(inv.amount).trim() !== "");

                        return (
                          <div
                            key={idx}
                            style={{
                              border: "1px solid #e2e8f0",
                              background: "#ffffff",
                              borderRadius: "8px",
                              padding: "7px 10px",
                              display: "flex",
                              flexDirection: "column",
                              gap: "5px",
                              boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
                            }}
                          >
                            {/* Top Bar: Ref / Placeholder + Status Badge + Synced + Total + Delete */}
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                {isPlaceholder ? (
                                  <PlaceholderPill
                                    isAuto={isAuto}
                                    disabled={isReadOnly}
                                    onToggle={(targetAuto) => {
                                      if (targetAuto) {
                                        updateInvoice(idx, "ref", generatePlaceholderInvoiceRef(inv.sendDate));
                                      } else {
                                        updateInvoice(idx, "ref", "");
                                      }
                                    }}
                                  />
                                ) : hasRef ? (
                                  (() => {
                                    const rawRef = String(inv.ref || "").replace(/^#/, "");
                                    const dispRef = formatInvoiceRefForDisplay(rawRef, invoiceNumberFormatting || "Full") || rawRef;
                                    return (
                                      <span
                                        style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0047AB" }}
                                        title={dispRef !== rawRef ? `Full reference: ${rawRef}` : undefined}
                                      >
                                        {dispRef}
                                      </span>
                                    );
                                  })()
                                ) : (
                                  <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>Ref:</span>
                                    <input
                                      type="text"
                                      placeholder="e.g. 0849"
                                      value={inv.ref || ""}
                                      onChange={(e) => updateInvoice(idx, "ref", e.target.value)}
                                      disabled={isLocked || isReadOnly}
                                      title={isLocked ? "Synced from accounting software. To modify invoice number, amount, or sent date, update directly in your accounting software." : undefined}
                                      style={{
                                        ...formInputStyle,
                                        width: "90px",
                                        padding: "2px 6px",
                                        fontSize: "var(--pma-text-sm, 12px)",
                                        fontWeight: 600,
                                        color: "#0047AB",
                                        ...(isLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                                      }}
                                    />
                                  </div>
                                )}

                                {/* Status Badge */}
                                {isFieldLocked ? (
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      padding: "2px 8px",
                                      borderRadius: "12px",
                                      fontWeight: 600,
                                      ...pillStyle
                                    }}
                                  >
                                    {currentStatus || ""}
                                  </span>
                                ) : (
                                  <select
                                    value={currentStatus || ""}
                                    onChange={(e) => updateInvoice(idx, "status", e.target.value)}
                                    disabled={isReadOnly}
                                    title={fieldLockTitle}
                                    style={{
                                      fontSize: "var(--pma-text-sm, 11px)",
                                      fontWeight: 600,
                                      padding: "2px 8px",
                                      borderRadius: "12px",
                                      border: pillStyle.border || "1px solid #cbd5e1",
                                      background: pillStyle.background || "#f8fafc",
                                      color: pillStyle.color || "#334155",
                                      cursor: "pointer"
                                    }}
                                  >
                                    <option value=""></option>
                                    {INVOICE_STATUS_OPTIONS.map((st) => (
                                      <option key={st} value={st}>{st}</option>
                                    ))}
                                    {currentStatus && !INVOICE_STATUS_OPTIONS.includes(currentStatus) && (
                                      <option value={currentStatus}>{currentStatus}</option>
                                    )}
                                  </select>
                                )}

                                {hasAccounting && isLocked && (
                                  <span
                                    title="Synced from accounting software"
                                    style={{ display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}
                                  >
                                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                    </svg>
                                    <span>Synced</span>
                                  </span>
                                )}
                                {!isPlaceholder && hasRef && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setViewingInvoiceDetails({
                                        invoiceNo: inv.ref,
                                        clientId,
                                        clientName,
                                        surface: "portal",
                                        fallbackSummary: {
                                          client: editingJob.client || "",
                                          jobName: editingJob.jobName || "",
                                          amount: parseMoney(inv.amount, thousandsSeparator),
                                          sentDate: inv.sendDate || "",
                                          dueDate: calculatePaymentDate(inv.sendDate, inv.days) || "",
                                          status: currentStatus || "",
                                          rechargedAmountGbp: parseMoney(inv.ofWhichRechgd, thousandsSeparator),
                                        },
                                      })
                                    }
                                    style={{
                                      padding: "2px 7px",
                                      borderRadius: "5px",
                                      border: "1px solid #cbd5e1",
                                      background: "#ffffff",
                                      color: "#475569",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    View details
                                  </button>
                                )}
                                {!isPlaceholder && hasRef && onNavigateToInvoice && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingJob(null);
                                      onNavigateToInvoice(inv.ref);
                                    }}
                                    style={{
                                      padding: "2px 7px",
                                      borderRadius: "5px",
                                      border: "1px solid #bfdbfe",
                                      background: "#eff6ff",
                                      color: "#0047AB",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    View in invoices →
                                  </button>
                                )}
                                {editingJob.isVariableRetainerSeries && Array.isArray(editingJob.varMonthForecasts) && editingJob.varMonthForecasts.length > 0 && (
                                  <select
                                    value={String(inv.monthJobUuid || inv.monthKey || inv.monthRowNumber || "")}
                                    disabled={isReadOnly || isLocked}
                                    title={isLocked ? "Synced from accounting software" : "Month for this invoice"}
                                    onChange={(e) => {
                                      const picked = editingJob.varMonthForecasts.find(
                                        (m) => String(m.jobUuid || m.monthKey || m.rowNumber || "") === e.target.value
                                      );
                                      if (!picked) return;
                                      setEditingJob((prev) => {
                                        if (!prev) return prev;
                                        const nextInvs = [...(prev.invoices || [])];
                                        nextInvs[idx] = {
                                          ...nextInvs[idx],
                                          monthRowNumber: picked.rowNumber,
                                          monthJobUuid: picked.jobUuid || null,
                                          monthKey: picked.monthKey,
                                          monthLabel: picked.monthLabel,
                                        };
                                        return { ...prev, invoices: nextInvs };
                                      });
                                    }}
                                    style={{
                                      fontSize: "var(--pma-text-xs, 10.5px)",
                                      fontWeight: 600,
                                      padding: "2px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #bae6fd",
                                      background: "#f0f9ff",
                                      color: "#0369a1",
                                      cursor: (isReadOnly || isLocked) ? "not-allowed" : "pointer",
                                    }}
                                  >
                                    {editingJob.varMonthForecasts.map((mf) => {
                                      const mfId = String(mf.jobUuid || mf.monthKey || mf.rowNumber || "");
                                      return (
                                        <option key={mfId} value={mfId}>
                                          {mf.monthLabel}
                                        </option>
                                      );
                                    })}
                                  </select>
                                )}
                              </div>

                              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                                {isPersistedEditingJob && (() => {
                                  const matchedList = editingJobChildMatches.invoiceMatched.get(idx) || [];
                                  const directKey = buildInvoiceNoteKey(editingJob, inv, idx + 1);
                                  const primaryMatchKey = matchedList[0]?.entityKey || directKey;
                                  const invSum = getEntitySummary(primaryMatchKey) || (matchedList.length > 0 ? {
                                    count: matchedList.length,
                                    openNotifyCount: matchedList.filter((m) => m.notifyManager && m.status === "open").length,
                                    unreadReplyCount: matchedList.filter((m) => m.clientUnreadReply).length,
                                    latestSnippet: matchedList[0]?.body || "",
                                  } : null);
                                  const jobKey = buildJobNoteKey(editingJob);
                                  return (
                                    <PulseNoteTrigger
                                      variant="inline"
                                      label=""
                                      count={invSum?.count || 0}
                                      openNotifyCount={invSum?.openNotifyCount || 0}
                                      unreadReplyCount={invSum?.unreadReplyCount || 0}
                                      latestSnippet={invSum?.latestSnippet || ""}
                                      onClick={() =>
                                        openNotes({
                                          scopeType: "entity",
                                          entityType: "invoice",
                                          entityKey: primaryMatchKey,
                                          parentEntityKey: jobKey,
                                          entityLabel: buildInvoiceNoteLabel(editingJob, inv, idx + 1, currencySymbol),
                                          drawerTitle: "Invoice notes",
                                          contextMeta: {
                                            jobKey,
                                            slotNum: idx + 1,
                                            ref: inv.ref || "",
                                            amount: normalizeAmountFingerprint(inv.amount),
                                            sendDate: normalizeDateFingerprint(inv.sendDate),
                                          },
                                        })
                                      }
                                    />
                                  );
                                })()}
                                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                                  Total: {currencySymbol}{formatSummaryNum(parseMoney(inv.amount, thousandsSeparator))}
                                </div>
                                {!isReadOnly && (!isLocked || canAssignAccounting) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (inv.ref || inv.amount) {
                                        setDeletePromptInvoice({ idx, inv });
                                        setMovingPromptInvoice(null);
                                      } else {
                                        removeInvoice(idx);
                                      }
                                    }}
                                    title="Delete invoice"
                                    style={{
                                      background: "transparent",
                                      border: "none",
                                      color: "#94a3b8",
                                      cursor: "pointer",
                                      fontSize: "var(--pma-text-md, 14px)",
                                      padding: "2px",
                                      display: "flex",
                                      alignItems: "center"
                                    }}
                                    onMouseEnter={(e) => { e.currentTarget.style.color = "#ef4444"; }}
                                    onMouseLeave={(e) => { e.currentTarget.style.color = "#94a3b8"; }}
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            </div>

                            {/* Inner Compact Single-Line Details Strip */}
                            <div style={{ background: "#f8fafc", padding: "5px 8px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                              {isPaid ? (() => {
                                const paidDateStr = resolvePaidDateLabel(inv.sendDate, inv.days, inv.paidDate || inv.fullyPaidDate || "");
                                return (
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                    <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#166534" }}>
                                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#166534" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                        <polyline points="20 6 9 17 4 12" />
                                      </svg>
                                      Payment received
                                    </span>
                                    <span style={{ color: "#cbd5e1" }}>·</span>
                                    <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                      {currencySymbol}{formatSummaryNum(parseMoney(inv.amount, thousandsSeparator))}
                                    </span>
                                    <span style={{ color: "#cbd5e1" }}>·</span>
                                    <span style={{ color: "#64748b" }}>
                                      Sent: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(inv.sendDate) || "-"}</strong>
                                    </span>
                                    {paidDateStr && (
                                      <>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>
                                          Paid: <strong style={{ color: "#166534", fontWeight: 600 }}>{paidDateStr}</strong>
                                        </span>
                                      </>
                                    )}
                                  </div>
                                );
                              })() : (
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px 12px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                  {/* Left: Amount & send date inline */}
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px" }}>
                                    {isFieldLocked ? (
                                      <>
                                        <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                          {currencySymbol}{formatSummaryNum(parseMoney(inv.amount, thousandsSeparator))}
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>
                                          Sent: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(inv.sendDate) || "Unsent"}</strong>
                                        </span>
                                      </>
                                    ) : (
                                      <>
                                        <input
                                          type="text"
                                          placeholder="Amount"
                                          value={inv.amount || ""}
                                          onChange={(e) => updateInvoice(idx, "amount", e.target.value)}
                                          disabled={isReadOnly}
                                          style={{
                                            ...formInputStyle,
                                            width: "95px",
                                            padding: "2px 5px",
                                            fontSize: "var(--pma-text-sm, 11.5px)",
                                            fontWeight: 600
                                          }}
                                        />
                                        <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                                          <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>Sent:</label>
                                          <DateInput
                                            outputFormat="iso"
                                            value={inv.sendDate || ""}
                                            onChange={(e) => updateInvoice(idx, "sendDate", e.target.value)}
                                            disabled={isReadOnly}
                                            style={{
                                              ...formInputStyle,
                                              width: "auto",
                                              minWidth: 0,
                                              maxWidth: "100%",
                                              padding: "2px 4px",
                                              fontSize: "var(--pma-text-xs, 10.5px)"
                                            }}
                                          />
                                        </div>
                                      </>
                                    )}
                                  </div>

                                  {/* Right: Days to pay & expected payment date inline */}
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                    <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                                      Days to pay:
                                    </label>
                                    <input
                                      type="number"
                                      placeholder="30"
                                      value={inv.days !== undefined && inv.days !== null ? inv.days : ""}
                                      onChange={(e) => updateInvoice(idx, "days", e.target.value)}
                                      disabled={isPaid || isAutoLocked || isReadOnly}
                                      title={isAutoLocked ? "Automatic placeholder. Convert to manual placeholder to edit." : (isPaid ? "Days to pay is determined once an invoice is marked as paid." : undefined)}
                                      style={{
                                        ...formInputStyle,
                                        width: "52px",
                                        padding: "2px 5px",
                                        fontSize: "var(--pma-text-sm, 11.5px)",
                                        textAlign: "center",
                                        background: (isPaid || isAutoLocked) ? "#f8fafc" : "#ffffff",
                                      }}
                                    />
                                    {calculatePaymentDate(inv.sendDate, inv.days) && (
                                      <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", whiteSpace: "normal" }}>
                                        Expected payment date: <strong style={{ color: "#0f172a" }}>{calculatePaymentDate(inv.sendDate, inv.days)}</strong>
                                      </span>
                                    )}
                                  </div>
                                </div>
                              )}

                              {editingJob.type === "Confirmed" && isRechargedActiveForJob(editingJob) && (() => {
                                const ofWhichNum = Math.max(0, parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0);
                                return (
                                  <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px dashed #cbd5e1", display: "flex", flexDirection: "column", gap: "6px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                      <label style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#475569", fontWeight: 600, whiteSpace: "nowrap" }}>
                                        Of which recharged ({currencySymbol}):
                                      </label>
                                      <input
                                        type="text"
                                        placeholder="0"
                                        value={inv.ofWhichRechgd || ""}
                                        onChange={(e) => updateInvoice(idx, "ofWhichRechgd", e.target.value)}
                                        disabled={isReadOnly}
                                        style={{
                                          ...formInputStyle,
                                          width: "95px",
                                          padding: "2px 6px",
                                          fontSize: "var(--pma-text-sm, 11px)",
                                          fontWeight: 600,
                                        }}
                                      />
                                    </div>
                                    {(ofWhichNum > 0 || Boolean(inv.costMonth)) && (
                                      <div>
                                        <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#475569", fontWeight: 600, marginBottom: "3px" }}>Cost month</div>
                                        <InvoiceCostMonthControl
                                          value={inv.costMonth || ""}
                                          onChange={(nextVal) => updateInvoice(idx, "costMonth", nextVal)}
                                          totalAmount={ofWhichNum}
                                          invoiceSentDate={inv.sendDate || ""}
                                          jobStartDate={editingJob.startDate || ""}
                                          currencySymbol={currencySymbol}
                                          disabled={isReadOnly}
                                          compact
                                        />
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}
                            </div>
                          </div>
                        );
                        };
                        if (!isRetainerItemsJob || !invPartition) {
                          return filteredGroupedInvs.map(renderInvoiceDisplayCard);
                        }
                        if (!retainerInvoicesShowAll && !bypassRetainerWindow && invPartition.monthGroups.length === 0 && invPartition.hiddenCount > 0) {
                          return (
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", padding: "6px 8px", background: "#f8fafc", border: "1px dashed #cbd5e1", borderRadius: "6px" }}>
                              No invoices in {invPartition.prevLabel} – {invPartition.nextLabel}
                            </div>
                          );
                        }
                        return invPartition.monthGroups.map((grp, groupIdx) => (
                          <React.Fragment key={`inv_grp_${grp.key}`}>
                            {renderMonthDivider(grp, groupIdx)}
                            {grp.items.map(({ item, displayIdx }) => renderInvoiceDisplayCard(item, displayIdx))}
                          </React.Fragment>
                        ));
                      })()}

                      {isRetainerItemsJob && !bypassRetainerWindow && invPartition && invPartition.hiddenCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setRetainerInvoicesShowAll((v) => !v)}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            padding: "5px 10px",
                            borderRadius: "6px",
                            border: "1px solid #e2e8f0",
                            background: "#f8fafc",
                            color: "#475569",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          {retainerInvoicesShowAll
                            ? `Show 3-month window (${invPartition.prevLabel} – ${invPartition.nextLabel})`
                            : `Show all ${invPartition.totalCount} invoices ${invPartition.hiddenSuffix}`}
                        </button>
                      )}

                      {/* Read-only live preview of placeholder invoice(s) to be created on save when extending a fixed retainer end date */}
                      {isPersistedEditingJob &&
                        editingJob?.type === "Confirmed" &&
                        String(editingJob?.projectRetainer || "").toLowerCase() === "retainer" &&
                        !editingJob?.isVariableRetainer &&
                        !editingJob?.isVariableRetainerSeries &&
                        !editingJob?.noEndDate &&
                        editingJob?.endDate &&
                        (() => {
                          const endDt = parseDate(editingJob.endDate);
                          if (!endDt || isNaN(endDt.getTime())) return null;
                          const invDates = (editingJob.invoices || [])
                            .map((i) => (i?.sendDate ? parseDate(i.sendDate) : null))
                            .filter((d) => d && !isNaN(d.getTime()))
                            .sort((a, b) => a.getTime() - b.getTime());
                          if (invDates.length === 0) return null;
                          const lastDt = invDates[invDates.length - 1];
                          const intervalMonths = editingJob.invoiceFrequency === "quarterly" ? 3 : 1;
                          const endMonthVal = endDt.getFullYear() * 12 + endDt.getMonth();
                          const lastMonthVal = lastDt.getFullYear() * 12 + lastDt.getMonth();
                          if (endMonthVal <= lastMonthVal) return null;
                          const sendDay = Math.min(28, Math.max(1, lastDt.getDate() || 28));
                          const monthlyFee = parseMoney(editingJob.revenue, thousandsSeparator) || 0;
                          const perPeriodAmt = Math.round(monthlyFee * intervalMonths * 100) / 100;
                          const projected = [];
                          for (let step = 1; step <= 18; step++) {
                            const targetFirst = new Date(lastDt.getFullYear(), lastDt.getMonth() + step * intervalMonths, 1);
                            const testVal = targetFirst.getFullYear() * 12 + targetFirst.getMonth();
                            if (testVal > endMonthVal) break;
                            const maxDay = new Date(targetFirst.getFullYear(), targetFirst.getMonth() + 1, 0).getDate();
                            const dt = new Date(targetFirst.getFullYear(), targetFirst.getMonth(), Math.min(sendDay, maxDay));
                            projected.push(dt);
                          }
                          if (projected.length === 0) return null;
                          return projected.map((dt, pIdx) => (
                            <div
                              key={`ret_preview_${pIdx}_${dt.getTime()}`}
                              style={{
                                border: "1px dashed #c084fc",
                                background: "#faf5ff",
                                borderRadius: "8px",
                                padding: "9px 12px",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                flexWrap: "wrap",
                                gap: "8px",
                                fontSize: "var(--pma-text-sm, 12px)",
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <span style={{ fontWeight: 700, color: "#7e22ce" }}>Placeholder (auto-created on save)</span>
                                <span style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)" }}>{toSheetDateFormat(dt)}</span>
                              </div>
                              <div style={{ fontWeight: 700, color: "#7e22ce", fontVariantNumeric: "tabular-nums" }}>
                                {`${currencySymbol}${formatSummaryNum(perPeriodAmt)}`}
                              </div>
                            </div>
                          ));
                        })()}

                      {!isReadOnly && !(isPipelineFixedRetainerModal && modalHasAnyNonEmptyInvs) && (
                        <button
                          type="button"
                          onClick={addInvoice}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: "6px",
                            padding: "8px 12px",
                            borderRadius: "6px",
                            border: "1px dashed #cbd5e1",
                            background: "#f8fafc",
                            color: "#475569",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                            marginTop: "2px",
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="12" y1="5" x2="12" y2="19" />
                            <line x1="5" y1="12" x2="19" y2="12" />
                          </svg>
                          Add invoice
                        </button>
                      )}
                    </div>
                                </>
                              )}

                    {deletePromptInvoice && (
                      <div
                        style={{
                          marginTop: "8px",
                          padding: "12px",
                          background: "#f8fafc",
                          border: "1px solid #e2e8f0",
                          borderRadius: "6px",
                        }}
                      >
                        <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a", marginBottom: "4px" }}>
                          Delete invoice from this job?
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginBottom: "10px", lineHeight: "1.4" }}>
                          Would you prefer to move this invoice to another job or create a new job for it instead?
                        </div>
                        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            onClick={() => setDeletePromptInvoice(null)}
                            style={{
                              padding: "5px 10px",
                              background: "#f1f5f9",
                              border: "1px solid #cbd5e1",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#334155",
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setMovingPromptInvoice(deletePromptInvoice);
                              setDeletePromptInvoice(null);
                            }}
                            style={{
                              padding: "5px 10px",
                              background: "#ffffff",
                              border: "1px solid #bfdbfe",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#1d4ed8",
                              fontWeight: "500",
                            }}
                          >
                            Move to a different job
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setNewJobFromInvoice(deletePromptInvoice);
                              setDeletePromptInvoice(null);
                            }}
                            style={{
                              padding: "5px 10px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#0f172a",
                              fontWeight: "500",
                            }}
                          >
                            Create new job
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              const promptInfo = deletePromptInvoice;
                              const invObj = promptInfo?.inv || {};
                              const cleanRefUpper = String(invObj.ref || "").trim().replace(/^#/, "").toUpperCase();
                              const isRealSyncedInv = Boolean(
                                hasAccounting &&
                                cleanRefUpper &&
                                !isPlaceholderInvoice(invObj.ref, invObj.status) &&
                                editingJob?.jobUuid
                              );
                              if (isRealSyncedInv && (promptInfo.isComposite || canAssignAccounting)) {
                                try {
                                  const res = await fetch("/api/portal/assign-job-items", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                      clientId,
                                      clientName,
                                      action: "batch_assign",
                                      itemType: "invoice",
                                      targetJob: {
                                        jobUuid: editingJob.jobUuid,
                                        rowNum: invObj.monthRowNumber || editingJob.rowNumber,
                                        client: editingJob.client || "",
                                        jobName: editingJob.jobName || "",
                                      },
                                      assignItems: [],
                                      unassignKeys: [invObj.ref],
                                    }),
                                  });
                                  const resData = await res.json().catch(() => ({}));
                                  if (!res.ok || !resData?.success) {
                                    const msg = resData?.error || "Failed to remove invoice from this job.";
                                    alert(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
                                    return;
                                  }
                                  const removeSet = new Set(Array.isArray(promptInfo.slotIndices) ? promptInfo.slotIndices : [promptInfo.idx]);
                                  setEditingJob((prev) => prev ? {
                                    ...prev,
                                    invoices: (prev.invoices || []).filter((cur, i) => {
                                      if (removeSet.has(i)) return false;
                                      if (promptInfo.isComposite && cleanRefUpper) {
                                        return String(cur?.ref || "").trim().replace(/^#/, "").toUpperCase() !== cleanRefUpper;
                                      }
                                      return true;
                                    }),
                                  } : prev);
                                  setDeletePromptInvoice(null);
                                  await onRefresh?.();
                                  return;
                                } catch (err) {
                                  const msg = err?.message || "Failed to remove invoice from this job.";
                                  alert(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
                                  return;
                                }
                              }
                              if (promptInfo?.isComposite || (Array.isArray(promptInfo?.slotIndices) && promptInfo.slotIndices.length > 1)) {
                                const removeSet = new Set(Array.isArray(promptInfo.slotIndices) ? promptInfo.slotIndices : [promptInfo.idx]);
                                setEditingJob((prev) => prev ? {
                                  ...prev,
                                  invoices: (prev.invoices || []).filter((cur, i) => {
                                    if (removeSet.has(i)) return false;
                                    if (cleanRefUpper) {
                                      return String(cur?.ref || "").trim().replace(/^#/, "").toUpperCase() !== cleanRefUpper;
                                    }
                                    return true;
                                  }),
                                } : prev);
                              } else {
                                removeInvoice(promptInfo.idx);
                              }
                              setDeletePromptInvoice(null);
                            }}
                            style={{
                              padding: "5px 10px",
                              background: "#fee2e2",
                              border: "1px solid #fecaca",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#b91c1c",
                              fontWeight: "600",
                            }}
                          >
                            Delete from job anyway
                          </button>
                        </div>
                      </div>
                    )}

                    {movingPromptInvoice && (
                      <div
                        style={{
                          marginTop: "8px",
                          padding: "12px",
                          background: "#f8fafc",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a" }}>
                            Move invoice {movingPromptInvoice.inv.ref ? (formatInvoiceRefForDisplay(String(movingPromptInvoice.inv.ref).replace(/^#/, ""), invoiceNumberFormatting || "Full") || String(movingPromptInvoice.inv.ref).replace(/^#/, "")) : `(invoice ${movingPromptInvoice.idx + 1})`} to another job
                          </div>
                          <button
                            type="button"
                            onClick={() => setMovingPromptInvoice(null)}
                            style={{ background: "transparent", border: "none", cursor: "pointer", fontSize: "var(--pma-text-lg, 16px)", color: "#94a3b8" }}
                          >
                            ×
                          </button>
                        </div>
                        <DeferredSearchInput
                          type="text"
                          placeholder="Search target job..."
                          value={moveJobSearch}
                          onChange={(e) => setMoveJobSearch(e.target.value)}
                          showClearButton
                          spinnerColor="#0047AB"
                          style={{
                            ...formInputStyle,
                            padding: "5px 8px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            marginBottom: "8px",
                            width: "100%",
                            boxSizing: "border-box",
                          }}
                        />
                        <div style={{ maxHeight: "150px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "5px", background: "#ffffff" }}>
                          {candidateTargetJobs.length === 0 ? (
                            <div style={{ padding: "10px", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", textAlign: "center" }}>
                              No matching jobs found
                            </div>
                          ) : (
                            candidateTargetJobs.map((j, i) => (
                              <div
                                key={j.id || i}
                                onClick={() => handleMoveInvoiceToTarget(j, movingPromptInvoice)}
                                style={{
                                  padding: "7px 10px",
                                  borderBottom: i < candidateTargetJobs.length - 1 ? "1px solid #f1f5f9" : "none",
                                  cursor: isMovingInvoice ? "wait" : "pointer",
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                }}
                                onMouseEnter={(e) => (e.currentTarget.style.background = "#f8fafc")}
                                onMouseLeave={(e) => (e.currentTarget.style.background = "#ffffff")}
                              >
                                <div>
                                  <div style={{ fontWeight: "600", color: "#1e293b" }}>{j.jobName}</div>
                                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                                    {formatClientNameDisplay(j.client)}{j.projectCode ? ` · ${j.projectCode}` : ""}
                                  </div>
                                </div>
                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#0284c7" }}>
                                  Select
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "8px" }}>
                          <button
                            type="button"
                            onClick={() => setMovingPromptInvoice(null)}
                            disabled={isMovingInvoice}
                            style={{
                              padding: "5px 10px",
                              background: "#f1f5f9",
                              border: "1px solid #cbd5e1",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#334155",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                            </>
                          )}
                        </div>

                        {/* Direct Expenses Section */}
                        {!hidePipelineDirectCostsSection && (
                          <div
                            style={{
                              marginTop: isPipelineModalJob ? "0.1rem" : "0.25rem",
                              borderTop: isPipelineModalJob ? "none" : "1px solid #e2e8f0",
                              paddingTop: isPipelineModalJob ? 0 : "0.75rem",
                            }}
                          >
                            {isPipelineModalJob ? (
                              <button
                                type="button"
                                onClick={() => setPipelineExpensesExpanded((v) => !v)}
                                aria-expanded={pipelineExpensesExpanded}
                                style={{
                                  width: "100%",
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  gap: "8px",
                                  padding: "5px 8px",
                                  borderRadius: "6px",
                                  border: pipelineExpensesExpanded ? "1px solid #dbeafe" : "1px solid transparent",
                                  background: pipelineExpensesExpanded ? "#f8fafc" : "transparent",
                                  cursor: "pointer",
                                  textAlign: "left",
                                  marginBottom: pipelineExpensesExpanded ? "0.5rem" : 0,
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                                  <svg
                                    width="12"
                                    height="12"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="#64748b"
                                    strokeWidth="2.2"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    style={{ transform: pipelineExpensesExpanded ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform 0.15s ease", flexShrink: 0 }}
                                  >
                                    <polyline points="6 9 12 15 18 9" />
                                  </svg>
                                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0047AB" }}>
                                    {editingJob?.isDualDirectCostsV2 ? modalDcHeading : "Direct costs"}
                                  </span>
                                  {modalHasRealOrManualExps && (
                                    <span
                                      style={{
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 600,
                                        padding: "1px 6px",
                                        borderRadius: "8px",
                                        background: "#fef3c7",
                                        color: "#92400e",
                                      }}
                                    >
                                      Customised
                                    </span>
                                  )}
                                  <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", fontWeight: 400 }}>
                                    {modalHasRealOrManualExps ? `· ${pipelineExpSummaryText}` : `· Auto-scheduled · ${pipelineExpSummaryText}`}
                                  </span>
                                </div>
                                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500, color: "#64748b", flexShrink: 0 }}>
                                  {pipelineExpensesExpanded ? "Hide" : "Show"}
                                </span>
                              </button>
                            ) : (
                              <div
                                style={{
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  flexWrap: "wrap",
                                  gap: "8px",
                                  marginBottom: "0.6rem",
                                }}
                              >
                                <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0047AB", display: "flex", alignItems: "center", gap: "8px" }}>
                                  <span>{modalDcHeading}</span>
                                  {hasAccounting && (
                                    <span
                                      title="Direct expenses are syncing with your accounting software."
                                      style={{
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: "normal",
                                        color: "#64748b",
                                        background: "#f1f5f9",
                                        padding: "2px 7px",
                                        borderRadius: "4px",
                                        border: "1px solid #e2e8f0",
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "5px",
                                      }}
                                    >
                                      <CrmSyncIcon size={11} color="#64748b" />
                                      <span>Syncing with accounting</span>
                                    </span>
                                  )}
                                </h4>
                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  {editingJob.isVariableRetainerSeries && Array.isArray(editingJob.varMonthForecasts) && editingJob.varMonthForecasts.length > 0 && (() => {
                                    const curYm = String(todayYmd || "").slice(0, 7);
                                    const curMonthEntry = editingJob.varMonthForecasts.find((mf) => mf.monthKey === curYm) || null;
                                    const curMonthId = curMonthEntry ? String(curMonthEntry.jobUuid || curMonthEntry.monthKey || curMonthEntry.rowNumber || "") : "";
                                    const isCurActive = Boolean(curMonthId && String(varItemMonthFilter) === curMonthId);
                                    return (
                                      <>
                                        {curMonthEntry && (
                                          <button
                                            type="button"
                                            onClick={() => setVarItemMonthFilter(isCurActive ? "all" : curMonthId)}
                                            style={{
                                              padding: "3px 8px",
                                              borderRadius: "5px",
                                              border: isCurActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                                              background: isCurActive ? "#eff6ff" : "#ffffff",
                                              color: isCurActive ? "#0047AB" : "#475569",
                                              fontSize: "var(--pma-text-xs, 11px)",
                                              fontWeight: 600,
                                              cursor: "pointer",
                                            }}
                                          >
                                            {isCurActive ? "All months" : "Current month"}
                                          </button>
                                        )}
                                        <select
                                          value={varItemMonthFilter}
                                          onChange={(e) => setVarItemMonthFilter(e.target.value)}
                                          disabled={false}
                                          aria-label="Filter direct expenses by month"
                                          style={{
                                            ...formSelectStyle,
                                            width: "auto",
                                            minWidth: "125px",
                                            padding: "3px 8px",
                                            fontSize: "var(--pma-text-sm, 11.5px)",
                                            fontWeight: 600,
                                          }}
                                        >
                                          <option value="all">All months</option>
                                          {editingJob.varMonthForecasts.map((mf) => {
                                            const mfId = String(mf.jobUuid || mf.monthKey || mf.rowNumber || "");
                                            return (
                                              <option key={mfId} value={mfId}>
                                                {mf.monthLabel}
                                              </option>
                                            );
                                          })}
                                        </select>
                                      </>
                                    );
                                  })()}
                                  {isRetainerItemsJob && !bypassRetainerWindow && expPartition && expPartition.hiddenCount > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setRetainerExpensesShowAll((v) => !v)}
                                      style={{
                                        background: retainerExpensesShowAll ? "#eff6ff" : "#f8fafc",
                                        border: `1px solid ${retainerExpensesShowAll ? "#bfdbfe" : "#cbd5e1"}`,
                                        color: retainerExpensesShowAll ? "#0047AB" : "#475569",
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: 600,
                                        padding: "4px 9px",
                                        borderRadius: "5px",
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {retainerExpensesShowAll ? "Show 3-month window" : `Show all (${expPartition.totalCount})`}
                                    </button>
                                  )}
                                  {!isReadOnly && canAssignAccounting && hasAccounting && editingJob.type === "Confirmed" && (
                                    <button
                                      type="button"
                                      onClick={() => isPersistedEditingJob && setAssignModalType("directCost")}
                                      disabled={!isPersistedEditingJob}
                                      title={!isPersistedEditingJob ? "Save this job first to assign direct costs" : "Assign or reassign direct costs from accounting"}
                                      style={{
                                        background: isPersistedEditingJob ? "#eff6ff" : "#f1f5f9",
                                        border: `1px solid ${isPersistedEditingJob ? "#bfdbfe" : "#e2e8f0"}`,
                                        color: isPersistedEditingJob ? "#1d4ed8" : "#94a3b8",
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: 700,
                                        padding: "4px 10px",
                                        borderRadius: "5px",
                                        cursor: isPersistedEditingJob ? "pointer" : "not-allowed",
                                      }}
                                    >
                                      Assign direct cost
                                    </button>
                                  )}
                                </div>
                              </div>
                            )}

                            {(!isPipelineModalJob || pipelineExpensesExpanded) && (
                              <>
                                {isSysAdmin &&
                                  isPipelineModalJob &&
                                  String(sheetBridgeMode || "live").toLowerCase() !== "off" &&
                                  (editingJob?.directExpenses || []).filter((it) => it && !it._deleted && (String(it.appId || "").trim() || String(it.desc || "").trim() || parseFloat(String(it.amount || "").replace(/[£$€,\s]/g, "")) > 0)).length > 3 && (
                                    <div
                                      style={{
                                        marginBottom: "8px",
                                        padding: "7px 10px",
                                        borderRadius: "6px",
                                        background: "#fffbeb",
                                        border: "1px solid #fde68a",
                                        color: "#92400e",
                                        fontSize: "var(--pma-text-xs, 11.5px)",
                                        lineHeight: 1.4,
                                      }}
                                    >
                                      Pulse includes all {(editingJob?.directExpenses || []).filter((it) => it && !it._deleted && (String(it.appId || "").trim() || String(it.desc || "").trim() || parseFloat(String(it.amount || "").replace(/[£$€,\s]/g, "")) > 0)).length} pipeline direct costs in cash flow and VAT. Paired Google Sheets only display the first 3 direct costs per pipeline row.
                                    </div>
                                  )}
                                {isPipelineModalJob && renderRecurrenceBanner()}
                                {showPipelineAutoExpCard ? (
                                  <div
                                    style={{
                                      background: "#f8fafc",
                                      border: "1px solid #cbd5e1",
                                      borderRadius: "8px",
                                      padding: "10px 12px",
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: "8px",
                                    }}
                                  >
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                        <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                                          Auto-scheduled forecast
                                        </span>
                                        {hasCopiedExpDefaults && (
                                          <span
                                            style={{
                                              fontSize: "var(--pma-text-2xs, 10.5px)",
                                              fontWeight: 600,
                                              padding: "1px 7px",
                                              borderRadius: "10px",
                                              background: "#dbeafe",
                                              color: "#1e40af",
                                            }}
                                          >
                                            Copied from source
                                          </span>
                                        )}
                                      </div>
                                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
                                        {formatGBP(effectiveModalDirectCostsNum)}{isPipelineFixedRetainerModal ? " / month" : ""}
                                      </span>
                                    </div>
                                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                                      {isPipelineFixedRetainerModal
                                        ? `Monthly on day ${effExpDay}`
                                        : `Project schedule rule: ${clientPlaceholderDefaults.expenseLogicMode}`}
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                        <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: 600 }}>
                                          Direct cost VAT
                                        </label>
                                        <select
                                          disabled={isReadOnly}
                                          value={effExpVat}
                                          onChange={(e) => updateInheritedPlaceholderField({ directCostVat: e.target.value })}
                                          style={{ ...formSelectStyle, width: "auto", padding: "3px 8px", fontSize: "var(--pma-text-sm, 11.5px)" }}
                                        >
                                          <option value="Yes">Yes</option>
                                          <option value="No">No</option>
                                        </select>
                                      </div>
                                      {isPipelineFixedRetainerModal && (
                                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                          <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: 600 }}>
                                            Received day (1–28)
                                          </label>
                                          <input
                                            type="number"
                                            min="1"
                                            max="28"
                                            disabled={isReadOnly}
                                            value={effExpDay}
                                            onChange={(e) => {
                                              const raw = parseInt(e.target.value, 10);
                                              if (!Number.isNaN(raw)) {
                                                updateInheritedPlaceholderField({ expenseRecDay: Math.min(28, Math.max(1, raw)) });
                                              }
                                            }}
                                            style={{ ...formInputStyle, width: "64px", padding: "3px 6px", fontSize: "var(--pma-text-sm, 11.5px)", textAlign: "center" }}
                                          />
                                        </div>
                                      )}
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                        <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: 600 }}>
                                          Days to pay
                                        </label>
                                        <input
                                          type="number"
                                          min="0"
                                          max="365"
                                          disabled={isReadOnly}
                                          value={effExpDays}
                                          onChange={(e) => {
                                            const raw = parseInt(e.target.value, 10);
                                            if (!Number.isNaN(raw)) {
                                              updateInheritedPlaceholderField({ expenseDaysToPay: Math.min(365, Math.max(0, raw)) });
                                            }
                                          }}
                                          style={{ ...formInputStyle, width: "64px", padding: "3px 6px", fontSize: "var(--pma-text-sm, 11.5px)", textAlign: "center" }}
                                        />
                                      </div>
                                      {!isPipelineFixedRetainerModal && !isReadOnly && (
                                        <button
                                          type="button"
                                          onClick={() => setPipelineCustomExpensesMode(true)}
                                          style={{
                                            marginLeft: "auto",
                                            padding: "4px 10px",
                                            borderRadius: "5px",
                                            border: "1px solid #cbd5e1",
                                            background: "#ffffff",
                                            color: "#334155",
                                            fontSize: "var(--pma-text-xs, 11px)",
                                            fontWeight: 600,
                                            cursor: "pointer",
                                          }}
                                        >
                                          Add custom direct costs
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                ) : (
                                  <>
                                    {!isPipelineFixedRetainerModal && isPipelineModalJob && !modalHasAnyNonEmptyExps && pipelineCustomExpensesMode && !isReadOnly && (
                                      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: "6px" }}>
                                        <button
                                          type="button"
                                          onClick={() => setPipelineCustomExpensesMode(false)}
                                          style={{
                                            padding: "3px 9px",
                                            borderRadius: "5px",
                                            border: "1px solid #cbd5e1",
                                            background: "#f8fafc",
                                            color: "#475569",
                                            fontSize: "var(--pma-text-xs, 11px)",
                                            fontWeight: 600,
                                            cursor: "pointer",
                                          }}
                                        >
                                          Use automatic schedule
                                        </button>
                                      </div>
                                    )}
                                    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                      {(() => {
                        const renderExpenseDisplayCard = (exp, displayIdx) => {
                        if (exp.isComposite) {
                          const isActual = Boolean(
                            hasAccounting &&
                            !isPlaceholderExpense(exp.appId, exp.desc, exp.status) &&
                            exp.appId &&
                            String(exp.appId).trim() !== ""
                          );
                          const compMonthLabel = exp.paidTranches?.[0]?.monthLabel || exp.balanceTranche?.monthLabel || "";
                          return (
                            <div
                              key={`comp_exp_${exp.appId || exp.desc || displayIdx}`}
                              style={{
                                background: "#ffffff",
                                border: "1px solid #bfdbfe",
                                borderRadius: "8px",
                                padding: "7px 10px",
                                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.04)",
                                display: "flex",
                                flexDirection: "column",
                                gap: "5px",
                              }}
                            >
                              {/* Header */}
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  <span style={{ fontWeight: 700, fontSize: "var(--pma-text-base, 13px)", color: "#0047AB" }}>
                                    {exp.desc || "Expense"}
                                  </span>
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      background: exp.isFullyPaid ? "#dcfce7" : "#eff6ff",
                                      color: exp.isFullyPaid ? "#166534" : "#1d4ed8",
                                      border: exp.isFullyPaid ? "1px solid #bbf7d0" : "1px solid #bfdbfe",
                                      borderRadius: "10px",
                                      padding: "1px 7px",
                                    }}
                                  >
                                    {exp.isFullyPaid ? `Paid in full (${exp.paidTranches.length} payments)` : `Part-paid (${exp.percentPaid.toFixed(1)}% paid)`}
                                  </span>
                                  {editingJob.isVariableRetainerSeries && compMonthLabel && (
                                    <span
                                      style={{
                                        fontSize: "var(--pma-text-2xs, 10px)",
                                        fontWeight: 600,
                                        background: "#f0f9ff",
                                        color: "#0369a1",
                                        border: "1px solid #bae6fd",
                                        borderRadius: "10px",
                                        padding: "1px 7px",
                                      }}
                                    >
                                      {compMonthLabel}
                                    </span>
                                  )}
                                  {isActual && (
                                    <span
                                      title="Synced from accounting software"
                                      style={{ display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}
                                    >
                                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                      </svg>
                                      <span>Synced</span>
                                    </span>
                                  )}
                                  {(exp.appId || exp.desc) && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setViewingExpenseDetails({
                                          expenseId: exp.appId || "",
                                          description: exp.desc || "",
                                          clientId,
                                          clientName,
                                          surface: "portal",
                                          fallbackSummary: {
                                            client: editingJob.client || "",
                                            jobName: editingJob.jobName || "",
                                            description: exp.desc || "",
                                            amount: Number(exp.totalAmount) || 0,
                                            date: exp.paidTranches?.[0]?.recDate || "",
                                            status: exp.isFullyPaid ? "Paid" : "Part-paid",
                                          },
                                        })
                                      }
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "5px",
                                        border: "1px solid #cbd5e1",
                                        background: "#ffffff",
                                        color: "#475569",
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                      }}
                                    >
                                      View details
                                    </button>
                                  )}
                                  {onNavigateToDirectCost && isPersistedEditingJob && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const rawExpDesc = String(exp.desc || "").trim();
                                        const isGenericPh = /^(?:placeholder|place-exp|manual-exp)/i.test(rawExpDesc);
                                        const qVal = (!isGenericPh && rawExpDesc) || editingJob.jobName || "";
                                        setEditingJob(null);
                                        onNavigateToDirectCost(qVal);
                                      }}
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "5px",
                                        border: "1px solid #bfdbfe",
                                        background: "#eff6ff",
                                        color: "#0047AB",
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {modalRouteToPt ? "View in pass-through costs →" : "View in contractors →"}
                                    </button>
                                  )}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                  {isPersistedEditingJob && (() => {
                                    const compIdx = exp.paidTranches?.[0]?.originalIndex ?? exp.balanceTranche?.originalIndex ?? 0;
                                    const matchedList = editingJobChildMatches.expenseMatched.get(compIdx) || [];
                                    const directKey = buildJobExpenseNoteKey(editingJob, exp, compIdx + 1);
                                    const primaryMatchKey = matchedList[0]?.entityKey || directKey;
                                    const expSum = getEntitySummary(primaryMatchKey) || (matchedList.length > 0 ? {
                                      count: matchedList.length,
                                      openNotifyCount: matchedList.filter((m) => m.notifyManager && m.status === "open").length,
                                      unreadReplyCount: matchedList.filter((m) => m.clientUnreadReply).length,
                                      latestSnippet: matchedList[0]?.body || "",
                                    } : null);
                                    const jobKey = buildJobNoteKey(editingJob);
                                    return (
                                      <PulseNoteTrigger
                                        variant="inline"
                                        label=""
                                        count={expSum?.count || 0}
                                        openNotifyCount={expSum?.openNotifyCount || 0}
                                        unreadReplyCount={expSum?.unreadReplyCount || 0}
                                        latestSnippet={expSum?.latestSnippet || ""}
                                        onClick={() =>
                                          openNotes({
                                            scopeType: "entity",
                                            entityType: "job_expense",
                                            entityKey: primaryMatchKey,
                                            parentEntityKey: jobKey,
                                            entityLabel: buildJobExpenseNoteLabel(editingJob, exp, compIdx + 1, currencySymbol),
                                            drawerTitle: "Direct expense notes",
                                            contextMeta: {
                                              jobKey,
                                              slotNum: compIdx + 1,
                                              appId: exp.appId || "",
                                              desc: exp.desc || "",
                                              amount: normalizeAmountFingerprint(exp.totalAmount),
                                              recDate: normalizeDateFingerprint(exp.paidTranches?.[0]?.recDate || ""),
                                            },
                                          })
                                        }
                                      />
                                    );
                                  })()}
                                  <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                                    Total: {currencySymbol}{formatSummaryNum(exp.totalAmount)}
                                  </div>
                                  {!isReadOnly && canAssignAccounting && (() => {
                                    const compIdx = exp.paidTranches?.[0]?.originalIndex ?? exp.balanceTranche?.originalIndex ?? 0;
                                    const firstSlot = (editingJob.directExpenses || [])[compIdx] || {};
                                    const slotIndices = [
                                      ...(exp.paidTranches || []).map((t) => t.originalIndex),
                                      ...(exp.balanceTranche ? [exp.balanceTranche.originalIndex] : []),
                                    ].filter((n) => Number.isInteger(n));
                                    return (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setDeletePromptExpense({
                                            idx: compIdx,
                                            exp: {
                                              ...firstSlot,
                                              appId: exp.appId || firstSlot.appId,
                                              desc: exp.desc || firstSlot.desc,
                                              amount: String(exp.totalAmount),
                                            },
                                            isComposite: true,
                                            slotIndices,
                                          });
                                          setMovingPromptExpense(null);
                                        }}
                                        title="Move or remove direct cost from this job"
                                        style={{
                                          background: "transparent",
                                          border: "none",
                                          color: "#94a3b8",
                                          cursor: "pointer",
                                          fontSize: "var(--pma-text-md, 14px)",
                                          padding: "2px",
                                          display: "flex",
                                          alignItems: "center",
                                        }}
                                        onMouseEnter={(e) => { e.currentTarget.style.color = "#ef4444"; }}
                                        onMouseLeave={(e) => { e.currentTarget.style.color = "#94a3b8"; }}
                                      >
                                        ✕
                                      </button>
                                    );
                                  })()}
                                </div>
                              </div>

                              {/* Progress Bar (part-paid only) */}
                              {!exp.isFullyPaid && (
                                <div style={{ width: "100%", height: "5px", background: "#f1f5f9", borderRadius: "3px", overflow: "hidden", display: "flex" }}>
                                  <div
                                    style={{
                                      width: `${Math.min(100, Math.max(0, exp.percentPaid))}%`,
                                      background: "#10b981",
                                      borderRadius: "3px 0 0 3px",
                                      transition: "width 0.3s ease",
                                    }}
                                    title={`Paid: ${currencySymbol}${formatSummaryNum(exp.paidAmount)}`}
                                  />
                                </div>
                              )}

                              {/* Compact Tranches Strip */}
                              {exp.isFullyPaid ? (
                                <div style={{ display: "flex", flexDirection: "column", gap: "4px", background: "#f8fafc", padding: "5px 8px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                  {exp.paidTranches.map((t, tIdx) => {
                                    const tPaidDate = resolvePaidDateLabel(t.recDate, t.days, t.paidDate || "");
                                    return (
                                      <div key={tIdx} style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#166534" }}>
                                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#166534" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                            <polyline points="20 6 9 17 4 12" />
                                          </svg>
                                          Payment {tIdx + 1}
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                          {currencySymbol}{formatSummaryNum(parseMoney(t.amount, thousandsSeparator))}
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>Received: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(t.recDate) || "-"}</strong></span>
                                        {tPaidDate && (
                                          <>
                                            <span style={{ color: "#cbd5e1" }}>·</span>
                                            <span style={{ color: "#64748b" }}>Paid: <strong style={{ color: "#166534", fontWeight: 600 }}>{tPaidDate}</strong></span>
                                          </>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : (
                                <div style={{ display: "flex", flexDirection: "column", gap: "5px", background: "#f8fafc", padding: "5px 8px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                  {(() => {
                                    const firstP = exp.paidTranches[0];
                                    const pPaidDate = resolvePaidDateLabel(firstP?.recDate, firstP?.days, firstP?.paidDate || "");
                                    return (
                                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#166534" }}>
                                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#166534" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                            <polyline points="20 6 9 17 4 12" />
                                          </svg>
                                          Payment settled
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ fontWeight: 600, color: "#0f172a" }}>{currencySymbol}{formatSummaryNum(exp.paidAmount)}</span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>Received: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(firstP?.recDate) || "-"}</strong></span>
                                        {pPaidDate && (
                                          <>
                                            <span style={{ color: "#cbd5e1" }}>·</span>
                                            <span style={{ color: "#64748b" }}>Paid: <strong style={{ color: "#166534", fontWeight: 600 }}>{pPaidDate}</strong></span>
                                          </>
                                        )}
                                      </div>
                                    );
                                  })()}
                                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)", paddingTop: "3px", borderTop: "1px dashed #e2e8f0" }}>
                                    <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 8px" }}>
                                      <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#b45309" }}>
                                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#b45309" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                          <circle cx="12" cy="12" r="10" />
                                          <polyline points="12 6 12 12 16 14" />
                                        </svg>
                                        Remaining balance
                                      </span>
                                      <span style={{ color: "#cbd5e1" }}>·</span>
                                      <span style={{ fontWeight: 600, color: "#b45309" }}>{currencySymbol}{formatSummaryNum(exp.balanceAmount)}</span>
                                    </div>
                                    {exp.balanceTranche ? (
                                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                        <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                                          Days to pay:
                                        </label>
                                        <input
                                          type="number"
                                          value={exp.balanceTranche.days !== undefined && exp.balanceTranche.days !== null ? exp.balanceTranche.days : ""}
                                          onChange={(e) => updateExpense(exp.balanceTranche.originalIndex, "days", e.target.value)}
                                          disabled={isReadOnly}
                                          style={{
                                            ...formInputStyle,
                                            width: "55px",
                                            padding: "2px 5px",
                                            fontSize: "var(--pma-text-sm, 11px)",
                                            textAlign: "center",
                                            background: "#ffffff",
                                          }}
                                        />
                                        {calculatePaymentDate(exp.balanceTranche.recDate, exp.balanceTranche.days) && (
                                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", whiteSpace: "normal" }}>
                                            Expected payment date: <strong style={{ color: "#0f172a" }}>{calculatePaymentDate(exp.balanceTranche.recDate, exp.balanceTranche.days)}</strong>
                                          </span>
                                        )}
                                      </div>
                                    ) : (
                                      <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", marginTop: "2px" }}>Fully paid</div>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        }

                        const idx = exp.originalIndex;
                        const isPlaceholder = isPlaceholderExpense(exp.appId, exp.desc, exp.status);
                        const isAuto = isPlaceholder && (isAutoPlaceholder(exp.appId) || (!String(exp.appId || "").trim() && /^placeholder/i.test(String(exp.desc || "").trim())));
                        const isActual = Boolean(
                          hasAccounting &&
                          !isPlaceholder &&
                          exp.appId &&
                          String(exp.appId).trim() !== ""
                        );
                        const isAutoLocked = isPlaceholder && isAuto;
                        const isFieldLocked = isActual || isAutoLocked;
                        const currentStatus = canonicalizeExpenseStatus(exp.status);
                        const isPaid = currentStatus === "Paid" || currentStatus === "Part-paid (paid)";
                        const fieldLockTitle = isAutoLocked
                          ? "Automatic placeholder. Convert to manual placeholder to edit."
                          : isActual
                            ? "Synced from accounting software. To modify description, amount, VAT, or date, update directly in your accounting software."
                            : undefined;

                        const pillStyle = getStatusPill(currentStatus);

                        return (
                          <div
                            key={idx}
                            style={{
                              background: "#ffffff",
                              border: "1px solid #bfdbfe",
                              borderRadius: "8px",
                              padding: "7px 10px",
                              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.04)",
                              display: "flex",
                              flexDirection: "column",
                              gap: "5px",
                            }}
                          >
                            {/* Top Bar: Description / Placeholder + Status Badge + VAT + Synced + Total + Delete */}
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                {isPlaceholder ? (
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                    <PlaceholderPill
                                      isAuto={isAuto}
                                      disabled={isReadOnly}
                                      onToggle={(targetAuto) => {
                                        if (targetAuto) {
                                          updateExpense(idx, "appId", generatePlaceholderExpenseId(exp.recDate));
                                        } else {
                                          updateExpense(idx, "appId", "");
                                          if (/^placeholder/i.test(String(exp.desc || "").trim())) {
                                            updateExpense(idx, "desc", "");
                                          }
                                        }
                                      }}
                                    />
                                    <input
                                      type="text"
                                      placeholder="Description / supplier"
                                      value={exp.desc || ""}
                                      onChange={(e) => updateExpense(idx, "desc", e.target.value)}
                                      disabled={isFieldLocked || isReadOnly}
                                      title={fieldLockTitle}
                                      style={{
                                        ...formInputStyle,
                                        width: "160px",
                                        maxWidth: "100%",
                                        minWidth: 0,
                                        padding: "2px 6px",
                                        fontSize: "var(--pma-text-sm, 12px)",
                                        fontWeight: 600,
                                        color: "#0047AB",
                                        ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                                      }}
                                    />
                                  </div>
                                ) : isFieldLocked && exp.desc ? (
                                  <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0047AB" }}>
                                    {exp.desc}
                                  </span>
                                ) : (
                                  <input
                                    type="text"
                                    placeholder="Description / supplier"
                                    value={exp.desc || ""}
                                    onChange={(e) => updateExpense(idx, "desc", e.target.value)}
                                    disabled={isFieldLocked || isReadOnly}
                                    title={fieldLockTitle}
                                    style={{
                                      ...formInputStyle,
                                      width: "160px",
                                      maxWidth: "100%",
                                      minWidth: 0,
                                      padding: "2px 6px",
                                      fontSize: "var(--pma-text-sm, 12px)",
                                      fontWeight: 600,
                                      color: "#0047AB",
                                      ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                                    }}
                                  />
                                )}

                                {/* Status Badge */}
                                {!isPlaceholder && (
                                  isFieldLocked ? (
                                    <span
                                      style={{
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        padding: "2px 8px",
                                        borderRadius: "12px",
                                        fontWeight: 600,
                                        ...pillStyle
                                      }}
                                    >
                                      {currentStatus || "Draft"}
                                    </span>
                                  ) : (
                                    <select
                                      value={currentStatus}
                                      onChange={(e) => updateExpense(idx, "status", e.target.value)}
                                      disabled={isReadOnly}
                                      title={fieldLockTitle}
                                      style={{
                                        fontSize: "var(--pma-text-sm, 11px)",
                                        fontWeight: 600,
                                        padding: "2px 8px",
                                        borderRadius: "12px",
                                        border: pillStyle.border || "1px solid #cbd5e1",
                                        background: pillStyle.background || "#f8fafc",
                                        color: pillStyle.color || "#334155",
                                        cursor: "pointer"
                                      }}
                                    >
                                      <option value="">Status...</option>
                                      {EXPENSE_STATUS_OPTIONS.map((st) => (
                                        <option key={st} value={st}>{st}</option>
                                      ))}
                                      {currentStatus && !EXPENSE_STATUS_OPTIONS.includes(currentStatus) && (
                                        <option value={currentStatus}>{currentStatus}</option>
                                      )}
                                    </select>
                                  )
                                )}

                                {/* VAT Selector / Pill */}
                                {isFieldLocked ? (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", background: "#f1f5f9", padding: "1px 6px", borderRadius: "4px", border: "1px solid #e2e8f0" }}>
                                    VAT: {exp.vat || "Yes"}
                                  </span>
                                ) : (
                                  <select
                                    value={exp.vat || "Yes"}
                                    onChange={(e) => updateExpense(idx, "vat", e.target.value)}
                                    disabled={isReadOnly}
                                    title={fieldLockTitle || (isActual ? "VAT treatment is determined upstream in your accounting software." : undefined)}
                                    style={{
                                      fontSize: "var(--pma-text-xs, 10px)",
                                      padding: "2px 6px",
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      background: "#f8fafc",
                                      color: "#475569",
                                      cursor: "pointer"
                                    }}
                                  >
                                    <option value="Yes">VAT: Yes</option>
                                    <option value="No">VAT: No</option>
                                  </select>
                                )}

                                {hasAccounting && isActual && (
                                  <span
                                    title="Synced from accounting software"
                                    style={{ display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}
                                  >
                                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                    </svg>
                                    <span>Synced</span>
                                  </span>
                                )}
                                {!isPlaceholder && (exp.appId || exp.desc) && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setViewingExpenseDetails({
                                        expenseId: exp.appId || "",
                                        description: exp.desc || "",
                                        clientId,
                                        clientName,
                                        surface: "portal",
                                        fallbackSummary: {
                                          client: editingJob.client || "",
                                          jobName: editingJob.jobName || "",
                                          description: exp.desc || "",
                                          amount: parseMoney(exp.amount, thousandsSeparator),
                                          date: exp.recDate || "",
                                          dueDate: calculatePaymentDate(exp.recDate, exp.days) || "",
                                          status: currentStatus || "",
                                        },
                                      })
                                    }
                                    style={{
                                      padding: "2px 7px",
                                      borderRadius: "5px",
                                      border: "1px solid #cbd5e1",
                                      background: "#ffffff",
                                      color: "#475569",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                    }}
                                  >
                                    View details
                                  </button>
                                )}
                                {onNavigateToDirectCost && isPersistedEditingJob && (exp.desc || exp.appId || exp.amount) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const rawExpDesc = String(exp.desc || "").trim();
                                      const isGenericPh = /^(?:placeholder|place-exp|manual-exp)/i.test(rawExpDesc);
                                      const qVal = (!isGenericPh && rawExpDesc) || editingJob.jobName || "";
                                      setEditingJob(null);
                                      onNavigateToDirectCost(qVal);
                                    }}
                                    style={{
                                      padding: "2px 7px",
                                      borderRadius: "5px",
                                      border: "1px solid #bfdbfe",
                                      background: "#eff6ff",
                                      color: "#0047AB",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {modalRouteToPt ? "View in pass-through costs →" : "View in contractors →"}
                                  </button>
                                )}
                                {editingJob.isVariableRetainerSeries && Array.isArray(editingJob.varMonthForecasts) && editingJob.varMonthForecasts.length > 0 && (
                                  <select
                                    value={String(exp.monthJobUuid || exp.monthKey || exp.monthRowNumber || "")}
                                    disabled={isReadOnly || isActual}
                                    title={isActual ? "Synced from accounting software" : "Month for this direct cost"}
                                    onChange={(e) => {
                                      const picked = editingJob.varMonthForecasts.find(
                                        (m) => String(m.jobUuid || m.monthKey || m.rowNumber || "") === e.target.value
                                      );
                                      if (!picked) return;
                                      setEditingJob((prev) => {
                                        if (!prev) return prev;
                                        const nextExps = [...(prev.directExpenses || [])];
                                        nextExps[idx] = {
                                          ...nextExps[idx],
                                          monthRowNumber: picked.rowNumber,
                                          monthJobUuid: picked.jobUuid || null,
                                          monthKey: picked.monthKey,
                                          monthLabel: picked.monthLabel,
                                        };
                                        return { ...prev, directExpenses: nextExps };
                                      });
                                    }}
                                    style={{
                                      fontSize: "var(--pma-text-xs, 10.5px)",
                                      fontWeight: 600,
                                      padding: "2px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #bae6fd",
                                      background: "#f0f9ff",
                                      color: "#0369a1",
                                      cursor: (isReadOnly || isActual) ? "not-allowed" : "pointer",
                                    }}
                                  >
                                    {editingJob.varMonthForecasts.map((mf) => {
                                      const mfId = String(mf.jobUuid || mf.monthKey || mf.rowNumber || "");
                                      return (
                                        <option key={mfId} value={mfId}>
                                          {mf.monthLabel}
                                        </option>
                                      );
                                    })}
                                  </select>
                                )}
                              </div>

                              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                                {isPersistedEditingJob && (() => {
                                  const matchedList = editingJobChildMatches.expenseMatched.get(idx) || [];
                                  const directKey = buildJobExpenseNoteKey(editingJob, exp, idx + 1);
                                  const primaryMatchKey = matchedList[0]?.entityKey || directKey;
                                  const expSum = getEntitySummary(primaryMatchKey) || (matchedList.length > 0 ? {
                                    count: matchedList.length,
                                    openNotifyCount: matchedList.filter((m) => m.notifyManager && m.status === "open").length,
                                    unreadReplyCount: matchedList.filter((m) => m.clientUnreadReply).length,
                                    latestSnippet: matchedList[0]?.body || "",
                                  } : null);
                                  const jobKey = buildJobNoteKey(editingJob);
                                  return (
                                    <PulseNoteTrigger
                                      variant="inline"
                                      label=""
                                      count={expSum?.count || 0}
                                      openNotifyCount={expSum?.openNotifyCount || 0}
                                      unreadReplyCount={expSum?.unreadReplyCount || 0}
                                      latestSnippet={expSum?.latestSnippet || ""}
                                      onClick={() =>
                                        openNotes({
                                          scopeType: "entity",
                                          entityType: "job_expense",
                                          entityKey: primaryMatchKey,
                                          parentEntityKey: jobKey,
                                          entityLabel: buildJobExpenseNoteLabel(editingJob, exp, idx + 1, currencySymbol),
                                          drawerTitle: "Direct expense notes",
                                          contextMeta: {
                                            jobKey,
                                            slotNum: idx + 1,
                                            appId: exp.appId || "",
                                            desc: exp.desc || "",
                                            amount: normalizeAmountFingerprint(exp.amount),
                                            recDate: normalizeDateFingerprint(exp.recDate),
                                          },
                                        })
                                      }
                                    />
                                  );
                                })()}
                                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                                  Total: {currencySymbol}{formatSummaryNum(parseMoney(exp.amount, thousandsSeparator))}
                                </div>
                                {Boolean(editingJob?.useDirectContractorCosts && editingJob?.useDirectPassthroughCosts) && (
                                  <select
                                    aria-label="Direct cost category"
                                    disabled={isReadOnly}
                                    value={exp.costCategory || "contractor"}
                                    onChange={(e) => updateExpense(idx, "costCategory", e.target.value)}
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 11px)",
                                      fontWeight: 600,
                                      padding: "2px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #cbd5e1",
                                      background: isReadOnly ? "#f1f5f9" : "#ffffff",
                                      color: "#334155",
                                      cursor: isReadOnly ? "not-allowed" : "pointer",
                                    }}
                                  >
                                    <option value="contractor">Contractor</option>
                                    <option value="passthrough">Pass-through</option>
                                  </select>
                                )}
                                {!isReadOnly && (!isActual || canAssignAccounting) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (isActual || exp.desc || exp.amount || exp.appId) {
                                        setDeletePromptExpense({ idx, exp, isComposite: false });
                                        setMovingPromptExpense(null);
                                      } else {
                                        removeExpense(idx);
                                      }
                                    }}
                                    title={isActual ? "Move or unassign direct cost from this job" : "Move or remove direct cost"}
                                    style={{
                                      background: "transparent",
                                      border: "none",
                                      color: "#94a3b8",
                                      cursor: "pointer",
                                      fontSize: "var(--pma-text-md, 14px)",
                                      padding: "2px",
                                      display: "flex",
                                      alignItems: "center",
                                    }}
                                    onMouseEnter={(e) => { e.currentTarget.style.color = "#ef4444"; }}
                                    onMouseLeave={(e) => { e.currentTarget.style.color = "#94a3b8"; }}
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            </div>

                            {/* Inner Compact Single-Line Details Strip */}
                            <div style={{ background: "#f8fafc", padding: "5px 8px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                              {isPaid ? (() => {
                                const paidDateStr = resolvePaidDateLabel(exp.recDate, exp.days, exp.paidDate || "");
                                return (
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                    <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontWeight: 700, color: "#166534" }}>
                                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#166534" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                        <polyline points="20 6 9 17 4 12" />
                                      </svg>
                                      Payment settled
                                    </span>
                                    <span style={{ color: "#cbd5e1" }}>·</span>
                                    <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                      {currencySymbol}{formatSummaryNum(parseMoney(exp.amount, thousandsSeparator))}
                                    </span>
                                    <span style={{ color: "#cbd5e1" }}>·</span>
                                    <span style={{ color: "#64748b" }}>
                                      Received: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(exp.recDate) || "-"}</strong>
                                    </span>
                                    {paidDateStr && (
                                      <>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>
                                          Paid: <strong style={{ color: "#166534", fontWeight: 600 }}>{paidDateStr}</strong>
                                        </span>
                                      </>
                                    )}
                                  </div>
                                );
                              })() : (
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px 12px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                  {/* Left: Amount & receive date inline */}
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px 10px" }}>
                                    {isFieldLocked ? (
                                      <>
                                        <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                          {currencySymbol}{formatSummaryNum(parseMoney(exp.amount, thousandsSeparator))}
                                        </span>
                                        <span style={{ color: "#cbd5e1" }}>·</span>
                                        <span style={{ color: "#64748b" }}>
                                          Received: <strong style={{ color: "#334155", fontWeight: 600 }}>{toSheetDateFormat(exp.recDate) || "Unset"}</strong>
                                        </span>
                                      </>
                                    ) : (
                                      <>
                                        <input
                                          type="text"
                                          placeholder="Amount"
                                          value={exp.amount || ""}
                                          onChange={(e) => updateExpense(idx, "amount", e.target.value)}
                                          disabled={isReadOnly}
                                          style={{
                                            ...formInputStyle,
                                            width: "95px",
                                            padding: "2px 5px",
                                            fontSize: "var(--pma-text-sm, 11.5px)",
                                            fontWeight: 600
                                          }}
                                        />
                                        <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                                          <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>Received:</label>
                                          <DateInput
                                            outputFormat="iso"
                                            value={exp.recDate || ""}
                                            onChange={(e) => updateExpense(idx, "recDate", e.target.value)}
                                            disabled={isReadOnly}
                                            style={{
                                              ...formInputStyle,
                                              width: "auto",
                                              minWidth: 0,
                                              maxWidth: "100%",
                                              padding: "2px 4px",
                                              fontSize: "var(--pma-text-xs, 10.5px)"
                                            }}
                                          />
                                        </div>
                                      </>
                                    )}
                                  </div>

                                  {/* Right: Days to pay & expected payment date inline */}
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                    <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                                      Days to pay:
                                    </label>
                                    <input
                                      type="number"
                                      placeholder="30"
                                      value={exp.days !== undefined && exp.days !== null ? exp.days : ""}
                                      onChange={(e) => updateExpense(idx, "days", e.target.value)}
                                      disabled={isPaid || isAutoLocked || isReadOnly}
                                      title={isAutoLocked ? "Automatic placeholder. Convert to manual placeholder to edit." : (isPaid ? "Days to pay is determined once a bill is marked as paid." : undefined)}
                                      style={{
                                        ...formInputStyle,
                                        width: "52px",
                                        padding: "2px 5px",
                                        fontSize: "var(--pma-text-sm, 11.5px)",
                                        textAlign: "center",
                                        background: (isPaid || isAutoLocked) ? "#f8fafc" : "#ffffff",
                                      }}
                                    />
                                    {calculatePaymentDate(exp.recDate, exp.days) && (
                                      <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", whiteSpace: "normal" }}>
                                        Expected payment date: <strong style={{ color: "#0f172a" }}>{calculatePaymentDate(exp.recDate, exp.days)}</strong>
                                      </span>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                        };
                        if (!isRetainerItemsJob || !expPartition) {
                          return filteredGroupedExps.map(renderExpenseDisplayCard);
                        }
                        if (!retainerExpensesShowAll && !bypassRetainerWindow && expPartition.monthGroups.length === 0 && expPartition.hiddenCount > 0) {
                          return (
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", padding: "6px 8px", background: "#f8fafc", border: "1px dashed #cbd5e1", borderRadius: "6px" }}>
                              No direct costs in {expPartition.prevLabel} – {expPartition.nextLabel}
                            </div>
                          );
                        }
                        return expPartition.monthGroups.map((grp, groupIdx) => (
                          <React.Fragment key={`exp_grp_${grp.key}`}>
                            {renderMonthDivider(grp, groupIdx)}
                            {grp.items.map(({ item, displayIdx }) => renderExpenseDisplayCard(item, displayIdx))}
                          </React.Fragment>
                        ));
                      })()}

                      {isRetainerItemsJob && !bypassRetainerWindow && expPartition && expPartition.hiddenCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setRetainerExpensesShowAll((v) => !v)}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            padding: "5px 10px",
                            borderRadius: "6px",
                            border: "1px solid #e2e8f0",
                            background: "#f8fafc",
                            color: "#475569",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          {retainerExpensesShowAll
                            ? `Show 3-month window (${expPartition.prevLabel} – ${expPartition.nextLabel})`
                            : `Show all ${expPartition.totalCount} direct costs ${expPartition.hiddenSuffix}`}
                        </button>
                      )}

                      {!isReadOnly && !(isPipelineFixedRetainerModal && modalHasAnyNonEmptyExps) && (
                        <button
                          type="button"
                          onClick={addExpense}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: "6px",
                            padding: "8px 12px",
                            borderRadius: "6px",
                            border: "1px dashed #cbd5e1",
                            background: "#f8fafc",
                            color: "#475569",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                            marginTop: "2px",
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="12" y1="5" x2="12" y2="19" />
                            <line x1="5" y1="12" x2="19" y2="12" />
                          </svg>
                          Add direct cost
                        </button>
                      )}
                    </div>

                    {deletePromptExpense && (
                      <div
                        style={{
                          marginTop: "8px",
                          padding: "12px",
                          background: "#f8fafc",
                          border: "1px solid #e2e8f0",
                          borderRadius: "6px",
                        }}
                      >
                        <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a", marginBottom: "4px" }}>
                          Remove direct cost from this job?
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginBottom: "10px", lineHeight: "1.4" }}>
                          Would you like to move this direct cost to another job or remove it from this job?
                        </div>
                        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            disabled={isMovingExpense}
                            onClick={() => setDeletePromptExpense(null)}
                            style={{
                              padding: "5px 10px",
                              background: "#f1f5f9",
                              border: "1px solid #cbd5e1",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#334155",
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={isMovingExpense}
                            onClick={() => {
                              setMovingPromptExpense(deletePromptExpense);
                              setDeletePromptExpense(null);
                            }}
                            style={{
                              padding: "5px 10px",
                              background: "#ffffff",
                              border: "1px solid #bfdbfe",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#1d4ed8",
                              fontWeight: "500",
                            }}
                          >
                            Move to a different job
                          </button>
                          <button
                            type="button"
                            disabled={isMovingExpense}
                            onClick={() => handleUnassignExpense(deletePromptExpense)}
                            style={{
                              padding: "5px 10px",
                              background: "#fee2e2",
                              border: "1px solid #fecaca",
                              borderRadius: "5px",
                              cursor: isMovingExpense ? "wait" : "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#b91c1c",
                              fontWeight: "600",
                            }}
                          >
                            {isMovingExpense ? "Removing..." : "Delete from job anyway"}
                          </button>
                        </div>
                      </div>
                    )}

                    {movingPromptExpense && (
                      <div
                        style={{
                          marginTop: "8px",
                          padding: "12px",
                          background: "#f8fafc",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#0f172a" }}>
                            Move {movingPromptExpense.exp.desc || movingPromptExpense.exp.appId || `direct cost ${movingPromptExpense.idx + 1}`} to another job
                          </div>
                          <button
                            type="button"
                            onClick={() => setMovingPromptExpense(null)}
                            style={{ background: "transparent", border: "none", cursor: "pointer", fontSize: "var(--pma-text-lg, 16px)", color: "#94a3b8" }}
                          >
                            ×
                          </button>
                        </div>
                        <DeferredSearchInput
                          type="text"
                          placeholder="Search target job..."
                          value={moveJobSearch}
                          onChange={(e) => setMoveJobSearch(e.target.value)}
                          showClearButton
                          spinnerColor="#0047AB"
                          style={{
                            ...formInputStyle,
                            padding: "5px 8px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            marginBottom: "8px",
                            width: "100%",
                            boxSizing: "border-box",
                          }}
                        />
                        <div style={{ maxHeight: "150px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "5px", background: "#ffffff" }}>
                          {candidateTargetJobs.length === 0 ? (
                            <div style={{ padding: "10px", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", textAlign: "center" }}>
                              No matching jobs found
                            </div>
                          ) : (
                            candidateTargetJobs.map((j, i) => (
                              <div
                                key={j.id || i}
                                onClick={() => !isMovingExpense && handleMoveExpenseToTarget(j, movingPromptExpense)}
                                style={{
                                  padding: "7px 10px",
                                  borderBottom: i < candidateTargetJobs.length - 1 ? "1px solid #f1f5f9" : "none",
                                  cursor: isMovingExpense ? "wait" : "pointer",
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                }}
                                onMouseEnter={(e) => (e.currentTarget.style.background = "#f8fafc")}
                                onMouseLeave={(e) => (e.currentTarget.style.background = "#ffffff")}
                              >
                                <div>
                                  <div style={{ fontWeight: "600", color: "#1e293b" }}>{j.jobName}</div>
                                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                                    {formatClientNameDisplay(j.client)}{j.projectCode ? ` · ${j.projectCode}` : ""}
                                  </div>
                                </div>
                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#0284c7" }}>
                                  Select
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "8px" }}>
                          <button
                            type="button"
                            onClick={() => setMovingPromptExpense(null)}
                            disabled={isMovingExpense}
                            style={{
                              padding: "5px 10px",
                              background: "#f1f5f9",
                              border: "1px solid #cbd5e1",
                              borderRadius: "5px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#334155",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                                  </>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </>
                    );
                  })()}

    </>
  );
}
