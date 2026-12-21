import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/router";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import EditClientSelector from "./EditClientSelector";
import HelpTooltip from "./HelpTooltip";
import { AUTOMATION_FREQUENCY_OPTIONS, sanitizeSpreadsheetTerms, toSheetDateFormat } from "../utils/helpers";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import InvoiceNumberFormattingControl from "./setup/InvoiceNumberFormattingControl";
import AutomationSettingsPanel from "./AutomationSettingsPanel";
import AdminSheetWindowCard from "./AdminSheetWindowCard";
import { CLIENT_SETTINGS_SEARCH_INDEX, searchClientSettings } from "../config/clientSettingsSearchIndex";
import {
  buildCrmHeaderIndexMap,
  findCrmHeaderIndex,
  formatExcelOrStringDate,
  resolvePositionalCrmHeaders,
  transformCrmRows,
} from "../utils/crmPreviewHelpers";
import { normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore";
import { toast, dismissToast } from "../utils/toastManager";
import DepreciationTreatmentPanel from "./expenses/DepreciationTreatmentPanel";

const SECTIONS = [
  { id: "main", label: "Main", icon: "🏢", adminOnly: true },
  { id: "customisation", label: "Customisation", icon: "🎨" },
  { id: "accounting", label: "Accounting", icon: "📊" },
  { id: "crm", label: "CRM", icon: "👥" },
  { id: "jobs", label: "Jobs", icon: "📁" },
  { id: "automation", label: "Automations", icon: "⚡", adminOnly: true },
  { id: "pulse", label: "Pulse portal", icon: "📱", adminOnly: true }
];

// Exact options matching Google Sheets data validation
const VAT_QUARTERS_OPTIONS = [
  "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
  "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan",
  "Mar-May, Jun-Aug, Sep-Nov, Dec-Feb"
];

const VAT_PAYMENT_SCHEME_OPTIONS = [
  "Accrual",
  "Cash"
];

const PRIMARY_CURRENCY_OPTIONS = [
  "GBP",
  "EUR",
  "USD"
];

const TAX_PAYMENT_METHOD_OPTIONS = [
  "Standard",
  "Transfers"
];

const CURRENCY_SYMBOL_OPTIONS = ["£", "$", "€"];
const THOUSANDS_SEPARATOR_OPTIONS = [",", "."];
const INVOICE_METHOD_OPTIONS = ["Whole", "Lines"];
const REVENUE_FOCUS_OPTIONS = ["Revenue", "Income"];
const DIRECT_COSTS_MODE_OPTIONS = ["Contractors", "Pass-through"];
const PAYE_CYCLE_OPTIONS = ["Monthly", "Quarterly"];
const YES_NO_OPTIONS = ["Yes", "No"];
const CONTRACTORS_HANDLING_OPTIONS = [
  { value: "Notes metadata", label: "Metadata notes (default)" },
  { value: "Cell values", label: "Cell values" }
];
const REVENUE_SPREAD_OPTIONS = ["EvenByMonth", "EvenByDay", "EvenByDayFlatMonths"];
const HOURS_PER_WORKDAY_OPTIONS = ["7", "7.5", "8"];
const QB_TAX_REGION_OPTIONS = [
  { value: "", label: "-- Not set --" },
  { value: "UK", label: "UK" },
  { value: "US", label: "US" }
];

const PROFIT_SHARE_ACCRUE_OPTIONS = ["None", "Monthly"];
const PROFIT_SHARE_PAYMENT_OPTIONS = [
  "None",
  "YearlyM12",
  "YearlyM13",
  "YearlyM14",
  "YearlyM15",
  "YearlyM16"
];

const ACCOUNTING_TOOL_OPTIONS = ["None", "Xero", "Quickbooks"];

const CRM_TOOL_OPTIONS = [
  "None",
  "ClickUp",
  "Close",
  "Capsule",
  "Pipedrive",
  "Monday",
  "Google Sheet",
  "HubSpot",
  "Excel"
];

const CRM_DRIVES_OPTIONS = ["NA", "Pipeline", "PipeAndConf"];

const PROJECT_DATE_ADJUST_OPTIONS = [
  "Raw dates",
  "5-day adjust",
  "10-day adjust",
  "15-day adjust"
];

const RETAINER_DATES_OPTIONS = [
  "Raw date",
  "10-day min",
  "15-day min",
  "20-day min"
];

const RETAINER_DUR_OPTIONS = [
  "Raw date rounding",
  "Any day down bias",
  "25-day down bias",
  "20-day down bias",
  "10-day up bias",
  "5-day up bias",
  "Any day up bias"
];

const MOVE_CRM_DATES_OPTIONS = [
  "No",
  "Yes - to curr month",
  "Yes - to next month",
  "Yes - to m+2",
  "Yes - curr if before 20th"
];

const CRM_START_DATE_RULES = ["1", "2", "3", "4", "5", "6"];

const EXPENSE_STATUS_MAPPING_OPTIONS = [
  { value: "Actual", label: "Actual" },
  { value: "Xero conv", label: "Xero conv" },
  { value: "QB conv", label: "QB conv" }
];

const CRM_PULSE_FIELDS = [
  { key: "client", label: "Client", colLetter: "A", crmColLetter: "AB", defaultFormat: "Other", formatOptions: ["Other", "String"] },
  { key: "job", label: "Job", colLetter: "B", crmColLetter: "AC", defaultFormat: "", formatOptions: [] },
  { key: "projectCode", label: "Project code", colLetter: "C", crmColLetter: "AD", defaultFormat: "", formatOptions: [] },
  { key: "revenue", label: "Revenue", colLetter: "D", crmColLetter: "AE", defaultFormat: "Actual", formatOptions: ["Actual", "Strip value"] },
  { key: "directCosts", label: "Direct costs", colLetter: "E", crmColLetter: "AF", defaultFormat: "", formatOptions: [] },
  { key: "startDate", label: "Start date", colLetter: "F", crmColLetter: "AG", defaultFormat: "Actual", formatOptions: ["Actual", "Convert US", "Actual OR by Status"] },
  {
    key: "endDate",
    label: "End date",
    colLetter: "G",
    crmColLetter: "AH",
    defaultFormat: "Actual",
    formatOptions: [
      "Actual",
      "Months",
      "AddRetEnd",
      "2MonthsForAll",
      "3MonthsForAll",
      "4MonthsForAll",
      "ActualOr2MonthsForAll",
      "ActualOr3MonthsForAll",
      "ActualOr4MonthsForAll",
      "MonthsOr2MonthsForAll",
      "MonthsOr3MonthsForAll",
      "MonthsOr4MonthsForAll",
      "2MonthsProj6MonthsRet",
      "ActualOrAddRetEndOr2MonthsProj",
      "ActualOrAddRetEndOr3MonthsProj",
      "ActualOrAddRetEndOr4MonthsProj"
    ]
  },
  { key: "likelihood", label: "Likelihood", colLetter: "H", crmColLetter: "AI", defaultFormat: "Actual", formatOptions: ["Actual", "Divide by 100", "Mapped", "ActualOrMappedByStatus"] },
  { key: "status", label: "Status", colLetter: "I", crmColLetter: "AJ", defaultFormat: "", formatOptions: [] },
  {
    key: "projectRetainer",
    label: "Project / retainer",
    colLetter: "J",
    crmColLetter: "AK",
    defaultFormat: "From CRM",
    formatOptions: [
      "From CRM",
      "All project",
      "All retainer",
      "FromCRMOrAllProject",
      "FromCRMOrAllRetainer",
      "FromCRMConvertOrAllProject",
      "FromCRMConvertOrAllRetainer"
    ]
  },
  { key: "leadSource", label: "Lead source", colLetter: "K", crmColLetter: "AL", defaultFormat: "Mapped", formatOptions: ["Mapped", "Actual"] },
  { key: "dateAddedToPipeline", label: "Date added to pipeline", colLetter: "L", crmColLetter: "AM", defaultFormat: "", formatOptions: [] },
  { key: "productLine", label: "Product line", colLetter: "M", crmColLetter: "AN", defaultFormat: "Mapped", formatOptions: ["Mapped", "Actual"] }
];

const CRM_COMMISSION_FIELDS = [
  { key: "commissionPayee", label: "Commission payee" },
  { key: "commissionRateOrAmount", label: "Commission rate / amount" },
  { key: "commissionTerms", label: "Commission terms" },
];

function formatDefaultCommissionTermsPreview(commDefs = {}, isRetainerRow = false) {
  const trig = commDefs?.defaultPaymentTrigger || "on_client_payment";
  let trigText = "When client pays";
  if (trig === "on_client_invoice") trigText = "When invoiced";
  else if (trig === "on_confirmation") trigText = "100% on confirmation";
  else if (trig === "monthly_spread") {
    const m = Math.max(1, Math.min(120, parseInt(commDefs?.defaultSpreadMonths, 10) || 3));
    const anc = commDefs?.defaultSpreadAnchor || "confirmation";
    const ancLbl = anc === "first_invoice" ? "first invoice" : anc === "job_start" ? "job start" : "confirmation";
    trigText = `Spread over ${m}m (from ${ancLbl})`;
  }
  if (isRetainerRow) {
    const rMode = commDefs?.defaultRetainerDurationMode || "ongoing";
    if (rMode === "first_x_months") {
      const rm = Math.max(1, Math.min(120, parseInt(commDefs?.defaultRetainerDurationMonths, 10) || 12));
      return `Default: ${trigText} · First ${rm}m`;
    }
    if (rMode === "one_off") {
      return `Default: ${trigText} · One-off`;
    }
  }
  return `Default: ${trigText}`;
}

function ChipInput({ values = [], onChange, placeholder = "Type and press Enter or comma..." }) {
  const [inputValue, setInputValue] = useState("");

  const addChips = (text) => {
    if (!text) return;
    const items = text
      .split(/[,;\n]+/)
      .map(s => s.trim())
      .filter(s => s && !values.includes(s));
    if (items.length > 0) {
      onChange([...values, ...items]);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addChips(inputValue);
      setInputValue("");
    } else if (e.key === "Backspace" && !inputValue && values.length > 0) {
      e.preventDefault();
      onChange(values.slice(0, -1));
    }
  };

  const handlePaste = (e) => {
    e.preventDefault();
    const pasted = e.clipboardData.getData("text");
    addChips(pasted);
  };

  const removeChip = (idxToRemove) => {
    onChange(values.filter((_, idx) => idx !== idxToRemove));
  };

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "6px",
        padding: "6px 10px",
        borderRadius: "6px",
        border: "1px solid #CBD5E1",
        background: "#FFFFFF",
        minHeight: "38px",
        boxSizing: "border-box"
      }}
    >
      {values.map((chip, idx) => (
        <span
          key={idx}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "5px",
            background: "#EFF6FF",
            border: "1px solid #BFDBFE",
            color: "#1E40AF",
            padding: "2px 8px",
            borderRadius: "4px",
            fontSize: "12px",
            fontWeight: "600",
            lineHeight: 1.4
          }}
        >
          <span>{chip}</span>
          <button
            type="button"
            onClick={() => removeChip(idx)}
            style={{
              background: "none",
              border: "none",
              color: "#6B7280",
              cursor: "pointer",
              padding: 0,
              fontSize: "12px",
              lineHeight: 1,
              display: "flex",
              alignItems: "center"
            }}
          >
            ✕
          </button>
        </span>
      ))}
      <input
        type="text"
        value={inputValue}
        onChange={(e) => setInputValue(e.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onBlur={() => {
          if (inputValue.trim()) {
            addChips(inputValue);
            setInputValue("");
          }
        }}
        placeholder={values.length === 0 ? placeholder : "Add more..."}
        style={{
          border: "none",
          outline: "none",
          fontSize: "12px",
          color: "#0F172A",
          flex: 1,
          minWidth: "120px",
          padding: "2px 0",
          background: "transparent"
        }}
      />
    </div>
  );
}

export function stripReadOnlySettingsForSnapshot(settingsObj) {
  if (!settingsObj || typeof settingsObj !== "object") return settingsObj;
  const next = { ...settingsObj };
  delete next.fromCache;
  delete next.lastSyncedAt;

  if (next.crm && typeof next.crm === "object") {
    const nextCrm = { ...next.crm };
    delete nextCrm.rawCrmRows;
    delete nextCrm.rawCrmHeaders;
    delete nextCrm.availableCrmHeaders;
    delete nextCrm.previewMappedJobs;
    delete nextCrm.previewConfirmedJobs;
    delete nextCrm.previewPipelineJobs;
    delete nextCrm.crmPreviewLoaded;
    next.crm = nextCrm;
  }

  if (next.main && typeof next.main === "object") {
    const nextMain = { ...next.main };
    delete nextMain.pulseStartDate;
    next.main = nextMain;
  }

  if (next.accounting && typeof next.accounting === "object") {
    const nextAcc = { ...next.accounting };
    delete nextAcc.chartOfAccounts;
    delete nextAcc.plCategories;
    delete nextAcc.sheetRemainingCategories;
    delete nextAcc.sampleInvoiceNumbers;
    next.accounting = nextAcc;
  }

  return next;
}

export default function ClientSettingsView({
  allClients = [],
  managedClient = null,
  initialClientName = "",
  initialSection = "main",
  initialSubsection = "",
  initialHighlightSettingId = "",
  onClearSubsection,
  onClearHighlightSetting,
  onSelectClient,
  onSelectSection,
  user,
  isAdmin = false,
  onRegisterNavGuard,
  onClientsChanged
}) {
  const router = useRouter();
  const appGlobals = useOptionalAppGlobals();
  const effectiveIsAdmin = Boolean(isAdmin || user?.isAdmin || user?.role === "Admin");
  const isSysAdmin = Boolean(!user?.isReadOnly && effectiveIsAdmin);

  // Client selection - user must actively select a client unless managedClient or initialClientName is set
  const [selectedClientName, setSelectedClientName] = useState(() => {
    if (managedClient?.clientName) return managedClient.clientName;
    if (initialClientName) return initialClientName;
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const c = p.get("client");
      if (c) return c;
    }
    return "";
  });

  // Active section in left sidebar
  const [activeSection, setActiveSection] = useState(() => {
    if (initialSection) {
      const match = SECTIONS.find(s => s.id === initialSection);
      if (match && (effectiveIsAdmin || !match.adminOnly)) return initialSection;
    }
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const s = p.get("section");
      if (s) {
        const match = SECTIONS.find(sec => sec.id === s);
        if (match && (effectiveIsAdmin || !match.adminOnly)) return s;
      }
    }
    return effectiveIsAdmin ? "main" : "customisation";
  });

  // Available sections for current user role (non-admins cannot access adminOnly sections)
  const visibleSections = useMemo(() => {
    return SECTIONS.filter(s => effectiveIsAdmin || !s.adminOnly);
  }, [effectiveIsAdmin]);

  // Data states
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [settings, setSettings] = useState(null);
  const isSettingsLoaded = Boolean(settings);
  const [initialSettingsSnapshot, setInitialSettingsSnapshot] = useState(null);
  const [isDirty, setIsDirty] = useState(false);
  const [fromCache, setFromCache] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);

  // Unsaved changes modal state
  const [showUnsavedModal, setShowUnsavedModal] = useState(false);
  const [pendingNavAction, setPendingNavAction] = useState(null);
  const [modalSaving, setModalSaving] = useState(false);
  const [modalSaveError, setModalSaveError] = useState("");

  // Admin Cell Reference visibility toggle
  const [showCellRefs, setShowCellRefs] = useState(true);
  const [adminSettingNotes, setAdminSettingNotes] = useState({});
  const [openReanchorSignal, setOpenReanchorSignal] = useState(0);

  // Show/hide Excel Client Secret
  const [showClientSecret, setShowClientSecret] = useState(false);

  // Bank accounts fetch & modal state
  const [fetchingBankAccounts, setFetchingBankAccounts] = useState(false);
  const [bankAccountsError, setBankAccountsError] = useState("");
  const [showBankModal, setShowBankModal] = useState(false);
  const [bankModalTarget, setBankModalTarget] = useState("cash"); // "cash" | "tax-reserve" | "non-cash"
  const [potentialBankAccounts, setPotentialBankAccounts] = useState([]);
  const [resolvedAccountingTool, setResolvedAccountingTool] = useState("");
  const [bankLastMonthLabel, setBankLastMonthLabel] = useState("");
  const [bankSearchQuery, setBankSearchQuery] = useState("");
  const [tempSelectedBankAccounts, setTempSelectedBankAccounts] = useState([]);
  const initialBankAccountsRef = useRef([]);
  const [newManualAccountName, setNewManualAccountName] = useState("");
  const [newManualTaxReserveAccountName, setNewManualTaxReserveAccountName] = useState("");
  const [newManualNonCashAccountName, setNewManualNonCashAccountName] = useState("");

  // CRM mappings testing & preview states
  const [crmPreviewLoading, setCrmPreviewLoading] = useState(false);
  const [crmPreviewError, setCrmPreviewError] = useState("");
  const [pullingCrm, setPullingCrm] = useState(false);
  const [testingCrm, setTestingCrm] = useState(false);
  const [previewJobTab, setPreviewJobTab] = useState("confirmed"); // "confirmed" or "pipeline"
  const [checkingStatuses, setCheckingStatuses] = useState(false);

  // CRM Product lines checking
  const [checkingProductLines, setCheckingProductLines] = useState(false);

  // CRM Lead sources checking
  const [checkingLeadSources, setCheckingLeadSources] = useState(false);

  // Accounting Chart of accounts fetch
  const [fetchingCoa, setFetchingCoa] = useState(false);

  // Accounting P&L pull
  const [pullingPl, setPullingPl] = useState(false);

  // Settings search filter bar
  const [settingsSearchQuery, setSettingsSearchQuery] = useState("");
  const [highlightedSettingId, setHighlightedSettingId] = useState("");
  const highlightTimerRef = useRef(null);

  const settingMatches = useMemo(
    () => searchClientSettings(settingsSearchQuery, { isAdmin: effectiveIsAdmin }),
    [settingsSearchQuery, effectiveIsAdmin]
  );

  const matchCountsBySection = useMemo(() => {
    const counts = {};
    for (const m of settingMatches) {
      counts[m.section] = (counts[m.section] || 0) + 1;
    }
    return counts;
  }, [settingMatches]);

  const jumpToSetting = useCallback((item) => {
    if (!item) return;
    setActiveSection(item.section);
    onSelectSection?.(item.section);
    setHighlightedSettingId(item.id);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    setTimeout(() => {
      const target = document.querySelector(`[data-setting-id="${item.id}"]`);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }, 60);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedSettingId("");
    }, 2200);
  }, [onSelectSection]);

  useEffect(() => {
    if (!initialHighlightSettingId || !isSettingsLoaded) return;
    const match = CLIENT_SETTINGS_SEARCH_INDEX.find(
      (item) => item.id === initialHighlightSettingId && (effectiveIsAdmin || !item.adminOnly)
    );
    if (match) {
      jumpToSetting(match);
    }
    onClearHighlightSetting?.();
  }, [initialHighlightSettingId, isSettingsLoaded, effectiveIsAdmin, jumpToSetting, onClearHighlightSetting]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const settingHighlightStyle = (settingId) =>
    highlightedSettingId && settingId && highlightedSettingId === settingId
      ? {
        outline: "2px solid #2563EB",
        outlineOffset: "4px",
        borderRadius: "8px",
        background: "#EFF6FF",
        transition: "all 0.2s ease"
      }
      : { transition: "all 0.2s ease" };

  const rawCrmHeaders = settings?.crm?.rawCrmHeaders;
  const availableCrmHeaders = settings?.crm?.availableCrmHeaders;
  const positionalCrmHeaders = useMemo(
    () => resolvePositionalCrmHeaders({ rawCrmHeaders, availableCrmHeaders }),
    [rawCrmHeaders, availableCrmHeaders]
  );

  // Live dynamic CRM transformation engine - only runs when CRM or Jobs tab is active
  const dynamicCrmData = useMemo(() => {
    if (activeSection !== "crm" && activeSection !== "jobs") {
      return { mappedJobs: [], confirmedJobs: [], pipelineJobs: [] };
    }

    const rawRows = settings?.crm?.rawCrmRows;
    const isJobCostingMode = settings?.jobs?.jobCostingStyle === "JobCosting";
    const mappings = settings?.crm?.fieldMappings || CRM_PULSE_FIELDS.map(f => ({
      key: f.key,
      label: isJobCostingMode && f.key === "directCosts" ? "External costs" : f.label,
      crmField: "",
      formatRule: f.defaultFormat
    }));
    const jobDefs = settings?.crm?.jobDefinitions || {};
    const statusMappings = settings?.crmStatusMapping || [];
    const leadMappings = settings?.jobs?.leadSourceMappings || [];
    const prodMappings = settings?.jobs?.productLineMappings || [];

    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return {
        mappedJobs: settings?.crm?.previewMappedJobs || [],
        confirmedJobs: settings?.crm?.previewConfirmedJobs || [],
        pipelineJobs: settings?.crm?.previewPipelineJobs || []
      };
    }

    return transformCrmRows({
      headers: positionalCrmHeaders,
      rawRows,
      fieldMappings: mappings,
      jobDefinitions: jobDefs,
      crmStatusMappings: statusMappings,
      leadSourceMappings: leadMappings,
      productLineMappings: prodMappings
    });
  }, [
    activeSection,
    settings?.crm?.rawCrmRows,
    positionalCrmHeaders,
    settings?.crm?.fieldMappings,
    settings?.jobs?.jobCostingStyle,
    settings?.crm?.jobDefinitions,
    settings?.crmStatusMapping,
    settings?.jobs?.leadSourceMappings,
    settings?.jobs?.productLineMappings,
    settings?.crm?.previewMappedJobs,
    settings?.crm?.previewConfirmedJobs,
    settings?.crm?.previewPipelineJobs
  ]);

  const displayedMappedJobs = dynamicCrmData.mappedJobs;
  const displayedConfirmedJobs = dynamicCrmData.confirmedJobs;
  const displayedPipelineJobs = dynamicCrmData.pipelineJobs;

  const crmRawHeaderIndexMap = useMemo(() => {
    return buildCrmHeaderIndexMap(positionalCrmHeaders);
  }, [positionalCrmHeaders]);
  // Resolve active client object
  const activeClientObj = useMemo(() => {
    if (managedClient?.clientName === selectedClientName) return managedClient;
    return allClients.find(c => c.clientName === selectedClientName) || null;
  }, [allClients, managedClient, selectedClientName]);

  // Handle client selection switch with clean modal confirmation if changes are pending
  const handleClientChange = useCallback((nextClient) => {
    if (nextClient === selectedClientName) return;
    if (isDirty) {
      setPendingNavAction(() => () => {
        setSettings(null);
        setIsDirty(false);
        setErrorMsg("");
        dismissToast("client-settings-save-error");
        setLastSyncedAt(null);
        loadedClientRef.current = null;
        crmPreviewLoadedClientRef.current = null;
        setCrmPreviewError("");
        setSelectedClientName(nextClient);
        onSelectClient?.(nextClient);
      });
      setModalSaveError("");
      setShowUnsavedModal(true);
      return;
    }
    // Clear old client settings immediately so they disappear while new client loads
    setSettings(null);
    setIsDirty(false);
    setErrorMsg("");
    dismissToast("client-settings-save-error");
    setLastSyncedAt(null);
    loadedClientRef.current = null;
    crmPreviewLoadedClientRef.current = null;
    setCrmPreviewError("");
    setSelectedClientName(nextClient);
    onSelectClient?.(nextClient);
  }, [isDirty, selectedClientName, onSelectClient]);

  const prevInitialClientNameRef = useRef(initialClientName);
  // Keep selectedClientName synced with managedClient or initialClientName
  useEffect(() => {
    if (managedClient?.clientName && managedClient.clientName !== selectedClientName) {
      setSettings(null);
      setIsDirty(false);
      setErrorMsg("");
      dismissToast("client-settings-save-error");
      setLastSyncedAt(null);
      loadedClientRef.current = null;
      crmPreviewLoadedClientRef.current = null;
      setCrmPreviewError("");
      setSelectedClientName(managedClient.clientName);
    } else if (initialClientName !== prevInitialClientNameRef.current) {
      prevInitialClientNameRef.current = initialClientName;
      if (initialClientName && initialClientName !== selectedClientName && !managedClient) {
        setSettings(null);
        setIsDirty(false);
        setErrorMsg("");
        dismissToast("client-settings-save-error");
        setLastSyncedAt(null);
        loadedClientRef.current = null;
        crmPreviewLoadedClientRef.current = null;
        setCrmPreviewError("");
        setSelectedClientName(initialClientName);
      }
    }
  }, [managedClient, initialClientName, selectedClientName]);

  useEffect(() => {
    setSettingsSearchQuery("");
    setBankSearchQuery("");
    setBankLastMonthLabel("");
    setNewManualTaxReserveAccountName("");
    setPreviewJobTab("confirmed");
    setShowClientSecret(false);
    setShowBankModal(false);
  }, [selectedClientName]);

  const prevInitialSectionRef = useRef(initialSection);
  useEffect(() => {
    if (initialSection !== prevInitialSectionRef.current) {
      prevInitialSectionRef.current = initialSection;
      if (initialSection && initialSection !== activeSection) {
        const match = SECTIONS.find(s => s.id === initialSection);
        if (match && (effectiveIsAdmin || !match.adminOnly)) {
          setActiveSection(initialSection);
        }
      }
    }
  }, [initialSection, activeSection, effectiveIsAdmin]);

  // Ensure non-admins cannot remain on admin-only sections
  useEffect(() => {
    if (!effectiveIsAdmin) {
      const match = SECTIONS.find(s => s.id === activeSection);
      if (match?.adminOnly) {
        setActiveSection("customisation");
      }
    }
  }, [effectiveIsAdmin, activeSection]);

  // Track whether we've already scrolled to the requested subsection
  const scrolledSubsectionRef = useRef("");

  // Auto-scroll to requested subsection (e.g. #settings-integration-tools)
  useEffect(() => {
    let targetSub = initialSubsection;
    if (!targetSub && typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      targetSub = p.get("subsection") || "";
    }
    if (
      targetSub === "integration-tools" &&
      isSettingsLoaded &&
      activeSection === "main" &&
      scrolledSubsectionRef.current !== targetSub
    ) {
      scrolledSubsectionRef.current = targetSub;
      const timer = setTimeout(() => {
        const el = document.getElementById("settings-integration-tools");
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
          el.style.transition = "background-color 0.4s ease, border-color 0.4s ease";
          el.style.backgroundColor = "rgba(14, 165, 233, 0.08)";
          el.style.borderRadius = "8px";
          el.style.padding = "16px";
          setTimeout(() => {
            if (el) {
              el.style.backgroundColor = "transparent";
              el.style.padding = "20px 0 0 0";
            }
          }, 2400);
        }

        // Clean up subsection from URL and parent state so it doesn't remain sticky
        onClearSubsection?.();
        if (typeof window !== "undefined") {
          const url = new URL(window.location.href);
          if (url.searchParams.has("subsection")) {
            url.searchParams.delete("subsection");
            window.history.replaceState(window.history.state, "", url.pathname + url.search);
          }
        }
      }, 200);
      return () => clearTimeout(timer);
    }
  }, [initialSubsection, isSettingsLoaded, activeSection, onClearSubsection]);

  useEffect(() => {
    if (!initialSubsection) {
      scrolledSubsectionRef.current = "";
    }
  }, [initialSubsection]);

  // Register navigation guard with parent views (e.g. NavShell tabs, PMA System settings tab)
  useEffect(() => {
    if (isDirty) {
      const guard = (proceedFn) => {
        setPendingNavAction(() => proceedFn);
        setModalSaveError("");
        setShowUnsavedModal(true);
      };
      onRegisterNavGuard?.(guard);
      return () => {
        onRegisterNavGuard?.(null);
      };
    } else {
      onRegisterNavGuard?.(null);
    }
  }, [isDirty, onRegisterNavGuard]);

  // Window beforeunload prompt (browser refresh, close tab, etc.)
  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = "You have unsaved changes. Are you sure you want to leave?";
        return e.returnValue;
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  // Next.js router route change interception
  useEffect(() => {
    if (!router?.events) return;
    const handleRouteChange = (url) => {
      if (isDirty) {
        const answer = window.confirm(`You have unsaved changes for ${selectedClientName}. Are you sure you want to discard them and navigate away?`);
        if (!answer) {
          router.events.emit("routeChangeError");
          throw "Abort route change due to unsaved changes";
        }
      }
    };
    router.events.on("routeChangeStart", handleRouteChange);
    return () => router.events.off("routeChangeStart", handleRouteChange);
  }, [isDirty, selectedClientName, router]);

  const activeClientObjRef = useRef(activeClientObj);
  useEffect(() => {
    activeClientObjRef.current = activeClientObj;
  }, [activeClientObj]);

  const activeSectionRef = useRef(activeSection);
  useEffect(() => {
    activeSectionRef.current = activeSection;
  }, [activeSection]);

  const loadedClientRef = useRef(null);
  const crmPreviewLoadedClientRef = useRef(null);

  // Lazily fetch heavy CRM raw rows & preview job tables when opening CRM or Jobs sections
  const fetchCrmPreview = useCallback(async (bypassCache = false) => {
    const client = activeClientObjRef.current;
    if (!client?.clientName || !client?.clientId) return;

    const targetClientName = client.clientName;
    setCrmPreviewLoading(true);
    setCrmPreviewError("");

    try {
      const q = new URLSearchParams({
        clientName: targetClientName,
        clientId: client.clientId,
        mode: "crm_preview",
        bypassCache: bypassCache ? "true" : "false"
      });

      const res = await fetch(`/api/client-settings?${q.toString()}`);
      const data = await res.json();

      if (activeClientObjRef.current?.clientName !== targetClientName) return;

      if (data.success && data.crmPreview) {
        const p = data.crmPreview;
        setSettings(prev => {
          if (!prev || prev.clientName !== targetClientName) return prev;
          return {
            ...prev,
            crm: {
              ...prev.crm,
              rawCrmHeaders: Array.isArray(p.rawCrmHeaders) && p.rawCrmHeaders.length > 0
                ? p.rawCrmHeaders
                : (prev.crm?.rawCrmHeaders || []),
              availableCrmHeaders: Array.isArray(p.availableCrmHeaders) && p.availableCrmHeaders.length > 0
                ? p.availableCrmHeaders
                : (prev.crm?.availableCrmHeaders || []),
              rawCrmRows: Array.isArray(p.rawCrmRows) ? p.rawCrmRows : [],
              previewMappedJobs: Array.isArray(p.previewMappedJobs) ? p.previewMappedJobs : [],
              previewConfirmedJobs: Array.isArray(p.previewConfirmedJobs) ? p.previewConfirmedJobs : [],
              previewPipelineJobs: Array.isArray(p.previewPipelineJobs) ? p.previewPipelineJobs : [],
              crmPreviewLoaded: true
            }
          };
        });
      } else {
        const msg = data.error || "Failed to load CRM preview data.";
        setCrmPreviewError(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    } catch (err) {
      if (activeClientObjRef.current?.clientName === targetClientName) {
        const msg = "Error loading CRM preview: " + err.message;
        setCrmPreviewError(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    } finally {
      if (activeClientObjRef.current?.clientName === targetClientName) {
        setCrmPreviewLoading(false);
      }
    }
  }, [effectiveIsAdmin]);

  // Fetch settings from API
  const fetchSettings = useCallback(async (bypassCache = false) => {
    const client = activeClientObjRef.current;
    if (!client?.clientName || !client?.clientId) {
      setSettings(null);
      return;
    }

    const targetClientName = client.clientName;

    if (bypassCache) {
      crmPreviewLoadedClientRef.current = null;
      setCrmPreviewError("");
    }

    setSettings(prev => {
      // Clear settings immediately if switching to a different client
      if (prev && prev.clientName !== targetClientName) {
        return null;
      }
      return prev;
    });

    setLoading(true);
    setErrorMsg("");
    dismissToast("client-settings-save");
    dismissToast("client-settings-save-error");

    try {
      const q = new URLSearchParams({
        clientName: targetClientName,
        clientId: client.clientId,
        bypassCache: bypassCache ? "true" : "false"
      });

      const res = await fetch(`/api/client-settings?${q.toString()}`);
      const data = await res.json();

      if (activeClientObjRef.current?.clientName !== targetClientName) return;

      if (data.success && data.settings) {
        if (isSysAdmin && data.masterSheetSettingNotes && typeof data.masterSheetSettingNotes === "object") {
          setAdminSettingNotes(data.masterSheetSettingNotes);
        }
        setSettings(data.settings);
        setInitialSettingsSnapshot(JSON.stringify(stripReadOnlySettingsForSnapshot(data.settings)));
        setIsDirty(false);
        setFromCache(Boolean(data.settings.fromCache));
        setLastSyncedAt(data.settings.lastSyncedAt || new Date().toISOString());

        const curSection = activeSectionRef.current;
        if (bypassCache && (curSection === "crm" || curSection === "jobs")) {
          crmPreviewLoadedClientRef.current = targetClientName;
          fetchCrmPreview(true);
        }
      } else {
        const msg = data.error || "Failed to load client settings.";
        setErrorMsg(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    } catch (err) {
      const msg = "Error: " + err.message;
      setErrorMsg(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setLoading(false);
    }
  }, [fetchCrmPreview, effectiveIsAdmin, isSysAdmin]);

  // Initial load on client change - only load when client is actively selected and not yet loaded
  useEffect(() => {
    if (!selectedClientName) {
      loadedClientRef.current = null;
      crmPreviewLoadedClientRef.current = null;
      setCrmPreviewError("");
      setSettings(null);
      setLoading(false);
      return;
    }

    const client = activeClientObjRef.current;
    if (!client?.clientId) {
      return; // Wait until client metadata with clientId is ready
    }

    if (loadedClientRef.current !== selectedClientName) {
      loadedClientRef.current = selectedClientName;
      fetchSettings(false);
    }
  }, [selectedClientName, activeClientObj?.clientId, fetchSettings]);

  // Trigger on-demand CRM preview fetch when navigating to CRM or Jobs section
  useEffect(() => {
    if (!settings || !selectedClientName || settings.clientName !== selectedClientName) return;
    if (activeSection !== "crm" && activeSection !== "jobs") return;
    if (settings.crm?.crmPreviewLoaded) {
      crmPreviewLoadedClientRef.current = selectedClientName;
      return;
    }
    if (crmPreviewLoadedClientRef.current !== selectedClientName) {
      crmPreviewLoadedClientRef.current = selectedClientName;
      fetchCrmPreview(false);
    }
  }, [settings, selectedClientName, activeSection, fetchCrmPreview]);

  // Dirty check
  const updateSettingsField = useCallback((updaterFn) => {
    setSettings(prev => {
      if (!prev) return prev;
      const next = typeof updaterFn === "function" ? updaterFn(prev) : { ...prev, ...updaterFn };
      setIsDirty(JSON.stringify(stripReadOnlySettingsForSnapshot(next)) !== initialSettingsSnapshot);
      return next;
    });
  }, [initialSettingsSnapshot]);

  // Save handler - returns boolean success status
  const handleSave = async (options = {}) => {
    if (!settings || !activeClientObj) return false;

    setSaving(true);
    setErrorMsg("");
    dismissToast("client-settings-save-error");

    try {
      const cleanSettings = stripReadOnlySettingsForSnapshot(settings);
      let settingsToSave = cleanSettings;
      if (initialSettingsSnapshot) {
        try {
          const initialObj = JSON.parse(initialSettingsSnapshot);
          if (initialObj && typeof initialObj === "object") {
            const sectionKeys = [
              "main",
              "customisation",
              "accounting",
              "crm",
              "crmStatusMapping",
              "jobs",
              "automation",
              "pulse"
            ];
            const delta = {};
            let hasDeltaSection = false;
            for (const key of sectionKeys) {
              if (cleanSettings[key] === undefined) continue;
              if (
                (key === "customisation" && options.resetKpiToParent) ||
                JSON.stringify(cleanSettings[key]) !== JSON.stringify(initialObj[key])
              ) {
                delta[key] = cleanSettings[key];
                hasDeltaSection = true;
              }
            }
            if (hasDeltaSection) {
              settingsToSave = delta;
            }
          }
        } catch {
          settingsToSave = cleanSettings;
        }
      }

      const payload = {
        clientName: activeClientObj.clientName,
        clientId: activeClientObj.clientId,
        settings: settingsToSave,
        resetKpiToParent: Boolean(options.resetKpiToParent)
      };

      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      const data = await res.json();
      if (data.success) {
        appGlobals?.invalidateCachedClientData?.(activeClientObj?.clientId);
        toast.success(
          effectiveIsAdmin ? "All settings saved successfully to sheets and cache" : "All settings saved successfully",
          { id: "client-settings-save", duration: 4000 }
        );
        setIsDirty(false);
        setInitialSettingsSnapshot(JSON.stringify(cleanSettings));
        setLastSyncedAt(data.savedAt || new Date().toISOString());
        return true;
      } else {
        const msg = data.error || "Failed to save settings.";
        toast.error(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "client-settings-save-error" });
        return false;
      }
    } catch (err) {
      const msg = "Save error: " + err.message;
      toast.error(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "client-settings-save-error" });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleModalSaveAndContinue = async () => {
    setModalSaving(true);
    setModalSaveError("");
    const success = await handleSave();
    setModalSaving(false);
    if (success) {
      setShowUnsavedModal(false);
      setIsDirty(false);
      const action = pendingNavAction;
      setPendingNavAction(null);
      if (typeof action === "function") {
        action();
      }
    } else {
      setModalSaveError("Failed to save changes. Please try again or discard.");
    }
  };

  const handleModalDiscardAndContinue = () => {
    setShowUnsavedModal(false);
    setIsDirty(false);
    setModalSaveError("");
    const action = pendingNavAction;
    setPendingNavAction(null);
    if (typeof action === "function") {
      action();
    }
  };

  const handleModalCancel = () => {
    setShowUnsavedModal(false);
    setPendingNavAction(null);
    setModalSaveError("");
  };

  useModalEscape(Boolean(showUnsavedModal), handleModalCancel, {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(modalSaving || saving),
  });

  useModalEscape(Boolean(showBankModal), () => setShowBankModal(false), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: (() => {
      const a = [...(tempSelectedBankAccounts || [])].sort();
      const b = [...(initialBankAccountsRef.current || [])].sort();
      return a.length !== b.length || a.some((v, i) => v !== b[i]);
    })(),
  });

  // Undo / cancel all unsaved modifications
  const handleCancelChanges = () => {
    if (!initialSettingsSnapshot) return;
    try {
      const original = JSON.parse(initialSettingsSnapshot);
      setSettings(prev => ({
        ...original,
        fromCache: prev?.fromCache,
        lastSyncedAt: prev?.lastSyncedAt,
        crm: original.crm ? {
          ...original.crm,
          rawCrmHeaders: prev?.crm?.rawCrmHeaders || [],
          availableCrmHeaders: prev?.crm?.availableCrmHeaders || [],
          rawCrmRows: prev?.crm?.rawCrmRows || [],
          previewMappedJobs: prev?.crm?.previewMappedJobs || [],
          previewConfirmedJobs: prev?.crm?.previewConfirmedJobs || [],
          previewPipelineJobs: prev?.crm?.previewPipelineJobs || [],
          crmPreviewLoaded: Boolean(prev?.crm?.crmPreviewLoaded)
        } : original.crm,
        accounting: original.accounting ? {
          ...original.accounting,
          chartOfAccounts: prev?.accounting?.chartOfAccounts || [],
          plCategories: prev?.accounting?.plCategories || [],
          sheetRemainingCategories: prev?.accounting?.sheetRemainingCategories || [],
          sampleInvoiceNumbers: prev?.accounting?.sampleInvoiceNumbers || []
        } : original.accounting
      }));
      setIsDirty(false);
      setErrorMsg("");
      dismissToast("client-settings-save-error");
    } catch (err) {
      console.error("Failed to cancel changes:", err);
    }
  };

  // KPI reset to system defaults handler
  const handleResetKpi = async () => {
    if (!window.confirm(effectiveIsAdmin
      ? "Are you sure you want to reset KPI colouring rules to system defaults? This will restore the live template formula."
      : "Are you sure you want to reset KPI colouring rules to system defaults?"
    )) {
      return;
    }
    await handleSave({ resetKpiToParent: true });
    await fetchSettings(true);
  };

  // Cell reference badge helper (Only visible to Admins)
  const renderCellRef = (cell) => {
    if (!effectiveIsAdmin || !showCellRefs || !cell) return null;
    return (
      <div style={{ fontSize: "11px", color: "#94A3B8", marginTop: "3px", fontFamily: "monospace" }}>
        Cell: {cell}
      </div>
    );
  };

  // Role-aware contextual help tooltip helper (admin technical reference gated to system admins)
  const renderAdminNote = (helpKey, legacyNoteKey = "") => {
    if (!helpKey) return null;
    const fallbackKey = legacyNoteKey || helpKey;
    const fallbackNotes = isSysAdmin ? adminSettingNotes?.[fallbackKey] : null;
    return (
      <HelpTooltip
        helpKey={helpKey}
        isAdmin={isSysAdmin}
        technicalNotes={fallbackNotes}
      />
    );
  };

  // Switch helper
  const renderToggle = (label, checked, onChange, subtitle = null, cell = null, settingId = "", helpKey = "") => (
    <div
      data-setting-id={settingId || undefined}
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        padding: "12px 8px",
        borderBottom: "1px solid #F1F5F9",
        gap: "12px",
        ...settingHighlightStyle(settingId)
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: "13px", fontWeight: "600", color: "#1E293B", display: "flex", alignItems: "center", gap: "5px" }}>
          <span>{label}</span>
          {helpKey && renderAdminNote(helpKey)}
        </div>
        {subtitle && <div style={{ fontSize: "12px", color: "#64748B", marginTop: "2px" }}>{subtitle}</div>}
        {renderCellRef(cell)}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        style={{
          width: "44px",
          height: "24px",
          borderRadius: "12px",
          background: checked ? "#0066CC" : "#CBD5E1",
          border: "none",
          cursor: "pointer",
          position: "relative",
          transition: "background 0.2s ease",
          padding: 0,
          flexShrink: 0
        }}
      >
        <span
          style={{
            position: "absolute",
            top: "2px",
            left: checked ? "22px" : "2px",
            width: "20px",
            height: "20px",
            borderRadius: "10px",
            background: "#FFFFFF",
            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
            transition: "left 0.2s ease"
          }}
        />
      </button>
    </div>
  );

  // Bank accounts helpers & handlers
  const normalizeBankKey = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");

  const formatBankAccountBalance = (val, accountCurrency) => {
    const num = Number(val);
    if (!Number.isFinite(num)) return "";
    const curr = String(accountCurrency || "").trim().toUpperCase();
    const symbolMap = {
      GBP: "£",
      USD: "$",
      EUR: "€",
      AUD: "A$",
      CAD: "C$",
      NZD: "NZ$",
    };
    const symbol = Object.prototype.hasOwnProperty.call(symbolMap, curr)
      ? symbolMap[curr]
      : (settings?.customisation?.currencySymbol || "£");
    const abs = Math.abs(num);
    const formatted = abs.toLocaleString("en-GB", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return num < 0 ? `-${symbol}${formatted}` : `${symbol}${formatted}`;
  };

  const formatLastMonthTxnLabel = (count, capped = false) => {
    if (count === null || count === undefined || !Number.isFinite(Number(count))) return "";
    const n = Number(count);
    if (capped) return `(${n.toLocaleString("en-GB")}+ transactions last month)`;
    if (n === 1) return "(1 transaction last month)";
    return `(${n.toLocaleString("en-GB")} transactions last month)`;
  };

  const combinedModalAccounts = useMemo(() => {
    const list = [...potentialBankAccounts];
    const seenNames = new Set(list.map(a => String(a.name || "").toLowerCase().trim()));
    const existingList = bankModalTarget === "non-cash"
      ? (settings?.accounting?.nonCashBankAccounts || [])
      : bankModalTarget === "tax-reserve"
        ? (settings?.accounting?.taxReserveBankAccounts || [])
        : (settings?.accounting?.bankAccounts || []);
    existingList.forEach(existingName => {
      const clean = String(existingName || "").toLowerCase().trim();
      if (clean && !seenNames.has(clean)) {
        list.push({
          id: `custom-${clean}`,
          name: existingName,
          code: "",
          currency: "",
          status: "MANUAL",
          subType: "Manual entry"
        });
        seenNames.add(clean);
      }
    });
    return list;
  }, [potentialBankAccounts, settings?.accounting?.bankAccounts, settings?.accounting?.taxReserveBankAccounts, settings?.accounting?.nonCashBankAccounts, bankModalTarget]);

  const filteredModalAccounts = useMemo(() => {
    if (!bankSearchQuery.trim()) return combinedModalAccounts;
    const q = bankSearchQuery.toLowerCase().trim();
    return combinedModalAccounts.filter(acc =>
      (acc.name && acc.name.toLowerCase().includes(q)) ||
      (acc.code && acc.code.toLowerCase().includes(q)) ||
      (acc.currency && acc.currency.toLowerCase().includes(q)) ||
      (acc.subType && acc.subType.toLowerCase().includes(q)) ||
      (acc.type && acc.type.toLowerCase().includes(q)) ||
      (acc.accountType && acc.accountType.toLowerCase().includes(q))
    );
  }, [combinedModalAccounts, bankSearchQuery]);

  const handleFetchBankAccounts = async (target = "cash") => {
    if (!activeClientObj?.clientName) return;
    setBankModalTarget(target);
    setFetchingBankAccounts(true);
    setBankAccountsError("");
    dismissToast("client-settings-bank-accounts");

    try {
      const q = new URLSearchParams({
        clientName: activeClientObj.clientName,
        clientId: activeClientObj.clientId || "",
        tool: settings?.accounting?.toolInUse || ""
      });

      const res = await fetch(`/api/client-settings/bank-accounts?${q.toString()}`);
      const data = await res.json();

      if (data.success && Array.isArray(data.accounts)) {
        setResolvedAccountingTool(data.tool || "accounting tool");
        setBankLastMonthLabel(data.lastMonthLabel || "");
        setPotentialBankAccounts(data.accounts);
        if (target === "non-cash") {
          const initial = [...(settings?.accounting?.nonCashBankAccounts || [])];
          initialBankAccountsRef.current = initial;
          setTempSelectedBankAccounts(initial);
        } else if (target === "tax-reserve") {
          const initial = [...(settings?.accounting?.taxReserveBankAccounts || [])];
          initialBankAccountsRef.current = initial;
          setTempSelectedBankAccounts(initial);
        } else {
          const initial = [...(settings?.accounting?.bankAccounts || [])];
          initialBankAccountsRef.current = initial;
          setTempSelectedBankAccounts(initial);
        }
        setBankSearchQuery("");
        setShowBankModal(true);
      } else {
        const msg = data.error || "Failed to fetch bank accounts from accounting tool.";
        setBankAccountsError(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    } catch (err) {
      const msg = "Error: " + err.message;
      setBankAccountsError(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setFetchingBankAccounts(false);
    }
  };

  const handleToggleBankAccount = (name) => {
    if (!name) return;
    const maxLimit = bankModalTarget === "cash" ? 10 : 6;
    const cellRange = bankModalTarget === "non-cash"
      ? "KeyInfo!H23:I28"
      : bankModalTarget === "cash"
        ? "KeyInfo!H12:I21"
        : "";
    const label = bankModalTarget === "non-cash"
      ? "non-cash bank accounts"
      : bankModalTarget === "tax-reserve"
        ? "tax reserve accounts"
        : "bank accounts";

    setTempSelectedBankAccounts(prev => {
      const exists = prev.includes(name);
      if (exists) {
        return prev.filter(n => n !== name);
      } else {
        if (prev.length >= maxLimit) {
          alert(`Maximum ${maxLimit} ${label} allowed${effectiveIsAdmin && cellRange ? ` (${cellRange})` : ""}. Please uncheck an account before selecting another.`);
          return prev;
        }
        return [...prev, name];
      }
    });
  };

  const handleApplyBankSelection = () => {
    const existingCashDetails = settings?.accounting?.bankAccountDetails || [];
    const existingTaxDetails = settings?.accounting?.taxReserveBankAccountDetails || [];
    const existingNonCashDetails = settings?.accounting?.nonCashBankAccountDetails || [];

    const buildNormalizedEntries = (names = [], details = [], ids = [], { keepSavingsRole = false, forceRole = "" } = {}) =>
      names.map((name, i) => {
        const key = normalizeBankKey(name);
        const dMatch = details.find(d => d.name === name || normalizeBankKey(d.name) === key);
        const id = String(dMatch?.id || ids[i] || "").trim();
        const role = forceRole || (keepSavingsRole && dMatch?.accountRole === "savings" ? "savings" : "");
        return { name, id, ...(role ? { accountRole: role } : {}) };
      });

    const matchesSelected = (entry, selectedIdSet, selectedNameSet) => {
      const id = String(entry?.id || "").trim().toLowerCase();
      return Boolean((id && selectedIdSet.has(id)) || selectedNameSet.has(normalizeBankKey(entry?.name)));
    };

    const resolveSelectedId = (name, fallbacks = []) => {
      const key = normalizeBankKey(name);
      const match = potentialBankAccounts.find(p => p.name === name);
      if (match?.id) return String(match.id).trim();
      for (const list of fallbacks) {
        const found = list.find(d => d.name === name || normalizeBankKey(d.name) === key);
        if (found?.id) return String(found.id).trim();
      }
      return "";
    };

    const formatMovedSummary = (moves) => {
      const parts = moves
        .filter((m) => m.count > 0)
        .map((m) => `${m.count} from ${m.label}`);
      if (parts.length === 0) return "";
      const total = moves.reduce((s, m) => s + m.count, 0);
      return ` Moved ${parts.join(" and ")} (${total} ${total === 1 ? "account" : "accounts"} reassigned).`;
    };

    const prevCashEntries = buildNormalizedEntries(
      settings?.accounting?.bankAccounts || [],
      existingCashDetails,
      settings?.accounting?.bankAccountIds || [],
      { keepSavingsRole: true }
    );
    const prevTaxEntries = buildNormalizedEntries(
      settings?.accounting?.taxReserveBankAccounts || [],
      existingTaxDetails,
      settings?.accounting?.taxReserveBankAccountIds || [],
      { forceRole: "tax_reserve" }
    );
    const prevNonCashEntries = buildNormalizedEntries(
      settings?.accounting?.nonCashBankAccounts || [],
      existingNonCashDetails,
      settings?.accounting?.nonCashBankAccountIds || []
    );

    if (bankModalTarget === "non-cash") {
      const details = tempSelectedBankAccounts.map(name => ({
        name,
        id: resolveSelectedId(name, [existingNonCashDetails, existingCashDetails, existingTaxDetails]),
      }));
      const selectedIdSet = new Set(details.map(d => d.id.toLowerCase()).filter(Boolean));
      const selectedNameSet = new Set(details.map(d => normalizeBankKey(d.name)).filter(Boolean));

      const nextCash = prevCashEntries.filter(d => !matchesSelected(d, selectedIdSet, selectedNameSet));
      const nextTax = prevTaxEntries.filter(d => !matchesSelected(d, selectedIdSet, selectedNameSet));
      const movedCashCount = prevCashEntries.length - nextCash.length;
      const movedTaxCount = prevTaxEntries.length - nextTax.length;

      updateSettingsField(prev => ({
        ...prev,
        accounting: {
          ...prev.accounting,
          nonCashBankAccounts: details.map(d => d.name),
          nonCashBankAccountIds: details.map(d => d.id || ""),
          nonCashBankAccountDetails: details,
          ...(movedCashCount > 0
            ? {
              bankAccounts: nextCash.map(d => d.name),
              bankAccountIds: nextCash.map(d => d.id || ""),
              bankAccountDetails: nextCash,
            }
            : {}),
          ...(movedTaxCount > 0
            ? {
              taxReserveBankAccounts: nextTax.map(d => d.name),
              taxReserveBankAccountIds: nextTax.map(d => d.id || ""),
              taxReserveBankAccountDetails: nextTax,
            }
            : {}),
        }
      }));
      setShowBankModal(false);
      const movedNote = formatMovedSummary([
        { count: movedCashCount, label: "cash" },
        { count: movedTaxCount, label: "tax reserve" },
      ]);
      toast.info(
        `Updated non-cash bank accounts list (${details.length} selected).${movedNote} Remember to click "Save changes" to ${effectiveIsAdmin ? "persist to sheets" : "save your updates"}.`,
        { id: "client-settings-bank-accounts", duration: 7000 }
      );
    } else if (bankModalTarget === "tax-reserve") {
      const details = tempSelectedBankAccounts.map(name => ({
        name,
        id: resolveSelectedId(name, [existingTaxDetails, existingCashDetails, existingNonCashDetails]),
        accountRole: "tax_reserve"
      }));
      const selectedIdSet = new Set(details.map(d => d.id.toLowerCase()).filter(Boolean));
      const selectedNameSet = new Set(details.map(d => normalizeBankKey(d.name)).filter(Boolean));

      const nextCash = prevCashEntries.filter(d => !matchesSelected(d, selectedIdSet, selectedNameSet));
      const nextNonCash = prevNonCashEntries.filter(d => !matchesSelected(d, selectedIdSet, selectedNameSet));
      const movedCashCount = prevCashEntries.length - nextCash.length;
      const movedNonCashCount = prevNonCashEntries.length - nextNonCash.length;

      updateSettingsField(prev => ({
        ...prev,
        accounting: {
          ...prev.accounting,
          taxReserveBankAccounts: details.map(d => d.name),
          taxReserveBankAccountIds: details.map(d => d.id || ""),
          taxReserveBankAccountDetails: details,
          ...(movedCashCount > 0
            ? {
              bankAccounts: nextCash.map(d => d.name),
              bankAccountIds: nextCash.map(d => d.id || ""),
              bankAccountDetails: nextCash,
            }
            : {}),
          ...(movedNonCashCount > 0
            ? {
              nonCashBankAccounts: nextNonCash.map(d => d.name),
              nonCashBankAccountIds: nextNonCash.map(d => d.id || ""),
              nonCashBankAccountDetails: nextNonCash,
            }
            : {}),
        }
      }));
      setShowBankModal(false);
      const movedNote = formatMovedSummary([
        { count: movedCashCount, label: "cash" },
        { count: movedNonCashCount, label: "non-cash" },
      ]);
      toast.info(
        `Updated tax reserve accounts list (${details.length} selected).${movedNote} Remember to click "Save changes" to ${effectiveIsAdmin ? "persist changes" : "save your updates"}.`,
        { id: "client-settings-bank-accounts", duration: 7000 }
      );
    } else {
      const details = tempSelectedBankAccounts.map(name => {
        const key = normalizeBankKey(name);
        const existingMatch =
          existingCashDetails.find(d => d.name === name || normalizeBankKey(d.name) === key) ||
          existingTaxDetails.find(d => d.name === name || normalizeBankKey(d.name) === key) ||
          existingNonCashDetails.find(d => d.name === name || normalizeBankKey(d.name) === key);
        const role = existingMatch?.accountRole === "savings" ? "savings" : undefined;
        return {
          name,
          id: resolveSelectedId(name, [existingCashDetails, existingTaxDetails, existingNonCashDetails]),
          ...(role ? { accountRole: role } : {})
        };
      });
      const selectedIdSet = new Set(details.map(d => d.id.toLowerCase()).filter(Boolean));
      const selectedNameSet = new Set(details.map(d => normalizeBankKey(d.name)).filter(Boolean));

      const nextTax = prevTaxEntries.filter(d => !matchesSelected(d, selectedIdSet, selectedNameSet));
      const nextNonCash = prevNonCashEntries.filter(d => !matchesSelected(d, selectedIdSet, selectedNameSet));
      const movedTaxCount = prevTaxEntries.length - nextTax.length;
      const movedNonCashCount = prevNonCashEntries.length - nextNonCash.length;

      updateSettingsField(prev => ({
        ...prev,
        accounting: {
          ...prev.accounting,
          bankAccounts: details.map(d => d.name),
          bankAccountIds: details.map(d => d.id || ""),
          bankAccountDetails: details,
          ...(movedTaxCount > 0
            ? {
              taxReserveBankAccounts: nextTax.map(d => d.name),
              taxReserveBankAccountIds: nextTax.map(d => d.id || ""),
              taxReserveBankAccountDetails: nextTax,
            }
            : {}),
          ...(movedNonCashCount > 0
            ? {
              nonCashBankAccounts: nextNonCash.map(d => d.name),
              nonCashBankAccountIds: nextNonCash.map(d => d.id || ""),
              nonCashBankAccountDetails: nextNonCash,
            }
            : {}),
        }
      }));
      setShowBankModal(false);
      const movedNote = formatMovedSummary([
        { count: movedTaxCount, label: "tax reserve" },
        { count: movedNonCashCount, label: "non-cash" },
      ]);
      toast.info(
        `Updated bank accounts list (${details.length} selected).${movedNote} Remember to click "Save changes" to ${effectiveIsAdmin ? "persist to sheets" : "save your updates"}.`,
        { id: "client-settings-bank-accounts", duration: 7000 }
      );
    }
  };

  const handleAddManualBankAccount = () => {
    const trimmed = (newManualAccountName || "").trim();
    if (!trimmed) return;
    const currentList = settings?.accounting?.bankAccounts || [];
    if (currentList.length >= 10) {
      alert(`Maximum 10 bank accounts allowed${effectiveIsAdmin ? " (KeyInfo!H12:I21)" : ""}.`);
      return;
    }
    const key = normalizeBankKey(trimmed);
    if (currentList.some(n => normalizeBankKey(n) === key)) {
      alert("This bank account is already in the list.");
      return;
    }
    const currentDetails = settings?.accounting?.bankAccountDetails || [];
    const nextDetails = [...currentDetails, { name: trimmed, id: "" }];
    updateSettingsField(prev => {
      const currTaxNames = prev.accounting?.taxReserveBankAccounts || [];
      const currTaxDetails = prev.accounting?.taxReserveBankAccountDetails || [];
      const currTaxIds = prev.accounting?.taxReserveBankAccountIds || [];
      const nextTaxDetails = currTaxNames
        .map((name, i) => {
          const dMatch = currTaxDetails.find(d => d.name === name);
          return {
            name,
            id: String(dMatch?.id || currTaxIds[i] || "").trim(),
            accountRole: "tax_reserve"
          };
        })
        .filter(d => normalizeBankKey(d.name) !== key);

      return {
        ...prev,
        accounting: {
          ...prev.accounting,
          bankAccounts: [...currentList, trimmed],
          bankAccountIds: [...currentList, trimmed].map(n => {
            const match = nextDetails.find(d => d.name === n);
            return String(match?.id || "").trim();
          }),
          bankAccountDetails: nextDetails,
          ...(nextTaxDetails.length !== currTaxNames.length
            ? {
              taxReserveBankAccounts: nextTaxDetails.map(d => d.name),
              taxReserveBankAccountIds: nextTaxDetails.map(d => d.id || ""),
              taxReserveBankAccountDetails: nextTaxDetails
            }
            : {})
        }
      };
    });
    setNewManualAccountName("");
  };

  const handleRemoveBankAccount = (index) => {
    const currentList = [...(settings?.accounting?.bankAccounts || [])];
    const removedName = currentList.splice(index, 1)[0];
    const currentDetails = [...(settings?.accounting?.bankAccountDetails || [])].filter(d => d.name !== removedName);
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        bankAccounts: currentList,
        bankAccountIds: currentList.map(n => String(currentDetails.find(d => d.name === n)?.id || "").trim()),
        bankAccountDetails: currentDetails
      }
    }));
  };

  const handleUpdateBankAccountName = (index, newName) => {
    const currentList = [...(settings?.accounting?.bankAccounts || [])];
    const oldName = currentList[index];
    currentList[index] = newName;
    const currentDetails = [...(settings?.accounting?.bankAccountDetails || [])].map(d => {
      if (d.name === oldName) return { ...d, name: newName };
      return d;
    });
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        bankAccounts: currentList,
        bankAccountIds: currentList.map(n => String(currentDetails.find(d => d.name === n)?.id || "").trim()),
        bankAccountDetails: currentDetails
      }
    }));
  };

  const handleMoveBankAccount = (fromIdx, toIdx) => {
    const currentList = [...(settings?.accounting?.bankAccounts || [])];
    if (toIdx < 0 || toIdx >= currentList.length) return;
    const item = currentList.splice(fromIdx, 1)[0];
    currentList.splice(toIdx, 0, item);

    const detailsMap = new Map((settings?.accounting?.bankAccountDetails || []).map(d => [d.name, d]));
    const newDetails = currentList.map(name => detailsMap.get(name) || { name, id: "" });

    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        bankAccounts: currentList,
        bankAccountIds: newDetails.map(d => String(d.id || "").trim()),
        bankAccountDetails: newDetails
      }
    }));
  };

  const handleAddManualTaxReserveBankAccount = () => {
    const trimmed = (newManualTaxReserveAccountName || "").trim();
    if (!trimmed) return;
    const currentList = settings?.accounting?.taxReserveBankAccounts || [];
    if (currentList.length >= 6) {
      alert("Maximum 6 tax reserve accounts allowed.");
      return;
    }
    const key = normalizeBankKey(trimmed);
    if (currentList.some(n => normalizeBankKey(n) === key)) {
      alert("This tax reserve account is already in the list.");
      return;
    }
    const currentDetails = settings?.accounting?.taxReserveBankAccountDetails || [];
    const nextTaxDetails = [...currentDetails, { name: trimmed, id: "", accountRole: "tax_reserve" }];
    updateSettingsField(prev => {
      const currCashNames = prev.accounting?.bankAccounts || [];
      const currCashDetails = prev.accounting?.bankAccountDetails || [];
      const currCashIds = prev.accounting?.bankAccountIds || [];
      const nextCashDetails = currCashNames
        .map((name, i) => {
          const dMatch = currCashDetails.find(d => d.name === name);
          return {
            name,
            id: String(dMatch?.id || currCashIds[i] || "").trim(),
            ...(dMatch?.accountRole === "savings" ? { accountRole: "savings" } : {})
          };
        })
        .filter(d => normalizeBankKey(d.name) !== key);

      return {
        ...prev,
        accounting: {
          ...prev.accounting,
          taxReserveBankAccounts: [...currentList, trimmed],
          taxReserveBankAccountIds: [...currentList, trimmed].map(n => {
            const match = nextTaxDetails.find(d => d.name === n);
            return String(match?.id || "").trim();
          }),
          taxReserveBankAccountDetails: nextTaxDetails,
          ...(nextCashDetails.length !== currCashNames.length
            ? {
              bankAccounts: nextCashDetails.map(d => d.name),
              bankAccountIds: nextCashDetails.map(d => d.id || ""),
              bankAccountDetails: nextCashDetails
            }
            : {})
        }
      };
    });
    setNewManualTaxReserveAccountName("");
  };

  const handleRemoveTaxReserveBankAccount = (index) => {
    const currentList = [...(settings?.accounting?.taxReserveBankAccounts || [])];
    const removedName = currentList.splice(index, 1)[0];
    const currentDetails = [...(settings?.accounting?.taxReserveBankAccountDetails || [])].filter(d => d.name !== removedName);
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        taxReserveBankAccounts: currentList,
        taxReserveBankAccountIds: currentList.map(n => String(currentDetails.find(d => d.name === n)?.id || "").trim()),
        taxReserveBankAccountDetails: currentDetails
      }
    }));
  };

  const handleUpdateTaxReserveBankAccountName = (index, newName) => {
    const currentList = [...(settings?.accounting?.taxReserveBankAccounts || [])];
    const oldName = currentList[index];
    currentList[index] = newName;
    const currentDetails = [...(settings?.accounting?.taxReserveBankAccountDetails || [])].map(d => {
      if (d.name === oldName) return { ...d, name: newName, accountRole: "tax_reserve" };
      return d;
    });
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        taxReserveBankAccounts: currentList,
        taxReserveBankAccountIds: currentList.map(n => String(currentDetails.find(d => d.name === n)?.id || "").trim()),
        taxReserveBankAccountDetails: currentDetails
      }
    }));
  };

  const handleMoveTaxReserveBankAccount = (fromIdx, toIdx) => {
    const currentList = [...(settings?.accounting?.taxReserveBankAccounts || [])];
    if (toIdx < 0 || toIdx >= currentList.length) return;
    const item = currentList.splice(fromIdx, 1)[0];
    currentList.splice(toIdx, 0, item);
    const details = settings?.accounting?.taxReserveBankAccountDetails || [];
    const newDetails = currentList.map(name => {
      const match = details.find(d => d.name === name);
      return match ? { ...match, accountRole: "tax_reserve" } : { name, id: "", accountRole: "tax_reserve" };
    });
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        taxReserveBankAccounts: currentList,
        taxReserveBankAccountIds: newDetails.map(d => String(d.id || "").trim()),
        taxReserveBankAccountDetails: newDetails
      }
    }));
  };

  const handleAddManualNonCashBankAccount = () => {
    const trimmed = (newManualNonCashAccountName || "").trim();
    if (!trimmed) return;
    const currentList = settings?.accounting?.nonCashBankAccounts || [];
    if (currentList.length >= 6) {
      alert(`Maximum 6 non-cash bank accounts allowed${effectiveIsAdmin ? " (KeyInfo!H23:I28)" : ""}.`);
      return;
    }
    if (currentList.includes(trimmed)) {
      alert("This non-cash account is already in the list.");
      return;
    }
    const currentDetails = settings?.accounting?.nonCashBankAccountDetails || [];
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        nonCashBankAccounts: [...currentList, trimmed],
        nonCashBankAccountDetails: [...currentDetails, { name: trimmed, id: "" }]
      }
    }));
    setNewManualNonCashAccountName("");
  };

  const handleRemoveNonCashBankAccount = (index) => {
    const currentList = [...(settings?.accounting?.nonCashBankAccounts || [])];
    const removedName = currentList.splice(index, 1)[0];
    const currentDetails = [...(settings?.accounting?.nonCashBankAccountDetails || [])].filter(d => d.name !== removedName);
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        nonCashBankAccounts: currentList,
        nonCashBankAccountDetails: currentDetails
      }
    }));
  };

  const handleUpdateNonCashBankAccountName = (index, newName) => {
    const currentList = [...(settings?.accounting?.nonCashBankAccounts || [])];
    const oldName = currentList[index];
    currentList[index] = newName;
    const currentDetails = [...(settings?.accounting?.nonCashBankAccountDetails || [])].map(d => {
      if (d.name === oldName) return { ...d, name: newName };
      return d;
    });
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        nonCashBankAccounts: currentList,
        nonCashBankAccountDetails: currentDetails
      }
    }));
  };

  const handleMoveNonCashBankAccount = (fromIdx, toIdx) => {
    const currentList = [...(settings?.accounting?.nonCashBankAccounts || [])];
    if (toIdx < 0 || toIdx >= currentList.length) return;
    const item = currentList.splice(fromIdx, 1)[0];
    currentList.splice(toIdx, 0, item);
    const details = settings?.accounting?.nonCashBankAccountDetails || [];
    const newDetails = currentList.map(name => {
      const match = details.find(d => d.name === name);
      return match || { name, id: "" };
    });
    updateSettingsField(prev => ({
      ...prev,
      accounting: {
        ...prev.accounting,
        nonCashBankAccounts: currentList,
        nonCashBankAccountDetails: newDetails
      }
    }));
  };

  const handlePullCrmData = async () => {
    if (!settings || !activeClientObj?.clientId) return;
    setPullingCrm(true);
    dismissToast("client-settings-crm-test");

    try {
      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "pull_crm_data",
          clientName: selectedClientName,
          clientId: activeClientObj.clientId
        })
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to pull CRM data");
      }

      const crmPatch = {
        rawCrmHeaders: Array.isArray(data.rawCrmHeaders) ? data.rawCrmHeaders : [],
        availableCrmHeaders: Array.isArray(data.availableCrmHeaders) ? data.availableCrmHeaders : [],
        rawCrmRows: Array.isArray(data.rawCrmRows) ? data.rawCrmRows : [],
        previewMappedJobs: Array.isArray(data.previewMappedJobs) ? data.previewMappedJobs : [],
        previewConfirmedJobs: Array.isArray(data.previewConfirmedJobs) ? data.previewConfirmedJobs : [],
        previewPipelineJobs: Array.isArray(data.previewPipelineJobs) ? data.previewPipelineJobs : [],
        crmPreviewLoaded: true
      };

      crmPreviewLoadedClientRef.current = selectedClientName;
      setCrmPreviewError("");
      setSettings(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          crm: {
            ...prev.crm,
            ...crmPatch
          }
        };
      });

      toast.success(
        data.message || `Pulled ${data.dealsPulled ?? 0} rows from CRM and refreshed field options.`,
        { id: "client-settings-crm-test", duration: 6000 }
      );
    } catch (err) {
      toast.error(err.message || "Failed to pull CRM data", { id: "client-settings-crm-test" });
    } finally {
      setPullingCrm(false);
    }
  };

  const handleTestCrmMappings = async () => {
    if (!settings || !activeClientObj?.clientId) return;
    setTestingCrm(true);
    dismissToast("client-settings-crm-test");

    try {
      const cleanSettings = stripReadOnlySettingsForSnapshot(settings);
      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test_crm_mappings",
          clientName: selectedClientName,
          clientId: activeClientObj.clientId,
          settings: cleanSettings
        })
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to test CRM mappings");
      }

      setSettings(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          crm: {
            ...prev.crm,
            previewMappedJobs: data.previewMappedJobs || [],
            previewConfirmedJobs: data.previewConfirmedJobs || [],
            previewPipelineJobs: data.previewPipelineJobs || []
          }
        };
      });
      setInitialSettingsSnapshot(JSON.stringify(cleanSettings));
      setIsDirty(false);

      toast.success(
        effectiveIsAdmin ? "Settings applied and preview refreshed from Google Sheets!" : "Settings applied and preview refreshed",
        { id: "client-settings-crm-test", duration: 6000 }
      );
    } catch (err) {
      toast.error(err.message || "Failed to test CRM mappings", { id: "client-settings-crm-test" });
    } finally {
      setTestingCrm(false);
    }
  };

  const handleCheckCrmStatuses = async () => {
    if (!settings) return;
    setCheckingStatuses(true);
    dismissToast("client-settings-crm-statuses");

    try {
      const candidateStatuses = [];
      const seenCandidate = new Set();

      const addCandidate = (val) => {
        if (!val) return;
        const trimmed = String(val).trim();
        if (!trimmed) return;
        const lower = trimmed.toLowerCase();
        if (!seenCandidate.has(lower)) {
          seenCandidate.add(lower);
          candidateStatuses.push(trimmed);
        }
      };

      // 1. Gather statuses from live in-memory mapped jobs
      (displayedMappedJobs || []).forEach(row => {
        addCandidate(row[8]);
      });

      // 2. Gather statuses from raw mapped jobs in CRMList!A4:M
      (settings?.crm?.previewMappedJobs || []).forEach(row => {
        addCandidate(row[8]);
      });

      // 3. If clientId is present, also fetch remote CRMList!I4:I statuses
      if (activeClientObj?.clientId) {
        try {
          const res = await fetch("/api/client-settings", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "fetch_crm_statuses",
              clientName: selectedClientName,
              clientId: activeClientObj.clientId,
              settings: stripReadOnlySettingsForSnapshot(settings)
            })
          });
          const data = await res.json();
          if (data.success && Array.isArray(data.statuses)) {
            data.statuses.forEach(s => addCandidate(s));
          }
        } catch (apiErr) {
          console.warn("Could not fetch remote CRMList statuses:", apiErr);
        }
      }

      if (candidateStatuses.length === 0) {
        toast.info("No opportunities or statuses found in CRM data.", {
          id: "client-settings-crm-statuses",
          duration: 6000,
        });
        return;
      }

      // Existing statuses in settings.crmStatusMapping
      const currentList = settings.crmStatusMapping || [];
      const existingLookup = new Set(
        currentList.map(item => String(item.status || "").trim().toLowerCase()).filter(Boolean)
      );

      const updatedList = [...currentList];
      let addedCount = 0;

      candidateStatuses.forEach(s => {
        const lower = s.toLowerCase();
        if (!existingLookup.has(lower)) {
          existingLookup.add(lower);
          updatedList.push({
            status: s,
            likelihood: "",
            startDateRule: "",
            fromCrm: true
          });
          addedCount++;
        } else {
          const idx = updatedList.findIndex(item => String(item.status || "").trim().toLowerCase() === lower);
          if (idx >= 0 && !updatedList[idx].isManual) {
            updatedList[idx] = { ...updatedList[idx], fromCrm: true };
          }
        }
      });

      updateSettingsField(prev => ({
        ...prev,
        crmStatusMapping: updatedList
      }));

      if (addedCount > 0) {
        toast.success(
          `Found ${candidateStatuses.length} statuses in CRM data (${addedCount} new added).`,
          { id: "client-settings-crm-statuses", duration: 6000 }
        );
      } else {
        toast.success(
          `All ${candidateStatuses.length} statuses from CRM data are already in the list.`,
          { id: "client-settings-crm-statuses", duration: 6000 }
        );
      }
    } catch (err) {
      console.error("Error checking CRM statuses:", err);
      toast.error("Error checking CRM statuses: " + (err.message || String(err)), {
        id: "client-settings-crm-statuses",
      });
    } finally {
      setCheckingStatuses(false);
    }
  };

  // Known CRM data values for checking editability of rows
  const knownCrmStatuses = useMemo(() => {
    const set = new Set();
    (displayedMappedJobs || []).forEach(r => { if (r && r[8]) set.add(String(r[8]).trim().toLowerCase()); });
    (settings?.crm?.previewMappedJobs || []).forEach(r => { if (r && r[8]) set.add(String(r[8]).trim().toLowerCase()); });
    return set;
  }, [displayedMappedJobs, settings?.crm?.previewMappedJobs]);

  const knownCrmProductLines = useMemo(() => {
    const set = new Set();
    const rawRows = settings?.crm?.rawCrmRows || [];
    const prodField = (settings?.crm?.fieldMappings || []).find(f => f.key === "productLine")?.crmField;
    if (prodField) {
      const idx = findCrmHeaderIndex(positionalCrmHeaders, prodField);
      if (idx >= 0) {
        rawRows.forEach(r => { if (r && r[idx]) set.add(String(r[idx]).trim().toLowerCase()); });
      }
    }
    (displayedMappedJobs || []).forEach(r => { if (r && r[12]) set.add(String(r[12]).trim().toLowerCase()); });
    (settings?.crm?.previewMappedJobs || []).forEach(r => { if (r && r[12]) set.add(String(r[12]).trim().toLowerCase()); });
    return set;
  }, [settings?.crm?.rawCrmRows, positionalCrmHeaders, settings?.crm?.fieldMappings, displayedMappedJobs, settings?.crm?.previewMappedJobs]);

  const knownCrmLeadSources = useMemo(() => {
    const set = new Set();
    const rawRows = settings?.crm?.rawCrmRows || [];
    const leadField = (settings?.crm?.fieldMappings || []).find(f => f.key === "leadSource")?.crmField;
    if (leadField) {
      const idx = findCrmHeaderIndex(positionalCrmHeaders, leadField);
      if (idx >= 0) {
        rawRows.forEach(r => { if (r && r[idx]) set.add(String(r[idx]).trim().toLowerCase()); });
      }
    }
    (displayedMappedJobs || []).forEach(r => { if (r && r[10]) set.add(String(r[10]).trim().toLowerCase()); });
    (settings?.crm?.previewMappedJobs || []).forEach(r => { if (r && r[10]) set.add(String(r[10]).trim().toLowerCase()); });
    return set;
  }, [settings?.crm?.rawCrmRows, positionalCrmHeaders, settings?.crm?.fieldMappings, displayedMappedJobs, settings?.crm?.previewMappedJobs]);

  // Available product lines from KeyInfo!B23:B37 with their PL codes (e.g. "PL1 - Discovery")
  const availableProductLines = useMemo(() => {
    return (settings?.jobs?.productLines || [])
      .map((pl, i) => {
        const name = String(pl || "").trim();
        if (!name) return null;
        return {
          name,
          code: `PL${i + 1} - ${name}`,
          index: i + 1
        };
      })
      .filter(Boolean);
  }, [settings?.jobs?.productLines]);

  // Combined available lead sources (Standard from KeyInfo!G32:G60 + Client Specific from KeyInfo!G63:G72)
  const allAvailableLeadSources = useMemo(() => {
    const standard = settings?.jobs?.standardLeadSources || [];
    const clientSpecific = (settings?.jobs?.leadSources || []).filter(Boolean);
    const combined = [...standard, ...clientSpecific];
    const seen = new Set();
    const unique = [];
    combined.forEach(s => {
      const trimmed = String(s || "").trim();
      if (trimmed && !seen.has(trimmed.toLowerCase())) {
        seen.add(trimmed.toLowerCase());
        unique.push(trimmed);
      }
    });
    return unique;
  }, [settings?.jobs?.standardLeadSources, settings?.jobs?.leadSources]);

  // Categories Mapping mutual exclusivity
  const usedPlCategoriesSet = useMemo(() => {
    const set = new Set();
    const mappings = settings?.accounting?.mappings || {};
    Object.values(mappings).forEach(arr => {
      if (Array.isArray(arr)) {
        arr.forEach(cat => {
          const t = String(cat || "").trim();
          if (t) set.add(t);
        });
      }
    });
    return set;
  }, [settings?.accounting?.mappings]);

  const remainingPlCategories = useMemo(() => {
    const all = settings?.accounting?.plCategories || [];
    return all.filter(cat => !usedPlCategoriesSet.has(cat));
  }, [settings?.accounting?.plCategories, usedPlCategoriesSet]);

  const handleCheckCrmProductLines = async () => {
    if (!settings) return;
    setCheckingProductLines(true);
    dismissToast("client-settings-crm-product-lines");

    try {
      const candidateList = [];
      const seen = new Set();
      const addCandidate = (val) => {
        if (!val) return;
        const trimmed = String(val).trim();
        if (!trimmed) return;
        const lower = trimmed.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          candidateList.push(trimmed);
        }
      };

      knownCrmProductLines.forEach(item => addCandidate(item));

      if (activeClientObj?.clientId) {
        try {
          const res = await fetch("/api/client-settings", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "fetch_crm_product_lines",
              clientName: selectedClientName,
              clientId: activeClientObj.clientId,
              settings: stripReadOnlySettingsForSnapshot(settings)
            })
          });
          const data = await res.json();
          if (data.success && Array.isArray(data.productLines)) {
            data.productLines.forEach(pl => addCandidate(pl));
          }
        } catch (apiErr) {
          console.warn("Could not fetch remote CRM product lines:", apiErr);
        }
      }

      if (candidateList.length === 0) {
        toast.info("No product lines found in CRM data.", {
          id: "client-settings-crm-product-lines",
          duration: 6000,
        });
        return;
      }

      const currentMappings = settings.jobs?.productLineMappings || [];
      const existingLookup = new Set(
        currentMappings.map(m => String(m.crmProductLine || "").trim().toLowerCase()).filter(Boolean)
      );

      const updatedMappings = [...currentMappings];
      let addedCount = 0;

      candidateList.forEach(cand => {
        const lower = cand.toLowerCase();
        if (!existingLookup.has(lower)) {
          existingLookup.add(lower);
          updatedMappings.push({
            crmProductLine: cand,
            mappedTo: "",
            fromCrm: true
          });
          addedCount++;
        } else {
          const idx = updatedMappings.findIndex(m => String(m.crmProductLine || "").trim().toLowerCase() === lower);
          if (idx >= 0 && !updatedMappings[idx].isManual) {
            updatedMappings[idx] = { ...updatedMappings[idx], fromCrm: true };
          }
        }
      });

      updateSettingsField(prev => ({
        ...prev,
        jobs: { ...prev.jobs, productLineMappings: updatedMappings }
      }));

      if (addedCount > 0) {
        toast.success(
          `Found ${candidateList.length} product lines in CRM (${addedCount} new added).`,
          { id: "client-settings-crm-product-lines", duration: 6000 }
        );
      } else {
        toast.success(
          `All ${candidateList.length} product lines from CRM data are already in the list.`,
          { id: "client-settings-crm-product-lines", duration: 6000 }
        );
      }
    } catch (err) {
      console.error("Error checking CRM product lines:", err);
      toast.error("Failed to check CRM product lines: " + (err.message || String(err)), {
        id: "client-settings-crm-product-lines",
      });
    } finally {
      setCheckingProductLines(false);
    }
  };

  const handleCheckCrmLeadSources = async () => {
    if (!settings) return;
    setCheckingLeadSources(true);
    dismissToast("client-settings-crm-lead-sources");

    try {
      const candidateList = [];
      const seen = new Set();
      const addCandidate = (val) => {
        if (!val) return;
        const trimmed = String(val).trim();
        if (!trimmed) return;
        const lower = trimmed.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          candidateList.push(trimmed);
        }
      };

      knownCrmLeadSources.forEach(item => addCandidate(item));

      if (activeClientObj?.clientId) {
        try {
          const res = await fetch("/api/client-settings", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "fetch_crm_lead_sources",
              clientName: selectedClientName,
              clientId: activeClientObj.clientId,
              settings: stripReadOnlySettingsForSnapshot(settings)
            })
          });
          const data = await res.json();
          if (data.success && Array.isArray(data.leadSources)) {
            data.leadSources.forEach(ls => addCandidate(ls));
          }
        } catch (apiErr) {
          console.warn("Could not fetch remote CRM lead sources:", apiErr);
        }
      }

      if (candidateList.length === 0) {
        toast.info("No lead sources found in CRM data.", {
          id: "client-settings-crm-lead-sources",
          duration: 6000,
        });
        return;
      }

      const currentMappings = settings.jobs?.leadSourceMappings || [];
      const existingLookup = new Set(
        currentMappings.map(m => String(m.crmSource || "").trim().toLowerCase()).filter(Boolean)
      );

      const updatedMappings = [...currentMappings];
      let addedCount = 0;

      candidateList.forEach(cand => {
        const lower = cand.toLowerCase();
        if (!existingLookup.has(lower)) {
          existingLookup.add(lower);
          updatedMappings.push({
            crmSource: cand,
            mappedTo: "",
            fromCrm: true
          });
          addedCount++;
        } else {
          const idx = updatedMappings.findIndex(m => String(m.crmSource || "").trim().toLowerCase() === lower);
          if (idx >= 0 && !updatedMappings[idx].isManual) {
            updatedMappings[idx] = { ...updatedMappings[idx], fromCrm: true };
          }
        }
      });

      updateSettingsField(prev => ({
        ...prev,
        jobs: { ...prev.jobs, leadSourceMappings: updatedMappings }
      }));

      if (addedCount > 0) {
        toast.success(
          `Found ${candidateList.length} lead sources in CRM (${addedCount} new added).`,
          { id: "client-settings-crm-lead-sources", duration: 6000 }
        );
      } else {
        toast.success(
          `All ${candidateList.length} lead sources from CRM data are already in the list.`,
          { id: "client-settings-crm-lead-sources", duration: 6000 }
        );
      }
    } catch (err) {
      console.error("Error checking CRM lead sources:", err);
      toast.error("Failed to check CRM lead sources: " + (err.message || String(err)), {
        id: "client-settings-crm-lead-sources",
      });
    } finally {
      setCheckingLeadSources(false);
    }
  };

  const handleFetchChartOfAccounts = async () => {
    if (!activeClientObj?.clientId) return;
    setFetchingCoa(true);
    dismissToast("client-settings-coa");

    try {
      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "refresh_chart_of_accounts",
          clientName: selectedClientName,
          clientId: activeClientObj.clientId,
          settings: stripReadOnlySettingsForSnapshot(settings)
        })
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to refresh chart of accounts");
      }

      const updatedAccounts = Array.isArray(data.chartOfAccounts) ? data.chartOfAccounts : [];
      setSettings(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          accounting: {
            ...prev.accounting,
            chartOfAccounts: updatedAccounts
          }
        };
      });

      toast.success(`Refreshed ${updatedAccounts.length} accounts from Chart of Accounts.`, {
        id: "client-settings-coa",
        duration: 6000,
      });
    } catch (err) {
      console.error("Error refreshing chart of accounts:", err);
      toast.error("Failed to fetch chart of accounts: " + (err.message || String(err)), {
        id: "client-settings-coa",
      });
    } finally {
      setFetchingCoa(false);
    }
  };

  const handlePullFreshPL = async () => {
    if (!activeClientObj?.clientId) return;
    setPullingPl(true);
    dismissToast("client-settings-pl");

    try {
      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "pull_fresh_pl",
          clientName: selectedClientName,
          clientId: activeClientObj.clientId,
          settings: stripReadOnlySettingsForSnapshot(settings)
        })
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to pull fresh P&L data");
      }

      const updatedCategories = Array.isArray(data.plCategories) ? data.plCategories : [];
      setSettings(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          accounting: {
            ...prev.accounting,
            plCategories: updatedCategories,
            sheetRemainingCategories: Array.isArray(data.sheetRemainingCategories) ? data.sheetRemainingCategories : prev.accounting?.sheetRemainingCategories
          }
        };
      });

      toast.success(`Successfully pulled ${updatedCategories.length} categories from P&L.`, {
        id: "client-settings-pl",
        duration: 6000,
      });
    } catch (err) {
      console.error("Error pulling P&L:", err);
      toast.error("Failed to pull P&L: " + (err.message || String(err)), {
        id: "client-settings-pl",
      });
    } finally {
      setPullingPl(false);
    }
  };

  const renderProgressiveInputs = ({
    items,
    max,
    placeholderPrefix,
    labelPrefix,
    onChange
  }) => {
    const active = (items || []).filter(v => v !== undefined && String(v).trim() !== "");
    const slotCount = Math.min(max, active.length + 1);

    return (
      <div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "10px", marginTop: "8px" }}>
          {Array.from({ length: slotCount }, (_, i) => {
            const val = active[i] || "";
            return (
              <div key={i} style={{ position: "relative" }}>
                <label style={{ fontSize: "11px", color: "#64748B", display: "block", marginBottom: "2px" }}>
                  {labelPrefix} {i + 1}
                </label>
                <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
                  <input
                    type="text"
                    value={val}
                    onChange={(e) => {
                      const newVal = e.target.value;
                      const next = [...active];
                      if (newVal.trim() === "") {
                        const filtered = active.filter((_, idx) => idx !== i);
                        onChange(filtered);
                      } else {
                        next[i] = newVal;
                        onChange(next);
                      }
                    }}
                    placeholder={placeholderPrefix ? `${placeholderPrefix} ${i + 1}` : "Enter name..."}
                    style={{
                      width: "100%",
                      padding: "6px 10px",
                      borderRadius: "4px",
                      border: "1px solid #CBD5E1",
                      fontSize: "12px",
                      boxSizing: "border-box",
                      background: val ? "#FFFFFF" : "#F8FAFC"
                    }}
                  />
                  {val && (
                    <button
                      type="button"
                      onClick={() => {
                        const filtered = active.filter((_, idx) => idx !== i);
                        onChange(filtered);
                      }}
                      title="Clear this slot"
                      style={{
                        background: "none",
                        border: "none",
                        color: "#94A3B8",
                        cursor: "pointer",
                        fontSize: "12px",
                        padding: "2px 4px"
                      }}
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div style={{ fontSize: "11px", color: "#64748B", marginTop: "6px" }}>
          {active.length} / {max} slots used
        </div>
      </div>
    );
  };

  const renderProgressiveDropdowns = ({
    items,
    max,
    options,
    emptyOptionText = "-- Select category --",
    usedSet,
    onChange
  }) => {
    const active = (items || []).filter(v => v !== undefined && String(v).trim() !== "");
    const slotCount = Math.min(max, active.length + 1);

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "8px", width: "100%", minWidth: 0, boxSizing: "border-box" }}>
        {Array.from({ length: slotCount }, (_, i) => {
          const val = active[i] || "";
          const availableOpts = usedSet
            ? options.filter(opt => opt === val || !usedSet.has(opt))
            : options;

          return (
            <div key={i} style={{ display: "flex", gap: "6px", alignItems: "center", width: "100%", minWidth: 0, boxSizing: "border-box" }}>
              <select
                value={val}
                onChange={(e) => {
                  const newVal = e.target.value;
                  if (!newVal) {
                    const filtered = active.filter((_, idx) => idx !== i);
                    onChange(filtered);
                  } else {
                    const next = [...active];
                    next[i] = newVal;
                    onChange(next);
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  width: "100%",
                  padding: "6px 8px",
                  borderRadius: "4px",
                  border: "1px solid #CBD5E1",
                  fontSize: "12px",
                  boxSizing: "border-box",
                  background: val ? "#FFFFFF" : "#F8FAFC",
                  color: val ? "#0F172A" : "#64748B",
                  textOverflow: "ellipsis",
                  overflow: "hidden",
                  whiteSpace: "nowrap"
                }}
              >
                <option value="">{emptyOptionText}</option>
                {availableOpts.map(opt => (
                  <option key={opt} value={opt}>{opt}</option>
                ))}
              </select>
              {val && (
                <button
                  type="button"
                  onClick={() => {
                    const filtered = active.filter((_, idx) => idx !== i);
                    onChange(filtered);
                  }}
                  title="Remove this category"
                  style={{
                    background: "none",
                    border: "none",
                    color: "#DC2626",
                    cursor: "pointer",
                    fontSize: "13px",
                    padding: "2px 4px",
                    flexShrink: 0
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          );
        })}
        <div style={{ fontSize: "11px", color: active.length >= max ? "#DC2626" : "#64748B", marginTop: "2px" }}>
          {active.length} / {max} slots used
        </div>
      </div>
    );
  };

  return (
    <div style={{ marginTop: "10px", width: "100%", maxWidth: "100%", boxSizing: "border-box", minWidth: 0 }}>
      {/* ── TOP CONTROL BAR (shown when a client is selected) ──────────────── */}
      {(selectedClientName || managedClient) && (
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          background: "#FFFFFF",
          border: "1px solid #E2E8F0",
          borderRadius: "10px",
          padding: "12px 18px",
          marginBottom: "16px",
          boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
        }}>
          {/* Left: Back button + Active Client Name */}
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            {!managedClient && (allClients || []).length > 1 && (
              <button
                type="button"
                onClick={() => handleClientChange("")}
                disabled={loading || saving}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: (loading || saving) ? "not-allowed" : "pointer",
                  padding: "6px 12px",
                  fontSize: "16px",
                  color: "#475569",
                  lineHeight: 1,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transition: "all 0.15s ease",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.04)"
                }}
                onMouseEnter={(e) => {
                  if (!loading && !saving) {
                    e.currentTarget.style.backgroundColor = "#f1f5f9";
                    e.currentTarget.style.borderColor = "#94a3b8";
                    e.currentTarget.style.color = "#0f172a";
                  }
                }}
                onMouseLeave={(e) => {
                  if (!loading && !saving) {
                    e.currentTarget.style.backgroundColor = "#ffffff";
                    e.currentTarget.style.borderColor = "#cbd5e1";
                    e.currentTarget.style.color = "#475569";
                  }
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "15px", fontWeight: "700", color: "#0047AB" }}>
                {managedClient ? managedClient.clientName : selectedClientName}
              </span>
              {managedClient && (
                <span style={{ fontSize: "11px", color: "#64748B", fontStyle: "italic" }}>
                  (managed client mode)
                </span>
              )}
            </div>

            {settings && lastSyncedAt && !loading && (
              <span style={{ fontSize: "11px", color: "#64748B", marginLeft: "6px" }}>
                {fromCache ? "Loaded from cache" : "Loaded from database"}
                {" · "}
                {new Date(lastSyncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </span>
            )}
            {loading && (
              <span style={{ fontSize: "11px", color: "#0066CC", marginLeft: "6px", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                <Spinner size={10} color="#0066CC" /> Loading...
              </span>
            )}
          </div>

          {/* Right: Actions */}
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            {effectiveIsAdmin && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#64748B", cursor: "pointer", userSelect: "none" }}>
                <input
                  type="checkbox"
                  checked={showCellRefs}
                  onChange={(e) => setShowCellRefs(e.target.checked)}
                />
                Show cell refs
              </label>
            )}

            {isDirty && (
              <span style={{ fontSize: "12px", color: "#B45309", background: "#FEF3F2", padding: "4px 10px", borderRadius: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                ● Unsaved changes
              </span>
            )}

            <button
              type="button"
              onClick={() => fetchSettings(true)}
              disabled={!selectedClientName || loading || saving}
              title={selectedClientName ? (effectiveIsAdmin ? "Bypass cache and reload fresh data directly from Google Sheets" : "Bypass cache and reload latest settings") : "Select a client first"}
              style={{
                padding: "7px 12px",
                fontSize: "12px",
                fontWeight: "600",
                color: selectedClientName ? "#334155" : "#94A3B8",
                background: "#F1F5F9",
                border: "1px solid #CBD5E1",
                borderRadius: "6px",
                cursor: (!selectedClientName || loading || saving) ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                opacity: selectedClientName ? 1 : 0.6
              }}
            >
              {loading ? <Spinner size={12} color="#0066CC" /> : "↻"} {effectiveIsAdmin ? "Reload settings" : "Reload settings"}
            </button>

            {isDirty && (
              <button
                type="button"
                onClick={handleCancelChanges}
                disabled={loading || saving}
                title="Undo all unsaved modifications and revert to last saved state"
                style={{
                  padding: "7px 14px",
                  fontSize: "13px",
                  fontWeight: "600",
                  color: "#64748B",
                  background: "#F8FAFC",
                  border: "1px solid #CBD5E1",
                  borderRadius: "6px",
                  cursor: (loading || saving) ? "not-allowed" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  transition: "all 0.15s ease"
                }}
                onMouseEnter={(e) => {
                  if (!loading && !saving) {
                    e.currentTarget.style.color = "#0F172A";
                    e.currentTarget.style.background = "#F1F5F9";
                  }
                }}
                onMouseLeave={(e) => {
                  if (!loading && !saving) {
                    e.currentTarget.style.color = "#64748B";
                    e.currentTarget.style.background = "#F8FAFC";
                  }
                }}
              >
                Cancel changes
              </button>
            )}

            <button
              type="button"
              onClick={() => handleSave()}
              disabled={!selectedClientName || !isDirty || saving || loading}
              style={{
                padding: "7px 18px",
                fontSize: "13px",
                fontWeight: "600",
                color: "#FFFFFF",
                background: (selectedClientName && isDirty) ? "#0066CC" : "#94A3B8",
                border: "none",
                borderRadius: "6px",
                cursor: (!selectedClientName || !isDirty || saving || loading) ? "default" : "pointer",
                boxShadow: (selectedClientName && isDirty) ? "0 1px 2px rgba(0,0,0,0.1)" : "none",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                transition: "all 0.15s ease",
                opacity: (selectedClientName && isDirty) ? 1 : 0.7
              }}
            >
              {saving ? <><Spinner size={12} color="#FFFFFF" /> Saving...</> : "Save changes"}
            </button>
          </div>
        </div>
      )}

      {/* ── UNSAVED CHANGES MODAL ────────────────────────────────────────── */}
      {showUnsavedModal && (
        <div className="client-settings-modal-overlay" style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.65)",
          backdropFilter: "blur(3px)",
          zIndex: 9999,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "20px"
        }}>
          <div className="client-settings-modal-card" style={{
            background: "#FFFFFF",
            borderRadius: "14px",
            border: "1px solid #E2E8F0",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15), 0 10px 10px -5px rgba(0, 0, 0, 0.08)",
            width: "100%",
            maxWidth: "480px",
            padding: "24px 26px",
            boxSizing: "border-box"
          }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: "14px", marginBottom: "16px" }}>
              <div style={{
                width: "42px",
                height: "42px",
                borderRadius: "50%",
                background: "#FEF3C7",
                color: "#D97706",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "22px",
                flexShrink: 0
              }}>
                ⚠️
              </div>
              <div>
                <h3 style={{ margin: "0 0 6px", fontSize: "17px", fontWeight: "700", color: "#0F172A" }}>
                  Save pending changes?
                </h3>
                <p style={{ margin: 0, fontSize: "13.5px", color: "#475569", lineHeight: "1.5" }}>
                  You have unsaved changes for <strong>{selectedClientName || "this client"}</strong>. Would you like to save them before leaving?
                </p>
              </div>
            </div>

            {modalSaveError && (
              <div style={{ background: "#FEE2E2", border: "1px solid #FECACA", color: "#991B1B", padding: "10px 14px", borderRadius: "8px", fontSize: "12.5px", marginBottom: "16px" }}>
                {modalSaveError}
              </div>
            )}

            <div className="client-settings-modal-actions" style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: "10px", marginTop: "22px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={handleModalCancel}
                disabled={modalSaving}
                style={{
                  padding: "8px 16px",
                  fontSize: "13px",
                  fontWeight: "600",
                  color: "#475569",
                  background: "#F1F5F9",
                  border: "1px solid #CBD5E1",
                  borderRadius: "6px",
                  cursor: modalSaving ? "not-allowed" : "pointer",
                  transition: "all 0.15s ease"
                }}
              >
                Cancel
              </button>

              <button
                type="button"
                onClick={handleModalDiscardAndContinue}
                disabled={modalSaving}
                style={{
                  padding: "8px 16px",
                  fontSize: "13px",
                  fontWeight: "600",
                  color: "#DC2626",
                  background: "#FEF2F2",
                  border: "1px solid #FCA5A5",
                  borderRadius: "6px",
                  cursor: modalSaving ? "not-allowed" : "pointer",
                  transition: "all 0.15s ease"
                }}
              >
                Discard changes
              </button>

              <button
                type="button"
                onClick={handleModalSaveAndContinue}
                disabled={modalSaving}
                style={{
                  padding: "8px 20px",
                  fontSize: "13px",
                  fontWeight: "600",
                  color: "#FFFFFF",
                  background: "#0066CC",
                  border: "none",
                  borderRadius: "6px",
                  cursor: modalSaving ? "wait" : "pointer",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.1)",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  transition: "all 0.15s ease"
                }}
              >
                {modalSaving ? (
                  <>
                    <Spinner size={12} color="#FFFFFF" />
                    <span>Saving...</span>
                  </>
                ) : (
                  <span>Save changes</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Notifications */}
      {errorMsg && (
        <div style={{ background: "#FEE2E2", border: "1px solid #FECACA", color: "#991B1B", padding: "10px 14px", borderRadius: "8px", fontSize: "13px", marginBottom: "16px" }}>
          {errorMsg}
        </div>
      )}

      {/* Client Selection Screen when no client has been chosen yet */}
      {!selectedClientName && !managedClient && !loading && (
        <EditClientSelector
          clients={allClients || []}
          onSelectClient={(c) => handleClientChange(c.clientName)}
          loading={loading}
          title="Select a client to view and manage settings:"
        />
      )}

      {/* Loading state when switching client or on initial load */}
      {loading && !settings && (
        <div style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "80px 24px",
          background: "#FFFFFF",
          borderRadius: "10px",
          border: "1px solid #E2E8F0",
          boxShadow: "0 1px 3px rgba(0,0,0,0.02)",
          minHeight: "360px",
          textAlign: "center"
        }}>
          <Spinner size={32} color="#0066CC" />
          <div style={{ marginTop: "16px", fontSize: "15px", fontWeight: "600", color: "#0F172A" }}>
            Loading settings for {selectedClientName}...
          </div>
          <div style={{ marginTop: "6px", fontSize: "13px", color: "#64748B" }}>
            Retrieving configuration parameters and  mappings
          </div>
        </div>
      )}

      {!loading && !settings && !errorMsg && selectedClientName && (
        <div style={{
          padding: "60px 24px",
          background: "#FFFFFF",
          borderRadius: "10px",
          border: "1px solid #E2E8F0",
          textAlign: "center",
          color: "#64748B"
        }}>
          <div style={{ fontSize: "15px", fontWeight: "600", color: "#0F172A", marginBottom: "6px" }}>
            No settings loaded
          </div>
          <div style={{ fontSize: "13px" }}>
            Please select a client from the menu above to view and manage settings.
          </div>
        </div>
      )}

      {/* ── SETTINGS SEARCH FILTER BAR ──────────────────────────────────────── */}
      {settings && (
        <div style={{
          background: "#FFFFFF",
          border: "1px solid #E2E8F0",
          borderRadius: "10px",
          padding: "10px 14px",
          marginBottom: "16px",
          boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#64748B" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="text"
              value={settingsSearchQuery}
              onChange={(e) => setSettingsSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && settingMatches.length > 0) {
                  e.preventDefault();
                  jumpToSetting(settingMatches[0]);
                } else if (e.key === "Escape") {
                  setSettingsSearchQuery("");
                }
              }}
              placeholder={
                effectiveIsAdmin
                  ? "Filter settings by keyword or cell ref (e.g. VAT, contractors, B20, duplicate)..."
                  : "Filter settings by keyword (e.g. KPI, bank accounts, CRM, budget)..."
              }
              style={{
                flex: 1,
                border: "none",
                outline: "none",
                fontSize: "13px",
                color: "#0F172A",
                background: "transparent",
                minWidth: 0
              }}
            />
            {settingsSearchQuery.trim() && (
              <span style={{ fontSize: "11px", fontWeight: "600", color: settingMatches.length > 0 ? "#0369A1" : "#94A3B8", whiteSpace: "nowrap" }}>
                {settingMatches.length} {settingMatches.length === 1 ? "match" : "matches"}
              </span>
            )}
            {settingsSearchQuery && (
              <button
                type="button"
                onClick={() => setSettingsSearchQuery("")}
                title="Clear filter"
                style={{
                  border: "none",
                  background: "#F1F5F9",
                  color: "#475569",
                  borderRadius: "6px",
                  padding: "3px 8px",
                  fontSize: "11px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Clear
              </button>
            )}
          </div>

          {settingsSearchQuery.trim() && (
            <div style={{
              marginTop: "10px",
              paddingTop: "10px",
              borderTop: "1px solid #F1F5F9",
              maxHeight: "190px",
              overflowY: "auto",
              display: "flex",
              flexWrap: "wrap",
              gap: "6px"
            }}>
              {settingMatches.length === 0 ? (
                <div style={{ fontSize: "12px", color: "#64748B", padding: "2px 4px" }}>
                  No matching settings found for &quot;{settingsSearchQuery.trim()}&quot;.
                </div>
              ) : (
                settingMatches.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => jumpToSetting(item)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      padding: "5px 10px",
                      borderRadius: "7px",
                      border: highlightedSettingId === item.id ? "1px solid #2563EB" : "1px solid #CBD5E1",
                      background: highlightedSettingId === item.id ? "#EFF6FF" : "#F8FAFC",
                      color: "#0F172A",
                      fontSize: "12px",
                      cursor: "pointer",
                      textAlign: "left"
                    }}
                  >
                    <span style={{ fontSize: "11px", fontWeight: "700", color: "#0066CC" }}>
                      {item.sectionLabel}
                    </span>
                    <span style={{ color: "#94A3B8" }}>›</span>
                    <span style={{ color: "#475569", fontSize: "11px" }}>{item.group}</span>
                    <span style={{ color: "#94A3B8" }}>›</span>
                    <span style={{ fontWeight: "600" }}>{item.label}</span>
                    {effectiveIsAdmin && showCellRefs && item.cellRef && (
                      <span style={{ fontSize: "10px", fontFamily: "monospace", color: "#64748B", background: "#E2E8F0", padding: "1px 5px", borderRadius: "4px" }}>
                        {item.cellRef}
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* ── TWO-COLUMN SETTINGS LAYOUT ──────────────────────────────────────── */}
      {settings && (
        <div style={{
          position: "relative",
          opacity: loading ? 0.45 : 1,
          pointerEvents: loading ? "none" : "auto",
          transition: "opacity 0.2s ease"
        }}>
          {loading && (
            <div style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 30,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "flex-start",
              paddingTop: "140px",
              background: "rgba(255, 255, 255, 0.5)",
              backdropFilter: "blur(2px)",
              borderRadius: "10px"
            }}>
              <div style={{
                background: "#FFFFFF",
                padding: "14px 22px",
                borderRadius: "8px",
                boxShadow: "0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -2px rgba(0, 0, 0, 0.05)",
                border: "1px solid #E2E8F0",
                display: "flex",
                alignItems: "center",
                gap: "12px",
                color: "#0F172A",
                fontSize: "14px",
                fontWeight: "600"
              }}>
                <Spinner size={18} color="#0066CC" />
                Updating settings...
              </div>
            </div>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: "20px", alignItems: "start" }}>
            {/* Left Navigation Sidebar */}
            <div style={{
              background: "#FFFFFF",
              borderRadius: "10px",
              border: "1px solid #E2E8F0",
              padding: "8px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.02)"
            }}>
              {visibleSections.map(s => {
                const active = activeSection === s.id;
                const hasQuery = Boolean(settingsSearchQuery.trim());
                const matchCount = matchCountsBySection[s.id] || 0;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setActiveSection(s.id);
                      onSelectSection?.(s.id);
                    }}
                    style={{
                      width: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "9px 12px",
                      borderRadius: "6px",
                      border: "none",
                      background: active ? "#EFF6FF" : "transparent",
                      color: active ? "#0066CC" : "#334155",
                      fontSize: "13px",
                      fontWeight: active ? 700 : 500,
                      cursor: "pointer",
                      textAlign: "left",
                      marginBottom: "2px",
                      opacity: hasQuery && matchCount === 0 && !active ? 0.55 : 1,
                      transition: "all 0.1s ease"
                    }}
                    onMouseEnter={(e) => {
                      if (!active) e.currentTarget.style.background = "#F8FAFC";
                    }}
                    onMouseLeave={(e) => {
                      if (!active) e.currentTarget.style.background = "transparent";
                    }}
                  >
                    <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span>{s.icon}</span>
                      <span>{s.label}</span>
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                      {hasQuery && matchCount > 0 && (
                        <span style={{ fontSize: "10px", fontWeight: "700", color: "#0369A1", background: "#E0F2FE", padding: "1px 6px", borderRadius: "10px" }}>
                          {matchCount}
                        </span>
                      )}
                      {s.adminOnly && (
                        <span style={{ fontSize: "10px", fontWeight: "700", color: "#64748B", background: "#F1F5F9", padding: "1px 5px", borderRadius: "4px" }}>
                          Admin
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Right Content Panel */}
            <div style={{
              background: "#FFFFFF",
              borderRadius: "12px",
              border: "1px solid #E2E8F0",
              padding: "24px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
              minHeight: "500px",
              minWidth: 0,
              maxWidth: "100%",
              boxSizing: "border-box"
            }}>

              {/* ── 1. MAIN (ADMIN ONLY) ────────────────────────────────────── */}
              {activeSection === "main" && (
                <div>
                  <div style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                    <h3 style={{ margin: "0 0 4px", fontSize: "18px", fontWeight: "700", color: "#0F172A" }}>Main settings</h3>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                      Core company financial anchors, VAT cycles, currency, employment allowances, reporting preferences, integration tools, and automation frequencies.
                    </p>
                  </div>

                  {/* Sub-group A: Core financial settings */}
                  <div style={{ marginBottom: "24px" }}>
                    <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Core financial settings</h4>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: "16px" }}>
                      <div data-setting-id="setting-main-pulseStartDate" style={settingHighlightStyle("setting-main-pulseStartDate")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Pulse start date</span>
                          {renderAdminNote("main.pulseStartDate")}
                        </label>
                        <input
                          type="text"
                          readOnly
                          disabled
                          value={settings.main?.pulseStartDate ? (toSheetDateFormat(settings.main.pulseStartDate) || settings.main.pulseStartDate) : ""}
                          placeholder="Not set"
                          style={{
                            width: "100%",
                            padding: "8px 12px",
                            borderRadius: "6px",
                            border: "1px solid #CBD5E1",
                            background: "#F8FAFC",
                            color: "#475569",
                            fontSize: "13px",
                            boxSizing: "border-box",
                            cursor: "not-allowed",
                          }}
                        />
                        <div style={{ marginTop: "4px", fontSize: "11px", color: "#64748B", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span>Managed below to keep formulas and rollover carryovers aligned.</span>
                          {isSysAdmin && (
                            <button
                              type="button"
                              onClick={() => {
                                setOpenReanchorSignal((n) => n + 1);
                                if (typeof document !== "undefined") {
                                  document.getElementById("horizon-sheet-window-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
                                }
                              }}
                              style={{
                                border: "none",
                                background: "none",
                                padding: 0,
                                color: "#0047AB",
                                fontSize: "11px",
                                fontWeight: "600",
                                cursor: "pointer",
                                textDecoration: "underline",
                              }}
                            >
                              Change financial year
                            </button>
                          )}
                        </div>
                        {renderCellRef("KeyInfo!B2")}
                      </div>

                      <div data-setting-id="setting-main-primaryCurrency" style={settingHighlightStyle("setting-main-primaryCurrency")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Primary currency</span>
                          {renderAdminNote("main.primaryCurrency")}
                        </label>
                        <select
                          value={settings.main?.primaryCurrency || "GBP"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, primaryCurrency: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {PRIMARY_CURRENCY_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B17")}
                      </div>

                      <div data-setting-id="setting-main-vatQuarters" style={settingHighlightStyle("setting-main-vatQuarters")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>VAT quarters</span>
                          {renderAdminNote("main.vatQuarters")}
                        </label>
                        <select
                          value={settings.main?.vatQuarters || VAT_QUARTERS_OPTIONS[0]}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, vatQuarters: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {VAT_QUARTERS_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B6")}
                      </div>

                      <div data-setting-id="setting-main-vatPaymentScheme" style={settingHighlightStyle("setting-main-vatPaymentScheme")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>VAT payment scheme</span>
                          {renderAdminNote("main.vatPaymentScheme")}
                        </label>
                        <select
                          value={settings.main?.vatPaymentScheme || "Accrual"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, vatPaymentScheme: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {VAT_PAYMENT_SCHEME_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B8")}
                      </div>

                      <div data-setting-id="setting-main-vatRate" style={settingHighlightStyle("setting-main-vatRate")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>VAT rate</span>
                          {renderAdminNote("main.vatRate")}
                        </label>
                        <input
                          type="text"
                          value={settings.main?.vatRate || "20%"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, vatRate: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        />
                        {renderCellRef("KeyInfo!B9")}
                      </div>

                      <div data-setting-id="setting-main-payeCycle" style={settingHighlightStyle("setting-main-payeCycle")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>PAYE cycle</span>
                          {renderAdminNote("main.payeCycle")}
                        </label>
                        <select
                          value={settings.main?.payeCycle || "Monthly"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, payeCycle: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {PAYE_CYCLE_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B12")}
                      </div>

                      <div data-setting-id="setting-main-employmentAllowanceEligible" style={settingHighlightStyle("setting-main-employmentAllowanceEligible")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Eligible for employment allowance?</span>
                          {renderAdminNote("main.employmentAllowanceEligible")}
                        </label>
                        <select
                          value={settings.main?.employmentAllowanceEligible || "Yes"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, employmentAllowanceEligible: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {YES_NO_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B18")}
                      </div>

                      <div data-setting-id="setting-main-employmentAllowanceAmount" style={settingHighlightStyle("setting-main-employmentAllowanceAmount")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Employment allowance amount</span>
                          {renderAdminNote("main.employmentAllowanceAmount")}
                        </label>
                        <input
                          type="text"
                          value={settings.main?.employmentAllowanceAmount || "£10,500"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, employmentAllowanceAmount: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        />
                        {renderCellRef("KeyInfo!B19")}
                      </div>

                      <div data-setting-id="setting-main-employmentAllowanceOpeningBalance" style={settingHighlightStyle("setting-main-employmentAllowanceOpeningBalance")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Opening employment allowance balance (non-April financial year start)</span>
                          {renderAdminNote("main.employmentAllowanceOpeningBalance")}
                        </label>
                        <input
                          type="text"
                          placeholder="Leave blank for April FY start"
                          value={settings.main?.employmentAllowanceOpeningBalance ?? ""}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, employmentAllowanceOpeningBalance: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        />
                        <div style={{ fontSize: "11px", color: "#64748b", marginTop: "4px", lineHeight: 1.35 }}>
                          Remaining Employment Allowance brought forward at the start of the first financial year if it does not start in April.
                        </div>
                      </div>

                      <div data-setting-id="setting-main-smallEmployersReliefEligible" style={settingHighlightStyle("setting-main-smallEmployersReliefEligible")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Eligible for Small Employers&apos; Relief?</span>
                          {renderAdminNote("main.smallEmployersReliefEligible")}
                        </label>
                        <select
                          value={settings.main?.smallEmployersReliefEligible === "Yes" || settings.main?.smallEmployersReliefEligible === true ? "Yes" : "No"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, smallEmployersReliefEligible: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {YES_NO_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        <div style={{ fontSize: "11px", color: "#64748b", marginTop: "4px", lineHeight: 1.35 }}>
                          Standard HMRC statutory pay recovery is 92%. Eligible small employers (prior-year Class 1 NICs £45,000 or less) recover 108.5% (109% from 6 April 2026).
                        </div>
                      </div>

                      {(() => {
                        const pol = normalizeMaternityPolicy(settings.main?.defaultMaternityPolicy);
                        const updateMatPolicy = (patch) => {
                          const next = normalizeMaternityPolicy({ ...pol, ...patch });
                          updateSettingsField((prev) => ({
                            ...prev,
                            main: { ...prev.main, defaultMaternityPolicy: next },
                          }));
                        };
                        return (
                          <div
                            data-setting-id="setting-main-defaultMaternityPolicy"
                            style={{ ...settingHighlightStyle("setting-main-defaultMaternityPolicy"), gridColumn: "1 / -1", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px" }}
                          >
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: pol.enabled ? "10px" : "4px" }}>
                              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "6px" }}>
                                <span>Default enhanced maternity policy</span>
                                {renderAdminNote("main.defaultMaternityPolicy")}
                              </label>
                              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#334155", cursor: "pointer", fontWeight: 500 }}>
                                <input
                                  type="checkbox"
                                  checked={Boolean(pol.enabled)}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      updateMatPolicy({
                                        enabled: true,
                                        schemeMode: "enhanced",
                                        enhancedTiers: pol.enhancedTiers.length > 0 ? pol.enhancedTiers : [{ weeks: 12, payPct: 100, includesStatutory: true }],
                                      });
                                    } else {
                                      updateMatPolicy({
                                        enabled: false,
                                        schemeMode: "statutory",
                                        enhancedTiers: [],
                                      });
                                    }
                                  }}
                                />
                                Enable enhanced company maternity pay by default
                              </label>
                            </div>
                            <div style={{ fontSize: "11px", color: "#64748b", marginBottom: pol.enabled ? "10px" : "0", lineHeight: 1.35 }}>
                              Optional client default policy applied when adding maternity leave with &ldquo;Use client default policy&rdquo;.
                            </div>
                            {pol.enabled && (
                              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                {pol.enhancedTiers.map((tier, tIdx) => (
                                  <div key={tIdx} style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                    <span style={{ fontSize: "11.5px", color: "#475569", minWidth: "44px" }}>Tier {tIdx + 1}:</span>
                                    <input
                                      type="number"
                                      min="1"
                                      max="52"
                                      step="1"
                                      value={tier.weeks}
                                      onChange={(e) => {
                                        const nextTiers = pol.enhancedTiers.map((t, i) => (i === tIdx ? { ...t, weeks: Math.max(1, Math.min(52, Number(e.target.value) || 1)) } : t));
                                        updateMatPolicy({ schemeMode: "enhanced", enhancedTiers: nextTiers });
                                      }}
                                      style={{ width: "68px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                                    />
                                    <span style={{ fontSize: "11.5px", color: "#475569" }}>weeks at</span>
                                    <input
                                      type="number"
                                      min="0"
                                      max="200"
                                      step="1"
                                      value={tier.payPct}
                                      onChange={(e) => {
                                        const nextTiers = pol.enhancedTiers.map((t, i) => (i === tIdx ? { ...t, payPct: Math.max(0, Math.min(200, Number(e.target.value) || 0)) } : t));
                                        updateMatPolicy({ schemeMode: "enhanced", enhancedTiers: nextTiers });
                                      }}
                                      style={{ width: "68px", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px" }}
                                    />
                                    <span style={{ fontSize: "11.5px", color: "#475569" }}>% of normal pay</span>
                                    <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "#475569", cursor: "pointer" }}>
                                      <input
                                        type="checkbox"
                                        checked={tier.includesStatutory !== false}
                                        onChange={(e) => {
                                          const nextTiers = pol.enhancedTiers.map((t, i) => (i === tIdx ? { ...t, includesStatutory: e.target.checked } : t));
                                          updateMatPolicy({ schemeMode: "enhanced", enhancedTiers: nextTiers });
                                        }}
                                      />
                                      Inclusive of SMP
                                    </label>
                                    {pol.enhancedTiers.length > 1 && (
                                      <button
                                        type="button"
                                        onClick={() => updateMatPolicy({ schemeMode: "enhanced", enhancedTiers: pol.enhancedTiers.filter((_, i) => i !== tIdx) })}
                                        style={{ padding: "3px 8px", borderRadius: "4px", border: "1px solid #fca5a5", background: "#fff", color: "#b91c1c", fontSize: "11px", cursor: "pointer" }}
                                      >
                                        Remove
                                      </button>
                                    )}
                                  </div>
                                ))}
                                <div style={{ display: "flex", alignItems: "center", gap: "16px", flexWrap: "wrap", marginTop: "2px" }}>
                                  {pol.enhancedTiers.length < 4 && (
                                    <button
                                      type="button"
                                      onClick={() => updateMatPolicy({ schemeMode: "enhanced", enhancedTiers: [...pol.enhancedTiers, { weeks: 12, payPct: 50, includesStatutory: true }] })}
                                      style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff", color: "#1e293b", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                                    >
                                      + Add tier
                                    </button>
                                  )}
                                  <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11.5px", color: "#334155", cursor: "pointer" }}>
                                    <input
                                      type="checkbox"
                                      checked={pol.erPensionOnNormalPayDuringPaidLeave !== false}
                                      onChange={(e) => updateMatPolicy({ erPensionOnNormalPayDuringPaidLeave: e.target.checked })}
                                    />
                                    Employer pension on normal pre-leave pay during paid weeks
                                  </label>
                                  <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11.5px", color: "#334155", cursor: "pointer" }}>
                                    <input
                                      type="checkbox"
                                      checked={Boolean(pol.continuePensionDuringUnpaidLeave)}
                                      onChange={(e) => updateMatPolicy({ continuePensionDuringUnpaidLeave: e.target.checked })}
                                    />
                                    Continue employer pension during unpaid weeks
                                  </label>
                                  <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11.5px", color: "#334155", cursor: "pointer" }}>
                                    <input
                                      type="checkbox"
                                      checked={pol.applyPayRisesDuringLeave !== false}
                                      onChange={(e) => updateMatPolicy({ applyPayRisesDuringLeave: e.target.checked })}
                                    />
                                    Recalculate pay on planned salary increases during leave
                                  </label>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      <div data-setting-id="setting-main-contractorsHandling" style={settingHighlightStyle("setting-main-contractorsHandling")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Contractors handling</span>
                          {renderAdminNote("main.contractorsHandling")}
                        </label>
                        <select
                          value={
                            String(settings.main?.contractorsHandling || "").toLowerCase().includes("cell")
                              ? "Cell values"
                              : "Notes metadata"
                          }
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, contractorsHandling: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {CONTRACTORS_HANDLING_OPTIONS.map(opt => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B20")}
                      </div>

                      <div data-setting-id="setting-main-useGrossProfitMethod" style={settingHighlightStyle("setting-main-useGrossProfitMethod")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Use gross profit method?</span>
                          {renderAdminNote("main.useGrossProfitMethod")}
                        </label>
                        <select
                          value={settings.main?.useGrossProfitMethod || "Yes"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, useGrossProfitMethod: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {YES_NO_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B16")}
                      </div>

                      <div data-setting-id="setting-main-revenueSpreadMethod" style={settingHighlightStyle("setting-main-revenueSpreadMethod")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Revenue spread method</span>
                          {renderAdminNote("main.revenueSpreadMethod")}
                        </label>
                        <select
                          value={settings.main?.revenueSpreadMethod || "EvenByMonth"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, revenueSpreadMethod: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {REVENUE_SPREAD_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!D15")}
                      </div>

                      <div data-setting-id="setting-main-unevenSplit" style={settingHighlightStyle("setting-main-unevenSplit")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Uneven split?</span>
                          {renderAdminNote("main.unevenSplit")}
                        </label>
                        <select
                          value={settings.main?.unevenSplit || "Yes"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, unevenSplit: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {YES_NO_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!D16")}
                      </div>

                      <div data-setting-id="setting-main-qbTaxRegion" style={settingHighlightStyle("setting-main-qbTaxRegion")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>QuickBooks tax region</span>
                          {renderAdminNote("main.qbTaxRegion")}
                        </label>
                        <select
                          value={settings.main?.qbTaxRegion || ""}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, qbTaxRegion: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {QB_TAX_REGION_OPTIONS.map(opt => (
                            <option key={opt.value || "none"} value={opt.value}>{opt.label}</option>
                          ))}
                          {settings.main?.qbTaxRegion && !QB_TAX_REGION_OPTIONS.some(o => o.value === settings.main.qbTaxRegion) && (
                            <option value={settings.main.qbTaxRegion}>{settings.main.qbTaxRegion}</option>
                          )}
                        </select>
                        {renderCellRef("KeyInfo!X5")}
                      </div>

                      <div data-setting-id="setting-main-hoursPerWorkday" style={settingHighlightStyle("setting-main-hoursPerWorkday")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Hours per workday</span>
                          {renderAdminNote("main.hoursPerWorkday")}
                        </label>
                        <select
                          value={String(settings.main?.hoursPerWorkday || "7.5")}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, hoursPerWorkday: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {HOURS_PER_WORKDAY_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                          {settings.main?.hoursPerWorkday && !HOURS_PER_WORKDAY_OPTIONS.includes(String(settings.main.hoursPerWorkday)) && (
                            <option value={String(settings.main.hoursPerWorkday)}>{String(settings.main.hoursPerWorkday)}</option>
                          )}
                        </select>
                        {renderCellRef("KeyInfo!B22")}
                      </div>

                      <div data-setting-id="setting-main-externalSheetLinking" style={settingHighlightStyle("setting-main-externalSheetLinking")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Revenue / direct costs external sheet linking</span>
                          {renderAdminNote("main.externalSheetLinking")}
                        </label>
                        <select
                          value={settings.main?.externalSheetLinking || "No"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, main: { ...prev.main, externalSheetLinking: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {YES_NO_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!I3")}
                      </div>
                    </div>
                  </div>

                  {/* Sub-group B: Reporting & customisation (Admin only) */}
                  <div style={{ marginTop: "24px", paddingTop: "20px", borderTop: "1px solid #F1F5F9", marginBottom: "24px" }}>
                    <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Reporting & customisation</h4>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: "16px" }}>
                      <div data-setting-id="setting-main-revenueFocus" style={settingHighlightStyle("setting-main-revenueFocus")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Revenue or income focus</span>
                          {renderAdminNote("main.revenueFocus")}
                        </label>
                        <select
                          value={settings.customisation?.revenueFocus || "Revenue"}
                          onChange={(e) => {
                            const nextFocus = e.target.value;
                            updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                revenueFocus: nextFocus,
                                directCostsMode: nextFocus === "Income" ? "Pass-through" : (prev.customisation?.directCostsMode || "Contractors")
                              }
                            }));
                          }}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {REVENUE_FOCUS_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B15")}
                      </div>

                      <div data-setting-id="setting-main-directCostsMode" style={settingHighlightStyle("setting-main-directCostsMode")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Direct costs considered as</span>
                          {renderAdminNote("main.directCostsMode")}
                        </label>
                        <select
                          value={(settings.customisation?.revenueFocus || "Revenue") === "Income" ? "Pass-through" : (settings.customisation?.directCostsMode || "Contractors")}
                          disabled={(settings.customisation?.revenueFocus || "Revenue") === "Income"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, directCostsMode: e.target.value } }))}
                          style={{
                            width: "100%",
                            padding: "8px 12px",
                            borderRadius: "6px",
                            border: "1px solid #CBD5E1",
                            fontSize: "13px",
                            boxSizing: "border-box",
                            background: (settings.customisation?.revenueFocus || "Revenue") === "Income" ? "#F1F5F9" : "#FFFFFF",
                            color: (settings.customisation?.revenueFocus || "Revenue") === "Income" ? "#64748B" : "#0F172A"
                          }}
                        >
                          {DIRECT_COSTS_MODE_OPTIONS.map(opt => (
                            <option key={opt} value={opt} disabled={(settings.customisation?.revenueFocus || "Revenue") === "Income" && opt === "Contractors"}>
                              {opt}
                            </option>
                          ))}
                        </select>
                        {(settings.customisation?.revenueFocus || "Revenue") === "Income" && (
                          <div style={{ fontSize: "11px", color: "#64748B", marginTop: "4px" }}>
                            Clients in income mode must use pass-through.
                          </div>
                        )}
                        {renderCellRef("KeyInfo!D8")}
                      </div>

                      <div data-setting-id="setting-main-taxPaymentMethod" style={settingHighlightStyle("setting-main-taxPaymentMethod")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Tax payment method</span>
                          {renderAdminNote("main.taxPaymentMethod")}
                        </label>
                        <select
                          value={settings.customisation?.taxPaymentMethod || "Standard"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, taxPaymentMethod: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {TAX_PAYMENT_METHOD_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!B10")}
                      </div>

                      <div data-setting-id="setting-main-currencySymbol" style={settingHighlightStyle("setting-main-currencySymbol")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Currency symbol</span>
                          {renderAdminNote("main.currencySymbol")}
                        </label>
                        <select
                          value={settings.customisation?.currencySymbol || "£"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, currencySymbol: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {CURRENCY_SYMBOL_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!D4")}
                      </div>

                      <div data-setting-id="setting-main-thousandsSeparator" style={settingHighlightStyle("setting-main-thousandsSeparator")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Thousands separator</span>
                          {renderAdminNote("main.thousandsSeparator")}
                        </label>
                        <select
                          value={settings.customisation?.thousandsSeparator || ","}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, thousandsSeparator: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {THOUSANDS_SEPARATOR_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt === "," ? "Comma ( , )" : "Dot ( . )"}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!D5")}
                      </div>

                      <div data-setting-id="setting-main-invoiceMethod" style={settingHighlightStyle("setting-main-invoiceMethod")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Invoice method</span>
                          {renderAdminNote("main.invoiceMethod")}
                        </label>
                        <select
                          value={settings.customisation?.invoiceMethod || "Lines"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, invoiceMethod: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {INVOICE_METHOD_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F8")}
                      </div>

                      <div data-setting-id="setting-main-profitSharePercent" style={settingHighlightStyle("setting-main-profitSharePercent")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Profit share %</span>
                          {renderAdminNote("main.profitSharePercent")}
                        </label>
                        <input
                          type="text"
                          value={settings.customisation?.profitSharePercent || "0%"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, profitSharePercent: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        />
                        {renderCellRef("KeyInfo!F11")}
                      </div>

                      <div data-setting-id="setting-main-profitShareAccrual" style={settingHighlightStyle("setting-main-profitShareAccrual")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Profit share accrual method</span>
                          {renderAdminNote("main.profitShareAccrual")}
                        </label>
                        <select
                          value={settings.customisation?.profitShareAccrual || "Monthly"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, profitShareAccrual: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {PROFIT_SHARE_ACCRUE_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F12")}
                      </div>

                      <div data-setting-id="setting-main-profitSharePayment" style={settingHighlightStyle("setting-main-profitSharePayment")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Profit share payment</span>
                          {renderAdminNote("main.profitSharePayment")}
                        </label>
                        <select
                          value={settings.customisation?.profitSharePayment || "YearlyM13"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, customisation: { ...prev.customisation, profitSharePayment: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {PROFIT_SHARE_PAYMENT_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F13")}
                      </div>

                      <div data-setting-id="setting-main-jobCostingStyle" style={settingHighlightStyle("setting-main-jobCostingStyle")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Job table style</span>
                          {renderAdminNote("main.jobTableStyle")}
                        </label>
                        <select
                          value={settings.jobs?.jobCostingStyle || "Standard"}
                          onChange={(e) => updateSettingsField(prev => ({
                            ...prev,
                            jobs: { ...prev.jobs, jobCostingStyle: e.target.value }
                          }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          <option value="Standard">Standard</option>
                          <option value="JobCosting">Job costing (day rates & success fees)</option>
                        </select>
                        {renderCellRef("KeyInfo!D11")}
                      </div>

                      {settings.jobs?.jobCostingStyle === "JobCosting" && (
                        <>
                          <div data-setting-id="setting-main-standardChargeOutRate" style={settingHighlightStyle("setting-main-standardChargeOutRate")}>
                            <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                              <span>Standard charge-out day rate</span>
                              {renderAdminNote("main.standardChargeOutRate")}
                            </label>
                            <input
                              type="number"
                              step="any"
                              value={settings.jobs?.standardChargeOutRate ?? "2750"}
                              onChange={(e) => updateSettingsField(prev => ({
                                ...prev,
                                jobs: { ...prev.jobs, standardChargeOutRate: e.target.value }
                              }))}
                              style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                            />
                            {renderCellRef("KeyInfo!D12")}
                          </div>

                          <div data-setting-id="setting-main-contractorDayRate" style={settingHighlightStyle("setting-main-contractorDayRate")}>
                            <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                              <span>Contractor day rate</span>
                              {renderAdminNote("main.contractorDayRate")}
                            </label>
                            <input
                              type="number"
                              step="any"
                              value={settings.jobs?.contractorDayRate ?? "2000"}
                              onChange={(e) => updateSettingsField(prev => ({
                                ...prev,
                                jobs: { ...prev.jobs, contractorDayRate: e.target.value }
                              }))}
                              style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                            />
                            {renderCellRef("KeyInfo!D13")}
                          </div>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Sub-group C: Integration tools (Admin only) */}
                  <div id="settings-integration-tools" style={{ marginTop: "24px", paddingTop: "20px", borderTop: "1px solid #F1F5F9", marginBottom: "24px" }}>
                    <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Integration tools</h4>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "16px", marginBottom: "16px" }}>
                      <div data-setting-id="setting-main-accountingTool" style={settingHighlightStyle("setting-main-accountingTool")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Accounting tool in use</span>
                          {renderAdminNote("main.accountingTool")}
                        </label>
                        <select
                          value={settings.accounting?.toolInUse || "None"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, accounting: { ...prev.accounting, toolInUse: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {ACCOUNTING_TOOL_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!Q4")}
                      </div>

                      <div data-setting-id="setting-main-crmTool" style={settingHighlightStyle("setting-main-crmTool")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>CRM in use</span>
                          {renderAdminNote("main.crmInUse")}
                        </label>
                        <select
                          value={settings.crm?.toolInUse || "None"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, toolInUse: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {CRM_TOOL_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!Q8")}
                      </div>

                      <div data-setting-id="setting-main-crmDrives" style={settingHighlightStyle("setting-main-crmDrives")}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>CRM drives</span>
                          {renderAdminNote("main.crmDrives")}
                        </label>
                        <select
                          value={settings.crm?.crmDrives || "Pipeline"}
                          onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, crmDrives: e.target.value } }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {CRM_DRIVES_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!Q9")}
                      </div>
                    </div>

                    {/* Tool-specific configuration */}
                    {settings.crm?.toolInUse && settings.crm.toolInUse !== "None" && (
                      <div style={{ background: "#F8FAFC", borderRadius: "10px", padding: "16px", border: "1px solid #E2E8F0" }}>
                        <div style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A", marginBottom: "12px" }}>
                          {settings.crm.toolInUse} connection settings
                        </div>

                        {/* Google Sheet CRM */}
                        {settings.crm.toolInUse === "Google Sheet" && (
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px" }}>
                            <div>
                              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                                Google Sheet CRM URL
                              </label>
                              <input
                                type="text"
                                value={settings.crm.googleSheetUrl || ""}
                                onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, googleSheetUrl: e.target.value } }))}
                                placeholder="https://docs.google.com/spreadsheets/d/..."
                                style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                              />
                              {renderCellRef("KeyInfo!X11")}
                            </div>
                            <div>
                              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                                CRM tab name
                              </label>
                              <input
                                type="text"
                                value={settings.crm.googleSheetTab || ""}
                                onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, googleSheetTab: e.target.value } }))}
                                placeholder="e.g. Leads or Pipeline"
                                style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                              />
                              {renderCellRef("KeyInfo!X12")}
                            </div>
                            <div>
                              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                                Header column row
                              </label>
                              <input
                                type="text"
                                value={settings.crm.googleSheetHeaderRow || "1"}
                                onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, googleSheetHeaderRow: e.target.value } }))}
                                placeholder="1"
                                style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                              />
                              {renderCellRef("KeyInfo!X14")}
                            </div>
                            <div>
                              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                                <span>Key headers</span>
                                {renderAdminNote("main.keyHeaders")}
                              </label>
                              <input
                                type="text"
                                value={settings.crm.googleSheetKeyHeaders || ""}
                                onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, googleSheetKeyHeaders: e.target.value } }))}
                                placeholder="Client, Job Name, Value, Start, End, Likelihood"
                                style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                              />
                              {renderCellRef("KeyInfo!X13")}
                            </div>
                          </div>
                        )}

                        {/* ClickUp */}
                        {settings.crm.toolInUse === "ClickUp" && (
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "14px" }}>
                            <div>
                              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                                ClickUp list ID
                              </label>
                              <input
                                type="text"
                                value={settings.crm.clickUpListId || ""}
                                onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, clickUpListId: e.target.value } }))}
                                placeholder="e.g. 9012345678"
                                style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                              />
                              {renderCellRef("KeyInfo!X16")}
                            </div>
                            <div>
                              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                                ClickUp view ID
                              </label>
                              <input
                                type="text"
                                value={settings.crm.clickUpViewId || ""}
                                onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, clickUpViewId: e.target.value } }))}
                                placeholder="e.g. 9012345678-v"
                                style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                              />
                              {renderCellRef("KeyInfo!X17")}
                            </div>
                          </div>
                        )}

                        {/* Monday */}
                        {settings.crm.toolInUse === "Monday" && (
                          <div>
                            <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                              Monday board ID
                            </label>
                            <input
                              type="text"
                              value={settings.crm.mondayBoardId || ""}
                              onChange={(e) => updateSettingsField(prev => ({ ...prev, crm: { ...prev.crm, mondayBoardId: e.target.value } }))}
                              placeholder="e.g. 1234567890"
                              style={{ width: "100%", maxWidth: "320px", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                            />
                            {renderCellRef("KeyInfo!X24")}
                          </div>
                        )}

                        {/* Excel / Azure */}
                        {settings.crm.toolInUse === "Excel" && (
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "12px" }}>
                            {[
                              { key: "azureTenantId", label: "Azure tenant ID", cell: "KeyInfo!X33", noteKey: "main.excelAzureAuth" },
                              { key: "azureClientId", label: "Azure client ID", cell: "KeyInfo!X34", noteKey: "main.excelAzureAuth" },
                              { key: "driveId", label: "Drive ID", cell: "KeyInfo!X36", noteKey: "main.excelDriveAndFileId" },
                              { key: "fileId", label: "File ID", cell: "KeyInfo!X37", noteKey: "main.excelDriveAndFileId" },
                              { key: "worksheetName", label: "Worksheet name", cell: "KeyInfo!X38" },
                              { key: "range", label: "Excel range", cell: "KeyInfo!X39" },
                              { key: "columnRow", label: "Column row", cell: "KeyInfo!X40" },
                              { key: "keyHeaders", label: "Key headers", cell: "KeyInfo!X41", noteKey: "main.keyHeaders" }
                            ].map(f => (
                              <div key={f.key}>
                                <label style={{ fontSize: "11px", fontWeight: "600", color: "#475569", display: "flex", alignItems: "center", gap: "5px", marginBottom: "3px" }}>
                                  <span>{f.label}</span>
                                  {f.noteKey && renderAdminNote(f.noteKey)}
                                </label>
                                <input
                                  type="text"
                                  value={settings.crm.excel?.[f.key] || ""}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    updateSettingsField(prev => ({
                                      ...prev,
                                      crm: {
                                        ...prev.crm,
                                        excel: { ...prev.crm.excel, [f.key]: val }
                                      }
                                    }));
                                  }}
                                  style={{ width: "100%", padding: "6px 10px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "12px", boxSizing: "border-box" }}
                                />
                                {renderCellRef(f.cell)}
                              </div>
                            ))}

                            {/* Azure Client Secret */}
                            <div>
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "3px" }}>
                                <label style={{ fontSize: "11px", fontWeight: "600", color: "#475569", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                  <span>Azure client secret</span>
                                  {renderAdminNote("main.excelAzureAuth")}
                                </label>
                                <button
                                  type="button"
                                  onClick={() => setShowClientSecret(v => !v)}
                                  style={{ background: "none", border: "none", color: "#0066CC", fontSize: "11px", cursor: "pointer", padding: 0 }}
                                >
                                  {showClientSecret ? "Hide" : "Show"}
                                </button>
                              </div>
                              <input
                                type={showClientSecret ? "text" : "password"}
                                value={settings.crm.excel?.azureClientSecret || ""}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  updateSettingsField(prev => ({
                                    ...prev,
                                    crm: {
                                      ...prev.crm,
                                      excel: { ...prev.crm.excel, azureClientSecret: val }
                                    }
                                  }));
                                }}
                                style={{ width: "100%", padding: "6px 10px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "12px", boxSizing: "border-box" }}
                              />
                              {renderCellRef("KeyInfo!X35")}
                            </div>
                          </div>
                        )}

                        {/* OAuth CRMs */}
                        {["HubSpot", "Pipedrive", "Close", "Capsule"].includes(settings.crm.toolInUse) && (
                          <div style={{ fontSize: "13px", color: "#334155", lineHeight: "1.5" }}>
                            <p style={{ margin: "0 0 6px" }}>
                              🔒 <strong>{settings.crm.toolInUse}</strong> connects via secure centralized OAuth tokens stored in the Pulse Vault.
                            </p>
                            <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                              OAuth handshakes, status monitoring, and tenant credentials are automatically maintained via the central token broker.
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Sub-group D: Automation frequencies (Admin only) */}
                  <div data-setting-id="setting-main-frequencies" style={{ marginTop: "24px", paddingTop: "20px", borderTop: "1px solid #F1F5F9", ...settingHighlightStyle("setting-main-frequencies") }}>
                    <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Automation frequencies</h4>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "16px" }}>
                      {[
                        { key: "invoices", label: "Invoices frequency", cell: "DataChgAlert!Y2", noteKey: "main.invFrequency" },
                        { key: "crm", label: "CRM frequency", cell: "DataChgAlert!Y3", noteKey: "main.crmFrequency" },
                        { key: "expenses", label: "Expenses frequency", cell: "DataChgAlert!Y4", noteKey: "main.expensesFrequency" }
                      ].map(f => (
                        <div key={f.key} style={{ background: "#F8FAFC", padding: "14px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                          <label style={{ fontSize: "12px", fontWeight: "600", color: "#1E293B", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                            <span>{f.label}</span>
                            {f.noteKey && renderAdminNote(f.noteKey)}
                          </label>
                          <select
                            value={settings.automation?.frequencies?.[f.key] || ""}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateSettingsField(prev => ({
                                ...prev,
                                automation: {
                                  ...prev.automation,
                                  frequencies: { ...prev.automation.frequencies, [f.key]: val }
                                }
                              }));
                            }}
                            style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                          >
                            <option value="">-- Blank --</option>
                            {AUTOMATION_FREQUENCY_OPTIONS.map(opt => (
                              <option key={opt} value={opt}>{opt}</option>
                            ))}
                          </select>
                          {renderCellRef(f.cell)}
                        </div>
                      ))}
                    </div>
                  </div>

                  {isSysAdmin && (
                    <div id="horizon-sheet-window-card">
                      <AdminSheetWindowCard
                        user={user}
                        clientName={selectedClientName}
                        clientId={
                          (managedClient?.clientName === selectedClientName
                            ? managedClient
                            : allClients.find((c) => c.clientName === selectedClientName))?.clientId || ""
                        }
                        openReanchorSignal={openReanchorSignal}
                        onHorizonChanged={({ pulseFyStartDate }) => {
                          if (pulseFyStartDate) {
                            setSettings((prev) =>
                              prev
                                ? { ...prev, main: { ...(prev.main || {}), pulseStartDate: pulseFyStartDate } }
                                : prev
                            );
                          }
                        }}
                      />
                    </div>
                  )}

                </div>
              )}

              {/* ── 2. CUSTOMISATION ────────────────────────────────────────── */}
              {activeSection === "customisation" && (
                <div>
                  <div style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                    <h3 style={{ margin: "0 0 4px", fontSize: "18px", fontWeight: "700", color: "#0F172A" }}>Customisation</h3>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                      Cost of sale target percentage and health KPI colouring thresholds across the dashboard.
                    </p>
                  </div>

                  {/* Making up Cost of Sale % (Client Sheet Outgoings!A112) */}
                  <div data-setting-id="setting-customisation-makingUpCos" style={{ background: "#F8FAFC", borderRadius: "10px", border: "1px solid #E2E8F0", padding: "18px", marginBottom: "20px", ...settingHighlightStyle("setting-customisation-makingUpCos") }}>
                    <div style={{ maxWidth: "360px" }}>
                      <label style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "5px", marginBottom: "6px" }}>
                        <span>Making up Cost of Sale %</span>
                        {renderAdminNote("customisation.makingUpCos")}
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. 0% or 55%"
                        value={settings.customisation?.makingUpCostOfSalePercent ?? "0%"}
                        onChange={(e) => updateSettingsField(prev => ({
                          ...prev,
                          customisation: {
                            ...prev.customisation,
                            makingUpCostOfSalePercent: e.target.value
                          }
                        }))}
                        style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                      {renderCellRef("Outgoings!A112 (Client sheet)")}
                    </div>
                  </div>

                  {/* KPI Colouring Rules Card */}
                  <div data-setting-id="setting-customisation-kpiColouring" style={{ background: "#F8FAFC", borderRadius: "10px", border: "1px solid #E2E8F0", padding: "18px", ...settingHighlightStyle("setting-customisation-kpiColouring") }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "16px", flexWrap: "wrap", gap: "10px" }}>
                      <div>
                        <h4 style={{ margin: "0 0 4px", fontSize: "15px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                          <span>KPI colouring rules</span>
                          {renderAdminNote("customisation.kpiColouring")}
                        </h4>
                        <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                          Thresholds determining green, orange, and red indicators across the dashboard.
                        </p>
                        {renderCellRef("KeyInfo!A120:B140")}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                        {settings.customisation?.kpiColouring?.isParentFormula ? (
                          <span style={{ fontSize: "11px", fontWeight: "600", color: "#166534", background: "#DCFCE7", padding: "4px 9px", borderRadius: "6px" }}>
                            ✓ Using system defaults
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={handleResetKpi}
                            disabled={saving || loading}
                            style={{
                              padding: "5px 10px",
                              fontSize: "11px",
                              fontWeight: "600",
                              color: "#0066CC",
                              background: "#FFFFFF",
                              border: "1px solid #CBD5E1",
                              borderRadius: "6px",
                              cursor: saving || loading ? "wait" : "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "5px"
                            }}
                          >
                            {saving ? <><Spinner size={11} color="#0066CC" /> Resetting...</> : "↺ Reset to system defaults"}
                          </button>
                        )}
                      </div>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: "14px" }}>
                      {/* Gross Profit */}
                      <div style={{ background: "#FFFFFF", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                        <div style={{ fontSize: "13px", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Gross profit</div>
                        <div style={{ marginBottom: "6px" }}>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Green is above:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.grossProfit?.greenAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  grossProfit: { ...prev.customisation.kpiColouring.grossProfit, greenAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B123")}
                        </div>
                        <div>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Orange is above / red below:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.grossProfit?.orangeAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  grossProfit: { ...prev.customisation.kpiColouring.grossProfit, orangeAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B124")}
                        </div>
                      </div>

                      {/* Overheads */}
                      <div style={{ background: "#FFFFFF", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                        <div style={{ fontSize: "13px", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Overheads</div>
                        <div style={{ marginBottom: "6px" }}>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Red is above:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.overheads?.redAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  overheads: { ...prev.customisation.kpiColouring.overheads, redAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B128")}
                        </div>
                        <div>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Orange below, green above:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.overheads?.greenAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  overheads: { ...prev.customisation.kpiColouring.overheads, greenAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B129")}
                        </div>
                      </div>

                      {/* Operating Profit */}
                      <div style={{ background: "#FFFFFF", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                        <div style={{ fontSize: "13px", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Operating profit</div>
                        <div style={{ marginBottom: "6px" }}>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Green is above:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.operatingProfit?.greenAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  operatingProfit: { ...prev.customisation.kpiColouring.operatingProfit, greenAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B133")}
                        </div>
                        <div>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Orange above, red below:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.operatingProfit?.orangeAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  operatingProfit: { ...prev.customisation.kpiColouring.operatingProfit, orangeAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B134")}
                        </div>
                      </div>

                      {/* Staff Costs Ratio */}
                      <div style={{ background: "#FFFFFF", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                        <div style={{ fontSize: "13px", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Staff costs ratio</div>
                        <div style={{ marginBottom: "4px" }}>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Red is above:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.staffCostsRatio?.redAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  staffCostsRatio: { ...prev.customisation.kpiColouring.staffCostsRatio, redAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B138")}
                        </div>
                        <div style={{ marginBottom: "4px" }}>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Orange is above:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.staffCostsRatio?.orangeAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  staffCostsRatio: { ...prev.customisation.kpiColouring.staffCostsRatio, orangeAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B139")}
                        </div>
                        <div>
                          <label style={{ fontSize: "11px", color: "#64748B", display: "block" }}>Green above, orange below:</label>
                          <input
                            type="text"
                            value={settings.customisation?.kpiColouring?.staffCostsRatio?.greenAbove || ""}
                            onChange={(e) => updateSettingsField(prev => ({
                              ...prev,
                              customisation: {
                                ...prev.customisation,
                                kpiColouring: {
                                  ...prev.customisation.kpiColouring,
                                  staffCostsRatio: { ...prev.customisation.kpiColouring.staffCostsRatio, greenAbove: e.target.value }
                                }
                              }
                            }))}
                            style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", marginTop: "2px", boxSizing: "border-box" }}
                          />
                          {renderCellRef("KeyInfo!B140")}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* ── 3. ACCOUNTING ───────────────────────────────────────────── */}
              {activeSection === "accounting" && (
                <div>
                  <div style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                    <h3 style={{ margin: "0 0 4px", fontSize: "18px", fontWeight: "700", color: "#0F172A" }}>Accounting categories & mappings</h3>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                      {((settings.customisation?.revenueFocus || "Revenue") === "Income" || settings.customisation?.directCostsMode === "Pass-through")
                        ? "Configure bank accounts, category classifications for P&L, pass-through, and staff costs."
                        : "Configure bank accounts, category classifications for P&L, contractors, and staff costs."}
                    </p>
                  </div>

                  {/* Unified Bank Accounts Card (KeyInfo!H12:I28) */}
                  <div style={{ marginBottom: "28px", background: "#FFFFFF", borderRadius: "10px", padding: "20px", border: "1px solid #E2E8F0", boxShadow: "0 1px 3px rgba(0,0,0,0.02)" }}>
                    <div style={{ marginBottom: "18px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                      <h4 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0F172A" }}>
                        Bank accounts
                      </h4>
                      <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                        Configure cash bank accounts for cashflow reconciliation, tax reserve accounts for Transfers-mode tax pot tracking, and non-cash accounts (such as corporate credit cards) for automated P&amp;L clearing.
                      </p>
                    </div>

                    {/* Feedback alerts */}
                    {bankAccountsError && (
                      <div style={{ background: "#FEF2F2", border: "1px solid #FCA5A5", borderRadius: "6px", padding: "10px 12px", fontSize: "12px", color: "#B91C1C", marginBottom: "14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span>⚠️ {bankAccountsError}</span>
                        <button type="button" onClick={() => setBankAccountsError("")} style={{ background: "none", border: "none", color: "#B91C1C", cursor: "pointer", fontWeight: "bold" }}>✕</button>
                      </div>
                    )}

                    {/* ── Sub-section 1: Cash bank accounts ── */}
                    <div data-setting-id="setting-accounting-cashBankAccounts" style={{ marginBottom: "24px", ...settingHighlightStyle("setting-accounting-cashBankAccounts") }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
                        <div>
                          <h5 style={{ margin: "0 0 4px", fontSize: "14px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span>Cash bank accounts</span>
                            {renderAdminNote("accounting.cashBankAccounts")}
                          </h5>
                          <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                            Select and prioritize the company bank accounts included in cash flow, management reporting, and end-of-month tools.{effectiveIsAdmin ? " Names in KeyInfo!H12:H21, Accounting Tool IDs in KeyInfo!I12:I21." : ""}
                          </p>
                          {renderCellRef("KeyInfo!H12:I21")}
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <button
                            type="button"
                            onClick={() => handleFetchBankAccounts("cash")}
                            disabled={fetchingBankAccounts}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              padding: "7px 13px",
                              borderRadius: "6px",
                              border: "1px solid #0066CC",
                              background: "#EFF6FF",
                              color: "#0066CC",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: fetchingBankAccounts ? "not-allowed" : "pointer",
                              opacity: fetchingBankAccounts ? 0.7 : 1,
                              transition: "all 0.15s ease"
                            }}
                          >
                            {fetchingBankAccounts && bankModalTarget === "cash" ? (
                              <>
                                <span style={{ display: "inline-block", width: "12px", height: "12px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                                <span>Fetching accounts...</span>
                              </>
                            ) : (
                              <>
                                <span>🏦</span>
                                <span>Show accounts in {settings.accounting?.toolInUse && settings.accounting?.toolInUse !== "None" ? settings.accounting?.toolInUse : "accounting tool"}</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      {/* Active Accounts List */}
                      <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "14px" }}>
                        {(settings.accounting?.bankAccounts || []).length === 0 ? (
                          <div style={{ padding: "20px", background: "#F8FAFC", borderRadius: "8px", border: "1px dashed #CBD5E1", textAlign: "center", color: "#64748B", fontSize: "13px" }}>
                            <p style={{ margin: "0 0 6px", fontWeight: "600", color: "#334155" }}>No bank accounts configured</p>
                            <p style={{ margin: 0, fontSize: "12px" }}>
                              Click &quot;Show accounts in {settings.accounting?.toolInUse && settings.accounting?.toolInUse !== "None" ? settings.accounting?.toolInUse : "accounting tool"}&quot; to fetch accounts or type an account name below.
                            </p>
                          </div>
                        ) : (
                          (settings.accounting?.bankAccounts || []).map((accountName, idx) => {
                            const cellRow = 12 + idx;
                            const matchDetail = (settings.accounting?.bankAccountDetails || []).find(d => d.name === accountName);
                            return (
                              <div
                                key={idx}
                                className="client-settings-bank-row"
                              >
                                <div className="client-settings-bank-row-header">
                                  <span style={{ fontSize: "11px", fontWeight: "700", color: "#64748B", fontFamily: "monospace", minWidth: effectiveIsAdmin ? "52px" : "28px" }}>
                                    #{idx + 1}{effectiveIsAdmin && <span style={{ fontSize: "10px", color: "#94A3B8" }}> (H{cellRow})</span>}
                                  </span>

                                  {matchDetail?.id && (
                                    <span
                                      className="client-settings-bank-id-badge"
                                      style={{
                                        fontSize: "10px",
                                        fontFamily: "monospace",
                                        color: "#475569",
                                        background: "#F1F5F9",
                                        border: "1px solid #E2E8F0",
                                        padding: "2px 6px",
                                        borderRadius: "4px",
                                        whiteSpace: "nowrap"
                                      }}
                                      title={effectiveIsAdmin ? `Accounting Tool ID stored in KeyInfo!I${cellRow}` : `Accounting tool ID: ${matchDetail.id}`}
                                    >
                                      ID: {matchDetail.id}
                                    </span>
                                  )}

                                  <div className="client-settings-bank-row-actions" style={{ display: "flex", gap: "3px", alignItems: "center" }}>
                                    <button
                                      type="button"
                                      onClick={() => handleMoveBankAccount(idx, idx - 1)}
                                      disabled={idx === 0}
                                      title="Move up"
                                      style={{
                                        padding: "4px 8px",
                                        borderRadius: "4px",
                                        border: "1px solid #CBD5E1",
                                        background: idx === 0 ? "#F1F5F9" : "#FFFFFF",
                                        color: idx === 0 ? "#CBD5E1" : "#475569",
                                        cursor: idx === 0 ? "not-allowed" : "pointer",
                                        fontSize: "11px",
                                        minHeight: "28px"
                                      }}
                                    >
                                      ▲
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleMoveBankAccount(idx, idx + 1)}
                                      disabled={idx === (settings.accounting?.bankAccounts || []).length - 1}
                                      title="Move down"
                                      style={{
                                        padding: "4px 8px",
                                        borderRadius: "4px",
                                        border: "1px solid #CBD5E1",
                                        background: idx === (settings.accounting?.bankAccounts || []).length - 1 ? "#F1F5F9" : "#FFFFFF",
                                        color: idx === (settings.accounting?.bankAccounts || []).length - 1 ? "#CBD5E1" : "#475569",
                                        cursor: idx === (settings.accounting?.bankAccounts || []).length - 1 ? "not-allowed" : "pointer",
                                        fontSize: "11px",
                                        minHeight: "28px"
                                      }}
                                    >
                                      ▼
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveBankAccount(idx)}
                                      title="Remove account"
                                      style={{
                                        padding: "4px 8px",
                                        borderRadius: "4px",
                                        border: "1px solid #FCA5A5",
                                        background: "#FEF2F2",
                                        color: "#DC2626",
                                        cursor: "pointer",
                                        fontSize: "12px",
                                        fontWeight: "600",
                                        minHeight: "28px",
                                        marginLeft: "4px"
                                      }}
                                    >
                                      ✕
                                    </button>
                                  </div>
                                </div>

                                <div className="client-settings-bank-row-input-group" style={{ flex: 1, minWidth: 0, width: "100%" }}>
                                  <input
                                    type="text"
                                    value={accountName}
                                    onChange={(e) => handleUpdateBankAccountName(idx, e.target.value)}
                                    placeholder="Bank account name"
                                    style={{
                                      width: "100%",
                                      padding: "7px 10px",
                                      borderRadius: "5px",
                                      border: "1px solid #CBD5E1",
                                      fontSize: "13px",
                                      background: "#FFFFFF",
                                      boxSizing: "border-box"
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Manual add input row (if under 10) */}
                      {(settings.accounting?.bankAccounts || []).length < 10 && (
                        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                          <input
                            type="text"
                            value={newManualAccountName}
                            onChange={(e) => setNewManualAccountName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleAddManualBankAccount();
                              }
                            }}
                            placeholder="Enter bank account name to add manually..."
                            style={{
                              flex: "1 1 200px",
                              minWidth: 0,
                              padding: "7px 10px",
                              borderRadius: "6px",
                              border: "1px solid #CBD5E1",
                              fontSize: "12px",
                              boxSizing: "border-box"
                            }}
                          />
                          <button
                            type="button"
                            onClick={handleAddManualBankAccount}
                            disabled={!newManualAccountName.trim()}
                            style={{
                              padding: "7px 12px",
                              borderRadius: "6px",
                              border: "1px solid #CBD5E1",
                              background: newManualAccountName.trim() ? "#F8FAFC" : "#F1F5F9",
                              color: newManualAccountName.trim() ? "#0F172A" : "#94A3B8",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: newManualAccountName.trim() ? "pointer" : "not-allowed",
                              flexShrink: 0
                            }}
                          >
                            + Add cash account
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Divider between Cash and Tax reserve */}
                    <div style={{ borderTop: "1px solid #E2E8F0", margin: "24px 0" }} />

                    {/* ── Sub-section 2: Tax reserve bank accounts ── */}
                    <div data-setting-id="setting-accounting-taxReserveBankAccounts" style={{ marginBottom: "24px", ...settingHighlightStyle("setting-accounting-taxReserveBankAccounts") }}>
                      {(() => {
                        const isTransfersActive = String(settings.customisation?.taxPaymentMethod || "").trim().toLowerCase().startsWith("transfer");
                        const taxReserveList = settings.accounting?.taxReserveBankAccounts || [];
                        const taxReserveDetails = settings.accounting?.taxReserveBankAccountDetails || [];
                        const toolLabel = settings.accounting?.toolInUse && settings.accounting?.toolInUse !== "None"
                          ? settings.accounting?.toolInUse
                          : "accounting tool";
                        return (
                          <>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
                              <div>
                                <h5 style={{ margin: "0 0 4px", fontSize: "14px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                  <span>Tax reserve bank accounts</span>
                                  {renderAdminNote("accounting.taxReserveBankAccounts")}
                                  <span
                                    style={{
                                      fontSize: "11px",
                                      fontWeight: "600",
                                      padding: "2px 8px",
                                      borderRadius: "999px",
                                      background: isTransfersActive ? "#FEF3C7" : "#F1F5F9",
                                      color: isTransfersActive ? "#92400E" : "#475569",
                                      border: isTransfersActive ? "1px solid #FDE68A" : "1px solid #E2E8F0"
                                    }}
                                  >
                                    {isTransfersActive ? "Transfers mode active" : "Used in Transfers mode"}
                                  </span>
                                </h5>
                                <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                                  Dedicated tax savings accounts (e.g. VAT or corporation tax pots). Balances are tracked separately for tax pot cover, excluded from operating bank reconciliation, and excluded from operating cashflow in Transfers mode.
                                </p>
                              </div>

                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                <button
                                  type="button"
                                  onClick={() => handleFetchBankAccounts("tax-reserve")}
                                  disabled={fetchingBankAccounts}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "6px",
                                    padding: "7px 13px",
                                    borderRadius: "6px",
                                    border: "1px solid #D97706",
                                    background: "#FFFBEB",
                                    color: "#B45309",
                                    fontSize: "12px",
                                    fontWeight: "600",
                                    cursor: fetchingBankAccounts ? "not-allowed" : "pointer",
                                    opacity: fetchingBankAccounts ? 0.7 : 1,
                                    transition: "all 0.15s ease"
                                  }}
                                >
                                  {fetchingBankAccounts && bankModalTarget === "tax-reserve" ? (
                                    <>
                                      <span style={{ display: "inline-block", width: "12px", height: "12px", border: "2px solid #B45309", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                                      <span>Fetching accounts...</span>
                                    </>
                                  ) : (
                                    <span>Show accounts in {toolLabel}</span>
                                  )}
                                </button>
                              </div>
                            </div>

                            {/* Active Tax Reserve Accounts List */}
                            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "14px" }}>
                              {taxReserveList.length === 0 ? (
                                <div style={{ padding: "16px", background: "#F8FAFC", borderRadius: "8px", border: "1px dashed #CBD5E1", textAlign: "center", color: "#64748B", fontSize: "12px" }}>
                                  <p style={{ margin: "0 0 4px", fontWeight: "600", color: "#334155" }}>No tax reserve accounts configured</p>
                                  <p style={{ margin: 0 }}>
                                    Click &quot;Show accounts in {toolLabel}&quot; to select dedicated tax savings accounts or type an account name below.
                                  </p>
                                </div>
                              ) : (
                                taxReserveList.map((accountName, idx) => {
                                  const matchDetail = taxReserveDetails.find(d => d.name === accountName);
                                  return (
                                    <div
                                      key={idx}
                                      className="client-settings-bank-row"
                                    >
                                      <div className="client-settings-bank-row-header">
                                        <span style={{ fontSize: "11px", fontWeight: "700", color: "#92400E", fontFamily: "monospace", minWidth: "28px" }}>
                                          #{idx + 1}
                                        </span>

                                        {matchDetail?.id && (
                                          <span
                                            className="client-settings-bank-id-badge"
                                            style={{
                                              fontSize: "10px",
                                              fontFamily: "monospace",
                                              color: "#475569",
                                              background: "#F1F5F9",
                                              border: "1px solid #E2E8F0",
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              whiteSpace: "nowrap"
                                            }}
                                            title={`Accounting tool ID: ${matchDetail.id}`}
                                          >
                                            ID: {matchDetail.id}
                                          </span>
                                        )}

                                        <div className="client-settings-bank-row-actions" style={{ display: "flex", gap: "3px", alignItems: "center" }}>
                                          <button
                                            type="button"
                                            onClick={() => handleMoveTaxReserveBankAccount(idx, idx - 1)}
                                            disabled={idx === 0}
                                            title="Move up"
                                            style={{
                                              padding: "4px 8px",
                                              borderRadius: "4px",
                                              border: "1px solid #CBD5E1",
                                              background: idx === 0 ? "#F1F5F9" : "#FFFFFF",
                                              color: idx === 0 ? "#CBD5E1" : "#475569",
                                              cursor: idx === 0 ? "not-allowed" : "pointer",
                                              fontSize: "11px",
                                              minHeight: "28px"
                                            }}
                                          >
                                            ▲
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => handleMoveTaxReserveBankAccount(idx, idx + 1)}
                                            disabled={idx === taxReserveList.length - 1}
                                            title="Move down"
                                            style={{
                                              padding: "4px 8px",
                                              borderRadius: "4px",
                                              border: "1px solid #CBD5E1",
                                              background: idx === taxReserveList.length - 1 ? "#F1F5F9" : "#FFFFFF",
                                              color: idx === taxReserveList.length - 1 ? "#CBD5E1" : "#475569",
                                              cursor: idx === taxReserveList.length - 1 ? "not-allowed" : "pointer",
                                              fontSize: "11px",
                                              minHeight: "28px"
                                            }}
                                          >
                                            ▼
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => handleRemoveTaxReserveBankAccount(idx)}
                                            title="Remove tax reserve account"
                                            style={{
                                              padding: "4px 8px",
                                              borderRadius: "4px",
                                              border: "1px solid #FCA5A5",
                                              background: "#FEF2F2",
                                              color: "#DC2626",
                                              cursor: "pointer",
                                              fontSize: "12px",
                                              fontWeight: "600",
                                              minHeight: "28px",
                                              marginLeft: "4px"
                                            }}
                                          >
                                            ✕
                                          </button>
                                        </div>
                                      </div>

                                      <div className="client-settings-bank-row-input-group" style={{ flex: 1, minWidth: 0, width: "100%" }}>
                                        <input
                                          type="text"
                                          value={accountName}
                                          onChange={(e) => handleUpdateTaxReserveBankAccountName(idx, e.target.value)}
                                          placeholder="Tax reserve account name"
                                          style={{
                                            width: "100%",
                                            padding: "7px 10px",
                                            borderRadius: "5px",
                                            border: "1px solid #CBD5E1",
                                            fontSize: "13px",
                                            background: "#FFFFFF",
                                            boxSizing: "border-box"
                                          }}
                                        />
                                      </div>
                                    </div>
                                  );
                                })
                              )}
                            </div>

                            {/* Manual add input row (if under 6) */}
                            {taxReserveList.length < 6 && (
                              <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                                <input
                                  type="text"
                                  value={newManualTaxReserveAccountName}
                                  onChange={(e) => setNewManualTaxReserveAccountName(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      handleAddManualTaxReserveBankAccount();
                                    }
                                  }}
                                  placeholder="Enter tax reserve account name to add manually..."
                                  style={{
                                    flex: "1 1 200px",
                                    minWidth: 0,
                                    padding: "7px 10px",
                                    borderRadius: "6px",
                                    border: "1px solid #CBD5E1",
                                    fontSize: "12px",
                                    boxSizing: "border-box"
                                  }}
                                />
                                <button
                                  type="button"
                                  onClick={handleAddManualTaxReserveBankAccount}
                                  disabled={!newManualTaxReserveAccountName.trim()}
                                  style={{
                                    padding: "7px 12px",
                                    borderRadius: "6px",
                                    border: "1px solid #CBD5E1",
                                    background: newManualTaxReserveAccountName.trim() ? "#F8FAFC" : "#F1F5F9",
                                    color: newManualTaxReserveAccountName.trim() ? "#0F172A" : "#94A3B8",
                                    fontSize: "12px",
                                    fontWeight: "600",
                                    cursor: newManualTaxReserveAccountName.trim() ? "pointer" : "not-allowed",
                                    flexShrink: 0
                                  }}
                                >
                                  + Add tax reserve account
                                </button>
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </div>

                    {/* Divider between Tax reserve and Non-Cash */}
                    <div style={{ borderTop: "1px solid #E2E8F0", margin: "24px 0" }} />

                    {/* ── Sub-section 3: Non-cash bank accounts ── */}
                    <div data-setting-id="setting-accounting-nonCashBankAccounts" style={settingHighlightStyle("setting-accounting-nonCashBankAccounts")}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
                        <div>
                          <h5 style={{ margin: "0 0 4px", fontSize: "14px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span>Non-cash bank accounts</span>
                            {renderAdminNote("accounting.nonCashBankAccounts")}
                          </h5>
                          <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                            Accounts (e.g. corporate credit cards, Capital on Tap, or loan cards) tracked strictly for matching and clearing unreconciled P&amp;L additions. Transactions from these accounts are never added to the main cash flow bank reconciliation.{effectiveIsAdmin ? " Names in KeyInfo!H23:H28, Accounting Tool IDs in KeyInfo!I23:I28." : ""}
                          </p>
                          {renderCellRef("KeyInfo!H23:I28")}
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <button
                            type="button"
                            onClick={() => handleFetchBankAccounts("non-cash")}
                            disabled={fetchingBankAccounts}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              padding: "7px 13px",
                              borderRadius: "6px",
                              border: "1px solid #7C3AED",
                              background: "#F5F3FF",
                              color: "#7C3AED",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: fetchingBankAccounts ? "not-allowed" : "pointer",
                              opacity: fetchingBankAccounts ? 0.7 : 1,
                              transition: "all 0.15s ease"
                            }}
                          >
                            {fetchingBankAccounts && bankModalTarget === "non-cash" ? (
                              <>
                                <span style={{ display: "inline-block", width: "12px", height: "12px", border: "2px solid #7C3AED", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                                <span>Fetching accounts...</span>
                              </>
                            ) : (
                              <>
                                <span>💳</span>
                                <span>Show accounts in {settings.accounting?.toolInUse && settings.accounting?.toolInUse !== "None" ? settings.accounting?.toolInUse : "accounting tool"}</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      {/* Active Non-Cash Accounts List */}
                      <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "14px" }}>
                        {(settings.accounting?.nonCashBankAccounts || []).length === 0 ? (
                          <div style={{ padding: "16px", background: "#F8FAFC", borderRadius: "8px", border: "1px dashed #CBD5E1", textAlign: "center", color: "#64748B", fontSize: "12px" }}>
                            <p style={{ margin: "0 0 4px", fontWeight: "600", color: "#334155" }}>No non-cash bank accounts configured</p>
                            <p style={{ margin: 0 }}>
                              Type a credit card or non-cash account name below (e.g. &quot;Capital on Tap - Credit Card&quot;) to enable automated P&L clearing.
                            </p>
                          </div>
                        ) : (
                          (settings.accounting?.nonCashBankAccounts || []).map((accountName, idx) => {
                            const cellRow = 23 + idx;
                            const matchDetail = (settings.accounting?.nonCashBankAccountDetails || []).find(d => d.name === accountName);
                            return (
                              <div
                                key={idx}
                                className="client-settings-bank-row"
                              >
                                <div className="client-settings-bank-row-header">
                                  <span style={{ fontSize: "11px", fontWeight: "700", color: "#6B7280", minWidth: effectiveIsAdmin ? "55px" : "28px" }}>
                                    {effectiveIsAdmin ? `H${cellRow}:` : `#${idx + 1}`}
                                  </span>
                                  <span style={{ fontSize: "14px" }}>💳</span>
                                  {matchDetail?.id && (
                                    <span style={{ fontSize: "10px", color: "#64748B", background: "#E2E8F0", padding: "2px 6px", borderRadius: "4px", maxWidth: "160px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`Tool ID: ${matchDetail.id}`}>
                                      ID: {matchDetail.id}
                                    </span>
                                  )}

                                  <div className="client-settings-bank-row-actions" style={{ display: "flex", gap: "3px", alignItems: "center" }}>
                                    <button
                                      type="button"
                                      onClick={() => handleMoveNonCashBankAccount(idx, idx - 1)}
                                      disabled={idx === 0}
                                      title="Move up"
                                      style={{
                                        padding: "4px 8px",
                                        borderRadius: "4px",
                                        border: "1px solid #CBD5E1",
                                        background: idx === 0 ? "#F1F5F9" : "#FFFFFF",
                                        color: idx === 0 ? "#CBD5E1" : "#475569",
                                        cursor: idx === 0 ? "not-allowed" : "pointer",
                                        fontSize: "11px",
                                        minHeight: "28px"
                                      }}
                                    >
                                      ▲
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleMoveNonCashBankAccount(idx, idx + 1)}
                                      disabled={idx === (settings.accounting?.nonCashBankAccounts || []).length - 1}
                                      title="Move down"
                                      style={{
                                        padding: "4px 8px",
                                        borderRadius: "4px",
                                        border: "1px solid #CBD5E1",
                                        background: idx === (settings.accounting?.nonCashBankAccounts || []).length - 1 ? "#F1F5F9" : "#FFFFFF",
                                        color: idx === (settings.accounting?.nonCashBankAccounts || []).length - 1 ? "#CBD5E1" : "#475569",
                                        cursor: idx === (settings.accounting?.nonCashBankAccounts || []).length - 1 ? "not-allowed" : "pointer",
                                        fontSize: "11px",
                                        minHeight: "28px"
                                      }}
                                    >
                                      ▼
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveNonCashBankAccount(idx)}
                                      title="Remove non-cash account"
                                      style={{
                                        padding: "4px 8px",
                                        borderRadius: "4px",
                                        border: "1px solid #FCA5A5",
                                        background: "#FEF2F2",
                                        color: "#DC2626",
                                        cursor: "pointer",
                                        fontSize: "12px",
                                        fontWeight: "600",
                                        minHeight: "28px",
                                        marginLeft: "4px"
                                      }}
                                    >
                                      ✕
                                    </button>
                                  </div>
                                </div>

                                <div className="client-settings-bank-row-input-group" style={{ flex: 1, minWidth: 0, width: "100%" }}>
                                  <input
                                    type="text"
                                    value={accountName}
                                    onChange={(e) => handleUpdateNonCashBankAccountName(idx, e.target.value)}
                                    placeholder="Enter non-cash account name..."
                                    style={{
                                      width: "100%",
                                      padding: "6px 8px",
                                      borderRadius: "4px",
                                      border: "1px solid #CBD5E1",
                                      fontSize: "12px",
                                      fontWeight: "600",
                                      color: "#0F172A",
                                      background: "#FFFFFF",
                                      boxSizing: "border-box"
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Manual add input row (if under 6) */}
                      {(settings.accounting?.nonCashBankAccounts || []).length < 6 && (
                        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                          <input
                            type="text"
                            value={newManualNonCashAccountName}
                            onChange={(e) => setNewManualNonCashAccountName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleAddManualNonCashBankAccount();
                              }
                            }}
                            placeholder="Enter non-cash bank account name to add (e.g. Capital on Tap)..."
                            style={{
                              flex: "1 1 200px",
                              minWidth: 0,
                              padding: "7px 10px",
                              borderRadius: "6px",
                              border: "1px solid #CBD5E1",
                              fontSize: "12px",
                              boxSizing: "border-box"
                            }}
                          />
                          <button
                            type="button"
                            onClick={handleAddManualNonCashBankAccount}
                            disabled={!newManualNonCashAccountName.trim()}
                            style={{
                              padding: "7px 12px",
                              borderRadius: "6px",
                              border: "1px solid #CBD5E1",
                              background: newManualNonCashAccountName.trim() ? "#F8FAFC" : "#F1F5F9",
                              color: newManualNonCashAccountName.trim() ? "#0F172A" : "#94A3B8",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: newManualNonCashAccountName.trim() ? "pointer" : "not-allowed",
                              flexShrink: 0
                            }}
                          >
                            + Add non-cash account
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Recharged expenses treatment (KeyInfo!C21:D21) */}
                  <div data-setting-id="setting-accounting-rechargedExpenses" style={{ marginBottom: "28px", background: "#FFFFFF", borderRadius: "10px", padding: "20px", border: "1px solid #E2E8F0", boxShadow: "0 1px 3px rgba(0,0,0,0.02)", ...settingHighlightStyle("setting-accounting-rechargedExpenses") }}>
                    <div style={{ marginBottom: "16px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                      <h4 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>Recharged expenses treatment</span>
                        {renderAdminNote("accounting.rechargedExpenses", "KeyInfo!D21")}
                      </h4>
                      <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                        Choose where pass-through client expense costs sit in your accounts so profit and expense recovery align automatically.
                      </p>
                      {renderCellRef("KeyInfo!D21")}
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", gap: "12px" }}>
                      {[
                        {
                          value: "100%",
                          title: "100% — Cost of sales (default)",
                          desc: "Pass-through client expenses are coded to cost of sales in your accounting software, so recovery reduces cost of sales.",
                        },
                        {
                          value: "0%",
                          title: "0% — Overhead categories",
                          desc: "Pass-through client expenses sit within overhead expense categories, so recovery reduces overheads.",
                        },
                      ].map((opt) => {
                        const currentVal = (settings.accounting?.rechargedExpensesDeliveryPct || "100%") === "0%" ? "0%" : "100%";
                        const isSelected = currentVal === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => {
                              updateSettingsField((prev) => ({
                                ...prev,
                                accounting: {
                                  ...prev.accounting,
                                  rechargedExpensesDeliveryPct: opt.value,
                                },
                              }));
                            }}
                            style={{
                              textAlign: "left",
                              padding: "14px 16px",
                              borderRadius: "8px",
                              border: `1.5px solid ${isSelected ? "#0066CC" : "#E2E8F0"}`,
                              background: isSelected ? "#EFF6FF" : "#F8FAFC",
                              cursor: "pointer",
                              display: "flex",
                              alignItems: "flex-start",
                              gap: "10px",
                              transition: "all 0.12s",
                            }}
                          >
                            <span
                              style={{
                                width: "16px",
                                height: "16px",
                                borderRadius: "50%",
                                marginTop: "2px",
                                flexShrink: 0,
                                border: `2px solid ${isSelected ? "#0066CC" : "#94A3B8"}`,
                                background: isSelected ? "#0066CC" : "#FFFFFF",
                                boxShadow: isSelected ? "inset 0 0 0 3px #FFFFFF" : "none",
                              }}
                            />
                            <div>
                              <div style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A", marginBottom: "4px" }}>
                                {opt.title}
                              </div>
                              <div style={{ fontSize: "12px", color: "#475569", lineHeight: 1.45 }}>
                                {opt.desc}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Invoice number formatting (InvAppList!F1) */}
                  <div data-setting-id="setting-accounting-invoiceNumberFormatting" style={{ marginBottom: "28px", background: "#FFFFFF", borderRadius: "10px", padding: "20px", border: "1px solid #E2E8F0", boxShadow: "0 1px 3px rgba(0,0,0,0.02)", ...settingHighlightStyle("setting-accounting-invoiceNumberFormatting") }}>
                    <div style={{ marginBottom: "16px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                      <h4 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>Invoice number formatting</span>
                        {renderAdminNote("accounting.invoiceNumberFormatting")}
                      </h4>
                      <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                        Configure how invoice reference numbers are formatted for comparison and display in Pulse.
                      </p>
                      {renderCellRef("InvAppList!F1")}
                    </div>

                    <InvoiceNumberFormattingControl
                      value={settings.accounting?.invoiceNumberFormatting || "StripPre"}
                      onChange={(nextVal) => {
                        updateSettingsField(prev => ({
                          ...prev,
                          accounting: {
                            ...prev.accounting,
                            invoiceNumberFormatting: nextVal
                          }
                        }));
                      }}
                      sampleInvoiceNumbers={settings.accounting?.sampleInvoiceNumbers || []}
                      isAdmin={effectiveIsAdmin}
                      showCellRef={effectiveIsAdmin}
                    />
                  </div>

                  {/* Expense status mapping (JnlAppList!F2) - Admin only */}
                  {effectiveIsAdmin && (
                    <div data-setting-id="setting-accounting-expenseStatusMapping" style={{ marginBottom: "28px", background: "#FFFFFF", borderRadius: "10px", padding: "20px", border: "1px solid #E2E8F0", boxShadow: "0 1px 3px rgba(0,0,0,0.02)", ...settingHighlightStyle("setting-accounting-expenseStatusMapping") }}>
                      <div style={{ marginBottom: "16px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <h4 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span>Expense status mapping</span>
                            {renderAdminNote("accounting.expenseStatusMapping")}
                          </h4>
                          <span style={{ fontSize: "10px", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.05em", color: "#7C3AED", background: "#F5F3FF", border: "1px solid #DDD6FE", padding: "2px 6px", borderRadius: "4px" }}>
                            Admin only
                          </span>
                        </div>
                        <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                          Configure how journal and expense statuses are mapped from your accounting tool.
                        </p>
                        {renderCellRef("JnlAppList!F2")}
                      </div>

                      <div style={{ maxWidth: "340px" }}>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "6px" }}>
                          Mapping rule
                        </label>
                        <select
                          value={settings.accounting?.expenseStatusMapping || "Actual"}
                          disabled={!effectiveIsAdmin}
                          onChange={(e) => {
                            if (!effectiveIsAdmin) return;
                            updateSettingsField(prev => ({
                              ...prev,
                              accounting: {
                                ...prev.accounting,
                                expenseStatusMapping: e.target.value
                              }
                            }));
                          }}
                          style={{
                            width: "100%",
                            padding: "9px 12px",
                            borderRadius: "6px",
                            border: "1px solid #CBD5E1",
                            fontSize: "13px",
                            color: "#0F172A",
                            background: "#FFFFFF",
                            boxSizing: "border-box"
                          }}
                        >
                          {EXPENSE_STATUS_MAPPING_OPTIONS.map(opt => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        {effectiveIsAdmin && showCellRefs && (
                          <div style={{ fontSize: "11px", color: "#64748B", marginTop: "6px" }}>
                            Stored in Master Sheet cell <code style={{ background: "#F1F5F9", padding: "1px 4px", borderRadius: "4px" }}>JnlAppList!F2</code>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Manual Tracking Categories (KeyInfo!AT4:AT40) */}
                  <div data-setting-id="setting-accounting-manualCategories" style={{ marginBottom: "28px", background: "#F8FAFC", borderRadius: "10px", padding: "16px", border: "1px solid #E2E8F0", ...settingHighlightStyle("setting-accounting-manualCategories") }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
                      <div>
                        <h4 style={{ margin: "0 0 4px", fontSize: "14px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                          <span>Manual category tracking</span>
                          {renderAdminNote("accounting.manualCategoryTracking")}
                        </h4>
                        <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                          {((settings.customisation?.revenueFocus || "Revenue") === "Income" || settings.customisation?.directCostsMode === "Pass-through")
                            ? "Select categories from your Chart of Accounts to track contractors and other pass-through outgoings."
                            : "Select categories from your Chart of Accounts to track contractor outgoings."}
                        </p>
                      </div>

                      <button
                        type="button"
                        onClick={handleFetchChartOfAccounts}
                        disabled={fetchingCoa}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "6px 12px",
                          background: "#EFF6FF",
                          color: "#0066CC",
                          border: "1px solid #0066CC",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: fetchingCoa ? "not-allowed" : "pointer",
                          opacity: fetchingCoa ? 0.7 : 1,
                          transition: "all 0.15s ease"
                        }}
                      >
                        {fetchingCoa ? (
                          <>
                            <span style={{ display: "inline-block", width: "11px", height: "11px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                            <span>Fetching Chart of Accounts...</span>
                          </>
                        ) : (
                          <>
                            <span>🔄</span>
                            <span>Fetch updated chart of accounts</span>
                          </>
                        )}
                      </button>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: "20px", width: "100%", minWidth: 0, boxSizing: "border-box" }}>
                      <div style={{ background: "#FFFFFF", padding: "14px", borderRadius: "8px", border: "1px solid #E2E8F0", minWidth: 0, width: "100%", boxSizing: "border-box" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", minWidth: 0, gap: "6px" }}>
                          <label style={{ fontSize: "12px", fontWeight: "700", color: "#1E293B", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            Contractors
                          </label>
                          {renderCellRef("KeyInfo!AT4:AT22")}
                        </div>
                        {renderProgressiveDropdowns({
                          items: settings.accounting?.contractorsManual,
                          max: 500,
                          options: settings.accounting?.chartOfAccounts || [],
                          emptyOptionText: "-- Select contractor account --",
                          onChange: (next) => updateSettingsField(prev => ({ ...prev, accounting: { ...prev.accounting, contractorsManual: next } }))
                        })}
                      </div>

                      {((settings.customisation?.revenueFocus || "Revenue") === "Income" || settings.customisation?.directCostsMode === "Pass-through") && (
                        <div style={{ background: "#FFFFFF", padding: "14px", borderRadius: "8px", border: "1px solid #E2E8F0", minWidth: 0, width: "100%", boxSizing: "border-box" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", minWidth: 0, gap: "6px" }}>
                            <label style={{ fontSize: "12px", fontWeight: "700", color: "#1E293B", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              Other pass-through
                            </label>
                            {renderCellRef("KeyInfo!AT24:AT40")}
                          </div>
                          {renderProgressiveDropdowns({
                            items: settings.accounting?.passThroughManual,
                            max: 500,
                            options: settings.accounting?.chartOfAccounts || [],
                            emptyOptionText: "-- Select pass-through account --",
                            onChange: (next) => updateSettingsField(prev => ({ ...prev, accounting: { ...prev.accounting, passThroughManual: next } }))
                          })}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Accounting Categories Mapping (KeyInfo!BA2:BA180) */}
                  <div data-setting-id="setting-accounting-plCategoryMapping" style={{ background: "#FFFFFF", borderRadius: "10px", border: "1px solid #E2E8F0", padding: "16px", boxSizing: "border-box", width: "100%", minWidth: 0, overflow: "hidden", ...settingHighlightStyle("setting-accounting-plCategoryMapping") }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "16px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                      <div>
                        <h4 style={{ margin: "0 0 4px", fontSize: "14px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                          <span>Category mapping rules</span>
                          {renderAdminNote("accounting.categoryMappingRules")}
                        </h4>
                        <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                          Assign categories from your P&amp;L into Pulse financial categories. Each P&amp;L category can only be selected once.
                        </p>
                      </div>

                      <button
                        type="button"
                        onClick={handlePullFreshPL}
                        disabled={pullingPl}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "6px 12px",
                          background: "#EFF6FF",
                          color: "#0066CC",
                          border: "1px solid #0066CC",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: pullingPl ? "not-allowed" : "pointer",
                          opacity: pullingPl ? 0.7 : 1,
                          transition: "all 0.15s ease"
                        }}
                      >
                        {pullingPl ? (
                          <>
                            <span style={{ display: "inline-block", width: "11px", height: "11px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                            <span>Pulling updated P&amp;L...</span>
                          </>
                        ) : (
                          <>
                            <span>📥</span>
                            <span>Pull updated P&amp;L</span>
                          </>
                        )}
                      </button>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: "14px", width: "100%", minWidth: 0, boxSizing: "border-box" }}>
                      {[
                        { key: "revenue", label: "Revenue", max: 500, cell: "KeyInfo!BA2:BA17" },
                        { key: "cosStaffCosts", label: "CoS staff costs", max: 500, cell: "KeyInfo!BA19:BA28", noteKey: "accounting.cosStaffCosts" },
                        { key: "nonCosStaffCosts", label: "Non-CoS staff costs", max: 500, cell: "KeyInfo!BA35:BA43" },
                        { key: "corporationTax", label: "Corporation tax", max: 500, cell: "KeyInfo!BA50:BA52" },
                        { key: "depreciation", label: "Depreciation", max: 500, cell: "KeyInfo!BA54:BA56", noteKey: "accounting.depreciation" },
                        { key: "otherCostOfSale", label: "Other costs of sale", max: 500, cell: "KeyInfo!BA59:BA78" },
                        { key: "nonOperatingIncome", label: "Non-operating income", max: 500, cell: "KeyInfo!BA81:BA93" },
                        { key: "nonOperatingExpenses", label: "Non-operating expenses", max: 500, cell: "KeyInfo!BA101:BA110" },
                        { key: "ignore", label: "Ignore / exclude", max: 500, cell: "KeyInfo!BA128:BA180" }
                      ].map(group => {
                        return (
                          <div key={group.key} style={{ background: "#F8FAFC", padding: "12px 14px", borderRadius: "8px", border: "1px solid #E2E8F0", minWidth: 0, width: "100%", boxSizing: "border-box" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px", minWidth: 0, gap: "6px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "5px", minWidth: 0 }}>
                                <label style={{ fontSize: "12px", fontWeight: "700", color: "#1E293B", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{group.label}</label>
                                {group.noteKey && renderAdminNote(group.noteKey)}
                              </div>
                              {renderCellRef(group.cell)}
                            </div>
                            {renderProgressiveDropdowns({
                              items: settings.accounting?.mappings?.[group.key],
                              max: group.max,
                              options: settings.accounting?.plCategories || [],
                              emptyOptionText: "-- Select category --",
                              usedSet: usedPlCategoriesSet,
                              onChange: (next) => updateSettingsField(prev => ({
                                ...prev,
                                accounting: {
                                  ...prev.accounting,
                                  mappings: { ...prev.accounting.mappings, [group.key]: next }
                                }
                              }))
                            })}
                          </div>
                        );
                      })}
                    </div>

                    {/* Depreciation treatment (As-is vs Fixed per month, per FY) */}
                    <div style={{ marginTop: "18px" }}>
                      <DepreciationTreatmentPanel
                        compact
                        value={settings.accounting?.depreciationTreatment}
                        fyList={settings.accounting?.fyList || []}
                        currencySymbol={settings.main?.currencySymbol || settings.customisation?.currencySymbol || "£"}
                        onChange={(nextDepCfg) =>
                          updateSettingsField((prev) => ({
                            ...prev,
                            accounting: {
                              ...prev.accounting,
                              depreciationTreatment: nextDepCfg,
                            },
                          }))
                        }
                      />
                    </div>

                    {/* Remaining Categories Box */}
                    <div style={{ marginTop: "24px", background: "#F8FAFC", borderRadius: "10px", padding: "16px", border: "1px solid #E2E8F0", boxSizing: "border-box", width: "100%", minWidth: 0 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                        <div>
                          <div style={{ fontSize: "14px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "8px" }}>
                            <span>Categories remaining</span>
                            <span style={{ fontSize: "11px", fontWeight: "700", padding: "2px 8px", background: remainingPlCategories.length > 0 ? "#FEF3C7" : "#DCFCE7", color: remainingPlCategories.length > 0 ? "#92400E" : "#166534", borderRadius: "12px", border: remainingPlCategories.length > 0 ? "1px solid #FCD34D" : "1px solid #86EFAC" }}>
                              {remainingPlCategories.length} remaining
                            </span>
                          </div>
                          <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#64748B" }}>
                            Categories remaining. Note: These categories will be classed as non-delivery expenses
                          </p>
                        </div>
                        {renderCellRef("KeyInfo!BG2:BG")}
                      </div>

                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", maxHeight: "160px", overflowY: "auto", padding: "6px 0" }}>
                        {remainingPlCategories.length === 0 ? (
                          <div style={{ fontSize: "12px", color: "#166534", fontStyle: "italic", padding: "6px 0" }}>
                            ✓ All categories from P&amp;L have been mapped.
                          </div>
                        ) : (
                          remainingPlCategories.map(cat => (
                            <span
                              key={cat}
                              style={{
                                fontSize: "11px",
                                padding: "4px 10px",
                                borderRadius: "16px",
                                background: "#FFFFFF",
                                border: "1px solid #CBD5E1",
                                color: "#334155",
                                display: "inline-block"
                              }}
                            >
                              {cat}
                            </span>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* ── 4. CRM (MERGED) ─────────────────────────────────────────── */}
              {activeSection === "crm" && (
                <div>
                  {crmPreviewError && (
                    <div style={{ background: "#FEF2F2", border: "1px solid #FCA5A5", borderRadius: "6px", padding: "10px 14px", fontSize: "13px", color: "#B91C1C", marginBottom: "18px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span>{crmPreviewError}</span>
                      <button type="button" onClick={() => setCrmPreviewError("")} style={{ background: "none", border: "none", color: "#B91C1C", cursor: "pointer", fontWeight: "bold" }}>✕</button>
                    </div>
                  )}

                  {/* ── Top action bar: Pull CRM data ── */}
                  {(() => {
                    const crmTool = String(settings.crm?.toolInUse || "None").trim();
                    const hasCrmTool = Boolean(crmTool && crmTool.toLowerCase() !== "none");
                    const loadedRowCount = (settings.crm?.rawCrmRows || []).filter(r => r && r.some(cell => String(cell).trim() !== "")).length;
                    const headerCount = (settings.crm?.availableCrmHeaders || []).length;
                    return (
                      <div style={{ marginBottom: "20px", background: "#F8FAFC", borderRadius: "10px", padding: "16px 20px", border: "1px solid #E2E8F0", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
                        <div>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            <h4 style={{ margin: 0, fontSize: "15px", fontWeight: "700", color: "#0F172A" }}>
                              Pull CRM data
                            </h4>
                            {hasCrmTool ? (
                              <span style={{ fontSize: "11px", fontWeight: "700", color: "#0369A1", background: "#E0F2FE", border: "1px solid #BAE6FD", padding: "2px 8px", borderRadius: "12px" }}>
                                {crmTool}
                              </span>
                            ) : (
                              <span style={{ fontSize: "11px", fontWeight: "600", color: "#B45309", background: "#FEF3C7", border: "1px solid #FDE68A", padding: "2px 8px", borderRadius: "12px" }}>
                                No CRM connected
                              </span>
                            )}
                            {crmPreviewLoading ? (
                              <span style={{ fontSize: "11px", fontWeight: "600", color: "#0066CC", background: "#EFF6FF", border: "1px solid #BFDBFE", padding: "2px 8px", borderRadius: "12px", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                <Spinner size={10} color="#0066CC" /> Loading CRM preview data...
                              </span>
                            ) : loadedRowCount > 0 && (
                              <span style={{ fontSize: "11px", fontWeight: "600", color: "#475569", background: "#FFFFFF", border: "1px solid #CBD5E1", padding: "2px 8px", borderRadius: "12px" }}>
                                {loadedRowCount} {loadedRowCount === 1 ? "row" : "rows"} · {headerCount} {headerCount === 1 ? "field" : "fields"} loaded
                              </span>
                            )}
                          </div>
                          <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#64748B" }}>
                            {hasCrmTool
                              ? `Fetch the latest deals and field headers from ${crmTool} so the mapping, job definition, and status options below can be configured.`
                              : "Connect a CRM tool in Integrations before pulling CRM data."}
                          </p>
                          {renderCellRef("DataFromCRM!A1:ZZ")}
                        </div>

                        <button
                          type="button"
                          onClick={handlePullCrmData}
                          disabled={pullingCrm || !hasCrmTool}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            padding: "8px 16px",
                            borderRadius: "6px",
                            border: "none",
                            background: (!hasCrmTool || pullingCrm) ? "#94A3B8" : "#0066CC",
                            color: "#FFFFFF",
                            fontSize: "13px",
                            fontWeight: "600",
                            cursor: !hasCrmTool ? "not-allowed" : (pullingCrm ? "wait" : "pointer"),
                            opacity: !hasCrmTool ? 0.65 : 1,
                            boxShadow: "0 1px 2px rgba(0,0,0,0.08)",
                            transition: "all 0.15s ease"
                          }}
                        >
                          {pullingCrm ? (
                            <>
                              <Spinner size={12} color="#FFFFFF" />
                              <span>Pulling CRM data...</span>
                            </>
                          ) : (
                            <span>Pull CRM data</span>
                          )}
                        </button>
                      </div>
                    );
                  })()}

                  {/* ── Subsection 1: CRM field mapping & live preview ── */}
                  <div data-setting-id="setting-crm-fieldMappings" style={{ marginBottom: "32px", background: "#FFFFFF", borderRadius: "10px", padding: "20px", border: "1px solid #E2E8F0", boxShadow: "0 1px 3px rgba(0,0,0,0.02)", boxSizing: "border-box", maxWidth: "100%", minWidth: 0, ...settingHighlightStyle("setting-crm-fieldMappings") }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "16px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <h4 style={{ margin: "0", fontSize: "16px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span>CRM field mapping &amp; live preview</span>
                            {renderAdminNote("crm.fieldMappings")}
                          </h4>
                          <span style={{ fontSize: "11px", fontWeight: "700", color: "#0066CC", background: "#EFF6FF", border: "1px solid #BFDBFE", padding: "2px 8px", borderRadius: "12px", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                            {crmPreviewLoading && displayedMappedJobs.length === 0 ? (
                              <>
                                <Spinner size={10} color="#0066CC" />
                                <span>Loading deals...</span>
                              </>
                            ) : (
                              `${displayedMappedJobs.length} deals mapped`
                            )}
                          </span>
                        </div>
                        <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#64748B" }}>
                          Map fields pulled from your CRM tool to the 13 core Pulse fields and 3 optional commission fields. Dropdown changes horizontally align with each column and update the preview instantly.
                        </p>
                        <div style={{ display: "flex", gap: "10px", marginTop: "4px" }}>
                          {renderCellRef("CRMList!AB2:AN3")}
                          {renderCellRef("CRMList!A2:M3")}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={handleTestCrmMappings}
                        disabled={testingCrm}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "8px 14px",
                          borderRadius: "6px",
                          border: "1px solid #0066CC",
                          background: "#EFF6FF",
                          color: "#0066CC",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: testingCrm ? "not-allowed" : "pointer",
                          opacity: testingCrm ? 0.7 : 1,
                          transition: "all 0.15s ease"
                        }}
                      >
                        {testingCrm ? (
                          <>
                            <span style={{ display: "inline-block", width: "12px", height: "12px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                            <span>{effectiveIsAdmin ? "Recalculating sheet..." : "Updating preview..."}</span>
                          </>
                        ) : (
                          <>
                            <span>⚡</span>
                            <span>Apply &amp; test mappings</span>
                          </>
                        )}
                      </button>
                    </div>

                    {/* Unified Horizontal Mapping Header + Live Data Table */}
                    <div className="mobile-table-scroll-hint">
                      <span>⇄</span>
                      <span>Swipe horizontally to view and configure all 16 fields</span>
                    </div>
                    <div style={{
                      border: "1px solid #CBD5E1",
                      borderRadius: "8px",
                      overflow: "auto",
                      maxHeight: "580px",
                      background: "#FFFFFF",
                      position: "relative"
                    }}>
                      <table style={{ width: "100%", minWidth: "3560px", borderCollapse: "collapse", fontSize: "12px", textAlign: "left" }}>
                        <thead style={{ position: "sticky", top: 0, zIndex: 5, background: "#F8FAFC", boxShadow: "0 2px 4px rgba(0,0,0,0.06)" }}>
                          <tr>
                            {CRM_PULSE_FIELDS.map((f, idx) => {
                              const isJobCostingMode = settings?.jobs?.jobCostingStyle === "JobCosting";
                              const displayFieldLabel = isJobCostingMode && f.key === "directCosts" ? "External costs" : f.label;
                              const mapping = (settings.crm?.fieldMappings || []).find(m => m.key === f.key) || {
                                key: f.key,
                                label: displayFieldLabel,
                                crmField: "",
                                formatRule: f.defaultFormat
                              };

                              const availableHeaders = settings.crm?.availableCrmHeaders || [];
                              const optionsList = Array.from(new Set(
                                [...availableHeaders, mapping.crmField].filter(Boolean)
                              ));

                              const fieldNoteKey = {
                                startDate: "crm.field.startDate",
                                endDate: "crm.field.endDate",
                                likelihood: "crm.field.likelihood",
                                projectRetainer: "crm.field.projectRetainer"
                              }[f.key];

                              return (
                                <th
                                  key={f.key}
                                  style={{
                                    padding: "10px 12px",
                                    borderRight: "1px solid #E2E8F0",
                                    borderBottom: "2px solid #CBD5E1",
                                    width: "220px",
                                    minWidth: "220px",
                                    verticalAlign: "top",
                                    background: "#F8FAFC"
                                  }}
                                >
                                  {/* Field Title & Ref */}
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                                    <span style={{ fontWeight: "700", color: "#0F172A", fontSize: "12.5px" }}>
                                      {displayFieldLabel}
                                    </span>
                                    {effectiveIsAdmin && showCellRefs && (
                                      <span style={{ fontSize: "10px", color: "#94A3B8", fontFamily: "monospace" }}>
                                        {f.colLetter} / {f.crmColLetter}
                                      </span>
                                    )}
                                  </div>

                                  {/* CRM Data Field Dropdown */}
                                  <div style={{ marginBottom: f.formatOptions.length > 0 ? "6px" : "0px" }}>
                                    <label style={{ display: "block", fontSize: "10px", fontWeight: "600", color: "#64748B", textTransform: "uppercase", letterSpacing: "0.4px", marginBottom: "2px" }}>
                                      CRM DATA FIELD:
                                    </label>
                                    <select
                                      value={mapping.crmField || ""}
                                      onChange={(e) => {
                                        const nextField = e.target.value;
                                        updateSettingsField(prev => {
                                          const jcMode = prev.jobs?.jobCostingStyle === "JobCosting";
                                          const currentMappings = prev.crm?.fieldMappings || CRM_PULSE_FIELDS.map(item => ({
                                            key: item.key,
                                            label: jcMode && item.key === "directCosts" ? "External costs" : item.label,
                                            crmField: "",
                                            formatRule: item.defaultFormat
                                          }));
                                          const updated = currentMappings.map(item => item.key === f.key ? { ...item, crmField: nextField } : item);
                                          return { ...prev, crm: { ...prev.crm, fieldMappings: updated } };
                                        });
                                      }}
                                      style={{
                                        width: "100%",
                                        padding: "5px 8px",
                                        borderRadius: "5px",
                                        border: "1px solid #CBD5E1",
                                        fontSize: "11.5px",
                                        color: mapping.crmField ? "#0F172A" : "#94A3B8",
                                        background: "#FFFFFF",
                                        fontWeight: mapping.crmField ? "600" : "normal"
                                      }}
                                    >
                                      <option value="">-- Not mapped --</option>
                                      {optionsList.map(h => (
                                        <option key={h} value={h}>{h}</option>
                                      ))}
                                    </select>
                                  </div>

                                  {/* Transformation Rule Dropdown (only rendered if field has transformation options) */}
                                  {f.formatOptions.length > 0 && (
                                    <div>
                                      <label style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "10px", fontWeight: "600", color: "#64748B", textTransform: "uppercase", letterSpacing: "0.4px", marginBottom: "2px" }}>
                                        <span>TRANSFORMATION RULE:</span>
                                        {fieldNoteKey && renderAdminNote(fieldNoteKey)}
                                      </label>
                                      <select
                                        value={mapping.formatRule !== undefined ? mapping.formatRule : f.defaultFormat}
                                        onChange={(e) => {
                                          const nextRule = e.target.value;
                                          updateSettingsField(prev => {
                                            const jcMode = prev.jobs?.jobCostingStyle === "JobCosting";
                                            const currentMappings = prev.crm?.fieldMappings || CRM_PULSE_FIELDS.map(item => ({
                                              key: item.key,
                                              label: jcMode && item.key === "directCosts" ? "External costs" : item.label,
                                              crmField: "",
                                              formatRule: item.defaultFormat
                                            }));
                                            const updated = currentMappings.map(item => item.key === f.key ? { ...item, formatRule: nextRule } : item);
                                            return { ...prev, crm: { ...prev.crm, fieldMappings: updated } };
                                          });
                                        }}
                                        style={{
                                          width: "100%",
                                          padding: "5px 8px",
                                          borderRadius: "5px",
                                          border: "1px solid #CBD5E1",
                                          fontSize: "11.5px",
                                          color: "#0F172A",
                                          background: "#FFFFFF"
                                        }}
                                      >
                                        {f.formatOptions.map(opt => (
                                          <option key={opt} value={opt}>
                                            {opt || "(Raw)"}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                  )}
                                </th>
                              );
                            })}
                            {CRM_COMMISSION_FIELDS.map((cf, cfIdx) => {
                              const currentVal = settings.crm?.commissionFieldMappings?.[cf.key] || "";
                              const availableHeaders = settings.crm?.availableCrmHeaders || [];
                              const optionsList = Array.from(new Set(
                                [...availableHeaders, currentVal].filter(Boolean)
                              ));
                              const isTermsCol = cf.key === "commissionTerms";
                              const colWidth = isTermsCol ? "260px" : "220px";
                              const commDefs = settings.crm?.commissionDefaults || {};
                              const defTrigger = commDefs.defaultPaymentTrigger || "on_client_payment";
                              const defSpreadMonths = commDefs.defaultSpreadMonths ?? 3;
                              const defSpreadAnchor = commDefs.defaultSpreadAnchor || "confirmation";
                              const defRetMode = commDefs.defaultRetainerDurationMode || "ongoing";
                              const defRetMonths = commDefs.defaultRetainerDurationMonths ?? 12;
                              const updateCommDef = (patch) => {
                                updateSettingsField((prev) => ({
                                  ...prev,
                                  crm: {
                                    ...prev.crm,
                                    commissionDefaults: {
                                      defaultPaymentTrigger: "on_client_payment",
                                      defaultSpreadMonths: 3,
                                      defaultSpreadAnchor: "confirmation",
                                      defaultRetainerDurationMode: "ongoing",
                                      defaultRetainerDurationMonths: 12,
                                      ...(prev.crm?.commissionDefaults || {}),
                                      ...patch,
                                    },
                                  },
                                }));
                              };

                              return (
                                <th
                                  key={cf.key}
                                  style={{
                                    padding: "10px 12px",
                                    borderRight: cfIdx < CRM_COMMISSION_FIELDS.length - 1 ? "1px solid #E2E8F0" : "none",
                                    borderBottom: "2px solid #CBD5E1",
                                    width: colWidth,
                                    minWidth: colWidth,
                                    verticalAlign: "top",
                                    background: "#F8FAFC"
                                  }}
                                >
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", marginBottom: "6px" }}>
                                    <span style={{ fontWeight: "700", color: "#0F172A", fontSize: "12.5px" }}>
                                      {cf.label}
                                    </span>
                                    <span style={{ fontSize: "10px", fontWeight: "600", color: "#64748B", background: "#E2E8F0", padding: "1px 6px", borderRadius: "999px", whiteSpace: "nowrap" }}>
                                      Optional
                                    </span>
                                  </div>
                                  <div style={{ marginBottom: isTermsCol ? "6px" : "0px" }}>
                                    <label style={{ display: "block", fontSize: "10px", fontWeight: "600", color: "#64748B", textTransform: "uppercase", letterSpacing: "0.4px", marginBottom: "2px" }}>
                                      CRM DATA FIELD:
                                    </label>
                                    <select
                                      value={currentVal}
                                      onChange={(e) => {
                                        const nextVal = e.target.value;
                                        updateSettingsField((prev) => ({
                                          ...prev,
                                          crm: {
                                            ...prev.crm,
                                            commissionFieldMappings: {
                                              ...(prev.crm?.commissionFieldMappings || {
                                                commissionPayee: "",
                                                commissionRateOrAmount: "",
                                                commissionTerms: ""
                                              }),
                                              [cf.key]: nextVal
                                            }
                                          }
                                        }));
                                      }}
                                      style={{
                                        width: "100%",
                                        padding: "5px 8px",
                                        borderRadius: "5px",
                                        border: "1px solid #CBD5E1",
                                        fontSize: "11.5px",
                                        color: currentVal ? "#0F172A" : "#94A3B8",
                                        background: "#FFFFFF",
                                        fontWeight: currentVal ? "600" : "normal"
                                      }}
                                    >
                                      <option value="">-- Not mapped --</option>
                                      {optionsList.map((h) => (
                                        <option key={h} value={h}>{h}</option>
                                      ))}
                                    </select>
                                  </div>
                                  {isTermsCol && (
                                    <>
                                      <div style={{ marginBottom: "6px" }}>
                                        <label style={{ display: "block", fontSize: "10px", fontWeight: "600", color: "#64748B", textTransform: "uppercase", letterSpacing: "0.4px", marginBottom: "2px" }}>
                                          DEFAULT TERMS (IF UNMAPPED / BLANK):
                                        </label>
                                        <select
                                          value={defTrigger}
                                          onChange={(e) => updateCommDef({ defaultPaymentTrigger: e.target.value })}
                                          style={{
                                            width: "100%",
                                            padding: "5px 8px",
                                            borderRadius: "5px",
                                            border: "1px solid #CBD5E1",
                                            fontSize: "11.5px",
                                            color: "#0F172A",
                                            background: "#FFFFFF"
                                          }}
                                        >
                                          <option value="on_client_payment">When client pays invoice</option>
                                          <option value="on_client_invoice">When invoice is sent</option>
                                          <option value="on_confirmation">100% on confirmation</option>
                                          <option value="monthly_spread">Spread evenly over months</option>
                                        </select>
                                        {defTrigger === "monthly_spread" && (
                                          <div style={{ display: "flex", alignItems: "center", gap: "6px", marginTop: "5px" }}>
                                            <input
                                              type="number"
                                              inputMode="numeric"
                                              min={1}
                                              max={120}
                                              value={defSpreadMonths}
                                              onChange={(e) => updateCommDef({ defaultSpreadMonths: Math.max(1, Math.min(120, parseInt(e.target.value, 10) || 1)) })}
                                              title="Default spread months"
                                              style={{
                                                width: "68px",
                                                padding: "4px 6px",
                                                borderRadius: "5px",
                                                border: "1px solid #CBD5E1",
                                                fontSize: "11.5px",
                                                color: "#0F172A",
                                                background: "#FFFFFF"
                                              }}
                                            />
                                            <select
                                              value={defSpreadAnchor}
                                              onChange={(e) => updateCommDef({ defaultSpreadAnchor: e.target.value })}
                                              style={{
                                                flex: 1,
                                                minWidth: 0,
                                                padding: "4px 6px",
                                                borderRadius: "5px",
                                                border: "1px solid #CBD5E1",
                                                fontSize: "11.5px",
                                                color: "#0F172A",
                                                background: "#FFFFFF"
                                              }}
                                            >
                                              <option value="confirmation">From confirmation</option>
                                              <option value="job_start">From job start</option>
                                              <option value="first_invoice">From first invoice</option>
                                            </select>
                                          </div>
                                        )}
                                      </div>
                                      <div>
                                        <label style={{ display: "block", fontSize: "10px", fontWeight: "600", color: "#64748B", textTransform: "uppercase", letterSpacing: "0.4px", marginBottom: "2px" }}>
                                          RETAINER DEFAULT:
                                        </label>
                                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                          <select
                                            value={defRetMode}
                                            onChange={(e) => updateCommDef({ defaultRetainerDurationMode: e.target.value })}
                                            style={{
                                              flex: 1,
                                              minWidth: 0,
                                              padding: "5px 8px",
                                              borderRadius: "5px",
                                              border: "1px solid #CBD5E1",
                                              fontSize: "11.5px",
                                              color: "#0F172A",
                                              background: "#FFFFFF"
                                            }}
                                          >
                                            <option value="ongoing">Ongoing</option>
                                            <option value="first_x_months">First X months</option>
                                            <option value="one_off">One-off finder&apos;s fee</option>
                                          </select>
                                          {defRetMode === "first_x_months" && (
                                            <input
                                              type="number"
                                              inputMode="numeric"
                                              min={1}
                                              max={120}
                                              value={defRetMonths}
                                              onChange={(e) => updateCommDef({ defaultRetainerDurationMonths: Math.max(1, Math.min(120, parseInt(e.target.value, 10) || 12)) })}
                                              title="Default retainer months"
                                              style={{
                                                width: "74px",
                                                padding: "5px 6px",
                                                borderRadius: "5px",
                                                border: "1px solid #CBD5E1",
                                                fontSize: "11.5px",
                                                color: "#0F172A",
                                                background: "#FFFFFF"
                                              }}
                                            />
                                          )}
                                        </div>
                                      </div>
                                    </>
                                  )}
                                </th>
                              );
                            })}
                          </tr>
                        </thead>

                        <tbody>
                          {displayedMappedJobs.length === 0 ? (
                            <tr>
                              <td colSpan={16} style={{ padding: "36px", textAlign: "center", color: crmPreviewLoading ? "#0066CC" : "#94A3B8", fontStyle: crmPreviewLoading ? "normal" : "italic" }}>
                                {crmPreviewLoading ? (
                                  <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontWeight: "600" }}>
                                    <Spinner size={14} color="#0066CC" /> Loading CRM preview data...
                                  </span>
                                ) : (
                                  effectiveIsAdmin ? "No deals mapped yet or no raw rows found in DataFromCRM." : "No deals mapped yet or no raw CRM rows found."
                                )}
                              </td>
                            </tr>
                          ) : (
                            displayedMappedJobs.map((row, rIdx) => {
                              const rawRowIdx = typeof row[13] === "number" ? row[13] : rIdx;
                              const rawRow = Array.isArray(settings.crm?.rawCrmRows) ? settings.crm.rawCrmRows[rawRowIdx] : null;
                              return (
                              <tr key={rIdx} style={{ borderBottom: "1px solid #F1F5F9", background: rIdx % 2 === 0 ? "#FFFFFF" : "#FBFCFD" }}>
                                {Array.from({ length: 13 }).map((_, cIdx) => {
                                  let cellVal = row[cIdx];
                                  if ((cIdx === 5 || cIdx === 6 || cIdx === 11) && cellVal) {
                                    cellVal = formatExcelOrStringDate(cellVal) || cellVal;
                                  }
                                  return (
                                    <td
                                      key={cIdx}
                                      style={{
                                        padding: "7px 12px",
                                        borderRight: "1px solid #F1F5F9",
                                        color: cIdx === 0 ? "#0F172A" : "#334155",
                                        fontWeight: cIdx === 0 ? "600" : "normal",
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        maxWidth: "220px"
                                      }}
                                    >
                                      {cellVal || "—"}
                                    </td>
                                  );
                                })}
                                {CRM_COMMISSION_FIELDS.map((cf, cfIdx) => {
                                  const getRawCommCell = (fieldKey) => {
                                    const hdr = String(settings.crm?.commissionFieldMappings?.[fieldKey] || "").trim().toLowerCase();
                                    const cIdx = hdr ? crmRawHeaderIndexMap.get(hdr) : undefined;
                                    const val = cIdx !== undefined && rawRow ? rawRow[cIdx] : "";
                                    return val !== undefined && val !== null ? String(val).trim() : "";
                                  };
                                  const cellDisplay = getRawCommCell(cf.key);
                                  const isTermsCol = cf.key === "commissionTerms";
                                  const hasCommissionIdentity = Boolean(
                                    getRawCommCell("commissionPayee") || getRawCommCell("commissionRateOrAmount")
                                  );
                                  const isFallbackPreview = isTermsCol && !cellDisplay && hasCommissionIdentity;
                                  const displayVal = isFallbackPreview
                                    ? formatDefaultCommissionTermsPreview(
                                        settings.crm?.commissionDefaults,
                                        String(row[9] || "").toLowerCase().includes("retain")
                                      )
                                    : cellDisplay;
                                  return (
                                    <td
                                      key={cf.key}
                                      style={{
                                        padding: "7px 12px",
                                        borderRight: cfIdx < CRM_COMMISSION_FIELDS.length - 1 ? "1px solid #F1F5F9" : "none",
                                        color: isFallbackPreview ? "#64748B" : "#334155",
                                        fontStyle: isFallbackPreview ? "italic" : "normal",
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        maxWidth: isTermsCol ? "260px" : "220px"
                                      }}
                                    >
                                      {displayVal || "—"}
                                    </td>
                                  );
                                })}
                              </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* ── Subsection 2: Confirmed / pipeline job definitions (CRMList!DD2, DF2, DH2, EE2) ── */}
                  <div data-setting-id="setting-crm-jobDefinitions" style={{ marginBottom: "32px", background: "#FFFFFF", borderRadius: "10px", padding: "20px", border: "1px solid #E2E8F0", boxShadow: "0 1px 3px rgba(0,0,0,0.02)", boxSizing: "border-box", maxWidth: "100%", minWidth: 0, ...settingHighlightStyle("setting-crm-jobDefinitions") }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "18px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                      <div>
                        <h4 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                          <span>Confirmed / pipeline job definitions</span>
                          {renderAdminNote("crm.jobDefinitions")}
                        </h4>
                        <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                          Configure what constitutes a &quot;Confirmed&quot; job, and define additional exclusions for &quot;Pipeline&quot; jobs.
                        </p>
                        <div style={{ display: "flex", gap: "10px", marginTop: "4px" }}>
                          {renderCellRef("CRMList!DD2, DF2, DH2, EE2")}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={handleTestCrmMappings}
                        disabled={testingCrm}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "8px 14px",
                          borderRadius: "6px",
                          border: "1px solid #0066CC",
                          background: "#EFF6FF",
                          color: "#0066CC",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: testingCrm ? "not-allowed" : "pointer",
                          opacity: testingCrm ? 0.7 : 1,
                          transition: "all 0.15s ease"
                        }}
                      >
                        {testingCrm ? (
                          <>
                            <span style={{ display: "inline-block", width: "12px", height: "12px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                            <span>{effectiveIsAdmin ? "Recalculating sheet..." : "Updating preview..."}</span>
                          </>
                        ) : (
                          <>
                            <span>⚡</span>
                            <span>Apply &amp; test definitions</span>
                          </>
                        )}
                      </button>
                    </div>

                    {/* Definition Cards Grid */}
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", gap: "20px", marginBottom: "22px" }}>
                      {/* Card A: Confirmed Definition */}
                      <div style={{ background: "#F0FDF4", border: "1px solid #BBF7D0", borderRadius: "8px", padding: "16px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "12px" }}>
                          <span style={{ fontSize: "14px", fontWeight: "700", color: "#166534" }}>
                            Confirmed job definition
                          </span>
                          {effectiveIsAdmin && showCellRefs && (
                            <span style={{ fontSize: "11px", background: "#DCFCE7", color: "#166534", padding: "1px 6px", borderRadius: "10px", fontWeight: "600" }}>
                              CZ4:DL
                            </span>
                          )}
                        </div>

                        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "12px" }}>
                            <div>
                              <label style={{ fontSize: "11px", fontWeight: "600", color: "#374151", display: "block", marginBottom: "4px" }}>
                                Likelihood criteria{effectiveIsAdmin && showCellRefs ? " (DD2)" : ""}
                              </label>
                              <select
                                value={settings.crm?.jobDefinitions?.confirmedLikelihood || ""}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  updateSettingsField(prev => ({
                                    ...prev,
                                    crm: {
                                      ...prev.crm,
                                      jobDefinitions: {
                                        ...prev.crm?.jobDefinitions,
                                        confirmedLikelihood: val
                                      }
                                    }
                                  }));
                                }}
                                style={{
                                  width: "100%",
                                  padding: "6px 8px",
                                  borderRadius: "6px",
                                  border: "1px solid #CBD5E1",
                                  fontSize: "12px",
                                  background: "#FFFFFF",
                                  color: "#0F172A"
                                }}
                              >
                                <option value="Likelihood 100%">Likelihood 100%</option>
                                <option value="">None (Don&apos;t require 100%)</option>
                              </select>
                            </div>

                            <div>
                              <label style={{ fontSize: "11px", fontWeight: "600", color: "#374151", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                                <span>Logic operator{effectiveIsAdmin && showCellRefs ? " (DH2)" : ""}</span>
                                {renderAdminNote("crm.def.confirmedOperator")}
                              </label>
                              <select
                                value={settings.crm?.jobDefinitions?.confirmedOperator || "Or"}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  updateSettingsField(prev => ({
                                    ...prev,
                                    crm: {
                                      ...prev.crm,
                                      jobDefinitions: {
                                        ...prev.crm?.jobDefinitions,
                                        confirmedOperator: val
                                      }
                                    }
                                  }));
                                }}
                                style={{
                                  width: "100%",
                                  padding: "6px 8px",
                                  borderRadius: "6px",
                                  border: "1px solid #CBD5E1",
                                  fontSize: "12px",
                                  background: "#FFFFFF",
                                  color: "#0F172A"
                                }}
                              >
                                <option value="Or">Or (Likelihood OR Status)</option>
                                <option value="And">And (Likelihood AND Status)</option>
                              </select>
                            </div>
                          </div>

                          <div>
                            <label style={{ fontSize: "11px", fontWeight: "600", color: "#374151", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                              <span>Status includes{effectiveIsAdmin && showCellRefs ? " (DF2)" : ""}</span>
                              {renderAdminNote("crm.def.confirmedStatus")}
                            </label>
                            <ChipInput
                              values={(settings.crm?.jobDefinitions?.confirmedStatus || "")
                                .split(/,\s*/)
                                .map(s => s.trim())
                                .filter(Boolean)}
                              onChange={(newChips) => {
                                updateSettingsField(prev => ({
                                  ...prev,
                                  crm: {
                                    ...prev.crm,
                                    jobDefinitions: {
                                      ...prev.crm?.jobDefinitions,
                                      confirmedStatus: newChips.join(", ")
                                    }
                                  }
                                }));
                              }}
                              placeholder="Type status (e.g. Won) & press Enter..."
                            />
                            <div style={{ fontSize: "11px", color: "#4B5563", marginTop: "3px" }}>
                              Deals matching these status names are classified as Confirmed.
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Card B: Pipeline Definition */}
                      <div style={{ background: "#F5F3FF", border: "1px solid #DDD6FE", borderRadius: "8px", padding: "16px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "12px" }}>
                          <span style={{ fontSize: "14px", fontWeight: "700", color: "#5B21B6" }}>
                            Pipeline job definition
                          </span>
                          {effectiveIsAdmin && showCellRefs && (
                            <span style={{ fontSize: "11px", background: "#EDE9FE", color: "#5B21B6", padding: "1px 6px", borderRadius: "10px", fontWeight: "600" }}>
                              DU4:EG
                            </span>
                          )}
                          {renderAdminNote("crm.def.pipelineCard")}
                        </div>

                        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                          <div style={{ background: "#FFFFFF", border: "1px dashed #C4B5FD", borderRadius: "6px", padding: "8px 12px", fontSize: "11px", color: "#6D28D9" }}>
                            <strong>Fixed base logic:</strong> Automatically derived from Confirmed rules. Includes deals with <code>Likelihood &lt; 100%</code> and excludes any deal with a Confirmed status (<code>{settings.crm?.jobDefinitions?.confirmedStatus || "Won"}</code>).
                          </div>

                          <div>
                            <label style={{ fontSize: "11px", fontWeight: "600", color: "#374151", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                              <span>Additional statuses to exclude from pipeline{effectiveIsAdmin && showCellRefs ? " (EE2)" : ""}</span>
                              {renderAdminNote("crm.def.pipelineExcludedStatuses")}
                            </label>
                            <ChipInput
                              values={(settings.crm?.jobDefinitions?.pipelineExcludedStatuses || "")
                                .split(/,\s*/)
                                .map(s => s.trim())
                                .filter(Boolean)}
                              onChange={(newChips) => {
                                updateSettingsField(prev => ({
                                  ...prev,
                                  crm: {
                                    ...prev.crm,
                                    jobDefinitions: {
                                      ...prev.crm?.jobDefinitions,
                                      pipelineExcludedStatuses: newChips.join(", ")
                                    }
                                  }
                                }));
                              }}
                              placeholder="Type status (e.g. Lost, Blocked) & press Enter..."
                            />
                            <div style={{ fontSize: "11px", color: "#4B5563", marginTop: "3px" }}>
                              Exclude non-viable opportunities (e.g. Blocked, Lost, Unqualified).
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Classification Preview Table */}
                    <div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                          <span style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A" }}>
                            Job Classification Output:
                          </span>
                          <div style={{ display: "inline-flex", background: "#F1F5F9", borderRadius: "6px", padding: "2px" }}>
                            <button
                              type="button"
                              onClick={() => setPreviewJobTab("confirmed")}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "4px",
                                border: "none",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer",
                                background: previewJobTab === "confirmed" ? "#FFFFFF" : "transparent",
                                color: previewJobTab === "confirmed" ? "#166534" : "#64748B",
                                boxShadow: previewJobTab === "confirmed" ? "0 1px 2px rgba(0,0,0,0.05)" : "none"
                              }}
                            >
                              Confirmed Deals ({crmPreviewLoading && displayedConfirmedJobs.length === 0 ? "..." : displayedConfirmedJobs.length})
                            </button>
                            <button
                              type="button"
                              onClick={() => setPreviewJobTab("pipeline")}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "4px",
                                border: "none",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer",
                                background: previewJobTab === "pipeline" ? "#FFFFFF" : "transparent",
                                color: previewJobTab === "pipeline" ? "#5B21B6" : "#64748B",
                                boxShadow: previewJobTab === "pipeline" ? "0 1px 2px rgba(0,0,0,0.05)" : "none"
                              }}
                            >
                              Pipeline Deals ({crmPreviewLoading && displayedPipelineJobs.length === 0 ? "..." : displayedPipelineJobs.length})
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="mobile-table-scroll-hint">
                        <span>⇄</span>
                        <span>Swipe horizontally to view preview columns</span>
                      </div>
                      <div style={{ border: "1px solid #E2E8F0", borderRadius: "8px", overflowX: "auto", WebkitOverflowScrolling: "touch", maxHeight: "420px" }}>
                        <table style={{ width: "100%", minWidth: "850px", borderCollapse: "collapse", fontSize: "11px", textAlign: "left", whiteSpace: "nowrap" }}>
                          <thead>
                            <tr style={{ background: previewJobTab === "confirmed" ? "#F0FDF4" : "#F5F3FF", borderBottom: "1px solid #E2E8F0", position: "sticky", top: 0, zIndex: 1 }}>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>Client</th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>Job</th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>Revenue</th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>
                                {settings?.jobs?.jobCostingStyle === "JobCosting" ? "External costs" : "Direct costs"}
                              </th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>
                                Start date <span style={{ fontSize: "10px", color: "#64748B" }}>↑</span>
                              </th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>End date</th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>Likelihood</th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>Status</th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>Type</th>
                              <th style={{ padding: "7px 10px", fontWeight: "700", color: "#475569" }}>Lead source</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(() => {
                              const list = previewJobTab === "confirmed"
                                ? displayedConfirmedJobs
                                : displayedPipelineJobs;

                              if (list.length === 0) {
                                return (
                                  <tr>
                                    <td colSpan={10} style={{ padding: "20px", textAlign: "center", color: crmPreviewLoading ? "#0066CC" : "#94A3B8", fontStyle: crmPreviewLoading ? "normal" : "italic" }}>
                                      {crmPreviewLoading ? (
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontWeight: "600" }}>
                                          <Spinner size={14} color="#0066CC" /> Loading CRM preview data...
                                        </span>
                                      ) : (
                                        `No deals currently classified as ${previewJobTab === "confirmed" ? "Confirmed" : "Pipeline"}.`
                                      )}
                                    </td>
                                  </tr>
                                );
                              }

                              return list.map((deal, dIdx) => (
                                <tr key={dIdx} style={{ borderBottom: "1px solid #F1F5F9", background: dIdx % 2 === 0 ? "#FFFFFF" : "#FBFCFD" }}>
                                  <td style={{ padding: "6px 10px", fontWeight: "600", color: "#0F172A" }}>{deal[0] || "—"}</td>
                                  <td style={{ padding: "6px 10px", color: "#334155" }}>{deal[1] || "—"}</td>
                                  <td style={{ padding: "6px 10px", fontWeight: "600", color: "#0F172A" }}>{deal[3] || "—"}</td>
                                  <td style={{ padding: "6px 10px", color: "#64748B" }}>{deal[4] || "—"}</td>
                                  <td style={{ padding: "6px 10px", color: "#334155" }}>{formatExcelOrStringDate(deal[5]) || "—"}</td>
                                  <td style={{ padding: "6px 10px", color: "#334155" }}>{formatExcelOrStringDate(deal[6]) || "—"}</td>
                                  <td style={{ padding: "6px 10px" }}>
                                    <span style={{
                                      fontSize: "10px",
                                      fontWeight: "700",
                                      padding: "1px 5px",
                                      borderRadius: "4px",
                                      background: deal[7] === "100%" || deal[7] === "1" ? "#DCFCE7" : "#F1F5F9",
                                      color: deal[7] === "100%" || deal[7] === "1" ? "#166534" : "#475569"
                                    }}>
                                      {deal[7] || "—"}
                                    </span>
                                  </td>
                                  <td style={{ padding: "6px 10px" }}>
                                    <span style={{
                                      fontSize: "10px",
                                      fontWeight: "600",
                                      padding: "1px 6px",
                                      borderRadius: "10px",
                                      background: previewJobTab === "confirmed" ? "#DCFCE7" : "#EDE9FE",
                                      color: previewJobTab === "confirmed" ? "#166534" : "#5B21B6"
                                    }}>
                                      {deal[8] || "—"}
                                    </span>
                                  </td>
                                  <td style={{ padding: "6px 10px", color: "#475569" }}>{deal[9] || "—"}</td>
                                  <td style={{ padding: "6px 10px", color: "#64748B" }}>{deal[10] || "—"}</td>
                                </tr>
                              ));
                            })()}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>

                  {/* ── Subsection 3: Existing CRM status mapping ── */}
                  <div data-setting-id="setting-crm-statusMapping" style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", ...settingHighlightStyle("setting-crm-statusMapping") }}>
                    <div>
                      <h3 style={{ margin: "0 0 4px", fontSize: "18px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>CRM status mapping</span>
                        {renderAdminNote("crm.statusMapping")}
                      </h3>
                      <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                        Maps raw CRM deal/opportunity stages to probability likelihood % and start date adjust rules.
                      </p>
                      <div style={{ display: "flex", gap: "10px", marginTop: "4px" }}>
                        {renderCellRef("KeyInfo!L32:N75")}
                      </div>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        onClick={handleCheckCrmStatuses}
                        disabled={checkingStatuses}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "6px 12px",
                          background: "#EFF6FF",
                          color: "#0066CC",
                          border: "1px solid #0066CC",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: checkingStatuses ? "not-allowed" : "pointer",
                          opacity: checkingStatuses ? 0.7 : 1,
                          transition: "all 0.15s ease"
                        }}
                      >
                        {checkingStatuses ? (
                          <>
                            <span style={{ display: "inline-block", width: "11px", height: "11px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                            <span>Checking CRM data...</span>
                          </>
                        ) : (
                          <>
                            <span>🔍</span>
                            <span>Check CRM data for statuses</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          updateSettingsField(prev => ({
                            ...prev,
                            crmStatusMapping: [...(prev.crmStatusMapping || []), { status: "", likelihood: "", startDateRule: "", isManual: true }]
                          }));
                        }}
                        style={{
                          padding: "6px 12px",
                          background: "#0066CC",
                          color: "#FFFFFF",
                          border: "none",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: "pointer"
                        }}
                      >
                        + Add status
                      </button>
                    </div>
                  </div>

                  {(settings.crmStatusMapping || []).length === 0 ? (
                    <div style={{ padding: "30px", textAlign: "center", background: "#F8FAFC", borderRadius: "8px", border: "1px dashed #CBD5E1", color: "#64748B", fontSize: "13px" }}>
                      No CRM statuses mapped yet. Click &quot;Check CRM data for statuses&quot; to populate from opportunities, or click &quot;+ Add status&quot; to add one.
                    </div>
                  ) : (
                    <>
                      <div className="mobile-table-scroll-hint">
                        <span>⇄</span>
                        <span>Swipe horizontally to view all status mapping columns</span>
                      </div>
                      <div style={{ border: "1px solid #E2E8F0", borderRadius: "8px", overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                        <table style={{ width: "100%", minWidth: "560px", borderCollapse: "collapse", fontSize: "12px", textAlign: "left" }}>
                          <thead>
                            <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0" }}>
                              <th style={{ padding: "8px 12px", fontWeight: "600", color: "#475569" }}>CRM status / stage name</th>
                              <th style={{ padding: "8px 12px", fontWeight: "600", color: "#475569", width: "140px" }}>
                                <div style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                  <span>Likelihood %</span>
                                  {renderAdminNote("crm.statusTable.likelihood")}
                                </div>
                              </th>
                              <th style={{ padding: "8px 12px", fontWeight: "600", color: "#475569", width: "210px" }}>
                                <div style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                  <span>Start date rule</span>
                                  {renderAdminNote("crm.statusTable.startDateRule")}
                                </div>
                              </th>
                              <th style={{ padding: "8px 12px", width: "60px" }}></th>
                            </tr>
                          </thead>
                          <tbody>
                            {settings.crmStatusMapping.map((item, idx) => {
                              const isCrmStatus = item.fromCrm === true || (!item.isManual && knownCrmStatuses.has(String(item.status || "").trim().toLowerCase()));
                              return (
                                <tr key={idx} style={{ borderBottom: "1px solid #F1F5F9" }}>
                                  <td style={{ padding: "6px 12px" }}>
                                    <input
                                      type="text"
                                      value={item.status || ""}
                                      readOnly={isCrmStatus}
                                      onChange={(e) => {
                                        if (isCrmStatus) return;
                                        const val = e.target.value;
                                        updateSettingsField(prev => {
                                          const next = [...prev.crmStatusMapping];
                                          next[idx] = { ...next[idx], status: val };
                                          return { ...prev, crmStatusMapping: next };
                                        });
                                      }}
                                      placeholder={isCrmStatus ? "CRM Stage Name" : "e.g. Qualified, Presentation, Closed Won"}
                                      title={isCrmStatus ? "CRM status name is pulled from CRM and is not editable" : "Manually added status name"}
                                      style={{
                                        width: "100%",
                                        padding: "5px 8px",
                                        borderRadius: "4px",
                                        border: isCrmStatus ? "1px solid #E2E8F0" : "1px solid #CBD5E1",
                                        fontSize: "12px",
                                        boxSizing: "border-box",
                                        background: isCrmStatus ? "#F1F5F9" : "#FFFFFF",
                                        color: isCrmStatus ? "#475569" : "#0F172A",
                                        cursor: isCrmStatus ? "not-allowed" : "text"
                                      }}
                                    />
                                  </td>
                                  <td style={{ padding: "6px 12px" }}>
                                    <input
                                      type="text"
                                      value={item.likelihood || ""}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        updateSettingsField(prev => {
                                          const next = [...prev.crmStatusMapping];
                                          next[idx] = { ...next[idx], likelihood: val };
                                          return { ...prev, crmStatusMapping: next };
                                        });
                                      }}
                                      placeholder="e.g. 50%"
                                      style={{ width: "100%", padding: "5px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "12px", boxSizing: "border-box" }}
                                    />
                                  </td>
                                  <td style={{ padding: "6px 12px" }}>
                                    <select
                                      value={item.startDateRule || ""}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        updateSettingsField(prev => {
                                          const next = [...prev.crmStatusMapping];
                                          next[idx] = { ...next[idx], startDateRule: val };
                                          return { ...prev, crmStatusMapping: next };
                                        });
                                      }}
                                      style={{
                                        width: "100%",
                                        padding: "5px 8px",
                                        borderRadius: "4px",
                                        border: "1px solid #CBD5E1",
                                        fontSize: "12px",
                                        boxSizing: "border-box",
                                        background: "#FFFFFF",
                                        color: item.startDateRule ? "#0F172A" : "#64748B"
                                      }}
                                    >
                                      <option value="">-- None --</option>
                                      {CRM_START_DATE_RULES.map(r => (
                                        <option key={r} value={r}>
                                          {r} {r === "1" ? "month" : "months"} in the future
                                        </option>
                                      ))}
                                    </select>
                                  </td>
                                  <td style={{ padding: "6px 12px", textAlign: "right" }}>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        updateSettingsField(prev => ({
                                          ...prev,
                                          crmStatusMapping: prev.crmStatusMapping.filter((_, i) => i !== idx)
                                        }));
                                      }}
                                      style={{ background: "none", border: "none", color: "#DC2626", cursor: "pointer", fontSize: "14px" }}
                                      title="Delete row"
                                    >
                                      ✕
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* ── 5. JOBS (ALL DISPLAYED WITH HEADERS) ────────────────────── */}
              {activeSection === "jobs" && (
                <div>
                  <div style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                    <h3 style={{ margin: "0 0 4px", fontSize: "18px", fontWeight: "700", color: "#0F172A" }}>Jobs configuration</h3>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                      Project date adjustments, product line definitions, and client lead source mappings.
                    </p>
                  </div>

                  {/* Sub-section 1: Date adjustments */}
                  <div data-setting-id="setting-jobs-dateAdjustment" style={{ marginBottom: "28px", ...settingHighlightStyle("setting-jobs-dateAdjustment") }}>
                    <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>Date adjustments</span>
                      {renderAdminNote("jobs.dateAdjustment")}
                    </h4>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: "16px" }}>
                      <div>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Project start date</span>
                          {renderAdminNote("jobs.projectStartDate")}
                        </label>
                        <select
                          value={settings.jobs?.dateAdjustment?.projectStartDate || PROJECT_DATE_ADJUST_OPTIONS[1]}
                          onChange={(e) => updateSettingsField(prev => ({
                            ...prev,
                            jobs: { ...prev.jobs, dateAdjustment: { ...prev.jobs.dateAdjustment, projectStartDate: e.target.value } }
                          }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {PROJECT_DATE_ADJUST_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F15")}
                      </div>

                      <div>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Project end date</span>
                          {renderAdminNote("jobs.projectEndDate")}
                        </label>
                        <select
                          value={settings.jobs?.dateAdjustment?.projectEndDate || PROJECT_DATE_ADJUST_OPTIONS[2]}
                          onChange={(e) => updateSettingsField(prev => ({
                            ...prev,
                            jobs: { ...prev.jobs, dateAdjustment: { ...prev.jobs.dateAdjustment, projectEndDate: e.target.value } }
                          }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {PROJECT_DATE_ADJUST_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F16")}
                      </div>

                      <div>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Retainer dates</span>
                          {renderAdminNote("jobs.retainerDates")}
                        </label>
                        <select
                          value={settings.jobs?.dateAdjustment?.retainerDates || RETAINER_DATES_OPTIONS[1]}
                          onChange={(e) => updateSettingsField(prev => ({
                            ...prev,
                            jobs: { ...prev.jobs, dateAdjustment: { ...prev.jobs.dateAdjustment, retainerDates: e.target.value } }
                          }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {RETAINER_DATES_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F17")}
                      </div>

                      <div>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Retainer duration</span>
                          {renderAdminNote("jobs.retainerDur")}
                        </label>
                        <select
                          value={settings.jobs?.dateAdjustment?.retainerDur || RETAINER_DUR_OPTIONS[0]}
                          onChange={(e) => updateSettingsField(prev => ({
                            ...prev,
                            jobs: { ...prev.jobs, dateAdjustment: { ...prev.jobs.dateAdjustment, retainerDur: e.target.value } }
                          }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {RETAINER_DUR_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F18")}
                      </div>

                      <div>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "5px", marginBottom: "4px" }}>
                          <span>Move CRM dates if in past?</span>
                          {renderAdminNote("jobs.moveCrmDatesIfPast")}
                        </label>
                        <select
                          value={settings.jobs?.dateAdjustment?.moveCrmDatesIfPast || MOVE_CRM_DATES_OPTIONS[1]}
                          onChange={(e) => updateSettingsField(prev => ({
                            ...prev,
                            jobs: { ...prev.jobs, dateAdjustment: { ...prev.jobs.dateAdjustment, moveCrmDatesIfPast: e.target.value } }
                          }))}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        >
                          {MOVE_CRM_DATES_OPTIONS.map(opt => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                        {renderCellRef("KeyInfo!F19")}
                      </div>

                      <div>
                        <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                          Number of months to include in retainer total revenue calculations, when “no end date” is selected
                          <span style={{ marginLeft: "5px", display: "inline-block", verticalAlign: "middle" }}>
                            {renderAdminNote("jobs.noEndDateRetainerMonths")}
                          </span>
                        </label>
                        <input
                          type="number"
                          min="1"
                          max="120"
                          step="1"
                          value={settings.jobs?.dateAdjustment?.noEndDateRetainerMonths ?? 18}
                          onChange={(e) => {
                            const val = e.target.value === "" ? "" : Math.max(1, parseInt(e.target.value, 10) || 18);
                            updateSettingsField(prev => ({
                              ...prev,
                              jobs: { ...prev.jobs, dateAdjustment: { ...prev.jobs?.dateAdjustment, noEndDateRetainerMonths: val } }
                            }));
                          }}
                          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
                        />
                        {renderCellRef("KeyInfo!D18")}
                      </div>
                    </div>
                  </div>

                  {/* Sub-section 2: Product lines */}
                  <div data-setting-id="setting-jobs-productLines" style={{ marginBottom: "28px", paddingTop: "20px", borderTop: "1px solid #F1F5F9", ...settingHighlightStyle("setting-jobs-productLines") }}>
                    <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Product lines</h4>

                    {/* 15 Product Lines */}
                    <div style={{ marginBottom: "20px" }}>
                      <div style={{ fontSize: "12px", fontWeight: "600", color: "#334155", marginBottom: "6px", display: "flex", alignItems: "center", gap: "5px" }}>
                        <span>Product line names (up to 15)</span>
                        {renderAdminNote("jobs.productLines")}
                      </div>
                      {renderCellRef("KeyInfo!B23:B37")}
                      {renderProgressiveInputs({
                        items: settings.jobs?.productLines,
                        max: 15,
                        placeholderPrefix: "PL",
                        labelPrefix: "Product line",
                        onChange: (next) => updateSettingsField(prev => ({ ...prev, jobs: { ...prev.jobs, productLines: next } }))
                      })}
                    </div>

                    {/* Product Line Mappings */}
                    <div style={{ background: "#F8FAFC", borderRadius: "8px", padding: "16px", border: "1px solid #E2E8F0" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "12px" }}>
                        <div>
                          <div style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span>CRM product line mappings</span>
                            {renderAdminNote("jobs.productLineMappings")}
                          </div>
                          {renderCellRef("KeyInfo!E23:F62")}
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <button
                            type="button"
                            onClick={handleCheckCrmProductLines}
                            disabled={checkingProductLines}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              padding: "4px 10px",
                              background: "#EFF6FF",
                              color: "#0066CC",
                              border: "1px solid #0066CC",
                              borderRadius: "4px",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: checkingProductLines ? "not-allowed" : "pointer",
                              opacity: checkingProductLines ? 0.7 : 1,
                              transition: "all 0.15s ease"
                            }}
                          >
                            {checkingProductLines ? (
                              <>
                                <span style={{ display: "inline-block", width: "10px", height: "10px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                                <span>Checking CRM...</span>
                              </>
                            ) : (
                              <>
                                <span>🔍</span>
                                <span>Check CRM data for product lines</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              updateSettingsField(prev => ({
                                ...prev,
                                jobs: {
                                  ...prev.jobs,
                                  productLineMappings: [...(prev.jobs?.productLineMappings || []), { crmProductLine: "", mappedTo: "", isManual: true }]
                                }
                              }));
                            }}
                            style={{ padding: "4px 10px", background: "#0066CC", color: "#fff", border: "none", borderRadius: "4px", fontSize: "11px", fontWeight: "600", cursor: "pointer" }}
                          >
                            + Add mapping
                          </button>
                        </div>
                      </div>

                      <div style={{ maxHeight: "280px", overflowY: "auto" }}>
                        {(settings.jobs?.productLineMappings || []).length === 0 ? (
                          <div style={{ padding: "16px", textAlign: "center", color: "#64748B", fontSize: "12px" }}>
                            No product line mappings yet. Click &quot;Check CRM data for product lines&quot; or &quot;+ Add mapping&quot;.
                          </div>
                        ) : (
                          (settings.jobs?.productLineMappings || []).map((m, idx) => {
                            const isCrmPl = m.fromCrm === true || (!m.isManual && knownCrmProductLines.has(String(m.crmProductLine || "").trim().toLowerCase()));
                            const matchingOpt = availableProductLines.find(
                              p => p.code === m.mappedTo || p.name === m.mappedTo || (m.mappedTo && m.mappedTo.toLowerCase().endsWith(" - " + p.name.toLowerCase()))
                            );
                            const currentVal = matchingOpt ? matchingOpt.code : (m.mappedTo || "");
                            return (
                              <div key={idx} className="client-settings-mapping-row">
                                <input
                                  type="text"
                                  value={m.crmProductLine || ""}
                                  readOnly={isCrmPl}
                                  onChange={(e) => {
                                    if (isCrmPl) return;
                                    const next = [...settings.jobs.productLineMappings];
                                    next[idx] = { ...next[idx], crmProductLine: e.target.value };
                                    updateSettingsField(prev => ({ ...prev, jobs: { ...prev.jobs, productLineMappings: next } }));
                                  }}
                                  placeholder={isCrmPl ? "CRM Product Line" : "Raw CRM product name..."}
                                  title={isCrmPl ? "Product line name is pulled from CRM and is not editable" : "Manually added product line"}
                                  style={{
                                    flex: 1,
                                    padding: "6px 8px",
                                    borderRadius: "4px",
                                    border: isCrmPl ? "1px solid #E2E8F0" : "1px solid #CBD5E1",
                                    fontSize: "12px",
                                    background: isCrmPl ? "#F1F5F9" : "#FFFFFF",
                                    color: isCrmPl ? "#475569" : "#0F172A",
                                    cursor: isCrmPl ? "not-allowed" : "text",
                                    boxSizing: "border-box"
                                  }}
                                />
                                <span className="client-settings-mapping-row-arrow" style={{ color: "#94A3B8" }}>→</span>
                                <div className="client-settings-mapping-row-select-wrap">
                                  <select
                                    value={currentVal}
                                    onChange={(e) => {
                                      const next = [...settings.jobs.productLineMappings];
                                      next[idx] = { ...next[idx], mappedTo: e.target.value };
                                      updateSettingsField(prev => ({ ...prev, jobs: { ...prev.jobs, productLineMappings: next } }));
                                    }}
                                    style={{
                                      flex: 1,
                                      padding: "6px 8px",
                                      borderRadius: "4px",
                                      border: "1px solid #CBD5E1",
                                      fontSize: "12px",
                                      background: "#FFFFFF",
                                      color: currentVal ? "#0F172A" : "#64748B",
                                      boxSizing: "border-box"
                                    }}
                                  >
                                    <option value="">-- Select product line --</option>
                                    {availableProductLines.map(p => (
                                      <option key={p.code} value={p.code}>{p.code}</option>
                                    ))}
                                    {currentVal && !availableProductLines.some(p => p.code === currentVal) && (
                                      <option value={currentVal}>{currentVal}</option>
                                    )}
                                  </select>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      updateSettingsField(prev => ({
                                        ...prev,
                                        jobs: {
                                          ...prev.jobs,
                                          productLineMappings: prev.jobs.productLineMappings.filter((_, i) => i !== idx)
                                        }
                                      }));
                                    }}
                                    style={{ background: "none", border: "none", color: "#DC2626", cursor: "pointer", fontSize: "14px", padding: "4px 6px" }}
                                    title="Delete mapping"
                                  >
                                    ✕
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Sub-section 3: Lead sources */}
                  <div data-setting-id="setting-jobs-leadSources" style={{ paddingTop: "20px", borderTop: "1px solid #F1F5F9", ...settingHighlightStyle("setting-jobs-leadSources") }}>
                    <h4 style={{ margin: "0 0 12px", fontSize: "14px", fontWeight: "700", color: "#0F172A" }}>Lead sources</h4>

                    {/* Client-specific lead sources */}
                    <div style={{ marginBottom: "20px" }}>
                      <div style={{ fontSize: "12px", fontWeight: "600", color: "#334155", marginBottom: "6px", display: "flex", alignItems: "center", gap: "5px" }}>
                        <span>Client-specific lead sources</span>
                        {renderAdminNote("jobs.leadSources")}
                      </div>
                      {renderCellRef("KeyInfo!G63:G72")}
                      {renderProgressiveInputs({
                        items: settings.jobs?.leadSources,
                        max: 500,
                        placeholderPrefix: "Source",
                        labelPrefix: "Lead source",
                        onChange: (next) => updateSettingsField(prev => ({ ...prev, jobs: { ...prev.jobs, leadSources: next } }))
                      })}
                    </div>

                    {/* Lead Sources Mappings */}
                    <div style={{ background: "#F8FAFC", borderRadius: "8px", padding: "16px", border: "1px solid #E2E8F0" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "12px" }}>
                        <div>
                          <div style={{ fontSize: "13px", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span>Lead source mappings</span>
                            {renderAdminNote("jobs.leadSourceMappings")}
                          </div>
                          {renderCellRef("KeyInfo!I32:J75")}
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <button
                            type="button"
                            onClick={handleCheckCrmLeadSources}
                            disabled={checkingLeadSources}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              padding: "4px 10px",
                              background: "#EFF6FF",
                              color: "#0066CC",
                              border: "1px solid #0066CC",
                              borderRadius: "4px",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: checkingLeadSources ? "not-allowed" : "pointer",
                              opacity: checkingLeadSources ? 0.7 : 1,
                              transition: "all 0.15s ease"
                            }}
                          >
                            {checkingLeadSources ? (
                              <>
                                <span style={{ display: "inline-block", width: "10px", height: "10px", border: "2px solid #0066CC", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                                <span>Checking CRM...</span>
                              </>
                            ) : (
                              <>
                                <span>🔍</span>
                                <span>Check CRM data for lead sources</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              updateSettingsField(prev => ({
                                ...prev,
                                jobs: {
                                  ...prev.jobs,
                                  leadSourceMappings: [...(prev.jobs?.leadSourceMappings || []), { crmSource: "", mappedTo: "", isManual: true }]
                                }
                              }));
                            }}
                            style={{ padding: "4px 10px", background: "#0066CC", color: "#fff", border: "none", borderRadius: "4px", fontSize: "11px", fontWeight: "600", cursor: "pointer" }}
                          >
                            + Add mapping
                          </button>
                        </div>
                      </div>

                      <div style={{ maxHeight: "280px", overflowY: "auto" }}>
                        {(settings.jobs?.leadSourceMappings || []).length === 0 ? (
                          <div style={{ padding: "16px", textAlign: "center", color: "#64748B", fontSize: "12px" }}>
                            No lead source mappings yet. Click &quot;Check CRM data for lead sources&quot; or &quot;+ Add mapping&quot;.
                          </div>
                        ) : (
                          (settings.jobs?.leadSourceMappings || []).map((m, idx) => {
                            const isCrmLs = m.fromCrm === true || (!m.isManual && knownCrmLeadSources.has(String(m.crmSource || "").trim().toLowerCase()));
                            return (
                              <div key={idx} className="client-settings-mapping-row">
                                <input
                                  type="text"
                                  value={m.crmSource || ""}
                                  readOnly={isCrmLs}
                                  onChange={(e) => {
                                    if (isCrmLs) return;
                                    const next = [...settings.jobs.leadSourceMappings];
                                    next[idx] = { ...next[idx], crmSource: e.target.value };
                                    updateSettingsField(prev => ({ ...prev, jobs: { ...prev.jobs, leadSourceMappings: next } }));
                                  }}
                                  placeholder={isCrmLs ? "CRM Lead Source" : "Raw CRM source..."}
                                  title={isCrmLs ? "Lead source name is pulled from CRM and is not editable" : "Manually added lead source"}
                                  style={{
                                    flex: 1,
                                    padding: "6px 8px",
                                    borderRadius: "4px",
                                    border: isCrmLs ? "1px solid #E2E8F0" : "1px solid #CBD5E1",
                                    fontSize: "12px",
                                    background: isCrmLs ? "#F1F5F9" : "#FFFFFF",
                                    color: isCrmLs ? "#475569" : "#0F172A",
                                    cursor: isCrmLs ? "not-allowed" : "text",
                                    boxSizing: "border-box"
                                  }}
                                />
                                <span className="client-settings-mapping-row-arrow" style={{ color: "#94A3B8" }}>→</span>
                                <div className="client-settings-mapping-row-select-wrap">
                                  <select
                                    value={m.mappedTo || ""}
                                    onChange={(e) => {
                                      const next = [...settings.jobs.leadSourceMappings];
                                      next[idx] = { ...next[idx], mappedTo: e.target.value };
                                      updateSettingsField(prev => ({ ...prev, jobs: { ...prev.jobs, leadSourceMappings: next } }));
                                    }}
                                    style={{
                                      flex: 1,
                                      padding: "6px 8px",
                                      borderRadius: "4px",
                                      border: "1px solid #CBD5E1",
                                      fontSize: "12px",
                                      background: "#FFFFFF",
                                      color: m.mappedTo ? "#0F172A" : "#64748B",
                                      boxSizing: "border-box"
                                    }}
                                  >
                                    <option value="">-- Select lead source --</option>
                                    {allAvailableLeadSources.map(src => (
                                      <option key={src} value={src}>{src}</option>
                                    ))}
                                  </select>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      updateSettingsField(prev => ({
                                        ...prev,
                                        jobs: {
                                          ...prev.jobs,
                                          leadSourceMappings: prev.jobs.leadSourceMappings.filter((_, i) => i !== idx)
                                        }
                                      }));
                                    }}
                                    style={{ background: "none", border: "none", color: "#DC2626", cursor: "pointer", fontSize: "14px", padding: "4px 6px" }}
                                    title="Delete mapping"
                                  >
                                    ✕
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </div>

                </div>
              )}

              {/* ── 6. AUTOMATIONS (ADMIN ONLY - ALL DISPLAYED WITH HEADERS) ── */}
              {activeSection === "automation" && (
                <AutomationSettingsPanel
                  automation={settings.automation || {}}
                  onUpdateAutomation={(updater) =>
                    updateSettingsField((prev) => ({
                      ...prev,
                      automation: updater(prev.automation || {}),
                    }))
                  }
                  isAdmin={isSysAdmin}
                  showCellRefs={effectiveIsAdmin && showCellRefs}
                  showHeader
                  highlightedSettingId={highlightedSettingId}
                  settingNotes={adminSettingNotes}
                  accountingTool={settings.accounting?.toolInUse || "None"}
                  crmDrives={settings.crm?.crmDrives || "Pipeline"}
                  crmTool={settings.crm?.toolInUse || "None"}
                  isJobCosting={settings.jobs?.jobCostingStyle === "JobCosting"}
                  invoiceMethod={settings.customisation?.invoiceMethod || "Lines"}
                  directCostsMode={settings.customisation?.directCostsMode || "Contractors"}
                  revenueFocus={settings.customisation?.revenueFocus || "Revenue"}
                  crmFieldMappings={settings.crm?.fieldMappings || []}
                  productLineMappings={settings.jobs?.productLineMappings || null}
                  leadSourceMappings={settings.jobs?.leadSourceMappings || null}
                  availableCrmHeaders={settings.crm?.availableCrmHeaders || null}
                />
              )}

              {/* ── 7. PULSE (ADMIN ONLY - KEYINFO PORTAL SETTINGS) ─────────── */}
              {effectiveIsAdmin && activeSection === "pulse" && (
                <div>
                  <div style={{ marginBottom: "20px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px" }}>
                    <h3 style={{ margin: "0 0 4px", fontSize: "18px", fontWeight: "700", color: "#0F172A" }}>Pulse portal features</h3>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748B" }}>
                      Configure client-facing navigation menus, chart views, and financial ratios displayed in the Pulse portal.
                    </p>
                  </div>

                  <div style={{ background: "#F8FAFC", borderRadius: "10px", padding: "16px 20px", border: "1px solid #E2E8F0" }}>
                    {renderToggle(
                      "Show staff costs to revenue / income ratio?",
                      settings.pulse?.showStaffCostsRatio === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showStaffCostsRatio: v ? "Yes" : "No" } })),
                      "Controls visibility of the staff costs efficiency ratio card in the client portal.",
                      "KeyInfo!B143",
                      "setting-pulse-showStaffCostsRatio",
                      "pulse.showStaffCostsRatio"
                    )}

                    {renderToggle(
                      "Show cash menu?",
                      settings.pulse?.showCashMenu === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showCashMenu: v ? "Yes" : "No" } })),
                      "Enables access to the rolling cash forecast screen in the client navigation.",
                      "KeyInfo!B144",
                      "setting-pulse-showCashMenu",
                      "pulse.showCashMenu"
                    )}

                    {renderToggle(
                      "Show budget functionality?",
                      settings.pulse?.showBudget === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showBudget: v ? "Yes" : "No" } })),
                      "Enables the annual budget and variance reporting view.",
                      "KeyInfo!B145",
                      "setting-pulse-showBudget",
                      "pulse.showBudget"
                    )}

                    {renderToggle(
                      "Show taxes page?",
                      settings.pulse?.showTaxes === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showTaxes: v ? "Yes" : "No" } })),
                      "Enables the VAT, corporation tax, and HMRC payment schedule screen in Pulse.",
                      null,
                      "setting-pulse-showTaxes",
                      "pulse.showTaxes"
                    )}

                    {renderToggle(
                      "Show cashflow chart?",
                      settings.pulse?.showCashflowChart === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showCashflowChart: v ? "Yes" : "No" } })),
                      "Renders the interactive cashflow chart on the Cash screen.",
                      "KeyInfo!B146",
                      "setting-pulse-showCashflowChart",
                      "pulse.showCashflowChart"
                    )}

                    {renderToggle(
                      "Show 'last 12 months' chart?",
                      settings.pulse?.showLast12MonthsChart === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showLast12MonthsChart: v ? "Yes" : "No" } })),
                      "Displays historical 12-month performance trajectory charts.",
                      "KeyInfo!B147",
                      "setting-pulse-showLast12MonthsChart",
                      "pulse.showLast12MonthsChart"
                    )}

                    {renderToggle(
                      "Show trendlines?",
                      settings.pulse?.showTrendlines === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showTrendlines: v ? "Yes" : "No" } })),
                      "Plots trendline regressions across monthly performance charts.",
                      "KeyInfo!B148",
                      "setting-pulse-showTrendlines",
                      "pulse.showTrendlines"
                    )}

                    {renderToggle(
                      "Lead source, bookings and pipeline analysis",
                      settings.pulse?.showLeadSourceAnalysis === "Yes",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showLeadSourceAnalysis: v ? "Yes" : "No" } })),
                      "Shows the bookings & pipeline analysis screen in Pulse.",
                      null,
                      "setting-pulse-showLeadSourceAnalysis",
                      "pulse.showLeadSourceAnalysis"
                    )}

                    {renderToggle(
                      "Show expansion breakdowns?",
                      settings.pulse?.showExpansionBreakdowns !== "No",
                      (v) => updateSettingsField(prev => ({ ...prev, pulse: { ...prev.pulse, showExpansionBreakdowns: v ? "Yes" : "No" } })),
                      "Allows users to expand performance, budget, variance, and cashflow table rows into detailed breakdowns.",
                      null,
                      "setting-pulse-showExpansionBreakdowns",
                      "pulse.showExpansionBreakdowns"
                    )}
                  </div>
                </div>
              )}

            </div>
          </div>
        </div>
      )}

      {/* ── MODAL: PULL & SELECT BANK ACCOUNTS FROM ACCOUNTING TOOL ─────────── */}
      {showBankModal && (
        <div
          className="client-settings-modal-overlay bank-modal-overlay"
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(15, 23, 42, 0.6)",
            zIndex: 9999,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "20px"
          }}
        >
          <div
            className="client-settings-modal-card bank-modal-card"
            style={{
              background: "#FFFFFF",
              borderRadius: "12px",
              width: "100%",
              maxWidth: "660px",
              maxHeight: "85vh",
              display: "flex",
              flexDirection: "column",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
              overflow: "hidden"
            }}
          >
            {/* Modal Header */}
            <div
              className="bank-modal-header"
              style={{ padding: "16px 20px", borderBottom: "1px solid #E2E8F0", display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}
            >
              <div>
                <h3 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0F172A" }}>
                  {bankModalTarget === "non-cash"
                    ? `Select non-cash bank accounts from ${resolvedAccountingTool || "accounting tool"}`
                    : bankModalTarget === "tax-reserve"
                      ? `Select tax reserve accounts from ${resolvedAccountingTool || "accounting tool"}`
                      : `Select bank accounts from ${resolvedAccountingTool || "accounting tool"}`}
                </h3>
                <p style={{ margin: 0, fontSize: "12px", color: "#64748B" }}>
                  {bankModalTarget === "non-cash"
                    ? "Check accounts (credit cards, loans, non-cash accounts) to track for clearing unreconciled P&L additions. Maximum 6 accounts."
                    : bankModalTarget === "tax-reserve"
                      ? "Check dedicated tax savings accounts to track for tax pot cover and exclude from operating cashflow in Transfers mode. Maximum 6 accounts."
                      : "Check the accounts to include in Pulse. Maximum 10 accounts."}
                </p>
                {effectiveIsAdmin && bankModalTarget !== "tax-reserve" && renderCellRef(bankModalTarget === "non-cash" ? "KeyInfo!H23:I28" : "KeyInfo!H12:I21")}
              </div>
              <button
                type="button"
                onClick={() => setShowBankModal(false)}
                style={{ background: "none", border: "none", fontSize: "18px", color: "#64748B", cursor: "pointer", padding: "0 4px" }}
              >
                ✕
              </button>
            </div>

            {/* Modal Filter & Selection Toolbar */}
            <div
              className="bank-modal-toolbar"
              style={{ padding: "12px 20px", background: "#F8FAFC", borderBottom: "1px solid #E2E8F0", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}
            >
              <DeferredSearchInput
                resetKey={selectedClientName || ""}
                type="text"
                value={bankSearchQuery}
                onChange={(e) => setBankSearchQuery(e.target.value)}
                placeholder="Filter accounts by name, code, currency..."
                showClearButton
                spinnerSize={12}
                spinnerRight="8px"
                style={{
                  flex: 1,
                  padding: "7px 10px",
                  borderRadius: "6px",
                  border: "1px solid #CBD5E1",
                  fontSize: "12px",
                  background: "#FFFFFF",
                  boxSizing: "border-box"
                }}
              />

              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexShrink: 0 }}>
                <span style={{ fontSize: "12px", color: "#64748B", fontWeight: "500" }}>
                  {bankSearchQuery.trim()
                    ? `${filteredModalAccounts.length} of ${combinedModalAccounts.length} accounts`
                    : `${combinedModalAccounts.length} ${combinedModalAccounts.length === 1 ? "account" : "accounts"} available`}
                </span>
                {(() => {
                  const maxLimit = bankModalTarget === "cash" ? 10 : 6;
                  const isOver = tempSelectedBankAccounts.length > maxLimit;
                  const isFull = tempSelectedBankAccounts.length === maxLimit;
                  const themeColor = bankModalTarget === "non-cash"
                    ? "#7C3AED"
                    : bankModalTarget === "tax-reserve"
                      ? "#B45309"
                      : "#0066CC";
                  const themeBg = bankModalTarget === "non-cash"
                    ? "#F5F3FF"
                    : bankModalTarget === "tax-reserve"
                      ? "#FFFBEB"
                      : "#EFF6FF";
                  return (
                    <span style={{
                      fontSize: "12px",
                      fontWeight: "700",
                      color: isOver ? "#DC2626" : (isFull ? "#D97706" : themeColor),
                      background: isOver ? "#FEF2F2" : themeBg,
                      padding: "3px 8px",
                      borderRadius: "6px"
                    }}>
                      {tempSelectedBankAccounts.length} / {maxLimit} selected
                    </span>
                  );
                })()}
                {tempSelectedBankAccounts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setTempSelectedBankAccounts([])}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#64748B",
                      fontSize: "11px",
                      cursor: "pointer",
                      textDecoration: "underline"
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {/* Accounts Checklist Content */}
            <div
              className="bank-modal-body"
              style={{ padding: "12px 20px", overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: "6px" }}
            >
              {filteredModalAccounts.length === 0 ? (
                <div style={{ padding: "30px", textAlign: "center", color: "#64748B", fontSize: "13px" }}>
                  No accounts found matching &quot;{bankSearchQuery}&quot;.
                </div>
              ) : (() => {
                const maxLimit = bankModalTarget === "cash" ? 10 : 6;
                const themeColor = bankModalTarget === "non-cash"
                  ? "#7C3AED"
                  : bankModalTarget === "tax-reserve"
                    ? "#B45309"
                    : "#0066CC";
                const themeBg = bankModalTarget === "non-cash"
                  ? "#F5F3FF"
                  : bankModalTarget === "tax-reserve"
                    ? "#FFFBEB"
                    : "#EFF6FF";
                const themeBadgeBg = bankModalTarget === "non-cash"
                  ? "#EDE9FE"
                  : bankModalTarget === "tax-reserve"
                    ? "#FEF3C7"
                    : "#DBEAFE";

                const makeBucketMatchers = (names = [], details = [], ids = []) => {
                  const nameSet = new Set(names.map(n => normalizeBankKey(n)).filter(Boolean));
                  const idSet = new Set([
                    ...details.map(d => String(d?.id || "").trim().toLowerCase()),
                    ...ids.map(id => String(id || "").trim().toLowerCase()),
                  ].filter(Boolean));
                  return (acc) => {
                    const aid = String(acc?.id || "").trim().toLowerCase();
                    return Boolean((aid && idSet.has(aid)) || nameSet.has(normalizeBankKey(acc?.name)));
                  };
                };

                const inCash = makeBucketMatchers(
                  settings?.accounting?.bankAccounts || [],
                  settings?.accounting?.bankAccountDetails || [],
                  settings?.accounting?.bankAccountIds || []
                );
                const inTaxReserve = makeBucketMatchers(
                  settings?.accounting?.taxReserveBankAccounts || [],
                  settings?.accounting?.taxReserveBankAccountDetails || [],
                  settings?.accounting?.taxReserveBankAccountIds || []
                );
                const inNonCash = makeBucketMatchers(
                  settings?.accounting?.nonCashBankAccounts || [],
                  settings?.accounting?.nonCashBankAccountDetails || [],
                  settings?.accounting?.nonCashBankAccountIds || []
                );

                const isInCurrentSection = (acc) => (
                  bankModalTarget === "cash"
                    ? inCash(acc)
                    : bankModalTarget === "tax-reserve"
                      ? inTaxReserve(acc)
                      : inNonCash(acc)
                );

                const getOtherSectionInfo = (acc) => {
                  if (bankModalTarget !== "cash" && inCash(acc)) {
                    return { label: "In cash", moveLabel: "Move from cash" };
                  }
                  if (bankModalTarget !== "tax-reserve" && inTaxReserve(acc)) {
                    return { label: "In tax reserve", moveLabel: "Move from tax reserve" };
                  }
                  if (bankModalTarget !== "non-cash" && inNonCash(acc)) {
                    return { label: "In non-cash", moveLabel: "Move from non-cash" };
                  }
                  return null;
                };

                const unassignedAccounts = [];
                const selectedInCurrent = [];
                const selectedInOther = [];
                for (const acc of filteredModalAccounts) {
                  const inCurr = isInCurrentSection(acc);
                  const inAny = inCurr || inCash(acc) || inTaxReserve(acc) || inNonCash(acc);
                  if (!inAny) {
                    unassignedAccounts.push(acc);
                  } else if (inCurr) {
                    selectedInCurrent.push(acc);
                  } else {
                    selectedInOther.push(acc);
                  }
                }
                const alreadySelectedAccounts = [...selectedInCurrent, ...selectedInOther];
                const hasAnyBalance = filteredModalAccounts.some(
                  (acc) => acc.status !== "MANUAL" && typeof acc.currentBalance === "number" && Number.isFinite(acc.currentBalance)
                );

                const renderModalAccountRow = (acc) => {
                  const isChecked = tempSelectedBankAccounts.includes(acc.name);
                  const isMaxReached = !isChecked && tempSelectedBankAccounts.length >= maxLimit;
                  const otherInfo = getOtherSectionInfo(acc);
                  const hasBalance = acc.status !== "MANUAL" && typeof acc.currentBalance === "number" && Number.isFinite(acc.currentBalance);

                  return (
                    <div
                      key={acc.id || acc.name}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (!isMaxReached || isChecked) {
                          handleToggleBankAccount(acc.name);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          if (!isMaxReached || isChecked) {
                            handleToggleBankAccount(acc.name);
                          }
                        }
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: "10px 12px",
                        borderRadius: "8px",
                        border: isChecked ? `1.5px solid ${themeColor}` : "1px solid #E2E8F0",
                        background: isChecked ? themeBg : "#FFFFFF",
                        cursor: isMaxReached && !isChecked ? "not-allowed" : "pointer",
                        opacity: isMaxReached && !isChecked ? 0.6 : 1,
                        transition: "all 0.12s ease",
                        userSelect: "none"
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "12px", flex: 1, minWidth: 0 }}>
                        <div
                          style={{
                            width: "20px",
                            height: "20px",
                            borderRadius: "5px",
                            border: isChecked ? `2px solid ${themeColor}` : "2px solid #CBD5E1",
                            background: isChecked ? themeColor : "#FFFFFF",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                            transition: "all 0.15s ease",
                            boxShadow: isChecked ? `0 1px 2px ${themeColor}40` : "none"
                          }}
                        >
                          {isChecked && (
                            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                              <polyline points="2.5 6 5 8.5 9.5 3.5" />
                            </svg>
                          )}
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "baseline", gap: "6px", flexWrap: "wrap" }}>
                            <span style={{ fontSize: "13px", fontWeight: isChecked ? "700" : "500", color: "#0F172A" }}>
                              {acc.name}
                            </span>
                            {acc.status !== "MANUAL" && acc.lastMonthTxnCount !== null && acc.lastMonthTxnCount !== undefined && (
                              <span
                                title={bankLastMonthLabel ? `Transactions in ${bankLastMonthLabel}` : "Transactions last month"}
                                style={{
                                  fontSize: "11px",
                                  fontWeight: acc.lastMonthTxnCount > 0 ? "600" : "500",
                                  color: acc.lastMonthTxnCount > 0 ? "#047857" : "#94A3B8",
                                  whiteSpace: "nowrap"
                                }}
                              >
                                {formatLastMonthTxnLabel(acc.lastMonthTxnCount, acc.lastMonthTxnCountCapped)}
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: "11px", color: "#64748B", marginTop: "2px", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                            {String(acc.status || "").toUpperCase() === "ARCHIVED" && (
                              <span style={{ background: "#FEF3C7", color: "#92400E", border: "1px solid #FDE68A", padding: "1px 6px", borderRadius: "4px", fontWeight: "600" }}>
                                Archived
                              </span>
                            )}
                            {acc.code && <span style={{ background: "#F1F5F9", padding: "1px 6px", borderRadius: "4px", color: "#334155" }}>Code: {acc.code}</span>}
                            {acc.accountNumber && <span>Acct: ••••{acc.accountNumber.slice(-4)}</span>}
                            {acc.currency && <span style={{ background: "#E0E7FF", color: "#3730A3", padding: "1px 5px", borderRadius: "4px", fontWeight: "600" }}>{acc.currency}</span>}
                            {(acc.accountType?.toLowerCase() === "credit card" || acc.type === "CREDIT_CARD") && (
                              <span style={{ background: "#FDF4FF", color: "#86198F", border: "1px solid #F0ABFC", padding: "1px 6px", borderRadius: "4px", fontWeight: "600" }}>
                                Credit card
                              </span>
                            )}
                            {acc.accountType && acc.accountType.toLowerCase() !== "bank" && acc.accountType.toLowerCase() !== "credit card" && (
                              <span style={{ background: "#F8FAFC", color: "#475569", border: "1px solid #E2E8F0", padding: "1px 6px", borderRadius: "4px" }}>
                                {acc.accountType}
                              </span>
                            )}
                            {acc.subType && acc.subType.toLowerCase() !== "creditcard" && <span>{acc.subType}</span>}
                          </div>
                        </div>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "10px", flexShrink: 0, marginLeft: "12px" }}>
                        {isChecked && otherInfo ? (
                          <span style={{ fontSize: "11px", fontWeight: "700", color: "#92400E", background: "#FEF3C7", border: "1px solid #FDE68A", padding: "2px 8px", borderRadius: "10px", whiteSpace: "nowrap", flexShrink: 0 }}>
                            {otherInfo.moveLabel}
                          </span>
                        ) : isChecked ? (
                          <span style={{ fontSize: "11px", fontWeight: "700", color: themeColor, background: themeBadgeBg, padding: "2px 8px", borderRadius: "10px", whiteSpace: "nowrap", flexShrink: 0 }}>
                            ✓ Included
                          </span>
                        ) : otherInfo ? (
                          <span style={{ fontSize: "11px", fontWeight: "600", color: "#475569", background: "#F1F5F9", border: "1px solid #E2E8F0", padding: "2px 8px", borderRadius: "10px", whiteSpace: "nowrap", flexShrink: 0 }}>
                            {otherInfo.label}
                          </span>
                        ) : null}
                        {hasAnyBalance && (
                          <div
                            style={{ width: "118px", flexShrink: 0, textAlign: "right" }}
                            title={hasBalance ? (acc.balanceSource === "statement" ? "Current bank statement balance" : "Current accounting balance") : undefined}
                          >
                            {hasBalance && (
                              <>
                                <div
                                  style={{
                                    fontSize: "13px",
                                    fontWeight: "700",
                                    fontVariantNumeric: "tabular-nums",
                                    color: acc.currentBalance < -0.005 ? "#DC2626" : Math.abs(acc.currentBalance) < 0.005 ? "#94A3B8" : "#0F172A",
                                    whiteSpace: "nowrap"
                                  }}
                                >
                                  {formatBankAccountBalance(acc.currentBalance, acc.currency)}
                                </div>
                                <div style={{ fontSize: "10px", color: "#64748B", lineHeight: 1.2, whiteSpace: "nowrap" }}>
                                  Current balance
                                </div>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                };

                return (
                  <>
                    {unassignedAccounts.length > 0 && (
                      <>
                        {alreadySelectedAccounts.length > 0 && (
                          <div style={{ fontSize: "11px", fontWeight: "700", color: "#475569", padding: "2px 2px 0" }}>
                            Available accounts ({unassignedAccounts.length})
                          </div>
                        )}
                        {unassignedAccounts.map(renderModalAccountRow)}
                      </>
                    )}
                    {alreadySelectedAccounts.length > 0 && (
                      <>
                        <div
                          style={{
                            marginTop: unassignedAccounts.length > 0 ? "12px" : "0",
                            paddingTop: unassignedAccounts.length > 0 ? "12px" : "0",
                            borderTop: unassignedAccounts.length > 0 ? "1px solid #E2E8F0" : "none"
                          }}
                        >
                          <div style={{ fontSize: "11px", fontWeight: "700", color: "#334155" }}>
                            Already selected ({alreadySelectedAccounts.length})
                          </div>
                          <div style={{ fontSize: "11px", color: "#64748B", marginTop: "2px" }}>
                            Accounts currently assigned to a section. Selecting an account from another section will move it here when applied.
                          </div>
                        </div>
                        {alreadySelectedAccounts.map(renderModalAccountRow)}
                      </>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Modal Footer */}
            <div
              className="client-settings-modal-actions bank-modal-footer"
              style={{ padding: "14px 20px", borderTop: "1px solid #E2E8F0", background: "#F8FAFC", display: "flex", justifyContent: "space-between", alignItems: "center" }}
            >
              <button
                type="button"
                onClick={() => setShowBankModal(false)}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #CBD5E1",
                  background: "#FFFFFF",
                  color: "#475569",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>

              {(() => {
                const maxLimit = bankModalTarget === "cash" ? 10 : 6;
                const isOver = tempSelectedBankAccounts.length > maxLimit;
                const themeBtnColor = bankModalTarget === "non-cash"
                  ? "#7C3AED"
                  : bankModalTarget === "tax-reserve"
                    ? "#B45309"
                    : "#0066CC";
                return (
                  <button
                    type="button"
                    onClick={handleApplyBankSelection}
                    disabled={isOver}
                    style={{
                      padding: "7px 16px",
                      borderRadius: "6px",
                      border: "none",
                      background: isOver ? "#94A3B8" : themeBtnColor,
                      color: "#FFFFFF",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: isOver ? "not-allowed" : "pointer"
                    }}
                  >
                    Apply selection ({tempSelectedBankAccounts.length} accounts)
                  </button>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* ── RESPONSIVE STYLES ──────────────────────────────────────────────── */}
      <style jsx>{`
        .client-settings-bank-row,
        .client-settings-mapping-row {
          display: flex;
          align-items: center;
          gap: 8px;
          margin-bottom: 8px;
        }
        .mobile-table-scroll-hint {
          display: none;
        }
        .client-settings-modal-overlay {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
          background: rgba(15, 23, 42, 0.6);
          z-index: 9999;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 16px;
        }
        .client-settings-modal-card {
          background: #FFFFFF;
          border-radius: 12px;
          width: 100%;
          max-width: 480px;
          box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.2);
          overflow: hidden;
        }
        .client-settings-modal-actions {
          display: flex;
          gap: 8px;
        }

        @media (max-width: 768px) {
          .mobile-table-scroll-hint {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: 11px;
            color: #64748B;
            margin-bottom: 6px;
            font-weight: 500;
          }
        }

        @media (max-width: 640px) {
          .client-settings-bank-row,
          .client-settings-mapping-row {
            flex-direction: column;
            align-items: stretch;
            gap: 8px;
            padding: 10px;
            background: #FFFFFF;
            border: 1px solid #E2E8F0;
            border-radius: 8px;
            margin-bottom: 10px;
          }
          .bank-row-actions,
          .mapping-row-actions {
            display: flex;
            gap: 6px;
            align-items: center;
            justify-content: flex-end;
          }
          .bank-modal-card {
            max-height: 92vh !important;
            border-radius: 10px !important;
          }
          .bank-modal-header {
            padding: 14px 14px 10px !important;
          }
          .bank-modal-toolbar {
            padding: 10px 14px !important;
            flex-direction: column !important;
            align-items: stretch !important;
            gap: 8px !important;
          }
          .bank-modal-body {
            padding: 10px 14px !important;
          }
          .bank-modal-footer {
            padding: 12px 14px !important;
            flex-direction: column-reverse !important;
            gap: 8px !important;
          }
          .bank-modal-footer button {
            width: 100% !important;
            padding: 9px 14px !important;
            text-align: center;
          }
          .client-settings-modal-actions {
            flex-direction: column-reverse !important;
            gap: 8px !important;
          }
          .client-settings-modal-actions button {
            width: 100% !important;
          }
        }
      `}</style>
    </div>
  );
}
