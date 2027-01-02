import React, { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from "react";
import Head from "next/head";
import dynamic from "next/dynamic";
import { useRouter } from "next/router";
import { useAuth } from "../../hooks/useAuth";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import AuthGateView from "../../components/AuthGateView";
import PortalShell from "../../components/portal/PortalShell";
import MonthView from "../../components/portal/MonthView";
import ErrorBoundary from "../../components/ErrorBoundary";
import {
  MonthViewSkeleton,
  PerformanceSkeleton,
  BreakdownViewSkeleton,
  CashflowSkeleton,
  BudgetSkeleton,
  PortalTableSkeleton,
} from "../../components/Skeleton";
import CompanyChooser from "../../components/portal/CompanyChooser";
import Spinner from "../../components/Spinner";
import { PulseNotesProvider } from "../../contexts/PulseNotesContext";
import { PulseCompareProvider } from "../../contexts/PulseCompareContext";
import { PortalHelpProvider } from "../../contexts/PortalHelpContext";
import { PortalJobModalProvider } from "../../contexts/PortalJobModalContext";
import {
  normalizePortalViewSlug,
  buildPortalViewSwitchUrl,
  ALL_VIEW_STATE_PARAM_KEYS,
} from "../../utils/portalUrlState";
import {
  hydratePortalKeyDataPayload,
  hydratePortalInvoicesPayload,
  hydratePortalDirectCostsPayload,
} from "../../utils/portalPayloadCompact";
import {
  broadcastClientDataChanged,
  subscribeClientDataChanged,
  doesSyncEventMatchClient,
} from "../../utils/clientDataSync";
import { sanitizeSpreadsheetTerms, stripRawSheetFieldsFromClient } from "../../utils/sanitizeSpreadsheetTerms";
import { computePortalClientFlagPatch, applyPortalClientFlagPatch } from "../../utils/portalMenuFlags";

const PORTAL_FETCH_TIMEOUT_MS = process.env.NODE_ENV === "development" ? 60000 : 15000;
const PORTAL_KEYDATA_TIMEOUT_MS = process.env.NODE_ENV === "development" ? 60000 : 20000;
const PORTAL_VIEW_STALE_AFTER_MS = 45000;
const PORTAL_CLIENT_SNAPSHOT_LIMIT = 15;
const SWR_FOLLOWUP_DELAY_MS = 1500;

const portalChunkLoaders = {
  dashboard: () => import("../../components/portal/PerformanceFYView"),
  ytd: () => import("../../components/portal/PerformanceYTDView"),
  perfBreakdown: () => import("../../components/portal/PerformanceBreakdownView"),
  cash: () => import("../../components/portal/CashflowView"),
  cashBreakdown: () => import("../../components/portal/CashflowBreakdownView"),
  jobs: () => import("../../components/portal/PortalJobsView"),
  invoices: () => import("../../components/portal/PortalInvoicesView"),
  passthrough: () => import("../../components/portal/PortalDirectCostsView"),
  outgoings: () => import("../../components/portal/PortalOutgoingsView"),
  salaries: () => import("../../components/portal/PortalSalariesView"),
  commissions: () => import("../../components/portal/PortalCommissionsView"),
  taxes: () => import("../../components/portal/PortalTaxesView"),
  nbtofind: () => import("../../components/portal/PortalNBToFindView"),
  viewBudget: () => import("../../components/portal/BudgetView"),
  budgetVariance: () => import("../../components/portal/BudgetVarianceView"),
  scenarios: () => import("../../components/portal/ScenariosView"),
  leadSourceAnalysis: () => import("../../components/portal/LeadSourceAnalysisView"),
};

let _portalChunksPrewarmed = false;

function resolvePortalTaxesCacheTypeForRole({ canManageTaxes = false, isSeniorRestricted = false } = {}) {
  if (canManageTaxes) return "portal_taxes_mgr";
  if (isSeniorRestricted) return "portal_taxes_sr";
  return "portal_taxes_std";
}

const PerformanceFYView = dynamic(() => import("../../components/portal/PerformanceFYView"), {
  loading: () => <PerformanceSkeleton isYtd={false} />,
});
const PerformanceYTDView = dynamic(() => import("../../components/portal/PerformanceYTDView"), {
  loading: () => <PerformanceSkeleton isYtd={true} />,
});
const PerformanceBreakdownView = dynamic(() => import("../../components/portal/PerformanceBreakdownView"), {
  loading: () => <BreakdownViewSkeleton />,
});
const CashflowView = dynamic(() => import("../../components/portal/CashflowView"), {
  loading: () => <CashflowSkeleton />,
});
const CashflowBreakdownView = dynamic(() => import("../../components/portal/CashflowBreakdownView"), {
  loading: () => <BreakdownViewSkeleton isCashflow={true} />,
});
const PortalJobsView = dynamic(() => import("../../components/portal/PortalJobsView"), {
  loading: () => <PortalTableSkeleton title="Jobs" columns={7} />,
});
const PortalJobsModalHost = dynamic(() => import("../../components/portal/PortalJobsView"), {
  loading: () => null,
});
const PortalInvoicesView = dynamic(() => import("../../components/portal/PortalInvoicesView"), {
  loading: () => <PortalTableSkeleton title="Invoices" columns={8} />,
});
const PortalDirectCostsView = dynamic(() => import("../../components/portal/PortalDirectCostsView"), {
  loading: () => <PortalTableSkeleton title="Pass-through costs" columns={8} />,
});
const PortalOutgoingsView = dynamic(() => import("../../components/portal/PortalOutgoingsView"), {
  loading: () => <PortalTableSkeleton title="Outgoings" columns={7} />,
});
const PortalSalariesView = dynamic(() => import("../../components/portal/PortalSalariesView"), {
  loading: () => <PortalTableSkeleton title="Salaries" columns={6} />,
});
const PortalCommissionsView = dynamic(() => import("../../components/portal/PortalCommissionsView"), {
  loading: () => <PortalTableSkeleton title="Commissions" columns={6} />,
});
const PortalTaxesView = dynamic(() => import("../../components/portal/PortalTaxesView"), {
  loading: () => <PortalTableSkeleton title="Taxes" columns={7} />,
});
const PortalNBToFindView = dynamic(() => import("../../components/portal/PortalNBToFindView"), {
  loading: () => <PortalTableSkeleton title="New business to find" columns={5} />,
});
const BudgetView = dynamic(() => import("../../components/portal/BudgetView"), {
  loading: () => <BudgetSkeleton />,
});
const BudgetVarianceView = dynamic(() => import("../../components/portal/BudgetVarianceView"), {
  loading: () => <BudgetSkeleton />,
});
const ScenariosView = dynamic(() => import("../../components/portal/ScenariosView"), {
  loading: () => <PerformanceSkeleton isYtd={false} />,
});
const LeadSourceAnalysisView = dynamic(() => import("../../components/portal/LeadSourceAnalysisView"), {
  loading: () => <PerformanceSkeleton isYtd={false} />,
});
const SetupHoldingGate = dynamic(() => import("../../components/portal/SetupHoldingGate"), {
  loading: () => <MonthViewSkeleton />,
});
const PortalHelpCentreView = dynamic(() => import("../../components/portal/PortalHelpCentreView"), {
  loading: () => <PerformanceSkeleton isYtd={false} />,
});

function portalEmailScopeKey(email) {
  return String(email || "").trim().toLowerCase().replace(/[^a-z0-9@._-]/g, "_");
}

function getScopedStorageKey(baseKey, email) {
  const scope = portalEmailScopeKey(email);
  return scope ? `${baseKey}:${scope}` : baseKey;
}

// Client-only helper (must only be called inside useEffect, never during SSR/render)
function readPendingStoredPortalClient(userObj, routerQuery, currentClientId) {
  if (typeof window === "undefined" || !userObj) return null;
  try {
    const urlParams = new URLSearchParams(window.location.search);
    if (routerQuery?.choose === "true" || urlParams.get("choose") === "true") return null;
    const queryClient =
      (typeof routerQuery?.client === "string" && routerQuery.client) ||
      urlParams.get("client") ||
      "";
    const scopedObjKey = getScopedStorageKey("pulse_portal_active_client_obj", userObj?.email);
    const savedObj = localStorage.getItem(scopedObjKey) || localStorage.getItem("pulse_portal_active_client_obj");
    if (!savedObj) return null;
    const parsed = JSON.parse(savedObj);
    if (!parsed?.clientId) return null;
    const isAuthorized = Boolean(
      userObj?.isAdmin ||
      (Array.isArray(userObj?.assignedClients) &&
        userObj.assignedClients.some(
          (a) => String(a || "").trim().toLowerCase() === String(parsed.clientName || "").trim().toLowerCase()
        ))
    );
    if (!isAuthorized) return null;
    if (
      queryClient &&
      String(parsed.clientName || "").trim().toLowerCase() !== String(queryClient).trim().toLowerCase()
    ) {
      return null;
    }
    if (currentClientId && parsed.clientId === currentClientId) return null;
    return parsed;
  } catch {
    return null;
  }
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export default function PortalPage({
  initialUser = null,
  initialSetupClient = null,
  initialSetupStatus = null,
  initialClients = null,
  initialSelectedClient = null,
  initialPayload = null,
  initialPerformanceData = null,
  initialResetToken = "",
  initialResetMeta = null
}) {
  const router = useRouter();
  const auth = useAuth(initialUser, initialResetToken, initialResetMeta);
  const { isAuthenticated, authChecking, user, logout } = auth;
  const appGlobals = useOptionalAppGlobals();
  const getCachedClientData = appGlobals?.getCachedClientData;
  const setCachedClientData = appGlobals?.setCachedClientData;
  const invalidateCachedClientData = appGlobals?.invalidateCachedClientData;

  const isSeniorRestricted = Boolean(
    user?.isSenior ||
    user?.role === "Senior (Restricted)" ||
    String(user?.role || "").toLowerCase().includes("senior")
  );
  const isReadOnly = Boolean(user?.isReadOnly);
  const realIsAdminOrManager = Boolean(
    !isReadOnly && (user?.isAdmin || user?.role === "Admin" || user?.role === "ClientManager")
  );
  const [isViewingAsClientUser, setIsViewingAsClientUser] = useState(false);

  useEffect(() => {
    if (!realIsAdminOrManager) {
      setIsViewingAsClientUser(false);
      return;
    }
    if (typeof window === "undefined") return;
    try {
      const saved = sessionStorage.getItem(
        getScopedStorageKey("pulse_portal_view_as_client_user", user?.email)
      );
      setIsViewingAsClientUser(saved === "1");
    } catch {
      setIsViewingAsClientUser(false);
    }
  }, [realIsAdminOrManager, user?.email]);

  const activeViewAsClientUser = Boolean(realIsAdminOrManager && isViewingAsClientUser);

  const portalUser = useMemo(() => {
    if (!user || !activeViewAsClientUser) return user;
    return {
      ...user,
      role: "ClientUser",
      isAdmin: false,
      isClientUser: true,
      isSenior: false,
    };
  }, [user, activeViewAsClientUser]);

  const isAdminOrManager = Boolean(
    !isReadOnly && (portalUser?.isAdmin || portalUser?.role === "Admin" || portalUser?.role === "ClientManager")
  );
  const isClientUser = !isAdminOrManager;
  const effectiveIsSysAdmin = Boolean(
    !isReadOnly && (portalUser?.isAdmin || portalUser?.role === "Admin")
  );

  const handleSetViewAsClientUser = useCallback(
    (nextVal) => {
      const nextActive = Boolean(nextVal && realIsAdminOrManager);
      setIsViewingAsClientUser(nextActive);
      if (typeof window !== "undefined") {
        try {
          const storageKey = getScopedStorageKey("pulse_portal_view_as_client_user", user?.email);
          if (nextActive) {
            sessionStorage.setItem(storageKey, "1");
          } else {
            sessionStorage.removeItem(storageKey);
          }
        } catch { }
      }
      setJobModalTarget(null);
      if (nextActive) {
        setIsPreviewSetup(false);
        if (typeof window !== "undefined") {
          try {
            const p = new URLSearchParams(window.location.search);
            if (p.has("preview")) {
              p.delete("preview");
              const qs = p.toString();
              window.history.replaceState(
                window.history.state,
                "",
                `${window.location.pathname}${qs ? `?${qs}` : ""}`
              );
            }
          } catch { }
        }
      }
    },
    [realIsAdminOrManager, user?.email]
  );

  // Read instant client-side handoff from PMA NavShell (never present during SSR HTML hydration)
  const navHandoffRef = useRef(undefined);
  if (navHandoffRef.current === undefined) {
    if (typeof window !== "undefined" && window.__PULSE_PORTAL_HANDOFF__) {
      const h = window.__PULSE_PORTAL_HANDOFF__;
      const isFresh = Boolean(h.timestamp && Date.now() - h.timestamp < 30000);
      const urlParams = new URLSearchParams(window.location.search);
      const isChoose = router.query.choose === "true" || urlParams.get("choose") === "true";
      const queryClient =
        (typeof router.query.client === "string" && router.query.client) ||
        urlParams.get("client") ||
        "";
      const matchesClient =
        !queryClient ||
        !h.client?.clientName ||
        String(h.client.clientName).trim().toLowerCase() === String(queryClient).trim().toLowerCase();
      navHandoffRef.current = isFresh && !isChoose && matchesClient ? h : null;
    } else {
      navHandoffRef.current = null;
    }
  }
  const navHandoff = navHandoffRef.current;

  const baseSsrClient = initialSetupClient || initialSelectedClient || initialUser?.initialSetupClient || null;
  const ssrActiveClient =
    baseSsrClient &&
      !baseSsrClient.clientId &&
      navHandoff?.client?.clientId &&
      String(baseSsrClient.clientName || "").trim().toLowerCase() ===
      String(navHandoff.client.clientName || "").trim().toLowerCase()
      ? { ...navHandoff.client, ...baseSsrClient, clientId: navHandoff.client.clientId }
      : baseSsrClient || navHandoff?.client || null;

  const [clients, setClients] = useState(() => {
    if (Array.isArray(initialClients) && initialClients.length > 0) return initialClients;
    if (Array.isArray(navHandoff?.clients) && navHandoff.clients.length > 0) return navHandoff.clients;
    return [];
  });
  const [selectedClient, setSelectedClient] = useState(() => ssrActiveClient);
  const selectedClientRef = useRef(selectedClient);
  selectedClientRef.current = selectedClient;
  const userEmailRef = useRef(user?.email || "");
  userEmailRef.current = user?.email || "";
  const [clientsLoaded, setClientsLoaded] = useState(() => Boolean(Array.isArray(initialClients) && initialClients.length > 0));
  const clientsFetchedRef = useRef(Boolean(Array.isArray(initialClients) && initialClients.length > 0));
  const lastLoggedClientRef = useRef(null);
  const activeClientIdRef = useRef(ssrActiveClient?.clientId || null);
  const [activeView, setActiveView] = useState(() => normalizePortalViewSlug(router.query.view));
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;

  // Setup Mode & Tool Connection State
  const [setupStatus, setSetupStatus] = useState(
    () => initialSetupStatus || initialUser?.initialSetupStatus || null
  );
  const [loadingSetupStatus, setLoadingSetupStatus] = useState(false);
  const [isPreviewSetup, setIsPreviewSetup] = useState(false);
  const [oauthFeedback, setOauthFeedback] = useState(null);
  const [oauthEvent, setOauthEvent] = useState(null);

  // Immediately hydrate setup client & status when user logs in via OTP on client side
  useEffect(() => {
    if (user?.initialSetupClient && !selectedClient) {
      setSelectedClient(user.initialSetupClient);
    }
    if (user?.initialSetupStatus && !setupStatus) {
      setSetupStatus(user.initialSetupStatus);
    }
  }, [user, selectedClient, setupStatus]);

  // Monitor URL for ?preview=setup or OAuth return params (?integration=...&status=...)
  useEffect(() => {
    const isPreview = router.query.preview === "setup" || (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("preview") === "setup");
    if (isPreview && isAdminOrManager) {
      setIsPreviewSetup(true);
    } else if (!isAdminOrManager) {
      setIsPreviewSetup(false);
    }
    const searchParams = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const tool = router.query.integration || router.query.tool || searchParams?.get("integration") || searchParams?.get("tool");
    if (tool) {
      const status = router.query.status || searchParams?.get("status");
      const modalParam = router.query.modal || searchParams?.get("modal");
      const accountParam = router.query.account || router.query.tenant || searchParams?.get("account") || searchParams?.get("tenant") || "";
      const messageParam = router.query.message || router.query.error_description || router.query.error || searchParams?.get("message") || searchParams?.get("error_description") || searchParams?.get("error") || "";
      const urlParam = router.query.url || searchParams?.get("url") || "";
      setOauthEvent({
        tool: String(tool),
        status: status ? String(status) : "",
        modal: modalParam ? String(modalParam) : "",
        account: String(accountParam),
        message: String(messageParam),
        url: String(urlParam)
      });
      const cleanOauthTool = String(tool).toLowerCase();
      const isPickerReturn =
        (cleanOauthTool === "googlesheet" ||
          ["monday", "clickup", "asana", "airtable", "notion", "attio", "hubspot", "pipedrive", "close", "capsule", "zoho"].includes(cleanOauthTool)) &&
        (status === "oauth_authorized" || modalParam === "picker");
      if (isPickerReturn) {
        // Handled directly inside SetupHoldingGate / PortalShell by opening the source picker modal
      } else if (status === "success") {
        setOauthFeedback({
          type: "success",
          message: `Thanks for connecting ${String(tool)}. Pulse is still in setup mode.`
        });
      } else if (status === "denied") {
        setOauthFeedback({
          type: "warning",
          message: `Authorisation for ${String(tool)} was cancelled. No changes were made to your account. You can connect ${String(tool)} whenever you're ready.`
        });
      } else if (status === "error" || router.query.error) {
        setOauthFeedback({
          type: "error",
          message: `Connection to ${String(tool)} could not be completed. Please try again or contact Pulse support.`
        });
      }
    }
  }, [router.query, isAdminOrManager]);

  // Keep activeClientIdRef in sync with selectedClient
  useEffect(() => {
    activeClientIdRef.current = selectedClient?.clientId || null;
  }, [selectedClient]);

  // View state from URL query + browser Back/Forward (popstate) sync
  useEffect(() => {
    if (router.query.view) {
      setActiveView(normalizePortalViewSlug(router.query.view));
    }
  }, [router.query.view]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handlePopState = () => {
      const p = new URLSearchParams(window.location.search);
      const nextView = normalizePortalViewSlug(p.get("view"));
      setActiveView(nextView);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const [helpInitialTarget, setHelpInitialTarget] = useState({ articleId: "", categoryId: "", nonce: 0 });

  const handleSelectView = useCallback((nextViewRaw) => {
    const prevView = activeViewRef.current;
    const nextView = normalizePortalViewSlug(nextViewRaw);
    setActiveView(nextView);
    if (nextView === "jobs") {
      setJobModalTarget(null);
    }
    if (nextView === "help" && prevView !== "help") {
      setHelpInitialTarget((prev) => ({ articleId: "", categoryId: "", nonce: prev.nonce + 1 }));
    }
    if (typeof window !== "undefined") {
      try {
        const nextUrl = buildPortalViewSwitchUrl(
          window.location.pathname,
          window.location.search,
          nextView,
          { stripViewParams: prevView !== nextView }
        );
        const curUrl = `${window.location.pathname}${window.location.search}`;
        if (nextUrl !== curUrl) {
          window.history.pushState({ view: nextView }, "", nextUrl);
        }
      } catch { }
    }
  }, []);

  const handleOpenPortalHelpCentre = useCallback((articleId = "", categoryId = "") => {
    const cleanArticle = typeof articleId === "string" ? articleId : "";
    const cleanCategory = typeof categoryId === "string" ? categoryId : "";
    setHelpInitialTarget((prev) => ({
      articleId: cleanArticle,
      categoryId: cleanCategory,
      nonce: prev.nonce + 1,
    }));
    setActiveView("help");
    if (typeof window !== "undefined") {
      try {
        const baseUrl = buildPortalViewSwitchUrl(
          window.location.pathname,
          window.location.search,
          "help",
          { stripViewParams: true }
        );
        const u = new URL(baseUrl, window.location.origin);
        if (cleanArticle) u.searchParams.set("article", cleanArticle);
        if (cleanCategory) u.searchParams.set("category", cleanCategory);
        const nextUrl = `${u.pathname}${u.search}`;
        const curUrl = `${window.location.pathname}${window.location.search}`;
        if (nextUrl !== curUrl) {
          window.history.pushState({ view: "help" }, "", nextUrl);
        }
      } catch { }
    }
  }, []);

  // Always start at the top of the page when switching views or clients
  useEffect(() => {
    if (typeof window === "undefined") return;
    const resetScroll = () => {
      window.scrollTo(0, 0);
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    };
    resetScroll();
    const rafId = window.requestAnimationFrame(resetScroll);
    return () => window.cancelAnimationFrame(rafId);
  }, [activeView, selectedClient?.clientId]);

  // Month View live payload state (hydrated from SSR or PMA handoff / AppGlobals cache when available)
  const navHandoffMatchesSsrClient = Boolean(
    !activeViewAsClientUser &&
      navHandoff?.client &&
      ssrActiveClient &&
      ((ssrActiveClient.clientId &&
        navHandoff.client.clientId &&
        String(navHandoff.client.clientId) === String(ssrActiveClient.clientId)) ||
        (ssrActiveClient.clientName &&
          navHandoff.client.clientName &&
          String(navHandoff.client.clientName).trim().toLowerCase() ===
            String(ssrActiveClient.clientName).trim().toLowerCase()))
  );
  const initialHydratedPayload =
    initialPayload ||
    (navHandoffMatchesSsrClient && navHandoff?.payload) ||
    (!activeViewAsClientUser && ssrActiveClient?.clientId && typeof getCachedClientData === "function"
      ? getCachedClientData(ssrActiveClient.clientId, "portal_payload", 120000)?.data || null
      : null);
  const initialHydratedPerformance =
    initialPerformanceData ||
    (navHandoffMatchesSsrClient && navHandoff?.performanceData) ||
    (!activeViewAsClientUser && ssrActiveClient?.clientId && typeof getCachedClientData === "function"
      ? getCachedClientData(ssrActiveClient.clientId, "portal_perf", 120000)?.data || null
      : null);

  const [payload, setPayload] = useState(() =>
    initialHydratedPayload && ssrActiveClient?.clientId
      ? { ...initialHydratedPayload, _clientId: ssrActiveClient.clientId }
      : initialHydratedPayload || null
  );
  const [loadingPayload, setLoadingPayload] = useState(false);
  const [payloadError, setPayloadError] = useState(null);

  // Performance Views data state (FY, YTD, Breakdowns - hydrated from SSR when available)
  const [performanceData, setPerformanceData] = useState(() =>
    initialHydratedPerformance && ssrActiveClient?.clientId
      ? { ...initialHydratedPerformance, clientId: ssrActiveClient.clientId }
      : initialHydratedPerformance || null
  );
  const [loadingPerformance, setLoadingPerformance] = useState(false);
  const [perfError, setPerfError] = useState(null);

  // Cashflow Views data state (Forecast, Breakdowns)
  const [cashflowData, setCashflowData] = useState(null);
  const [loadingCashflow, setLoadingCashflow] = useState(false);
  const [cashError, setCashError] = useState(null);

  // Key Data Views data state (Jobs, Contractors, Expenses, Salaries, Dividends, NBtoFind)
  const [keyData, setKeyData] = useState(null);
  const [loadingKeyData, setLoadingKeyData] = useState(false);
  const [keyDataError, setKeyDataError] = useState(null);

  // Invoices view state
  const [invoicesData, setInvoicesData] = useState(null);
  const [loadingInvoices, setLoadingInvoices] = useState(false);
  const [invoicesError, setInvoicesError] = useState(null);

  // Direct costs view state (Pass-through costs view & Job-based contractors section)
  const [directCostsData, setDirectCostsData] = useState(null);
  const [loadingDirectCosts, setLoadingDirectCosts] = useState(false);
  const [directCostsError, setDirectCostsError] = useState(null);

  // Budget Views data state (Budget Overview, Budget Variance)
  const [budgetData, setBudgetData] = useState(null);
  const [commissionsActivatedLocal, setCommissionsActivatedLocal] = useState(false);
  const [jobModalTarget, setJobModalTarget] = useState(null);
  const [commissionsReloadTick, setCommissionsReloadTick] = useState(0);
  const [taxesReloadTick, setTaxesReloadTick] = useState(0);
  const [loadingBudget, setLoadingBudget] = useState(false);
  const [budgetError, setBudgetError] = useState(null);

  // Lead source, bookings & pipeline analysis state
  const [leadSourceData, setLeadSourceData] = useState(null);
  const [loadingLeadSource, setLoadingLeadSource] = useState(false);
  const [leadSourceError, setLeadSourceError] = useState(null);

  // Lifted Salaries Monthly Matrix state (/api/portal/salaries)
  const [salariesMatrixData, setSalariesMatrixData] = useState(null);
  const [loadingSalariesMatrix, setLoadingSalariesMatrix] = useState(false);
  const [salariesMatrixError, setSalariesMatrixError] = useState(null);

  // Lifted NB to Find Detail state (/api/portal/nbtofind)
  const [nbDetailData, setNbDetailData] = useState(null);
  const [loadingNbDetail, setLoadingNbDetail] = useState(false);
  const [nbDetailError, setNbDetailError] = useState(null);

  // Bounded LRU per-client snapshot cache so switching companies returns cached views in 0ms
  const portalClientSnapshotsRef = useRef(new Map());
  const snapshotEmailScope = String(portalUser?.email || user?.email || "anon").trim().toLowerCase();
  const snapshotRolePrefix = `${snapshotEmailScope}::${activeViewAsClientUser ? "asClient" : "self"}::${portalUser?.role || ""}`;
  const getSnapshotKey = useCallback(
    (cid) => (cid ? `${snapshotRolePrefix}::${cid}` : ""),
    [snapshotRolePrefix]
  );

  // Always clear portal snapshot cache when switching authenticated user or View As Client User mode
  const prevViewAsRef = useRef(activeViewAsClientUser);
  const prevSnapshotEmailRef = useRef(snapshotEmailScope);
  useEffect(() => {
    if (prevViewAsRef.current !== activeViewAsClientUser || prevSnapshotEmailRef.current !== snapshotEmailScope) {
      prevViewAsRef.current = activeViewAsClientUser;
      prevSnapshotEmailRef.current = snapshotEmailScope;
      portalClientSnapshotsRef.current.clear();
    }
  }, [activeViewAsClientUser, snapshotEmailScope]);

  const inFlightPayloadRef = useRef(false);
  const payloadReqSeqRef = useRef(0);
  const inFlightPerfClientIdRef = useRef(null);
  const perfReqSeqRef = useRef(0);
  const inFlightCashClientIdRef = useRef(null);
  const cashflowReqSeqRef = useRef(0);
  const inFlightKeyDataClientIdRef = useRef(null);
  const keyDataLoadingVisibleRef = useRef(false);
  const keyDataReqSeqRef = useRef(0);
  const inFlightInvoicesClientIdRef = useRef(null);
  const invoicesLoadingVisibleRef = useRef(false);
  const invoicesReqSeqRef = useRef(0);
  const inFlightDirectCostsClientIdRef = useRef(null);
  const directCostsLoadingVisibleRef = useRef(false);
  const directCostsReqSeqRef = useRef(0);
  const inFlightBudgetClientIdRef = useRef(null);
  const budgetReqSeqRef = useRef(0);
  const inFlightLeadSourceClientIdRef = useRef(null);
  const leadSourceReqSeqRef = useRef(0);
  const inFlightSalariesMatrixClientIdRef = useRef(null);
  const salariesMatrixReqSeqRef = useRef(0);
  const inFlightNbDetailClientIdRef = useRef(null);
  const nbDetailReqSeqRef = useRef(0);
  const datasetFetchedAtRef = useRef({
    payload: 0,
    performance: 0,
    cashflow: 0,
    keyData: 0,
    invoices: 0,
    directCosts: 0,
    budget: 0,
    leadSource: 0,
    salariesMatrix: 0,
    nbDetail: 0,
  });
  const pendingCrossTabSyncRef = useRef(false);
  const swrFollowUpTimersRef = useRef({});
  const logAccessTimerRef = useRef(null);

  const clearSwrFollowUpTimers = useCallback(() => {
    const timers = swrFollowUpTimersRef.current || {};
    for (const key of Object.keys(timers)) {
      if (timers[key]) clearTimeout(timers[key]);
      delete timers[key];
    }
  }, []);

  const resetDatasetFetchedAt = useCallback(() => {
    datasetFetchedAtRef.current = {
      payload: 0,
      performance: 0,
      cashflow: 0,
      keyData: 0,
      invoices: 0,
      directCosts: 0,
      budget: 0,
      leadSource: 0,
      salariesMatrix: 0,
      nbDetail: 0,
    };
  }, []);

  const restoreClientSnapshot = useCallback(
    (cid) => {
      const sKey = getSnapshotKey(cid);
      if (!sKey) return false;
      const snap = portalClientSnapshotsRef.current.get(sKey);
      if (!snap) return false;
      // Refresh LRU order
      portalClientSnapshotsRef.current.delete(sKey);
      portalClientSnapshotsRef.current.set(sKey, snap);
      setPayload(snap.payload || null);
      setPayloadError(null);
      setPerformanceData(snap.performanceData || null);
      setPerfError(null);
      setCashflowData(snap.cashflowData || null);
      setCashError(null);
      setKeyData(snap.keyData || null);
      setKeyDataError(null);
      setInvoicesData(snap.invoicesData || null);
      setInvoicesError(null);
      setDirectCostsData(snap.directCostsData || null);
      setDirectCostsError(null);
      setBudgetData(snap.budgetData || null);
      setBudgetError(null);
      setLeadSourceData(snap.leadSourceData || null);
      setLeadSourceError(null);
      setSalariesMatrixData(snap.salariesMatrixData || null);
      setSalariesMatrixError(null);
      setNbDetailData(snap.nbDetailData || null);
      setNbDetailError(null);
      datasetFetchedAtRef.current = {
        payload: snap.fetchedAt?.payload || 0,
        performance: snap.fetchedAt?.performance || 0,
        cashflow: snap.fetchedAt?.cashflow || 0,
        keyData: snap.fetchedAt?.keyData || 0,
        invoices: snap.fetchedAt?.invoices || 0,
        directCosts: snap.fetchedAt?.directCosts || 0,
        budget: snap.fetchedAt?.budget || 0,
        leadSource: snap.fetchedAt?.leadSource || 0,
        salariesMatrix: snap.fetchedAt?.salariesMatrix || 0,
        nbDetail: snap.fetchedAt?.nbDetail || 0,
      };
      return Boolean(snap.payload);
    },
    [getSnapshotKey]
  );

  useEffect(() => {
    return () => {
      clearSwrFollowUpTimers();
      if (logAccessTimerRef.current) {
        clearTimeout(logAccessTimerRef.current);
        logAccessTimerRef.current = null;
      }
    };
  }, [clearSwrFollowUpTimers]);

  const scheduleSwrFollowUp = useCallback((datasetKey, client, fetcherFn) => {
    if (!datasetKey || !client?.clientId || typeof fetcherFn !== "function") return;
    if (swrFollowUpTimersRef.current[datasetKey]) {
      clearTimeout(swrFollowUpTimersRef.current[datasetKey]);
    }
    const targetClientId = client.clientId;
    swrFollowUpTimersRef.current[datasetKey] = setTimeout(() => {
      delete swrFollowUpTimersRef.current[datasetKey];
      if (activeClientIdRef.current !== targetClientId) return;
      fetcherFn(client, false, true, { isSwrFollowUp: true });
    }, SWR_FOLLOWUP_DELAY_MS);
  }, []);

  const markDatasetFresh = useCallback((datasetKey) => {
    if (!datasetKey) return;
    if (swrFollowUpTimersRef.current[datasetKey]) {
      clearTimeout(swrFollowUpTimersRef.current[datasetKey]);
      delete swrFollowUpTimersRef.current[datasetKey];
    }
    datasetFetchedAtRef.current[datasetKey] = Date.now();
  }, []);

  const fetchPayload = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    const reqSeq = ++payloadReqSeqRef.current;
    inFlightPayloadRef.current = true;
    if (!isSilent) {
      setLoadingPayload(true);
      setPayloadError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_FETCH_TIMEOUT_MS);
    try {
      const url = `/api/portal/payload?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== payloadReqSeqRef.current) return;
      if (data.success && data.payload) {
        const taggedPayload =
          data.payload && typeof data.payload === "object"
            ? { ...data.payload, _clientId: client.clientId }
            : data.payload;
        setPayload(taggedPayload);
        const flagPatch = computePortalClientFlagPatch(taggedPayload, selectedClientRef.current);
        if (flagPatch) {
          applyPortalClientFlagPatch({
            clientId: client.clientId, flagPatch, currClient: selectedClientRef.current,
            userEmail: userEmailRef.current, getScopedStorageKey, setSelectedClient, setClients,
          });
        }
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_payload", taggedPayload);
        }
        if (data.performanceData) {
          setPerfError(null);
          const nextPerf = { ...data.performanceData, clientId: client.clientId };
          setPerformanceData(nextPerf);
          if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
            setCachedClientData(client.clientId, "portal_perf", nextPerf);
          }
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.payload = 0;
          if (data.performanceData) datasetFetchedAtRef.current.performance = 0;
          scheduleSwrFollowUp("payload", client, fetchPayload);
        } else {
          markDatasetFresh("payload");
          if (data.performanceData) markDatasetFresh("performance");
        }
      } else if (!isSilent) {
        throw new Error(data.error || "Failed to load client data");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== payloadReqSeqRef.current) return;
      console.error("Payload fetch error:", err);
      if (!isSilent) {
        setPayloadError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load dashboard data"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === payloadReqSeqRef.current && client.clientId === activeClientIdRef.current) {
        inFlightPayloadRef.current = false;
        if (!isSilent) {
          setLoadingPayload(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  // Keep latest data & loading refs for background preloading without restarting timers on state updates
  const dataStateRef = useRef({});
  dataStateRef.current = {
    selectedClient,
    payload,
    performanceData,
    loadingPerformance,
    keyData,
    loadingKeyData,
    cashflowData,
    loadingCashflow,
    invoicesData,
    loadingInvoices,
    directCostsData,
    loadingDirectCosts,
    budgetData,
    loadingBudget,
    leadSourceData,
    loadingLeadSource,
    salariesMatrixData,
    loadingSalariesMatrix,
    nbDetailData,
    loadingNbDetail,
  };

  const lastFetchedPayloadClientIdRef = useRef(
    initialHydratedPayload && ssrActiveClient?.clientId ? ssrActiveClient.clientId : null
  );
  const ssrSilentRevalidatedRef = useRef(false);

  // Persist current client's loaded datasets into the bounded LRU snapshot cache
  useEffect(() => {
    const cid = selectedClient?.clientId;
    if (!cid || !payload) return;
    if (lastFetchedPayloadClientIdRef.current !== cid) return;
    if (payload?._clientId && payload._clientId !== cid) return;
    const sKey = getSnapshotKey(cid);
    if (!sKey) return;
    if (portalClientSnapshotsRef.current.has(sKey)) {
      portalClientSnapshotsRef.current.delete(sKey);
    }
    portalClientSnapshotsRef.current.set(sKey, {
      payload,
      performanceData,
      cashflowData,
      keyData,
      invoicesData,
      directCostsData,
      budgetData,
      leadSourceData,
      salariesMatrixData,
      nbDetailData,
      fetchedAt: { ...datasetFetchedAtRef.current },
    });
    while (portalClientSnapshotsRef.current.size > PORTAL_CLIENT_SNAPSHOT_LIMIT) {
      const oldestKey = portalClientSnapshotsRef.current.keys().next().value;
      if (oldestKey === undefined) break;
      portalClientSnapshotsRef.current.delete(oldestKey);
    }
  }, [
    selectedClient?.clientId,
    getSnapshotKey,
    payload,
    performanceData,
    cashflowData,
    keyData,
    invoicesData,
    directCostsData,
    budgetData,
    leadSourceData,
    salariesMatrixData,
    nbDetailData,
  ]);

  const [clientStorageHydrated, setClientStorageHydrated] = useState(false);

  // Fast client restore & cookie sync on mount from localStorage (declared before dataset fetch effects)
  useEffect(() => {
    if (typeof window === "undefined" || !isAuthenticated) return;
    try {
      const urlParams = new URLSearchParams(window.location.search);
      if (router.query.choose === "true" || urlParams.get("choose") === "true") {
        setClientStorageHydrated(true);
        return;
      }
      const queryClient =
        (typeof router.query.client === "string" && router.query.client) ||
        urlParams.get("client") ||
        "";
      const currSelected = selectedClientRef.current;
      if (
        queryClient &&
        currSelected?.clientId &&
        String(currSelected.clientName || "").trim().toLowerCase() === String(queryClient).trim().toLowerCase()
      ) {
        localStorage.setItem(getScopedStorageKey("pulse_portal_client", user?.email), currSelected.clientName);
        localStorage.setItem(getScopedStorageKey("pulse_portal_active_client_obj", user?.email), JSON.stringify(currSelected));
        document.cookie = `pulse_portal_client=${encodeURIComponent(currSelected.clientName)}; path=/; max-age=31536000; SameSite=Lax`;
        setClientStorageHydrated(true);
        return;
      }
      const scopedObjKey = getScopedStorageKey("pulse_portal_active_client_obj", user?.email);
      const savedObj = localStorage.getItem(scopedObjKey) || localStorage.getItem("pulse_portal_active_client_obj");
      if (savedObj) {
        const parsed = JSON.parse(savedObj);
        if (parsed?.clientId) {
          const isAuthorizedForCached = Boolean(
            user?.isAdmin ||
            (Array.isArray(user?.assignedClients) &&
              user.assignedClients.some(
                (a) => String(a || "").trim().toLowerCase() === String(parsed.clientName || "").trim().toLowerCase()
              ))
          );
          if (isAuthorizedForCached) {
            const matchesQuery =
              !queryClient ||
              String(parsed.clientName || "").trim().toLowerCase() === String(queryClient).trim().toLowerCase();
            if (matchesQuery) {
              if (parsed.clientName) {
                localStorage.setItem(getScopedStorageKey("pulse_portal_client", user?.email), parsed.clientName);
                document.cookie = `pulse_portal_client=${encodeURIComponent(parsed.clientName)}; path=/; max-age=31536000; SameSite=Lax`;
              }
              activeClientIdRef.current = parsed.clientId;
              if (parsed.setupStatus) {
                setSetupStatus((prev) => prev || parsed.setupStatus);
              }
              setSelectedClient((curr) => {
                if (!curr) return parsed;
                if (
                  String(curr.clientName || "").trim().toLowerCase() ===
                  String(parsed.clientName || "").trim().toLowerCase()
                ) {
                  const nextSetupMode = Boolean(curr.setupMode ?? parsed.setupMode);
                  const nextPulseLive = !nextSetupMode || Boolean(curr.pulseLive ?? parsed.pulseLive);
                  const nextSetupStatus = curr.setupStatus || parsed.setupStatus || null;
                  if (
                    curr.clientId === parsed.clientId &&
                    Boolean(curr.setupMode) === nextSetupMode &&
                    Boolean(curr.pulseLive) === nextPulseLive &&
                    curr.setupStatus === nextSetupStatus
                  ) {
                    return curr;
                  }
                  return {
                    ...parsed,
                    ...curr,
                    clientId: curr.clientId || parsed.clientId,
                    setupMode: nextSetupMode,
                    pulseLive: nextPulseLive,
                    setupStatus: nextSetupStatus
                  };
                }
                if (curr.clientId !== parsed.clientId) return parsed;
                return curr;
              });
            }
          }
        }
      }
    } catch (e) { }
    setClientStorageHydrated(true);
  }, [isAuthenticated, user, router.query.choose, router.query.client]);

  useEffect(() => {
    const activeCid = selectedClient?.clientId || null;
    if (!activeCid) {
      lastFetchedPayloadClientIdRef.current = null;
      return;
    }
    if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, activeCid)) {
      return;
    }
    // Skip dashboard payload fetch for ClientUser when client is in setup holding gate (setupMode && !pulseLive)
    const isClientOnly = Boolean(
      portalUser && !(!portalUser.isReadOnly && (portalUser.isAdmin || portalUser.role === "Admin" || portalUser.role === "ClientManager"))
    );
    const blockedBySetupGate =
      setupStatus?.setupMode !== undefined
        ? Boolean(setupStatus?.setupMode === true && !setupStatus?.pulseLive)
        : Boolean(selectedClient?.setupMode === true && !selectedClient?.pulseLive);
    if (isClientOnly && blockedBySetupGate) {
      return;
    }
    if (lastFetchedPayloadClientIdRef.current !== activeCid) {
      lastFetchedPayloadClientIdRef.current = activeCid;
      inFlightPayloadRef.current = false;
      inFlightPerfClientIdRef.current = null;
      inFlightCashClientIdRef.current = null;
      inFlightKeyDataClientIdRef.current = null;
      inFlightInvoicesClientIdRef.current = null;
      inFlightDirectCostsClientIdRef.current = null;
      inFlightBudgetClientIdRef.current = null;
      inFlightLeadSourceClientIdRef.current = null;
      inFlightSalariesMatrixClientIdRef.current = null;
      inFlightNbDetailClientIdRef.current = null;
      keyDataLoadingVisibleRef.current = false;
      invoicesLoadingVisibleRef.current = false;
      directCostsLoadingVisibleRef.current = false;
      pendingCrossTabSyncRef.current = false;
      clearSwrFollowUpTimers();
      setCommissionsActivatedLocal(false);
      const restored = restoreClientSnapshot(activeCid);
      if (restored) {
        const snapAge = Date.now() - (datasetFetchedAtRef.current.payload || 0);
        if (snapAge >= PORTAL_VIEW_STALE_AFTER_MS) {
          fetchPayload(selectedClient, false, true);
        }
      } else {
        resetDatasetFetchedAt();
        setPayload(null);
        setPayloadError(null);
        setPerformanceData(null);
        setPerfError(null);
        setCashflowData(null);
        setCashError(null);
        setKeyData(null);
        setKeyDataError(null);
        setInvoicesData(null);
        setLoadingInvoices(false);
        setInvoicesError(null);
        setDirectCostsData(null);
        setLoadingDirectCosts(false);
        setDirectCostsError(null);
        setBudgetData(null);
        setBudgetError(null);
        setLeadSourceData(null);
        setLeadSourceError(null);
        setSalariesMatrixData(null);
        setLoadingSalariesMatrix(false);
        setSalariesMatrixError(null);
        setNbDetailData(null);
        setLoadingNbDetail(false);
        setNbDetailError(null);
        fetchPayload(selectedClient, false);
      }
    } else if (!ssrSilentRevalidatedRef.current && initialHydratedPayload) {
      ssrSilentRevalidatedRef.current = true;
      const cachedAtMs = initialHydratedPayload._cachedAt ? new Date(initialHydratedPayload._cachedAt).getTime() : 0;
      if (cachedAtMs) datasetFetchedAtRef.current.payload = cachedAtMs;
      if (performanceData && cachedAtMs) datasetFetchedAtRef.current.performance = cachedAtMs;
      if (!cachedAtMs || Date.now() - cachedAtMs > 60000 || !performanceData) {
        fetchPayload(selectedClient, false, true);
      }
    }
  }, [selectedClient, clientStorageHydrated, user, router.query, fetchPayload, portalUser, setupStatus?.setupMode, setupStatus?.pulseLive, initialHydratedPayload, performanceData, clearSwrFollowUpTimers, resetDatasetFetchedAt, restoreClientSnapshot]);

  const fetchPerformance = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightPerfClientIdRef.current === client.clientId) return;
    const reqSeq = ++perfReqSeqRef.current;
    inFlightPerfClientIdRef.current = client.clientId;
    if (!isSilent) {
      setLoadingPerformance(true);
      setPerfError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_FETCH_TIMEOUT_MS);
    try {
      const url = `/api/portal/performance?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== perfReqSeqRef.current) return;
      if (data.success && data.data) {
        const nextPerf = { ...data.data, clientId: client.clientId };
        setPerformanceData(nextPerf);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_perf", nextPerf);
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.performance = 0;
          scheduleSwrFollowUp("performance", client, fetchPerformance);
        } else {
          markDatasetFresh("performance");
        }
      } else if (!isSilent) {
        throw new Error(data.error || "Failed to load performance data");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== perfReqSeqRef.current) return;
      console.error("Performance fetch error:", err);
      if (!isSilent) {
        setPerfError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load performance data"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === perfReqSeqRef.current) {
        if (inFlightPerfClientIdRef.current === client.clientId) {
          inFlightPerfClientIdRef.current = null;
        }
        if (!isSilent && client.clientId === activeClientIdRef.current) {
          setLoadingPerformance(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  // Fetch performance data when switching to a performance view or budget view (for actuals), or home view (if payload didn't bundle it).
  // Wait for any in-flight payload request first because /api/portal/payload bundles performanceData in 1 round-trip.
  useEffect(() => {
    if (!selectedClient?.clientId) return;
    if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
      return;
    }
    if (["dashboard", "ytd", "perfBreakdown", "scenarios", "viewBudget", "budgetVariance", "nbtofind"].includes(activeView)) {
      if (!loadingPayload && !inFlightPayloadRef.current && !performanceData && !loadingPerformance && !perfError) {
        fetchPerformance(selectedClient, false);
      }
    } else if (activeView === "month") {
      if (payload && !loadingPayload && !inFlightPayloadRef.current && !performanceData && !loadingPerformance && !perfError) {
        const timer = setTimeout(() => {
          if (!inFlightPayloadRef.current && !dataStateRef.current.performanceData && !dataStateRef.current.loadingPerformance) {
            fetchPerformance(selectedClient, false);
          }
        }, 250);
        return () => clearTimeout(timer);
      }
    }
  }, [activeView, selectedClient, clientStorageHydrated, user, router.query, payload, loadingPayload, performanceData, loadingPerformance, perfError, fetchPerformance]);

  const fetchCashflow = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightCashClientIdRef.current === client.clientId) return;
    const reqSeq = ++cashflowReqSeqRef.current;
    inFlightCashClientIdRef.current = client.clientId;
    if (!isSilent) {
      setLoadingCashflow(true);
      setCashError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_FETCH_TIMEOUT_MS);
    try {
      const url = `/api/portal/cash?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== cashflowReqSeqRef.current) return;
      if (data.success && data.data) {
        setCashflowData(data.data);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_cash", data.data);
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.cashflow = 0;
          scheduleSwrFollowUp("cashflow", client, fetchCashflow);
        } else {
          markDatasetFresh("cashflow");
        }
      } else if (!isSilent) {
        throw new Error(data.error || "Failed to load cashflow data");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== cashflowReqSeqRef.current) return;
      console.error("Cashflow fetch error:", err);
      if (!isSilent) {
        setCashError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load cashflow data"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === cashflowReqSeqRef.current) {
        if (inFlightCashClientIdRef.current === client.clientId) {
          inFlightCashClientIdRef.current = null;
        }
        if (!isSilent && client.clientId === activeClientIdRef.current) {
          setLoadingCashflow(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  // Fetch cashflow data when switching to a cash or scenarios view
  useEffect(() => {
    const payloadAllowsCash = Boolean(payload && (payload.clientInfo?.hasCash ?? payload.hasCash) !== false);
    if (!payloadAllowsCash) return;
    if (["cash", "cashBreakdown", "scenarios"].includes(activeView) && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      if (!cashflowData && !loadingCashflow && !cashError) {
        fetchCashflow(selectedClient, false);
      }
    }
  }, [activeView, payload, selectedClient, clientStorageHydrated, user, router.query, cashflowData, loadingCashflow, cashError, fetchCashflow]);

  const fetchKeyData = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightKeyDataClientIdRef.current === client.clientId) {
      if (!isSilent) {
        keyDataLoadingVisibleRef.current = true;
        setLoadingKeyData(true);
        setKeyDataError(null);
      }
      return;
    }
    const reqSeq = ++keyDataReqSeqRef.current;
    inFlightKeyDataClientIdRef.current = client.clientId;
    keyDataLoadingVisibleRef.current = !isSilent;
    if (!isSilent) {
      setLoadingKeyData(true);
      setKeyDataError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_KEYDATA_TIMEOUT_MS);
    try {
      const url = `/api/portal/key-data?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== keyDataReqSeqRef.current) return;
      if (data.success && data.data) {
        const hydratedKd = { ...hydratePortalKeyDataPayload(data.data), _clientId: client.clientId };
        setKeyData(hydratedKd);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_key_data", hydratedKd);
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.keyData = 0;
          scheduleSwrFollowUp("keyData", client, fetchKeyData);
        } else {
          markDatasetFresh("keyData");
        }
      } else if (!isSilent || keyDataLoadingVisibleRef.current) {
        throw new Error(data.error || "Failed to load key data");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== keyDataReqSeqRef.current) return;
      console.error("Key data fetch error:", err);
      if (!isSilent || keyDataLoadingVisibleRef.current) {
        setKeyDataError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load key data"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === keyDataReqSeqRef.current) {
        if (inFlightKeyDataClientIdRef.current === client.clientId) {
          inFlightKeyDataClientIdRef.current = null;
        }
        const wasVisible = !isSilent || keyDataLoadingVisibleRef.current;
        keyDataLoadingVisibleRef.current = false;
        if (wasVisible) {
          setLoadingKeyData(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  // Fetch key data when switching to a dedicated key data view, or defer silently until primary view tables have painted
  useEffect(() => {
    if (!selectedClient?.clientId) return;
    if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
      return;
    }
    if (
      ["jobs", "contractors", "expenses", "salaries", "dividends", "nbtofind", "cashBreakdown", "scenarios", "perfBreakdown"].includes(activeView)
    ) {
      if (!keyData && !loadingKeyData && !keyDataError) {
        fetchKeyData(selectedClient, false);
      }
      return;
    }

    const readyForSilentKeyData =
      (["dashboard", "ytd"].includes(activeView) && Boolean(performanceData) && !loadingPerformance && !loadingPayload) ||
      (activeView === "cash" && Boolean(cashflowData) && !loadingCashflow) ||
      (["viewBudget", "budgetVariance"].includes(activeView) && Boolean(performanceData && budgetData) && !loadingPerformance && !loadingBudget);

    if (readyForSilentKeyData && !keyData && !loadingKeyData && !keyDataError) {
      fetchKeyData(selectedClient, false, true);
    }
  }, [
    activeView,
    selectedClient,
    clientStorageHydrated,
    user,
    router.query,
    performanceData,
    loadingPerformance,
    loadingPayload,
    cashflowData,
    loadingCashflow,
    budgetData,
    loadingBudget,
    keyData,
    loadingKeyData,
    keyDataError,
    fetchKeyData,
  ]);

  const emitPortalClientSync = useCallback((client, scopes = ["all"]) => {
    if (!client) return;
    broadcastClientDataChanged({
      clientId: client.clientId || "",
      clientName: client.clientName || "",
      scopes,
      source: "portal",
    });
  }, []);

  const handleRefreshPayload = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (activeClient) {
      fetchPayload(activeClient, true);
      fetchKeyData(activeClient, true, Boolean(dataStateRef.current.keyData));
      refreshLoadedSiblingDatasets(activeClient, new Set(["payload", "keyData"]));
    }
  };

  const handleRefreshPerformance = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (activeClient) {
      fetchPerformance(activeClient, true);
      setTimeout(() => {
        if (activeClientIdRef.current === activeClient.clientId) {
          fetchKeyData(activeClient, true, true);
        }
      }, 150);
      refreshLoadedSiblingDatasets(activeClient, new Set(["performance", "keyData"]));
    }
  };

  const handleRefreshCashflow = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (activeClient) {
      fetchCashflow(activeClient, true);
      fetchKeyData(activeClient, true, Boolean(dataStateRef.current.keyData));
      refreshLoadedSiblingDatasets(activeClient, new Set(["cashflow", "keyData"]));
    }
  };

  const fetchInvoices = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightInvoicesClientIdRef.current === client.clientId) {
      if (!isSilent) {
        invoicesLoadingVisibleRef.current = true;
        setLoadingInvoices(true);
        setInvoicesError(null);
      }
      return;
    }
    const reqSeq = ++invoicesReqSeqRef.current;
    inFlightInvoicesClientIdRef.current = client.clientId;
    invoicesLoadingVisibleRef.current = !isSilent;
    if (!isSilent) {
      setLoadingInvoices(true);
      setInvoicesError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_KEYDATA_TIMEOUT_MS);
    try {
      const kd = dataStateRef.current?.keyData;
      const kdMatchesClient = Boolean(kd && kd._clientId === client.clientId && kd.jobs);
      const fallbackJobs = kdMatchesClient
        ? [...(kd.jobs.confirmed || []), ...(kd.jobs.pipeline || [])]
        : null;
      const omitMap = Boolean(fallbackJobs && fallbackJobs.length > 0);
      const url = `/api/portal/invoices?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${omitMap ? "&omitJobsMap=1" : ""}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== invoicesReqSeqRef.current) return;
      if (data.success && data.data) {
        const hydratedInv = hydratePortalInvoicesPayload(data.data, { fallbackJobs });
        setInvoicesData(hydratedInv);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_invoices", hydratedInv);
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.invoices = 0;
          scheduleSwrFollowUp("invoices", client, fetchInvoices);
        } else {
          markDatasetFresh("invoices");
        }
      } else if (!isSilent || invoicesLoadingVisibleRef.current) {
        throw new Error(data.error || "Failed to load invoices");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== invoicesReqSeqRef.current) return;
      console.error("Invoices fetch error:", err);
      if (!isSilent || invoicesLoadingVisibleRef.current) {
        setInvoicesError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load invoices"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === invoicesReqSeqRef.current) {
        if (inFlightInvoicesClientIdRef.current === client.clientId) {
          inFlightInvoicesClientIdRef.current = null;
        }
        const wasVisible = !isSilent || invoicesLoadingVisibleRef.current;
        invoicesLoadingVisibleRef.current = false;
        if (wasVisible) {
          setLoadingInvoices(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  useEffect(() => {
    if (activeView === "invoices" && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      if ((!invoicesData || invoicesData._schemaV !== 6) && !loadingInvoices && !invoicesError) {
        fetchInvoices(selectedClient, false);
      }
    }
  }, [activeView, selectedClient, clientStorageHydrated, user, router.query, invoicesData, loadingInvoices, invoicesError, fetchInvoices]);

  const handleRefreshInvoices = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (activeClient) {
      const s = dataStateRef.current;
      fetchInvoices(activeClient, true);
      if (s.directCostsData) fetchDirectCosts(activeClient, true, true);
      else {
        setDirectCostsData(null);
        datasetFetchedAtRef.current.directCosts = 0;
      }
      if (s.keyData) fetchKeyData(activeClient, true, true);
      else datasetFetchedAtRef.current.keyData = 0;
      fetchPayload(activeClient, true, true);
      if (s.performanceData) fetchPerformance(activeClient, true, true);
      else datasetFetchedAtRef.current.performance = 0;
      if (s.cashflowData) fetchCashflow(activeClient, true, true);
      else datasetFetchedAtRef.current.cashflow = 0;
      if (s.budgetData) fetchBudget(activeClient, true, true);
      else datasetFetchedAtRef.current.budget = 0;
      if (s.leadSourceData) fetchLeadSourceAnalysis(activeClient, true, true);
      else datasetFetchedAtRef.current.leadSource = 0;
      emitPortalClientSync(activeClient, ["all"]);
    }
  };

  const fetchDirectCosts = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightDirectCostsClientIdRef.current === client.clientId) {
      if (!isSilent) {
        directCostsLoadingVisibleRef.current = true;
        setLoadingDirectCosts(true);
        setDirectCostsError(null);
      }
      return;
    }
    const reqSeq = ++directCostsReqSeqRef.current;
    inFlightDirectCostsClientIdRef.current = client.clientId;
    directCostsLoadingVisibleRef.current = !isSilent;
    if (!isSilent) {
      setLoadingDirectCosts(true);
      setDirectCostsError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_KEYDATA_TIMEOUT_MS);
    try {
      const kd = dataStateRef.current?.keyData;
      const kdMatchesClient = Boolean(kd && kd._clientId === client.clientId && kd.jobs);
      const fallbackJobs = kdMatchesClient
        ? [...(kd.jobs.confirmed || []), ...(kd.jobs.pipeline || [])]
        : null;
      const omitMap = Boolean(fallbackJobs && fallbackJobs.length > 0);
      const url = `/api/portal/direct-costs?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${omitMap ? "&omitJobsMap=1" : ""}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== directCostsReqSeqRef.current) return;
      if (data.success && data.data) {
        const hydratedDc = hydratePortalDirectCostsPayload(data.data, { fallbackJobs });
        setDirectCostsData(hydratedDc);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_direct_costs", hydratedDc);
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.directCosts = 0;
          scheduleSwrFollowUp("directCosts", client, fetchDirectCosts);
        } else {
          markDatasetFresh("directCosts");
        }
      } else if (!isSilent || directCostsLoadingVisibleRef.current) {
        throw new Error(data.error || "Failed to load direct costs");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== directCostsReqSeqRef.current) return;
      console.error("Direct costs fetch error:", err);
      if (!isSilent || directCostsLoadingVisibleRef.current) {
        setDirectCostsError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load direct costs"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === directCostsReqSeqRef.current) {
        if (inFlightDirectCostsClientIdRef.current === client.clientId) {
          inFlightDirectCostsClientIdRef.current = null;
        }
        const wasVisible = !isSilent || directCostsLoadingVisibleRef.current;
        directCostsLoadingVisibleRef.current = false;
        if (wasVisible) {
          setLoadingDirectCosts(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  useEffect(() => {
    const needDirectCosts = activeView === "passthrough" || activeView === "contractors";
    if (needDirectCosts && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      if ((!directCostsData || directCostsData._schemaV !== 2) && !loadingDirectCosts && !directCostsError) {
        fetchDirectCosts(selectedClient, false);
      }
    }
  }, [activeView, selectedClient, clientStorageHydrated, user, router.query, directCostsData, loadingDirectCosts, directCostsError, fetchDirectCosts]);

  const handleRefreshDirectCosts = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (activeClient) {
      const s = dataStateRef.current;
      fetchDirectCosts(activeClient, true);
      if (s.keyData) fetchKeyData(activeClient, true, true);
      else datasetFetchedAtRef.current.keyData = 0;
      fetchPayload(activeClient, true, true);
      if (s.performanceData) fetchPerformance(activeClient, true, true);
      else datasetFetchedAtRef.current.performance = 0;
      if (s.cashflowData) fetchCashflow(activeClient, true, true);
      else datasetFetchedAtRef.current.cashflow = 0;
      if (s.budgetData) fetchBudget(activeClient, true, true);
      else datasetFetchedAtRef.current.budget = 0;
      if (s.leadSourceData) fetchLeadSourceAnalysis(activeClient, true, true);
      else datasetFetchedAtRef.current.leadSource = 0;
      emitPortalClientSync(activeClient, ["all"]);
    }
  };

  const handleRefreshKeyData = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (activeClient) {
      const s = dataStateRef.current;
      fetchKeyData(activeClient, true);
      if (s.invoicesData) fetchInvoices(activeClient, true, true);
      else {
        setInvoicesData(null);
        datasetFetchedAtRef.current.invoices = 0;
      }
      if (s.directCostsData) fetchDirectCosts(activeClient, true, true);
      else {
        setDirectCostsData(null);
        datasetFetchedAtRef.current.directCosts = 0;
      }
      fetchPayload(activeClient, true, true);
      if (s.performanceData) fetchPerformance(activeClient, true, true);
      else datasetFetchedAtRef.current.performance = 0;
      if (s.cashflowData) fetchCashflow(activeClient, true, true);
      else datasetFetchedAtRef.current.cashflow = 0;
      if (s.budgetData) fetchBudget(activeClient, true, true);
      else datasetFetchedAtRef.current.budget = 0;
      if (s.leadSourceData) fetchLeadSourceAnalysis(activeClient, true, true);
      else datasetFetchedAtRef.current.leadSource = 0;
      if (s.salariesMatrixData) fetchSalariesMatrix(activeClient, true, true);
      else datasetFetchedAtRef.current.salariesMatrix = 0;
      if (s.nbDetailData) fetchNbDetail(activeClient, true, true);
      else datasetFetchedAtRef.current.nbDetail = 0;
      emitPortalClientSync(activeClient, ["all"]);
    }
  };

  const handleAfterCrmSync = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (!activeClient) return;
    const s = dataStateRef.current;
    fetchKeyData(activeClient, true, true);
    if (s.invoicesData) fetchInvoices(activeClient, true, true);
    else {
      setInvoicesData(null);
      datasetFetchedAtRef.current.invoices = 0;
    }
    if (s.directCostsData) fetchDirectCosts(activeClient, true, true);
    else {
      setDirectCostsData(null);
      datasetFetchedAtRef.current.directCosts = 0;
    }
    fetchPayload(activeClient, true, true);
    if (s.performanceData) fetchPerformance(activeClient, true, true);
    else datasetFetchedAtRef.current.performance = 0;
    if (s.cashflowData) fetchCashflow(activeClient, true, true);
    else datasetFetchedAtRef.current.cashflow = 0;
    if (s.budgetData) fetchBudget(activeClient, true, true);
    else datasetFetchedAtRef.current.budget = 0;
    if (s.leadSourceData) fetchLeadSourceAnalysis(activeClient, true, true);
    else datasetFetchedAtRef.current.leadSource = 0;
    emitPortalClientSync(activeClient, ["all"]);
  };

  const fetchBudget = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightBudgetClientIdRef.current === client.clientId) return;
    const reqSeq = ++budgetReqSeqRef.current;
    inFlightBudgetClientIdRef.current = client.clientId;
    if (!isSilent) {
      setLoadingBudget(true);
      setBudgetError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_FETCH_TIMEOUT_MS);
    try {
      const url = `/api/portal/budget?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== budgetReqSeqRef.current) return;
      if (data.success && data.data) {
        setBudgetData(data.data);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_budget", data.data);
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.budget = 0;
          scheduleSwrFollowUp("budget", client, fetchBudget);
        } else {
          markDatasetFresh("budget");
        }
      } else if (data.success && data.hasBudget === false) {
        setBudgetData({ hasBudget: false, rawVals: [], years: [] });
        markDatasetFresh("budget");
      } else if (!isSilent) {
        throw new Error(data.error || "Failed to load budget data");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== budgetReqSeqRef.current) return;
      console.error("Budget fetch error:", err);
      if (!isSilent) {
        setBudgetError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load budget data"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === budgetReqSeqRef.current) {
        if (inFlightBudgetClientIdRef.current === client.clientId) {
          inFlightBudgetClientIdRef.current = null;
        }
        if (!isSilent && client.clientId === activeClientIdRef.current) {
          setLoadingBudget(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  // Fetch budget when switching to viewBudget or budgetVariance
  useEffect(() => {
    if (["viewBudget", "budgetVariance"].includes(activeView) && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      const isSelfServeActive = Boolean(
        selectedClient?.selfServeEdition || setupStatus?.selfServeEdition || payload?.clientInfo?.selfServeEdition
      );
      if (isSelfServeActive) return;
      const payloadBudgetOk = payload
        ? Boolean(isAdminOrManager || (payload.clientInfo?.hasBudget ?? payload.hasBudget))
        : false;
      if (payloadBudgetOk && !budgetData && !loadingBudget && !budgetError) {
        fetchBudget(selectedClient, false);
      }
    }
  }, [activeView, selectedClient, setupStatus?.selfServeEdition, payload, isAdminOrManager, clientStorageHydrated, user, router.query, budgetData, loadingBudget, budgetError, fetchBudget]);

  // For Scenarios and Commissions, ensure key data is loaded so job details & modals open instantaneously
  useEffect(() => {
    if ((activeView === "scenarios" || activeView === "commissions") && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      if (activeView === "scenarios" && !loadingPayload && !inFlightPayloadRef.current && !performanceData && !loadingPerformance && !perfError) {
        fetchPerformance(selectedClient, false);
      }
      if (!keyData && !loadingKeyData && !keyDataError) fetchKeyData(selectedClient, false);
    }
  }, [activeView, selectedClient, clientStorageHydrated, user, router.query, loadingPayload, performanceData, loadingPerformance, perfError, keyData, loadingKeyData, keyDataError, fetchPerformance, fetchKeyData]);

  const fetchLeadSourceAnalysis = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightLeadSourceClientIdRef.current === client.clientId) return;
    const reqSeq = ++leadSourceReqSeqRef.current;
    inFlightLeadSourceClientIdRef.current = client.clientId;
    if (!isSilent) {
      setLoadingLeadSource(true);
      setLeadSourceError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_FETCH_TIMEOUT_MS);
    try {
      const url = `/api/portal/lead-source-analysis?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
      const res = await fetch(url, { signal: controller.signal });
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== leadSourceReqSeqRef.current) return;
      if (data.success && data.data) {
        setLeadSourceData(data.data);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_lead_source", data.data);
        }
        if (data.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.leadSource = 0;
          scheduleSwrFollowUp("leadSource", client, fetchLeadSourceAnalysis);
        } else {
          markDatasetFresh("leadSource");
        }
      } else if (!isSilent) {
        throw new Error(data.error || "Failed to load bookings & pipeline analysis");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== leadSourceReqSeqRef.current) return;
      console.error("Lead source analysis fetch error:", err);
      if (!isSilent) {
        setLeadSourceError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load bookings & pipeline analysis"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === leadSourceReqSeqRef.current) {
        if (inFlightLeadSourceClientIdRef.current === client.clientId) {
          inFlightLeadSourceClientIdRef.current = null;
        }
        if (!isSilent && client.clientId === activeClientIdRef.current) {
          setLoadingLeadSource(false);
        }
      }
    }
  }, [markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  useEffect(() => {
    const canShowLeadSource = payload ? Boolean(payload.clientInfo?.hasLeadSourceAnalysis ?? payload.hasLeadSourceAnalysis) : false;
    if (activeView === "leadSourceAnalysis" && canShowLeadSource && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      if (!leadSourceData && !loadingLeadSource && !leadSourceError) {
        fetchLeadSourceAnalysis(selectedClient, false);
      }
    }
  }, [activeView, payload, selectedClient, clientStorageHydrated, user, router.query, leadSourceData, loadingLeadSource, leadSourceError, fetchLeadSourceAnalysis]);

  const fetchSalariesMatrix = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId || isSeniorRestricted) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightSalariesMatrixClientIdRef.current === client.clientId) return;
    const reqSeq = ++salariesMatrixReqSeqRef.current;
    inFlightSalariesMatrixClientIdRef.current = client.clientId;
    if (!isSilent) {
      setLoadingSalariesMatrix(true);
      setSalariesMatrixError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_KEYDATA_TIMEOUT_MS);
    try {
      const qs = new URLSearchParams({
        clientId: String(client.clientId),
        ...(client.clientName ? { clientName: String(client.clientName) } : {}),
      });
      if (bypassCache) {
        qs.set("bypassCache", "true");
        if (options.allowCoalesce) qs.set("autoRefresh", "true");
        qs.set("_t", String(Date.now()));
      }
      const res = await fetch(`/api/portal/salaries?${qs.toString()}`, { signal: controller.signal });
      const json = await res.json().catch(() => ({}));
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== salariesMatrixReqSeqRef.current) return;
      if (res.ok && json?.success !== false) {
        const nextMatrix = json?.data || json;
        setSalariesMatrixData(nextMatrix);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_salaries_matrix", nextMatrix);
        }
        if (json?.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.salariesMatrix = 0;
          scheduleSwrFollowUp("salariesMatrix", client, fetchSalariesMatrix);
        } else {
          markDatasetFresh("salariesMatrix");
        }
      } else if (!isSilent) {
        throw new Error(json?.error || "Failed to load monthly payroll data");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== salariesMatrixReqSeqRef.current) return;
      if (!isSilent) {
        setSalariesMatrixError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load monthly payroll data"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === salariesMatrixReqSeqRef.current) {
        if (inFlightSalariesMatrixClientIdRef.current === client.clientId) {
          inFlightSalariesMatrixClientIdRef.current = null;
        }
        if (!isSilent && client.clientId === activeClientIdRef.current) {
          setLoadingSalariesMatrix(false);
        }
      }
    }
  }, [isSeniorRestricted, markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  useEffect(() => {
    if (activeView === "salaries" && !isSeniorRestricted && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      if (!salariesMatrixData && !loadingSalariesMatrix && !salariesMatrixError) {
        fetchSalariesMatrix(selectedClient, false);
      }
    }
  }, [activeView, isSeniorRestricted, selectedClient, clientStorageHydrated, user, router.query, salariesMatrixData, loadingSalariesMatrix, salariesMatrixError, fetchSalariesMatrix]);

  const fetchNbDetail = useCallback(async (client, bypassCache = false, isSilent = false, options = {}) => {
    if (!client || !client.clientId) return;
    if (client.clientId !== activeClientIdRef.current) return;
    if (!bypassCache && inFlightNbDetailClientIdRef.current === client.clientId) return;
    const reqSeq = ++nbDetailReqSeqRef.current;
    inFlightNbDetailClientIdRef.current = client.clientId;
    if (!isSilent) {
      setLoadingNbDetail(true);
      setNbDetailError(null);
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PORTAL_KEYDATA_TIMEOUT_MS);
    try {
      const qs = new URLSearchParams({
        clientId: String(client.clientId),
        ...(client.clientName ? { clientName: String(client.clientName) } : {}),
      });
      if (bypassCache && !isReadOnly) {
        qs.set("bypassCache", "true");
        if (options.allowCoalesce) qs.set("autoRefresh", "true");
        qs.set("_t", String(Date.now()));
      }
      const res = await fetch(`/api/portal/nbtofind?${qs.toString()}`, { signal: controller.signal });
      const json = await res.json().catch(() => ({}));
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== nbDetailReqSeqRef.current) return;
      if (res.ok && json?.success !== false) {
        setNbDetailData(json);
        if (!activeViewAsClientUser && typeof setCachedClientData === "function") {
          setCachedClientData(client.clientId, "portal_nbtofind_detail", json);
        }
        if (json?.staleRevalidating && !bypassCache && !options.isSwrFollowUp) {
          datasetFetchedAtRef.current.nbDetail = 0;
          scheduleSwrFollowUp("nbDetail", client, fetchNbDetail);
        } else {
          markDatasetFresh("nbDetail");
        }
      } else if (!isSilent) {
        throw new Error(json?.error || "Failed to load new business targets");
      }
    } catch (err) {
      if (client.clientId !== activeClientIdRef.current) return;
      if (reqSeq !== nbDetailReqSeqRef.current) return;
      if (!isSilent) {
        setNbDetailError(err.name === "AbortError" ? "Request timed out" : (err.message || "Failed to load new business targets"));
      }
    } finally {
      clearTimeout(timeoutId);
      if (reqSeq === nbDetailReqSeqRef.current) {
        if (inFlightNbDetailClientIdRef.current === client.clientId) {
          inFlightNbDetailClientIdRef.current = null;
        }
        if (!isSilent && client.clientId === activeClientIdRef.current) {
          setLoadingNbDetail(false);
        }
      }
    }
  }, [isReadOnly, markDatasetFresh, scheduleSwrFollowUp, activeViewAsClientUser, setCachedClientData]);

  useEffect(() => {
    const canShowNb = payload
      ? Boolean(
          payload.clientInfo?.hasNBToFindMenu ??
            payload.hasNBToFindMenu ??
            payload.clientInfo?.hasNBToFind ??
            payload.hasNBToFind ??
            false
        )
      : false;
    if (activeView === "nbtofind" && canShowNb && selectedClient?.clientId) {
      if (!clientStorageHydrated && readPendingStoredPortalClient(user, router.query, selectedClient.clientId)) {
        return;
      }
      if (!nbDetailData && !loadingNbDetail && !nbDetailError) {
        fetchNbDetail(selectedClient, false);
      }
    }
  }, [activeView, payload, selectedClient, clientStorageHydrated, user, router.query, nbDetailData, loadingNbDetail, nbDetailError, fetchNbDetail]);

  // Home-first readiness gate: wait until primary landing data has completely finished loading
  // before starting ANY background chunk pre-warming, dataset preloading, notes summary, or setup check.
  const hasHomeFullyLoaded = Boolean(payload && performanceData && !loadingPayload && !loadingPerformance);
  const isPrimaryViewReady = useMemo(() => {
    if (!clientStorageHydrated || !hasHomeFullyLoaded) return false;
    if (activeView === "cash" || activeView === "cashBreakdown") return !loadingCashflow;
    if (activeView === "invoices") return !loadingInvoices;
    if (activeView === "passthrough") return !loadingDirectCosts;
    if (activeView === "contractors") return !loadingKeyData && !loadingDirectCosts;
    if (["jobs", "expenses", "salaries", "nbtofind", "perfBreakdown"].includes(activeView)) {
      return !loadingKeyData && !loadingSalariesMatrix && !loadingNbDetail;
    }
    if (activeView === "viewBudget" || activeView === "budgetVariance") return !loadingBudget;
    if (activeView === "leadSourceAnalysis") return !loadingLeadSource;
    return true;
  }, [
    clientStorageHydrated,
    hasHomeFullyLoaded,
    activeView,
    loadingCashflow,
    loadingInvoices,
    loadingDirectCosts,
    loadingKeyData,
    loadingSalariesMatrix,
    loadingNbDetail,
    loadingBudget,
    loadingLeadSource,
  ]);
  const currentClientId = selectedClient?.clientId || null;

  // Two-track post-paint background preloader:
  //   - Waits for 2 animation frames + 120ms after Home/primary view is ready so first paint is 100% uncontested.
  //   - Track A: Idle pre-warming of all next/dynamic view JS chunks (batches of 3, once per session).
  //   - Track B: Paced 6-wave dataset preloader (max concurrency 2, 80ms gap, cancelled on client switch).
  useEffect(() => {
    if (!isPrimaryViewReady || !currentClientId) return undefined;

    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let startTimer = null;
    let waveTimer = null;
    let idleHandle = null;

    const scheduleIdle = (fn) => {
      if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(fn, { timeout: 1500 });
      } else {
        waveTimer = setTimeout(fn, 180);
      }
    };

    const isForegroundBusy = () => {
      const s = dataStateRef.current;
      return Boolean(
        inFlightPayloadRef.current ||
          s.loadingPerformance ||
          s.loadingCashflow ||
          s.loadingKeyData ||
          s.loadingInvoices ||
          s.loadingDirectCosts ||
          s.loadingBudget ||
          s.loadingLeadSource ||
          s.loadingSalariesMatrix ||
          s.loadingNbDetail
      );
    };

    const startTrackAChunks = () => {
      if (cancelled || _portalChunksPrewarmed) return;
      _portalChunksPrewarmed = true;
      const loaders = Object.values(portalChunkLoaders);
      let idx = 0;
      const runBatch = () => {
        if (cancelled) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          waveTimer = setTimeout(runBatch, 600);
          return;
        }
        const slice = loaders.slice(idx, idx + 3);
        idx += 3;
        slice.forEach((loader) => {
          try {
            loader().catch(() => {});
          } catch {}
        });
        if (idx < loaders.length) {
          scheduleIdle(runBatch);
        }
      };
      scheduleIdle(runBatch);
    };

    const prefetchIntoGlobals = async (cacheType, url, extractData) => {
      if (cancelled || activeClientIdRef.current !== currentClientId) return;
      if (typeof getCachedClientData === "function") {
        const existing = getCachedClientData(currentClientId, cacheType);
        if (existing?.data && !existing.isStale) return;
      }
      try {
        const res = await fetch(url);
        if (!res.ok || cancelled || activeClientIdRef.current !== currentClientId) return;
        const json = await res.json().catch(() => null);
        if (!json || json.success === false || cancelled || activeClientIdRef.current !== currentClientId) return;
        const value = extractData(json);
        if (value !== null && value !== undefined && typeof setCachedClientData === "function") {
          setCachedClientData(currentClientId, cacheType, value);
        }
      } catch {}
    };

    const startTrackBWaves = () => {
      const s0 = dataStateRef.current;
      const client = s0.selectedClient;
      if (!client || client.clientId !== currentClientId) return;
      const cid = client.clientId;
      const cname = client.clientName || "";
      const qsBase = `clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(cname)}`;
      const pl = s0.payload;
      const clientHasCash = Boolean(pl?.clientInfo?.hasCash ?? pl?.hasCash);
      const clientHasBudget = Boolean(pl?.clientInfo?.hasBudget ?? pl?.hasBudget);
      const clientHasTaxes = Boolean(pl?.clientInfo?.hasTaxes ?? pl?.hasTaxes);
      const clientHasLeadSource = Boolean(pl?.clientInfo?.hasLeadSourceAnalysis ?? pl?.hasLeadSourceAnalysis);
      const clientHasNbMenu = Boolean(
        pl?.clientInfo?.hasNBToFindMenu ??
          pl?.hasNBToFindMenu ??
          pl?.clientInfo?.hasNBToFind ??
          pl?.hasNBToFind ??
          false
      );
      const clientCommEnabled = (() => {
        const raw = pl?.clientInfo?.commissionsEnabled ?? pl?.commissionsEnabled ?? pl?.featureFlags?.commissionsEnabled;
        if (raw === undefined || raw === null || raw === "") return true;
        if (typeof raw === "boolean") return raw;
        const norm = String(raw).trim().toLowerCase();
        return norm === "yes" || norm === "true";
      })();
      const taxesCacheType = resolvePortalTaxesCacheTypeForRole({
        canManageTaxes: Boolean(isAdminOrManager),
        isSeniorRestricted,
      });

      const waves = [
        // Wave 1: Core keyData + Cashflow
        [
          () => {
            const s = dataStateRef.current;
            if (!s.keyData && !s.loadingKeyData && inFlightKeyDataClientIdRef.current !== cid) {
              return fetchKeyData(client, false, true);
            }
            return null;
          },
          () => {
            const s = dataStateRef.current;
            if (clientHasCash && !s.cashflowData && !s.loadingCashflow && inFlightCashClientIdRef.current !== cid) {
              return fetchCashflow(client, false, true);
            }
            return null;
          },
        ],
        // Wave 2: Invoices + Direct Costs
        [
          () => {
            const s = dataStateRef.current;
            if ((!s.invoicesData || s.invoicesData._schemaV !== 6) && !s.loadingInvoices && inFlightInvoicesClientIdRef.current !== cid) {
              return fetchInvoices(client, false, true);
            }
            return null;
          },
          () => {
            const s = dataStateRef.current;
            if ((!s.directCostsData || s.directCostsData._schemaV !== 2) && !s.loadingDirectCosts && inFlightDirectCostsClientIdRef.current !== cid) {
              return fetchDirectCosts(client, false, true);
            }
            return null;
          },
        ],
        // Wave 3: Budget + Salaries Matrix
        [
          () => {
            const s = dataStateRef.current;
            const isSelfServePrefetch = Boolean(
              client?.selfServeEdition ||
                setupStatus?.selfServeEdition ||
                pl?.clientInfo?.selfServeEdition
            );
            if (!isSelfServePrefetch && (clientHasBudget || (isAdminOrManager && !activeViewAsClientUser)) && !s.budgetData && !s.loadingBudget && inFlightBudgetClientIdRef.current !== cid) {
              return fetchBudget(client, false, true);
            }
            return null;
          },
          () => {
            const s = dataStateRef.current;
            if (!isSeniorRestricted && !s.salariesMatrixData && !s.loadingSalariesMatrix && inFlightSalariesMatrixClientIdRef.current !== cid) {
              return fetchSalariesMatrix(client, false, true);
            }
            return null;
          },
        ],
        // Wave 4: Taxes + Commissions (stored in shared AppGlobals cache)
        [
          () =>
            clientHasTaxes
              ? prefetchIntoGlobals(taxesCacheType, `/api/portal/taxes?${qsBase}`, (j) => (j?.success ? j : null))
              : null,
          () => {
            if (!clientCommEnabled) return null;
            const commType = isSeniorRestricted ? "portal_commissions_totals" : "portal_commissions";
            const commUrl = `/api/portal/commissions?${qsBase}${isSeniorRestricted ? "&mode=job_totals" : ""}`;
            return prefetchIntoGlobals(commType, commUrl, (j) => (j?.success ? j : null));
          },
        ],
        // Wave 5: NB to Find detail + Bookings & Pipeline analysis
        [
          () => {
            const s = dataStateRef.current;
            if (clientHasNbMenu && !s.nbDetailData && !s.loadingNbDetail && inFlightNbDetailClientIdRef.current !== cid) {
              return fetchNbDetail(client, false, true);
            }
            return null;
          },
          () => {
            const s = dataStateRef.current;
            if (clientHasLeadSource && !s.leadSourceData && !s.loadingLeadSource && inFlightLeadSourceClientIdRef.current !== cid) {
              return fetchLeadSourceAnalysis(client, false, true);
            }
            return null;
          },
        ],
        // Wave 6: 13-week cash, customer payment stats, saved scenarios, and PMA expenses (for managers/admins)
        [
          () =>
            clientHasCash
              ? prefetchIntoGlobals(
                  isSeniorRestricted ? "portal_cash_weekly_senior" : "portal_cash_weekly",
                  `/api/portal/cash-weekly?${qsBase}`,
                  (j) => (j?.success ? j.data || null : null)
                )
              : null,
          () =>
            clientHasCash
              ? prefetchIntoGlobals(
                  "portal_payment_stats",
                  `/api/portal/customer-payment-stats?${qsBase}`,
                  (j) => (j?.success ? j : null)
                )
              : null,
          () =>
            prefetchIntoGlobals(
              isSeniorRestricted ? "portal_scenarios_senior" : "portal_scenarios",
              `/api/portal/scenarios?${qsBase}`,
              (j) => (j?.success && Array.isArray(j.scenarios) ? j.scenarios : null)
            ),
          () =>
            isAdminOrManager && !activeViewAsClientUser
              ? prefetchIntoGlobals("expenses", `/api/pma/expenses?${qsBase}`, (j) => (j?.success ? j : null))
              : null,
          () => {
            if (!isAdminOrManager || activeViewAsClientUser) return null;
            if (typeof getCachedClientData === "function") {
              const existing = getCachedClientData(cid, "budget");
              if (existing?.data && !existing.isStale) return null;
            }
            return fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "get_client_view_data",
                clientId: cid,
                clientName: cname,
                tab: "budget",
              }),
            })
              .then((res) => (res.ok ? res.json().catch(() => null) : null))
              .then((json) => {
                if (
                  json?.success &&
                  (json?.data || json?.fyConfigs || json?.matrix) &&
                  !cancelled &&
                  activeClientIdRef.current === currentClientId &&
                  typeof setCachedClientData === "function"
                ) {
                  setCachedClientData(cid, "budget", json.data || json);
                }
              })
              .catch(() => {});
          },
        ],
      ];

      // Flatten waves into paced pairs (max concurrency 2, 80ms gap between batches)
      const allTasks = waves.flat();
      let taskIdx = 0;

      const runNextWave = async () => {
        if (cancelled || activeClientIdRef.current !== currentClientId) return;
        if ((typeof document !== "undefined" && document.visibilityState === "hidden") || isForegroundBusy()) {
          waveTimer = setTimeout(runNextWave, 300);
          return;
        }
        const batch = allTasks.slice(taskIdx, taskIdx + 2);
        taskIdx += 2;
        if (batch.length === 0) return;
        await Promise.allSettled(
          batch.map((fn) => {
            try {
              return fn();
            } catch {
              return null;
            }
          })
        );
        if (!cancelled && taskIdx < allTasks.length) {
          waveTimer = setTimeout(runNextWave, 80);
        }
      };

      runNextWave();
    };

    const launchAfterPaint = () => {
      startTimer = setTimeout(() => {
        if (cancelled || activeClientIdRef.current !== currentClientId) return;
        const conn = typeof navigator !== "undefined" ? /** @type {any} */ (navigator).connection : null;
        if (conn && (conn.saveData === true || /^(slow-2g|2g)$/i.test(String(conn.effectiveType || "")))) {
          return;
        }
        startTrackAChunks();
        startTrackBWaves();
      }, 120);
    };

    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(launchAfterPaint);
      });
    } else {
      launchAfterPaint();
    }

    return () => {
      cancelled = true;
      if (raf1 && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(raf1);
      }
      if (raf2 && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(raf2);
      }
      if (startTimer) clearTimeout(startTimer);
      if (waveTimer) clearTimeout(waveTimer);
      if (idleHandle && typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
    };
  }, [
    isPrimaryViewReady,
    currentClientId,
    isAdminOrManager,
    isSeniorRestricted,
    activeViewAsClientUser,
    getCachedClientData,
    setCachedClientData,
    fetchKeyData,
    fetchCashflow,
    fetchInvoices,
    fetchDirectCosts,
    fetchBudget,
    fetchSalariesMatrix,
    fetchNbDetail,
    fetchLeadSourceAnalysis,
    setupStatus?.selfServeEdition,
  ]);

  const refreshLoadedSiblingDatasets = useCallback((activeClient, primarySet = new Set()) => {
    if (!activeClient?.clientId) return;
    const s = dataStateRef.current;
    if (!primarySet.has("payload")) {
      fetchPayload(activeClient, true, true);
    }
    if (!primarySet.has("performance")) {
      if (s.performanceData) fetchPerformance(activeClient, true, true);
      else datasetFetchedAtRef.current.performance = 0;
    }
    if (!primarySet.has("keyData")) {
      if (s.keyData) fetchKeyData(activeClient, true, true);
      else datasetFetchedAtRef.current.keyData = 0;
    }
    if (!primarySet.has("cashflow")) {
      if (s.cashflowData) fetchCashflow(activeClient, true, true);
      else datasetFetchedAtRef.current.cashflow = 0;
    }
    if (!primarySet.has("budget")) {
      if (s.budgetData) fetchBudget(activeClient, true, true);
      else datasetFetchedAtRef.current.budget = 0;
    }
    if (!primarySet.has("invoices")) {
      if (s.invoicesData) fetchInvoices(activeClient, true, true);
      else {
        setInvoicesData(null);
        datasetFetchedAtRef.current.invoices = 0;
      }
    }
    if (!primarySet.has("directCosts")) {
      if (s.directCostsData) fetchDirectCosts(activeClient, true, true);
      else {
        setDirectCostsData(null);
        datasetFetchedAtRef.current.directCosts = 0;
      }
    }
    if (!primarySet.has("leadSource")) {
      if (s.leadSourceData) fetchLeadSourceAnalysis(activeClient, true, true);
      else datasetFetchedAtRef.current.leadSource = 0;
    }
    if (!primarySet.has("salariesMatrix")) {
      if (s.salariesMatrixData) fetchSalariesMatrix(activeClient, true, true);
      else datasetFetchedAtRef.current.salariesMatrix = 0;
    }
    if (!primarySet.has("nbDetail")) {
      if (s.nbDetailData) fetchNbDetail(activeClient, true, true);
      else datasetFetchedAtRef.current.nbDetail = 0;
    }
    if (activeClient.clientId && typeof invalidateCachedClientData === "function") {
      invalidateCachedClientData(activeClient.clientId, ["portal_taxes_mgr", "portal_taxes_sr", "portal_taxes_std", "portal_commissions", "portal_commissions_totals", "portal_cash_weekly", "portal_cash_weekly_senior", "portal_payment_stats", "portal_scenarios", "portal_scenarios_senior", "expenses"]);
    }
    emitPortalClientSync(activeClient, ["all"]);
  }, [
    fetchPayload,
    fetchPerformance,
    fetchKeyData,
    fetchCashflow,
    fetchBudget,
    fetchInvoices,
    fetchDirectCosts,
    fetchLeadSourceAnalysis,
    fetchSalariesMatrix,
    fetchNbDetail,
    invalidateCachedClientData,
    emitPortalClientSync,
  ]);

  const handleRefreshBudget = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    const isSelfServeActive = Boolean(
      activeClient?.selfServeEdition || setupStatus?.selfServeEdition || payload?.clientInfo?.selfServeEdition
    );
    if (activeClient && !isSelfServeActive && hasBudget) {
      if (activeClient.clientId && typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(activeClient.clientId, ["budget", "portal_budget"]);
      }
      fetchBudget(activeClient, true);
      fetchPerformance(activeClient, true);
      fetchKeyData(activeClient, true);
      refreshLoadedSiblingDatasets(activeClient, new Set(["budget", "performance", "keyData"]));
    }
  };

  // Shared silent refresh helper for the active view (used by 60s poll, focus/visibilitychange, and cross-tab sync)
  const triggerSilentRefreshForCurrentView = useCallback((clientOverride = null, options = {}) => {
    const client = clientOverride || selectedClientRef.current;
    if (!client?.clientId) return;
    // Avoid interrupting active inline edits or open modal workflows during background polls
    if (typeof document !== "undefined") {
      const activeTag = document.activeElement?.tagName;
      const isEditingInput = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";
      const hasOpenDialog = Boolean(document.querySelector('[role="dialog"]'));
      if (isEditingInput || hasOpenDialog) {
        return;
      }
    }
    const shouldBypass = Boolean(options?.forceBypass || pendingCrossTabSyncRef.current);
    pendingCrossTabSyncRef.current = false;
    lastAutoRefreshAtRef.current = Date.now();
    const currentView = activeViewRef.current;
    fetchPayload(client, shouldBypass, true);

    if (["dashboard", "ytd", "perfBreakdown", "scenarios", "viewBudget", "budgetVariance", "nbtofind"].includes(currentView)) {
      fetchPerformance(client, shouldBypass, true);
    }
    if (["cash", "cashBreakdown", "scenarios"].includes(currentView)) {
      const sCash = dataStateRef.current;
      const clientHasCash = sCash.payload ? Boolean(sCash.payload.clientInfo?.hasCash ?? sCash.payload.hasCash) : true;
      if (clientHasCash) {
        fetchCashflow(client, shouldBypass, true);
      }
    }
    if (["month", "dashboard", "ytd", "cash", "jobs", "commissions", "contractors", "expenses", "salaries", "dividends", "nbtofind", "cashBreakdown", "scenarios", "perfBreakdown", "viewBudget", "budgetVariance"].includes(currentView)) {
      fetchKeyData(client, shouldBypass, true);
    }
    if (currentView === "invoices") {
      fetchInvoices(client, shouldBypass, true);
    }
    if (currentView === "passthrough" || currentView === "contractors") {
      fetchDirectCosts(client, shouldBypass, true);
    }
    if (["viewBudget", "budgetVariance"].includes(currentView)) {
      const s = dataStateRef.current;
      const isSelfServeActive = Boolean(
        client?.selfServeEdition || setupStatus?.selfServeEdition || s.payload?.clientInfo?.selfServeEdition
      );
      if (!isSelfServeActive && s.payload && Boolean(isAdminOrManager || (s.payload.clientInfo?.hasBudget ?? s.payload.hasBudget))) {
        fetchBudget(client, shouldBypass, true);
      }
    }
    if (currentView === "leadSourceAnalysis") {
      fetchLeadSourceAnalysis(client, shouldBypass, true);
    }
    if (currentView === "salaries" && !isSeniorRestricted) {
      fetchSalariesMatrix(client, shouldBypass, true);
    }
    if (currentView === "nbtofind") {
      fetchNbDetail(client, shouldBypass, true);
    }
    if (currentView === "commissions" && shouldBypass) {
      setCommissionsReloadTick((t) => t + 1);
    }
    if (currentView === "taxes" && shouldBypass) {
      setTaxesReloadTick((t) => t + 1);
    }
  }, [fetchPayload, fetchPerformance, fetchCashflow, fetchKeyData, fetchInvoices, fetchDirectCosts, fetchBudget, fetchLeadSourceAnalysis, fetchSalariesMatrix, fetchNbDetail, isSeniorRestricted, isAdminOrManager, setupStatus?.selfServeEdition]);

  // 60-Second Background Auto-Refresh (matching original GAS WebApp REFRESH_INTERVAL = 60000)
  // Pauses background polling when browser tab is hidden/minimized and refreshes immediately on refocus.
  // Intentionally omits `activeView` from deps so switching views does NOT reset the 60s timer.
  const lastAutoRefreshAtRef = useRef(Date.now());
  useEffect(() => {
    if (!selectedClient?.clientId) return;
    const isClientOnly = Boolean(
      portalUser && !(!portalUser.isReadOnly && (portalUser.isAdmin || portalUser.role === "Admin" || portalUser.role === "ClientManager"))
    );
    const blockedBySetupGate =
      setupStatus?.setupMode !== undefined
        ? Boolean(setupStatus?.setupMode === true && !setupStatus?.pulseLive)
        : Boolean(selectedClient?.setupMode === true && !selectedClient?.pulseLive);
    if (isClientOnly && blockedBySetupGate) return;
    lastAutoRefreshAtRef.current = Date.now();

    const intervalId = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      triggerSilentRefreshForCurrentView(selectedClient);
    }, 60000);

    const handleFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      const hadPendingSync = pendingCrossTabSyncRef.current;
      if (hadPendingSync || Date.now() - lastAutoRefreshAtRef.current >= 60000) {
        triggerSilentRefreshForCurrentView(selectedClient, { forceBypass: hadPendingSync });
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleFocusOrVisible);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleFocusOrVisible);
    }

    return () => {
      clearInterval(intervalId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleFocusOrVisible);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleFocusOrVisible);
      }
    };
  }, [selectedClient, portalUser, setupStatus?.setupMode, setupStatus?.pulseLive, triggerSilentRefreshForCurrentView]);

  // Cross-tab client mutation listener: marks cached datasets stale and refreshes active view immediately or on tab focus
  useEffect(() => {
    let debounceTimer = null;
    const unsubscribe = subscribeClientDataChanged((event) => {
      const activeClient = selectedClientRef.current;
      if (!doesSyncEventMatchClient(event, activeClient)) return;
      resetDatasetFetchedAt();
      if (activeClient?.clientId) {
        portalClientSnapshotsRef.current.delete(getSnapshotKey(activeClient.clientId));
      }
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          triggerSilentRefreshForCurrentView(null, { forceBypass: true });
        }, 250);
      } else {
        pendingCrossTabSyncRef.current = true;
      }
    });
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
    };
  }, [resetDatasetFetchedAt, triggerSilentRefreshForCurrentView, getSnapshotKey]);

  // Stale-on-view-switch revalidation: silently refreshes already-loaded datasets when switching to a view whose data is stale
  useEffect(() => {
    const client = selectedClientRef.current;
    if (!client?.clientId) return;
    const isClientOnly = Boolean(
      portalUser && !(!portalUser.isReadOnly && (portalUser.isAdmin || portalUser.role === "Admin" || portalUser.role === "ClientManager"))
    );
    const blockedBySetupGate =
      setupStatus?.setupMode !== undefined
        ? Boolean(setupStatus?.setupMode === true && !setupStatus?.pulseLive)
        : Boolean(client?.setupMode === true && !client?.pulseLive);
    if (isClientOnly && blockedBySetupGate) return;

    const s = dataStateRef.current;
    const isStale = (key) => Date.now() - (datasetFetchedAtRef.current[key] || 0) >= PORTAL_VIEW_STALE_AFTER_MS;

    if (activeView === "cash" || activeView === "cashBreakdown") {
      const cashStale = Boolean(s.cashflowData && isStale("cashflow"));
      const keyDataOlderThanCash = Boolean(
        s.keyData &&
        ((datasetFetchedAtRef.current.keyData || 0) < (datasetFetchedAtRef.current.cashflow || 0) || isStale("keyData"))
      );
      if (cashStale) {
        fetchCashflow(client, false, true);
      }
      if (s.keyData && (cashStale || isStale("keyData") || keyDataOlderThanCash)) {
        fetchKeyData(client, false, true);
      }
    } else if (["dashboard", "ytd", "perfBreakdown"].includes(activeView)) {
      if (s.performanceData && isStale("performance")) fetchPerformance(client, false, true);
      if (s.keyData && isStale("keyData")) fetchKeyData(client, false, true);
    } else if (activeView === "month") {
      if (s.payload && isStale("payload")) fetchPayload(client, false, true);
      if (s.performanceData && isStale("performance")) fetchPerformance(client, false, true);
      if (s.keyData && isStale("keyData")) fetchKeyData(client, false, true);
    } else if (["jobs", "contractors", "expenses", "salaries", "dividends", "nbtofind", "commissions"].includes(activeView)) {
      if (s.keyData && isStale("keyData")) fetchKeyData(client, false, true);
      if (activeView === "salaries" && !isSeniorRestricted && s.salariesMatrixData && isStale("salariesMatrix")) {
        fetchSalariesMatrix(client, false, true);
      }
      if (activeView === "nbtofind" && s.nbDetailData && isStale("nbDetail")) {
        fetchNbDetail(client, false, true);
      }
      if (activeView === "nbtofind" && s.performanceData && isStale("performance")) {
        fetchPerformance(client, false, true);
      }
      if (activeView === "contractors" && s.directCostsData && isStale("directCosts")) {
        fetchDirectCosts(client, false, true);
      }
    } else if (activeView === "invoices") {
      if (s.invoicesData && isStale("invoices")) fetchInvoices(client, false, true);
    } else if (activeView === "passthrough") {
      if (s.directCostsData && isStale("directCosts")) fetchDirectCosts(client, false, true);
    } else if (activeView === "viewBudget" || activeView === "budgetVariance") {
      if (s.budgetData && isStale("budget")) fetchBudget(client, false, true);
      if (s.performanceData && isStale("performance")) fetchPerformance(client, false, true);
      if (s.keyData && isStale("keyData")) fetchKeyData(client, false, true);
    } else if (activeView === "scenarios") {
      if (s.performanceData && isStale("performance")) fetchPerformance(client, false, true);
      if (s.cashflowData && isStale("cashflow")) fetchCashflow(client, false, true);
      if (s.keyData && isStale("keyData")) fetchKeyData(client, false, true);
    } else if (activeView === "leadSourceAnalysis") {
      if (s.leadSourceData && isStale("leadSource")) fetchLeadSourceAnalysis(client, false, true);
    }
  }, [
    activeView,
    selectedClient?.clientId,
    portalUser,
    setupStatus?.setupMode,
    setupStatus?.pulseLive,
    fetchPayload,
    fetchPerformance,
    fetchCashflow,
    fetchKeyData,
    fetchInvoices,
    fetchDirectCosts,
    fetchBudget,
    fetchLeadSourceAnalysis,
    fetchSalariesMatrix,
    fetchNbDetail,
    isSeniorRestricted,
  ]);

  // Clear one-shot PMA -> Pulse handoff once mounted, and clear skeleton epoch once payload renders
  useEffect(() => {
    if (typeof window !== "undefined" && window.__PULSE_PORTAL_HANDOFF__) {
      delete window.__PULSE_PORTAL_HANDOFF__;
    }
  }, []);

  useEffect(() => {
    if (payload && typeof window !== "undefined" && window.__PULSE_SKELETON_T0__) {
      delete window.__PULSE_SKELETON_T0__;
    }
  }, [payload]);

  // Pre-paint localStorage hydration of authorized clients list if SSR & handoff both missed
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined" || !isAuthenticated || clients.length > 0) return;
    try {
      const ownerEmail = String(user?.email || "").trim().toLowerCase();
      if (!ownerEmail) return;
      const scopedClientsKey = getScopedStorageKey("pulse_portal_clients_cache", user?.email);
      let parsed = null;
      const scopedRaw = localStorage.getItem(scopedClientsKey);
      if (scopedRaw) {
        const scopedObj = JSON.parse(scopedRaw);
        if (Array.isArray(scopedObj)) parsed = scopedObj;
      }
      if (!parsed) {
        const envRaw = localStorage.getItem("pulse_cached_all_clients");
        if (envRaw) {
          const envObj = JSON.parse(envRaw);
          if (
            envObj &&
            typeof envObj === "object" &&
            !Array.isArray(envObj) &&
            String(envObj.ownerEmail || "").trim().toLowerCase() === ownerEmail &&
            Array.isArray(envObj.data)
          ) {
            parsed = envObj.data;
          } else {
            localStorage.removeItem("pulse_cached_all_clients");
          }
        }
      }
      if (!Array.isArray(parsed) || parsed.length === 0) return;
      const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
      const filtered = parsed
        .filter((c) => {
          if (!c?.clientName || !c?.clientId) return false;
          if (user?.isAdmin) return true;
          return (
            Array.isArray(user?.assignedClients) &&
            user.assignedClients.some(
              (a) => String(a || "").trim().toLowerCase() === String(c.clientName || "").trim().toLowerCase()
            )
          );
        })
        .map((c) => (isSysAdmin ? c : stripRawSheetFieldsFromClient(c)));
      if (filtered.length > 0) {
        setClients(filtered);
      }
    } catch { }
  }, [isAuthenticated, user, clients.length]);

  const logWorkspaceAccess = useCallback((client) => {
    if (!client || !client.clientName) return;
    if (lastLoggedClientRef.current === client.clientName) return;
    lastLoggedClientRef.current = client.clientName;

    if (logAccessTimerRef.current) {
      clearTimeout(logAccessTimerRef.current);
    }
    const targetName = client.clientName;
    const targetId = client.clientId;
    logAccessTimerRef.current = setTimeout(() => {
      logAccessTimerRef.current = null;
      fetch("/api/portal/log-access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientName: targetName,
          clientId: targetId,
          action: "PORTAL_ENTERED"
        })
      }).catch(() => { });
    }, 1500);
  }, []);

  // Fetch authorized clients for portal
  useEffect(() => {
    if (!isAuthenticated) {
      clientsFetchedRef.current = false;
      setClientsLoaded(false);
      setClients([]);
      setSelectedClient(null);
      return;
    }

    if (clientsFetchedRef.current) return;

    let isMounted = true;

    fetch("/api/portal/clients")
      .then((res) => res.json())
      .then((data) => {
        if (!isMounted) return;
        if (data.success && Array.isArray(data.clients)) {
          setClients(data.clients);
          clientsFetchedRef.current = true;
          try {
            localStorage.setItem(getScopedStorageKey("pulse_portal_clients_cache", user?.email), JSON.stringify(data.clients));
          } catch { }

          // Check if client specified in legacy URL query or localStorage
          let queryClient = router.query.client;
          if (!queryClient && typeof window !== "undefined") {
            const urlParams = new URLSearchParams(window.location.search);
            queryClient = urlParams.get("client");
          }
          let initial = null;
          const currentSelected = selectedClientRef.current;

          const isChooseRequested = router.query.choose === "true" || (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("choose") === "true");
          const isPulseOnly = Boolean(
            user && (user.role === "ClientUser" || user.role === "Senior (Restricted)" || user.isSenior) && !user.isAdmin
          );

          if (data.clients.length === 1) {
            // Single company: take directly to their company's Pulse app
            initial = data.clients[0];
          } else if (data.clients.length > 1) {
            if (isChooseRequested) {
              initial = null;
            } else {
              // Priority 1: Check query client FIRST! An explicit URL parameter takes precedence over previous cached selection
              if (queryClient) {
                initial = data.clients.find(
                  (c) => c.clientName.toLowerCase() === String(queryClient).toLowerCase()
                );
              }
              // Priority 2: Match currently selected client (e.g. from fast restore or SSR setup hydration)
              if (!initial && (currentSelected?.clientId || currentSelected?.clientName)) {
                initial = data.clients.find(
                  (c) =>
                    (currentSelected.clientId && c.clientId === currentSelected.clientId) ||
                    c.clientName?.toLowerCase() === currentSelected.clientName?.toLowerCase()
                );
              }
              // Priority 3: Check localStorage
              if (!initial && typeof window !== "undefined") {
                const saved =
                  localStorage.getItem(getScopedStorageKey("pulse_portal_client", user?.email)) ||
                  localStorage.getItem("pulse_portal_client");
                if (saved) {
                  initial = data.clients.find(
                    (c) => c.clientName.toLowerCase() === saved.toLowerCase()
                  );
                }
              }
              // Priority 4: For internal staff without a prior selection, default to APPTEST or first client
              if (!initial && !isPulseOnly) {
                initial =
                  data.clients.find((c) => c.clientName.toUpperCase() === "APPTEST") ||
                  data.clients[0] ||
                  null;
              }
            }
          }

          if (initial?.setupStatus) {
            setSetupStatus((prev) => prev || initial.setupStatus);
          }
          setSelectedClient((curr) => {
            if (
              curr &&
              initial &&
              curr.clientId === initial.clientId &&
              Boolean(curr.setupMode) === Boolean(initial.setupMode) &&
              Boolean(curr.pulseLive) === Boolean(initial.pulseLive) &&
              curr.hasCash === initial.hasCash &&
              curr.hasBudget === initial.hasBudget &&
              curr.hasTaxes === initial.hasTaxes &&
              curr.hasLeadSourceAnalysis === initial.hasLeadSourceAnalysis &&
              !initial.setupStatus
            ) {
              return curr;
            }
            return initial;
          });
          if (initial && typeof window !== "undefined") {
            localStorage.setItem(getScopedStorageKey("pulse_portal_client", user?.email), initial.clientName);
            localStorage.setItem(getScopedStorageKey("pulse_portal_active_client_obj", user?.email), JSON.stringify(initial));
            document.cookie = `pulse_portal_client=${encodeURIComponent(initial.clientName)}; path=/; max-age=31536000; SameSite=Lax`;
          }
          if (initial) {
            logWorkspaceAccess(initial);
          }
        }
      })
      .catch((err) => {
        console.error("Failed to load portal clients:", err);
      })
      .finally(() => {
        if (isMounted) {
          setClientsLoaded(true);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [isAuthenticated, router.query.client, router.query.choose, user, logWorkspaceAccess]);

  const handleSelectClient = useCallback((client, options = {}) => {
    if (client?.clientId && client.clientId === selectedClient?.clientId) {
      return;
    }
    const hadPreviousClient = Boolean(selectedClientRef.current?.clientId || selectedClientRef.current?.clientName);
    const preserveViewParams = Boolean(options?.preserveViewParams);
    activeClientIdRef.current = client?.clientId || null;
    if (client?.setupStatus) {
      setSetupStatus(client.setupStatus);
    } else if (!client?.setupMode || client?.pulseLive) {
      setSetupStatus({ setupMode: Boolean(client?.setupMode), pulseLive: !client?.setupMode || Boolean(client?.pulseLive) });
    } else {
      setSetupStatus(null);
    }
    setSelectedClient(client);

    // Synchronously restore cached snapshot if returning to a previously visited company,
    // otherwise clear previous client's data to eliminate any stale charts/sparklines flashing.
    clearSwrFollowUpTimers();
    pendingCrossTabSyncRef.current = false;
    setCommissionsActivatedLocal(false);
    setJobModalTarget(null);
    payloadReqSeqRef.current += 1;
    inFlightPayloadRef.current = false;
    inFlightPerfClientIdRef.current = null;
    inFlightCashClientIdRef.current = null;
    inFlightBudgetClientIdRef.current = null;
    inFlightKeyDataClientIdRef.current = null;
    keyDataLoadingVisibleRef.current = false;
    inFlightInvoicesClientIdRef.current = null;
    invoicesLoadingVisibleRef.current = false;
    inFlightDirectCostsClientIdRef.current = null;
    directCostsLoadingVisibleRef.current = false;
    inFlightLeadSourceClientIdRef.current = null;
    inFlightSalariesMatrixClientIdRef.current = null;
    inFlightNbDetailClientIdRef.current = null;
    setLoadingPayload(false);
    setLoadingPerformance(false);
    setLoadingCashflow(false);
    setLoadingKeyData(false);
    setLoadingInvoices(false);
    setLoadingDirectCosts(false);
    setLoadingBudget(false);
    setLoadingLeadSource(false);
    setLoadingSalariesMatrix(false);
    setLoadingNbDetail(false);

    if (client?.clientId) {
      const restored = restoreClientSnapshot(client.clientId);
      if (restored) {
        lastFetchedPayloadClientIdRef.current = client.clientId;
        if (Date.now() - (datasetFetchedAtRef.current.payload || 0) >= PORTAL_VIEW_STALE_AFTER_MS) {
          fetchPayload(client, false, true);
        }
      } else {
        resetDatasetFetchedAt();
        setPayload(null);
        setPayloadError(null);
        setPerformanceData(null);
        setPerfError(null);
        setCashflowData(null);
        setCashError(null);
        setKeyData(null);
        setKeyDataError(null);
        setInvoicesData(null);
        setInvoicesError(null);
        setDirectCostsData(null);
        setDirectCostsError(null);
        setBudgetData(null);
        setBudgetError(null);
        setLeadSourceData(null);
        setLeadSourceError(null);
        setSalariesMatrixData(null);
        setSalariesMatrixError(null);
        setNbDetailData(null);
        setNbDetailError(null);
      }
    } else {
      resetDatasetFetchedAt();
      setPayload(null);
      setPayloadError(null);
      setPerformanceData(null);
      setPerfError(null);
      setCashflowData(null);
      setCashError(null);
      setKeyData(null);
      setKeyDataError(null);
      setInvoicesData(null);
      setInvoicesError(null);
      setDirectCostsData(null);
      setDirectCostsError(null);
      setBudgetData(null);
      setBudgetError(null);
      setLeadSourceData(null);
      setLeadSourceError(null);
      setSalariesMatrixData(null);
      setSalariesMatrixError(null);
      setNbDetailData(null);
      setNbDetailError(null);
    }

    if (client) {
      if (typeof window !== "undefined") {
        localStorage.setItem(getScopedStorageKey("pulse_portal_client", user?.email), client.clientName);
        localStorage.setItem(getScopedStorageKey("pulse_portal_active_client_obj", user?.email), JSON.stringify(client));
        document.cookie = `pulse_portal_client=${encodeURIComponent(client.clientName)}; path=/; max-age=31536000; SameSite=Lax`;
      }
      logWorkspaceAccess(client);
    } else {
      lastLoggedClientRef.current = null;
      if (typeof window !== "undefined") {
        localStorage.removeItem(getScopedStorageKey("pulse_portal_client", user?.email));
        localStorage.removeItem(getScopedStorageKey("pulse_portal_active_client_obj", user?.email));
        localStorage.removeItem("pulse_portal_client");
        localStorage.removeItem("pulse_portal_active_client_obj");
        document.cookie = "pulse_portal_client=; path=/; max-age=0; SameSite=Lax";
      }
    }
    // Clean URL: Keep URL as clean /pulse using history.replaceState to avoid Next.js router navigation side-effects
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      let changed = false;
      if (p.has("client")) {
        p.delete("client");
        changed = true;
      }
      if (p.has("choose")) {
        p.delete("choose");
        changed = true;
      }
      if (hadPreviousClient && !preserveViewParams) {
        setHelpInitialTarget({ articleId: "", categoryId: "", nonce: 0 });
        ALL_VIEW_STATE_PARAM_KEYS.forEach((k) => {
          if (p.has(k)) {
            p.delete(k);
            changed = true;
          }
        });
      }
      if (changed) {
        const qs = p.toString();
        window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
      }
    }
  }, [selectedClient, logWorkspaceAccess, user?.email, clearSwrFollowUpTimers, resetDatasetFetchedAt, restoreClientSnapshot, fetchPayload]);

  const lastConsumedQueryClientRef = useRef("");

  // Handle in-page client parameter updates (e.g. shallow router changes or preview links)
  // Runs before URL cleanup so an explicit ?client= param is consumed once and never re-applied from stale router.query state.
  useEffect(() => {
    if (!clientsLoaded || clients.length === 0) return;
    const liveUrlClient =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("client") : null;
    const rawQueryClient = liveUrlClient || (typeof router.query.client === "string" ? router.query.client : "");
    const normQueryClient = String(rawQueryClient || "").trim().toLowerCase();
    if (!normQueryClient) {
      lastConsumedQueryClientRef.current = "";
      return;
    }
    if (!liveUrlClient && lastConsumedQueryClientRef.current === normQueryClient) {
      return;
    }
    lastConsumedQueryClientRef.current = normQueryClient;
    const target = clients.find((c) => c.clientName.toLowerCase() === normQueryClient);
    if (target && target.clientId !== selectedClientRef.current?.clientId) {
      handleSelectClient(target, { preserveViewParams: true });
    }
  }, [clientsLoaded, router.query.client, clients, handleSelectClient]);

  // Clean URL: Strip any legacy ?client=... or ?choose=... so the address bar stays clean (/pulse)
  useEffect(() => {
    // Only clean URL once clients have actually finished loading and selection is settled!
    if (!clientsLoaded || typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    if (p.has("client") || p.has("choose")) {
      p.delete("client");
      p.delete("choose");
      const qs = p.toString();
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
    }
  }, [clientsLoaded, router.query.client, router.query.choose]);

  const handleLogout = async () => {
    activeClientIdRef.current = null;
    clientsFetchedRef.current = false;
    lastLoggedClientRef.current = null;
    setClientsLoaded(false);
    setSelectedClient(null);
    clearSwrFollowUpTimers();
    resetDatasetFetchedAt();
    portalClientSnapshotsRef.current.clear();
    if (logAccessTimerRef.current) {
      clearTimeout(logAccessTimerRef.current);
      logAccessTimerRef.current = null;
    }
    pendingCrossTabSyncRef.current = false;
    setPayload(null);
    setLoadingPayload(false);
    setPayloadError(null);
    setPerformanceData(null);
    setLoadingPerformance(false);
    setPerfError(null);
    setCashflowData(null);
    setLoadingCashflow(false);
    setCashError(null);
    inFlightKeyDataClientIdRef.current = null;
    keyDataLoadingVisibleRef.current = false;
    setKeyData(null);
    setLoadingKeyData(false);
    setKeyDataError(null);

    inFlightInvoicesClientIdRef.current = null;
    invoicesLoadingVisibleRef.current = false;
    setInvoicesData(null);
    setLoadingInvoices(false);
    setInvoicesError(null);
    setCommissionsActivatedLocal(false);
    setJobModalTarget(null);

    inFlightDirectCostsClientIdRef.current = null;
    directCostsLoadingVisibleRef.current = false;
    setDirectCostsData(null);
    setLoadingDirectCosts(false);
    setDirectCostsError(null);
    setBudgetData(null);
    setLoadingBudget(false);
    setBudgetError(null);
    inFlightLeadSourceClientIdRef.current = null;
    setLeadSourceData(null);
    setLoadingLeadSource(false);
    setLeadSourceError(null);
    inFlightSalariesMatrixClientIdRef.current = null;
    setSalariesMatrixData(null);
    setLoadingSalariesMatrix(false);
    setSalariesMatrixError(null);
    inFlightNbDetailClientIdRef.current = null;
    setNbDetailData(null);
    setLoadingNbDetail(false);
    setNbDetailError(null);
    setClients([]);
    setIsViewingAsClientUser(false);
    if (typeof window !== "undefined") {
      try {
        sessionStorage.removeItem(getScopedStorageKey("pulse_portal_view_as_client_user", user?.email));
        sessionStorage.removeItem("pulse_portal_view_as_client_user");
      } catch { }
      localStorage.removeItem(getScopedStorageKey("pulse_portal_client", user?.email));
      localStorage.removeItem(getScopedStorageKey("pulse_portal_active_client_obj", user?.email));
      localStorage.removeItem(getScopedStorageKey("pulse_portal_clients_cache", user?.email));
      localStorage.removeItem("pulse_portal_client");
      localStorage.removeItem("pulse_portal_active_client_obj");
      localStorage.removeItem("pulse_portal_clients_cache");
      document.cookie = "pulse_portal_client=; path=/; max-age=0; SameSite=Lax";
    }
    await logout();
  };

  const refreshSetupStatus = useCallback(async () => {
    const targetClientId = selectedClient?.clientId || "";
    const targetClientName = selectedClient?.clientName || "";
    if (!targetClientName) return null;
    try {
      const res = await fetch(
        `/api/setup/status?clientId=${encodeURIComponent(targetClientId)}&clientName=${encodeURIComponent(targetClientName)}`
      );
      const d = await res.json();
      if (targetClientId && activeClientIdRef.current !== targetClientId) return null;
      if (d.success && d.status) {
        setSetupStatus(d.status);
        return d.status;
      }
    } catch (e) {
      console.error("Setup status refresh note:", e);
    }
    return null;
  }, [selectedClient?.clientName, selectedClient?.clientId]);

  const resolveJobSearchInfo = useCallback((jobObj) => {
    if (!jobObj || typeof jobObj !== "object") {
      return { query: "", isZeroPct: false };
    }
    const isVarRet = Boolean(jobObj.isVariableRetainer || jobObj.isVariableRetainerSeries);
    const cleanClient = String(jobObj.client || jobObj.customerName || "").trim();
    const rawName = String(jobObj.seriesName || jobObj.jobName || jobObj.name || "").trim();
    const cleanName = isVarRet
      ? rawName.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim()
      : rawName;
    let query = "";
    if (cleanClient && cleanName && !cleanName.toLowerCase().includes(cleanClient.toLowerCase())) {
      query = `${cleanClient} ${cleanName}`;
    } else {
      query = cleanName || cleanClient || String(jobObj.projectCode || "").trim();
    }
    query = query.trim().slice(0, 120);

    const rawStage = String(jobObj.type || jobObj.stage || "").trim().toLowerCase();
    const isPipeline = rawStage === "pipeline";
    let isZeroPct = Boolean(jobObj.isZeroPercent);
    if (!isZeroPct && isPipeline) {
      const likVal =
        typeof jobObj.likelihoodNum === "number" && !Number.isNaN(jobObj.likelihoodNum)
          ? jobObj.likelihoodNum
          : parseFloat(String(jobObj.likelihood ?? "").replace(/[%,\s]/g, ""));
      if (Number.isFinite(likVal) && Math.abs(likVal) < 0.001) {
        isZeroPct = true;
      }
    }
    return { query, isZeroPct };
  }, []);

  const buildViewInJobsHref = useCallback(
    (jobObj) => {
      const { query, isZeroPct } = resolveJobSearchInfo(jobObj);
      const p = new URLSearchParams();
      if (selectedClient?.clientName) {
        p.set("client", selectedClient.clientName);
      }
      p.set("view", "jobs");
      p.set("period", "all");
      if (query) p.set("q", query);
      if (isZeroPct) p.set("zeroPct", "1");
      const qs = p.toString();
      return `/pulse${qs ? `?${qs}` : ""}`;
    },
    [resolveJobSearchInfo, selectedClient?.clientName]
  );

  const navigateToJobsScreen = useCallback(
    (jobObj) => {
      setJobModalTarget(null);
      const { query, isZeroPct } = resolveJobSearchInfo(jobObj);
      if (typeof window !== "undefined") {
        try {
          const baseUrl = buildPortalViewSwitchUrl(
            window.location.pathname,
            window.location.search,
            "jobs",
            { stripViewParams: true }
          );
          const u = new URL(baseUrl, window.location.origin);
          u.searchParams.set("period", "all");
          if (query) u.searchParams.set("q", query);
          if (isZeroPct) u.searchParams.set("zeroPct", "1");
          window.history.pushState({ view: "jobs" }, "", `${u.pathname}${u.search}`);
        } catch { }
      }
      setActiveView("jobs");
    },
    [resolveJobSearchInfo]
  );

  const openJobModal = useCallback(
    (jobTarget = null) => {
      const activeClient = selectedClientRef.current;
      if (!jobTarget || !activeClient?.clientId) return;
      if (!dataStateRef.current?.keyData && !dataStateRef.current?.loadingKeyData) {
        fetchKeyData(activeClient, false);
      }
      setJobModalTarget({
        ...jobTarget,
        requestKey: `${Date.now()}_${Math.random()}`,
      });
    },
    [fetchKeyData]
  );

  const handleOpenAttachedJobModal = useCallback(
    (jobQuery, attJob) => {
      if (attJob && typeof attJob === "object") {
        const rawCode = String(attJob.projectCode || "").trim();
        const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
        openJobModal({
          retainerSeriesId: attJob.retainerSeriesId || null,
          jobUuid: attJob.jobUuid || null,
          jobId: attJob.jobUuid || attJob.jobId || null,
          projectCode: cleanCode,
          customerName: attJob.client || "",
          client: attJob.client || "",
          jobName: attJob.displayJobName || attJob.jobName || "",
          rawJobName: attJob.jobName || "",
          stage: attJob.type || "Confirmed",
          type: attJob.type || "Confirmed",
          rowNumber: attJob.rowNumber || null,
        });
        return;
      }
      navigateToJobsScreen({ jobName: jobQuery || "" });
    },
    [openJobModal, navigateToJobsScreen]
  );

  useEffect(() => {
    if (oauthEvent?.status === "success" && selectedClient?.clientName) {
      refreshSetupStatus();
    }
  }, [oauthEvent?.status, selectedClient?.clientName, refreshSetupStatus]);

  const lastSetupStatusClientRef = useRef(null);

  // Fetch detailed setup status (immediately for setupMode/preview, and lazily in background for live clients to populate profile menu tool indicators)
  useEffect(() => {
    if (!selectedClient?.clientName) {
      lastSetupStatusClientRef.current = null;
      setSetupStatus(null);
      return;
    }

    if (selectedClient.setupStatus && !isPreviewSetup) {
      lastSetupStatusClientRef.current = selectedClient.clientName;
      setSetupStatus(selectedClient.setupStatus);
      setLoadingSetupStatus(false);
      return;
    }

    const isLiveOnly = (!selectedClient.setupMode || selectedClient.pulseLive === true) && !isPreviewSetup;
    const clientChanged = lastSetupStatusClientRef.current !== selectedClient.clientName;
    lastSetupStatusClientRef.current = selectedClient.clientName;

    if (isLiveOnly) {
      const nextSetupFlag = Boolean(selectedClient.setupMode);
      const nextPulseLive = !nextSetupFlag || Boolean(selectedClient.pulseLive);
      setSetupStatus((prev) =>
        !clientChanged && prev?.setupMode === nextSetupFlag && Boolean(prev?.pulseLive) === nextPulseLive
          ? prev
          : { setupMode: nextSetupFlag, pulseLive: nextPulseLive }
      );
      setLoadingSetupStatus(false);
    } else {
      setLoadingSetupStatus(true);
    }

    let isMounted = true;
    const targetClientName = selectedClient.clientName;
    const targetClientId = selectedClient.clientId || "";

    const fetchSetupStatus = () => {
      fetch(`/api/setup/status?clientId=${encodeURIComponent(targetClientId)}&clientName=${encodeURIComponent(targetClientName)}`)
        .then(r => r.json())
        .then(d => {
          if (isMounted && d.success && d.status) {
            setSetupStatus(d.status);
          }
        })
        .catch(e => console.error("Setup status check note:", e))
        .finally(() => {
          if (isMounted && !isLiveOnly) {
            setLoadingSetupStatus(false);
          }
        });
    };

    if (isLiveOnly) {
      // Wait until the primary landing view is ready so Home paint is never contested
      if (!isPrimaryViewReady) {
        return () => {
          isMounted = false;
        };
      }
      const timerId = setTimeout(fetchSetupStatus, 600);
      return () => {
        isMounted = false;
        clearTimeout(timerId);
      };
    }

    fetchSetupStatus();
    return () => { isMounted = false; };
  }, [selectedClient?.clientName, selectedClient?.clientId, selectedClient?.setupMode, selectedClient?.pulseLive, selectedClient?.setupStatus, isPreviewSetup, isPrimaryViewReady]);

  const shouldRedirectToSelfServeOnboarding = Boolean(
    selectedClient?.clientName &&
    !realIsAdminOrManager &&
    !isPreviewSetup &&
    setupStatus?.setupMode === true &&
    setupStatus?.pulseLive !== true &&
    setupStatus?.selfServeEdition === true &&
    setupStatus?.canManageOnboarding === true
  );

  useEffect(() => {
    if (!shouldRedirectToSelfServeOnboarding) return;
    router.replace(`/pulse/onboarding?client=${encodeURIComponent(selectedClient.clientName)}`);
  }, [shouldRedirectToSelfServeOnboarding, selectedClient?.clientName, router]);

  const isSelfServeWorkspace = Boolean(
    selectedClient?.selfServeEdition ||
      setupStatus?.selfServeEdition ||
      payload?.clientInfo?.selfServeEdition
  );
  const canSelfManageAccounting = Boolean(
    !isReadOnly &&
      !isSeniorRestricted &&
      (isAdminOrManager ||
        (isSelfServeWorkspace &&
          (realIsAdminOrManager ||
            selectedClient?.canSelfManageAccounting ||
            setupStatus?.canManageOnboarding)))
  );
  const clientHasBudgetFlag = isSelfServeWorkspace
    ? false
    : payload && (payload.clientInfo?.hasBudget !== undefined || payload.hasBudget !== undefined)
      ? Boolean(payload.clientInfo?.hasBudget ?? payload.hasBudget)
      : typeof selectedClient?.hasBudget === "boolean"
        ? selectedClient.hasBudget
        : false;
  const hasBudget = isSelfServeWorkspace
    ? false
    : Boolean(isAdminOrManager || clientHasBudgetFlag);
  const resolvedHasCash =
    payload && (payload.clientInfo?.hasCash !== undefined || payload.hasCash !== undefined)
      ? Boolean(payload.clientInfo?.hasCash ?? payload.hasCash)
      : typeof selectedClient?.hasCash === "boolean"
        ? selectedClient.hasCash
        : payloadError
          ? false
          : null;
  const hasCashReady = resolvedHasCash !== null;
  const hasCash = resolvedHasCash === true;
  const hasLeadSourceAnalysis =
    payload && (payload.clientInfo?.hasLeadSourceAnalysis !== undefined || payload.hasLeadSourceAnalysis !== undefined)
      ? Boolean(payload.clientInfo?.hasLeadSourceAnalysis ?? payload.hasLeadSourceAnalysis)
      : typeof selectedClient?.hasLeadSourceAnalysis === "boolean"
        ? selectedClient.hasLeadSourceAnalysis
        : false;
  const hasTaxes =
    payload && (payload.clientInfo?.hasTaxes !== undefined || payload.hasTaxes !== undefined)
      ? Boolean(payload.clientInfo?.hasTaxes ?? payload.hasTaxes)
      : typeof selectedClient?.hasTaxes === "boolean"
        ? selectedClient.hasTaxes
        : false;
  const hasNBToFindMenu = payload
    ? Boolean(
        payload.clientInfo?.hasNBToFindMenu ??
          payload.hasNBToFindMenu ??
          payload.clientInfo?.hasNBToFind ??
          payload.hasNBToFind ??
          false
      )
    : false;
  const parsePortalFlag = (val, fallback = false) => {
    if (val === undefined || val === null || val === "") return fallback;
    if (typeof val === "boolean") return val;
    const norm = String(val).trim().toLowerCase();
    if (norm === "yes" || norm === "true") return true;
    if (norm === "no" || norm === "false") return false;
    return fallback;
  };
  const commissionsEnabled = payload
    ? parsePortalFlag(
        payload.clientInfo?.commissionsEnabled ??
          payload.commissionsEnabled ??
          payload.featureFlags?.commissionsEnabled,
        true
      )
    : true;
  const hasCommissions = payload
    ? Boolean(
        !isSeniorRestricted &&
          (isAdminOrManager ||
            (commissionsEnabled &&
              (parsePortalFlag(
                payload.clientInfo?.hasCommissions ??
                  payload.hasCommissions ??
                  payload.featureFlags?.showCommissions ??
                  payload.clientInfo?.showCommissions ??
                  payload.showCommissions,
                false
              ) ||
                commissionsActivatedLocal)))
      )
    : false;
  const rawMode = payload?.clientInfo?.mode || payload?.mode || keyData?.mode || "Revenue";
  const rawDirectCostsMode =
    payload?.clientInfo?.directCostsMode ||
    payload?.directCostsMode ||
    keyData?.jobs?.directCostsMode ||
    directCostsData?.directCostsMode ||
    "Contractors";
  const toBool = (v) => v === true || String(v || "").trim().toLowerCase() === "yes";
  const wave10DirectCostsActive = Boolean(
    payload?.clientInfo?.wave10DirectCostsActive ??
      keyData?.wave10DirectCostsActive ??
      keyData?.isDualDirectCostsV2 ??
      keyData?.customisation?.wave10DirectCostsActive
  );
  const useDirectPassthroughFlag = toBool(
    payload?.clientInfo?.useDirectPassthroughCosts ??
      keyData?.useDirectPassthroughCosts ??
      keyData?.customisation?.useDirectPassthroughCosts
  );
  const isPassThroughMode = wave10DirectCostsActive
    ? useDirectPassthroughFlag
    : Boolean(rawMode === "Income" || String(rawDirectCostsMode).toLowerCase().includes("pass"));
  const showExpansionBreakdowns =
    (payload?.clientInfo?.showExpansionBreakdowns ??
      payload?.showExpansionBreakdowns ??
      performanceData?.showExpansionBreakdowns ??
      cashflowData?.showExpansionBreakdowns ??
      keyData?.showExpansionBreakdowns) !== false;

  const portalHelpCapabilities = useMemo(
    () => ({
      hasCash,
      hasBudget,
      hasLeadSourceAnalysis,
      hasCommissions,
      hasNBToFindMenu,
      isPassThroughMode,
      isSeniorRestricted,
      isReadOnly,
    }),
    [hasCash, hasBudget, hasLeadSourceAnalysis, hasCommissions, hasNBToFindMenu, isPassThroughMode, isSeniorRestricted, isReadOnly]
  );

  const [cachedCurrencySymbol, setCachedCurrencySymbol] = useState(null);
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const sym = window.currencySymbol || localStorage.getItem("pulse_currency_symbol") || null;
      if (sym) setCachedCurrencySymbol(sym);
    } catch { }
  }, []);

  const rawSymbol =
    payload?.clientInfo?.currencySymbol ||
    payload?.currencySymbol ||
    invoicesData?.currencySymbol ||
    keyData?.currencySymbol ||
    performanceData?.currencySymbol ||
    selectedClient?.currencySymbol ||
    cachedCurrencySymbol ||
    "£";
  const currencySymbol =
    rawSymbol === "EUR" ? "€" : rawSymbol === "GBP" ? "£" : rawSymbol === "USD" ? "$" : rawSymbol;

  const thousandsSeparator =
    payload?.clientInfo?.thousandsSeparator ||
    payload?.thousandsSeparator ||
    invoicesData?.thousandsSeparator ||
    keyData?.thousandsSeparator ||
    performanceData?.thousandsSeparator ||
    selectedClient?.thousandsSeparator ||
    (currencySymbol === "€" ? "." : ",");

  useEffect(() => {
    if (typeof window !== "undefined") {
      window.currencySymbol = currencySymbol;
      window.thousandsSeparator = thousandsSeparator;
      try {
        localStorage.setItem("pulse_currency_symbol", currencySymbol);
        localStorage.setItem("pulse_thousands_separator", thousandsSeparator);
      } catch { }
    }
  }, [currencySymbol, thousandsSeparator]);

  const fallbackViewToMonth = useCallback(() => {
    setActiveView("month");
    if (typeof window !== "undefined") {
      try {
        const nextUrl = buildPortalViewSwitchUrl(
          window.location.pathname,
          window.location.search,
          "month",
          { stripViewParams: true }
        );
        const curUrl = `${window.location.pathname}${window.location.search}`;
        if (nextUrl !== curUrl) {
          window.history.replaceState(window.history.state, "", nextUrl);
        }
      } catch { }
    }
  }, []);

  // Guard budget views when client does not have budget enabled
  useEffect(() => {
    if ((isSelfServeWorkspace || payload) && !hasBudget && (activeView === "viewBudget" || activeView === "budgetVariance")) {
      fallbackViewToMonth();
    }
  }, [isSelfServeWorkspace, payload, hasBudget, activeView, fallbackViewToMonth]);

  // Guard cash views when client does not have cash enabled (KeyInfo!B144 !== 'Yes')
  useEffect(() => {
    if (hasCashReady && !hasCash && (activeView === "cash" || activeView === "cashBreakdown")) {
      fallbackViewToMonth();
    }
  }, [hasCashReady, hasCash, activeView, fallbackViewToMonth]);

  // Guard Lead source, bookings & pipeline analysis view when disabled for client
  useEffect(() => {
    if (payload && !hasLeadSourceAnalysis && activeView === "leadSourceAnalysis") {
      fallbackViewToMonth();
    }
  }, [payload, hasLeadSourceAnalysis, activeView, fallbackViewToMonth]);

  const [salariesExpandDividendsNonce, setSalariesExpandDividendsNonce] = useState(0);

  useEffect(() => {
    if (activeView !== "salaries" && activeView !== "dividends") {
      setSalariesExpandDividendsNonce(0);
    }
  }, [activeView]);

  useEffect(() => {
    setSalariesExpandDividendsNonce(0);
  }, [selectedClient?.clientId]);

  // Guard salaries & dividends for senior restricted users
  useEffect(() => {
    if (isSeniorRestricted && (activeView === "salaries" || activeView === "dividends" || activeView === "commissions")) {
      fallbackViewToMonth();
    }
  }, [isSeniorRestricted, activeView, fallbackViewToMonth]);

  // Guard taxes view when disabled in Client Settings -> Pulse portal
  useEffect(() => {
    if (payload && !hasTaxes && activeView === "taxes") {
      fallbackViewToMonth();
    }
  }, [payload, hasTaxes, activeView, fallbackViewToMonth]);

  // Guard commissions view when hidden from ClientUser or disabled
  useEffect(() => {
    if (payload && !hasCommissions && activeView === "commissions") {
      fallbackViewToMonth();
    }
  }, [payload, hasCommissions, activeView, fallbackViewToMonth]);

  // Guard New business to find view when hidden (unused: manual mode with all zeros)
  useEffect(() => {
    if (payload && !hasNBToFindMenu && activeView === "nbtofind") {
      fallbackViewToMonth();
    }
  }, [payload, hasNBToFindMenu, activeView, fallbackViewToMonth]);

  // Redirect legacy ?view=dividends links into Salaries (expanded & scrolled to Dividends)
  useEffect(() => {
    if (!isSeniorRestricted && activeView === "dividends") {
      setSalariesExpandDividendsNonce((n) => n + 1);
      setActiveView("salaries");
      if (typeof window !== "undefined") {
        try {
          const curParams = new URLSearchParams(window.location.search);
          const rawFy = curParams.get("fy");
          const baseUrl = buildPortalViewSwitchUrl(
            window.location.pathname,
            window.location.search,
            "salaries",
            { stripViewParams: true }
          );
          const u = new URL(baseUrl, window.location.origin);
          if (rawFy) u.searchParams.set("fy", rawFy);
          u.searchParams.set("section", "dividends");
          const nextUrl = `${u.pathname}${u.search}`;
          const curUrl = `${window.location.pathname}${window.location.search}`;
          if (nextUrl !== curUrl) {
            window.history.replaceState(window.history.state, "", nextUrl);
          }
        } catch { }
      }
    }
  }, [isSeniorRestricted, activeView]);

  // Guard pass-through costs screen when client operates in Contractors mode
  useEffect(() => {
    if (payload && !isPassThroughMode && activeView === "passthrough") {
      setActiveView("contractors");
      if (typeof window !== "undefined") {
        try {
          const nextUrl = buildPortalViewSwitchUrl(
            window.location.pathname,
            window.location.search,
            "contractors",
            { stripViewParams: true }
          );
          const curUrl = `${window.location.pathname}${window.location.search}`;
          if (nextUrl !== curUrl) {
            window.history.replaceState(window.history.state, "", nextUrl);
          }
        } catch { }
      }
    }
  }, [payload, isPassThroughMode, activeView]);

  // Not authenticated or actively completing a password setup/reset link:
  // Never render PortalShell or MonthViewSkeleton until complete.
  if (!isAuthenticated || !user || auth.isHandlingResetToken) {
    return (
      <>
        <Head>
          <title>{auth.isHandlingResetToken ? "Set your Pulse password" : "Sign in to Pulse"}</title>
          <link rel="preload" as="image" href="/pulselogo-transparent.png" />
        </Head>
        <AuthGateView auth={auth} />
      </>
    );
  }

  // If the selected client is in setupMode (or an admin requested ?preview=setup) and full setupStatus
  // details are still fetching, render SetupHoldingGate in its clean loading state (NEVER PortalShell / MonthViewSkeleton!).
  const isSetupCheckPending = Boolean(
    selectedClient &&
    ((isClientUser && selectedClient.setupMode === true && selectedClient.pulseLive !== true && setupStatus === null) ||
      (isPreviewSetup && isAdminOrManager && setupStatus === null))
  );

  if (isSetupCheckPending) {
    return (
      <SetupHoldingGate
        clientName={selectedClient.clientName}
        clientId={selectedClient.clientId}
        clients={clients}
        onSelectClient={handleSelectClient}
        user={portalUser}
        canViewAsClientUser={realIsAdminOrManager}
        isViewingAsClientUser={activeViewAsClientUser}
        onSetViewAsClientUser={handleSetViewAsClientUser}
        setupStatus={null}
        isLoading={true}
        onLogout={handleLogout}
        isPreview={isPreviewSetup && isAdminOrManager}
        onExitPreview={isPreviewSetup && isAdminOrManager ? () => setIsPreviewSetup(false) : null}
        oauthFeedback={oauthFeedback}
      />
    );
  }

  // Chooser state: If no client selected or choose is requested, show CompanyChooser
  if (clientsLoaded && !selectedClient) {
    return (
      <>
        <Head>
          <title>Select company | Pulse</title>
          <link rel="preload" as="image" href="/pulselogo-transparent.png" />
        </Head>
        <CompanyChooser
          clients={clients}
          onSelectClient={handleSelectClient}
          user={portalUser}
          isViewingAsClientUser={activeViewAsClientUser}
          onLogout={handleLogout}
        />
      </>
    );
  }

  // ── CLIENT USER SETUP MODE GATE ─────────────────────────────────────
  // If this client is a self-serve workspace owner/collaborator still in setup mode, redirect to guided wizard.
  if (shouldRedirectToSelfServeOnboarding) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc", color: "#475569", fontSize: "14px", fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" }}>
        Opening guided setup for {selectedClient.clientName}...
      </div>
    );
  }

  // If this client is in Setup Mode AND Pulse has NOT been made live yet for client users:
  if (selectedClient && isClientUser && setupStatus?.setupMode === true && setupStatus?.pulseLive !== true) {
    return (
      <SetupHoldingGate
        clientName={selectedClient.clientName}
        clientId={selectedClient.clientId}
        clients={clients}
        onSelectClient={handleSelectClient}
        user={portalUser}
        canViewAsClientUser={realIsAdminOrManager}
        isViewingAsClientUser={activeViewAsClientUser}
        onSetViewAsClientUser={handleSetViewAsClientUser}
        setupStatus={setupStatus}
        onLogout={handleLogout}
        oauthFeedback={oauthFeedback}
      />
    );
  }

  // ── ADMIN / MANAGER SETUP PREVIEW ───────────────────────────────────
  // If an Admin or ClientManager requested to preview the client setup view:
  if (selectedClient && isAdminOrManager && isPreviewSetup && setupStatus) {
    return (
      <SetupHoldingGate
        clientName={selectedClient.clientName}
        clientId={selectedClient.clientId}
        clients={clients}
        onSelectClient={handleSelectClient}
        user={portalUser}
        canViewAsClientUser={realIsAdminOrManager}
        isViewingAsClientUser={activeViewAsClientUser}
        onSetViewAsClientUser={handleSetViewAsClientUser}
        setupStatus={setupStatus}
        onLogout={handleLogout}
        isPreview={true}
        onExitPreview={() => setIsPreviewSetup(false)}
        oauthFeedback={oauthFeedback}
      />
    );
  }

  const resolvedHeaderClientName =
    selectedClient?.clientName ||
    (typeof router.query.client === "string" ? router.query.client : "");

  return (
    <>
      <Head>
        <title>{resolvedHeaderClientName ? `Pulse - ${resolvedHeaderClientName}${activeView === "help" ? " - Help" : ""}` : (activeView === "help" ? "Pulse - Help" : "Pulse")}</title>
        <link rel="preload" as="image" href="/pulselogo-transparent.png" />
      </Head>

      <PulseNotesProvider
        clientName={resolvedHeaderClientName}
        clientId={selectedClient?.clientId || ""}
        user={portalUser}
        isReadOnly={isReadOnly}
        onNavigateToView={handleSelectView}
        deferInitialLoad={!isPrimaryViewReady && !router.query.noteId}
        initialNoteId={typeof router.query.noteId === "string" ? router.query.noteId : ""}
        onInitialNoteHandled={() => {
          if (typeof window !== "undefined" && router.query.noteId) {
            const p = new URLSearchParams(window.location.search);
            p.delete("noteId");
            const qs = p.toString();
            window.history.replaceState({}, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
          }
        }}
      >
      <PulseCompareProvider
        clientName={resolvedHeaderClientName}
        clientId={selectedClient?.clientId || ""}
        performanceData={performanceData}
        budgetData={budgetData}
        cashflowData={cashflowData}
        keyData={keyData}
        hasBudget={hasBudget}
        isSenior={isSeniorRestricted}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        onEnsureKeyData={() => selectedClient && !keyData && !loadingKeyData && fetchKeyData(selectedClient)}
        onEnsureBudget={() => selectedClient && hasBudget && !budgetData && !loadingBudget && fetchBudget(selectedClient)}
      >
      <PortalHelpProvider
        activeView={activeView}
        capabilities={portalHelpCapabilities}
        onSelectView={handleSelectView}
        onOpenHelpCentre={handleOpenPortalHelpCentre}
      >
      <PortalJobModalProvider
        openJobModal={openJobModal}
        buildViewInJobsHref={buildViewInJobsHref}
      >
      <PortalShell
        clientName={resolvedHeaderClientName}
        clients={clients}
        clientsLoaded={clientsLoaded}
        onSelectClient={handleSelectClient}
        activeView={activeView}
        onSelectView={handleSelectView}
        user={portalUser}
        canViewAsClientUser={realIsAdminOrManager}
        isViewingAsClientUser={activeViewAsClientUser}
        onSetViewAsClientUser={handleSetViewAsClientUser}
        onLogout={handleLogout}
        hasBudget={hasBudget}
        hasCash={hasCash}
        navReady={hasCashReady}
        hasTaxes={hasTaxes}
        hasLeadSourceAnalysis={hasLeadSourceAnalysis}
        hasCommissions={hasCommissions}
        hasNBToFindMenu={hasNBToFindMenu}
        isPassThroughMode={isPassThroughMode}
        setupStatus={setupStatus}
        onPreviewSetup={isAdminOrManager ? () => setIsPreviewSetup(true) : null}
        onRefreshSetupStatus={refreshSetupStatus}
        onAfterSetupRefined={() => {
          const activeClient = selectedClientRef.current || selectedClient;
          if (activeClient) {
            fetchPayload(activeClient, true);
            fetchPerformance(activeClient, true);
            fetchKeyData(activeClient, true);
            refreshLoadedSiblingDatasets(activeClient, new Set(["payload", "performance", "keyData"]));
          }
        }}
        oauthEvent={oauthEvent}
        clientId={selectedClient?.clientId}
      >
        <ErrorBoundary
          key={`${selectedClient?.clientId || "none"}:${activeView}`}
          fallbackTitle="Unable to display this view"
          isAdmin={effectiveIsSysAdmin}
          onReset={() => handleSelectView("month")}
        >
        <>
          {(() => {
            if (!selectedClient) return null;
            const refreshStateByView = {
              month: {
                hasData: Boolean(payload),
                isLoading: loadingPayload || loadingPerformance,
                error: payloadError || perfError,
                onRetry: handleRefreshPayload,
              },
              dashboard: {
                hasData: Boolean(performanceData),
                isLoading: loadingPerformance,
                error: perfError,
                onRetry: handleRefreshPerformance,
              },
              ytd: {
                hasData: Boolean(performanceData),
                isLoading: loadingPerformance,
                error: perfError,
                onRetry: handleRefreshPerformance,
              },
              perfBreakdown: {
                hasData: Boolean(performanceData),
                isLoading: loadingPerformance || loadingKeyData,
                error: perfError || keyDataError,
                onRetry: handleRefreshPerformance,
              },
              cash: {
                hasData: Boolean(cashflowData),
                isLoading: loadingCashflow,
                error: cashError,
                onRetry: handleRefreshCashflow,
              },
              cashBreakdown: {
                hasData: Boolean(cashflowData),
                isLoading: loadingCashflow || loadingKeyData,
                error: cashError || keyDataError,
                onRetry: handleRefreshCashflow,
              },
              jobs: {
                hasData: Boolean(keyData),
                isLoading: loadingKeyData,
                error: keyDataError,
                onRetry: handleRefreshKeyData,
              },
              invoices: {
                hasData: Boolean(invoicesData),
                isLoading: loadingInvoices,
                error: invoicesError,
                onRetry: handleRefreshInvoices,
              },
              passthrough: {
                hasData: Boolean(directCostsData),
                isLoading: loadingDirectCosts,
                error: directCostsError,
                onRetry: handleRefreshDirectCosts,
              },
              contractors: {
                hasData: Boolean(keyData),
                isLoading: loadingKeyData || loadingDirectCosts,
                error: keyDataError || directCostsError,
                onRetry: handleRefreshKeyData,
              },
              expenses: {
                hasData: Boolean(keyData),
                isLoading: loadingKeyData,
                error: keyDataError,
                onRetry: handleRefreshKeyData,
              },
              salaries: {
                hasData: Boolean(keyData),
                isLoading: loadingKeyData,
                error: keyDataError,
                onRetry: handleRefreshKeyData,
              },
              nbtofind: {
                hasData: Boolean(keyData),
                isLoading: loadingKeyData || loadingPerformance,
                error: keyDataError || perfError,
                onRetry: handleRefreshKeyData,
              },
              viewBudget: {
                hasData: Boolean(budgetData),
                isLoading: loadingBudget || loadingPerformance,
                error: budgetError || perfError,
                onRetry: handleRefreshBudget,
              },
              budgetVariance: {
                hasData: Boolean(budgetData),
                isLoading: loadingBudget || loadingPerformance,
                error: budgetError || perfError,
                onRetry: handleRefreshBudget,
              },
              scenarios: {
                hasData: Boolean(performanceData),
                isLoading: loadingPerformance || loadingKeyData,
                error: perfError || keyDataError,
                onRetry: () => {
                  const activeClient = selectedClientRef.current || selectedClient;
                  if (activeClient) {
                    fetchPerformance(activeClient, true);
                    fetchKeyData(activeClient, true);
                    if (hasCash) fetchCashflow(activeClient, true);
                    refreshLoadedSiblingDatasets(activeClient, new Set(hasCash ? ["performance", "keyData", "cashflow"] : ["performance", "keyData"]));
                  }
                },
              },
              leadSourceAnalysis: {
                hasData: Boolean(leadSourceData),
                isLoading: loadingLeadSource,
                error: leadSourceError,
                onRetry: () => {
                  const activeClient = selectedClientRef.current || selectedClient;
                  if (activeClient) {
                    fetchLeadSourceAnalysis(activeClient, true);
                    refreshLoadedSiblingDatasets(activeClient, new Set(["leadSource"]));
                  }
                },
              },
            };
            const failure = refreshStateByView[activeView];
            if (!failure || !failure.hasData || !failure.error || failure.isLoading) return null;
            const cleanErr = effectiveIsSysAdmin ? String(failure.error) : sanitizeSpreadsheetTerms(String(failure.error));
            return (
              <div
                role="alert"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "12px",
                  flexWrap: "wrap",
                  padding: "10px 14px",
                  marginBottom: "12px",
                  borderRadius: "8px",
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  color: "#991b1b",
                  fontSize: "0.875rem",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: "1 1 260px" }}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="8" x2="12" y2="12" />
                    <line x1="12" y1="16" x2="12.01" y2="16" />
                  </svg>
                  <span style={{ lineHeight: 1.4 }}>
                    <strong>Unable to refresh latest figures</strong> — showing previously loaded data ({cleanErr}).
                  </span>
                </div>
                <button
                  type="button"
                  onClick={failure.onRetry}
                  style={{
                    background: "#ffffff",
                    color: "#991b1b",
                    border: "1px solid #fca5a5",
                    borderRadius: "6px",
                    padding: "5px 12px",
                    fontSize: "0.8125rem",
                    fontWeight: 600,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Try again
                </button>
              </div>
            );
          })()}
          {activeView === "month" && (
            <MonthView
              key={selectedClient?.clientId || "month"}
              clientName={resolvedHeaderClientName || "Client"}
              clientId={selectedClient?.clientId}
              payload={payload}
              keyData={keyData}
              performanceData={performanceData}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              isLoading={loadingPayload}
              isLoadingPerformance={loadingPerformance}
              error={payloadError}
              perfError={perfError}
              onRefresh={handleRefreshPayload}
              isSenior={isSeniorRestricted}
            />
          )}

          {activeView !== "month" && !selectedClient ? (
            <MonthViewSkeleton />
          ) : (
            <>
              {activeView === "dashboard" && (
                <PerformanceFYView
                  key={selectedClient?.clientId || "dashboard"}
                  clientName={selectedClient?.clientName || "Client"}
                  data={performanceData}
                  keyData={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingPerformance}
                  error={perfError}
                  onRefresh={handleRefreshPerformance}
                  isSenior={isSeniorRestricted}
                  showExpansionBreakdowns={showExpansionBreakdowns}
                />
              )}

              {activeView === "ytd" && (
                <PerformanceYTDView
                  key={selectedClient?.clientId || "ytd"}
                  clientName={selectedClient?.clientName || "Client"}
                  data={performanceData}
                  keyData={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingPerformance}
                  error={perfError}
                  onRefresh={handleRefreshPerformance}
                  isSenior={isSeniorRestricted}
                  showExpansionBreakdowns={showExpansionBreakdowns}
                />
              )}

              {activeView === "perfBreakdown" && (
                <PerformanceBreakdownView
                  key={selectedClient?.clientId || "perfBreakdown"}
                  clientName={selectedClient?.clientName || "Client"}
                  data={performanceData}
                  keyData={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingPerformance || (loadingKeyData && !keyData)}
                  error={perfError || keyDataError}
                  onRefresh={handleRefreshPerformance}
                  isSenior={isSeniorRestricted}
                />
              )}

              {activeView === "cash" && hasCash && (
                <CashflowView
                  key={selectedClient?.clientId || "cash"}
                  user={portalUser}
                  clientId={selectedClient?.clientId || ""}
                  clientName={selectedClient?.clientName || "Client"}
                  data={cashflowData}
                  keyData={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingCashflow}
                  error={cashError}
                  onRefresh={handleRefreshCashflow}
                  isSenior={isSeniorRestricted}
                  showExpansionBreakdowns={showExpansionBreakdowns}
                  surface="portal"
                />
              )}

              {activeView === "cashBreakdown" && hasCash && (
                <CashflowBreakdownView
                  key={selectedClient?.clientId || "cashBreakdown"}
                  clientName={selectedClient?.clientName || "Client"}
                  data={cashflowData}
                  keyData={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingCashflow || (loadingKeyData && !keyData)}
                  error={cashError || keyDataError}
                  onRefresh={handleRefreshCashflow}
                  isSenior={isSeniorRestricted}
                />
              )}

              {activeView === "jobs" && (
                <PortalJobsView
                  key={selectedClient?.clientId || "jobs"}
                  user={portalUser}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  data={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingKeyData}
                  error={keyDataError}
                  onRefresh={handleRefreshKeyData}
                  onAfterCrmSync={handleAfterCrmSync}
                  onNavigateToInvoice={(invRef) => {
                    if (typeof window !== "undefined") {
                      try {
                        const baseUrl = buildPortalViewSwitchUrl(
                          window.location.pathname,
                          window.location.search,
                          "invoices",
                          { stripViewParams: true }
                        );
                        const u = new URL(baseUrl, window.location.origin);
                        u.searchParams.set("period", "all");
                        u.searchParams.set("prePulse", "1");
                        const cleanRef = String(invRef || "").replace(/^['#]+/, "").trim();
                        if (cleanRef) u.searchParams.set("q", cleanRef);
                        window.history.pushState({ view: "invoices" }, "", `${u.pathname}${u.search}`);
                      } catch { }
                    }
                    setActiveView("invoices");
                  }}
                  isPassThroughMode={isPassThroughMode}
                  onNavigateToDirectCost={(searchQuery) => {
                    const targetView = isPassThroughMode ? "passthrough" : "contractors";
                    if (typeof window !== "undefined") {
                      try {
                        const baseUrl = buildPortalViewSwitchUrl(
                          window.location.pathname,
                          window.location.search,
                          targetView,
                          { stripViewParams: true }
                        );
                        const u = new URL(baseUrl, window.location.origin);
                        if (targetView === "contractors") u.searchParams.set("mode", "jobs");
                        u.searchParams.set("period", "all");
                        u.searchParams.set("prePulse", "1");
                        const cleanQ = String(searchQuery || "").trim();
                        if (cleanQ) u.searchParams.set("q", cleanQ);
                        window.history.pushState({ view: targetView }, "", `${u.pathname}${u.search}`);
                      } catch { }
                    }
                    setActiveView(targetView);
                  }}
                  isReadOnly={isReadOnly}
                  isAdmin={effectiveIsSysAdmin}
                  canSelfManageAccounting={canSelfManageAccounting}
                  isSeniorRestricted={isSeniorRestricted}
                  commissionsEnabled={commissionsEnabled}
                  onCommissionsChanged={() => {
                    setCommissionsActivatedLocal(true);
                    handleRefreshKeyData();
                    if (selectedClient) fetchPayload(selectedClient, true);
                    emitPortalClientSync(selectedClient, ["all"]);
                  }}
                />
              )}

              {activeView === "invoices" && (
                <PortalInvoicesView
                  key={selectedClient?.clientId || "invoices"}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  data={invoicesData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingInvoices}
                  error={invoicesError}
                  onRefresh={handleRefreshInvoices}
                  onNavigateToJob={handleOpenAttachedJobModal}
                  viewInJobsLabel="Open job →"
                  isReadOnly={isReadOnly}
                  isAdmin={effectiveIsSysAdmin}
                  canSelfManageAccounting={canSelfManageAccounting}
                  user={portalUser}
                  isSeniorRestricted={isSeniorRestricted}
                  hasCash={hasCash}
                  commissionsEnabled={commissionsEnabled}
                  onCommissionsChanged={() => {
                    setCommissionsActivatedLocal(true);
                    handleRefreshKeyData();
                    if (selectedClient) fetchPayload(selectedClient, true);
                    emitPortalClientSync(selectedClient, ["all"]);
                  }}
                />
              )}

              {activeView === "passthrough" && isPassThroughMode && (
                <PortalDirectCostsView
                  key={selectedClient?.clientId || "passthrough"}
                  mode="passthrough"
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  data={directCostsData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingDirectCosts}
                  error={directCostsError}
                  onRefresh={handleRefreshDirectCosts}
                  onRefreshKeyData={handleRefreshKeyData}
                  onNavigateToJob={handleOpenAttachedJobModal}
                  viewInJobsLabel="Open job →"
                  isReadOnly={isReadOnly}
                  isAdmin={effectiveIsSysAdmin}
                  canSelfManageAccounting={canSelfManageAccounting}
                  hasCash={hasCash}
                  user={portalUser}
                />
              )}

              {activeView === "contractors" && (
                <PortalOutgoingsView
                  key={`${selectedClient?.clientId || "client"}_contractors`}
                  category="contractors"
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  data={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingKeyData}
                  error={keyDataError}
                  onRefresh={handleRefreshKeyData}
                  directCostsData={directCostsData}
                  loadingDirectCosts={loadingDirectCosts}
                  directCostsError={directCostsError}
                  onRefreshDirectCosts={handleRefreshDirectCosts}
                  onNavigateToJob={handleOpenAttachedJobModal}
                  isPassThroughMode={isPassThroughMode}
                  isReadOnly={isReadOnly}
                  hasCash={hasCash}
                  user={portalUser}
                  isAdmin={effectiveIsSysAdmin}
                  canSelfManageAccounting={canSelfManageAccounting}
                />
              )}

              {activeView === "expenses" && (
                <PortalOutgoingsView
                  key={`${selectedClient?.clientId || "client"}_expenses`}
                  category="expenses"
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  data={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingKeyData}
                  error={keyDataError}
                  onRefresh={handleRefreshKeyData}
                  isReadOnly={isReadOnly}
                  user={portalUser}
                  isAdmin={effectiveIsSysAdmin}
                  hasCash={hasCash}
                />
              )}

              {activeView === "salaries" && !isSeniorRestricted && (
                <PortalSalariesView
                  key={selectedClient?.clientId || "salaries"}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  data={keyData}
                  matrixData={salariesMatrixData}
                  matrixLoading={loadingSalariesMatrix}
                  onRefreshMatrix={() => selectedClient && fetchSalariesMatrix(selectedClient, true)}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingKeyData}
                  error={keyDataError}
                  onRefresh={handleRefreshKeyData}
                  isReadOnly={isReadOnly}
                  user={portalUser}
                  isAdmin={effectiveIsSysAdmin}
                  hasBudget={hasBudget}
                  isSeniorRestricted={isSeniorRestricted}
                  initialExpandDividends={salariesExpandDividendsNonce > 0}
                  initialExpandDividendsNonce={salariesExpandDividendsNonce}
                />
              )}

              {activeView === "commissions" && !isSeniorRestricted && (
                <PortalCommissionsView
                  key={selectedClient?.clientId || "commissions"}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  user={portalUser}
                  isReadOnly={isReadOnly}
                  isAdmin={effectiveIsSysAdmin}
                  isSeniorRestricted={isSeniorRestricted}
                  isSysAdmin={effectiveIsSysAdmin}
                  externalReloadTick={commissionsReloadTick}
                  onNavigateToJob={(jobTarget = {}) => openJobModal(jobTarget)}
                  onCommissionsChanged={() => {
                    setCommissionsActivatedLocal(true);
                    handleRefreshKeyData();
                    if (selectedClient) fetchPayload(selectedClient, true);
                    emitPortalClientSync(selectedClient, ["all"]);
                  }}
                />
              )}

              {activeView === "taxes" && hasTaxes && (
                <PortalTaxesView
                  key={selectedClient?.clientId || "taxes"}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  user={portalUser}
                  isReadOnly={isReadOnly}
                  isSeniorRestricted={isSeniorRestricted}
                  externalReloadTick={taxesReloadTick}
                />
              )}

              {activeView === "nbtofind" && hasNBToFindMenu && (
                <PortalNBToFindView
                  key={selectedClient?.clientId || "nbtofind"}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId}
                  data={keyData}
                  performanceData={performanceData}
                  detailData={nbDetailData}
                  detailLoading={loadingNbDetail}
                  onRefreshDetail={() => (selectedClient ? fetchNbDetail(selectedClient, true, true) : Promise.resolve())}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingKeyData}
                  error={keyDataError}
                  onRefresh={handleRefreshKeyData}
                  onMutated={() => {
                    const activeClient = selectedClientRef.current || selectedClient;
                    handleRefreshKeyData();
                    if (activeClient && dataStateRef.current?.performanceData) {
                      fetchPerformance(activeClient, true, true);
                    }
                    emitPortalClientSync(selectedClient, ["all"]);
                  }}
                  isReadOnly={isReadOnly}
                  user={portalUser}
                  isAdmin={effectiveIsSysAdmin}
                  isSeniorRestricted={isSeniorRestricted}
                  hasCash={hasCash}
                  commissionsEnabled={commissionsEnabled}
                  onCommissionsChanged={() => {
                    setCommissionsActivatedLocal(true);
                    handleRefreshKeyData();
                    if (selectedClient) fetchPayload(selectedClient, true);
                    emitPortalClientSync(selectedClient, ["all"]);
                  }}
                />
              )}

              {activeView === "viewBudget" && hasBudget && (
                <BudgetView
                  key={`${selectedClient?.clientId || "viewBudget"}_${isAdminOrManager ? "mgr" : "client"}`}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId || ""}
                  user={portalUser}
                  isReadOnly={isReadOnly}
                  syncUrl={true}
                  data={budgetData}
                  allFYData={performanceData}
                  keyData={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingBudget || loadingPerformance}
                  error={budgetError || perfError}
                  onRefresh={handleRefreshBudget}
                  onMutated={() => {
                    if (selectedClient) {
                      fetchBudget(selectedClient, true, true);
                      emitPortalClientSync(selectedClient, ["budget", "all"]);
                    }
                  }}
                  onVisibilityChanged={() => {
                    if (selectedClient) {
                      fetchPayload(selectedClient, true);
                      emitPortalClientSync(selectedClient, ["all"]);
                    }
                  }}
                  isSenior={isSeniorRestricted}
                  showExpansionBreakdowns={showExpansionBreakdowns}
                />
              )}

              {activeView === "budgetVariance" && hasBudget && (
                <BudgetVarianceView
                  key={selectedClient?.clientId || "budgetVariance"}
                  clientName={selectedClient?.clientName || "Client"}
                  data={budgetData}
                  allFYData={performanceData}
                  keyData={keyData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingBudget || loadingPerformance}
                  error={budgetError || perfError}
                  onRefresh={handleRefreshBudget}
                  isSenior={isSeniorRestricted}
                  showExpansionBreakdowns={showExpansionBreakdowns}
                />
              )}

              {activeView === "scenarios" && (
                <ScenariosView
                  key={selectedClient?.clientId || "scenarios"}
                  clientName={selectedClient?.clientName || "Client"}
                  clientId={selectedClient?.clientId || ""}
                  performanceData={performanceData}
                  keyData={keyData}
                  cashData={cashflowData}
                  loadingCash={loadingCashflow}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingPerformance || loadingKeyData}
                  error={perfError || keyDataError}
                  onRefresh={() => {
                    const activeClient = selectedClientRef.current || selectedClient;
                    if (activeClient) {
                      fetchPerformance(activeClient, true);
                      fetchKeyData(activeClient, true);
                      if (hasCash) fetchCashflow(activeClient, true);
                      refreshLoadedSiblingDatasets(activeClient, new Set(["performance", "keyData", "cashflow"]));
                    }
                  }}
                  isSenior={isSeniorRestricted}
                  isReadOnly={isReadOnly}
                  showCashMenu={hasCash}
                  canManagePrivacy={isAdminOrManager}
                  currentUserEmail={portalUser?.email || ""}
                  showExpansionBreakdowns={showExpansionBreakdowns}
                />
              )}

              {activeView === "leadSourceAnalysis" && hasLeadSourceAnalysis && (
                <LeadSourceAnalysisView
                  key={selectedClient?.clientId || "leadSourceAnalysis"}
                  clientName={selectedClient?.clientName || "Client"}
                  data={leadSourceData}
                  workspaceCtx={selectedClient ? {
                    clientId: selectedClient.clientId || "",
                    clientName: selectedClient.clientName || "",
                  } : null}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingLeadSource}
                  error={leadSourceError}
                  onRefresh={() => {
                    const activeClient = selectedClientRef.current || selectedClient;
                    if (activeClient) {
                      fetchLeadSourceAnalysis(activeClient, true);
                      refreshLoadedSiblingDatasets(activeClient, new Set(["leadSource"]));
                    }
                  }}
                  isAdmin={effectiveIsSysAdmin}
                />
              )}

              {activeView === "help" && (
                <PortalHelpCentreView
                  capabilities={portalHelpCapabilities}
                  initialArticleId={helpInitialTarget.articleId}
                  initialCategory={helpInitialTarget.categoryId}
                  initialNonce={helpInitialTarget.nonce}
                  onSelectView={handleSelectView}
                />
              )}

              {!["month", "dashboard", "ytd", "perfBreakdown", "cash", "cashBreakdown", "jobs", "invoices", "passthrough", "contractors", "expenses", "salaries", "commissions", "dividends", "nbtofind", "taxes", "scenarios", "leadSourceAnalysis", "viewBudget", "budgetVariance", "help"].includes(activeView) && (
                <div
                  style={{
                    background: "#ffffff",
                    borderRadius: "12px",
                    padding: "2.5rem 2rem",
                    boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                    border: "1px solid #e2e8f0",
                    textAlign: "center"
                  }}
                >
                  <div
                    style={{
                      width: "48px",
                      height: "48px",
                      borderRadius: "12px",
                      background: "rgba(0, 71, 171, 0.08)",
                      color: "#0047AB",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      margin: "0 auto 1rem auto",
                    }}
                  >
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <path d="M3 9h18" />
                    </svg>
                  </div>
                  <h3 style={{ margin: "0 0 6px 0", fontSize: "1.25rem", fontWeight: 700, color: "#1e293b" }}>
                    {getViewTitle(activeView, isAdminOrManager)}
                  </h3>
                  <p style={{ margin: 0, color: "#64748b", fontSize: "0.95rem" }}>
                    View unavailable for <strong>{selectedClient?.clientName}</strong>.
                  </p>
                </div>
              )}
            </>
          )}
        </>
        </ErrorBoundary>
        {jobModalTarget && selectedClient && (
          <PortalJobsModalHost
            key={`jobModal:${selectedClient.clientId}`}
            user={portalUser}
            isAdmin={effectiveIsSysAdmin}
            canSelfManageAccounting={canSelfManageAccounting}
            modalOnly={true}
            externalOpenJobTarget={jobModalTarget}
            onCloseExternalJobModal={() => setJobModalTarget(null)}
            onViewInJobs={navigateToJobsScreen}
            getViewInJobsHref={buildViewInJobsHref}
            clientName={selectedClient?.clientName || "Client"}
            clientId={selectedClient?.clientId}
            data={keyData}
            currencySymbol={currencySymbol}
            thousandsSeparator={thousandsSeparator}
            isLoading={loadingKeyData}
            error={keyDataError}
            onRefresh={() => {
              handleRefreshKeyData();
              setCommissionsReloadTick((t) => t + 1);
              if (dataStateRef.current?.invoicesData) handleRefreshInvoices();
              if (dataStateRef.current?.directCostsData) handleRefreshDirectCosts();
            }}
            onAfterCrmSync={handleAfterCrmSync}
            onNavigateToInvoice={(invRef) => {
              setJobModalTarget(null);
              if (typeof window !== "undefined") {
                try {
                  const baseUrl = buildPortalViewSwitchUrl(
                    window.location.pathname,
                    window.location.search,
                    "invoices",
                    { stripViewParams: true }
                  );
                  const u = new URL(baseUrl, window.location.origin);
                  u.searchParams.set("period", "all");
                  u.searchParams.set("prePulse", "1");
                  const cleanRef = String(invRef || "").replace(/^['#]+/, "").trim();
                  if (cleanRef) u.searchParams.set("q", cleanRef);
                  window.history.pushState({ view: "invoices" }, "", `${u.pathname}${u.search}`);
                } catch { }
              }
              setActiveView("invoices");
            }}
            isPassThroughMode={isPassThroughMode}
            onNavigateToDirectCost={(searchQuery) => {
              setJobModalTarget(null);
              const targetView = isPassThroughMode ? "passthrough" : "contractors";
              if (typeof window !== "undefined") {
                try {
                  const baseUrl = buildPortalViewSwitchUrl(
                    window.location.pathname,
                    window.location.search,
                    targetView,
                    { stripViewParams: true }
                  );
                  const u = new URL(baseUrl, window.location.origin);
                  if (targetView === "contractors") u.searchParams.set("mode", "jobs");
                  u.searchParams.set("period", "all");
                  u.searchParams.set("prePulse", "1");
                  const cleanQ = String(searchQuery || "").trim();
                  if (cleanQ) u.searchParams.set("q", cleanQ);
                  window.history.pushState({ view: targetView }, "", `${u.pathname}${u.search}`);
                } catch { }
              }
              setActiveView(targetView);
            }}
            isReadOnly={isReadOnly}
            isSeniorRestricted={isSeniorRestricted}
            commissionsEnabled={commissionsEnabled}
            onCommissionsChanged={() => {
              setCommissionsActivatedLocal(true);
              setCommissionsReloadTick((t) => t + 1);
              handleRefreshKeyData();
              if (selectedClient) fetchPayload(selectedClient, true);
              emitPortalClientSync(selectedClient, ["all"]);
            }}
          />
        )}
      </PortalShell>
      </PortalJobModalProvider>
      </PortalHelpProvider>
      </PulseCompareProvider>
      </PulseNotesProvider>
    </>
  );
}

function getViewTitle(key, canEditBudget = false) {
  const titles = {
    month: "Current month",
    dashboard: "Financial year performance",
    ytd: "YTD performance",
    perfBreakdown: "Performance breakdowns",
    cash: "Cashflow forecast",
    cashBreakdown: "Cash breakdowns",
    jobs: "Jobs",
    invoices: "Invoices",
    passthrough: "Pass-through costs",
    contractors: "Contractors",
    expenses: "Expenses",
    salaries: "Salaries",
    commissions: "Commissions",
    dividends: "Salaries",
    nbtofind: "New business to find",
    taxes: "Taxes",
    scenarios: "Scenario planning",
    leadSourceAnalysis: "Bookings & pipeline",
    viewBudget: canEditBudget ? "Budget" : "Budget overview",
    budgetVariance: "Budget variance analysis",
    help: "Help centre"
  };
  return titles[key] || "Client portal view";
}

export async function getServerSideProps(context) {
  const [
    { getSsrLiveSessionUser, getSsrInitialPortalData, canSsrUserAccessPma },
    { redisClient, ensureRedisConnected },
    { isUserAuthorizedForClient, maskResponseSheetIdsForUser },
  ] = await Promise.all([
    import("../../services/ssrSession"),
    import("../../services/redisClient"),
    import("../../services/userPermissions"),
  ]);
  const sessionUser = await getSsrLiveSessionUser(context.req, context.res);
  let initialSetupClient = null;
  let initialSetupStatus = null;
  let ssrPortalData = {
    initialClients: null,
    initialSelectedClient: null,
    initialPayload: null,
    initialPerformanceData: null,
  };

  if (sessionUser) {
    try {
      ssrPortalData = await getSsrInitialPortalData(context.req, sessionUser, context.query);

      const queryClient = typeof context.query?.client === "string" ? context.query.client.trim() : "";
      const authorizedQueryClient =
        queryClient && (sessionUser.isAdmin || isUserAuthorizedForClient(sessionUser, queryClient))
          ? queryClient
          : "";
      const isPreview = context.query?.preview === "setup" && canSsrUserAccessPma(sessionUser);
      const assigned = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      const singleAssigned =
        assigned.length === 1 && assigned[0] && assigned[0] !== "*"
          ? String(assigned[0]).trim()
          : "";
      const candidateClientName =
        authorizedQueryClient || ssrPortalData.initialSelectedClient?.clientName || singleAssigned;

      if (candidateClientName) {
        let parsedSetup = ssrPortalData.selectedSetupConfig || null;
        if (!parsedSetup && (isPreview || !ssrPortalData.initialSelectedClient)) {
          await ensureRedisConnected(400);
          if (redisClient?.isOpen) {
            const normKey = `pulse:setup:${candidateClientName.toLowerCase().replace(/[^a-z0-9_-]/g, "_")}`;
            const rawSetup = await Promise.race([
              redisClient.get(normKey),
              new Promise((resolve) => setTimeout(() => resolve(null), 400)),
            ]);
            parsedSetup = rawSetup ? JSON.parse(rawSetup) : null;
          }
        }
        const needsSsrHoldingCheck = Boolean(
          (parsedSetup?.setupMode === true && parsedSetup?.pulseLive !== true) ||
          (ssrPortalData.initialSelectedClient?.setupMode === true && ssrPortalData.initialSelectedClient?.pulseLive !== true) ||
          isPreview
        );
        if (needsSsrHoldingCheck) {
          const { getClientSetupStatusForPortal } = await import("../../services/setupService");
          const rawSetupStatus = await getClientSetupStatusForPortal({
            clientName: parsedSetup?.clientName || candidateClientName,
            sessionUser,
          });
          const staffCanAccessPma = canSsrUserAccessPma(sessionUser);
          if (
            !staffCanAccessPma &&
            !isPreview &&
            rawSetupStatus?.setupMode === true &&
            rawSetupStatus?.pulseLive !== true &&
            rawSetupStatus?.selfServeEdition === true &&
            rawSetupStatus?.canManageOnboarding === true
          ) {
            return {
              redirect: {
                destination: `/pulse/onboarding?client=${encodeURIComponent(parsedSetup?.clientName || candidateClientName)}`,
                permanent: false,
              },
            };
          }
          if (!staffCanAccessPma && rawSetupStatus?.pulseLive === true) {
            initialSetupStatus = { ...rawSetupStatus, setupMode: false };
            initialSetupClient = null;
          } else {
            initialSetupStatus = rawSetupStatus;
            initialSetupClient = {
              ...(ssrPortalData.initialSelectedClient || {}),
              clientName: parsedSetup?.clientName || candidateClientName,
              setupMode: Boolean(initialSetupStatus?.setupMode),
              pulseLive: Boolean(initialSetupStatus?.pulseLive),
              setupStatus: initialSetupStatus
            };
          }
        }
      }
    } catch (_) { }
  }

  const rawResetToken = Array.isArray(context.query?.reset_token)
    ? context.query.reset_token[0]
    : context.query?.reset_token;
  const initialResetToken = typeof rawResetToken === "string" ? rawResetToken.trim() : "";
  let initialResetMeta = null;
  if (initialResetToken) {
    try {
      const [{ inspectPasswordResetToken }, { getTrustedClientIp }] = await Promise.all([
        import("../../services/passwordAuthService"),
        import("../../services/authService"),
      ]);
      const inspectRes = await inspectPasswordResetToken({
        token: initialResetToken,
        clientIp: getTrustedClientIp(context.req),
      });
      initialResetMeta = {
        valid: Boolean(inspectRes?.success),
        maskedEmail: inspectRes?.maskedEmail || "",
        totpEnabled: Boolean(inspectRes?.totpEnabled),
        purpose: inspectRes?.purpose || "setup_or_reset",
        error: inspectRes?.success
          ? ""
          : (inspectRes?.message || "This password setup link is invalid or has expired."),
      };
    } catch {
      initialResetMeta = {
        valid: false,
        maskedEmail: "",
        totpEnabled: false,
        purpose: "setup_or_reset",
        error: "Could not verify your setup link right now. Please try again.",
      };
    }
  }

  return {
    props: {
      initialUser: sessionUser || null,
      initialSetupClient: sessionUser ? maskResponseSheetIdsForUser(initialSetupClient, sessionUser) : initialSetupClient,
      initialSetupStatus: sessionUser ? maskResponseSheetIdsForUser(initialSetupStatus, sessionUser) : initialSetupStatus,
      initialClients: ssrPortalData.initialClients,
      initialSelectedClient: ssrPortalData.initialSelectedClient,
      initialPayload: sessionUser ? maskResponseSheetIdsForUser(ssrPortalData.initialPayload, sessionUser) : ssrPortalData.initialPayload,
      initialPerformanceData: sessionUser
        ? maskResponseSheetIdsForUser(ssrPortalData.initialPerformanceData, sessionUser)
        : ssrPortalData.initialPerformanceData,
      initialResetToken,
      initialResetMeta,
    },
  };
}
