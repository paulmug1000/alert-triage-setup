import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import React, { useState, useEffect, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import { formatMoney as universalFormatMoney, parseMoney } from "../services/deepDiveHelper";
import { sanitizeSpreadsheetTerms } from "../utils/sanitizeSpreadsheetTerms";
import { useModalEscape } from "../hooks/useModalEscape";
import { formatPulseMonthYm } from "../utils/cashflowHorizonAndBasisHelper";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseAmt(val, thousandsSeparator = ",") {
  if (val === null || val === undefined || val === "") return 0;
  return round2(parseMoney(val, thousandsSeparator));
}

function createInstId() {
  return `inst_${Math.random().toString(36).slice(2, 9)}`;
}

export default function ActualTaxBillModal({
  isOpen,
  onClose,
  clientId,
  clientName,
  billContext,
  taxPaymentMethod = "Standard",
  currencySymbol = "£",
  thousandsSeparator = ",",
  horizonMonths = [],
  isSysAdmin = false,
  onSaved,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen && billContext));
  const isTransfersMode = String(taxPaymentMethod || "").toLowerCase().startsWith("transfer");

  const [direction, setDirection] = useState("payable"); // payable | refund | nil
  const [absAmountStr, setAbsAmountStr] = useState("0");
  const [cashflowMode, setCashflowMode] = useState("standard"); // standard | transfers_pot_only | transfers_rebalance
  const [scheduleMode, setScheduleMode] = useState("single"); // single | split
  const [singlePaymentYm, setSinglePaymentYm] = useState("");
  const [instalments, setInstalments] = useState([]);
  const [splitCount, setSplitCount] = useState(3);
  const [splitStartYm, setSplitStartYm] = useState("");
  const [rebalanceDirection, setRebalanceDirection] = useState("topup"); // topup | sweepback
  const [rebalanceScheduleMode, setRebalanceScheduleMode] = useState("single");
  const [rebalanceSingleYm, setRebalanceSingleYm] = useState("");
  const [rebalanceAbsStr, setRebalanceAbsStr] = useState("0");
  const [rebalanceItems, setRebalanceItems] = useState([]);
  const [status, setStatus] = useState("confirmed");
  const [source, setSource] = useState("Client");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [error, setError] = useState(null);
  const baselineSnapshotRef = useRef("");

  const serializeTaxBillDraft = (d) =>
    JSON.stringify({
      direction: d.direction,
      absAmountStr: d.absAmountStr,
      cashflowMode: d.cashflowMode,
      scheduleMode: d.scheduleMode,
      singlePaymentYm: d.singlePaymentYm,
      instalments: (d.instalments || []).map((r) => ({
        payment_ym: r.payment_ym,
        amountStr: r.amountStr,
        note: r.note || "",
      })),
      rebalanceDirection: d.rebalanceDirection,
      rebalanceScheduleMode: d.rebalanceScheduleMode,
      rebalanceSingleYm: d.rebalanceSingleYm,
      rebalanceAbsStr: d.rebalanceAbsStr,
      rebalanceItems: (d.rebalanceItems || []).map((r) => ({
        payment_ym: r.payment_ym,
        amountStr: r.amountStr,
        note: r.note || "",
      })),
      status: d.status,
      source: d.source,
      reference: d.reference,
      notes: d.notes,
    });

  const fmtMoney = (val) => universalFormatMoney(Number(val) || 0, 2, currencySymbol, thousandsSeparator);

  const monthOptions = useMemo(() => {
    const map = new Map();
    for (const m of horizonMonths || []) {
      if (m?.ym && !map.has(m.ym)) map.set(m.ym, formatPulseMonthYm(m.ym || m.label));
    }
    if (billContext?.defaultDueYm && !map.has(billContext.defaultDueYm)) {
      map.set(billContext.defaultDueYm, formatPulseMonthYm(billContext.defaultDueYm || billContext.defaultDueLabel));
    }
    return [...map.entries()].map(([ym, label]) => ({ ym, label }));
  }, [horizonMonths, billContext]);

  const monthOptionsRef = useRef(monthOptions);
  monthOptionsRef.current = monthOptions;

  useEffect(() => {
    if (!isOpen || !billContext) return;
    setError(null);
    setConfirmRevert(false);
    const existing = billContext.existingBill || null;
    const seedAmt = existing
      ? existing.actualAmount
      : billContext.modelledAmount !== null && billContext.modelledAmount !== undefined
        ? billContext.modelledAmount
        : 0;

    let nextDirection = "payable";
    let nextAbsAmountStr = "";
    if (Math.abs(seedAmt) < 0.005) {
      nextDirection = existing ? "nil" : "payable";
      nextAbsAmountStr = existing ? "0" : "";
    } else if (seedAmt < 0) {
      nextDirection = "refund";
      nextAbsAmountStr = String(round2(Math.abs(seedAmt)));
    } else {
      nextDirection = "payable";
      nextAbsAmountStr = String(round2(seedAmt));
    }
    setDirection(nextDirection);
    setAbsAmountStr(nextAbsAmountStr);

    const defaultYm = billContext.defaultDueYm || monthOptionsRef.current[0]?.ym || "";
    const nextMode = existing?.cashflowMode
      ? existing.cashflowMode
      : isTransfersMode
        ? "transfers_pot_only"
        : "standard";
    setCashflowMode(nextMode);

    const existingSched = Array.isArray(existing?.paymentSchedule) ? existing.paymentSchedule : [];
    let nextScheduleMode = "single";
    let nextSinglePaymentYm = existingSched[0]?.payment_ym || defaultYm;
    let nextInstalments = [];
    if (existingSched.length > 1) {
      nextScheduleMode = "split";
      nextInstalments = existingSched.map((s, idx) => ({
        id: s.id || `inst_${idx + 1}`,
        payment_ym: s.payment_ym || defaultYm,
        amountStr: String(round2(s.amount)),
        note: s.note || "",
      }));
      setScheduleMode(nextScheduleMode);
      setInstalments(nextInstalments);
      setSplitStartYm(existingSched[0]?.payment_ym || defaultYm);
      setSinglePaymentYm(nextSinglePaymentYm);
    } else {
      nextScheduleMode = "single";
      const pYm = existingSched[0]?.payment_ym || defaultYm;
      nextSinglePaymentYm = pYm;
      nextInstalments = [
        {
          id: createInstId(),
          payment_ym: pYm,
          amountStr: String(round2(seedAmt)),
          note: "",
        },
      ];
      setScheduleMode(nextScheduleMode);
      setSinglePaymentYm(pYm);
      setSplitStartYm(pYm);
      setInstalments(nextInstalments);
    }

    const existingRebal = Array.isArray(existing?.rebalanceSchedule) ? existing.rebalanceSchedule : [];
    const defaultPotVar =
      billContext.transfersSetAside !== null && billContext.transfersSetAside !== undefined
        ? round2(seedAmt - billContext.transfersSetAside)
        : 0;
    let nextRebalanceScheduleMode = "single";
    let nextRebalanceDirection = "topup";
    let nextRebalanceAbsStr = "0";
    let nextRebalanceSingleYm = existingRebal[0]?.payment_ym || defaultYm;
    let nextRebalanceItems = [];
    if (existingRebal.length > 1) {
      nextRebalanceScheduleMode = "split";
      nextRebalanceItems = existingRebal.map((s, idx) => ({
        id: s.id || `reb_${idx + 1}`,
        payment_ym: s.payment_ym || defaultYm,
        amountStr: String(round2(s.amount)),
        note: s.note || "",
      }));
      const totReb = round2(existingRebal.reduce((acc, s) => acc + (Number(s.amount) || 0), 0));
      nextRebalanceDirection = totReb < 0 ? "sweepback" : "topup";
      nextRebalanceAbsStr = String(round2(Math.abs(totReb)));
      setRebalanceScheduleMode(nextRebalanceScheduleMode);
      setRebalanceItems(nextRebalanceItems);
      setRebalanceSingleYm(nextRebalanceSingleYm);
      setRebalanceDirection(nextRebalanceDirection);
      setRebalanceAbsStr(nextRebalanceAbsStr);
    } else {
      nextRebalanceScheduleMode = "single";
      const rebAmt = existingRebal.length === 1 ? Number(existingRebal[0].amount) || 0 : defaultPotVar;
      nextRebalanceDirection = rebAmt < 0 ? "sweepback" : "topup";
      nextRebalanceAbsStr = String(round2(Math.abs(rebAmt)));
      nextRebalanceItems = [
        {
          id: createInstId(),
          payment_ym: nextRebalanceSingleYm,
          amountStr: String(round2(rebAmt)),
          note: "",
        },
      ];
      setRebalanceScheduleMode(nextRebalanceScheduleMode);
      setRebalanceDirection(nextRebalanceDirection);
      setRebalanceAbsStr(nextRebalanceAbsStr);
      setRebalanceSingleYm(nextRebalanceSingleYm);
      setRebalanceItems(nextRebalanceItems);
    }

    const nextStatus = existing?.status || "confirmed";
    const nextSource = existing?.source || "Client";
    const nextReference = existing?.reference || "";
    const nextNotes = existing?.notes || "";
    setStatus(nextStatus);
    setSource(nextSource);
    setReference(nextReference);
    setNotes(nextNotes);
    baselineSnapshotRef.current = serializeTaxBillDraft({
      direction: nextDirection,
      absAmountStr: nextAbsAmountStr,
      cashflowMode: nextMode,
      scheduleMode: nextScheduleMode,
      singlePaymentYm: nextSinglePaymentYm,
      instalments: nextInstalments,
      rebalanceDirection: nextRebalanceDirection,
      rebalanceScheduleMode: nextRebalanceScheduleMode,
      rebalanceSingleYm: nextRebalanceSingleYm,
      rebalanceAbsStr: nextRebalanceAbsStr,
      rebalanceItems: nextRebalanceItems,
      status: nextStatus,
      source: nextSource,
      reference: nextReference,
      notes: nextNotes,
    });
  }, [isOpen, billContext, isTransfersMode]);

  const signedActualAmount = useMemo(() => {
    if (direction === "nil") return 0;
    const abs = Math.abs(parseAmt(absAmountStr));
    return direction === "refund" ? round2(-abs) : round2(abs);
  }, [direction, absAmountStr]);

  const liveVariance = useMemo(() => {
    if (billContext?.modelledAmount === null || billContext?.modelledAmount === undefined) return null;
    return round2(signedActualAmount - billContext.modelledAmount);
  }, [signedActualAmount, billContext?.modelledAmount]);

  const livePotVariance = useMemo(() => {
    if (!isTransfersMode || billContext?.transfersSetAside === null || billContext?.transfersSetAside === undefined) {
      return null;
    }
    return round2(signedActualAmount - billContext.transfersSetAside);
  }, [isTransfersMode, signedActualAmount, billContext?.transfersSetAside]);

  const impliedEffectiveRate = useMemo(() => {
    if (billContext?.taxType !== "corp_tax" || !billContext?.taxableProfit || billContext.taxableProfit <= 0.01) {
      return null;
    }
    return round2((signedActualAmount / billContext.taxableProfit) * 100);
  }, [billContext, signedActualAmount]);

  const allocatedTotal = useMemo(() => {
    if (scheduleMode !== "split") return signedActualAmount;
    return round2(instalments.reduce((acc, row) => acc + parseAmt(row.amountStr), 0));
  }, [scheduleMode, instalments, signedActualAmount]);

  const remainingToAllocate = round2(signedActualAmount - allocatedTotal);
  const isSplitBalanced = scheduleMode !== "split" || Math.abs(remainingToAllocate) <= 0.01;

  const signedRebalanceTarget = useMemo(() => {
    const abs = Math.abs(parseAmt(rebalanceAbsStr));
    return rebalanceDirection === "sweepback" ? round2(-abs) : round2(abs);
  }, [rebalanceDirection, rebalanceAbsStr]);

  const handleSplitEvenly = () => {
    const count = Math.max(2, Math.min(12, parseInt(splitCount, 10) || 2));
    const startIdx = Math.max(0, monthOptions.findIndex((m) => m.ym === (splitStartYm || singlePaymentYm)));
    const each = Math.floor((signedActualAmount / count) * 100) / 100;
    const rows = [];
    let running = 0;
    for (let i = 0; i < count; i++) {
      const opt = monthOptions[Math.min(monthOptions.length - 1, startIdx + i)] || monthOptions[monthOptions.length - 1];
      const val = i === count - 1 ? round2(signedActualAmount - running) : round2(each);
      running = round2(running + val);
      rows.push({
        id: createInstId(),
        payment_ym: opt?.ym || singlePaymentYm,
        amountStr: String(val),
        note: "",
      });
    }
    setInstalments(rows);
  };

  const handleSave = async (e) => {
    e?.preventDefault();
    if (!billContext || !clientId) return;
    setError(null);

    if (cashflowMode === "standard" && !isSplitBalanced) {
      setError(`Instalments must sum to ${fmtMoney(signedActualAmount)} (difference: ${fmtMoney(remainingToAllocate)}).`);
      return;
    }

    let paymentSchedulePayload = [];
    let rebalanceSchedulePayload = [];
    if (cashflowMode === "standard") {
      paymentSchedulePayload =
        scheduleMode === "split"
          ? instalments.map((r) => ({ id: r.id, payment_ym: r.payment_ym, amount: parseAmt(r.amountStr), note: r.note || "" }))
          : [{ id: "inst_1", payment_ym: singlePaymentYm || billContext.defaultDueYm, amount: signedActualAmount, note: "" }];
    } else if (cashflowMode === "transfers_rebalance") {
      rebalanceSchedulePayload =
        rebalanceScheduleMode === "split"
          ? rebalanceItems.map((r) => ({ id: r.id, payment_ym: r.payment_ym, amount: parseAmt(r.amountStr), note: r.note || "" }))
          : [{ id: "reb_1", payment_ym: rebalanceSingleYm || billContext.defaultDueYm, amount: signedRebalanceTarget, note: "" }];
    }

    setSaving(true);
    try {
      const res = await fetch("/api/pma/tax-bills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "upsert",
          clientId,
          clientName,
          taxType: billContext.taxType,
          periodKey: billContext.periodKey,
          periodStartYm: billContext.periodStartYm,
          periodEndYm: billContext.periodEndYm,
          periodLabel: billContext.periodLabel,
          defaultDueYm: billContext.defaultDueYm,
          actualAmount: signedActualAmount,
          modelledAmountSnapshot: billContext.modelledAmount,
          cashflowMode,
          paymentSchedule: paymentSchedulePayload,
          rebalanceSchedule: rebalanceSchedulePayload,
          status,
          source,
          reference,
          notes,
          forceReapply: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to save actual tax bill");
      }
      onSaved?.(json);
      onClose?.();
    } catch (err) {
      const msg = err.message || "Failed to save actual tax bill";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  const handleRevert = async () => {
    if (!billContext?.existingBill || !clientId) return;
    setError(null);
    setReverting(true);
    try {
      const res = await fetch("/api/pma/tax-bills", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          billId: billContext.existingBill.id,
          taxType: billContext.taxType,
          periodKey: billContext.periodKey,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to revert tax bill");
      }
      onSaved?.(json);
      onClose?.();
    } catch (err) {
      const msg = err.message || "Failed to revert tax bill";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setReverting(false);
    }
  };

  useModalEscape(Boolean(isOpen && billContext), () => onClose?.(), {
    isSaving: Boolean(saving || reverting),
    hasUnsavedChanges: Boolean(
      isOpen &&
        billContext &&
        baselineSnapshotRef.current &&
        serializeTaxBillDraft({
          direction,
          absAmountStr,
          cashflowMode,
          scheduleMode,
          singlePaymentYm,
          instalments,
          rebalanceDirection,
          rebalanceScheduleMode,
          rebalanceSingleYm,
          rebalanceAbsStr,
          rebalanceItems,
          status,
          source,
          reference,
          notes,
        }) !== baselineSnapshotRef.current
    ),
    onBeforeEscape: () => {
      if (confirmRevert) {
        setConfirmRevert(false);
        return true;
      }
      return false;
    },
  });

  if (!isOpen || !billContext) return null;

  const isVat = billContext.taxType === "vat";
  const titleText = billContext.existingBill
    ? `Edit actual ${isVat ? "VAT" : "corporation tax"} bill`
    : `Enter actual ${isVat ? "VAT" : "corporation tax"} bill`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        overscrollBehavior: "contain",
        zIndex: 1100,
        backgroundColor: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          backgroundColor: "#ffffff",
          borderRadius: "12px",
          width: "min(680px, 100%)",
          maxHeight: mobileViewport ? "100%" : "min(92vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: "var(--pma-text-xl, 17px)", fontWeight: 700, color: "#0f172a" }}>{titleText}</h2>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", marginTop: "2px" }}>
              {clientName} • {billContext.periodLabel || billContext.periodKey}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            style={{
              border: "none",
              background: "transparent",
              fontSize: "var(--pma-text-xl, 18px)",
              color: "#64748b",
              cursor: "pointer",
              padding: "4px 8px",
            }}
          >
            ✕
          </button>
        </div>

        <form
          onSubmit={handleSave}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{ overflowY: "auto", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "16px" }}
        >
          {/* Context summary bar */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: mobileViewport
                ? "minmax(0, 1fr)"
                : isTransfersMode
                  ? "repeat(3, minmax(0, 1fr))"
                  : "repeat(2, minmax(0, 1fr))",
              gap: "10px",
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "12px",
            }}
          >
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b" }}>Pulse modelled estimate</div>
              <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                {billContext.modelledAmount !== null && billContext.modelledAmount !== undefined
                  ? fmtMoney(billContext.modelledAmount)
                  : billContext.isPlaceholder
                    ? "Not yet confirmed"
                    : "—"}
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b" }}>Standard due month</div>
              <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                {billContext.defaultDueLabel || billContext.defaultDueYm}
              </div>
            </div>
            {isTransfersMode && (
              <div>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b" }}>Transfers set aside</div>
                <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a", marginTop: "2px" }}>
                  {billContext.transfersSetAside !== null && billContext.transfersSetAside !== undefined
                    ? fmtMoney(billContext.transfersSetAside)
                    : "—"}
                </div>
              </div>
            )}
          </div>

          {Number(billContext.pipelineVatDiff) !== 0 && isVat && (
            <div
              style={{
                background: "#fffbeb",
                border: "1px solid #fde68a",
                borderRadius: "6px",
                padding: "9px 12px",
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#92400e",
              }}
            >
              Note: There is {fmtMoney(billContext.pipelineVatDiff)} of pipeline VAT in this period, so the including-pipeline cashflow projection differs slightly from confirmed-only VAT.
            </div>
          )}

          {/* Amount & direction */}
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <label style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#1e293b" }}>
              Actual bill amount
            </label>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
              {[
                { key: "payable", label: "Payable to HMRC" },
                { key: "refund", label: "Refund from HMRC" },
                { key: "nil", label: `Nil return (${currencySymbol}0)` },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => {
                    setDirection(opt.key);
                    if (opt.key === "nil") setAbsAmountStr("0");
                  }}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid",
                    borderColor: direction === opt.key ? "#0047AB" : "#cbd5e1",
                    background: direction === opt.key ? "#eff6ff" : "#ffffff",
                    color: direction === opt.key ? "#0047AB" : "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {direction !== "nil" && (
              <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", marginTop: "4px" }}>
                <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
                  <span style={{ position: "absolute", left: "10px", fontWeight: 700, color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                    {direction === "refund" ? `-${currencySymbol}` : currencySymbol}
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={absAmountStr}
                    onChange={(e) => setAbsAmountStr(e.target.value)}
                    required
                    placeholder="0.00"
                    style={{
                      width: "190px",
                      padding: "8px 10px 8px 28px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "var(--pma-text-input, 13.5px)",
                      fontWeight: 700,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  />
                </div>

                {liveVariance !== null && (
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                    Variance vs modelled:{" "}
                    <strong style={{ color: liveVariance > 0.005 ? "#b91c1c" : liveVariance < -0.005 ? "#15803d" : "#0f172a" }}>
                      {liveVariance > 0 ? "+" : ""}
                      {fmtMoney(liveVariance)}
                    </strong>
                    {impliedEffectiveRate !== null && (
                      <span style={{ marginLeft: "8px", color: "#64748b" }}>
                        (Effective rate: {impliedEffectiveRate.toFixed(1)}%)
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Standard mode payment schedule */}
          {!isTransfersMode && (
            <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#1e293b" }}>
                Cashflow payment timing
              </div>
              <div style={{ display: "flex", gap: "16px", flexWrap: "wrap" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="scheduleMode"
                    checked={scheduleMode === "single"}
                    onChange={() => setScheduleMode("single")}
                  />
                  <span>Single payment</span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="scheduleMode"
                    checked={scheduleMode === "split"}
                    onChange={() => {
                      setScheduleMode("split");
                      if (instalments.length < 2) {
                        const half = round2(signedActualAmount / 2);
                        const nextYm =
                          monthOptions[Math.min(monthOptions.length - 1, Math.max(0, monthOptions.findIndex((m) => m.ym === singlePaymentYm) + 1))]?.ym ||
                          singlePaymentYm;
                        setInstalments([
                          { id: createInstId(), payment_ym: singlePaymentYm, amountStr: String(half), note: "" },
                          { id: createInstId(), payment_ym: nextYm, amountStr: String(round2(signedActualAmount - half)), note: "" },
                        ]);
                      }
                    }}
                  />
                  <span>Split into instalments</span>
                </label>
              </div>

              {scheduleMode === "single" ? (
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", fontWeight: 600 }}>Payment month:</label>
                  <select
                    value={singlePaymentYm}
                    onChange={(e) => setSinglePaymentYm(e.target.value)}
                    style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                  >
                    {monthOptions.map((m) => (
                      <option key={m.ym} value={m.ym}>
                        {m.label} {m.ym === billContext.defaultDueYm ? "(default due)" : ""}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", background: "#f8fafc", padding: "8px 10px", borderRadius: "6px" }}>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", fontWeight: 600 }}>Quick split:</span>
                    <select
                      value={splitCount}
                      onChange={(e) => setSplitCount(Number(e.target.value))}
                      style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                    >
                      {[2, 3, 4, 6, 9, 12].map((n) => (
                        <option key={n} value={n}>{n} instalments</option>
                      ))}
                    </select>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>starting</span>
                    <select
                      value={splitStartYm || singlePaymentYm}
                      onChange={(e) => setSplitStartYm(e.target.value)}
                      style={{ padding: "4px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                    >
                      {monthOptions.map((m) => (
                        <option key={m.ym} value={m.ym}>{m.label}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={handleSplitEvenly}
                      style={{
                        padding: "4px 10px",
                        borderRadius: "5px",
                        border: "1px solid #0047AB",
                        background: "#ffffff",
                        color: "#0047AB",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Split evenly
                    </button>
                  </div>

                  {instalments.map((inst, idx) => (
                    <div key={inst.id} style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", width: "20px" }}>#{idx + 1}</span>
                      <select
                        value={inst.payment_ym}
                        onChange={(e) => {
                          const val = e.target.value;
                          setInstalments((prev) => prev.map((r) => (r.id === inst.id ? { ...r, payment_ym: val } : r)));
                        }}
                        style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                      >
                        {monthOptions.map((m) => (
                          <option key={m.ym} value={m.ym}>{m.label}</option>
                        ))}
                      </select>
                      <input
                        type="number"
                        step="0.01"
                        value={inst.amountStr}
                        onChange={(e) => {
                          const val = e.target.value;
                          setInstalments((prev) => prev.map((r) => (r.id === inst.id ? { ...r, amountStr: val } : r)));
                        }}
                        style={{ width: "120px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", textAlign: "right" }}
                      />
                      <input
                        type="text"
                        placeholder="Optional note"
                        value={inst.note}
                        onChange={(e) => {
                          const val = e.target.value;
                          setInstalments((prev) => prev.map((r) => (r.id === inst.id ? { ...r, note: val } : r)));
                        }}
                        style={{ flex: 1, minWidth: "120px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                      />
                      {instalments.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setInstalments((prev) => prev.filter((r) => r.id !== inst.id))}
                          style={{ border: "none", background: "transparent", color: "#b91c1c", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}
                          title="Remove instalment"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  ))}

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "4px" }}>
                    <button
                      type="button"
                      onClick={() => setInstalments((prev) => [...prev, { id: createInstId(), payment_ym: singlePaymentYm, amountStr: String(remainingToAllocate), note: "" }])}
                      style={{
                        padding: "4px 10px",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#334155",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      + Add instalment
                    </button>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: isSplitBalanced ? "#15803d" : "#b91c1c" }}>
                      Allocated: {fmtMoney(allocatedTotal)} / {fmtMoney(signedActualAmount)}
                      {!isSplitBalanced && ` (Remaining: ${fmtMoney(remainingToAllocate)})`}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Transfers mode treatment */}
          {isTransfersMode && (
            <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#1e293b" }}>
                  Transfers mode handling
                </span>
                {livePotVariance !== null && (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                    Tax pot variance:{" "}
                    <strong style={{ color: livePotVariance > 0.005 ? "#b91c1c" : livePotVariance < -0.005 ? "#15803d" : "#0f172a" }}>
                      {livePotVariance > 0 ? "+" : ""}
                      {fmtMoney(livePotVariance)}
                    </strong>
                  </span>
                )}
              </div>

              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", cursor: "pointer" }}>
                <input
                  type="radio"
                  name="transfersCashMode"
                  checked={cashflowMode === "transfers_pot_only"}
                  onChange={() => setCashflowMode("transfers_pot_only")}
                  style={{ marginTop: "2px" }}
                />
                <span>Settled from tax account (record actual bill and track pot variance without changing operating cashflow)</span>
              </label>

              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", cursor: "pointer" }}>
                <input
                  type="radio"
                  name="transfersCashMode"
                  checked={cashflowMode === "transfers_rebalance"}
                  onChange={() => {
                    setCashflowMode("transfers_rebalance");
                    if (livePotVariance !== null && parseAmt(rebalanceAbsStr) === 0) {
                      setRebalanceDirection(livePotVariance < 0 ? "sweepback" : "topup");
                      setRebalanceAbsStr(String(round2(Math.abs(livePotVariance))));
                    }
                  }}
                  style={{ marginTop: "2px" }}
                />
                <span>Schedule top-up or sweepback transfer in operating cashflow</span>
              </label>

              {cashflowMode === "transfers_rebalance" && (
                <div style={{ paddingLeft: "22px", display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ display: "flex", gap: "14px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12px)" }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                      <input
                        type="radio"
                        name="rebalanceScheduleMode"
                        checked={rebalanceScheduleMode === "single"}
                        onChange={() => setRebalanceScheduleMode("single")}
                      />
                      <span>Single transfer</span>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                      <input
                        type="radio"
                        name="rebalanceScheduleMode"
                        checked={rebalanceScheduleMode === "split"}
                        onChange={() => {
                          setRebalanceScheduleMode("split");
                          if (rebalanceItems.length < 2) {
                            const signedTot = rebalanceDirection === "sweepback" ? -Math.abs(parseAmt(rebalanceAbsStr)) : Math.abs(parseAmt(rebalanceAbsStr));
                            const half = round2(signedTot / 2);
                            const nextYm = monthOptions[Math.min(monthOptions.length - 1, Math.max(0, monthOptions.findIndex((m) => m.ym === rebalanceSingleYm) + 1))]?.ym || rebalanceSingleYm;
                            setRebalanceItems([
                              { id: createInstId(), payment_ym: rebalanceSingleYm, amountStr: String(half), note: "" },
                              { id: createInstId(), payment_ym: nextYm, amountStr: String(round2(signedTot - half)), note: "" },
                            ]);
                          }
                        }}
                      />
                      <span>Split across months</span>
                    </label>
                  </div>
                  {rebalanceScheduleMode === "single" ? (
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                      <select
                        value={rebalanceDirection}
                        onChange={(e) => setRebalanceDirection(e.target.value)}
                        style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                      >
                        <option value="topup">Top-up transfer to tax account (outflow)</option>
                        <option value="sweepback">Sweepback from tax account (inflow)</option>
                      </select>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={rebalanceAbsStr}
                        onChange={(e) => setRebalanceAbsStr(e.target.value)}
                        style={{ width: "130px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", textAlign: "right" }}
                      />
                      <select
                        value={rebalanceSingleYm}
                        onChange={(e) => setRebalanceSingleYm(e.target.value)}
                        style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                      >
                        {monthOptions.map((m) => (
                          <option key={m.ym} value={m.ym}>{m.label}</option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                      {rebalanceItems.map((inst, idx) => (
                        <div key={inst.id} style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", width: "20px" }}>#{idx + 1}</span>
                          <select
                            value={inst.payment_ym}
                            onChange={(e) => {
                              const val = e.target.value;
                              setRebalanceItems((prev) => prev.map((r) => (r.id === inst.id ? { ...r, payment_ym: val } : r)));
                            }}
                            style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                          >
                            {monthOptions.map((m) => (
                              <option key={m.ym} value={m.ym}>{m.label}</option>
                            ))}
                          </select>
                          <input
                            type="number"
                            step="0.01"
                            value={inst.amountStr}
                            onChange={(e) => {
                              const val = e.target.value;
                              setRebalanceItems((prev) => prev.map((r) => (r.id === inst.id ? { ...r, amountStr: val } : r)));
                            }}
                            style={{ width: "120px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", textAlign: "right" }}
                          />
                          <input
                            type="text"
                            placeholder="Optional note"
                            value={inst.note}
                            onChange={(e) => {
                              const val = e.target.value;
                              setRebalanceItems((prev) => prev.map((r) => (r.id === inst.id ? { ...r, note: val } : r)));
                            }}
                            style={{ flex: "1 1 120px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)" }}
                          />
                          {rebalanceItems.length > 1 && (
                            <button
                              type="button"
                              onClick={() => setRebalanceItems((prev) => prev.filter((r) => r.id !== inst.id))}
                              style={{ padding: "3px 7px", borderRadius: "4px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "var(--pma-text-xs, 11px)", cursor: "pointer" }}
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      ))}
                      <div>
                        <button
                          type="button"
                          onClick={() => setRebalanceItems((prev) => [...prev, { id: createInstId(), payment_ym: rebalanceSingleYm || monthOptions[0]?.ym || "", amountStr: "0", note: "" }])}
                          style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                        >
                          + Add instalment
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Provenance & status */}
          <div style={{ display: "grid", gridTemplateColumns: mobileViewport ? "minmax(0, 1fr)" : "repeat(3, minmax(0, 1fr))", gap: "10px" }}>
            <div>
              <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Source</label>
              <select
                value={source}
                onChange={(e) => setSource(e.target.value)}
                style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
              >
                <option value="Client">Client</option>
                <option value="Accountant">Accountant</option>
                <option value="HMRC return">HMRC return</option>
                <option value="Initial setup">Initial setup</option>
                <option value="Other">Other</option>
              </select>
            </div>
            <div>
              <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
              >
                <option value="confirmed">Confirmed</option>
                <option value="paid">Paid</option>
              </select>
            </div>
            <div>
              <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Reference</label>
              <input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Optional ref"
                style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box" }}
              />
            </div>
          </div>

          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>Notes</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Optional context (e.g. agreed Time to Pay plan, R&D credit adjustment)"
              style={{ width: "100%", padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box", resize: "vertical" }}
            />
          </div>

          {error && (
            <div style={{ background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", padding: "8px 12px", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              {error}
            </div>
          )}

          {/* Footer actions */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", flexWrap: "wrap" }}>
            <div>
              {billContext.existingBill && (
                confirmRevert ? (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c", fontWeight: 600 }}>Revert to modelled estimate?</span>
                    <button
                      type="button"
                      disabled={reverting}
                      onClick={handleRevert}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "5px",
                        border: "1px solid #dc2626",
                        background: "#dc2626",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      {reverting ? "Reverting..." : "Confirm"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRevert(false)}
                      style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer" }}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmRevert(true)}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "1px solid #fecaca",
                      background: "#fef2f2",
                      color: "#b91c1c",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Revert to estimate
                  </button>
                )
              )}
            </div>

            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
              <button
                type="button"
                onClick={onClose}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || reverting || (cashflowMode === "standard" && !isSplitBalanced)}
                style={{
                  padding: "7px 16px",
                  borderRadius: "6px",
                  border: "1px solid #0047AB",
                  background: saving || (cashflowMode === "standard" && !isSplitBalanced) ? "#94a3b8" : "#0047AB",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 700,
                  cursor: saving ? "not-allowed" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {saving && <Spinner size={12} color="#ffffff" />}
                <span>{saving ? "Saving..." : "Save actual bill"}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
