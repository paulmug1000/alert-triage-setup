import React, { useEffect, useState } from "react";
import Spinner from "../../Spinner";
import { toast } from "../../../utils/toastManager";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { normalizeApPaymentRunConfig } from "../../../utils/expensePaymentDateEngine";

const WEEKDAY_OPTIONS = [
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
  { value: 7, label: "Sunday" },
];

function formatOrdinalDay(day) {
  if (day === 31) return "31st/month-end";
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

function formatScheduleLabel(cfg) {
  const norm = normalizeApPaymentRunConfig(cfg);
  if (norm.mode === "weekly_weekday") {
    const wd = WEEKDAY_OPTIONS.find((w) => w.value === norm.weekday)?.label || "Friday";
    return `Weekly (${wd})`;
  }
  if (norm.mode === "monthly_days") {
    const days = Array.isArray(norm.monthDays) && norm.monthDays.length > 0 ? norm.monthDays : [28];
    return `Monthly (${days.map(formatOrdinalDay).join(", ")})`;
  }
  return "Bill terms";
}

function parseMonthDaysInput(raw) {
  const nums = String(raw || "")
    .split(/[\s,;]+/)
    .map((s) => parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 31);
  const unique = [...new Set(nums)].sort((a, b) => a - b);
  return unique.length > 0 ? unique.slice(0, 6) : [28];
}

export default function ApPaymentRunSchedulePill({
  clientId = "",
  clientName = "",
  apPaymentRunConfig = null,
  canEdit = false,
  onMutated = null,
}) {
  const normalized = normalizeApPaymentRunConfig(apPaymentRunConfig);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState(normalized.mode);
  const [weekday, setWeekday] = useState(normalized.weekday);
  const [monthDaysText, setMonthDaysText] = useState(normalized.monthDays.join(", "));
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    const next = normalizeApPaymentRunConfig(apPaymentRunConfig);
    setMode(next.mode);
    setWeekday(next.weekday);
    setMonthDaysText(next.monthDays.join(", "));
    setErrorMsg("");
  }, [apPaymentRunConfig, open]);

  const label = formatScheduleLabel(normalized);

  const handleSave = async () => {
    if (busy || !canEdit) return;
    setErrorMsg("");
    setBusy(true);
    try {
      const nextCfg = normalizeApPaymentRunConfig({
        mode,
        weekday: Number(weekday) || 5,
        monthDays: mode === "monthly_days" ? parseMonthDaysInput(monthDaysText) : normalized.monthDays,
      });
      const resp = await fetch("/api/portal/expense-payment-date", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: clientId || "",
          clientName: clientName || "",
          mode: "set_payment_run_config",
          apPaymentRunConfig: nextCfg,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) {
        throw new Error(json?.error || "Could not update payment schedule.");
      }
      const updated = Number(json.reconciledCount || 0);
      toast.success(
        updated > 0
          ? `Payment schedule saved (${updated} open ${updated === 1 ? "cost" : "costs"} updated).`
          : "Payment schedule saved."
      );
      setOpen(false);
      if (typeof onMutated === "function") await onMutated(json);
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Could not update payment schedule."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
      <button
        type="button"
        onClick={() => {
          if (canEdit) setOpen((prev) => !prev);
        }}
        disabled={!canEdit}
        title={canEdit ? "Configure supplier payment schedule" : "Supplier payment schedule"}
        style={{
          padding: "2px 8px",
          borderRadius: "10px",
          fontSize: "var(--pma-text-xs, 11.5px)",
          fontWeight: 600,
          background: normalized.mode === "terms" ? "#f8fafc" : "#eff6ff",
          color: normalized.mode === "terms" ? "#334155" : "#1d4ed8",
          border: normalized.mode === "terms" ? "1px solid #cbd5e1" : "1px solid #bfdbfe",
          cursor: canEdit ? "pointer" : "default",
          fontFamily: "inherit",
        }}
      >
        Payment schedule: {label}
      </button>

      {open && canEdit && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 6px)",
            left: 0,
            zIndex: 60,
            width: "280px",
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "10px",
            boxShadow: "0 10px 25px rgba(15, 23, 42, 0.12)",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
            Supplier payment schedule
          </div>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
            Schedule mode
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value)}
              style={{
                padding: "6px 8px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-sm, 12.5px)",
                color: "#0f172a",
                background: "#f8fafc",
                fontFamily: "inherit",
              }}
            >
              <option value="terms">Bill payment terms</option>
              <option value="weekly_weekday">Weekly payment run</option>
              <option value="monthly_days">Monthly payment run</option>
            </select>
          </label>

          {mode === "weekly_weekday" && (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
              Payment run weekday
              <select
                value={weekday}
                onChange={(e) => setWeekday(Number(e.target.value))}
                style={{
                  padding: "6px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  color: "#0f172a",
                  background: "#f8fafc",
                  fontFamily: "inherit",
                }}
              >
                {WEEKDAY_OPTIONS.map((w) => (
                  <option key={w.value} value={w.value}>
                    {w.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {mode === "monthly_days" && (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
              Days of month (e.g. 15, 31)
              <input
                type="text"
                value={monthDaysText}
                onChange={(e) => setMonthDaysText(e.target.value)}
                placeholder="15, 31"
                style={{
                  padding: "6px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  color: "#0f172a",
                  background: "#f8fafc",
                  fontFamily: "inherit",
                }}
              />
            </label>
          )}

          {errorMsg && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c" }}>{errorMsg}</div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
            <button
              type="button"
              onClick={() => setOpen(false)}
              disabled={busy}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={busy}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: busy ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontFamily: "inherit",
              }}
            >
              {busy && <Spinner size={12} color="#ffffff" />}
              Save schedule
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
