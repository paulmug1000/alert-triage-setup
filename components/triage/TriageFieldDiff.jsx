import React from "react";
import {
  formatCrmAlertDisplayTitle,
  computeInlineStringDiffSegments,
  shouldSkipInlineDiff,
} from "./triageFieldDiffUtils.js";

export { formatCrmAlertDisplayTitle, computeInlineStringDiffSegments };

function renderDiffToken(mid, variant) {
  const isCrm = variant === "crm";
  const bg = isCrm ? "#ddd6fe" : "#fde68a";
  const fg = isCrm ? "#4c1d95" : "#92400e";
  const border = isCrm ? "#7c3aed" : "#d97706";

  if (!mid) {
    return (
      <span
        title="Missing character here"
        aria-label="missing character"
        style={{
          display: "inline-block",
          width: "2px",
          height: "1em",
          verticalAlign: "-0.15em",
          margin: "0 1px",
          backgroundColor: border,
          borderRadius: "1px",
        }}
      />
    );
  }

  if (/^\s+$/.test(mid)) {
    const marker = mid.replace(/ /g, "␣").replace(/\u00A0/g, "⍽").replace(/\t/g, "→");
    const label = mid.length === 1 ? "Extra space character" : `${mid.length} whitespace characters`;
    return (
      <span
        title={label}
        style={{
          backgroundColor: bg,
          color: fg,
          borderBottom: `2px solid ${border}`,
          padding: "0 3px",
          margin: "0 1px",
          borderRadius: "3px",
          fontFamily: "monospace",
          fontSize: "0.92em",
        }}
      >
        {marker}
      </span>
    );
  }

  return (
    <span
      style={{
        backgroundColor: isCrm ? "#ede9fe" : "#fef3c7",
        color: fg,
        borderBottom: `2px solid ${border}`,
        padding: "0 2px",
        borderRadius: "3px",
        whiteSpace: "pre-wrap",
      }}
    >
      {mid.replace(/^ +| +$/g, (m) => "␣".repeat(m.length))}
    </span>
  );
}

const INLINE_DIFF_TEXT_FIELDS = new Set([
  "Client name",
  "Job name",
  "Product line",
  "Lead source",
  "Project / retainer",
]);

export function renderHighlightedFieldDiffPair(crmText, pulseText, fieldName = "") {
  if (shouldSkipInlineDiff(crmText) || shouldSkipInlineDiff(pulseText) || crmText === pulseText) {
    return { crmNode: crmText, pulseNode: pulseText };
  }
  if (fieldName && !INLINE_DIFF_TEXT_FIELDS.has(String(fieldName))) {
    return { crmNode: crmText, pulseNode: pulseText };
  }
  const seg = computeInlineStringDiffSegments(crmText, pulseText);
  if (!seg.hasDiff) {
    return { crmNode: crmText, pulseNode: pulseText };
  }
  return {
    crmNode: (
      <>
        {seg.prefix}
        {renderDiffToken(seg.aMid, "crm")}
        {seg.suffix}
      </>
    ),
    pulseNode: (
      <>
        {seg.prefix}
        {renderDiffToken(seg.bMid, "pulse")}
        {seg.suffix}
      </>
    ),
  };
}
