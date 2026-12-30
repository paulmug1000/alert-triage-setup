import React, { useState, useEffect, useMemo } from "react";
import DeferredSearchInput from "../DeferredSearchInput";
import HelpArticleRenderer from "./HelpArticleRenderer";
import {
  getPmaVisibleCategories,
  getPmaVisibleArticles,
  getPmaVisibleSettings,
  searchPmaHelp,
} from "../../config/pmaHelpContent";
import { usePmaHelp } from "../../contexts/PmaHelpContext";

export default function PmaHelpCentreView({
  isAdmin = false,
  initialArticleId = "",
  initialCategory = "",
  onArticleChange,
  onJumpToSetting,
}) {
  const pmaHelp = usePmaHelp();
  const effectiveIsAdmin = Boolean(isAdmin || pmaHelp.isAdmin);

  const categories = useMemo(
    () => getPmaVisibleCategories({ isAdmin: effectiveIsAdmin }),
    [effectiveIsAdmin]
  );
  const articles = useMemo(
    () => getPmaVisibleArticles({ isAdmin: effectiveIsAdmin }),
    [effectiveIsAdmin]
  );
  const settingsList = useMemo(
    () => getPmaVisibleSettings({ isAdmin: effectiveIsAdmin }),
    [effectiveIsAdmin]
  );

  const articleMap = useMemo(() => new Map(articles.map((a) => [a.id, a])), [articles]);
  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const settingMap = useMemo(() => new Map(settingsList.map((s) => [s.key, s])), [settingsList]);

  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState("all"); // "all" | "guides" | "settings"
  const [activeCategory, setActiveCategory] = useState(() => {
    if (initialCategory === "settings-catalog") return "settings-catalog";
    if (initialCategory && categories.some((c) => c.id === initialCategory)) return initialCategory;
    return "all";
  });
  const [activeArticleId, setActiveArticleId] = useState(() =>
    initialArticleId && articleMap.has(initialArticleId) ? initialArticleId : ""
  );
  const [expandedTechKeys, setExpandedTechKeys] = useState(() => new Set());
  const [isNarrow, setIsNarrow] = useState(false);

  useEffect(() => {
    const check = () => setIsNarrow(typeof window !== "undefined" && window.innerWidth <= 860);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  useEffect(() => {
    if (initialArticleId && articleMap.has(initialArticleId)) {
      setActiveArticleId(initialArticleId);
    } else if (!initialArticleId) {
      setActiveArticleId("");
    }
  }, [initialArticleId, articleMap]);

  useEffect(() => {
    if (initialCategory === "settings-catalog") {
      setActiveCategory("settings-catalog");
    } else if (initialCategory && categoryMap.has(initialCategory)) {
      setActiveCategory(initialCategory);
    } else if (!initialCategory) {
      setActiveCategory("all");
    }
  }, [initialCategory, categoryMap]);

  const selectArticle = (articleId) => {
    setActiveArticleId(articleId || "");
    onArticleChange?.(articleId || "", activeCategory === "all" ? "" : activeCategory);
  };

  const selectCategory = (catId) => {
    setActiveArticleId("");
    setActiveCategory(catId);
    if (catId === "settings-catalog") setFilterMode("settings");
    else if (filterMode === "settings") setFilterMode("all");
    onArticleChange?.("", catId === "all" ? "" : catId);
  };

  const toggleTechNote = (key) => {
    setExpandedTechKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const isSearching = Boolean(String(query || "").trim());
  const searchResults = useMemo(() => {
    if (!isSearching) return { articles: [], settings: [] };
    return searchPmaHelp(query, { isAdmin: effectiveIsAdmin });
  }, [isSearching, query, effectiveIsAdmin]);

  const activeArticle = activeArticleId ? articleMap.get(activeArticleId) || null : null;

  const groupedSettings = useMemo(() => {
    const order = ["main", "customisation", "accounting", "crm", "jobs", "automation", "pulse", "global", "system"];
    const groups = new Map();
    for (const sec of order) groups.set(sec, []);
    for (const st of settingsList) {
      const list = groups.get(st.section) || [];
      list.push(st);
      groups.set(st.section, list);
    }
    return order
      .map((sec) => {
        const items = groups.get(sec) || [];
        return items.length > 0
          ? { section: sec, label: items[0].sectionLabel || sec, items }
          : null;
      })
      .filter(Boolean);
  }, [settingsList]);

  const visibleArticlesForBrowse = useMemo(() => {
    if (activeCategory === "all" || activeCategory === "settings-catalog") return articles;
    return articles.filter((a) => a.category === activeCategory);
  }, [articles, activeCategory]);

  const relatedArticles = useMemo(() => {
    if (!activeArticle?.relatedArticles) return [];
    return activeArticle.relatedArticles.map((id) => articleMap.get(id)).filter(Boolean);
  }, [activeArticle, articleMap]);

  const relatedSettings = useMemo(() => {
    if (!activeArticle?.relatedSettings) return [];
    return activeArticle.relatedSettings.map((k) => settingMap.get(k)).filter(Boolean);
  }, [activeArticle, settingMap]);

  return (
    <div className="pma-page-container">
      {/* Header Card */}
      <div
        style={{
          background: "#FFFFFF",
          borderRadius: "12px",
          border: "1px solid #E2E8F0",
          padding: "20px 24px",
          marginBottom: "20px",
          boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
          display: "flex",
          flexDirection: "column",
          gap: "14px",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
          <div>
            <h1 style={{ margin: "0 0 4px 0", fontSize: "22px", fontWeight: 700, color: "#0F172A" }}>
              PMA help centre
            </h1>
            <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", color: "#64748B" }}>
              Guides, workflow playbooks, calculations glossary, and a searchable reference for every PMA setting.
            </p>
          </div>

          <div
            style={{
              display: "inline-flex",
              background: "#F1F5F9",
              padding: "3px",
              borderRadius: "8px",
              border: "1px solid #CBD5E1",
            }}
          >
            {[
              { id: "all", label: "All" },
              { id: "guides", label: "Guides" },
              { id: "settings", label: "Settings reference" },
            ].map((pill) => {
              const active = filterMode === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => {
                    setFilterMode(pill.id);
                    if (pill.id === "settings") {
                      setActiveArticleId("");
                      setActiveCategory("settings-catalog");
                    } else if (activeCategory === "settings-catalog") {
                      setActiveCategory("all");
                    }
                  }}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "6px",
                    border: "none",
                    background: active ? "#FFFFFF" : "transparent",
                    color: active ? "#0047AB" : "#64748B",
                    fontWeight: active ? 700 : 500,
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    cursor: "pointer",
                    fontFamily: "inherit",
                    boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                  }}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </div>

        <DeferredSearchInput
          value={query}
          onValueChange={(val) => setQuery(val)}
          placeholder="Search PMA guides, workflows, concepts, or settings..."
          showClearButton
          debounceMs={120}
          style={{
            width: "100%",
            padding: "10px 14px",
            borderRadius: "8px",
            border: "1px solid #CBD5E1",
            fontSize: "var(--pma-text-input, 13px)",
            background: "#F8FAFC",
            color: "#0F172A",
            outline: "none",
          }}
        />
      </div>

      {/* Main Two-Column Body */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: isNarrow ? "1fr" : "260px minmax(0, 1fr)",
          gap: "20px",
          alignItems: "start",
        }}
      >
        {/* Left Sidebar */}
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
            onClick={() => selectCategory("all")}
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
                onClick={() => selectCategory(cat.id)}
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

          <div style={{ borderTop: "1px solid #E2E8F0", margin: "8px 0" }} />

          <button
            type="button"
            onClick={() => selectCategory("settings-catalog")}
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "9px 11px",
              borderRadius: "7px",
              border: "none",
              background: activeCategory === "settings-catalog" ? "#EFF6FF" : "transparent",
              color: activeCategory === "settings-catalog" ? "#0047AB" : "#334155",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: activeCategory === "settings-catalog" ? 700 : 600,
              cursor: "pointer",
              textAlign: "left",
              fontFamily: "inherit",
            }}
          >
            <span>Settings directory</span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B" }}>{settingsList.length}</span>
          </button>
        </div>

        {/* Right Content Card */}
        <div
          style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            padding: "24px",
            minHeight: "480px",
            boxShadow: "0 1px 3px rgba(15, 23, 42, 0.03)",
          }}
        >
          {isSearching ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
              {filterMode !== "settings" && (
                <div>
                  <h2 style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0F172A" }}>
                    Matching guides ({searchResults.articles.length})
                  </h2>
                  {searchResults.articles.length === 0 ? (
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>No matching guides found.</div>
                  ) : (
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", gap: "12px" }}>
                      {searchResults.articles.map((art) => (
                        <button
                          key={art.id}
                          type="button"
                          onClick={() => {
                            setQuery("");
                            selectArticle(art.id);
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
              )}

              {filterMode !== "guides" && (
                <div>
                  <h2 style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0F172A" }}>
                    Matching settings ({searchResults.settings.length})
                  </h2>
                  {searchResults.settings.length === 0 ? (
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>No matching settings found.</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                      {searchResults.settings.map((st) => (
                        <div
                          key={st.key}
                          style={{
                            padding: "14px",
                            borderRadius: "9px",
                            border: "1px solid #E2E8F0",
                            background: "#F8FAFC",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "flex-start",
                            gap: "12px",
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ flex: 1, minWidth: "220px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0F172A" }}>{st.title}</span>
                              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", background: "#FFFFFF", border: "1px solid #E2E8F0", borderRadius: "999px", padding: "1px 8px" }}>
                                {st.sectionLabel}
                              </span>
                            </div>
                            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", marginTop: "4px", lineHeight: 1.5 }}>
                              {st.summary}
                            </div>
                          </div>
                          {onJumpToSetting && st.settingId && (
                            <button
                              type="button"
                              onClick={() => onJumpToSetting(st.settingId, st.section, st.settingsMode || "client")}
                              style={{
                                padding: "6px 12px",
                                borderRadius: "6px",
                                border: "1px solid #BFDBFE",
                                background: "#EFF6FF",
                                color: "#0047AB",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                cursor: "pointer",
                                fontFamily: "inherit",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Jump to setting →
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : activeArticle ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
              <div>
                <button
                  type="button"
                  onClick={() => selectArticle("")}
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
                relatedSettings={relatedSettings}
                onSelectArticle={(id) => selectArticle(id)}
                onJumpToSetting={
                  onJumpToSetting
                    ? (st) => onJumpToSetting(st.settingId, st.section, st.settingsMode || "client")
                    : null
                }
              />
            </div>
          ) : activeCategory === "settings-catalog" || filterMode === "settings" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
              <div>
                <h2 style={{ margin: "0 0 4px 0", fontSize: "var(--pma-text-xl, 18px)", fontWeight: 700, color: "#0F172A" }}>
                  Settings reference directory
                </h2>
                <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
                  Every setting available for your role, grouped by Settings section. Click Jump to setting to go directly to any field.
                </p>
              </div>

              {groupedSettings.map((grp) => (
                <div key={grp.section}>
                  <h3
                    style={{
                      margin: "0 0 10px 0",
                      fontSize: "var(--pma-text-lg, 15px)",
                      fontWeight: 700,
                      color: "#0F172A",
                      paddingBottom: "6px",
                      borderBottom: "1px solid #E2E8F0",
                    }}
                  >
                    {grp.label}
                  </h3>
                  <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                    {grp.items.map((st) => {
                      const techNotes = effectiveIsAdmin
                        ? pmaHelp.getAdminTechnicalNotes(st.legacyNoteKey || st.key)
                        : [];
                      const isTechOpen = expandedTechKeys.has(st.key);
                      return (
                        <div
                          key={st.key}
                          style={{
                            padding: "13px 15px",
                            borderRadius: "8px",
                            border: "1px solid #E2E8F0",
                            background: "#F8FAFC",
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
                            <div style={{ flex: 1, minWidth: "220px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <span style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0F172A" }}>
                                  {st.title}
                                </span>
                                {st.group && (
                                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B" }}>· {st.group}</span>
                                )}
                                {st.adminOnly && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, color: "#6D28D9", background: "#F5F3FF", border: "1px solid #DDD6FE", padding: "1px 6px", borderRadius: "4px" }}>
                                    Admin only
                                  </span>
                                )}
                              </div>
                              <p style={{ margin: "4px 0 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", lineHeight: 1.5 }}>
                                {st.summary}
                              </p>
                              {st.details && (
                                <p style={{ margin: "4px 0 0 0", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", lineHeight: 1.5 }}>
                                  {st.details}
                                </p>
                              )}
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                              {effectiveIsAdmin && techNotes.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => toggleTechNote(st.key)}
                                  style={{
                                    padding: "5px 9px",
                                    borderRadius: "6px",
                                    border: "1px solid #CBD5E1",
                                    background: "#FFFFFF",
                                    color: "#334155",
                                    fontSize: "var(--pma-text-xs, 11.5px)",
                                    fontWeight: 600,
                                    cursor: "pointer",
                                    fontFamily: "inherit",
                                  }}
                                >
                                  {isTechOpen ? "Hide technical" : "Technical ref"}
                                </button>
                              )}
                              {onJumpToSetting && st.settingId && (
                                <button
                                  type="button"
                                  onClick={() => onJumpToSetting(st.settingId, st.section, st.settingsMode || "client")}
                                  style={{
                                    padding: "5px 10px",
                                    borderRadius: "6px",
                                    border: "1px solid #BFDBFE",
                                    background: "#EFF6FF",
                                    color: "#0047AB",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    fontWeight: 600,
                                    cursor: "pointer",
                                    fontFamily: "inherit",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  Jump to setting →
                                </button>
                              )}
                            </div>
                          </div>

                          {effectiveIsAdmin && isTechOpen && techNotes.length > 0 && (
                            <div
                              style={{
                                marginTop: "10px",
                                background: "#0F172A",
                                color: "#F8FAFC",
                                borderRadius: "7px",
                                padding: "10px 12px",
                                fontSize: "var(--pma-text-sm, 12px)",
                                lineHeight: 1.5,
                              }}
                            >
                              {techNotes.map((item, idx) => (
                                <div
                                  key={`${item.source}-${idx}`}
                                  style={idx > 0 ? { borderTop: "1px solid #1E293B", paddingTop: "8px", marginTop: "8px" } : undefined}
                                >
                                  <span
                                    style={{
                                      display: "inline-block",
                                      fontFamily: "monospace",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      color: "#93C5FD",
                                      background: "#1E293B",
                                      border: "1px solid #334155",
                                      borderRadius: "4px",
                                      padding: "1px 6px",
                                      marginBottom: "4px",
                                    }}
                                  >
                                    {item.source}
                                  </span>
                                  <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", color: "#F1F5F9" }}>
                                    {item.text}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
              <div>
                <h2 style={{ margin: "0 0 4px 0", fontSize: "var(--pma-text-xl, 18px)", fontWeight: 700, color: "#0F172A" }}>
                  {activeCategory === "all" ? "All PMA guides" : categoryMap.get(activeCategory)?.label}
                </h2>
                <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
                  {activeCategory === "all"
                    ? "Select any guide below to read step-by-step instructions and concept explanations."
                    : categoryMap.get(activeCategory)?.description}
                </p>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))",
                  gap: "14px",
                }}
              >
                {visibleArticlesForBrowse.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => selectArticle(art.id)}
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
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" }}>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#0047AB" }}>
                          {categoryMap.get(art.category)?.label || ""}
                        </span>
                        {art.adminOnly && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, color: "#6D28D9", background: "#F5F3FF", border: "1px solid #DDD6FE", padding: "1px 6px", borderRadius: "4px" }}>
                            Admin only
                          </span>
                        )}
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
