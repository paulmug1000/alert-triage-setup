import React, { useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import DeferredSearchInput from "../DeferredSearchInput";
import HelpArticleRenderer from "./HelpArticleRenderer";
import { SYSTEM_VERSION } from "../../config/version";
import { useMobileVisualViewport } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";

export default function HelpDrawer({
  isOpen = false,
  onClose,
  scope = "pma", // "pma" | "portal"
  contextLabel = "",
  contextualArticles = [],
  categories = [],
  articles = [],
  settingsList = [],
  searchFn,
  initialArticleId = "",
  initialQuery = "",
  isAdmin = false,
  getAdminTechnicalNotes = null,
  onOpenFullCentre,
  onJumpToSetting,
  onNavigateView,
}) {
  const [mounted, setMounted] = useState(false);
  const [query, setQuery] = useState(initialQuery || "");
  const [selectedArticleId, setSelectedArticleId] = useState(initialArticleId || "");
  const [selectedSettingKey, setSelectedSettingKey] = useState("");
  const [selectedCategoryId, setSelectedCategoryId] = useState("");
  const [techExpanded, setTechExpanded] = useState(false);
  const mobileVp = useMobileVisualViewport(isOpen);
  const isMobilePortrait = Boolean(mobileVp && !mobileVp.isLandscape);
  const isMobileLandscape = Boolean(mobileVp && mobileVp.isLandscape);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedArticleId(initialArticleId || "");
    setSelectedSettingKey("");
    setSelectedCategoryId("");
    setQuery(initialQuery || "");
    setTechExpanded(false);
  }, [isOpen, initialArticleId, initialQuery]);

  useModalEscape(Boolean(mounted && isOpen), () => onClose?.());

  const articleMap = useMemo(() => new Map(articles.map((a) => [a.id, a])), [articles]);
  const categoryMap = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const settingMap = useMemo(() => new Map(settingsList.map((s) => [s.key, s])), [settingsList]);

  const activeArticle = selectedArticleId ? articleMap.get(selectedArticleId) || null : null;
  const activeSetting = selectedSettingKey ? settingMap.get(selectedSettingKey) || null : null;
  const activeCategory = selectedCategoryId ? categoryMap.get(selectedCategoryId) || null : null;

  const searchResults = useMemo(() => {
    const trimmed = String(query || "").trim();
    if (!trimmed || typeof searchFn !== "function") return { articles: [], settings: [] };
    return searchFn(trimmed);
  }, [query, searchFn]);

  const isSearching = Boolean(String(query || "").trim());

  const activeTechNotes = useMemo(() => {
    if (!isAdmin || !activeSetting || typeof getAdminTechnicalNotes !== "function") return [];
    const key = activeSetting.legacyNoteKey || activeSetting.key;
    return getAdminTechnicalNotes(key) || [];
  }, [isAdmin, activeSetting, getAdminTechnicalNotes]);

  const relatedArticlesForActive = useMemo(() => {
    if (!activeArticle?.relatedArticles) return [];
    return activeArticle.relatedArticles.map((id) => articleMap.get(id)).filter(Boolean);
  }, [activeArticle, articleMap]);

  const relatedSettingsForActive = useMemo(() => {
    if (!activeArticle?.relatedSettings) return [];
    return activeArticle.relatedSettings.map((k) => settingMap.get(k)).filter(Boolean);
  }, [activeArticle, settingMap]);

  if (!mounted || !isOpen) return null;

  const titleText = scope === "portal" ? "Pulse help" : "PMA help";

  const handleBack = () => {
    if (activeArticle || activeSetting) {
      setSelectedArticleId("");
      setSelectedSettingKey("");
      setTechExpanded(false);
    } else if (activeCategory) {
      setSelectedCategoryId("");
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      style={{
        position: "fixed",
        top: mobileVp ? `${mobileVp.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileVp ? "auto" : 0,
        height: mobileVp ? `${mobileVp.height}px` : undefined,
        zIndex: 10040,
        display: "flex",
        justifyContent: isMobilePortrait ? "center" : "flex-end",
        alignItems: isMobilePortrait ? "flex-end" : "stretch",
        paddingTop: isMobilePortrait
          ? "max(28px, calc(env(safe-area-inset-top, 0px) + 16px))"
          : 0,
        boxSizing: "border-box",
      }}
    >
      <div
        aria-hidden="true"
        onClick={() => onClose?.()}
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(15, 23, 42, 0.45)",
          backdropFilter: "blur(2px)",
          WebkitBackdropFilter: "blur(2px)",
        }}
      />

      <div
        style={{
          position: "relative",
          zIndex: 1,
          width: isMobilePortrait ? "100%" : "min(460px, 100%)",
          maxWidth: "100%",
          height: "100%",
          maxHeight: "100%",
          background: "#FFFFFF",
          borderRadius: isMobilePortrait ? "16px 16px 0 0" : 0,
          overflow: "hidden",
          boxSizing: "border-box",
          boxShadow: isMobilePortrait
            ? "0 -10px 30px rgba(15, 23, 42, 0.24)"
            : "-8px 0 30px rgba(15, 23, 42, 0.22)",
          display: "flex",
          flexDirection: "column",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: isMobilePortrait
              ? "12px 16px"
              : isMobileLandscape
                ? "calc(10px + env(safe-area-inset-top, 0px)) calc(14px + env(safe-area-inset-right, 0px)) 10px 16px"
                : "calc(14px + env(safe-area-inset-top, 0px)) 18px 14px 18px",
            background: "#0047AB",
            color: "#FFFFFF",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            flexShrink: 0,
          }}
        >
          <div style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0 }}>
              <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#FFFFFF", whiteSpace: "nowrap" }}>{titleText}</h2>
              {contextLabel && (
                <span
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 600,
                    background: "rgba(255, 255, 255, 0.18)",
                    border: "1px solid rgba(255, 255, 255, 0.3)",
                    color: "#FFFFFF",
                    padding: "2px 8px",
                    borderRadius: "999px",
                    whiteSpace: "nowrap",
                    maxWidth: "min(210px, 100%)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    boxSizing: "border-box",
                  }}
                >
                  {contextLabel}
                </span>
              )}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
            {onOpenFullCentre && !isMobilePortrait && (
              <button
                type="button"
                onClick={() => {
                  onClose?.();
                  onOpenFullCentre(selectedArticleId || "", selectedCategoryId || "");
                }}
                style={{
                  background: "rgba(255, 255, 255, 0.16)",
                  border: "1px solid rgba(255, 255, 255, 0.3)",
                  color: "#FFFFFF",
                  borderRadius: "6px",
                  padding: "4px 9px",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                  whiteSpace: "nowrap",
                }}
              >
                Full help centre
              </button>
            )}
            <button
              type="button"
              onClick={() => onClose?.()}
              aria-label="Close help drawer"
              title="Close"
              style={{
                width: isMobilePortrait ? "34px" : "28px",
                height: isMobilePortrait ? "34px" : "28px",
                padding: 0,
                flexShrink: 0,
                borderRadius: isMobilePortrait ? "8px" : "6px",
                border: "1px solid rgba(255, 255, 255, 0.4)",
                background: "rgba(255, 255, 255, 0.18)",
                color: "#FFFFFF",
                lineHeight: 1,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <svg
                width={isMobilePortrait ? "16" : "14"}
                height={isMobilePortrait ? "16" : "14"}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>

        {/* Search */}
        <div
          style={{
            padding: isMobilePortrait
              ? "10px 16px"
              : isMobileLandscape
                ? "10px calc(18px + env(safe-area-inset-right, 0px)) 10px 16px"
                : "12px 18px",
            borderBottom: "1px solid #E2E8F0",
            background: "#F8FAFC",
            flexShrink: 0,
          }}
        >
          <DeferredSearchInput
            value={query}
            onValueChange={(val) => setQuery(val)}
            placeholder={scope === "portal" ? "Search Pulse guides & glossary..." : "Search guides & settings..."}
            showClearButton
            debounceMs={100}
            style={{
              width: "100%",
              padding: "8px 12px",
              borderRadius: "7px",
              border: "1px solid #CBD5E1",
              fontSize: "var(--pma-text-input, 13px)",
              background: "#FFFFFF",
              color: "#0F172A",
              outline: "none",
            }}
          />
        </div>

        {/* Body */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            WebkitOverflowScrolling: "touch",
            overscrollBehavior: "contain",
            padding: isMobilePortrait
              ? "14px 16px"
              : isMobileLandscape
                ? "14px calc(18px + env(safe-area-inset-right, 0px)) 14px 16px"
                : "16px 18px",
            display: "flex",
            flexDirection: "column",
            gap: "16px",
          }}
        >
          {(activeArticle || activeSetting || activeCategory) && !isSearching && (
            <div>
              <button
                type="button"
                onClick={handleBack}
                style={{
                  background: "none",
                  border: "none",
                  padding: 0,
                  color: "#0047AB",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  fontFamily: "inherit",
                }}
              >
                <span aria-hidden="true">←</span>
                <span>Back</span>
              </button>
            </div>
          )}

          {isSearching ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
              <div>
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", marginBottom: "8px" }}>
                  Guides ({searchResults.articles.length})
                </div>
                {searchResults.articles.length === 0 ? (
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748B" }}>No matching guides found.</div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    {searchResults.articles.map((art) => (
                      <button
                        key={art.id}
                        type="button"
                        onClick={() => {
                          setQuery("");
                          setSelectedSettingKey("");
                          setSelectedArticleId(art.id);
                        }}
                        style={{
                          textAlign: "left",
                          padding: "10px 12px",
                          borderRadius: "8px",
                          border: "1px solid #E2E8F0",
                          background: "#FFFFFF",
                          cursor: "pointer",
                          fontFamily: "inherit",
                        }}
                      >
                        <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0047AB" }}>{art.title}</div>
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", marginTop: "3px", lineHeight: 1.45 }}>
                          {art.summary}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {scope === "pma" && (
                <div>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", marginBottom: "8px" }}>
                    Settings ({searchResults.settings.length})
                  </div>
                  {searchResults.settings.length === 0 ? (
                    <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748B" }}>No matching settings found.</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      {searchResults.settings.map((st) => (
                        <button
                          key={st.key}
                          type="button"
                          onClick={() => {
                            setQuery("");
                            setSelectedArticleId("");
                            setSelectedSettingKey(st.key);
                            setTechExpanded(false);
                          }}
                          style={{
                            textAlign: "left",
                            padding: "10px 12px",
                            borderRadius: "8px",
                            border: "1px solid #E2E8F0",
                            background: "#F8FAFC",
                            cursor: "pointer",
                            fontFamily: "inherit",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                            <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0F172A" }}>{st.title}</span>
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", whiteSpace: "nowrap" }}>{st.sectionLabel}</span>
                          </div>
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", marginTop: "3px", lineHeight: 1.45 }}>
                            {st.summary}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : activeArticle ? (
            <HelpArticleRenderer
              article={activeArticle}
              categoryLabel={categoryMap.get(activeArticle.category)?.label || ""}
              relatedArticles={relatedArticlesForActive}
              relatedSettings={relatedSettingsForActive}
              onSelectArticle={(id) => setSelectedArticleId(id)}
              onJumpToSetting={
                onJumpToSetting
                  ? (st) => {
                      onClose?.();
                      onJumpToSetting(st.settingId, st.section, st.settingsMode || "client");
                    }
                  : null
              }
              onNavigateView={
                onNavigateView
                  ? (viewKey) => {
                      onClose?.();
                      onNavigateView(viewKey);
                    }
                  : null
              }
              compact
            />
          ) : activeSetting ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", flexWrap: "wrap" }}>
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
                    {activeSetting.sectionLabel}
                  </span>
                  {activeSetting.adminOnly && (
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
                <h3 style={{ margin: "0 0 6px 0", fontSize: "var(--pma-text-xl, 18px)", fontWeight: 700, color: "#0F172A" }}>
                  {activeSetting.title}
                </h3>
                <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#334155", lineHeight: 1.55 }}>
                  {activeSetting.summary}
                </p>
                {activeSetting.details && (
                  <p style={{ margin: "8px 0 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: 1.55 }}>
                    {activeSetting.details}
                  </p>
                )}
              </div>

              {Array.isArray(activeSetting.options) && activeSetting.options.length > 0 && (
                <div style={{ background: "#F8FAFC", border: "1px solid #E2E8F0", borderRadius: "8px", padding: "12px" }}>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0F172A", marginBottom: "8px" }}>
                    Options
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    {activeSetting.options.map((opt) => (
                      <div key={opt.label} style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", lineHeight: 1.45 }}>
                        <strong style={{ color: "#0F172A" }}>{opt.label}:</strong> {opt.description}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                {onJumpToSetting && activeSetting.settingId && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose?.();
                      onJumpToSetting(
                        activeSetting.settingId,
                        activeSetting.section,
                        activeSetting.settingsMode || "client"
                      );
                    }}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#0047AB",
                      color: "#FFFFFF",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    Jump to setting →
                  </button>
                )}
                {activeSetting.articleId && articleMap.has(activeSetting.articleId) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedSettingKey("");
                      setSelectedArticleId(activeSetting.articleId);
                    }}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "1px solid #CBD5E1",
                      background: "#FFFFFF",
                      color: "#0047AB",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    Read full guide
                  </button>
                )}
              </div>

              {isAdmin && activeTechNotes.length > 0 && (
                <div style={{ borderTop: "1px solid #E2E8F0", paddingTop: "10px" }}>
                  <button
                    type="button"
                    onClick={() => setTechExpanded((v) => !v)}
                    style={{
                      background: "#F1F5F9",
                      border: "1px solid #CBD5E1",
                      borderRadius: "6px",
                      padding: "6px 10px",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 700,
                      color: "#334155",
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    {techExpanded ? "Hide technical reference (admin)" : "Technical reference (admin)"}
                  </button>
                  {techExpanded && (
                    <div
                      style={{
                        marginTop: "8px",
                        background: "#0F172A",
                        color: "#F8FAFC",
                        borderRadius: "8px",
                        padding: "10px 12px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        lineHeight: 1.5,
                      }}
                    >
                      {activeTechNotes.map((item, idx) => (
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
              )}
            </div>
          ) : activeCategory ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div>
                <h3 style={{ margin: "0 0 4px 0", fontSize: "var(--pma-text-xl, 17px)", fontWeight: 700, color: "#0F172A" }}>
                  {activeCategory.label}
                </h3>
                <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748B" }}>{activeCategory.description}</p>
              </div>
              {articles
                .filter((a) => a.category === activeCategory.id)
                .map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => setSelectedArticleId(art.id)}
                    style={{
                      textAlign: "left",
                      padding: "11px 13px",
                      borderRadius: "8px",
                      border: "1px solid #E2E8F0",
                      background: "#FFFFFF",
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0047AB" }}>{art.title}</div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", marginTop: "3px", lineHeight: 1.45 }}>
                      {art.summary}
                    </div>
                  </button>
                ))}
            </div>
          ) : (
            <>
              {/* Contextual Guides for Current Screen */}
              <div>
                <div
                  style={{
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 700,
                    color: "#0047AB",
                    textTransform: "uppercase",
                    letterSpacing: "0.04em",
                    marginBottom: "8px",
                  }}
                >
                  Help for this screen
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {contextualArticles.map((art) => (
                    <button
                      key={art.id}
                      type="button"
                      onClick={() => setSelectedArticleId(art.id)}
                      style={{
                        textAlign: "left",
                        padding: "12px 14px",
                        borderRadius: "9px",
                        border: "1px solid #BFDBFE",
                        background: "#EFF6FF",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                        fontFamily: "inherit",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0F172A" }}>{art.title}</div>
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", marginTop: "3px", lineHeight: 1.45 }}>
                          {art.summary}
                        </div>
                      </div>
                      <span style={{ color: "#0047AB", fontWeight: 700, flexShrink: 0 }} aria-hidden="true">
                        →
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Browse All Topics */}
              <div style={{ paddingTop: "6px", borderTop: "1px solid #E2E8F0" }}>
                <div
                  style={{
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 700,
                    color: "#64748B",
                    textTransform: "uppercase",
                    letterSpacing: "0.04em",
                    marginBottom: "8px",
                  }}
                >
                  Browse topics
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  {categories.map((cat) => {
                    const count = articles.filter((a) => a.category === cat.id).length;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setSelectedCategoryId(cat.id)}
                        style={{
                          textAlign: "left",
                          padding: "10px 12px",
                          borderRadius: "8px",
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
                          <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#0F172A" }}>{cat.label}</div>
                          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748B", marginTop: "2px" }}>
                            {cat.description}
                          </div>
                        </div>
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                            color: "#475569",
                            background: "#F1F5F9",
                            padding: "2px 7px",
                            borderRadius: "999px",
                            flexShrink: 0,
                          }}
                        >
                          {count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: isMobilePortrait
              ? (mobileVp?.isKeyboardOpen ? "10px 16px" : "10px 16px calc(10px + env(safe-area-inset-bottom, 0px))")
              : isMobileLandscape
                ? (mobileVp?.isKeyboardOpen ? "9px calc(14px + env(safe-area-inset-right, 0px)) 9px 16px" : "9px calc(14px + env(safe-area-inset-right, 0px)) calc(9px + env(safe-area-inset-bottom, 0px)) 16px")
                : "11px 18px calc(11px + env(safe-area-inset-bottom, 0px))",
            borderTop: "1px solid #E2E8F0",
            background: "#F8FAFC",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            fontSize: "var(--pma-text-sm, 12px)",
            color: "#64748B",
            flexShrink: 0,
          }}
        >
          {isMobilePortrait ? (
            <>
              {onOpenFullCentre ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose?.();
                    onOpenFullCentre(selectedArticleId || "", selectedCategoryId || "");
                  }}
                  style={{
                    background: "none",
                    border: "none",
                    padding: 0,
                    color: "#0047AB",
                    fontWeight: 600,
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  Open full help centre →
                </button>
              ) : (
                <span>Pulse v{SYSTEM_VERSION}</span>
              )}
              <button
                type="button"
                onClick={() => onClose?.()}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "1px solid #CBD5E1",
                  background: "#FFFFFF",
                  color: "#0F172A",
                  fontWeight: 600,
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                Close
              </button>
            </>
          ) : (
            <>
              <span>Pulse v{SYSTEM_VERSION}</span>
              {onOpenFullCentre && (
                <button
                  type="button"
                  onClick={() => {
                    onClose?.();
                    onOpenFullCentre(selectedArticleId || "", selectedCategoryId || "");
                  }}
                  style={{
                    background: "none",
                    border: "none",
                    padding: 0,
                    color: "#0047AB",
                    fontWeight: 600,
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  Open full help centre →
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
