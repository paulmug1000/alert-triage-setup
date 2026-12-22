import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import EditClientSelector from "./EditClientSelector";
import { PmaVatSkeleton } from "./Skeleton";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { formatMoney as universalFormatMoney } from "../services/deepDiveHelper";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import ActualTaxBillModal from "./ActualTaxBillModal";
import InitialTaxPaymentsModal from "./setup/InitialTaxPaymentsModal";
import PmaPortalVisibilityPill from "./PmaPortalVisibilityPill";
import PerformanceKpiCard from "./portal/PerformanceKpiCard";
import DeepDivePopover from "./portal/DeepDivePopover";
import {
  buildCorpTaxDeepDiveData,
  formatRateBasisLabel,
  resolveFyCorpTaxSetting,
} from "../utils/corpTaxCalcHelper";
import {
  buildTaxesKpiCards,
  formatPulseTaxRowLabel,
  formatPulseVatSectionTitle,
  formatUkFullDate,
} from "../utils/taxesKpiHelper";
import { isInternalFySlotLabel } from "../utils/fyLabelHelper";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../utils/helpers";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findFyIndexByParam,
} from "../utils/portalUrlState";
import { usePortalPopstateTick } from "../hooks/usePortalPopstateTick";
import { toast, dismissToast } from "../utils/toastManager";
import { useIsMobileViewport, findAutoScrollMonthIndex } from "../hooks/useMobilePortrait";
import { PortalHeaderMobileOverflow } from "./portal/PortalMobileDrawer";

function formatConciseMobileTaxLabel(label) {
  const raw = String(label || "");
  const lower = raw.trim().toLowerCase();
  if (lower === "input vat on confirmed direct costs") return "Input VAT (direct costs)";
  if (lower === "input vat on confirmed pass-through costs") return "Input VAT (pass-through)";
  if (lower === "output vat on confirmed invoices") return "Output VAT (invoices)";
  if (lower === "input vat on other expenses") return "Input VAT (expenses)";
  if (lower === "input vat on contractors") return "Input VAT (contractors)";
  if (lower === "input vat on direct costs") return "Input VAT (direct costs)";
  if (lower === "input vat on pass-through costs") return "Input VAT (pass-through)";
  if (lower === "output vat on invoices") return "Output VAT (invoices)";
  if (lower === "dividends as salary (non-deductible)") return "Dividends as salary";
  if (lower === "corporation tax (modelled)") return "Corp tax (modelled)";
  if (lower === "corporation tax (actual)") return "Corp tax (actual)";
  if (lower === "corporation tax transfer amount") return "Corp tax transfer";
  if (lower === "non-operating income") return "Non-op. income";
  if (lower === "non-operating expenses") return "Non-op. expenses";
  return raw;
}

function absMonthToYm_(abs) {
  if (typeof abs !== "number" || !Number.isFinite(abs)) return "";
  const y = Math.floor(abs / 12);
  const m = ((abs % 12) + 12) % 12 + 1;
  return `${y}-${String(m).padStart(2, "0")}`;
}

function formatBillScheduleSummary_(bill, horizonMonths = []) {
  const existing = bill?.existingBill;
  if (!existing) return bill?.defaultDueLabel || "—";
  if (existing.cashflowMode === "transfers_pot_only") {
    return `${bill.defaultDueLabel || "—"} (tax pot variance only)`;
  }
  const labelByYm = new Map((horizonMonths || []).map((m) => [m.ym, m.label]));
  const items = existing.cashflowMode === "transfers_rebalance"
    ? (existing.rebalanceSchedule || [])
    : (existing.paymentSchedule || []);
  if (!items.length) return bill?.defaultDueLabel || "—";
  if (items.length === 1) {
    const ym = items[0].payment_ym;
    const baseLbl = labelByYm.get(ym) || ym;
    return ym !== bill.defaultDueYm ? `${baseLbl} (moved)` : baseLbl;
  }
  const labels = items.map((s) => labelByYm.get(s.payment_ym) || s.payment_ym);
  return `${items.length} instalments (${labels.join(", ")})`;
}

const NOOP_CACHE_GET = () => null;
const NOOP_CACHE_FN = () => { };

function isCompleteTaxesPayload_(data) {
  return Boolean(
    data &&
    data.success &&
    Array.isArray(data.sections) &&
    Array.isArray(data.otherSections) &&
    data.corpTax &&
    Array.isArray(data.corpTax.sections) &&
    data.corpTax.unifiedByFy &&
    Array.isArray(data.fyConfigs) &&
    Boolean(data.kpiSummary) &&
    Boolean(data.kpiSummary.nextMonthForecastTransfer) &&
    Boolean(data.kpiSummary.upcomingHmrcPayments12m) &&
    !(data.kpiSummary?.nextCorpTaxPayment?.periodLabel && /^(?:FY\s*[0-5]|Year\s*0)\b/i.test(String(data.kpiSummary.nextCorpTaxPayment.periodLabel))) &&
    !(data.paymentSchedule || []).some((r) => /^(?:FY\s*[0-5]|Year\s*0)\b/i.test(String(r?.periodLabel || ""))) &&
    !(data.taxBills?.corpTaxBills || []).some((b) => /^(?:FY\s*[0-5]|Year\s*0)\b/i.test(String(b?.periodLabel || ""))) &&
    !(data.fyConfigs || []).some((f) => isInternalFySlotLabel(f?.label)) &&
    (!data.isTransfersMode || !data.taxPotSummary?.adequacy || data.taxPotSummary.adequacy.adequacySchemaVersion === 3) &&
    Array.isArray(data.paymentSchedule) &&
    data.paymentScheduleHorizonMonths === 18
  );
}

export function resolvePortalTaxesCacheType({ canManageTaxes = false, isSeniorRestricted = false } = {}) {
  if (canManageTaxes) return "portal_taxes_mgr";
  if (isSeniorRestricted) return "portal_taxes_sr";
  return "portal_taxes_std";
}

export default function VATView({
  allOutgoingsClients = [],
  styles: _styles = {},
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  surface = "pma",
  portalClientId = "",
  portalClientName = "",
  portalCurrencySymbol = "",
  portalThousandsSeparator = "",
  portalUser = null,
  portalIsReadOnly = false,
  portalIsSeniorRestricted = false,
  showKpis: showKpisProp,
  syncUrl = false,
  externalReloadTick = 0,
}) {
  const auth = useAuth();
  const user = portalUser || auth?.user || null;
  const isPortal = surface === "portal";
  const showKpis = showKpisProp !== undefined ? Boolean(showKpisProp) : isPortal;
  const isReadOnly = Boolean(portalIsReadOnly || user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const isSeniorRestricted = Boolean(
    portalIsSeniorRestricted ||
    user?.isSenior ||
    user?.role === "Senior (Restricted)" ||
    String(user?.role || "").toLowerCase().includes("senior")
  );
  const canEditCorpTax = Boolean(
    !isReadOnly &&
    (isSysAdmin || user?.role === "ClientManager")
  );
  const canManageTaxes = canEditCorpTax;
  const appGlobals = useAppGlobals();
  const getCachedClientData = appGlobals?.getCachedClientData || NOOP_CACHE_GET;
  const setCachedClientData = appGlobals?.setCachedClientData || NOOP_CACHE_FN;
  const invalidateCachedClientData = appGlobals?.invalidateCachedClientData || NOOP_CACHE_FN;
  const getInFlightPrefetch = appGlobals?.getInFlightPrefetch || null;
  const safeFetchOnce = appGlobals?.safeFetchOnce || null;
  const pauseBackgroundPreload = appGlobals?.pauseBackgroundPreload || null;
  const resumeBackgroundPreload = appGlobals?.resumeBackgroundPreload || null;
  const resolveClientCacheKey = appGlobals?.resolveClientCacheKey || null;
  const getClientId = useCallback((c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()), [resolveClientCacheKey]);
  const taxesCacheType = isPortal
    ? resolvePortalTaxesCacheType({ canManageTaxes, isSeniorRestricted })
    : "vat";
  const invalidateAllTaxesCaches = useCallback(
    (cid) => {
      if (!cid || typeof invalidateCachedClientData !== "function") return;
      invalidateCachedClientData(cid, ["vat", "portal_taxes_mgr", "portal_taxes_sr", "portal_taxes_std"]);
    },
    [invalidateCachedClientData]
  );

  const portalClientObj = useMemo(() => {
    if (!isPortal || (!portalClientId && !portalClientName)) return null;
    return {
      clientId: portalClientId || "",
      clientName: portalClientName || "Client",
      currencySymbol: portalCurrencySymbol || "",
      thousandsSeparator: portalThousandsSeparator || "",
    };
  }, [isPortal, portalClientId, portalClientName, portalCurrencySymbol, portalThousandsSeparator]);

  const [selectedClient, setSelectedClient] = useState(() => {
    if (isPortal && (portalClientId || portalClientName)) {
      return {
        clientId: portalClientId || "",
        clientName: portalClientName || "Client",
        currencySymbol: portalCurrencySymbol || "",
        thousandsSeparator: portalThousandsSeparator || "",
      };
    }
    if (managedClient) {
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
    }
    if (initialClient) {
      const targetStr = typeof initialClient === "string"
        ? initialClient.toLowerCase()
        : initialClient?.clientName?.toLowerCase();
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === targetStr
      ) || (typeof initialClient === "object" ? initialClient : null);
    }
    return null;
  });

  const effectiveClient = portalClientObj || selectedClient;

  const [vatData, setVatData] = useState(() => {
    const target = isPortal ? portalClientObj : (managedClient || (typeof initialClient === "object" ? initialClient : null));
    const cid = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, taxesCacheType);
      if (isCompleteTaxesPayload_(cached?.data)) return cached.data;
    }
    return null;
  });

  const [loading, setLoading] = useState(() => Boolean(isPortal && (portalClientId || portalClientName) && !vatData));
  const [error, setError] = useState(null);
  const [selectedFyIdx, setSelectedFyIdx] = useState(() => vatData?.defaultFyIndex ?? 0);
  const taxesRootRef = useRef(null);
  const [showOtherVatScheme, setShowOtherVatScheme] = useState(false);
  const [rateDrafts, setRateDrafts] = useState({});
  const [savingSection, setSavingSection] = useState(null);
  const [saveFeedback, setSaveFeedback] = useState({});
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [taxBillModalCtx, setTaxBillModalCtx] = useState(null);
  const [showInitialTaxModal, setShowInitialTaxModal] = useState(false);
  const [reapplyingType, setReapplyingType] = useState(null);
  const [showAllVatBillFys, setShowAllVatBillFys] = useState(false);
  const [showVatTotalSection, setShowVatTotalSection] = useState(false);
  const [showVatBillsSection, setShowVatBillsSection] = useState(false);
  const [showCorpTaxBillsSection, setShowCorpTaxBillsSection] = useState(false);
  const [showHmrcScheduleSection, setShowHmrcScheduleSection] = useState(false);
  const [ctMobileSettingsOpen, setCtMobileSettingsOpen] = useState(false);
  const isMobileLabels = useIsMobileViewport(640);
  const [taxHoverPopover, setTaxHoverPopover] = useState(null);
  const taxPopoverCloseTimerRef = useRef(null);
  const taxPopoverRef = useRef(null);
  const [ctRateModeDraft, setCtRateModeDraft] = useState("auto_uk");
  const [ctManualRateDraft, setCtManualRateDraft] = useState("");
  const [ctAssocDraft, setCtAssocDraft] = useState("0");
  const [savingCtConfig, setSavingCtConfig] = useState(false);
  const [ctConfigFeedback, setCtConfigFeedback] = useState(null);
  const [activePopover, setActivePopover] = useState(null);
  const [showTransferForm, setShowTransferForm] = useState(false);
  const [transferAmountDraft, setTransferAmountDraft] = useState("");
  const [transferDateDraft, setTransferDateDraft] = useState("");
  const [transferAccountDraft, setTransferAccountDraft] = useState("");
  const [transferRefDraft, setTransferRefDraft] = useState("");
  const [savingTransfer, setSavingTransfer] = useState(false);
  const [deletingTransferId, setDeletingTransferId] = useState(null);
  const fetchReqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  const prevReloadTickRef = useRef(externalReloadTick);
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [fyUrlHydratedKey, setFyUrlHydratedKey] = useState("");
  activeClientIdRef.current = getClientId(effectiveClient);

  const cancelTaxPopoverClose = useCallback(() => {
    if (taxPopoverCloseTimerRef.current) {
      clearTimeout(taxPopoverCloseTimerRef.current);
      taxPopoverCloseTimerRef.current = null;
    }
  }, []);

  const scheduleTaxPopoverClose = useCallback(() => {
    cancelTaxPopoverClose();
    taxPopoverCloseTimerRef.current = setTimeout(() => {
      setTaxHoverPopover((prev) => (prev?.pinned ? prev : null));
    }, 150);
  }, [cancelTaxPopoverClose]);

  const openTaxBreakdownPopover = useCallback((el, config, { pin = false } = {}) => {
    if (!el || !config) return;
    cancelTaxPopoverClose();
    const rect = el.getBoundingClientRect();
    setTaxHoverPopover((prev) => {
      if (pin && prev?.pinned && prev?.key === config.key) {
        return null;
      }
      if (!pin && prev?.pinned) {
        return prev;
      }
      return {
        ...config,
        rect: {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          width: rect.width,
        },
        pinned: Boolean(pin),
      };
    });
  }, [cancelTaxPopoverClose]);

  useEffect(() => {
    return () => cancelTaxPopoverClose();
  }, [cancelTaxPopoverClose]);

  useEffect(() => {
    if (!taxHoverPopover?.pinned) return undefined;
    const onDocClick = (e) => {
      if (taxPopoverRef.current && taxPopoverRef.current.contains(e.target)) return;
      if (e.target?.closest?.("[data-tax-popover-trigger]")) return;
      setTaxHoverPopover(null);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setTaxHoverPopover(null);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [taxHoverPopover?.pinned]);

  useEffect(() => {
    setShowAllVatBillFys(false);
    setShowVatTotalSection(false);
    setShowVatBillsSection(false);
    setShowCorpTaxBillsSection(false);
    setShowHmrcScheduleSection(false);
    setShowOtherVatScheme(false);
    setCtConfigFeedback(null);
    setActivePopover(null);
    setTaxHoverPopover(null);
    cancelTaxPopoverClose();
    setShowTransferForm(false);
    setTransferAmountDraft("");
    setTransferDateDraft("");
    setTransferAccountDraft("");
    setTransferRefDraft("");
    setDeletingTransferId(null);
    setFyUrlHydratedKey("");
  }, [effectiveClient?.clientId, effectiveClient?.clientName, cancelTaxPopoverClose]);

  useEffect(() => {
    setActivePopover(null);
    setTaxHoverPopover(null);
  }, [selectedFyIdx]);

  // Sync client selection from managedClient or initialClient (PMA mode only)
  useEffect(() => {
    if (isPortal) return;
    if (managedClient) {
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
      setSelectedClient((prev) => {
        if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
          setVatData(null);
          setLoading(true);
          setShowOtherVatScheme(false);
          setSaveFeedback({});
          setTaxBillModalCtx(null);
          queueMicrotask(() => dismissToast("vat-tax-bill"));
        }
        return match;
      });
      return;
    }
    if (initialClient) {
      const targetStr = typeof initialClient === "string"
        ? initialClient.toLowerCase()
        : initialClient?.clientName?.toLowerCase();
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === targetStr
      ) || (typeof initialClient === "object" ? initialClient : null);
      if (match) {
        setSelectedClient((prev) => {
          if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
            setVatData(null);
            setLoading(true);
            setShowOtherVatScheme(false);
            setSaveFeedback({});
            setTaxBillModalCtx(null);
            queueMicrotask(() => dismissToast("vat-tax-bill"));
          }
          return match;
        });
      }
    }
  }, [isPortal, managedClient, initialClient, allOutgoingsClients]);

  const handleBackToClients = () => {
    setShowOtherVatScheme(false);
    setSaveFeedback({});
    setTaxBillModalCtx(null);
    dismissToast("vat-tax-bill");
    if (managedClient && onClearManagedClient) {
      onClearManagedClient();
    } else {
      setSelectedClient(null);
      setVatData(null);
      onSelectClient?.(null);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_vat_client");
      }
    }
  };

  useEffect(() => {
    if (!isPortal || !effectiveClient) return;
    const cid = getClientId(effectiveClient);
    if (!cid) return;
    const cached = getCachedClientData(cid, taxesCacheType);
    if (isCompleteTaxesPayload_(cached?.data)) {
      setVatData(cached.data);
      setSelectedFyIdx((prev) => (prev === undefined || prev === null ? (cached.data.defaultFyIndex ?? 0) : prev));
      setLoading(false);
    }
  }, [isPortal, effectiveClient, getClientId, getCachedClientData, taxesCacheType]);

  const fetchVatData = useCallback(async (client, bypassCache = false, silent = false) => {
    const cid = getClientId(client);
    if (!client || !cid) return;
    const reqSeq = ++fetchReqSeqRef.current;
    const isStale = () => fetchReqSeqRef.current !== reqSeq || activeClientIdRef.current !== cid;

    const cached = !bypassCache ? getCachedClientData(cid, taxesCacheType) : null;
    if (isCompleteTaxesPayload_(cached?.data)) {
      if (isStale()) return;
      setVatData(cached.data);
      if (!silent) {
        setSelectedFyIdx(cached.data.defaultFyIndex ?? 0);
        setLoading(false);
      }
      if (!cached.isStale) return;
    } else if (!silent) {
      setLoading(true);
    }

    if (!bypassCache && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`${taxesCacheType}_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (isStale()) return;
          const fresh = getCachedClientData(cid, taxesCacheType);
          if (isCompleteTaxesPayload_(fresh?.data)) {
            setVatData(fresh.data);
            if (!silent) {
              setSelectedFyIdx(fresh.data.defaultFyIndex ?? 0);
              setLoading(false);
            }
            return;
          }
        } catch { }
      }
    }

    if (isStale()) return;
    if (!silent) setError(null);
    const doNetworkFetch = async () => {
      const qs = `clientName=${encodeURIComponent(client.clientName || "")}&clientId=${encodeURIComponent(cid)}${bypassCache && !isReadOnly ? "&bypassCache=true" : ""}`;
      const res = await fetch(isPortal ? `/api/portal/taxes?${qs}` : `/api/pma/vat?${qs}`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load taxes data");
      }
      setCachedClientData(cid, taxesCacheType, data);
      return data;
    };

    const useSafeOnce = !isPortal && !bypassCache && typeof safeFetchOnce === "function";
    const shouldPauseManual = !isPortal && !silent && !useSafeOnce;
    if (shouldPauseManual) pauseBackgroundPreload?.();
    try {
      const rawData = useSafeOnce
        ? await safeFetchOnce(`${taxesCacheType}_${cid}`, doNetworkFetch, !silent, { clientId: cid, dataType: taxesCacheType })
        : await doNetworkFetch();
      if (isStale()) return;
      const data = getCachedClientData(cid, taxesCacheType)?.data || rawData;
      if (!data || data.success === false) {
        throw new Error(data?.error || "Failed to load taxes data");
      }
      setVatData(data);
      if (!silent) {
        setSelectedFyIdx(data.defaultFyIndex ?? 0);
      }
    } catch (err) {
      if (isStale()) return;
      console.error("Failed to fetch taxes data:", err);
      if (!silent) setError(err.message || "Failed to load taxes data");
    } finally {
      if (shouldPauseManual) resumeBackgroundPreload?.();
      if (!silent && !isStale()) setLoading(false);
    }
  }, [isPortal, isReadOnly, getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, taxesCacheType]);

  useEffect(() => {
    if (effectiveClient) {
      if (!isPortal && typeof window !== "undefined") {
        sessionStorage.setItem("pma_vat_client", effectiveClient.clientName);
      }
      fetchVatData(effectiveClient);
    }
  }, [isPortal, effectiveClient, fetchVatData]);

  useEffect(() => {
    if (!isPortal) return;
    if (externalReloadTick > 0 && externalReloadTick !== prevReloadTickRef.current) {
      prevReloadTickRef.current = externalReloadTick;
      if (effectiveClient) {
        fetchVatData(effectiveClient, true, true);
      }
    }
  }, [isPortal, externalReloadTick, effectiveClient, fetchVatData]);

  useFocusRevalidate({
    enabled: Boolean(!isPortal && effectiveClient?.clientId),
    resetKey: effectiveClient?.clientId || "",
    canRevalidate: () => !loading && !savingSection,
    onRevalidate: () => {
      if (effectiveClient?.clientId) {
        fetchVatData(effectiveClient, true, true);
      }
    },
  });

  const fyConfigs = useMemo(() => (Array.isArray(vatData?.fyConfigs) ? vatData.fyConfigs : []), [vatData?.fyConfigs]);
  const currentFy = fyConfigs[selectedFyIdx] || fyConfigs[0] || null;
  const maxFyIdx = fyConfigs.length > 0 ? fyConfigs.length - 1 : 0;

  useEffect(() => {
    if (!isPortal || !syncUrl || fyConfigs.length === 0) return;
    const params = readPortalSearchParams();
    const rawFy = params.get("fy");
    if (rawFy) {
      const idx = findFyIndexByParam(fyConfigs.map((f) => f.label), rawFy);
      if (idx >= 0) setSelectedFyIdx(idx);
    }
    setFyUrlHydratedKey(hydrateKey);
  }, [isPortal, syncUrl, fyConfigs, hydrateKey]);

  useEffect(() => {
    if (!isPortal || !syncUrl || fyUrlHydratedKey !== hydrateKey || !currentFy?.label) return;
    syncPortalViewParams("taxes", {
      fy: formatFyParam(currentFy.label),
    });
  }, [isPortal, syncUrl, fyUrlHydratedKey, hydrateKey, currentFy?.label]);

  // Sync draft corp tax rates whenever payload or selected FY changes
  useEffect(() => {
    if (!vatData?.corpTax?.sections || !currentFy?.id) return;
    const fyId = currentFy.id;
    setRateDrafts((prev) => {
      const next = { ...prev };
      for (const sec of vatData.corpTax.sections) {
        const key = `${sec.key}_${fyId}`;
        const pct = sec.ratesByFy?.[fyId]?.pct;
        next[key] = pct !== null && pct !== undefined ? String(pct) : "";
      }
      return next;
    });
    const unified = vatData?.corpTax?.unifiedByFy?.[fyId] || vatData?.corpTax?.unifiedByFy?.[currentFy.fyStartYm] || null;
    const fySetting = resolveFyCorpTaxSetting(vatData?.corpTax?.config, {
      fyStartYm: currentFy.fyStartYm || unified?.fyStartYm || "",
      fyId,
    });
    setCtRateModeDraft(fySetting.rateMode || "auto_uk");
    setCtManualRateDraft(
      fySetting.rateMode === "manual" && fySetting.manualRatePct !== null
        ? String(fySetting.manualRatePct)
        : unified?.effectiveRatePct !== undefined && unified?.effectiveRatePct !== null
          ? String(unified.effectiveRatePct)
          : "19"
    );
    setCtAssocDraft(String(fySetting.associatedCompaniesCount ?? 0));
    setCtConfigFeedback(null);
  }, [vatData, currentFy?.id, currentFy?.fyStartYm]);

  const rawSymbol = vatData?.currencySymbol || effectiveClient?.currencySymbol || "£";
  const currencySymbol = rawSymbol === "EUR" ? "€" : rawSymbol === "GBP" ? "£" : rawSymbol === "USD" ? "$" : rawSymbol;
  const thousandsSeparator = vatData?.thousandsSeparator || (currencySymbol === "€" ? "." : ",");

  const formatMoney = useCallback((val) => {
    const num = typeof val === "number" && !isNaN(val) ? val : 0;
    const normalized = Math.abs(num) < 0.005 ? 0 : num;
    return universalFormatMoney(normalized, 2, currencySymbol, thousandsSeparator);
  }, [currencySymbol, thousandsSeparator]);

  const formatPercent = useCallback((val) => {
    const num = typeof val === "number" && !isNaN(val) ? val : 0;
    const pct = Math.abs(num * 100) < 0.05 ? 0 : num * 100;
    return `${pct.toFixed(1)}%`;
  }, []);

  const fyDateRangeLabel = useMemo(() => {
    const months = currentFy?.monthCols || [];
    if (!months.length) return "";
    return `${months[0].label} – ${months[months.length - 1].label}`;
  }, [currentFy]);

  const visibleVatSections = useMemo(() => {
    const allSecs = Array.isArray(vatData?.sections) ? vatData.sections : [];
    if (canManageTaxes) return allSecs;
    const totalOnly = allSecs.filter((sec) => sec?.key === "total");
    return totalOnly.length > 0 ? totalOnly : allSecs.slice(-1);
  }, [vatData?.sections, canManageTaxes]);

  const currentFyUnified = useMemo(() => {
    if (!currentFy?.id) return null;
    return (
      vatData?.corpTax?.unifiedByFy?.[currentFy.id] ||
      vatData?.corpTax?.unifiedByFy?.[currentFy?.fyStartYm] ||
      null
    );
  }, [vatData?.corpTax?.unifiedByFy, currentFy?.id, currentFy?.fyStartYm]);

  const currentFyMonthStatuses = useMemo(
    () => (Array.isArray(currentFyUnified?.monthStatuses) ? currentFyUnified.monthStatuses : []),
    [currentFyUnified?.monthStatuses]
  );

  useEffect(() => {
    if (typeof window === "undefined" || window.innerWidth > 768) return;
    if (!taxesRootRef.current || !Array.isArray(currentFy?.monthCols) || currentFy.monthCols.length === 0) return;
    const targetIdx = findAutoScrollMonthIndex(
      currentFy.monthCols.map((m) => m.label),
      currentFyMonthStatuses
    );
    const scrollers = taxesRootRef.current.querySelectorAll(".taxes-vat-scroll, .taxes-matrix-scroll");
    scrollers.forEach((el) => {
      el.scrollLeft = targetIdx > 0 ? targetIdx * 74 : 0;
    });
  }, [isPortal, selectedFyIdx, currentFy, currentFyMonthStatuses]);

  const isPassThroughMode = Boolean(vatData?.isPassThroughMode);

  const kpiCards = useMemo(
    () => (showKpis && vatData ? buildTaxesKpiCards({ vatData, currencySymbol, thousandsSeparator }) : []),
    [showKpis, vatData, currencySymbol, thousandsSeparator]
  );

  const handleOpenCorpTaxPopover = useCallback((e, { bop, monthIndex, periodLabel, taxKind }) => {
    if (!bop) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ddData = buildCorpTaxDeepDiveData({
      bop,
      monthIndex,
      periodLabel,
      taxKind,
      isRestricted: isSeniorRestricted,
    });
    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: ddData.sections || null,
      isLoading: false,
    });
  }, [isSeniorRestricted]);

  const handleDownloadCsv = useCallback(() => {
    if (!vatData || !currentFy) return;
    const fyId = currentFy.id;
    const monthLabels = (currentFy.monthCols || []).map((m) => m.label);
    const totalLabel = currentFy.totalHeaderLabel || `${currentFy.label} total`;
    const headers = ["Section", "Line item", ...monthLabels, totalLabel];
    const csvRows = [];

    for (const sec of visibleVatSections) {
      for (const row of sec.rows || []) {
        const fyRow = row.fyData?.[fyId] || { months: [], total: 0, isError: false };
        csvRows.push([
          sec.title || "VAT",
          row.label || "",
          ...(fyRow.months || []).map((m) => (m.isError ? "Error" : (Number(m.value) || 0).toFixed(2))),
          fyRow.isError ? "Error" : (Number(fyRow.total) || 0).toFixed(2),
        ]);
      }
    }

    const unified =
      vatData?.corpTax?.unifiedByFy?.[fyId] ||
      vatData?.corpTax?.unifiedByFy?.[currentFy?.fyStartYm] ||
      null;
    if (unified) {
      const ctLabel = `Corporation tax (${currentFy.label})`;
      const ctLines = [
        ["Operating profit", unified.operatingProfitMonths || [], unified.operatingProfitTotal || 0, false],
        ...(unified.hasNonOpIncome ? [["Non-operating income", unified.nonOpIncomeMonths || [], unified.nonOpIncomeTotal || 0, false]] : []),
        ...(unified.hasNonOpExpense ? [["Non-operating expenses", (unified.nonOpExpenseMonths || []).map((v) => -(Number(v) || 0)), -(Number(unified.nonOpExpenseTotal) || 0), false]] : []),
        ...(unified.hasDividendAdjustment && Array.isArray(unified.dividendsAsSalaryMonths) ? [["Dividends as salary (non-deductible)", unified.dividendsAsSalaryMonths, unified.dividendsAsSalaryTotal || 0, false]] : []),
        ...(Array.isArray(unified.taxableProfitMonths) ? [["Taxable profit", unified.taxableProfitMonths, unified.taxableProfitTotal || 0, false]] : []),
        ["Corporation tax (modelled)", unified.modelledTaxMonths || [], unified.modelledTaxTotal || 0, false],
        ...(unified.hasActualBill && Array.isArray(unified.actualTaxMonths) ? [["Corporation tax (actual)", unified.actualTaxMonths, unified.actualTaxTotal || 0, false]] : []),
        ["Post-tax profit", unified.postTaxProfitMonths || [], unified.postTaxProfitTotal || 0, false],
        ["Post-tax profit %", unified.postTaxProfitPctMonths || [], unified.postTaxProfitPctTotal || 0, true],
      ];
      for (const [label, monthsArr, totVal, isPct] of ctLines) {
        csvRows.push([
          ctLabel,
          label,
          ...monthLabels.map((_, mIdx) =>
            isPct ? `${((Number(monthsArr[mIdx]) || 0) * 100).toFixed(1)}%` : (Number(monthsArr[mIdx]) || 0).toFixed(2)
          ),
          isPct ? `${((Number(totVal) || 0) * 100).toFixed(1)}%` : (Number(totVal) || 0).toFixed(2),
        ]);
      }
    }

    const safeClient = String(effectiveClient?.clientName || "client").replace(/[^a-z0-9_-]/gi, "_");
    const safeFy = String(currentFy.label || "fy").replace(/[^a-z0-9_-]/gi, "_");
    downloadCsv(`${safeClient}_taxes_${safeFy}.csv`, headers, csvRows);
  }, [vatData, currentFy, visibleVatSections, effectiveClient?.clientName]);

  const handleSaveCorpTaxRate = async (section, confirmFormulaOverride = false) => {
    const cid = getClientId(effectiveClient);
    if (!cid || !currentFy?.id || !canEditCorpTax) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    const fyId = currentFy.id;
    const draftKey = `${section.key}_${fyId}`;
    const rawDraft = rateDrafts[draftKey];
    const parsedPct = parseFloat(String(rawDraft ?? "").trim());
    if (!Number.isFinite(parsedPct) || parsedPct < 0 || parsedPct > 100) {
      setSaveFeedback((prev) => ({
        ...prev,
        [section.key]: { type: "error", message: "Enter a percentage between 0 and 100." },
      }));
      return;
    }

    setSavingSection(section.key);
    setSaveFeedback((prev) => {
      const next = { ...prev };
      delete next[section.key];
      return next;
    });

    try {
      const res = await fetch("/api/pma/vat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_corp_tax_rate",
          clientName: effectiveClient?.clientName || "",
          clientId: cid,
          section: section.key,
          fyId,
          fyLabel: currentFy.label,
          ratePct: parsedPct,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const resData = await res.json();
      if (resData?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: resData.formulaConflicts || [],
          message: resData.error || "",
          onConfirmAction: () => handleSaveCorpTaxRate(section, true),
        });
        return;
      }
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || "Failed to update corporation tax rate");
      }
      if (resData.data) {
        setVatData(resData.data);
        invalidateAllTaxesCaches(cid);
        setCachedClientData(cid, taxesCacheType, resData.data);
      }
      setSaveFeedback((prev) => ({
        ...prev,
        [section.key]: { type: "success", message: "Saved" },
      }));
      setTimeout(() => {
        setSaveFeedback((prev) => {
          if (prev[section.key]?.type !== "success") return prev;
          const next = { ...prev };
          delete next[section.key];
          return next;
        });
      }, 2500);
    } catch (err) {
      console.error("Failed to save corporation tax rate:", err);
      setSaveFeedback((prev) => ({
        ...prev,
        [section.key]: { type: "error", message: err.message || "Failed to save rate" },
      }));
    } finally {
      setSavingSection(null);
    }
  };

  const handleSaveCorpTaxConfig = async () => {
    const cid = getClientId(effectiveClient);
    if (!cid || !currentFy?.id || !canEditCorpTax) return;
    const unified = vatData?.corpTax?.unifiedByFy?.[currentFy.id] || vatData?.corpTax?.unifiedByFy?.[currentFy.fyStartYm] || null;
    const targetFyStartYm = currentFy.fyStartYm || unified?.fyStartYm || "";
    const parsedAssoc = parseInt(String(ctAssocDraft ?? "0").trim(), 10);
    if (!Number.isInteger(parsedAssoc) || parsedAssoc < 0 || parsedAssoc > 50) {
      setCtConfigFeedback({ type: "error", message: "Associated companies must be an integer from 0 to 50." });
      return;
    }
    let manualRatePct = null;
    if (ctRateModeDraft === "manual") {
      const parsedRate = parseFloat(String(ctManualRateDraft ?? "").trim());
      if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 100) {
        setCtConfigFeedback({ type: "error", message: "Enter a percentage between 0 and 100." });
        return;
      }
      manualRatePct = parsedRate;
    }

    setSavingCtConfig(true);
    setCtConfigFeedback(null);
    try {
      const res = await fetch("/api/pma/vat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_corp_tax_config",
          clientName: effectiveClient?.clientName || "",
          clientId: cid,
          fyId: currentFy.id,
          fyStartYm: targetFyStartYm,
          fyLabel: currentFy.label,
          rateMode: ctRateModeDraft,
          manualRatePct,
          associatedCompaniesCount: parsedAssoc,
        }),
      });
      const resData = await res.json();
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || "Failed to save corporation tax settings");
      }
      if (typeof invalidateCachedClientData === "function") {
        invalidateAllTaxesCaches(cid);
        invalidateCachedClientData(cid, "views");
        invalidateCachedClientData(cid, "dashboard");
        invalidateCachedClientData(cid, "budget");
        invalidateCachedClientData(cid, "cash");
      }
      if (resData.data) {
        setVatData(resData.data);
        setCachedClientData(cid, taxesCacheType, resData.data);
      }
      setCtConfigFeedback({ type: "success", message: "Saved" });
      setTimeout(() => {
        setCtConfigFeedback((prev) => (prev?.type === "success" ? null : prev));
      }, 2500);
    } catch (err) {
      setCtConfigFeedback({ type: "error", message: err.message || "Failed to save settings" });
    } finally {
      setSavingCtConfig(false);
    }
  };

  const handleTaxBillSaved = useCallback(async (resJson, actionLabel = "Saved actual tax bill") => {
    const cid = getClientId(effectiveClient);
    if (cid && typeof invalidateCachedClientData === "function") {
      invalidateAllTaxesCaches(cid);
      invalidateCachedClientData(cid, "cash");
      invalidateCachedClientData(cid, "views");
      invalidateCachedClientData(cid, "dashboard");
    }
    if (resJson?.data) {
      setVatData(resJson.data);
      if (cid) setCachedClientData(cid, taxesCacheType, resJson.data);
    } else if (effectiveClient) {
      await fetchVatData(effectiveClient, true, true);
    }
    const skipped = Array.isArray(resJson?.skippedMonths) ? resJson.skippedMonths : [];
    const message = skipped.length > 0
      ? `${actionLabel}. Note: manual or reconciled months (${skipped.join(", ")}) were preserved.`
      : actionLabel;
    if (skipped.length > 0) {
      toast.warning(message, { id: "vat-tax-bill", duration: 7000 });
    } else {
      toast.success(message, { id: "vat-tax-bill", duration: 5000 });
    }
  }, [getClientId, effectiveClient, invalidateCachedClientData, invalidateAllTaxesCaches, setCachedClientData, taxesCacheType, fetchVatData]);

  const handleReapplyTaxBills = async (taxType) => {
    const cid = getClientId(effectiveClient);
    if (!cid || !canEditCorpTax) return;
    setReapplyingType(taxType);
    try {
      const res = await fetch("/api/pma/tax-bills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reapply",
          clientId: cid,
          clientName: effectiveClient?.clientName || "",
          taxType,
        }),
      });
      const resData = await res.json();
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || "Failed to re-apply tax schedule to cashflow");
      }
      await handleTaxBillSaved(resData, "Re-applied tax bill schedule to cashflow");
    } catch (err) {
      toast.error(err.message || "Failed to re-apply tax schedule", { id: "vat-tax-bill" });
    } finally {
      setReapplyingType(null);
    }
  };

  const handleOpenTransferForm = (prefillAmount = null) => {
    const suggestedAmt =
      prefillAmount !== null && Number.isFinite(Number(prefillAmount)) && Number(prefillAmount) > 0
        ? Number(prefillAmount)
        : Number(vatData?.kpiSummary?.monthlyTransferThisMonth?.totalAmount || 0);
    const now = new Date();
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const firstAcct = vatData?.taxPotSummary?.accounts?.[0]?.name || vatData?.taxPotSummary?.configuredTaxReserveAccounts?.[0]?.name || "";
    setTransferAmountDraft(suggestedAmt > 0 ? suggestedAmt.toFixed(2) : "");
    setTransferDateDraft(todayIso);
    setTransferAccountDraft(firstAcct);
    setTransferRefDraft("");
    setShowTransferForm(true);
  };

  const handleRecordTaxTransfer = async (e) => {
    e?.preventDefault?.();
    const cid = getClientId(effectiveClient);
    if (!cid || !canManageTaxes) return;
    const parsedAmt = parseFloat(String(transferAmountDraft || "").replace(/[£$€,\s]/g, "").trim());
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      toast.error("Enter a transfer amount greater than zero.", { id: "vat-tax-transfer" });
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(transferDateDraft || "").trim())) {
      toast.error("Enter a valid transfer date.", { id: "vat-tax-transfer" });
      return;
    }
    setSavingTransfer(true);
    try {
      const res = await fetch("/api/pma/tax-transfers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: cid,
          clientName: effectiveClient?.clientName || "",
          transferDate: transferDateDraft.trim(),
          sourceYm: vatData?.taxPotSummary?.asOfYm || "",
          amount: parsedAmt,
          accountName: transferAccountDraft.trim(),
          reference: transferRefDraft.trim(),
        }),
      });
      const resData = await res.json();
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || "Failed to record tax transfer");
      }
      if (resData.data) {
        setVatData(resData.data);
        invalidateAllTaxesCaches(cid);
        setCachedClientData(cid, taxesCacheType, resData.data);
      } else if (effectiveClient) {
        await fetchVatData(effectiveClient, true, true);
      }
      setShowTransferForm(false);
      toast.success("Tax reserve transfer recorded", { id: "vat-tax-transfer", duration: 4000 });
    } catch (err) {
      toast.error(err.message || "Failed to record tax transfer", { id: "vat-tax-transfer" });
    } finally {
      setSavingTransfer(false);
    }
  };

  const handleDeleteTaxTransfer = async (transferId) => {
    const cid = getClientId(effectiveClient);
    if (!cid || !transferId || !canManageTaxes) return;
    setDeletingTransferId(transferId);
    try {
      const res = await fetch("/api/pma/tax-transfers", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: cid,
          clientName: effectiveClient?.clientName || "",
          transferId,
        }),
      });
      const resData = await res.json();
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || "Failed to remove tax transfer");
      }
      if (resData.data) {
        setVatData(resData.data);
        invalidateAllTaxesCaches(cid);
        setCachedClientData(cid, taxesCacheType, resData.data);
      } else if (effectiveClient) {
        await fetchVatData(effectiveClient, true, true);
      }
      toast.success("Tax reserve transfer removed", { id: "vat-tax-transfer", duration: 4000 });
    } catch (err) {
      toast.error(err.message || "Failed to remove tax transfer", { id: "vat-tax-transfer" });
    } finally {
      setDeletingTransferId(null);
    }
  };

  const renderHmrcPaymentScheduleCard = ({ embedded = false } = {}) => {
    const schedule = Array.isArray(vatData?.paymentSchedule) ? vatData.paymentSchedule : [];
    const totalNumeric = schedule.reduce(
      (acc, row) => (typeof row.amount === "number" && Number.isFinite(row.amount) ? acc + row.amount : acc),
      0
    );
    const hasTbc = schedule.some((row) => row.amount === null || row.amount === undefined);
    const isTransfers = Boolean(vatData?.isTransfersMode);
    const isExpanded = showHmrcScheduleSection;
    const toggleSchedule = () => setShowHmrcScheduleSection((prev) => !prev);

    const card = (
      <div
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "10px",
          overflow: "hidden",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        }}
      >
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          onClick={toggleSchedule}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleSchedule();
            }
          }}
          style={{
            padding: "10px 14px",
            background: "#f8fafc",
            borderBottom: isExpanded ? "1px solid #e2e8f0" : "none",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
            cursor: "pointer",
            userSelect: "none",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#475569"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 0.15s ease", flexShrink: 0 }}
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
            <h3 style={{ margin: 0, fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
              {embedded ? "HMRC payment schedule (next 18 months)" : "Upcoming HMRC payments"}
            </h3>
            {isTransfers && (
              <span
                style={{
                  fontSize: "10.5px",
                  fontWeight: 600,
                  padding: "2px 8px",
                  borderRadius: "999px",
                  background: "#fef3c7",
                  color: "#92400e",
                  border: "1px solid #fde68a",
                }}
              >
                Paid from tax savings account
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "11.5px", color: "#64748b", fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>
              {schedule.length === 0
                ? "No upcoming payments"
                : `${schedule.length} ${schedule.length === 1 ? "payment" : "payments"} due${!isExpanded ? ` · ${formatMoney(totalNumeric)}${hasTbc ? " + TBC" : ""}` : ""}`}
            </span>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "2px 9px",
                borderRadius: "999px",
                background: "#eff6ff",
                color: "#0047AB",
                border: "1px solid #bfdbfe",
              }}
            >
              {isExpanded ? "Hide" : "Show"}
            </span>
          </div>
        </div>

        {isExpanded && (schedule.length === 0 ? (
          <div style={{ padding: "16px 14px", fontSize: "12.5px", color: "#64748b" }}>
            No upcoming VAT or corporation tax payments due in the next 18 months.
          </div>
        ) : (
          <>
            <div className="portal-desktop-table" style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                    <th style={{ padding: "8px 14px", textAlign: "left", fontWeight: 700 }}>Due date</th>
                    <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700 }}>Tax</th>
                    <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700 }}>Period</th>
                    <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700 }}>Status</th>
                    <th style={{ padding: "8px 14px", textAlign: "right", fontWeight: 700 }}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {schedule.map((row) => {
                    const isVatRow = row.taxType === "vat";
                    const statusLabel = row.needsConfirmation
                      ? "Needs confirmation"
                      : row.isConfirmed
                        ? "Confirmed"
                        : "Forecast";
                    const statusStyle = row.needsConfirmation
                      ? { bg: "#fef3c7", color: "#92400e" }
                      : row.isConfirmed
                        ? { bg: "#dbeafe", color: "#1d4ed8" }
                        : { bg: "#f1f5f9", color: "#475569" };
                    return (
                      <tr key={row.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "8px 14px", fontWeight: 600, color: "#0f172a", whiteSpace: "nowrap" }}>
                          {row.dueLabel}
                        </td>
                        <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              fontSize: "10.5px",
                              fontWeight: 700,
                              padding: "2px 6px",
                              borderRadius: "4px",
                              background: isVatRow ? "#eff6ff" : "#fef3c7",
                              color: isVatRow ? "#1d4ed8" : "#92400e",
                            }}
                          >
                            {isVatRow ? "VAT" : "Corp tax"}
                          </span>
                        </td>
                        <td style={{ padding: "8px 10px", color: "#334155" }}>
                          {row.periodLabel}
                        </td>
                        <td style={{ padding: "8px 10px" }}>
                          <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                            <span
                              style={{
                                fontSize: "10.5px",
                                fontWeight: 700,
                                padding: "2px 7px",
                                borderRadius: "999px",
                                background: statusStyle.bg,
                                color: statusStyle.color,
                              }}
                            >
                              {statusLabel}
                            </span>
                            {row.instalmentCount > 1 && (
                              <span style={{ fontSize: "10.5px", fontWeight: 600, color: "#475569" }}>
                                Instalment {row.instalmentIndex}/{row.instalmentCount}
                              </span>
                            )}
                            {row.isMoved && (
                              <span
                                style={{
                                  fontSize: "10.5px",
                                  fontWeight: 600,
                                  padding: "2px 6px",
                                  borderRadius: "999px",
                                  background: "#f1f5f9",
                                  color: "#475569",
                                }}
                              >
                                Moved
                              </span>
                            )}
                          </div>
                        </td>
                        <td
                          style={{
                            padding: "8px 14px",
                            textAlign: "right",
                            fontWeight: 700,
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                            color: row.amount === null
                              ? "#92400e"
                              : row.isRefund
                                ? "#15803d"
                                : "#0f172a",
                          }}
                        >
                          {row.amount === null ? "TBC" : formatMoney(row.amount)}
                        </td>
                      </tr>
                    );
                  })}
                  <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1" }}>
                    <td colSpan={4} style={{ padding: "8px 14px", fontWeight: 700, color: "#0f172a" }}>
                      Total scheduled (next 18 months)
                    </td>
                    <td
                      style={{
                        padding: "8px 14px",
                        textAlign: "right",
                        fontWeight: 800,
                        fontVariantNumeric: "tabular-nums",
                        color: totalNumeric < -0.005 ? "#15803d" : "#0047AB",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatMoney(totalNumeric)}{hasTbc ? " + TBC" : ""}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="portal-mobile-card-list" style={{ padding: "10px 12px", flexDirection: "column", gap: "8px" }}>
              {schedule.map((row) => {
                const isVatRow = row.taxType === "vat";
                const statusLabel = row.needsConfirmation
                  ? "Needs confirmation"
                  : row.isConfirmed
                    ? "Confirmed"
                    : "Forecast";
                return (
                  <div
                    key={`m_${row.key}`}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      padding: "9px 10px",
                      borderRadius: "8px",
                      border: "1px solid #e2e8f0",
                      background: "#ffffff",
                      fontSize: "12px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <span
                          style={{
                            fontSize: "10.5px",
                            fontWeight: 700,
                            padding: "2px 6px",
                            borderRadius: "4px",
                            background: isVatRow ? "#eff6ff" : "#fef3c7",
                            color: isVatRow ? "#1d4ed8" : "#92400e",
                          }}
                        >
                          {isVatRow ? "VAT" : "Corp tax"}
                        </span>
                        <span style={{ fontWeight: 700, color: "#0f172a" }}>{row.dueLabel}</span>
                      </div>
                      <span
                        style={{
                          fontWeight: 700,
                          fontVariantNumeric: "tabular-nums",
                          color: row.amount === null ? "#92400e" : row.isRefund ? "#15803d" : "#0047AB",
                        }}
                      >
                        {row.amount === null ? "TBC" : formatMoney(row.amount)}
                      </span>
                    </div>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>
                      {row.periodLabel} · {statusLabel}
                      {row.instalmentCount > 1 ? ` · Instalment ${row.instalmentIndex}/${row.instalmentCount}` : ""}
                      {row.isMoved ? " · Moved" : ""}
                    </div>
                  </div>
                );
              })}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "10px",
                  padding: "8px 10px",
                  borderRadius: "8px",
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  fontSize: "12.5px",
                  fontWeight: 700,
                }}
              >
                <span style={{ color: "#0f172a" }}>Total (next 18 months)</span>
                <span style={{ color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(totalNumeric)}{hasTbc ? " + TBC" : ""}
                </span>
              </div>
            </div>
          </>
        ))}
      </div>
    );

    if (embedded) {
      return <div style={{ marginTop: "14px" }}>{card}</div>;
    }

    return (
      <div style={{ marginTop: "24px", paddingTop: "22px", borderTop: "1px solid #e2e8f0" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px", flexWrap: "wrap" }}>
          <h2 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
            HMRC payment schedule
          </h2>
          <span
            style={{
              fontSize: "11px",
              fontWeight: 600,
              padding: "2px 9px",
              borderRadius: "999px",
              background: "#eff6ff",
              color: "#0047AB",
              border: "1px solid #bfdbfe",
            }}
          >
            Next 18 months
          </span>
        </div>
        {card}
      </div>
    );
  };

  const renderTaxBillsCard = (taxType) => {
    const scheduleData = vatData?.taxBills;
    if (!scheduleData) return null;
    const isVat = taxType === "vat";
    const allBills = isVat ? (scheduleData.vatBills || []) : (scheduleData.corpTaxBills || []);
    const horizonMonths = scheduleData.horizonMonths || [];
    const isTransfers = Boolean(scheduleData.isTransfersMode ?? vatData?.isTransfersMode);
    const schemaReady = scheduleData.schemaReady !== false;

    const visibleBills = isVat && !showAllVatBillFys && currentFy?.id
      ? allBills.filter((b) => b.fyId === currentFy.id || b.dueFyId === currentFy.id || (b.fyId === "year0" && currentFy.id === "fy1"))
      : allBills;

    const confirmedCount = allBills.filter((b) => Boolean(b.existingBill)).length;
    const unconfirmedInitialBills = allBills.filter((b) => Boolean(b.needsInitialConfirmation));
    const hasInitialPeriod = allBills.some((b) => Boolean(b.isInitialSlot || b.isYear0));
    const outOfSyncBills = allBills.filter((b) => b.syncStatus === "out_of_sync");
    const overriddenBills = allBills.filter((b) => b.syncStatus === "reconciled_override");
    const isExpanded = isVat ? showVatBillsSection : showCorpTaxBillsSection;
    const toggleExpanded = () =>
      isVat ? setShowVatBillsSection((prev) => !prev) : setShowCorpTaxBillsSection((prev) => !prev);

    return (
      <div
        style={{
          marginTop: "16px",
          background: "#ffffff",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          overflow: "hidden",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        }}
      >
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          onClick={toggleExpanded}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleExpanded();
            }
          }}
          style={{
            padding: "11px 16px",
            background: "#f8fafc",
            borderBottom: isExpanded ? "1px solid #e2e8f0" : "none",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            cursor: "pointer",
            userSelect: "none",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#475569"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 0.15s ease", flexShrink: 0 }}
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
            <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
              {isVat ? "VAT bills & payment schedule" : "Corporation tax bills & payment schedule"}
            </h3>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: "12px",
                background: confirmedCount > 0 ? "#dbeafe" : "#f1f5f9",
                color: confirmedCount > 0 ? "#1d4ed8" : "#64748b",
              }}
            >
              {confirmedCount} confirmed
            </span>
            {!isExpanded && unconfirmedInitialBills.length > 0 && !isTransfers && (
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  padding: "2px 8px",
                  borderRadius: "12px",
                  background: "#fef3c7",
                  color: "#92400e",
                }}
              >
                {unconfirmedInitialBills.length} to confirm
              </span>
            )}
            {!isExpanded && outOfSyncBills.length > 0 && (
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  padding: "2px 8px",
                  borderRadius: "12px",
                  background: "#fee2e2",
                  color: "#b91c1c",
                }}
              >
                {outOfSyncBills.length} out of sync
              </span>
            )}
            {isTransfers && (
              <span
                className="taxes-bills-transfers-pill"
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  padding: "2px 8px",
                  borderRadius: "12px",
                  background: "#f0fdf4",
                  color: "#166534",
                  border: "1px solid #bbf7d0",
                }}
              >
                Transfers mode: compares actual against tax pot
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {isExpanded && !isTransfers && canEditCorpTax && hasInitialPeriod && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowInitialTaxModal(true);
                }}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: unconfirmedInitialBills.length > 0 ? "1px solid #d97706" : "1px solid #cbd5e1",
                  background: unconfirmedInitialBills.length > 0 ? "#fef3c7" : "#ffffff",
                  color: unconfirmedInitialBills.length > 0 ? "#92400e" : "#334155",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Initial tax estimates
              </button>
            )}
            {isExpanded && outOfSyncBills.length > 0 && canEditCorpTax && schemaReady && (
              <button
                type="button"
                disabled={reapplyingType === taxType}
                onClick={(e) => {
                  e.stopPropagation();
                  handleReapplyTaxBills(taxType);
                }}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid #f59e0b",
                  background: "#fffbeb",
                  color: "#92400e",
                  fontSize: "11.5px",
                  fontWeight: 700,
                  cursor: reapplyingType === taxType ? "not-allowed" : "pointer",
                }}
              >
                {reapplyingType === taxType ? "Re-applying..." : "Re-apply to cash"}
              </button>
            )}
            {isExpanded && isVat && allBills.length > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowAllVatBillFys((prev) => !prev);
                }}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {showAllVatBillFys ? "Show current financial year only" : "Show all periods"}
              </button>
            )}
            <span
              style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "2px 9px",
                borderRadius: "999px",
                background: "#eff6ff",
                color: "#0047AB",
                border: "1px solid #bfdbfe",
              }}
            >
              {isExpanded ? "Hide" : "Show"}
            </span>
          </div>
        </div>

        {isExpanded && (
          <>
        {!schemaReady && isSysAdmin && (
          <div style={{ padding: "10px 16px", background: "#fffbeb", borderBottom: "1px solid #fde68a", fontSize: "12px", color: "#92400e" }}>
            Migration 0044 (`pulse_tax_bills`) is not yet applied in the database. Apply migration 0044 before saving actual bills.
          </div>
        )}

        {unconfirmedInitialBills.length > 0 && !isTransfers && (
          <div style={{ padding: "8px 16px", background: "#fffbeb", borderBottom: "1px solid #fde68a", fontSize: "12px", color: "#92400e", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
            <span>
              {unconfirmedInitialBills.length} initial {isVat ? "VAT" : "Corporation Tax"} period{unconfirmedInitialBills.length > 1 ? "s need" : " needs"} confirmation with an actual bill or best estimate.
            </span>
            {canEditCorpTax && (
              <button
                type="button"
                onClick={() => setShowInitialTaxModal(true)}
                style={{
                  padding: "3px 9px",
                  borderRadius: "5px",
                  border: "1px solid #d97706",
                  background: "#ffffff",
                  color: "#92400e",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Review initial estimates
              </button>
            )}
          </div>
        )}

        {overriddenBills.length > 0 && (
          <div style={{ padding: "8px 16px", background: "#fffbeb", borderBottom: "1px solid #fde68a", fontSize: "12px", color: "#92400e" }}>
            One or more months have manual or reconciled cashflow overrides that take precedence. Use Re-apply to cash if you want the confirmed bill schedule to overwrite them.
          </div>
        )}

        <div className={isPortal ? "portal-desktop-table" : undefined} style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
            <thead>
              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                <th style={{ padding: "8px 12px", textAlign: "left", fontWeight: 700 }}>Period</th>
                <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700 }}>Due / schedule</th>
                <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>Modelled</th>
                <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>Actual bill</th>
                <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>Variance</th>
                {!isVat && (
                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>Effective rate</th>
                )}
                {isTransfers && (
                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700 }}>Pot variance</th>
                )}
                <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700 }}>Status</th>
                {canEditCorpTax && (
                  <th style={{ padding: "8px 12px", textAlign: "right", fontWeight: 700 }}>Action</th>
                )}
              </tr>
            </thead>
            <tbody>
              {visibleBills.length === 0 ? (
                <tr>
                  <td colSpan={canEditCorpTax ? 8 : 7} style={{ padding: "16px", textAlign: "center", color: "#64748b" }}>
                    No tax periods available for this selection.
                  </td>
                </tr>
              ) : (
                visibleBills.map((b, idx) => {
                  const ex = b.existingBill;
                  const statusLabel = !ex
                    ? b.needsInitialConfirmation
                      ? "Needs confirmation"
                      : "Modelled"
                    : ex.status === "paid"
                      ? "Paid"
                      : "Confirmed";
                  const schedSummary = formatBillScheduleSummary_(b, horizonMonths);
                  const varNeg = typeof b.variance === "number" && b.variance > 0.005;
                  const varPos = typeof b.variance === "number" && b.variance < -0.005;

                  return (
                    <tr
                      key={`${b.taxType}_${b.periodKey}`}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        background: ex ? "#f8fbff" : idx % 2 === 1 ? "#fafafa" : "#ffffff",
                      }}
                    >
                      <td style={{ padding: "8px 12px", fontWeight: 600, color: "#0f172a" }}>
                        <div>{b.periodLabel}</div>
                        {ex?.reference && (
                          <div style={{ fontSize: "10.5px", color: "#64748b", fontWeight: 500 }}>
                            Ref: {ex.reference}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "8px 10px", color: "#334155" }}>
                        <div>{schedSummary}</div>
                        {ex?.cashflowMode === "transfers_rebalance" && Array.isArray(ex.rebalanceSchedule) && ex.rebalanceSchedule.length > 0 && (
                          <div style={{ fontSize: "10.5px", color: "#1d4ed8" }}>
                            Rebalance: {ex.rebalanceSchedule.map((r) => `${r.payment_ym}: ${formatMoney(r.amount)}`).join(", ")}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#334155" }}>
                        {b.isPlaceholder && (b.modelledAmount === null || b.modelledAmount === undefined) ? (
                          <span style={{ fontSize: "11px", padding: "2px 6px", borderRadius: "4px", background: "#fef3c7", color: "#92400e", fontWeight: 600 }}>
                            Not confirmed
                          </span>
                        ) : b.modelledAmount !== null && b.modelledAmount !== undefined ? (
                          <div style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-end", gap: "2px" }}>
                            <span>{formatMoney(b.modelledAmount)}</span>
                            {b.needsInitialConfirmation && (
                              <span style={{ fontSize: "10px", color: "#92400e", fontWeight: 600 }}>
                                {b.initialTaxStatus === "estimated" ? "Auto-estimate" : "Unconfirmed"}
                              </span>
                            )}
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: ex ? 700 : 500, color: ex ? "#0047AB" : "#94a3b8" }}>
                        {ex ? formatMoney(ex.actualAmount) : "Modelled"}
                      </td>
                      <td
                        style={{
                          padding: "8px 10px",
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          fontWeight: ex ? 600 : 400,
                          color: varNeg ? "#dc2626" : varPos ? "#15803d" : "#64748b",
                        }}
                      >
                        {ex && b.variance !== null ? (
                          <>
                            {b.variance > 0 ? "+" : ""}
                            {formatMoney(b.variance)}
                            {b.variancePct !== null && (
                              <span style={{ fontSize: "10.5px", marginLeft: "4px", opacity: 0.85 }}>
                                ({b.variancePct > 0 ? "+" : ""}{b.variancePct.toFixed(1)}%)
                              </span>
                            )}
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      {!isVat && (
                        <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#334155" }}>
                          {ex && b.impliedEffectiveRatePct !== null && b.impliedEffectiveRatePct !== undefined
                            ? `${b.impliedEffectiveRatePct.toFixed(1)}%`
                            : "—"}
                        </td>
                      )}
                      {isTransfers && (
                        <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#334155" }}>
                          {ex && b.potVariance !== null && b.potVariance !== undefined
                            ? `${b.potVariance > 0 ? "+" : ""}${formatMoney(b.potVariance)}`
                            : "—"}
                        </td>
                      )}
                      <td style={{ padding: "8px 10px" }}>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                          <span
                            style={{
                              fontSize: "11px",
                              fontWeight: 700,
                              padding: "2px 8px",
                              borderRadius: "10px",
                              background:
                                statusLabel === "Paid"
                                  ? "#dcfce7"
                                  : statusLabel === "Confirmed"
                                    ? "#dbeafe"
                                    : statusLabel === "Needs confirmation"
                                      ? "#fef3c7"
                                      : "#f1f5f9",
                              color:
                                statusLabel === "Paid"
                                  ? "#166534"
                                  : statusLabel === "Confirmed"
                                    ? "#1d4ed8"
                                    : statusLabel === "Needs confirmation"
                                      ? "#92400e"
                                      : "#64748b",
                            }}
                          >
                            {statusLabel}
                          </span>
                          {b.syncStatus === "reconciled_override" && (
                            <span
                              style={{
                                fontSize: "10.5px",
                                fontWeight: 600,
                                padding: "2px 6px",
                                borderRadius: "6px",
                                background: "#fef3c7",
                                color: "#92400e",
                              }}
                            >
                              Cash overridden
                            </span>
                          )}
                          {b.syncStatus === "out_of_sync" && (
                            <span
                              style={{
                                fontSize: "10.5px",
                                fontWeight: 600,
                                padding: "2px 6px",
                                borderRadius: "6px",
                                background: "#fee2e2",
                                color: "#b91c1c",
                              }}
                            >
                              Out of sync
                            </span>
                          )}
                        </div>
                      </td>
                      {canEditCorpTax && (
                        <td style={{ padding: "8px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                          <button
                            type="button"
                            disabled={!schemaReady}
                            onClick={() => setTaxBillModalCtx(b)}
                            style={{
                              padding: "4px 10px",
                              borderRadius: "5px",
                              border: `1px solid ${ex ? "#cbd5e1" : "#0047AB"}`,
                              background: ex ? "#ffffff" : "#eff6ff",
                              color: ex ? "#0f172a" : "#0047AB",
                              fontSize: "11.5px",
                              fontWeight: 600,
                              cursor: schemaReady ? "pointer" : "not-allowed",
                            }}
                          >
                            {ex ? "Edit" : "Enter actual"}
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {isPortal && (
          <div className="portal-mobile-card-list" style={{ padding: "10px 12px", flexDirection: "column", gap: "8px" }}>
            {visibleBills.length === 0 ? (
              <div style={{ padding: "12px 6px", textAlign: "center", color: "#64748b", fontSize: "12.5px" }}>
                No tax periods available for this selection.
              </div>
            ) : (
              visibleBills.map((b) => {
                const ex = b.existingBill;
                const statusLabel = !ex
                  ? b.needsInitialConfirmation
                    ? "Needs confirmation"
                    : "Modelled"
                  : ex.status === "paid"
                    ? "Paid"
                    : "Confirmed";
                const schedSummary = formatBillScheduleSummary_(b, horizonMonths);
                const varNeg = typeof b.variance === "number" && b.variance > 0.005;
                const varPos = typeof b.variance === "number" && b.variance < -0.005;
                return (
                  <div
                    key={`m_${b.taxType}_${b.periodKey}`}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "5px",
                      padding: "10px 11px",
                      borderRadius: "8px",
                      border: ex ? "1px solid #bfdbfe" : "1px solid #e2e8f0",
                      background: ex ? "#f8fbff" : "#ffffff",
                      fontSize: "12px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <div style={{ fontWeight: 700, color: "#0f172a" }}>
                        {b.periodLabel}
                        {ex?.reference && (
                          <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 500, marginLeft: "6px" }}>
                            Ref: {ex.reference}
                          </span>
                        )}
                      </div>
                      <span
                        style={{
                          fontSize: "10.5px",
                          fontWeight: 700,
                          padding: "2px 7px",
                          borderRadius: "10px",
                          whiteSpace: "nowrap",
                          background:
                            statusLabel === "Paid"
                              ? "#dcfce7"
                              : statusLabel === "Confirmed"
                                ? "#dbeafe"
                                : statusLabel === "Needs confirmation"
                                  ? "#fef3c7"
                                  : "#f1f5f9",
                          color:
                            statusLabel === "Paid"
                              ? "#166534"
                              : statusLabel === "Confirmed"
                                ? "#1d4ed8"
                                : statusLabel === "Needs confirmation"
                                  ? "#92400e"
                                  : "#64748b",
                        }}
                      >
                        {statusLabel}
                      </span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", fontVariantNumeric: "tabular-nums" }}>
                      <span style={{ color: "#475569" }}>
                        Modelled: <strong>{b.modelledAmount !== null && b.modelledAmount !== undefined ? formatMoney(b.modelledAmount) : "—"}</strong>
                      </span>
                      <span style={{ color: ex ? "#0047AB" : "#94a3b8", fontWeight: 700 }}>
                        Actual: {ex ? formatMoney(ex.actualAmount) : "—"}
                      </span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", fontSize: "11px", color: "#64748b" }}>
                      <div style={{ minWidth: 0 }}>
                        <span>Due: {schedSummary}</span>
                        {ex && b.variance !== null && (
                          <span style={{ marginLeft: "6px", fontWeight: 600, color: varNeg ? "#dc2626" : varPos ? "#15803d" : "#64748b" }}>
                            ({b.variance > 0 ? "+" : ""}{formatMoney(b.variance)})
                          </span>
                        )}
                      </div>
                      {canEditCorpTax && (
                        <button
                          type="button"
                          disabled={!schemaReady}
                          onClick={() => setTaxBillModalCtx(b)}
                          style={{
                            padding: "3px 9px",
                            borderRadius: "5px",
                            border: `1px solid ${ex ? "#cbd5e1" : "#0047AB"}`,
                            background: ex ? "#ffffff" : "#eff6ff",
                            color: ex ? "#0f172a" : "#0047AB",
                            fontSize: "11px",
                            fontWeight: 600,
                            cursor: schemaReady ? "pointer" : "not-allowed",
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          }}
                        >
                          {ex ? "Edit" : "Enter actual"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
          </>
        )}
      </div>
    );
  };

  const renderTableColGroup = () => (
    <colgroup>
      <col className="taxes-sticky-col" style={{ width: "20%" }} />
      {currentFy.monthCols.map((m, mIdx) => (
        <col key={m.colIdx ?? `col_${mIdx}`} className="taxes-month-col" style={{ width: "6%" }} />
      ))}
      <col className="taxes-total-col" style={{ width: "8%" }} />
    </colgroup>
  );

  const renderMatrixHeader = () => {
    const hasStatuses = currentFyMonthStatuses.length > 0;
    return (
      <thead>
        <tr style={{ background: "#0047AB" }}>
          <th
            className="taxes-sticky-col"
            aria-label="Line item"
            style={{
              padding: "9px 12px",
              textAlign: "left",
              fontWeight: 700,
              color: "#ffffff",
              position: "sticky",
              left: 0,
              zIndex: 3,
              background: "#0047AB",
              borderRight: "1px solid rgba(255,255,255,0.16)",
              whiteSpace: "normal",
              lineHeight: 1.3,
            }}
          />
          {currentFy.monthCols.map((m, mIdx) => (
            <th
              key={m.colIdx ?? `${m.label}_${mIdx}`}
              style={{
                padding: "9px 4px",
                fontWeight: 700,
                color: "#ffffff",
                whiteSpace: "nowrap",
              }}
            >
              {m.label}
            </th>
          ))}
          <th
            style={{
              padding: "9px 10px",
              fontWeight: 800,
              color: "#ffffff",
              background: "#003d94",
              whiteSpace: "nowrap",
              borderLeft: "1px solid rgba(255,255,255,0.22)",
            }}
          >
            {currentFy.totalHeaderLabel || `${currentFy.label} total`}
          </th>
        </tr>
        {hasStatuses && (
          <tr style={{ borderBottom: "1px solid #e2e8f0" }}>
            <th
              className="taxes-sticky-col"
              aria-label="Status"
              style={{
                padding: "4px 12px",
                textAlign: "left",
                fontSize: "10.5px",
                fontWeight: 600,
                color: "#64748b",
                position: "sticky",
                left: 0,
                zIndex: 2,
                background: "#ffffff",
                borderRight: "1px solid #e2e8f0",
              }}
            />
            {currentFy.monthCols.map((m, mIdx) => {
              const isAct = String(currentFyMonthStatuses[mIdx] || "").trim().toLowerCase() === "actual";
              return (
                <th
                  key={`st_${m.colIdx ?? mIdx}`}
                  style={{
                    padding: "4px 4px",
                    fontSize: "10.5px",
                    fontWeight: isAct ? 600 : 400,
                    fontStyle: isAct ? "normal" : "italic",
                    color: isAct ? "#0047AB" : "#64748b",
                    background: isAct ? "#f4f7fa" : "#ffffff",
                    whiteSpace: "nowrap",
                  }}
                >
                  {isAct ? "Actual" : "Forecast"}
                </th>
              );
            })}
            <th
              style={{
                padding: "4px 10px",
                fontSize: "10.5px",
                fontWeight: 600,
                color: "#64748b",
                background: "rgba(0, 71, 171, 0.04)",
                borderLeft: "1px solid #e2e8f0",
                whiteSpace: "nowrap",
              }}
            >
              Total
            </th>
          </tr>
        )}
      </thead>
    );
  };

  const renderVatTable = (section, keyPrefix = "primary") => {
    const returnTotals = section.vatReturnTotalsByFy?.[currentFy.id] || {
      groups: [],
      isFullyAlignedFy: false,
      fyReturnSum: null,
    };
    const sectionTitle = formatPulseVatSectionTitle(section, {
      canManageTaxes,
      isAlternativeScheme: keyPrefix === "other",
    });
    const isCollapsible = Boolean(canManageTaxes && keyPrefix === "primary" && section.key === "total");
    const isExpanded = !isCollapsible || showVatTotalSection;
    const totalRowObj = section.rows?.find((r) => r?.isTotalRow) || section.rows?.[section.rows.length - 1] || null;
    const collapsedFyTotal = totalRowObj?.fyData?.[currentFy.id]?.total;

    return (
      <div
        key={`${keyPrefix}_${section.key}`}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          overflow: "hidden",
          marginBottom: "18px",
        }}
      >
        {/* Card section header */}
        <div
          role={isCollapsible ? "button" : undefined}
          tabIndex={isCollapsible ? 0 : undefined}
          aria-expanded={isCollapsible ? isExpanded : undefined}
          onClick={isCollapsible ? () => setShowVatTotalSection((prev) => !prev) : undefined}
          onKeyDown={isCollapsible ? (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setShowVatTotalSection((prev) => !prev);
            }
          } : undefined}
          style={{
            padding: "10px 16px",
            background: isCollapsible ? "#f8fafc" : "#ffffff",
            borderBottom: isExpanded ? "1px solid #e2e8f0" : "none",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            cursor: isCollapsible ? "pointer" : "default",
            userSelect: isCollapsible ? "none" : "auto",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {isCollapsible && (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="#475569"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 0.15s ease", flexShrink: 0 }}
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
            )}
            <h3 style={{ margin: 0, fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>
              {sectionTitle}
            </h3>
          </div>
          {isCollapsible && (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {!isExpanded && Number.isFinite(Number(collapsedFyTotal)) && (
                <span style={{ fontSize: "11.5px", color: "#64748b", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                  {currentFy.label} total: {formatMoney(Number(collapsedFyTotal))}
                </span>
              )}
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  padding: "2px 9px",
                  borderRadius: "999px",
                  background: "#eff6ff",
                  color: "#0047AB",
                  border: "1px solid #bfdbfe",
                }}
              >
                {isExpanded ? "Hide" : "Show"}
              </span>
            </div>
          )}
        </div>

        {/* Responsive monthly matrix table */}
        {isExpanded && (
        <div className="taxes-vat-scroll" style={{ overflowX: "auto" }}>
          <table
            className="taxes-matrix-table"
            data-sum-currency={currencySymbol}
            data-sum-thousands={thousandsSeparator}
            data-sum-decimals="2"
            style={{ width: "100%", minWidth: "1040px", tableLayout: "fixed", borderCollapse: "collapse", fontSize: "11.5px", textAlign: "right" }}
          >
            {renderTableColGroup()}
            {renderMatrixHeader()}

            <tbody>
              {section.rows.map((row, rIdx) => {
                const fyRow = row.fyData?.[currentFy.id] || { months: [], total: 0, isError: false };
                const isTotal = Boolean(row.isTotalRow);
                const rowBg = isTotal ? "#f8fafc" : "#ffffff";
                const rawDisplayLabel = formatPulseTaxRowLabel(row.label, { isPassThroughMode });
                const displayLabel = isMobileLabels ? formatConciseMobileTaxLabel(rawDisplayLabel) : rawDisplayLabel;

                return (
                  <tr
                    key={`${row.label}_${row.sheetRow || rIdx}`}
                    style={{
                      background: rowBg,
                      borderTop: isTotal ? "1.5px solid #cbd5e1" : "none",
                      borderBottom: isTotal ? "1.5px solid #cbd5e1" : "1px solid #f1f5f9",
                    }}
                  >
                    <td
                      className="taxes-sticky-col"
                      style={{
                        padding: "8px 12px",
                        textAlign: "left",
                        fontWeight: isTotal ? 700 : 500,
                        color: isTotal ? "#0f172a" : "#334155",
                        position: "sticky",
                        left: 0,
                        zIndex: 1,
                        background: rowBg,
                        borderRight: "1px solid #e2e8f0",
                        whiteSpace: "normal",
                        lineHeight: 1.3,
                      }}
                    >
                      <span>{displayLabel}</span>
                    </td>

                    {fyRow.months.map((m, mIdx) => {
                      const isZero = !m.isError && Math.abs(m.value) < 0.005;
                      const isNeg = !m.isError && m.value < -0.005;
                      const isAct = String(currentFyMonthStatuses[mIdx] || "").trim().toLowerCase() === "actual";
                      return (
                        <td
                          key={m.colIdx ?? mIdx}
                          data-sum-key={!m.isError ? `vat:${section.key}:${currentFy.id}:${row.sheetRow || rIdx}:${m.colIdx ?? mIdx}` : undefined}
                          data-sum-value={!m.isError ? m.value : undefined}
                          style={{
                            padding: "8px 4px",
                            fontSize: "11px",
                            fontWeight: isTotal ? 700 : 500,
                            background: isTotal ? undefined : (isAct ? "#f4f7fa" : undefined),
                            color: m.isError
                              ? "#b91c1c"
                              : isNeg
                                ? "#dc2626"
                                : isZero
                                  ? "#94a3b8"
                                  : "#0f172a",
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {m.isError ? "Error" : formatMoney(m.value)}
                        </td>
                      );
                    })}

                    <td
                      data-sum-key={!fyRow.isError ? `vat_tot:${section.key}:${currentFy.id}:${row.sheetRow || rIdx}` : undefined}
                      data-sum-value={!fyRow.isError ? fyRow.total : undefined}
                      style={{
                        padding: "8px 10px",
                        fontSize: "11.5px",
                        fontWeight: isTotal ? 800 : 700,
                        background: isTotal ? "rgba(0, 71, 171, 0.08)" : "rgba(0, 71, 171, 0.04)",
                        color: fyRow.isError
                          ? "#b91c1c"
                          : fyRow.total < -0.005
                            ? "#dc2626"
                            : "#0047AB",
                        borderLeft: "1px solid #e2e8f0",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {fyRow.isError ? "Error" : formatMoney(fyRow.total)}
                    </td>
                  </tr>
                );
              })}

              {/* VAT return totals row directly under VAT owed to HMRC */}
              <tr
                style={{
                  background: "#f0f6ff",
                  borderTop: "1.5px solid #bfdbfe",
                }}
              >
                <td
                  className="taxes-sticky-col"
                  style={{
                    padding: "9px 12px",
                    textAlign: "left",
                    fontWeight: 700,
                    color: "#0047AB",
                    position: "sticky",
                    left: 0,
                    zIndex: 1,
                    background: "#f0f6ff",
                    borderRight: "1px solid #bfdbfe",
                    whiteSpace: "normal",
                    lineHeight: 1.3,
                  }}
                >
                  <div>VAT return totals</div>
                  <div style={{ fontSize: "10.5px", fontWeight: 500, color: "#475569", marginTop: "1px" }}>
                    3-month VAT periods
                  </div>
                </td>

                {returnTotals.groups.map((grp) => {
                  const isNeg = grp.total < -0.005;
                  const isZero = Math.abs(grp.total) < 0.005;
                  const isPartial = grp.includedCount < 3;
                  const tooltipText = isPartial
                    ? `${grp.periodLabel}: includes ${grp.includedMonths.join(", ")} (${grp.includedCount} of 3 months available in forecast range)`
                    : `${grp.periodLabel}: ${grp.includedMonths.join(", ")}`;
                  const grpPeriodKey =
                    typeof grp.periodStartAbs === "number" && typeof grp.periodEndAbs === "number"
                      ? `${absMonthToYm_(grp.periodStartAbs)}..${absMonthToYm_(grp.periodEndAbs)}`
                      : "";
                  const matchedBill =
                    keyPrefix === "primary" && grpPeriodKey
                      ? (vatData?.taxBills?.vatBills || []).find((b) => b.periodKey === grpPeriodKey)
                      : null;

                  return (
                    <td
                      key={grp.key}
                      colSpan={grp.colSpan}
                      title={tooltipText}
                      data-sum-key={`vat_ret:${section.key}:${currentFy.id}:${grp.key}`}
                      data-sum-value={grp.total}
                      style={{
                        padding: "9px 4px",
                        textAlign: "center",
                        borderLeft: "1px solid #dbeafe",
                        borderRight: "1px solid #dbeafe",
                        background: "#f0f6ff",
                        verticalAlign: "middle",
                      }}
                    >
                      <div
                        style={{
                          fontSize: "10.5px",
                          fontWeight: 600,
                          color: "#475569",
                          marginBottom: "2px",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {grp.periodLabel}
                        {isPartial && (
                          <span style={{ color: "#b45309", marginLeft: "4px" }}>
                            ({grp.includedCount}/3 mo)
                          </span>
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: "12.5px",
                          fontWeight: 800,
                          color: isNeg ? "#15803d" : isZero ? "#64748b" : "#0047AB",
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatMoney(grp.total)}
                      </div>
                      {canManageTaxes && matchedBill?.existingBill && (
                        <div style={{ marginTop: "3px" }}>
                          <button
                            type="button"
                            onClick={() => setTaxBillModalCtx(matchedBill)}
                            title="Click to edit confirmed actual VAT bill"
                            style={{
                              padding: "1px 6px",
                              borderRadius: "8px",
                              border: "1px solid #93c5fd",
                              background: "#dbeafe",
                              color: "#1d4ed8",
                              fontSize: "10px",
                              fontWeight: 700,
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            Actual: {formatMoney(matchedBill.existingBill.actualAmount)}
                          </button>
                        </div>
                      )}
                    </td>
                  );
                })}

                <td
                  data-sum-key={returnTotals.fyReturnSum !== null ? `vat_ret_fy:${section.key}:${currentFy.id}` : undefined}
                  data-sum-value={returnTotals.fyReturnSum !== null ? returnTotals.fyReturnSum : undefined}
                  title={
                    returnTotals.isFullyAlignedFy
                      ? `Sum of ${currentFy.label} VAT returns`
                      : "VAT quarters span financial year boundaries"
                  }
                  style={{
                    padding: "9px 10px",
                    fontSize: "12px",
                    fontWeight: 800,
                    color:
                      returnTotals.fyReturnSum !== null && returnTotals.fyReturnSum < -0.005
                        ? "#15803d"
                        : "#0047AB",
                    background: "rgba(0, 71, 171, 0.08)",
                    borderLeft: "1px solid #bfdbfe",
                    fontVariantNumeric: "tabular-nums",
                    whiteSpace: "nowrap",
                    textAlign: returnTotals.fyReturnSum !== null ? "right" : "center",
                  }}
                >
                  {returnTotals.fyReturnSum !== null ? formatMoney(returnTotals.fyReturnSum) : "—"}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        )}
      </div>
    );
  };

  const renderUnifiedCorpTaxCard = () => {
    const fyId = currentFy?.id || "fy1";
    const unified =
      vatData?.corpTax?.unifiedByFy?.[fyId] ||
      vatData?.corpTax?.unifiedByFy?.[currentFy?.fyStartYm] ||
      null;
    if (!unified) return null;

    const currentSavedSetting = resolveFyCorpTaxSetting(vatData?.corpTax?.config, {
      fyStartYm: currentFy?.fyStartYm || unified.fyStartYm || "",
      fyId,
    });
    const parsedAssoc = parseInt(String(ctAssocDraft ?? "0").trim(), 10);
    const parsedManual = parseFloat(String(ctManualRateDraft ?? "").trim());
    const assocValid = Number.isInteger(parsedAssoc) && parsedAssoc >= 0 && parsedAssoc <= 50;
    const manualValid =
      ctRateModeDraft !== "manual" ||
      (Number.isFinite(parsedManual) && parsedManual >= 0 && parsedManual <= 100);
    const isDirty =
      assocValid &&
      manualValid &&
      (ctRateModeDraft !== currentSavedSetting.rateMode ||
        parsedAssoc !== Number(currentSavedSetting.associatedCompaniesCount ?? 0) ||
        (ctRateModeDraft === "manual" &&
          (currentSavedSetting.manualRatePct === null ||
            Math.abs(parsedManual - Number(currentSavedSetting.manualRatePct)) > 0.0001)));

    const rowsList = [
      {
        key: "op_profit",
        label: "Operating profit",
        months: unified.operatingProfitMonths || [],
        total: unified.operatingProfitTotal || 0,
        isPercent: false,
        isHighlight: false,
      },
      ...(unified.hasNonOpIncome
        ? [
          {
            key: "non_op_income",
            label: "Non-operating income",
            months: unified.nonOpIncomeMonths || [],
            total: unified.nonOpIncomeTotal || 0,
            isPercent: false,
            isHighlight: false,
          },
        ]
        : []),
      ...(unified.hasNonOpExpense
        ? [
          {
            key: "non_op_expense",
            label: "Non-operating expenses",
            months: (unified.nonOpExpenseMonths || []).map((v) => -(Number(v) || 0)),
            total: -(Number(unified.nonOpExpenseTotal) || 0),
            isPercent: false,
            isHighlight: false,
          },
        ]
        : []),
      ...(unified.hasDividendAdjustment && Array.isArray(unified.dividendsAsSalaryMonths)
        ? [
          {
            key: "div_add_back",
            label: "Dividends as salary (non-deductible)",
            months: unified.dividendsAsSalaryMonths || [],
            total: unified.dividendsAsSalaryTotal || 0,
            isPercent: false,
            isHighlight: false,
          },
        ]
        : []),
      ...(Array.isArray(unified.taxableProfitMonths)
        ? [
          {
            key: "taxable_profit",
            label: "Taxable profit",
            months: unified.taxableProfitMonths || [],
            total: unified.taxableProfitTotal || 0,
            isPercent: false,
            isHighlight: false,
          },
        ]
        : []),
      {
        key: "ct_modelled",
        label: "Corporation tax (modelled)",
        months: unified.modelledTaxMonths || [],
        total: unified.modelledTaxTotal || 0,
        isPercent: false,
        isHighlight: true,
      },
      ...(unified.hasActualBill && Array.isArray(unified.actualTaxMonths)
        ? [
          {
            key: "ct_actual",
            label: "Corporation tax (actual)",
            months: unified.actualTaxMonths || [],
            total: unified.actualTaxTotal || 0,
            isPercent: false,
            isHighlight: true,
          },
        ]
        : []),
      {
        key: "post_tax_profit",
        label: "Post-tax profit",
        months: unified.postTaxProfitMonths || [],
        total: unified.postTaxProfitTotal || 0,
        isPercent: false,
        isHighlight: true,
      },
      {
        key: "post_tax_pct",
        label: "Post-tax profit %",
        months: unified.postTaxProfitPctMonths || [],
        total: unified.postTaxProfitPctTotal || 0,
        isPercent: true,
        isHighlight: false,
      },
    ];

    return (
      <div
        key={`unified_ct_${fyId}`}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          overflow: "hidden",
          marginBottom: "18px",
        }}
      >
        <div
          style={{
            padding: "10px 16px",
            background: "#ffffff",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <h3 style={{ margin: 0, fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>
              Corporation tax liability ({currentFy.label})
            </h3>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: "12px",
                background: "#eff6ff",
                color: "#1d4ed8",
                border: "1px solid #bfdbfe",
              }}
            >
              Effective rate: {Number(unified.effectiveRatePct || 0).toFixed(1)}% ({formatRateBasisLabel(unified.rateBasis)})
            </span>
          </div>

          {canManageTaxes && (
            <>
              {isPortal && (
                <button
                  type="button"
                  className="taxes-ct-settings-toggle-mobile"
                  onClick={() => setCtMobileSettingsOpen((prev) => !prev)}
                  aria-expanded={ctMobileSettingsOpen}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: ctMobileSettingsOpen ? "#eff6ff" : "#ffffff",
                    color: ctMobileSettingsOpen ? "#0047AB" : "#334155",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {ctMobileSettingsOpen ? "Hide settings" : "Rate settings"}
                </button>
              )}
              <div
                className={isPortal ? (ctMobileSettingsOpen ? "taxes-ct-settings-controls is-open" : "taxes-ct-settings-controls") : undefined}
                style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}
              >
              <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <span>Tax mode:</span>
                <select
                  value={ctRateModeDraft}
                  disabled={savingCtConfig}
                  onChange={(e) => setCtRateModeDraft(e.target.value)}
                  aria-label="Corporation tax rate mode"
                  style={{
                    padding: "4px 8px",
                    borderRadius: "5px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    fontSize: "12px",
                    fontWeight: 600,
                    color: "#0f172a",
                  }}
                >
                  <option value="auto_uk">Auto (UK marginal relief 19%–25%)</option>
                  <option value="manual">Manual rate override</option>
                </select>
              </label>

              {ctRateModeDraft === "manual" && (
                <div style={{ display: "inline-flex", alignItems: "center", position: "relative" }}>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.1"
                    value={ctManualRateDraft}
                    disabled={savingCtConfig}
                    onChange={(e) => setCtManualRateDraft(e.target.value)}
                    aria-label="Manual corporation tax rate percent"
                    style={{
                      width: "76px",
                      padding: "4px 22px 4px 8px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12.5px",
                      fontWeight: 700,
                      color: "#0f172a",
                      textAlign: "right",
                      background: "#ffffff",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  />
                  <span
                    style={{
                      position: "absolute",
                      right: "7px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      color: "#64748b",
                      pointerEvents: "none",
                    }}
                  >
                    %
                  </span>
                </div>
              )}

              <label
                style={{
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "#475569",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
                title="Associated companies divide the £50k and £250k UK marginal relief thresholds by (N + 1)"
              >
                <span>Associated cos:</span>
                <input
                  type="number"
                  min="0"
                  max="50"
                  step="1"
                  value={ctAssocDraft}
                  disabled={savingCtConfig}
                  onChange={(e) => setCtAssocDraft(e.target.value)}
                  aria-label="Associated companies count"
                  style={{
                    width: "54px",
                    padding: "4px 6px",
                    borderRadius: "5px",
                    border: "1px solid #cbd5e1",
                    fontSize: "12.5px",
                    fontWeight: 700,
                    color: "#0f172a",
                    textAlign: "right",
                    background: "#ffffff",
                    fontVariantNumeric: "tabular-nums",
                  }}
                />
              </label>

              <button
                type="button"
                disabled={!isDirty || savingCtConfig}
                onClick={handleSaveCorpTaxConfig}
                style={{
                  padding: "5px 12px",
                  borderRadius: "5px",
                  border: "1px solid",
                  borderColor: isDirty && !savingCtConfig ? "#0047AB" : "#cbd5e1",
                  background: isDirty && !savingCtConfig ? "#0047AB" : "#f1f5f9",
                  color: isDirty && !savingCtConfig ? "#ffffff" : "#94a3b8",
                  fontSize: "12px",
                  fontWeight: 700,
                  cursor: isDirty && !savingCtConfig ? "pointer" : "not-allowed",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {savingCtConfig && <Spinner size={11} color="#64748b" />}
                <span>{savingCtConfig ? "Saving..." : "Save"}</span>
              </button>

              {ctConfigFeedback && (
                <span
                  style={{
                    fontSize: "12px",
                    fontWeight: 600,
                    color: ctConfigFeedback.type === "error" ? "#b91c1c" : "#15803d",
                  }}
                >
                  {ctConfigFeedback.message}
                </span>
              )}
              </div>
            </>
          )}
        </div>

        <div className="taxes-matrix-scroll" style={{ overflowX: "auto" }}>
          <table
            className="taxes-matrix-table"
            data-sum-currency={currencySymbol}
            data-sum-thousands={thousandsSeparator}
            data-sum-decimals="2"
            style={{ width: "100%", minWidth: "1040px", tableLayout: "fixed", borderCollapse: "collapse", fontSize: "11.5px", textAlign: "right" }}
          >
            {renderTableColGroup()}
            {renderMatrixHeader()}
            <tbody>
              {rowsList.map((row) => {
                const isPercent = row.isPercent;
                const isHighlight = row.isHighlight;
                const isDeepDiveRow = row.key === "ct_modelled" || row.key === "ct_actual";
                const taxKind = row.key === "ct_actual" ? "actual" : "modelled";
                const rowBg = isHighlight ? "#f8fafc" : "#ffffff";
                return (
                  <tr
                    key={row.key}
                    style={{
                      background: rowBg,
                      borderTop: isHighlight ? "1px solid #cbd5e1" : "none",
                      borderBottom: isHighlight ? "1px solid #cbd5e1" : "1px solid #f1f5f9",
                    }}
                  >
                    <td
                      className="taxes-sticky-col"
                      style={{
                        padding: "8px 12px",
                        textAlign: "left",
                        fontWeight: isHighlight ? 700 : 500,
                        fontStyle: isPercent ? "italic" : "normal",
                        color: isPercent ? "#475569" : isHighlight ? "#0f172a" : "#334155",
                        position: "sticky",
                        left: 0,
                        zIndex: 1,
                        background: rowBg,
                        borderRight: "1px solid #e2e8f0",
                      }}
                    >
                      {isMobileLabels ? formatConciseMobileTaxLabel(row.label) : row.label}
                    </td>
                    {currentFy.monthCols.map((m, mIdx) => {
                      const val = Number(row.months?.[mIdx]) || 0;
                      const thresh = isPercent ? 0.0005 : 0.005;
                      const isZero = Math.abs(val) < thresh;
                      const isNeg = val < -thresh;
                      const isAct = String(currentFyMonthStatuses[mIdx] || "").trim().toLowerCase() === "actual";
                      return (
                        <td
                          key={m.colIdx ?? mIdx}
                          data-sum-key={`uct:${fyId}:${row.key}:${m.colIdx ?? mIdx}`}
                          data-sum-value={isPercent ? val * 100 : val}
                          data-sum-unit={isPercent ? "percent" : undefined}
                          data-sum-decimals={isPercent ? "1" : undefined}
                          role={isDeepDiveRow ? "button" : undefined}
                          tabIndex={isDeepDiveRow ? 0 : undefined}
                          title={isDeepDiveRow ? "Click to inspect corporation tax breakdown" : undefined}
                          onClick={
                            isDeepDiveRow
                              ? (e) => handleOpenCorpTaxPopover(e, { bop: unified, monthIndex: mIdx, periodLabel: m.label, taxKind })
                              : undefined
                          }
                          onKeyDown={
                            isDeepDiveRow
                              ? (e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  handleOpenCorpTaxPopover(e, { bop: unified, monthIndex: mIdx, periodLabel: m.label, taxKind });
                                }
                              }
                              : undefined
                          }
                          style={{
                            padding: "8px 4px",
                            fontSize: "11px",
                            fontWeight: isHighlight ? 700 : 500,
                            fontStyle: isPercent ? "italic" : "normal",
                            background: isHighlight ? undefined : (isAct ? "#f4f7fa" : undefined),
                            color: isNeg ? "#dc2626" : isZero ? "#94a3b8" : isPercent ? "#475569" : isDeepDiveRow ? "#0047AB" : "#0f172a",
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                            cursor: isDeepDiveRow ? "pointer" : "default",
                            textDecoration: isDeepDiveRow && !isZero ? "underline" : "none",
                            textDecorationStyle: isDeepDiveRow ? "dotted" : undefined,
                            textDecorationColor: isDeepDiveRow ? "rgba(0, 71, 171, 0.35)" : undefined,
                            textUnderlineOffset: isDeepDiveRow ? "2px" : undefined,
                          }}
                        >
                          {isPercent ? formatPercent(val) : formatMoney(val)}
                        </td>
                      );
                    })}
                    <td
                      data-sum-key={`uct_tot:${fyId}:${row.key}`}
                      data-sum-value={isPercent ? (Number(row.total) || 0) * 100 : Number(row.total) || 0}
                      data-sum-unit={isPercent ? "percent" : undefined}
                      data-sum-decimals={isPercent ? "1" : undefined}
                      role={isDeepDiveRow ? "button" : undefined}
                      tabIndex={isDeepDiveRow ? 0 : undefined}
                      title={isDeepDiveRow ? "Click to inspect full year corporation tax breakdown" : undefined}
                      onClick={
                        isDeepDiveRow
                          ? (e) => handleOpenCorpTaxPopover(e, { bop: unified, monthIndex: -1, periodLabel: currentFy.totalHeaderLabel || currentFy.label, taxKind })
                          : undefined
                      }
                      onKeyDown={
                        isDeepDiveRow
                          ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              handleOpenCorpTaxPopover(e, { bop: unified, monthIndex: -1, periodLabel: currentFy.totalHeaderLabel || currentFy.label, taxKind });
                            }
                          }
                          : undefined
                      }
                      style={{
                        padding: "8px 10px",
                        fontSize: "11.5px",
                        fontWeight: isHighlight ? 800 : 700,
                        fontStyle: isPercent ? "italic" : "normal",
                        background: isHighlight ? "rgba(0, 71, 171, 0.08)" : "rgba(0, 71, 171, 0.04)",
                        color: Number(row.total) < (isPercent ? -0.0005 : -0.005) ? "#dc2626" : isPercent ? "#334155" : "#0047AB",
                        borderLeft: "1px solid #e2e8f0",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                        cursor: isDeepDiveRow ? "pointer" : "default",
                        textDecoration: isDeepDiveRow ? "underline" : "none",
                        textDecorationStyle: isDeepDiveRow ? "dotted" : undefined,
                        textDecorationColor: isDeepDiveRow ? "rgba(0, 71, 171, 0.4)" : undefined,
                        textUnderlineOffset: isDeepDiveRow ? "2px" : undefined,
                      }}
                    >
                      {isPercent ? formatPercent(row.total) : formatMoney(row.total)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const renderCorpTaxSection = (section, customTitle = null) => {
    const fyId = currentFy.id;
    const rateInfo = section.ratesByFy?.[fyId] || {};
    const savedPct = rateInfo.pct !== null && rateInfo.pct !== undefined ? rateInfo.pct : null;
    const draftKey = `${section.key}_${fyId}`;
    const draftStr = rateDrafts[draftKey] ?? (savedPct !== null ? String(savedPct) : "");
    const parsedDraft = parseFloat(String(draftStr).trim());
    const isValidDraft = Number.isFinite(parsedDraft) && parsedDraft >= 0 && parsedDraft <= 100;
    const isDirty = isValidDraft && (savedPct === null || Math.abs(parsedDraft - savedPct) > 0.0001);
    const isSaving = savingSection === section.key;
    const feedback = saveFeedback[section.key];
    const unified =
      vatData?.corpTax?.unifiedByFy?.[fyId] ||
      vatData?.corpTax?.unifiedByFy?.[currentFy?.fyStartYm] ||
      null;

    return (
      <div
        key={`corp_tax_${section.key}`}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          overflow: "hidden",
          marginBottom: "18px",
        }}
      >
        {/* Card header with per-FY rate editor */}
        <div
          style={{
            padding: "10px 16px",
            background: "#ffffff",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <h3 style={{ margin: 0, fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>
              {customTitle || section.title}
            </h3>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {section.key === "cashflow" && unified && canEditCorpTax && (
              <button
                type="button"
                onClick={() =>
                  setRateDrafts((prev) => ({
                    ...prev,
                    [draftKey]: String(unified.effectiveRatePct ?? 0),
                  }))
                }
                style={{
                  padding: "4px 9px",
                  borderRadius: "5px",
                  border: "1px solid #bfdbfe",
                  background: "#eff6ff",
                  color: "#1d4ed8",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Match modelled rate ({Number(unified.effectiveRatePct || 0).toFixed(1)}%)
              </button>
            )}
            <span style={{ fontSize: "12.5px", fontWeight: 600, color: "#475569" }}>
              {section.key === "cashflow" && vatData?.isTransfersMode ? `Transfer set-aside (${currentFy.label}):` : `Rate (${currentFy.label}):`}
            </span>

            {canEditCorpTax ? (
              <>
                <div style={{ display: "inline-flex", alignItems: "center", position: "relative" }}>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.1"
                    value={draftStr}
                    disabled={isSaving}
                    onChange={(e) => {
                      const val = e.target.value;
                      setRateDrafts((prev) => ({ ...prev, [draftKey]: val }));
                      if (saveFeedback[section.key]) {
                        setSaveFeedback((prev) => {
                          const next = { ...prev };
                          delete next[section.key];
                          return next;
                        });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && isDirty && !isSaving) {
                        e.preventDefault();
                        handleSaveCorpTaxRate(section);
                      }
                    }}
                    aria-label={`${section.title} rate for ${currentFy.label}`}
                    style={{
                      width: "78px",
                      padding: "4px 22px 4px 8px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      fontWeight: 700,
                      color: "#0f172a",
                      textAlign: "right",
                      background: isSaving ? "#f1f5f9" : "#ffffff",
                      outline: "none",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  />
                  <span
                    style={{
                      position: "absolute",
                      right: "7px",
                      fontSize: "12px",
                      fontWeight: 600,
                      color: "#64748b",
                      pointerEvents: "none",
                    }}
                  >
                    %
                  </span>
                </div>

                <button
                  type="button"
                  disabled={!isDirty || isSaving}
                  onClick={() => handleSaveCorpTaxRate(section)}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "5px",
                    border: "1px solid",
                    borderColor: isDirty && !isSaving ? "#0047AB" : "#cbd5e1",
                    background: isDirty && !isSaving ? "#0047AB" : "#f1f5f9",
                    color: isDirty && !isSaving ? "#ffffff" : "#94a3b8",
                    fontSize: "12px",
                    fontWeight: 700,
                    cursor: isDirty && !isSaving ? "pointer" : "not-allowed",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  {isSaving && <Spinner size={11} color="#64748b" />}
                  <span>{isSaving ? "Saving..." : "Save"}</span>
                </button>
              </>
            ) : (
              <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                {rateInfo.isError
                  ? "Error"
                  : savedPct !== null
                    ? `${savedPct}%`
                    : "—"}
              </span>
            )}

            {feedback && (
              <span
                style={{
                  fontSize: "12px",
                  fontWeight: 600,
                  color: feedback.type === "error" ? "#b91c1c" : "#15803d",
                }}
              >
                {feedback.message}
              </span>
            )}
          </div>
        </div>

        {/* Monthly matrix table */}
        <div className="taxes-matrix-scroll" style={{ overflowX: "auto" }}>
          <table
            className="taxes-matrix-table"
            data-sum-currency={currencySymbol}
            data-sum-thousands={thousandsSeparator}
            data-sum-decimals="2"
            style={{ width: "100%", minWidth: "1040px", tableLayout: "fixed", borderCollapse: "collapse", fontSize: "11.5px", textAlign: "right" }}
          >
            {renderTableColGroup()}
            {renderMatrixHeader()}

            <tbody>
              {(section.key === "cashflow"
                ? (section.rows || []).filter((row, idx) =>
                  row?.sheetRow !== undefined && row?.sheetRow !== null
                    ? Number(row.sheetRow) === 57 || Number(row.sheetRow) === 58
                    : idx < 2
                )
                : (section.rows || [])
              ).map((row, rIdx, renderedRows) => {
                const fyRow = row.fyData?.[fyId] || { months: [], total: 0, isError: false };
                const isPercent = row.valueType === "percent";
                const isHighlight = Boolean(row.isHighlight);
                const isFyTotalOnly = Boolean(row.fyTotalOnly);
                const isFirstFyTotalOnly = isFyTotalOnly && !renderedRows[rIdx - 1]?.fyTotalOnly;
                const rowBg = isHighlight ? "#f8fafc" : isFyTotalOnly ? "#f8fafc" : "#ffffff";
                let displayLabel = formatPulseTaxRowLabel(row.label, { isPassThroughMode });
                if (section.key === "cashflow") {
                  if (Number(row?.sheetRow) === 57 || (rIdx === 0 && /op\.?\s*profit/i.test(String(row?.label || "")))) {
                    displayLabel = "Taxable profit";
                  } else if (Number(row?.sheetRow) === 58 || (rIdx === 1 && /corporation\s+tax/i.test(String(row?.label || "")))) {
                    displayLabel = "Corporation tax transfer amount";
                  }
                }

                return (
                  <tr
                    key={`${row.label}_${row.sheetRow || rIdx}`}
                    style={{
                      background: rowBg,
                      borderTop: isFirstFyTotalOnly
                        ? "1.5px solid #cbd5e1"
                        : isHighlight
                          ? "1px solid #cbd5e1"
                          : "none",
                      borderBottom: isHighlight
                        ? "1px solid #cbd5e1"
                        : "1px solid #f1f5f9",
                    }}
                  >
                    <td
                      className="taxes-sticky-col"
                      style={{
                        padding: "8px 12px",
                        textAlign: "left",
                        fontWeight: isHighlight || row.isDifferenceRow ? 700 : 500,
                        fontStyle: isPercent ? "italic" : "normal",
                        color: isPercent
                          ? "#475569"
                          : isHighlight || row.isDifferenceRow
                            ? "#0f172a"
                            : "#334155",
                        position: "sticky",
                        left: 0,
                        zIndex: 1,
                        background: rowBg,
                        borderRight: "1px solid #e2e8f0",
                        whiteSpace: "normal",
                        lineHeight: 1.3,
                      }}
                    >
                      <span>{isMobileLabels ? formatConciseMobileTaxLabel(displayLabel) : displayLabel}</span>
                    </td>

                    {fyRow.months.map((m, mIdx) => {
                      const isAct = String(currentFyMonthStatuses[mIdx] || "").trim().toLowerCase() === "actual";
                      if (isFyTotalOnly || m.isBlank) {
                        return (
                          <td
                            key={m.colIdx ?? mIdx}
                            style={{
                              padding: "8px 4px",
                              fontSize: "11px",
                              color: "#cbd5e1",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {" "}
                          </td>
                        );
                      }
                      const threshold = isPercent ? 0.0005 : 0.005;
                      const isZero = !m.isError && Math.abs(m.value) < threshold;
                      const isNeg = !m.isError && m.value < -threshold;
                      return (
                        <td
                          key={m.colIdx ?? mIdx}
                          data-sum-key={!m.isError ? `ct:${section.key}:${fyId}:${row.sheetRow || rIdx}:${m.colIdx ?? mIdx}` : undefined}
                          data-sum-value={!m.isError ? (isPercent ? m.value * 100 : m.value) : undefined}
                          data-sum-unit={!m.isError && isPercent ? "percent" : undefined}
                          data-sum-decimals={!m.isError && isPercent ? "1" : undefined}
                          style={{
                            padding: "8px 4px",
                            fontSize: "11px",
                            fontWeight: isHighlight ? 700 : 500,
                            fontStyle: isPercent ? "italic" : "normal",
                            background: isHighlight || isFyTotalOnly ? undefined : (isAct ? "#f4f7fa" : undefined),
                            color: m.isError
                              ? "#b91c1c"
                              : isNeg
                                ? "#dc2626"
                                : isZero
                                  ? "#94a3b8"
                                  : isPercent
                                    ? "#475569"
                                    : "#0f172a",
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {m.isError
                            ? "Error"
                            : isPercent
                              ? formatPercent(m.value)
                              : formatMoney(m.value)}
                        </td>
                      );
                    })}

                    <td
                      data-sum-key={!fyRow.isError ? `ct_tot:${section.key}:${fyId}:${row.sheetRow || rIdx}` : undefined}
                      data-sum-value={!fyRow.isError ? (isPercent ? fyRow.total * 100 : fyRow.total) : undefined}
                      data-sum-unit={!fyRow.isError && isPercent ? "percent" : undefined}
                      data-sum-decimals={!fyRow.isError && isPercent ? "1" : undefined}
                      style={{
                        padding: "8px 10px",
                        fontSize: "11.5px",
                        fontWeight: isHighlight || row.isDifferenceRow ? 800 : 700,
                        fontStyle: isPercent ? "italic" : "normal",
                        background: isHighlight || isFyTotalOnly ? "rgba(0, 71, 171, 0.08)" : "rgba(0, 71, 171, 0.04)",
                        color: fyRow.isError
                          ? "#b91c1c"
                          : fyRow.total < (isPercent ? -0.0005 : -0.005)
                            ? "#dc2626"
                            : isPercent
                              ? "#334155"
                              : "#0047AB",
                        borderLeft: "1px solid #e2e8f0",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {fyRow.isError
                        ? "Error"
                        : isPercent
                          ? formatPercent(fyRow.total)
                          : formatMoney(fyRow.total)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const toolbarActionsJsx = effectiveClient ? (
    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
      <button
        type="button"
        className="refresh-btn no-click-spinner"
        onClick={() => effectiveClient && fetchVatData(effectiveClient, true)}
        disabled={loading || Boolean(savingSection)}
        title="Refresh data"
        aria-label="Refresh data"
        style={{
          background: "transparent",
          border: "none",
          cursor: loading || Boolean(savingSection) ? "not-allowed" : "pointer",
          padding: "6px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "#0047AB",
          borderRadius: "50%",
        }}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{
            animation: loading ? "spin 1s linear infinite" : "none",
          }}
        >
          <path d="M23 4v6h-6" />
          <path d="M1 20v-6h6" />
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
        </svg>
      </button>
      <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
        <button
          type="button"
          onClick={handleDownloadCsv}
          disabled={!vatData || !currentFy}
          title="Download CSV"
          aria-label="Download CSV"
          style={{
            background: "transparent",
            border: "none",
            cursor: !vatData || !currentFy ? "default" : "pointer",
            padding: "6px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: !vatData || !currentFy ? "#94a3b8" : "#0047AB",
            borderRadius: "50%",
          }}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </button>
      </span>
      <PortalHeaderMobileOverflow onDownloadCsv={handleDownloadCsv} csvDisabled={!vatData || !currentFy} />
    </div>
  ) : null;

  return (
    <div
      ref={taxesRootRef}
      className={isPortal ? "taxes-view-root is-portal-taxes" : "taxes-view-root is-portal-taxes pma-taxes-page-container"}
      style={
        isPortal
          ? { display: "flex", flexDirection: "column", gap: "1rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }
          : { maxWidth: "1400px", margin: "0 auto", padding: "20px 16px 110px", boxSizing: "border-box" }
      }
    >
      {/* ── HEADER BAR ── */}
      {isPortal ? (
        <div
          className="portal-page-header"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "0.25rem 0",
          }}
        >
          <div
            className="portal-title-row"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px 12px",
              width: "100%",
            }}
          >
            <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
              Taxes
            </h2>
            {toolbarActionsJsx}
          </div>
        </div>
      ) : (
        <div
          className="pma-host-header-card"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "16px",
            marginBottom: "16px",
            background: "#ffffff",
            padding: "16px 20px",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
            border: "1px solid #e2e8f0",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            {effectiveClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
              <button
                type="button"
                onClick={handleBackToClients}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  padding: "6px 12px",
                  fontSize: "16px",
                  color: "#475569",
                  lineHeight: 1,
                  boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span>Taxes</span>
                {effectiveClient && vatData && (
                  <PmaPortalVisibilityPill
                    clientId={getClientId(effectiveClient)}
                    clientName={effectiveClient.clientName || ""}
                    pageKey="taxes"
                    pageLabel="Taxes"
                    isVisibleInPortal={vatData?.showTaxesInPortal}
                    canManage={canManageTaxes}
                    onMadeVisible={() => {
                      setVatData((prev) => {
                        if (!prev) return prev;
                        const next = { ...prev, showTaxesInPortal: true };
                        const cid = getClientId(effectiveClient);
                        if (cid) {
                          invalidateAllTaxesCaches(cid);
                          setCachedClientData(cid, taxesCacheType, next);
                        }
                        return next;
                      });
                    }}
                  />
                )}
              </h1>
              {effectiveClient && (
                <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                  {effectiveClient.clientName}
                </div>
              )}
            </div>
          </div>

          <div
            data-pma-header-actions="true"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              flexWrap: "wrap",
              marginLeft: "auto",
            }}
          >
            {toolbarActionsJsx}
          </div>
        </div>
      )}

      {/* ── CLIENT SELECTOR (WHEN NO CLIENT SELECTED IN PMA) ── */}
      {!isPortal && !effectiveClient && !managedClient && (
        <EditClientSelector
          clients={allOutgoingsClients}
          onSelectClient={(c) => {
            setVatData(null);
            setError(null);
            setLoading(true);
            setShowOtherVatScheme(false);
            setSaveFeedback({});
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view taxes:"
        />
      )}

      {/* ── ERROR BANNER ── */}
      {effectiveClient && error && (
        <div
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            padding: "10px 14px",
            borderRadius: "6px",
            fontSize: "13px",
            marginBottom: "16px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{sanitizeSpreadsheetTerms(error)}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "14px" }}
            aria-label="Dismiss error"
          >
            ✕
          </button>
        </div>
      )}

      {/* ── SKELETON LOADING STATE ── */}
      {(effectiveClient || managedClient) && loading && !vatData && !error && (
        <PmaVatSkeleton />
      )}

      {/* ── MAIN TAXES CONTENT ── */}
      {effectiveClient && vatData && currentFy && (
        <>
          {/* ── 4 PULSE KPI CARDS ── */}
          {showKpis && kpiCards.length > 0 && (
            <div className="taxes-kpi-section" style={{ marginBottom: isPortal ? "2px" : "16px" }}>
              <div
                className="portal-kpi-grid"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                  gap: "12px",
                  width: "100%",
                }}
              >
                {kpiCards.map((card) => (
                  <PerformanceKpiCard key={card.key} card={card} />
                ))}
              </div>
            </div>
          )}

          {/* ── FINANCIAL YEAR & SETTINGS SUBBAR ── */}
          {fyConfigs.length > 0 && (
            <div
              className="portal-subbar-row"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "10px 14px",
                marginBottom: isPortal ? "2px" : "16px",
                width: "100%",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px 12px" }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                  <button
                    type="button"
                    onClick={() => setSelectedFyIdx((prev) => Math.max(0, prev - 1))}
                    disabled={selectedFyIdx <= 0}
                    aria-label="Previous financial year"
                    title="Previous financial year"
                    style={{
                      width: "26px",
                      height: "26px",
                      border: "none",
                      borderRadius: "4px",
                      background: "transparent",
                      color: selectedFyIdx > 0 ? "#0047AB" : "#94a3b8",
                      cursor: selectedFyIdx > 0 ? "pointer" : "default",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="15 18 9 12 15 6" />
                    </svg>
                  </button>
                  <select
                    value={selectedFyIdx}
                    onChange={(e) => setSelectedFyIdx(parseInt(e.target.value, 10))}
                    aria-label="Select financial year"
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "none",
                      background: "transparent",
                      fontSize: "12.5px",
                      fontWeight: 700,
                      color: "#0047AB",
                      cursor: "pointer",
                      outline: "none",
                    }}
                  >
                    {fyConfigs.map((fy, idx) => (
                      <option key={fy.id} value={idx}>
                        {fy.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setSelectedFyIdx((prev) => Math.min(maxFyIdx, prev + 1))}
                    disabled={selectedFyIdx >= maxFyIdx}
                    aria-label="Next financial year"
                    title="Next financial year"
                    style={{
                      width: "26px",
                      height: "26px",
                      border: "none",
                      borderRadius: "4px",
                      background: "transparent",
                      color: selectedFyIdx < maxFyIdx ? "#0047AB" : "#94a3b8",
                      cursor: selectedFyIdx < maxFyIdx ? "pointer" : "default",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="9 18 15 12 9 6" />
                    </svg>
                  </button>
                </div>
                {fyDateRangeLabel && (
                  <span style={{ fontSize: "12.5px", fontWeight: 600, color: "#64748b" }}>
                    {fyDateRangeLabel}
                  </span>
                )}
              </div>

              <div className="taxes-regime-pills-desktop" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                {vatData.vatScheme && (
                  <span
                    style={{
                      fontSize: "11.5px",
                      fontWeight: 700,
                      padding: "3px 10px",
                      borderRadius: "999px",
                      background: vatData.vatScheme === "Cash" ? "#f0fdf4" : "#eff6ff",
                      color: vatData.vatScheme === "Cash" ? "#166534" : "#0047AB",
                      border: `1px solid ${vatData.vatScheme === "Cash" ? "#bbf7d0" : "#bfdbfe"}`,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {vatData.vatScheme} VAT
                  </span>
                )}
                {vatData.vatQuarters && (
                  <span
                    style={{
                      fontSize: "11.5px",
                      fontWeight: 600,
                      padding: "3px 10px",
                      borderRadius: "999px",
                      background: "#f8fafc",
                      color: "#334155",
                      border: "1px solid #e2e8f0",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Quarters: {vatData.vatQuarters}
                  </span>
                )}
                {vatData.isTransfersMode && (
                  <span
                    style={{
                      fontSize: "11.5px",
                      fontWeight: 700,
                      padding: "3px 10px",
                      borderRadius: "999px",
                      background: "#fef3c7",
                      color: "#92400e",
                      border: "1px solid #fde68a",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Transfers mode
                  </span>
                )}
              </div>
              {isPortal && (
                <div className="taxes-regime-subtitle-mobile">
                  {[
                    vatData.vatScheme ? `${vatData.vatScheme} VAT` : "",
                    vatData.isTransfersMode ? "Transfers mode" : "",
                    vatData.vatQuarters ? `Quarters: ${vatData.vatQuarters}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              )}
            </div>
          )}

          {/* ── 1. VAT SECTION ── */}
          <div style={{ marginBottom: "28px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "10px", flexWrap: "wrap" }}>
              <h2 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                VAT
              </h2>

              {canManageTaxes && vatData.otherScheme && Array.isArray(vatData.otherSections) && vatData.otherSections.length > 0 && (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "7px",
                    fontSize: "12.5px",
                    fontWeight: 600,
                    color: "#334155",
                    cursor: "pointer",
                    userSelect: "none",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={showOtherVatScheme}
                    onChange={(e) => setShowOtherVatScheme(e.target.checked)}
                    style={{ width: "15px", height: "15px", accentColor: "#0047AB", cursor: "pointer" }}
                  />
                  <span>Show {vatData.otherScheme.toLowerCase()} scheme VAT calculations</span>
                </label>
              )}
            </div>

            <div className="portal-table-scroll-hint">
              Scroll sideways to view all months →
            </div>

            {/* Active scheme VAT tables */}
            {visibleVatSections.map((section) => renderVatTable(section, "primary"))}

            {/* Actual VAT bills & payment schedule */}
            {canManageTaxes && renderTaxBillsCard("vat")}

            {/* Other scheme VAT tables when checkbox checked (Admin & Client Manager only) */}
            {canManageTaxes && showOtherVatScheme && Array.isArray(vatData.otherSections) && vatData.otherSections.length > 0 && (
              <div style={{ marginTop: "24px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px" }}>
                  <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#334155" }}>
                    VAT calculations — {vatData.otherScheme} scheme
                  </h3>
                  <span
                    style={{
                      fontSize: "11px",
                      background: vatData.otherScheme === "Cash" ? "#f0fdf4" : "#eff6ff",
                      color: vatData.otherScheme === "Cash" ? "#166534" : "#1d4ed8",
                      padding: "2px 8px",
                      borderRadius: "12px",
                      fontWeight: 700,
                      border: `1px solid ${vatData.otherScheme === "Cash" ? "#bbf7d0" : "#bfdbfe"}`,
                    }}
                  >
                    {vatData.otherScheme}
                  </span>
                </div>
                {vatData.otherSections.map((section) => renderVatTable(section, "other"))}
              </div>
            )}
          </div>

          {/* ── 2. CORPORATION TAX SECTION ── */}
          {vatData.corpTax && (
            <div style={{ marginTop: "4px", paddingTop: "22px", borderTop: "1px solid #e2e8f0" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "10px", flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                  Corporation tax
                </h2>
              </div>

              <div className="portal-table-scroll-hint">
                Scroll sideways to view all months →
              </div>

              {renderUnifiedCorpTaxCard()}

              {vatData.isTransfersMode &&
                Array.isArray(vatData.corpTax.sections) &&
                vatData.corpTax.sections
                  .filter((sec) => sec.key === "cashflow")
                  .map((section) => renderCorpTaxSection(section, "Monthly transfer set-aside (cashflow)"))}

              {/* Actual corporation tax bills & payment schedule */}
              {canManageTaxes && renderTaxBillsCard("corp_tax")}
            </div>
          )}

          {/* ── 3. TAX SAVINGS ACCOUNT SUMMARY & ANALYSIS (TRANSFERS MODE) OR STANDALONE HMRC SCHEDULE (STANDARD MODE) ── */}
          {(() => {
            const shouldShow = Boolean(vatData?.isTransfersMode);
            if (!shouldShow) return renderHmrcPaymentScheduleCard({ embedded: false });

            const pot = vatData?.taxPotSummary;
            const adequacy = pot?.adequacy || null;
            const accounts = Array.isArray(pot?.accounts) ? pot.accounts : [];
            const hasSavedBal = Boolean(pot?.hasSavedTaxReserveBalance);
            const accruedItems = Array.isArray(adequacy?.accruedItems) ? adequacy.accruedItems : [];
            const transfersInfo = pot?.currentMonthTransfers || null;
            const transferItems = Array.isArray(transfersInfo?.items) ? transfersInfo.items : [];
            const postAsOfTransfersTotal = Number(adequacy?.postAsOfTransfersTotal ?? transfersInfo?.total ?? 0);
            const pendingTransferTotal = Number(adequacy?.pendingTransferTotal ?? transfersInfo?.pendingTotal ?? 0);
            const actualTransfersTotal = Math.max(0, postAsOfTransfersTotal - pendingTransferTotal);
            const paidAfterAsOfOutflow = Number(adequacy?.paidAfterAsOfOutflow || 0);
            const closingReserveCash = Number(adequacy?.closingTaxReserveCash ?? adequacy?.taxReserveCash ?? 0);
            const taxReserveCash = Number(adequacy?.taxReserveCash || 0);
            const accruedTotal = Number(adequacy?.accruedUnpaidTotal || 0);
            const accruedVat = Number(adequacy?.accruedUnpaidVat || 0);
            const accruedCt = Number(adequacy?.accruedUnpaidCorpTax || 0);
            const diff = Number(adequacy?.surplusOrShortfall || 0);
            const coverPct = Number.isFinite(Number(adequacy?.coverRatioPct)) ? Number(adequacy.coverRatioPct) : 0;
            const hasEffectiveReserve = hasSavedBal || postAsOfTransfersTotal > 0.005;
            const status = !hasEffectiveReserve ? "awaiting" : (adequacy?.status || "clear");
            const nextTransfer = pot?.nextMonthForecastTransfer || vatData?.kpiSummary?.nextMonthForecastTransfer || null;

            const sourceBadgeLabel_ = (item) => {
              if (item?.source === "pending" || item?.isPendingTransfer) return "Transfer to be made";
              if (item?.source === "manual") return "Recorded";
              if (item?.source === "xero_bank_feed") return "Xero bank feed";
              if (item?.source === "quickbooks") return "QuickBooks";
              return "Xero";
            };
            const sourceBadgeStyle_ = (item) => {
              if (item?.source === "pending" || item?.isPendingTransfer) {
                return { bg: "#ffedd5", color: "#c2410c", border: "1px solid #fdba74" };
              }
              if (item?.source === "manual") return { bg: "#dbeafe", color: "#1d4ed8", border: "none" };
              if (item?.source === "xero_bank_feed") return { bg: "#fef3c7", color: "#92400e", border: "none" };
              return { bg: "#dcfce7", color: "#166534", border: "none" };
            };

            const statusBorder =
              status === "awaiting"
                ? "#e2e8f0"
                : status === "clear" || coverPct > 90
                  ? "#bbf7d0"
                  : coverPct > 75
                    ? "#fdba74"
                    : "#fecaca";
            const statusBg =
              status === "awaiting"
                ? "#f8fafc"
                : status === "clear" || coverPct > 90
                  ? "#f0fdf4"
                  : coverPct > 75
                    ? "#fff7ed"
                    : "#fef2f2";
            const statusText =
              status === "awaiting"
                ? "#475569"
                : status === "clear" || coverPct > 90
                  ? "#166534"
                  : coverPct > 75
                    ? "#c2410c"
                    : "#b91c1c";

            const setAsidePopoverCfg = {
              key: "kpi_set_aside",
              title: "Set aside in tax accounts",
              subtitle: pot?.asOfLabel ? `Balance bridge since ${pot.asOfLabel}` : "Effective tax reserve balance",
              lines: [
                ...(accounts.length > 0
                  ? accounts.map((acc) => ({
                      label: `${acc.name}${pot?.asOfLabel ? ` (${pot.asOfLabel} close)` : ""}`,
                      amount: acc.hasSavedBalance && acc.balance !== null ? Number(acc.balance) : 0,
                      isInfo: !acc.hasSavedBalance,
                      displayText: acc.hasSavedBalance && acc.balance !== null ? undefined : "Not recorded",
                    }))
                  : [{ label: pot?.asOfLabel ? `${pot.asOfLabel} closing balance` : "Closing balance", amount: closingReserveCash }]),
                ...transferItems.map((it) => {
                  const isPending = Boolean(it.isPendingTransfer || it.source === "pending");
                  return {
                    label: isPending
                      ? `Pending transfer (${it.reference || "to be made"})`
                      : `${it.transferDate ? formatUkFullDate(it.transferDate) : it.transferYm} (${sourceBadgeLabel_(it)})`,
                    amount: Number(it.amount) || 0,
                    signedPrefix: "+",
                  };
                }),
                ...(paidAfterAsOfOutflow > 0.005
                  ? [{
                      label: pot?.asOfLabel ? `Tax bills paid since ${pot.asOfLabel}` : "Tax bills paid since close",
                      amount: -paidAfterAsOfOutflow,
                    }]
                  : []),
              ],
              totalLabel: "Effective tax pot",
              totalAmount: hasEffectiveReserve ? taxReserveCash : null,
            };

            const accruedKpiPopoverCfg = {
              key: "kpi_accrued_total",
              title: "Accrued unpaid tax liability",
              subtitle: pot?.asOfLabel ? `Unpaid VAT & corporation tax as of ${pot.asOfLabel}` : "Unpaid VAT & corporation tax",
              lines: accruedItems.length > 0
                ? accruedItems.map((it) => ({
                    label: `${it.taxType === "vat" ? "VAT" : "Corp tax"} · ${it.periodLabel}`,
                    amount: Number(it.accruedAmount) || 0,
                  }))
                : [{ label: "No unpaid tax accrued", amount: 0 }],
              totalLabel: "Total accrued unpaid tax",
              totalAmount: accruedTotal,
            };

            const fundingPopoverCfg = {
              key: "kpi_funding_status",
              title: "Funding status",
              subtitle: "Effective tax pot vs. accrued unpaid tax",
              lines: [
                { label: "Effective tax pot", amount: hasEffectiveReserve ? taxReserveCash : 0 },
                { label: "Accrued unpaid tax liability", amount: -accruedTotal },
                {
                  label: diff < -0.005 ? "Shortfall" : diff > 0.005 ? "Excess" : "Difference",
                  amount: diff,
                  signedPrefix: diff > 0.005 ? "+" : "",
                },
              ],
              note: "Green when > 90% funded, orange when > 75% funded, red when 75% or below.",
              totalLabel: "Coverage",
              totalDisplayText:
                status === "awaiting"
                  ? "Awaiting balance"
                  : status === "clear"
                    ? "100% funded"
                    : `${coverPct}% funded`,
            };

            const nextTransferPopoverCfg = nextTransfer?.hasData
              ? {
                  key: "kpi_next_transfer",
                  title: "Next month's forecast transfer",
                  subtitle: nextTransfer.sourceMonthLabel
                    ? `${nextTransfer.targetMonthLabel || "Next month"} transfer (for ${nextTransfer.sourceMonthLabel})`
                    : `${nextTransfer.targetMonthLabel || "Next month"} forecast`,
                  lines: [
                    { label: "VAT", amount: Number(nextTransfer.vatAmount) || 0 },
                    { label: "Corporation tax", amount: Number(nextTransfer.corpTaxAmount) || 0 },
                    ...(Math.abs(Number(nextTransfer.rebalanceAmount) || 0) >= 0.005
                      ? [{
                          label: "Scheduled rebalance adjustment",
                          amount: Number(nextTransfer.rebalanceAmount) || 0,
                          signedPrefix: Number(nextTransfer.rebalanceAmount) > 0 ? "+" : "",
                        }]
                      : []),
                  ],
                  note: "Forward-looking estimate only. Not included in Effective tax pot or Funding status.",
                  totalLabel: "Total forecast transfer",
                  totalAmount: Number(nextTransfer.totalAmount) || 0,
                }
              : null;

            const makeAccruedRowPopoverCfg = (it) => {
              const rawLines = Array.isArray(it.breakdownLines) && it.breakdownLines.length > 0
                ? it.breakdownLines
                : [{ label: it.basisLabel || it.periodLabel, amount: Number(it.accruedAmount) || 0 }];
              let note = it.breakdownNote || "";
              const hasRawNeg = Number.isFinite(Number(it.rawAccruedTotal)) && Number(it.rawAccruedTotal) < -0.005;
              const isNetNegNote = note.toLowerCase().includes("net negative");
              if (hasRawNeg || isNetNegNote) {
                const netNegVal = hasRawNeg
                  ? Number(it.rawAccruedTotal)
                  : rawLines.reduce((sum, l) => sum + (l?.isInfo ? 0 : (Number(l?.amount) || 0)), 0);
                if (netNegVal < -0.005) {
                  note = `Cumulative monthly accruals are net negative (${formatMoney(netNegVal)}), so zero is required in the tax savings account.`;
                }
              }
              return {
                key: `accrued_${it.taxType}_${it.periodKey}`,
                title: `${it.taxType === "vat" ? "VAT" : "Corporation tax"} · ${it.periodLabel}`,
                subtitle: `${it.dueLabel ? `Due ${it.dueLabel} · ` : ""}${it.basisLabel || "Breakdown"}`,
                lines: rawLines,
                note,
                totalLabel: "Amount needed",
                totalAmount: Number(it.accruedAmount) || 0,
              };
            };

            const totalAccruedPopoverCfg = {
              key: "accrued_table_total",
              title: "Total accrued unpaid tax",
              subtitle: pot?.asOfLabel ? `Combined unpaid total as of ${pot.asOfLabel}` : "Combined unpaid tax",
              lines: [
                { label: "VAT accrued unpaid", amount: accruedVat },
                { label: "Corporation tax accrued unpaid", amount: accruedCt },
              ],
              totalLabel: "Total accrued unpaid tax",
              totalAmount: accruedTotal,
            };

            const bindPopover = (cfg) =>
              cfg
                ? {
                    "data-tax-popover-trigger": "true",
                    tabIndex: 0,
                    onMouseEnter: (e) => openTaxBreakdownPopover(e.currentTarget, cfg, { pin: false }),
                    onMouseLeave: scheduleTaxPopoverClose,
                    onClick: (e) => {
                      e.stopPropagation();
                      openTaxBreakdownPopover(e.currentTarget, cfg, { pin: true });
                    },
                    onKeyDown: (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openTaxBreakdownPopover(e.currentTarget, cfg, { pin: true });
                      }
                    },
                  }
                : {};

            return (
              <div style={{ marginTop: "24px", paddingTop: "22px", borderTop: "1px solid #e2e8f0" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "14px", flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <h2 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                      Tax transfers overview
                    </h2>
                  </div>
                </div>

                {/* Summary KPI strip */}
                <div className="taxes-pot-summary-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px", marginBottom: "14px" }}>
                  <div
                    {...bindPopover(setAsidePopoverCfg)}
                    style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "12px 14px", cursor: "help" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", marginBottom: "4px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                        Set aside in tax accounts
                      </span>
                      <span style={{ fontSize: "11px", color: "#94a3b8", lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: hasEffectiveReserve ? "#0f172a" : "#94a3b8", fontVariantNumeric: "tabular-nums" }}>
                      {hasEffectiveReserve ? formatMoney(taxReserveCash) : "Not yet recorded"}
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "3px" }}>
                      {postAsOfTransfersTotal > 0.005 || paidAfterAsOfOutflow > 0.005
                        ? [
                          pot?.asOfLabel ? `${pot.asOfLabel} closing ${formatMoney(closingReserveCash)}` : `Closing ${formatMoney(closingReserveCash)}`,
                          actualTransfersTotal > 0.005 ? `+${formatMoney(actualTransfersTotal)} transferred` : null,
                          pendingTransferTotal > 0.005 ? `+${formatMoney(pendingTransferTotal)} pending` : null,
                          paidAfterAsOfOutflow > 0.005 ? `-${formatMoney(paidAfterAsOfOutflow)} paid` : null,
                        ].filter(Boolean).join(" · ")
                        : accounts.length > 0
                          ? `${accounts.length} tax reserve ${accounts.length === 1 ? "account" : "accounts"} tracked`
                          : "No tax reserve accounts configured"}
                    </div>
                  </div>

                  <div
                    {...bindPopover(accruedKpiPopoverCfg)}
                    style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "12px 14px", cursor: "help" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", marginBottom: "4px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                        Accrued unpaid tax liability
                      </span>
                      <span style={{ fontSize: "11px", color: "#94a3b8", lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                      {adequacy ? formatMoney(accruedTotal) : "—"}
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "3px" }}>
                      VAT {formatMoney(accruedVat)} · Corporation tax {formatMoney(accruedCt)}
                    </div>
                  </div>

                  <div
                    {...bindPopover(fundingPopoverCfg)}
                    style={{ background: statusBg, border: `1px solid ${statusBorder}`, borderRadius: "10px", padding: "12px 14px", cursor: "help" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", marginBottom: "4px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: statusText }}>
                        Funding status
                      </span>
                      <span style={{ fontSize: "11px", color: statusText, opacity: 0.7, lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: statusText, fontVariantNumeric: "tabular-nums" }}>
                      {status === "awaiting"
                        ? "Awaiting closing balance"
                        : status === "clear"
                          ? "100% funded"
                          : `${coverPct}% funded`}
                    </div>
                    <div style={{ fontSize: "11.5px", color: status === "awaiting" ? "#64748b" : statusText, marginTop: "3px", fontVariantNumeric: "tabular-nums" }}>
                      {status === "awaiting"
                        ? (canManageTaxes
                          ? "Save a month-end balance in EoM Cash balances or Cash → Bank balances"
                          : "Awaiting recorded month-end balance")
                        : status === "clear"
                          ? "No unpaid VAT or corporation tax accrued"
                          : diff < -0.005
                            ? `${formatMoney(Math.abs(diff))} shortfall`
                            : diff > 0.005
                              ? `+${formatMoney(diff)} excess`
                              : "Exact match to accrued liability"}
                    </div>
                  </div>

                  <div
                    {...bindPopover(nextTransferPopoverCfg)}
                    style={{
                      background: "#f8fbff",
                      border: "1px solid #bfdbfe",
                      borderRadius: "10px",
                      padding: "12px 14px",
                      cursor: nextTransferPopoverCfg ? "help" : "default",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap", marginBottom: "4px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#1e3a8a" }}>
                        Next month&apos;s forecast transfer
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                        {nextTransfer?.targetMonthLabel && (
                          <span
                            style={{
                              fontSize: "10.5px",
                              fontWeight: 700,
                              padding: "1px 7px",
                              borderRadius: "999px",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              border: "1px solid #bfdbfe",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {nextTransfer.targetMonthLabel}
                          </span>
                        )}
                        <span
                          style={{
                            fontSize: "10.5px",
                            fontWeight: 600,
                            padding: "1px 7px",
                            borderRadius: "999px",
                            background: "#ffffff",
                            color: "#475569",
                            border: "1px solid #cbd5e1",
                            whiteSpace: "nowrap",
                          }}
                        >
                          Forecast
                        </span>
                        {nextTransferPopoverCfg && (
                          <span style={{ fontSize: "11px", color: "#64748b", lineHeight: 1 }} aria-hidden="true">ⓘ</span>
                        )}
                      </span>
                    </div>
                    <div style={{ fontSize: "1.25rem", fontWeight: 800, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                      {nextTransfer?.hasData ? formatMoney(nextTransfer.totalAmount) : "—"}
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "3px", fontVariantNumeric: "tabular-nums" }}>
                      {nextTransfer?.hasData
                        ? `VAT ${formatMoney(nextTransfer.vatAmount)} · Corp tax ${formatMoney(nextTransfer.corpTaxAmount)}${
                          Math.abs(Number(nextTransfer.rebalanceAmount) || 0) >= 0.005
                            ? ` · Rebal. ${Number(nextTransfer.rebalanceAmount) > 0 ? "+" : ""}${formatMoney(nextTransfer.rebalanceAmount)}`
                            : ""
                        }${nextTransfer.sourceMonthLabel ? ` (for ${nextTransfer.sourceMonthLabel})` : ""}`
                        : "No forecast transfer for next month"}
                    </div>
                  </div>
                </div>

                {/* Two-column detail breakdown */}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "14px" }}>
                  {/* Left: Tax reserve accounts + current-month transfers */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.06)" }}>
                    <div
                      style={{
                        padding: "9px 14px",
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                        Tax reserve accounts
                      </span>
                      {canManageTaxes && (
                        <button
                          type="button"
                          onClick={() => (showTransferForm ? setShowTransferForm(false) : handleOpenTransferForm())}
                          style={{
                            padding: "4px 10px",
                            borderRadius: "6px",
                            border: "1px solid #0047AB",
                            background: showTransferForm ? "#0047AB" : "#eff6ff",
                            color: showTransferForm ? "#ffffff" : "#0047AB",
                            fontSize: "11.5px",
                            fontWeight: 700,
                            cursor: "pointer",
                          }}
                        >
                          {showTransferForm ? "Close" : "+ Record transfer"}
                        </button>
                      )}
                    </div>

                    {isSysAdmin && transfersInfo && transfersInfo.schemaReady === false && (
                      <div style={{ padding: "8px 14px", background: "#fffbeb", borderBottom: "1px solid #fde68a", fontSize: "11.5px", color: "#92400e" }}>
                        Migration 0066 (`pulse_tax_transfers`) is not yet applied. Run it in Supabase to enable manual transfer recording; accounting auto-detection remains active.
                      </div>
                    )}

                    {canManageTaxes && showTransferForm && (
                      <form
                        onSubmit={handleRecordTaxTransfer}
                        style={{
                          padding: "12px 14px",
                          background: "#f8fbff",
                          borderBottom: "1px solid #bfdbfe",
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                        }}
                      >
                        <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#0047AB" }}>
                          Record mid-month transfer into tax savings
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(125px, 1fr))", gap: "8px" }}>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", fontWeight: 600, color: "#475569" }}>
                            <span>Amount ({currencySymbol})</span>
                            <input
                              type="number"
                              min="0.01"
                              step="0.01"
                              required
                              value={transferAmountDraft}
                              onChange={(e) => setTransferAmountDraft(e.target.value)}
                              placeholder="18050.00"
                              style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", background: "#ffffff" }}
                            />
                          </label>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", fontWeight: 600, color: "#475569" }}>
                            <span>Transfer date</span>
                            <input
                              type="date"
                              required
                              value={transferDateDraft}
                              onChange={(e) => setTransferDateDraft(e.target.value)}
                              style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", background: "#ffffff" }}
                            />
                          </label>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", fontWeight: 600, color: "#475569" }}>
                            <span>Account</span>
                            {accounts.length > 0 ? (
                              <select
                                value={transferAccountDraft}
                                onChange={(e) => setTransferAccountDraft(e.target.value)}
                                style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", background: "#ffffff" }}
                              >
                                {accounts.map((acc, idx) => (
                                  <option key={`opt_${acc.id || acc.name}_${idx}`} value={acc.name}>
                                    {acc.name}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type="text"
                                value={transferAccountDraft}
                                onChange={(e) => setTransferAccountDraft(e.target.value)}
                                placeholder="Tax reserve"
                                style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", background: "#ffffff" }}
                              />
                            )}
                          </label>
                          <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", fontWeight: 600, color: "#475569" }}>
                            <span>Reference (optional)</span>
                            <input
                              type="text"
                              value={transferRefDraft}
                              onChange={(e) => setTransferRefDraft(e.target.value)}
                              placeholder="Monthly tax transfer"
                              style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", background: "#ffffff" }}
                            />
                          </label>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            onClick={() => setShowTransferForm(false)}
                            style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={savingTransfer}
                            style={{ padding: "5px 12px", borderRadius: "5px", border: "1px solid #0047AB", background: "#0047AB", color: "#ffffff", fontSize: "11.5px", fontWeight: 700, cursor: savingTransfer ? "not-allowed" : "pointer" }}
                          >
                            {savingTransfer ? "Saving..." : "Save transfer"}
                          </button>
                        </div>
                      </form>
                    )}

                    {accounts.length === 0 && transferItems.length === 0 ? (
                      <div style={{ padding: "16px 14px", fontSize: "12.5px", color: "#64748b" }}>
                        {canManageTaxes
                          ? "No tax reserve accounts are configured yet. Add dedicated tax savings accounts in Client settings → Accounting → Bank accounts."
                          : "No tax reserve accounts are configured yet."}
                      </div>
                    ) : (
                      <>
                        <div className="portal-desktop-table">
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                                <th style={{ padding: "7px 14px", textAlign: "left", fontWeight: 700 }}>Account</th>
                                <th style={{ padding: "7px 14px", textAlign: "right", fontWeight: 700 }}>Balance</th>
                              </tr>
                            </thead>
                            <tbody>
                              {accounts.map((acc, idx) => (
                                <tr key={`${acc.id || acc.name}_${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "8px 14px", fontWeight: 600, color: "#0f172a" }}>
                                    {acc.name}
                                  </td>
                                  <td style={{ padding: "8px 14px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: acc.hasSavedBalance ? "#0f172a" : "#94a3b8", fontWeight: acc.hasSavedBalance ? 600 : 400 }}>
                                    {acc.hasSavedBalance && acc.balance !== null ? formatMoney(acc.balance) : "Not yet recorded"}
                                  </td>
                                </tr>
                              ))}
                              {(transferItems.length > 0 || paidAfterAsOfOutflow > 0.005) && (
                                <tr style={{ background: "#f8fafc", borderTop: "1px solid #e2e8f0" }}>
                                  <td style={{ padding: "7px 14px", fontWeight: 600, color: "#475569" }}>
                                    {pot?.asOfLabel ? `Closing subtotal (${pot.asOfLabel})` : "Closing subtotal"}
                                  </td>
                                  <td style={{ padding: "7px 14px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums", color: "#475569" }}>
                                    {hasSavedBal ? formatMoney(closingReserveCash) : "—"}
                                  </td>
                                </tr>
                              )}
                              {transferItems.length > 0 && (
                                <>
                                  <tr style={{ background: "#f0f7ff", borderTop: "1px solid #dbeafe" }}>
                                    <td colSpan={2} style={{ padding: "5px 14px", fontSize: "11px", fontWeight: 700, color: "#0047AB" }}>
                                      {pot?.asOfLabel ? `Transfers since ${pot.asOfLabel}` : "Mid-month transfers"}
                                    </td>
                                  </tr>
                                  {transferItems.map((it) => {
                                    const badge = sourceBadgeStyle_(it);
                                    const isPending = Boolean(it.isPendingTransfer || it.source === "pending");
                                    const detailParts = isPending
                                      ? [
                                        it.reference,
                                        Number(it.vatAmount) > 0.005 ? `VAT ${formatMoney(it.vatAmount)}` : null,
                                        Number(it.corpTaxAmount) > 0.005 ? `Corp tax ${formatMoney(it.corpTaxAmount)}` : null,
                                      ].filter(Boolean)
                                      : [it.accountName, it.reference].filter(Boolean);
                                    return (
                                      <tr key={`tx_${it.source}_${it.id}`} style={{ borderBottom: "1px solid #f1f5f9", background: isPending ? "#fffaf5" : "#fbfdff" }}>
                                        <td style={{ padding: "7px 14px", color: "#0f172a" }}>
                                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                            {!isPending && (
                                              <span style={{ fontWeight: 600 }}>
                                                {it.transferDate ? formatUkFullDate(it.transferDate) : it.transferYm}
                                              </span>
                                            )}
                                            <span
                                              style={{
                                                fontSize: "10px",
                                                fontWeight: 700,
                                                padding: "1px 7px",
                                                borderRadius: "999px",
                                                background: badge.bg,
                                                color: badge.color,
                                                border: badge.border,
                                              }}
                                            >
                                              {sourceBadgeLabel_(it)}
                                            </span>
                                            {canManageTaxes && isPending && (
                                              <button
                                                type="button"
                                                onClick={() => handleOpenTransferForm(it.amount)}
                                                style={{
                                                  padding: "1px 5px",
                                                  border: "none",
                                                  background: "transparent",
                                                  color: "#0047AB",
                                                  fontSize: "10.5px",
                                                  fontWeight: 600,
                                                  cursor: "pointer",
                                                  textDecoration: "underline",
                                                }}
                                              >
                                                Mark transferred
                                              </button>
                                            )}
                                            {canManageTaxes && it.source === "manual" && it.id && (
                                              <button
                                                type="button"
                                                disabled={deletingTransferId === it.id}
                                                onClick={() => handleDeleteTaxTransfer(it.id)}
                                                style={{
                                                  padding: "1px 5px",
                                                  border: "none",
                                                  background: "transparent",
                                                  color: "#b91c1c",
                                                  fontSize: "10.5px",
                                                  fontWeight: 600,
                                                  cursor: deletingTransferId === it.id ? "not-allowed" : "pointer",
                                                  textDecoration: "underline",
                                                }}
                                              >
                                                {deletingTransferId === it.id ? "Removing..." : "Remove"}
                                              </button>
                                            )}
                                          </div>
                                          {detailParts.length > 0 && (
                                            <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "1px" }}>
                                              {detailParts.join(" · ")}
                                            </div>
                                          )}
                                        </td>
                                        <td style={{ padding: "7px 14px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: isPending ? "#c2410c" : "#15803d", whiteSpace: "nowrap" }}>
                                          +{formatMoney(it.amount)}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </>
                              )}
                              {paidAfterAsOfOutflow > 0.005 && (
                                <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "7px 14px", fontWeight: 600, color: "#475569" }}>
                                    {pot?.asOfLabel ? `Tax bills paid since ${pot.asOfLabel}` : "Tax bills paid since close"}
                                  </td>
                                  <td style={{ padding: "7px 14px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: "#b91c1c", whiteSpace: "nowrap" }}>
                                    -{formatMoney(paidAfterAsOfOutflow)}
                                  </td>
                                </tr>
                              )}
                              <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1" }}>
                                <td style={{ padding: "8px 14px", fontWeight: 700, color: "#0f172a" }}>
                                  {pendingTransferTotal > 0.005 ? "Effective tax pot (incl. pending transfer)" : "Effective tax pot"}
                                </td>
                                <td style={{ padding: "8px 14px", textAlign: "right", fontWeight: 800, fontVariantNumeric: "tabular-nums", color: hasEffectiveReserve ? "#0047AB" : "#94a3b8" }}>
                                  {hasEffectiveReserve ? formatMoney(taxReserveCash) : "—"}
                                </td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                        <div className="portal-mobile-card-list" style={{ padding: "10px 12px", flexDirection: "column", gap: "8px" }}>
                          {accounts.map((acc, idx) => (
                            <div
                              key={`m_acc_${acc.id || acc.name}_${idx}`}
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "10px",
                                padding: "8px 10px",
                                borderRadius: "8px",
                                border: "1px solid #e2e8f0",
                                background: "#ffffff",
                                fontSize: "12.5px",
                              }}
                            >
                              <span style={{ fontWeight: 600, color: "#0f172a" }}>{acc.name}</span>
                              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700, color: acc.hasSavedBalance ? "#0f172a" : "#94a3b8" }}>
                                {acc.hasSavedBalance && acc.balance !== null ? formatMoney(acc.balance) : "Not yet recorded"}
                              </span>
                            </div>
                          ))}
                          {transferItems.map((it) => {
                            const badge = sourceBadgeStyle_(it);
                            const isPending = Boolean(it.isPendingTransfer || it.source === "pending");
                            const detailParts = isPending
                              ? [
                                it.reference,
                                Number(it.vatAmount) > 0.005 ? `VAT ${formatMoney(it.vatAmount)}` : null,
                                Number(it.corpTaxAmount) > 0.005 ? `Corp tax ${formatMoney(it.corpTaxAmount)}` : null,
                              ].filter(Boolean)
                              : [it.accountName, it.reference].filter(Boolean);
                            return (
                              <div
                                key={`m_tx_${it.source}_${it.id}`}
                                style={{
                                  display: "flex",
                                  justifyContent: "space-between",
                                  alignItems: "center",
                                  gap: "10px",
                                  padding: "8px 10px",
                                  borderRadius: "8px",
                                  border: isPending ? "1px solid #fdba74" : "1px solid #dbeafe",
                                  background: isPending ? "#fffaf5" : "#f8fbff",
                                  fontSize: "12px",
                                }}
                              >
                                <div>
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                    {!isPending && (
                                      <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                        {it.transferDate ? formatUkFullDate(it.transferDate) : it.transferYm}
                                      </span>
                                    )}
                                    <span style={{ fontSize: "10px", fontWeight: 700, padding: "1px 7px", borderRadius: "999px", background: badge.bg, color: badge.color, border: badge.border }}>
                                      {sourceBadgeLabel_(it)}
                                    </span>
                                  </div>
                                  {detailParts.length > 0 && (
                                    <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                      {detailParts.join(" · ")}
                                    </div>
                                  )}
                                  {canManageTaxes && isPending && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenTransferForm(it.amount)}
                                      style={{
                                        marginTop: "2px",
                                        padding: 0,
                                        border: "none",
                                        background: "transparent",
                                        color: "#0047AB",
                                        fontSize: "10.5px",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        textDecoration: "underline",
                                      }}
                                    >
                                      Mark transferred
                                    </button>
                                  )}
                                  {canManageTaxes && it.source === "manual" && it.id && (
                                    <button
                                      type="button"
                                      disabled={deletingTransferId === it.id}
                                      onClick={() => handleDeleteTaxTransfer(it.id)}
                                      style={{
                                        marginTop: "2px",
                                        padding: 0,
                                        border: "none",
                                        background: "transparent",
                                        color: "#b91c1c",
                                        fontSize: "10.5px",
                                        fontWeight: 600,
                                        cursor: deletingTransferId === it.id ? "not-allowed" : "pointer",
                                        textDecoration: "underline",
                                      }}
                                    >
                                      {deletingTransferId === it.id ? "Removing..." : "Remove"}
                                    </button>
                                  )}
                                </div>
                                <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700, color: isPending ? "#c2410c" : "#15803d", whiteSpace: "nowrap" }}>
                                  +{formatMoney(it.amount)}
                                </span>
                              </div>
                            );
                          })}
                          {paidAfterAsOfOutflow > 0.005 && (
                            <div
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "10px",
                                padding: "8px 10px",
                                borderRadius: "8px",
                                border: "1px solid #fecaca",
                                background: "#fef2f2",
                                fontSize: "12px",
                              }}
                            >
                              <span style={{ fontWeight: 600, color: "#475569" }}>
                                {pot?.asOfLabel ? `Tax bills paid since ${pot.asOfLabel}` : "Tax bills paid since close"}
                              </span>
                              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 700, color: "#b91c1c" }}>
                                -{formatMoney(paidAfterAsOfOutflow)}
                              </span>
                            </div>
                          )}
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "10px",
                              padding: "8px 10px",
                              borderRadius: "8px",
                              background: "#f8fafc",
                              border: "1px solid #cbd5e1",
                              fontSize: "12.5px",
                              fontWeight: 700,
                            }}
                          >
                            <span style={{ color: "#0f172a" }}>Effective tax pot</span>
                            <span style={{ fontVariantNumeric: "tabular-nums", color: hasEffectiveReserve ? "#0047AB" : "#94a3b8" }}>
                              {hasEffectiveReserve ? formatMoney(taxReserveCash) : "—"}
                            </span>
                          </div>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Right: Accrued unpaid tax breakdown */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.06)" }}>
                    <div
                      style={{
                        padding: "10px 14px",
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span style={{ fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                        Accrued unpaid tax breakdown
                      </span>
                      {accruedItems.length > 0 && (
                        <span style={{ fontSize: "11px", color: "#64748b" }}>
                          Hover or click amounts for breakdown
                        </span>
                      )}
                    </div>
                    {accruedItems.length === 0 ? (
                      <div style={{ padding: "16px 14px", fontSize: "12.5px", color: "#64748b" }}>
                        {`No unpaid VAT or Corporation tax accrued${pot?.asOfLabel ? ` as of ${pot.asOfLabel}` : ""}.`}
                      </div>
                    ) : (
                      <>
                        <div className="portal-desktop-table" style={{ overflowX: "auto" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Tax</th>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Period</th>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Due</th>
                                <th style={{ padding: "7px 10px", textAlign: "left", fontWeight: 700 }}>Basis</th>
                                <th style={{ padding: "7px 12px", textAlign: "right", fontWeight: 700 }}>Amount needed</th>
                              </tr>
                            </thead>
                            <tbody>
                              {accruedItems.map((it) => (
                                <tr key={`${it.taxType}_${it.periodKey}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "7px 10px", whiteSpace: "nowrap" }}>
                                    <span
                                      style={{
                                        fontSize: "10.5px",
                                        fontWeight: 700,
                                        padding: "2px 6px",
                                        borderRadius: "4px",
                                        background: it.taxType === "vat" ? "#eff6ff" : "#fef3c7",
                                        color: it.taxType === "vat" ? "#1d4ed8" : "#92400e",
                                      }}
                                    >
                                      {it.taxType === "vat" ? "VAT" : "Corp tax"}
                                    </span>
                                  </td>
                                  <td style={{ padding: "7px 10px", fontWeight: 600, color: "#0f172a", whiteSpace: "nowrap" }}>
                                    {it.periodLabel}
                                  </td>
                                  <td style={{ padding: "7px 10px", color: "#334155", whiteSpace: "nowrap" }}>
                                    {it.dueLabel || "—"}
                                  </td>
                                  <td style={{ padding: "7px 10px", color: "#64748b" }}>
                                    {it.basisLabel}
                                  </td>
                                  <td style={{ padding: "7px 12px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums", color: "#0f172a", whiteSpace: "nowrap" }}>
                                    <span
                                      {...bindPopover(makeAccruedRowPopoverCfg(it))}
                                      style={{
                                        cursor: "help",
                                        borderBottom: "1px dotted #94a3b8",
                                        paddingBottom: "1px",
                                      }}
                                    >
                                      {formatMoney(it.accruedAmount)}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                              <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1" }}>
                                <td colSpan={4} style={{ padding: "8px 10px", fontWeight: 700, color: "#0f172a" }}>
                                  Total accrued unpaid tax
                                </td>
                                <td style={{ padding: "8px 12px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: "#0047AB", whiteSpace: "nowrap" }}>
                                  <span
                                    {...bindPopover(totalAccruedPopoverCfg)}
                                    style={{
                                      cursor: "help",
                                      borderBottom: "1px dotted #0047AB",
                                      paddingBottom: "1px",
                                    }}
                                  >
                                    {formatMoney(accruedTotal)}
                                  </span>
                                </td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                        <div className="portal-mobile-card-list" style={{ padding: "10px 12px", flexDirection: "column", gap: "8px" }}>
                          {accruedItems.map((it) => (
                            <div
                              key={`m_item_${it.taxType}_${it.periodKey}`}
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                gap: "4px",
                                padding: "9px 10px",
                                borderRadius: "8px",
                                border: "1px solid #e2e8f0",
                                background: "#ffffff",
                                fontSize: "12px",
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                  <span
                                    style={{
                                      fontSize: "10.5px",
                                      fontWeight: 700,
                                      padding: "2px 6px",
                                      borderRadius: "4px",
                                      background: it.taxType === "vat" ? "#eff6ff" : "#fef3c7",
                                      color: it.taxType === "vat" ? "#1d4ed8" : "#92400e",
                                    }}
                                  >
                                    {it.taxType === "vat" ? "VAT" : "Corp tax"}
                                  </span>
                                  <span style={{ fontWeight: 600, color: "#0f172a" }}>{it.periodLabel}</span>
                                </div>
                                <span
                                  {...bindPopover(makeAccruedRowPopoverCfg(it))}
                                  style={{
                                    fontWeight: 700,
                                    color: "#0047AB",
                                    fontVariantNumeric: "tabular-nums",
                                    cursor: "help",
                                    borderBottom: "1px dotted #0047AB",
                                  }}
                                >
                                  {formatMoney(it.accruedAmount)}
                                </span>
                              </div>
                              <div style={{ fontSize: "11px", color: "#64748b" }}>
                                {it.dueLabel ? `Due ${it.dueLabel}` : "Due —"}{it.basisLabel ? ` · ${it.basisLabel}` : ""}
                              </div>
                            </div>
                          ))}
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "10px",
                              padding: "8px 10px",
                              borderRadius: "8px",
                              background: "#f8fafc",
                              border: "1px solid #cbd5e1",
                              fontSize: "12.5px",
                              fontWeight: 700,
                            }}
                          >
                            <span style={{ color: "#0f172a" }}>Total accrued unpaid tax</span>
                            <span
                              {...bindPopover(totalAccruedPopoverCfg)}
                              style={{
                                color: "#0047AB",
                                fontVariantNumeric: "tabular-nums",
                                cursor: "help",
                                borderBottom: "1px dotted #0047AB",
                              }}
                            >
                              {formatMoney(accruedTotal)}
                            </span>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Embedded HMRC payment schedule (next 18 months) */}
                {renderHmrcPaymentScheduleCard({ embedded: true })}
              </div>
            );
          })()}
        </>
      )}

      <DeepDivePopover
        isOpen={Boolean(activePopover?.isOpen)}
        targetRect={activePopover?.targetRect}
        title={activePopover?.title}
        period={activePopover?.period}
        total={activePopover?.total}
        items={activePopover?.items || []}
        sections={activePopover?.sections || null}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        isLoading={Boolean(activePopover?.isLoading)}
        disableJobLinks
        onClose={() => setActivePopover(null)}
      />

      {taxHoverPopover && typeof document !== "undefined" && createPortal(
        (() => {
          const popWidth = Math.min(340, Math.max(240, window.innerWidth - 24));
          const r = taxHoverPopover.rect || { top: 0, bottom: 0, left: 0, width: 0 };
          const pad = 12;
          const spaceBelow = window.innerHeight - r.bottom - pad;
          const spaceAbove = r.top - pad;
          const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
          let left = r.left + r.width / 2 - popWidth / 2;
          if (left < pad) left = pad;
          if (left + popWidth > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - popWidth - pad);
          const posStyle = openAbove
            ? { bottom: `${Math.max(pad, window.innerHeight - r.top + 8)}px`, left: `${left}px` }
            : { top: `${Math.max(pad, r.bottom + 8)}px`, left: `${left}px` };

          return (
            <div
              ref={taxPopoverRef}
              role="tooltip"
              onMouseEnter={cancelTaxPopoverClose}
              onMouseLeave={scheduleTaxPopoverClose}
              style={{
                position: "fixed",
                ...posStyle,
                width: `${popWidth}px`,
                zIndex: 10050,
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "10px",
                boxShadow: "0 12px 30px rgba(15, 23, 42, 0.16)",
                overflow: "hidden",
                fontFamily: "var(--font-pulse-sans)",
              }}
            >
              <div
                style={{
                  padding: "9px 12px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <div>
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a" }}>
                    {taxHoverPopover.title}
                  </div>
                  {taxHoverPopover.subtitle && (
                    <div style={{ fontSize: "11px", color: "#64748b", marginTop: "1px" }}>
                      {taxHoverPopover.subtitle}
                    </div>
                  )}
                </div>
                {taxHoverPopover.pinned && (
                  <button
                    type="button"
                    aria-label="Close breakdown"
                    onClick={() => setTaxHoverPopover(null)}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#64748b",
                      cursor: "pointer",
                      fontSize: "14px",
                      lineHeight: 1,
                      padding: "0 2px",
                    }}
                  >
                    ×
                  </button>
                )}
              </div>

              <div style={{ maxHeight: "220px", overflowY: "auto", padding: "6px 12px" }}>
                {(taxHoverPopover.lines || []).map((line, idx) => {
                  const hasAmt = line.displayText === undefined && Number.isFinite(Number(line.amount));
                  const amtNum = hasAmt ? Number(line.amount) : 0;
                  const formatted = hasAmt
                    ? `${line.signedPrefix || ""}${formatMoney(amtNum)}`
                    : line.displayText || "—";
                  return (
                    <div
                      key={`${line.label}_${idx}`}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "baseline",
                        gap: "12px",
                        padding: "4px 0",
                        borderBottom: idx < (taxHoverPopover.lines || []).length - 1 ? "1px solid #f1f5f9" : "none",
                        fontSize: "11.5px",
                      }}
                    >
                      <span style={{ color: line.isInfo ? "#64748b" : "#334155", fontStyle: line.isInfo ? "italic" : "normal" }}>
                        {line.label}
                      </span>
                      <span
                        style={{
                          fontVariantNumeric: "tabular-nums",
                          fontWeight: line.isInfo ? 500 : 600,
                          color: line.isInfo ? "#64748b" : amtNum < -0.005 ? "#b91c1c" : "#0f172a",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatted}
                      </span>
                    </div>
                  );
                })}
                {taxHoverPopover.note && (
                  <div style={{ fontSize: "10.5px", color: "#64748b", paddingTop: "6px", lineHeight: 1.35 }}>
                    {taxHoverPopover.note}
                  </div>
                )}
              </div>

              {(taxHoverPopover.totalLabel || taxHoverPopover.totalDisplayText) && (
                <div
                  style={{
                    padding: "8px 12px",
                    background: "#f8fafc",
                    borderTop: "1px solid #cbd5e1",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    fontSize: "12px",
                    fontWeight: 700,
                  }}
                >
                  <span style={{ color: "#0f172a" }}>{taxHoverPopover.totalLabel || "Total"}</span>
                  <span style={{ color: "#0047AB", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {taxHoverPopover.totalDisplayText
                      ? taxHoverPopover.totalDisplayText
                      : taxHoverPopover.totalAmount === null || taxHoverPopover.totalAmount === undefined
                        ? "—"
                        : formatMoney(Number(taxHoverPopover.totalAmount))}
                  </span>
                </div>
              )}
            </div>
          );
        })(),
        document.body
      )}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={Boolean(savingSection)}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      {canManageTaxes && (
        <>
          <ActualTaxBillModal
            isOpen={Boolean(taxBillModalCtx)}
            onClose={() => setTaxBillModalCtx(null)}
            clientId={getClientId(effectiveClient)}
            clientName={effectiveClient?.clientName || ""}
            billContext={taxBillModalCtx}
            taxPaymentMethod={vatData?.taxBills?.taxPaymentMethod || vatData?.taxPaymentMethod || "Standard"}
            currencySymbol={currencySymbol}
            thousandsSeparator={thousandsSeparator}
            horizonMonths={vatData?.taxBills?.horizonMonths || []}
            onSaved={(resJson) => handleTaxBillSaved(resJson, "Actual tax bill saved")}
          />

          <InitialTaxPaymentsModal
            isOpen={showInitialTaxModal}
            onClose={() => setShowInitialTaxModal(false)}
            clientId={getClientId(effectiveClient)}
            clientName={effectiveClient?.clientName || ""}
            isAdmin={isSysAdmin}
            onCompleted={() => {
              if (effectiveClient) fetchVatData(effectiveClient, true, true);
            }}
          />
        </>
      )}

      <style jsx>{`
        .taxes-view-root :global(.portal-table-scroll-hint),
        .taxes-view-root :global(.taxes-regime-subtitle-mobile),
        .taxes-view-root :global(.taxes-ct-settings-toggle-mobile) {
          display: none;
        }
        .taxes-view-root :global(.portal-mobile-card-list) {
          display: none !important;
        }
        @media (max-width: 1024px) {
          .taxes-view-root :global(.portal-kpi-grid) {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
          }
        }
        @media (max-width: 768px), (orientation: landscape) and (max-height: 520px) and (max-width: 1024px) {
          .taxes-view-root :global(.taxes-kpi-section) {
            display: none !important;
          }
        }
        @media (max-width: 768px) {
          .taxes-view-root :global(.portal-table-scroll-hint) {
            display: block;
            font-size: 11.5px;
            color: #64748b;
            font-weight: 500;
            margin-bottom: 6px;
          }
          .is-portal-taxes :global(.portal-table-scroll-hint) {
            display: none !important;
          }
          .taxes-view-root :global(.portal-desktop-table) {
            display: none !important;
          }
          .taxes-view-root :global(.portal-mobile-card-list) {
            display: flex !important;
          }
          .taxes-view-root :global(.taxes-sticky-col) {
            width: 134px !important;
            max-width: 134px !important;
          }
          .is-portal-taxes :global(.taxes-regime-pills-desktop) {
            display: none !important;
          }
          .is-portal-taxes :global(.taxes-regime-subtitle-mobile) {
            display: block !important;
            font-size: 12px;
            color: #64748b;
            font-weight: 500;
            line-height: 1.35;
          }
        }
        @media (max-width: 640px) {
          .taxes-view-root :global(.portal-title-row h2) {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .is-portal-taxes :global(.taxes-matrix-table) {
            width: max-content !important;
            min-width: 0 !important;
          }
          .is-portal-taxes :global(.taxes-sticky-col) {
            width: 134px !important;
            min-width: 134px !important;
            max-width: 134px !important;
            padding: 7px 8px !important;
            font-size: 11px !important;
            line-height: 1.25 !important;
          }
          .is-portal-taxes :global(.taxes-month-col) {
            width: 74px !important;
            min-width: 74px !important;
            max-width: 74px !important;
          }
          .is-portal-taxes :global(.taxes-total-col) {
            width: 86px !important;
            min-width: 86px !important;
            max-width: 86px !important;
          }
          .is-portal-taxes :global(.taxes-bills-transfers-pill) {
            display: none !important;
          }
          .is-portal-taxes :global(.taxes-ct-settings-toggle-mobile) {
            display: inline-flex !important;
            align-items: center;
          }
          .is-portal-taxes :global(.taxes-ct-settings-controls) {
            display: none !important;
            width: 100%;
          }
          .is-portal-taxes :global(.taxes-ct-settings-controls.is-open) {
            display: flex !important;
          }
          .is-portal-taxes :global(.taxes-pot-summary-grid) {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
        }
      `}</style>
    </div>
  );
}
