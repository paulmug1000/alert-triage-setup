import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/router";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import EditClientSelector from "./EditClientSelector";
import HelpTooltip from "./HelpTooltip";
import { AUTOMATION_FREQUENCY_OPTIONS, getCrmDisplayName, sanitizeSpreadsheetTerms, toSheetDateFormat } from "../utils/helpers";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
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
import { ClientSettingsTabsSection } from "./setup/ClientSettingsTabsSection";
import { normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore";
import { toast, dismissToast } from "../utils/toastManager";
import DepreciationTreatmentPanel from "./expenses/DepreciationTreatmentPanel";

const SECTIONS = [
  { id: "main", label: "Main", icon: "", adminOnly: true },
  { id: "customisation", label: "Customisation", icon: "" },
  { id: "accounting", label: "Accounting", icon: "" },
  { id: "crm", label: "CRM", icon: "" },
  { id: "jobs", label: "Jobs", icon: "" },
  { id: "automation", label: "Automations", icon: "", adminOnly: true },
  { id: "pulse", label: "Pulse portal", icon: "", adminOnly: true }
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
const INVOICE_METHOD_OPTIONS = ["Whole"];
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

const PROFIT_SHARE_ACCRUE_OPTIONS = ["None", "Monthly"];
const PROFIT_SHARE_PAYMENT_OPTIONS = [
  "None",
  "YearlyM12",
  "YearlyM13",
  "YearlyM14",
  "YearlyM15",
  "YearlyM16"
];

const ACCOUNTING_TOOL_OPTIONS = ["None", "Xero", "Quickbooks", "FreeAgent", "Sage"];

const CRM_TOOL_OPTIONS = [
  "None",
  "Airtable",
  "Asana",
  "Attio",
  "ClickUp",
  "Close",
  "Capsule",
  "Pipedrive",
  "Monday",
  "Notion",
  "Google Sheet",
  "HubSpot",
  "Excel",
  "Zoho"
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

const CRM_PULSE_FIELDS = [
  { key: "client", label: "Client", colLetter: "A", crmColLetter: "AB", defaultFormat: "Other", formatOptions: ["Other", "String"] },
  { key: "job", label: "Job", colLetter: "B", crmColLetter: "AC", defaultFormat: "", formatOptions: [] },
  { key: "projectCode", label: "Project code", colLetter: "C", crmColLetter: "AD", defaultFormat: "", formatOptions: [] },
  { key: "revenue", label: "Revenue", colLetter: "D", crmColLetter: "AE", defaultFormat: "Actual", formatOptions: ["Actual", "Strip value"] },
  { key: "directCosts", label: "Direct costs", colLetter: "E", crmColLetter: "AF", defaultFormat: "", formatOptions: [] },
  { key: "directContractorCosts", label: "Direct contractor costs", colLetter: "K", crmColLetter: "AF", defaultFormat: "", formatOptions: [] },
  { key: "directPassthroughCosts", label: "Direct pass-through costs", colLetter: "Q", crmColLetter: "AF", defaultFormat: "", formatOptions: [] },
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
  const effectiveIsAdmin = Boolean(!user?.isReadOnly && (isAdmin || user?.isAdmin || user?.role === "Admin"));
  const isReadOnly = Boolean(user?.isReadOnly);
  const cleanErrMsg = useCallback(
    (msg) => (effectiveIsAdmin ? String(msg || "") : sanitizeSpreadsheetTerms(String(msg || ""))),
    [effectiveIsAdmin]
  );
  const isSysAdmin = effectiveIsAdmin;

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
  const bankModalViewport = useMobileVisualViewport(Boolean(showBankModal));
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

  const settingsReqSeqRef = useRef(0);
  const settingsAbortRef = useRef(null);
  const crmPreviewReqSeqRef = useRef(0);
  const crmPreviewAbortRef = useRef(null);

  useEffect(() => () => {
    if (settingsAbortRef.current) settingsAbortRef.current.abort();
    if (crmPreviewAbortRef.current) crmPreviewAbortRef.current.abort();
  }, []);

  // Lazily fetch heavy CRM raw rows & preview job tables when opening CRM or Jobs sections
  const fetchCrmPreview = useCallback(async (bypassCache = false) => {
    const client = activeClientObjRef.current;
    if (!client?.clientName || !client?.clientId) return;

    const targetClientName = client.clientName;
    const seq = ++crmPreviewReqSeqRef.current;
    if (crmPreviewAbortRef.current) crmPreviewAbortRef.current.abort();
    const controller = new AbortController();
    crmPreviewAbortRef.current = controller;
    setCrmPreviewLoading(true);
    setCrmPreviewError("");

    try {
      const q = new URLSearchParams({
        clientName: targetClientName,
        clientId: client.clientId,
        mode: "crm_preview",
        bypassCache: bypassCache ? "true" : "false"
      });

      const res = await fetch(`/api/client-settings?${q.toString()}`, { signal: controller.signal });
      const data = await res.json();

      if (crmPreviewReqSeqRef.current !== seq || activeClientObjRef.current?.clientName !== targetClientName) return;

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
      if (err?.name === "AbortError") return;
      if (crmPreviewReqSeqRef.current === seq && activeClientObjRef.current?.clientName === targetClientName) {
        const msg = "Error loading CRM preview: " + err.message;
        setCrmPreviewError(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    } finally {
      if (crmPreviewReqSeqRef.current === seq && activeClientObjRef.current?.clientName === targetClientName) {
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
    const seq = ++settingsReqSeqRef.current;
    if (settingsAbortRef.current) settingsAbortRef.current.abort();
    const controller = new AbortController();
    settingsAbortRef.current = controller;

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

      const res = await fetch(`/api/client-settings?${q.toString()}`, { signal: controller.signal });
      const data = await res.json();

      if (settingsReqSeqRef.current !== seq || activeClientObjRef.current?.clientName !== targetClientName) return;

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
      if (err?.name === "AbortError") return;
      if (settingsReqSeqRef.current === seq && activeClientObjRef.current?.clientName === targetClientName) {
        const msg = "Error: " + err.message;
        setErrorMsg(effectiveIsAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    } finally {
      if (settingsReqSeqRef.current === seq && activeClientObjRef.current?.clientName === targetClientName) {
        setLoading(false);
      }
    }
  }, [fetchCrmPreview, effectiveIsAdmin, isSysAdmin]);

  // Initial load on client change - only load when client is actively selected and not yet loaded
  useEffect(() => {
    if (!selectedClientName) {
      settingsReqSeqRef.current += 1;
      crmPreviewReqSeqRef.current += 1;
      if (settingsAbortRef.current) settingsAbortRef.current.abort();
      if (crmPreviewAbortRef.current) crmPreviewAbortRef.current.abort();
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
    if (isReadOnly) return false;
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
        if (settingsToSave?.accounting || settingsToSave?.crm || settingsToSave?.customisation || settingsToSave?.main || settingsToSave?.jobs) {
          onClientsChanged?.();
        }
        if (Array.isArray(data.warnings) && data.warnings.length > 0) {
          const warnMsg = data.warnings.join(" ");
          toast.warning(effectiveIsAdmin ? warnMsg : sanitizeSpreadsheetTerms(warnMsg), {
            id: "client-settings-save-warn",
            duration: 6000,
          });
        } else {
          toast.success(
            effectiveIsAdmin ? "All settings saved successfully to sheets and cache" : "All settings saved successfully",
            { id: "client-settings-save", duration: 4000 }
          );
        }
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
    if (!effectiveIsAdmin) return;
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

  const handlePullCrmData = async (forceOverwrite = false) => {
    if (isReadOnly) return;
    if (!settings || !activeClientObj?.clientId) return;
    const isForce = forceOverwrite === true;
    setPullingCrm(true);
    dismissToast("client-settings-crm-test");

    try {
      const res = await fetch("/api/client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "pull_crm_data",
          clientName: selectedClientName,
          clientId: activeClientObj.clientId,
          ...(isForce ? { forceOverwrite: true } : {}),
        })
      });

      const data = await res.json();
      if (!data.success) {
        if (data.blocked && Boolean(user?.isAdmin || user?.role === "Admin") && !isForce) {
          const incomingCount = data.blockInfo?.incomingCount;
          const incomingPhrase =
            typeof incomingCount === "number"
              ? `${incomingCount} incoming ${incomingCount === 1 ? "row" : "rows"}`
              : "incoming rows";
          const cleanErr = String(data.error || "CRM pull paused by safety guard").trim().replace(/[.?!]+$/, "");
          const toolLabel = getCrmDisplayName(data.crmTool) || data.crmTool || "this CRM";
          const ok = window.confirm(
            `${cleanErr}.\n\nForce overwrite existing CRM data with the ${incomingPhrase} from ${toolLabel}?`
          );
          if (ok) {
            return await handlePullCrmData(true);
          }
          toast.warning(data.error || "CRM pull paused by safety guard.", {
            id: "client-settings-crm-test",
            duration: 7000,
          });
          return;
        }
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
      toast.error(cleanErrMsg(err.message || "Failed to pull CRM data"), { id: "client-settings-crm-test" });
    } finally {
      setPullingCrm(false);
    }
  };

  const handleTestCrmMappings = async () => {
    if (isReadOnly) return;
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
      toast.error(cleanErrMsg(err.message || "Failed to test CRM mappings"), { id: "client-settings-crm-test" });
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
      toast.error(cleanErrMsg("Error checking CRM statuses: " + (err.message || String(err))), {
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
      toast.error(cleanErrMsg("Failed to check CRM product lines: " + (err.message || String(err))), {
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
      toast.error(cleanErrMsg("Failed to check CRM lead sources: " + (err.message || String(err))), {
        id: "client-settings-crm-lead-sources",
      });
    } finally {
      setCheckingLeadSources(false);
    }
  };

  const handleFetchChartOfAccounts = async () => {
    if (isReadOnly) return;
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
      toast.error(cleanErrMsg("Failed to fetch chart of accounts: " + (err.message || String(err))), {
        id: "client-settings-coa",
      });
    } finally {
      setFetchingCoa(false);
    }
  };

  const handlePullFreshPL = async () => {
    if (isReadOnly) return;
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
      toast.error(cleanErrMsg("Failed to pull P&L: " + (err.message || String(err))), {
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
          {max >= 500
            ? `${active.length} ${active.length === 1 ? "category" : "categories"} selected`
            : `${active.length} / ${max} slots used`}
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
              disabled={Boolean(user?.isReadOnly) || !selectedClientName || !isDirty || saving || loading}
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
          padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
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
                !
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
                disabled={modalSaving || isReadOnly}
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

          <style>{`
            @media (max-width: 768px) {
              .client-settings-two-col-grid {
                grid-template-columns: minmax(0, 1fr) !important;
              }
            }
          `}</style>
          <div className="client-settings-two-col-grid" style={{ display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: "20px", alignItems: "start" }}>
            {/* Left Navigation Sidebar */}
            <div style={{
              minWidth: 0,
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
                      {s.icon ? <span>{s.icon}</span> : null}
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

              <ClientSettingsTabsSection ctx={{
                activeSection,
                adminSettingNotes,
                allAvailableLeadSources,
                allClients,
                availableProductLines,
                bankAccountsError,
                bankModalTarget,
                checkingLeadSources,
                checkingProductLines,
                checkingStatuses,
                crmPreviewError,
                crmPreviewLoading,
                crmRawHeaderIndexMap,
                displayedConfirmedJobs,
                displayedMappedJobs,
                displayedPipelineJobs,
                effectiveIsAdmin,
                fetchingBankAccounts,
                fetchingCoa,
                handleAddManualBankAccount,
                handleAddManualNonCashBankAccount,
                handleAddManualTaxReserveBankAccount,
                handleCheckCrmLeadSources,
                handleCheckCrmProductLines,
                handleCheckCrmStatuses,
                handleFetchBankAccounts,
                handleFetchChartOfAccounts,
                handleMoveBankAccount,
                handleMoveNonCashBankAccount,
                handleMoveTaxReserveBankAccount,
                handlePullCrmData,
                handlePullFreshPL,
                handleRemoveBankAccount,
                handleRemoveNonCashBankAccount,
                handleRemoveTaxReserveBankAccount,
                handleResetKpi,
                handleTestCrmMappings,
                handleUpdateBankAccountName,
                handleUpdateNonCashBankAccountName,
                handleUpdateTaxReserveBankAccountName,
                highlightedSettingId,
                isSysAdmin,
                knownCrmLeadSources,
                knownCrmProductLines,
                knownCrmStatuses,
                loading,
                managedClient,
                newManualAccountName,
                newManualNonCashAccountName,
                newManualTaxReserveAccountName,
                openReanchorSignal,
                previewJobTab,
                pullingCrm,
                pullingPl,
                remainingPlCategories,
                renderAdminNote,
                renderCellRef,
                renderProgressiveDropdowns,
                renderProgressiveInputs,
                renderToggle,
                saving,
                selectedClientName,
                setBankAccountsError,
                setCrmPreviewError,
                setNewManualAccountName,
                setNewManualNonCashAccountName,
                setNewManualTaxReserveAccountName,
                setOpenReanchorSignal,
                setPreviewJobTab,
                setSettings,
                setShowClientSecret,
                settingHighlightStyle,
                settings,
                showCellRefs,
                showClientSecret,
                testingCrm,
                updateSettingsField,
                usedPlCategoriesSet,
                user,
              }} />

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
            inset: 0,
            ...(bankModalViewport ? { top: `${bankModalViewport.offsetTop}px`, height: `${bankModalViewport.height}px`, bottom: "auto" } : {}),
            background: "rgba(15, 23, 42, 0.6)",
            zIndex: 9999,
            display: "flex",
            alignItems: bankModalViewport ? "stretch" : "center",
            justifyContent: "center",
            padding: getSafeAreaOverlayPadding(bankModalViewport, 8, 20), boxSizing: "border-box"
          }}
        >
          <div
            className="client-settings-modal-card bank-modal-card"
            onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
            style={{
              background: "#FFFFFF",
              borderRadius: "12px",
              width: "100%",
              maxWidth: "660px",
              maxHeight: bankModalViewport ? "100%" : "min(85vh, 100%)",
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
      <style jsx global>{`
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
          padding: calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px));
          box-sizing: border-box;
        }
        .client-settings-modal-card {
          background: #FFFFFF;
          border-radius: 12px;
          width: 100%;
          max-width: 480px;
          max-height: 100%;
          box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.2);
          overflow-y: auto;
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
            max-height: min(92dvh, 100%) !important;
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


export { ACCOUNTING_TOOL_OPTIONS, CONTRACTORS_HANDLING_OPTIONS, CRM_COMMISSION_FIELDS, CRM_DRIVES_OPTIONS, CRM_PULSE_FIELDS, CRM_START_DATE_RULES, CRM_TOOL_OPTIONS, CURRENCY_SYMBOL_OPTIONS, ChipInput, DIRECT_COSTS_MODE_OPTIONS, HOURS_PER_WORKDAY_OPTIONS, INVOICE_METHOD_OPTIONS, MOVE_CRM_DATES_OPTIONS, PAYE_CYCLE_OPTIONS, PRIMARY_CURRENCY_OPTIONS, PROFIT_SHARE_ACCRUE_OPTIONS, PROFIT_SHARE_PAYMENT_OPTIONS, PROJECT_DATE_ADJUST_OPTIONS, RETAINER_DATES_OPTIONS, RETAINER_DUR_OPTIONS, REVENUE_FOCUS_OPTIONS, REVENUE_SPREAD_OPTIONS, TAX_PAYMENT_METHOD_OPTIONS, THOUSANDS_SEPARATOR_OPTIONS, VAT_PAYMENT_SCHEME_OPTIONS, VAT_QUARTERS_OPTIONS, YES_NO_OPTIONS, formatDefaultCommissionTermsPreview };
