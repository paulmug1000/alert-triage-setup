import React, { useEffect, useRef } from "react";
import {
  isPlaceholderInvoice,
  isDraftInvoice,
  isPlaceholderExpense,
  isDraftExpense,
  formatInvoiceRefForDisplay,
  computeInclusiveRetainerMonths,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  isValidCalendarIsoDate,
  MIN_INPUT_DATE,
  MAX_INPUT_DATE,
} from "../utils/helpers";
import { getJobInvoiceItems, getJobExpenseItems } from "../utils/jobItemsHelpers";
export { getJobInvoiceItems, getJobExpenseItems };

const SHEET_DATE_TS_CACHE = new Map();
const SHEET_MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

export const parseSheetDateToTs = (dStr) => {
  if (!dStr) return null;
  if (isNoEndDateSentinel(dStr)) return new Date(2050, 11, 31).getTime();
  if (dStr instanceof Date) return isNaN(dStr.getTime()) ? null : dStr.getTime();
  const s = String(dStr).trim();
  if (!s) return null;

  if (SHEET_DATE_TS_CACHE.has(s)) {
    return SHEET_DATE_TS_CACHE.get(s);
  }

  let ts = null;

  // 1. ISO format: YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mIdx = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    const d = new Date(yr, mIdx, day);
    ts = isNaN(d.getTime()) ? null : d.getTime();
  } else {
    // 2. DD-Mon-YY or DD-Mon-YYYY
    const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
    if (m) {
      const mIdx = SHEET_MONTHS_MAP[m[2].toLowerCase()];
      if (mIdx !== undefined) {
        let yr = parseInt(m[3], 10);
        if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
        const d = new Date(yr, mIdx, parseInt(m[1], 10));
        ts = isNaN(d.getTime()) ? null : d.getTime();
      }
    } else {
      // 3. Mon-YY or Mon-YYYY
      const myMatch = s.match(/^([A-Za-z]{3})[-/\s](\d{2,4})$/);
      if (myMatch) {
        const mIdx = SHEET_MONTHS_MAP[myMatch[1].toLowerCase()];
        if (mIdx !== undefined) {
          let yr = parseInt(myMatch[2], 10);
          if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
          const d = new Date(yr, mIdx, 1);
          ts = isNaN(d.getTime()) ? null : d.getTime();
        }
      } else {
        // 4. DD/MM/YYYY, DD-MM-YYYY, or DD.MM.YYYY
        const slashMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
        if (slashMatch) {
          let yr = parseInt(slashMatch[3], 10);
          if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
          const d = new Date(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
          ts = isNaN(d.getTime()) ? null : d.getTime();
        } else {
          const d = new Date(s);
          ts = isNaN(d.getTime()) ? null : d.getTime();
        }
      }
    }
  }

  if (SHEET_DATE_TS_CACHE.size > 5000) {
    SHEET_DATE_TS_CACHE.clear();
  }
  SHEET_DATE_TS_CACHE.set(s, ts);
  return ts;
};

export const parseSheetDate = (dStr) => {
  if (!dStr) return null;
  if (dStr instanceof Date) return isNaN(dStr.getTime()) ? null : dStr;
  const ts = parseSheetDateToTs(dStr);
  return ts === null ? null : new Date(ts);
};

export const addMonths = (baseDate, n) => {
  if (!baseDate) return null;
  const targetMonth = baseDate.getMonth() + n;
  const targetYear = baseDate.getFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const day = baseDate.getDate();
  const maxDays = new Date(targetYear, normalizedMonth + 1, 0).getDate();
  return new Date(targetYear, normalizedMonth, Math.min(day, maxDays));
};

export const toInputDateFormat = (dStr) => {
  if (!dStr) return "";
  if (isNoEndDateSentinel(dStr)) return "";
  const d = parseSheetDate(dStr);
  if (!d) return "";
  const y = d.getFullYear();
  if (y < 1900 || y > 2099) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${String(y).padStart(4, "0")}-${m}-${day}`;
};

export const toSheetDateFormat = (dStr) => {
  if (!dStr) return "";
  if (isNoEndDateSentinel(dStr)) return NO_END_DATE_SHEET_VALUE;
  const d = parseSheetDate(dStr);
  if (!d) return String(dStr).trim();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = d.getDate();
  const mmm = months[d.getMonth()];
  const yy = String(d.getFullYear()).slice(-2);
  return `${day}-${mmm}-${yy}`;
};

export const formatCurrency = (val) => {
  const s = String(val || "").trim();
  if (!s) return "";
  const hasSymbol = /^[£$€]/.test(s);
  const symbol = hasSymbol ? s.charAt(0) : "£";
  const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
  if (isNaN(num)) return s;
  return symbol + num.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export const parseLikelihoodValue = (val) => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim().replace(/[%,\s]/g, "");
  if (!s) return null;
  const num = parseFloat(s);
  if (isNaN(num)) return null;
  if (num > 0 && num <= 1 && String(val).includes(".")) {
    return num * 100;
  }
  return num;
};

// Resilient inline date input for spreadsheet grid:
// Does NOT wipe existing segments to "dd/yy" when a user is editing/typing in Chromium
export const JobDateInput = ({
  value,
  onChange,
  onKeyDown = undefined,
  isDirty = false,
  style = {},
  defaultBorder = "1px solid transparent",
  dirtyBorder = "1px solid #f59e0b",
  focusBorder = "1px solid #3b82f6",
  defaultBg = "transparent",
  focusBg = "#ffffff",
  title = undefined,
  disabled = false,
  readOnly = false,
  min = undefined,
  max = undefined,
  ...rest
}) => {
  const inputRef = React.useRef(null);
  const isFocusedRef = React.useRef(false);
  const isCancelledRef = React.useRef(false);
  const isoValue = React.useMemo(() => toInputDateFormat(value), [value]);
  const effectiveMin = React.useMemo(() => {
    const parsed = min ? toInputDateFormat(min) : "";
    return parsed && isValidCalendarIsoDate(parsed) ? parsed : MIN_INPUT_DATE;
  }, [min]);
  const effectiveMax = React.useMemo(() => {
    const parsed = max ? toInputDateFormat(max) : "";
    return parsed && isValidCalendarIsoDate(parsed) ? parsed : MAX_INPUT_DATE;
  }, [max]);

  React.useEffect(() => {
    if (inputRef.current && !isFocusedRef.current) {
      inputRef.current.value = isoValue;
    }
  }, [isoValue]);

  const handleChange = (e) => {
    const newVal = e.target.value;
    if (newVal === "") {
      if (!e.target.validity?.badInput) {
        onChange("");
      }
      return;
    }
    if (isValidCalendarIsoDate(newVal)) {
      onChange(newVal);
    }
  };

  const handleFocus = () => {
    if (disabled || readOnly) return;
    isFocusedRef.current = true;
    if (inputRef.current) {
      inputRef.current.style.background = focusBg;
      inputRef.current.style.borderColor = focusBorder.replace(/^1px solid\s*/, "");
    }
  };

  const handleBlur = (e) => {
    isFocusedRef.current = false;
    if (inputRef.current) {
      inputRef.current.style.background = defaultBg;
      inputRef.current.style.borderColor = isDirty ? "#f59e0b" : (defaultBorder.includes("transparent") ? "transparent" : "#cbd5e1");
    }

    if (isCancelledRef.current) {
      isCancelledRef.current = false;
      if (inputRef.current) {
        inputRef.current.value = isoValue;
      }
      return;
    }

    const finalVal = inputRef.current ? inputRef.current.value : e.target.value;
    if (e.target.validity?.badInput || (finalVal && !isValidCalendarIsoDate(finalVal))) {
      if (inputRef.current) {
        inputRef.current.value = isoValue;
      }
      return;
    }
    if (finalVal !== isoValue) {
      onChange(finalVal);
    }
  };

  const handleKeyDownInternal = (e) => {
    if (e.key === "Escape") {
      isCancelledRef.current = true;
    }
    if (onKeyDown) onKeyDown(e);
  };

  const currentBorder = isDirty ? dirtyBorder : defaultBorder;

  return (
    <input
      ref={inputRef}
      type="date"
      min={effectiveMin}
      max={effectiveMax}
      defaultValue={isoValue}
      onChange={handleChange}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDownInternal}
      title={title}
      disabled={disabled}
      readOnly={readOnly}
      {...rest}
      style={{
        padding: "3px 4px",
        borderRadius: "5px",
        border: currentBorder,
        background: defaultBg,
        fontSize: "12px",
        color: "#334155",
        outline: "none",
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
        ...style
      }}
    />
  );
};

export const getStatusPill = (status) => {
  const s = String(status || "").trim();
  const lower = s.toLowerCase();
  if (lower === "paid") return { backgroundColor: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  if (lower === "draft") return { backgroundColor: "#ffedd5", color: "#9a3412", border: "1px solid #fed7aa" };
  if (lower === "sent" || lower === "received") return { backgroundColor: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
  if (lower.includes("part-paid") || lower.includes("part paid") || lower.includes("partpaid")) {
    return { backgroundColor: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" };
  }
  return { backgroundColor: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
};

export const JOB_SEARCH_SCOPES = [
  { id: "all", label: "All fields", placeholder: "Search jobs by client, job name, project code, invoice, or direct cost..." },
  { id: "core", label: "Client & job", placeholder: "Search by client name, job name, project code, product line, or note..." },
  { id: "invoices", label: "Invoices", placeholder: "Search by invoice number, status, amount, date, or note..." },
  { id: "expenses", label: "Direct costs", placeholder: "Search by direct cost description, ID, status, amount, date, or note..." },
];

const DRAFT_CORE_SEARCH_FIELDS = [
  "client",
  "jobName",
  "projectCode",
  "prodLine",
  "leadSrc",
  "projectRetainer",
  "startDate",
  "endDate",
  "revenue",
  "directCosts",
  "rechargedExpenses",
  "likelihood",
  "note",
];

const JOB_SEARCH_INDEX_CACHE = new WeakMap();

const getJobSearchIndex = (job) => {
  if (!job || typeof job !== "object") {
    return {
      primaryClient: "",
      primaryJobName: "",
      primaryProjectCode: "",
      client: "",
      jobName: "",
      projectCode: "",
      meta: "",
      invoices: "",
      expenses: "",
      core: "",
      all: "",
      invoiceRefs: [],
      expenseTitles: [],
    };
  }
  const cached = JOB_SEARCH_INDEX_CACHE.get(job);
  if (cached !== undefined) return cached;

  const clientParts = [];
  const jobNameParts = [];
  const projectCodeParts = [];
  const metaParts = [];
  const invoiceParts = [];
  const expenseParts = [];
  const invoiceRefs = [];
  const expenseTitles = [];

  const addTo = (arr, val) => {
    if (val !== null && val !== undefined) {
      const s = String(val).trim();
      if (s) arr.push(s.toLowerCase());
    }
  };

  addTo(clientParts, job.client);
  addTo(jobNameParts, job.jobName);
  addTo(projectCodeParts, job.projectCode);
  addTo(metaParts, job.note);

  if (Array.isArray(job.rows)) {
    job.rows.forEach((r) => {
      if (!r) return;
      addTo(clientParts, r.client);
      addTo(jobNameParts, r.jobName);
      addTo(projectCodeParts, r.projectCode);
      addTo(metaParts, r.note);
      addTo(metaParts, r.prodLine);
      addTo(metaParts, r.leadSrc);
      addTo(metaParts, r.projectRetainer);
      addTo(metaParts, r.startDate);
      if (isNoEndDateSentinel(r.endDate)) {
        addTo(metaParts, "no end date");
      } else {
        addTo(metaParts, r.endDate);
      }
      addTo(metaParts, r.revenue);
      addTo(metaParts, r.directCosts);
      addTo(metaParts, r.rechargedExpenses);
      addTo(metaParts, r.likelihood);

      if (Array.isArray(r.invoiceSlots)) {
        r.invoiceSlots.forEach((inv) => {
          if (!inv) return;
          addTo(invoiceParts, inv.ref);
          if (inv.ref && String(inv.ref).trim()) {
            const rawRefStr = String(inv.ref).trim();
            invoiceRefs.push(rawRefStr.toLowerCase());
            const stripped = formatInvoiceRefForDisplay(rawRefStr, "StripPre");
            if (stripped && stripped !== rawRefStr) {
              addTo(invoiceParts, stripped);
              invoiceRefs.push(stripped.toLowerCase());
            }
            if (/^\d+$/.test(stripped)) {
              const noZero = stripped.replace(/^0+(?=\d)/, "");
              if (noZero && noZero !== stripped) {
                addTo(invoiceParts, noZero);
                invoiceRefs.push(noZero.toLowerCase());
              }
            }
            const r4 = formatInvoiceRefForDisplay(rawRefStr, "Right4");
            if (r4 && r4 !== rawRefStr && r4 !== stripped) {
              addTo(invoiceParts, r4);
              invoiceRefs.push(r4.toLowerCase());
            }
          }
          addTo(invoiceParts, inv.amount);
          addTo(invoiceParts, inv.status);
          addTo(invoiceParts, inv.sentDate);
          if (inv.sentDate) {
            addTo(invoiceParts, toSheetDateFormat(inv.sentDate));
          }
          addTo(invoiceParts, inv.note);
        });
      }

      if (Array.isArray(r.expenseSlots)) {
        r.expenseSlots.forEach((exp) => {
          if (!exp) return;
          addTo(expenseParts, exp.description);
          addTo(expenseParts, exp.transactionId);
          if (exp.description && String(exp.description).trim()) {
            expenseTitles.push(String(exp.description).trim().toLowerCase());
          }
          if (exp.transactionId && String(exp.transactionId).trim()) {
            expenseTitles.push(String(exp.transactionId).trim().toLowerCase());
          }
          addTo(expenseParts, exp.amount);
          addTo(expenseParts, exp.status);
          addTo(expenseParts, exp.date);
          if (exp.date) {
            addTo(expenseParts, toSheetDateFormat(exp.date));
          }
          addTo(expenseParts, exp.note);
        });
      }
    });
  }

  const client = clientParts.join(" ");
  const jobName = jobNameParts.join(" ");
  const projectCode = projectCodeParts.join(" ");
  const meta = metaParts.join(" ");
  const invoices = invoiceParts.join(" ");
  const expenses = expenseParts.join(" ");
  const core = [client, jobName, projectCode, meta].filter(Boolean).join(" ");
  const all = [core, invoices, expenses].filter(Boolean).join(" ");

  const firstRow = job.rows?.[0] || {};
  const index = {
    primaryClient: String(job.client || firstRow.client || "").trim().toLowerCase(),
    primaryJobName: String(job.jobName || firstRow.jobName || "").trim().toLowerCase(),
    primaryProjectCode: String(job.projectCode || firstRow.projectCode || "").trim().toLowerCase(),
    client,
    jobName,
    projectCode,
    meta,
    invoices,
    expenses,
    core,
    all,
    invoiceRefs,
    expenseTitles,
  };
  JOB_SEARCH_INDEX_CACHE.set(job, index);
  return index;
};

/**
 * Searches across user-facing job fields, optionally scoped to "all", "core", "invoices", or "expenses".
 */
export const isJobMatchSearch = (job, query, draftEdits = {}, scope = "all") => {
  if (!query || !query.trim()) return true;
  if (!job) return false;

  const q = query.toLowerCase().trim();
  const searchTokens = q.split(/\s+/).filter(Boolean);
  const index = getJobSearchIndex(job);

  let haystack = index.all;
  if (scope === "core") haystack = index.core;
  else if (scope === "invoices") haystack = index.invoices;
  else if (scope === "expenses") haystack = index.expenses;

  if (draftEdits && (scope === "all" || scope === "core")) {
    const jobKey = job.id || (job.rows?.[0] ? `${(job.tabName || job.rows[0].tabName || "").toLowerCase()}_${job.rows[0].rowNum}` : null);
    if (jobKey && draftEdits[jobKey]) {
      const draftParts = [];
      DRAFT_CORE_SEARCH_FIELDS.forEach((field) => {
        const val = draftEdits[jobKey][field];
        if (val !== null && val !== undefined) {
          const s = String(val).trim();
          if (s) draftParts.push(s.toLowerCase());
        }
      });
      if (draftParts.length > 0) {
        haystack = haystack ? `${haystack} ${draftParts.join(" ")}` : draftParts.join(" ");
      }
    }
  }

  if (!haystack) return false;
  if (haystack.includes(q)) return true;
  if (searchTokens.length > 1 && searchTokens.every((tok) => haystack.includes(tok))) {
    return true;
  }

  return false;
};

/**
 * Scores a matched job by search relevance using persisted index fields.
 */
export const getJobSearchScore = (job, query, scope = "all") => {
  if (!job || !query || !query.trim()) return 0;
  const q = query.toLowerCase().trim();
  const searchTokens = q.split(/\s+/).filter(Boolean);
  const index = getJobSearchIndex(job);

  if (scope === "invoices") {
    if (index.invoiceRefs.some((ref) => ref === q)) return 1000;
    if (index.invoiceRefs.some((ref) => ref.startsWith(q))) return 800;
    if (index.invoices.includes(q)) return 600;
    if (searchTokens.length > 1 && searchTokens.every((tok) => index.invoices.includes(tok))) return 300;
    return 100;
  }

  if (scope === "expenses") {
    if (index.expenseTitles.some((t) => t === q)) return 1000;
    if (index.expenseTitles.some((t) => t.startsWith(q))) return 800;
    if (index.expenses.includes(q)) return 600;
    if (searchTokens.length > 1 && searchTokens.every((tok) => index.expenses.includes(tok))) return 300;
    return 100;
  }

  if (index.primaryClient === q || index.primaryJobName === q || index.primaryProjectCode === q) return 1000;
  if (index.primaryClient.startsWith(q)) return 850;
  if (index.primaryJobName.startsWith(q) || index.primaryProjectCode.startsWith(q)) return 800;
  if (index.client.includes(q)) return 700;
  if (index.jobName.includes(q)) return 650;
  if (index.projectCode.includes(q)) return 600;

  const clientAndJob = `${index.client} ${index.jobName}`.trim();
  if (searchTokens.length > 1 && searchTokens.every((tok) => clientAndJob.includes(tok))) return 500;
  if (index.meta.includes(q)) return 350;
  if (searchTokens.length > 1 && searchTokens.every((tok) => index.core.includes(tok))) return 300;
  if (scope === "all" && index.invoices.includes(q)) return 250;
  if (scope === "all" && index.expenses.includes(q)) return 200;
  return 100;
};

export const jobHasActualInvoicesOrExpenses = (job) => {
  if (!job) return false;
  const hasActualInvoices = (job.rows || []).some((r) =>
    (r.invoiceSlots || []).some(
      (s) => Boolean(s.ref && String(s.ref).trim() !== "" && !isPlaceholderInvoice(s.ref, s.status))
    )
  );
  const hasActualExpenses = (job.rows || []).some((r) =>
    (r.expenseSlots || []).some((s) => {
      const hasData = Boolean(
        (s.amount && Math.abs(parseFloat(String(s.amount).replace(/[£$€,\s]/g, ""))) > 0) ||
        (s.description && String(s.description).trim() !== "") ||
        (s.transactionId && String(s.transactionId).trim() !== "")
      );
      return hasData && !isPlaceholderExpense(s.transactionId, s.description, s.status);
    })
  );
  return hasActualInvoices || hasActualExpenses;
};

export const textMatchesQuery = (text, query, { matchAll = false } = {}) => {
  if (!text || !query || !query.trim()) return false;
  const q = query.toLowerCase().trim();
  const s = String(text).toLowerCase();
  if (s.includes(q)) return true;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  return matchAll ? tokens.every((t) => s.includes(t)) : tokens.some((t) => s.includes(t));
};

const HIGHLIGHT_REGEX_CACHE = new Map();

const getHighlightMatchers = (query) => {
  const q = query.trim();
  if (!q) return null;
  let cached = HIGHLIGHT_REGEX_CACHE.get(q);
  if (!cached) {
    const rawTokens = [...q.split(/\s+/).filter(Boolean)].sort((a, b) => b.length - a.length);
    if (rawTokens.length === 0) return null;
    const escapedTokens = rawTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const lowerTokenSet = new Set(rawTokens.map((t) => t.toLowerCase()));
    cached = {
      regex: new RegExp(`(${escapedTokens.join("|")})`, "gi"),
      lowerTokenSet,
    };
    if (HIGHLIGHT_REGEX_CACHE.size > 200) {
      HIGHLIGHT_REGEX_CACHE.clear();
    }
    HIGHLIGHT_REGEX_CACHE.set(q, cached);
  }
  return cached;
};

export const HighlightText = ({ text, query }) => {
  const str = text !== null && text !== undefined ? String(text) : "";
  if (!str || !query || !query.trim()) return <>{str}</>;

  const matchers = getHighlightMatchers(query);
  if (!matchers) return <>{str}</>;

  const { regex, lowerTokenSet } = matchers;
  const parts = str.split(regex);

  return (
    <>
      {parts.map((part, i) => {
        if (!part) return null;
        const isMatch = lowerTokenSet.has(part.toLowerCase());
        return isMatch ? (
          <mark
            key={i}
            style={{
              backgroundColor: "rgba(254, 240, 138, 0.65)",
              color: "inherit",
              padding: "0 2px",
              borderRadius: "2px",
              fontWeight: "inherit"
            }}
          >
            {part}
          </mark>
        ) : (
          part
        );
      })}
    </>
  );
};

export const buildMatchSnippet = (text, query, maxLen = 76) => {
  const str = text !== null && text !== undefined ? String(text).trim() : "";
  if (!str || str.length <= maxLen) return str;

  const lower = str.toLowerCase();
  const q = String(query || "").toLowerCase().trim();
  const tokens = q.split(/\s+/).filter(Boolean);

  let matchIdx = q ? lower.indexOf(q) : -1;
  if (matchIdx === -1 && tokens.length > 0) {
    for (let i = 0; i < tokens.length; i++) {
      const idx = lower.indexOf(tokens[i]);
      if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
        matchIdx = idx;
      }
    }
  }

  if (matchIdx === -1) {
    return `${str.slice(0, maxLen - 1).trimEnd()}…`;
  }

  let start = matchIdx > 20 ? matchIdx - 20 : 0;
  if (start > 0) {
    const prevSpace = str.lastIndexOf(" ", start + 6);
    if (prevSpace > 0 && start - prevSpace <= 12) {
      start = prevSpace + 1;
    }
  }

  let end = start + maxLen;
  if (end >= str.length) {
    end = str.length;
    start = Math.max(0, end - maxLen);
  } else {
    const nextSpace = str.indexOf(" ", end - 8);
    if (nextSpace !== -1 && nextSpace - end <= 10) {
      end = nextSpace;
    }
  }

  const prefix = start > 0 ? "…" : "";
  const suffix = end < str.length ? "…" : "";
  return `${prefix}${str.slice(start, end).trim()}${suffix}`;
};

export const getJobNestedMatchSummary = (
  job,
  query,
  { maxItems = 2, scope = "all", clientText = "", jobNameText = "" } = {}
) => {
  const empty = {
    items: [],
    totalCount: 0,
    countsBySection: { details: 0, invoices: 0, expenses: 0 },
    collapseToSummary: false,
  };
  if (!job || !query || !query.trim()) return empty;

  const firstRow = job.rows?.[0] || {};
  const resolvedClient = clientText !== undefined && clientText !== "" ? String(clientText) : String(job.client || firstRow.client || "");
  const resolvedJobName = jobNameText !== undefined && jobNameText !== "" ? String(jobNameText) : String(job.jobName || firstRow.jobName || "");
  const combinedVisible = `${resolvedClient} ${resolvedJobName}`.trim();

  const visibleMatchedAll =
    textMatchesQuery(resolvedClient, query, { matchAll: true }) ||
    textMatchesQuery(resolvedJobName, query, { matchAll: true }) ||
    textMatchesQuery(combinedVisible, query, { matchAll: true });

  const qTokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const combinedVisibleLower = combinedVisible.toLowerCase();
  const unmatchedTokens = qTokens.filter((t) => !combinedVisibleLower.includes(t));
  const unmatchedQuery = unmatchedTokens.join(" ");

  const candidates = [];
  const seen = new Set();
  const addCandidate = (label, matchText, title, section) => {
    if (!matchText) return;
    const strVal = String(matchText).trim();
    if (!strVal) return;
    const key = `${section}:${label}:${strVal.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ label, matchText: strVal, title, section });
  };

  const includeDetails = scope === "all" || scope === "core";
  const includeInvoices = scope === "all" || scope === "invoices";
  const includeExpenses = scope === "all" || scope === "expenses";

  if (includeDetails) {
    const pCode = job.projectCode || firstRow.projectCode;
    if (pCode) addCandidate("Code", pCode, `Matched project code: ${pCode}`, "details");
  }

  if (Array.isArray(job.rows)) {
    job.rows.forEach((r) => {
      if (!r) return;
      if (includeDetails) {
        if (r.projectCode) addCandidate("Code", r.projectCode, `Matched project code: ${r.projectCode}`, "details");
        if (r.note) addCandidate("Note", r.note, `Matched note: ${r.note}`, "details");
        if (r.prodLine) addCandidate("Product line", r.prodLine, `Matched product line: ${r.prodLine}`, "details");
        if (r.leadSrc) addCandidate("Lead source", r.leadSrc, `Matched lead source: ${r.leadSrc}`, "details");
      }

      if (includeInvoices && Array.isArray(r.invoiceSlots)) {
        r.invoiceSlots.forEach((inv) => {
          if (!inv) return;
          if (inv.ref) {
            const rawRefStr = String(inv.ref).trim();
            const stripped = formatInvoiceRefForDisplay(rawRefStr, "StripPre");
            const altSuffix = stripped && stripped !== rawRefStr ? ` ${stripped}` : "";
            const extra = inv.amount ? ` (${formatCurrency(inv.amount)})` : "";
            addCandidate("Invoice", `${rawRefStr}${extra}${altSuffix}`, `Matched invoice ${rawRefStr}`, "invoices");
          }
          if (inv.note) {
            addCandidate("Invoice note", inv.note, `Matched invoice note: ${inv.note}`, "invoices");
          }
        });
      }

      if (includeExpenses && Array.isArray(r.expenseSlots)) {
        r.expenseSlots.forEach((exp) => {
          if (!exp) return;
          if (exp.transactionId) {
            addCandidate("Direct cost ID", exp.transactionId, `Matched direct cost ID: ${exp.transactionId}`, "expenses");
          }
          if (exp.description) {
            const extra = exp.amount ? ` (${formatCurrency(exp.amount)})` : "";
            addCandidate("Direct cost", `${exp.description}${extra}`, `Matched direct cost: ${exp.description}`, "expenses");
          }
          if (exp.note) {
            addCandidate("Direct cost note", exp.note, `Matched direct cost note: ${exp.note}`, "expenses");
          }
        });
      }
    });
  }

  if (includeDetails && job.note) {
    addCandidate("Note", job.note, `Matched note: ${job.note}`, "details");
  }

  let matched = candidates.filter((c) => {
    if (textMatchesQuery(c.matchText, query, { matchAll: true })) return true;
    if (unmatchedQuery && textMatchesQuery(c.matchText, unmatchedQuery, { matchAll: true })) return true;
    return false;
  });

  if (matched.length === 0 && !visibleMatchedAll) {
    matched = candidates.filter((c) => textMatchesQuery(c.matchText, query, { matchAll: false }));
  }

  const effectiveSnippetQuery = unmatchedQuery || query;
  const countsBySection = { details: 0, invoices: 0, expenses: 0 };
  const items = matched.map((c) => {
    countsBySection[c.section] = (countsBySection[c.section] || 0) + 1;
    return {
      ...c,
      snippet: buildMatchSnippet(c.matchText, effectiveSnippetQuery, 76),
    };
  });

  return {
    items: items.slice(0, maxItems),
    totalCount: items.length,
    countsBySection,
    collapseToSummary: scope === "all" && visibleMatchedAll,
  };
};

export const getJobNestedMatches = (job, query, maxItems = 4) => {
  return getJobNestedMatchSummary(job, query, { maxItems, scope: "all" }).items;
};

const JOB_METRICS_CACHE = new WeakMap();

export const getJobFinancialMetrics = (job, isRetainer, isConfirmed, currentRevVal, currentCostVal, noEndDateRetainerMonths = 18, currentEndDateVal, currentRechVal) => {
  if (!job || !job.rows || job.rows.length === 0) {
    return {
      revenue: 0,
      rechargedExpenses: 0,
      totalBillable: 0,
      realInvoiced: 0,
      placeholderInvoiced: 0,
      draftInvoiced: 0,
      leftToInvoice: 0,
      priorMonthsUninvoicedCount: 0,
      directCosts: 0,
      realCostsReceived: 0,
      placeholderCosts: 0,
      draftCosts: 0,
      costsLeftToReceive: 0,
      priorMonthsUnreceivedCount: 0,
      isRetainer: false,
      isConfirmed: false
    };
  }

  const canUseMetricsCache =
    currentRevVal === undefined &&
    currentCostVal === undefined &&
    currentEndDateVal === undefined &&
    currentRechVal === undefined;

  let cacheMap = null;
  let cacheKey = null;
  if (canUseMetricsCache && typeof job === "object") {
    const nowForKey = new Date();
    const dayKey = `${nowForKey.getFullYear()}-${nowForKey.getMonth()}-${nowForKey.getDate()}`;
    cacheKey = `${Boolean(isRetainer)}_${isConfirmed === undefined ? "auto" : Boolean(isConfirmed)}_${noEndDateRetainerMonths}_${dayKey}`;
    cacheMap = JOB_METRICS_CACHE.get(job);
    if (cacheMap && cacheMap.has(cacheKey)) {
      return cacheMap.get(cacheKey);
    }
  }

  const parentRow = job.rows[0];
  const tabName = job.tabName || parentRow.tabName || "Confirmed";
  const confirmed = isConfirmed !== undefined ? Boolean(isConfirmed) : (String(tabName).toLowerCase() === "confirmed");

  const rawRev = parseFloat(String(currentRevVal !== undefined ? currentRevVal : (parentRow.revenue || "0")).replace(/[£$€,\s]/g, "")) || 0;
  const rawRech = confirmed ? (parseFloat(String(currentRechVal !== undefined ? currentRechVal : (parentRow.rechargedExpenses || job.rechargedExpenses || "0")).replace(/[£$€,\s]/g, "")) || 0) : 0;
  const rawCost = parseFloat(String(currentCostVal !== undefined ? currentCostVal : (parentRow.directCosts || "0")).replace(/[£$€,\s]/g, "")) || 0;

  let realInvoiced = 0;
  let placeholderInvoiced = 0;
  let draftInvoiced = 0;
  job.rows.forEach((r) => {
    (r.invoiceSlots || []).forEach((slot) => {
      const amt = parseFloat(String(slot.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
      if (amt > 0) {
        const ref = String(slot.ref || "").trim();
        if (isPlaceholderInvoice(ref, slot.status) || !ref) {
          placeholderInvoiced += amt;
        } else if (isDraftInvoice(ref, slot.status)) {
          draftInvoiced += amt;
        } else {
          realInvoiced += amt;
        }
      }
    });
  });

  let realCostsReceived = 0;
  let placeholderCosts = 0;
  let draftCosts = 0;
  job.rows.forEach((r) => {
    (r.expenseSlots || []).forEach((slot) => {
      const amt = parseFloat(String(slot.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
      if (amt > 0) {
        if (isPlaceholderExpense(slot)) {
          placeholderCosts += amt;
        } else if (isDraftExpense(slot)) {
          draftCosts += amt;
        } else {
          realCostsReceived += amt;
        }
      }
    });
  });

  let totalRevenue = rawRev;
  let totalDirectCosts = rawCost;
  let leftToInvoice = 0;
  let costsLeftToReceive = 0;
  let priorMonthsUninvoicedCount = 0;
  let priorMonthsUnreceivedCount = 0;

  if (!confirmed) {
    leftToInvoice = 0;
    costsLeftToReceive = 0;
  } else if (isRetainer) {
    const now = new Date();

    let baseStartDate = parseSheetDate(parentRow.startDate);
    if (!baseStartDate && parentRow.invoiceSlots?.[0]?.sentDate) {
      baseStartDate = parseSheetDate(parentRow.invoiceSlots[0].sentDate);
    }
    if (!baseStartDate && parentRow.dateConf) {
      baseStartDate = parseSheetDate(parentRow.dateConf);
    }
    if (!baseStartDate) {
      for (let i = 0; i < job.rows.length; i++) {
        const d = parseSheetDate(job.rows[i].invoiceSlots?.[0]?.sentDate);
        if (d) {
          baseStartDate = new Date(d.getFullYear(), d.getMonth() - i, d.getDate());
          break;
        }
      }
    }

    const sDate = baseStartDate || parseSheetDate(parentRow.startDate);
    const effectiveEndVal = currentEndDateVal !== undefined ? currentEndDateVal : parentRow.endDate;
    const isNoEnd = isNoEndDateSentinel(effectiveEndVal);
    const eDate = isNoEnd ? null : parseSheetDate(effectiveEndVal);

    // Multi-month child rows & schedule interval detection:
    // In Pulse, retainer child rows can represent multiple months of revenue (e.g. quarterly = 3 months, 6-monthly = 6 months).
    // 1. Detect cadence interval between child row dates (fallback to 1 if monthly).
    const childRows = job.rows.filter((r) => !r.isParent);
    const childDates = childRows.map((cr) => parseSheetDate(cr.invoiceSlots?.[0]?.sentDate || cr.startDate)).filter(Boolean);
    let detectedInterval = 1;
    if (childDates.length >= 2) {
      const d1 = childDates[childDates.length - 2];
      const d2 = childDates[childDates.length - 1];
      const diffDays = Math.ceil(Math.abs(d2.getTime() - d1.getTime()) / 86400000);
      const calc = Math.round(diffDays / 30);
      if (calc > 0) detectedInterval = calc;
    }

    // 2. Sum the actual months covered by child rows based on net invoice amount ratio or date cadence
    let totalChildRowMonths = 0;
    childRows.forEach((cr) => {
      let childAmt = 0;
      (cr.invoiceSlots || []).forEach((s) => {
        const grossAmt = parseFloat(String(s.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
        const rechAmt = parseFloat(String(s.ofWhichRechgd || "0").replace(/[£$€,\s]/g, "")) || 0;
        const netAmt = Math.max(0, grossAmt - rechAmt);
        if (netAmt > 0) childAmt += netAmt;
      });
      if (childAmt <= 0 && cr.revenue) {
        childAmt = parseFloat(String(cr.revenue).replace(/[£$€,\s]/g, "")) || 0;
      }
      if (rawRev > 0 && childAmt > 0) {
        totalChildRowMonths += Math.max(1, Math.round(childAmt / rawRev));
      } else {
        totalChildRowMonths += detectedInterval;
      }
    });

    // 3. Contract duration in months:
    // For fixed-term contracts (sDate & eDate), duration is strictly governed by inclusive calendar dates.
    let monthsCount = childRows.length > 0 ? Math.max(childRows.length * detectedInterval, totalChildRowMonths) : 1;
    if (isNoEnd) {
      const d18Months = (typeof noEndDateRetainerMonths === "number" && noEndDateRetainerMonths > 0) ? noEndDateRetainerMonths : 18;
      monthsCount = Math.max(childRows.length * detectedInterval, totalChildRowMonths, d18Months);
    } else if (sDate && eDate && eDate >= sDate) {
      const diffMonths = computeInclusiveRetainerMonths(sDate, eDate);
      monthsCount = Math.max(diffMonths, childRows.length * detectedInterval);
    }

    totalRevenue = rawRev * monthsCount;
    totalDirectCosts = rawCost * monthsCount;

    if (sDate) {
      let expectedPriorRevenue = 0;
      let expectedPriorCosts = 0;
      let priorPeriodsCount = 0;

      for (let p = 0; p < monthsCount; p++) {
        // Stop projecting periods that start after the contract end date
        const pStart = addMonths(sDate, p);
        if (eDate && pStart > eDate) break;

        const nextPStart = addMonths(sDate, p + 1);
        const pEnd = new Date(nextPStart.getFullYear(), nextPStart.getMonth(), nextPStart.getDate() - 1, 23, 59, 59, 999);

        if (pEnd < now) {
          priorPeriodsCount++;
          expectedPriorRevenue += rawRev;
          expectedPriorCosts += rawCost;
        }
      }

      expectedPriorRevenue = Math.min(expectedPriorRevenue, totalRevenue);
      expectedPriorCosts = Math.min(expectedPriorCosts, totalDirectCosts);

      if (childRows.length > 0) {
        let missingPriorFee = 0;
        let missingPriorCount = 0;
        let realRechBilled = 0;
        const priorPeriodRowsCount = Math.min(
          childRows.length,
          Math.ceil(priorPeriodsCount / Math.max(1, detectedInterval))
        );
        for (let idx = 0; idx < priorPeriodRowsCount; idx++) {
          const cr = childRows[idx];
          const slots = cr.invoiceSlots || [];
          let rowHasReal = false;
          let rowPlaceholderNet = 0;
          slots.forEach((s) => {
            const gross = parseFloat(String(s.amount || "0").replace(/[£$€,\s]/g, "")) || 0;
            const rech = parseFloat(String(s.ofWhichRechgd || "0").replace(/[£$€,\s]/g, "")) || 0;
            const net = Math.max(0, gross - rech);
            const ref = String(s.ref || "").trim();
            if (gross > 0 && !isPlaceholderInvoice(ref, s.status) && !isDraftInvoice(ref, s.status) && ref) {
              rowHasReal = true;
              realRechBilled += rech;
            } else if (net > 0) {
              rowPlaceholderNet += net;
            }
          });
          if (!rowHasReal) {
            missingPriorFee += rowPlaceholderNet > 0 ? rowPlaceholderNet : rawRev * detectedInterval;
            missingPriorCount += 1;
          }
        }
        const remainingPriorMonths = Math.max(
          0,
          priorPeriodsCount - priorPeriodRowsCount * Math.max(1, detectedInterval)
        );
        const remainingPriorFee = remainingPriorMonths * rawRev;
        const remainingRech = Math.max(0, rawRech - realRechBilled);
        leftToInvoice = Math.max(0, missingPriorFee + remainingPriorFee + remainingRech);
        priorMonthsUninvoicedCount =
          rawRev > 0
            ? Math.ceil((missingPriorFee + remainingPriorFee) / rawRev)
            : (missingPriorCount + (remainingPriorMonths > 0 ? 1 : 0));
      } else {
        leftToInvoice = Math.max(0, expectedPriorRevenue + rawRech - realInvoiced);
        priorMonthsUninvoicedCount = rawRev > 0 ? Math.ceil(leftToInvoice / rawRev) : (leftToInvoice > 0 ? 1 : 0);
      }

      costsLeftToReceive = Math.max(0, expectedPriorCosts - realCostsReceived);
      priorMonthsUnreceivedCount = rawCost > 0 ? Math.ceil(costsLeftToReceive / rawCost) : (costsLeftToReceive > 0 ? 1 : 0);
    } else {
      leftToInvoice = 0;
      costsLeftToReceive = 0;
    }
  } else {
    leftToInvoice = (totalRevenue + rawRech) > 0 ? Math.max(0, (totalRevenue + rawRech) - realInvoiced) : 0;
    costsLeftToReceive = totalDirectCosts > 0 ? Math.max(0, totalDirectCosts - realCostsReceived) : 0;
  }

  const totalRecharged = rawRech;
  const totalBillable = totalRevenue + totalRecharged;

  const result = {
    rechargedExpenses: totalRecharged,
    totalBillable,
    revenue: totalRevenue,
    realInvoiced,
    placeholderInvoiced,
    draftInvoiced,
    leftToInvoice,
    priorMonthsUninvoicedCount,
    directCosts: totalDirectCosts,
    realCostsReceived,
    placeholderCosts,
    draftCosts,
    costsLeftToReceive,
    priorMonthsUnreceivedCount,
    isRetainer,
    isConfirmed: confirmed
  };

  if (canUseMetricsCache && cacheKey) {
    if (!cacheMap) {
      cacheMap = new Map();
      JOB_METRICS_CACHE.set(job, cacheMap);
    }
    cacheMap.set(cacheKey, result);
  }

  return result;
};

const uiRetainerRowHasRealData = (row) => {
  if (!row) return false;
  for (const s of (row.invoiceSlots || [])) {
    const ref = String(s.ref ?? "").trim();
    if (ref && !isPlaceholderInvoice(ref, s.status)) return true;
    const status = String(s.status ?? "").trim().toLowerCase();
    if (status.includes("sent") || status.includes("paid")) return true;
  }
  for (const s of (row.expenseSlots || [])) {
    const id = String(s.transactionId ?? s.appId ?? s.ref ?? s.id ?? "").trim();
    const desc = String(s.description ?? s.desc ?? "").trim();
    if ((id || desc) && !isPlaceholderExpense(id, desc, s.status)) return true;
  }
  return false;
};

const detectRetainerIntervalMonthsUi = (childDates, parentType = "", monthlyFee = 0, childAmounts = []) => {
  if (parentType) {
    const pt = String(parentType).toLowerCase();
    if (pt.includes("quarter")) return 3;
    if (pt.includes("semi-annual") || pt.includes("semiannual") || pt.includes("half")) return 6;
    if (pt.includes("annual") || pt.includes("year")) return 12;
    if (pt.includes("bi-month") || pt.includes("bimonth")) return 2;
    if (pt.includes("month")) return 1;
  }
  const dates = (childDates || []).filter(Boolean);
  const fee = Number(monthlyFee) || 0;
  const amts = (childAmounts || []).map((a) => Number(a) || 0).filter((a) => a > 0);
  if (fee > 0 && amts.length > 0) {
    const matched = [2, 3, 6, 12].find((m) => amts.every((a) => Math.abs((a / fee) - m) <= 0.15));
    if (matched && (dates.length < 2 || matched >= 3)) return matched;
  }
  if (dates.length < 2) return 1;
  const sorted = [...dates].sort((a, b) => a.getTime() - b.getTime());
  const diffs = [];
  for (let k = 0; k < sorted.length - 1; k++) {
    const d1 = sorted[k];
    const d2 = sorted[k + 1];
    if (d1 && d2) {
      const calDiff = (d2.getFullYear() * 12 + d2.getMonth()) - (d1.getFullYear() * 12 + d1.getMonth());
      if (calDiff > 0) diffs.push(calDiff);
    }
  }
  if (diffs.length === 0) return 1;
  const counts = {};
  let maxCount = 0;
  let modeInterval = 1;
  for (const val of diffs) {
    counts[val] = (counts[val] || 0) + 1;
    if (counts[val] > maxCount) {
      maxCount = counts[val];
      modeInterval = val;
    }
  }
  return modeInterval;
};

const detectRetainerTimingOffsetUi = (allInvoiceDates, jobStartDate, intervalMonths) => {
  const dates = (allInvoiceDates || []).filter(Boolean);
  if (dates.length === 0 || !jobStartDate) return "during";
  const interval = intervalMonths || 1;
  if (dates.length === 1) {
    const firstPeriodStart = new Date(jobStartDate.getFullYear(), jobStartDate.getMonth(), 1);
    const firstPeriodEnd = new Date(jobStartDate.getFullYear(), jobStartDate.getMonth() + interval, 0, 23, 59, 59);
    if (dates[0].getTime() < firstPeriodStart.getTime()) return "before";
    if (dates[0].getTime() > firstPeriodEnd.getTime()) return "after";
    return "during";
  }
  let beforeVotes = 0;
  let duringVotes = 0;
  let afterVotes = 0;
  dates.forEach((sent, i) => {
    const total = jobStartDate.getFullYear() * 12 + jobStartDate.getMonth() + i * interval;
    const y = Math.floor(total / 12);
    const m = ((total % 12) + 12) % 12;
    const periodStart = new Date(y, m, 1);
    const periodEnd = new Date(y, m + interval, 0, 23, 59, 59);
    if (sent.getTime() < periodStart.getTime()) beforeVotes++;
    else if (sent.getTime() > periodEnd.getTime()) afterVotes++;
    else duringVotes++;
  });
  const total = beforeVotes + duringVotes + afterVotes;
  if (total === 0) return "during";
  if (beforeVotes / total >= 2 / 3) return "before";
  if (afterVotes / total >= 2 / 3) return "after";
  return "during";
};

/**
 * Optimistically projects retainer child rows when a retainer's end date is changed in the UI,
 * mirroring `executeChangeRetainerEndDate` so the invoice placeholder list updates immediately.
 */
export const projectRetainerRowsForEndDate = (job, targetEndDateVal, overrideRevenueVal, overrideStartDateVal) => {
  if (!job || !Array.isArray(job.rows) || job.rows.length === 0) return job?.rows || [];
  const parentRow = job.rows[0];
  const childRows = job.rows.slice(1);
  const oldEndDate = parseSheetDate(parentRow.endDate);
  const newEnd = isNoEndDateSentinel(targetEndDateVal) ? new Date(2050, 11, 31) : parseSheetDate(targetEndDateVal);
  if (!newEnd) return job.rows;

  const parseMoney = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
  const revenue = overrideRevenueVal !== undefined ? parseMoney(overrideRevenueVal) : parseMoney(parentRow.revenue);
  const startDate = overrideStartDateVal !== undefined ? parseSheetDate(overrideStartDateVal) : parseSheetDate(parentRow.startDate);
  const childDates = childRows.map((cr) => parseSheetDate(cr.invoiceSlots?.[0]?.sentDate)).filter(Boolean);
  const childAmounts = childRows
    .map((cr) => Math.max(0, parseMoney(cr.invoiceSlots?.[0]?.amount) - parseMoney(cr.invoiceSlots?.[0]?.ofWhichRechgd)))
    .filter((a) => a > 0);
  const intervalMonths = detectRetainerIntervalMonthsUi(childDates, parentRow.projectRetainer, revenue, childAmounts);
  const invoiceTimingOffset = detectRetainerTimingOffsetUi(childDates, startDate, intervalMonths);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : (invoiceTimingOffset === "after" ? -1 : 0);

  const newEndValCheck = newEnd.getFullYear() * 12 + newEnd.getMonth();
  const isNewFiniteEnd = !isNoEndDateSentinel(targetEndDateVal);
  const hasChildBeyondNewEnd = isNewFiniteEnd && childDates.some((d) => (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust) > newEndValCheck);
  const isGrowing = !hasChildBeyondNewEnd && (!oldEndDate || newEnd > oldEndDate);

  if (!isGrowing) {
    const newEndVal = newEnd.getFullYear() * 12 + newEnd.getMonth();
    let anchorIdx = -1;
    let anchorPeriodMonthVal = null;
    for (let k = 0; k < childRows.length; k++) {
      const slot0 = childRows[k].invoiceSlots?.[0];
      const d = parseSheetDate(slot0?.sentDate);
      const ref = String(slot0?.ref ?? "").trim();
      if (d && ref && !isPlaceholderInvoice(ref, slot0?.status)) {
        anchorIdx = k;
        anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
        break;
      }
    }
    if (anchorIdx === -1 && !startDate) {
      for (let k = 0; k < childRows.length; k++) {
        const d = parseSheetDate(childRows[k].invoiceSlots?.[0]?.sentDate);
        if (d) {
          anchorIdx = k;
          anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
          break;
        }
      }
    }

    const trimIndices = new Set();
    for (let c = childRows.length - 1; c >= 0; c--) {
      const cr = childRows[c];
      const invDate = parseSheetDate(cr.invoiceSlots?.[0]?.sentDate);
      let rowMonthVal = invDate ? (invDate.getFullYear() * 12 + invDate.getMonth() + timingMonthAdjust) : null;
      if (rowMonthVal === null && !uiRetainerRowHasRealData(cr)) {
        if (anchorIdx !== -1 && anchorPeriodMonthVal !== null) {
          rowMonthVal = anchorPeriodMonthVal + (c - anchorIdx) * intervalMonths;
        } else if (startDate) {
          rowMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() + c * intervalMonths;
        }
      }
      if (rowMonthVal !== null && rowMonthVal > newEndVal) {
        trimIndices.add(c);
      } else {
        break;
      }
    }

    if (trimIndices.size === 0) return job.rows;
    // Mirror backend safety: if any candidate row has real invoice/expense data, trim is blocked.
    for (const idx of trimIndices) {
      if (uiRetainerRowHasRealData(childRows[idx])) return job.rows;
    }
    const keptChildren = childRows.filter((_, idx) => !trimIndices.has(idx));
    return [parentRow, ...keptChildren];
  }

  // Growing: mirror executeChangeRetainerEndDate 18-month future runway governed strictly by inclusive calendar dates
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const currentMonthVal = today.getFullYear() * 12 + today.getMonth();
  const pastCount = childDates.filter((d) => (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust) <= currentMonthVal).length;
  const maxFuturePeriods = Math.ceil(18 / intervalMonths);
  const targetCount = pastCount + maxFuturePeriods;

  const perInvoiceAmount = Math.round(revenue * intervalMonths * 100) / 100;

  const sendDay = childDates.length > 0 ? childDates[childDates.length - 1].getDate() : 28;
  let lastDate;
  if (childDates.length > 0) {
    lastDate = childDates[childDates.length - 1];
  } else {
    const baseStart = startDate || newEnd;
    const prevMonth = new Date(baseStart.getFullYear(), baseStart.getMonth() - intervalMonths, 1);
    const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
    lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(sendDay, maxDayPrev));
  }

  const endVal = isNoEndDateSentinel(targetEndDateVal)
    ? (2050 * 12 + 11)
    : startDate
      ? (startDate.getFullYear() * 12 + startDate.getMonth() + computeInclusiveRetainerMonths(startDate, newEnd) - 1)
      : (newEnd.getFullYear() * 12 + newEnd.getMonth());
  let rowsNeeded = Math.max(0, targetCount - childRows.length);
  if (isNewFiniteEnd && startDate) {
    const durMonths = computeInclusiveRetainerMonths(startDate, newEnd);
    const maxTotalRows = Math.max(1, Math.ceil(durMonths / intervalMonths));
    const maxByRowCount = Math.max(0, maxTotalRows - childRows.length);
    const coveredMonths = childRows.reduce((acc, cr) => {
      const net = Math.max(0, parseMoney(cr.invoiceSlots?.[0]?.amount) - parseMoney(cr.invoiceSlots?.[0]?.ofWhichRechgd));
      return acc + ((net > 0 && revenue > 0) ? Math.max(1, Math.round(net / revenue)) : intervalMonths);
    }, 0);
    const maxByCovered = Math.ceil(Math.max(0, durMonths - coveredMonths) / intervalMonths);
    rowsNeeded = Math.min(rowsNeeded, maxByRowCount, maxByCovered);
  }
  const newRowDates = [];
  for (let k = 0; k < rowsNeeded; k++) {
    const monthOffset = (k + 1) * intervalMonths;
    const targetMonthFirst = new Date(lastDate.getFullYear(), lastDate.getMonth() + monthOffset, 1);
    const testVal = targetMonthFirst.getFullYear() * 12 + targetMonthFirst.getMonth();
    if ((testVal + timingMonthAdjust) > endVal) break;
    const maxDaysInMonth = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth() + 1, 0).getDate();
    const nextTestDate = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth(), Math.min(sendDay, maxDaysInMonth));
    newRowDates.push(nextTestDate);
  }

  if (newRowDates.length === 0) return job.rows;

  const defaultDays = childRows[0]?.invoiceSlots?.[0]?.daysToPay || "30";
  const formattedAmount = perInvoiceAmount > 0 ? formatCurrency(perInvoiceAmount) : (parentRow.revenue || "");
  const syntheticChildren = newRowDates.map((d, idx) => ({
    rowNum: -(idx + 1),
    isParent: false,
    isOptimisticPlaceholder: true,
    tabName: parentRow.tabName || job.tabName || "Confirmed",
    client: parentRow.client || job.client || "",
    jobName: parentRow.jobName || job.jobName || "",
    vat: parentRow.vat || "",
    likelihood: "100%",
    invoiceSlots: [
      {
        slotNum: 1,
        amount: formattedAmount,
        ref: "",
        sentDate: toSheetDateFormat(d),
        daysToPay: String(defaultDays),
        status: "",
      },
    ],
    expenseSlots: [],
  }));

  return [parentRow, ...childRows, ...syntheticChildren];
};

const pendingTextareaResizes = new Set();
const postTextareaResizeCallbacks = new Set();
let resizeBatchScheduled = false;

export function registerAfterNextTextareaResizeFlush(callback) {
  if (typeof callback !== "function") return () => {};
  postTextareaResizeCallbacks.add(callback);
  return () => {
    postTextareaResizeCallbacks.delete(callback);
  };
}

function scheduleTextareaResize(el) {
  if (!el) return;
  pendingTextareaResizes.add(el);
  if (!resizeBatchScheduled) {
    resizeBatchScheduled = true;
    const flush = () => {
      resizeBatchScheduled = false;
      const elements = Array.from(pendingTextareaResizes);
      pendingTextareaResizes.clear();
      const connected = [];
      for (let i = 0; i < elements.length; i++) {
        const node = elements[i];
        if (node && node.isConnected) {
          node.style.height = "auto";
          connected.push(node);
        }
      }
      const heights = new Array(connected.length);
      for (let i = 0; i < connected.length; i++) {
        heights[i] = Math.max(26, connected[i].scrollHeight);
      }
      for (let i = 0; i < connected.length; i++) {
        connected[i].style.height = `${heights[i]}px`;
      }
      if (postTextareaResizeCallbacks.size > 0) {
        const callbacks = Array.from(postTextareaResizeCallbacks);
        postTextareaResizeCallbacks.clear();
        for (let i = 0; i < callbacks.length; i++) {
          try {
            callbacks[i]();
          } catch {}
        }
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flush);
    } else {
      Promise.resolve().then(flush);
    }
  }
}

export function AutoResizeTextarea({
  value,
  onChange,
  onKeyDown,
  placeholder,
  isDirty,
  isSearchMatch = false,
  disabled = false,
  readOnly = false,
  style = {},
  ...props
}) {
  const textareaRef = useRef(null);
  const isLocked = Boolean(disabled || readOnly);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const str = value !== null && value !== undefined ? String(value) : "";
    if (!str.includes("\n") && str.length <= 18) {
      el.style.height = "26px";
      return undefined;
    }
    scheduleTextareaResize(el);
    return () => {
      pendingTextareaResizes.delete(el);
    };
  }, [value]);

  const restBg = isSearchMatch ? "#fefce8" : "transparent";
  const restBorder = isDirty ? "1px solid #f59e0b" : isSearchMatch ? "1px solid #fde047" : "1px solid transparent";
  const restBorderColor = isDirty ? "#f59e0b" : isSearchMatch ? "#fde047" : "transparent";

  return (
    <textarea
      ref={textareaRef}
      value={value}
      rows={1}
      disabled={disabled}
      readOnly={readOnly}
      onChange={(e) => {
        if (isLocked) return;
        if (onChange) onChange(e);
        e.target.style.height = "auto";
        e.target.style.height = `${Math.max(26, e.target.scrollHeight)}px`;
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          e.target.blur();
        }
        if (onKeyDown) onKeyDown(e);
      }}
      placeholder={placeholder}
      style={{
        width: "100%",
        padding: "4px 6px",
        borderRadius: "5px",
        border: restBorder,
        background: restBg,
        fontSize: "13px",
        outline: "none",
        boxSizing: "border-box",
        resize: "none",
        overflow: "hidden",
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        overflowWrap: "break-word",
        fontFamily: "inherit",
        lineHeight: "1.35",
        display: "block",
        minHeight: "26px",
        fieldSizing: "content",
        ...(isLocked ? { cursor: "not-allowed" } : {}),
        ...style
      }}
      onFocus={(e) => {
        if (isLocked) return;
        e.target.style.background = "#ffffff";
        e.target.style.borderColor = "#3b82f6";
      }}
      onBlur={(e) => {
        e.target.style.background = restBg;
        e.target.style.borderColor = restBorderColor;
      }}
      {...props}
    />
  );
}

