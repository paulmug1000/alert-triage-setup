import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import PlaceholderPill, { isAutoPlaceholder } from "./PlaceholderPill";
import Spinner from "./Spinner";
import { toSheetDateFormat } from "./jobsViewHelpers";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  getRetainerRowMonthLabel,
  calculatePaymentDate,
  groupSlotItemsForDisplay,
  stripCurrency,
} from "../utils/helpers";
import {
  formatRetainerMoney,
  formatRetainerDate,
  parseRetainerMoneyNumber,
  findCurrentMonthRowIndex,
} from "../utils/retainersHelpers";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function getInvoicePillColors(status, isOverdueFlag) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "paid") {
    return { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  }
  if (s === "overdue" || isOverdueFlag) {
    return { background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" };
  }
  if (s === "sent") {
    return { background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" };
  }
  if (s.includes("part")) {
    return { background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" };
  }
  if (s === "placeholder" || s === "unsent") {
    return { background: "#f3e8ff", color: "#6b21a8", border: "1px solid #e9d5ff" };
  }
  return { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
}

function getFixedRetainerGroupedByRow(job) {
  const byRow = new Map();
  if (!job || !Array.isArray(job.rows)) return byRow;
  const allItems = [];
  job.rows.forEach((r, rIdx) => {
    const monthLabel = getRetainerRowMonthLabel(r, rIdx, job);
    (r.invoiceSlots || []).forEach((s) => {
      const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
      const hasAmt = parseRetainerMoneyNumber(s.amount) > 0;
      if (hasRef || hasAmt) {
        const isPartPaid = String(s.status || "").toLowerCase().includes("part");
        const isPlace = isPlaceholderInvoice(s.ref, s.status);
        const label =
          s.ref && String(s.ref).trim() !== ""
            ? `#${String(s.ref).trim()}`
            : isPlace
              ? "Placeholder"
              : isPartPaid
                ? "Part payment"
                : monthLabel;
        allItems.push({
          id: `ret_inv_${r.rowNum}_${s.slotNum}`,
          rowNum: r.rowNum,
          slotNum: s.slotNum,
          slot: s,
          row: r,
          label,
        });
      }
    });
  });

  const grouped = groupSlotItemsForDisplay(allItems);
  for (const item of grouped) {
    const anchorRowNum =
      item.isPartPaidGroup
        ? (item.balanceTranche?.rowNum || item.receivedTranches?.[0]?.rowNum || item.rowNum || job.rows[0]?.rowNum)
        : item.rowNum;
    if (!byRow.has(anchorRowNum)) byRow.set(anchorRowNum, []);
    byRow.get(anchorRowNum).push(item);
  }
  return byRow;
}

export default function RetainerExpandedPanel({
  job,
  enrichedItem,
  isSysAdmin = false,
  isReadOnly = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  hasAccountingIntegration = false,
  addingRenewalKey = null,
  savingVarMonthRow = null,
  commissionsSummary = null,
  commissionsAgreementsCount = 0,
  onOpenCommissions = null,
  onAddRenewal,
  onOpenRenewalJob,
  onEditRetainer,
  onOpenSendDates,
  onOpenJobDetail,
  onOpenAssignModal,
  onOpenFixedInvoiceSlot,
  onOpenFixedDirectCostSlot,
  onOpenVarInvoiceSlot,
  onOpenVarDirectCostSlot,
  onSaveVariableMonth,
}) {
  const isVarRet = Boolean(job?.isVariableRetainer);
  const rows = useMemo(() => (Array.isArray(job?.rows) ? job.rows : []), [job?.rows]);
  const tableScrollRef = useRef(null);
  const hasScrolledRef = useRef(false);

  const currentMonthIdx = useMemo(() => findCurrentMonthRowIndex(rows, job), [rows, job]);
  const fixedGroupedByRow = useMemo(
    () => (isVarRet ? new Map() : getFixedRetainerGroupedByRow(job)),
    [isVarRet, job]
  );

  // Draft values for variable retainer monthly inline editing
  const [varDrafts, setVarDrafts] = useState({});
  useEffect(() => {
    if (!isVarRet) return;
    const next = {};
    rows.forEach((mr) => {
      next[mr.rowNum] = {
        revenue: String(parseFloat(stripCurrency(mr.revenue)) || 0),
        directCosts: String(parseFloat(stripCurrency(mr.directCosts)) || 0),
      };
    });
    setVarDrafts(next);
  }, [isVarRet, rows]);

  useIsomorphicLayoutEffect(() => {
    if (hasScrolledRef.current) return;
    const container = tableScrollRef.current;
    if (!container) return;
    const targetRow = container.querySelector('[data-current-month="true"]');
    if (targetRow) {
      container.scrollTop = Math.max(0, targetRow.offsetTop - 40);
    }
    hasScrolledRef.current = true;
  }, [rows.length]);

  const { cadence, statusInfo, renewal } = enrichedItem || {};
  const fixedRevNum = parseRetainerMoneyNumber(job?.revenue);
  const fixedDcNum = parseRetainerMoneyNumber(job?.directCosts ?? rows[0]?.directCosts);
  const marginPct = fixedRevNum > 0 ? Math.round(((fixedRevNum - fixedDcNum) / fixedRevNum) * 100) : null;
  const isAddingRenewal = addingRenewalKey && enrichedItem?.key === addingRenewalKey;

  const parentTargetRow = rows[0] || {};
  const assignJobTarget = {
    client: job.client,
    jobName: job.jobName,
    projectCode: job.projectCode || "",
    jobUuid: job.jobUuid || null,
    isRetainer: true,
    startDate: statusInfo?.rawStart || "",
    endDate: statusInfo?.rawEnd || "",
    rowNum: job.parentRowNum || parentTargetRow.rowNum,
  };

  return (
    <div
      style={{
        background: "#ffffff",
        borderRadius: "8px",
        border: "1px solid #cbd5e1",
        padding: "14px 16px",
        boxShadow: "0 1px 3px rgba(15, 23, 42, 0.05)",
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Unified header bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "10px",
          paddingBottom: "10px",
          marginBottom: "10px",
          borderBottom: "1px solid #f1f5f9",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
          <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
            {isVarRet ? "Monthly schedule" : "Billing schedule"}
          </span>
          <span
            style={{
              fontSize: "11px",
              padding: "2px 8px",
              borderRadius: "999px",
              background: "#f1f5f9",
              color: "#475569",
              fontWeight: "600",
            }}
          >
            {rows.length} {rows.length === 1 ? "period" : "periods"}
          </span>
          <span style={{ fontSize: "11.5px", color: "#475569" }}>
            {isVarRet
              ? `Base: ${formatRetainerMoney(job.baseRevenue ?? job.revenue, currencySymbol, thousandsSeparator)} rev · ${formatRetainerMoney(job.baseDirectCosts ?? job.directCosts ?? 0, currencySymbol, thousandsSeparator)} direct costs · Send day ${job.sendDay || 28}`
              : `${cadence?.label || "Monthly"} · ${formatRetainerMoney(fixedRevNum, currencySymbol, thousandsSeparator)} rev · ${formatRetainerMoney(fixedDcNum, currencySymbol, thousandsSeparator)} direct costs${marginPct !== null ? ` (${marginPct}% margin)` : ""} · VAT: ${job.vat || "Yes"}`}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
          {!isReadOnly && renewal?.status === "missing" && (
            <button
              type="button"
              disabled={Boolean(isAddingRenewal)}
              onClick={() => onAddRenewal?.(job, renewal)}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #0047AB",
                background: "#eff6ff",
                color: "#0047AB",
                fontSize: "11.5px",
                fontWeight: "600",
                cursor: isAddingRenewal ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              {isAddingRenewal ? <Spinner size={11} color="#0047AB" /> : "+"}
              <span>Add renewal to pipeline</span>
            </button>
          )}
          {renewal?.status === "in_pipeline" && renewal.matchedJob && (
            <button
              type="button"
              onClick={() => onOpenRenewalJob?.(renewal.matchedJob, "Pipeline")}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #bfdbfe",
                background: "#eff6ff",
                color: "#1d4ed8",
                fontSize: "11.5px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              View pipeline renewal ({renewal.matchedJob.likelihood || "50%"})
            </button>
          )}
          {!isVarRet && !isReadOnly && (
            <button
              type="button"
              onClick={() => onOpenSendDates?.(job)}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "11.5px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              Change send dates
            </button>
          )}
          {!isReadOnly && hasAccountingIntegration && !isVarRet && (
            <>
              <button
                type="button"
                onClick={() => onOpenAssignModal?.("invoice", assignJobTarget)}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #bfdbfe",
                  background: "#f8fafc",
                  color: "#1d4ed8",
                  fontSize: "11.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Assign invoice
              </button>
              <button
                type="button"
                onClick={() => onOpenAssignModal?.("expense", assignJobTarget)}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #bbf7d0",
                  background: "#f8fafc",
                  color: "#166534",
                  fontSize: "11.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Assign bill
              </button>
            </>
          )}
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => onEditRetainer?.(job)}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #0284c7",
                background: "#f0f9ff",
                color: "#0369a1",
                fontSize: "11.5px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              {isVarRet ? "Manage base & overrides" : "Edit retainer"}
            </button>
          )}
          {onOpenCommissions && (job.jobUuid || job.retainerSeriesId) && (
            <button
              type="button"
              onClick={() => onOpenCommissions()}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #c7d2fe",
                background: "#eef2ff",
                color: "#3730a3",
                fontSize: "11.5px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              {commissionsAgreementsCount > 0
                ? `Commissions (${commissionsAgreementsCount} · ${formatRetainerMoney(commissionsSummary?.totalUnweightedCommission || 0, currencySymbol, thousandsSeparator)})`
                : "Commissions"}
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenJobDetail?.(job, "Confirmed")}
            style={{
              padding: "5px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "11.5px",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Open job
          </button>
        </div>
      </div>

      {/* Unified scrollable period table */}
      <div
        ref={tableScrollRef}
        style={{
          overflowX: "auto",
          maxHeight: "420px",
          overflowY: "auto",
          border: "1px solid #e2e8f0",
          borderRadius: "6px",
        }}
      >
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
          <thead style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc" }}>
            <tr style={{ borderBottom: "1px solid #cbd5e1", color: "#475569", textAlign: "left" }}>
              <th style={{ padding: "8px 10px", fontWeight: "700", fontSize: "11px" }}>Month / period</th>
              <th style={{ padding: "8px 10px", fontWeight: "700", fontSize: "11px" }}>Status</th>
              <th style={{ padding: "8px 10px", fontWeight: "700", fontSize: "11px", textAlign: "right" }}>Revenue</th>
              <th style={{ padding: "8px 10px", fontWeight: "700", fontSize: "11px", textAlign: "right" }}>Direct costs</th>
              <th style={{ padding: "8px 10px", fontWeight: "700", fontSize: "11px" }}>Invoices</th>
              <th style={{ padding: "8px 10px", fontWeight: "700", fontSize: "11px" }}>Direct bills</th>
              {isVarRet && !isReadOnly && (
                <th style={{ padding: "8px 10px", fontWeight: "700", fontSize: "11px", textAlign: "right" }}>Actions</th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, rIdx) => {
              const isCurrentMonth = rIdx === currentMonthIdx;
              const periodLabel = getRetainerRowMonthLabel(r, rIdx, job);

              const visibleExpSlots = (r.expenseSlots || []).filter(
                (es) =>
                  (es.description && String(es.description).trim() !== "") ||
                  (es.transactionId && String(es.transactionId).trim() !== "") ||
                  parseRetainerMoneyNumber(es.amount) > 0
              );

              if (isVarRet) {
                const mr = r;
                const realInvs = (mr.invoiceSlots || []).filter((s) => {
                  const refStr = String(s.ref || "").trim();
                  const st = String(s.status || "").trim().toLowerCase();
                  return (refStr && !isPlaceholderInvoice(refStr, st)) || st.includes("sent") || st.includes("paid");
                });
                const isOverridden = Boolean(mr.isRevOverridden || mr.isDcOverridden);
                const statusLabel = realInvs.length > 0 ? "Invoiced" : isOverridden ? "Overridden" : "Base forecast";
                const statusStyle =
                  realInvs.length > 0
                    ? { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }
                    : isOverridden
                      ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }
                      : { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };

                const draft = varDrafts[mr.rowNum] || {
                  revenue: String(parseRetainerMoneyNumber(mr.revenue)),
                  directCosts: String(parseRetainerMoneyNumber(mr.directCosts)),
                };
                const origRev = parseRetainerMoneyNumber(mr.revenue);
                const origDc = parseRetainerMoneyNumber(mr.directCosts);
                const draftRevNum = parseFloat(draft.revenue);
                const draftDcNum = parseFloat(draft.directCosts);
                const isDirty =
                  (!isNaN(draftRevNum) && Math.abs(draftRevNum - origRev) > 0.005) ||
                  (!isNaN(draftDcNum) && Math.abs(draftDcNum - origDc) > 0.005);
                const isSavingThisRow = Number(savingVarMonthRow) === Number(mr.rowNum);

                const monthAssignTarget = {
                  client: mr.client || job.client,
                  jobName: mr.jobName || job.jobName,
                  projectCode: mr.projectCode || job.projectCode || "",
                  jobUuid: mr.jobUuid || job.jobUuid || null,
                  isRetainer: true,
                  startDate: mr.startDate || "",
                  endDate: mr.endDate || "",
                  rowNum: mr.rowNum,
                };

                return (
                  <tr
                    key={mr.rowNum || rIdx}
                    data-current-month={isCurrentMonth ? "true" : undefined}
                    style={{
                      borderBottom: "1px solid #f1f5f9",
                      background: isCurrentMonth ? "#f0f7ff" : "#ffffff",
                    }}
                  >
                    <td style={{ padding: "8px 10px", fontWeight: "600", color: "#0f172a", whiteSpace: "nowrap" }}>
                      <span>{periodLabel}</span>
                      {isCurrentMonth && (
                        <span
                          style={{
                            marginLeft: "6px",
                            fontSize: "10px",
                            padding: "1px 6px",
                            borderRadius: "999px",
                            background: "#dbeafe",
                            color: "#1d4ed8",
                            fontWeight: "700",
                          }}
                        >
                          Current
                        </span>
                      )}
                      {isSysAdmin && (
                        <span style={{ color: "#94a3b8", fontWeight: "400", marginLeft: "6px", fontSize: "11px" }}>
                          #{mr.rowNum}
                        </span>
                      )}
                    </td>
                    <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                      <span style={{ fontSize: "10.5px", padding: "2px 7px", borderRadius: "999px", fontWeight: "600", ...statusStyle }}>
                        {statusLabel}
                      </span>
                    </td>
                    <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                      {isReadOnly ? (
                        <span style={{ fontWeight: "600", color: "#0f172a" }}>
                          {formatRetainerMoney(mr.revenue, currencySymbol, thousandsSeparator)}
                        </span>
                      ) : (
                        <input
                          type="number"
                          step="0.01"
                          value={draft.revenue}
                          disabled={isSavingThisRow}
                          onChange={(e) => {
                            const val = e.target.value;
                            setVarDrafts((prev) => ({
                              ...prev,
                              [mr.rowNum]: { ...(prev[mr.rowNum] || draft), revenue: val },
                            }));
                          }}
                          style={{
                            width: "96px",
                            padding: "4px 6px",
                            border: isDirty ? "1px solid #0284c7" : "1px solid #cbd5e1",
                            borderRadius: "5px",
                            textAlign: "right",
                            fontSize: "12px",
                            fontVariantNumeric: "tabular-nums",
                            background: "#ffffff",
                          }}
                        />
                      )}
                    </td>
                    <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                      {isReadOnly ? (
                        <span style={{ color: "#334155" }}>
                          {formatRetainerMoney(mr.directCosts, currencySymbol, thousandsSeparator)}
                        </span>
                      ) : (
                        <input
                          type="number"
                          step="0.01"
                          value={draft.directCosts}
                          disabled={isSavingThisRow}
                          onChange={(e) => {
                            const val = e.target.value;
                            setVarDrafts((prev) => ({
                              ...prev,
                              [mr.rowNum]: { ...(prev[mr.rowNum] || draft), directCosts: val },
                            }));
                          }}
                          style={{
                            width: "92px",
                            padding: "4px 6px",
                            border: isDirty ? "1px solid #0284c7" : "1px solid #cbd5e1",
                            borderRadius: "5px",
                            textAlign: "right",
                            fontSize: "12px",
                            fontVariantNumeric: "tabular-nums",
                            background: "#ffffff",
                          }}
                        />
                      )}
                    </td>
                    <td style={{ padding: "8px 10px" }}>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center" }}>
                        {(mr.invoiceSlots || [])
                          .filter((s) => (s.ref && String(s.ref).trim() !== "") || parseRetainerMoneyNumber(s.amount) > 0)
                          .map((s) => {
                            const isPlace = isPlaceholderInvoice(s.ref, s.status);
                            return (
                              <button
                                key={s.slotNum}
                                type="button"
                                onClick={() => onOpenVarInvoiceSlot?.(job, mr, s, isPlace)}
                                style={{
                                  fontSize: "11px",
                                  padding: "2px 7px",
                                  borderRadius: "6px",
                                  border: "1px solid #cbd5e1",
                                  background: isPlace ? "#faf5ff" : "#eff6ff",
                                  color: isPlace ? "#6b21a8" : "#1d4ed8",
                                  cursor: "pointer",
                                  fontWeight: "600",
                                }}
                              >
                                {isPlace ? "Forecast" : `#${s.ref}`} ({formatRetainerMoney(s.amount, currencySymbol, thousandsSeparator)})
                              </button>
                            );
                          })}
                        {!isReadOnly && hasAccountingIntegration && (
                          <button
                            type="button"
                            onClick={() => onOpenAssignModal?.("invoice", monthAssignTarget)}
                            title="Assign invoice to this month"
                            style={{
                              fontSize: "10.5px",
                              padding: "2px 6px",
                              borderRadius: "5px",
                              border: "1px dashed #93c5fd",
                              background: "#ffffff",
                              color: "#2563eb",
                              cursor: "pointer",
                              fontWeight: "600",
                            }}
                          >
                            + Inv
                          </button>
                        )}
                      </div>
                    </td>
                    <td style={{ padding: "8px 10px" }}>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center" }}>
                        {visibleExpSlots.length > 0 ? (
                          visibleExpSlots.map((es, eIdx) => {
                            const isPlace = isPlaceholderExpense(es.transactionId, es.description, es.status);
                            const billLabel = isPlace
                              ? "Forecast"
                              : (es.description || es.transactionId || `Bill ${eIdx + 1}`);
                            return (
                              <button
                                key={`${es.rowNum || mr.rowNum}_${es.slotNum}_${eIdx}`}
                                type="button"
                                onClick={() => onOpenVarDirectCostSlot?.(job, mr, es, billLabel)}
                                style={{
                                  fontSize: "11px",
                                  padding: "2px 7px",
                                  borderRadius: "6px",
                                  border: "1px solid #cbd5e1",
                                  background: isPlace ? "#faf5ff" : "#f0fdf4",
                                  color: isPlace ? "#6b21a8" : "#166534",
                                  cursor: "pointer",
                                  fontWeight: "600",
                                }}
                              >
                                {billLabel} ({formatRetainerMoney(es.amount, currencySymbol, thousandsSeparator)})
                              </button>
                            );
                          })
                        ) : (
                          !(!isReadOnly && hasAccountingIntegration) && <span style={{ color: "#94a3b8" }}>—</span>
                        )}
                        {!isReadOnly && hasAccountingIntegration && (
                          <button
                            type="button"
                            onClick={() => onOpenAssignModal?.("expense", monthAssignTarget)}
                            title="Assign direct bill to this month"
                            style={{
                              fontSize: "10.5px",
                              padding: "2px 6px",
                              borderRadius: "5px",
                              border: "1px dashed #86efac",
                              background: "#ffffff",
                              color: "#15803d",
                              cursor: "pointer",
                              fontWeight: "600",
                            }}
                          >
                            + Bill
                          </button>
                        )}
                      </div>
                    </td>
                    {!isReadOnly && (
                      <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                        <div style={{ display: "inline-flex", gap: "4px", alignItems: "center" }}>
                          {isDirty && (
                            <button
                              type="button"
                              disabled={isSavingThisRow}
                              onClick={() => onSaveVariableMonth?.(job, mr, {
                                revenue: draft.revenue,
                                directCosts: draft.directCosts,
                                resetToBase: false,
                              })}
                              style={{
                                fontSize: "11px",
                                padding: "3px 8px",
                                borderRadius: "5px",
                                border: "none",
                                background: "#0047AB",
                                color: "#ffffff",
                                fontWeight: "600",
                                cursor: isSavingThisRow ? "wait" : "pointer",
                              }}
                            >
                              {isSavingThisRow ? "Saving..." : "Save"}
                            </button>
                          )}
                          {isOverridden && (
                            <button
                              type="button"
                              disabled={isSavingThisRow}
                              onClick={() => onSaveVariableMonth?.(job, mr, { resetToBase: true })}
                              style={{
                                fontSize: "11px",
                                padding: "3px 8px",
                                borderRadius: "5px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#475569",
                                fontWeight: "600",
                                cursor: isSavingThisRow ? "wait" : "pointer",
                              }}
                            >
                              Reset
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              }

              // Fixed retainer period row
              const rowGroupedInvoices = fixedGroupedByRow.get(r.rowNum) || [];
              const rowRevDisplay = r.isParent
                ? formatRetainerMoney(r.revenue || job.revenue, currencySymbol, thousandsSeparator)
                : "—";
              const rowDcDisplay = r.isParent
                ? formatRetainerMoney(r.directCosts ?? job.directCosts ?? 0, currencySymbol, thousandsSeparator)
                : "—";

              const hasAnyPaid = rowGroupedInvoices.some(
                (it) => String(it.slot?.status || "").trim().toLowerCase() === "paid" || it.isFullyPaid
              );
              const hasAnySent = rowGroupedInvoices.some((it) => {
                if (it.isPartPaidGroup) return true;
                const st = String(it.slot?.status || "").trim().toLowerCase();
                return !isPlaceholderInvoice(it.slot?.ref, st) && st !== "paid";
              });
              const rowStatusLabel = hasAnyPaid ? "Paid" : hasAnySent ? "Invoiced" : "Scheduled";
              const rowStatusStyle = hasAnyPaid
                ? { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }
                : hasAnySent
                  ? { background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" }
                  : { background: "#f3e8ff", color: "#6b21a8", border: "1px solid #e9d5ff" };

              return (
                <tr
                  key={r.rowNum || rIdx}
                  data-current-month={isCurrentMonth ? "true" : undefined}
                  style={{
                    borderBottom: "1px solid #f1f5f9",
                    background: isCurrentMonth ? "#f0f7ff" : "#ffffff",
                  }}
                >
                  <td style={{ padding: "8px 10px", fontWeight: "600", color: "#0f172a", whiteSpace: "nowrap" }}>
                    <span>{periodLabel}</span>
                    {isCurrentMonth && (
                      <span
                        style={{
                          marginLeft: "6px",
                          fontSize: "10px",
                          padding: "1px 6px",
                          borderRadius: "999px",
                          background: "#dbeafe",
                          color: "#1d4ed8",
                          fontWeight: "700",
                        }}
                      >
                        Current
                      </span>
                    )}
                    {isSysAdmin && (
                      <span style={{ color: "#94a3b8", fontWeight: "400", marginLeft: "6px", fontSize: "11px" }}>
                        #{r.rowNum}
                      </span>
                    )}
                  </td>
                  <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                    <span style={{ fontSize: "10.5px", padding: "2px 7px", borderRadius: "999px", fontWeight: "600", ...rowStatusStyle }}>
                      {rowStatusLabel}
                    </span>
                  </td>
                  <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: r.isParent ? "600" : "400", color: r.isParent ? "#0f172a" : "#94a3b8" }}>
                    {rowRevDisplay}
                  </td>
                  <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: r.isParent ? "#334155" : "#94a3b8" }}>
                    {rowDcDisplay}
                  </td>
                  <td style={{ padding: "8px 10px" }}>
                    {rowGroupedInvoices.length === 0 ? (
                      <span style={{ color: "#94a3b8" }}>—</span>
                    ) : (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                        {rowGroupedInvoices.map((item) => {
                          if (item.isPartPaidGroup) {
                            const targetSlotItem = item.balanceTranche || item.receivedTranches?.[0] || item;
                            return (
                              <button
                                key={item.id}
                                type="button"
                                onClick={() => onOpenFixedInvoiceSlot?.(job, targetSlotItem, item.label)}
                                style={{
                                  textAlign: "left",
                                  padding: "4px 8px",
                                  borderRadius: "6px",
                                  border: "1px solid #bfdbfe",
                                  background: "#ffffff",
                                  cursor: "pointer",
                                  fontSize: "11px",
                                }}
                              >
                                <span style={{ fontWeight: "700", color: "#0047AB" }}>#{item.slot?.ref}</span>
                                <span style={{ marginLeft: "5px", color: item.isFullyPaid ? "#166534" : "#b45309", fontWeight: "600" }}>
                                  {item.isFullyPaid ? "Paid in full" : `${item.percentPaid.toFixed(0)}% paid`}
                                </span>
                                <span style={{ marginLeft: "5px", fontWeight: "600", color: "#0f172a" }}>
                                  ({formatRetainerMoney(item.totalAmount, currencySymbol, thousandsSeparator)})
                                </span>
                              </button>
                            );
                          }

                          const slot = item.slot;
                          const isPlace = isPlaceholderInvoice(slot.ref, slot.status);
                          const isPaid = String(slot.status || "").trim().toLowerCase() === "paid";
                          const dueStr = calculatePaymentDate(slot.sentDate, slot.daysToPay || 30);
                          const pillStyle = getInvoicePillColors(slot.status, false);

                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() =>
                                onOpenFixedInvoiceSlot?.(
                                  job,
                                  item,
                                  slot.ref
                                    ? `#${slot.ref}`
                                    : isPlace
                                      ? "Placeholder"
                                      : isSysAdmin
                                        ? `Slot ${item.slotNum}`
                                        : `Invoice ${item.slotNum}`
                                )
                              }
                              title="Click to edit invoice"
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                                padding: "4px 8px",
                                borderRadius: "6px",
                                cursor: "pointer",
                                fontSize: "11px",
                                ...pillStyle,
                              }}
                            >
                              {isPlace ? (
                                <PlaceholderPill isAuto={isAutoPlaceholder(slot.ref)} size="sm" />
                              ) : (
                                <span style={{ fontWeight: "700" }}>{slot.ref ? `#${slot.ref}` : "Invoice"}</span>
                              )}
                              <span style={{ fontWeight: "700" }}>
                                {formatRetainerMoney(slot.amount, currencySymbol, thousandsSeparator)}
                              </span>
                              {slot.sentDate && (
                                <span style={{ opacity: 0.85, fontSize: "10.5px" }}>
                                  {isPlace ? `Expected ${formatRetainerDate(slot.sentDate)}` : isPaid ? `Paid (${toSheetDateFormat(slot.sentDate)})` : dueStr ? `Due ${dueStr}` : `Sent ${toSheetDateFormat(slot.sentDate)}`}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </td>
                  <td style={{ padding: "8px 10px" }}>
                    {visibleExpSlots.length > 0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
                        {visibleExpSlots.map((es, eIdx) => {
                          const isPlace = isPlaceholderExpense(es.transactionId, es.description, es.status);
                          const billLabel = isPlace
                            ? "Forecast"
                            : (es.description || es.transactionId || `Bill ${eIdx + 1}`);
                          return (
                            <button
                              key={`${r.rowNum}_${es.slotNum}_${eIdx}`}
                              type="button"
                              onClick={() => onOpenFixedDirectCostSlot?.(job, r, es, billLabel)}
                              style={{
                                fontSize: "11px",
                                padding: "3px 7px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                background: isPlace ? "#faf5ff" : "#f0fdf4",
                                color: isPlace ? "#6b21a8" : "#166534",
                                cursor: "pointer",
                                fontWeight: "600",
                              }}
                            >
                              {billLabel} ({formatRetainerMoney(es.amount, currencySymbol, thousandsSeparator)})
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <span style={{ color: "#94a3b8" }}>—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
