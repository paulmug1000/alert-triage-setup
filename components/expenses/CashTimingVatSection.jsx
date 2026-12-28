import React, { useState } from "react";
import { normalizeOutgoingPaymentDayOfMonth } from "../../utils/outgoingsCashScheduleHelpers";

function ordinalDay(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

const PAYMENT_DAY_OPTIONS = [
  { value: "auto", label: "Auto from payment history (default)" },
  ...Array.from({ length: 28 }, (_, i) => {
    const d = i + 1;
    return { value: String(d), label: ordinalDay(d) };
  }),
  { value: "last", label: "Last day of month" },
];

const MONTHS = [
  { num: 1, label: "January" },
  { num: 2, label: "February" },
  { num: 3, label: "March" },
  { num: 4, label: "April" },
  { num: 5, label: "May" },
  { num: 6, label: "June" },
  { num: 7, label: "July" },
  { num: 8, label: "August" },
  { num: 9, label: "September" },
  { num: 10, label: "October" },
  { num: 11, label: "November" },
  { num: 12, label: "December" },
];

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function buildFyMonthYms(fyStartYm) {
  const m = String(fyStartYm || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return [];
  const startYr = parseInt(m[1], 10);
  const startMo0 = parseInt(m[2], 10) - 1;
  return Array.from({ length: 12 }, (_, idx) => {
    const abs = startYr * 12 + startMo0 + idx;
    const yr = Math.floor(abs / 12);
    const mo0 = ((abs % 12) + 12) % 12;
    return {
      ym: `${yr}-${String(mo0 + 1).padStart(2, "0")}`,
      label: `${SHORT_MONTHS[mo0]} ${String(yr).slice(-2)}`,
    };
  });
}

const fieldLabelStyle = {
  display: "block",
  fontSize: "var(--pma-text-xs, 11.5px)",
  fontWeight: 700,
  color: "#334155",
  marginBottom: "4px",
};

const fieldInputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "6px 9px",
  fontSize: "var(--pma-text-sm, 12.5px)",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#0f172a",
  outline: "none",
  fontFamily: "inherit",
};

export function getExpenseCashTimingBadge(item) {
  if (!item || typeof item !== "object") return null;
  const mode = String(item.cashScheduleMode || item.cash_schedule_mode || "follow_pnl").trim().toLowerCase();
  const rawRate = item.effectiveVatRate ?? item.effective_vat_rate;
  const hasEffRate = rawRate !== null && rawRate !== undefined && rawRate !== "" && Number.isFinite(Number(rawRate));
  const cfg =
    item.cashScheduleConfig && typeof item.cashScheduleConfig === "object"
      ? item.cashScheduleConfig
      : item.cash_schedule_config && typeof item.cash_schedule_config === "object"
        ? item.cash_schedule_config
        : {};
  const dom = normalizeOutgoingPaymentDayOfMonth(cfg.paymentDayOfMonth);
  const parts = [];
  if (mode === "annual") parts.push("Annual cash");
  else if (mode === "quarterly") parts.push("Quarterly cash");
  else if (mode === "custom_ym") parts.push("Custom cash");
  if (dom === "last") parts.push("Paid month-end");
  else if (dom !== null) parts.push(`Paid ${ordinalDay(dom)}`);
  if (hasEffRate) {
    const pct = Math.round(Number(rawRate) * 1000) / 10;
    parts.push(`${pct}% VAT`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export default function CashTimingVatSection({
  vatApplicable = "Yes",
  cashScheduleMode = "follow_pnl",
  cashScheduleConfig = {},
  effectiveVatPctInput = "",
  fyStartYm = "",
  defaultExpanded = false,
  onChangeMode,
  onChangeConfig,
  onChangeEffectiveVatPct,
}) {
  const cfg = /** @type {any} */ (cashScheduleConfig && typeof cashScheduleConfig === "object" ? cashScheduleConfig : {});
  const paymentDayOfMonth = normalizeOutgoingPaymentDayOfMonth(cfg.paymentDayOfMonth);
  const hasCustom =
    cashScheduleMode !== "follow_pnl" ||
    String(effectiveVatPctInput ?? "").trim() !== "" ||
    paymentDayOfMonth !== null;
  const [expanded, setExpanded] = useState(Boolean(defaultExpanded || hasCustom));

  const fyMonths = buildFyMonthYms(fyStartYm);
  const paymentMonth1 = Number.isInteger(Number(cfg.paymentMonth1)) ? Number(cfg.paymentMonth1) : 4;
  const quarterlyTiming = cfg.timing === "arrears" ? "arrears" : "advance";
  const invoiceUpfront = cfg.invoiceUpfront !== false;
  const amountsByYm = cfg.amountsByYm && typeof cfg.amountsByYm === "object" ? cfg.amountsByYm : {};

  return (
    <div
      style={{
        border: "1px solid #e2e8f0",
        borderRadius: "8px",
        background: "#f8fafc",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 12px",
          background: "transparent",
          border: "none",
          cursor: "pointer",
          fontSize: "var(--pma-text-sm, 12px)",
          fontWeight: 700,
          color: "#334155",
          fontFamily: "inherit",
        }}
      >
        <span>
          Cash timing &amp; VAT
          {hasCustom && (
            <span
              style={{
                marginLeft: "8px",
                padding: "1px 6px",
                borderRadius: "9999px",
                background: "#dbeafe",
                color: "#1d4ed8",
                fontSize: "var(--pma-text-2xs, 10.5px)",
                fontWeight: 600,
              }}
            >
              Customised
            </span>
          )}
        </span>
        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>
          {expanded ? "Hide" : "Configure"}
        </span>
      </button>

      {expanded && (
        <div
          style={{
            padding: "10px 12px 12px",
            borderTop: "1px solid #e2e8f0",
            background: "#ffffff",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div>
            <label style={fieldLabelStyle}>Cash payment schedule</label>
            <select
              value={cashScheduleMode}
              onChange={(e) => {
                const nextMode = e.target.value;
                onChangeMode?.(nextMode);
                const preservedDom = paymentDayOfMonth !== null ? { paymentDayOfMonth } : {};
                if (nextMode === "annual") {
                  onChangeConfig?.({ paymentMonth1, invoiceUpfront: true, ...preservedDom });
                } else if (nextMode === "quarterly") {
                  onChangeConfig?.({ timing: quarterlyTiming, invoiceUpfront: true, ...preservedDom });
                } else if (nextMode === "custom_ym") {
                  onChangeConfig?.({ amountsByYm: { ...amountsByYm }, ...preservedDom });
                } else {
                  onChangeConfig?.({ ...preservedDom });
                }
              }}
              style={fieldInputStyle}
            >
              <option value="follow_pnl">Monthly with P&amp;L (default)</option>
              <option value="annual">Annual single payment</option>
              <option value="quarterly">Quarterly payments</option>
              <option value="custom_ym">Custom monthly cash schedule</option>
            </select>
          </div>

          {cashScheduleMode === "annual" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div>
                <label style={fieldLabelStyle}>Payment month</label>
                <select
                  value={paymentMonth1}
                  onChange={(e) =>
                    onChangeConfig?.({
                      ...cfg,
                      paymentMonth1: parseInt(e.target.value, 10) || 4,
                      invoiceUpfront,
                    })
                  }
                  style={fieldInputStyle}
                >
                  {MONTHS.map((m) => (
                    <option key={m.num} value={m.num}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  color: "#475569",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={invoiceUpfront}
                  onChange={(e) =>
                    onChangeConfig?.({
                      ...cfg,
                      paymentMonth1,
                      invoiceUpfront: e.target.checked,
                    })
                  }
                />
                <span>Supplier VAT invoice arrives in payment month</span>
              </label>
            </div>
          )}

          {cashScheduleMode === "quarterly" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div>
                <label style={fieldLabelStyle}>Quarter timing</label>
                <select
                  value={quarterlyTiming}
                  onChange={(e) =>
                    onChangeConfig?.({
                      ...cfg,
                      timing: e.target.value === "arrears" ? "arrears" : "advance",
                      invoiceUpfront,
                    })
                  }
                  style={fieldInputStyle}
                >
                  <option value="advance">Start of each quarter (in advance)</option>
                  <option value="arrears">End of each quarter (in arrears)</option>
                </select>
              </div>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  color: "#475569",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={invoiceUpfront}
                  onChange={(e) =>
                    onChangeConfig?.({
                      ...cfg,
                      timing: quarterlyTiming,
                      invoiceUpfront: e.target.checked,
                    })
                  }
                />
                <span>Supplier VAT invoice arrives in payment month</span>
              </label>
            </div>
          )}

          {cashScheduleMode === "custom_ym" && (
            <div>
              <label style={fieldLabelStyle}>
                Net cash payments by month{fyStartYm ? ` (FY from ${fyStartYm})` : ""}
              </label>
              {fyMonths.length > 0 ? (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                    gap: "6px",
                  }}
                >
                  {fyMonths.map((fm) => (
                    <div key={fm.ym}>
                      <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginBottom: "2px" }}>
                        {fm.label}
                      </div>
                      <input
                        type="number"
                        step="0.01"
                        placeholder="0"
                        value={amountsByYm[fm.ym] ?? ""}
                        onChange={(e) => {
                          const next = { ...amountsByYm };
                          const val = e.target.value;
                          if (val === "") delete next[fm.ym];
                          else next[fm.ym] = val;
                          onChangeConfig?.({ ...cfg, amountsByYm: next });
                        }}
                        style={{ ...fieldInputStyle, padding: "4px 6px", fontSize: "var(--pma-text-sm, 12px)" }}
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                  Select a financial year to enter monthly cash payment amounts.
                </div>
              )}
            </div>
          )}

          <div>
            <label style={fieldLabelStyle}>Payment day of month (13-week forecast)</label>
            <select
              value={paymentDayOfMonth === null ? "auto" : String(paymentDayOfMonth)}
              onChange={(e) => {
                const val = e.target.value;
                const nextCfg = { ...cfg };
                if (val === "auto") {
                  delete nextCfg.paymentDayOfMonth;
                } else if (val === "last") {
                  nextCfg.paymentDayOfMonth = "last";
                } else {
                  nextCfg.paymentDayOfMonth = parseInt(val, 10);
                }
                onChangeConfig?.(nextCfg);
              }}
              style={fieldInputStyle}
            >
              {PAYMENT_DAY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px", lineHeight: 1.4 }}>
              Auto places recurring bills on their typical paid day from the last 12 months and spreads multi-supplier categories by historical week-of-month weight. Cross-month payment lags stay manual.
            </div>
          </div>

          {vatApplicable === "Yes" && (
            <div>
              <label style={fieldLabelStyle}>Effective VAT rate (%)</label>
              <input
                type="number"
                min="0"
                max="100"
                step="0.1"
                placeholder="Standard VAT rate"
                value={effectiveVatPctInput}
                onChange={(e) => onChangeEffectiveVatPct?.(e.target.value)}
                style={fieldInputStyle}
              />
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                Leave blank to use the standard VAT rate, or enter a blended rate (e.g. 8) for mixed-VAT categories.
              </div>
            </div>
          )}

          <p style={{ margin: 0, fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", lineHeight: 1.4 }}>
            Only affects cashflow and forecast VAT timing; monthly P&amp;L accruals stay unchanged.
          </p>
        </div>
      )}
    </div>
  );
}
