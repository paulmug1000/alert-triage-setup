import React, { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from "react";
import Head from "next/head";
import dynamic from "next/dynamic";
import { useRouter } from "next/router";
import { useAuth } from "../../hooks/useAuth";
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
  broadcastClientDataChanged,
  subscribeClientDataChanged,
  doesSyncEventMatchClient,
} from "../../utils/clientDataSync";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

const PORTAL_FETCH_TIMEOUT_MS = process.env.NODE_ENV === "development" ? 60000 : 15000;
const PORTAL_KEYDATA_TIMEOUT_MS = process.env.NODE_ENV === "development" ? 60000 : 20000;
const PORTAL_VIEW_STALE_AFTER_MS = 45000;
const SWR_FOLLOWUP_DELAY_MS = 1500;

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
  loading: () => <PortalTableSkeleton title="Outgoings" columns={6} />,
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

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export default function PortalPage({
  initialUser = null,
  initialSetupClient = null,
  initialSetupStatus = null,
  initialClients = null,
  initialSelectedClient = null,
  initialPayload = null,
  initialPerformanceData = null
}) {
  const router = useRouter();
  const auth = useAuth(initialUser);
  const { isAuthenticated, authChecking, user, logout } = auth;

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
      const isGoogleSheetPickerReturn = String(tool).toLowerCase() === "googlesheet" && (status === "oauth_authorized" || modalParam === "picker");
      if (isGoogleSheetPickerReturn) {
        // Handled directly inside SetupHoldingGate / PortalShell by reopening GoogleSheetLinkModal and launching the Google Picker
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

  // Month View live payload state (hydrated from SSR when available)
  const [payload, setPayload] = useState(() => initialPayload || null);
  const [loadingPayload, setLoadingPayload] = useState(false);
  const [payloadError, setPayloadError] = useState(null);

  // Performance Views data state (FY, YTD, Breakdowns - hydrated from SSR when available)
  const [performanceData, setPerformanceData] = useState(() =>
    initialPerformanceData && ssrActiveClient?.clientId
      ? { ...initialPerformanceData, clientId: ssrActiveClient.clientId }
      : initialPerformanceData || null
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
  const datasetFetchedAtRef = useRef({
    payload: 0,
    performance: 0,
    cashflow: 0,
    keyData: 0,
    invoices: 0,
    directCosts: 0,
    budget: 0,
    leadSource: 0,
  });
  const pendingCrossTabSyncRef = useRef(false);
  const swrFollowUpTimersRef = useRef({});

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
    };
  }, []);

  useEffect(() => {
    return () => {
      clearSwrFollowUpTimers();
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
        setPayload(data.payload);
        if (data.performanceData) {
          setPerfError(null);
          setPerformanceData({ ...data.performanceData, clientId: client.clientId });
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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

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
    directCostsData,
    budgetData,
    loadingBudget,
    leadSourceData,
  };

  const lastFetchedPayloadClientIdRef = useRef(
    initialPayload && ssrActiveClient?.clientId ? ssrActiveClient.clientId : null
  );
  const ssrSilentRevalidatedRef = useRef(false);
  useEffect(() => {
    const activeCid = selectedClient?.clientId || null;
    if (!activeCid) {
      lastFetchedPayloadClientIdRef.current = null;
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
      keyDataLoadingVisibleRef.current = false;
      invoicesLoadingVisibleRef.current = false;
      directCostsLoadingVisibleRef.current = false;
      pendingCrossTabSyncRef.current = false;
      clearSwrFollowUpTimers();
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
      setCommissionsActivatedLocal(false);
      fetchPayload(selectedClient, false);
    } else if (!ssrSilentRevalidatedRef.current && initialPayload) {
      ssrSilentRevalidatedRef.current = true;
      const cachedAtMs = initialPayload._cachedAt ? new Date(initialPayload._cachedAt).getTime() : 0;
      if (cachedAtMs) datasetFetchedAtRef.current.payload = cachedAtMs;
      if (performanceData && cachedAtMs) datasetFetchedAtRef.current.performance = cachedAtMs;
      if (!cachedAtMs || Date.now() - cachedAtMs > 60000 || !performanceData) {
        fetchPayload(selectedClient, false, true);
      }
    }
  }, [selectedClient, fetchPayload, portalUser, setupStatus?.setupMode, setupStatus?.pulseLive, initialPayload, performanceData, clearSwrFollowUpTimers, resetDatasetFetchedAt]);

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
        setPerformanceData({ ...data.data, clientId: client.clientId });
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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

  // Fetch performance data when switching to a performance view or budget view (for actuals), or home view (if payload didn't bundle it).
  // Wait for any in-flight payload request first because /api/portal/payload bundles performanceData in 1 round-trip.
  useEffect(() => {
    if (["dashboard", "ytd", "perfBreakdown", "scenarios", "viewBudget", "budgetVariance", "nbtofind"].includes(activeView) && selectedClient?.clientId) {
      if (!loadingPayload && !inFlightPayloadRef.current && !performanceData && !loadingPerformance && !perfError) {
        fetchPerformance(selectedClient, false);
      }
    } else if (activeView === "month" && selectedClient?.clientId) {
      if (payload && !loadingPayload && !inFlightPayloadRef.current && !performanceData && !loadingPerformance && !perfError) {
        const timer = setTimeout(() => {
          if (!inFlightPayloadRef.current && !dataStateRef.current.performanceData && !dataStateRef.current.loadingPerformance) {
            fetchPerformance(selectedClient, false);
          }
        }, 250);
        return () => clearTimeout(timer);
      }
    }
  }, [activeView, selectedClient, payload, loadingPayload, performanceData, loadingPerformance, perfError, fetchPerformance]);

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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

  // Fetch cashflow data when switching to a cash or scenarios view
  useEffect(() => {
    if (["cash", "cashBreakdown", "scenarios"].includes(activeView) && selectedClient?.clientId) {
      if (!cashflowData && !loadingCashflow && !cashError) {
        fetchCashflow(selectedClient, false);
      }
    }
  }, [activeView, selectedClient, cashflowData, loadingCashflow, cashError, fetchCashflow]);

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
        setKeyData(data.data);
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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

  // Fetch key data when switching to a dedicated key data view, or defer silently until primary view tables have painted
  useEffect(() => {
    if (!selectedClient?.clientId) return;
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
      const url = `/api/portal/invoices?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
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
        setInvoicesData(data.data);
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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

  useEffect(() => {
    if (activeView === "invoices" && selectedClient?.clientId) {
      if ((!invoicesData || invoicesData._schemaV !== 6) && !loadingInvoices && !invoicesError) {
        fetchInvoices(selectedClient, false);
      }
    }
  }, [activeView, selectedClient, invoicesData, loadingInvoices, invoicesError, fetchInvoices]);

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
      const url = `/api/portal/direct-costs?clientId=${encodeURIComponent(client.clientId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true${options.allowCoalesce ? "&autoRefresh=true" : ""}&_t=${Date.now()}` : ""}`;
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
        setDirectCostsData(data.data);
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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

  useEffect(() => {
    const needDirectCosts = activeView === "passthrough" || activeView === "contractors";
    if (needDirectCosts && selectedClient?.clientId) {
      if ((!directCostsData || directCostsData._schemaV !== 2) && !loadingDirectCosts && !directCostsError) {
        fetchDirectCosts(selectedClient, false);
      }
    }
  }, [activeView, selectedClient, directCostsData, loadingDirectCosts, directCostsError, fetchDirectCosts]);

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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

  // Fetch budget when switching to viewBudget or budgetVariance
  useEffect(() => {
    if (["viewBudget", "budgetVariance"].includes(activeView) && selectedClient?.clientId) {
      if (!budgetData && !loadingBudget && !budgetError) {
        fetchBudget(selectedClient, false);
      }
    }
  }, [activeView, selectedClient, budgetData, loadingBudget, budgetError, fetchBudget]);

  // For Scenarios and Commissions, ensure key data is loaded so job details & modals open instantaneously
  useEffect(() => {
    if ((activeView === "scenarios" || activeView === "commissions") && selectedClient?.clientId) {
      if (activeView === "scenarios" && !loadingPayload && !inFlightPayloadRef.current && !performanceData && !loadingPerformance && !perfError) {
        fetchPerformance(selectedClient, false);
      }
      if (!keyData && !loadingKeyData && !keyDataError) fetchKeyData(selectedClient, false);
    }
  }, [activeView, selectedClient, loadingPayload, performanceData, loadingPerformance, perfError, keyData, loadingKeyData, keyDataError, fetchPerformance, fetchKeyData]);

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
  }, [markDatasetFresh, scheduleSwrFollowUp]);

  useEffect(() => {
    const canShowLeadSource = payload ? Boolean(payload.clientInfo?.hasLeadSourceAnalysis ?? payload.hasLeadSourceAnalysis) : false;
    if (activeView === "leadSourceAnalysis" && canShowLeadSource && selectedClient?.clientId) {
      if (!leadSourceData && !loadingLeadSource && !leadSourceError) {
        fetchLeadSourceAnalysis(selectedClient, false);
      }
    }
  }, [activeView, payload, selectedClient, leadSourceData, loadingLeadSource, leadSourceError, fetchLeadSourceAnalysis]);

  // Background preloading queue: ONLY after the Pulse Home Page (payload + performanceData) has 100% finished
  // loading, preload secondary sections promptly so switching views is instant without contesting Home paint.
  const hasHomeFullyLoaded = Boolean(payload && performanceData && !loadingPayload && !loadingPerformance);
  const currentClientId = selectedClient?.clientId || null;
  useEffect(() => {
    if (!hasHomeFullyLoaded || !currentClientId) return;

    const t2 = setTimeout(() => {
      const s = dataStateRef.current;
      if (s.selectedClient?.clientId !== currentClientId) return;
      if (!s.keyData && !s.loadingKeyData) {
        fetchKeyData(s.selectedClient, false, true);
      }
    }, 100);

    const t3 = setTimeout(() => {
      const s = dataStateRef.current;
      if (s.selectedClient?.clientId !== currentClientId) return;
      const clientHasCash = Boolean(s.payload?.clientInfo?.hasCash ?? s.payload?.hasCash);
      if (clientHasCash && !s.cashflowData && !s.loadingCashflow) {
        fetchCashflow(s.selectedClient, false, true);
      }
    }, 200);

    const t4 = setTimeout(() => {
      const s = dataStateRef.current;
      if (s.selectedClient?.clientId !== currentClientId) return;
      const clientHasBudget = Boolean(s.payload?.clientInfo?.hasBudget ?? s.payload?.hasBudget);
      if (clientHasBudget && !s.budgetData && !s.loadingBudget) {
        fetchBudget(s.selectedClient, false, true);
      }
    }, 300);

    return () => {
      clearTimeout(t2);
      clearTimeout(t3);
      clearTimeout(t4);
    };
  }, [hasHomeFullyLoaded, currentClientId, fetchKeyData, fetchCashflow, fetchBudget]);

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
    emitPortalClientSync,
  ]);

  const handleRefreshBudget = () => {
    const activeClient = selectedClientRef.current || selectedClient;
    if (activeClient) {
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
      fetchCashflow(client, shouldBypass, true);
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
      fetchBudget(client, shouldBypass, true);
    }
    if (currentView === "leadSourceAnalysis") {
      fetchLeadSourceAnalysis(client, shouldBypass, true);
    }
    if (currentView === "commissions" && shouldBypass) {
      setCommissionsReloadTick((t) => t + 1);
    }
    if (currentView === "taxes" && shouldBypass) {
      setTaxesReloadTick((t) => t + 1);
    }
  }, [fetchPayload, fetchPerformance, fetchCashflow, fetchKeyData, fetchInvoices, fetchDirectCosts, fetchBudget, fetchLeadSourceAnalysis]);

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
  }, [resetDatasetFetchedAt, triggerSilentRefreshForCurrentView]);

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
      const scopedClientsKey = getScopedStorageKey("pulse_portal_clients_cache", user?.email);
      const raw =
        localStorage.getItem(scopedClientsKey) ||
        localStorage.getItem("pulse_portal_clients_cache") ||
        localStorage.getItem("pulse_cached_all_clients");
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length === 0) return;
      const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
      const filtered = parsed.filter((c) => {
        if (!c?.clientName || !c?.clientId) return false;
        if (user?.isAdmin) return true;
        return (
          Array.isArray(user?.assignedClients) &&
          user.assignedClients.some(
            (a) => String(a || "").trim().toLowerCase() === String(c.clientName || "").trim().toLowerCase()
          )
        );
      });
      if (filtered.length > 0) {
        setClients(filtered);
      }
    } catch { }
  }, [isAuthenticated, user, clients.length]);

  // Fast client restore on mount from localStorage to eliminate waterfall delay
  useEffect(() => {
    if (typeof window === "undefined" || !isAuthenticated) return;
    try {
      const urlParams = new URLSearchParams(window.location.search);
      if (router.query.choose === "true" || urlParams.get("choose") === "true") return;
      const queryClient =
        (typeof router.query.client === "string" && router.query.client) ||
        urlParams.get("client") ||
        "";
      const scopedObjKey = getScopedStorageKey("pulse_portal_active_client_obj", user?.email);
      const savedObj = localStorage.getItem(scopedObjKey) || localStorage.getItem("pulse_portal_active_client_obj");
      if (savedObj) {
        const parsed = JSON.parse(savedObj);
        if (parsed?.clientId) {
          // Verify the logged-in user is permitted to access this cached client
          const isAuthorizedForCached = Boolean(
            user?.isAdmin ||
            (Array.isArray(user?.assignedClients) &&
              user.assignedClients.some(
                (a) => String(a || "").trim().toLowerCase() === String(parsed.clientName || "").trim().toLowerCase()
              ))
          );
          if (!isAuthorizedForCached) return;

          // Restore immediately if no explicit ?client= is in URL, OR if cached client matches ?client=
          const matchesQuery =
            !queryClient ||
            String(parsed.clientName || "").trim().toLowerCase() === String(queryClient).trim().toLowerCase();
          if (matchesQuery) {
            activeClientIdRef.current = parsed.clientId;
            if (parsed.setupStatus) {
              setSetupStatus((prev) => prev || parsed.setupStatus);
            }
            setSelectedClient((curr) => {
              if (!curr) {
                return parsed;
              }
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
              if (curr.clientId !== parsed.clientId) {
                return parsed;
              }
              return curr;
            });
          }
        }
      }
    } catch (e) { }
  }, [isAuthenticated, user, router.query.choose, router.query.client]);

  const logWorkspaceAccess = useCallback((client) => {
    if (!client || !client.clientName) return;
    if (lastLoggedClientRef.current === client.clientName) return;
    lastLoggedClientRef.current = client.clientName;

    fetch("/api/portal/log-access", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientName: client.clientName,
        clientId: client.clientId,
        action: "PORTAL_ENTERED"
      })
    }).catch(() => { });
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

    // Synchronously clear previous client's data to eliminate any stale charts/sparklines flashing
    clearSwrFollowUpTimers();
    resetDatasetFetchedAt();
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
  }, [selectedClient, logWorkspaceAccess, user?.email, clearSwrFollowUpTimers, resetDatasetFetchedAt]);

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
    if (!selectedClient?.clientName) return null;
    try {
      const res = await fetch(
        `/api/setup/status?clientId=${encodeURIComponent(selectedClient.clientId || "")}&clientName=${encodeURIComponent(selectedClient.clientName)}`
      );
      const d = await res.json();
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
      // Defer slightly on live clients so initial dashboard payload/paint is never contested
      const timerId = setTimeout(fetchSetupStatus, 350);
      return () => {
        isMounted = false;
        clearTimeout(timerId);
      };
    }

    fetchSetupStatus();
    return () => { isMounted = false; };
  }, [selectedClient?.clientName, selectedClient?.clientId, selectedClient?.setupMode, selectedClient?.pulseLive, selectedClient?.setupStatus, isPreviewSetup]);

  const hasBudget = payload ? Boolean(payload.clientInfo?.hasBudget ?? payload.hasBudget) : true;
  const hasCash = payload ? Boolean(payload.clientInfo?.hasCash ?? payload.hasCash) : true;
  const hasLeadSourceAnalysis = payload
    ? Boolean(payload.clientInfo?.hasLeadSourceAnalysis ?? payload.hasLeadSourceAnalysis)
    : false;
  const hasTaxes = payload
    ? Boolean(payload.clientInfo?.hasTaxes ?? payload.hasTaxes)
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
  const isPassThroughMode = Boolean(
    rawMode === "Income" || String(rawDirectCostsMode).toLowerCase().includes("pass")
  );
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
    if (payload && !hasBudget && (activeView === "viewBudget" || activeView === "budgetVariance")) {
      fallbackViewToMonth();
    }
  }, [payload, hasBudget, activeView, fallbackViewToMonth]);

  // Guard cash views when client does not have cash enabled (KeyInfo!B144 !== 'Yes')
  useEffect(() => {
    if (payload && !hasCash && (activeView === "cash" || activeView === "cashBreakdown")) {
      fallbackViewToMonth();
    }
  }, [payload, hasCash, activeView, fallbackViewToMonth]);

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

  // Not authenticated: Show the pixel-accurate Pulse login screen immediately.
  // Never render PortalShell or MonthViewSkeleton unless the user is authenticated.
  if (!isAuthenticated || !user) {
    return (
      <>
        <Head>
          <title>Sign in to Pulse</title>
          <link rel="preload" as="image" href="/pulselogo-transparent.png" />
        </Head>
        <AuthGateView
          authStep={auth.authStep}
          emailInput={auth.emailInput}
          setEmailInput={auth.setEmailInput}
          codeInput={auth.codeInput}
          setCodeInput={auth.setCodeInput}
          authError={auth.authError}
          setAuthError={auth.setAuthError}
          authLoading={auth.authLoading}
          statusMessage={auth.statusMessage}
          cooldown={auth.cooldown}
          sendVerificationCode={auth.sendVerificationCode}
          verifyCode={auth.verifyCode}
          resetToEmailStep={auth.resetToEmailStep}
        />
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
        hasTaxes={hasTaxes}
        hasLeadSourceAnalysis={hasLeadSourceAnalysis}
        hasCommissions={hasCommissions}
        hasNBToFindMenu={hasNBToFindMenu}
        isPassThroughMode={isPassThroughMode}
        setupStatus={setupStatus}
        onPreviewSetup={isAdminOrManager ? () => setIsPreviewSetup(true) : null}
        onRefreshSetupStatus={refreshSetupStatus}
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
                    fetchCashflow(activeClient, true);
                    refreshLoadedSiblingDatasets(activeClient, new Set(["performance", "keyData", "cashflow"]));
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
                  onNavigateToJob={(jobQuery) => {
                    if (typeof window !== "undefined") {
                      try {
                        const baseUrl = buildPortalViewSwitchUrl(
                          window.location.pathname,
                          window.location.search,
                          "jobs",
                          { stripViewParams: true }
                        );
                        const u = new URL(baseUrl, window.location.origin);
                        u.searchParams.set("completed", "1");
                        if (jobQuery) u.searchParams.set("q", String(jobQuery));
                        window.history.pushState({ view: "jobs" }, "", `${u.pathname}${u.search}`);
                      } catch { }
                    }
                    setActiveView("jobs");
                  }}
                  isReadOnly={isReadOnly}
                  isAdmin={effectiveIsSysAdmin}
                  user={portalUser}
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
                  onNavigateToJob={(jobQuery) => {
                    if (typeof window !== "undefined") {
                      try {
                        const baseUrl = buildPortalViewSwitchUrl(
                          window.location.pathname,
                          window.location.search,
                          "jobs",
                          { stripViewParams: true }
                        );
                        const u = new URL(baseUrl, window.location.origin);
                        u.searchParams.set("completed", "1");
                        if (jobQuery) u.searchParams.set("q", String(jobQuery));
                        window.history.pushState({ view: "jobs" }, "", `${u.pathname}${u.search}`);
                      } catch { }
                    }
                    setActiveView("jobs");
                  }}
                  isReadOnly={isReadOnly}
                  isAdmin={effectiveIsSysAdmin}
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
                  onNavigateToJob={(jobQuery) => {
                    if (typeof window !== "undefined") {
                      try {
                        const baseUrl = buildPortalViewSwitchUrl(
                          window.location.pathname,
                          window.location.search,
                          "jobs",
                          { stripViewParams: true }
                        );
                        const u = new URL(baseUrl, window.location.origin);
                        u.searchParams.set("completed", "1");
                        if (jobQuery) u.searchParams.set("q", String(jobQuery));
                        window.history.pushState({ view: "jobs" }, "", `${u.pathname}${u.search}`);
                      } catch { }
                    }
                    setActiveView("jobs");
                  }}
                  isPassThroughMode={isPassThroughMode}
                  isReadOnly={isReadOnly}
                  user={portalUser}
                  isAdmin={effectiveIsSysAdmin}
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
                />
              )}

              {activeView === "salaries" && !isSeniorRestricted && (
                <PortalSalariesView
                  key={selectedClient?.clientId || "salaries"}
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
                  key={selectedClient?.clientId || "viewBudget"}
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
                      fetchCashflow(activeClient, true);
                      refreshLoadedSiblingDatasets(activeClient, new Set(["performance", "keyData", "cashflow"]));
                    }
                  }}
                  isSenior={isSeniorRestricted}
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
                    {getViewTitle(activeView)}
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

function getViewTitle(key) {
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
    viewBudget: "Budget overview",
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
          });
          const staffCanAccessPma = canSsrUserAccessPma(sessionUser);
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
    },
  };
}
