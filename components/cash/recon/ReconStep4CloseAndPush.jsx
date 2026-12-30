import React, { useState, useMemo, useEffect } from "react";
import Spinner from "../../Spinner";
import UnmappedPlCategoriesBanner from "../../UnmappedPlCategoriesBanner";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { broadcastClientDataChanged } from "../../../utils/clientDataSync";
import { toast } from "../../../utils/toastManager";
import { formatReconGBP, formatSignedReconGBP, parseReconMoney, round2 } from "./reconWorkflowUtils";

export default function ReconStep4CloseAndPush({
  clientId,
  clientName,
  eomMonthKey = "",
  reconData,
  targetCol,
  unassignedOutgoingsCount = 0,
  linkedTask = null,
  isLinkedTaskDone = false,
  isAdmin = false,
  isReadOnly = false,
  onTaskMarkedDone,
  onReconRefresh,
  onJumpToStep,
}) {
  const [finalising, setFinalising] = useState(false);
  const [finaliseProgress, setFinaliseProgress] = useState("");
  const [syncingPlOnly, setSyncingPlOnly] = useState(false);
  const [markingActual, setMarkingActual] = useState(false);
  const [confirmFormulaOverride, setConfirmFormulaOverride] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setConfirmFormulaOverride(null);
    setError("");
  }, [clientId, clientName, reconData?.targetMonthKey]);

  const fmtErr = (msg, fallback) => (isAdmin ? msg || fallback : sanitizeSpreadsheetTerms(msg || fallback));

  const scorecard = useMemo(() => {
    const rows = reconData?.rows || [];
    const cols = reconData?.selectedCols || [];
    const tIdx = targetCol ? cols.findIndex((c) => c.colIdx === targetCol.colIdx) : -1;
    const findVal = (pred) => {
      if (tIdx === -1) return { has: false, val: 0 };
      const r = rows.find(pred);
      const cell = r?.cells?.[tIdx];
      if (!cell) return { has: false, val: 0 };
      const hasRaw = cell.numVal !== null && cell.numVal !== undefined && Number.isFinite(Number(cell.numVal));
      const strVal = String(cell.v ?? "").trim();
      if (!hasRaw && !strVal) return { has: false, val: 0 };
      return { has: true, val: round2(hasRaw ? Number(cell.numVal) : parseReconMoney(strVal)) };
    };
    const opening = findVal((r) => String(r.label || "").toLowerCase().trim() === "opening balance");
    const net = findVal((r) => String(r.label || "").toLowerCase().includes("net cash movement"));
    const closing = findVal((r) => String(r.label || "").toLowerCase().trim() === "closing balance");
    const actual = findVal((r) => String(r.label || "").toLowerCase().includes("actual closing balance"));
    const diff = findVal((r) => Boolean(r.isDifferenceRow));
    const computedDiff = actual.has && closing.has ? round2(actual.val - closing.val) : diff.has ? diff.val : null;
    return { opening, net, closing, actual, diff: computedDiff };
  }, [reconData, targetCol]);

  const quarantined = useMemo(
    () => (Array.isArray(reconData?.quarantinedCategories) ? reconData.quarantinedCategories : []),
    [reconData?.quarantinedCategories]
  );

  const inBalance = scorecard.diff !== null && Math.abs(scorecard.diff) < 0.05;
  const targetLabel = reconData?.targetMonthLabel || reconData?.targetMonthKey || "this month";
  const tabName = reconData?.reconTabName || "";
  const isMonthReady = Boolean(reconData?.isReconciledComplete);

  const effectiveWorkMonthKey = useMemo(() => {
    const tmk = String(reconData?.targetMonthKey || "").trim();
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(tmk);
    if (m) {
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
    return String(eomMonthKey || "").trim();
  }, [reconData?.targetMonthKey, eomMonthKey]);

  const runExpenseBreakdownSync = async () => {
    const resp = await fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "sync_client_expense_breakdown",
        clientId,
        clientName,
        targetMonthKey: reconData?.targetMonthKey || "",
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.success) {
      throw new Error(json.error || "Failed to sync outgoings P&L breakdown.");
    }
    return json;
  };

  const handleFinaliseMonth = async () => {
    if (isReadOnly || !clientId || !tabName) return;
    if (unassignedOutgoingsCount > 0) {
      setError(`Assign P&L categories to ${unassignedOutgoingsCount} remaining unreconciled outgoing item${unassignedOutgoingsCount === 1 ? "" : "s"} in Step 2 before finalising.`);
      return;
    }
    setFinalising(true);
    setError("");
    try {
      setFinaliseProgress("Marking month ready for automated P&L updates...");
      const readyResp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_recon_month_ready",
          clientId,
          clientName,
          tabName,
          isComplete: true,
        }),
      });
      const readyJson = await readyResp.json().catch(() => ({}));
      if (!readyResp.ok || !readyJson.success) {
        throw new Error(readyJson.error || "Failed to mark month ready.");
      }

      setFinaliseProgress("Syncing actual P&L expenses to Outgoings...");
      const syncRes = await runExpenseBreakdownSync();

      if (linkedTask && !isLinkedTaskDone && onTaskMarkedDone) {
        setFinaliseProgress("Completing end-of-month task...");
        onTaskMarkedDone(clientName, linkedTask.taskId);
      }

      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash", "outgoings", "expenses"],
        source: "guided_recon_finalise",
      });
      setFinaliseProgress("");
      const qCount =
        Number(syncRes?.newlyQuarantinedCount || 0) ||
        (Array.isArray(syncRes?.quarantinedCategories) ? syncRes.quarantinedCategories.length : 0);
      if (qCount > 0) {
        toast.info(
          `${targetLabel} finalised, with ${qCount} unmapped P&L categor${qCount === 1 ? "y" : "ies"} ready to classify above.`
        );
      } else {
        toast.success(`${targetLabel} cashflow reconciliation finalised and P&L actuals synced.`);
      }
      await onReconRefresh?.();
    } catch (err) {
      setFinaliseProgress("");
      setError(fmtErr(err?.message, "Failed to finalise reconciliation."));
    } finally {
      setFinalising(false);
    }
  };

  const handleResyncPlOnly = async () => {
    if (isReadOnly || !clientId) return;
    setSyncingPlOnly(true);
    setError("");
    try {
      const syncRes = await runExpenseBreakdownSync();
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["outgoings", "expenses"],
        source: "guided_recon_pl_sync",
      });
      const qCount =
        Number(syncRes?.newlyQuarantinedCount || 0) ||
        (Array.isArray(syncRes?.quarantinedCategories) ? syncRes.quarantinedCategories.length : 0);
      if (qCount > 0) {
        toast.info(
          `Synced P&L actuals. ${qCount} unmapped P&L categor${qCount === 1 ? "y" : "ies"} ready to classify above.`
        );
      } else {
        toast.success("Synced P&L actuals to Outgoings.");
      }
      await onReconRefresh?.();
    } catch (err) {
      setError(fmtErr(err?.message, "Failed to sync P&L actuals."));
    } finally {
      setSyncingPlOnly(false);
    }
  };

  const handleUnlockMonth = async () => {
    if (isReadOnly || !clientId || !tabName) return;
    setFinalising(true);
    setError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_recon_month_ready",
          clientId,
          clientName,
          tabName,
          isComplete: false,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to unlock month.");
      }
      toast.info(`Unlocked ${targetLabel}.`);
      await onReconRefresh?.();
    } catch (err) {
      setError(fmtErr(err?.message, "Failed to unlock month."));
    } finally {
      setFinalising(false);
    }
  };

  const handleMarkMonthActual = async (confirmedOverride = false) => {
    if (isReadOnly || !clientName || !effectiveWorkMonthKey) return;
    setMarkingActual(true);
    setError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_mark_month_actual",
          ...(clientId ? { clientId } : {}),
          clientName,
          workMonthKey: effectiveWorkMonthKey,
          ...(confirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (json?.requiresFormulaOverride) {
        const rawWarn = json.error || json.message || "Some figures have custom overrides. Confirm to mark this month as actual.";
        setConfirmFormulaOverride(isAdmin ? rawWarn : sanitizeSpreadsheetTerms(rawWarn));
        return;
      }
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to mark month as actual.");
      }
      setConfirmFormulaOverride(null);
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash", "views"],
        source: "guided_recon_mark_actual",
      });
      toast.success(`Marked ${targetLabel} as actual on Performance.`);
      await onReconRefresh?.();
    } catch (err) {
      setError(fmtErr(err?.message, "Failed to mark month as actual."));
    } finally {
      setMarkingActual(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {quarantined.length > 0 && (
        <UnmappedPlCategoriesBanner
          categories={quarantined}
          clientId={clientId}
          clientName={clientName}
          targetMonthLabel={targetLabel}
          highlightedMonthKeys={reconData?.targetMonthKey ? [reconData.targetMonthKey] : []}
          isReadOnly={isReadOnly}
          isAdmin={isAdmin}
          onCategoryClassified={onReconRefresh}
        />
      )}

      {/* Tie-out scorecard */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "18px 20px",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px", flexWrap: "wrap", gap: "8px" }}>
          <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700", color: "#0f172a" }}>
            Cashflow tie-out for {targetLabel}
          </h3>
          <span style={{
            padding: "4px 10px",
            borderRadius: "999px",
            fontSize: "12px",
            fontWeight: "600",
            background: !scorecard.actual.has ? "#fffbeb" : inBalance ? "#dcfce7" : "#fef2f2",
            color: !scorecard.actual.has ? "#92400e" : inBalance ? "#166534" : "#991b1b",
            border: !scorecard.actual.has ? "1px solid #fde68a" : inBalance ? "1px solid #86efac" : "1px solid #fecaca",
          }}>
            {!scorecard.actual.has
              ? "Actual closing balance missing"
              : inBalance
                ? `In balance (${formatReconGBP(0)})`
                : `Closing difference: ${formatSignedReconGBP(scorecard.diff)}`}
          </span>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
          {[
            { label: "Opening balance", val: scorecard.opening.has ? formatReconGBP(scorecard.opening.val) : "—" },
            { label: "Net cash movement", val: scorecard.net.has ? formatSignedReconGBP(scorecard.net.val) : "—" },
            { label: "Modelled closing", val: scorecard.closing.has ? formatReconGBP(scorecard.closing.val) : "—" },
            { label: "Actual closing bank", val: scorecard.actual.has ? formatReconGBP(scorecard.actual.val) : "Not entered" },
          ].map((card) => (
            <div key={card.label} style={{ padding: "12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
              <div style={{ fontSize: "11px", color: "#64748b", marginBottom: "3px" }}>{card.label}</div>
              <div style={{ fontSize: "15px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                {card.val}
              </div>
            </div>
          ))}
        </div>

        {(!scorecard.actual.has || !inBalance || unassignedOutgoingsCount > 0) && (
          <div style={{ marginTop: "14px", display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {!scorecard.actual.has && (
              <button
                type="button"
                onClick={() => onJumpToStep?.(1)}
                style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #fde68a", background: "#fffbeb", color: "#92400e", fontSize: "12px", fontWeight: "600", cursor: "pointer" }}
              >
                Enter closing bank balance (Step 1)
              </button>
            )}
            {unassignedOutgoingsCount > 0 && (
              <button
                type="button"
                onClick={() => onJumpToStep?.(2)}
                style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #fde68a", background: "#fffbeb", color: "#92400e", fontSize: "12px", fontWeight: "600", cursor: "pointer" }}
              >
                Categorise {unassignedOutgoingsCount} outgoing line{unassignedOutgoingsCount === 1 ? "" : "s"} (Step 2)
              </button>
            )}
            {scorecard.actual.has && !inBalance && (
              <button
                type="button"
                onClick={() => onJumpToStep?.(3)}
                style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #fecaca", background: "#fef2f2", color: "#991b1b", fontSize: "12px", fontWeight: "600", cursor: "pointer" }}
              >
                Review category variances (Step 3)
              </button>
            )}
          </div>
        )}
      </div>

      {/* Unified close actions */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "18px 20px",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      }}>
        <div>
          <h3 style={{ margin: "0 0 4px", fontSize: "15px", fontWeight: "700", color: "#0f172a" }}>
            Finalise &amp; push actuals
          </h3>
          <p style={{ margin: 0, fontSize: "12.5px", color: "#64748b", lineHeight: 1.45 }}>
            Marks {targetLabel} ready for automated P&amp;L updates, syncs actual expenses into Outgoings, and completes the linked end-of-month task.
          </p>
        </div>

        {error && (
          <div style={{ padding: "9px 12px", borderRadius: "7px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "12.5px" }}>
            {error}
          </div>
        )}

        {confirmFormulaOverride && (
          <div style={{ padding: "10px 12px", borderRadius: "7px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "12.5px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <span>{fmtErr(confirmFormulaOverride, "Confirm overriding custom values to mark this month as actual.")}</span>
            <button
              type="button"
              disabled={markingActual}
              onClick={() => handleMarkMonthActual(true)}
              style={{ padding: "5px 12px", borderRadius: "6px", border: "none", background: "#b45309", color: "#ffffff", fontSize: "12px", fontWeight: "600", cursor: "pointer" }}
            >
              Confirm &amp; mark actual
            </button>
          </div>
        )}

        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={finalising || isReadOnly}
            onClick={handleFinaliseMonth}
            style={{
              padding: "9px 18px",
              borderRadius: "8px",
              border: "none",
              background: isMonthReady && isLinkedTaskDone ? "#15803d" : "#0047AB",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: "600",
              cursor: finalising || isReadOnly ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "7px",
            }}
          >
            {finalising && <Spinner size={13} color="#ffffff" />}
            <span>
              {isMonthReady && isLinkedTaskDone
                ? "Re-sync & confirm complete"
                : "Finalise & complete cashflow recon"}
            </span>
          </button>

          <button
            type="button"
            disabled={syncingPlOnly || isReadOnly}
            onClick={handleResyncPlOnly}
            style={{
              padding: "8px 14px",
              borderRadius: "8px",
              border: "1px solid #cbd5e1",
              background: "#f8fafc",
              color: "#334155",
              fontSize: "12.5px",
              fontWeight: "600",
              cursor: syncingPlOnly || isReadOnly ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {syncingPlOnly && <Spinner size={12} />}
            <span>Re-sync Outgoings P&amp;L</span>
          </button>

          {effectiveWorkMonthKey && (
            <button
              type="button"
              disabled={markingActual || isReadOnly}
              onClick={() => handleMarkMonthActual(false)}
              style={{
                padding: "8px 14px",
                borderRadius: "8px",
                border: "1px solid #bfdbfe",
                background: "#eff6ff",
                color: "#1d4ed8",
                fontSize: "12.5px",
                fontWeight: "600",
                cursor: markingActual || isReadOnly ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {markingActual && <Spinner size={12} />}
              <span>Mark {targetLabel} actual on Performance</span>
            </button>
          )}

          {isMonthReady && !isReadOnly && (
            <button
              type="button"
              disabled={finalising}
              onClick={handleUnlockMonth}
              style={{
                padding: "8px 12px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#64748b",
                fontSize: "12px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              Unlock month
            </button>
          )}
        </div>

        {finaliseProgress && (
          <div style={{ fontSize: "12px", color: "#0284c7", display: "flex", alignItems: "center", gap: "6px" }}>
            <Spinner size={11} />
            <span>{finaliseProgress}</span>
          </div>
        )}
      </div>

      <div>
        <button
          type="button"
          onClick={() => onJumpToStep?.(3)}
          style={{
            padding: "8px 14px",
            background: "#ffffff",
            color: "#334155",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            fontSize: "13px",
            fontWeight: "600",
            cursor: "pointer",
          }}
        >
          Back to reconcile categories
        </button>
      </div>
    </div>
  );
}
