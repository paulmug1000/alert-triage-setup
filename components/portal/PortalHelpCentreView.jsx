import React, { useState, useEffect, useMemo } from "react";
import DeferredSearchInput from "../DeferredSearchInput";
import HelpArticleRenderer from "../help/HelpArticleRenderer";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import {
  getPortalVisibleCategories,
  getPortalVisibleArticles,
  searchPortalHelp,
} from "../../config/portalHelpContent";
import { syncPortalViewParams, readPortalSearchParams } from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";

export default function PortalHelpCentreView({
  capabilities = {},
  initialArticleId = "",
  initialCategory = "",
  initialNonce = 0,
  onSelectView,
  onOpenNotes,
}) {
  const pulseNotes = usePulseNotes();
  const handleOpenNotes = onOpenNotes || (pulseNotes?.clientName ? () => pulseNotes.openAllNotes() : null);
  const popstateTick = usePortalPopstateTick();
  const categories = useMemo(() => getPortalVisibleCategories(capabilities), [capabilities]);
  const articles = useMemo(() => getPortalVisibleArticles(capabilities), [capabilities]);

  const articleMap = useMemo(() => new Map(articles.map((a) => [a.id, a])), [articles]);
  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState(() => {
    if (initialCategory && categories.some((c) => c.id === initialCategory)) return initialCategory;
    const p = readPortalSearchParams();
    const cat = p.get("category") || "";
    return cat && categories.some((c) => c.id === cat) ? cat : "all";
  });
  const [activeArticleId, setActiveArticleId] = useState(() => {
    if (initialArticleId && articles.some((a) => a.id === initialArticleId)) return initialArticleId;
    const p = readPortalSearchParams();
    const art = p.get("article") || "";
    return art && articles.some((a) => a.id === art) ? art : "";
  });
  const [isNarrow, setIsNarrow] = useState(false);

  useEffect(() => {
    if (!initialNonce) return;
    setActiveCategory(
      initialCategory && categoryMap.has(initialCategory) ? initialCategory : "all"
    );
    setActiveArticleId(
      initialArticleId && articleMap.has(initialArticleId) ? initialArticleId : ""
    );
    setQuery("");
  }, [initialNonce, initialArticleId, initialCategory, articleMap, categoryMap]);

  useEffect(() => {
    if (!popstateTick) return;
    const p = readPortalSearchParams();
    const art = p.get("article") || "";
    const cat = p.get("category") || "";
    setActiveArticleId(art && articleMap.has(art) ? art : "");
    setActiveCategory(cat && categoryMap.has(cat) ? cat : "all");
  }, [popstateTick, articleMap, categoryMap]);

  useEffect(() => {
    const check = () => setIsNarrow(typeof window !== "undefined" && window.innerWidth <= 840);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  useEffect(() => {
    syncPortalViewParams("help", {
      article: activeArticleId || null,
      category: activeCategory && activeCategory !== "all" ? activeCategory : null,
    });
  }, [activeArticleId, activeCategory]);

  const isSearching = Boolean(String(query || "").trim());
  const searchResults = useMemo(() => {
    if (!isSearching) return { articles: [] };
    return searchPortalHelp(query, capabilities);
  }, [isSearching, query, capabilities]);

  const activeArticle = activeArticleId ? articleMap.get(activeArticleId) || null : null;

  const visibleArticles = useMemo(() => {
    if (activeCategory === "all") return articles;
    return articles.filter((a) => a.category === activeCategory);
  }, [articles, activeCategory]);

  const relatedArticles = useMemo(() => {
    if (!activeArticle?.relatedArticles) return [];
    return activeArticle.relatedArticles.map((id) => articleMap.get(id)).filter(Boolean);
  }, [activeArticle, articleMap]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      {/* Header */}
      <div
        style={{
          background: "#FFFFFF",
          borderRadius: "12px",
          border: "1px solid #E2E8F0",
          padding: "20px 24px",
          boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
          display: "flex",
          flexDirection: "column",
          gap: "14px",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
          <div>
            <h1 style={{ margin: "0 0 4px 0", fontSize: "22px", fontWeight: 700, color: "#0F172A" }}>
              Pulse help centre
            </h1>
            <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", color: "#64748B" }}>
              Clear guides to every Pulse view, what-if scenarios, budgets, and key financial metrics.
            </p>
          </div>
          {handleOpenNotes && (
            <button
              type="button"
              onClick={handleOpenNotes}
              style={{
                padding: "7px 13px",
                borderRadius: "7px",
                border: "1px solid #BFDBFE",
                background: "#EFF6FF",
                color: "#0047AB",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              Ask your Pulse manager via Notes
            </button>
          )}
        </div>

        <DeferredSearchInput
          value={query}
          onValueChange={(val) => setQuery(val)}
          placeholder="Search Pulse guides and financial definitions..."
          showClearButton
          debounceMs={120}
          style={{
            width: "100%",
            padding: "10px 14px",
            borderRadius: "8px",
            border: "1px solid #CBD5E1",
            fontSize: "14px",
            background: "#F8FAFC",
            color: "#0F172A",
            outline: "none",
          }}
        />
      </div>

      {/* Main Content */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: isNarrow ? "1fr" : "240px minmax(0, 1fr)",
          gap: "20px",
          alignItems: "start",
        }}
      >
        {/* Categories Sidebar */}
        <div
          style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            padding: "10px",
            boxShadow: "0 1px 3px rgba(15, 23, 42, 0.03)",
          }}
        >
          <button
            type="button"
            onClick={() => {
              setActiveArticleId("");
              setActiveCategory("all");
            }}
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "9px 11px",
              borderRadius: "7px",
              border: "none",
              background: activeCategory === "all" && !activeArticle ? "#EFF6FF" : "transparent",
              color: activeCategory === "all" && !activeArticle ? "#0047AB" : "#334155",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: activeCategory === "all" && !activeArticle ? 700 : 500,
              cursor: "pointer",
              textAlign: "left",
              fontFamily: "inherit",
              marginBottom: "2px",
            }}
          >
            <span>All topics</span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B" }}>{articles.length}</span>
          </button>

          {categories.map((cat) => {
            const count = articles.filter((a) => a.category === cat.id).length;
            const active = activeCategory === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => {
                  setActiveArticleId("");
                  setActiveCategory(cat.id);
                }}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "9px 11px",
                  borderRadius: "7px",
                  border: "none",
                  background: active ? "#EFF6FF" : "transparent",
                  color: active ? "#0047AB" : "#334155",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: active ? 700 : 500,
                  cursor: "pointer",
                  textAlign: "left",
                  fontFamily: "inherit",
                  marginBottom: "2px",
                  gap: "6px",
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {cat.label}
                </span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", flexShrink: 0 }}>{count}</span>
              </button>
            );
          })}
        </div>

        {/* Article / Browse Area */}
        <div
          style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            padding: "24px",
            minHeight: "420px",
            boxShadow: "0 1px 3px rgba(15, 23, 42, 0.03)",
          }}
        >
          {isSearching ? (
            <div>
              <h2 style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0F172A" }}>
                Search results ({searchResults.articles.length})
              </h2>
              {searchResults.articles.length === 0 ? (
                <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
                  No matching guides found. Try searching for cashflow, scenarios, jobs, or budget.
                </div>
              ) : (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))",
                    gap: "12px",
                  }}
                >
                  {searchResults.articles.map((art) => (
                    <button
                      key={art.id}
                      type="button"
                      onClick={() => {
                        setQuery("");
                        setActiveArticleId(art.id);
                      }}
                      style={{
                        textAlign: "left",
                        padding: "14px",
                        borderRadius: "9px",
                        border: "1px solid #E2E8F0",
                        background: "#F8FAFC",
                        cursor: "pointer",
                        fontFamily: "inherit",
                      }}
                    >
                      <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0047AB" }}>{art.title}</div>
                      <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", marginTop: "4px", lineHeight: 1.45 }}>
                        {art.summary}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : activeArticle ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
              <div>
                <button
                  type="button"
                  onClick={() => setActiveArticleId("")}
                  style={{
                    background: "none",
                    border: "none",
                    padding: 0,
                    color: "#0047AB",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  ← Back to {activeCategory === "all" ? "all topics" : (categoryMap.get(activeCategory)?.label || "topics")}
                </button>
              </div>
              <HelpArticleRenderer
                article={activeArticle}
                categoryLabel={categoryMap.get(activeArticle.category)?.label || ""}
                relatedArticles={relatedArticles}
                onSelectArticle={(id) => setActiveArticleId(id)}
                onNavigateView={onSelectView || null}
              />
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
              <div>
                <h2 style={{ margin: "0 0 4px 0", fontSize: "var(--pma-text-xl, 18px)", fontWeight: 700, color: "#0F172A" }}>
                  {activeCategory === "all" ? "All Pulse guides" : categoryMap.get(activeCategory)?.label}
                </h2>
                <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
                  {activeCategory === "all"
                    ? "Select any topic below to explore how Pulse works."
                    : categoryMap.get(activeCategory)?.description}
                </p>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))",
                  gap: "14px",
                }}
              >
                {visibleArticles.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => setActiveArticleId(art.id)}
                    style={{
                      textAlign: "left",
                      padding: "15px 16px",
                      borderRadius: "10px",
                      border: "1px solid #E2E8F0",
                      background: "#F8FAFC",
                      cursor: "pointer",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      gap: "10px",
                      fontFamily: "inherit",
                    }}
                  >
                    <div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#0047AB", marginBottom: "6px" }}>
                        {categoryMap.get(art.category)?.label || ""}
                      </div>
                      <div style={{ fontSize: "14.5px", fontWeight: 700, color: "#0F172A", lineHeight: 1.35 }}>
                        {art.title}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", marginTop: "5px", lineHeight: 1.5 }}>
                        {art.summary}
                      </div>
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0047AB" }}>
                      Read guide →
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
