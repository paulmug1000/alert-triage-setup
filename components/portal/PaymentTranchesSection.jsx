import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildAutoSplitInstalments,
  formatTrancheSummaryLabel,
  isSettledTranche,
  resolveEffectiveTrancheDateYmd,
} from "../../utils/paymentTranchesEngine";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatMoney as formatDeepMoney } from "../../services/deepDiveHelper";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function fmtMoney(val, symbol = "£", thousandsSeparator = ",") {
  return formatDeepMoney(val, 2, symbol, thousandsSeparator);
}

function makeClientRowKey(t, idx) {
  if (t?.id) return String(t.id);
  if (t?.externalPaymentId) return `ext_${t.externalPaymentId}`;
  if (t?.external_payment_id) return `ext_${t.external_payment_id}`;
  return `tr_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeForEditor(rows = []) {
  return (Array.isArray(rows) ? rows : []).map((t, idx) => {
    const settled = isSettledTranche(t);
    const kind = String(t.trancheKind ?? t.tranche_kind ?? (settled ? "actual_settled" : "scheduled_instalment"));
    const dateYmd =
      resolveEffectiveTrancheDateYmd(t) ||
      String(t.expectedOrPaidDate ?? t.expected_or_paid_date ?? "").slice(0, 10);
    return {
      _key: makeClientRowKey(t, idx),
      id: t.id || null,
      trancheIndex: idx,
      trancheKind: kind,
      amountNet: ROUND2(t.amountNet ?? t.amount_net ?? 0),
      amountVat: ROUND2(t.amountVat ?? t.amount_vat ?? 0),
      amountGross: ROUND2(t.amountGross ?? t.amount_gross ?? 0),
      ofWhichRecharged: ROUND2(t.ofWhichRecharged ?? t.of_which_recharged ?? 0),
      expectedOrPaidDate: String(t.expectedOrPaidDate ?? t.expected_or_paid_date ?? dateYmd).slice(0, 10),
      overridePaymentDate: String(t.overridePaymentDate ?? t.override_payment_date ?? "").slice(0, 10),
      effectiveDateYmd: dateYmd,
      status: settled ? "paid" : "scheduled",
      externalPaymentId: String(t.externalPaymentId ?? t.external_payment_id ?? ""),
      notes: String(t.notes || ""),
      isLocked: settled && (kind === "actual_settled" || Boolean(t.externalPaymentId ?? t.external_payment_id)),
    };
  });
}

function defaultStartDateYmd(fallbackYmd) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(fallbackYmd || "").slice(0, 10))) {
    return String(fallbackYmd).slice(0, 10);
  }
  const d = new Date();
  d.setDate(d.getDate() + 30);
  return d.toISOString().slice(0, 10);
}

/**
 * Compact expandable 1:N payment / receipt schedule editor shared across
 * Invoices, Direct Costs, Contractor Bills, and PMA Outgoings modals.
 */
export default function PaymentTranchesSection({
  domain = "ar_invoice",
  clientId = "",
  clientName = "",
  jobInvoiceId = null,
  jobExpenseId = null,
  contractorEntryId = null,
  invoiceRef = "",
  externalAppId = "",
  totalNetAmount = 0,
  vatApplicable = true,
  vatRate = 0.2,
  currencySymbol = "£",
  thousandsSeparator = ",",
  defaultFirstDateYmd = "",
  initialTranches = null,
  parentStatus = "",
  isReadOnly = false,
  onMutated = null,
}) {
  const isFullyPaidParent = /^paid$/i.test(String(parentStatus || "").trim());
  const effectiveReadOnly = Boolean(isReadOnly || isFullyPaidParent);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [persistedTranches, setPersistedTranches] = useState(() =>
    Array.isArray(initialTranches) ? normalizeForEditor(initialTranches) : []
  );
  const [draftTranches, setDraftTranches] = useState(() =>
    Array.isArray(initialTranches) ? normalizeForEditor(initialTranches) : []
  );
  const [parentMeta, setParentMeta] = useState({
    totalNet: ROUND2(totalNetAmount),
    vatApplicable: Boolean(vatApplicable),
    vatRate: Number.isFinite(Number(vatRate)) ? Number(vatRate) : 0.2,
    resolvedId: jobInvoiceId || jobExpenseId || contractorEntryId || null,
  });
  const [schemaReady, setSchemaReady] = useState(true);
  const hydratedKeyRef = useRef("");
  const abortControllerRef = useRef(null);
  const serverMetaRef = useRef({ hasTotalNet: false, hasVatApplicable: false, hasVatRate: false });

  const hasIdentifier = Boolean(
    (clientId || clientName) &&
      (jobInvoiceId || jobExpenseId || contractorEntryId || invoiceRef || externalAppId)
  );
  const lookupKey = `${domain}|${clientId}|${jobInvoiceId || ""}|${jobExpenseId || ""}|${contractorEntryId || ""}|${invoiceRef || ""}|${externalAppId || ""}`;

  const hydrateFromServer = useCallback(async (requestKey, signal) => {
    if (!hasIdentifier) return;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      qs.set("domain", domain);
      if (jobInvoiceId) qs.set("jobInvoiceId", jobInvoiceId);
      if (jobExpenseId) qs.set("jobExpenseId", jobExpenseId);
      if (contractorEntryId) qs.set("contractorEntryId", contractorEntryId);
      if (invoiceRef) qs.set("invoiceRef", invoiceRef);
      if (externalAppId) qs.set("externalAppId", externalAppId);

      const res = await fetch(`/api/portal/payment-tranches?${qs.toString()}`, { signal });
      const json = await res.json().catch(() => ({}));
      if (signal?.aborted || hydratedKeyRef.current !== requestKey) return;
      if (!res.ok || json?.success === false) {
        if (res.status !== 404) {
          setError(sanitizeSpreadsheetTerms(json?.error || "Could not load payment schedule."));
        }
        return;
      }
      setSchemaReady(json?.schemaReady !== false);
      const nextRows = normalizeForEditor(json?.tranches || []);
      setPersistedTranches(nextRows);
      setDraftTranches(nextRows);
      if (nextRows.length >= 2) {
        setExpanded(true);
      }
      const resolvedId = json?.parentId || json?.parent?.id || jobInvoiceId || jobExpenseId || contractorEntryId || null;
      const totalNetRaw = Number.isFinite(Number(json?.parentNetAmount))
        ? Number(json.parentNetAmount)
        : (Number.isFinite(Number(json?.parent?.amountNet)) ? Number(json.parent.amountNet) : (Number.isFinite(Number(json?.parent?.amount)) ? Number(json.parent.amount) : null));
      const hasVatApp = json?.vatApplicable !== undefined || json?.parent?.vatApplicable !== undefined;
      const hasVatRt = Number.isFinite(Number(json?.vatRate)) || Number.isFinite(Number(json?.parent?.vatRate));
      serverMetaRef.current = {
        hasTotalNet: totalNetRaw !== null,
        hasVatApplicable: hasVatApp,
        hasVatRate: hasVatRt,
      };
      if (resolvedId || totalNetRaw !== null || hasVatApp || hasVatRt) {
        setParentMeta({
          totalNet: ROUND2(totalNetRaw !== null ? totalNetRaw : totalNetAmount),
          vatApplicable:
            json?.vatApplicable !== undefined
              ? Boolean(json.vatApplicable)
              : (json?.parent?.vatApplicable !== undefined ? Boolean(json.parent.vatApplicable) : Boolean(vatApplicable)),
          vatRate: Number.isFinite(Number(json?.vatRate))
            ? Number(json.vatRate)
            : (Number.isFinite(Number(json?.parent?.vatRate)) ? Number(json.parent.vatRate) : Number(vatRate || 0.2)),
          resolvedId,
        });
      }
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted || hydratedKeyRef.current !== requestKey) return;
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not load payment schedule."));
    } finally {
      if (!signal?.aborted && hydratedKeyRef.current === requestKey) {
        setLoading(false);
      }
    }
  }, [
    hasIdentifier,
    clientId,
    clientName,
    domain,
    jobInvoiceId,
    jobExpenseId,
    contractorEntryId,
    invoiceRef,
    externalAppId,
    totalNetAmount,
    vatApplicable,
    vatRate,
  ]);

  useEffect(() => {
    if (hydratedKeyRef.current === lookupKey) return;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    hydratedKeyRef.current = lookupKey;
    serverMetaRef.current = { hasTotalNet: false, hasVatApplicable: false, hasVatRate: false };
    const nextInitialRows = Array.isArray(initialTranches) ? normalizeForEditor(initialTranches) : [];
    setPersistedTranches(nextInitialRows);
    setDraftTranches(nextInitialRows);
    setExpanded(nextInitialRows.length >= 2);
    setError("");
    setNotice("");
    setSchemaReady(true);
    setParentMeta({
      totalNet: ROUND2(totalNetAmount),
      vatApplicable: Boolean(vatApplicable),
      vatRate: Number.isFinite(Number(vatRate)) ? Number(vatRate) : 0.2,
      resolvedId: jobInvoiceId || jobExpenseId || contractorEntryId || null,
    });
    if (!hasIdentifier) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;
    hydrateFromServer(lookupKey, controller.signal);
    return () => {
      controller.abort();
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    };
  }, [hasIdentifier, lookupKey, hydrateFromServer, initialTranches, totalNetAmount, vatApplicable, vatRate, jobInvoiceId, jobExpenseId, contractorEntryId]);

  useEffect(() => {
    const numPropNet = Number(totalNetAmount);
    setParentMeta((prev) => ({
      ...prev,
      totalNet: Number.isFinite(numPropNet) && !serverMetaRef.current.hasTotalNet ? ROUND2(numPropNet) : prev.totalNet,
      vatApplicable: !serverMetaRef.current.hasVatApplicable ? Boolean(vatApplicable) : prev.vatApplicable,
      vatRate: Number.isFinite(Number(vatRate)) && !serverMetaRef.current.hasVatRate ? Number(vatRate) : prev.vatRate,
      resolvedId: prev.resolvedId || jobInvoiceId || jobExpenseId || contractorEntryId || null,
    }));
  }, [totalNetAmount, vatApplicable, vatRate, jobInvoiceId, jobExpenseId, contractorEntryId]);

  const propNetNum = Number(totalNetAmount);
  const effectiveTotalNet = ROUND2(
    Number.isFinite(parentMeta.totalNet)
      ? parentMeta.totalNet
      : (Number.isFinite(propNetNum) ? propNetNum : 0)
  );
  const settledRows = useMemo(() => draftTranches.filter((t) => isSettledTranche(t)), [draftTranches]);
  const openRows = useMemo(() => draftTranches.filter((t) => !isSettledTranche(t)), [draftTranches]);
  const paidNet = useMemo(
    () => ROUND2(settledRows.reduce((s, t) => s + (Number(t.amountNet) || 0), 0)),
    [settledRows]
  );
  const draftSumNet = useMemo(
    () => ROUND2(draftTranches.reduce((s, t) => s + (Number(t.amountNet) || 0), 0)),
    [draftTranches]
  );
  const remainingToAllocate = useMemo(
    () => ROUND2(effectiveTotalNet - draftSumNet),
    [effectiveTotalNet, draftSumNet]
  );
  const canResetToSingle = settledRows.length === 0 || (settledRows.every((t) => !t.isLocked));

  const summaryText = useMemo(() => {
    const active = expanded ? draftTranches : persistedTranches;
    const sc = active.filter(isSettledTranche).length;
    const oc = active.filter((t) => !isSettledTranche(t)).length;
    return formatTrancheSummaryLabel({ settledCount: sc, openCount: oc, trancheCount: active.length });
  }, [expanded, draftTranches, persistedTranches]);

  const handleQuickSplit = (count) => {
    setError("");
    setNotice("");
    const firstDate = defaultStartDateYmd(
      openRows[0]?.effectiveDateYmd || defaultFirstDateYmd
    );
    const split = buildAutoSplitInstalments({
      totalNetAmount: effectiveTotalNet,
      settledTranches: settledRows,
      instalmentCount: count,
      firstDateYmd: firstDate,
      cadence: "monthly",
      vatRate: parentMeta.vatRate,
      vatApplicable: parentMeta.vatApplicable,
    });
    setDraftTranches(normalizeForEditor(split));
    setExpanded(true);
  };

  const handleAddInstalment = () => {
    setError("");
    setNotice("");
    const lastDate =
      draftTranches[draftTranches.length - 1]?.effectiveDateYmd || defaultStartDateYmd(defaultFirstDateYmd);
    const suggestedNet = Math.abs(remainingToAllocate) > 0.01 ? remainingToAllocate : 0;
    const nextRow = {
      _key: makeClientRowKey(null, draftTranches.length),
      id: null,
      trancheIndex: draftTranches.length,
      trancheKind: "scheduled_instalment",
      amountNet: suggestedNet,
      amountVat: parentMeta.vatApplicable ? ROUND2(suggestedNet * parentMeta.vatRate) : 0,
      amountGross: parentMeta.vatApplicable
        ? ROUND2(suggestedNet * (1 + parentMeta.vatRate))
        : suggestedNet,
      ofWhichRecharged: 0,
      expectedOrPaidDate: lastDate,
      overridePaymentDate: lastDate,
      effectiveDateYmd: lastDate,
      status: "scheduled",
      externalPaymentId: "",
      notes: `Instalment ${openRows.length + 1}`,
      isLocked: false,
    };
    setDraftTranches((prev) => [...prev, nextRow]);
  };

  const handleUpdateRow = (key, field, value) => {
    setNotice("");
    setError("");
    setDraftTranches((prev) =>
      prev.map((row) => {
        if (row._key !== key || row.isLocked) return row;
        const next = { ...row };
        if (field === "amountNet") {
          const num = value === "" ? 0 : Number(value);
          const safeNum = Number.isFinite(num) ? num : 0;
          next.amountNet = safeNum;
          next.amountVat = parentMeta.vatApplicable ? ROUND2(safeNum * parentMeta.vatRate) : 0;
          next.amountGross = ROUND2(safeNum + next.amountVat);
        } else if (field === "effectiveDateYmd") {
          next.effectiveDateYmd = value;
          next.expectedOrPaidDate = value;
          next.overridePaymentDate = value;
        } else if (field === "status") {
          next.status = value === "paid" ? "paid" : "scheduled";
          next.trancheKind = value === "paid" ? "actual_settled" : "scheduled_instalment";
        } else if (field === "notes") {
          next.notes = value;
        }
        return next;
      })
    );
  };

  const handleRemoveRow = (key) => {
    setNotice("");
    setError("");
    setDraftTranches((prev) => prev.filter((row) => row._key !== key || row.isLocked));
  };

  const handleSave = async (mode = "save") => {
    if (effectiveReadOnly || saving) return;
    setError("");
    setNotice("");

    if (mode === "save" && draftTranches.length > 0 && Math.abs(remainingToAllocate) > 0.02) {
      setError(`Instalments must equal ${fmtMoney(effectiveTotalNet, currencySymbol, thousandsSeparator)} (${fmtMoney(remainingToAllocate, currencySymbol, thousandsSeparator)} remaining).`);
      return;
    }

    setSaving(true);
    try {
      const payloadTranches =
        mode === "clear"
          ? []
          : draftTranches.map((t, idx) => ({
              id: t.id || undefined,
              trancheIndex: idx,
              trancheKind: t.trancheKind,
              amountNet: ROUND2(t.amountNet),
              amountVat: ROUND2(t.amountVat),
              amountGross: ROUND2(t.amountGross),
              ofWhichRecharged: ROUND2(t.ofWhichRecharged || 0),
              expectedOrPaidDate: t.expectedOrPaidDate || t.effectiveDateYmd || "",
              overridePaymentDate: t.isLocked ? "" : t.overridePaymentDate || t.effectiveDateYmd || "",
              status: t.status,
              externalPaymentId: t.externalPaymentId || "",
              notes: t.notes || "",
            }));

      const res = await fetch("/api/portal/payment-tranches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          domain,
          jobInvoiceId: domain === "ar_invoice" ? parentMeta.resolvedId || jobInvoiceId : null,
          jobExpenseId: domain === "ap_job_expense" ? parentMeta.resolvedId || jobExpenseId : null,
          contractorEntryId: domain === "ap_contractor_entry" ? parentMeta.resolvedId || contractorEntryId : null,
          invoiceRef: invoiceRef || undefined,
          externalAppId: externalAppId || undefined,
          tranches: payloadTranches,
          mode,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        setError(sanitizeSpreadsheetTerms(json?.error || "Failed to save payment schedule."));
        return;
      }
      const nextRows = normalizeForEditor(json?.tranches || []);
      setPersistedTranches(nextRows);
      setDraftTranches(nextRows);
      setNotice(mode === "clear" ? "Reset to single payment." : "Payment schedule saved.");
      if (typeof onMutated === "function") await onMutated(json);
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to save payment schedule."));
    } finally {
      setSaving(false);
    }
  };

  if (!hasIdentifier) return null;

  const isMulti = persistedTranches.length >= 2;
  const heading = domain === "ar_invoice" ? "Receipt schedule" : "Payment schedule";
  const noun = domain === "ar_invoice" ? "receipt" : "payment";

  return (
    <div
      style={{
        marginTop: "10px",
        border: "1px solid #e2e8f0",
        borderRadius: "8px",
        background: "#f8fafc",
        padding: "10px 12px",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a" }}>{heading}</span>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: "999px",
              background: isMulti ? "#dbeafe" : "#e2e8f0",
              color: isMulti ? "#1e40af" : "#334155",
            }}
          >
            {loading ? "Loading..." : summaryText}
          </span>
          {paidNet > 0.01 && (
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
              Paid {fmtMoney(paidNet, currencySymbol, thousandsSeparator)} · Remaining {fmtMoney(ROUND2(effectiveTotalNet - paidNet), currencySymbol, thousandsSeparator)}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          style={{
            padding: "4px 9px",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
            background: "#ffffff",
            color: "#334155",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          {expanded ? "Hide schedule" : isMulti ? "Edit schedule" : "Split payments"}
        </button>
      </div>

      {!schemaReady && (
        <div style={{ marginTop: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e" }}>
          Saving schedules in compatibility mode while database updates finish.
        </div>
      )}

      {expanded && (
        <div style={{ marginTop: "10px" }}>
          {isFullyPaidParent && (
            <div style={{ marginBottom: "8px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
              Settled in full. Payment schedule is shown read-only.
            </div>
          )}
          {!effectiveReadOnly && (
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "8px" }}>
              {[2, 3, 4].map((cnt) => (
                <button
                  key={`split_${cnt}`}
                  type="button"
                  onClick={() => handleQuickSplit(cnt)}
                  disabled={saving}
                  style={{
                    padding: "4px 8px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 500,
                    cursor: "pointer",
                  }}
                >
                  Split {cnt} monthly
                </button>
              ))}
              <button
                type="button"
                onClick={handleAddInstalment}
                disabled={saving}
                style={{
                  padding: "4px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                + Add instalment
              </button>
            </div>
          )}

          {draftTranches.length === 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", padding: "6px 0" }}>
              No split schedule configured yet. Use quick split above or add an instalment to track part-paid {noun}s.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {draftTranches.map((row) => (
                <div
                  key={row._key}
                  className="pt-tranche-row"
                  style={{
                    background: row.isLocked ? "#f1f5f9" : "#ffffff",
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    padding: "6px 8px",
                  }}
                >
                  <input
                    className="pt-tranche-amount"
                    type="number"
                    step="0.01"
                    value={row.amountNet}
                    disabled={effectiveReadOnly || row.isLocked || saving}
                    onChange={(e) => handleUpdateRow(row._key, "amountNet", e.target.value)}
                    aria-label="Instalment net amount"
                    style={{
                      width: "100%",
                      minWidth: 0,
                      fontSize: "var(--pma-text-sm, 12px)",
                      padding: "4px 6px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: row.isLocked ? "#e2e8f0" : "#ffffff",
                    }}
                  />
                  <input
                    className="pt-tranche-date"
                    type="date"
                    value={row.effectiveDateYmd || ""}
                    disabled={effectiveReadOnly || row.isLocked || saving}
                    onChange={(e) => handleUpdateRow(row._key, "effectiveDateYmd", e.target.value)}
                    aria-label="Instalment date"
                    style={{
                      width: "100%",
                      minWidth: 0,
                      fontSize: "var(--pma-text-sm, 12px)",
                      padding: "4px 6px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: row.isLocked ? "#e2e8f0" : "#ffffff",
                    }}
                  />
                  <input
                    className="pt-tranche-note"
                    type="text"
                    value={row.notes}
                    placeholder={row.isLocked ? "Paid" : "Note"}
                    disabled={effectiveReadOnly || row.isLocked || saving}
                    onChange={(e) => handleUpdateRow(row._key, "notes", e.target.value)}
                    aria-label="Instalment note"
                    style={{
                      width: "100%",
                      minWidth: 0,
                      fontSize: "var(--pma-text-sm, 12px)",
                      padding: "4px 6px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: row.isLocked ? "#e2e8f0" : "#ffffff",
                    }}
                  />
                  <div className="pt-tranche-actions" style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                    <span
                      style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: 600,
                        padding: "2px 6px",
                        borderRadius: "999px",
                        background: isSettledTranche(row) ? "#dcfce7" : "#fef3c7",
                        color: isSettledTranche(row) ? "#166534" : "#92400e",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {isSettledTranche(row) ? "Paid" : "Due"}
                    </span>
                    {!effectiveReadOnly && !row.isLocked && (
                      <button
                        type="button"
                        onClick={() => handleRemoveRow(row._key)}
                        disabled={saving}
                        aria-label="Remove instalment"
                        style={{
                          padding: "2px 6px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#64748b",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          cursor: "pointer",
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {draftTranches.length > 0 && (
            <div
              style={{
                marginTop: "8px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "8px",
              }}
            >
              <div
                style={{
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  color: Math.abs(remainingToAllocate) <= 0.02 ? "#166534" : "#b91c1c",
                }}
              >
                Remaining to allocate: {fmtMoney(remainingToAllocate, currencySymbol, thousandsSeparator)}
              </div>
              {!effectiveReadOnly && (
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  {canResetToSingle && persistedTranches.length > 0 && (
                    <button
                      type="button"
                      onClick={() => handleSave("clear")}
                      disabled={saving}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#334155",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Reset to single payment
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleSave("save")}
                    disabled={saving || Math.abs(remainingToAllocate) > 0.02}
                    style={{
                      padding: "5px 12px",
                      borderRadius: "6px",
                      border: "none",
                      background: Math.abs(remainingToAllocate) <= 0.02 ? "#0047AB" : "#94a3b8",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: saving || Math.abs(remainingToAllocate) > 0.02 ? "not-allowed" : "pointer",
                    }}
                  >
                    {saving ? "Saving..." : "Save schedule"}
                  </button>
                </div>
              )}
            </div>
          )}

          {error && (
            <div style={{ marginTop: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c" }}>{error}</div>
          )}
          {notice && (
            <div style={{ marginTop: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#166534" }}>{notice}</div>
          )}
        </div>
      )}
      <style jsx>{`
        .pt-tranche-row {
          display: grid;
          grid-template-columns: minmax(95px, 110px) minmax(120px, 138px) minmax(90px, 1fr) auto;
          gap: 6px;
          align-items: center;
        }
        @media (max-width: 640px) {
          .pt-tranche-row {
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
          }
          .pt-tranche-note {
            grid-column: 1 / -1;
          }
          .pt-tranche-actions {
            grid-column: 1 / -1;
            justify-content: space-between;
          }
        }
      `}</style>
    </div>
  );
}
