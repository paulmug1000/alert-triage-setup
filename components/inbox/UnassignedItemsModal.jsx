import React, { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import Spinner from "../Spinner";
import DeferredSearchInput from "../DeferredSearchInput";
import { JobAssignmentWorkspace, findTopOptionAJobMatch } from "./OptionAJobAssignModal";
import MonthlyContractorCostsGrid, {
  ContractorMonthEntriesPanel,
  buildContractorMonthDetailEntries,
} from "./MonthlyContractorCostsGrid";
import {
  scoreMonthlyContractorMatch,
  findTopMonthlyContractorMatch,
} from "../../utils/invoiceJobMatchScoring";
import { describeLearnedCandidateBadge } from "../../utils/matchingLearningEngine";
import ExpenseDetailsModal from "../ExpenseDetailsModal";
import AddContractorModal from "../portal/AddContractorModal";
import {
  checkVendorMismatchForPlacement,
  executeMonthlyContractorBillPlacement,
  resolveEffectiveContractorMonthState,
  VendorMismatchConfirmModal,
  ContractorPlaceholderReplaceModal,
} from "../outgoings/ContractorsRoleExtensions";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../../hooks/useMobileVisualViewport";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { parseMoney } from "../../utils/formatMoney";
import { useTriage } from "../../contexts/TriageContext";
import { formatMoney as formatDeepMoney } from "../../services/deepDiveHelper";
import { formatInvoiceDateDdMmmYy } from "../../utils/portalInvoicesHelpers";
import { filterIgnoredItemsForInboxDomain } from "../../utils/ignoredAccountingItemsHelpers";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function formatPulseShortDate(val) {
  const f = formatInvoiceDateDdMmmYy(val);
  if (!f || f === "—") return "";
  return f.replace(/^0(\d-)/, "$1");
}

/**
 * Deduplicates primary and secondary item descriptions without truncating either string.
 * Handles exact matches, substring containment, and ordered token subsequences (e.g.
 * "Kirsty Noon Coaching (Final Invoice)" vs "Kirsty Noon Coaching (Final invoice for 10 session package)").
 */
export function deduplicateContextDescriptions(primaryRaw, secondaryRaw) {
  const a = String(primaryRaw || "").trim();
  const b = String(secondaryRaw || "").trim();
  if (!a) return b;
  if (!b) return a;
  if (a.toLowerCase() === b.toLowerCase()) {
    return a.length >= b.length ? a : b;
  }

  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const normA = norm(a);
  const normB = norm(b);
  if (!normA) return b;
  if (!normB) return a;
  if (normA === normB) {
    return a.length >= b.length ? a : b;
  }
  if (normB.includes(normA)) return b;
  if (normA.includes(normB)) return a;

  const tokensA = normA.split(" ").filter(Boolean);
  const tokensB = normB.split(" ").filter(Boolean);
  const [shorterTokens, longerTokens, longerStr] =
    tokensA.length <= tokensB.length
      ? [tokensA, tokensB, b]
      : [tokensB, tokensA, a];

  if (shorterTokens.length >= 2) {
    let matchedInOrder = 0;
    let searchIdx = 0;
    for (const tok of shorterTokens) {
      const found = longerTokens.indexOf(tok, searchIdx);
      if (found !== -1) {
        matchedInOrder += 1;
        searchIdx = found + 1;
      }
    }
    if (matchedInOrder / shorterTokens.length >= 0.8) {
      return longerStr;
    }
  }

  return `${a} · ${b}`;
}

/**
 * Compact amber top-bar button shown for Admins & Client Managers when unassigned items exist.
 */
export function UnassignedAssignButton({
  domain = "invoices",
  count = 0,
  netTotal = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  onClick,
  style = null,
}) {
  if (!count || count <= 0) return null;
  const label =
    domain === "invoices"
      ? `${count} ${count === 1 ? "invoice" : "invoices"} to assign`
      : domain === "passthrough"
        ? `${count} ${count === 1 ? "pass-through cost" : "pass-through costs"} to assign`
        : `${count} ${count === 1 ? "contractor bill" : "contractor bills"} to assign`;

  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`unassigned-assign-btn-${domain}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "7px",
        padding: "6px 12px",
        borderRadius: "999px",
        border: "1.5px solid #f59e0b",
        background: "#fffbeb",
        color: "#92400e",
        fontSize: "var(--pma-text-sm, 12.5px)",
        fontWeight: 700,
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontFamily: "inherit",
        boxShadow: "0 1px 2px rgba(245, 158, 11, 0.14)",
        ...(style || {}),
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: "8px",
          height: "8px",
          borderRadius: "50%",
          background: "#d97706",
          flexShrink: 0,
        }}
      />
      <span>{label}</span>
      {typeof netTotal === "number" && Number.isFinite(netTotal) && (
        <span style={{ fontWeight: 600, opacity: 0.85, fontSize: "var(--pma-text-sm, 12px)" }}>
          ({formatDeepMoney(netTotal, 0, currencySymbol, thousandsSeparator)})
        </span>
      )}
    </button>
  );
}

/**
 * Unified split workspace (desktop) / 2-step sheet (mobile) for assigning unassigned
 * Invoices, Contractor bills, or Pass-through costs.
 */
export default function UnassignedItemsModal({
  isOpen = false,
  domain = "invoices", // "invoices" | "contractors" | "passthrough"
  items = [],
  ignoredItems = [],
  initialTab = "unassigned",
  jobsById = {},
  allItemsById = null,
  monthlyContractors = [],
  availableContractorMonths = [],
  clientId = "",
  clientName = "",
  crmTool = "None",
  crmDrives = "NA",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isLoading = false,
  isSysAdmin = false,
  isReadOnly = false,
  onClose,
  onOpenItemDetails = null,
  onCreateNewJob = null,
  onMutated = null,
  learnedMatchingBundle = null,
  smartMatchingEnabled = true,
}) {
  const activeLearnedBundle = smartMatchingEnabled ? learnedMatchingBundle : null;
  const appGlobals = useOptionalAppGlobals();
  const triageCtx = useTriage();
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const isMobile = Boolean(mobileViewport);
  const isShortMobile = Boolean(mobileViewport && mobileViewport.height <= 540);
  const isWideMobile = Boolean(mobileViewport && (mobileViewport.width || 0) >= 600);
  const isMobilePortrait = Boolean(isMobile && !isWideMobile);
  const bodyScrollRef = useRef(null);

  const isInvoice = domain === "invoices";
  const isContractors = domain === "contractors";

  const [searchTerm, setSearchTerm] = useState("");
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [inboxCollapsed, setInboxCollapsed] = useState(false);
  const [mobileStep, setMobileStep] = useState("inbox"); // "inbox" | "destination"
  const [contractorDestMode, setContractorDestMode] = useState("monthly"); // "monthly" | "job"
  const [pendingPreselectedJob, setPendingPreselectedJob] = useState(null);
  const [jobWorkspaceChildOpen, setJobWorkspaceChildOpen] = useState(false);
  const [jobWorkspaceSaving, setJobWorkspaceSaving] = useState(false);

  // Inline monthly contractor workspace state
  const [contractorSearch, setContractorSearch] = useState("");
  const [selectedContractorId, setSelectedContractorId] = useState("");
  const [selectedYm, setSelectedYm] = useState("");
  const [localContractors, setLocalContractors] = useState([]);
  const [showMonthlyCostsGrid, setShowMonthlyCostsGrid] = useState(true);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [isPlacing, setIsPlacing] = useState(false);
  const [mismatchPrompt, setMismatchPrompt] = useState(null);
  const [replacePrompt, setReplacePrompt] = useState(null);
  const [inspectBillTarget, setInspectBillTarget] = useState(null);
  const [mobileHeaderMenuOpen, setMobileHeaderMenuOpen] = useState(false);
  const [mobileContractorFiltersOpen, setMobileContractorFiltersOpen] = useState(false);
  const [contractorHideZeroRows, setContractorHideZeroRows] = useState(false);
  const [contractorForceTableOnMobile, setContractorForceTableOnMobile] = useState(false);

  // Permanently ignored items state
  const [activeTab, setActiveTab] = useState("unassigned"); // "unassigned" | "ignored"
  const [ignoredSearch, setIgnoredSearch] = useState("");
  const [ignoreConfirmOpen, setIgnoreConfirmOpen] = useState(false);
  const [ignoreReasonInput, setIgnoreReasonInput] = useState("");
  const [ignoreSubmitting, setIgnoreSubmitting] = useState(false);
  const [ignoreError, setIgnoreError] = useState("");
  const [restoringKey, setRestoringKey] = useState("");
  const [rememberMapping, setRememberMapping] = useState(false);

  const domainIgnoredItems = useMemo(
    () => filterIgnoredItemsForInboxDomain(ignoredItems, domain),
    [ignoredItems, domain]
  );

  useEffect(() => {
    if (!isMobilePortrait) {
      setMobileHeaderMenuOpen(false);
      setMobileContractorFiltersOpen(false);
    }
  }, [isMobilePortrait]);

  // Reset modal state on open/close
  useEffect(() => {
    if (!isOpen) {
      setSelectedKeys(new Set());
      setSearchTerm("");
      setInboxCollapsed(false);
      setMobileStep("inbox");
      setContractorDestMode("monthly");
      setPendingPreselectedJob(null);
      setJobWorkspaceChildOpen(false);
      setJobWorkspaceSaving(false);
      setContractorSearch("");
      setSelectedContractorId("");
      setSelectedYm("");
      setShowMonthlyCostsGrid(true);
      setAddModalOpen(false);
      setIsPlacing(false);
      setRememberMapping(false);
      setMismatchPrompt(null);
      setReplacePrompt(null);
      setInspectBillTarget(null);
      setMobileHeaderMenuOpen(false);
      setMobileContractorFiltersOpen(false);
      setContractorHideZeroRows(false);
      setContractorForceTableOnMobile(false);
      setActiveTab("unassigned");
      setIgnoredSearch("");
      setIgnoreConfirmOpen(false);
      setIgnoreReasonInput("");
      setIgnoreSubmitting(false);
      setIgnoreError("");
      setRestoringKey("");
      setLocalContractors([]);
      return;
    }
    const wantIgnored =
      initialTab === "ignored" && domainIgnoredItems.length > 0
        ? "ignored"
        : items.length === 0 && domainIgnoredItems.length > 0
          ? "ignored"
          : "unassigned";
    setActiveTab(wantIgnored);
    if (items.length === 1 && items[0]?.id) {
      setSelectedKeys(new Set([items[0].id]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Reset local contractors when switching clients
  useEffect(() => {
    setLocalContractors([]);
  }, [clientId, clientName]);

  // Auto-select single item when list drops to 1 while open (never wipe during active prompt/save/loading)
  const itemsByIdRef = useRef(new Map());
  useEffect(() => {
    const m = new Map();
    for (const it of items) {
      if (it?.id) m.set(it.id, it);
    }
    itemsByIdRef.current = m;
  }, [items]);

  useEffect(() => {
    if (!isOpen) return;
    if (isPlacing || Boolean(replacePrompt) || Boolean(mismatchPrompt) || (isLoading && items.length === 0)) {
      return;
    }
    setSelectedKeys((prev) => {
      const liveIds = new Set(items.map((it) => it.id));
      const appIdToLiveId = new Map();
      for (const it of items) {
        const key = String(it?.rawAppId || it?.appId || "").trim().toLowerCase();
        if (key && it?.id && !appIdToLiveId.has(key)) appIdToLiveId.set(key, it.id);
      }
      const next = new Set();
      let remapped = false;
      for (const id of prev) {
        if (liveIds.has(id)) {
          next.add(id);
        } else {
          const prevItem = itemsByIdRef.current.get(id);
          const appKey = String(prevItem?.rawAppId || prevItem?.appId || "").trim().toLowerCase();
          const matchedId = appKey ? appIdToLiveId.get(appKey) : "";
          if (matchedId) {
            next.add(matchedId);
            remapped = true;
          }
        }
      }
      if (next.size === 0 && items.length === 1 && items[0]?.id) {
        next.add(items[0].id);
        return next;
      }
      return !remapped && next.size === prev.size ? prev : next;
    });
  }, [isOpen, items, isLoading, isPlacing, replacePrompt, mismatchPrompt]);

  useEffect(() => {
    setMobileHeaderMenuOpen(false);
    setMobileContractorFiltersOpen(false);
  }, [mobileStep, contractorDestMode, activeTab]);

  const isBusySaving = Boolean(isPlacing || jobWorkspaceSaving);
  const hasChildModal = Boolean(
    jobWorkspaceChildOpen ||
      addModalOpen ||
      mismatchPrompt ||
      replacePrompt ||
      ignoreConfirmOpen ||
      inspectBillTarget ||
      mobileHeaderMenuOpen ||
      mobileContractorFiltersOpen
  );
  useModalEscape(Boolean(isOpen && !hasChildModal), () => !isBusySaving && !ignoreSubmitting && onClose?.(), {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
  });
  useModalEscape(Boolean(isOpen && ignoreConfirmOpen), () => !ignoreSubmitting && setIgnoreConfirmOpen(false), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  useModalEscape(Boolean(isOpen && mobileHeaderMenuOpen), () => setMobileHeaderMenuOpen(false), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  useModalEscape(Boolean(isOpen && mobileContractorFiltersOpen), () => setMobileContractorFiltersOpen(false), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  const title = isInvoice
    ? "Assign invoices"
    : isContractors
      ? "Assign contractor costs"
      : "Assign pass-through costs";

  const filteredItems = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchTerm);
    if (parsedSearch.isEmpty) return items;
    return items.filter((it) =>
      matchesCompiledSearchQuery(
        [it.client, it.supplier, it.invoiceNo, it.reference, it.displayDescription, it.description],
        parsedSearch
      )
    );
  }, [items, searchTerm]);

  const suggestionsById = useMemo(() => {
    const map = new Map();
    const itemType = isInvoice ? "invoice" : "directCost";
    for (const it of items) {
      const jobMatch = findTopOptionAJobMatch(itemType, it, jobsById, { thousandsSeparator, learnedBundle: activeLearnedBundle });
      const contractorMatch = isContractors
        ? findTopMonthlyContractorMatch(
            monthlyContractors,
            it.supplier || "",
            it.displayDescription || it.description || "",
            { learnedBundle: activeLearnedBundle }
          )
        : null;
      map.set(it.id, { jobMatch, contractorMatch });
    }
    return map;
  }, [items, jobsById, monthlyContractors, isInvoice, isContractors, thousandsSeparator, activeLearnedBundle]);

  const selectedItems = useMemo(
    () => items.filter((it) => selectedKeys.has(it.id)),
    [items, selectedKeys]
  );

  const primarySelected = selectedItems[0] || null;
  const selectedKeySig = useMemo(() => selectedItems.map((it) => it.id).join("|"), [selectedItems]);

  const totalUnassignedNet = useMemo(
    () => ROUND2(items.reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0)),
    [items]
  );

  const selectedTotalNet = useMemo(
    () => ROUND2(selectedItems.reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0)),
    [selectedItems]
  );

  const mergedContractors = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const c of [...localContractors, ...(monthlyContractors || [])]) {
      const id = String(c?.outgoingItemUuid || c?.name || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(c);
    }
    return out;
  }, [localContractors, monthlyContractors]);

  const rankedContractors = useMemo(() => {
    const parsedSearch = compileSearchQuery(contractorSearch);
    return mergedContractors
      .map((c) => ({
        contractor: c,
        matchScore: primarySelected
          ? scoreMonthlyContractorMatch(
              c.name,
              primarySelected.supplier || primarySelected.client || "",
              primarySelected.displayDescription || primarySelected.description || "",
              { learnedBundle: activeLearnedBundle, outgoingItemUuid: c.outgoingItemUuid }
            )
          : 0,
      }))
      .filter((entry) => {
        if (parsedSearch.isEmpty) return true;
        return matchesCompiledSearchQuery([entry.contractor.name, entry.contractor.categoryName], parsedSearch);
      })
      .sort((a, b) => {
        if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
        return String(a.contractor.name || "").localeCompare(String(b.contractor.name || ""));
      });
  }, [mergedContractors, contractorSearch, primarySelected, activeLearnedBundle]);

  const billLikelyYm = useMemo(() => {
    const raw = primarySelected?.recDate || primarySelected?.txnDate || "";
    return /^\d{4}-\d{2}/.test(String(raw)) ? String(raw).slice(0, 7) : "";
  }, [primarySelected]);

  // Auto-suggest contractor & bill month whenever selection changes in contractors domain
  useEffect(() => {
    if (!isOpen || !isContractors) return;
    if (primarySelected) {
      const best = findTopMonthlyContractorMatch(
        mergedContractors,
        primarySelected.supplier || "",
        primarySelected.displayDescription || primarySelected.description || "",
        { learnedBundle: activeLearnedBundle }
      );
      if (best?.contractor?.outgoingItemUuid) {
        setSelectedContractorId(best.contractor.outgoingItemUuid);
      }
      if (billLikelyYm && availableContractorMonths.some((m) => m.ym === billLikelyYm)) {
        setSelectedYm(billLikelyYm);
        return;
      }
    }
    if (!selectedYm && availableContractorMonths.length > 0) {
      const firstOpen = availableContractorMonths.find((m) => !m.isReconciled) || availableContractorMonths[0];
      setSelectedYm(firstOpen?.ym || billLikelyYm || "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isContractors, selectedKeySig, billLikelyYm, availableContractorMonths]);

  const selectedContractor = useMemo(
    () => mergedContractors.find((c) => c.outgoingItemUuid === selectedContractorId) || null,
    [mergedContractors, selectedContractorId]
  );

  const selectedMonthMeta = useMemo(
    () => availableContractorMonths.find((m) => m.ym === selectedYm) || { ym: selectedYm, label: selectedYm, isReconciled: false },
    [availableContractorMonths, selectedYm]
  );

  const toggleItem = (id) => {
    setPendingPreselectedJob(null);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleAll = () => {
    setPendingPreselectedJob(null);
    if (filteredItems.length > 0 && filteredItems.every((it) => selectedKeys.has(it.id))) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(filteredItems.map((it) => it.id)));
    }
  };

  const handleQuickJobMatch = (item, job) => {
    setSelectedKeys(new Set([item.id]));
    if (isContractors) setContractorDestMode("job");
    setPendingPreselectedJob(job);
    if (isMobile) setMobileStep("destination");
  };

  const handleQuickContractorMatch = (item, contractor) => {
    setSelectedKeys(new Set([item.id]));
    setContractorDestMode("monthly");
    if (contractor?.outgoingItemUuid) {
      setSelectedContractorId(contractor.outgoingItemUuid);
    }
    const raw = item?.recDate || item?.txnDate || "";
    const ym = /^\d{4}-\d{2}/.test(String(raw)) ? String(raw).slice(0, 7) : "";
    if (ym && availableContractorMonths.some((m) => m.ym === ym)) {
      setSelectedYm(ym);
    }
    if (isMobile) setMobileStep("destination");
  };

  const runExecuteContractor = useCallback(
    async ({ contractor, periodYm, existingBlocks, bills = null, mode = "add" }) => {
      const targetBills = bills?.length > 0 ? bills : selectedItems;
      if (isPlacing || !targetBills.length) return { success: false, error: isPlacing ? "" : "No bill selected." };
      setIsPlacing(true);
      try {
        const res = await executeMonthlyContractorBillPlacement({
          clientId, clientName, contractor, periodYm, existingBlocks,
          bills: targetBills, mode, thousandsSeparator, appGlobals, triageCtx, isSysAdmin,
          showLoadingToast: false, rememberMapping,
        });
        if (res?.success) {
          await onMutated?.();
          setMismatchPrompt(null);
          setReplacePrompt(null);
          setSelectedKeys(new Set());
          setRememberMapping(false);
          if (isMobile) setMobileStep("inbox");
        }
        return res;
      } finally {
        setIsPlacing(false);
      }
    },
    [isPlacing, selectedItems, clientId, clientName, thousandsSeparator, appGlobals, triageCtx, isSysAdmin, isMobile, onMutated, rememberMapping]
  );

  const checkPlaceholderAndRun = useCallback(
    (contractor, periodYm, monthLabel, explicitBills = null) => {
      const targetBills = Array.isArray(explicitBills) && explicitBills.length > 0 ? explicitBills : selectedItems;
      const monthState = resolveEffectiveContractorMonthState(
        contractor,
        periodYm,
        monthLabel,
        thousandsSeparator
      );
      if (monthState.hasPlaceholder) {
        setReplacePrompt({
          contractor,
          periodYm,
          monthLabel,
          existingBlocks: monthState.effectiveBlocks,
          bills: targetBills,
          placeholderTotal: monthState.placeholderTotal,
        });
        return;
      }
      runExecuteContractor({
        contractor,
        periodYm,
        existingBlocks: monthState.effectiveBlocks,
        bills: targetBills,
        mode: "add",
      });
    },
    [thousandsSeparator, selectedItems, runExecuteContractor]
  );

  const handleConfirmMonthlyAssign = () => {
    if (isReadOnly || !selectedContractor || !selectedYm || selectedItems.length === 0 || isPlacing) return;
    const mismatchedBills = checkVendorMismatchForPlacement(selectedContractor.name, selectedItems);
    if (mismatchedBills.length > 0) {
      const monthState = resolveEffectiveContractorMonthState(
        selectedContractor,
        selectedYm,
        selectedMonthMeta.label || selectedYm,
        thousandsSeparator
      );
      setMismatchPrompt({
        contractor: selectedContractor,
        periodYm: selectedYm,
        monthLabel: selectedMonthMeta.label || selectedYm,
        existingBlocks: monthState.effectiveBlocks,
        bills: selectedItems,
        mismatchedBills,
      });
      return;
    }
    checkPlaceholderAndRun(selectedContractor, selectedYm, selectedMonthMeta.label || selectedYm);
  };

  const handleConfirmPermanentIgnore = useCallback(async () => {
    if (isReadOnly || ignoreSubmitting || selectedItems.length === 0) return;
    setIgnoreSubmitting(true);
    setIgnoreError("");
    try {
      const payloadItems = selectedItems.map((it) => {
        if (isInvoice) {
          const invKey = String(it.rawAccountingInvoiceNo || it.invoiceNo || it.externalId || "").replace(/^['#]+/, "").trim();
          return {
            itemType: "invoice",
            itemKey: invKey,
            externalId: String(it.externalId || it.invoiceId || "").trim(),
            accountingRecordId: it.accountingInvoiceId || null,
            displayRef: String(it.displayRef || it.invoiceNo || invKey).replace(/^['#]+/, "").trim(),
            partyName: String(it.client || "").trim(),
            description: String(it.displayDescription || it.reference || "").trim(),
            txnDate: String(it.sendDate || "").trim(),
            netAmount: Number(it.netAmount ?? it.amount) || 0,
            grossAmount: Number(it.grossAmount ?? it.netAmount ?? it.amount) || 0,
            currencyCode: String(it.currencyCode || "GBP").trim() || "GBP",
            isCreditNote: Boolean(it.isCreditNote || (Number(it.netAmount ?? it.amount) || 0) < -0.005),
          };
        }
        const dcKey = String(it.externalId || it.appId || it.appIdKey || "").replace(/^['#]+/, "").trim();
        return {
          itemType: "direct_cost",
          itemKey: dcKey,
          externalId: dcKey,
          accountingRecordId: it.accountingDirectCostId || null,
          displayRef: String(it.reference || it.supplier || dcKey).trim(),
          partyName: String(it.supplier || "").trim(),
          description: String(it.displayDescription || it.description || "").trim(),
          txnDate: String(it.recDate || it.txnDate || "").trim(),
          netAmount: Number(it.netAmount ?? it.amount) || 0,
          grossAmount: Number(it.grossAmount ?? it.netAmount ?? it.amount) || 0,
          currencyCode: String(it.currencyCode || "GBP").trim() || "GBP",
          isCreditNote: Boolean(it.isCreditNote || (Number(it.netAmount ?? it.amount) || 0) < -0.005),
          costSubtype: isContractors ? "contractors" : "passthrough",
        };
      });

      const res = await fetch("/api/portal/ignored-items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ignore",
          clientId,
          clientName,
          ignoreReason: ignoreReasonInput.trim(),
          items: payloadItems,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Failed to ignore selected items.");
      }

      if (clientId) {
        appGlobals?.invalidateCachedClientData?.(clientId);
      }
      await onMutated?.();
      setIgnoreConfirmOpen(false);
      setIgnoreReasonInput("");
      setSelectedKeys(new Set());
      setPendingPreselectedJob(null);
      if (isMobile) setMobileStep("inbox");
    } catch (err) {
      const msg = err?.message || "Failed to ignore selected items.";
      setIgnoreError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setIgnoreSubmitting(false);
    }
  }, [isReadOnly, ignoreSubmitting, selectedItems, isInvoice, isContractors, clientId, clientName, ignoreReasonInput, isMobile, isSysAdmin, appGlobals, onMutated]);

  const handleRestoreIgnoredItem = useCallback(async (ignoredItem) => {
    if (isReadOnly || !ignoredItem || restoringKey) return;
    const keyTag = `${ignoredItem.itemType}::${ignoredItem.itemKey}`;
    setRestoringKey(keyTag);
    setIgnoreError("");
    try {
      const res = await fetch("/api/portal/ignored-items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unignore",
          clientId,
          clientName,
          itemType: ignoredItem.itemType,
          itemKeys: [ignoredItem.itemKey],
          ids: ignoredItem.id ? [ignoredItem.id] : [],
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Failed to restore item.");
      }
      if (clientId) {
        appGlobals?.invalidateCachedClientData?.(clientId);
      }
      await onMutated?.();
    } catch (err) {
      const msg = err?.message || "Failed to restore item.";
      setIgnoreError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setRestoringKey("");
    }
  }, [isReadOnly, restoringKey, clientId, clientName, isSysAdmin, appGlobals, onMutated]);

  const filteredIgnoredItems = useMemo(() => {
    const parsedSearch = compileSearchQuery(ignoredSearch);
    if (parsedSearch.isEmpty) return domainIgnoredItems;
    return domainIgnoredItems.filter((it) =>
      matchesCompiledSearchQuery(
        [it.displayRef, it.partyName, it.description, it.ignoreReason, it.ignoredByName, it.ignoredBy],
        parsedSearch
      )
    );
  }, [domainIgnoredItems, ignoredSearch]);

  const showJobDestination = !isContractors || contractorDestMode === "job";
  const showMonthlyDestination = isContractors && contractorDestMode === "monthly";
  const isJobWorkspaceMounted = Boolean(
    isOpen &&
      activeTab === "unassigned" &&
      items.length > 0 &&
      showJobDestination &&
      (!isMobile || mobileStep === "destination")
  );

  useEffect(() => {
    if (!isJobWorkspaceMounted) {
      setJobWorkspaceSaving(false);
      setJobWorkspaceChildOpen(false);
    }
  }, [isJobWorkspaceMounted]);

  if (!isOpen) return null;

  const allFilteredSelected =
    filteredItems.length > 0 && filteredItems.every((it) => selectedKeys.has(it.id));

  const renderInboxCardsSection = (forMobileStep = false) => (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        ...(forMobileStep
          ? { flex: "1 1 auto", minHeight: 0, overflow: "hidden" }
          : {
              flex: "0 0 auto",
              maxHeight: inboxCollapsed ? "auto" : "min(180px, 25vh)",
              borderBottom: "1px solid #cbd5e1",
              background: "#f8fafc",
            }),
      }}
    >
      {/* Compact search & controls bar */}
      <div
        style={{
          padding: isShortMobile ? "5px 12px" : isMobilePortrait ? "8px 16px" : forMobileStep ? "10px 12px" : "8px 16px",
          background: "#ffffff",
          borderBottom: "1px solid #e2e8f0",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          flexWrap: isMobilePortrait ? "nowrap" : "wrap",
          flexShrink: 0,
        }}
      >
        <DeferredSearchInput
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          showClearButton
          placeholder={isInvoice ? "Search client, invoice number or description..." : "Search supplier, reference or description..."}
          style={{
            flex: isMobilePortrait ? "1 1 0%" : "1 1 220px",
            minWidth: 0,
            maxWidth: forMobileStep ? "100%" : "360px",
            padding: forMobileStep ? "8px 10px" : "6px 10px",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
            fontSize: "var(--pma-text-sm, 12.5px)",
            background: "#ffffff",
          }}
        />
        {(!isMobilePortrait || filteredItems.length > 1) && (
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", flexShrink: 0 }}>
            <button
              type="button"
              onClick={handleToggleAll}
              style={{
                padding: forMobileStep ? "7px 10px" : "5px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#334155",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {allFilteredSelected ? "Clear all" : "Select all"}
            </button>
            {!forMobileStep && (
              <button
                type="button"
                onClick={() => setInboxCollapsed((v) => !v)}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {inboxCollapsed ? "Show list" : "Hide list"}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Cards grid */}
      {(forMobileStep || !inboxCollapsed) && (
        <div
          style={{
            flex: "1 1 auto",
            overflowY: "auto",
            padding: isMobilePortrait ? "10px 16px 20px" : forMobileStep ? "10px 12px 18px" : "7px 16px",
            minHeight: 0,
          }}
        >
          {filteredItems.length === 0 ? (
            <div style={{ padding: "24px 12px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
              No unassigned items match your search.
            </div>
          ) : (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: forMobileStep
                  ? (isWideMobile ? "repeat(2, minmax(0, 1fr))" : "1fr")
                  : "repeat(auto-fill, minmax(min(100%, 260px), 1fr))",
                gap: "8px",
              }}
            >
              {filteredItems.map((it) => {
                const isSelected = selectedKeys.has(it.id);
                const { jobMatch, contractorMatch } = suggestionsById.get(it.id) || {};
                const netVal = Number(it.netAmount ?? it.amount) || 0;
                const rawDate = isInvoice ? it.sendDate : (it.recDate || it.txnDate);
                const displayDate = formatPulseShortDate(rawDate) || "—";
                const party = isInvoice ? formatClientNameDisplay(it.client) : (it.supplier || "Unknown supplier");
                const refLine = isInvoice
                  ? [it.displayRef || it.invoiceNo, it.reference].filter(Boolean).join(" · ")
                  : [it.reference].filter(Boolean).join(" · ");
                const rawDescLine = String(it.displayDescription || it.description || it.lineSummary || "").trim();
                const descLine = rawDescLine
                  ? deduplicateContextDescriptions(
                      !isInvoice ? String(it.reference || "").trim() : "",
                      rawDescLine
                    )
                  : "";
                const showDescLine = Boolean(
                  descLine && (isInvoice || descLine.toLowerCase() !== String(it.reference || "").trim().toLowerCase())
                );
                const isCredit = Boolean(it.isCreditNote || netVal < -0.005);
                const openCardForAssign = () => {
                  setPendingPreselectedJob(null);
                  setSelectedKeys(new Set([it.id]));
                  if (isContractors) {
                    setContractorDestMode(jobMatch && !contractorMatch ? "job" : "monthly");
                  }
                  setMobileStep("destination");
                };

                return (
                  <div
                    key={it.id}
                    onClick={() => (isMobilePortrait ? openCardForAssign() : toggleItem(it.id))}
                    style={{
                      background: isSelected ? "#eff6ff" : "#ffffff",
                      border: isSelected ? "2px solid #0047AB" : "1px solid #e2e8f0",
                      borderRadius: "9px",
                      padding: forMobileStep ? "10px 12px" : "6px 10px",
                      display: "flex",
                      flexDirection: "column",
                      gap: forMobileStep ? "5px" : "3px",
                      cursor: "pointer",
                      boxShadow: isSelected ? "0 2px 6px rgba(0, 71, 171, 0.12)" : "0 1px 2px rgba(15, 23, 42, 0.03)",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                      <div style={{ display: "flex", alignItems: "flex-start", gap: "7px", minWidth: 0, flex: 1 }}>
                        {(!isMobilePortrait || items.length > 1) && (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onClick={isMobilePortrait ? (e) => { e.stopPropagation(); toggleItem(it.id); } : undefined}
                            onChange={() => {}}
                            style={{ marginTop: "3px", flexShrink: 0, pointerEvents: isMobilePortrait ? "auto" : "none" }}
                          />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a", display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: forMobileStep ? "normal" : "nowrap" }}>{party}</span>
                            {isCredit && (
                              <span style={{ fontSize: "var(--pma-text-2xs, 9.5px)", fontWeight: 700, padding: "1px 4px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca" }}>
                                Credit
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "1px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: forMobileStep ? "normal" : "nowrap" }}>
                            {displayDate}
                            {refLine ? ` · ${refLine}` : ""}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "1px", flexShrink: 0 }}>
                        <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 800, color: isCredit ? "#b91c1c" : "#0f172a", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                          {formatDeepMoney(netVal, 2, currencySymbol, thousandsSeparator)}
                        </div>
                        {typeof onOpenItemDetails === "function" && !isMobilePortrait && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenItemDetails(it);
                            }}
                            style={{ background: "none", border: "none", padding: 0, color: "#64748b", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, cursor: "pointer", textDecoration: "underline", lineHeight: 1.2 }}
                          >
                            Details
                          </button>
                        )}
                      </div>
                    </div>

                    {showDescLine && (
                      <div
                        style={{
                          fontSize: "var(--pma-text-xs, 11px)",
                          color: "#475569",
                          lineHeight: 1.3,
                          ...(forMobileStep
                            ? { wordBreak: "break-word" }
                            : { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }),
                        }}
                      >
                        {descLine}
                      </div>
                    )}

                    {/* Quick match pills */}
                    {(contractorMatch || jobMatch) && (
                      <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", alignItems: "center" }} onClick={(e) => e.stopPropagation()}>
                        {contractorMatch && (
                          <button
                            type="button"
                            onClick={() => handleQuickContractorMatch(it, contractorMatch.contractor)}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              padding: "2px 6px",
                              borderRadius: "999px",
                              border: "1px solid #93c5fd",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 700,
                              cursor: "pointer",
                              maxWidth: "100%",
                            }}
                          >
                            <span style={{ whiteSpace: "nowrap" }}>Potential match:</span>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {contractorMatch.contractor.name}
                            </span>
                          </button>
                        )}
                        {jobMatch && (
                          <button
                            type="button"
                            onClick={() => handleQuickJobMatch(it, jobMatch.job)}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              padding: "2px 6px",
                              borderRadius: "999px",
                              border: "1px solid #93c5fd",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 700,
                              cursor: "pointer",
                              maxWidth: "100%",
                            }}
                          >
                            <span style={{ whiteSpace: "nowrap" }}>Potential match:</span>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {jobMatch.job.jobName || jobMatch.job.client}
                            </span>
                          </button>
                        )}
                      </div>
                    )}

                    {/* Mobile card explicit actions */}
                    {forMobileStep && (
                      isMobilePortrait ? (
                        <div
                          style={{
                            display: "flex",
                            justifyContent: typeof onOpenItemDetails === "function" ? "space-between" : "flex-end",
                            alignItems: "center",
                            gap: "8px",
                            paddingTop: "6px",
                            borderTop: "1px solid #f1f5f9",
                          }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          {typeof onOpenItemDetails === "function" && (
                            <button
                              type="button"
                              onClick={() => onOpenItemDetails(it)}
                              style={{ background: "none", border: "none", padding: "6px 2px", color: "#475569", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}
                            >
                              Details
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={openCardForAssign}
                            style={{ minHeight: "36px", padding: "0 14px", borderRadius: "7px", border: "1px solid #0047AB", background: "#eff6ff", color: "#0047AB", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: "pointer" }}
                          >
                            Assign →
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", paddingTop: "6px", borderTop: "1px solid #f1f5f9" }} onClick={(e) => e.stopPropagation()}>
                          {isContractors && (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedKeys(new Set([it.id]));
                                setContractorDestMode("monthly");
                                setMobileStep("destination");
                              }}
                              style={{ flex: "1 1 140px", minHeight: "44px", borderRadius: "8px", border: "1px solid #0047AB", background: "#eff6ff", color: "#0047AB", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: "pointer" }}
                            >
                              Assign to monthly contractor
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedKeys(new Set([it.id]));
                              if (isContractors) setContractorDestMode("job");
                              setMobileStep("destination");
                            }}
                            style={{ flex: "1 1 120px", minHeight: "44px", borderRadius: "8px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#0f172a", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: "pointer" }}
                          >
                            Assign to a job
                          </button>
                        </div>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderSelectedContextBar = () => {
    const dueFmt = primarySelected ? formatPulseShortDate(primarySelected.accountingDueDate || primarySelected.dueDate) : "";
    const paidFmt = primarySelected ? formatPulseShortDate(primarySelected.paidDate) : "";
    const primaryDateFmt = primarySelected
      ? formatPulseShortDate(isInvoice ? primarySelected.sendDate : (primarySelected.recDate || primarySelected.txnDate))
      : "";
    const primaryParty = primarySelected
      ? (isInvoice ? formatClientNameDisplay(primarySelected.client) : (primarySelected.supplier || "Unknown supplier"))
      : "";
    const primaryDesc = primarySelected
      ? String(primarySelected.displayDescription || primarySelected.description || primarySelected.lineSummary || "").trim()
      : "";
    const fallbackLinesDesc = primarySelected && Array.isArray(primarySelected.lineItems)
      ? (() => {
          const seen = new Set();
          const out = [];
          for (const li of primarySelected.lineItems) {
            const d = String(li?.description ?? li?.d ?? "").trim();
            if (!d) continue;
            const k = d.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(d);
            if (out.length >= 3) break;
          }
          return out.join(" · ");
        })()
      : "";
    const rawSecondaryDesc = primarySelected
      ? String(primarySelected.secondaryDescription || primarySelected.lineSummary || fallbackLinesDesc || "").trim()
      : "";
    const shownNonInvoiceRef = !isInvoice ? String(primarySelected?.reference || "").trim() : "";
    const effectivePrimaryDesc =
      primaryDesc && (!shownNonInvoiceRef || primaryDesc.toLowerCase() !== shownNonInvoiceRef.toLowerCase())
        ? primaryDesc
        : "";
    const contextDescText = deduplicateContextDescriptions(effectivePrimaryDesc, rawSecondaryDesc);

    if (isMobilePortrait) {
      return (
        <div
          style={{
            padding: "8px 16px",
            background: selectedItems.length > 0 ? "#eff6ff" : "#f1f5f9",
            borderBottom: "1px solid #bfdbfe",
            display: "flex",
            flexDirection: "column",
            gap: "5px",
            flexShrink: 0,
          }}
        >
          {selectedItems.length === 0 ? (
            <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", fontWeight: 600 }}>
              {`Select ${isInvoice ? "an invoice" : domain === "passthrough" ? "a pass-through cost" : "a bill"} above to assign.`}
            </span>
          ) : selectedItems.length === 1 && primarySelected ? (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", minWidth: 0 }}>
                <div style={{ minWidth: 0, flex: 1, display: "flex", alignItems: "baseline", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>{primaryParty}</span>
                  {(primarySelected.displayRef || primarySelected.invoiceNo || primarySelected.reference) && (
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", fontWeight: 600 }}>
                      {isInvoice
                        ? `#${String(primarySelected.displayRef || primarySelected.invoiceNo).replace(/^#/, "")}`
                        : primarySelected.reference}
                    </span>
                  )}
                </div>
                <span style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 800, color: "#0047AB", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>
                  {formatDeepMoney(selectedTotalNet, 2, currencySymbol, thousandsSeparator)}
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                {primaryDateFmt && <span>{`${isInvoice ? "Sent" : "Rec"} ${primaryDateFmt}`}</span>}
                {dueFmt && <span>{`Due ${dueFmt}`}</span>}
                {paidFmt && <span style={{ color: "#166534", fontWeight: 600 }}>{`Paid ${paidFmt}`}</span>}
                {primarySelected.status && (
                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#ffffff", color: "#1e3a8a", border: "1px solid #bfdbfe" }}>
                    {primarySelected.status}
                  </span>
                )}
                {typeof onOpenItemDetails === "function" && (
                  <button
                    type="button"
                    onClick={() => onOpenItemDetails(primarySelected)}
                    style={{ marginLeft: "auto", background: "none", border: "none", padding: 0, color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, cursor: "pointer", textDecoration: "underline" }}
                  >
                    Details
                  </button>
                )}
              </div>

              {contextDescText && (
                <div
                  data-testid="unassigned-selected-description"
                  title={contextDescText}
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#1e3a8a",
                    fontWeight: 500,
                    lineHeight: 1.4,
                    wordBreak: "break-word",
                  }}
                >
                  {contextDescText}
                </div>
              )}
            </>
          ) : (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, padding: "2px 8px", borderRadius: "999px", background: "#0047AB", color: "#ffffff" }}>
                {`${selectedItems.length} selected`}
              </span>
              <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 800, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                {`Total: ${formatDeepMoney(selectedTotalNet, 2, currencySymbol, thousandsSeparator)}`}
              </span>
            </div>
          )}

          {isContractors && (
            <div style={{ display: "flex", width: "100%", background: "#dbeafe", borderRadius: "7px", padding: "2px", gap: "2px", marginTop: "2px", boxSizing: "border-box" }}>
              <button
                type="button"
                onClick={() => setContractorDestMode("monthly")}
                style={{
                  flex: "1 1 0%",
                  minHeight: "34px",
                  padding: "4px 8px",
                  borderRadius: "5px",
                  border: "none",
                  background: contractorDestMode === "monthly" ? "#0047AB" : "transparent",
                  color: contractorDestMode === "monthly" ? "#ffffff" : "#1e3a8a",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Monthly
              </button>
              <button
                type="button"
                onClick={() => setContractorDestMode("job")}
                style={{
                  flex: "1 1 0%",
                  minHeight: "34px",
                  padding: "4px 8px",
                  borderRadius: "5px",
                  border: "none",
                  background: contractorDestMode === "job" ? "#0047AB" : "transparent",
                  color: contractorDestMode === "job" ? "#ffffff" : "#1e3a8a",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Job-based
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div
        style={{
          padding: isShortMobile ? "5px 12px" : isMobile ? "8px 12px" : "8px 16px",
          background: selectedItems.length > 0 ? "#eff6ff" : "#f1f5f9",
          borderBottom: "1px solid #bfdbfe",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0, flex: "1 1 280px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0 }}>
            {selectedItems.length === 0 ? (
              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", fontWeight: 600 }}>
                {`Select ${isInvoice ? "an invoice" : domain === "passthrough" ? "a pass-through cost" : "a bill"} above to assign.`}
              </span>
            ) : selectedItems.length === 1 && primarySelected ? (
              <>
                <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, padding: "2px 8px", borderRadius: "999px", background: "#0047AB", color: "#ffffff", whiteSpace: "nowrap" }}>
                  {formatDeepMoney(selectedTotalNet, 2, currencySymbol, thousandsSeparator)}
                </span>
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>{primaryParty}</span>
                {(primarySelected.displayRef || primarySelected.invoiceNo || primarySelected.reference) && (
                  <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155", fontWeight: 600 }}>
                    {isInvoice
                      ? `#${String(primarySelected.displayRef || primarySelected.invoiceNo).replace(/^#/, "")}`
                      : primarySelected.reference}
                  </span>
                )}
                {primaryDateFmt && <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>{`${isInvoice ? "Sent" : "Rec"} ${primaryDateFmt}`}</span>}
                {dueFmt && <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>{`Due ${dueFmt}`}</span>}
                {paidFmt && <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#166534", fontWeight: 600 }}>{`Paid ${paidFmt}`}</span>}
                {primarySelected.status && (
                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#ffffff", color: "#1e3a8a", border: "1px solid #bfdbfe" }}>
                    {primarySelected.status}
                  </span>
                )}
                {typeof onOpenItemDetails === "function" && (
                  <button
                    type="button"
                    onClick={() => onOpenItemDetails(primarySelected)}
                    style={{ background: "none", border: "none", padding: 0, color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, cursor: "pointer", textDecoration: "underline" }}
                  >
                    Details
                  </button>
                )}
              </>
            ) : (
              <>
                <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, padding: "2px 8px", borderRadius: "999px", background: "#0047AB", color: "#ffffff" }}>
                  {`${selectedItems.length} selected`}
                </span>
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                  {`Total net: ${formatDeepMoney(selectedTotalNet, 2, currencySymbol, thousandsSeparator)}`}
                </span>
              </>
            )}
          </div>
          {selectedItems.length === 1 && contextDescText && (
            <div
              data-testid="unassigned-selected-description"
              title={contextDescText}
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#1e3a8a",
                fontWeight: 500,
                lineHeight: 1.35,
                wordBreak: "break-word",
              }}
            >
              {contextDescText}
            </div>
          )}
        </div>

        {!isMobilePortrait && (
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {isContractors && (
              <div style={{ display: "inline-flex", background: "#dbeafe", borderRadius: "7px", padding: "2px", gap: "2px" }}>
                <button
                  type="button"
                  onClick={() => setContractorDestMode("monthly")}
                  style={{
                    padding: isMobile ? "7px 10px" : "4px 10px",
                    borderRadius: "5px",
                    border: "none",
                    background: contractorDestMode === "monthly" ? "#0047AB" : "transparent",
                    color: contractorDestMode === "monthly" ? "#ffffff" : "#1e3a8a",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 700,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Assign to monthly contractor
                </button>
                <button
                  type="button"
                  onClick={() => setContractorDestMode("job")}
                  style={{
                    padding: isMobile ? "7px 10px" : "4px 10px",
                    borderRadius: "5px",
                    border: "none",
                    background: contractorDestMode === "job" ? "#0047AB" : "transparent",
                    color: contractorDestMode === "job" ? "#ffffff" : "#1e3a8a",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 700,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Assign to a job
                </button>
              </div>
            )}

            {isInvoice && selectedItems.length === 1 && typeof onCreateNewJob === "function" && (
              <button
                type="button"
                onClick={() => onCreateNewJob(selectedItems[0])}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #0047AB",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                + Create new job
              </button>
            )}

            {selectedItems.length > 0 && (
              <button
                type="button"
                data-testid="unassigned-permanently-ignore-btn"
                onClick={() => {
                  setIgnoreError("");
                  setIgnoreReasonInput("");
                  setIgnoreConfirmOpen(true);
                }}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #fecaca",
                  background: "#fef2f2",
                  color: "#b91c1c",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {selectedItems.length > 1 ? `Permanently ignore (${selectedItems.length})` : "Permanently ignore"}
              </button>
            )}

            {selectedItems.length > 0 && !isMobile && (
              <button
                type="button"
                onClick={() => {
                  setSelectedKeys(new Set());
                  setPendingPreselectedJob(null);
                }}
                style={{
                  padding: "5px 9px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Clear selection
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderMonthlyContractorsWorkspace = () => {
    const mobileContractorFilterCount =
      (contractorHideZeroRows ? 1 : 0) + (contractorForceTableOnMobile ? 1 : 0);

    return (
    <div style={{ display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, overflow: "hidden", background: "#ffffff" }}>
      {/* Month selector & grid toggle bar */}
      {isMobilePortrait ? (
        <div
          style={{
            padding: "8px 16px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            gap: "6px",
            flexWrap: "nowrap",
            flexShrink: 0,
          }}
        >
          <DeferredSearchInput
            value={contractorSearch}
            onChange={(e) => setContractorSearch(e.target.value)}
            showClearButton
            placeholder="Search contractors..."
            style={{
              flex: "1 1 0%",
              minWidth: 0,
              padding: "8px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "var(--pma-text-sm, 12.5px)",
              background: "#ffffff",
            }}
          />
          <button
            type="button"
            onClick={() => setMobileContractorFiltersOpen(true)}
            aria-label="Filter monthly contractors"
            style={{
              padding: "0 10px",
              minHeight: "36px",
              borderRadius: "6px",
              border: mobileContractorFilterCount > 0 ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
              background: mobileContractorFilterCount > 0 ? "#eff6ff" : "#ffffff",
              color: mobileContractorFilterCount > 0 ? "#0047AB" : "#334155",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              cursor: "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {mobileContractorFilterCount > 0 ? `Filters (${mobileContractorFilterCount})` : "Filters"}
          </button>
          <button
            type="button"
            onClick={() => setAddModalOpen(true)}
            title="Add new contractor"
            style={{
              padding: "0 10px",
              minHeight: "36px",
              borderRadius: "6px",
              border: "1px solid #0047AB",
              background: "#ffffff",
              color: "#0047AB",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              cursor: "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            + Add
          </button>
        </div>
      ) : (
        <div
          style={{
            padding: isShortMobile ? "5px 12px" : isMobile ? "10px 12px" : "9px 16px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", flex: "1 1 220px" }}>
            <DeferredSearchInput
              value={contractorSearch}
              onChange={(e) => setContractorSearch(e.target.value)}
              showClearButton
              placeholder="Search monthly contractors..."
              style={{
                flex: "1 1 180px",
                maxWidth: "280px",
                padding: isMobile ? "8px 10px" : "5px 9px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-sm, 12.5px)",
                background: "#ffffff",
              }}
            />
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {!showMonthlyCostsGrid && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
                <span>Target month</span>
                <select
                  value={selectedYm}
                  onChange={(e) => setSelectedYm(e.target.value)}
                  style={{
                    padding: isMobile ? "8px 10px" : "5px 9px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                  }}
                >
                  {availableContractorMonths.map((m) => (
                    <option key={m.ym} value={m.ym}>
                      {`${m.label || m.ym}${m.isReconciled ? " (reconciled)" : ""}`}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="button"
              data-testid="toggle-view-monthly-costs"
              aria-expanded={showMonthlyCostsGrid}
              onClick={() => setShowMonthlyCostsGrid((v) => !v)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                padding: isMobile ? "7px 10px" : "5px 10px",
                borderRadius: "6px",
                border: "1px solid #0047AB",
                background: showMonthlyCostsGrid ? "#0047AB" : "#eff6ff",
                color: showMonthlyCostsGrid ? "#ffffff" : "#0047AB",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              <span>{showMonthlyCostsGrid ? "Hide monthly costs" : "View monthly costs"}</span>
            </button>

            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              style={{
                padding: isMobile ? "7px 10px" : "5px 10px",
                borderRadius: "6px",
                border: "1px solid #0047AB",
                background: "#ffffff",
                color: "#0047AB",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              + Add new contractor
            </button>
          </div>
        </div>
      )}

      {selectedMonthMeta?.isReconciled && (
        <div style={{ margin: isMobilePortrait ? "8px 16px 0" : "8px 16px 0", padding: "7px 12px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, flexShrink: 0 }}>
          This month is already reconciled. Check before placing the bill here or choose an open month.
        </div>
      )}

      {/* Grid or compact contractor list */}
      <div
        ref={bodyScrollRef}
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyScrollRef.current)}
        style={{ flex: "1 1 auto", overflowY: "auto", padding: isShortMobile ? "8px 12px" : isMobilePortrait ? "10px 16px" : isMobile ? "10px 12px" : "10px 16px", minHeight: 0 }}
      >
        {(showMonthlyCostsGrid || isMobilePortrait) ? (
          <MonthlyContractorCostsGrid
            monthlyContractors={mergedContractors}
            availableContractorMonths={availableContractorMonths}
            selectedContractorId={selectedContractorId}
            selectedYm={selectedYm}
            likelyYm={billLikelyYm}
            search={contractorSearch}
            supplierHint={primarySelected?.supplier || primarySelected?.client || ""}
            descriptionHint={primarySelected?.displayDescription || primarySelected?.description || ""}
            currencySymbol={currencySymbol}
            thousandsSeparator={thousandsSeparator}
            canSelectReconciled={true}
            embedded={true}
            hideZeroRows={isMobilePortrait ? contractorHideZeroRows : undefined}
            onHideZeroRowsChange={isMobilePortrait ? setContractorHideZeroRows : undefined}
            forceTableOnMobile={isMobilePortrait ? contractorForceTableOnMobile : undefined}
            onForceTableOnMobileChange={isMobilePortrait ? setContractorForceTableOnMobile : undefined}
            hideMobileControlsBar={isMobilePortrait}
            onSelectContractor={setSelectedContractorId}
            onSelectMonth={setSelectedYm}
            onSelectCell={(cId, ym) => {
              setSelectedContractorId(cId);
              setSelectedYm(ym);
            }}
            onInspectBill={(entry, contrName) => {
              if (!entry?.appId) return;
              setInspectBillTarget({
                appId: entry.appId,
                reference: entry.reference || "",
                description: entry.description || "",
                clientId,
                clientName,
                surface: "portal",
                fallbackSummary: {
                  client: clientName,
                  supplier: entry.supplier || contrName || "",
                  reference: entry.reference || "",
                  description: entry.description || "",
                  amount: entry.amount,
                  vatAmount: entry.vatAmount,
                  grossAmount: entry.grossAmount,
                  status: entry.status,
                  receivedDate: entry.recDate,
                  paidDate: entry.payDate,
                },
              });
            }}
          />
        ) : rankedContractors.length === 0 ? (
          <div style={{ padding: "24px 12px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
            No monthly contractors found. Add a new contractor above to place this bill.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            {rankedContractors.map(({ contractor, matchScore }) => {
              const isSelected = contractor.outgoingItemUuid === selectedContractorId;
              const isMatch = matchScore >= 75;
              const activeMonthMeta = isSelected
                ? (availableContractorMonths.find((m) => m.ym === selectedYm) || availableContractorMonths[0] || null)
                : null;
              const activeContractorCell = activeMonthMeta
                ? (() => {
                    const blocks = Array.isArray(contractor.blocksByYm?.[activeMonthMeta.ym])
                      ? contractor.blocksByYm[activeMonthMeta.ym]
                      : [];
                    const rawAmt = contractor.amountsByYm?.[activeMonthMeta.ym];
                    const amt = rawAmt !== undefined
                      ? ROUND2(Number(rawAmt) || 0)
                      : ROUND2(blocks.reduce((s, b) => s + (parseMoney(b?.amount, thousandsSeparator) || 0), 0));
                    const entries = buildContractorMonthDetailEntries({
                      blocks,
                      amount: amt,
                      contractorName: contractor.name,
                      contractorVat: contractor.vat || "Yes",
                      thousandsSeparator,
                    });
                    return {
                      ym: activeMonthMeta.ym,
                      label: activeMonthMeta.label || activeMonthMeta.ym,
                      isReconciled: Boolean(activeMonthMeta.isReconciled),
                      amount: amt,
                      hasPlaceholder: entries.some((e) => e.isPlaceholder),
                      placedBillCount: entries.filter((e) => !e.isPlaceholder).length,
                      entries,
                    };
                  })()
                : null;
              return (
                <div
                  key={contractor.outgoingItemUuid || contractor.name}
                  style={{
                    borderRadius: "8px",
                    border: isSelected ? "2px solid #0047AB" : isMatch ? "1.5px solid #93c5fd" : "1px solid #e2e8f0",
                    background: isSelected ? "#eff6ff" : isMatch ? "#f8fbff" : "#ffffff",
                    overflow: "hidden",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedContractorId(contractor.outgoingItemUuid)}
                    style={{
                      width: "100%",
                      textAlign: "left",
                      padding: isShortMobile ? "8px 12px" : "10px 12px",
                      minHeight: isShortMobile ? "38px" : isMobile ? "44px" : undefined,
                      border: "none",
                      background: "transparent",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "10px",
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>{contractor.name}</span>
                        {isMatch && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd" }}>
                            Potential match
                          </span>
                        )}
                        {activeLearnedBundle && primarySelected && (() => { const lb = describeLearnedCandidateBadge("contractor", primarySelected, contractor, activeLearnedBundle); return lb ? <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, padding: "1px 6px", borderRadius: "999px", background: "#ecfdf5", color: "#047857", border: "1px solid #a7f3d0" }}>{lb}</span> : null; })()}
                      </div>
                      {contractor.categoryName && (
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>{contractor.categoryName}</div>
                      )}
                    </div>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: isSelected ? "#0047AB" : "#64748b", whiteSpace: "nowrap" }}>
                      {isSelected ? "Selected" : "Select"}
                    </span>
                  </button>
                  {isSelected && activeContractorCell && (
                    <div style={{ padding: "8px 12px 10px", borderTop: "1px solid #dbeafe", background: "#f8fafc" }}>
                      <ContractorMonthEntriesPanel
                        contractorName={contractor.name}
                        contractorVat={contractor.vat || "Yes"}
                        activeCell={activeContractorCell}
                        currencySymbol={currencySymbol}
                        thousandsSeparator={thousandsSeparator}
                        compact={true}
                        onInspectBill={(entry, contrName) => {
                          if (!entry?.appId) return;
                          setInspectBillTarget({
                            appId: entry.appId,
                            reference: entry.reference || "",
                            description: entry.description || "",
                            clientId,
                            clientName,
                            surface: "portal",
                            fallbackSummary: {
                              client: clientName,
                              supplier: entry.supplier || contrName || "",
                              reference: entry.reference || "",
                              description: entry.description || "",
                              amount: entry.amount,
                              vatAmount: entry.vatAmount,
                              grossAmount: entry.grossAmount,
                              status: entry.status,
                              receivedDate: entry.recDate,
                              paidDate: entry.payDate,
                            },
                          });
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer confirm bar */}
      <div
        style={{
          padding: isShortMobile
            ? "6px max(12px, env(safe-area-inset-right, 0px)) calc(6px + env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px))"
            : isMobilePortrait
              ? "10px 16px calc(10px + env(safe-area-inset-bottom, 0px))"
              : isMobile
                ? "10px 12px calc(10px + env(safe-area-inset-bottom, 0px))"
                : "10px 16px",
          borderTop: "1px solid #e2e8f0",
          background: "#f8fafc",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: isShortMobile || isMobilePortrait ? "nowrap" : "wrap",
          gap: isShortMobile ? "8px" : "10px",
          flexShrink: 0,
        }}
      >
        {!isMobilePortrait && (
          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", minWidth: 0 }}>
            {selectedContractor && selectedYm ? (
              <span>
                Selected:{" "}
                <strong style={{ color: "#0f172a" }}>{selectedContractor.name}</strong>
                {` · ${selectedMonthMeta.label || selectedYm}`}
              </span>
            ) : (
              <span style={{ color: "#64748b" }}>Select a contractor and target month</span>
            )}
          </div>
        )}
        {smartMatchingEnabled !== false && !isReadOnly && (
          <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", cursor: "pointer", flexShrink: 0 }}>
            <input type="checkbox" checked={rememberMapping} onChange={(e) => setRememberMapping(e.target.checked)} />
            Remember this mapping
          </label>
        )}
        <button
          type="button"
          disabled={selectedItems.length === 0 || !selectedContractor || !selectedYm || isPlacing}
          onClick={handleConfirmMonthlyAssign}
          style={{
            padding: isShortMobile ? "6px 14px" : isMobile ? "10px 16px" : "8px 18px",
            minHeight: isShortMobile ? "34px" : isMobile ? "42px" : undefined,
            width: isMobile && !isShortMobile ? "100%" : "auto",
            flexShrink: 0,
            borderRadius: "7px",
            border: "none",
            background: selectedItems.length === 0 || !selectedContractor || !selectedYm ? "#94a3b8" : "#0047AB",
            color: "#ffffff",
            fontSize: "var(--pma-text-base, 13px)",
            fontWeight: 700,
            cursor: selectedItems.length === 0 || !selectedContractor || !selectedYm || isPlacing ? "not-allowed" : "pointer",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "6px",
          }}
        >
          {isPlacing ? (
            <>
              <Spinner size={13} color="#ffffff" />
              <span>Saving...</span>
            </>
          ) : isMobilePortrait ? (
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {selectedContractor && selectedYm
                ? `Assign${selectedItems.length > 1 ? ` ${selectedItems.length} bills` : ""} to ${selectedContractor.name} · ${selectedMonthMeta.label || selectedYm} →`
                : "Select a contractor and month above"}
            </span>
          ) : (
            <span>{`Assign ${selectedItems.length > 0 ? selectedItems.length : ""} ${selectedItems.length === 1 ? "bill" : selectedItems.length > 1 ? "bills" : ""} to contractor`.replace(/\s+/g, " ")}</span>
          )}
        </button>
      </div>
    </div>
    );
  };

  const modalContent = (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={() => !hasChildModal && !isBusySaving && onClose?.()}
        style={{
          position: "fixed",
          top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
          left: 0,
          right: 0,
          bottom: mobileViewport ? "auto" : 0,
          height: mobileViewport ? `${mobileViewport.height}px` : undefined,
          background: "rgba(15, 23, 42, 0.52)",
          zIndex: 10030,
          display: "flex",
          alignItems: isMobile ? "stretch" : "center",
          justifyContent: "center",
          padding: isMobile ? "0" : "max(14px, env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) max(14px, env(safe-area-inset-bottom, 0px)) max(14px, env(safe-area-inset-left, 0px))",
          fontFamily: "var(--font-pulse-sans)",
          boxSizing: "border-box",
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            background: "#f8fafc",
            borderRadius: isMobile ? "0" : "14px",
            width: isMobile ? "100%" : "min(97vw, 1340px)",
            height: isMobile ? "100%" : "min(92vh, 900px, 100%)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            boxShadow: isMobile ? "none" : "0 24px 56px rgba(15, 23, 42, 0.34)",
            border: isMobile ? "none" : "1px solid #cbd5e1",
          }}
        >
          {/* Header */}
          <div
            style={{
              padding: isShortMobile
                ? "calc(5px + env(safe-area-inset-top, 0px)) max(12px, env(safe-area-inset-right, 0px)) 5px max(12px, env(safe-area-inset-left, 0px))"
                : isMobilePortrait
                  ? "calc(10px + env(safe-area-inset-top, 0px)) 16px 9px"
                  : isMobile
                    ? "calc(10px + env(safe-area-inset-top, 0px)) 12px 10px"
                    : "11px 18px",
              background: "#ffffff",
              borderBottom: "1px solid #e2e8f0",
              display: "flex",
              flexDirection: "column",
              gap: isMobilePortrait ? "7px" : 0,
              flexShrink: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: isShortMobile ? "center" : isMobilePortrait ? "center" : isMobile ? "flex-start" : "center",
                justifyContent: "space-between",
                gap: isMobilePortrait ? "8px" : "10px",
                flexWrap: "nowrap",
              }}
            >
              {isMobilePortrait ? (
                <div style={{ flex: "1 1 0%", display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                  {mobileStep === "destination" && (
                    <button
                      type="button"
                      aria-label="Back to items"
                      title="Back to items"
                      onClick={() => {
                        setPendingPreselectedJob(null);
                        setMobileStep("inbox");
                      }}
                      style={{
                        width: "34px",
                        height: "34px",
                        borderRadius: "7px",
                        border: "1px solid #cbd5e1",
                        background: "#f8fafc",
                        color: "#0047AB",
                        fontSize: "var(--pma-text-lg, 16px)",
                        fontWeight: 700,
                        lineHeight: 1,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "pointer",
                        flexShrink: 0,
                      }}
                    >
                      ←
                    </button>
                  )}
                  <div style={{ flex: "1 1 0%", minWidth: 0, display: "flex", flexDirection: "column", gap: "2px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
                      <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a", lineHeight: 1.2 }}>
                        {title}
                      </h2>
                      {clientName && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#0047AB", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "999px", padding: "1px 8px", lineHeight: 1.35, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {clientName}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", fontWeight: 600, lineHeight: 1.25 }}>
                      {activeTab === "ignored"
                        ? `${domainIgnoredItems.length} ignored`
                        : `${items.length} remaining · ${formatDeepMoney(totalUnassignedNet, 2, currencySymbol, thousandsSeparator)} excl. VAT`}
                    </div>
                  </div>
                </div>
              ) : (
                <div style={{ flex: "1 1 0%", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0 }}>
                  {isMobile && mobileStep === "destination" && (
                    <button
                      type="button"
                      onClick={() => {
                        setPendingPreselectedJob(null);
                        setMobileStep("inbox");
                      }}
                      style={{
                        padding: "6px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#f8fafc",
                        color: "#0047AB",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      ← Back to items
                    </button>
                  )}
                  <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16.5px)", fontWeight: 700, color: "#0f172a" }}>
                    {title}
                  </h2>
                  {clientName && (
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0047AB", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "999px", padding: "2px 9px" }}>
                      {clientName}
                    </span>
                  )}
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", fontWeight: 600 }}>
                    {activeTab === "ignored"
                      ? `${domainIgnoredItems.length} ignored`
                      : `${items.length} remaining · ${formatDeepMoney(totalUnassignedNet, 2, currencySymbol, thousandsSeparator)} excl. VAT`}
                  </span>
                  {(domainIgnoredItems.length > 0 || activeTab === "ignored") && (
                    <div style={{ display: "inline-flex", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "7px", padding: "2px", gap: "2px" }}>
                      <button
                        type="button"
                        onClick={() => setActiveTab("unassigned")}
                        style={{
                          padding: "3px 10px",
                          borderRadius: "5px",
                          border: "none",
                          background: activeTab === "unassigned" ? "#0047AB" : "transparent",
                          color: activeTab === "unassigned" ? "#ffffff" : "#334155",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 700,
                          cursor: "pointer",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {`Unassigned (${items.length})`}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab("ignored")}
                        style={{
                          padding: "3px 10px",
                          borderRadius: "5px",
                          border: "none",
                          background: activeTab === "ignored" ? "#334155" : "transparent",
                          color: activeTab === "ignored" ? "#ffffff" : "#334155",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 700,
                          cursor: "pointer",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {`Ignored (${domainIgnoredItems.length})`}
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0, position: "relative" }}>
                {isMobilePortrait && mobileStep === "destination" && selectedItems.length > 0 && activeTab === "unassigned" && (
                  <button
                    type="button"
                    aria-label="More actions"
                    aria-expanded={mobileHeaderMenuOpen}
                    onClick={() => setMobileHeaderMenuOpen((v) => !v)}
                    style={{
                      width: "34px",
                      height: "34px",
                      borderRadius: "7px",
                      border: mobileHeaderMenuOpen ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                      background: mobileHeaderMenuOpen ? "#eff6ff" : "#ffffff",
                      color: mobileHeaderMenuOpen ? "#0047AB" : "#334155",
                      fontSize: "var(--pma-text-lg, 15px)",
                      fontWeight: 800,
                      lineHeight: 1,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                      cursor: "pointer",
                    }}
                  >
                    ···
                  </button>
                )}
                <button
                  type="button"
                  disabled={isBusySaving}
                  onClick={() => !isBusySaving && onClose?.()}
                  aria-label="Close modal"
                  style={{
                    width: isShortMobile ? "32px" : isMobilePortrait ? "34px" : isMobile ? "38px" : "30px",
                    height: isShortMobile ? "32px" : isMobilePortrait ? "34px" : isMobile ? "38px" : "30px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    fontSize: "var(--pma-text-lg, 16px)",
                    lineHeight: 1,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    cursor: isBusySaving ? "not-allowed" : "pointer",
                    opacity: isBusySaving ? 0.55 : 1,
                  }}
                >
                  ✕
                </button>
              </div>
            </div>

            {isMobilePortrait &&
              (mobileStep === "inbox" || activeTab === "ignored") &&
              (domainIgnoredItems.length > 0 || activeTab === "ignored") && (
                <div style={{ display: "flex", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "7px", padding: "2px", gap: "2px" }}>
                  <button
                    type="button"
                    onClick={() => setActiveTab("unassigned")}
                    style={{
                      flex: "1 1 0%",
                      padding: "5px 10px",
                      borderRadius: "5px",
                      border: "none",
                      background: activeTab === "unassigned" ? "#0047AB" : "transparent",
                      color: activeTab === "unassigned" ? "#ffffff" : "#334155",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 700,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {`Unassigned (${items.length})`}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab("ignored")}
                    style={{
                      flex: "1 1 0%",
                      padding: "5px 10px",
                      borderRadius: "5px",
                      border: "none",
                      background: activeTab === "ignored" ? "#334155" : "transparent",
                      color: activeTab === "ignored" ? "#ffffff" : "#334155",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 700,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {`Ignored (${domainIgnoredItems.length})`}
                  </button>
                </div>
              )}
          </div>

          {isBusySaving && !hasChildModal && !isMobile && (
            <div
              role="status"
              aria-live="polite"
              data-testid="unassigned-modal-saving-banner"
              style={{
                padding: "8px 16px",
                background: "#0047AB",
                color: "#ffffff",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "8px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 700,
                flexShrink: 0,
              }}
            >
              <Spinner size={13} color="#ffffff" />
              <span>
                {isInvoice
                  ? "Saving invoice assignment..."
                  : domain === "passthrough"
                    ? "Saving pass-through cost assignment..."
                    : "Saving contractor cost assignment..."}
              </span>
            </div>
          )}

          {/* Empty / loading states */}
          {activeTab === "ignored" ? (
            <div style={{ flex: "1 1 auto", display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden", background: "#ffffff" }}>
              <div style={{ padding: isMobile ? "10px 12px" : "10px 18px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", flexShrink: 0 }}>
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                  Items permanently hidden from the unassigned inbox and missing-item alerts. Restoring an item returns it to the inbox.
                </div>
                <DeferredSearchInput
                  value={ignoredSearch}
                  onChange={(e) => setIgnoredSearch(e.target.value)}
                  showClearButton
                  placeholder="Search ignored items..."
                  style={{ flex: "0 1 260px", padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#ffffff" }}
                />
              </div>
              {ignoreError && (
                <div style={{ margin: "10px 18px 0", padding: "8px 12px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  {ignoreError}
                </div>
              )}
              <div style={{ flex: "1 1 auto", overflowY: "auto", padding: isMobile ? "10px 12px" : "12px 18px", minHeight: 0 }}>
                {filteredIgnoredItems.length === 0 ? (
                  <div style={{ padding: "40px 16px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                    {domainIgnoredItems.length === 0 ? "No permanently ignored items for this client." : "No ignored items match your search."}
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    {filteredIgnoredItems.map((it) => {
                      const keyTag = `${it.itemType}::${it.itemKey}`;
                      const isRestoring = restoringKey === keyTag;
                      const ignoredDateLabel = it.ignoredAt
                        ? new Date(it.ignoredAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })
                        : "";
                      return (
                        <div
                          key={it.id || keyTag}
                          style={{
                            border: "1px solid #e2e8f0",
                            background: "#f8fafc",
                            borderRadius: "9px",
                            padding: "11px 14px",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            flexWrap: "wrap",
                            gap: "10px",
                          }}
                        >
                          <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                              <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                                {it.itemType === "invoice" ? formatClientNameDisplay(it.partyName) : (it.partyName || "Unknown supplier")}
                              </span>
                              {it.displayRef && (
                                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                                  {it.itemType === "invoice" ? `#${it.displayRef}` : it.displayRef}
                                </span>
                              )}
                              {it.isCreditNote && (
                                <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#fee2e2", color: "#991b1b" }}>
                                  Credit note
                                </span>
                              )}
                              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: it.netAmount < -0.005 ? "#b91c1c" : "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                {formatDeepMoney(it.netAmount, 2, currencySymbol, thousandsSeparator)}
                              </span>
                            </div>
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", marginTop: "2px" }}>
                              {[it.txnDate ? formatPulseShortDate(it.txnDate) : "", it.description].filter(Boolean).join(" · ")}
                            </div>
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "3px" }}>
                              {`Ignored${ignoredDateLabel ? ` ${ignoredDateLabel}` : ""}${it.ignoredByName || it.ignoredBy ? ` by ${it.ignoredByName || it.ignoredBy}` : ""}`}
                              {it.ignoreReason ? ` — Reason: ${it.ignoreReason}` : ""}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={Boolean(restoringKey)}
                            onClick={() => handleRestoreIgnoredItem(it)}
                            style={{
                              padding: "6px 12px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#0047AB",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 700,
                              cursor: restoringKey ? "not-allowed" : "pointer",
                              opacity: isRestoring ? 0.65 : 1,
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {isRestoring && <Spinner size={11} color="#0047AB" />}
                            <span>{isRestoring ? "Restoring..." : "Restore to inbox"}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : isLoading && items.length === 0 ? (
            <div style={{ flex: "1 1 auto", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "10px", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
              <Spinner size={22} color="#0047AB" />
              <span>Loading unassigned items...</span>
            </div>
          ) : items.length === 0 ? (
            <div style={{ flex: "1 1 auto", padding: "56px 16px", textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "10px" }}>
              <div style={{ fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#15803d" }}>All items have been assigned</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#64748b" }}>
                {`There are no unassigned ${isInvoice ? "invoices" : isContractors ? "contractor bills" : "pass-through costs"} remaining for this client.`}
              </div>
              <button
                type="button"
                onClick={() => onClose?.()}
                style={{ marginTop: "6px", padding: "8px 18px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: "pointer" }}
              >
                Done
              </button>
            </div>
          ) : isMobile ? (
            /* MOBILE: 2-step sheet */
            mobileStep === "inbox" ? (
              <>
                {renderInboxCardsSection(true)}
                {selectedItems.length > 0 && (
                  <div
                    style={{
                      padding: isShortMobile
                        ? "6px max(12px, env(safe-area-inset-right, 0px)) calc(6px + env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px))"
                        : "10px max(12px, env(safe-area-inset-right, 0px)) calc(12px + env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px))",
                      background: "#0047AB",
                      color: "#ffffff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                      flexWrap: "wrap",
                      flexShrink: 0,
                    }}
                  >
                    <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700 }}>
                      {`${selectedItems.length} selected · ${formatDeepMoney(selectedTotalNet, 2, currencySymbol, thousandsSeparator)}`}
                    </div>
                    <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        onClick={() => {
                          setIgnoreError("");
                          setIgnoreReasonInput("");
                          setIgnoreConfirmOpen(true);
                        }}
                        style={{ minHeight: isShortMobile ? "34px" : "40px", padding: "0 12px", borderRadius: "7px", border: "1px solid rgba(254,202,202,0.8)", background: "rgba(185,28,28,0.88)", color: "#ffffff", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: "pointer" }}
                      >
                        Ignore
                      </button>
                      {isContractors && (
                        <button
                          type="button"
                          onClick={() => {
                            setContractorDestMode("monthly");
                            setMobileStep("destination");
                          }}
                          style={{ minHeight: isShortMobile ? "34px" : "40px", padding: "0 12px", borderRadius: "7px", border: "1px solid rgba(255,255,255,0.5)", background: "rgba(255,255,255,0.16)", color: "#ffffff", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: "pointer" }}
                        >
                          Monthly contractor →
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (isContractors) setContractorDestMode("job");
                          setMobileStep("destination");
                        }}
                        style={{ minHeight: isShortMobile ? "34px" : "40px", padding: "0 12px", borderRadius: "7px", border: "none", background: "#ffffff", color: "#0047AB", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: "pointer" }}
                      >
                        Choose job →
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                {renderSelectedContextBar()}
                {showMonthlyDestination ? (
                  renderMonthlyContractorsWorkspace()
                ) : (
                  <JobAssignmentWorkspace
                    isOpen={isOpen}
                    embedded={true}
                    itemType={isInvoice ? "invoice" : "directCost"}
                    items={selectedItems}
                    preselectedJob={pendingPreselectedJob}
                    jobsById={jobsById}
                    allItemsById={allItemsById}
                    clientId={clientId}
                    clientName={clientName}
                    crmTool={crmTool}
                    crmDrives={crmDrives}
                    currencySymbol={currencySymbol}
                    thousandsSeparator={thousandsSeparator}
                    isSysAdmin={isSysAdmin}
                    isReadOnly={isReadOnly}
                    onCreateNewJob={!isReadOnly && isInvoice ? onCreateNewJob : null}
                    onChildModalChange={setJobWorkspaceChildOpen}
                    onSavingChange={setJobWorkspaceSaving}
                    onMutated={onMutated}
                    learnedMatchingBundle={activeLearnedBundle}
                    smartMatchingEnabled={smartMatchingEnabled}
                    onAssigned={async () => {
                      try {
                        await onMutated?.();
                        setPendingPreselectedJob(null);
                        setSelectedKeys(new Set());
                        setMobileStep("inbox");
                      } finally {
                        setJobWorkspaceSaving(false);
                        setJobWorkspaceChildOpen(false);
                      }
                    }}
                  />
                )}
              </>
            )
          ) : (
            /* DESKTOP: Unified split workspace (inbox strip on top, pinned context bar, live workspace below) */
            <>
              {renderInboxCardsSection(false)}
              {renderSelectedContextBar()}
              {showMonthlyDestination ? (
                renderMonthlyContractorsWorkspace()
              ) : showJobDestination ? (
                <JobAssignmentWorkspace
                  isOpen={isOpen}
                  embedded={true}
                  itemType={isInvoice ? "invoice" : "directCost"}
                  items={selectedItems}
                  preselectedJob={pendingPreselectedJob}
                  jobsById={jobsById}
                  allItemsById={allItemsById}
                  clientId={clientId}
                  clientName={clientName}
                  crmTool={crmTool}
                  crmDrives={crmDrives}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isSysAdmin={isSysAdmin}
                  isReadOnly={isReadOnly}
                  onChildModalChange={setJobWorkspaceChildOpen}
                  onSavingChange={setJobWorkspaceSaving}
                  onMutated={onMutated}
                  learnedMatchingBundle={activeLearnedBundle}
                  smartMatchingEnabled={smartMatchingEnabled}
                  onAssigned={async () => {
                    try {
                      await onMutated?.();
                      setPendingPreselectedJob(null);
                      setSelectedKeys(new Set());
                    } finally {
                      setJobWorkspaceSaving(false);
                      setJobWorkspaceChildOpen(false);
                    }
                  }}
                />
              ) : null}
            </>
          )}
        </div>
      </div>

      {mobileHeaderMenuOpen && isMobilePortrait && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="More actions"
          onClick={() => setMobileHeaderMenuOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.42)",
            zIndex: 10075,
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "center",
            paddingTop: "max(24px, calc(env(safe-area-inset-top, 0px) + 12px))",
            boxSizing: "border-box",
            fontFamily: "var(--font-pulse-sans)",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxHeight: "100%",
              overflowY: "auto",
              background: "#ffffff",
              borderRadius: "14px 14px 0 0",
              padding: "14px 16px calc(16px + env(safe-area-inset-bottom, 0px))",
              boxShadow: "0 -12px 32px rgba(15, 23, 42, 0.22)",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: "6px", borderBottom: "1px solid #e2e8f0" }}>
              <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>Actions</span>
              <button
                type="button"
                aria-label="Close actions menu"
                onClick={() => setMobileHeaderMenuOpen(false)}
                style={{ width: "30px", height: "30px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-md, 14px)", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            {isInvoice && selectedItems.length === 1 && typeof onCreateNewJob === "function" && (
              <button
                type="button"
                onClick={() => {
                  setMobileHeaderMenuOpen(false);
                  onCreateNewJob(selectedItems[0]);
                }}
                style={{
                  width: "100%",
                  minHeight: "44px",
                  padding: "0 14px",
                  borderRadius: "8px",
                  border: "1px solid #0047AB",
                  background: "#eff6ff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 700,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                + Create new job
              </button>
            )}
            {isContractors && showMonthlyDestination && (
              <button
                type="button"
                onClick={() => {
                  setMobileHeaderMenuOpen(false);
                  setAddModalOpen(true);
                }}
                style={{
                  width: "100%",
                  minHeight: "44px",
                  padding: "0 14px",
                  borderRadius: "8px",
                  border: "1px solid #0047AB",
                  background: "#eff6ff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 700,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                + Add new contractor
              </button>
            )}
            {selectedItems.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMobileHeaderMenuOpen(false);
                  setIgnoreError("");
                  setIgnoreReasonInput("");
                  setIgnoreConfirmOpen(true);
                }}
                style={{
                  width: "100%",
                  minHeight: "44px",
                  padding: "0 14px",
                  borderRadius: "8px",
                  border: "1px solid #fecaca",
                  background: "#fef2f2",
                  color: "#b91c1c",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 700,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                {selectedItems.length > 1 ? `Permanently ignore (${selectedItems.length})` : "Permanently ignore"}
              </button>
            )}
          </div>
        </div>
      )}

      {mobileContractorFiltersOpen && isMobilePortrait && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Filter monthly contractors"
          onClick={() => setMobileContractorFiltersOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.42)",
            zIndex: 10075,
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "center",
            paddingTop: "max(24px, calc(env(safe-area-inset-top, 0px) + 12px))",
            boxSizing: "border-box",
            fontFamily: "var(--font-pulse-sans)",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxHeight: "100%",
              overflowY: "auto",
              background: "#ffffff",
              borderRadius: "14px 14px 0 0",
              padding: "14px 16px calc(16px + env(safe-area-inset-bottom, 0px))",
              boxShadow: "0 -12px 32px rgba(15, 23, 42, 0.22)",
              display: "flex",
              flexDirection: "column",
              gap: "10px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: "6px", borderBottom: "1px solid #e2e8f0" }}>
              <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>Contractor filters</span>
              <button
                type="button"
                aria-label="Close filters"
                onClick={() => setMobileContractorFiltersOpen(false)}
                style={{ width: "30px", height: "30px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-md, 14px)", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: "10px", minHeight: "44px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={contractorHideZeroRows}
                onChange={(e) => setContractorHideZeroRows(e.target.checked)}
                style={{ width: "18px", height: "18px", margin: 0 }}
              />
              <span>{`Hide ${currencySymbol}0 rows`}</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: "10px", minHeight: "44px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={contractorForceTableOnMobile}
                onChange={(e) => setContractorForceTableOnMobile(e.target.checked)}
                style={{ width: "18px", height: "18px", margin: 0 }}
              />
              <span>Show full year grid</span>
            </label>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
              <button
                type="button"
                onClick={() => {
                  setContractorHideZeroRows(false);
                  setContractorForceTableOnMobile(false);
                }}
                style={{ minHeight: "40px", padding: "0 14px", borderRadius: "7px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: "pointer" }}
              >
                Reset
              </button>
              <button
                type="button"
                onClick={() => setMobileContractorFiltersOpen(false)}
                style={{ minHeight: "40px", padding: "0 20px", borderRadius: "7px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, cursor: "pointer" }}
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}

      {addModalOpen && (
        <AddContractorModal
          clientId={clientId}
          clientName={clientName}
          initialName={primarySelected?.supplier || ""}
          initialVat={Math.abs(Number(primarySelected?.vatAmount) || 0) > 0.005 ? "Yes" : "No"}
          zIndex={10065}
          onClose={() => setAddModalOpen(false)}
          onSuccess={(newItem) => {
            setAddModalOpen(false);
            if (newItem?.outgoingItemUuid || newItem?.id) {
              const normalized = {
                outgoingItemUuid: newItem.outgoingItemUuid || newItem.id,
                name: newItem.name || primarySelected?.supplier || "New contractor",
                categoryName: newItem.categoryName || "",
                vat: newItem.vat || "Yes",
                blocksByYm: {},
                amountsByYm: {},
              };
              setLocalContractors((prev) => [normalized, ...prev]);
              setSelectedContractorId(normalized.outgoingItemUuid);
            }
          }}
        />
      )}

      <VendorMismatchConfirmModal
        prompt={mismatchPrompt}
        saving={isPlacing}
        onCancel={() => setMismatchPrompt(null)}
        onConfirm={() => {
          if (!mismatchPrompt) return;
          const ctx = mismatchPrompt;
          setMismatchPrompt(null);
          checkPlaceholderAndRun(ctx.contractor, ctx.periodYm, ctx.monthLabel, ctx.bills);
        }}
      />

      <ContractorPlaceholderReplaceModal
        prompt={replacePrompt}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        saving={isPlacing}
        onCancel={() => setReplacePrompt(null)}
        onSelectMode={(mode) => {
          if (!replacePrompt) return { success: false, error: "Placeholder prompt closed." };
          return runExecuteContractor({
            contractor: replacePrompt.contractor,
            periodYm: replacePrompt.periodYm,
            existingBlocks: replacePrompt.existingBlocks,
            bills: replacePrompt.bills,
            mode,
          });
        }}
      />

      {ignoreConfirmOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm permanent ignore"
          onClick={() => !ignoreSubmitting && setIgnoreConfirmOpen(false)}
          style={{
            position: "fixed",
            top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
            left: 0,
            right: 0,
            bottom: mobileViewport ? "auto" : 0,
            height: mobileViewport ? `${mobileViewport.height}px` : undefined,
            background: "rgba(15, 23, 42, 0.58)",
            zIndex: 10080,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))",
            boxSizing: "border-box",
            fontFamily: "var(--font-pulse-sans)",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              width: "min(94vw, 480px)",
              maxHeight: mobileViewport ? `${Math.max(240, mobileViewport.height - 32)}px` : "min(92dvh, 100%)",
              overflowY: "auto",
              padding: "20px 22px calc(20px + env(safe-area-inset-bottom, 0px))",
              boxShadow: "0 20px 44px rgba(15, 23, 42, 0.28)",
              border: "1px solid #cbd5e1",
              display: "flex",
              flexDirection: "column",
              gap: "12px",
            }}
          >
            <div>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
                {selectedItems.length === 1
                  ? `Permanently ignore ${isInvoice ? "invoice" : "bill"}`
                  : `Permanently ignore ${selectedItems.length} ${isInvoice ? "invoices" : "bills"}`}
              </h3>
              <p style={{ margin: "6px 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: 1.45 }}>
                {selectedItems.length === 1 ? "This item" : "These items"} will be hidden from the unassigned inbox and suppressed from missing-item alerts, even after future accounting syncs. You can restore {selectedItems.length === 1 ? "it" : "them"} later from the Ignored tab.
              </p>
            </div>

            <div style={{ maxHeight: "120px", overflowY: "auto", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px 10px", display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)" }}>
              {selectedItems.map((it) => (
                <div key={it.id} style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
                  <span style={{ color: "#0f172a", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {isInvoice
                      ? `${formatClientNameDisplay(it.client)}${it.displayRef || it.invoiceNo ? ` · #${String(it.displayRef || it.invoiceNo).replace(/^#/, "")}` : ""}`
                      : `${it.supplier || "Unknown supplier"}${it.reference ? ` · ${it.reference}` : ""}`}
                  </span>
                  <span style={{ color: "#334155", fontWeight: 700, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                    {formatDeepMoney(Number(it.netAmount ?? it.amount) || 0, 2, currencySymbol, thousandsSeparator)}
                  </span>
                </div>
              ))}
            </div>

            <div>
              <label htmlFor="permanent-ignore-reason" style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Reason (optional)
              </label>
              <textarea
                id="permanent-ignore-reason"
                value={ignoreReasonInput}
                onChange={(e) => setIgnoreReasonInput(e.target.value)}
                rows={3}
                placeholder="e.g. Credit applied to pre-Pulse invoices"
                autoFocus
                onFocus={(e) => {
                  try { e.currentTarget.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch { }
                }}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "8px 10px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontFamily: "inherit",
                  resize: "vertical",
                }}
              />
            </div>

            {ignoreError && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)" }}>
                {ignoreError}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "2px" }}>
              <button
                type="button"
                disabled={ignoreSubmitting}
                onClick={() => setIgnoreConfirmOpen(false)}
                style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-permanent-ignore-btn"
                disabled={ignoreSubmitting}
                onClick={handleConfirmPermanentIgnore}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#b91c1c",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 700,
                  cursor: ignoreSubmitting ? "not-allowed" : "pointer",
                  opacity: ignoreSubmitting ? 0.65 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {ignoreSubmitting && <Spinner size={12} color="#ffffff" />}
                <span>{ignoreSubmitting ? "Ignoring..." : "Confirm permanent ignore"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <ExpenseDetailsModal
        isOpen={Boolean(inspectBillTarget)}
        target={inspectBillTarget}
        surface="portal"
        isAdmin={isSysAdmin}
        onClose={() => setInspectBillTarget(null)}
      />
    </>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
