import React, { useState, useEffect } from "react";
import DateInput from "../../DateInput";
import Spinner from "../../Spinner";
import { toast } from "../../../utils/toastManager";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import {
  formatExpensePaymentDateSourceLongLabel,
  normalizePaymentDateYmd,
} from "../../../utils/expensePaymentDateEngine";

export default function DirectCostPaymentTimingSection({
  clientId,
  clientName,
  accountingDirectCostId = null,
  expenseUuid = null,
  contractorEntryId = null,
  externalAppId = "",
  status = "",
  termsDueDate = "",
  effectivePaymentDate = "",
  overridePaymentDate = "",
  overrideNote = "",
  overrideStatus = "",
  paymentDateSource = "",
  isReadOnly = false,
  onMutated,
}) {
  const [expanded, setExpanded] = useState(false);
  const [liveMeta, setLiveMeta] = useState(null);
  const [draftDate, setDraftDate] = useState("");
  const [draftNote, setDraftNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const effTermsDueDate = liveMeta?.termsDueDate ?? termsDueDate;
  const effPaymentDate = liveMeta?.effectivePaymentDate ?? effectivePaymentDate;
  const effOverridePaymentDate = liveMeta?.overridePaymentDate ?? overridePaymentDate;
  const effOverrideNote = liveMeta?.overrideNote ?? overrideNote;
  const effOverrideStatus = liveMeta?.overrideStatus ?? overrideStatus;
  const effPaymentDateSource = liveMeta?.paymentDateSource ?? paymentDateSource;
  const resolvedContractorEntryId = liveMeta?.contractorEntryId || contractorEntryId || null;
  const resolvedExpenseUuid = liveMeta?.expenseUuid || expenseUuid || null;
  const resolvedAcctId = liveMeta?.accountingDirectCostId || accountingDirectCostId || null;

  const isPaid = String(status || "").trim().toLowerCase() === "paid";
  const hasOverride = Boolean(normalizePaymentDateYmd(effOverridePaymentDate));
  const isLapsed = String(effOverrideStatus || "").trim().toLowerCase() === "lapsed";
  const isSyntheticId = /^(PLACE-|MANUAL-|UNRECON-)/i.test(String(externalAppId || "").trim());

  useEffect(() => {
    setLiveMeta(null);
  }, [expenseUuid, contractorEntryId, accountingDirectCostId, externalAppId]);

  useEffect(() => {
    if (
      isPaid ||
      (!clientId && !clientName) ||
      paymentDateSource ||
      termsDueDate ||
      overridePaymentDate ||
      isSyntheticId ||
      (!contractorEntryId && !expenseUuid && !accountingDirectCostId && !externalAppId)
    ) {
      return;
    }
    let cancelled = false;
    const qs = new URLSearchParams({
      clientId: clientId || "",
      clientName: clientName || "",
      ...(accountingDirectCostId ? { accountingDirectCostId } : {}),
      ...(expenseUuid ? { expenseUuid } : {}),
      ...(contractorEntryId ? { contractorEntryId } : {}),
      ...(externalAppId ? { externalAppId } : {}),
    });
    fetch(`/api/portal/expense-payment-date?${qs.toString()}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (cancelled || !json?.success || !json?.found) return;
        setLiveMeta({
          contractorEntryId: json.contractorEntryId || null,
          expenseUuid: json.expenseUuid || null,
          accountingDirectCostId: json.accountingDirectCostId || null,
          termsDueDate: json.termsDueDate || "",
          effectivePaymentDate: json.effectivePaymentDate || "",
          overridePaymentDate: json.overridePaymentDate || "",
          overrideNote: json.overrideNote || "",
          overrideStatus: json.overrideStatus || "",
          paymentDateSource: json.paymentDateSource || "",
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isPaid, clientId, clientName, accountingDirectCostId, expenseUuid, contractorEntryId, externalAppId, paymentDateSource, termsDueDate, overridePaymentDate, isSyntheticId]);

  useEffect(() => {
    setDraftDate(normalizePaymentDateYmd(effOverridePaymentDate || effPaymentDate || effTermsDueDate || ""));
    setDraftNote(String(effOverrideNote || ""));
    setErrorMsg("");
  }, [effOverridePaymentDate, effPaymentDate, effTermsDueDate, effOverrideNote, expenseUuid, contractorEntryId, accountingDirectCostId]);

  if (isPaid) return null;
  if (!resolvedAcctId && !resolvedExpenseUuid && !resolvedContractorEntryId && !externalAppId) return null;

  const sourceLabel = formatExpensePaymentDateSourceLongLabel(effPaymentDateSource || (hasOverride ? (isLapsed ? "lapsed_override_rolled" : "override") : "terms"));

  const handleSave = async (mode) => {
    if (busy || isReadOnly) return;
    setErrorMsg("");
    setBusy(true);
    try {
      const resp = await fetch("/api/portal/expense-payment-date", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: clientId || "",
          clientName: clientName || "",
          accountingDirectCostId: resolvedAcctId,
          expenseUuid: resolvedExpenseUuid,
          contractorEntryId: resolvedContractorEntryId,
          externalAppId: externalAppId || "",
          mode,
          overridePaymentDate: mode === "override" ? draftDate : "",
          overrideNote: mode === "override" ? draftNote : "",
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) {
        throw new Error(json?.error || "Could not update expected payment date.");
      }
      if (json?.timing) {
        setLiveMeta((prev) => ({
          contractorEntryId: resolvedContractorEntryId || prev?.contractorEntryId || null,
          expenseUuid: resolvedExpenseUuid || prev?.expenseUuid || null,
          accountingDirectCostId: resolvedAcctId || prev?.accountingDirectCostId || null,
          termsDueDate: json.timing.termsDueDateYmd ?? prev?.termsDueDate ?? "",
          effectivePaymentDate: json.timing.effectivePaymentDateYmd ?? prev?.effectivePaymentDate ?? "",
          overridePaymentDate: json.timing.overridePaymentDateYmd ?? "",
          overrideNote: json.timing.overrideNote ?? "",
          overrideStatus: json.timing.overrideStatus ?? "",
          paymentDateSource: json.timing.paymentDateSource ?? "",
        }));
      }
      toast.success(mode === "reset" ? "Payment date reset to default." : "Expected payment date saved.");
      setExpanded(false);
      if (typeof onMutated === "function") await onMutated(json);
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Could not update expected payment date."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        border: "1px solid #e2e8f0",
        borderRadius: "8px",
        padding: "10px 12px",
        background: "#f8fafc",
        marginTop: "10px",
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a" }}>
            Expected payment date
          </span>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: 600,
              padding: "2px 7px",
              borderRadius: "999px",
              background: isLapsed ? "#fef2f2" : hasOverride ? "#eff6ff" : "#e2e8f0",
              color: isLapsed ? "#b91c1c" : hasOverride ? "#1d4ed8" : "#334155",
            }}
          >
            {isLapsed ? "Missed plan" : sourceLabel}
          </span>
          {effTermsDueDate && (
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
              Terms due: {effTermsDueDate}
            </span>
          )}
        </div>
        {!isReadOnly && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            style={{
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#0f172a",
              borderRadius: "6px",
              padding: "3px 9px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 500,
              cursor: "pointer",
            }}
          >
            {expanded ? "Cancel" : hasOverride ? "Edit custom date" : "Set custom date"}
          </button>
        )}
      </div>

      {hasOverride && !expanded && (
        <div style={{ marginTop: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
          Planned date: <strong>{effOverridePaymentDate}</strong>
          {effOverrideNote ? ` — ${effOverrideNote}` : ""}
        </div>
      )}

      {expanded && (
        <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "3px" }}>
              Custom payment date
              <DateInput
                outputFormat="iso"
                value={draftDate}
                onChange={(e, formatted) => setDraftDate(formatted ?? e?.target?.value ?? "")}
                disabled={busy}
                aria-label="Custom expected payment date"
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  padding: "5px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                }}
              />
            </label>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", flex: "1 1 200px", display: "flex", flexDirection: "column", gap: "3px" }}>
              Note (optional)
              <input
                type="text"
                value={draftNote}
                maxLength={240}
                onChange={(e) => setDraftNote(e.target.value)}
                placeholder="e.g. Agreed in Friday payment run"
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  padding: "5px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                }}
              />
            </label>
          </div>

          {errorMsg && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c" }}>{errorMsg}</div>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
            <button
              type="button"
              disabled={busy || !draftDate}
              onClick={() => handleSave("override")}
              style={{
                border: "none",
                background: "#2563eb",
                color: "#ffffff",
                borderRadius: "6px",
                padding: "5px 12px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: busy ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {busy ? <Spinner size={12} /> : null}
              Save date
            </button>
            {hasOverride && (
              <button
                type="button"
                disabled={busy}
                onClick={() => handleSave("reset")}
                style={{
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  borderRadius: "6px",
                  padding: "5px 12px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 500,
                  cursor: busy ? "not-allowed" : "pointer",
                }}
              >
                Reset to default
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
