import React, { useState, useEffect, useLayoutEffect, useRef } from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
import Link from "next/link";
import { useRouter } from "next/router";
import { SYSTEM_VERSION, getSystemCopyright } from "../../config/version";
import { PmaTransitionSkeleton } from "../Skeleton";
import dynamic from "next/dynamic";
import { useModalScrollLock } from "../../hooks/useModalScrollLock";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
const GoogleSheetLinkModal = dynamic(() => import("../integrations/GoogleSheetLinkModal"), { ssr: false });
const ExcelLinkModal = dynamic(() => import("../integrations/ExcelLinkModal"), { ssr: false });
const CrmSourcePickerModal = dynamic(() => import("../integrations/CrmSourcePickerModal"), { ssr: false });
const AccountSecurityModal = dynamic(() => import("../AccountSecurityModal"), { ssr: false });
const Tier2RefinementDrawer = dynamic(() => import("../onboarding/Tier2RefinementDrawer"), { ssr: false });

const CRM_PICKER_TOOL_SET = new Set([
  "monday", "clickup", "asana", "airtable", "notion",
  "attio", "hubspot", "pipedrive", "close", "capsule", "zoho",
]);
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { usePortalHelp } from "../../contexts/PortalHelpContext";
import { PORTAL_NAV_SECTION_VIEWS, getPortalNavSectionForView } from "../../utils/portalUrlState";
import { toast } from "../../utils/toastManager";
import MobileProfileControls from "../mobile/MobileProfileControls";
import { isNativeCapacitorApp, triggerLightHaptic, notifyNativeStatusBarMode, navigateToIntegrationConnect } from "../../utils/capacitorBridge";
import {
  dropdownMenuStyle,
  dropdownItemStyle,
  mobileNavItemStyle,
  mobileSectionButtonStyle,
  mobileSubListStyle,
  renderMobileChevron,
  mobileSubItemStyle,
  nativeTabBtnStyle,
} from "./portalShellStyles";

export default function PortalShell({
  clientName,
  clients = [],
  clientsLoaded = true,
  onSelectClient,
  activeView,
  onSelectView,
  user,
  canViewAsClientUser = false,
  isViewingAsClientUser = false,
  onSetViewAsClientUser = null,
  onLogout,
  hasBudget = true,
  hasCash = true,
  navReady = true,
  hasTaxes = false,
  hasLeadSourceAnalysis = false,
  hasCommissions = false,
  hasNBToFindMenu = false,
  isPassThroughMode = false,
  setupStatus = null,
  onPreviewSetup = null,
  onRefreshSetupStatus = null,
  onAfterSetupRefined = null,
  oauthEvent = null,
  clientId = "",
  children
}) {
  const router = useRouter();
  useModalScrollLock();
  const { openAllNotes, unreadReplyCount, openNotifyCount } = usePulseNotes();
  const portalHelp = usePortalHelp();
  const hadInitialClientNameRef = useRef(Boolean(clientName));
  const hadInitialNavReadyRef = useRef(Boolean(navReady));
  const menuOpenFlagsRef = useRef(null);
  const showClientSelectorBox =
    clients.length > 1 ||
    (!clientsLoaded &&
      Boolean(
        canViewAsClientUser ||
        (user &&
        (user.isAdmin ||
          user.role === "Admin" ||
          (Array.isArray(user.assignedClients) && user.assignedClients.length > 1)))
      ));
  const [openDropdown, setOpenDropdown] = useState(null); // 'perf' | 'cash' | 'keyData' | 'analysis' | 'user' | 'client' | null
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [expandedMobileSection, setExpandedMobileSection] = useState(null); // 'perf' | 'cash' | 'keyData' | 'analysis' | null
  const [navigatingToPma, setNavigatingToPma] = useState(false);
  const [googleSheetModalOpen, setGoogleSheetModalOpen] = useState(false);
  const [googleSheetAutoOpenPicker, setGoogleSheetAutoOpenPicker] = useState(false);
  const [googleSheetConnectedAccount, setGoogleSheetConnectedAccount] = useState("");
  const [excelModalOpen, setExcelModalOpen] = useState(false);
  const [crmPickerModalTool, setCrmPickerModalTool] = useState("");
  const [crmPickerAccount, setCrmPickerAccount] = useState("");
  const [accountSecurityOpen, setAccountSecurityOpen] = useState(false);
  const [tier2DrawerOpen, setTier2DrawerOpen] = useState(false);
  const [isNativeApp, setIsNativeApp] = useState(false);
  const handledOauthRef = useRef("");

  useIsomorphicLayoutEffect(() => {
    setIsNativeApp(isNativeCapacitorApp());
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOpenNotes = () => {
      try { openAllNotes(); } catch { }
    };
    window.addEventListener("pulse:open-notes-drawer", onOpenNotes);
    return () => window.removeEventListener("pulse:open-notes-drawer", onOpenNotes);
  }, [openAllNotes]);

  const getToolDisplayName = (tool) => {
    const t = String(tool || "").trim().toLowerCase();
    const map = {
      xero: "Xero",
      quickbooks: "QuickBooks",
      freeagent: "FreeAgent",
      sage: "Sage",
      hubspot: "HubSpot",
      clickup: "ClickUp",
      monday: "Monday",
      pipedrive: "Pipedrive",
      close: "Close",
      capsule: "Capsule",
      attio: "Attio",
      zoho: "Zoho CRM",
      notion: "Notion",
      airtable: "Airtable",
      asana: "Asana",
      googlesheet: "Google Sheet",
      excel: "Microsoft Excel"
    };
    return map[t] || (t ? t.charAt(0).toUpperCase() + t.slice(1) : "tool");
  };

  const computeRedirectBack = () => {
    if (typeof window === "undefined") {
      return `/pulse${clientName ? `?client=${encodeURIComponent(clientName)}` : ""}`;
    }
    const p = new URLSearchParams(window.location.search);
    ["integration", "tool", "status", "error", "error_description", "modal", "account", "tenant", "site", "org", "portal", "workspace", "company", "url", "message"].forEach(k => p.delete(k));
    if (clientName && !p.get("client")) {
      p.set("client", clientName);
    }
    const qs = p.toString();
    return `${window.location.pathname}${qs ? `?${qs}` : ""}`;
  };

  useEffect(() => {
    if (!oauthEvent?.tool || !oauthEvent?.status) return;
    const eventKey = `${oauthEvent.tool}|${oauthEvent.status}|${oauthEvent.modal}|${oauthEvent.message}`;
    if (handledOauthRef.current === eventKey) return;
    handledOauthRef.current = eventKey;

    const cleanTool = String(oauthEvent.tool).toLowerCase();
    const displayName = getToolDisplayName(cleanTool);
    const isGoogleSheetPickerReturn =
      cleanTool === "googlesheet" &&
      (oauthEvent.status === "oauth_authorized" || oauthEvent.modal === "picker");
    const isCrmSourcePickerReturn =
      CRM_PICKER_TOOL_SET.has(cleanTool) &&
      (oauthEvent.status === "oauth_authorized" || oauthEvent.modal === "picker");

    if (isGoogleSheetPickerReturn) {
      if (oauthEvent.account) {
        setGoogleSheetConnectedAccount(oauthEvent.account);
      }
      setGoogleSheetAutoOpenPicker(true);
      setGoogleSheetModalOpen(true);
    } else if (isCrmSourcePickerReturn) {
      setCrmPickerAccount(oauthEvent.account || "");
      setCrmPickerModalTool(cleanTool);
      onRefreshSetupStatus?.();
    } else if (oauthEvent.status === "success") {
      toast.success(`Connected ${displayName} successfully.`, {
        id: "portal-integration-banner",
        duration: 6000,
      });
      onRefreshSetupStatus?.();
    } else if (oauthEvent.status === "denied") {
      toast.warning(
        `Authorisation for ${displayName} was cancelled. No changes were made to your account.`,
        { id: "portal-integration-banner", duration: 6000 }
      );
    } else if (oauthEvent.status === "error") {
      if (cleanTool === "excel" && oauthEvent.url) {
        setExcelModalOpen(true);
      }
      toast.error(
        `Could not complete the connection to ${displayName}${oauthEvent.message ? `: ${oauthEvent.message}` : ""}.`,
        { id: "portal-integration-banner" }
      );
    }

    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      ["integration", "tool", "status", "error", "error_description", "modal", "account", "tenant", "site", "org", "portal", "workspace", "company", "url", "message"].forEach(k => p.delete(k));
      const qs = p.toString();
      window.history.replaceState({}, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
    }
  }, [oauthEvent, onRefreshSetupStatus]);

  const isSeniorRestricted = Boolean(
    user?.isSenior ||
    user?.role === "Senior (Restricted)" ||
    String(user?.role || "").toLowerCase().includes("senior")
  );
  const canAccessPma = Boolean(
    !user?.isReadOnly && (user?.isAdmin || user?.role === "Admin" || user?.role === "ClientManager")
  );

  // Prefetch /pma route bundle for staff users so Pulse -> PMA transitions mount rapidly
  useEffect(() => {
    if (canAccessPma) {
      try {
        router.prefetch("/pma");
      } catch { }
    }
  }, [router, canAccessPma]);

  const handleNavigateToPma = (e, targetNav = "home", href = "/pma") => {
    if (!canAccessPma) return;
    if (e && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
      e.preventDefault();
      setOpenDropdown(null);
      closeMobileMenu();
      notifyNativeStatusBarMode("pma");
      setNavigatingToPma(targetNav);
      router.push(href).catch(() => {
        notifyNativeStatusBarMode(null);
        setNavigatingToPma(false);
      });
    } else {
      notifyNativeStatusBarMode("pma");
      setNavigatingToPma(targetNav);
    }
  };

  // Close dropdowns when clicking outside or pressing Escape
  useEffect(() => {
    function handleClickOutside(e) {
      if (!e.target.closest(".portal-nav-dropdown")) {
        setOpenDropdown(null);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  const closeMobileMenu = () => {
    setMobileMenuOpen(false);
    setExpandedMobileSection(null);
  };

  useModalEscape(Boolean(mobileMenuOpen), closeMobileMenu);

  useModalEscape(Boolean(openDropdown), () => setOpenDropdown(null), {
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });

  const activeMobileSection = getPortalNavSectionForView(activeView, { hasCash });

  useEffect(() => {
    if (mobileMenuOpen) {
      setExpandedMobileSection(activeMobileSection);
    }
  }, [mobileMenuOpen, activeMobileSection]);

  const captureMenuOpenFlags = () => {
    menuOpenFlagsRef.current = {
      hasCash: Boolean(hasCash),
      hasBudget: Boolean(hasBudget),
      hasTaxes: Boolean(hasTaxes),
      hasLeadSourceAnalysis: Boolean(hasLeadSourceAnalysis),
      hasCommissions: Boolean(hasCommissions),
      hasNBToFindMenu: Boolean(hasNBToFindMenu),
      isPassThroughMode: Boolean(isPassThroughMode),
    };
  };

  const lateRevealClass = (flagKey) =>
    menuOpenFlagsRef.current && menuOpenFlagsRef.current[flagKey] === false
      ? " portal-nav-item-fade-in"
      : "";

  useEffect(() => {
    if (!hasCash && openDropdown === "cash") {
      setOpenDropdown(null);
    }
  }, [hasCash, openDropdown]);

  const toggleMobileMenu = () => {
    if (mobileMenuOpen) {
      closeMobileMenu();
    } else {
      setExpandedMobileSection(activeMobileSection);
      setMobileMenuOpen(true);
    }
  };

  const toggleMobileSection = (sectionKey) => {
    setExpandedMobileSection(prev => (prev === sectionKey ? null : sectionKey));
  };

  const toggleDropdown = (name) => {
    setOpenDropdown(prev => {
      if (prev === name) return null;
      captureMenuOpenFlags();
      return name;
    });
  };

  const handleNavClick = (viewKey) => {
    onSelectView(viewKey);
    setOpenDropdown(null);
    closeMobileMenu();
  };

  const getPortalViewHref = (viewKey) => {
    const clientPart = clientName ? `client=${encodeURIComponent(clientName)}&` : "";
    if (viewKey === "month") {
      return clientName ? `/pulse?client=${encodeURIComponent(clientName)}` : "/pulse";
    }
    return `/pulse?${clientPart}view=${encodeURIComponent(viewKey)}`;
  };

  const handleLinkClick = (e, viewKey) => {
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
      e.preventDefault();
      handleNavClick(viewKey);
    }
  };

  const isViewInGroup = (views) => views.includes(activeView);

  if (navigatingToPma) {
    return (
      <PmaTransitionSkeleton
        user={user}
        targetNav={navigatingToPma === "setup" ? "setup" : "home"}
        clientName={clientName}
      />
    );
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#ffffff",
        fontFamily: "var(--font-pulse-sans)",
        color: "#1e293b",
        display: "flex",
        flexDirection: "column"
      }}
    >
      {/* Setup Mode Alert Banner for Internal Staff (Admin/ClientManager) */}
      {canAccessPma && setupStatus?.setupMode && (
        <div
          style={{
            background: "#FFFBEB",
            borderBottom: "1px solid #FCD34D",
            color: "#92400E",
            padding: "8px max(24px, env(safe-area-inset-right, 0px)) 8px max(24px, env(safe-area-inset-left, 0px))",
            paddingTop: "calc(8px + env(safe-area-inset-top, 0px))",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            fontSize: "var(--pma-text-base, 13px)",
            zIndex: 1001,
            flexWrap: "wrap",
            gap: "8px"
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: "600" }}>
            <span>
              {setupStatus?.pulseLive
                ? "This client is still in setup mode (Pulse is live and visible to client users)"
                : "This client is currently in setup mode (financial data within Pulse is not visible to the client)"}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            {onPreviewSetup && (
              <button
                type="button"
                onClick={onPreviewSetup}
                style={{
                  background: "#FEF3C7",
                  border: "1px solid #F59E0B",
                  color: "#92400E",
                  padding: "4px 10px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer"
                }}
              >
                Preview client setup screen
              </button>
            )}
            <Link
              href={`/pma?nav=setup&client=${encodeURIComponent(clientName || "")}`}
              onClick={(e) => handleNavigateToPma(e, "setup", `/pma?nav=setup&client=${encodeURIComponent(clientName || "")}`)}
              style={{
                background: "#023f98",
                border: "none",
                color: "#FFFFFF",
                padding: "4px 12px",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                textDecoration: "none",
                display: "inline-block"
              }}
            >
              Manage in PMA setup →
            </Link>
          </div>
        </div>
      )}

      {/* Top Header Bar */}
      <header
        style={{
          background: "#0047AB",
          position: "sticky",
          top: 0,
          zIndex: 1000,
          paddingTop: canAccessPma && setupStatus?.setupMode ? 0 : "env(safe-area-inset-top, 0px)",
          boxShadow: isNativeApp
            ? "0 -8px 0 0 #0047AB, 0 2px 8px rgba(0, 0, 0, 0.2)"
            : "0 2px 8px rgba(0, 0, 0, 0.2)"
        }}
      >
        <div
          className="portal-header-bar-inner"
          style={{
            width: "100%",
            maxWidth: "1440px",
            margin: "0 auto",
            padding: "0.75rem 2rem",
            boxSizing: "border-box",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "1rem"
          }}
        >
          {/* Left Brand & Client Name (Stacked: Logo on top, Client Name underneath with reserved fixed height and equal flex basis to prevent layout jump) */}
          <div style={{ flex: "1 1 0%", display: "flex", flexDirection: "column", gap: "2px", alignItems: "flex-start", minWidth: 0 }}>
            <a
              href={getPortalViewHref("month")}
              onClick={(e) => handleLinkClick(e, "month")}
              style={{
                background: "none",
                border: "none",
                padding: 0,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                textDecoration: "none"
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/pulselogo-transparent.png"
                alt="Pulse"
                width={1024}
                height={410}
                loading="eager"
                decoding="sync"
                className="portal-brand-logo"
                style={{
                  height: "45px",
                  width: "auto",
                  display: "block"
                }}
              />
            </a>

            <div style={{ minHeight: "22px", maxWidth: "100%", display: "flex", alignItems: "center", minWidth: 0 }}>
              {clientName ? (
                <div
                  className="portal-nav-dropdown"
                  style={{
                    position: "relative",
                    display: "flex",
                    alignItems: "center",
                    minHeight: "22px",
                    maxWidth: "100%",
                    minWidth: 0,
                    ...(hadInitialClientNameRef.current ? {} : { animation: "portalFadeIn 0.22s ease-out" })
                  }}
                >
                  <button
                    type="button"
                    className="portal-client-selector-btn"
                    disabled={clients.length <= 1}
                    onClick={() => {
                      if (clients.length > 1) toggleDropdown("client");
                    }}
                    style={{
                      background: openDropdown === "client" && clients.length > 1 ? "rgba(255, 255, 255, 0.1)" : "transparent",
                      border: showClientSelectorBox ? "1px solid rgba(255, 255, 255, 0.28)" : "1px solid transparent",
                      borderRadius: "4px",
                      padding: showClientSelectorBox ? "2px 6px" : "2px 2px",
                      minHeight: "22px",
                      height: "auto",
                      maxWidth: "100%",
                      minWidth: 0,
                      boxSizing: "border-box",
                      color: "#ffffff",
                      fontSize: "0.85rem",
                      fontWeight: 400,
                      letterSpacing: "0.2px",
                      lineHeight: "1.2",
                      cursor: clients.length > 1 ? "pointer" : "default",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: showClientSelectorBox ? "4px" : "0px",
                      fontFamily: "inherit",
                      transition: "background 0.18s ease, border-color 0.22s ease, padding 0.22s ease, gap 0.22s ease"
                    }}
                    onMouseEnter={(e) => {
                      if (clients.length > 1) {
                        e.currentTarget.style.background = "rgba(255, 255, 255, 0.12)";
                        e.currentTarget.style.borderColor = "rgba(255, 255, 255, 0.45)";
                      }
                    }}
                    onMouseLeave={(e) => {
                      if (clients.length > 1 && openDropdown !== "client") {
                        e.currentTarget.style.background = "transparent";
                        e.currentTarget.style.borderColor = "rgba(255, 255, 255, 0.28)";
                      }
                    }}
                    title={clients.length > 1 ? `${clientName} — Switch client` : clientName}
                  >
                    <span
                      className="portal-client-title"
                      style={{
                        color: "#ffffff",
                        fontSize: "0.85rem",
                        fontWeight: 400,
                        letterSpacing: "0.2px",
                        lineHeight: "1.2",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        minWidth: 0,
                        maxWidth: "min(300px, 50vw)",
                        display: "block"
                      }}
                    >
                      {clientName}
                    </span>
                    <span
                      style={{
                        fontSize: "var(--pma-text-2xs, 9px)",
                        opacity: showClientSelectorBox ? 0.75 : 0,
                        maxWidth: showClientSelectorBox ? "12px" : "0px",
                        overflow: "hidden",
                        lineHeight: 1,
                        flexShrink: 0,
                        userSelect: "none",
                        transition: "opacity 0.22s ease, max-width 0.22s ease"
                      }}
                    >
                      ▾
                    </span>
                  </button>

                  {openDropdown === "client" && clients.length > 1 && (
                    <div
                      style={{
                        ...dropdownMenuStyle,
                        left: 0,
                        right: "auto",
                        top: "calc(100% + 4px)",
                        maxHeight: "min(360px, calc(100vh - 88px))",
                        overflowY: "auto",
                        minWidth: "200px",
                        zIndex: 1100
                      }}
                    >
                      <div
                        style={{
                          padding: "0.5rem 0.85rem",
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: 700,
                          color: "#64748b",
                          letterSpacing: "0.3px",
                          borderBottom: "1px solid #e2e8f0"
                        }}
                      >
                        Switch client
                      </div>
                      {clients.map((c) => (
                        <a
                          key={c.clientName}
                          href={`/pulse?client=${encodeURIComponent(c.clientName)}&view=${encodeURIComponent(activeView || "month")}`}
                          className={`portal-dropdown-item${c.clientName === clientName ? " is-active" : ""}`}
                          onClick={(e) => {
                            if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                              e.preventDefault();
                              onSelectClient(c);
                              setOpenDropdown(null);
                            }
                          }}
                          style={{
                            ...dropdownItemStyle(c.clientName === clientName),
                            textDecoration: "none",
                            display: "block",
                            boxSizing: "border-box"
                          }}
                        >
                          {c.clientName}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>

          {/* Desktop Navigation Tabs */}
          {!navReady ? (
            <nav
              className="portal-desktop-nav"
              aria-hidden="true"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "0.4rem",
                minHeight: "36px"
              }}
            />
          ) : (
          <nav
            className={`portal-desktop-nav${hadInitialNavReadyRef.current ? "" : " portal-nav-fade-in"}`}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.4rem"
            }}
          >
            {/* 1. Home / Month */}
            <a
              href={getPortalViewHref("month")}
              onClick={(e) => handleLinkClick(e, "month")}
              style={{
                padding: "0.5rem 0.95rem",
                borderRadius: "6px",
                border: "none",
                cursor: "pointer",
                fontSize: "var(--pma-text-lg, 15px)",
                fontWeight: activeView === "month" ? 700 : 500,
                background: activeView === "month" ? "#ffffff" : "transparent",
                color: activeView === "month" ? "#0047AB" : "#ffffff",
                transition: "all 0.15s ease",
                textDecoration: "none",
                display: "inline-flex",
                alignItems: "center"
              }}
            >
              Home
            </a>

            {/* 2. Performance Dropdown */}
            <div className="portal-nav-dropdown" style={{ position: "relative" }}>
              <button
                type="button"
                onClick={() => toggleDropdown("perf")}
                style={{
                  padding: "0.5rem 0.95rem",
                  borderRadius: "6px",
                  border: "none",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-lg, 15px)",
                  fontWeight: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.perf) ? 700 : 500,
                  background: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.perf) ? "#ffffff" : "transparent",
                  color: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.perf) ? "#0047AB" : "#ffffff",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  transition: "all 0.15s ease"
                }}
              >
                <span>Performance</span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", opacity: 0.8 }}>▾</span>
              </button>

              {openDropdown === "perf" && (
                <div className="portal-dropdown-menu" style={dropdownMenuStyle}>
                  <a
                    href={getPortalViewHref("dashboard")}
                    className={`portal-dropdown-item${activeView === "dashboard" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "dashboard")}
                    style={dropdownItemStyle(activeView === "dashboard")}
                  >
                    Financial year
                  </a>
                  <a
                    href={getPortalViewHref("ytd")}
                    className={`portal-dropdown-item${activeView === "ytd" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "ytd")}
                    style={dropdownItemStyle(activeView === "ytd")}
                  >
                    Year-to-date
                  </a>
                  <a
                    href={getPortalViewHref("perfBreakdown")}
                    className={`portal-dropdown-item${activeView === "perfBreakdown" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "perfBreakdown")}
                    style={dropdownItemStyle(activeView === "perfBreakdown")}
                  >
                    Breakdowns
                  </a>
                </div>
              )}
            </div>

            {/* 3. Cash Dropdown (present only when client has Cash enabled; smoothly transitions on client switch) */}
            <div
              className="portal-nav-dropdown"
              style={{
                position: "relative",
                maxWidth: hasCash ? "110px" : "0px",
                opacity: hasCash ? 1 : 0,
                marginRight: hasCash ? "0px" : "-0.4rem",
                transform: hasCash ? "scale(1)" : "scale(0.96)",
                overflow: openDropdown === "cash" && hasCash ? "visible" : "hidden",
                pointerEvents: hasCash ? "auto" : "none",
                transition: "max-width 0.3s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.26s ease, margin-right 0.3s cubic-bezier(0.22, 1, 0.36, 1), transform 0.26s ease"
              }}
              aria-hidden={!hasCash}
            >
              <button
                type="button"
                tabIndex={hasCash ? 0 : -1}
                onClick={() => {
                  if (hasCash) toggleDropdown("cash");
                }}
                style={{
                  padding: "0.5rem 0.95rem",
                  borderRadius: "6px",
                  border: "none",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-lg, 15px)",
                  fontWeight: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.cash) ? 700 : 500,
                  background: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.cash) ? "#ffffff" : "transparent",
                  color: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.cash) ? "#0047AB" : "#ffffff",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  whiteSpace: "nowrap",
                  transition: "all 0.15s ease"
                }}
              >
                <span>Cash</span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", opacity: 0.8 }}>▾</span>
              </button>

              {openDropdown === "cash" && hasCash && (
                <div className="portal-dropdown-menu" style={dropdownMenuStyle}>
                  <a
                    href={getPortalViewHref("cash")}
                    className={`portal-dropdown-item${activeView === "cash" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "cash")}
                    style={dropdownItemStyle(activeView === "cash")}
                  >
                    Cashflow forecast
                  </a>
                  <a
                    href={getPortalViewHref("cashBreakdown")}
                    className={`portal-dropdown-item${activeView === "cashBreakdown" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "cashBreakdown")}
                    style={dropdownItemStyle(activeView === "cashBreakdown")}
                  >
                    Breakdowns
                  </a>
                </div>
              )}
            </div>

            {/* 4. Key Data Dropdown */}
            <div className="portal-nav-dropdown" style={{ position: "relative" }}>
              <button
                type="button"
                onClick={() => toggleDropdown("keyData")}
                style={{
                  padding: "0.5rem 0.95rem",
                  borderRadius: "6px",
                  border: "none",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-lg, 15px)",
                  fontWeight: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.keyData) ? 700 : 500,
                  background: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.keyData) ? "#ffffff" : "transparent",
                  color: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.keyData) ? "#0047AB" : "#ffffff",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  transition: "all 0.15s ease"
                }}
              >
                <span>Key data</span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", opacity: 0.8 }}>▾</span>
              </button>

              {openDropdown === "keyData" && (
                <div className="portal-dropdown-menu" style={dropdownMenuStyle}>
                  <a
                    href={getPortalViewHref("jobs")}
                    className={`portal-dropdown-item${activeView === "jobs" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "jobs")}
                    style={dropdownItemStyle(activeView === "jobs")}
                  >
                    Jobs
                  </a>
                  <a
                    href={getPortalViewHref("invoices")}
                    className={`portal-dropdown-item${activeView === "invoices" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "invoices")}
                    style={dropdownItemStyle(activeView === "invoices")}
                  >
                    Invoices
                  </a>
                  {isPassThroughMode && (
                    <a
                      href={getPortalViewHref("passthrough")}
                      className={`portal-dropdown-item${activeView === "passthrough" ? " is-active" : ""}${lateRevealClass("isPassThroughMode")}`}
                      onClick={(e) => handleLinkClick(e, "passthrough")}
                      style={dropdownItemStyle(activeView === "passthrough")}
                    >
                      Pass-through costs
                    </a>
                  )}
                  <a
                    href={getPortalViewHref("contractors")}
                    className={`portal-dropdown-item${activeView === "contractors" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "contractors")}
                    style={dropdownItemStyle(activeView === "contractors")}
                  >
                    Contractors
                  </a>
                  <a
                    href={getPortalViewHref("expenses")}
                    className={`portal-dropdown-item${activeView === "expenses" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "expenses")}
                    style={dropdownItemStyle(activeView === "expenses")}
                  >
                    Expenses
                  </a>
                  {!isSeniorRestricted && (
                    <>
                      <a
                        href={getPortalViewHref("salaries")}
                        className={`portal-dropdown-item${activeView === "salaries" ? " is-active" : ""}`}
                        onClick={(e) => handleLinkClick(e, "salaries")}
                        style={dropdownItemStyle(activeView === "salaries")}
                      >
                        Salaries
                      </a>
                      {hasCommissions && (
                        <a
                          href={getPortalViewHref("commissions")}
                          className={`portal-dropdown-item${activeView === "commissions" ? " is-active" : ""}${lateRevealClass("hasCommissions")}`}
                          onClick={(e) => handleLinkClick(e, "commissions")}
                          style={dropdownItemStyle(activeView === "commissions")}
                        >
                          Commissions
                        </a>
                      )}
                    </>
                  )}
                  {hasNBToFindMenu && (
                    <a
                      href={getPortalViewHref("nbtofind")}
                      className={`portal-dropdown-item${activeView === "nbtofind" ? " is-active" : ""}${lateRevealClass("hasNBToFindMenu")}`}
                      onClick={(e) => handleLinkClick(e, "nbtofind")}
                      style={dropdownItemStyle(activeView === "nbtofind")}
                    >
                      New business to find
                    </a>
                  )}
                  {hasTaxes && (
                    <a
                      href={getPortalViewHref("taxes")}
                      className={`portal-dropdown-item${activeView === "taxes" ? " is-active" : ""}${lateRevealClass("hasTaxes")}`}
                      onClick={(e) => handleLinkClick(e, "taxes")}
                      style={dropdownItemStyle(activeView === "taxes")}
                    >
                      Taxes
                    </a>
                  )}
                </div>
              )}
            </div>

            {/* 5. Analysis Dropdown */}
            <div className="portal-nav-dropdown" style={{ position: "relative" }}>
              <button
                type="button"
                onClick={() => toggleDropdown("analysis")}
                style={{
                  padding: "0.5rem 0.95rem",
                  borderRadius: "6px",
                  border: "none",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-lg, 15px)",
                  fontWeight: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.analysis) ? 700 : 500,
                  background: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.analysis) ? "#ffffff" : "transparent",
                  color: isViewInGroup(PORTAL_NAV_SECTION_VIEWS.analysis) ? "#0047AB" : "#ffffff",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  transition: "all 0.15s ease"
                }}
              >
                <span>Analysis</span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", opacity: 0.8 }}>▾</span>
              </button>

              {openDropdown === "analysis" && (
                <div className="portal-dropdown-menu" style={dropdownMenuStyle}>
                  <a
                    href={getPortalViewHref("scenarios")}
                    className={`portal-dropdown-item${activeView === "scenarios" ? " is-active" : ""}`}
                    onClick={(e) => handleLinkClick(e, "scenarios")}
                    style={dropdownItemStyle(activeView === "scenarios")}
                  >
                    Scenarios
                  </a>
                  {hasLeadSourceAnalysis && (
                    <a
                      href={getPortalViewHref("leadSourceAnalysis")}
                      className={`portal-dropdown-item${activeView === "leadSourceAnalysis" ? " is-active" : ""}${lateRevealClass("hasLeadSourceAnalysis")}`}
                      onClick={(e) => handleLinkClick(e, "leadSourceAnalysis")}
                      style={dropdownItemStyle(activeView === "leadSourceAnalysis")}
                    >
                      Bookings &amp; pipeline
                    </a>
                  )}
                  {hasBudget && (
                    <div className={lateRevealClass("hasBudget").trim() || undefined}>
                      <div style={{ borderBottom: "1px solid #e2e8f0", margin: "4px 0" }} />
                      <div
                        style={{
                          padding: "0.4rem 1rem",
                          fontSize: "0.8rem",
                          color: "#64748b",
                          fontStyle: "italic",
                          pointerEvents: "none"
                        }}
                      >
                        Budget
                      </div>
                      <a
                        href={getPortalViewHref("viewBudget")}
                        className={`portal-dropdown-item${activeView === "viewBudget" ? " is-active" : ""}`}
                        onClick={(e) => handleLinkClick(e, "viewBudget")}
                        style={dropdownItemStyle(activeView === "viewBudget")}
                      >
                        View budget
                      </a>
                      <a
                        href={getPortalViewHref("budgetVariance")}
                        className={`portal-dropdown-item${activeView === "budgetVariance" ? " is-active" : ""}`}
                        onClick={(e) => handleLinkClick(e, "budgetVariance")}
                        style={dropdownItemStyle(activeView === "budgetVariance")}
                      >
                        Budget variance analysis
                      </a>
                    </div>
                  )}
                </div>
              )}
            </div>
          </nav>
          )}

          {/* Right Header Utilities: User Account & Mobile Toggle */}
          <div style={{ flex: "1 1 0%", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "0.75rem" }}>
            {/* Read-Only Badge if logged in with OTP */}
            {user?.isReadOnly && (
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  padding: "4px 10px",
                  borderRadius: "20px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  background: "rgba(255, 255, 255, 0.16)",
                  color: "#ffffff",
                  border: "1px solid rgba(255, 255, 255, 0.3)",
                  letterSpacing: "0.2px",
                  userSelect: "none"
                }}
                title="Logged in with one-time password (read-only mode)"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
                <span>Read-only</span>
              </div>
            )}

            {/* Self-serve Tier 2 progressive refinement pill */}
            {(() => {
              const showTier2 = Boolean(
                setupStatus?.selfServeEdition &&
                setupStatus?.canManageOnboarding &&
                !user?.isReadOnly &&
                !isViewingAsClientUser
              );
              if (!showTier2) return null;
              const cl = setupStatus?.tier2Checklist || {};
              const doneCount = [
                cl.topLineMode,
                cl.categoriesAndContractors,
                cl.teamAndDelivery,
                Boolean(cl.retainersReviewed || cl.retainersAndBudget),
                cl.crmRefinement,
              ].filter(Boolean).length;
              if (setupStatus?.tier2Dismissed || doneCount >= 5) return null;
              return (
                <button
                  type="button"
                  onClick={() => setTier2DrawerOpen(true)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    padding: "5px 11px",
                    borderRadius: "999px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    background: "rgba(255, 255, 255, 0.16)",
                    color: "#ffffff",
                    border: "1px solid rgba(255, 255, 255, 0.34)",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                  title="Refine your forecast setup defaults"
                >
                  <span>Refine setup</span>
                  <span style={{ background: "rgba(255, 255, 255, 0.24)", borderRadius: "999px", padding: "1px 6px", fontSize: "11px" }}>
                    {doneCount}/5
                  </span>
                </button>
              );
            })()}

            {/* Notes Button (opens all-notes drawer for current client) */}
            {clientName && (
              <div style={{ position: "relative" }}>
                <button
                  type="button"
                  onClick={() => openAllNotes()}
                  style={{
                    background: "rgba(255, 255, 255, 0.15)",
                    border: "1px solid rgba(255, 255, 255, 0.25)",
                    color: "#ffffff",
                    width: "36px",
                    height: "36px",
                    borderRadius: "50%",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    transition: "background 0.15s",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(255, 255, 255, 0.25)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "rgba(255, 255, 255, 0.15)"; }}
                  title={
                    unreadReplyCount > 0
                      ? `Notes (${unreadReplyCount} unread ${unreadReplyCount === 1 ? "reply" : "replies"})`
                      : "View all notes"
                  }
                  aria-label="View all notes"
                >
                  <svg
                    width="17"
                    height="17"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                </button>
                {unreadReplyCount > 0 ? (
                  <span
                    style={{
                      position: "absolute",
                      top: "-2px",
                      right: "-2px",
                      minWidth: "16px",
                      height: "16px",
                      padding: "0 4px",
                      borderRadius: "999px",
                      background: "#ef4444",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-2xs, 10px)",
                      fontWeight: 800,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      border: "2px solid #0047AB",
                      lineHeight: 1,
                      pointerEvents: "none",
                      boxSizing: "border-box",
                    }}
                  >
                    {unreadReplyCount > 9 ? "9+" : unreadReplyCount}
                  </span>
                ) : openNotifyCount > 0 ? (
                  <span
                    style={{
                      position: "absolute",
                      top: "0px",
                      right: "0px",
                      width: "9px",
                      height: "9px",
                      borderRadius: "50%",
                      background: "#fbbf24",
                      border: "1.5px solid #0047AB",
                      pointerEvents: "none",
                    }}
                  />
                ) : null}
              </div>
            )}

            {/* Help Button (opens context-aware Pulse Help drawer) */}
            <button
              type="button"
              onClick={() => portalHelp.openHelpDrawer()}
              style={{
                background: "rgba(255, 255, 255, 0.15)",
                border: "1px solid rgba(255, 255, 255, 0.25)",
                color: "#ffffff",
                width: "36px",
                height: "36px",
                borderRadius: "50%",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "background 0.15s",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(255, 255, 255, 0.25)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "rgba(255, 255, 255, 0.15)"; }}
              title="Help for this view"
              aria-label="Open Pulse help"
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" />
                <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
            </button>

            {/* User Profile / Menu */}
            <div className="portal-nav-dropdown" style={{ position: "relative" }}>
              <button
                type="button"
                onClick={() => toggleDropdown("user")}
                style={{
                  background: isViewingAsClientUser ? "#f59e0b" : "rgba(255, 255, 255, 0.15)",
                  border: isViewingAsClientUser ? "1.5px solid #fde68a" : "1px solid rgba(255, 255, 255, 0.25)",
                  boxShadow: isViewingAsClientUser ? "0 0 0 2px rgba(251, 191, 36, 0.28)" : "none",
                  color: "#ffffff",
                  width: "36px",
                  height: "36px",
                  borderRadius: "50%",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontWeight: 700,
                  fontSize: "var(--pma-text-md, 14px)",
                  transition: "background 0.15s, border-color 0.15s, box-shadow 0.15s"
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = isViewingAsClientUser ? "#d97706" : "rgba(255, 255, 255, 0.25)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = isViewingAsClientUser ? "#f59e0b" : "rgba(255, 255, 255, 0.15)"; }}
                title={isViewingAsClientUser ? `${user?.email || "Account"} — Viewing as client user` : (user?.email || "Account")}
                aria-label={isViewingAsClientUser ? "Account menu (viewing as client user)" : "Account menu"}
              >
                {(user?.name || user?.email || "U")[0].toUpperCase()}
              </button>

              {/* Exclamation badge if any configured connection needs renewing */}
              {setupStatus?.hasDisconnectedTools && (
                <span
                  style={{
                    position: "absolute",
                    top: "-2px",
                    right: "-2px",
                    width: "15px",
                    height: "15px",
                    borderRadius: "50%",
                    background: "#ef4444",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-2xs, 10.5px)",
                    fontWeight: 800,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    border: "2px solid #0047AB",
                    boxShadow: "0 1px 3px rgba(0,0,0,0.3)",
                    lineHeight: 1,
                    pointerEvents: "none"
                  }}
                  title="One or more tool connections need renewing"
                >
                  !
                </span>
              )}

              {openDropdown === "user" && (
                <div
                  style={{
                    ...dropdownMenuStyle,
                    right: 0,
                    left: "auto",
                    minWidth: "240px",
                    padding: "0.5rem 0"
                  }}
                >
                  <div style={{ padding: "0.5rem 1rem", borderBottom: "1px solid #e2e8f0" }}>
                    <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#1e293b" }}>
                      {user?.name || "User"}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {user?.email}
                    </div>
                    {user?.isReadOnly && (
                      <div
                        style={{
                          fontSize: "var(--pma-text-xs, 11px)",
                          color: "#b45309",
                          background: "#fef3c7",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          display: "inline-block",
                          marginTop: "5px",
                          fontWeight: 600
                        }}
                      >
                        Read-only (OTP login)
                      </div>
                    )}
                    {isViewingAsClientUser && (
                      <div
                        style={{
                          fontSize: "var(--pma-text-xs, 11px)",
                          color: "#92400e",
                          background: "#fef3c7",
                          border: "1px solid #fde68a",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          display: "inline-block",
                          marginTop: "5px",
                          fontWeight: 600
                        }}
                      >
                        Viewing as client user
                      </div>
                    )}
                  </div>

                  {/* Connected Tools Status Section */}
                  {setupStatus?.configuredTools && setupStatus.configuredTools.length > 0 && (
                    <div style={{ padding: "0.6rem 1rem", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: "8px" }}>
                        Tool connections
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                        {setupStatus.configuredTools.map((t) => (
                          <div key={t.tool} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
                              <span
                                style={{
                                  width: "8px",
                                  height: "8px",
                                  borderRadius: "50%",
                                  background: t.connected && !t.needsReconnect ? "#10b981" : "#ef4444",
                                  boxShadow: t.connected && !t.needsReconnect ? "0 0 0 2px rgba(16, 185, 129, 0.2)" : "0 0 0 2px rgba(239, 68, 68, 0.2)",
                                  display: "inline-block",
                                  flexShrink: 0
                                }}
                              />
                              <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1e293b", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                                {t.name}
                              </span>
                              {t.connected && !t.needsReconnect && (
                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#10b981", fontWeight: 500 }}>
                                  (Connected)
                                </span>
                              )}
                            </div>

                            {!user?.isReadOnly && user?.authProvider !== "EmailOTP" && !isSeniorRestricted && (!t.connected || t.needsReconnect) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenDropdown(null);
                                  if (t.tool === "excel" && !t.hasLinkedSpreadsheet) {
                                    setExcelModalOpen(true);
                                    return;
                                  }
                                  if (t.tool === "googlesheet" && !t.hasLinkedSpreadsheet) {
                                    setGoogleSheetModalOpen(true);
                                    return;
                                  }
                                  if (CRM_PICKER_TOOL_SET.has(t.tool) && t.oauthAuthorized && t.hasLinkedSource === false) {
                                    setCrmPickerAccount(t.tenantName || "");
                                    setCrmPickerModalTool(t.tool);
                                    return;
                                  }
                                  const q = new URLSearchParams({
                                    clientName: clientName || "",
                                    clientKey: clientName || "",
                                    redirectBack: computeRedirectBack()
                                  });
                                  if (clientId) q.set("clientId", clientId);
                                  if ((t.tool === "excel" || t.tool === "googlesheet") && t.hasLinkedSpreadsheet) {
                                    q.set("reconnectOnly", "1");
                                  }
                                  navigateToIntegrationConnect(`/api/integrations/${encodeURIComponent(t.tool)}/connect?${q.toString()}`);
                                }}
                                style={{
                                  background: t.needsReconnect ? "#fee2e2" : "#eff6ff",
                                  color: t.needsReconnect ? "#b91c1c" : "#1d4ed8",
                                  border: t.needsReconnect ? "1px solid #fca5a5" : "1px solid #bfdbfe",
                                  borderRadius: "4px",
                                  padding: "2px 8px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 700,
                                  cursor: "pointer",
                                  whiteSpace: "nowrap",
                                  transition: "all 0.15s ease"
                                }}
                                onMouseEnter={(e) => {
                                  e.currentTarget.style.background = t.needsReconnect ? "#ef4444" : "#2563eb";
                                  e.currentTarget.style.color = "#ffffff";
                                }}
                                onMouseLeave={(e) => {
                                  e.currentTarget.style.background = t.needsReconnect ? "#fee2e2" : "#eff6ff";
                                  e.currentTarget.style.color = t.needsReconnect ? "#b91c1c" : "#1d4ed8";
                                }}
                                title={t.needsReconnect ? `Re-connect ${t.name}` : (CRM_PICKER_TOOL_SET.has(t.tool) && t.oauthAuthorized && t.hasLinkedSource === false ? `Select ${t.name} source` : `Connect ${t.name}`)}
                              >
                                {t.needsReconnect ? "Re-connect" : (CRM_PICKER_TOOL_SET.has(t.tool) && t.oauthAuthorized && t.hasLinkedSource === false ? "Select source" : "Connect")}
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* If user is Admin or ClientManager, offer direct link back to Management Area (PMA) */}
                  {canAccessPma && (
                    <Link
                      href="/pma"
                      onClick={(e) => handleNavigateToPma(e, "home", "/pma")}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        padding: "0.65rem 1rem",
                        color: "#0047AB",
                        background: navigatingToPma ? "rgba(0, 71, 171, 0.08)" : "transparent",
                        textDecoration: "none",
                        fontSize: "var(--pma-text-md, 14px)",
                        fontWeight: 600,
                        borderBottom: "1px solid #e2e8f0",
                        pointerEvents: navigatingToPma ? "none" : "auto",
                        transition: "background 0.15s ease"
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(0, 71, 171, 0.08)"; }}
                      onMouseLeave={(e) => {
                        if (!navigatingToPma) e.currentTarget.style.background = "transparent";
                      }}
                    >
                      {navigatingToPma ? (
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="#0047AB"
                          strokeWidth="2.6"
                          strokeLinecap="round"
                          style={{ animation: "portalSpin 0.7s linear infinite", flexShrink: 0 }}
                        >
                          <path d="M12 2a10 10 0 0 1 10 10" />
                        </svg>
                      ) : (
                        <span>←</span>
                      )}
                      <span>Pulse Management Area</span>
                    </Link>
                  )}

                  {canViewAsClientUser && !isViewingAsClientUser && typeof onSetViewAsClientUser === "function" && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpenDropdown(null);
                        onSetViewAsClientUser(true);
                      }}
                      style={{
                        ...dropdownItemStyle(false),
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        borderBottom: "1px solid #e2e8f0",
                        color: "#0047AB",
                        fontWeight: 600,
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(0, 71, 171, 0.08)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        style={{ flexShrink: 0 }}
                      >
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                      <span>View as client user</span>
                    </button>
                  )}

                  {canViewAsClientUser && isViewingAsClientUser && typeof onSetViewAsClientUser === "function" && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpenDropdown(null);
                        onSetViewAsClientUser(false);
                      }}
                      style={{
                        ...dropdownItemStyle(false),
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        background: "#fffbeb",
                        borderBottom: "1px solid #fde68a",
                        color: "#b45309",
                        fontWeight: 600,
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "#fef3c7"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "#fffbeb"; }}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        style={{ flexShrink: 0 }}
                      >
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                        <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                        <line x1="1" y1="1" x2="23" y2="23" />
                      </svg>
                      <span>Exit &quot;view as client user&quot; mode</span>
                    </button>
                  )}

                  <a
                    href={getPortalViewHref("help")}
                    onClick={(e) => handleLinkClick(e, "help")}
                    style={{
                      ...dropdownItemStyle(activeView === "help"),
                      borderBottom: "1px solid #e2e8f0",
                      color: "#0047AB",
                      fontWeight: 600,
                    }}
                  >
                    Help centre
                  </a>

                  {setupStatus?.selfServeEdition && setupStatus?.canManageOnboarding && !user?.isReadOnly && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpenDropdown(null);
                        setTier2DrawerOpen(true);
                      }}
                      style={{
                        ...dropdownItemStyle(false),
                        width: "100%",
                        textAlign: "left",
                        borderBottom: "1px solid #e2e8f0",
                        color: "#0047AB",
                        fontWeight: 600,
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "#f8fafc"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                    >
                      Refine forecast setup
                    </button>
                  )}

                  {!user?.isReadOnly && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpenDropdown(null);
                        setAccountSecurityOpen(true);
                      }}
                      style={{
                        ...dropdownItemStyle(false),
                        width: "100%",
                        textAlign: "left",
                        borderBottom: "1px solid #e2e8f0",
                        color: "#334155",
                        fontWeight: 600,
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "#f8fafc"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                    >
                      Password &amp; 2FA
                    </button>
                  )}

                  <MobileProfileControls user={user} />

                  <div
                    style={{
                      padding: "0.5rem 1rem",
                      fontSize: "var(--pma-text-xs, 11px)",
                      color: "#94a3b8",
                      lineHeight: "1.4"
                    }}
                  >
                    <div>Pulse v{SYSTEM_VERSION}</div>
                    <div style={{ marginTop: "2px" }}>{getSystemCopyright()}</div>
                  </div>

                  <button
                    type="button"
                    onClick={onLogout}
                    style={{
                      ...dropdownItemStyle(false),
                      color: "#ef4444",
                      fontWeight: 600,
                      borderTop: "1px solid #e2e8f0"
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = "#fee2e2"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                  >
                    Sign out
                  </button>
                </div>
              )}
            </div>

            {/* Mobile Hamburger Menu Button */}
            <button
              type="button"
              className="portal-mobile-toggle"
              onClick={() => { if (!mobileMenuOpen) captureMenuOpenFlags(); toggleMobileMenu(); }}
              aria-label="Open menu"
              aria-expanded={mobileMenuOpen}
              style={{
                background: "none",
                border: "none",
                color: "#ffffff",
                fontSize: "24px",
                cursor: "pointer",
                padding: "4px"
              }}
            >
              ☰
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Drawer Navigation Overlay */}
      {mobileMenuOpen && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0, 0, 0, 0.45)",
            backdropFilter: "blur(2px)",
            zIndex: 10001,
            display: "flex",
            justifyContent: "flex-end"
          }}
          onClick={closeMobileMenu}
        >
          <div
            style={{
              width: "82%",
              maxWidth: "320px",
              height: "100%",
              background: "#0047AB",
              padding: "calc(1.25rem + env(safe-area-inset-top, 0px)) calc(1.25rem + env(safe-area-inset-right, 0px)) calc(1.5rem + env(safe-area-inset-bottom, 0px)) 1.25rem",
              boxSizing: "border-box",
              color: "#ffffff",
              display: "flex",
              flexDirection: "column",
              gap: "1.1rem",
              overflowY: "auto",
              boxShadow: "-4px 0 25px rgba(0, 0, 0, 0.3)"
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid rgba(255, 255, 255, 0.15)", paddingBottom: "0.75rem" }}>
              <div style={{ display: "flex", flexDirection: "column" }}>
                <span style={{ fontSize: "1.1rem", fontWeight: 700 }}>Menu</span>
                {clientName && (
                  <span style={{ fontSize: "0.8rem", color: "rgba(255, 255, 255, 0.75)" }}>{clientName}</span>
                )}
              </div>
              <button
                type="button"
                onClick={closeMobileMenu}
                aria-label="Close menu"
                style={{
                  background: "none",
                  border: "none",
                  color: "#ffffff",
                  fontSize: "24px",
                  cursor: "pointer",
                  padding: "4px"
                }}
              >
                ✕
              </button>
            </div>

            {!navReady ? (
              <div aria-hidden="true" style={{ display: "flex", flexDirection: "column", gap: "0.6rem", minHeight: "180px" }} />
            ) : (
            <div className={hadInitialNavReadyRef.current ? undefined : "portal-nav-fade-in"} style={{ display: "flex", flexDirection: "column", gap: "0.6rem" }}>

              <a
                href={getPortalViewHref("month")}
                onClick={(e) => handleLinkClick(e, "month")}
                style={mobileNavItemStyle(activeView === "month")}
              >
                Home
              </a>

              <div>
                <button
                  type="button"
                  onClick={() => toggleMobileSection("perf")}
                  aria-expanded={expandedMobileSection === "perf"}
                  aria-controls="portal-mobile-section-perf"
                  style={mobileSectionButtonStyle(
                    isViewInGroup(PORTAL_NAV_SECTION_VIEWS.perf),
                    expandedMobileSection === "perf"
                  )}
                >
                  <span>Performance</span>
                  {renderMobileChevron(expandedMobileSection === "perf")}
                </button>
                {expandedMobileSection === "perf" && (
                  <div id="portal-mobile-section-perf" style={mobileSubListStyle}>
                    <a href={getPortalViewHref("dashboard")} onClick={(e) => handleLinkClick(e, "dashboard")} style={mobileSubItemStyle(activeView === "dashboard")}>
                      Financial year
                    </a>
                    <a href={getPortalViewHref("ytd")} onClick={(e) => handleLinkClick(e, "ytd")} style={mobileSubItemStyle(activeView === "ytd")}>
                      Year-to-date
                    </a>
                    <a href={getPortalViewHref("perfBreakdown")} onClick={(e) => handleLinkClick(e, "perfBreakdown")} style={mobileSubItemStyle(activeView === "perfBreakdown")}>
                      Breakdowns
                    </a>
                  </div>
                )}
              </div>

              {hasCash && (
                <div className={lateRevealClass("hasCash").trim() || undefined}>
                  <button
                    type="button"
                    onClick={() => toggleMobileSection("cash")}
                    aria-expanded={expandedMobileSection === "cash"}
                    aria-controls="portal-mobile-section-cash"
                    style={mobileSectionButtonStyle(
                      isViewInGroup(PORTAL_NAV_SECTION_VIEWS.cash),
                      expandedMobileSection === "cash"
                    )}
                  >
                    <span>Cash</span>
                    {renderMobileChevron(expandedMobileSection === "cash")}
                  </button>
                  {expandedMobileSection === "cash" && (
                    <div id="portal-mobile-section-cash" style={mobileSubListStyle}>
                      <a href={getPortalViewHref("cash")} onClick={(e) => handleLinkClick(e, "cash")} style={mobileSubItemStyle(activeView === "cash")}>
                        Cashflow forecast
                      </a>
                      <a href={getPortalViewHref("cashBreakdown")} onClick={(e) => handleLinkClick(e, "cashBreakdown")} style={mobileSubItemStyle(activeView === "cashBreakdown")}>
                        Breakdowns
                      </a>
                    </div>
                  )}
                </div>
              )}

              <div>
                <button
                  type="button"
                  onClick={() => toggleMobileSection("keyData")}
                  aria-expanded={expandedMobileSection === "keyData"}
                  aria-controls="portal-mobile-section-keyData"
                  style={mobileSectionButtonStyle(
                    isViewInGroup(PORTAL_NAV_SECTION_VIEWS.keyData),
                    expandedMobileSection === "keyData"
                  )}
                >
                  <span>Key data</span>
                  {renderMobileChevron(expandedMobileSection === "keyData")}
                </button>
                {expandedMobileSection === "keyData" && (
                  <div id="portal-mobile-section-keyData" style={mobileSubListStyle}>
                    <a href={getPortalViewHref("jobs")} onClick={(e) => handleLinkClick(e, "jobs")} style={mobileSubItemStyle(activeView === "jobs")}>
                      Jobs
                    </a>
                    <a href={getPortalViewHref("invoices")} onClick={(e) => handleLinkClick(e, "invoices")} style={mobileSubItemStyle(activeView === "invoices")}>
                      Invoices
                    </a>
                    {isPassThroughMode && (
                      <a href={getPortalViewHref("passthrough")} className={lateRevealClass("isPassThroughMode").trim() || undefined} onClick={(e) => handleLinkClick(e, "passthrough")} style={mobileSubItemStyle(activeView === "passthrough")}>
                        Pass-through costs
                      </a>
                    )}
                    <a href={getPortalViewHref("contractors")} onClick={(e) => handleLinkClick(e, "contractors")} style={mobileSubItemStyle(activeView === "contractors")}>
                      Contractors
                    </a>
                    <a href={getPortalViewHref("expenses")} onClick={(e) => handleLinkClick(e, "expenses")} style={mobileSubItemStyle(activeView === "expenses")}>
                      Expenses
                    </a>
                    {!isSeniorRestricted && (
                      <>
                        <a href={getPortalViewHref("salaries")} onClick={(e) => handleLinkClick(e, "salaries")} style={mobileSubItemStyle(activeView === "salaries")}>
                          Salaries
                        </a>
                        {hasCommissions && (
                          <a href={getPortalViewHref("commissions")} className={lateRevealClass("hasCommissions").trim() || undefined} onClick={(e) => handleLinkClick(e, "commissions")} style={mobileSubItemStyle(activeView === "commissions")}>
                            Commissions
                          </a>
                        )}
                      </>
                    )}
                    {hasNBToFindMenu && (
                      <a href={getPortalViewHref("nbtofind")} className={lateRevealClass("hasNBToFindMenu").trim() || undefined} onClick={(e) => handleLinkClick(e, "nbtofind")} style={mobileSubItemStyle(activeView === "nbtofind")}>
                        New business to find
                      </a>
                    )}
                    {hasTaxes && (
                      <a href={getPortalViewHref("taxes")} className={lateRevealClass("hasTaxes").trim() || undefined} onClick={(e) => handleLinkClick(e, "taxes")} style={mobileSubItemStyle(activeView === "taxes")}>
                        Taxes
                      </a>
                    )}
                  </div>
                )}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => toggleMobileSection("analysis")}
                  aria-expanded={expandedMobileSection === "analysis"}
                  aria-controls="portal-mobile-section-analysis"
                  style={mobileSectionButtonStyle(
                    isViewInGroup(PORTAL_NAV_SECTION_VIEWS.analysis),
                    expandedMobileSection === "analysis"
                  )}
                >
                  <span>Analysis</span>
                  {renderMobileChevron(expandedMobileSection === "analysis")}
                </button>
                {expandedMobileSection === "analysis" && (
                  <div id="portal-mobile-section-analysis" style={mobileSubListStyle}>
                    <a href={getPortalViewHref("scenarios")} onClick={(e) => handleLinkClick(e, "scenarios")} style={mobileSubItemStyle(activeView === "scenarios")}>
                      Scenarios
                    </a>
                    {hasLeadSourceAnalysis && (
                      <a href={getPortalViewHref("leadSourceAnalysis")} className={lateRevealClass("hasLeadSourceAnalysis").trim() || undefined} onClick={(e) => handleLinkClick(e, "leadSourceAnalysis")} style={mobileSubItemStyle(activeView === "leadSourceAnalysis")}>
                        Bookings &amp; pipeline
                      </a>
                    )}
                    {hasBudget && (
                      <div className={lateRevealClass("hasBudget").trim() || undefined} style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                        <a href={getPortalViewHref("viewBudget")} onClick={(e) => handleLinkClick(e, "viewBudget")} style={mobileSubItemStyle(activeView === "viewBudget")}>
                          View budget
                        </a>
                        <a href={getPortalViewHref("budgetVariance")} onClick={(e) => handleLinkClick(e, "budgetVariance")} style={mobileSubItemStyle(activeView === "budgetVariance")}>
                          Budget variance
                        </a>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <a
                href={getPortalViewHref("help")}
                onClick={(e) => handleLinkClick(e, "help")}
                style={mobileNavItemStyle(activeView === "help")}
              >
                Help centre
              </a>
            </div>
            )}
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <main style={{ flex: 1, width: "100%", padding: 0 }}>
        <div
          className={`portal-main-content-wrapper${isNativeApp ? " portal-main-has-native-tabs" : ""}`}
          style={{ width: "100%", maxWidth: "1440px", margin: "0 auto", padding: "1.5rem 2rem 6.5rem", boxSizing: "border-box" }}
        >
          {children}
        </div>
      </main>

      {isNativeApp && (
        <nav
          className="portal-native-bottom-tabs"
          aria-label="Primary navigation"
          style={{
            position: "fixed",
            left: 0,
            right: 0,
            bottom: 0,
            zIndex: 999,
            background: "#ffffff",
            borderTop: "1px solid #cbd5e1",
            paddingBottom: "env(safe-area-inset-bottom, 0px)",
            boxShadow: "0 -2px 10px rgba(15, 23, 42, 0.08)",
            display: "flex",
            alignItems: "stretch",
            justifyContent: "space-around",
            minHeight: "54px",
          }}
        >
          {navReady && (
            <div
              className={hadInitialNavReadyRef.current ? undefined : "portal-nav-fade-in"}
              style={{ display: "flex", alignItems: "stretch", justifyContent: "space-around", flex: 1 }}
            >
              <button
                type="button"
                onClick={() => { triggerLightHaptic(); handleNavClick("month"); }}
                style={nativeTabBtnStyle(activeView === "month")}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 10.5L12 3l9 7.5" />
                  <path d="M5 9.5V21h14V9.5" />
                </svg>
                <span>Home</span>
              </button>
              <button
                type="button"
                onClick={() => { triggerLightHaptic(); handleNavClick("dashboard"); }}
                style={nativeTabBtnStyle(isViewInGroup(PORTAL_NAV_SECTION_VIEWS.perf))}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="18" y1="20" x2="18" y2="10" />
                  <line x1="12" y1="20" x2="12" y2="4" />
                  <line x1="6" y1="20" x2="6" y2="14" />
                </svg>
                <span>Performance</span>
              </button>
              {hasCash && (
                <button
                  type="button"
                  onClick={() => { triggerLightHaptic(); handleNavClick("cash"); }}
                  style={nativeTabBtnStyle(isViewInGroup(PORTAL_NAV_SECTION_VIEWS.cash))}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="2" y="6" width="20" height="12" rx="2" />
                    <circle cx="12" cy="12" r="2.5" />
                  </svg>
                  <span>Cash</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => { triggerLightHaptic(); handleNavClick("jobs"); }}
                style={nativeTabBtnStyle(isViewInGroup(PORTAL_NAV_SECTION_VIEWS.keyData))}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <line x1="3" y1="10" x2="21" y2="10" />
                  <line x1="9" y1="10" x2="9" y2="20" />
                </svg>
                <span>Key data</span>
              </button>
              <button
                type="button"
                onClick={() => { triggerLightHaptic(); if (!mobileMenuOpen) captureMenuOpenFlags(); toggleMobileMenu(); }}
                style={nativeTabBtnStyle(mobileMenuOpen)}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="4" y1="7" x2="20" y2="7" />
                  <line x1="4" y1="12" x2="20" y2="12" />
                  <line x1="4" y1="17" x2="20" y2="17" />
                </svg>
                <span>Menu</span>
              </button>
            </div>
          )}
        </nav>
      )}

      {googleSheetModalOpen && (
        <GoogleSheetLinkModal
          isOpen={googleSheetModalOpen}
          onClose={() => {
            setGoogleSheetModalOpen(false);
            setGoogleSheetAutoOpenPicker(false);
          }}
          clientName={clientName}
          clientId={clientId}
          connectedAccount={googleSheetConnectedAccount}
          autoOpenPicker={googleSheetAutoOpenPicker}
          redirectBack={computeRedirectBack()}
          isClientView={true}
          onSuccess={async () => {
            setGoogleSheetAutoOpenPicker(false);
            await onRefreshSetupStatus?.();
            toast.success("Connected Google Sheet successfully.", {
              id: "portal-integration-banner",
              duration: 6000,
            });
          }}
        />
      )}

      {excelModalOpen && (
        <ExcelLinkModal
          isOpen={excelModalOpen}
          onClose={() => setExcelModalOpen(false)}
          clientName={clientName}
          pulseClientId={clientId}
          redirectBack={computeRedirectBack()}
          isClientView={true}
          initialError={oauthEvent?.tool === "excel" && oauthEvent?.status === "error" ? oauthEvent.message : null}
          initialUrl={oauthEvent?.tool === "excel" ? oauthEvent.url : ""}
          onSuccess={async () => {
            await onRefreshSetupStatus?.();
            toast.success("Connected Microsoft Excel successfully.", {
              id: "portal-integration-banner",
              duration: 6000,
            });
          }}
        />
      )}

      {crmPickerModalTool && (
        <CrmSourcePickerModal
          isOpen={Boolean(crmPickerModalTool)}
          onClose={() => setCrmPickerModalTool("")}
          toolKey={crmPickerModalTool}
          clientName={clientName}
          clientId={clientId}
          connectedAccount={crmPickerAccount}
          redirectBack={computeRedirectBack()}
          isClientView={true}
          onSuccess={async () => {
            const label = getToolDisplayName(crmPickerModalTool);
            await onRefreshSetupStatus?.();
            toast.success(`Connected ${label} successfully.`, {
              id: "portal-integration-banner",
              duration: 6000,
            });
          }}
        />
      )}

      {tier2DrawerOpen && (
        <Tier2RefinementDrawer
          isOpen={tier2DrawerOpen}
          isReadOnly={Boolean(user?.isReadOnly)}
          onClose={() => setTier2DrawerOpen(false)}
          clientId={clientId || setupStatus?.clientId || ""}
          clientName={clientName}
          onNavigateView={(viewKey) => onSelectView?.(viewKey)}
          onUpdated={async () => {
            await onRefreshSetupStatus?.();
            onAfterSetupRefined?.();
          }}
        />
      )}

      {/* Responsive Styles Injection */}
      <style jsx global>{`
        @keyframes portalFadeIn {
          from {
            opacity: 0;
            transform: translateY(-1px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        @keyframes portalContentFadeIn {
          from {
            opacity: 0;
          }
          to {
            opacity: 1;
          }
        }
        @keyframes portalNavFadeIn {
          from {
            opacity: 0;
            transform: translateY(-1px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        @keyframes portalDropdownFadeIn {
          from {
            opacity: 0;
            transform: translateY(-3px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        .portal-nav-fade-in {
          animation: portalNavFadeIn 0.32s cubic-bezier(0.22, 1, 0.36, 1) both;
        }
        .portal-nav-item-fade-in {
          animation: portalNavFadeIn 0.3s cubic-bezier(0.22, 1, 0.36, 1) both;
        }
        .portal-dropdown-menu {
          animation: portalDropdownFadeIn 0.16s ease-out;
        }
        @media (prefers-reduced-motion: reduce) {
          .portal-nav-fade-in,
          .portal-nav-item-fade-in,
          .portal-dropdown-menu {
            animation: none !important;
          }
          .portal-nav-dropdown {
            transition: none !important;
          }
        }
        .portal-main-content-wrapper > *:not([data-pulse-skeleton="true"]) {
          animation: portalContentFadeIn 0.22s ease-out;
        }
        .portal-dropdown-item:not(.is-active):hover {
          background-color: rgba(0, 71, 171, 0.1) !important;
          color: #0047AB !important;
        }
        @keyframes portalSpin {
          from {
            transform: rotate(0deg);
          }
          to {
            transform: rotate(360deg);
          }
        }
        @media (max-width: 900px), ((orientation: landscape) and (max-height: 520px) and (max-width: 960px)) {
          .portal-desktop-nav {
            display: none !important;
          }
          .portal-mobile-toggle {
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
          }
        }
        @media (min-width: 901px) and (min-height: 521px), (min-width: 961px) {
          .portal-mobile-toggle {
            display: none !important;
          }
          .portal-native-bottom-tabs {
            display: none !important;
          }
        }
        @media (max-width: 768px) {
          .portal-header-bar-inner {
            padding: 0.5rem 1rem 0.5rem 0.625rem !important;
            gap: 0.5rem !important;
          }
          .portal-brand-logo {
            height: 40px !important;
            margin-left: -5.5px !important;
          }
          .portal-client-selector-btn:disabled {
            padding-left: 6px !important;
            border-left-width: 0 !important;
          }
          .portal-mobile-toggle {
            padding: 4px 0 4px 4px !important;
          }
          .portal-client-title {
            max-width: min(200px, calc(100vw - 150px)) !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            font-size: 13.5px !important;
          }
          .portal-main-content-wrapper {
            padding: 0.75rem 1rem 4.5rem !important;
          }
        }
        @media (orientation: landscape) and (max-height: 600px) {
          .portal-header-bar-inner {
            padding-left: max(2.25rem, calc(env(safe-area-inset-left, 0px) + 1rem)) !important;
            padding-right: max(2.25rem, calc(env(safe-area-inset-right, 0px) + 1rem)) !important;
            gap: 0.65rem !important;
          }
          .portal-brand-logo {
            height: 36px !important;
          }
          .portal-client-title {
            max-width: min(460px, calc(100vw - 180px)) !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            font-size: 0.85rem !important;
          }
          .portal-main-content-wrapper {
            padding-left: max(2.25rem, calc(env(safe-area-inset-left, 0px) + 1rem)) !important;
            padding-right: max(2.25rem, calc(env(safe-area-inset-right, 0px) + 1rem)) !important;
          }
        }
        @media (max-width: 900px) {
          .portal-main-content-wrapper.portal-main-has-native-tabs {
            padding-bottom: calc(6.75rem + env(safe-area-inset-bottom, 0px)) !important;
          }
        }
        @media (orientation: landscape) and (max-height: 520px) {
          .portal-native-bottom-tabs {
            display: none !important;
          }
          .portal-main-content-wrapper.portal-main-has-native-tabs {
            padding-bottom: calc(2.5rem + env(safe-area-inset-bottom, 0px)) !important;
          }
        }
      `}</style>
      {accountSecurityOpen && (
        <AccountSecurityModal
          isOpen={accountSecurityOpen}
          onClose={() => setAccountSecurityOpen(false)}
          user={user}
        />
      )}
    </div>
  );
}
