import React from "react";

export const CONTRACTOR_MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

export function DragGripIcon({ size = 12, color = "currentColor" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 16" fill="none" aria-hidden="true">
      <circle cx="3.5" cy="3" r="1.25" fill={color} />
      <circle cx="8.5" cy="3" r="1.25" fill={color} />
      <circle cx="3.5" cy="8" r="1.25" fill={color} />
      <circle cx="8.5" cy="8" r="1.25" fill={color} />
      <circle cx="3.5" cy="13" r="1.25" fill={color} />
      <circle cx="8.5" cy="13" r="1.25" fill={color} />
    </svg>
  );
}

export function resolveContractorPeriodYm(monthLabel) {
  const raw = String(monthLabel || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  const m = raw.match(/([a-zA-Z]{3})[\s'\-]*(\d{2,4})/);
  if (!m) return "";
  const mIdx = CONTRACTOR_MONTH_NAMES.findIndex((x) => x.toLowerCase() === m[1].toLowerCase());
  if (mIdx < 0) return "";
  let yr = parseInt(m[2], 10);
  if (yr < 100) yr += 2000;
  return `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
}

export function getOutgoingItemKey(item, fallbackIdx = "") {
  return String(item?.outgoingItemUuid || item?.id || item?.name || fallbackIdx);
}

export function getContractorStatusPill(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "paid") {
    return { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  }
  if (s === "received" || s === "sent") {
    return { background: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
  }
  return { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
}

export const inlineInputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "2px 4px",
  borderRadius: "4px",
  border: "1px solid #94a3b8",
  fontSize: "var(--pma-text-xs, 11px)",
  textAlign: "right",
  background: "#ffffff",
  color: "#0f172a",
};
