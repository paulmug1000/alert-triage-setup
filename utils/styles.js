// Note: components/NavShell.jsx owns <style id="triage-global-styles"> and SSR <style> injection;
// keep PMA global CSS rules in components/NavShell.jsx in sync with this copy.
export const GLOBAL_STYLES = `
  html, body { margin: 0; padding: 0; scroll-behavior: auto; background: #f8fafc; color: #0f172a; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
  *, *::before, *::after, button, input, select, textarea { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
  button, input, select, textarea { font-family: inherit; }
  @keyframes triage-spin { to { transform: rotate(360deg); } }
  .triage-btn { transition: filter 0.15s, transform 0.1s, background 0.15s, box-shadow 0.15s, border-color 0.15s, color 0.15s !important; }
  @media (hover: hover) and (pointer: fine) {
    .triage-btn:hover:not(:disabled) { filter: brightness(0.95); box-shadow: 0 2px 6px rgba(15, 23, 42, 0.08); }
    .triage-btn-primary:hover:not(:disabled) { background: #003b8e !important; }
    .triage-client-card:hover { background: #f0f7ff !important; border-color: #0047AB !important; box-shadow: 0 2px 8px rgba(0, 71, 171, 0.12) !important; }
    .pulse-nav-item:hover { color: #0047AB !important; }
  }
  .triage-btn:active:not(:disabled) { transform: scale(0.98); filter: brightness(0.9); }
  .triage-btn:disabled { cursor: not-allowed !important; opacity: 0.55 !important; }
  .triage-client-card { transition: background 0.12s, border-color 0.12s, box-shadow 0.12s !important; }
  .triage-client-card:active { background: #e0effe !important; transform: scale(0.998); }
  .pulse-nav-item { transition: color 0.15s, border-color 0.15s, background 0.15s !important; }
  .pma-page-container {
    width: 100%;
    max-width: 1440px !important;
    margin: 0 auto !important;
    padding: 24px 32px 60px;
    box-sizing: border-box;
    font-family: var(--font-pulse-sans);
  }
  .alert-selection-card {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }
  .pma-triage-detail-card {
    width: 100%;
    max-width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }
  .pma-alert-exit-wrapper {
    grid-template-columns: minmax(0, 1fr);
    min-width: 0;
    max-width: 100%;
  }
  .pma-alert-card,
  .non-admin-alert-card {
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
    overflow-wrap: anywhere;
  }
  .pma-alert-card-title,
  .pma-alert-card-body,
  .pma-alert-card-line {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  @media (max-width: 768px) {
    .pma-page-container,
    .pma-salaries-page-container,
    .pma-expenses-page-container,
    .pma-commissions-page-container,
    .pma-nbtofind-page-container,
    .pma-cash-page-container,
    .pma-taxes-page-container,
    .pma-budget-page-container,
    .pma-compact1400-skeleton {
      padding: 12px 16px 88px !important;
      padding-bottom: calc(88px + env(safe-area-inset-bottom, 0px)) !important;
    }
  }
  @media (max-width: 640px) {
    .pma-client-alert-header {
      width: 100% !important;
      flex-wrap: nowrap !important;
      align-items: flex-start !important;
    }
    .pma-client-alert-name {
      flex: 1 1 auto !important;
      min-width: 0 !important;
      overflow-wrap: anywhere !important;
    }
    .pma-client-tier-badges {
      flex-wrap: nowrap !important;
      flex-shrink: 0 !important;
      gap: 4px !important;
      margin-top: 1px !important;
    }
    .pma-client-tier-label {
      display: none !important;
    }
    .pma-client-tier-pill {
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      padding: 1px 6px !important;
      min-width: 20px !important;
      font-size: var(--pma-text-2xs, 11px) !important;
      text-align: center !important;
      font-weight: 700 !important;
      line-height: 1.35 !important;
      white-space: nowrap !important;
    }
    .pma-client-filter-pills {
      gap: 4px !important;
    }
    .pma-client-filter-pill {
      font-size: 11px !important;
      padding: 4px 8px !important;
    }
    .pma-alerts-top-tabs {
      gap: 2px !important;
    }
    .pma-alerts-top-tab {
      padding: 8px 6px !important;
      gap: 4px !important;
      font-size: var(--pma-text-sm, 13px) !important;
      flex-shrink: 0 !important;
    }
    .pma-alerts-top-tab-count {
      padding: 1px 5px !important;
      font-size: var(--pma-text-2xs, 11px) !important;
    }
    .pma-alerts-top-tabs-help {
      padding: 0 0 0 2px !important;
    }
    .pma-proactive-fin-table th,
    .pma-proactive-fin-table td {
      padding: 5px 7px !important;
    }
    .pma-triage-detail-card {
      padding: 14px 12px !important;
    }
  }
  @media (max-width: 768px) and (orientation: portrait) {
    .pma-alerts-filter-bar {
      display: none !important;
    }
  }
  @media (orientation: landscape) and (max-height: 520px), (orientation: landscape) and (max-width: 1024px) {
    .pma-topbar,
    .pma-navbar,
    .pma-edit-subbar,
    .pma-views-subbar,
    .pma-managed-banner,
    .pma-page-container {
      padding-left: max(2.5rem, calc(env(safe-area-inset-left, 0px) + 1.25rem)) !important;
      padding-right: max(2.5rem, calc(env(safe-area-inset-right, 0px) + 1.25rem)) !important;
    }
    .pma-navbar > .pulse-nav-item:first-child,
    .pma-navbar > div:first-child > .pulse-nav-item {
      padding-left: 0 !important;
    }
    .pma-navbar > .nav-more-btn {
      padding-right: 0 !important;
    }
    .triage-client-card,
    .pma-alert-card,
    .non-admin-alert-card {
      padding: 11px 14px !important;
      font-size: 12px !important;
      -webkit-text-size-adjust: 100% !important;
      text-size-adjust: 100% !important;
    }
    .pma-alert-card-title {
      font-size: 13px !important;
      line-height: 1.35 !important;
    }
    .pma-alert-card-line,
    .pma-alert-card-body {
      font-size: 11.5px !important;
      line-height: 1.4 !important;
    }
    .pma-alert-detail-title {
      font-size: 14.5px !important;
      line-height: 1.35 !important;
    }
    .pma-alert-detail-banner {
      font-size: 13px !important;
      padding: 10px 12px !important;
    }
  }
`;

export const styles = {
  container: { width: "100%", maxWidth: "1440px", margin: "0 auto", padding: "24px 32px 60px", boxSizing: "border-box", fontFamily: "var(--font-pulse-sans)" },
  header: { marginBottom: "20px", textAlign: "left", background: "#ffffff", padding: "16px 20px", borderRadius: "10px", border: "1px solid #e2e8f0", boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)" },
  title: { fontSize: "var(--pma-text-title, 20px)", fontWeight: "700", color: "#0f172a", margin: "0 0 4px 0" },
  subtitle: { fontSize: "var(--pma-text-base, 13px)", color: "#64748b", margin: "0" },
  card: { background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "24px", marginBottom: "20px", boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)", minWidth: 0, maxWidth: "100%", boxSizing: "border-box" },
  button: { background: "#0047AB", color: "white", border: "none", padding: "10px 20px", borderRadius: "8px", fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", cursor: "pointer", transition: "background 0.2s" },
  buttonSecondary: { background: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", padding: "8px 14px", borderRadius: "6px", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", cursor: "pointer", boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)" },
  optionButton: { background: "transparent", border: "none", cursor: "pointer", padding: "0", textAlign: "left" },
  errorBanner: { background: "#fef2f2", color: "#b91c1c", padding: "12px 16px", borderRadius: "8px", marginBottom: "16px", fontSize: "var(--pma-text-base, 13px)", border: "1px solid #fecaca" },
  successBanner: { background: "#f0fdf4", color: "#15803d", padding: "12px 16px", borderRadius: "8px", marginBottom: "16px", fontSize: "var(--pma-text-base, 13px)", border: "1px solid #bbf7d0" },
  loadingText: { color: "#64748b", fontSize: "var(--pma-text-md, 14px)", margin: "16px 0 0 0" },
  noActionSection: { background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "20px", marginTop: "20px" },
  noActionItem: { background: "white", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "16px", marginBottom: "12px", display: "flex", justifyContent: "space-between", alignItems: "center" },
  noActionLabel: { flex: 1 },
  noActionTitle: { fontWeight: "600", color: "#0f172a", marginBottom: "4px" },
  noActionDesc: { fontSize: "var(--pma-text-base, 13px)", color: "#64748b" },
  checkmark: { width: "24px", height: "24px", borderRadius: "6px", border: "2px solid #0047AB", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", marginLeft: "12px", fontSize: "14px", fontWeight: "bold" },
  checkmarkChecked: { background: "#0047AB", color: "white" },
  statsBox: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", marginBottom: "20px" },
  stat: { background: "#f8fafc", padding: "16px", borderRadius: "8px", textAlign: "center", border: "1px solid #e2e8f0" },
  statNumber: { fontSize: "24px", fontWeight: "700", color: "#0047AB", margin: "0 0 4px 0" },
  statLabel: { fontSize: "var(--pma-text-base, 13px)", color: "#64748b", margin: "0" },
  buttonGroup: { display: "flex", gap: "12px", marginTop: "16px" },
  alertCard: { background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "24px", marginBottom: "20px" },
  alertHeader: { display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "20px", paddingBottom: "16px", borderBottom: "1px solid #e2e8f0" },
  alertTitle: { fontSize: "var(--pma-text-xl, 18px)", fontWeight: "600", color: "#0f172a", margin: "0" },
  alertCounter: { fontSize: "var(--pma-text-md, 14px)", color: "#64748b", fontWeight: "500" },
  alertMetadata: { fontSize: "var(--pma-text-base, 13px)", color: "#475569", marginBottom: "16px", padding: "12px", background: "white", borderRadius: "6px", borderLeft: "3px solid #0047AB" },
  alertSummary: { background: "#fffbeb", padding: "14px", borderRadius: "6px", borderLeft: "4px solid #f59e0b", marginBottom: "20px" },
  claudeAnalysis: { background: "white", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "16px", marginBottom: "20px", lineHeight: "1.6", color: "#334155", fontSize: "var(--pma-text-md, 14px)" },
  decisionButtons: { display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "12px", marginTop: "20px" },
  optionCard: { background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px" },
  optionTitle: { fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", color: "#0047AB", marginBottom: "8px" },
  optionDetail: { fontSize: "var(--pma-text-base, 13px)", color: "#334155", marginBottom: "6px", lineHeight: "1.4" },
  optionSummary: { fontSize: "var(--pma-text-base, 13px)", color: "#64748b", marginTop: "8px", fontStyle: "italic" },
  decisionButton: { padding: "12px 16px", borderRadius: "6px", border: "none", fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", cursor: "pointer", transition: "all 0.2s" },
  approveButton: { background: "#16a34a", color: "white" },
  rejectButton: { background: "#dc2626", color: "white" },
  investigateButton: { background: "#0047AB", color: "white" },
  cacheBadge: { display: "inline-flex", alignItems: "center", gap: "4px", background: "#f0fdf4", color: "#15803d", border: "1px solid #bbf7d0", borderRadius: "4px", padding: "3px 8px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", marginLeft: "8px" },
  modalOverlay: { position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(15, 23, 42, 0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box", zIndex: 1050 },
  modalCard: { background: "white", borderRadius: "10px", padding: "24px", width: "440px", maxWidth: "90vw", boxShadow: "0 10px 32px rgba(15, 23, 42, 0.18)", border: "1px solid #e2e8f0" },
  modalTitle: { fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0f172a", margin: "0 0 8px 0" },
  modalSubtitle: { fontSize: "var(--pma-text-base, 13px)", color: "#64748b", margin: "0 0 16px 0", lineHeight: "1.5" },
  modalTextarea: { width: "100%", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "10px", fontSize: "var(--pma-text-input, 13px)", fontFamily: "inherit", resize: "vertical", minHeight: "80px", boxSizing: "border-box" },
  modalButtons: { display: "flex", gap: "10px", marginTop: "16px", justifyContent: "flex-end" },
  ignoreButton: { background: "#ea580c", color: "white", border: "none", borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "var(--pma-text-base, 13px)", cursor: "pointer" },
  ignoredAlertCard: { background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: "8px", padding: "14px 16px", marginBottom: "10px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" },
  ignoredAlertMeta: { fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "4px" },
  unignoreButton: { background: "#0047AB", color: "white", border: "none", borderRadius: "6px", padding: "6px 14px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0 },
  linkButton: { background: "none", border: "none", color: "#0047AB", fontSize: "var(--pma-text-base, 13px)", cursor: "pointer", padding: "0", textDecoration: "underline" },
  flagToggleRow: { display: "flex", alignItems: "center", gap: "12px", padding: "12px 14px", borderRadius: "8px", border: "1px solid #e2e8f0", marginBottom: "8px", cursor: "pointer", background: "#f8fafc", userSelect: "none" },
  flagToggleRowActive: { background: "#f0fdf4", borderColor: "#bbf7d0" },
  flagToggleLabel: { flex: 1, fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", color: "#0f172a" },
  flagToggleSub: { fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", fontWeight: "400", marginTop: "2px" },
  flagCheckbox: { width: "18px", height: "18px", accentColor: "#16a34a", cursor: "pointer", flexShrink: 0 },
};

export function injectGlobalStyles() {
  if (typeof document !== "undefined") {
    const id = "triage-global-styles";
    if (!document.getElementById(id)) {
      const el = document.createElement("style");
      el.id = id;
      el.textContent = GLOBAL_STYLES;
      document.head.appendChild(el);
    }
  }
}
