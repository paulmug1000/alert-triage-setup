import React, { useMemo, useState } from "react";
import Spinner from "./Spinner";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { formatMoney } from "../utils/formatMoney";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";

const CLASSIFICATION_OPTIONS = [
  { value: "delivery_expense", label: "Delivery expense (other costs of sale)" },
  { value: "non_delivery_expense", label: "Non-delivery expense (overheads)" },
  { value: "revenue", label: "Revenue" },
  { value: "cos_staff", label: "CoS staff cost" },
  { value: "non_cos_staff", label: "Non-CoS staff cost" },
  { value: "contractor", label: "Track as a contractor" },
  { value: "passthrough", label: "Track as pass-through" },
  { value: "corporation_tax", label: "Corporation tax" },
  { value: "depreciation", label: "Depreciation" },
  { value: "non_operating_income", label: "Non-operating income" },
  { value: "non_operating_expense", label: "Non-operating expense" },
  { value: "ignore", label: "Ignore entirely" },
];

function formatAmount(num, currencySymbol = "£", thousandsSeparator = ",") {
  const n = typeof num === "number" && Number.isFinite(num) ? num : 0;
  return formatMoney(n, 2, currencySymbol, thousandsSeparator);
}

function resolveDefaultClassification(cat) {
  const cleanCat = String(cat?.cleanName || cat?.categoryName || "")
    .replace(/^\d+\s*[-–]\s*/, "")
    .toLowerCase()
    .trim();
  if (/^other\s+expenses?$/i.test(cleanCat)) {
    return "non_delivery_expense";
  }
  return cat?.suggestedClassification || "delivery_expense";
}

function getSectionBadgeStyle(sectionType) {
  const s = String(sectionType || "");
  if (s.includes("Cost of sale")) {
    return { backgroundColor: "#fef3c7", color: "#92400e", borderColor: "#fde68a" };
  }
  if (s.includes("Operating")) {
    return { backgroundColor: "#e0e7ff", color: "#3730a3", borderColor: "#c7d2fe" };
  }
  if (s.includes("Revenue")) {
    return { backgroundColor: "#dcfce7", color: "#166534", borderColor: "#bbf7d0" };
  }
  return { backgroundColor: "#f1f5f9", color: "#475569", borderColor: "#cbd5e1" };
}

export default function UnmappedPlCategoriesBanner({
  categories = [],
  clientId = "",
  clientName = "",
  targetMonthLabel = "",
  highlightedMonthKeys = [],
  isReadOnly = false,
  isAdmin = false,
  bannerId = "",
  onCategoryClassified,
  currencySymbol = undefined,
  thousandsSeparator = undefined,
}) {
  const appGlobals = useOptionalAppGlobals();
  const clientMeta = useMemo(() => {
    const map = appGlobals?.allClientsMap;
    if (!clientName || !map) return null;
    if (map[clientName]) return map[clientName];
    const targetLower = String(clientName).trim().toLowerCase();
    return Object.values(map).find((c) => String(c?.clientName || "").trim().toLowerCase() === targetLower) || null;
  }, [appGlobals?.allClientsMap, clientName]);
  const resolvedCurrencySymbol = currencySymbol || clientMeta?.currencySymbol || "£";
  const resolvedThousandsSeparator =
    thousandsSeparator || clientMeta?.thousandsSeparator || (resolvedCurrencySymbol === "€" ? "." : ",");
  const fmtAmt = (num) => formatAmount(num, resolvedCurrencySymbol, resolvedThousandsSeparator);

  const [selectedClassifications, setSelectedClassifications] = useState({});
  const [applyingCategory, setApplyingCategory] = useState(null);
  const [feedbackByCategory, setFeedbackByCategory] = useState({});

  const highlightedSet = useMemo(() => {
    return new Set((highlightedMonthKeys || []).map((k) => String(k || "").trim()).filter(Boolean));
  }, [highlightedMonthKeys]);

  const headerPill = useMemo(() => {
    if (!Array.isArray(categories) || categories.length === 0) return null;

    if (targetMonthLabel) {
      const targetHeldTotal = Math.round(
        categories
          .filter((c) => c?.hasTargetMonthAmount)
          .reduce((sum, c) => sum + (Number(c?.targetMonthAmount) || 0), 0) * 100
      ) / 100;
      const anyOtherMonthNonZero = categories.some(
        (c) => Array.isArray(c?.monthlyAmounts) && c.monthlyAmounts.length > 0
      );

      if (Math.abs(targetHeldTotal) >= 0.005) {
        return {
          text: `${formatAmount(targetHeldTotal, resolvedCurrencySymbol, resolvedThousandsSeparator)} held in ${targetMonthLabel}`,
          urgent: true,
        };
      }
      if (anyOtherMonthNonZero) {
        return {
          text: `${formatAmount(0, resolvedCurrencySymbol, resolvedThousandsSeparator)} in ${targetMonthLabel} (held in other months)`,
          urgent: false,
        };
      }
      return {
        text: "No P&L costs yet",
        urgent: false,
      };
    }

    let relevantTotal = 0;
    let hasRelevant = false;
    if (highlightedSet.size > 0) {
      for (const c of categories) {
        for (const m of c?.monthlyAmounts || []) {
          if (highlightedSet.has(m.monthKey)) {
            relevantTotal += Number(m.amount) || 0;
            hasRelevant = true;
          }
        }
      }
    }
    const fallbackTotal = categories.reduce((s, c) => s + (Number(c?.totalHeldAmount) || 0), 0);
    const displayTotal = Math.round((hasRelevant ? relevantTotal : fallbackTotal) * 100) / 100;
    if (Math.abs(displayTotal) >= 0.005) {
      return {
        text: `${formatAmount(displayTotal, resolvedCurrencySymbol, resolvedThousandsSeparator)} held${hasRelevant ? " in selected months" : " across P&L"}`,
        urgent: true,
      };
    }
    return {
      text: "No P&L costs yet",
      urgent: false,
    };
  }, [categories, targetMonthLabel, highlightedSet, resolvedCurrencySymbol, resolvedThousandsSeparator]);

  if (!Array.isArray(categories) || categories.length === 0) {
    return null;
  }

  const handleApply = async (cat) => {
    if (isReadOnly || applyingCategory !== null || !clientName || !cat?.categoryName) return;
    const catKey = cat.categoryName;
    const classification = selectedClassifications[catKey] || resolveDefaultClassification(cat);

    setApplyingCategory(catKey);
    setFeedbackByCategory((prev) => {
      const next = { ...prev };
      delete next[catKey];
      return next;
    });

    try {
      /** @type {any} */
      const body = {
        action: "classify_pl_category",
        ...(clientId ? { clientId } : {}),
        clientName,
        categoryName: cat.categoryName,
        classification,
      };
      if (cat.alertKey) body.alertKey = cat.alertKey;

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || "Failed to classify category.");
      }

      setFeedbackByCategory((prev) => ({
        ...prev,
        [catKey]: { type: "success", text: "Applied and synced" },
      }));

      if (typeof onCategoryClassified === "function") {
        await onCategoryClassified({
          categoryName: cat.cleanName || cat.categoryName,
          rawCategoryName: cat.categoryName,
          classification,
        });
      }
    } catch (err) {
      const rawErr = err?.message || "Failed to classify category.";
      setFeedbackByCategory((prev) => ({
        ...prev,
        [catKey]: {
          type: "error",
          text: isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        },
      }));
    } finally {
      setApplyingCategory(null);
    }
  };

  return (
    <div
      id={bannerId || undefined}
      style={{
        background: "#fffbeb",
        border: "1px solid #f59e0b",
        borderLeft: "4px solid #d97706",
        borderRadius: "8px",
        padding: "14px 16px",
        marginBottom: "16px",
        boxShadow: "0 1px 3px rgba(217, 119, 6, 0.1)",
      }}
    >
      {/* Header row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          flexWrap: "wrap",
          marginBottom: "6px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#b45309"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ flexShrink: 0 }}
          >
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span style={{ fontSize: "14px", fontWeight: "700", color: "#92400e" }}>
            {categories.length === 1
              ? "1 new accounting category awaiting mapping"
              : `${categories.length} new accounting categories awaiting mapping`}
          </span>
        </div>

        {headerPill && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              padding: "3px 10px",
              borderRadius: "999px",
              fontSize: "12px",
              fontWeight: "700",
              background: headerPill.urgent ? "#fee2e2" : "#fef3c7",
              color: headerPill.urgent ? "#991b1b" : "#92400e",
              border: `1px solid ${headerPill.urgent ? "#fca5a5" : "#fcd34d"}`,
            }}
          >
            {headerPill.text}
          </span>
        )}
      </div>

      {/* Explanatory copy */}
      <p style={{ margin: "0 0 12px 0", fontSize: "12.5px", lineHeight: "1.45", color: "#78350f" }}>
        These accounting categories are currently held back and excluded from P&amp;L actuals until confirmed.
        Map each category below to include its costs and update the P&amp;L immediately.
      </p>

      {/* Category cards */}
      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        {categories.map((cat) => {
          const catKey = cat.categoryName;
          const currentChoice = selectedClassifications[catKey] || resolveDefaultClassification(cat);
          const isThisApplying = applyingCategory === catKey;
          const anyApplying = applyingCategory !== null;
          const feedback = feedbackByCategory[catKey];
          const badgeStyle = getSectionBadgeStyle(cat.plSectionType);

          const targetMonthKey = String(cat.targetMonthKey || "").trim();
          const allMonthly = Array.isArray(cat.monthlyAmounts) ? cat.monthlyAmounts : [];
          const otherMonths = targetMonthKey
            ? allMonthly.filter((m) => m.monthKey !== targetMonthKey)
            : allMonthly;

          return (
            <div
              key={catKey}
              style={{
                background: "#ffffff",
                border: "1px solid #fde68a",
                borderRadius: "6px",
                padding: "10px 12px",
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
              }}
            >
              {/* Left: Category name, P&L section, held amounts */}
              <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: "240px", flex: "1 1 300px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "13px", fontWeight: "700", color: "#1e293b" }}>
                    {cat.cleanName || cat.categoryName}
                  </span>
                  {cat.plSectionType && (
                    <span
                      style={{
                        display: "inline-block",
                        padding: "1px 7px",
                        borderRadius: "4px",
                        fontSize: "11px",
                        fontWeight: "600",
                        border: "1px solid",
                        ...badgeStyle,
                      }}
                    >
                      {cat.plSectionType}
                    </span>
                  )}
                </div>

                {/* Amount summary */}
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px" }}>
                  {targetMonthLabel ? (
                    <>
                      <span
                        style={{
                          fontWeight: cat.hasTargetMonthAmount ? "700" : "500",
                          color: cat.hasTargetMonthAmount ? "#b91c1c" : "#64748b",
                        }}
                      >
                        {cat.hasTargetMonthAmount
                          ? `${fmtAmt(cat.targetMonthAmount)} held in ${targetMonthLabel}`
                          : `${fmtAmt(0)} in ${targetMonthLabel}`}
                      </span>
                      {otherMonths.length > 0 && (
                        <span style={{ color: "#64748b" }}>
                          {otherMonths.length > 0 ? "• Also in " : ""}
                          {otherMonths
                            .slice(0, 3)
                            .map((m) => `${m.label}: ${fmtAmt(m.amount)}`)
                            .join(", ")}
                          {otherMonths.length > 3 ? ` + ${otherMonths.length - 3} more` : ""}
                        </span>
                      )}
                    </>
                  ) : allMonthly.length > 0 ? (
                    <span style={{ color: "#475569" }}>
                      {allMonthly.slice(0, 4).map((m, idx) => {
                        const isHi = highlightedSet.has(m.monthKey);
                        return (
                          <span
                            key={m.monthKey}
                            style={{
                              fontWeight: isHi ? "700" : "500",
                              color: isHi ? "#b91c1c" : "#475569",
                            }}
                          >
                            {idx > 0 ? ", " : ""}
                            {m.label}: {fmtAmt(m.amount)}
                          </span>
                        );
                      })}
                      {allMonthly.length > 4 ? ` + ${allMonthly.length - 4} more` : ""}
                    </span>
                  ) : (
                    <span style={{ color: "#64748b" }}>No P&amp;L costs recorded yet</span>
                  )}
                </div>
              </div>

              {/* Right: Classification dropdown + Confirm & apply button */}
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <select
                  aria-label={`Classification for ${cat.cleanName || cat.categoryName}`}
                  value={currentChoice}
                  onChange={(e) =>
                    setSelectedClassifications((prev) => ({
                      ...prev,
                      [catKey]: e.target.value,
                    }))
                  }
                  disabled={isReadOnly || anyApplying}
                  style={{
                    padding: "6px 10px",
                    fontSize: "12px",
                    fontWeight: "500",
                    borderRadius: "6px",
                    border: "1px solid #c4b5fd",
                    backgroundColor: "#ffffff",
                    color: "#1f2937",
                    minWidth: "240px",
                    cursor: isReadOnly || anyApplying ? "not-allowed" : "pointer",
                  }}
                >
                  {CLASSIFICATION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => handleApply(cat)}
                  disabled={isReadOnly || anyApplying}
                  style={{
                    background: "#7c3aed",
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "6px",
                    padding: "6px 13px",
                    fontSize: "12px",
                    fontWeight: "600",
                    cursor: isReadOnly || anyApplying ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    opacity: isReadOnly || anyApplying ? 0.65 : 1,
                    whiteSpace: "nowrap",
                  }}
                >
                  {isThisApplying ? (
                    <>
                      <Spinner size={12} />
                      <span>Confirming &amp; syncing...</span>
                    </>
                  ) : (
                    <span>Confirm &amp; apply</span>
                  )}
                </button>

                {feedback && (
                  <span
                    style={{
                      fontSize: "12px",
                      fontWeight: "600",
                      color: feedback.type === "success" ? "#15803d" : "#dc2626",
                    }}
                  >
                    {feedback.text}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
