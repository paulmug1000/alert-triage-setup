export const SYNC_BUTTONS = [
  { type: "recompute", label: "Recompute comparisons" },
  { type: "invoice", label: "Run invoice sync" },
  { type: "expense", label: "Run expense sync" },
  { type: "crm", label: "Run CRM sync" },
  { type: "all", label: "Run full sync" },
];

export const AMD_BUTTONS = [
  { amdAction: "pull_invoices", label: "Pull invoices" },
  { amdAction: "pull_expenses", label: "Pull expenses" },
  { amdAction: "pull_crm", label: "Pull CRM" },
  { amdAction: "pull_pl", label: "Pull P&L" },
  { amdAction: "expenses_gap_check", label: "Run expenses gap check" },
  { amdAction: "invoices_gap_check", label: "Run invoices gap check" },
  { amdAction: "retainer_fix", label: "Run retainer fix" },
  { amdAction: "pull_outgoings_notes", label: "Pull outgoings notes" },
];

export const CLOCK_SCHEDULE_OPTIONS = [
  { value: "* * * * *", label: "Every 1 min" },
  { value: "*/2 * * * *", label: "Every 2 mins" },
  { value: "*/5 * * * *", label: "Every 5 mins" },
  { value: "*/10 * * * *", label: "Every 10 mins" },
  { value: "*/15 * * * *", label: "Every 15 mins" },
  { value: "*/30 * * * *", label: "Every 30 mins" },
];

export function formatCronScheduleLabel(schedule) {
  const s = String(schedule || "").trim();
  if (s === "* * * * *" || s === "*/1 * * * *") {
    return { adjective: "1-minute", interval: "every 1 min" };
  }
  const everyMins = s.match(/^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/);
  if (everyMins) {
    const n = Number(everyMins[1]);
    return { adjective: `${n}-minute`, interval: `every ${n} min${n === 1 ? "" : "s"}` };
  }
  const everyHours = s.match(/^0\s+\*\/(\d+)\s+\*\s+\*\s+\*$/);
  if (everyHours) {
    const n = Number(everyHours[1]);
    return { adjective: `${n}-hour`, interval: `every ${n} hour${n === 1 ? "" : "s"}` };
  }
  if (s) {
    return { adjective: "scheduled", interval: s };
  }
  return { adjective: "10-minute", interval: "every 10 mins" };
}

export function formatTimestamp(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatParityValue(val) {
  if (val === "" || val === null || val === undefined) return "blank";
  if (typeof val === "number" && Number.isFinite(val)) {
    const sign = val < 0 ? "-" : "";
    const abs = Math.abs(val);
    return `${sign}£${abs.toLocaleString("en-GB", {
      minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return String(val);
}

export const cardStyle = {
  background: "#ffffff",
  borderRadius: "10px",
  padding: "18px 20px",
  marginBottom: "16px",
  boxShadow: "0 1px 4px rgba(15, 23, 42, 0.05)",
  border: "1px solid #e2e8f0",
};

export const actionBtnBase = {
  padding: "7px 12px",
  fontSize: "12px",
  fontWeight: 600,
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#1e293b",
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  transition: "all 0.12s ease",
};

