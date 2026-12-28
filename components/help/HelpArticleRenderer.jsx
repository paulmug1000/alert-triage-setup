import React from "react";

export default function HelpArticleRenderer({
  article,
  categoryLabel = "",
  relatedArticles = [],
  relatedSettings = [],
  onSelectArticle = undefined,
  onJumpToSetting = undefined,
  onNavigateView = undefined,
  compact = false,
}) {
  if (!article) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: compact ? "14px" : "18px" }}>
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" }}>
          {categoryLabel && (
            <span
              style={{
                fontSize: "var(--pma-text-xs, 11px)",
                fontWeight: 700,
                color: "#0047AB",
                background: "#EFF6FF",
                border: "1px solid #BFDBFE",
                padding: "2px 8px",
                borderRadius: "999px",
              }}
            >
              {categoryLabel}
            </span>
          )}
          {article.adminOnly && (
            <span
              style={{
                fontSize: "var(--pma-text-2xs, 10.5px)",
                fontWeight: 700,
                color: "#6D28D9",
                background: "#F5F3FF",
                border: "1px solid #DDD6FE",
                padding: "2px 7px",
                borderRadius: "4px",
              }}
            >
              Admin only
            </span>
          )}
        </div>

        <h3
          style={{
            margin: "0 0 6px 0",
            fontSize: compact ? "var(--pma-text-xl, 17px)" : "var(--pma-text-title, 20px)",
            fontWeight: 700,
            color: "#0F172A",
            lineHeight: 1.3,
          }}
        >
          {article.title}
        </h3>

        {article.summary && (
          <p
            style={{
              margin: 0,
              fontSize: compact ? "var(--pma-text-base, 13px)" : "var(--pma-text-md, 14px)",
              color: "#475569",
              lineHeight: 1.55,
            }}
          >
            {article.summary}
          </p>
        )}
      </div>

      {article.targetView && onNavigateView && (
        <div>
          <button
            type="button"
            onClick={() => onNavigateView(article.targetView)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid #BFDBFE",
              background: "#EFF6FF",
              color: "#0047AB",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            <span>Open this view</span>
            <span aria-hidden="true">→</span>
          </button>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: compact ? "12px" : "16px" }}>
        {(article.sections || []).map((sec, idx) => (
          <div
            key={`${sec.heading || "sec"}-${idx}`}
            style={{
              background: "#F8FAFC",
              border: "1px solid #E2E8F0",
              borderRadius: "8px",
              padding: compact ? "12px 14px" : "14px 16px",
            }}
          >
            {sec.heading && (
              <h4
                style={{
                  margin: "0 0 6px 0",
                  fontSize: compact ? "var(--pma-text-base, 13.5px)" : "var(--pma-text-md, 14.5px)",
                  fontWeight: 700,
                  color: "#0F172A",
                }}
              >
                {sec.heading}
              </h4>
            )}
            {sec.body && (
              <p
                style={{
                  margin: 0,
                  fontSize: "var(--pma-text-base, 13px)",
                  color: "#334155",
                  lineHeight: 1.6,
                }}
              >
                {sec.body}
              </p>
            )}
            {Array.isArray(sec.bullets) && sec.bullets.length > 0 && (
              <ul
                style={{
                  margin: sec.body ? "8px 0 0 0" : 0,
                  paddingLeft: "18px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  fontSize: "var(--pma-text-base, 13px)",
                  color: "#334155",
                  lineHeight: 1.55,
                }}
              >
                {sec.bullets.map((b, bIdx) => (
                  <li key={bIdx}>{b}</li>
                ))}
              </ul>
            )}
            {sec.callout && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "#EFF6FF",
                  border: "1px solid #BFDBFE",
                  color: "#1E3A8A",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  lineHeight: 1.5,
                }}
              >
                {sec.callout}
              </div>
            )}
          </div>
        ))}
      </div>

      {Array.isArray(relatedSettings) && relatedSettings.length > 0 && (
        <div style={{ paddingTop: "10px", borderTop: "1px solid #E2E8F0" }}>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", marginBottom: "8px" }}>
            Related settings
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
            {relatedSettings.map((st) => (
              <button
                key={st.key}
                type="button"
                onClick={() => onJumpToSetting?.(st)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #CBD5E1",
                  background: "#FFFFFF",
                  color: "#0F172A",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: onJumpToSetting ? "pointer" : "default",
                  fontFamily: "inherit",
                }}
              >
                <span>{st.title}</span>
                {onJumpToSetting && (
                  <span style={{ color: "#0066CC" }} aria-hidden="true">
                    →
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {Array.isArray(relatedArticles) && relatedArticles.length > 0 && (
        <div style={{ paddingTop: "10px", borderTop: "1px solid #E2E8F0" }}>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", marginBottom: "8px" }}>
            Related guides
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            {relatedArticles.map((rel) => (
              <button
                key={rel.id}
                type="button"
                onClick={() => onSelectArticle?.(rel.id)}
                style={{
                  textAlign: "left",
                  padding: "8px 12px",
                  borderRadius: "7px",
                  border: "1px solid #E2E8F0",
                  background: "#FFFFFF",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  fontFamily: "inherit",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#0047AB" }}>{rel.title}</div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748B", marginTop: "2px" }}>{rel.summary}</div>
                </div>
                <span style={{ color: "#0047AB", fontSize: "var(--pma-text-base, 13px)", flexShrink: 0 }} aria-hidden="true">
                  →
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
