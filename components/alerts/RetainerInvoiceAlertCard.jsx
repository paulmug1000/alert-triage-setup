import React from "react";
import { formatJobEndDateDisplay, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatMoney, parseMoney } from "../../utils/formatMoney";
import {
  formatAttachedRetainerMatchJobLabel,
  resolveEffectiveRetainerMatchCase,
} from "../../utils/retainerPossibleMatchHelpers";
import ProactiveFinancialImpactNote from "./ProactiveFinancialImpactNote";

export default function RetainerInvoiceAlertCard({
  alert,
  isAdmin = false,
  isReadOnly = false,
  selectedClient = null,
  getClientInfoForAlert,
  freqLabel,
  onViewInvoiceDetails = null,
  onViewAttachedJob = null,
  setRetainerMoveInvoice = null,
  setRetainerAlertResolution = null,
  setRetainerSplitInvoice = null,
  setRetainerChangeSendDates = null,
}) {
  const m = alert?.metadata || {};
  const confirmedRow = m.confirmedRow || alert?.confirmedRow;
  const jobName = m.jobName || alert?.jobName;
  const endClientName = m.endClientName || alert?.endClientName;
  const revenue = m.revenue || alert?.revenue;
  const startDate = m.startDate || alert?.startDate;
  const endDate = m.endDate || alert?.endDate;
  const frequencyDays = m.frequencyDays || alert?.frequencyDays;
  const lastInvoiceDate = m.lastInvoiceDate || alert?.lastInvoiceDate;
  const expectedByDate = m.expectedByDate || alert?.expectedByDate;
  const possibleMatchInvoiceNo = m.possibleMatchInvoiceNo || alert?.possibleMatchInvoiceNo;
  const possibleMatchAmount = m.possibleMatchAmount || alert?.possibleMatchAmount;
  const possibleMatchSentDate = m.possibleMatchSentDate || alert?.possibleMatchSentDate;
  const possibleMatchConfidence = m.possibleMatchConfidence || alert?.possibleMatchConfidence;
  const possibleMatchJobUuid = m.possibleMatchJobUuid || alert?.possibleMatchJobUuid;
  const possibleMatchConfirmedRow = m.possibleMatchConfirmedRow || alert?.possibleMatchConfirmedRow;
  const possibleMatchParentRow = m.possibleMatchParentRow || alert?.possibleMatchParentRow;
  const possibleMatchJobClient = m.possibleMatchJobClient || alert?.possibleMatchJobClient;
  const possibleMatchJobName = m.possibleMatchJobName || alert?.possibleMatchJobName;
  const possibleMatchJobProjectCode = m.possibleMatchJobProjectCode || alert?.possibleMatchJobProjectCode;
  const possibleMatchRetainerSeriesId = m.possibleMatchRetainerSeriesId || alert?.possibleMatchRetainerSeriesId;
  const attachedJobLabelRaw = formatAttachedRetainerMatchJobLabel({
    jobClient: possibleMatchJobClient,
    jobName: possibleMatchJobName,
    fallbackEndClient: endClientName,
  });
  const displayAttachedJobLabel = attachedJobLabelRaw
    ? (isAdmin ? attachedJobLabelRaw : sanitizeSpreadsheetTerms(attachedJobLabelRaw))
    : "";
  const hasAttachedMatch = Boolean(
    possibleMatchJobUuid || possibleMatchParentRow || possibleMatchConfirmedRow || displayAttachedJobLabel
  );
  const canOpenAttachedJob = Boolean(
    typeof onViewAttachedJob === "function" &&
      (possibleMatchJobUuid || possibleMatchRetainerSeriesId || possibleMatchParentRow || possibleMatchConfirmedRow || possibleMatchJobName)
  );
  const clientInfoForCurrency = typeof getClientInfoForAlert === "function" ? getClientInfoForAlert(alert) : null;
  const currencySymbol = clientInfoForCurrency?.currencySymbol || selectedClient?.currencySymbol || m.currencySymbol || alert?.currencySymbol || undefined;
  const thousandsSeparator = clientInfoForCurrency?.thousandsSeparator || selectedClient?.thousandsSeparator || m.thousandsSeparator || alert?.thousandsSeparator || undefined;
  const fmtAmt = (v) => formatMoney(Number(v) || 0, 2, currencySymbol, thousandsSeparator);
  const possibleMatchStatus = m.possibleMatchStatus || alert?.possibleMatchStatus;
  const possibleMatchRetainerFeeAmount =
    m.possibleMatchRetainerFeeAmount ?? alert?.possibleMatchRetainerFeeAmount;
  const possibleMatchAdjustmentAmount =
    m.possibleMatchAdjustmentAmount ?? alert?.possibleMatchAdjustmentAmount;
  const adjustmentSummary = String(
    m.possibleMatchAdjustmentSummary || alert?.possibleMatchAdjustmentSummary || ""
  ).trim();

  const effectiveMatchCase = resolveEffectiveRetainerMatchCase(alert, m);
  const matchAmountNum = parseMoney(possibleMatchAmount);
  const expectedFeeNum = parseMoney(revenue);
  const retainerFeeNum = parseMoney(possibleMatchRetainerFeeAmount) || expectedFeeNum;
  const adjustmentNum =
    parseMoney(possibleMatchAdjustmentAmount) ||
    (retainerFeeNum > 0 && matchAmountNum > 0 ? matchAmountNum - retainerFeeNum : 0);

  const showSplitButton =
    Boolean(setRetainerSplitInvoice) &&
    effectiveMatchCase !== "credit_adjusted" &&
    !(matchAmountNum > 0 && expectedFeeNum > 0 && matchAmountNum <= expectedFeeNum + 0.01);

  const resolveTargetClient = () => {
    const clientInfo = typeof getClientInfoForAlert === "function" ? getClientInfoForAlert(alert) : null;
    const targetClientId =
      clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
    const targetClientName = alert?.clientName || selectedClient?.clientName || "";
    return { targetClientId, targetClientName };
  };

  const disabled = Boolean(isReadOnly);
  const inPulseSuffix = isAdmin ? " in Pulse" : "";
  const canShowActions = isAdmin ? Boolean(confirmedRow || jobName) : Boolean(jobName);
  const confidenceWord = possibleMatchConfidence === "high" ? "high" : "medium";

  const sharedPossibleMatchMeta = {
    possibleMatchSentDate,
    possibleMatchAmount,
    possibleMatchInvoiceNo,
    possibleMatchVatAmount: m.possibleMatchVatAmount || alert?.possibleMatchVatAmount,
    possibleMatchStatus,
    possibleMatchConfirmedRow,
    ...(possibleMatchParentRow ? { possibleMatchParentRow } : {}),
    ...(possibleMatchJobUuid ? { possibleMatchJobUuid } : {}),
    ...(possibleMatchJobClient ? { possibleMatchJobClient } : {}),
    ...(possibleMatchJobName ? { possibleMatchJobName } : {}),
    ...(possibleMatchJobProjectCode ? { possibleMatchJobProjectCode } : {}),
    ...(possibleMatchRetainerSeriesId ? { possibleMatchRetainerSeriesId } : {}),
  };

  const openAttachedJobDetails = () => {
    if (!canOpenAttachedJob) return;
    const { targetClientId, targetClientName } = resolveTargetClient();
    onViewAttachedJob({
      isOutgoings: false,
      client: clientInfoForCurrency
        ? { ...clientInfoForCurrency, ...(targetClientId ? { clientId: targetClientId } : {}) }
        : (targetClientName ? { clientName: targetClientName, ...(targetClientId ? { clientId: targetClientId } : {}) } : null),
      clientName: targetClientName,
      ...(targetClientId ? { clientId: targetClientId } : {}),
      tabName: "Confirmed",
      ...(possibleMatchJobUuid ? { jobUuid: possibleMatchJobUuid } : {}),
      ...(possibleMatchRetainerSeriesId ? { retainerSeriesId: possibleMatchRetainerSeriesId } : {}),
      rowNum: possibleMatchParentRow || possibleMatchConfirmedRow || null,
      jobName: possibleMatchJobName || "",
      endClientName: possibleMatchJobClient || endClientName || "",
      projectCode: possibleMatchJobProjectCode || "",
      sourceProactiveAlert: alert,
    });
  };

  const openMoveModal = () => {
    if (disabled || !setRetainerMoveInvoice) return;
    const { targetClientId, targetClientName } = resolveTargetClient();
    setRetainerMoveInvoice({
      alertMeta: {
        ...alert,
        ...m,
        confirmedRow,
        jobName,
        endClientName,
        lastInvoiceDate,
        expectedByDate,
        ...sharedPossibleMatchMeta,
        clientName: targetClientName,
      },
      alertKey: alert?.alertKey,
      ...(targetClientId ? { clientId: targetClientId } : {}),
    });
  };

  const openChangeAmountModal = () => {
    if (disabled || !setRetainerAlertResolution) return;
    const { targetClientId, targetClientName } = resolveTargetClient();
    setRetainerAlertResolution({
      resolutionType: "changeAmount",
      alertMeta: {
        ...alert,
        ...m,
        confirmedRow,
        jobName,
        endClientName,
        lastInvoiceDate,
        expectedByDate,
        ...sharedPossibleMatchMeta,
        clientName: targetClientName,
      },
      alertKey: alert?.alertKey,
      ...(targetClientId ? { clientId: targetClientId } : {}),
    });
  };

  const openSplitModal = () => {
    if (disabled || !setRetainerSplitInvoice) return;
    const { targetClientId, targetClientName } = resolveTargetClient();
    setRetainerSplitInvoice({
      alertMeta: {
        ...alert,
        ...m,
        confirmedRow,
        jobName,
        endClientName,
        lastInvoiceDate,
        ...sharedPossibleMatchMeta,
        clientName: targetClientName,
      },
      alertKey: alert?.alertKey,
      ...(targetClientId ? { clientId: targetClientId } : {}),
    });
  };

  const openEndRetainerModal = () => {
    if (disabled || !setRetainerAlertResolution) return;
    const { targetClientId, targetClientName } = resolveTargetClient();
    setRetainerAlertResolution({
      resolutionType: "end",
      alertMeta: {
        ...alert,
        ...m,
        confirmedRow,
        jobName,
        endClientName,
        lastInvoiceDate,
        clientName: targetClientName,
      },
      alertKey: alert?.alertKey,
      ...(targetClientId ? { clientId: targetClientId } : {}),
    });
  };

  const openChangeSendDatesModal = () => {
    if (disabled || !setRetainerChangeSendDates) return;
    const { targetClientId, targetClientName } = resolveTargetClient();
    setRetainerChangeSendDates({
      alert,
      alertMeta: {
        ...alert,
        ...m,
        confirmedRow,
        jobName,
        endClientName,
        clientName: targetClientName,
      },
      clientName: targetClientName,
      endClientName,
      jobName,
      confirmedRow,
      ...(targetClientId ? { clientId: targetClientId } : {}),
    });
  };

  const btnBase = {
    padding: "6px 12px",
    color: "#fff",
    border: "none",
    borderRadius: "6px",
    cursor: disabled ? "not-allowed" : "pointer",
    fontSize: "var(--pma-text-sm, 12px)",
    fontWeight: "600",
  };

  const moveButton = setRetainerMoveInvoice ? (
    <button
      key="move"
      className="triage-btn"
      disabled={disabled}
      onClick={openMoveModal}
      style={{ ...btnBase, background: disabled ? "#94a3b8" : "#059669" }}
    >
      {hasAttachedMatch ? "Move invoice to retainer" : "Attach invoice to retainer"}
    </button>
  ) : null;

  const changeAmountButton = setRetainerAlertResolution ? (
    <button
      key="change"
      className="triage-btn"
      disabled={disabled}
      onClick={openChangeAmountModal}
      style={{ ...btnBase, background: disabled ? "#94a3b8" : isAdmin ? "#7c3aed" : "#1976d2" }}
    >
      Change retainer amount
    </button>
  ) : null;

  const splitButton = showSplitButton ? (
    <button
      key="split"
      className="triage-btn"
      disabled={disabled}
      onClick={openSplitModal}
      style={{ ...btnBase, background: disabled ? "#94a3b8" : isAdmin ? "#0891b2" : "#0284c7" }}
    >
      Split invoice
    </button>
  ) : null;

  const changeSendDatesButton = setRetainerChangeSendDates ? (
    <button
      key="dates"
      className="triage-btn"
      disabled={disabled}
      onClick={openChangeSendDatesModal}
      style={{ ...btnBase, background: disabled ? "#94a3b8" : "#0284c7" }}
    >
      Change send dates
    </button>
  ) : null;

  return (
    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
      {endClientName && <div><strong>End client:</strong> {endClientName}</div>}
      {jobName && <div><strong>Job:</strong> {jobName}</div>}
      {revenue && <div><strong>Monthly revenue:</strong> {typeof revenue === "number" || /^-?\d+(?:\.\d+)?$/.test(String(revenue).trim()) ? fmtAmt(revenue) : revenue}</div>}
      {startDate && <div><strong>Contract period:</strong> {startDate} → {formatJobEndDateDisplay(endDate, endDate)}</div>}
      {frequencyDays && <div><strong>Invoice frequency:</strong> {typeof freqLabel === "function" ? freqLabel(frequencyDays) : `${frequencyDays} days`} (every ~{frequencyDays} days)</div>}
      {lastInvoiceDate && <div><strong>Last invoice sent:</strong> {lastInvoiceDate}</div>}
      {expectedByDate && <div><strong>Next expected by:</strong> {expectedByDate}</div>}
      {possibleMatchInvoiceNo && (
        <div style={{ marginTop: "6px", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
          {effectiveMatchCase === "credit_adjusted" && (
            <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#fffbeb", color: "#92400e", border: "1px solid #fde68a" }}>
              Full retainer fee with credit line - {confidenceWord} confidence
            </div>
          )}
          {effectiveMatchCase === "mixed_extra" && (
            <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#ecfeff", color: "#0e7490", border: "1px solid #a5f3fc" }}>
              Full retainer fee plus extra items - {confidenceWord} confidence
            </div>
          )}
          {effectiveMatchCase === "changed" && (
            <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }}>
              Possible retainer change - {confidenceWord} confidence
            </div>
          )}
          {effectiveMatchCase === "draft" && (
            <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" }}>
              Draft invoice found nearby
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <span><strong>{effectiveMatchCase === "draft" ? "Draft invoice found:" : "Invoice found:"}</strong> #{possibleMatchInvoiceNo} for {fmtAmt(matchAmountNum)}, sent {possibleMatchSentDate}</span>
            {typeof onViewInvoiceDetails === "function" && (
              <button
                type="button"
                onClick={() => onViewInvoiceDetails(alert, possibleMatchInvoiceNo, {
                  client: endClientName,
                  jobName,
                  amount: matchAmountNum || 0,
                  sentDate: possibleMatchSentDate || "",
                  status: effectiveMatchCase === "draft" ? "Draft" : "",
                })}
                style={{
                  padding: "1px 7px",
                  borderRadius: "5px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  fontWeight: "600",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                View details
              </button>
            )}
          </div>
          <div style={{ marginTop: "2px" }}>
            {hasAttachedMatch ? (
              displayAttachedJobLabel ? (
                <>
                  Already attached to job{" "}
                  {canOpenAttachedJob ? (
                    <button
                      type="button"
                      onClick={openAttachedJobDetails}
                      style={{
                        background: "none",
                        border: "none",
                        padding: 0,
                        margin: 0,
                        color: "#0284c7",
                        fontWeight: "600",
                        fontSize: "inherit",
                        textDecoration: "underline",
                        cursor: "pointer",
                        textAlign: "left",
                      }}
                      title="Open attached job details"
                    >
                      {displayAttachedJobLabel}
                    </button>
                  ) : (
                    <strong>{displayAttachedJobLabel}</strong>
                  )}
                </>
              ) : canOpenAttachedJob ? (
                <>
                  Already attached to{" "}
                  <button
                    type="button"
                    onClick={openAttachedJobDetails}
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      margin: 0,
                      color: "#0284c7",
                      fontWeight: "600",
                      fontSize: "inherit",
                      textDecoration: "underline",
                      cursor: "pointer",
                    }}
                    title="Open attached job details"
                  >
                    a confirmed job{inPulseSuffix}
                  </button>
                </>
              ) : (
                `Already attached to a confirmed job${inPulseSuffix}`
              )
            ) : (
              `Not yet attached to any confirmed job${inPulseSuffix}`
            )}
          </div>
          {effectiveMatchCase === "credit_adjusted" && (
            <div style={{ marginTop: "4px" }}>
              Includes the full {fmtAmt(retainerFeeNum)} retainer fee less {fmtAmt(Math.abs(adjustmentNum))} credit
              {adjustmentSummary ? ` (${adjustmentSummary})` : ""} — likely a one-off credit adjustment rather than a retainer value change.
            </div>
          )}
          {effectiveMatchCase === "mixed_extra" && (
            <div style={{ marginTop: "4px" }}>
              Includes the full {fmtAmt(retainerFeeNum)} retainer fee plus {fmtAmt(Math.abs(adjustmentNum))} in additional items
              {adjustmentSummary ? ` (${adjustmentSummary})` : ""} — split the invoice to keep the retainer at {fmtAmt(retainerFeeNum)}.
            </div>
          )}
          {effectiveMatchCase === "changed" && <div style={{ marginTop: "4px" }}>This may mean the retainer value has changed.</div>}
          {effectiveMatchCase === "matches" && <div style={{ marginTop: "4px" }}>Matches the expected retainer amount.</div>}
          {effectiveMatchCase === "draft" && <div style={{ marginTop: "4px" }}>It likely just needs sending.</div>}
        </div>
      )}
      <ProactiveFinancialImpactNote alert={alert} />
      {canShowActions && (
        <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          {possibleMatchInvoiceNo ? (
            effectiveMatchCase === "mixed_extra" && showSplitButton ? (
              <>
                {splitButton}
                {moveButton}
                {changeAmountButton}
              </>
            ) : (
              <>
                {moveButton}
                {changeAmountButton}
                {splitButton}
              </>
            )
          ) : (
            setRetainerAlertResolution && (
              <button
                className="triage-btn"
                disabled={disabled}
                onClick={openEndRetainerModal}
                style={{ ...btnBase, background: disabled ? "#94a3b8" : "#dc2626" }}
              >
                End retainer
              </button>
            )
          )}
          {changeSendDatesButton}
        </div>
      )}
    </div>
  );
}
