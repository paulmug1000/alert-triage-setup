import React, { useEffect, useState } from "react";
import DateInput from "../DateInput";
import { canUserOverrideCrm } from "../../utils/crmSyncPermissions";
import { sanitizeSpreadsheetTerms, formatSignedGbp, toInputDateFormat } from "../../utils/helpers";

/**
 * Inline quick-actions for job proactive alerts (`revenue_mismatch`,
 * `direct_costs_mismatch` on non-retainers, `unreceived_expenses`, and
 * `uninvoiced_new_job`). Follows the exact validation & CRM/formula override UX
 * established in `UninvoicedRevenueQuickActions.jsx`.
 */
export default function ProactiveJobQuickActions({
  alert,
  clientName = "",
  clientId = "",
  sessionId = "",
  isAdmin = false,
  user = null,
  onResolved,
  onUpdated,
}) {
  const alertType = alert?.alertType || "";
  const m = alert?.metadata || {};
  const isReadOnly = Boolean(user?.isReadOnly);

  const feeRevenue = parseFloat(m.feeRevenue ?? alert?.feeRevenue ?? m.revenue ?? alert?.revenue ?? 0) || 0;
  const rechargedExpenses = parseFloat(m.rechargedExpenses ?? alert?.rechargedExpenses ?? 0) || 0;
  const feeInvoiced = parseFloat(m.feeInvoiced ?? alert?.feeInvoiced ?? m.totalInvoiced ?? alert?.totalInvoiced ?? 0) || 0;
  const rechargedInvoiced = parseFloat(m.rechargedInvoiced ?? alert?.rechargedInvoiced ?? 0) || 0;
  const totalInvoiced = parseFloat(m.totalInvoiced ?? alert?.totalInvoiced ?? 0) || 0;
  const showRecharged = rechargedExpenses > 0.01 || rechargedInvoiced > 0.01;
  const hasRechargedDiff = Math.abs(rechargedExpenses - rechargedInvoiced) > 0.01;
  const manualPlaceholderCount = parseInt(m.manualPlaceholderCount ?? alert?.manualPlaceholderCount ?? 0, 10) || 0;
  const manualPlaceholderTotal = parseFloat(m.manualPlaceholderTotal ?? alert?.manualPlaceholderTotal ?? 0) || 0;
  const manualPlaceholderRecharged = parseFloat(m.manualPlaceholderRecharged ?? alert?.manualPlaceholderRecharged ?? 0) || 0;
  const hasManualPlaceholders = manualPlaceholderCount > 0;
  const actualTotalInvoiced = parseFloat(
    m.actualTotalInvoiced ?? alert?.actualTotalInvoiced ?? Math.max(0, totalInvoiced - manualPlaceholderTotal)
  ) || 0;
  const actualRechargedInvoiced = parseFloat(
    m.actualRechargedInvoiced ?? alert?.actualRechargedInvoiced ?? Math.max(0, rechargedInvoiced - manualPlaceholderRecharged)
  ) || 0;
  const actualFeeInvoiced = parseFloat(
    m.actualFeeInvoiced ?? alert?.actualFeeInvoiced ?? Math.max(0, actualTotalInvoiced - actualRechargedInvoiced)
  ) || 0;
  const hasActualRechargedDiff = Math.abs(rechargedExpenses - actualRechargedInvoiced) > 0.01;
  const billableBudget = parseFloat(
    m.billableBudget ?? alert?.billableBudget ?? (feeRevenue + rechargedExpenses)
  ) || 0;
  const targetPlaceholderTotal = Math.round((billableBudget - actualTotalInvoiced) * 100) / 100;
  const canMatchPlaceholdersToRevenue =
    hasManualPlaceholders &&
    manualPlaceholderTotal > 0.01 &&
    targetPlaceholderTotal > 0.01 &&
    manualPlaceholderTotal > targetPlaceholderTotal + 0.01;

  const directCostsBudget = parseFloat(m.directCosts ?? alert?.directCosts ?? 0) || 0;
  const totalExpenses = parseFloat(m.totalExpenses ?? alert?.totalExpenses ?? 0) || 0;
  const unreceivedAmt = parseFloat(m.unreceivedAmount ?? alert?.unreceivedAmount ?? 0) || 0;
  const receivedExpenses = Math.max(0, Math.round((directCostsBudget - unreceivedAmt) * 100) / 100);
  const isFixedRetainerPeriod = Boolean(m.isFixedRetainerPeriod || alert?.isFixedRetainerPeriod);
  const isRechargedOnlyMismatch = Boolean(m.rechargedOnlyMismatch || alert?.rechargedOnlyMismatch);
  const periodLabel = String(m.periodLabel || alert?.periodLabel || "this period").trim();
  const mixedSplit = m.mixedRetainerSplit || alert?.mixedRetainerSplit || null;
  const isMixedRetainerInvoice = Boolean(mixedSplit?.isMixedRetainerInvoice);
  const primaryJobInvoiceId = String(m.primaryJobInvoiceId || alert?.primaryJobInvoiceId || "").trim();
  const primaryInvoiceRef = String(m.primaryInvoiceRef || alert?.primaryInvoiceRef || m.invoiceRef || alert?.invoiceRef || "").trim();
  const primaryInvoiceSendDate = String(m.primaryInvoiceSendDate || alert?.primaryInvoiceSendDate || "").trim();
  const hasRetainerCommission = Boolean(m.hasRetainerCommission || alert?.hasRetainerCommission);
  const retainerCommissionSummary = String(m.retainerCommissionSummary || alert?.retainerCommissionSummary || "").trim();
  const overDiffNum = Math.max(0, parseFloat(m.diff ?? alert?.diff ?? 0) || 0);
  const defaultRetainerKeep = isMixedRetainerInvoice
    ? (parseFloat(mixedSplit.retainerTotal) || feeRevenue)
    : Math.max(0.01, feeRevenue);
  const defaultExtraAmt = isMixedRetainerInvoice
    ? (parseFloat(mixedSplit.extraTotal) || overDiffNum)
    : Math.max(0.01, Math.round((feeInvoiced - defaultRetainerKeep) * 100) / 100);
  const isExactRetainerMultiple = (() => {
    const explicit = m.isExactRetainerMultiple ?? alert?.isExactRetainerMultiple;
    if (explicit !== undefined && explicit !== null && explicit !== "") return Boolean(explicit);
    if (!(feeRevenue > 0) || !(feeInvoiced > feeRevenue * 1.01)) return false;
    const mult = Math.round(feeInvoiced / feeRevenue);
    return mult >= 2 && Math.abs(feeInvoiced - mult * feeRevenue) <= Math.max(1.0, feeRevenue * 0.01);
  })();
  const collapseSplitByDefault =
    alertType === "revenue_mismatch" &&
    isFixedRetainerPeriod &&
    !isMixedRetainerInvoice &&
    isExactRetainerMultiple;
  const showSplitPanel =
    (alertType === "sheet_bridge_retainer_edit" || (alertType === "revenue_mismatch" && isFixedRetainerPeriod && !isRechargedOnlyMismatch)) &&
    Boolean(primaryJobInvoiceId) &&
    (isMixedRetainerInvoice || (feeInvoiced > feeRevenue + 1.0 && defaultExtraAmt > 1.0));
  const initialSplitYm = (() => {
    const rawYm = String(m.periodYm || alert?.periodYm || "").trim();
    if (/^\d{4}-\d{2}$/.test(rawYm)) return rawYm;
    const sendIso = toInputDateFormat(primaryInvoiceSendDate);
    return /^\d{4}-\d{2}/.test(sendIso) ? sendIso.slice(0, 7) : new Date().toISOString().slice(0, 7);
  })();

  const todayIso = new Date().toISOString().slice(0, 10);
  const initialStartIso = toInputDateFormat(m.startDate || alert?.startDate || "") || todayIso;

  const [customRevenueInput, setCustomRevenueInput] = useState(() => feeInvoiced.toFixed(2));
  const [customRechargedInput, setCustomRechargedInput] = useState(() => rechargedInvoiced.toFixed(2));
  const [customDirectCostsInput, setCustomDirectCostsInput] = useState(() =>
    (alertType === "unreceived_expenses" ? receivedExpenses : totalExpenses).toFixed(2)
  );
  const [pushStartDate, setPushStartDate] = useState(() => todayIso);
  const [splitJobName, setSplitJobName] = useState(() => String(mixedSplit?.suggestedExtraLabel || "Additional hours"));
  const [splitMonthYm, setSplitMonthYm] = useState(() => initialSplitYm);
  const [splitCopyCommission, setSplitCopyCommission] = useState(true);
  const [splitPanelExpanded, setSplitPanelExpanded] = useState(() => !collapseSplitByDefault);
  const [busyMode, setBusyMode] = useState("");
  const [statusMsg, setStatusMsg] = useState(null);
  const [overridePrompt, setOverridePrompt] = useState(null);

  useEffect(() => {
    setCustomRevenueInput(feeInvoiced.toFixed(2));
    setCustomRechargedInput(rechargedInvoiced.toFixed(2));
    setCustomDirectCostsInput((alertType === "unreceived_expenses" ? receivedExpenses : totalExpenses).toFixed(2));
    setPushStartDate(todayIso > initialStartIso ? todayIso : initialStartIso);
    setSplitJobName(String(mixedSplit?.suggestedExtraLabel || "Additional hours"));
    setSplitMonthYm(initialSplitYm);
    setSplitCopyCommission(true);
    setSplitPanelExpanded(!collapseSplitByDefault);
  }, [alert?.alertKey, alertType, feeInvoiced, rechargedInvoiced, receivedExpenses, totalExpenses, todayIso, initialStartIso, mixedSplit?.suggestedExtraLabel, initialSplitYm, collapseSplitByDefault]);

  if (isReadOnly) return null;
  if (alertType === "direct_costs_mismatch" && (alert?.isRetainer || m.isRetainer)) return null;
  if (!["revenue_mismatch", "sheet_bridge_retainer_edit", "direct_costs_mismatch", "unreceived_expenses", "uninvoiced_new_job"].includes(alertType)) {
    return null;
  }
  if ((alertType === "revenue_mismatch" && isFixedRetainerPeriod && !isRechargedOnlyMismatch) || alertType === "sheet_bridge_retainer_edit") {
    if (!showSplitPanel) return null;
  }

  const canCrmOverride = canUserOverrideCrm(user);

  const submitAdjustment = async (payloadOverrides = {}) => {
    const mode = payloadOverrides.mode || "";
    const busyKey = payloadOverrides.crmOverride || payloadOverrides.confirmFormulaOverride ? "override" : mode;
    setBusyMode(busyKey);
    setStatusMsg(null);

    const requestPayload = {
      action: "quick_adjust_proactive_job",
      ...(clientId ? { clientId } : {}),
      clientName: alert?.clientName || clientName,
      alertType,
      jobUuid: m.jobUuid || alert?.jobUuid || undefined,
      confirmedRow: m.confirmedRow || alert?.confirmedRow || undefined,
      endClientName: m.endClientName || m.jobClient || alert?.endClientName || "",
      jobName: m.jobName || alert?.jobName || "",
      projectCode: m.projectCode || alert?.projectCode || "",
      ...(m.retainerPeriodId || alert?.retainerPeriodId ? { retainerPeriodId: m.retainerPeriodId || alert?.retainerPeriodId } : {}),
      ...(m.periodIndex !== undefined || alert?.periodIndex !== undefined ? { periodIndex: m.periodIndex ?? alert?.periodIndex } : {}),
      ...(m.rowOffset !== undefined || alert?.rowOffset !== undefined ? { rowOffset: m.rowOffset ?? alert?.rowOffset } : {}),
      ...(m.periodYm || alert?.periodYm ? { periodYm: m.periodYm || alert?.periodYm } : {}),
      sessionId: sessionId || undefined,
      alertKey: alert?.alertKey || undefined,
      fingerprintHash: alert?.fingerprintHash || undefined,
      ...payloadOverrides,
    };

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestPayload),
      });
      const data = await res.json();

      if (data?.requiresCrmOverride) {
        const raw = data.error || data.message || "This job field is locked by CRM sync.";
        setOverridePrompt({
          kind: "crm",
          message: isAdmin ? raw : sanitizeSpreadsheetTerms(raw),
          lastPayload: requestPayload,
        });
        return;
      }

      if (data?.requiresFormulaOverride) {
        const raw = data.error || data.message || "This value uses a formula. Confirm to overwrite it with a fixed value.";
        setOverridePrompt({
          kind: "formula",
          message: isAdmin ? raw : sanitizeSpreadsheetTerms(raw),
          lastPayload: requestPayload,
        });
        return;
      }

      if (!res.ok || !data?.success) {
        const errText = data?.error || "Failed to update job.";
        throw new Error(isAdmin ? errText : sanitizeSpreadsheetTerms(errText));
      }

      setOverridePrompt(null);
      const okMsg = isAdmin ? (data.message || "Job updated.") : sanitizeSpreadsheetTerms(data.message || "Job updated.");

      if (data.resolved) {
        setStatusMsg({ type: "success", text: okMsg });
        if (alert?.alertKey) {
          fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve_proactive_alert",
              alertKey: alert.alertKey,
              rowIndex: alert.rowIndex,
              alertData: alert,
              ...(clientId ? { clientId } : {}),
              clientName: alert?.clientName || clientName,
              sessionId: sessionId || "",
              resolution: okMsg,
            }),
          }).catch(() => {});
          if (sessionId) {
            fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "remove_alert", sessionId, alertId: alert.alertKey }),
            }).catch(() => {});
          }
        }
        setTimeout(() => {
          onResolved?.(alert, data);
        }, 220);
      } else {
        setStatusMsg({ type: "success", text: okMsg });
        onUpdated?.(alert, data);
      }
    } catch (err) {
      setStatusMsg({ type: "error", text: err?.message || "Failed to update job." });
    } finally {
      setBusyMode("");
    }
  };

  const handleRetryOverride = () => {
    if (!overridePrompt?.lastPayload) return;
    const p = overridePrompt.lastPayload;
    submitAdjustment({
      ...p,
      crmOverride: overridePrompt.kind === "crm" ? true : Boolean(p.crmOverride),
      confirmFormulaOverride: overridePrompt.kind === "formula" ? true : Boolean(p.confirmFormulaOverride),
    });
  };

  const isBusy = Boolean(busyMode);

  return (
    <div
      style={{
        marginTop: "6px",
        padding: "8px 10px",
        backgroundColor: "#f8fafc",
        border: "1px solid #e2e8f0",
        borderRadius: "6px",
        display: "flex",
        flexDirection: "column",
        gap: "7px",
      }}
    >
      {showSplitPanel && (() => {
        if (collapseSplitByDefault && !splitPanelExpanded) {
          const multipleCount = Math.round(feeInvoiced / feeRevenue);
          return (
            <div
              style={{
                padding: "7px 9px",
                backgroundColor: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "5px",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#334155", lineHeight: "1.45" }}>
                This invoice is an exact multiple of the monthly retainer fee ({multipleCount}×). If it legitimately covers multiple retainer months rather than extra ad-hoc work, ignore or dismiss this alert instead of splitting it.
              </div>
              <div>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={isBusy}
                  onClick={() => setSplitPanelExpanded(true)}
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)", fontWeight: "500", padding: "3px 9px",
                    backgroundColor: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "5px",
                    cursor: isBusy ? "wait" : "pointer",
                  }}
                >
                  Split extra amount to an ad-hoc project
                </button>
              </div>
            </div>
          );
        }
        const computeMonthBounds = (ym) => {
          if (!/^\d{4}-\d{2}$/.test(String(ym || ""))) return { start: "", end: "" };
          const [yy, mm] = ym.split("-").map(Number);
          const lastDay = new Date(yy, mm, 0).getDate();
          return {
            start: `${yy}-${String(mm).padStart(2, "0")}-01`,
            end: `${yy}-${String(mm).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
          };
        };
        const handleSplitSubmit = () => {
          const { start, end } = computeMonthBounds(splitMonthYm);
          submitAdjustment({
            mode: "split_retainer_extra_to_project",
            jobInvoiceId: primaryJobInvoiceId,
            retainerAmount: Number(defaultRetainerKeep.toFixed(2)),
            extraAmount: Number(defaultExtraAmt.toFixed(2)),
            extraJobName: splitJobName.trim() || "Additional hours",
            extraStartDate: start,
            extraEndDate: end,
            copyCommission: hasRetainerCommission ? splitCopyCommission : false,
          });
        };
        return (
          <div
            style={{
              padding: "7px 9px",
              backgroundColor: "#eff6ff",
              border: "1px solid #bfdbfe",
              borderRadius: "5px",
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            }}
          >
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#1e3a8a" }}>
              Split extra to ad-hoc project
              {primaryInvoiceRef ? ` (${primaryInvoiceRef}: £${defaultRetainerKeep.toFixed(2)} retainer + £${defaultExtraAmt.toFixed(2)} extra)` : ""}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0, maxWidth: "100%" }}>
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#334155", display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: "4px", minWidth: 0, maxWidth: "100%" }}>
                Project name:
                <input
                  type="text"
                  value={splitJobName}
                  onChange={(e) => setSplitJobName(e.target.value)}
                  disabled={isBusy}
                  maxLength={120}
                  style={{ fontSize: "var(--pma-text-sm, 11px)", padding: "3px 6px", border: "1px solid #cbd5e1", borderRadius: "4px", width: "min(180px, 100%)", minWidth: 0, maxWidth: "100%", boxSizing: "border-box", backgroundColor: "#ffffff" }}
                />
              </label>
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#334155", display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: "4px", minWidth: 0, maxWidth: "100%" }}>
                Month:
                <input
                  type="month"
                  value={splitMonthYm}
                  onChange={(e) => setSplitMonthYm(e.target.value)}
                  disabled={isBusy}
                  style={{ fontSize: "var(--pma-text-sm, 11px)", padding: "2px 6px", border: "1px solid #cbd5e1", borderRadius: "4px", minWidth: 0, maxWidth: "100%", boxSizing: "border-box", backgroundColor: "#ffffff" }}
                />
              </label>
            </div>
            {hasRetainerCommission && (
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#334155", display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={splitCopyCommission}
                  onChange={(e) => setSplitCopyCommission(e.target.checked)}
                  disabled={isBusy}
                />
                Apply retainer commission{retainerCommissionSummary ? ` (${retainerCommissionSummary})` : ""}
              </label>
            )}
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                onClick={handleSplitSubmit}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                  backgroundColor: "#1d4ed8", color: "#ffffff", border: "1px solid #1e40af", borderRadius: "5px",
                  cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                }}
              >
                {busyMode === "split_retainer_extra_to_project"
                  ? "Splitting..."
                  : `Split £${defaultExtraAmt.toFixed(2)} to ad-hoc project`}
              </button>
              {collapseSplitByDefault && (
                <button
                  type="button"
                  className="triage-btn"
                  disabled={isBusy}
                  onClick={() => setSplitPanelExpanded(false)}
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)", fontWeight: "500", padding: "4px 8px",
                    backgroundColor: "transparent", color: "#475569", border: "none",
                    cursor: isBusy ? "wait" : "pointer", textDecoration: "underline",
                  }}
                >
                  Cancel
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {alertType === "revenue_mismatch" && !(isFixedRetainerPeriod && !isRechargedOnlyMismatch) && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="triage-btn"
              disabled={isBusy}
              onClick={() => submitAdjustment({ mode: "match_invoiced_revenue", includeRecharged: hasRechargedDiff })}
              style={{
                fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                backgroundColor: "#2563eb", color: "#ffffff", border: "1px solid #1d4ed8", borderRadius: "5px",
                cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
              }}
            >
              {busyMode === "match_invoiced_revenue"
                ? "Updating..."
                : hasRechargedDiff
                  ? `Match budget to invoiced (${formatSignedGbp(totalInvoiced, { useCommas: true })})`
                  : `Match revenue to invoiced (${formatSignedGbp(feeInvoiced, { useCommas: true })})`}
            </button>
            {hasManualPlaceholders && (
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                onClick={() =>
                  submitAdjustment({
                    mode: "match_actual_invoices_remove_placeholders",
                    includeRecharged: hasActualRechargedDiff,
                  })
                }
                style={{
                  fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                  backgroundColor: "#ffffff", color: "#1e40af", border: "1px solid #93c5fd", borderRadius: "5px",
                  cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                }}
              >
                {busyMode === "match_actual_invoices_remove_placeholders"
                  ? "Updating..."
                  : hasActualRechargedDiff
                    ? `Match budget to actual invoices (${formatSignedGbp(actualTotalInvoiced, { useCommas: true })}) & remove placeholders`
                    : `Match revenue to actual invoices (${formatSignedGbp(actualFeeInvoiced, { useCommas: true })}) & remove placeholders`}
              </button>
            )}
            {canMatchPlaceholdersToRevenue && (
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                title={`Reduce ${manualPlaceholderCount} manual placeholder${manualPlaceholderCount === 1 ? "" : "s"}${manualPlaceholderCount > 1 ? " proportionally" : ""} from ${formatSignedGbp(manualPlaceholderTotal, { useCommas: true })} to ${formatSignedGbp(targetPlaceholderTotal, { useCommas: true })} so total invoiced matches ${formatSignedGbp(billableBudget, { useCommas: true })}`}
                onClick={() => submitAdjustment({ mode: "match_placeholders_to_revenue" })}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                  backgroundColor: "#ffffff", color: "#1e40af", border: "1px solid #93c5fd", borderRadius: "5px",
                  cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                }}
              >
                {busyMode === "match_placeholders_to_revenue" ? "Updating..." : "Match placeholders to revenue"}
              </button>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>
              {showRecharged ? "Custom fee revenue:" : "Custom revenue:"}
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "5px", backgroundColor: "#ffffff", padding: "0 6px" }}>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginRight: "2px" }}>£</span>
              <input
                type="number" step="0.01" min="0"
                value={customRevenueInput}
                onChange={(e) => setCustomRevenueInput(e.target.value)}
                disabled={isBusy}
                style={{ width: "80px", border: "none", outline: "none", fontSize: "var(--pma-text-sm, 11.5px)", padding: "3px 2px", backgroundColor: "transparent" }}
              />
            </div>
            {showRecharged && (
              <>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>Recharged:</span>
                <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "5px", backgroundColor: "#ffffff", padding: "0 6px" }}>
                  <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginRight: "2px" }}>£</span>
                  <input
                    type="number" step="0.01" min="0"
                    value={customRechargedInput}
                    onChange={(e) => setCustomRechargedInput(e.target.value)}
                    disabled={isBusy}
                    style={{ width: "74px", border: "none", outline: "none", fontSize: "var(--pma-text-sm, 11.5px)", padding: "3px 2px", backgroundColor: "transparent" }}
                  />
                </div>
              </>
            )}
            <button
              type="button"
              className="triage-btn"
              disabled={isBusy}
              onClick={() => submitAdjustment({
                mode: "custom_revenue",
                newFeeRevenue: customRevenueInput,
                ...(showRecharged ? { newRechargedExpenses: customRechargedInput } : {}),
              })}
              style={{
                fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                backgroundColor: "#0f766e", color: "#ffffff", border: "1px solid #115e59", borderRadius: "5px",
                cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
              }}
            >
              {busyMode === "custom_revenue" ? "Saving..." : "Apply"}
            </button>
          </div>
        </>
      )}

      {(alertType === "direct_costs_mismatch" || alertType === "unreceived_expenses") && (
        isFixedRetainerPeriod && alertType === "unreceived_expenses" ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              {receivedExpenses > 0.01 ? (
                <button
                  type="button"
                  className="triage-btn"
                  disabled={isBusy}
                  onClick={() => submitAdjustment({ mode: "match_period_received_expenses" })}
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                    backgroundColor: "#2563eb", color: "#ffffff", border: "1px solid #1d4ed8", borderRadius: "5px",
                    cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                  }}
                >
                  {busyMode === "match_period_received_expenses"
                    ? "Updating..."
                    : `Cap ${periodLabel} direct costs at ${formatSignedGbp(receivedExpenses, { useCommas: true })}`}
                </button>
              ) : (
                <button
                  type="button"
                  className="triage-btn"
                  disabled={isBusy}
                  onClick={() => submitAdjustment({ mode: "zero_period_direct_costs" })}
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                    backgroundColor: "#2563eb", color: "#ffffff", border: "1px solid #1d4ed8", borderRadius: "5px",
                    cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                  }}
                >
                  {busyMode === "zero_period_direct_costs"
                    ? "Updating..."
                    : `Set ${periodLabel} direct costs to £0.00`}
                </button>
              )}
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                onClick={() => submitAdjustment({ mode: "match_received_expenses" })}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)", fontWeight: "500", padding: "4px 9px",
                  backgroundColor: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "5px",
                  cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                }}
              >
                {busyMode === "match_received_expenses"
                  ? "Updating..."
                  : `Update monthly direct costs to ${formatSignedGbp(receivedExpenses, { useCommas: true })}`}
              </button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>Custom {periodLabel} budget:</span>
              <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "5px", backgroundColor: "#ffffff", padding: "0 6px" }}>
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginRight: "2px" }}>£</span>
                <input
                  type="number" step="0.01" min="0"
                  value={customDirectCostsInput}
                  onChange={(e) => setCustomDirectCostsInput(e.target.value)}
                  disabled={isBusy}
                  style={{ width: "80px", border: "none", outline: "none", fontSize: "var(--pma-text-sm, 11.5px)", padding: "3px 2px", backgroundColor: "transparent" }}
                />
              </div>
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                onClick={() => submitAdjustment({ mode: "custom_period_direct_costs", newDirectCosts: customDirectCostsInput })}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                  backgroundColor: "#0f766e", color: "#ffffff", border: "1px solid #115e59", borderRadius: "5px",
                  cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                }}
              >
                {busyMode === "custom_period_direct_costs" ? "Saving..." : `Apply to ${periodLabel}`}
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                onClick={() => submitAdjustment({
                  mode: alertType === "unreceived_expenses" ? "match_received_expenses" : "match_expenses_budget",
                })}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                  backgroundColor: "#2563eb", color: "#ffffff", border: "1px solid #1d4ed8", borderRadius: "5px",
                  cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                }}
              >
                {busyMode === "match_received_expenses" || busyMode === "match_expenses_budget"
                  ? "Updating..."
                  : alertType === "unreceived_expenses"
                    ? `Match budget to received (${formatSignedGbp(receivedExpenses, { useCommas: true })})`
                    : `Match budget to expenses (${formatSignedGbp(totalExpenses, { useCommas: true })})`}
              </button>
              {alertType === "unreceived_expenses" && directCostsBudget > 0.01 && receivedExpenses <= 0.01 && (
                <button
                  type="button"
                  className="triage-btn"
                  disabled={isBusy}
                  onClick={() => submitAdjustment({ mode: "zero_direct_costs" })}
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)", fontWeight: "500", padding: "4px 9px",
                    backgroundColor: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "5px",
                    cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                  }}
                >
                  {busyMode === "zero_direct_costs" ? "Updating..." : "Set direct costs to £0.00"}
                </button>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>Custom direct cost budget:</span>
              <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "5px", backgroundColor: "#ffffff", padding: "0 6px" }}>
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginRight: "2px" }}>£</span>
                <input
                  type="number" step="0.01" min="0"
                  value={customDirectCostsInput}
                  onChange={(e) => setCustomDirectCostsInput(e.target.value)}
                  disabled={isBusy}
                  style={{ width: "80px", border: "none", outline: "none", fontSize: "var(--pma-text-sm, 11.5px)", padding: "3px 2px", backgroundColor: "transparent" }}
                />
              </div>
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                onClick={() => submitAdjustment({ mode: "custom_direct_costs", newDirectCosts: customDirectCostsInput })}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
                  backgroundColor: "#0f766e", color: "#ffffff", border: "1px solid #115e59", borderRadius: "5px",
                  cursor: isBusy ? "wait" : "pointer", opacity: isBusy ? 0.7 : 1,
                }}
              >
                {busyMode === "custom_direct_costs" ? "Saving..." : "Apply"}
              </button>
            </div>
          </>
        )
      )}

      {alertType === "uninvoiced_new_job" && (
        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>Push start date to:</span>
          <DateInput
            outputFormat="iso"
            value={pushStartDate}
            onChange={(e) => setPushStartDate(e.target.value)}
            disabled={isBusy}
            style={{ width: "auto", fontSize: "var(--pma-text-sm, 11.5px)", padding: "3px 7px", border: "1px solid #cbd5e1", borderRadius: "5px", backgroundColor: "#ffffff" }}
          />
          <button
            type="button"
            className="triage-btn"
            disabled={isBusy || !pushStartDate}
            onClick={() => submitAdjustment({ mode: "push_start_date", newStartDate: pushStartDate })}
            style={{
              fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 10px",
              backgroundColor: "#2563eb", color: "#ffffff", border: "1px solid #1d4ed8", borderRadius: "5px",
              cursor: isBusy ? "wait" : "pointer", opacity: isBusy || !pushStartDate ? 0.7 : 1,
            }}
          >
            {busyMode === "push_start_date" ? "Updating..." : "Update start date"}
          </button>
        </div>
      )}

      {overridePrompt && (
        <div style={{ marginTop: "2px", padding: "8px 10px", backgroundColor: "#fffbeb", border: "1px solid #fcd34d", borderRadius: "5px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e", display: "flex", flexDirection: "column", gap: "6px" }}>
          <div>{overridePrompt.message}</div>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {(overridePrompt.kind === "formula" || canCrmOverride) && (
              <button
                type="button"
                disabled={isBusy}
                onClick={handleRetryOverride}
                style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "4px 9px", backgroundColor: "#d97706", color: "#ffffff", border: "none", borderRadius: "4px", cursor: isBusy ? "wait" : "pointer" }}
              >
                {busyMode === "override" ? "Saving..." : overridePrompt.kind === "crm" ? "Confirm CRM override" : "Confirm overwrite"}
              </button>
            )}
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setOverridePrompt(null)}
              style={{ fontSize: "var(--pma-text-xs, 11px)", padding: "4px 9px", backgroundColor: "#ffffff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "4px", cursor: "pointer" }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {statusMsg && (
        <div
          style={{
            fontSize: "var(--pma-text-xs, 11.5px)",
            fontWeight: "600",
            padding: "5px 8px",
            borderRadius: "4px",
            backgroundColor: statusMsg.type === "error" ? "#fef2f2" : "#ecfdf5",
            color: statusMsg.type === "error" ? "#b91c1c" : "#065f46",
            border: `1px solid ${statusMsg.type === "error" ? "#fecaca" : "#a7f3d0"}`,
          }}
        >
          {statusMsg.text}
        </div>
      )}
    </div>
  );
}
