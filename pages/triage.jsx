import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import Head from "next/head";
import { useRouter } from "next/router";
import Spinner from "../components/Spinner";
import { MonthViewSkeleton, PmaHomeSkeleton, PmaAlertsSkeleton, PmaActivitySkeleton, PmaTasksSkeleton, PmaInvoicesTableSkeleton, PmaJobsTableSkeleton, PmaOutgoingsTableSkeleton, PmaSalariesSkeleton, PmaExpensesTableSkeleton, PmaNBToFindSkeleton, PmaVatSkeleton, PmaIntegrationsSkeleton, PmaSetupOverviewSkeleton, PmaBudgetSkeleton, PmaCashSkeleton, PmaViewsSkeleton } from "../components/Skeleton";
import TruncatedCode from "../components/TruncatedCode";
import NavShell from "../components/NavShell";
import PmaQuickSumBar from "../components/PmaQuickSumBar";
import PortalShell from "../components/portal/PortalShell";
import ErrorBoundary from "../components/ErrorBoundary";
import dynamic from "next/dynamic";
import { calculateIntegrationsAttentionCount } from "../utils/integrationsBadge";
import { getPmaPageTitle, VALID_PMA_EOM_SUBVIEWS } from "../utils/pmaPageTitle";
import { invalidateAllControlPlaneBrowserCaches } from "../utils/pmaControlPlaneCache";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import { sanitizeAuthReturnTo } from "../utils/portalUrlState";

// Core initial views loaded statically for instant render
import ClientSelectionView from "../components/ClientSelectionView";
import HomeView from "../components/HomeView";
import AuthGateView from "../components/AuthGateView";

// Secondary views code-split via next/dynamic to reduce PMA bundle size
const AlertSelectionView = dynamic(() => import("../components/AlertSelectionView"), { ssr: false, loading: () => <PmaAlertsSkeleton /> });
const TriageAnalysisView = dynamic(() => import("../components/TriageAnalysisView"), { ssr: false, loading: () => <PmaAlertsSkeleton /> });
const InvoicesView = dynamic(() => import("../components/InvoicesView"), { ssr: false, loading: () => <PmaInvoicesTableSkeleton standalone /> });
const OutgoingsView = dynamic(() => import("../components/OutgoingsView"), { ssr: false, loading: () => <PmaOutgoingsTableSkeleton standalone /> });
const AlertUnassignedModalHost = dynamic(() => import("../components/inbox/AlertUnassignedModalHost"), { ssr: false });
const JobsView = dynamic(() => import("../components/JobsView"), { ssr: false, loading: () => <PmaJobsTableSkeleton standalone /> });
const SalariesView = dynamic(() => import("../components/SalariesView"), { ssr: false, loading: () => <PmaSalariesSkeleton standalone /> });
const CommissionsView = dynamic(() => import("../components/CommissionsView"), { ssr: false, loading: () => <PmaExpensesTableSkeleton standalone title="Commissions" /> });
const ExpensesView = dynamic(() => import("../components/ExpensesView"), { ssr: false, loading: () => <PmaExpensesTableSkeleton standalone title="Expenses" /> });
const NBToFindView = dynamic(() => import("../components/NBToFindView"), { ssr: false, loading: () => <PmaNBToFindSkeleton standalone /> });
const BudgetView = dynamic(() => import("../components/BudgetView"), { ssr: false, loading: () => <PmaBudgetSkeleton standalone title="Budget" /> });
const CashEditView = dynamic(() => import("../components/CashEditView"), { ssr: false, loading: () => <PmaCashSkeleton standalone showKpis={false} containerVariant="standard" title="Cash" /> });
const CashView = dynamic(() => import("../components/CashView"), { ssr: false, loading: () => <PmaCashSkeleton standalone showKpis={true} containerVariant="compact1400" title="Cashflow forecast" /> });
const VATView = dynamic(() => import("../components/VATView"), { ssr: false, loading: () => <PmaVatSkeleton standalone /> });
const Year0EditView = dynamic(() => import("../components/Year0EditView"), { ssr: false, loading: () => <PmaBudgetSkeleton standalone title="Year 0" paddingBottom="60px" /> });
const ViewsScreen = dynamic(() => import("../components/ViewsScreen"), { ssr: false, loading: () => <PmaViewsSkeleton /> });
const AppLogView = dynamic(() => import("../components/AppLogView"), { loading: () => <PmaActivitySkeleton /> });
const ActivityView = dynamic(() => import("../components/ActivityView"), { loading: () => <PmaActivitySkeleton /> });
const IgnoredAlertsView = dynamic(() => import("../components/IgnoredAlertsView"), { loading: () => <PmaAlertsSkeleton /> });
import AlertsTopTabBar from "../components/alerts/AlertsTopTabBar";
const SnoozedAlertsTabView = dynamic(() => import("../components/alerts/SnoozedAlertsTabView"), { ssr: false, loading: () => <PmaAlertsSkeleton /> });
const ActionedAlertsTabView = dynamic(() => import("../components/alerts/ActionedAlertsTabView"), { ssr: false, loading: () => <PmaAlertsSkeleton /> });
const SnoozeAlertModal = dynamic(() => import("../components/alerts/SnoozeAlertModal"), { ssr: false });
const AlertNotesModal = dynamic(() => import("../components/alerts/AlertNotesModal"), { ssr: false });
const ClientNotesView = dynamic(() => import("../components/ClientNotesView"), { loading: () => <PmaTasksSkeleton standalone /> });
const ToolsView = dynamic(() => import("../components/ToolsView"), { loading: () => <PmaSetupOverviewSkeleton standalone /> });
const SettingsView = dynamic(() => import("../components/SettingsView"), { loading: () => <PmaSetupOverviewSkeleton standalone /> });
const CrossCheckView = dynamic(() => import("../components/CrossCheckView"), { ssr: false, loading: () => <PmaSetupOverviewSkeleton standalone /> });
const ClientTasksView = dynamic(() => import("../components/ClientTasksView"), { ssr: false, loading: () => <PmaSetupOverviewSkeleton standalone /> });
const DemoClientsView = dynamic(() => import("../components/DemoClientsView"), { ssr: false, loading: () => <PmaSetupOverviewSkeleton standalone /> });
const DbView = dynamic(() => import("../components/DbView"), { loading: () => <PmaSetupOverviewSkeleton standalone /> });
const IntegrationsView = dynamic(() => import("../components/IntegrationsView"), { loading: () => <PmaIntegrationsSkeleton /> });
const SetupView = dynamic(() => import("../components/SetupView"), { loading: () => <PmaSetupOverviewSkeleton standalone /> });
const PmaHelpCentreView = dynamic(() => import("../components/help/PmaHelpCentreView"), { loading: () => <PmaSetupOverviewSkeleton standalone /> });
import { PmaHelpProvider } from "../contexts/PmaHelpContext";
import { useAuth } from "../hooks/useAuth";
import { useOverview } from "../hooks/useOverview";
import { TaskProvider, useTasks } from "../contexts/TaskContext";
import { TriageProvider } from "../contexts/TriageContext";
import { useIgnoredAlerts } from "../hooks/useIgnoredAlerts";
import { styles, injectGlobalStyles } from "../utils/styles";
import {
  getAlertSummary,
  PROACTIVE_TYPE_LABELS,
  getFlagName,
  ADMIN_ONLY_FLAG_KEYS,
  ADMIN_ONLY_PROACTIVE_TYPES,
  isUserAuthorizedForClient,
  computeClientVisibleAlertCount,
  redactIntegrationsStatusForUser,
} from "../utils/helpers";
import { stripRawSheetFieldsFromClient } from "../utils/sanitizeSpreadsheetTerms";
import { readScopedLocalCache, writeScopedLocalCache } from "../utils/pmaClientCacheStore";

function isSysAdminUser_(u) {
  return Boolean(u && !u.isReadOnly && (u.isAdmin || u.role === "Admin"));
}

function stripRawSheetFieldsFromClient_(c) {
  return stripRawSheetFieldsFromClient(c);
}
import { AppGlobalsProvider, useAppGlobals } from "../hooks/useAppGlobals";
import { useTriageEngine } from "../hooks/useTriageEngine";

// Inject global styles into the document head
injectGlobalStyles();

export default function TriageSystem({
  onBack,
  initialNav,
  initialUser = null,
  initialClients = [],
  initialIntegrations = null,
  initialExecutionControls = null,
  initialAlertSummary = null,
  initialQuery = null,
  initialResetToken = "",
}) {
  return (
    <TriageSystemWithGlobals
      onBack={onBack}
      initialNav={initialNav}
      initialUser={initialUser}
      initialClients={initialClients}
      initialIntegrations={initialIntegrations}
      initialExecutionControls={initialExecutionControls}
      initialAlertSummary={initialAlertSummary}
      initialQuery={initialQuery}
      initialResetToken={initialResetToken}
    />
  );
}

function TriageSystemWithGlobals({
  onBack,
  initialNav,
  initialUser = null,
  initialClients = [],
  initialIntegrations = null,
  initialExecutionControls = null,
  initialAlertSummary = null,
  initialQuery = null,
  initialResetToken = "",
}) {
  const appGlobals = useAppGlobals();
  return (
    <TaskProvider managedClient={appGlobals.managedClient}>
      <TriageSystemContent
        onBack={onBack}
        appGlobals={appGlobals}
        initialNav={initialNav}
        initialUser={initialUser}
        initialClients={initialClients}
        initialIntegrations={initialIntegrations}
        initialExecutionControls={initialExecutionControls}
        initialAlertSummary={initialAlertSummary}
        initialQuery={initialQuery}
        initialResetToken={initialResetToken}
      />
    </TaskProvider>
  );
}

function TriageSystemContent({
  onBack,
  appGlobals,
  initialNav,
  initialUser = null,
  initialClients = [],
  initialIntegrations = null,
  initialExecutionControls = null,
  initialAlertSummary = null,
  initialQuery = null,
  initialResetToken = "",
}) {
  const {
    assignedAppIds, setAssignedAppIds,
    assignedByClient, setAssignedByClient, addAssignedAppId,
    outgoingsPullPendingRef, allClientsMap, setAllClientsMap,
    managedClient, setManagedClient, preloadClientData, invalidateCachedClientData, setUser
  } = appGlobals;


  const [hasMounted, setHasMounted] = useState(false);
  useEffect(() => { setHasMounted(true); }, []);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  const pmaQuickSumScopeRef = useRef(null);

  const auth = useAuth(initialUser, initialResetToken);
  const {
    isAuthenticated, authChecking, user, logout
  } = auth;
  useEffect(() => {
    setUser?.(user || null);
  }, [user, setUser]);
  // Only Admin is an internal staff role able to see all clients (never when in read-only OTP mode)
  const isAdmin = !user?.isReadOnly && !!(user?.isAdmin || user?.role === "Admin");
  const isPulseOnly = Boolean(
    user && (user.isReadOnly || user.authProvider === "EmailOTP" || user.role === "ClientUser" || user.role === "Senior (Restricted)" || user.isSenior || (!isAdmin && user.role !== "ClientManager"))
  );

  // If ClientUser, Senior (Restricted), or Read-Only (OTP) lands on PMA, redirect immediately to Pulse
  useEffect(() => {
    if (!authChecking && isAuthenticated && (isPulseOnly || user?.isReadOnly)) {
      if (router?.replace) {
        router.replace("/pulse");
      } else {
        window.location.href = "/pulse";
      }
    }
  }, [authChecking, isAuthenticated, isPulseOnly, user?.isReadOnly, router]);

  const [screen, setScreen] = useState("initial");
  const [activeNav, setActiveNav] = useState(() => {
    const normalizeNav = (n) => (n === "vat" ? "taxes" : n === "tasks" ? "alerts" : n === "retainers" ? "jobs" : n === "contractors" ? "outgoings" : n === "client-tasks" ? "clientTasks" : n === "demo-clients" ? "demoClients" : n === "clientSettings" ? "settings" : n);
    if (initialNav) {
      if (initialNav === "alerts" && typeof window !== "undefined") {
        const t = new URLSearchParams(window.location.search).get("tab") || "";
        if (t === "overdue" || t === "stale") return "home";
      }
      return normalizeNav(initialNav);
    }
    if (initialQuery && typeof initialQuery === "object") {
      if (initialQuery.integration) return "integrations";
      if (initialQuery.nav === "alerts" && (initialQuery.tab === "overdue" || initialQuery.tab === "stale")) {
        return "home";
      }
      if (initialQuery.nav === "views" && initialQuery.tab === "budgetOverview") {
        return "budget";
      }
      if (initialQuery.nav) return normalizeNav(initialQuery.nav);
      return "home";
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      if (p.get("integration")) return "integrations";
      const navParam = p.get("nav");
      const tabParam = p.get("tab") || "";
      const path = window.location.pathname.toLowerCase();
      if ((navParam === "alerts" || path.includes("/alerts")) && (tabParam === "overdue" || tabParam === "stale")) {
        return "home";
      }
      if (navParam === "views" && tabParam === "budgetOverview") {
        return "budget";
      }
      if (navParam) return normalizeNav(navParam);
      if (path.includes("/alerts")) return "alerts";
    }
    return "home";
  });
  const [eomSubView, setEomSubView] = useState(() => {
    if (initialQuery && typeof initialQuery === "object") {
      const sub = initialQuery.subview;
      return sub && VALID_PMA_EOM_SUBVIEWS.has(sub) ? sub : "overview";
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const sub = p.get("subview");
      if (sub && VALID_PMA_EOM_SUBVIEWS.has(sub)) return sub;
    }
    return "overview";
  });
  const [setupEditingProcess, setSetupEditingProcess] = useState(() => {
    if (initialQuery && typeof initialQuery === "object") {
      return initialQuery.action === "edit-process" || initialQuery.mode === "edit-process";
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("action") === "edit-process" || p.get("mode") === "edit-process";
    }
    return false;
  });
  const VALID_ALERTS_TABS = useMemo(() => new Set(["alerts", "snoozed", "actioned", "ignored"]), []);
  const [alertsTab, setAlertsTab] = useState(() => {
    const allowedTabs = ["alerts", "snoozed", "actioned", "ignored"];
    if (initialQuery && typeof initialQuery === "object") {
      if (initialQuery.nav === "tasks") {
        return initialQuery.filter === "resolved" ? "actioned" : "snoozed";
      }
      if (initialQuery.tab && allowedTabs.includes(String(initialQuery.tab))) {
        return String(initialQuery.tab);
      }
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      if (p.get("nav") === "tasks") {
        return p.get("filter") === "resolved" ? "actioned" : "snoozed";
      }
      const t = p.get("tab") || "";
      if (allowedTabs.includes(t) && (window.location.pathname.toLowerCase().includes("/alerts") || p.get("nav") === "alerts")) {
        return t;
      }
    }
    return "alerts";
  });
  useEffect(() => {
    if (!authChecking && isAuthenticated && !isAdmin && (activeNav === "db" || activeNav === "crosscheck" || activeNav === "clientTasks" || activeNav === "demoClients")) {
      setActiveNav("home");
    }
  }, [authChecking, isAuthenticated, isAdmin, activeNav]);
  useEffect(() => {
    if (!authChecking && isAuthenticated && !isAdmin && (eomSubView === "reporting" || eomSubView === "time")) {
      setEomSubView("overview");
    }
  }, [authChecking, isAuthenticated, isAdmin, eomSubView]);
  useEffect(() => {
    if (activeNav === "alerts") {
      window.scrollTo(0, 0);
    }
  }, [screen, activeNav]);
  const [setupClientName, setSetupClientName] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("client") || "";
    }
    return "";
  });
  const [settingsClientName, setSettingsClientName] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("client") || "";
    }
    return "";
  });
  const [dbClientName, setDbClientName] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("client") || "";
    }
    return "";
  });
  const [crossCheckClientName, setCrossCheckClientName] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("client") || "";
    }
    return "";
  });
  const [crossCheckMonth, setCrossCheckMonth] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("month") || "";
    }
    return "";
  });
  const [clientTasksClientName, setClientTasksClientName] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("client") || "";
    }
    return "";
  });
  const [notesInitialId, setNotesInitialId] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("noteId") || "";
    }
    return "";
  });
  const [pmaNotesCount, setPmaNotesCount] = useState(0);
  const [settingsSection, setSettingsSection] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("section") || "main";
    }
    return "main";
  });
  const [settingsSubsection, setSettingsSubsection] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      return p.get("subsection") || "";
    }
    return "";
  });
  const [settingsModeOverride, setSettingsModeOverride] = useState("");
  const [activeSettingsMode, setActiveSettingsMode] = useState("client");
  const [pendingSettingHighlightId, setPendingSettingHighlightId] = useState("");
  const [helpArticleId, setHelpArticleId] = useState(() => {
    if (typeof window !== "undefined") {
      return new URLSearchParams(window.location.search).get("article") || "";
    }
    return "";
  });
  const [helpCategory, setHelpCategory] = useState(() => {
    if (typeof window !== "undefined") {
      return new URLSearchParams(window.location.search).get("category") || "";
    }
    return "";
  });
  const lastHandledAsPathRef = useRef(typeof window !== "undefined" ? window.location.pathname + window.location.search : "");

  // Watch router query changes for client-side Link navigations (e.g. <Link href="/pma?nav=settings...">)
  useEffect(() => {
    if (!router?.isReady) return;
    const asPath = router.asPath || "";
    // Only process if the router asPath is different from what we last handled/synchronized
    if (asPath && asPath === lastHandledAsPathRef.current) return;
    if (asPath) lastHandledAsPathRef.current = asPath;

    const query = router.query;
    if (query.integration) {
      setActiveNav("integrations");
    } else if (query.nav && typeof query.nav === "string") {
      if (query.nav === "tasks") {
        setActiveNav("alerts");
        setAlertsTab(query.filter === "resolved" ? "actioned" : "snoozed");
      } else if (query.nav === "alerts" && (query.tab === "overdue" || query.tab === "stale")) {
        setActiveNav("home");
        setAlertsTab("alerts");
      } else if (query.nav === "views" && query.tab === "budgetOverview") {
        setActiveNav("budget");
        setActiveViewTab("fyPerformance");
      } else if (query.nav === "retainers") {
        setActiveNav("jobs");
        setJobsDeepLink({
          filter: "",
          type: "retainer",
          mode: typeof query.mode === "string" ? query.mode : "",
          seq: Date.now(),
        });
      } else {
        setActiveNav(query.nav === "vat" ? "taxes" : query.nav === "contractors" ? "outgoings" : query.nav === "client-tasks" ? "clientTasks" : query.nav === "demo-clients" ? "demoClients" : query.nav);
        if ((query.nav === "alerts" || asPath.toLowerCase().includes("/alerts")) && typeof query.tab === "string" && VALID_ALERTS_TABS.has(query.tab)) {
          setAlertsTab(query.tab);
        }
        if (query.nav === "invoices") {
          setInvoicesDeepLink({
            subtab: query.subtab === "byInvoiceNo" || query.subtab === "byJob" ? query.subtab : "",
            filter: typeof query.filter === "string" ? query.filter : "",
            seq: Date.now(),
          });
        } else if (query.nav === "jobs") {
          setJobsDeepLink({
            filter: typeof query.filter === "string" ? query.filter : "",
            type: typeof query.type === "string" ? query.type : "",
            mode: typeof query.mode === "string" ? query.mode : "",
            seq: Date.now(),
          });
        }
      }
    }
    if (query.client && typeof query.client === "string") {
      setSetupClientName(query.client);
      setSettingsClientName(query.client);
      setDbClientName(query.client);
      setCrossCheckClientName(query.client);
      setClientTasksClientName(query.client);
      if (query.nav === "alerts" || asPath.toLowerCase().includes("/alerts")) {
        deepLinkAlertsClientRef.current = query.client;
      }
    }
    if (query.month && typeof query.month === "string") {
      setCrossCheckMonth(query.month);
    } else if (asPath && !asPath.includes("month=")) {
      setCrossCheckMonth("");
    }
    if (query.section && typeof query.section === "string") {
      setSettingsSection(query.section);
    }
    if (query.subsection && typeof query.subsection === "string") {
      setSettingsSubsection(query.subsection);
    } else if (asPath && !asPath.includes("subsection=")) {
      setSettingsSubsection("");
    }
    if (typeof query.article === "string") {
      setHelpArticleId(query.article);
    } else if (asPath && !asPath.includes("article=")) {
      setHelpArticleId("");
    }
    if (typeof query.category === "string") {
      setHelpCategory(query.category);
    } else if (asPath && !asPath.includes("category=")) {
      setHelpCategory("");
    }
    if (query.noteId && typeof query.noteId === "string") {
      setNotesInitialId(query.noteId);
    }
    if (query.tab && typeof query.tab === "string" && query.nav === "views") {
      setActiveViewTab(query.tab === "budgetOverview" ? "fyPerformance" : query.tab);
    }
    if (query.subview && typeof query.subview === "string" && VALID_PMA_EOM_SUBVIEWS.has(query.subview)) {
      setEomSubView(query.subview);
    } else if (asPath && !asPath.includes("subview=")) {
      setEomSubView("overview");
    }
    if (query.action === "edit-process" || query.mode === "edit-process") {
      setSetupEditingProcess(true);
    } else if (asPath && !asPath.includes("action=edit-process") && !asPath.includes("mode=edit-process")) {
      setSetupEditingProcess(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router?.isReady, router?.asPath]);
  const [invoicesInitialClient, setInvoicesInitialClient] = useState(null);
  const [outgoingsInitialClient, setOutgoingsInitialClient] = useState(null);
  const [editStickyClient, setEditStickyClient] = useState(null);
  const [viewsStickyClient, setViewsStickyClient] = useState(null);
  const [invoicesDeepLink, setInvoicesDeepLink] = useState(() => {
    if (initialQuery && typeof initialQuery === "object" && initialQuery.nav === "invoices") {
      const sub = initialQuery.subtab;
      return {
        subtab: sub === "byInvoiceNo" || sub === "byJob" ? sub : "",
        filter: typeof initialQuery.filter === "string" ? initialQuery.filter : "",
        seq: 0,
      };
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      if (p.get("nav") === "invoices") {
        const sub = p.get("subtab") || "";
        return {
          subtab: sub === "byInvoiceNo" || sub === "byJob" ? sub : "",
          filter: p.get("filter") || "",
          seq: 0,
        };
      }
    }
    return { subtab: "", filter: "", seq: 0 };
  });
  const [jobsDeepLink, setJobsDeepLink] = useState(() => {
    if (initialQuery && typeof initialQuery === "object" && initialQuery.nav === "retainers") {
      return {
        filter: "",
        type: "retainer",
        mode: typeof initialQuery.mode === "string" ? initialQuery.mode : "",
        seq: 0,
      };
    }
    if (initialQuery && typeof initialQuery === "object" && initialQuery.nav === "jobs") {
      return {
        filter: typeof initialQuery.filter === "string" ? initialQuery.filter : "",
        type: typeof initialQuery.type === "string" ? initialQuery.type : "",
        mode: typeof initialQuery.mode === "string" ? initialQuery.mode : "",
        seq: 0,
      };
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      if (p.get("nav") === "retainers") {
        return {
          filter: "",
          type: "retainer",
          mode: p.get("mode") || "",
          seq: 0,
        };
      }
      if (p.get("nav") === "jobs") {
        return {
          filter: p.get("filter") || "",
          type: p.get("type") || "",
          mode: p.get("mode") || "",
          seq: 0,
        };
      }
    }
    return { filter: "", type: "", mode: "", seq: 0 };
  });
  const [activeViewTab, setActiveViewTab] = useState(() => {
    if (initialQuery && typeof initialQuery === "object") {
      return initialQuery.tab === "budgetOverview" ? "fyPerformance" : (initialQuery.tab || "fyPerformance");
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const t = p.get("tab") || "fyPerformance";
      return t === "budgetOverview" ? "fyPerformance" : t;
    }
    return "fyPerformance";
  });
  const [alertAssignOverlay, setAlertAssignOverlay] = useState(null); // { mode: "invoices" | "outgoings", client }
  const [overlayViewport, setOverlayViewport] = useState(null); // { height, offsetTop } on mobile visualViewport

  const EDIT_NAV_KEYS = useMemo(
    () => new Set(["jobs", "outgoings", "passthrough", "invoices", "salaries", "commissions", "expenses", "nbtofind", "budget", "cash", "taxes", "vat"]),
    []
  );

  useEffect(() => {
    if (!EDIT_NAV_KEYS.has(activeNav)) {
      setEditStickyClient(null);
      setInvoicesInitialClient(null);
      setOutgoingsInitialClient(null);
    }
    if (activeNav !== "invoices") {
      setInvoicesDeepLink({ subtab: "", filter: "", seq: 0 });
    }
    if (activeNav !== "jobs") {
      setJobsDeepLink({ filter: "", type: "", mode: "", seq: 0 });
    }
    if (activeNav !== "views") {
      setViewsStickyClient(null);
    }
    if (activeNav !== "alerts") {
      setAlertAssignOverlay(null);
    }
    if (activeNav !== "setup") {
      setSetupEditingProcess(false);
    }
  }, [activeNav, EDIT_NAV_KEYS]);

  useEffect(() => {
    if (activeNav === "alerts" && screen === "ignoredAlerts" && !isAdmin) {
      setScreen("clientSelection");
    }
  }, [activeNav, screen, isAdmin, setScreen]);

  useEffect(() => {
    if (!alertAssignOverlay) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [alertAssignOverlay]);

  useEffect(() => {
    if (!alertAssignOverlay || typeof window === "undefined") {
      setOverlayViewport(null);
      return;
    }
    const syncViewport = () => {
      if (window.innerWidth > 768) {
        setOverlayViewport(null);
        return;
      }
      const vv = window.visualViewport;
      if (vv) {
        setOverlayViewport({
          height: Math.max(240, Math.round(vv.height)),
          offsetTop: Math.max(0, Math.round(vv.offsetTop)),
        });
      } else {
        setOverlayViewport({
          height: Math.max(240, Math.round(window.innerHeight)),
          offsetTop: 0,
        });
      }
    };
    syncViewport();
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener("resize", syncViewport);
      vv.addEventListener("scroll", syncViewport);
    }
    window.addEventListener("resize", syncViewport);
    return () => {
      if (vv) {
        vv.removeEventListener("resize", syncViewport);
        vv.removeEventListener("scroll", syncViewport);
      }
      window.removeEventListener("resize", syncViewport);
    };
  }, [alertAssignOverlay]);

  const resolveFullClient = (client) => {
    if (!client) return null;
    const targetName = String(client.clientName || client.name || "").trim().toLowerCase();
    const matchOutgoings = (allOutgoingsClients || []).find(
      c => String(c.clientName || "").trim().toLowerCase() === targetName && c.clientId
    );
    const matchFlags = (triageEngine.clientsWithFlags || []).find(
      c => String(c.clientName || "").trim().toLowerCase() === targetName
    );
    const matchMap = allClientsMap?.[client.clientName] ||
      Object.values(allClientsMap || {}).find(c => String(c.clientName || "").trim().toLowerCase() === targetName);
    return {
      ...(matchMap || {}),
      ...(matchFlags || {}),
      ...(matchOutgoings || {}),
      ...client,
      clientId: client.clientId || matchOutgoings?.clientId || matchFlags?.clientId || matchMap?.clientId || "",
      clientName: client.clientName || matchOutgoings?.clientName || matchFlags?.clientName || matchMap?.clientName || client.name || "",
    };
  };

  const handleNavInvoicesForClient = (client) => {
    loadClients();
    const resolved = resolveFullClient(client);
    setAlertAssignOverlay({ mode: "invoices", client: resolved });
  };

  const handleNavOutgoingsForClient = (client) => {
    loadClients();
    const resolved = resolveFullClient(client);
    setAlertAssignOverlay({ mode: "outgoings", client: resolved });
  };

  const handleNavPassThroughForClient = (client) => {
    loadClients();
    const resolved = resolveFullClient(client);
    setAlertAssignOverlay({ mode: "passthrough", client: resolved });
  };

  const {
    snoozedTaskCount,
    openSnoozeModal,
    existingTaskBanner,
    setExistingTaskBanner,
    refreshTaskCount,
  } = useTasks();

  const [snoozedRefreshKey, setSnoozedRefreshKey] = useState(0);
  const [lastUpdatedSnooze, setLastUpdatedSnooze] = useState(null);

  const triageEngine = useTriageEngine({
    screen, setScreen, activeNav, assignedAppIds,
    assignedByClient, addAssignedAppId, existingTaskBanner, setExistingTaskBanner, allClientsMap, isLoading, setIsLoading,
    error, setError, setBulkMode: () => { }, setBulkSelected: () => { },
    user,
    invalidateCachedClientData,
    onRefreshTasks: refreshTaskCount,
    initialAlertSummary,
    initialExecutionControls,
  });

  const {
    sessionId, selectedClient, clientAlerts, proactiveAlerts,
    liveAlertCount, startTriage, acceptError, setAcceptError,
    reloadFromCache
  } = triageEngine;

  const [executionControls, setExecutionControls] = useState(
    () => initialExecutionControls || { automationsEnabled: true, alertSweepsEnabled: true }
  );
  const [savingExecutionControl, setSavingExecutionControl] = useState(null);
  const [executionControlsError, setExecutionControlsError] = useState("");

  useEffect(() => {
    if (!isAdmin || savingExecutionControl) return;
    const gc = triageEngine.systemHealth?.globalControls;
    if (gc && typeof gc === "object") {
      setExecutionControls((prev) => {
        const nextAuto = gc.automationsEnabled !== false;
        const nextSweeps = gc.alertSweepsEnabled !== false;
        if (
          prev &&
          prev.automationsEnabled === nextAuto &&
          prev.alertSweepsEnabled === nextSweeps &&
          prev.updatedAt === (gc.updatedAt || null)
        ) {
          return prev;
        }
        return { ...gc, automationsEnabled: nextAuto, alertSweepsEnabled: nextSweeps };
      });
    }
  }, [isAdmin, savingExecutionControl, triageEngine.systemHealth?.globalControls]);

  useEffect(() => {
    if (!isAuthenticated || authChecking || !isAdmin || activeNav !== "home") return;
    let isMounted = true;
    fetch("/api/pma/execution-controls")
      .then((res) => res.json())
      .then((data) => {
        if (isMounted && data?.success && data.controls) {
          setExecutionControls(data.controls);
        }
      })
      .catch(() => { });
    return () => {
      isMounted = false;
    };
  }, [isAuthenticated, authChecking, isAdmin, activeNav]);

  const handleToggleExecutionControl = useCallback(async (controlKey, nextEnabled) => {
    if (!isAdmin || savingExecutionControl) return;
    const fieldName =
      controlKey === "automations"
        ? "automationsEnabled"
        : controlKey === "alertSweeps"
          ? "alertSweepsEnabled"
          : null;
    if (!fieldName) return;

    const prevControls = executionControls;
    setExecutionControlsError("");
    setSavingExecutionControl(controlKey);
    setExecutionControls((prev) => ({
      ...(prev || { automationsEnabled: true, alertSweepsEnabled: true }),
      [fieldName]: Boolean(nextEnabled),
    }));

    try {
      const res = await fetch("/api/pma/execution-controls", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [fieldName]: Boolean(nextEnabled) }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update global setting.");
      }
      if (data.controls) {
        setExecutionControls(data.controls);
      }
      if (data.systemHealth) {
        triageEngine.setSystemHealth?.(data.systemHealth);
      }
    } catch (err) {
      setExecutionControls(prevControls);
      setExecutionControlsError(err.message || "Failed to update global setting.");
    } finally {
      setSavingExecutionControl(null);
    }
  }, [isAdmin, savingExecutionControl, executionControls, triageEngine]);


  const authorizedProactiveCount = useMemo(() => {
    return (proactiveAlerts || []).filter(
      a => isUserAuthorizedForClient(user, a.clientName) && (isAdmin || !ADMIN_ONLY_PROACTIVE_TYPES.has(a.alertType))
    ).length;
  }, [proactiveAlerts, user, isAdmin]);

  const currentLiveAlertCount = liveAlertCount + authorizedProactiveCount;
  const showAlertCounts = Boolean(triageEngine.alertsCountReady || triageEngine.triageComplete);

  const [integrationsRawData, setIntegrationsRawData] = useState(() => {
    if (initialIntegrations && Array.isArray(initialIntegrations.allClients) && initialIntegrations.allClients.length > 0) {
      return initialIntegrations;
    }
    const cached = readScopedLocalCache("pulse_cached_integrations_data", user);
    if (cached && typeof cached === "object") {
      return redactIntegrationsStatusForUser(cached, user, { allowPmaDetails: true });
    }
    return { allClients: [], sharedXero: null };
  });

  const [cachedIntegrationsAttentionCount, setCachedIntegrationsAttentionCount] = useState(() => {
    const stored = readScopedLocalCache("pulse_cached_integrations_badge", user);
    const parsed = stored != null ? parseInt(String(stored), 10) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  });

  const fetchIntegrationsStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/integrations/status?all=true");
      const data = await res.json();
      if (data.success && Array.isArray(data.allClients)) {
        const payload = { allClients: data.allClients, sharedXero: data.sharedXero || null };
        setIntegrationsRawData(payload);
        writeScopedLocalCache("pulse_cached_integrations_data", userRef.current, payload);
      }
    } catch (e) {
      console.warn("triage: failed to fetch integration statuses for badge", e);
    }
  }, []);

  const handleIntegrationsStatusRefresh = useCallback((payload) => {
    setIntegrationsRawData(payload);
    writeScopedLocalCache("pulse_cached_integrations_data", userRef.current, payload);
  }, []);

  useEffect(() => {
    if (initialIntegrations && Array.isArray(initialIntegrations.allClients) && initialIntegrations.allClients.length > 0) {
      writeScopedLocalCache("pulse_cached_integrations_data", user, initialIntegrations);
      return;
    }
    if (isAuthenticated && user?.email) {
      fetchIntegrationsStatus();
    }
  }, [isAuthenticated, user, user?.email, fetchIntegrationsStatus, initialIntegrations]);

  const integrationsAttentionCount = useMemo(() => {
    if (!integrationsRawData?.allClients?.length) {
      return cachedIntegrationsAttentionCount;
    }
    const count = calculateIntegrationsAttentionCount(
      integrationsRawData.allClients,
      integrationsRawData.sharedXero,
      managedClient?.clientName
    );
    if (typeof window !== "undefined" && !managedClient) {
      writeScopedLocalCache("pulse_cached_integrations_badge", user, count);
    }
    return count;
  }, [integrationsRawData, managedClient, cachedIntegrationsAttentionCount, user]);

  const managedClientAlertCount = useMemo(() => {
    if (!managedClient?.clientName) return null;
    const targetName = managedClient.clientName.toLowerCase();
    const ACTIONABLE_FLAG_KEYS_SET = new Set([
      "invoiceDashboardDiscr", "contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr",
      "crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr",
    ]);
    const EXPENSE_TYPES = new Set(["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr"]);
    const INVOICE_TYPES = new Set(["invoiceDashboardDiscr"]);

    const client = (triageEngine.clientsWithFlags || []).find(
      c => (c.clientName || "").toLowerCase() === targetName
    );

    const flagCount = client
      ? computeClientVisibleAlertCount(client, {
          assignedByClient,
          assignedAppIds,
          isAdmin,
          adminOnlyFlagKeys: ADMIN_ONLY_FLAG_KEYS,
        })
      : 0;

    const proactiveCount = (proactiveAlerts || []).filter(
      a => (a.clientName || "").toLowerCase() === targetName && (isAdmin || !ADMIN_ONLY_PROACTIVE_TYPES.has(a.alertType))
    ).length;

    return flagCount + proactiveCount;
  }, [managedClient, triageEngine.clientsWithFlags, assignedByClient, assignedAppIds, proactiveAlerts, isAdmin]);


  // --- INITIAL DATA LOAD ---
  // Explicitly trigger triage data load only when authenticated, scoped to current user, and allowed in PMA
  const currentAuthEmail = user?.email || "";
  const prevAuthEmailRef = useRef("");

  useEffect(() => {
    if (!isAuthenticated || authChecking || isPulseOnly) return;

    if (prevAuthEmailRef.current !== currentAuthEmail) {
      prevAuthEmailRef.current = currentAuthEmail;
      startTriage();
    } else if (!sessionId && !isLoading) {
      startTriage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, authChecking, isPulseOnly, currentAuthEmail, sessionId]);

  // Background reload of latest cached triage data every 15 minutes while tab is visible
  const lastBgReloadRef = useRef(Date.now());
  useEffect(() => {
    if (!isAuthenticated || authChecking || isPulseOnly) return;
    const FIFTEEN_MINUTES = 15 * 60 * 1000;
    const runBgReload = () => {
      lastBgReloadRef.current = Date.now();
      console.log("15-minute background refresh: reloading cached triage data...");
      reloadFromCache?.(true);
      refreshTaskCount?.(true);
    };
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      runBgReload();
    }, FIFTEEN_MINUTES);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        if (Date.now() - lastBgReloadRef.current >= FIFTEEN_MINUTES) {
          runBgReload();
        }
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      clearInterval(interval);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [isAuthenticated, authChecking, isPulseOnly, reloadFromCache, refreshTaskCount]);

  // Refresh cached alerts in background when navigating back to the Alerts view
  const prevActiveNavRef = useRef(activeNav);
  useEffect(() => {
    if (!isAuthenticated || authChecking || isPulseOnly) return;
    if (prevActiveNavRef.current !== activeNav) {
      prevActiveNavRef.current = activeNav;
      if (activeNav === "alerts" && sessionId && !isLoading) {
        reloadFromCache?.(true);
      }
    }
  }, [activeNav, isAuthenticated, authChecking, isPulseOnly, sessionId, isLoading, reloadFromCache]);

  const { overviewData, setOverviewData, overviewLoading, setOverviewLoading, loadOverview } = useOverview();

  const [allOutgoingsClients, setAllOutgoingsClients] = useState(() => {
    if (Array.isArray(initialClients) && initialClients.length > 0) {
      return initialClients;
    }
    const parsed = readScopedLocalCache("pulse_cached_all_clients", user);
    if (Array.isArray(parsed)) {
      const canSeeRaw = isSysAdminUser_(user);
      return user
        ? parsed
            .filter((c) => isUserAuthorizedForClient(user, c?.clientName))
            .map((c) => (canSeeRaw ? c : stripRawSheetFieldsFromClient_(c)))
        : [];
    }
    return [];
  });
  const [allClientsLoaded, setAllClientsLoaded] = useState(
    Boolean(Array.isArray(initialClients) && initialClients.length > 0)
  );

  // Sync allOutgoingsClients from allClientsMap whenever allClientsMap arrives first
  useEffect(() => {
    const mapValues = Object.values(allClientsMap || {}).filter(c => c && c.clientName);
    if (mapValues.length > 0) {
      setAllOutgoingsClients(prev => {
        if (!Array.isArray(prev) || prev.length === 0) {
          return mapValues;
        }
        let changed = false;
        const next = prev.map(c => {
          const fromMap = allClientsMap[c.clientName];
          if (!fromMap) return c;
          const w10 = typeof fromMap.wave10DirectCostsActive === "boolean" ? fromMap.wave10DirectCostsActive : (typeof fromMap.isDualDirectCostsV2 === "boolean" ? fromMap.isDualDirectCostsV2 : c.wave10DirectCostsActive);
          const uContr = typeof fromMap.useDirectContractorCosts === "boolean" ? fromMap.useDirectContractorCosts : c.useDirectContractorCosts;
          const uPt = typeof fromMap.useDirectPassthroughCosts === "boolean" ? fromMap.useDirectPassthroughCosts : c.useDirectPassthroughCosts;
          if ((!c.clientId && fromMap.clientId) || (fromMap.directCostsMode && fromMap.directCostsMode !== c.directCostsMode) || w10 !== c.wave10DirectCostsActive || uContr !== c.useDirectContractorCosts || uPt !== c.useDirectPassthroughCosts) {
            changed = true;
            return { ...fromMap, ...c, clientId: c.clientId || fromMap.clientId, directCostsMode: fromMap.directCostsMode || c.directCostsMode, wave10DirectCostsActive: w10, useDirectContractorCosts: uContr, useDirectPassthroughCosts: uPt };
          }
          return c;
        });
        return changed ? next : prev;
      });
    }
  }, [allClientsMap]);

  const resolvedOverlayClient = useMemo(
    () => (alertAssignOverlay?.client ? resolveFullClient(alertAssignOverlay.client) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [alertAssignOverlay?.client, allOutgoingsClients, triageEngine.clientsWithFlags, allClientsMap]
  );

  useEffect(() => {
    if (activeNav === "alerts" && selectedClient && typeof appGlobals?.preloadClientData === "function") {
      const resolved = resolveFullClient(selectedClient);
      if (resolved?.clientId) {
        appGlobals.preloadClientData(resolved);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNav, selectedClient?.clientName, selectedClient?.clientId, allOutgoingsClients?.length]);

  // When a user chooses a client on any Edit screen, preload the rest of that client's data in the background
  // (matching the behavior of Manage mode)
  const lastPreloadedEditClientKeyRef = React.useRef("");
  const allClientsMapCount = Object.keys(allClientsMap || {}).length;
  useEffect(() => {
    if (!editStickyClient?.clientName && !editStickyClient?.clientId) {
      lastPreloadedEditClientKeyRef.current = "";
      return;
    }
    const resolved = resolveFullClient(editStickyClient);
    if (!resolved?.clientId) return;
    const key = String(resolved.clientId);
    if (lastPreloadedEditClientKeyRef.current === key) return;
    lastPreloadedEditClientKeyRef.current = key;
    if (managedClient?.clientId !== resolved.clientId) {
      preloadClientData?.(resolved);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    editStickyClient,
    allOutgoingsClients?.length,
    allClientsMapCount,
    managedClient?.clientId,
    preloadClientData
  ]);

  // Single client access check: only non-admins who only have access to a single client
  const isSingleClientUser = Boolean(
    !isAdmin && (
      (Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) ||
      (Array.isArray(user?.assignedClients) && user.assignedClients.length === 1)
    )
  );

  const singleClient = useMemo(() => {
    if (!isSingleClientUser) return null;
    if (Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1 && allOutgoingsClients[0]?.clientName) {
      return allOutgoingsClients[0];
    }
    if (Array.isArray(user?.assignedClients) && user.assignedClients.length === 1) {
      const assignedName = user.assignedClients[0];
      const match =
        (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === assignedName?.toLowerCase()) ||
        (allClientsMap && (allClientsMap[assignedName] || Object.values(allClientsMap).find(c => c.clientName?.toLowerCase() === assignedName?.toLowerCase()))) ||
        { clientName: assignedName };
      return match;
    }
    return null;
  }, [isSingleClientUser, allOutgoingsClients, user?.assignedClients, allClientsMap]);

  // When a non-admin only has access to a single client, automatically operate in managed mode and preload data
  useEffect(() => {
    if (isSingleClientUser && singleClient?.clientName) {
      const isDifferentClient = !managedClient || managedClient.clientName?.toLowerCase() !== singleClient.clientName?.toLowerCase();
      const needsUuid = !managedClient?.clientId && Boolean(singleClient.clientId);
      if (isDifferentClient || needsUuid) {
        setManagedClient(singleClient);
      }
      if (singleClient.clientId) {
        preloadClientData?.(singleClient);
      }
    }
  }, [isSingleClientUser, singleClient, managedClient, setManagedClient, preloadClientData]);

  const handleClearManagedClient = () => {
    if (isSingleClientUser) return;
    setManagedClient(null);
    setSetupClientName("");
    if (activeNav === "alerts") {
      triageEngine.setSelectedClient(null);
      setScreen("clientSelection");
    }
  };

  const { ignoredAlerts, isLoadingIgnored, isUnignoring, loadIgnoredAlerts, unignoreAlert } = useIgnoredAlerts(setAcceptError);
  const [homeOverdueSummary, setHomeOverdueSummary] = useState(null);
  const [homeOverdueLoading, setHomeOverdueLoading] = useState(false);
  const [homeOverdueError, setHomeOverdueError] = useState("");
  const [homeStaleSummary, setHomeStaleSummary] = useState(null);
  const [homeStaleLoading, setHomeStaleLoading] = useState(false);
  const [homeStaleError, setHomeStaleError] = useState("");
  const homeOpScopeKeyRef = useRef("");

  useEffect(() => {
    if (!authChecking && isAuthenticated && !isAdmin && alertsTab === "ignored") {
      setAlertsTab("alerts");
    }
  }, [authChecking, isAuthenticated, isAdmin, alertsTab]);

  useEffect(() => {
    if (screen === "ignoredAlerts" && isAdmin && alertsTab !== "ignored") {
      setAlertsTab("ignored");
    }
  }, [screen, isAdmin, alertsTab]);

  const homeOpSeqRef = useRef(0);
  const fetchHomeOperationalSummaries = useCallback(async ({ which = "all", silent = false } = {}) => {
    if (!isAuthenticated || authChecking || isPulseOnly || user?.isReadOnly) return;
    const reqSeq = ++homeOpSeqRef.current;
    const clientPayload = managedClient?.clientName ? { clientName: managedClient.clientName } : {};
    const runOverdue = which === "all" || which === "overdue";
    const runStale = which === "all" || which === "stale";

    if (runOverdue) {
      if (!silent) setHomeOverdueLoading(true);
      setHomeOverdueError("");
    }
    if (runStale) {
      if (!silent) setHomeStaleLoading(true);
      setHomeStaleError("");
    }

    await Promise.all([
      runOverdue
        ? fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "get_overdue_invoices", ...clientPayload }),
          })
            .then((r) => r.json())
            .then((res) => {
              if (homeOpSeqRef.current !== reqSeq) return;
              if (res?.success) {
                setHomeOverdueSummary({ summary: res.summary || null, byClient: Array.isArray(res.byClient) ? res.byClient : [] });
              } else {
                setHomeOverdueError(res?.error || "Failed to load overdue invoices.");
              }
            })
            .catch(() => {
              if (homeOpSeqRef.current !== reqSeq) return;
              setHomeOverdueError("Failed to load overdue invoices.");
            })
            .finally(() => {
              if (homeOpSeqRef.current === reqSeq) setHomeOverdueLoading(false);
            })
        : Promise.resolve(),
      runStale
        ? fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "get_stale_pipeline_jobs", summaryOnly: true, ...clientPayload }),
          })
            .then((r) => r.json())
            .then((res) => {
              if (homeOpSeqRef.current !== reqSeq) return;
              if (res?.success) {
                setHomeStaleSummary({ summary: res.summary || null, byClient: Array.isArray(res.byClient) ? res.byClient : [] });
              } else {
                setHomeStaleError(res?.error || "Failed to load stale pipeline jobs.");
              }
            })
            .catch(() => {
              if (homeOpSeqRef.current !== reqSeq) return;
              setHomeStaleError("Failed to load stale pipeline jobs.");
            })
            .finally(() => {
              if (homeOpSeqRef.current === reqSeq) setHomeStaleLoading(false);
            })
        : Promise.resolve(),
    ]);
  }, [isAuthenticated, authChecking, isPulseOnly, user?.isReadOnly, managedClient?.clientName]);

  useEffect(() => {
    if (activeNav !== "home" || !isAuthenticated || authChecking || isPulseOnly || user?.isReadOnly) return;
    const scopeKey = managedClient?.clientName || "*all*";
    const sameScope = homeOpScopeKeyRef.current === scopeKey;
    homeOpScopeKeyRef.current = scopeKey;
    fetchHomeOperationalSummaries({ which: "all", silent: sameScope });
  }, [activeNav, isAuthenticated, authChecking, isPulseOnly, user?.isReadOnly, managedClient?.clientName, fetchHomeOperationalSummaries]);

  const handleSelectAlertsTab = useCallback((nextTab) => {
    if (!VALID_ALERTS_TABS.has(nextTab)) return;
    if (nextTab === "ignored") {
      if (!isAdmin) return;
      setAlertsTab("ignored");
      setScreen("ignoredAlerts");
      loadIgnoredAlerts();
      return;
    }
    setAlertsTab(nextTab);
    if (screen === "ignoredAlerts") {
      setScreen("clientSelection");
    }
  }, [VALID_ALERTS_TABS, isAdmin, screen, setScreen, loadIgnoredAlerts]);

  // ── Navigation helpers ──────────────────────────────────────────────────

  // Fire the deferred GAS outgoings notes pull if one is pending.
  const fireOutgoingsPullIfPending = () => {
    const pending = outgoingsPullPendingRef.current;
    if (!pending) return;
    outgoingsPullPendingRef.current = null;
    const pendingObj = typeof pending === "object" ? pending : { clientName: "", clientId: "" };
    const matched =
      (pendingObj.clientId && (allOutgoingsClients || []).find(c => c.clientId === pendingObj.clientId)) ||
      (pendingObj.clientName && (allOutgoingsClients || []).find(c => c.clientName === pendingObj.clientName)) ||
      (pendingObj.clientName && allClientsMap?.[pendingObj.clientName]) ||
      null;
    const targetClientId = pendingObj.clientId || matched?.clientId || "";
    const targetClientName = pendingObj.clientName || matched?.clientName || "";
    if (!targetClientId && !targetClientName) return;
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "fire_outgoings_pull",
        ...(targetClientId ? { clientId: targetClientId } : {}),
        ...(targetClientName ? { clientName: targetClientName } : {}),
      }),
    }).catch(e => console.error("fireOutgoingsPull error:", e));
  };

  const handleCloseAlertAssignOverlay = () => {
    fireOutgoingsPullIfPending();
    setAlertAssignOverlay(null);
  };

  useModalEscape(Boolean(alertAssignOverlay), handleCloseAlertAssignOverlay, {
    priority: MODAL_ESCAPE_PRIORITY.OVERLAY,
  });

  const clientsLoadedRef = useRef(Boolean(Array.isArray(initialClients) && initialClients.length > 0 && initialClients.every(c => c.directCostsMode)));
  const clientsLoadingRef = useRef(false);

  useEffect(() => {
    if (Array.isArray(initialClients) && initialClients.length > 0) {
      const canSeeRaw = isSysAdminUser_(user);
      writeScopedLocalCache(
        "pulse_cached_all_clients",
        user,
        canSeeRaw ? initialClients : initialClients.map(stripRawSheetFieldsFromClient_)
      );
      if (setAllClientsMap) {
        const map = {};
        for (const c of initialClients) {
          if (c.clientName) map[c.clientName] = c;
        }
        setAllClientsMap(map);
      }
    }
  }, [initialClients, setAllClientsMap, user]);

  const userRef = useRef(user);
  userRef.current = user;
  const loadClients = useCallback((force = false) => {
    if (!force && clientsLoadedRef.current) return;
    if (clientsLoadingRef.current) return;
    clientsLoadingRef.current = true;
    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get_all_clients" }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.success && Array.isArray(data.clients)) {
          setAllOutgoingsClients(data.clients);
          const curUser = userRef.current;
          const canSeeRaw = isSysAdminUser_(curUser);
          writeScopedLocalCache(
            "pulse_cached_all_clients",
            curUser,
            canSeeRaw ? data.clients : data.clients.map(stripRawSheetFieldsFromClient_)
          );
          if (data.clientsMap && setAllClientsMap) {
            setAllClientsMap(data.clientsMap);
          }
          if (data.clients.length === 1 && !isAdmin) {
            const sc = data.clients[0];
            setManagedClient(sc);
            if (sc.clientId) {
              preloadClientData?.(sc);
            }
          } else {
            setManagedClient((prev) => {
              if (!prev) return null;
              const prevId = String(prev.clientId || "").trim();
              const prevNameLower = String(prev.clientName || "").trim().toLowerCase();
              const found = data.clients.find(
                (x) =>
                  (prevId && String(x?.clientId || "").trim() === prevId) ||
                  (prevNameLower && String(x?.clientName || "").trim().toLowerCase() === prevNameLower)
              );
              return found || null;
            });
          }
          setAllClientsLoaded(true);
          clientsLoadedRef.current = true;
        }
      })
      .catch(e => {
        console.error("get_all_clients error:", e);
        const curUser = userRef.current;
        const parsed = readScopedLocalCache("pulse_cached_all_clients", curUser);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const canSeeRaw = isSysAdminUser_(curUser);
          const filtered = curUser
            ? parsed
                .filter((c) => isUserAuthorizedForClient(curUser, c?.clientName))
                .map((c) => (canSeeRaw ? c : stripRawSheetFieldsFromClient_(c)))
            : [];
          setAllOutgoingsClients(filtered);
          setAllClientsLoaded(true);
        }
      })
      .finally(() => {
        clientsLoadingRef.current = false;
      });
  }, [setAllClientsMap, isAdmin, setManagedClient, preloadClientData]);

  const prevUserEmailRef = useRef(Array.isArray(initialClients) && initialClients.length > 0 ? (user?.email || null) : null);
  useEffect(() => {
    if (isAuthenticated && user?.email) {
      if (prevUserEmailRef.current !== user.email) {
        prevUserEmailRef.current = user.email;
        clientsLoadedRef.current = false;
        loadClients(true);
      } else if (!clientsLoadedRef.current) {
        loadClients(true);
      }
    } else if (!authChecking && !isAuthenticated) {
      prevUserEmailRef.current = null;
      clientsLoadedRef.current = false;
      setAllOutgoingsClients([]);
      setAllClientsLoaded(false);
    }
  }, [isAuthenticated, authChecking, user?.email, loadClients]);

  // ── Navigation Guard for Unsaved Changes ──────────────────────────────
  const navGuardRef = useRef(null);
  const registerNavGuard = useCallback((guardFn) => {
    navGuardRef.current = guardFn;
  }, []);
  const navigateWithGuard = useCallback((action) => {
    if (navGuardRef.current) {
      navGuardRef.current(action);
    } else {
      action();
    }
  }, []);

  const deepLinkAlertsClientRef = useRef(
    typeof window !== "undefined"
      ? (new URLSearchParams(window.location.search).get("client") || "")
      : (initialQuery?.client || "")
  );

  const handleNavHome = () => navigateWithGuard(() => { fireOutgoingsPullIfPending(); setActiveNav("home"); });
  const lastManagedAlertSelectionRef = useRef("");
  const handleNavAlerts = () => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    setActiveNav("alerts");
    if (managedClient) {
      const targetName = managedClient.clientName?.toLowerCase() || "";
      const match =
        (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === targetName) ||
        (triageEngine.clientsWithFlags || []).find(c => c.clientName?.toLowerCase() === targetName) ||
        (allClientsMap && (allClientsMap[managedClient.clientName] || Object.values(allClientsMap).find(c => c.clientName?.toLowerCase() === targetName))) ||
        managedClient;
      if (triageEngine.sessionId) {
        lastManagedAlertSelectionRef.current = `${targetName}-${triageEngine.sessionId}`;
        triageEngine.selectClient(match);
      }
    } else {
      deepLinkAlertsClientRef.current = "";
      setScreen("clientSelection");
    }
  });

  // Automatically select managed client alerts when activeNav is alerts
  useEffect(() => {
    if (activeNav === "alerts" && managedClient && triageEngine.sessionId) {
      const targetName = managedClient.clientName?.toLowerCase() || "";
      const sessionKey = `${targetName}-${triageEngine.sessionId}`;
      if (lastManagedAlertSelectionRef.current !== sessionKey) {
        lastManagedAlertSelectionRef.current = sessionKey;
        const match =
          (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === targetName) ||
          (triageEngine.clientsWithFlags || []).find(c => c.clientName?.toLowerCase() === targetName) ||
          (allClientsMap && (allClientsMap[managedClient.clientName] || Object.values(allClientsMap).find(c => c.clientName?.toLowerCase() === targetName))) ||
          managedClient;
        triageEngine.selectClient(match);
      }
    } else if (!managedClient) {
      lastManagedAlertSelectionRef.current = "";
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNav, managedClient, triageEngine.sessionId, allOutgoingsClients, triageEngine.clientsWithFlags]);

  // One-time auto-selection when arriving at /pma/alerts?client=<name> (e.g. from daily digest link)
  useEffect(() => {
    if (activeNav !== "alerts" || managedClient || !triageEngine.sessionId) return;
    const requested = String(deepLinkAlertsClientRef.current || "").trim();
    if (!requested) return;
    const targetLower = requested.toLowerCase();
    const candidates = [
      ...(triageEngine.clientsWithFlags || []),
      ...(allOutgoingsClients || []),
    ];
    if (candidates.length === 0) return;
    const match = candidates.find(c => String(c?.clientName || "").trim().toLowerCase() === targetLower);
    if (match) {
      deepLinkAlertsClientRef.current = "";
      triageEngine.selectClient(match);
    } else if (!triageEngine.isLoading) {
      // Loaded full list and client wasn't found / not authorized — consume token cleanly
      deepLinkAlertsClientRef.current = "";
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNav, managedClient, triageEngine.sessionId, triageEngine.clientsWithFlags, triageEngine.isLoading, allOutgoingsClients]);
  const notesCountSeqRef = useRef(0);
  const refreshPmaNotesCount = useCallback(async () => {
    if (!isAuthenticated || authChecking || isPulseOnly || user?.isReadOnly) return;
    const reqSeq = ++notesCountSeqRef.current;
    try {
      const qs = new URLSearchParams({ mode: "count" });
      if (managedClient?.clientName) qs.set("clientName", managedClient.clientName);
      const res = await fetch(`/api/pma/notes?${qs.toString()}`);
      const data = await res.json();
      if (notesCountSeqRef.current === reqSeq && data?.success) {
        setPmaNotesCount(Number(data.count || 0));
      }
    } catch {
      // Non-fatal
    }
  }, [isAuthenticated, authChecking, isPulseOnly, user?.isReadOnly, managedClient?.clientName]);

  useEffect(() => {
    refreshPmaNotesCount();
  }, [refreshPmaNotesCount]);

  const handleNavOverview = () => navigateWithGuard(() => { fireOutgoingsPullIfPending(); setActiveNav("overview"); loadOverview(); });
  const handleNavSnoozedAlerts = () => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    if (screen === "ignoredAlerts") setScreen("clientSelection");
    setAlertsTab("snoozed");
    setActiveNav("alerts");
  });
  const handleNavNotes = () => navigateWithGuard(() => { fireOutgoingsPullIfPending(); setActiveNav("notes"); loadClients(); refreshPmaNotesCount(); });
  const handleNavActivity = () => navigateWithGuard(() => { fireOutgoingsPullIfPending(); setActiveNav("activity"); loadClients(); });
  const handleNavAppLog = handleNavActivity;
  const handleNavSettings = (clientName = "", section = "", subsection = "") => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    if (typeof clientName === "string" && clientName.trim()) {
      setSettingsClientName(clientName.trim());
    }
    if (typeof section === "string" && section.trim()) {
      setSettingsSection(section.trim());
    } else {
      setSettingsSection("main");
    }
    setSettingsSubsection(typeof subsection === "string" ? subsection.trim() : "");
    setSettingsModeOverride("");
    setActiveNav("settings");
    loadClients();
  });
  const handleNavHelp = (articleId = "", categoryId = "") => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    setHelpArticleId(typeof articleId === "string" ? articleId : "");
    setHelpCategory(typeof categoryId === "string" ? categoryId : "");
    setActiveNav("help");
  });
  const handleJumpToSetting = (settingId = "", section = "", settingsMode = "client") => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    const mode = settingsMode || "client";
    setSettingsModeOverride(mode);
    if (mode === "client" && section) {
      setSettingsSection(section);
    }
    setPendingSettingHighlightId(settingId || "");
    setActiveNav("settings");
    loadClients();
  });
  const handleNavDb = (clientName = "") => navigateWithGuard(() => {
    if (!isAdmin) return;
    fireOutgoingsPullIfPending();
    if (typeof clientName === "string" && clientName.trim()) {
      setDbClientName(clientName.trim());
    }
    setActiveNav("db");
    loadClients();
  });
  const handleNavCrossCheck = (clientName = "", monthYm = "") => navigateWithGuard(() => {
    if (!isAdmin) return;
    fireOutgoingsPullIfPending();
    if (typeof clientName === "string" && clientName.trim()) {
      setCrossCheckClientName(clientName.trim());
    }
    if (typeof monthYm === "string") {
      setCrossCheckMonth(monthYm.trim());
    }
    setActiveNav("crosscheck");
    loadClients();
  });
  const handleNavClientTasks = (clientName = "") => navigateWithGuard(() => {
    if (!isAdmin) return;
    fireOutgoingsPullIfPending();
    if (typeof clientName === "string" && clientName.trim()) {
      setClientTasksClientName(clientName.trim());
    }
    setActiveNav("clientTasks");
    loadClients();
  });
  const handleNavDemoClients = () => navigateWithGuard(() => {
    if (!isAdmin) return;
    fireOutgoingsPullIfPending();
    setActiveNav("demoClients");
    loadClients();
  });
  const handleNavIntegrations = () => navigateWithGuard(() => { fireOutgoingsPullIfPending(); setSettingsSubsection(""); setActiveNav("integrations"); loadClients(true); });
  const handleNavSetup = (clientName = "") => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    setSettingsSubsection("");
    setSetupEditingProcess(false);
    if (typeof clientName === "string" && clientName.trim()) {
      setSetupClientName(clientName.trim());
    } else if (managedClient?.clientName) {
      setSetupClientName(managedClient.clientName);
    } else {
      setSetupClientName("");
    }
    setActiveNav("setup");
    loadClients();
  });
  const handleNavTools = () => navigateWithGuard(() => { setEomSubView("overview"); setActiveNav("tools"); loadClients(); });
  const handleNavOutgoings = () => navigateWithGuard(() => { setActiveNav("outgoings"); loadClients(true); });
  const handleNavPassThrough = () => navigateWithGuard(() => { setActiveNav("passthrough"); loadClients(true); });
  const handleNavInvoices = () => navigateWithGuard(() => {
    setInvoicesDeepLink({ subtab: "", filter: "", seq: Date.now() });
    setActiveNav("invoices");
    loadClients();
  });
  const handleNavJobs = () => navigateWithGuard(() => {
    setJobsDeepLink({ filter: "", type: "", mode: "", seq: Date.now() });
    setActiveNav("jobs");
    loadClients();
  });
  const handleGoToClientOverdueInvoices = (clientName) => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    loadClients();
    const resolved = clientName ? resolveFullClient({ clientName }) : null;
    if (resolved) {
      setEditStickyClient(resolved);
      setInvoicesInitialClient(resolved);
    }
    setInvoicesDeepLink({ subtab: "byInvoiceNo", filter: "overdue", seq: Date.now() });
    setActiveNav("invoices");
  });
  const handleGoToClientStalePipeline = (clientName) => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    loadClients();
    const resolved = clientName ? resolveFullClient({ clientName }) : null;
    if (resolved) {
      setEditStickyClient(resolved);
    }
    setJobsDeepLink({ filter: "stale_pipeline", seq: Date.now() });
    setActiveNav("jobs");
  });
  const handleNavSalaries = () => navigateWithGuard(() => { setActiveNav("salaries"); loadClients(); });
  const handleNavCommissions = () => navigateWithGuard(() => { setActiveNav("commissions"); loadClients(); });
  const handleNavCommissionsForClient = (client) => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    if (client) {
      const resolved = typeof client === "string"
        ? (client.trim() ? resolveFullClient({ clientName: client.trim() }) : null)
        : resolveFullClient(client);
      if (resolved) setEditStickyClient(resolved);
    }
    setActiveNav("commissions");
    loadClients();
  });
  const handleNavExpenses = () => navigateWithGuard(() => { setActiveNav("expenses"); loadClients(); });
  const handleNavNBToFind = () => navigateWithGuard(() => { setActiveNav("nbtofind"); loadClients(); });
  const handleNavBudget = (clientName = "") => navigateWithGuard(() => {
    if (clientName) {
      const resolved = typeof clientName === "string"
        ? (clientName.trim() ? resolveFullClient({ clientName: clientName.trim() }) : null)
        : resolveFullClient(clientName);
      if (resolved) setEditStickyClient(resolved);
    }
    setActiveNav("budget");
    loadClients();
  });
  const handleNavCash = () => navigateWithGuard(() => { setActiveNav("cash"); loadClients(); });
  const handleNavVat = () => navigateWithGuard(() => { setActiveNav("taxes"); loadClients(); });
  const handleNavYear0 = (clientName = "") => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    setSettingsSubsection("");
    if (typeof clientName === "string" && clientName.trim()) {
      setSetupClientName(clientName.trim());
    } else if (managedClient?.clientName) {
      setSetupClientName(managedClient.clientName);
    }
    setActiveNav("year0");
    loadClients();
  });
  const handleNavViews = (tabId = "fyPerformance") => navigateWithGuard(() => {
    fireOutgoingsPullIfPending();
    if (typeof tabId === "string" && tabId) {
      setActiveViewTab(tabId);
    }
    setActiveNav("views");
    loadClients();
  });

  const prevSyncedNavRef = useRef(activeNav);
  const popStateNavigatingRef = useRef(false);
  const deepLinkClientRef = useRef(
    typeof window !== "undefined"
      ? (new URLSearchParams(window.location.search).get("manage") || new URLSearchParams(window.location.search).get("client") || "")
      : ""
  );

  // Hydrate sticky edit/view client from URL deep-link once client list finishes loading
  useEffect(() => {
    const requestedName = String(deepLinkClientRef.current || "").trim();
    if (!requestedName || !Array.isArray(allOutgoingsClients) || allOutgoingsClients.length === 0) return;
    const targetLower = requestedName.toLowerCase();
    const matched = allOutgoingsClients.find((c) => String(c?.clientName || "").trim().toLowerCase() === targetLower);
    if (matched) {
      if (EDIT_NAV_KEYS.has(activeNav)) setEditStickyClient(matched);
      if (activeNav === "views") setViewsStickyClient(matched);
      deepLinkClientRef.current = "";
    }
  }, [allOutgoingsClients, activeNav, EDIT_NAV_KEYS]);

  // Synchronize browser URL with activeNav so direct bookmarking & browser Back work cleanly
  // Rule: Canonical URL for PMA is ALWAYS /pma (never bare root /)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (/^\/PMA(?=[/?#]|$)/.test(window.location.pathname)) {
      const normalizedPath = window.location.pathname.replace(/^\/PMA/, "/pma");
      window.history.replaceState(window.history.state, "", `${normalizedPath}${window.location.search}${window.location.hash}`);
    }
    if (!isAuthenticated || authChecking || isPulseOnly || user?.isReadOnly) return;
    const normalizedNav = activeNav === "vat" ? "taxes" : activeNav === "contractors" ? "outgoings" : activeNav;
    const managedName = managedClient?.clientName || "";
    const stickyEditName = typeof editStickyClient === "string" ? editStickyClient : (editStickyClient?.clientName || "");
    const stickyViewName = typeof viewsStickyClient === "string" ? viewsStickyClient : (viewsStickyClient?.clientName || "");

    let target = "/pma";
    let urlClient = "";
    if (normalizedNav === "alerts") {
      const effectiveAlertsTab = screen === "ignoredAlerts" ? "ignored" : alertsTab;
      const activeAlertsClient = managedName || (effectiveAlertsTab === "alerts" && (screen === "alertSelection" || screen === "triageAnalysis") ? (triageEngine.selectedClient?.clientName || "") : "") || deepLinkAlertsClientRef.current;
      const alertParams = new URLSearchParams();
      if (effectiveAlertsTab && effectiveAlertsTab !== "alerts") alertParams.set("tab", effectiveAlertsTab);
      if (activeAlertsClient) alertParams.set("client", activeAlertsClient);
      const qsStr = alertParams.toString();
      target = qsStr ? `/pma/alerts?${qsStr}` : "/pma/alerts";
      urlClient = activeAlertsClient;
    } else if (normalizedNav === "home") {
      target = managedName ? `/pma?manage=${encodeURIComponent(managedName)}` : "/pma";
      urlClient = managedName;
    } else {
      const params = new URLSearchParams();
      params.set("nav", normalizedNav);
      if (normalizedNav === "setup" || normalizedNav === "year0") {
        urlClient = managedName || setupClientName;
        if (normalizedNav === "setup" && setupEditingProcess && isAdmin) params.set("action", "edit-process");
      } else if (normalizedNav === "settings") {
        urlClient = managedName || settingsClientName;
        if (settingsSection && settingsSection !== "main") params.set("section", settingsSection);
        if (settingsSubsection) params.set("subsection", settingsSubsection);
      } else if (normalizedNav === "help") {
        urlClient = managedName;
        if (helpArticleId) params.set("article", helpArticleId);
        if (helpCategory) params.set("category", helpCategory);
      } else if (normalizedNav === "db") {
        urlClient = managedName || dbClientName;
      } else if (normalizedNav === "crosscheck") {
        urlClient = managedName || crossCheckClientName;
        if (crossCheckMonth) params.set("month", crossCheckMonth);
      } else if (normalizedNav === "clientTasks") {
        urlClient = managedName || clientTasksClientName;
      } else if (normalizedNav === "views") {
        urlClient = managedName || stickyViewName;
        if (activeViewTab && activeViewTab !== "fyPerformance") params.set("tab", activeViewTab);
      } else if (normalizedNav === "tools") {
        urlClient = managedName;
        if (eomSubView && eomSubView !== "overview") params.set("subview", eomSubView);
      } else if (EDIT_NAV_KEYS.has(normalizedNav)) {
        urlClient = managedName || stickyEditName || deepLinkClientRef.current;
        if (normalizedNav === "invoices") {
          if (invoicesDeepLink.subtab === "byInvoiceNo") params.set("subtab", "byInvoiceNo");
          if (invoicesDeepLink.filter && invoicesDeepLink.filter !== "all") params.set("filter", invoicesDeepLink.filter);
        } else if (normalizedNav === "jobs") {
          if (jobsDeepLink.filter && jobsDeepLink.filter !== "all") params.set("filter", jobsDeepLink.filter);
          if (jobsDeepLink.type && jobsDeepLink.type !== "all") params.set("type", jobsDeepLink.type);
          if (jobsDeepLink.type === "retainer" && jobsDeepLink.mode && jobsDeepLink.mode !== "all") params.set("mode", jobsDeepLink.mode);
        }
      } else {
        urlClient = managedName;
      }
      if (urlClient) params.set("client", urlClient);
      target = `/pma?${params.toString()}`;
    }

    const current = window.location.pathname + (window.location.search ? window.location.search : "");
    const isNavTransition = prevSyncedNavRef.current !== activeNav && !popStateNavigatingRef.current;
    prevSyncedNavRef.current = activeNav;
    popStateNavigatingRef.current = false;

    if (current !== target && !window.location.search.includes("integration=")) {
      lastHandledAsPathRef.current = target;
      const historyState = { nav: normalizedNav, tab: activeViewTab, subview: eomSubView, client: urlClient || "" };
      if (isNavTransition) {
        window.history.pushState(historyState, "", target);
      } else {
        window.history.replaceState(historyState, "", target);
      }
    }
  }, [activeNav, activeViewTab, eomSubView, setupEditingProcess, isAdmin, setupClientName, settingsClientName, settingsSection, settingsSubsection, helpArticleId, helpCategory, dbClientName, crossCheckClientName, crossCheckMonth, clientTasksClientName, editStickyClient, viewsStickyClient, managedClient, EDIT_NAV_KEYS, authChecking, isAuthenticated, isPulseOnly, user?.isReadOnly, triageEngine.selectedClient?.clientName, screen, alertsTab, invoicesDeepLink.subtab, invoicesDeepLink.filter, jobsDeepLink.filter, jobsDeepLink.type, jobsDeepLink.mode]);

  useEffect(() => {
    const onPopState = (e) => {
      popStateNavigatingRef.current = true;
      navGuardRef.current = null;
      if (typeof window !== "undefined") {
        const p = new URLSearchParams(window.location.search);
        const navFromState = e.state?.nav || p.get("nav") || "";
        const path = window.location.pathname.toLowerCase();
        if (navFromState === "tasks") {
          setActiveNav("alerts");
          setAlertsTab(p.get("filter") === "resolved" ? "actioned" : "snoozed");
        } else if (navFromState === "retainers") {
          setActiveNav("jobs");
          setJobsDeepLink({
            filter: "",
            type: "retainer",
            mode: p.get("mode") || "",
            seq: Date.now(),
          });
        } else if (navFromState) {
          setActiveNav(navFromState === "vat" ? "taxes" : navFromState === "contractors" ? "outgoings" : navFromState === "client-tasks" ? "clientTasks" : navFromState === "demo-clients" ? "demoClients" : navFromState);
        } else if (path.includes("/alerts")) {
          setActiveNav("alerts");
        } else {
          setActiveNav("home");
        }
        const clientParam = p.get("client") || p.get("manage") || "";
        if (clientParam) {
          setSetupClientName(clientParam);
          setSettingsClientName(clientParam);
          setDbClientName(clientParam);
          setCrossCheckClientName(clientParam);
          setClientTasksClientName(clientParam);
          deepLinkClientRef.current = clientParam;
          const match = (allOutgoingsClients || []).find(
            (c) => String(c?.clientName || "").trim().toLowerCase() === clientParam.toLowerCase()
          );
          if (match) {
            setEditStickyClient(match);
            setViewsStickyClient(match);
          }
        }
        setCrossCheckMonth(p.get("month") || "");
        const tabParam = e.state?.tab || p.get("tab");
        if (navFromState === "alerts" || (!navFromState && path.includes("/alerts"))) {
          if (tabParam === "overdue" || tabParam === "stale") {
            setActiveNav("home");
            setAlertsTab("alerts");
          } else {
            setAlertsTab(tabParam && VALID_ALERTS_TABS.has(tabParam) ? tabParam : "alerts");
          }
        } else if (navFromState === "views" && tabParam === "budgetOverview") {
          setActiveNav("budget");
          setActiveViewTab("fyPerformance");
        } else if (tabParam) {
          setActiveViewTab(tabParam);
        }
        if (navFromState === "invoices") {
          setInvoicesDeepLink({
            subtab: p.get("subtab") || "",
            filter: p.get("filter") || "",
            seq: Date.now(),
          });
        } else if (navFromState === "jobs") {
          setJobsDeepLink({
            filter: p.get("filter") || "",
            type: p.get("type") || "",
            mode: p.get("mode") || "",
            seq: Date.now(),
          });
        }
        const subParam = e.state?.subview || p.get("subview") || "overview";
        setEomSubView(VALID_PMA_EOM_SUBVIEWS.has(subParam) ? subParam : "overview");
        setSetupEditingProcess(p.get("action") === "edit-process" || p.get("mode") === "edit-process");
        const sectionParam = p.get("section");
        if (sectionParam) setSettingsSection(sectionParam);
        else setSettingsSection("main");
        const subSecParam = p.get("subsection");
        setSettingsSubsection(subSecParam || "");
        setHelpArticleId(p.get("article") || "");
        setHelpCategory(p.get("category") || "");
      } else if (e.state?.nav) {
        if (e.state.nav === "retainers") {
          setActiveNav("jobs");
          setJobsDeepLink({ filter: "", type: "retainer", mode: "", seq: Date.now() });
        } else {
          setActiveNav(e.state.nav === "vat" ? "taxes" : e.state.nav);
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [allOutgoingsClients, VALID_ALERTS_TABS]);

  // Check URL query parameters and initialNav on mount to deep-link
  useEffect(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const navParam = p.get("nav");
      const clientParam = p.get("client");
      const manageParam = p.get("manage");
      const tabParam = p.get("tab");
      const subviewParam = p.get("subview");
      const sectionParam = p.get("section");
      const subsectionParam = p.get("subsection");
      if (clientParam) {
        setSetupClientName(clientParam);
        setSettingsClientName(clientParam);
        setDbClientName(clientParam);
        setCrossCheckClientName(clientParam);
        setClientTasksClientName(clientParam);
        deepLinkClientRef.current = clientParam;
      }
      const monthParam = p.get("month");
      if (monthParam) setCrossCheckMonth(monthParam);
      if (manageParam) {
        setSetupClientName(manageParam);
        setSettingsClientName(manageParam);
        setDbClientName(manageParam);
        setCrossCheckClientName(manageParam);
        setClientTasksClientName(manageParam);
        deepLinkClientRef.current = manageParam;
        if (!managedClient || managedClient.clientName !== manageParam) {
          setManagedClient(manageParam);
        }
      }
      if (tabParam && navParam === "views") setActiveViewTab(tabParam);
      if (subviewParam && VALID_PMA_EOM_SUBVIEWS.has(subviewParam)) {
        setEomSubView(subviewParam);
      }
      if (p.get("action") === "edit-process" || p.get("mode") === "edit-process") {
        setSetupEditingProcess(true);
      }
      if (sectionParam) setSettingsSection(sectionParam);
      if (subsectionParam) setSettingsSubsection(subsectionParam);
      const articleParam = p.get("article");
      const categoryParam = p.get("category");
      if (articleParam) setHelpArticleId(articleParam);
      if (categoryParam) setHelpCategory(categoryParam);
      const path = window.location.pathname.toLowerCase();
      if (initialNav) {
        const normalizedInitial = initialNav === "vat" ? "taxes" : initialNav === "tasks" ? "alerts" : initialNav === "client-tasks" ? "clientTasks" : initialNav === "demo-clients" ? "demoClients" : initialNav;
        if (normalizedInitial === "alerts" && (tabParam === "overdue" || tabParam === "stale")) {
          setActiveNav("home");
          setAlertsTab("alerts");
        } else {
          setActiveNav(normalizedInitial);
          if (initialNav === "tasks") {
            setAlertsTab(p.get("filter") === "resolved" ? "actioned" : "snoozed");
          } else if (normalizedInitial === "alerts" && tabParam && VALID_ALERTS_TABS.has(tabParam)) {
            setAlertsTab(tabParam);
          }
        }
      } else if (path.includes("/alerts") || navParam === "alerts") {
        if (tabParam === "overdue" || tabParam === "stale") {
          setActiveNav("home");
          setAlertsTab("alerts");
        } else {
          setActiveNav("alerts");
          if (tabParam && VALID_ALERTS_TABS.has(tabParam)) {
            setAlertsTab(tabParam);
          }
        }
      } else if (navParam === "integrations" || p.get("integration") === "xero") {
        setActiveNav("integrations");
      } else if (navParam === "setup") {
        setActiveNav("setup");
      } else if (navParam === "tasks") {
        const filterParam = p.get("filter");
        setActiveNav("alerts");
        setAlertsTab(filterParam === "resolved" ? "actioned" : "snoozed");
      } else if (navParam) {
        setActiveNav(navParam === "vat" ? "taxes" : navParam === "client-tasks" ? "clientTasks" : navParam === "clientSettings" ? "settings" : navParam === "demo-clients" ? "demoClients" : navParam);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialNav]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  const { isPassThroughFallbackToContractors, isContractorsFallbackToPassThrough } = useMemo(() => {
    const active = managedClient || outgoingsInitialClient || editStickyClient;
    const c = active?.clientName ? ((allOutgoingsClients || []).find((x) => x.clientName?.toLowerCase() === active.clientName.toLowerCase()) || active) : null;
    if (!c) return { isPassThroughFallbackToContractors: false, isContractorsFallbackToPassThrough: false };
    const isW10 = Boolean(c.wave10DirectCostsActive || c.isDualDirectCostsV2);
    const allowPt = isW10 ? Boolean(c.useDirectPassthroughCosts) : (c.directCostsMode || "Contractors") === "Pass-through";
    const allowContr = isW10 ? Boolean(c.useDirectContractorCosts) : (c.directCostsMode || "Contractors") !== "Pass-through";
    const hasMeta = Boolean(isW10 || c.directCostsMode);
    return { isPassThroughFallbackToContractors: hasMeta && !allowPt && allowContr, isContractorsFallbackToPassThrough: hasMeta && !allowContr && allowPt };
  }, [managedClient, outgoingsInitialClient, editStickyClient, allOutgoingsClients]);

  const singleAssignedName =
    Array.isArray(user?.assignedClients) && user.assignedClients.length === 1 && user.assignedClients[0] !== "*"
      ? user.assignedClients[0]
      : "";

  const pageTitle = useMemo(
    () =>
      getPmaPageTitle({
        isAuthenticated: Boolean(isAuthenticated && user),
        isPulseOnly,
        singleAssignedName,
        activeNav: hasMounted ? activeNav : (initialNav || activeNav),
        screen,
        alertsTab: screen === "ignoredAlerts" ? "ignored" : alertsTab,
        activeViewTab,
        eomSubView,
        isAdmin,
        setupEditingProcess,
        isPassThroughFallbackToContractors,
      }),
    [
      isAuthenticated,
      user,
      isPulseOnly,
      singleAssignedName,
      hasMounted,
      activeNav,
      initialNav,
      screen,
      alertsTab,
      activeViewTab,
      eomSubView,
      isAdmin,
      setupEditingProcess,
      isPassThroughFallbackToContractors,
    ]
  );

  useEffect(() => {
    if (typeof document !== "undefined" && pageTitle) {
      document.title = pageTitle;
    }
  }, [pageTitle]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!authChecking && (!isAuthenticated || !user) && window.location.pathname !== "/pulse") {
      const loginParams = new URLSearchParams();
      const curParams = new URLSearchParams(window.location.search);
      for (const k of ["reset_token", "auth_error", "email", "provider"]) {
        const val = curParams.get(k);
        if (val && val.trim()) loginParams.set(k, val.trim());
      }
      const rawPath = `${window.location.pathname}${window.location.search}`.replace(/^\/PMA(?=[/?#]|$)/, "/pma");
      const safeNext = sanitizeAuthReturnTo(rawPath, { allowPma: true });
      if (safeNext && safeNext.startsWith("/pma") && !curParams.get("reset_token")) {
        loginParams.set("next", safeNext);
      }
      const qs = loginParams.toString();
      window.location.replace(qs ? `/pulse?${qs}` : "/pulse");
    }
  }, [authChecking, isAuthenticated, user]);

  // --- AUTHENTICATION GATE ---
  // Always keep the login screen on canonical /pulse (redirecting unauthenticated /pma visitors).
  if (!isAuthenticated || !user || auth.isHandlingResetToken) {
    const redirectingToPulse =
      typeof window !== "undefined" &&
      !authChecking &&
      (!isAuthenticated || !user) &&
      window.location.pathname !== "/pulse";
    return (
      <>
        <Head>
          <title key="title">{auth.isHandlingResetToken ? "Set your Pulse password" : pageTitle}</title>
        </Head>
        {redirectingToPulse ? (
          <div style={{ minHeight: "100vh", background: "#ffffff" }} />
        ) : (
          <AuthGateView auth={auth} />
        )}
      </>
    );
  }

  if (!hasMounted) {
    const ssrNav = initialNav || activeNav || "home";
    const hasSsrClients = Array.isArray(initialClients) && initialClients.length > 0;
    const resolvedNavAlertCount = showAlertCounts
      ? (managedClient ? (managedClientAlertCount ?? 0) : currentLiveAlertCount)
      : undefined;
    const renderSsrHome = () => (hasSsrClients ? (
      <HomeView
        clients={initialClients}
        clientsWithFlags={triageEngine.clientsWithFlags}
        proactiveAlerts={triageEngine.proactiveAlerts}
        proactiveCountsByClient={triageEngine.proactiveCountsByClient}
        assignedByClient={assignedByClient}
        assignedAppIds={assignedAppIds}
        triageComplete={showAlertCounts}
        integrationsData={initialIntegrations?.allClients || []}
        user={user}
        isAdmin={isAdmin}
        executionControls={isAdmin ? executionControls : null}
        savingExecutionControl={isAdmin ? savingExecutionControl : null}
        executionControlsError={isAdmin ? executionControlsError : ""}
        onToggleExecutionControl={isAdmin ? handleToggleExecutionControl : undefined}
      />
    ) : (
      <PmaHomeSkeleton />
    ));
    const renderSsrNavContent = (nav) => {
      switch (nav) {
        case "home":
          return renderSsrHome();
        case "alerts":
          return <PmaAlertsSkeleton />;
        case "notes":
          return <PmaTasksSkeleton standalone />;
        case "jobs":
          return <PmaJobsTableSkeleton standalone />;
        case "outgoings":
        case "passthrough":
          return <PmaOutgoingsTableSkeleton standalone />;
        case "invoices":
          return <PmaInvoicesTableSkeleton standalone />;
        case "salaries":
          return <PmaSalariesSkeleton standalone />;
        case "commissions":
          return <PmaExpensesTableSkeleton standalone title="Commissions" />;
        case "expenses":
          return <PmaExpensesTableSkeleton standalone title="Expenses" />;
        case "nbtofind":
          return <PmaNBToFindSkeleton standalone />;
        case "budget":
          return <PmaBudgetSkeleton standalone title="Budget" />;
        case "year0":
          return <PmaBudgetSkeleton standalone title="Year 0" paddingBottom="60px" />;
        case "cash":
          return <PmaCashSkeleton standalone showKpis={true} containerVariant="compact1400" title="Cashflow forecast" />;
        case "taxes":
        case "vat":
          return <PmaVatSkeleton standalone />;
        case "views":
          return <PmaViewsSkeleton />;
        case "integrations":
          return <PmaIntegrationsSkeleton />;
        case "activity":
        case "appLog":
          return <PmaActivitySkeleton />;
        case "tools":
        case "setup":
        case "settings":
        case "crosscheck":
        case "clientTasks":
        case "demoClients":
        case "db":
        case "help":
          return <PmaSetupOverviewSkeleton standalone />;
        default:
          return renderSsrHome();
      }
    };
    return (
      <>
        <Head>
          <title key="title">{pageTitle}</title>
        </Head>
        <TriageProvider value={triageEngine}>
          <SnoozeAlertModal onSnoozeUpdated={(fpHash) => { if (fpHash) setLastUpdatedSnooze({ hash: fpHash, at: Date.now() }); setSnoozedRefreshKey((k) => k + 1); }} />
          <AlertNotesModal />
          <NavShell
            activeNav={ssrNav}
            user={user}
            clients={initialClients}
            homeAlertCount={resolvedNavAlertCount}
            integrationsCount={integrationsAttentionCount}
          >
            {renderSsrNavContent(ssrNav)}
          </NavShell>
        </TriageProvider>
      </>
    );
  }

  // ClientUser and Senior (Restricted) must never see or interact with PMA;
  // immediately render the Pulse shell + MonthViewSkeleton while router.replace("/pulse") completes.
  if (isPulseOnly) {
    return (
      <>
        <Head>
          <title key="title">{pageTitle}</title>
        </Head>
        <PortalShell
          clientName={singleAssignedName}
          clients={[]}
          onSelectClient={() => { }}
          activeView="month"
          onSelectView={() => { }}
          user={user}
          onLogout={logout}
          hasBudget={true}
          hasCash={true}
          setupStatus={null}
        >
          <MonthViewSkeleton />
        </PortalShell>
      </>
    );
  }

  // Pass-through wrapper to satisfy child components that still expect withModal
  function withModal(jsx) {
    return jsx;
  }

  // --- DYNAMIC VIEW ROUTER ---
  const renderActiveView = () => {
    // ── HOME SCREEN ─────────────────────────────────────────────────────────────
    if (activeNav === "home") {
      return (
        <HomeView
          clients={allOutgoingsClients}
          clientsWithFlags={triageEngine.clientsWithFlags}
          proactiveAlerts={triageEngine.proactiveAlerts}
          proactiveCountsByClient={triageEngine.proactiveCountsByClient}
          assignedByClient={assignedByClient}
          assignedAppIds={assignedAppIds}
          snoozedAlertCount={snoozedTaskCount}
          notesCount={pmaNotesCount}
          user={user}
          isAdmin={isAdmin}
          onGoToAlerts={handleNavAlerts}
          onGoToSnoozedAlerts={handleNavSnoozedAlerts}
          onGoToNotes={handleNavNotes}
          onGoToSetup={(clientName) => {
            handleNavSetup(clientName);
          }}
          onGoToIntegrations={handleNavIntegrations}
          onSelectClientAlerts={(clientName) => {
            handleNavAlerts();
            const target = String(clientName || "").trim().toLowerCase();
            const match =
              (triageEngine.clientsWithFlags || []).find(c => String(c.clientName || "").trim().toLowerCase() === target) ||
              (allOutgoingsClients || []).find(c => String(c.clientName || "").trim().toLowerCase() === target) ||
              (allClientsMap && (allClientsMap[clientName] || Object.values(allClientsMap).find(c => String(c.clientName || "").trim().toLowerCase() === target))) ||
              { clientName };
            if (match) triageEngine.selectClient(match);
          }}
          triageComplete={showAlertCounts}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          integrationsData={integrationsRawData?.allClients || []}
          systemHealth={isAdmin ? triageEngine.systemHealth : null}
          checkingSystemHealth={triageEngine.checkingSystemHealth}
          onRecheckSystemHealth={() => triageEngine.refreshSystemHealth(true)}
          rerunningHealthChecks={triageEngine.rerunningHealthChecks}
          onRerunHealthChecks={isAdmin ? triageEngine.rerunHealthChecks : undefined}
          clearingApi500Errors={triageEngine.clearingApi500Errors}
          onClearApi500Errors={isAdmin ? triageEngine.clearApi500Errors : undefined}
          clearingUiClientCrashes={triageEngine.clearingUiClientCrashes}
          onClearUiClientCrashes={isAdmin ? triageEngine.clearUiClientCrashes : undefined}
          executionControls={isAdmin ? executionControls : null}
          savingExecutionControl={isAdmin ? savingExecutionControl : null}
          executionControlsError={isAdmin ? executionControlsError : ""}
          onToggleExecutionControl={isAdmin ? handleToggleExecutionControl : undefined}
          overdueInvoicesSummary={homeOverdueSummary}
          overdueInvoicesLoading={homeOverdueLoading}
          overdueInvoicesError={homeOverdueError}
          stalePipelineSummary={homeStaleSummary}
          stalePipelineLoading={homeStaleLoading}
          stalePipelineError={homeStaleError}
          onRefreshOperationalSummaries={(which) => fetchHomeOperationalSummaries({ which: which || "all", silent: false })}
          onGoToClientOverdueInvoices={handleGoToClientOverdueInvoices}
          onGoToClientStalePipeline={handleGoToClientStalePipeline}
        />
      );
    }

    // ── ALERTS SCREEN ───────────────────────────────────────────────────────────
    if (activeNav === "alerts") {
      const effectiveTab = screen === "ignoredAlerts" ? "ignored" : alertsTab;
      const topAlertsTabBar = (
        <AlertsTopTabBar
          activeTab={effectiveTab}
          onSelectTab={handleSelectAlertsTab}
          alertsCount={showAlertCounts ? (managedClient ? (managedClientAlertCount ?? 0) : currentLiveAlertCount) : null}
          snoozedCount={snoozedTaskCount > 0 ? snoozedTaskCount : null}
          ignoredCount={Array.isArray(ignoredAlerts) && ignoredAlerts.length > 0 ? ignoredAlerts.length : null}
          isAdmin={isAdmin}
        />
      );

      // Screen: Ignored Alerts
      if (screen === "ignoredAlerts") {
        if (!isAdmin) {
          return null;
        }
        return (
          <IgnoredAlertsView
            styles={styles}
            topTabsBar={topAlertsTabBar}
            getFlagName={getFlagName}
            PROACTIVE_TYPE_LABELS={PROACTIVE_TYPE_LABELS}
            acceptError={acceptError}
            setAcceptError={setAcceptError}
            isLoadingIgnored={isLoadingIgnored}
            ignoredAlerts={ignoredAlerts}
            isUnignoring={isUnignoring}
            unignoreAlert={unignoreAlert}
            setScreen={setScreen}
          />
        );
      }

      // Tab: Snoozed alerts (shared per client)
      if (effectiveTab === "snoozed") {
        return (
          <SnoozedAlertsTabView
            styles={styles}
            topTabsBar={topAlertsTabBar}
            allClients={allOutgoingsClients}
            managedClient={managedClient}
            isAdmin={isAdmin}
            user={user}
            refreshKey={snoozedRefreshKey}
            lastUpdatedSnooze={lastUpdatedSnooze}
            onSwitchToActiveAlerts={(clientName) => {
              handleSelectAlertsTab("alerts");
              if (clientName) {
                const target = String(clientName).trim().toLowerCase();
                const match =
                  (triageEngine.clientsWithFlags || []).find(c => String(c.clientName || "").trim().toLowerCase() === target) ||
                  (allOutgoingsClients || []).find(c => String(c.clientName || "").trim().toLowerCase() === target);
                if (match) triageEngine.selectClient(match);
              }
            }}
          />
        );
      }

      // Tab: Actioned & acknowledged alerts history
      if (effectiveTab === "actioned") {
        return (
          <ActionedAlertsTabView
            styles={styles}
            topTabsBar={topAlertsTabBar}
            allClients={allOutgoingsClients}
            managedClient={managedClient}
            isAdmin={isAdmin}
          />
        );
      }

      // Screen: Triage Analysis
      if (screen === "triageAnalysis" && selectedClient && clientAlerts.length > 0) {
        return (
          <TriageAnalysisView
            styles={styles}
            setScreen={setScreen}
            getFlagName={getFlagName}
            setActiveNav={setActiveNav}
            isAdmin={isAdmin}
            user={user}
          />
        );
      }

      // Screen: Alert Selection
      if (screen === "alertSelection" && selectedClient) {
        return (
          <AlertSelectionView
            styles={styles}
            setScreen={setScreen}
            getFlagName={getFlagName}
            getAlertSummary={getAlertSummary}
            PROACTIVE_TYPE_LABELS={PROACTIVE_TYPE_LABELS}
            openCreateTaskModal={openSnoozeModal}
            setActiveNav={setActiveNav}
            onNavInvoices={handleNavInvoicesForClient}
            onNavOutgoings={handleNavOutgoingsForClient}
            onNavPassThrough={handleNavPassThroughForClient}
            onNavCommissions={handleNavCommissionsForClient}
            isAdmin={isAdmin}
            user={user}
            managedClient={managedClient}
            onClearManagedClient={handleClearManagedClient}
            allClients={allOutgoingsClients}
            isSingleClientUser={isSingleClientUser}
            isAssignOverlayOpen={Boolean(alertAssignOverlay)}
          />
        );
      }

      // Screen: Client Selection (Main Alerts List)
      if (sessionId || (!isLoading && (triageEngine.clientsWithFlags || []).length >= 0)) {
        return (
          <ClientSelectionView
            styles={styles}
            topTabsBar={topAlertsTabBar}
            isLoading={isLoading}
            error={error}
            getFlagName={getFlagName}
            PROACTIVE_TYPE_LABELS={PROACTIVE_TYPE_LABELS}
            user={user}
            managedClient={managedClient}
            onClearManagedClient={handleClearManagedClient}
            isSingleClientUser={isSingleClientUser}
          />
        );
      }

      if (isLoading) {
        return <PmaAlertsSkeleton />;
      }

      return (
        <div className="pma-page-container" style={styles.container}>
          <div style={styles.header}>
            <h1 style={styles.title}>Alerts</h1>
            <p style={styles.subtitle}>{error ? error : "Initialising..."}</p>
          </div>
          {error && <div style={styles.errorBanner}>{error}</div>}
        </div>
      );
    }

    // ── OUTGOINGS / CONTRACTORS SCREEN ──────────────────────────────────────────
    if (activeNav === "outgoings") {
      return (
        <OutgoingsView
          key="contractors"
          screenMode="contractors"
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          withModal={withModal}
          isAdmin={isAdmin}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={outgoingsInitialClient || editStickyClient}
          onSelectClient={(c) => {
            setEditStickyClient(c);
            if (!c) setOutgoingsInitialClient(null);
          }}
        />
      );
    }

    // ── PASS-THROUGH COSTS SCREEN ───────────────────────────────────────────────
    if (activeNav === "passthrough") {
      if (isPassThroughFallbackToContractors) {
        return (
          <OutgoingsView
            key="contractors-fallback"
            screenMode="contractors"
            allOutgoingsClients={allOutgoingsClients}
            styles={styles}
            withModal={withModal}
            isAdmin={isAdmin}
            managedClient={managedClient}
            onClearManagedClient={handleClearManagedClient}
            initialClient={outgoingsInitialClient || editStickyClient}
            onSelectClient={(c) => {
              setEditStickyClient(c);
              if (!c) setOutgoingsInitialClient(null);
            }}
          />
        );
      }
      return (
        <OutgoingsView
          key="passthrough"
          screenMode="passthrough"
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          withModal={withModal}
          isAdmin={isAdmin}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={outgoingsInitialClient || editStickyClient}
          onSelectClient={(c) => {
            setEditStickyClient(c);
            if (!c) setOutgoingsInitialClient(null);
          }}
        />
      );
    }

    // ── INVOICES SCREEN ─────────────────────────────────────────────────────────
    if (activeNav === "invoices") {
      return (
        <InvoicesView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          isAdmin={isAdmin}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={invoicesInitialClient || editStickyClient}
          onSelectClient={(c) => {
            setEditStickyClient(c);
            if (!c) setInvoicesInitialClient(null);
          }}
          initialSubTab={invoicesDeepLink.subtab}
          initialFilter={invoicesDeepLink.filter}
          initialNavSeq={invoicesDeepLink.seq}
          onSubTabChange={(nextSub) =>
            setInvoicesDeepLink((prev) => ({ ...prev, subtab: nextSub || "" }))
          }
          onFilterChange={(nextFilter) =>
            setInvoicesDeepLink((prev) => ({ ...prev, filter: nextFilter && nextFilter !== "all" ? nextFilter : "" }))
          }
        />
      );
    }

    // ── SALARIES SCREEN ─────────────────────────────────────────────────────────
    if (activeNav === "salaries") {
      return (
        <SalariesView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
        />
      );
    }

    // ── COMMISSIONS SCREEN ──────────────────────────────────────────────────────
    if (activeNav === "commissions") {
      return (
        <CommissionsView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
        />
      );
    }

    // ── EXPENSES SCREEN ─────────────────────────────────────────────────────────
    if (activeNav === "expenses") {
      return (
        <ExpensesView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
        />
      );
    }

    // ── NEW BUSINESS TO FIND SCREEN ─────────────────────────────────────────────
    if (activeNav === "nbtofind") {
      return (
        <NBToFindView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
        />
      );
    }

    // ── BUDGET SCREEN ───────────────────────────────────────────────────────────
    if (activeNav === "budget") {
      return (
        <BudgetView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
        />
      );
    }

    // ── CASH SCREEN ─────────────────────────────────────────────────────────────
    if (activeNav === "cash") {
      return (
        <CashView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
        />
      );
    }

    // ── TAXES SCREEN ────────────────────────────────────────────────────────────
    if (activeNav === "taxes" || activeNav === "vat") {
      return (
        <VATView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
        />
      );
    }

    // ── YEAR 0 SCREEN ───────────────────────────────────────────────────────────
    if (activeNav === "year0") {
      return (
        <Year0EditView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={managedClient || setupClientName}
          onSelectClient={(c) => setSetupClientName(typeof c === "string" ? c : (c?.clientName || ""))}
          onBackToSetup={(clientName) => handleNavSetup(clientName || managedClient?.clientName || setupClientName)}
          onRegisterNavGuard={registerNavGuard}
        />
      );
    }

    // ── TOOLS SCREEN ─────────────────────────────────────────────────────────────
    if (activeNav === "tools") {
      return (
        <ToolsView
          allOutgoingsClients={allOutgoingsClients}
          allClientsLoaded={allClientsLoaded}
          styles={styles}
          withModal={withModal}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          isAdmin={isAdmin}
          activeSubView={eomSubView}
          onSelectSubView={setEomSubView}
        />
      );
    }

    // ── JOBS SCREEN ─────────────────────────────────────────────────────────────
    if (activeNav === "jobs") {
      return (
        <JobsView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          initialClient={editStickyClient}
          onSelectClient={setEditStickyClient}
          isAdmin={isAdmin}
          initialFilter={jobsDeepLink.filter}
          initialType={jobsDeepLink.type}
          initialMode={jobsDeepLink.mode}
          initialFilterSeq={jobsDeepLink.seq}
          onFilterChange={(nextFilter, meta) =>
            setJobsDeepLink((prev) => ({
              ...prev,
              filter: nextFilter && nextFilter !== "all" ? nextFilter : "",
              type: meta?.type && meta.type !== "all" ? meta.type : "",
              mode: meta?.type === "retainer" && meta?.mode && meta.mode !== "all" ? meta.mode : "",
            }))
          }
          onNavigateToInvoice={() =>
            navigateWithGuard(() => {
              const target = managedClient || editStickyClient;
              if (target) setInvoicesInitialClient(target);
              setInvoicesDeepLink({ subtab: "byInvoiceNo", filter: "", seq: Date.now() });
              setActiveNav("invoices");
              loadClients();
            })
          }
          onNavigateToDirectCost={() =>
            navigateWithGuard(() => {
              const target = managedClient || editStickyClient;
              if (target) setOutgoingsInitialClient(target);
              setActiveNav(isPassThroughFallbackToContractors ? "outgoings" : "passthrough");
              loadClients(true);
            })
          }
        />
      );
    }

    // ── INTEGRATIONS SCREEN ─────────────────────────────────────────────────
    if (activeNav === "integrations") {
      return (
        <IntegrationsView
          allOutgoingsClients={allOutgoingsClients}
          user={user}
          isAdmin={isAdmin}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          onStatusRefresh={handleIntegrationsStatusRefresh}
        />
      );
    }

    // ── SETUP SCREEN ─────────────────────────────────────────────────────────
    if (activeNav === "setup") {
      return (
        <SetupView
          allOutgoingsClients={allOutgoingsClients}
          initialClientName={managedClient ? managedClient.clientName : setupClientName}
          onSelectClient={setSetupClientName}
          onGoToBudget={handleNavBudget}
          onGoToYear0={handleNavYear0}
          user={user}
          isAdmin={isAdmin}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          onEditingProcessChange={setSetupEditingProcess}
          onClientsChanged={() => {
            invalidateAllControlPlaneBrowserCaches();
            try {
              localStorage.removeItem("pulse_cached_integrations_data");
              localStorage.removeItem("pulse_cached_integrations_badge");
            } catch { }
            loadClients(true);
            fetchIntegrationsStatus();
            reloadFromCache?.(true);
          }}
        />
      );
    }

    // ── SETTINGS SCREEN ─────────────────────────────────────────────────────────
    if (activeNav === "settings") {
      return (
        <SettingsView
          allOutgoingsClients={allOutgoingsClients}
          getFlagName={getFlagName}
          withModal={withModal}
          isAdmin={isAdmin}
          user={user}
          managedClient={managedClient}
          initialClientName={managedClient ? managedClient.clientName : settingsClientName}
          initialSection={settingsSection}
          initialSubsection={settingsSubsection}
          initialSettingsMode={settingsModeOverride}
          initialHighlightSettingId={pendingSettingHighlightId}
          onClearSubsection={() => setSettingsSubsection("")}
          onClearHighlightSetting={() => {
            setPendingSettingHighlightId("");
            setSettingsModeOverride("");
          }}
          onSettingsModeChange={(m) => setActiveSettingsMode(m || "client")}
          onSelectClient={(cName) => {
            setSettingsClientName(cName || "");
            if (managedClient && cName && managedClient.clientName !== cName) {
              setManagedClient(cName);
            }
            setSettingsSubsection("");
          }}
          onSelectSection={(sec) => {
            setSettingsSection(sec || "main");
            setSettingsSubsection("");
          }}
          onRegisterNavGuard={registerNavGuard}
          onClientsChanged={() => {
            invalidateAllControlPlaneBrowserCaches();
            try {
              localStorage.removeItem("pulse_cached_integrations_data");
              localStorage.removeItem("pulse_cached_integrations_badge");
            } catch { }
            loadClients(true);
            fetchIntegrationsStatus();
            reloadFromCache?.(true);
          }}
        />
      );
    }

    // ── CROSS-CHECK SCREEN (ADMIN ONLY) ────────────────────────────────────────
    if (activeNav === "crosscheck" && isAdmin) {
      return (
        <CrossCheckView
          isAdmin={isAdmin}
          allClients={allOutgoingsClients}
          managedClient={managedClient}
          initialClientName={crossCheckClientName}
          initialMonthYm={crossCheckMonth}
          onSelectClient={(name) => setCrossCheckClientName(name || "")}
          onSelectMonth={(ym) => setCrossCheckMonth(ym || "")}
        />
      );
    }

    // ── CLIENT-SPECIFIC TASKS SCREEN (ADMIN ONLY) ──────────────────────────────
    if (activeNav === "clientTasks" && isAdmin) {
      return (
        <ClientTasksView
          isAdmin={isAdmin}
          user={user}
          allClients={allOutgoingsClients}
          managedClient={managedClient}
          initialClientKey={clientTasksClientName}
          onSelectClientKey={(val) => setClientTasksClientName(val || "")}
        />
      );
    }

    // ── DEMO CLIENTS MANAGER SCREEN (ADMIN ONLY) ───────────────────────────────
    if (activeNav === "demoClients" && isAdmin) {
      return <DemoClientsView isAdmin={isAdmin} user={user} />;
    }

    // ── DB SCREEN (ADMIN ONLY) ─────────────────────────────────────────────────
    if (activeNav === "db" && isAdmin) {
      return (
        <DbView
          isAdmin={isAdmin}
          user={user}
          managedClient={managedClient}
          initialClientName={dbClientName}
          onSelectClient={(name) => setDbClientName(name || "")}
        />
      );
    }

    // ── VIEWS SCREEN ────────────────────────────────────────────────────────────
    if (activeNav === "views") {
      return (
        <ViewsScreen
          allClients={allOutgoingsClients}
          styles={styles}
          isAdmin={isAdmin}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
          activeTab={activeViewTab}
          onSelectTab={setActiveViewTab}
          initialClient={viewsStickyClient}
          onSelectClient={setViewsStickyClient}
        />
      );
    }

    // ── ACTIVITY / APP LOG SCREEN ──────────────────────────────────────────────
    if (activeNav === "activity" || activeNav === "appLog") {
      return (
        <ActivityView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          isAdmin={isAdmin}
          user={user}
          managedClient={managedClient}
          onClearManagedClient={handleClearManagedClient}
        />
      );
    }

    // ── CLIENT NOTES SCREEN ─────────────────────────────────────────────────────
    if (activeNav === "notes") {
      return (
        <ClientNotesView
          clients={allOutgoingsClients}
          managedClient={managedClient}
          initialNoteId={notesInitialId}
          onClearManagedClient={handleClearManagedClient}
          onNotesCountChange={(cnt) => setPmaNotesCount(Number(cnt || 0))}
        />
      );
    }

    // ── HELP CENTRE SCREEN ──────────────────────────────────────────────────────
    if (activeNav === "help") {
      return (
        <PmaHelpCentreView
          isAdmin={isAdmin}
          initialArticleId={helpArticleId}
          initialCategory={helpCategory}
          onArticleChange={(artId, catId) => {
            setHelpArticleId(artId || "");
            setHelpCategory(catId || "");
          }}
          onJumpToSetting={handleJumpToSetting}
        />
      );
    }

    // ── DEFAULT FALLBACK SCREEN ─────────────────────────────────────────────────
    return (
      <div className="pma-page-container" style={styles.container}>
        <div style={styles.header}>
          <h1 style={styles.title}>Pulse Management Area</h1>
          <p style={styles.subtitle}>{isLoading ? "Loading..." : error ? error : "Initialising..."}</p>
        </div>
        {error && <div style={styles.errorBanner}>{error}</div>}
        {isLoading && (
          <div style={{ textAlign: "center", padding: "40px" }}>
            <Spinner size={28} color="#0066cc" />
            <div style={{ marginTop: "12px", color: "#666" }}>Loading data...</div>
          </div>
        )}
      </div>
    );
  };

  // --- FINAL RENDER ---
  return (
    <>
      <Head>
        <title key="title">{pageTitle}</title>
      </Head>
      <TriageProvider value={triageEngine}>
      <PmaHelpProvider
        isAdmin={isAdmin}
        context={{
          activeNav,
          alertsTab: screen === "ignoredAlerts" ? "ignored" : alertsTab,
          activeViewTab,
          eomSubView,
          settingsMode: activeSettingsMode,
          settingsSection,
          setupEditingProcess,
        }}
        onOpenHelpCentre={handleNavHelp}
        onJumpToSetting={handleJumpToSetting}
      >
      <SnoozeAlertModal onSnoozeUpdated={(fpHash) => { if (fpHash) setLastUpdatedSnooze({ hash: fpHash, at: Date.now() }); setSnoozedRefreshKey((k) => k + 1); }} />
      <AlertNotesModal />
      <NavShell
        activeNav={activeNav}
        activeViewTab={activeViewTab}
        onSelectViewTab={handleNavViews}
        onHome={handleNavHome}
        onAlerts={handleNavAlerts}
        onOverview={handleNavOverview}
        onNotes={handleNavNotes}
        onActivity={handleNavActivity}
        onAppLog={handleNavAppLog}
        onOutgoings={handleNavOutgoings}
        onPassThrough={handleNavPassThrough}
        onInvoices={handleNavInvoices}
        onJobs={handleNavJobs}
        onSalaries={handleNavSalaries}
        onCommissions={handleNavCommissions}
        onExpenses={handleNavExpenses}
        onNBToFind={handleNavNBToFind}
        onBudget={handleNavBudget}
        onCash={handleNavCash}
        onVat={handleNavVat}
        onViews={handleNavViews}
        onTools={handleNavTools}
        onIntegrations={handleNavIntegrations}
        onSetup={handleNavSetup}
        onSettings={handleNavSettings}
        onCrossCheck={handleNavCrossCheck}
        onClientTasks={handleNavClientTasks}
        onDemoClients={handleNavDemoClients}
        onDb={handleNavDb}
        homeAlertCount={showAlertCounts ? (managedClient ? (managedClientAlertCount ?? 0) : currentLiveAlertCount) : undefined}
        homeWarning={Boolean(isAdmin && triageEngine.systemHealth && !triageEngine.systemHealth.healthy && triageEngine.systemHealth.issues?.length > 0)}
        notesCount={pmaNotesCount}
        integrationsCount={integrationsAttentionCount}
        user={user}
        onLogout={logout}
        clients={allOutgoingsClients}
        managedClient={managedClient}
        activeEditClient={editStickyClient || outgoingsInitialClient || invoicesInitialClient}
        isSingleClientUser={isSingleClientUser}
        singleClient={singleClient}
        onSelectManagedClient={(c) => navigateWithGuard(() => setManagedClient(c))}
        onClearManagedClient={() => navigateWithGuard(() => handleClearManagedClient())}
        onBeforeNavigateToPulse={(proceed) => navigateWithGuard(() => { fireOutgoingsPullIfPending(); proceed(); })}
      >
        <div ref={pmaQuickSumScopeRef} data-pma-quick-sum-scope="true">
          <ErrorBoundary
            key={`${activeNav}:${activeViewTab || ""}:${managedClient?.clientId || managedClient?.clientName || ""}`}
            fallbackTitle="This view encountered an unexpected error"
            isAdmin={isAdmin}
            onReset={() => setActiveNav("home")}
          >
            {renderActiveView()}
          </ErrorBoundary>
          {alertAssignOverlay && resolvedOverlayClient && (
            <AlertUnassignedModalHost
              mode={
                alertAssignOverlay.mode === "invoices"
                  ? "invoices"
                  : alertAssignOverlay.mode === "passthrough"
                    ? "passthrough"
                    : "contractors"
              }
              client={resolvedOverlayClient}
              isAdmin={isAdmin}
              onClose={handleCloseAlertAssignOverlay}
            />
          )}
        </div>
        <PmaQuickSumBar
          scopeRef={pmaQuickSumScopeRef}
          resetKey={`${activeNav}:${activeViewTab || ""}:${managedClient?.clientId || editStickyClient?.clientId || ""}`}
        />
      </NavShell>
      </PmaHelpProvider>
    </TriageProvider>
    </>
  );
}

export async function getServerSideProps() {
  return {
    redirect: {
      destination: "/pma",
      permanent: false,
    },
  };
}