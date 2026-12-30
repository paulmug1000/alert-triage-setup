import React, { useState, useEffect, useMemo } from "react";
import { canUserOverrideCrm } from "../utils/crmSyncPermissions";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { formatMoney } from "../utils/formatMoney";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";

export default function UninvoicedRevenueQuickActions({
  alert,
  clientName = "",
  clientId = "",
  sessionId = "",
  isAdmin = false,
  user = null,
  onResolved,
  onUpdated = undefined,
  currencySymbol = undefined,
  thousandsSeparator = undefined,
}) {
  const m = alert?.metadata || {};
  const isReadOnly = Boolean(user?.isReadOnly);
  const appGlobals = useOptionalAppGlobals();
  const effectiveClientName = alert?.clientName || clientName;
  const clientMeta = useMemo(() => {
    const map = appGlobals?.allClientsMap;
    if (!effectiveClientName || !map) return null;
    if (map[effectiveClientName]) return map[effectiveClientName];
    const targetLower = String(effectiveClientName).trim().toLowerCase();
    return Object.values(map).find((c) => String(c?.clientName || "").trim().toLowerCase() === targetLower) || null;
  }, [appGlobals?.allClientsMap, effectiveClientName]);
  const resolvedCurrencySymbol =
    currencySymbol || m.currencySymbol || alert?.currencySymbol || clientMeta?.currencySymbol || "£";
  const resolvedThousandsSeparator =
    thousandsSeparator || m.thousandsSeparator || alert?.thousandsSeparator || clientMeta?.thousandsSeparator || (resolvedCurrencySymbol === "€" ? "." : ",");
  const fmtAmt = (val) => formatMoney(Number(val) || 0, 2, resolvedCurrencySymbol, resolvedThousandsSeparator);

  const feeRevenue = parseFloat(m.feeRevenue ?? alert?.feeRevenue ?? m.revenue ?? alert?.revenue ?? 0) || 0;
  const rechargedExpenses = parseFloat(m.rechargedExpenses ?? alert?.rechargedExpenses ?? 0) || 0;
  const feeInvoiced = parseFloat(m.feeInvoiced ?? alert?.feeInvoiced ?? m.totalInvoiced ?? alert?.totalInvoiced ?? 0) || 0;
  const rechargedInvoiced = parseFloat(m.rechargedInvoiced ?? alert?.rechargedInvoiced ?? 0) || 0;
  const totalInvoiced = parseFloat(m.totalInvoiced ?? alert?.totalInvoiced ?? 0) || 0;
  const uninvoicedRecharged = parseFloat(m.uninvoicedRecharged ?? alert?.uninvoicedRecharged ?? Math.max(0, rechargedExpenses - rechargedInvoiced)) || 0;
  const hasUninvoicedRecharged = uninvoicedRecharged > 0.01;
  const showRechargedInput = rechargedExpenses > 0.01 || rechargedInvoiced > 0.01;
  const isFixedRetainerPeriod = Boolean(m.isFixedRetainerPeriod || alert?.isFixedRetainerPeriod);
  const periodLabel = String(m.periodLabel || alert?.periodLabel || "this period").trim();

  const [customFeeInput, setCustomFeeInput] = useState(() => feeInvoiced.toFixed(2));
  const [customRechargedInput, setCustomRechargedInput] = useState(() => rechargedExpenses.toFixed(2));
  const [busyMode, setBusyMode] = useState("");
  const [statusMsg, setStatusMsg] = useState(null); // { type: "success" | "error", text: string }
  const [overridePrompt, setOverridePrompt] = useState(null); // { kind: "crm" | "formula", message: string, lastPayload: object }

  useEffect(() => {
    setCustomFeeInput(feeInvoiced.toFixed(2));
    setCustomRechargedInput(rechargedExpenses.toFixed(2));
  }, [alert?.alertKey, feeInvoiced, rechargedExpenses]);

  if (isReadOnly) {
    return null;
  }

  const canCrmOverride = canUserOverrideCrm(user);

  const submitAdjustment = async ({
    mode,
    includeRecharged = false,
    newFeeRevenue = undefined,
    newRechargedExpenses = undefined,
    crmOverride = false,
    confirmFormulaOverride = false,
  }) => {
    const busyKey =
      crmOverride || confirmFormulaOverride
        ? "override"
        : mode === "match_invoiced"
          ? includeRecharged
            ? "match_budget"
            : "match_fee"
          : mode;
    setBusyMode(busyKey);
    setStatusMsg(null);

    const requestPayload = {
      action: "adjust_uninvoiced_revenue",
      ...(clientId ? { clientId } : {}),
      clientName: alert?.clientName || clientName,
      jobUuid: m.jobUuid || alert?.jobUuid || undefined,
      confirmedRow: m.confirmedRow || alert?.confirmedRow || undefined,
      endClientName: m.endClientName || m.jobClient || alert?.endClientName || "",
      jobName: m.jobName || alert?.jobName || "",
      projectCode: m.projectCode || alert?.projectCode || "",
      ...(isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}),
      ...(m.retainerPeriodId || alert?.retainerPeriodId ? { retainerPeriodId: m.retainerPeriodId || alert?.retainerPeriodId } : {}),
      ...(m.periodIndex !== undefined || alert?.periodIndex !== undefined ? { periodIndex: m.periodIndex ?? alert?.periodIndex } : {}),
      ...(m.rowOffset !== undefined || alert?.rowOffset !== undefined ? { rowOffset: m.rowOffset ?? alert?.rowOffset } : {}),
      ...(m.periodYm || alert?.periodYm ? { periodYm: m.periodYm || alert?.periodYm } : {}),
      mode,
      includeRecharged: Boolean(includeRecharged),
      ...(mode === "custom" ? { newFeeRevenue } : {}),
      ...(mode === "custom" && showRechargedInput && newRechargedExpenses !== undefined ? { newRechargedExpenses } : {}),
      ...(crmOverride ? { crmOverride: true } : {}),
      ...(confirmFormulaOverride ? { confirmFormulaOverride: true } : {}),
      sessionId: sessionId || undefined,
      alertKey: alert?.alertKey || undefined,
      fingerprintHash: alert?.fingerprintHash || undefined,
    };

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestPayload),
      });
      const data = await res.json();

      if (data?.requiresCrmOverride) {
        const msg = isAdmin
          ? data.error || data.message || "This job's revenue is locked by CRM sync."
          : sanitizeSpreadsheetTerms(data.error || data.message || "This job's revenue is locked by CRM sync.");
        setOverridePrompt({ kind: "crm", message: msg, lastPayload: requestPayload });
        return;
      }

      if (data?.requiresFormulaOverride) {
        const msg = isAdmin
          ? data.error || data.message || "This field currently uses a formula. Confirm to overwrite with a fixed value."
          : sanitizeSpreadsheetTerms(data.error || data.message || "This value is calculated automatically. Confirm to overwrite with a fixed amount.");
        setOverridePrompt({ kind: "formula", message: msg, lastPayload: requestPayload });
        return;
      }

      if (!res.ok || !data?.success) {
        const errText = data?.error || "Failed to update revenue.";
        throw new Error(isAdmin ? errText : sanitizeSpreadsheetTerms(errText));
      }

      setOverridePrompt(null);

      if (data.resolved) {
        setStatusMsg({
          type: "success",
          text: `Revenue updated to ${fmtAmt(data.feeRevenue)} — alert resolved.`,
        });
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
              resolution: `Adjusted revenue to ${fmtAmt(data.feeRevenue)}`,
            }),
          }).catch(() => {});
          if (sessionId) {
            fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "remove_alert",
                sessionId,
                alertId: alert.alertKey,
              }),
            }).catch(() => {});
          }
        }
        setTimeout(() => {
          if (typeof onResolved === "function") {
            onResolved(alert, data);
          }
        }, 220);
      } else {
        setStatusMsg({
          type: "success",
          text: `Revenue updated to ${fmtAmt(data.feeRevenue)} (${fmtAmt(data.uninvoicedAmount)} uninvoiced remaining).`,
        });
        if (typeof onUpdated === "function") {
          onUpdated(alert, data);
        }
      }
    } catch (err) {
      setStatusMsg({
        type: "error",
        text: err?.message || "Failed to update revenue.",
      });
    } finally {
      setBusyMode("");
    }
  };

  const handleRetryOverride = () => {
    if (!overridePrompt?.lastPayload) return;
    const p = overridePrompt.lastPayload;
    submitAdjustment({
      mode: p.mode,
      includeRecharged: Boolean(p.includeRecharged),
      newFeeRevenue: p.newFeeRevenue,
      newRechargedExpenses: p.newRechargedExpenses,
      crmOverride: overridePrompt.kind === "crm" ? true : Boolean(p.crmOverride),
      confirmFormulaOverride: overridePrompt.kind === "formula" ? true : Boolean(p.confirmFormulaOverride),
    });
  };

  const primaryLabel = isFixedRetainerPeriod
    ? totalInvoiced > 0.005
      ? `Cap ${periodLabel} fee at ${fmtAmt(feeInvoiced)}`
      : `Set ${periodLabel} fee to ${fmtAmt(0)}`
    : totalInvoiced > 0.005
      ? hasUninvoicedRecharged
        ? `Match budget to invoiced (${fmtAmt(totalInvoiced)})`
        : `Match revenue to invoiced (${fmtAmt(feeInvoiced)})`
      : `Set revenue to ${fmtAmt(0)}`;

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
      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
        <button
          type="button"
          className="triage-btn"
          disabled={isBusy}
          onClick={() =>
            submitAdjustment({
              mode: totalInvoiced > 0.005 ? "match_invoiced" : "zero",
              includeRecharged: hasUninvoicedRecharged,
            })
          }
          style={{
            fontSize: "var(--pma-text-xs, 11px)",
            fontWeight: "600",
            padding: "4px 10px",
            backgroundColor: "#2563eb",
            color: "#ffffff",
            border: "1px solid #1d4ed8",
            borderRadius: "5px",
            cursor: isBusy ? "wait" : "pointer",
            opacity: isBusy ? 0.7 : 1,
          }}
        >
          {busyMode === "match_budget" || busyMode === "match_fee" || busyMode === "zero"
            ? "Updating..."
            : primaryLabel}
        </button>

        {totalInvoiced > 0.005 && hasUninvoicedRecharged && (
          <button
            type="button"
            className="triage-btn"
            disabled={isBusy}
            onClick={() =>
              submitAdjustment({
                mode: "match_invoiced",
                includeRecharged: false,
              })
            }
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "500",
              padding: "4px 9px",
              backgroundColor: "#ffffff",
              color: "#1e293b",
              border: "1px solid #cbd5e1",
              borderRadius: "5px",
              cursor: isBusy ? "wait" : "pointer",
              opacity: isBusy ? 0.7 : 1,
            }}
          >
            {busyMode === "match_fee"
              ? "Updating..."
              : `Match fee only (${fmtAmt(feeInvoiced)})`}
          </button>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "4px",
            flexWrap: "wrap",
            marginLeft: "2px",
          }}
        >
          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>
            {showRechargedInput ? `Fee (${resolvedCurrencySymbol}):` : `Custom (${resolvedCurrencySymbol}):`}
          </span>
          <input
            type="number"
            min="0"
            step="0.01"
            value={customFeeInput}
            onChange={(e) => setCustomFeeInput(e.target.value)}
            disabled={isBusy}
            aria-label="Custom revenue amount"
            style={{
              width: "84px",
              fontSize: "var(--pma-text-sm, 11px)",
              padding: "3px 6px",
              border: "1px solid #cbd5e1",
              borderRadius: "4px",
              backgroundColor: "#ffffff",
              color: "#0f172a",
            }}
          />
          {showRechargedInput && (
            <>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>
                Recharged ({resolvedCurrencySymbol}):
              </span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={customRechargedInput}
                onChange={(e) => setCustomRechargedInput(e.target.value)}
                disabled={isBusy}
                aria-label="Custom recharged expenses amount"
                style={{
                  width: "78px",
                  fontSize: "var(--pma-text-sm, 11px)",
                  padding: "3px 6px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "4px",
                  backgroundColor: "#ffffff",
                  color: "#0f172a",
                }}
              />
            </>
          )}
          <button
            type="button"
            className="triage-btn"
            disabled={isBusy}
            onClick={() =>
              submitAdjustment({
                mode: "custom",
                newFeeRevenue: customFeeInput,
                ...(showRechargedInput ? { newRechargedExpenses: customRechargedInput } : {}),
              })
            }
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              padding: "4px 9px",
              backgroundColor: "#ffffff",
              color: "#0f172a",
              border: "1px solid #94a3b8",
              borderRadius: "5px",
              cursor: isBusy ? "wait" : "pointer",
              opacity: isBusy ? 0.7 : 1,
            }}
          >
            {busyMode === "custom" ? "Saving..." : isFixedRetainerPeriod ? `Apply to ${periodLabel}` : "Update revenue"}
          </button>
        </div>
      </div>

      {overridePrompt && (
        <div
          style={{
            padding: "6px 9px",
            backgroundColor: "#fffbeb",
            border: "1px solid #fcd34d",
            borderRadius: "5px",
            fontSize: "var(--pma-text-xs, 11px)",
            color: "#92400e",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            flexWrap: "wrap",
          }}
        >
          <span>{overridePrompt.message}</span>
          <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
            {(overridePrompt.kind === "formula" || canCrmOverride) && (
              <button
                type="button"
                className="triage-btn"
                disabled={isBusy}
                onClick={handleRetryOverride}
                style={{
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "600",
                  padding: "3px 8px",
                  backgroundColor: "#d97706",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "4px",
                  cursor: isBusy ? "wait" : "pointer",
                }}
              >
                {busyMode === "override"
                  ? "Updating..."
                  : overridePrompt.kind === "crm"
                    ? "Override CRM sync & update"
                    : "Confirm & overwrite"}
              </button>
            )}
            <button
              type="button"
              className="triage-btn"
              disabled={isBusy}
              onClick={() => setOverridePrompt(null)}
              style={{
                fontSize: "var(--pma-text-xs, 11px)",
                padding: "3px 7px",
                backgroundColor: "#ffffff",
                color: "#78350f",
                border: "1px solid #fcd34d",
                borderRadius: "4px",
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {statusMsg && (
        <div
          style={{
            fontSize: "var(--pma-text-xs, 11px)",
            fontWeight: "600",
            color: statusMsg.type === "error" ? "#b91c1c" : "#15803d",
          }}
        >
          {statusMsg.text}
        </div>
      )}
    </div>
  );
}
