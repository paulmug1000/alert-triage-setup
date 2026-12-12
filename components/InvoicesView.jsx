import React, { useState, useEffect } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import Skeleton, { PmaInvoicesTableSkeleton } from "./Skeleton";
import InvoicesEditModal from "./InvoicesEditModal";
import InvoicesNewJobModal from "./InvoicesNewJobModal";
import EditClientSelector from "./EditClientSelector";
import JobDetailModal from "./JobDetailModal";
import PlaceholderChoiceModal from "./PlaceholderChoiceModal";
import PlaceholderPill, { isAutoPlaceholder } from "./PlaceholderPill";
import PlaceInvoiceModal from "./PlaceInvoiceModal";
import InvoiceDetailsModal from "./InvoiceDetailsModal";
import {
  getJobInvoiceItems,
  groupAssignmentJobsForDisplay,
  getVisibleVarSeriesMonths,
  toAssignmentMonthKey,
  formatAssignmentMonthYear,
} from "../utils/jobItemsHelpers";
import { useInvoices } from "../hooks/useInvoices";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useTriage } from "../contexts/TriageContext";
import { useAuth } from "../hooks/useAuth";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { isPlaceholderInvoice, isDraftInvoice, groupSlotItemsForDisplay, getRetainerRowMonthLabel, getRetainerDurationMonths, formatJobEndDateDisplay, stripCurrency } from "../utils/helpers";

const formatCurrency = (val) => {
  const s = String(val || "").trim();
  if (!s) return "";
  const hasSymbol = /^[£$€]/.test(s);
  const symbol = hasSymbol ? s.charAt(0) : "£";
  const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
  if (isNaN(num)) return s;
  return symbol + num.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const getStatusPill = (status) => {
  const s = String(status || "").trim().toLowerCase();
  if (s === "paid") return { backgroundColor: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  if (s === "draft") return { backgroundColor: "#ffedd5", color: "#9a3412", border: "1px solid #fed7aa" };
  if (s === "sent" || s === "received") return { backgroundColor: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
  if (s.includes("part-paid") || s.includes("part paid") || s.includes("partpaid")) {
    return { backgroundColor: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" };
  }
  return { backgroundColor: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
};

const rowHasInvoice = (r) => r.invoiceSlots && r.invoiceSlots.some(s => {
  const hasRef = !!(s.ref && String(s.ref).trim() !== "");
  const hasAmt = !!(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
  return hasRef || hasAmt;
});

const parseDateString = (dStr) => {
  if (!dStr) return null;
  const s = String(dStr).trim();
  if (!s || s === "-") return null;

  // Try YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    const d = new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
    if (!isNaN(d.getTime())) return d;
  }

  // Try DD-Mon-YY or DD-Mon-YYYY (e.g. 15-Jan-25 or 15-Jan-2025)
  const dmyMatch = s.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3})[-\/ ](\d{2,4})$/);
  if (dmyMatch) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const mIdx = months[dmyMatch[2].toLowerCase()];
    if (mIdx !== undefined) {
      const yr = dmyMatch[3].length === 2 ? 2000 + parseInt(dmyMatch[3], 10) : parseInt(dmyMatch[3], 10);
      const d = new Date(yr, mIdx, parseInt(dmyMatch[1], 10));
      if (!isNaN(d.getTime())) return d;
    }
  }

  // Fallback to Date constructor
  const native = new Date(s);
  if (!isNaN(native.getTime())) return native;

  return null;
};

const formatDisplayDate = (dateObj) => {
  if (!dateObj || isNaN(dateObj.getTime())) return "-";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = String(dateObj.getDate()).padStart(2, "0");
  const month = months[dateObj.getMonth()];
  const year = dateObj.getFullYear();
  return `${day}-${month}-${year}`;
};

const calculateExpectedPaymentDate = (sentDateStr, daysToPay) => {
  const sent = parseDateString(sentDateStr);
  if (!sent) return "-";
  const days = parseInt(String(daysToPay).replace(/[^\d.-]/g, ""), 10);
  const addDays = (!isNaN(days) && days > 0) ? days : 30;
  const payDate = new Date(sent.getTime() + addDays * 86400000);
  return formatDisplayDate(payDate);
};

const INVOICE_SORT_OPTIONS = [
  { value: "inv_desc", label: "Invoice no. (descending)" },
  { value: "inv_asc", label: "Invoice no. (ascending)" },
  { value: "client_name", label: "Client name" },
  { value: "sent_desc", label: "Sent date (descending)" },
  { value: "sent_asc", label: "Sent date (ascending)" },
  { value: "pay_desc", label: "Payment date (descending)" },
  { value: "pay_asc", label: "Payment date (ascending)" },
  { value: "status", label: "Status" },
];

export default function InvoicesView({
  allOutgoingsClients,
  styles,
  isAdmin: propIsAdmin,
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  isModalOverlay = false
}) {
  const auth = useAuth();
  const isAdmin = propIsAdmin !== undefined ? propIsAdmin : (!auth.user?.isReadOnly && !!(auth.user?.isAdmin || auth.user?.role === "Admin"));

  const { allClientsMap, assignedAppIds, setAssignedAppIds, outgoingsPullPendingRef, addAssignedAppId, invalidateCachedClientData } = useAppGlobals();
  const [viewingInvoiceDetails, setViewingInvoiceDetails] = useState(null);
  const { clientsWithFlags, setClientsWithFlags, setClientAlerts, sessionId } = useTriage();

  const removeAssignedInvoiceAlert = (invNo, refNo, clientName) => {
    const cleanInvNo = String(invNo || "").trim().replace(/^#/, "");
    const cleanRef = String(refNo || "").trim().replace(/^#/, "");
    if (!cleanInvNo || !setClientAlerts) return;
    setClientAlerts(prev => {
      if (!Array.isArray(prev)) return prev;
      const toRemove = [];
      const next = prev.filter(a => {
        const isInv = a.type === "invoice" || a.type === "invoiceDashboardDiscr" || a.flagType === "invoiceDashboardDiscr";
        if (isInv && (!clientName || a.clientName === clientName)) {
          const txId = String(
            a.summary?.invoiceNo ||
            a.data?.accounting?.[5] ||
            a.data?.accounting?.[10] ||
            a.data?.accounting?.[1] ||
            a.data?.accounting?.[0] ||
            ""
          ).trim().replace(/^#/, "");
          const isMissing = String(a.data?.flags?.[0] ?? "1").trim() === "1";
          if (isMissing && (txId === cleanInvNo || (cleanRef && txId === cleanRef))) {
            toRemove.push(a);
            return false;
          }
        }
        return true;
      });
      if (toRemove.length > 0 && sessionId) {
        const alertIds = toRemove
          .map(a => a.fingerprintHash || (a.sheetName && a.rowNumber ? `${a.sheetName}-${a.rowNumber}` : null))
          .filter(Boolean);
        if (alertIds.length > 0) {
          fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "remove_alert",
              sessionId,
              alertIds,
              clientName: toRemove[0].clientName,
              alertType: toRemove[0].type,
              rowNumber: toRemove[0].rowNumber
            })
          }).catch(() => { });
        }
      }
      return next;
    });
  };

  const {
    invoicesClient, setInvoicesClient,
    invoicesInbox, setInvoicesInbox,
    invoicesInboxLoading,
    invoicesPlacing, setInvoicesPlacing, invoicesPlacingRef,
    invoicesJobs, setInvoicesJobs,
    invoicesJobsLoading, setInvoicesJobsLoading,
    invoicesShowAll, setInvoicesShowAll,
    invoicesSavingCell, setInvoicesSavingCell,
    hasAccountingIntegration,
    loadInvoicesInbox, loadInvoicesJobs
  } = useInvoices(assignedAppIds, managedClient || initialClient);

  const prevInitialClientRef = React.useRef(null);
  const prevManagedClientRef = React.useRef(null);
  const lastTriggeredClientKeyRef = React.useRef("");
  // Auto-select managedClient when in manage mode, or initialClient when passed, or clear when cancelled
  useEffect(() => {
    if (managedClient) {
      const currentName = managedClient.clientName?.toLowerCase();
      const hasFullClient = Boolean(invoicesClient?.clientId && invoicesJobs);
      const clientWithId =
        (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === currentName && c.clientId) ||
        (clientsWithFlags || []).find(c => c.clientName?.toLowerCase() === currentName && c.clientId) ||
        (managedClient.clientId ? managedClient : null);
      if (prevManagedClientRef.current !== currentName || (!hasFullClient && clientWithId)) {
        const clientObj = clientWithId || (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === currentName) || managedClient;
        setInvoicesClient(clientObj);
        if (clientObj?.clientId) {
          prevManagedClientRef.current = currentName;
          const triggerKey = `${currentName}::${clientObj.clientId}`;
          if (lastTriggeredClientKeyRef.current !== triggerKey) {
            lastTriggeredClientKeyRef.current = triggerKey;
            loadInvoicesInbox(clientObj, false, false, Boolean(isModalOverlay));
            loadInvoicesJobs(clientObj, false);
            setInvoicesShowAll(false);
          }
        }
      }
    } else if (initialClient && (initialClient !== prevInitialClientRef.current || (!invoicesClient?.clientId && initialClient?.clientId))) {
      const initName = (typeof initialClient === "string" ? initialClient : initialClient?.clientName)?.trim()?.toLowerCase();
      const matched = initName
        ? (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === initName && c.clientId) ||
          (clientsWithFlags || []).find(c => c.clientName?.toLowerCase() === initName && c.clientId)
        : null;
      const clientObj = matched || (typeof initialClient === "object" ? initialClient : (initName ? { clientName: initialClient.trim() } : null));
      setInvoicesClient(clientObj);
      if (clientObj?.clientId) {
        prevInitialClientRef.current = initialClient;
        const triggerKey = `${initName}::${clientObj.clientId}`;
        if (lastTriggeredClientKeyRef.current !== triggerKey) {
          lastTriggeredClientKeyRef.current = triggerKey;
          loadInvoicesInbox(clientObj, false, false, Boolean(isModalOverlay));
          loadInvoicesJobs(clientObj, false);
          setInvoicesShowAll(false);
        }
      }
    } else if (prevManagedClientRef.current && !managedClient) {
      prevManagedClientRef.current = null;
      lastTriggeredClientKeyRef.current = "";
      setInvoicesClient(null);
      setInvoicesInbox([]);
      setInvoicesJobs(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedClient, initialClient, allOutgoingsClients, clientsWithFlags, invoicesClient?.clientId, invoicesJobs]);

  const viewMode = "modern";
  const [invoicesSubTab, setInvoicesSubTab] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const sub = p.get("subtab");
      if (sub === "byInvoiceNo" || sub === "byJob") return sub;
    }
    return "byJob";
  }); // "byJob" | "byInvoiceNo"
  const [jobsSearchTerm, setJobsSearchTerm] = useState("");
  const [invoiceSearchTerm, setInvoiceSearchTerm] = useState("");
  const [invoiceSortOrder, setInvoiceSortOrder] = useState("inv_desc");
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [expandedRetainerKeys, setExpandedRetainerKeys] = useState(() => new Set());
  const [expandedAllFutureSeriesKeys, setExpandedAllFutureSeriesKeys] = useState(() => new Set());
  const [placementToast, setPlacementToast] = useState(null);
  const [selectedInvoiceNos, setSelectedInvoiceNos] = useState(() => new Set());
  const [placeModalState, setPlaceModalState] = useState(null);
  const [placeModalError, setPlaceModalError] = useState("");
  const [invoicesEditSlot, setInvoicesEditSlot] = useState(null);
  const [invoicesNewJob, setInvoicesNewJob] = useState(null);
  const [placeholderChoicePrompt, setPlaceholderChoicePrompt] = useState(null);
  const [selectedJobForDetail, setSelectedJobForDetail] = useState(null);
  const getNewRowSavingKey = (j) => `newrow-${j?.jobUuid || j?.rows?.[0]?.rowNum || `${j?.client || ""}|||${j?.jobName || ""}`}`;
  const jobsSearchSectionRef = React.useRef(null);
  const jobsSearchFocusedRef = React.useRef(false);

  const selectedInvoices = React.useMemo(
    () => (invoicesInbox || []).filter((inv) => selectedInvoiceNos.has(inv.invoiceNo)),
    [invoicesInbox, selectedInvoiceNos]
  );

  useEffect(() => {
    setSelectedInvoiceNos(new Set());
    setInvoicesPlacing(null);
    setPlacementToast(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoicesClient?.clientId]);

  useEffect(() => {
    if (!placementToast) return;
    const t = window.setTimeout(() => setPlacementToast(null), 9000);
    return () => window.clearTimeout(t);
  }, [placementToast]);

  const scrollSearchIntoViewOnMobile = React.useCallback(() => {
    if (typeof window === "undefined" || window.innerWidth > 768) return;
    const el = jobsSearchSectionRef.current;
    if (!el) return;
    window.setTimeout(() => {
      if (jobsSearchSectionRef.current) {
        jobsSearchSectionRef.current.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    }, 180);
  }, []);

  useEffect(() => {
    if (jobsSearchFocusedRef.current) {
      scrollSearchIntoViewOnMobile();
    }
  }, [jobsSearchTerm, scrollSearchIntoViewOnMobile]);

  const toggleInvoiceSelection = (inv) => {
    if (!inv?.invoiceNo) return;
    const next = new Set(selectedInvoiceNos);
    if (next.has(inv.invoiceNo)) next.delete(inv.invoiceNo);
    else next.add(inv.invoiceNo);
    setSelectedInvoiceNos(next);
    if (next.size === 0) {
      setInvoicesPlacing(null);
    } else if (next.has(inv.invoiceNo)) {
      setInvoicesPlacing(inv);
    } else {
      const firstRemaining = (invoicesInbox || []).find((i) => next.has(i.invoiceNo)) || null;
      setInvoicesPlacing(firstRemaining);
    }
  };

  const selectAllInvoices = () => {
    const allNos = new Set((invoicesInbox || []).map((i) => i.invoiceNo).filter(Boolean));
    setSelectedInvoiceNos(allNos);
    if ((invoicesInbox || []).length > 0) setInvoicesPlacing(invoicesInbox[0]);
  };

  const clearInvoiceSelection = () => {
    setSelectedInvoiceNos(new Set());
    setInvoicesPlacing(null);
  };

  useFocusRevalidate({
    enabled: Boolean(invoicesClient?.clientId),
    resetKey: `${invoicesClient?.clientId || ""}_${invoicesShowAll ? "all" : "active"}`,
    canRevalidate: () =>
      !invoicesJobsLoading &&
      !invoicesInboxLoading &&
      !invoicesSavingCell &&
      !invoicesPlacing &&
      !placeModalState &&
      !invoicesEditSlot &&
      !invoicesNewJob &&
      !placeholderChoicePrompt &&
      !selectedJobForDetail,
    onRevalidate: () => {
      if (invoicesClient?.clientId) {
        loadInvoicesInbox(invoicesClient, true, true);
        loadInvoicesJobs(invoicesClient, invoicesShowAll, true, true);
      }
    },
  });

  const toggleRetainerExpand = (key) => {
    setExpandedRetainerKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const filteredInvoicesJobs = React.useMemo(() => {
    const list = invoicesJobs || [];
    if (!jobsSearchTerm.trim()) return list;
    const q = jobsSearchTerm.toLowerCase().trim();
    return list.filter(j => {
      const matchClient = (j.client || "").toLowerCase().includes(q);
      const matchJob = (j.jobName || "").toLowerCase().includes(q);
      const matchCode = (j.projectCode || "").toLowerCase().includes(q);
      const matchSlots = (j.rows || []).some(r =>
        (r.invoiceSlots || []).some(s => (s.ref || "").toLowerCase().includes(q))
      );
      return matchClient || matchJob || matchCode || matchSlots;
    });
  }, [invoicesJobs, jobsSearchTerm]);

  const groupedFilteredJobs = React.useMemo(
    () => groupAssignmentJobsForDisplay(filteredInvoicesJobs),
    [filteredInvoicesJobs]
  );

  const selectedInvoiceMonthKeys = React.useMemo(() => {
    const active = selectedInvoices.length > 0 ? selectedInvoices : (invoicesPlacing ? [invoicesPlacing] : []);
    const keys = new Set();
    for (const inv of active) {
      const mk = toAssignmentMonthKey(inv?.sentDate);
      if (mk) keys.add(mk);
    }
    return keys;
  }, [selectedInvoices, invoicesPlacing]);

  const allInvoices = React.useMemo(() => {
    if (!invoicesJobs || !Array.isArray(invoicesJobs)) return [];
    const list = [];
    invoicesJobs.forEach(job => {
      (job.rows || []).forEach(r => {
        (r.invoiceSlots || []).forEach(slot => {
          const hasRef = !!(slot.ref && String(slot.ref).trim() !== "");
          const hasAmt = !!(slot.amount && parseFloat(String(slot.amount).replace(/[£$€,\s]/g, "")) > 0);
          if (hasRef || hasAmt) {
            const sentDateStr = slot.sentDate || "";
            const expectedPaymentDate = calculateExpectedPaymentDate(sentDateStr, slot.daysToPay);
            const sentDateObj = parseDateString(sentDateStr);
            const expectedPayDateObj = parseDateString(expectedPaymentDate);

            list.push({
              id: `${r.rowNum}-${slot.slotNum}-${slot.ref || ""}`,
              rowNum: r.rowNum,
              slotNum: slot.slotNum,
              client: r.client || job.client || "",
              jobName: r.jobName || job.jobName || "",
              projectCode: r.projectCode || job.projectCode || "",
              invoiceNo: String(slot.ref || "").trim(),
              amount: slot.amount || 0,
              description: slot.description || "",
              sentDate: sentDateStr,
              sentDateObj,
              daysToPay: slot.daysToPay,
              expectedPaymentDate,
              expectedPayDateObj,
              status: slot.status || "",
              slot,
            });
          }
        });
      });
    });
    return list;
  }, [invoicesJobs]);

  const isInvoiceOverdueRow = React.useCallback((inv) => {
    if (!inv) return false;
    if (isPlaceholderInvoice(inv.invoiceNo, inv.status)) return false;
    const st = String(inv.status || "").trim().toLowerCase();
    if (st === "paid" || st === "paid in full" || st === "voided" || st === "deleted" || st === "draft" || st === "submitted") {
      return false;
    }
    const amt = parseFloat(String(inv.amount ?? 0).replace(/[£$€,\s]/g, "")) || 0;
    if (amt <= 0.01) return false;
    const payDate = inv.expectedPayDateObj || null;
    if (!payDate || isNaN(payDate.getTime())) return false;
    const todayMid = new Date();
    todayMid.setHours(0, 0, 0, 0);
    const payMid = new Date(payDate.getFullYear(), payDate.getMonth(), payDate.getDate());
    return payMid < todayMid;
  }, []);

  const overdueInvoicesCount = React.useMemo(
    () => allInvoices.filter(isInvoiceOverdueRow).length,
    [allInvoices, isInvoiceOverdueRow]
  );

  const filteredAndSortedInvoices = React.useMemo(() => {
    let list = overdueOnly ? allInvoices.filter(isInvoiceOverdueRow) : allInvoices;
    if (invoiceSearchTerm.trim()) {
      const q = invoiceSearchTerm.toLowerCase().trim();
      list = list.filter(inv =>
        (inv.invoiceNo || "").toLowerCase().includes(q) ||
        (inv.client || "").toLowerCase().includes(q) ||
        (inv.jobName || "").toLowerCase().includes(q) ||
        (inv.projectCode || "").toLowerCase().includes(q) ||
        (inv.description || "").toLowerCase().includes(q) ||
        (inv.status || "").toLowerCase().includes(q) ||
        (inv.sentDate || "").toLowerCase().includes(q) ||
        (inv.expectedPaymentDate || "").toLowerCase().includes(q) ||
        String(inv.amount || "").toLowerCase().includes(q)
      );
    }

    return [...list].sort((a, b) => {
      switch (invoiceSortOrder) {
        case "inv_desc":
          return String(b.invoiceNo || "").localeCompare(String(a.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        case "inv_asc":
          return String(a.invoiceNo || "").localeCompare(String(b.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        case "client_name": {
          const cComp = String(a.client || "").localeCompare(String(b.client || ""), undefined, { sensitivity: "base" });
          if (cComp !== 0) return cComp;
          return String(b.invoiceNo || "").localeCompare(String(a.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        }
        case "sent_desc": {
          const ta = a.sentDateObj ? a.sentDateObj.getTime() : -Infinity;
          const tb = b.sentDateObj ? b.sentDateObj.getTime() : -Infinity;
          if (ta !== tb) return tb - ta;
          return String(b.invoiceNo || "").localeCompare(String(a.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        }
        case "sent_asc": {
          const ta = a.sentDateObj ? a.sentDateObj.getTime() : Infinity;
          const tb = b.sentDateObj ? b.sentDateObj.getTime() : Infinity;
          if (ta !== tb) return ta - tb;
          return String(a.invoiceNo || "").localeCompare(String(b.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        }
        case "pay_desc": {
          const ta = a.expectedPayDateObj ? a.expectedPayDateObj.getTime() : -Infinity;
          const tb = b.expectedPayDateObj ? b.expectedPayDateObj.getTime() : -Infinity;
          if (ta !== tb) return tb - ta;
          return String(b.invoiceNo || "").localeCompare(String(a.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        }
        case "pay_asc": {
          const ta = a.expectedPayDateObj ? a.expectedPayDateObj.getTime() : Infinity;
          const tb = b.expectedPayDateObj ? b.expectedPayDateObj.getTime() : Infinity;
          if (ta !== tb) return ta - tb;
          return String(a.invoiceNo || "").localeCompare(String(b.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        }
        case "status": {
          const sComp = String(a.status || "").localeCompare(String(b.status || ""), undefined, { sensitivity: "base" });
          if (sComp !== 0) return sComp;
          return String(b.invoiceNo || "").localeCompare(String(a.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
        }
        default:
          return String(b.invoiceNo || "").localeCompare(String(a.invoiceNo || ""), undefined, { numeric: true, sensitivity: "base" });
      }
    });
  }, [allInvoices, overdueOnly, isInvoiceOverdueRow, invoiceSearchTerm, invoiceSortOrder]);

  const initiatePlacement = (promptPayload) => {
    setPlaceModalError("");
    setPlaceModalState(promptPayload);
  };

  const proceedWithAutoPlacement = (job, invOrList, targetRowNum = null, monthLabel = "", extraPromptProps = {}) => {
    const toPlace = Array.isArray(invOrList) ? invOrList : (invOrList ? [invOrList] : []);
    if (toPlace.length === 0) return;
    const inv = toPlace[0];

    const targetRows = targetRowNum
      ? (job.rows || []).filter(r => r.rowNum === targetRowNum)
      : (job.rows || []);

    const sheetClient = String(job.client || "").trim();
    const invClient = String(inv.client || "").trim();

    // 1. Look for auto-placeholder slot
    for (const r of targetRows) {
      for (const s of (r.invoiceSlots || [])) {
        const hasRef = !!(s.ref && String(s.ref).trim() !== "");
        const isPlaceholder = isPlaceholderInvoice(s.ref, s.status) || String(s.ref || "").toUpperCase().startsWith("PLACE");
        if (hasRef && isPlaceholder && isAutoPlaceholder(s.ref)) {
          initiatePlacement({
            job,
            inv,
            invoices: toPlace,
            isNewRow: false,
            rowNum: r.rowNum,
            slotNum: s.slotNum,
            slot: s,
            monthLabel,
            sheetClientName: sheetClient,
            invoiceClientName: invClient,
            savingKey: `${r.rowNum}-${s.slotNum}`,
            ...extraPromptProps,
          });
          return;
        }
      }
    }

    // 2. Look for empty slot
    for (const r of targetRows) {
      for (const s of (r.invoiceSlots || [])) {
        const hasRef = !!(s.ref && String(s.ref).trim() !== "");
        const hasAmt = !!(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
        if (!hasRef && !hasAmt) {
          initiatePlacement({
            job,
            inv,
            invoices: toPlace,
            isNewRow: false,
            rowNum: r.rowNum,
            slotNum: s.slotNum,
            slot: s,
            monthLabel,
            sheetClientName: sheetClient,
            invoiceClientName: invClient,
            savingKey: `${r.rowNum}-${s.slotNum}`,
            ...extraPromptProps,
          });
          return;
        }
      }
    }

    // 3. If no auto-placeholders and no empty slots:
    const isFixedRetainer =
      String(job.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer") &&
      !job.rows?.[0]?.isVariableRetainer;
    if (!isFixedRetainer) {
      const jobRowsForLast = Array.isArray(job.rows) ? job.rows : [];
      const jobLastRow = jobRowsForLast[jobRowsForLast.length - 1]?.rowNum;
      initiatePlacement({
        job,
        inv,
        invoices: toPlace,
        isNewRow: true,
        jobLastRow,
        monthLabel,
        sheetClientName: sheetClient,
        invoiceClientName: invClient,
        savingKey: getNewRowSavingKey(job),
        ...extraPromptProps,
      });
      return;
    } else {
      alert("All invoice slots for this retainer month are already occupied by actual invoices.");
    }
  };

  const handleInitiateJobPlacement = (job, targetRowNum = null, explicitInvOrList = null, monthLabel = "") => {
    const toPlace = explicitInvOrList
      ? (Array.isArray(explicitInvOrList) ? explicitInvOrList : [explicitInvOrList])
      : (selectedInvoices.length > 0
        ? selectedInvoices
        : (invoicesPlacingRef.current ? [invoicesPlacingRef.current] : []));
    if (toPlace.length === 0) return;

    const primaryInv = toPlace[0];
    setInvoicesPlacing(primaryInv);
    invoicesPlacingRef.current = primaryInv;

    const targetRows = targetRowNum
      ? (job.rows || []).filter(r => r.rowNum === targetRowNum)
      : (job.rows || []);

    // Check for manual placeholders (and blank-status forecast refs like formula-generated "Shop-46327")
    const manualPlaceholders = [];
    for (const r of targetRows) {
      for (const s of (r.invoiceSlots || [])) {
        const refTrimmed = String(s.ref || "").trim();
        const hasRef = refTrimmed !== "";
        const hasAmt = !!(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
        const isPlaceholder = isPlaceholderInvoice(s.ref, s.status) || refTrimmed.toUpperCase().startsWith("MANUAL") || (!refTrimmed && hasAmt);
        const isBlankStatusForecastRef = Boolean(
          hasRef &&
          !isPlaceholder &&
          !isAutoPlaceholder(s.ref) &&
          !String(s.status || "").trim()
        );
        if ((hasRef || hasAmt) && !isAutoPlaceholder(s.ref) && (isPlaceholder || isBlankStatusForecastRef)) {
          manualPlaceholders.push({
            ...s,
            rowNum: r.rowNum,
            slotNum: s.slotNum,
            ...(isBlankStatusForecastRef ? { _isBlankStatusRef: true } : {}),
          });
        }
      }
    }

    if (manualPlaceholders.length > 0) {
      setPlaceholderChoicePrompt({
        job,
        inv: primaryInv,
        invoices: toPlace,
        targetRowNum,
        monthLabel,
        manualPlaceholders,
      });
      return;
    }

    proceedWithAutoPlacement(job, toPlace, targetRowNum, monthLabel);
  };

  const executePlacement = async (promptData, confirmResult = {}) => {
    const { job, inv, invoices: promptInvoices, isNewRow, rowNum, slotNum, jobLastRow, savingKey } = promptData;
    const toPlace = Array.isArray(promptInvoices) && promptInvoices.length > 0 ? promptInvoices : (inv ? [inv] : []);
    if (toPlace.length === 0) return;

    const shouldUpdateClientName = Boolean(confirmResult.updateClientName);
    const shouldUpdateJobName = Boolean(confirmResult.updateJobName);
    const customJobName = confirmResult.newJobName || "";
    const configs = Array.isArray(confirmResult.invoiceConfigs) ? confirmResult.invoiceConfigs : [];
    const invoicesPayload = toPlace.map((item, idx) => {
      const cfg = configs[idx] || (idx === 0 ? { ofWhichRechgd: confirmResult.ofWhichRechgd, costMonth: confirmResult.costMonth } : {});
      const hasRechFields = cfg?.ofWhichRechgd !== undefined && cfg?.ofWhichRechgd !== "";
      return {
        ...item,
        ...(hasRechFields ? { ofWhichRechgd: cfg.ofWhichRechgd, costMonth: cfg.costMonth || "" } : {}),
      };
    });
    const primaryInvPayload = invoicesPayload[0];

    setPlaceModalError("");
    setInvoicesSavingCell(savingKey);

    const effectiveClientId = invoicesClient?.clientId ||
      managedClient?.clientId ||
      initialClient?.clientId ||
      allClientsMap?.[invoicesClient?.clientName]?.clientId ||
      Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === (invoicesClient?.clientName || "").toLowerCase())?.clientId;

    if (!effectiveClientId) {
      setPlaceModalError("Could not determine client workspace for placing this invoice.");
      setInvoicesSavingCell(null);
      return;
    }

    const jobRowNums = job?.rows ? job.rows.map(r => r.rowNum) : (rowNum ? [rowNum] : []);
    const effectiveClientName = shouldUpdateClientName ? String(confirmResult.newClientName || primaryInvPayload.client || "").trim() : job.client;
    const effectiveJobName = shouldUpdateJobName && customJobName ? String(customJobName).trim() : job.jobName;
    const isRetainerJob = String(job?.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer");

    try {
      const resolvedTenantName = invoicesClient?.clientName || invoicesClient?.name || managedClient?.clientName || "";
      const payload = {
        action: "assign_invoice_to_job",
        sessionId,
        clientId: effectiveClientId,
        clientName: resolvedTenantName,
        createNewRow: !!isNewRow,
        jobLastRow: isNewRow ? jobLastRow : undefined,
        rowNum: !isNewRow ? rowNum : undefined,
        slotNum: !isNewRow ? slotNum : undefined,
        ...(job?.jobUuid ? { jobUuid: job.jobUuid } : {}),
        ...(!isNewRow && promptData?.slot?.invoiceUuid ? { invoiceUuid: promptData.slot.invoiceUuid } : {}),
        isRetainerMonth: Boolean(isRetainerJob && !isNewRow && rowNum),
        jobClient: effectiveClientName,
        jobName: job.jobName,
        invoice: primaryInvPayload,
        invoices: invoicesPayload,
        updateClientName: shouldUpdateClientName,
        newClientName: shouldUpdateClientName ? effectiveClientName : undefined,
        updateJobName: shouldUpdateJobName && !!customJobName,
        newJobName: effectiveJobName,
        jobRowNums,
        explicitSlotSelection: Boolean(promptData.explicitSlotSelection),
        keepManualPlaceholders: Boolean(promptData.keepManualPlaceholders),
        allowReplaceBlankStatusRef: Boolean(promptData.allowReplaceBlankStatusRef),
        updateJobRevenue: Boolean(confirmResult.updateJobRevenue),
        newJobRevenue: confirmResult.newJobRevenue,
        keepJobRevenue: Boolean(confirmResult.keepJobRevenue),
        unlinkExternalRevenue: Boolean(confirmResult.unlinkExternalRevenue),
        updateJobRecharged: Boolean(confirmResult.updateJobRecharged),
        newJobRecharged: confirmResult.newJobRecharged,
      };

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(errText || `Server returned HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!data.success) {
        setPlaceModalError(data.error || "Failed to place invoice");
        await loadInvoicesJobs(invoicesClient, invoicesShowAll);
        return;
      }

      setPlaceModalState(null);
      clearInvoiceSelection();

      const placedInvNos = new Set(invoicesPayload.map((i) => i.invoiceNo).filter(Boolean));

      // ONLY remove from inbox and record as assigned once the server confirmed the write
      for (const item of invoicesPayload) {
        if (addAssignedAppId) {
          addAssignedAppId(item.invoiceNo, invoicesClient?.clientName);
          if (item.reference && item.reference !== item.invoiceNo) {
            addAssignedAppId(item.reference, invoicesClient?.clientName);
          }
        } else {
          setAssignedAppIds(prevSet => {
            const next = new Set(prevSet);
            if (item.invoiceNo) next.add(item.invoiceNo);
            return next;
          });
        }
        removeAssignedInvoiceAlert(item.invoiceNo, item.reference, invoicesClient?.clientName);
      }
      setInvoicesInbox(prev => prev.filter(e => !placedInvNos.has(e.invoiceNo)));

      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== invoicesClient?.clientName) return c;
        const updatedCounts = { ...c.alertCounts };
        if (updatedCounts["invoiceDashboardDiscr"] > 0) {
          updatedCounts["invoiceDashboardDiscr"] = Math.max(0, updatedCounts["invoiceDashboardDiscr"] - invoicesPayload.length);
        }
        const updatedFlags = { ...c.flags };
        if (updatedCounts["invoiceDashboardDiscr"] === 0) updatedFlags.invoiceDashboardDiscr = false;
        return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
      }));

      if (effectiveClientId) {
        outgoingsPullPendingRef.current = { clientId: effectiveClientId, clientName: resolvedTenantName };
      }

      const placedEntries = Array.isArray(data.placed) && data.placed.length > 0
        ? data.placed
        : [{
          rowNum: data.targetRowNum || rowNum,
          slotNum: slotNum || 1,
          invoiceNo: primaryInvPayload.invoiceNo || "",
          amount: primaryInvPayload.amount || 0,
          sentDate: primaryInvPayload.sentDate || "",
          status: primaryInvPayload.status || "",
          ofWhichRechgd: primaryInvPayload.ofWhichRechgd,
          costMonth: primaryInvPayload.costMonth,
          isNewRow: Boolean(isNewRow),
        }];

      // Optimistically update invoicesJobs without full-screen reload!
      setInvoicesJobs((prev) => {
        if (!prev) return prev;
        return prev.map((j) => {
          const sameJob = (job.jobUuid && j.jobUuid)
            ? j.jobUuid === job.jobUuid
            : (job.rows?.[0]?.rowNum && j.rows?.some((r) => Number(r.rowNum) === Number(job.rows[0].rowNum)))
              ? true
              : (!job.jobUuid && !job.rows?.[0]?.rowNum && j.jobName === job.jobName && j.client === job.client);
          if (!sameJob) return j;
          const updatedClient = shouldUpdateClientName ? effectiveClientName : j.client;
          const updatedJob = shouldUpdateJobName && effectiveJobName ? effectiveJobName : j.jobName;
          let updatedRows = (j.rows || []).map((r) => ({
            ...r,
            client: shouldUpdateClientName ? updatedClient : r.client,
            jobName: shouldUpdateJobName && effectiveJobName ? updatedJob : r.jobName,
          }));

          for (const pEntry of placedEntries) {
            const pRowNum = Number(pEntry.rowNum);
            const pSlotNum = Number(pEntry.slotNum || 1);
            const hasRech = pEntry.ofWhichRechgd !== undefined && pEntry.ofWhichRechgd !== "";
            const rowExists = updatedRows.some((r) => Number(r.rowNum) === pRowNum);
            if (!rowExists && pRowNum) {
              updatedRows.push({
                rowNum: pRowNum,
                client: updatedClient,
                jobName: updatedJob,
                projectCode: j.projectCode || "",
                revenue: 0,
                directCosts: 0,
                invoiceSlots: [1, 2, 3].map((sn) =>
                  sn === pSlotNum
                    ? {
                      slotNum: sn,
                      amount: pEntry.amount || 0,
                      ref: pEntry.invoiceNo || "",
                      sentDate: pEntry.sentDate || "",
                      status: pEntry.status || "",
                      ofWhichRechgd: hasRech ? pEntry.ofWhichRechgd : "",
                      costMonth: hasRech ? (pEntry.costMonth || "") : "",
                    }
                    : { slotNum: sn, amount: "", ref: "", sentDate: "", status: "" }
                ),
                expenseSlots: [
                  { slotNum: 1, amount: "", ref: "", date: "", status: "" },
                  { slotNum: 2, amount: "", ref: "", date: "", status: "" },
                  { slotNum: 3, amount: "", ref: "", date: "", status: "" }
                ],
              });
            } else {
              updatedRows = updatedRows.map((r) => {
                if (Number(r.rowNum) !== pRowNum) return r;
                return {
                  ...r,
                  invoiceSlots: (r.invoiceSlots || []).map((sl) =>
                    Number(sl.slotNum) !== pSlotNum
                      ? sl
                      : {
                        ...sl,
                        amount: pEntry.amount || 0,
                        ref: pEntry.invoiceNo || "",
                        sentDate: pEntry.sentDate || "",
                        status: pEntry.status || "",
                        ...(hasRech ? { ofWhichRechgd: pEntry.ofWhichRechgd, costMonth: pEntry.costMonth || "" } : {}),
                      }
                  ),
                };
              });
            }
          }

          if (data.placeholderAdjustment) {
            const slotUpdates = Array.isArray(data.placeholderAdjustment.slotUpdates)
              ? data.placeholderAdjustment.slotUpdates
              : [];
            if (slotUpdates.length > 0) {
              const knownRowNums = new Set(updatedRows.map(r => Number(r.rowNum)));
              for (const u of slotUpdates) {
                if (u?.rowNum && !knownRowNums.has(Number(u.rowNum))) {
                  knownRowNums.add(Number(u.rowNum));
                  updatedRows.push({
                    rowNum: Number(u.rowNum),
                    client: updatedClient,
                    jobName: updatedJob,
                    projectCode: j.projectCode || "",
                    revenue: 0,
                    directCosts: 0,
                    invoiceSlots: [
                      { slotNum: 1, amount: "", ref: "", sentDate: "", daysToPay: "", status: "" },
                      { slotNum: 2, amount: "", ref: "", sentDate: "", daysToPay: "", status: "" },
                      { slotNum: 3, amount: "", ref: "", sentDate: "", daysToPay: "", status: "" }
                    ],
                    expenseSlots: [
                      { slotNum: 1, amount: "", ref: "", date: "", status: "" },
                      { slotNum: 2, amount: "", ref: "", date: "", status: "" },
                      { slotNum: 3, amount: "", ref: "", date: "", status: "" }
                    ]
                  });
                }
              }
              updatedRows = updatedRows.map((r) => {
                const plhdrForRow = slotUpdates.filter(u => Number(u.rowNum) === Number(r.rowNum));
                if (plhdrForRow.length === 0) return r;
                return {
                  ...r,
                  invoiceSlots: (r.invoiceSlots || []).map((sl) => {
                    const m = plhdrForRow.find(u => Number(u.slotNum) === Number(sl.slotNum));
                    if (!m) return sl;
                    return {
                      ...sl,
                      amount: m.amount ?? "",
                      ref: m.ref ?? "",
                      sentDate: m.sentDate ?? "",
                      daysToPay: m.daysToPay ?? "",
                      status: m.status ?? "",
                    };
                  }),
                };
              });
            } else {
              const { rowNum: pRow, slotNum: pSlot, newAmount: pAmt } = data.placeholderAdjustment;
              updatedRows = updatedRows.map((r) => {
                if (r.rowNum === pRow) {
                  return {
                    ...r,
                    invoiceSlots: (r.invoiceSlots || []).map((sl) =>
                      sl.slotNum === pSlot ? { ...sl, amount: pAmt > 0 ? String(pAmt) : "" } : sl
                    ),
                  };
                }
                return r;
              });
            }
          }

          let nextRevenue = j.revenue;
          if (data.updatedRevenue !== undefined) {
            nextRevenue = data.updatedRevenue;
            updatedRows = updatedRows.map((r) => ({ ...r, revenue: data.updatedRevenue }));
          }
          let nextRecharged = j.rechargedExpenses;
          if (data.updatedRechargedExpenses !== undefined) {
            nextRecharged = data.updatedRechargedExpenses;
            updatedRows = updatedRows.map((r) => ({ ...r, rechargedExpenses: data.updatedRechargedExpenses }));
          }

          let nextExtLinks = j.externalSheetLinks;
          if (data.unlinkedExternalRevenue && nextExtLinks) {
            const { revenue: _removedRev, ...restLinks } = nextExtLinks;
            nextExtLinks = Object.keys(restLinks).length > 0 ? restLinks : undefined;
            updatedRows = updatedRows.map((r) => {
              if (!r.externalSheetLinks) return r;
              const { revenue: _rRev, ...restR } = r.externalSheetLinks;
              return { ...r, externalSheetLinks: Object.keys(restR).length > 0 ? restR : undefined };
            });
          }

          return {
            ...j,
            client: updatedClient,
            jobName: updatedJob,
            revenue: nextRevenue,
            rechargedExpenses: nextRecharged,
            ...(data.unlinkedExternalRevenue ? { externalSheetLinks: nextExtLinks } : (nextExtLinks !== undefined ? { externalSheetLinks: nextExtLinks } : {})),
            rows: updatedRows,
          };
        });
      });

      const targetDesc = `${effectiveClientName ? `${effectiveClientName} — ` : ""}${effectiveJobName}`;
      const revSuffix = data.updatedRevenue !== undefined ? ` · Revenue updated to £${Number(data.updatedRevenue).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "";
      setPlacementToast({
        message: invoicesPayload.length === 1
          ? `Placed invoice #${primaryInvPayload.invoiceNo} (£${Number(primaryInvPayload.amount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) on ${targetDesc}${revSuffix}`
          : `Placed ${invoicesPayload.length} invoices on ${targetDesc}${revSuffix}`,
      });

      // Invalidate cross-screen caches and run background silent sync
      if (invoicesClient?.clientId) {
        invalidateCachedClientData?.(invoicesClient.clientId);
      }
      loadInvoicesJobs(invoicesClient, invoicesShowAll, true, true);
    } catch (e) {
      console.error("assign_invoice_to_job error:", e);
      setPlaceModalError(e.message || "Failed to place invoice");
    } finally {
      setInvoicesSavingCell(null);
    }
  };

  const noInvClient = !invoicesClient && !managedClient && !initialClient;

  return (
    <>
      {placeModalState && (
        <PlaceInvoiceModal
          isOpen={true}
          onClose={() => {
            if (!invoicesSavingCell) {
              setPlaceModalState(null);
              setPlaceModalError("");
            }
          }}
          onConfirm={(confirmResult) => executePlacement(placeModalState, confirmResult)}
          isSaving={Boolean(invoicesSavingCell)}
          error={placeModalError}
          job={placeModalState.job}
          invoice={placeModalState.inv}
          invoices={placeModalState.invoices || (placeModalState.inv ? [placeModalState.inv] : [])}
          targetRowNum={placeModalState.rowNum}
          targetSlotNum={placeModalState.slotNum}
          slot={placeModalState.slot}
          monthLabel={placeModalState.monthLabel}
          isRetainer={String(placeModalState.job?.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer")}
          createNewRow={placeModalState.isNewRow}
          isAdmin={isAdmin}
          allowJobNameEdit={true}
        />
      )}
      {placeholderChoicePrompt && (
        <PlaceholderChoiceModal
          isOpen={!!placeholderChoicePrompt}
          type="invoice"
          job={placeholderChoicePrompt.job}
          itemToPlace={placeholderChoicePrompt.inv}
          itemsToPlace={placeholderChoicePrompt.invoices || (placeholderChoicePrompt.inv ? [placeholderChoicePrompt.inv] : [])}
          manualPlaceholders={placeholderChoicePrompt.manualPlaceholders}
          onReplaceManual={(p) => {
            const { job, inv, invoices: promptInvoices, monthLabel } = placeholderChoicePrompt;
            const list = Array.isArray(promptInvoices) && promptInvoices.length > 0 ? promptInvoices : [inv];
            setPlaceholderChoicePrompt(null);
            const sheetClient = String(job.client || "").trim();
            const invClient = String(inv.client || "").trim();
            initiatePlacement({
              job,
              inv,
              invoices: list,
              isNewRow: false,
              rowNum: p.rowNum,
              slotNum: p.slotNum,
              slot: p,
              monthLabel: monthLabel || "",
              sheetClientName: sheetClient,
              invoiceClientName: invClient,
              savingKey: `${p.rowNum}-${p.slotNum}`,
              explicitSlotSelection: true,
              keepManualPlaceholders: false,
              allowReplaceBlankStatusRef: Boolean(p._isBlankStatusRef),
            });
          }}
          onUseAuto={() => {
            const { job, inv, invoices: promptInvoices, targetRowNum, monthLabel } = placeholderChoicePrompt;
            const list = Array.isArray(promptInvoices) && promptInvoices.length > 0 ? promptInvoices : [inv];
            setPlaceholderChoicePrompt(null);
            proceedWithAutoPlacement(job, list, targetRowNum, monthLabel || "", {
              explicitSlotSelection: true,
              keepManualPlaceholders: true,
            });
          }}
          onClose={() => setPlaceholderChoicePrompt(null)}
        />
      )}
      {viewingInvoiceDetails && (
        <InvoiceDetailsModal
          isOpen={Boolean(viewingInvoiceDetails)}
          target={viewingInvoiceDetails}
          invoicesClient={invoicesClient}
          isAdmin={isAdmin}
          onClose={() => setViewingInvoiceDetails(null)}
        />
      )}
      {invoicesEditSlot && (
        <InvoicesEditModal
          editSlot={invoicesEditSlot}
          invoicesClient={invoicesClient}
          availableJobs={invoicesJobs}
          isAdmin={isAdmin}
          hasAccountingIntegration={hasAccountingIntegration}
          onClose={() => setInvoicesEditSlot(null)}
          onMarkPullPending={(pending) => {
            outgoingsPullPendingRef.current = (pending && typeof pending === "object")
              ? pending
              : { clientId: pending || invoicesClient?.clientId || "", clientName: invoicesClient?.clientName || "" };
          }}
          onInvoiceMoved={async () => {
            if (invoicesClient?.clientId) {
              invalidateCachedClientData?.(invoicesClient.clientId);
            }
            await loadInvoicesJobs(invoicesClient, invoicesShowAll, true, true);
          }}
          onInvoiceDeleted={() => {
            if (invoicesClient?.clientId) {
              invalidateCachedClientData?.(invoicesClient.clientId);
              loadInvoicesInbox(invoicesClient, true, true);
              loadInvoicesJobs(invoicesClient, invoicesShowAll, true, true);
            }
          }}
          onUpdateInvoiceJobs={(rNum, sNum, newData, resData) => {
            setInvoicesJobs(prev => prev && prev.map(j => {
              const hasRow = j.rows?.some(r => r.rowNum === rNum);
              let updatedJob = j;
              if (hasRow && resData?.placeholderAdjustment) {
                const { rowNum: pRow, slotNum: pSlot, newAmount: pAmt } = resData.placeholderAdjustment;
                updatedJob = {
                  ...updatedJob,
                  rows: (updatedJob.rows || []).map(r => {
                    if (r.rowNum === pRow) {
                      return {
                        ...r,
                        invoiceSlots: (r.invoiceSlots || []).map(sl =>
                          sl.slotNum === pSlot ? { ...sl, amount: pAmt > 0 ? String(pAmt) : "" } : sl
                        )
                      };
                    }
                    return r;
                  })
                };
              }
              if (hasRow && resData?.updatedRevenue !== undefined) {
                updatedJob = {
                  ...updatedJob,
                  revenue: resData.updatedRevenue,
                  rows: (updatedJob.rows || []).map(r => ({ ...r, revenue: resData.updatedRevenue }))
                };
              }
              if (hasRow && resData?.updatedRechargedExpenses !== undefined) {
                updatedJob = {
                  ...updatedJob,
                  rechargedExpenses: resData.updatedRechargedExpenses,
                  rows: (updatedJob.rows || []).map(r => ({ ...r, rechargedExpenses: resData.updatedRechargedExpenses }))
                };
              }
              const placeholderSlotUpdates = hasRow && Array.isArray(resData?.placeholderAdjustment?.slotUpdates)
                ? resData.placeholderAdjustment.slotUpdates
                : [];
              const restored = hasRow ? resData?.restoredPlaceholderSlot : null;
              return {
                ...updatedJob,
                rows: (updatedJob.rows || []).map(r => {
                  const matchesEditedRow = r.rowNum === rNum;
                  const matchesRestoredRow = restored && Number(r.rowNum) === Number(restored.rowNum);
                  const rowPlaceholderUpdates = placeholderSlotUpdates.filter(u => Number(u.rowNum) === Number(r.rowNum));
                  if (!matchesEditedRow && !matchesRestoredRow && rowPlaceholderUpdates.length === 0) return r;
                  return {
                    ...r,
                    invoiceSlots: (r.invoiceSlots || []).map(sl => {
                      if (matchesEditedRow && sl.slotNum === sNum) return { ...sl, ...newData };
                      const pUpd = rowPlaceholderUpdates.find(u => Number(u.slotNum) === Number(sl.slotNum));
                      if (pUpd) {
                        return {
                          ...sl,
                          amount: pUpd.amount ?? sl.amount,
                          ref: pUpd.ref ?? sl.ref,
                          sentDate: pUpd.sentDate ?? sl.sentDate,
                          daysToPay: pUpd.daysToPay ?? sl.daysToPay,
                          status: pUpd.status ?? sl.status,
                          ofWhichRechgd: pUpd.ofWhichRechgd !== undefined ? pUpd.ofWhichRechgd : sl.ofWhichRechgd,
                          costMonth: pUpd.costMonth !== undefined ? pUpd.costMonth : sl.costMonth
                        };
                      }
                      if (
                        matchesRestoredRow &&
                        Number(sl.slotNum) === Number(restored.slotNum || 1) &&
                        !(matchesEditedRow && Number(sNum) === Number(restored.slotNum || 1))
                      ) {
                        return {
                          ...sl,
                          ref: restored.ref || "",
                          amount: restored.amount || "",
                          sentDate: restored.sentDate || "",
                          daysToPay: restored.daysToPay || "",
                          status: restored.status || ""
                        };
                      }
                      return sl;
                    })
                  };
                }),
              };
            }));
          }}
        />
      )}
      {selectedJobForDetail && (
        <JobDetailModal
          isOpen={!!selectedJobForDetail}
          target={selectedJobForDetail}
          isAdmin={isAdmin}
          onClose={(saved) => {
            setSelectedJobForDetail(null);
            if (saved && invoicesClient?.clientId) {
              invalidateCachedClientData?.(invoicesClient.clientId);
              loadInvoicesInbox(invoicesClient, true, true);
              loadInvoicesJobs(invoicesClient, invoicesShowAll, true, true);
            }
          }}
          onJobSaved={(info) => {
            if (info?.draftEdits || info?.revenue !== undefined || info?.directCosts !== undefined || info?.rechargedExpenses !== undefined) {
              setInvoicesJobs((prevJobs) => {
                if (!prevJobs) return prevJobs;
                return prevJobs.map((job) => {
                  const targetJobUuid = info.jobUuid || selectedJobForDetail?.jobUuid || null;
                  const targetRowNum = info.rowNum || selectedJobForDetail?.rowNum;
                  const hasUuid = Boolean(
                    targetJobUuid &&
                    (job.jobUuid === targetJobUuid || job.rows?.some((r) => r.jobUuid === targetJobUuid))
                  );
                  const hasRow = Boolean(
                    targetRowNum &&
                    job.rows?.some((r) => Number(r.rowNum) === Number(targetRowNum))
                  );
                  const matchesName = (
                    job.client?.toLowerCase() === (selectedJobForDetail?.client || info.client || "").toLowerCase() &&
                    job.jobName?.toLowerCase() === (selectedJobForDetail?.jobName || info.jobName || "").toLowerCase()
                  );
                  if (!(hasUuid || hasRow || (!targetJobUuid && !targetRowNum && matchesName))) return job;

                  const nextRows = (job.rows || []).map((r, rIdx) => {
                    const nextRow = { ...r };
                    if (rIdx === 0 || (targetRowNum && Number(r.rowNum) === Number(targetRowNum))) {
                      if (info.draftEdits?.revenue !== undefined) nextRow.revenue = String(info.draftEdits.revenue);
                      else if (info.revenue !== undefined) nextRow.revenue = String(info.revenue);
                      if (info.draftEdits?.directCosts !== undefined) nextRow.directCosts = String(info.draftEdits.directCosts);
                      else if (info.directCosts !== undefined) nextRow.directCosts = String(info.directCosts);
                      if (info.draftEdits?.rechargedExpenses !== undefined) nextRow.rechargedExpenses = String(info.draftEdits.rechargedExpenses);
                      else if (info.rechargedExpenses !== undefined) nextRow.rechargedExpenses = String(info.rechargedExpenses);
                      if (info.draftEdits?.jobName !== undefined) nextRow.jobName = info.draftEdits.jobName;
                      if (info.draftEdits?.client !== undefined) nextRow.client = info.draftEdits.client;
                      if (info.draftEdits?.projectCode !== undefined) nextRow.projectCode = info.draftEdits.projectCode;
                      if (info.draftEdits?.startDate !== undefined) nextRow.startDate = info.draftEdits.startDate;
                      if (info.draftEdits?.endDate !== undefined) nextRow.endDate = info.draftEdits.endDate;
                    }
                    return nextRow;
                  });

                  const nextRevenueNum = parseFloat(String(nextRows[0]?.revenue || "").replace(/[£$€,\s]/g, "")) || 0;
                  const nextRechargedNum = parseFloat(String(nextRows[0]?.rechargedExpenses || "").replace(/[£$€,\s]/g, "")) || 0;
                  let realInvoicedTotal = 0;
                  for (const jr of nextRows) {
                    for (const slot of (jr.invoiceSlots || [])) {
                      const ref = String(slot.ref || "").trim();
                      if (ref && !isPlaceholderInvoice(ref, slot.status) && !isDraftInvoice(ref, slot.status)) {
                        realInvoicedTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
                      }
                    }
                  }
                  const uninvoicedAmount = (nextRevenueNum + nextRechargedNum) - realInvoicedTotal;

                  return {
                    ...job,
                    client: info.draftEdits?.client || job.client,
                    jobName: info.draftEdits?.jobName || job.jobName,
                    projectCode: info.draftEdits?.projectCode !== undefined ? info.draftEdits.projectCode : job.projectCode,
                    rows: nextRows,
                    uninvoicedAmount,
                  };
                });
              });
            }
            if (!info?.autoClosed) {
              if (invoicesClient?.clientId) {
                invalidateCachedClientData?.(invoicesClient.clientId);
              }
              loadInvoicesJobs(invoicesClient, invoicesShowAll, true, true);
            }
          }}
          onMarkPullPending={(pending) => {
            outgoingsPullPendingRef.current = (pending && typeof pending === "object")
              ? pending
              : { clientId: pending || invoicesClient?.clientId || "", clientName: invoicesClient?.clientName || "" };
          }}
        />
      )}
      {invoicesNewJob && (
        <InvoicesNewJobModal
          newJobData={invoicesNewJob}
          invoicesClient={invoicesClient}
          onClose={() => setInvoicesNewJob(null)}
          onMarkPullPending={(masterId) => outgoingsPullPendingRef.current = masterId}
          onSuccess={async (inv, createdJobSummary) => {
            if (addAssignedAppId) {
              addAssignedAppId(inv.invoiceNo, invoicesClient?.clientName);
              if (inv.reference && inv.reference !== inv.invoiceNo) {
                addAssignedAppId(inv.reference, invoicesClient?.clientName);
              }
            } else {
              setAssignedAppIds(prevSet => {
                const next = new Set(prevSet); next.add(inv.invoiceNo);
                return next;
              });
            }
            if (inv?.invoiceNo) {
              const remainingSelected = new Set(selectedInvoiceNos);
              remainingSelected.delete(inv.invoiceNo);
              if (remainingSelected.size !== selectedInvoiceNos.size) {
                setSelectedInvoiceNos(remainingSelected);
              }
              if (invoicesPlacingRef.current?.invoiceNo === inv.invoiceNo) {
                const nextRemaining = (invoicesInbox || []).find(
                  (i) => i.invoiceNo !== inv.invoiceNo && remainingSelected.has(i.invoiceNo)
                ) || null;
                setInvoicesPlacing(nextRemaining);
              }
            }
            setInvoicesInbox(prev => prev.filter(e => e.invoiceNo !== inv.invoiceNo));
            removeAssignedInvoiceAlert(inv.invoiceNo, inv.reference, invoicesClient?.clientName);
            setClientsWithFlags(prev => prev.map(c => {
              if (c.clientName !== invoicesClient?.clientName) return c;
              const updatedCounts = { ...(c.alertCounts || {}) };
              if (updatedCounts["invoiceDashboardDiscr"] > 0) updatedCounts["invoiceDashboardDiscr"]--;
              const updatedFlags = { ...(c.flags || {}) };
              if (updatedCounts["invoiceDashboardDiscr"] === 0) updatedFlags.invoiceDashboardDiscr = false;
              return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
            }));
            if (createdJobSummary?.rowNum) {
              const invAmt = parseFloat(stripCurrency(inv.amount)) || 0;
              const rechAmt = parseFloat(stripCurrency(createdJobSummary.rechargedExpenses)) || 0;
              const parsedRev = parseFloat(stripCurrency(createdJobSummary.revenue));
              const revAmt = Number.isFinite(parsedRev) ? parsedRev : Math.max(0, invAmt - rechAmt);
              const dirAmt = parseFloat(stripCurrency(createdJobSummary.directCosts)) || 0;
              const invRef = String(inv.invoiceNo || "").trim();
              const invStatus = inv.status || "";
              const isRealInv = Boolean(invRef && !isPlaceholderInvoice(invRef, invStatus) && !isDraftInvoice(invRef, invStatus));
              const uninvoicedAmount = (revAmt + rechAmt) - (isRealInv ? invAmt : 0);
              const jobClientName = createdJobSummary.client || inv.client || "";
              const createdJobName = createdJobSummary.jobName || inv.job || "";
              const createdProjectCode = createdJobSummary.projectCode || "";
              const createdProjectType = createdJobSummary.projectType || "Project";
              const isRetainerType = String(createdProjectType).toLowerCase().includes("retainer");
              const shouldPrependOptimistic = invoicesShowAll || uninvoicedAmount > 0 || isRetainerType;

              if (shouldPrependOptimistic) {
                const optimisticJob = {
                  client: jobClientName,
                  jobName: createdJobName,
                  projectCode: createdProjectCode,
                  ...(createdJobSummary.jobUuid ? { jobUuid: createdJobSummary.jobUuid } : {}),
                  isVariableRetainer: false,
                  rows: [
                    {
                      rowNum: createdJobSummary.rowNum,
                      isParent: true,
                      client: jobClientName,
                      jobName: createdJobName,
                      projectCode: createdProjectCode,
                      rechargedExpenses: rechAmt > 0 ? rechAmt.toFixed(2) : "",
                      splitStr: "",
                      revenue: revAmt.toFixed(2),
                      directCosts: dirAmt > 0 ? dirAmt.toFixed(2) : "",
                      vat: createdJobSummary.vatYesNo || "No",
                      projectRetainer: createdProjectType,
                      startDate: createdJobSummary.startDate || "",
                      endDate: createdJobSummary.endDate || "",
                      leftToInvoice: uninvoicedAmount.toFixed(2),
                      likelihood: null,
                      copiedToConf: null,
                      invoiceSlots: [
                        {
                          slotNum: 1,
                          amount: invAmt.toFixed(2),
                          ref: invRef,
                          sentDate: inv.sentDate || "",
                          daysToPay: createdJobSummary.daysToPay ?? 30,
                          status: invStatus,
                          ofWhichRechgd: createdJobSummary.ofWhichRechgd ?? "",
                          costMonth: createdJobSummary.costMonth || "",
                          highlighted: false,
                        },
                        { slotNum: 2, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", ofWhichRechgd: "", costMonth: "", highlighted: false },
                        { slotNum: 3, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", ofWhichRechgd: "", costMonth: "", highlighted: false },
                      ],
                      expenseSlots: [
                        { slotNum: 1, description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: "", highlighted: false },
                        { slotNum: 2, description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: "", highlighted: false },
                        { slotNum: 3, description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: "", highlighted: false },
                      ],
                    },
                  ],
                  uninvoicedAmount,
                };
                setInvoicesJobs((prev) => (Array.isArray(prev) ? [optimisticJob, ...prev] : prev));
              }

              const targetDesc = `${jobClientName ? `${jobClientName} — ` : ""}${createdJobName}`;
              setPlacementToast({
                message: `Created job "${targetDesc}" and placed invoice #${invRef} (£${invAmt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`,
              });
            }
            if (invoicesClient?.clientId) {
              invalidateCachedClientData?.(invoicesClient.clientId);
            }
            loadInvoicesJobs(invoicesClient, invoicesShowAll, true, true);
          }}
        />
      )}

      <style>{`
        .pma-invoices-mobile-cards {
          display: none;
        }
        @media (max-width: 768px) {
          .pma-invoices-inbox-grid {
            max-height: 185px;
            overflow-y: auto;
            -webkit-overflow-scrolling: touch;
            padding-right: 2px;
          }
          .pma-invoices-desktop-table {
            display: none !important;
          }
          .pma-invoices-mobile-cards {
            display: flex;
            flex-direction: column;
            gap: 10px;
          }
        }
      `}</style>

      {invoicesSubTab === "byJob" && selectedInvoices.length > 0 && (() => {
        const totalAmt = selectedInvoices.reduce((s, inv) => s + (parseFloat(inv.amount) || 0), 0);
        return (
          <div style={{
            background: "#1a56db",
            color: "#fff",
            padding: "10px 16px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            fontSize: "13px",
            borderRadius: "8px",
            margin: isModalOverlay ? "12px 16px 0" : "0 20px 12px",
            boxShadow: "0 4px 14px rgba(26,86,219,0.25)",
            position: "sticky",
            top: "8px",
            zIndex: 40,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <span style={{ fontWeight: "700", background: "rgba(255,255,255,0.2)", padding: "2px 8px", borderRadius: "10px" }}>
                {selectedInvoices.length} {selectedInvoices.length === 1 ? "invoice" : "invoices"} selected
              </span>
              <span>Total: <strong>£{totalAmt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></span>
              <span style={{ opacity: 0.9 }}>· Select a job below to place</span>
            </div>
            <button
              type="button"
              onClick={clearInvoiceSelection}
              style={{
                background: "rgba(255,255,255,0.2)",
                border: "none",
                color: "#fff",
                borderRadius: "4px",
                padding: "5px 14px",
                cursor: "pointer",
                fontSize: "12px",
                fontWeight: "600",
              }}
            >
              Cancel
            </button>
          </div>
        );
      })()}

      <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: isModalOverlay ? "16px 24px 32px" : "20px 32px 60px", boxSizing: "border-box" }}>
        {!isModalOverlay && (
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "16px",
              marginBottom: "20px",
              background: "#ffffff",
              padding: "16px 20px",
              borderRadius: "8px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
              border: "1px solid #e2e8f0",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              {invoicesClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    if (managedClient && onClearManagedClient) {
                      onClearManagedClient();
                    } else {
                      setInvoicesClient(null);
                      setInvoicesInbox([]);
                      setInvoicesJobs(null);
                      onSelectClient?.(null);
                    }
                  }}
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    cursor: "pointer",
                    padding: "6px 12px",
                    fontSize: "16px",
                    color: "#475569",
                    lineHeight: 1,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    transition: "all 0.15s ease",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = "#f1f5f9";
                    e.currentTarget.style.borderColor = "#94a3b8";
                    e.currentTarget.style.color = "#0f172a";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = "#ffffff";
                    e.currentTarget.style.borderColor = "#cbd5e1";
                    e.currentTarget.style.color = "#475569";
                  }}
                  title="Back to client list"
                >
                  ←
                </button>
              )}
              <div>
                <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
                  <span>Invoices</span>
                </h1>
                {invoicesClient && (
                  <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                    {invoicesClient.clientName}
                  </div>
                )}
              </div>
            </div>

            {invoicesClient && (
              <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                <button
                  className="triage-btn"
                  disabled={invoicesJobsLoading || invoicesInboxLoading}
                  onClick={() => {
                    loadInvoicesInbox(invoicesClient, true);
                    loadInvoicesJobs(invoicesClient, invoicesShowAll, false, true);
                  }}
                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", display: "inline-flex", alignItems: "center", gap: "6px", opacity: (invoicesJobsLoading || invoicesInboxLoading) ? 0.7 : 1 }}
                  title={isAdmin ? "Refresh jobs and invoices from live sheets" : "Refresh jobs and invoices"}
                >
                  {(invoicesJobsLoading || invoicesInboxLoading) ? <><Spinner size={12} color="#475569" /> Refreshing...</> : "↻ Refresh"}
                </button>
              </div>
            )}
          </div>
        )}

        {noInvClient && (
          <EditClientSelector
            clients={allOutgoingsClients || []}
            onSelectClient={(c) => {
              const targetName = String(c?.clientName || c?.name || "").trim().toLowerCase();
              const fullC =
                (allOutgoingsClients || []).find(item => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId) ||
                (clientsWithFlags || []).find(item => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId) ||
                c;
              prevInitialClientRef.current = fullC;
              setInvoicesClient(fullC);
              setInvoicesJobs(null);
              setInvoicesInbox([]);
              setInvoicesJobsLoading(true);
              onSelectClient?.(fullC);
              setInvoicesShowAll(false);
              if (fullC.clientId) {
                loadInvoicesInbox(fullC);
                loadInvoicesJobs(fullC, false);
              }
            }}
            loading={(allOutgoingsClients || []).length === 0}
            title="Select a client to view and edit invoices:"
            renderExtra={(c) => {
              const hasFlag = clientsWithFlags?.some(
                f => f.clientName === c.clientName && f.flags?.invoiceDashboardDiscr
              );
              if (!hasFlag) return null;
              return (
                <span style={{ fontSize: "11px", background: "#f59e0b", color: "#fff", borderRadius: "10px", padding: "1px 7px", fontWeight: "600" }}>
                  Invoices to assign
                </span>
              );
            }}
          />
        )}

        {!noInvClient && (
          <>
            {/* Subtabs: By job / By invoice no. */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "16px", borderBottom: "1px solid #e0e0e0" }}>
              <div style={{ display: "flex", gap: "8px" }}>
                <a
                  href={`/pma?nav=invoices&subtab=byJob${invoicesClient?.clientName ? `&client=${encodeURIComponent(invoicesClient.clientName)}` : ""}`}
                  onClick={(e) => {
                    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                      e.preventDefault();
                      setInvoicesSubTab("byJob");
                    }
                  }}
                  style={{
                    padding: "8px 16px",
                    background: "none",
                    border: "none",
                    borderBottom: invoicesSubTab === "byJob" ? "2px solid #0066cc" : "2px solid transparent",
                    color: invoicesSubTab === "byJob" ? "#0066cc" : "#666",
                    fontWeight: invoicesSubTab === "byJob" ? "700" : "500",
                    fontSize: "14px",
                    cursor: "pointer",
                    textDecoration: "none",
                    display: "inline-block",
                    boxSizing: "border-box"
                  }}
                >
                  By job
                </a>
                <a
                  href={`/pma?nav=invoices&subtab=byInvoiceNo${invoicesClient?.clientName ? `&client=${encodeURIComponent(invoicesClient.clientName)}` : ""}`}
                  onClick={(e) => {
                    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                      e.preventDefault();
                      setInvoicesSubTab("byInvoiceNo");
                      clearInvoiceSelection();
                      if (!invoicesShowAll && invoicesClient) {
                        setInvoicesShowAll(true);
                        loadInvoicesJobs(invoicesClient, true);
                      }
                    }
                  }}
                  style={{
                    padding: "8px 16px",
                    background: "none",
                    border: "none",
                    borderBottom: invoicesSubTab === "byInvoiceNo" ? "2px solid #0066cc" : "2px solid transparent",
                    color: invoicesSubTab === "byInvoiceNo" ? "#0066cc" : "#666",
                    fontWeight: invoicesSubTab === "byInvoiceNo" ? "700" : "500",
                    fontSize: "14px",
                    cursor: "pointer",
                    textDecoration: "none",
                    display: "inline-block",
                    boxSizing: "border-box"
                  }}
                >
                  By invoice no.
                </a>
              </div>
              {isModalOverlay && invoicesClient && (
                <div style={{ display: "flex", gap: "8px", alignItems: "center", paddingBottom: "6px" }}>
                  <button
                    className="triage-btn"
                    disabled={invoicesJobsLoading || invoicesInboxLoading}
                    onClick={() => {
                      loadInvoicesInbox(invoicesClient, true);
                      loadInvoicesJobs(invoicesClient, invoicesShowAll, false, true);
                    }}
                    style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", display: "inline-flex", alignItems: "center", gap: "6px", opacity: (invoicesJobsLoading || invoicesInboxLoading) ? 0.7 : 1 }}
                    title={isAdmin ? "Refresh jobs and invoices from live sheets" : "Refresh jobs and invoices"}
                  >
                    {(invoicesJobsLoading || invoicesInboxLoading) ? <><Spinner size={12} color="#475569" /> Refreshing...</> : "↻ Refresh"}
                  </button>
                </div>
              )}
            </div>

            {invoicesSubTab === "byJob" && (
              <div style={{ background: "#fff", border: `1px solid ${invoicesInbox.length > 0 ? "#ffc107" : "#e0e0e0"}`, borderRadius: "10px", padding: "14px 16px", marginBottom: "16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: invoicesInbox.length > 0 ? "8px" : "0" }}>
                  <div style={{ fontSize: "13px", fontWeight: "700", color: invoicesInbox.length > 0 ? "#e65100" : "#888" }}>
                    {invoicesInboxLoading && invoicesInbox.length === 0 ? (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", color: "#1d4ed8" }}>
                        <Spinner size={13} color="#2563eb" /> Synchronising unmatched invoices from accounting...
                      </span>
                    ) : invoicesInbox.length > 0 ? (
                      `Unmatched invoices (${invoicesInbox.length}) - select one or more invoices, then place against a job`
                    ) : (
                      "No unmatched invoices - inbox is clear ✓"
                    )}
                  </div>
                  {invoicesInbox.length > 0 && (
                    <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                      {selectedInvoices.length < invoicesInbox.length && (
                        <button
                          type="button"
                          onClick={selectAllInvoices}
                          style={{
                            fontSize: "11px",
                            padding: "4px 10px",
                            background: "#f0f4ff",
                            border: "1px solid #bfdbfe",
                            borderRadius: "5px",
                            cursor: "pointer",
                            color: "#1d4ed8",
                            fontWeight: "600",
                          }}
                        >
                          Select all ({invoicesInbox.length})
                        </button>
                      )}
                      {selectedInvoices.length > 0 && (
                        <button
                          type="button"
                          onClick={clearInvoiceSelection}
                          style={{
                            fontSize: "11px",
                            padding: "4px 10px",
                            background: "#f8fafc",
                            border: "1px solid #cbd5e1",
                            borderRadius: "5px",
                            cursor: "pointer",
                            color: "#64748b",
                          }}
                        >
                          Clear selection
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {invoicesInbox.length > 0 && (
                  <div className="pma-invoices-inbox-grid" style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                    {invoicesInbox.map(inv => {
                      const isSelected = selectedInvoiceNos.has(inv.invoiceNo) || (!selectedInvoiceNos.size && invoicesPlacing?.invoiceNo === inv.invoiceNo);
                      const isCreditNote = Boolean(
                        inv.isCreditNote ||
                        String(inv.invoiceType || "").toUpperCase() === "ACCRECCREDIT" ||
                        String(inv.invoiceType || "").toUpperCase() === "CREDITMEMO" ||
                        Number(inv.amount) < -0.005
                      );
                      const fmtSigned = (n) => {
                        const num = Number(n) || 0;
                        return num < -0.004 ? `-£${Math.abs(num).toFixed(2)}` : `£${num.toFixed(2)}`;
                      };
                      return (
                        <div key={inv.invoiceNo}
                          onClick={() => toggleInvoiceSelection(inv)}
                          style={{
                            padding: "8px 12px", borderRadius: "8px",
                            background: isSelected ? "#1a56db" : isCreditNote ? "#fff1f2" : "#fff8e1",
                            color: isSelected ? "#fff" : "#333",
                            border: `1px solid ${isSelected ? "#1a56db" : isCreditNote ? "#fecdd3" : "#ffe082"}`,
                            fontSize: "12px", minWidth: "160px",
                            cursor: "pointer",
                            transition: "all 0.15s ease",
                            boxShadow: isSelected ? "0 2px 4px rgba(26,86,219,0.25)" : "none",
                            userSelect: "none",
                          }}>
                          <div>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                              <div style={{ fontWeight: "700", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                <span>#{inv.invoiceNo} - {fmtSigned(inv.amount)}</span>
                                {isCreditNote && (
                                  <span style={{
                                    fontSize: "10px", fontWeight: "700", padding: "1px 5px", borderRadius: "4px",
                                    background: isSelected ? "rgba(255,255,255,0.22)" : "#fee2e2",
                                    color: isSelected ? "#ffffff" : "#991b1b",
                                  }}>
                                    Credit note
                                  </span>
                                )}
                              </div>
                              <input
                                type="checkbox"
                                checked={isSelected}
                                readOnly
                                aria-label={`Select invoice #${inv.invoiceNo}`}
                                style={{ cursor: "pointer", accentColor: "#ffffff", margin: "2px 0 0", width: "14px", height: "14px", flexShrink: 0 }}
                              />
                            </div>
                            <div style={{ opacity: 0.85 }}>{inv.client}{inv.job ? ` - ${inv.job}` : ""}</div>
                            <div style={{ opacity: 0.7 }}>{inv.sentDate}{inv.status ? ` · ${inv.status}` : ""}</div>
                            {isCreditNote && Array.isArray(inv.allocatedInvoiceNumbers) && inv.allocatedInvoiceNumbers.length > 0 && (
                              <div style={{ opacity: 0.85, fontSize: "11px", marginTop: "2px" }}>
                                Allocated to: {inv.allocatedInvoiceNumbers.map((n) => `#${n}`).join(", ")}
                              </div>
                            )}
                            {Math.abs(Number(inv.detectedRechargedAmount) || 0) > 0.005 && (
                              <div style={{
                                display: "inline-block",
                                marginTop: "4px",
                                padding: "1px 6px",
                                borderRadius: "10px",
                                fontSize: "10px",
                                fontWeight: "600",
                                background: isSelected ? "rgba(255,255,255,0.22)" : "#dbeafe",
                                color: isSelected ? "#ffffff" : "#1d4ed8",
                              }}>
                                Incl. {fmtSigned(inv.detectedRechargedAmount)} recharged
                              </div>
                            )}
                          </div>
                          <div style={{ display: "flex", gap: "6px", marginTop: "6px", flexWrap: "wrap" }}>
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                setViewingInvoiceDetails({
                                  invoiceNo: inv.invoiceNo,
                                  initialLineItems: Array.isArray(inv.lineItems) ? inv.lineItems : [],
                                  fallbackSummary: {
                                    client: inv.client,
                                    jobName: inv.job,
                                    amount: inv.amount,
                                    grossAmount: inv.grossAmount,
                                    vatAmount: inv.vatAmount,
                                    sentDate: inv.sentDate,
                                    dueDate: inv.dueDate,
                                    fullyPaidDate: inv.fullyPaidOn,
                                    status: inv.status,
                                    currencyCode: inv.currency,
                                    rechargedAmountGbp: inv.detectedRechargedAmount || 0,
                                  },
                                });
                              }}
                              title="View full invoice details and line breakdown"
                              style={{
                                fontSize: "10px", padding: "2px 8px",
                                background: isSelected ? "rgba(255,255,255,0.22)" : "#ffffff",
                                border: `1px solid ${isSelected ? "rgba(255,255,255,0.45)" : "#bfdbfe"}`,
                                borderRadius: "4px", cursor: "pointer",
                                color: isSelected ? "#fff" : "#1d4ed8", fontWeight: "600", whiteSpace: "nowrap"
                              }}
                            >
                              Details
                            </button>
                            <button onClick={e => { e.stopPropagation(); setInvoicesNewJob({ inv }); }}
                              title="Create new job for this invoice"
                              style={{
                                fontSize: "10px", padding: "2px 8px",
                                background: isSelected ? "rgba(255,255,255,0.2)" : "#f0f0f0",
                                border: `1px solid ${isSelected ? "rgba(255,255,255,0.4)" : "#ccc"}`,
                                borderRadius: "4px", cursor: "pointer",
                                color: isSelected ? "#fff" : "#555", whiteSpace: "nowrap"
                              }}>
                              + New job
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {(invoicesJobsLoading || !invoicesJobs) && !invoicesJobs && (
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 16px", marginBottom: "12px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", color: "#1e40af", fontSize: "13px", fontWeight: 600 }}>
                  <Spinner size={14} color="#2563eb" />
                  <span>Loading confirmed jobs and invoice allocations for {invoicesClient?.clientName || "client"}...</span>
                </div>
                <PmaInvoicesTableSkeleton />
              </div>
            )}
            {invoicesJobs && (
              <>
                {invoicesSubTab === "byJob" && (
                  <>
                    {/* Description Banner & Toggle */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: "10px",
                        padding: "10px 16px",
                        background: invoicesShowAll ? "#f8fafc" : "#eff6ff",
                        border: `1px solid ${invoicesShowAll ? "#e2e8f0" : "#bfdbfe"}`,
                        borderRadius: "8px",
                        marginBottom: "12px"
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", color: invoicesShowAll ? "#334155" : "#1e40af" }}>
                        <span style={{ fontSize: "15px" }}>ℹ️</span>
                        <span>
                          {invoicesShowAll ? (
                            <>Showing <strong>all confirmed jobs</strong> ({invoicesJobs.length} jobs). Jobs that have already been fully invoiced are visible.</>
                          ) : (
                            <>By default showing jobs with <strong>revenue left to invoice</strong> ({invoicesJobs.length} jobs). Fully invoiced jobs are hidden.</>
                          )}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const next = !invoicesShowAll;
                          setInvoicesShowAll(next);
                          loadInvoicesJobs(invoicesClient, next);
                        }}
                        disabled={invoicesJobsLoading}
                        style={{
                          padding: "5px 12px",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: "600",
                          color: "#1e293b",
                          cursor: invoicesJobsLoading ? "default" : "pointer",
                          boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
                          transition: "all 0.15s ease",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          opacity: invoicesJobsLoading ? 0.7 : 1,
                        }}
                      >
                        {invoicesJobsLoading && <Spinner size={11} color="#1e293b" />}
                        {invoicesShowAll ? "Show only uninvoiced jobs" : "Show all jobs"}
                      </button>
                    </div>

                    {/* Search Bar for Jobs */}
                    <div
                      ref={jobsSearchSectionRef}
                      style={{
                        marginBottom: "14px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: "10px",
                        scrollMarginTop: selectedInvoices.length > 0 ? "68px" : "10px",
                      }}
                    >
                      <div style={{ position: "relative", width: "100%", maxWidth: "340px" }}>
                        <span style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", color: "#94a3b8", fontSize: "14px", pointerEvents: "none" }}>🔍</span>
                        <DeferredSearchInput
                          bare
                          className="pma-invoices-search-input"
                          type="text"
                          placeholder="Search jobs..."
                          value={jobsSearchTerm}
                          onChange={e => setJobsSearchTerm(e.target.value)}
                          onFocus={() => {
                            jobsSearchFocusedRef.current = true;
                            scrollSearchIntoViewOnMobile();
                          }}
                          onBlur={() => {
                            jobsSearchFocusedRef.current = false;
                          }}
                          showClearButton
                          spinnerSize={12}
                          spinnerRight="8px"
                          style={{
                            width: "100%",
                            padding: "7px 44px 7px 32px",
                            borderRadius: "6px",
                            border: "1px solid #cbd5e1",
                            fontSize: "13px",
                            outline: "none",
                            boxSizing: "border-box",
                            backgroundColor: "#ffffff",
                          }}
                        />
                      </div>
                    </div>

                    {placementToast && (
                      <div
                        role="status"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "12px",
                          padding: "10px 14px",
                          marginBottom: "12px",
                          borderRadius: "8px",
                          background: "#f0fdf4",
                          border: "1px solid #86efac",
                          color: "#166534",
                          fontSize: "13px",
                          fontWeight: "600",
                        }}
                      >
                        <span>{placementToast.message}</span>
                        <button
                          type="button"
                          onClick={() => setPlacementToast(null)}
                          aria-label="Dismiss confirmation"
                          style={{
                            background: "none",
                            border: "none",
                            color: "#166534",
                            cursor: "pointer",
                            fontSize: "16px",
                            lineHeight: 1,
                            padding: "2px 4px",
                          }}
                        >
                          ×
                        </button>
                      </div>
                    )}

                    {/* ========================================================================= */}
                    {/* MODERN VIEW                                                               */}
                    {/* ========================================================================= */}
                    {viewMode === "modern" && (
                      <>
                        <div className="pma-invoices-desktop-table" style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", boxShadow: "0 1px 3px rgba(0,0,0,0.04)", overflowX: "auto" }}>
                          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "12px", minWidth: "1200px" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", fontSize: "11px", fontWeight: "600", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                <th style={{ padding: "10px 10px", width: "36px", textAlign: "center" }}></th>
                                <th style={{ padding: "10px 12px", width: "160px", textAlign: "left" }}>Client</th>
                                <th style={{ padding: "10px 12px", width: "200px", textAlign: "left" }}>Job name</th>
                                <th style={{ padding: "10px 10px", width: "80px", textAlign: "left" }}>Code</th>
                                <th style={{ padding: "10px 10px", width: "110px", textAlign: "left" }}>Type</th>
                                <th style={{ padding: "10px 10px", width: "110px", textAlign: "left" }}>Revenue</th>
                                <th style={{ padding: "10px 10px", width: "100px", textAlign: "left" }}>Direct costs</th>
                                <th style={{ padding: "10px 10px", width: "150px", textAlign: "left" }}>Dates</th>
                                <th style={{ padding: "10px 10px", minWidth: "340px", textAlign: "left" }}>Invoices</th>
                                <th style={{ padding: "10px 8px", width: "160px", textAlign: "center" }}>Actions</th>
                              </tr>
                            </thead>
                            <tbody>
                              {groupedFilteredJobs.length === 0 ? (
                                <tr>
                                  <td colSpan={10} style={{ padding: "36px", textAlign: "center", color: "#64748b" }}>
                                    No matching jobs found.
                                  </td>
                                </tr>
                              ) : (
                                groupedFilteredJobs.map((job, jobIdx) => {
                                  if (job.isVariableRetainerSeries) {
                                    const seriesKey = job.seriesKey;
                                    const isSeriesExpanded = expandedRetainerKeys.has(seriesKey) || Boolean(jobsSearchTerm.trim());
                                    const isPlacing = selectedInvoices.length > 0 || !!invoicesPlacing;
                                    const activePlaceList = selectedInvoices.length > 0 ? selectedInvoices : (invoicesPlacing ? [invoicesPlacing] : []);
                                    const totalSeriesUninvoiced = (job.varSeriesMonths || []).reduce((sum, m) => sum + Math.max(0, Number(m.uninvoicedAmount) || 0), 0);
                                    const matchingMonthsCount = (job.varSeriesMonths || []).filter((m) =>
                                      selectedInvoiceMonthKeys.has(toAssignmentMonthKey(m.rows?.[0]?.startDate))
                                    ).length;
                                    const { visibleMonths, hiddenFutureCount } = getVisibleVarSeriesMonths(job.varSeriesMonths || [], {
                                      showAllFuture: expandedAllFutureSeriesKeys.has(seriesKey),
                                      searchTerm: jobsSearchTerm,
                                      matchingMonthKeys: selectedInvoiceMonthKeys,
                                    });
                                    const formattedSeriesEnd = formatJobEndDateDisplay(job.endDate, "-");

                                    return (
                                      <React.Fragment key={seriesKey}>
                                        <tr
                                          onClick={() => toggleRetainerExpand(seriesKey)}
                                          style={{
                                            borderBottom: isSeriesExpanded ? "1px solid #f1f5f9" : "1px solid #e2e8f0",
                                            backgroundColor: matchingMonthsCount > 0 && !isSeriesExpanded ? "#f0fdf4" : "#ffffff",
                                            cursor: "pointer",
                                            transition: "background-color 0.1s ease",
                                          }}
                                          onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = "#f8fafc"; }}
                                          onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = matchingMonthsCount > 0 && !isSeriesExpanded ? "#f0fdf4" : "#ffffff"; }}
                                          title={isSeriesExpanded ? "Collapse monthly schedule" : "Expand to choose a retainer month"}
                                        >
                                          <td style={{ padding: "8px 6px", textAlign: "center", verticalAlign: "top" }}>
                                            <button
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); toggleRetainerExpand(seriesKey); }}
                                              style={{ background: "none", border: "none", color: "#64748b", cursor: "pointer", padding: "2px 4px", fontSize: "11px", lineHeight: 1 }}
                                              title={isSeriesExpanded ? "Collapse retainer months" : `Expand all ${job.varSeriesMonths.length} retainer months`}
                                            >
                                              {isSeriesExpanded ? "▼" : "▶"}
                                            </button>
                                          </td>
                                          <td style={{ padding: "8px 12px", verticalAlign: "top", fontWeight: "600", color: "#0f172a" }}>
                                            {job.client}
                                          </td>
                                          <td style={{ padding: "8px 12px", verticalAlign: "top" }}>
                                            <div style={{ fontWeight: "600", color: "#1e293b" }}>{job.seriesName}</div>
                                            {matchingMonthsCount > 0 && (
                                              <span style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "999px", background: "#dcfce7", color: "#166534", border: "1px solid #86efac", fontSize: "10px", fontWeight: "600" }}>
                                                Includes matching invoice month
                                              </span>
                                            )}
                                          </td>
                                          <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#64748b", fontSize: "11px" }}>
                                            {job.projectCode || "-"}
                                          </td>
                                          <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                            <button
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); toggleRetainerExpand(seriesKey); }}
                                              style={{
                                                display: "inline-flex",
                                                alignItems: "center",
                                                gap: "4px",
                                                padding: "2px 8px",
                                                borderRadius: "12px",
                                                background: "#f0fdf4",
                                                color: "#166534",
                                                border: "1px solid #bbf7d0",
                                                fontSize: "11px",
                                                fontWeight: "600",
                                                cursor: "pointer",
                                              }}
                                            >
                                              <span>Retainer (variable · {job.varSeriesMonths.length}m)</span>
                                            </button>
                                          </td>
                                          <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                            <div style={{ fontWeight: "600", color: "#0f172a" }}>{formatCurrency(job.baseRev)}/m</div>
                                            {totalSeriesUninvoiced > 0 && (
                                              <div style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "10px", fontWeight: "600" }}>
                                                £{totalSeriesUninvoiced.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                              </div>
                                            )}
                                          </td>
                                          <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569" }}>
                                            {job.baseDC > 0 ? `${formatCurrency(job.baseDC)}/m` : "-"}
                                          </td>
                                          <td style={{ padding: "8px 10px", verticalAlign: "top", fontSize: "11px", color: "#475569", whiteSpace: "nowrap" }}>
                                            <div>{job.startDate || "-"}</div>
                                            <div style={{ color: "#94a3b8" }}>{formattedSeriesEnd !== "-" ? `to ${formattedSeriesEnd}` : ""}</div>
                                          </td>
                                          <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569", fontSize: "11.5px" }}>
                                            {isSeriesExpanded ? (
                                              <span>Select a specific month row below</span>
                                            ) : (
                                              <span>{job.varSeriesMonths.length} uninvoiced months — click to expand</span>
                                            )}
                                          </td>
                                          <td style={{ padding: "8px 10px", verticalAlign: "top", textAlign: "center" }}>
                                            <button
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); toggleRetainerExpand(seriesKey); }}
                                              style={{
                                                padding: "5px 10px",
                                                borderRadius: "6px",
                                                border: "1px solid #cbd5e1",
                                                background: "#ffffff",
                                                color: "#1e293b",
                                                fontSize: "11px",
                                                fontWeight: "600",
                                                cursor: "pointer",
                                                whiteSpace: "nowrap",
                                              }}
                                            >
                                              {isSeriesExpanded ? "Hide months" : "Choose month"}
                                            </button>
                                          </td>
                                        </tr>

                                        {isSeriesExpanded && visibleMonths.map((mrJob, mIdx) => {
                                          const jr = mrJob.rows?.[0] || {};
                                          const mLabel = formatAssignmentMonthYear(jr.startDate) || getRetainerRowMonthLabel(jr, mIdx, mrJob);
                                          const mKey = toAssignmentMonthKey(jr.startDate);
                                          const isMatchingMonth = Boolean(mKey && selectedInvoiceMonthKeys.has(mKey));
                                          const mRevenue = parseFloat(String(jr.revenue || "").replace(/[£$€,\s]/g, "")) || 0;
                                          const mRecharged = parseFloat(String(jr.rechargedExpenses || "").replace(/[£$€,\s]/g, "")) || 0;
                                          const mTotalInvoiced = (mrJob.rows || []).reduce((sum, r) => sum + (r.invoiceSlots || []).reduce((s, slot) => {
                                            const isReal = slot.ref && !isPlaceholderInvoice(slot.ref, slot.status) && !isDraftInvoice(slot.ref, slot.status);
                                            return s + (isReal ? (parseFloat(String(slot.amount).replace(/[£$€,\s]/g, "")) || 0) : 0);
                                          }, 0), 0);
                                          const mUninvoiced = (mRevenue + mRecharged) - mTotalInvoiced;
                                          const rawRowInvoices = getJobInvoiceItems(mrJob, false);
                                          const displayInvoiceItems = groupSlotItemsForDisplay(rawRowInvoices, "invoice");
                                          const isNewRowPlacing = invoicesSavingCell === getNewRowSavingKey(mrJob);
                                          const isAnyRowPlacing = isNewRowPlacing || (mrJob.rows || []).some(r => String(invoicesSavingCell || "").startsWith(`${r.rowNum}-`));
                                          const isSavingIntoEmptyOrNewSlot = isAnyRowPlacing && !displayInvoiceItems.some(item => `${item.rowNum}-${item.slotNum}` === invoicesSavingCell);
                                          const isLastMonthRow = mIdx === visibleMonths.length - 1 && hiddenFutureCount === 0;

                                          return (
                                            <tr
                                              key={mrJob.jobUuid || jr.rowNum || `${seriesKey}_${mIdx}`}
                                              onClick={() => {
                                                if (activePlaceList.length > 0) {
                                                  handleInitiateJobPlacement(mrJob, jr.rowNum || null, activePlaceList, mLabel);
                                                }
                                              }}
                                              style={{
                                                borderBottom: isLastMonthRow ? "1px solid #e2e8f0" : "1px solid #f1f5f9",
                                                backgroundColor: isMatchingMonth ? "#f0fdf4" : "#f8fafc",
                                                cursor: isPlacing ? "pointer" : "default",
                                                transition: "background-color 0.1s ease",
                                              }}
                                              onMouseEnter={(e) => {
                                                if (isPlacing) e.currentTarget.style.backgroundColor = isMatchingMonth ? "#dcfce7" : "#eff6ff";
                                              }}
                                              onMouseLeave={(e) => {
                                                if (isPlacing) e.currentTarget.style.backgroundColor = isMatchingMonth ? "#f0fdf4" : "#f8fafc";
                                              }}
                                              title={isPlacing ? `Click to place against ${mrJob.jobName}` : undefined}
                                            >
                                              <td style={{ padding: "8px 6px" }} />
                                              <td style={{ padding: "8px 12px", verticalAlign: "top", fontSize: "11px", color: "#64748b" }}>
                                                {isMatchingMonth && (
                                                  <span style={{ display: "inline-block", padding: "1px 6px", borderRadius: "999px", background: "#dcfce7", color: "#166534", border: "1px solid #86efac", fontSize: "10px", fontWeight: "700" }}>
                                                    Matches invoice
                                                  </span>
                                                )}
                                              </td>
                                              <td style={{ padding: "8px 12px", verticalAlign: "top" }}>
                                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", paddingLeft: "8px" }}>
                                                  <div>
                                                    <div style={{ fontWeight: "700", color: "#0f172a", fontSize: "12px" }}>↳ {mLabel}</div>
                                                    <div style={{ fontSize: "11px", color: "#64748b" }}>{mrJob.jobName}</div>
                                                  </div>
                                                  <button
                                                    type="button"
                                                    onClick={(e) => {
                                                      e.stopPropagation();
                                                      const rawCode = String(mrJob.projectCode || jr.projectCode || "").trim();
                                                      const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
                                                      setSelectedJobForDetail({
                                                        client: mrJob.client,
                                                        endClientName: mrJob.client,
                                                        jobName: mrJob.jobName,
                                                        projectCode: cleanCode,
                                                        jobUuid: mrJob.jobUuid || jr.jobUuid || null,
                                                        rowNum: jr.rowNum,
                                                        tabName: "Confirmed",
                                                        clientId: invoicesClient?.clientId,
                                                        clientName: invoicesClient?.clientName,
                                                        crmTool: invoicesClient?.crmTool,
                                                        crmDrives: invoicesClient?.crmDrives
                                                      });
                                                    }}
                                                    style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "4px", padding: "2px 7px", fontSize: "11px", color: "#475569", cursor: "pointer", fontWeight: "600", whiteSpace: "nowrap" }}
                                                  >
                                                    Edit job
                                                  </button>
                                                </div>
                                              </td>
                                              <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#64748b", fontSize: "11px" }}>
                                                {jr.projectCode || "-"}
                                              </td>
                                              <td style={{ padding: "8px 10px", verticalAlign: "top", fontSize: "10.5px", color: "#475569", fontWeight: "600" }}>
                                                {mLabel}
                                              </td>
                                              <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                                <div style={{ fontWeight: "600", color: "#0f172a" }}>{formatCurrency(jr.revenue) || jr.revenue}</div>
                                                {mRecharged > 0 && (
                                                  <div style={{ fontSize: "10.5px", color: "#475569", marginTop: "2px" }}>+ {formatCurrency(mRecharged)} recharged</div>
                                                )}
                                                {mUninvoiced > 0 && (
                                                  <div style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "10px", fontWeight: "600" }}>
                                                    £{mUninvoiced.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                                  </div>
                                                )}
                                              </td>
                                              <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569" }}>
                                                {formatCurrency(jr.directCosts) || jr.directCosts || "-"}
                                              </td>
                                              <td style={{ padding: "8px 10px", verticalAlign: "top", fontSize: "11px", color: "#475569", whiteSpace: "nowrap" }}>
                                                <div>{jr.startDate || "-"}</div>
                                                <div style={{ color: "#94a3b8" }}>{jr.endDate ? `to ${formatJobEndDateDisplay(jr.endDate)}` : ""}</div>
                                              </td>
                                              <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                                {displayInvoiceItems.length === 0 ? (
                                                  isAnyRowPlacing ? (
                                                    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", padding: "5px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                                      <Spinner size={11} color="#2563eb" /> Placing invoice...
                                                    </div>
                                                  ) : (
                                                    <span style={{ color: "#94a3b8", fontSize: "11px", fontStyle: "italic" }}>No invoices found.</span>
                                                  )
                                                ) : (
                                                  <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "6px", width: "100%" }}>
                                                    {displayInvoiceItems.map((invItem, itemIdx) => {
                                                      const isPlhdr = isPlaceholderInvoice(invItem.ref, invItem.status) ||
                                                        String(invItem.ref || "").toUpperCase().startsWith("PLACE") ||
                                                        String(invItem.ref || "").toUpperCase().startsWith("MANUAL") ||
                                                        (!invItem.ref && !!invItem.amount);
                                                      const cellSavingKey = `${invItem.rowNum}-${invItem.slotNum}`;
                                                      const isSaving = invoicesSavingCell === cellSavingKey;
                                                      return (
                                                        <div
                                                          key={itemIdx}
                                                          onClick={(e) => {
                                                            e.stopPropagation();
                                                            if (isSaving) return;
                                                            setInvoicesEditSlot({
                                                              rowNum: invItem.rowNum,
                                                              slotNum: invItem.slotNum,
                                                              slot: invItem,
                                                              jobClient: mrJob.client,
                                                              jobName: mrJob.jobName,
                                                              job: mrJob,
                                                            });
                                                          }}
                                                          style={{
                                                            padding: "6px 8px",
                                                            borderRadius: "6px",
                                                            border: isPlhdr ? "1px dashed #c084fc" : "1px solid #e2e8f0",
                                                            background: isPlhdr ? "#faf5ff" : "#ffffff",
                                                            boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                                                            cursor: isSaving ? "default" : "pointer",
                                                            width: "100%",
                                                            boxSizing: "border-box",
                                                            display: "flex",
                                                            flexDirection: "column",
                                                            gap: "3px",
                                                          }}
                                                          title="Click to edit invoice details"
                                                        >
                                                          {isSaving ? (
                                                            <div style={{ display: "flex", alignItems: "center", gap: "4px", color: "#64748b", fontSize: "10px" }}>
                                                              <Spinner size={10} color="#2563eb" /> Saving...
                                                            </div>
                                                          ) : (
                                                            <>
                                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "4px" }}>
                                                                <span style={{ fontWeight: "700", fontSize: "11px", color: isPlhdr ? "#9333ea" : "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                                  {isPlhdr ? (isAutoPlaceholder(invItem.ref) ? "Placeholder (A)" : "Placeholder (M)") : (invItem.ref?.startsWith("#") ? invItem.ref : `#${invItem.ref}`)}
                                                                </span>
                                                                <span style={{ fontWeight: "700", fontSize: "11px", color: "#0f172a", flexShrink: 0 }}>
                                                                  {formatCurrency(invItem.amount)}
                                                                </span>
                                                              </div>
                                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "4px", fontSize: "10px", color: "#64748b" }}>
                                                                <span>{invItem.sentDate || "-"}</span>
                                                                {invItem.status && (
                                                                  <span style={{ ...getStatusPill(invItem.status), padding: "1px 5px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                                    {invItem.status}
                                                                  </span>
                                                                )}
                                                              </div>
                                                            </>
                                                          )}
                                                        </div>
                                                      );
                                                    })}
                                                    {isSavingIntoEmptyOrNewSlot && (
                                                      <div style={{ display: "flex", alignItems: "center", gap: "6px", padding: "6px 8px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                                        <Spinner size={11} color="#2563eb" /> Placing invoice...
                                                      </div>
                                                    )}
                                                  </div>
                                                )}
                                              </td>
                                              <td style={{ padding: "8px 10px", verticalAlign: "top", textAlign: "center" }}>
                                                <div style={{ display: "flex", flexDirection: "column", gap: "6px", alignItems: "stretch", width: "100%", maxWidth: "160px", margin: "0 auto" }}>
                                                  {isAnyRowPlacing && (
                                                    <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px", padding: "5px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                                      <Spinner size={11} color="#2563eb" /> Saving...
                                                    </div>
                                                  )}
                                                  {isPlacing && (
                                                    <button
                                                      type="button"
                                                      onClick={(e) => {
                                                        e.stopPropagation();
                                                        handleInitiateJobPlacement(mrJob, jr.rowNum || null, activePlaceList, mLabel);
                                                      }}
                                                      style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #2563eb", background: "#2563eb", color: "#ffffff", fontSize: "11px", fontWeight: "600", cursor: "pointer", whiteSpace: "nowrap" }}
                                                    >
                                                      {activePlaceList.length > 1 ? `+ Place ${activePlaceList.length} invoices` : "+ Place invoice"}
                                                    </button>
                                                  )}
                                                  {!isPlacing && invoicesInbox && invoicesInbox.length > 0 && (
                                                    <select
                                                      onChange={(e) => {
                                                        const selectedInvNo = e.target.value;
                                                        if (!selectedInvNo) return;
                                                        const chosenInv = invoicesInbox.find((i) => i.invoiceNo === selectedInvNo);
                                                        if (chosenInv) handleInitiateJobPlacement(mrJob, jr.rowNum || null, chosenInv, mLabel);
                                                        e.target.value = "";
                                                      }}
                                                      defaultValue=""
                                                      style={{ padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "11px", cursor: "pointer", width: "100%" }}
                                                    >
                                                      <option value="" disabled>Select invoice to place...</option>
                                                      {invoicesInbox.map((inv) => (
                                                        <option key={inv.invoiceNo} value={inv.invoiceNo}>
                                                          #{inv.invoiceNo} - {inv.client} ({formatCurrency(inv.amount)})
                                                        </option>
                                                      ))}
                                                    </select>
                                                  )}
                                                </div>
                                              </td>
                                            </tr>
                                          );
                                        })}

                                        {isSeriesExpanded && hiddenFutureCount > 0 && (
                                          <tr style={{ backgroundColor: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                                            <td colSpan={10} style={{ padding: "8px 16px" }}>
                                              <button
                                                type="button"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  setExpandedAllFutureSeriesKeys((prev) => new Set(prev).add(seriesKey));
                                                }}
                                                style={{
                                                  padding: "4px 12px",
                                                  borderRadius: "6px",
                                                  border: "1px solid #cbd5e1",
                                                  background: "#ffffff",
                                                  color: "#334155",
                                                  fontSize: "11.5px",
                                                  fontWeight: "600",
                                                  cursor: "pointer",
                                                }}
                                              >
                                                Show {hiddenFutureCount} more future {hiddenFutureCount === 1 ? "month" : "months"}
                                              </button>
                                            </td>
                                          </tr>
                                        )}
                                      </React.Fragment>
                                    );
                                  }

                                  const jobRows = Array.isArray(job?.rows) ? job.rows : [];
                                  if (jobRows.length === 0) return null;

                                  const jobKey = job.jobUuid || (jobRows[0]?.rowNum ? `row-${jobRows[0].rowNum}` : `${job.client}|||${job.jobName}|||${jobIdx}`);
                                  const isRetainer = String(jobRows[0]?.projectRetainer || "").toLowerCase().includes("retainer");
                                  const hasMultipleRows = jobRows.length > 1;
                                  const isRetainerExpanded = expandedRetainerKeys.has(jobKey);
                                  const isPlacing = selectedInvoices.length > 0 || !!invoicesPlacing;
                                  const activePlaceList = selectedInvoices.length > 0 ? selectedInvoices : (invoicesPlacing ? [invoicesPlacing] : []);

                                  const visibleRows = isRetainer
                                    ? (!isRetainerExpanded ? [jobRows[0]] : jobRows)
                                    : [jobRows[0]];

                                  const jobTotalInvoiced = jobRows.reduce((sum, r) => sum + (r.invoiceSlots || []).reduce((s, slot) => {
                                    const isReal = slot.ref && !isPlaceholderInvoice(slot.ref, slot.status) && !isDraftInvoice(slot.ref, slot.status);
                                    return s + (isReal ? (parseFloat(String(slot.amount).replace(/[£$€,\s]/g, "")) || 0) : 0);
                                  }, 0), 0);
                                  const jobRevenue = parseFloat(String(jobRows[0]?.revenue || "").replace(/[£$€,\s]/g, "")) || 0;
                                  const jobRecharged = parseFloat(String(jobRows[0]?.rechargedExpenses || "").replace(/[£$€,\s]/g, "")) || 0;
                                  const uninvoiced = (jobRevenue + jobRecharged) - jobTotalInvoiced;
                                  const jobHasEmptySlot = visibleRows.some(jr => (jr.invoiceSlots || []).some(s => (!s.ref || String(s.ref).trim() === "") && !s.amount));
                                  const jobLastRow = jobRows[jobRows.length - 1]?.rowNum;

                                  return visibleRows.map((jr, rIdx) => {
                                    const isLastRowOfJob = rIdx === visibleRows.length - 1;
                                    const isChildRow = rIdx > 0;

                                    return (
                                      <tr
                                        key={jr.rowNum}
                                        onClick={() => {
                                          if (activePlaceList.length > 0) {
                                            if (isRetainer && !isRetainerExpanded && hasMultipleRows) {
                                              toggleRetainerExpand(jobKey);
                                              return;
                                            }
                                            const monthLabel = isRetainer ? getRetainerRowMonthLabel(jr, rIdx, job) : null;
                                            handleInitiateJobPlacement(job, isRetainer ? jr.rowNum : null, activePlaceList, monthLabel || "");
                                          }
                                        }}
                                        style={{
                                          borderBottom: (isLastRowOfJob) ? "1px solid #e2e8f0" : "1px solid #f1f5f9",
                                          backgroundColor: isChildRow ? "#f8fafc" : "#ffffff",
                                          cursor: isPlacing ? "pointer" : "default",
                                          transition: "background-color 0.1s ease",
                                        }}
                                        onMouseEnter={(e) => {
                                          if (isPlacing) {
                                            e.currentTarget.style.backgroundColor = "#eff6ff";
                                          }
                                        }}
                                        onMouseLeave={(e) => {
                                          if (isPlacing) {
                                            e.currentTarget.style.backgroundColor = isChildRow ? "#f8fafc" : "#ffffff";
                                          }
                                        }}
                                        title={isPlacing ? (activePlaceList.length > 1 ? `Click to place ${activePlaceList.length} invoices against ${job.jobName}${isRetainer ? ` (${getRetainerRowMonthLabel(jr, rIdx, job)})` : ""}` : `Click to place invoice #${activePlaceList[0]?.invoiceNo} against ${job.jobName}${isRetainer ? ` (${getRetainerRowMonthLabel(jr, rIdx, job)})` : ""}`) : undefined}
                                      >
                                        {/* Expand/Collapse Chevron (for Retainers) */}
                                        <td style={{ padding: "8px 6px", textAlign: "center", verticalAlign: "top" }}>
                                          {rIdx === 0 && isRetainer && hasMultipleRows && (
                                            <button
                                              type="button"
                                              onClick={(e) => { e.stopPropagation(); toggleRetainerExpand(jobKey); }}
                                              style={{
                                                background: "none",
                                                border: "none",
                                                color: "#64748b",
                                                cursor: "pointer",
                                                padding: "2px 4px",
                                                fontSize: "11px",
                                                lineHeight: 1
                                              }}
                                              title={isRetainerExpanded ? "Collapse retainer months" : `Expand all ${jobRows.length} retainer months`}
                                            >
                                              {isRetainerExpanded ? "▼" : "▶"}
                                            </button>
                                          )}
                                        </td>

                                        {/* Client */}
                                        <td style={{ padding: "8px 12px", verticalAlign: "top", fontWeight: "600", color: "#0f172a" }}>
                                          {rIdx === 0 ? jr.client : ""}
                                        </td>

                                        {/* Job Name */}
                                        <td style={{ padding: "8px 12px", verticalAlign: "top" }}>
                                          {rIdx === 0 ? (
                                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                                              <div style={{ fontWeight: "600", color: "#1e293b" }}>{jr.jobName}</div>
                                              <button
                                                type="button"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  const rawCode = String(job.projectCode || jr.projectCode || "").trim();
                                                  const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
                                                  setSelectedJobForDetail({
                                                    client: job.client,
                                                    endClientName: job.client,
                                                    jobName: job.jobName,
                                                    projectCode: cleanCode,
                                                    jobUuid: job.jobUuid || jr.jobUuid || null,
                                                    rowNum: jr.rowNum,
                                                    tabName: "Confirmed",
                                                    clientId: invoicesClient?.clientId,
                                                    clientName: invoicesClient?.clientName,
                                                    crmTool: invoicesClient?.crmTool,
                                                    crmDrives: invoicesClient?.crmDrives
                                                  });
                                                }}
                                                style={{
                                                  background: "#ffffff",
                                                  border: "1px solid #cbd5e1",
                                                  borderRadius: "4px",
                                                  padding: "2px 7px",
                                                  fontSize: "11px",
                                                  color: "#475569",
                                                  cursor: "pointer",
                                                  fontWeight: "600",
                                                  whiteSpace: "nowrap"
                                                }}
                                                title="Edit job details"
                                              >
                                                Edit job
                                              </button>
                                            </div>
                                          ) : (
                                            <div style={{ fontSize: "11px", color: "#64748b", paddingLeft: "8px" }}>
                                              {isRetainer ? `↳ ${getRetainerRowMonthLabel(jr, rIdx, job)}` : ""}
                                            </div>
                                          )}
                                        </td>

                                        {/* Project Code */}
                                        <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#64748b", fontSize: "11px" }}>
                                          {rIdx === 0 ? (jr.projectCode || "-") : ""}
                                        </td>

                                        {/* Type */}
                                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                          {rIdx === 0 ? (
                                            isRetainer ? (
                                              <button
                                                type="button"
                                                onClick={(e) => { e.stopPropagation(); hasMultipleRows && toggleRetainerExpand(jobKey); }}
                                                style={{
                                                  display: "inline-flex",
                                                  alignItems: "center",
                                                  gap: "4px",
                                                  padding: "2px 8px",
                                                  borderRadius: "12px",
                                                  background: "#f0fdf4",
                                                  color: "#166534",
                                                  border: "1px solid #bbf7d0",
                                                  fontSize: "11px",
                                                  fontWeight: "600",
                                                  cursor: hasMultipleRows ? "pointer" : "default"
                                                }}
                                                title={hasMultipleRows ? (isRetainerExpanded ? "Collapse" : "Expand all months") : undefined}
                                              >
                                                <span>Retainer</span>
                                                {hasMultipleRows && (
                                                  <span style={{ fontSize: "10px", color: "#15803d" }}>
                                                    {isRetainerExpanded ? "▲" : `(${getRetainerDurationMonths(job)}m)`}
                                                  </span>
                                                )}
                                              </button>
                                            ) : (
                                              <span
                                                style={{
                                                  display: "inline-block",
                                                  padding: "2px 8px",
                                                  borderRadius: "12px",
                                                  background: "#eff6ff",
                                                  color: "#1d4ed8",
                                                  border: "1px solid #bfdbfe",
                                                  fontSize: "11px",
                                                  fontWeight: "600"
                                                }}
                                              >
                                                Project
                                              </span>
                                            )
                                          ) : (
                                            <span style={{ fontSize: "10px", color: "#64748b", fontWeight: "500" }}>
                                              {isRetainer ? getRetainerRowMonthLabel(jr, rIdx, job) : ""}
                                            </span>
                                          )}
                                        </td>

                                        {/* Revenue */}
                                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                          {rIdx === 0 ? (
                                            <div>
                                              <div style={{ fontWeight: "600", color: "#0f172a" }}>{formatCurrency(jr.revenue) || jr.revenue}</div>
                                              {jobRecharged > 0 && (
                                                <div style={{ fontSize: "10.5px", color: "#475569", marginTop: "2px" }}>
                                                  + {formatCurrency(jobRecharged)} recharged
                                                </div>
                                              )}
                                              {uninvoiced > 0 && (
                                                <div style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "10px", fontWeight: "600" }}>
                                                  £{uninvoiced.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                                </div>
                                              )}
                                            </div>
                                          ) : (
                                            <div style={{ color: "#94a3b8", fontSize: "11px" }}>-</div>
                                          )}
                                        </td>

                                        {/* Direct Costs */}
                                        <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569" }}>
                                          {rIdx === 0 ? (formatCurrency(jr.directCosts) || jr.directCosts || "-") : ""}
                                        </td>

                                        {/* Dates */}
                                        <td style={{ padding: "8px 10px", verticalAlign: "top", fontSize: "11px", color: "#475569", whiteSpace: "nowrap" }}>
                                          <div>{jr.startDate || "-"}</div>
                                          <div style={{ color: "#94a3b8" }}>{jr.endDate ? `to ${formatJobEndDateDisplay(jr.endDate)}` : ""}</div>
                                        </td>

                                        {/* Invoices Column */}
                                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                          {(() => {
                                            const rawRowInvoices = (isRetainer && isRetainerExpanded)
                                              ? (jr.invoiceSlots || [])
                                                .filter(s => (s.ref && String(s.ref).trim() !== "") || (s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0))
                                                .map(s => ({ ...s, rowNum: jr.rowNum, slotNum: s.slotNum, client: job.client, jobName: job.jobName, isRetainer: true }))
                                              : getJobInvoiceItems(job, false);
                                            const displayInvoiceItems = groupSlotItemsForDisplay(rawRowInvoices, "invoice");
                                            const isNewRowPlacing = invoicesSavingCell === getNewRowSavingKey(job);
                                            const isAnyRowPlacing = isNewRowPlacing || jobRows.some(r => String(invoicesSavingCell || "").startsWith(`${r.rowNum}-`));
                                            const isSavingIntoEmptyOrNewSlot = isAnyRowPlacing && !displayInvoiceItems.some(item => `${item.rowNum}-${item.slotNum}` === invoicesSavingCell);

                                            if (displayInvoiceItems.length === 0) {
                                              if (isAnyRowPlacing) {
                                                return (
                                                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", padding: "5px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                                    <Spinner size={11} color="#2563eb" /> Placing invoice...
                                                  </div>
                                                );
                                              }
                                              return (
                                                <span style={{ color: "#94a3b8", fontSize: "11px", fontStyle: "italic" }}>
                                                  No invoices found.
                                                </span>
                                              );
                                            }

                                            return (
                                              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "6px", width: "100%" }}>
                                                {displayInvoiceItems.map((invItem, itemIdx) => {
                                                  const isPlhdr = isPlaceholderInvoice(invItem.ref, invItem.status) ||
                                                    String(invItem.ref || "").toUpperCase().startsWith("PLACE") ||
                                                    String(invItem.ref || "").toUpperCase().startsWith("MANUAL") ||
                                                    (!invItem.ref && !!invItem.amount);
                                                  const cellSavingKey = `${invItem.rowNum}-${invItem.slotNum}`;
                                                  const isSaving = invoicesSavingCell === cellSavingKey;

                                                  return (
                                                    <div
                                                      key={itemIdx}
                                                      onClick={(e) => {
                                                        e.stopPropagation();
                                                        if (isSaving) return;
                                                        setInvoicesEditSlot({
                                                          rowNum: invItem.rowNum,
                                                          slotNum: invItem.slotNum,
                                                          slot: invItem,
                                                          jobClient: job.client,
                                                          jobName: job.jobName,
                                                          job,
                                                        });
                                                      }}
                                                      style={{
                                                        padding: "6px 8px",
                                                        borderRadius: "6px",
                                                        border: isPlhdr ? "1px dashed #c084fc" : "1px solid #e2e8f0",
                                                        background: isPlhdr ? "#faf5ff" : "#ffffff",
                                                        boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                                                        cursor: isSaving ? "default" : "pointer",
                                                        width: "100%",
                                                        boxSizing: "border-box",
                                                        display: "flex",
                                                        flexDirection: "column",
                                                        gap: "3px",
                                                        transition: "border-color 0.15s ease",
                                                      }}
                                                      onMouseEnter={(e) => { if (!isSaving) e.currentTarget.style.borderColor = isPlhdr ? "#9333ea" : "#94a3b8"; }}
                                                      onMouseLeave={(e) => { if (!isSaving) e.currentTarget.style.borderColor = isPlhdr ? "#c084fc" : "#e2e8f0"; }}
                                                      title="Click to edit invoice details"
                                                    >
                                                      {isSaving ? (
                                                        <div style={{ display: "flex", alignItems: "center", gap: "4px", color: "#64748b", fontSize: "10px" }}>
                                                          <Spinner size={10} color="#2563eb" /> Saving...
                                                        </div>
                                                      ) : (
                                                        <>
                                                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "4px" }}>
                                                            <span
                                                              title={invItem.ref || "Placeholder"}
                                                              style={{
                                                                fontWeight: "700",
                                                                fontSize: "11px",
                                                                color: isPlhdr ? "#9333ea" : "#0f172a",
                                                                overflow: "hidden",
                                                                textOverflow: "ellipsis",
                                                                whiteSpace: "nowrap",
                                                              }}
                                                            >
                                                              {isPlhdr
                                                                ? (isAutoPlaceholder(invItem.ref) ? "Placeholder (A)" : "Placeholder (M)")
                                                                : (invItem.ref?.startsWith("#") ? invItem.ref : `#${invItem.ref}`)}
                                                            </span>
                                                            <span style={{ fontWeight: "700", fontSize: "11px", color: "#0f172a", flexShrink: 0 }}>
                                                              {formatCurrency(invItem.amount)}
                                                            </span>
                                                          </div>
                                                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "4px", fontSize: "10px", color: "#64748b" }}>
                                                            <span>{invItem.sentDate || "-"}</span>
                                                            {invItem.status && (
                                                              <span style={{ ...getStatusPill(invItem.status), padding: "1px 5px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                                {invItem.status}
                                                              </span>
                                                            )}
                                                          </div>
                                                          {invItem.isGroupedTranche && (
                                                            <div style={{ display: "flex", flexWrap: "wrap", gap: "3px", marginTop: "2px" }}>
                                                              <span style={{ background: "#dcfce7", color: "#166534", padding: "1px 4px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                                Rec: {formatCurrency(invItem.receivedAmount)}
                                                              </span>
                                                              <span style={{ background: "#fef3c7", color: "#92400e", padding: "1px 4px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                                Bal: {formatCurrency(invItem.balanceAmount)}
                                                              </span>
                                                            </div>
                                                          )}
                                                        </>
                                                      )}
                                                    </div>
                                                  );
                                                })}
                                                {isSavingIntoEmptyOrNewSlot && (
                                                  <div style={{ display: "flex", alignItems: "center", gap: "6px", padding: "6px 8px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                                    <Spinner size={11} color="#2563eb" /> Placing invoice...
                                                  </div>
                                                )}
                                              </div>
                                            );
                                          })()}
                                        </td>

                                        {/* Actions Column */}
                                        <td style={{ padding: "8px 10px", verticalAlign: "top", textAlign: "center" }}>
                                          <div style={{ display: "flex", flexDirection: "column", gap: "6px", alignItems: "stretch", width: "100%", maxWidth: "160px", margin: "0 auto" }}>
                                            {(invoicesSavingCell === getNewRowSavingKey(job) || jobRows.some(r => String(invoicesSavingCell || "").startsWith(`${r.rowNum}-`))) && (
                                              <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px", padding: "5px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                                <Spinner size={11} color="#2563eb" /> Saving...
                                              </div>
                                            )}
                                            {/* Option A: Prominent button when inbox item(s) are currently selected for placing */}
                                            {isPlacing && (
                                              <button
                                                type="button"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  if (isRetainer && !isRetainerExpanded && hasMultipleRows) {
                                                    toggleRetainerExpand(jobKey);
                                                    return;
                                                  }
                                                  const monthLabel = isRetainer ? getRetainerRowMonthLabel(jr, rIdx, job) : null;
                                                  handleInitiateJobPlacement(job, isRetainer ? jr.rowNum : null, activePlaceList, monthLabel || "");
                                                }}
                                                style={{
                                                  padding: "5px 10px",
                                                  borderRadius: "6px",
                                                  border: "1px solid #2563eb",
                                                  background: "#2563eb",
                                                  color: "#ffffff",
                                                  fontSize: "11px",
                                                  fontWeight: "600",
                                                  cursor: "pointer",
                                                  whiteSpace: "nowrap",
                                                  boxShadow: "0 1px 2px rgba(37,99,235,0.2)",
                                                  transition: "background 0.15s ease",
                                                }}
                                                onMouseEnter={(e) => { e.currentTarget.style.background = "#1d4ed8"; }}
                                                onMouseLeave={(e) => { e.currentTarget.style.background = "#2563eb"; }}
                                              >
                                                {activePlaceList.length > 1 ? `+ Place ${activePlaceList.length} invoices` : "+ Place invoice"}
                                              </button>
                                            )}

                                            {/* Option B: Assign from inbox dropdown */}
                                            {!isPlacing && invoicesInbox && invoicesInbox.length > 0 && (
                                              <select
                                                onChange={(e) => {
                                                  const selectedInvNo = e.target.value;
                                                  if (!selectedInvNo) return;
                                                  const chosenInv = invoicesInbox.find((i) => i.invoiceNo === selectedInvNo);
                                                  if (chosenInv) {
                                                    if (isRetainer && !isRetainerExpanded && hasMultipleRows) {
                                                      toggleRetainerExpand(jobKey);
                                                      return;
                                                    }
                                                    const monthLabel = isRetainer ? getRetainerRowMonthLabel(jr, rIdx, job) : null;
                                                    handleInitiateJobPlacement(job, isRetainer ? jr.rowNum : null, chosenInv, monthLabel || "");
                                                  }
                                                  e.target.value = "";
                                                }}
                                                defaultValue=""
                                                style={{
                                                  padding: "4px 6px",
                                                  borderRadius: "5px",
                                                  border: "1px solid #cbd5e1",
                                                  background: "#ffffff",
                                                  color: "#475569",
                                                  fontSize: "11px",
                                                  cursor: "pointer",
                                                  width: "100%",
                                                  textOverflow: "ellipsis",
                                                }}
                                              >
                                                <option value="" disabled>Select invoice to place...</option>
                                                {invoicesInbox.map((inv) => (
                                                  <option key={inv.invoiceNo} value={inv.invoiceNo}>
                                                    #{inv.invoiceNo} - {inv.client} ({formatCurrency(inv.amount)})
                                                  </option>
                                                ))}
                                              </select>
                                            )}
                                          </div>
                                        </td>
                                      </tr>
                                    );
                                  });
                                })
                              )}
                            </tbody>
                          </table>
                        </div>

                        {/* Mobile portrait job cards */}
                        <div className="pma-invoices-mobile-cards">
                          {groupedFilteredJobs.length === 0 ? (
                            <div style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", padding: "28px 16px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                              No matching jobs found.
                            </div>
                          ) : (
                            groupedFilteredJobs.map((job, jobIdx) => {
                              if (job.isVariableRetainerSeries) {
                                const seriesKey = job.seriesKey;
                                const isSeriesExpanded = expandedRetainerKeys.has(seriesKey) || Boolean(jobsSearchTerm.trim());
                                const activePlaceList = selectedInvoices.length > 0 ? selectedInvoices : (invoicesPlacing ? [invoicesPlacing] : []);
                                const isPlacing = activePlaceList.length > 0;
                                const totalSeriesUninvoiced = (job.varSeriesMonths || []).reduce((sum, m) => sum + Math.max(0, Number(m.uninvoicedAmount) || 0), 0);
                                const { visibleMonths, hiddenFutureCount } = getVisibleVarSeriesMonths(job.varSeriesMonths || [], {
                                  showAllFuture: expandedAllFutureSeriesKeys.has(seriesKey),
                                  searchTerm: jobsSearchTerm,
                                  matchingMonthKeys: selectedInvoiceMonthKeys,
                                });
                                const formattedSeriesEnd = formatJobEndDateDisplay(job.endDate, "-");

                                return (
                                  <div
                                    key={seriesKey}
                                    style={{
                                      background: "#ffffff",
                                      border: "1px solid #e2e8f0",
                                      borderRadius: "10px",
                                      padding: "12px 14px",
                                      boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: "8px",
                                    }}
                                  >
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                                      <div style={{ minWidth: 0 }}>
                                        <div style={{ fontSize: "11px", fontWeight: "700", color: "#64748b", textTransform: "uppercase", letterSpacing: "0.02em" }}>
                                          {job.client}
                                          {job.projectCode ? ` · ${job.projectCode}` : ""}
                                        </div>
                                        <div style={{ fontSize: "14px", fontWeight: "700", color: "#0f172a", marginTop: "2px", wordBreak: "break-word" }}>
                                          {job.seriesName}
                                        </div>
                                      </div>
                                      <span style={{ padding: "2px 8px", borderRadius: "12px", background: "#f0fdf4", color: "#166534", border: "1px solid #bbf7d0", fontSize: "11px", fontWeight: "600", flexShrink: 0 }}>
                                        Retainer (variable · {job.varSeriesMonths.length}m)
                                      </span>
                                    </div>

                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", fontSize: "12px" }}>
                                      <div style={{ color: "#334155" }}>
                                        <span style={{ color: "#64748b" }}>Base: </span>
                                        <strong>{formatCurrency(job.baseRev)}/m</strong>
                                      </div>
                                      {totalSeriesUninvoiced > 0 && (
                                        <span style={{ padding: "2px 7px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "11px", fontWeight: "600" }}>
                                          £{totalSeriesUninvoiced.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                        </span>
                                      )}
                                    </div>

                                    <div style={{ fontSize: "11.5px", color: "#475569" }}>
                                      {job.startDate || "-"} {formattedSeriesEnd !== "-" ? `to ${formattedSeriesEnd}` : ""}
                                    </div>

                                    <button
                                      type="button"
                                      onClick={() => toggleRetainerExpand(seriesKey)}
                                      style={{
                                        alignSelf: "flex-start",
                                        background: "#f8fafc",
                                        border: "1px solid #cbd5e1",
                                        borderRadius: "6px",
                                        padding: "4px 10px",
                                        fontSize: "11.5px",
                                        fontWeight: "600",
                                        color: "#334155",
                                        cursor: "pointer",
                                      }}
                                    >
                                      {isSeriesExpanded ? "▲ Hide retainer months" : `▼ Show ${job.varSeriesMonths.length} retainer months`}
                                    </button>

                                    {isSeriesExpanded && visibleMonths.map((mrJob, mIdx) => {
                                      const jr = mrJob.rows?.[0] || {};
                                      const mLabel = formatAssignmentMonthYear(jr.startDate) || getRetainerRowMonthLabel(jr, mIdx, mrJob);
                                      const mKey = toAssignmentMonthKey(jr.startDate);
                                      const isMatchingMonth = Boolean(mKey && selectedInvoiceMonthKeys.has(mKey));
                                      const rawRowInvoices = getJobInvoiceItems(mrJob, false);
                                      const displayInvoiceItems = groupSlotItemsForDisplay(rawRowInvoices, "invoice");
                                      const isAnyRowPlacing =
                                        invoicesSavingCell === getNewRowSavingKey(mrJob) ||
                                        (mrJob.rows || []).some(r => String(invoicesSavingCell || "").startsWith(`${r.rowNum}-`));

                                      return (
                                        <div
                                          key={mrJob.jobUuid || jr.rowNum || `${seriesKey}_mob_${mIdx}`}
                                          style={{
                                            borderTop: "1px solid #f1f5f9",
                                            paddingTop: "8px",
                                            padding: "8px",
                                            borderRadius: "6px",
                                            background: isMatchingMonth ? "#f0fdf4" : "#f8fafc",
                                            display: "flex",
                                            flexDirection: "column",
                                            gap: "6px",
                                          }}
                                        >
                                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                                            <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a" }}>
                                              {mLabel} · {formatCurrency(jr.revenue) || jr.revenue}
                                            </div>
                                            {isMatchingMonth && (
                                              <span style={{ padding: "1px 6px", borderRadius: "999px", background: "#dcfce7", color: "#166534", border: "1px solid #86efac", fontSize: "10px", fontWeight: "700" }}>
                                                Matches invoice
                                              </span>
                                            )}
                                          </div>
                                          {displayInvoiceItems.length > 0 && (
                                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: "6px" }}>
                                              {displayInvoiceItems.map((invItem, itemIdx) => {
                                                const isPlhdr = isPlaceholderInvoice(invItem.ref, invItem.status) ||
                                                  String(invItem.ref || "").toUpperCase().startsWith("PLACE") ||
                                                  String(invItem.ref || "").toUpperCase().startsWith("MANUAL") ||
                                                  (!invItem.ref && !!invItem.amount);
                                                return (
                                                  <div
                                                    key={itemIdx}
                                                    onClick={() => setInvoicesEditSlot({ rowNum: invItem.rowNum, slotNum: invItem.slotNum, slot: invItem, jobClient: mrJob.client, jobName: mrJob.jobName, job: mrJob })}
                                                    style={{ padding: "6px 8px", borderRadius: "6px", border: isPlhdr ? "1px dashed #c084fc" : "1px solid #e2e8f0", background: isPlhdr ? "#faf5ff" : "#ffffff", fontSize: "11px", cursor: "pointer" }}
                                                  >
                                                    <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", fontWeight: "700", color: isPlhdr ? "#9333ea" : "#0f172a" }}>
                                                      <span>{isPlhdr ? (isAutoPlaceholder(invItem.ref) ? "Placeholder (A)" : "Placeholder (M)") : `#${invItem.ref}`}</span>
                                                      <span>{formatCurrency(invItem.amount)}</span>
                                                    </div>
                                                  </div>
                                                );
                                              })}
                                            </div>
                                          )}
                                          {isAnyRowPlacing ? (
                                            <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px", padding: "7px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "12px", fontWeight: "600" }}>
                                              <Spinner size={12} color="#2563eb" /> Saving...
                                            </div>
                                          ) : isPlacing ? (
                                            <button
                                              type="button"
                                              onClick={() => handleInitiateJobPlacement(mrJob, jr.rowNum || null, activePlaceList, mLabel)}
                                              style={{ width: "100%", padding: "8px 12px", borderRadius: "7px", border: "1px solid #2563eb", background: "#2563eb", color: "#ffffff", fontSize: "12.5px", fontWeight: "600", cursor: "pointer" }}
                                            >
                                              {activePlaceList.length > 1 ? `+ Place ${activePlaceList.length} invoices (${mLabel})` : `+ Place invoice (${mLabel})`}
                                            </button>
                                          ) : invoicesInbox && invoicesInbox.length > 0 ? (
                                            <select
                                              onChange={(e) => {
                                                const selectedInvNo = e.target.value;
                                                if (!selectedInvNo) return;
                                                const chosenInv = invoicesInbox.find((i) => i.invoiceNo === selectedInvNo);
                                                if (chosenInv) handleInitiateJobPlacement(mrJob, jr.rowNum || null, [chosenInv], mLabel);
                                                e.target.value = "";
                                              }}
                                              defaultValue=""
                                              style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12px", cursor: "pointer" }}
                                            >
                                              <option value="" disabled>Select invoice to place...</option>
                                              {invoicesInbox.map((inv) => (
                                                <option key={inv.invoiceNo} value={inv.invoiceNo}>
                                                  #{inv.invoiceNo} - {inv.client} ({formatCurrency(inv.amount)})
                                                </option>
                                              ))}
                                            </select>
                                          ) : null}
                                        </div>
                                      );
                                    })}

                                    {isSeriesExpanded && hiddenFutureCount > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => setExpandedAllFutureSeriesKeys((prev) => new Set(prev).add(seriesKey))}
                                        style={{ alignSelf: "flex-start", padding: "4px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}
                                      >
                                        Show {hiddenFutureCount} more future {hiddenFutureCount === 1 ? "month" : "months"}
                                      </button>
                                    )}
                                  </div>
                                );
                              }

                              const jobRows = Array.isArray(job?.rows) ? job.rows : [];
                              if (jobRows.length === 0) return null;

                              const jobKey = job.jobUuid || (jobRows[0]?.rowNum ? `row-${jobRows[0].rowNum}` : `${job.client}|||${job.jobName}|||${jobIdx}`);
                              const isRetainer = String(jobRows[0]?.projectRetainer || "").toLowerCase().includes("retainer");
                              const hasMultipleRows = jobRows.length > 1;
                              const isRetainerExpanded = expandedRetainerKeys.has(jobKey);
                              const activePlaceList = selectedInvoices.length > 0 ? selectedInvoices : (invoicesPlacing ? [invoicesPlacing] : []);
                              const isPlacing = activePlaceList.length > 0;
                              const visibleRows = isRetainer
                                ? (!isRetainerExpanded ? [jobRows[0]] : jobRows)
                                : [jobRows[0]];

                              const jobTotalInvoiced = jobRows.reduce((sum, r) => sum + (r.invoiceSlots || []).reduce((s, slot) => {
                                const isReal = slot.ref && !isPlaceholderInvoice(slot.ref, slot.status) && !isDraftInvoice(slot.ref, slot.status);
                                return s + (isReal ? (parseFloat(String(slot.amount).replace(/[£$€,\s]/g, "")) || 0) : 0);
                              }, 0), 0);
                              const jobRevenue = parseFloat(String(jobRows[0]?.revenue || "").replace(/[£$€,\s]/g, "")) || 0;
                              const jobRecharged = parseFloat(String(jobRows[0]?.rechargedExpenses || "").replace(/[£$€,\s]/g, "")) || 0;
                              const uninvoiced = (jobRevenue + jobRecharged) - jobTotalInvoiced;
                              const jobStartDate = String(jobRows[0]?.startDate || job.startDate || "").trim();
                              const jobEndDate = String(jobRows[0]?.endDate || job.endDate || "").trim();
                              const formattedJobEndDate = formatJobEndDateDisplay(jobEndDate, "-");

                              return (
                                <div
                                  key={jobKey}
                                  style={{
                                    background: "#ffffff",
                                    border: "1px solid #e2e8f0",
                                    borderRadius: "10px",
                                    padding: "12px 14px",
                                    boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "8px",
                                  }}
                                >
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                                    <div style={{ minWidth: 0 }}>
                                      <div style={{ fontSize: "11px", fontWeight: "700", color: "#64748b", textTransform: "uppercase", letterSpacing: "0.02em" }}>
                                        {job.client}
                                        {job.projectCode ? ` · ${job.projectCode}` : ""}
                                      </div>
                                      <div style={{ fontSize: "14px", fontWeight: "700", color: "#0f172a", marginTop: "2px", wordBreak: "break-word" }}>
                                        {job.jobName}
                                      </div>
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                      <span
                                        style={{
                                          padding: "2px 8px",
                                          borderRadius: "12px",
                                          background: isRetainer ? "#f0fdf4" : "#eff6ff",
                                          color: isRetainer ? "#166534" : "#1d4ed8",
                                          border: `1px solid ${isRetainer ? "#bbf7d0" : "#bfdbfe"}`,
                                          fontSize: "11px",
                                          fontWeight: "600",
                                        }}
                                      >
                                        {isRetainer ? (hasMultipleRows ? `Retainer (${getRetainerDurationMonths(job)}m)` : "Retainer") : "Project"}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const jr0 = jobRows[0];
                                          const rawCode = String(job.projectCode || jr0?.projectCode || "").trim();
                                          const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
                                          setSelectedJobForDetail({
                                            client: job.client,
                                            endClientName: job.client,
                                            jobName: job.jobName,
                                            projectCode: cleanCode,
                                            jobUuid: job.jobUuid || jr0?.jobUuid || null,
                                            rowNum: jr0?.rowNum,
                                            tabName: "Confirmed",
                                            clientId: invoicesClient?.clientId,
                                            clientName: invoicesClient?.clientName,
                                            crmTool: invoicesClient?.crmTool,
                                            crmDrives: invoicesClient?.crmDrives,
                                          });
                                        }}
                                        style={{
                                          background: "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "5px",
                                          padding: "3px 8px",
                                          fontSize: "11px",
                                          color: "#475569",
                                          cursor: "pointer",
                                          fontWeight: "600",
                                        }}
                                      >
                                        Edit job
                                      </button>
                                    </div>
                                  </div>

                                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", fontSize: "12px" }}>
                                    <div style={{ color: "#334155" }}>
                                      <span style={{ color: "#64748b" }}>Revenue: </span>
                                      <strong>{formatCurrency(jobRows[0]?.revenue) || jobRows[0]?.revenue || "£0.00"}</strong>
                                      {jobRecharged > 0 && (
                                        <span style={{ color: "#475569", marginLeft: "4px" }}>
                                          + {formatCurrency(jobRecharged)} recharged
                                        </span>
                                      )}
                                    </div>
                                    {uninvoiced > 0 && (
                                      <span style={{ padding: "2px 7px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "11px", fontWeight: "600" }}>
                                        £{uninvoiced.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                      </span>
                                    )}
                                  </div>

                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 12px", fontSize: "11.5px", color: "#475569" }}>
                                    <div>
                                      <span style={{ color: "#64748b" }}>Start: </span>
                                      <span style={{ fontWeight: "600", color: "#334155" }}>{jobStartDate || "-"}</span>
                                    </div>
                                    <div>
                                      <span style={{ color: "#64748b" }}>End: </span>
                                      <span style={{ fontWeight: "600", color: "#334155" }}>{formattedJobEndDate}</span>
                                    </div>
                                  </div>

                                  {isRetainer && hasMultipleRows && (
                                    <button
                                      type="button"
                                      onClick={() => toggleRetainerExpand(jobKey)}
                                      style={{
                                        alignSelf: "flex-start",
                                        background: "#f8fafc",
                                        border: "1px solid #cbd5e1",
                                        borderRadius: "6px",
                                        padding: "4px 10px",
                                        fontSize: "11.5px",
                                        fontWeight: "600",
                                        color: "#334155",
                                        cursor: "pointer",
                                      }}
                                    >
                                      {isRetainerExpanded ? "▲ Hide retainer months" : `▼ Show all ${jobRows.length} retainer months`}
                                    </button>
                                  )}

                                  {visibleRows.map((jr, rIdx) => {
                                    const rawRowInvoices = (isRetainer && isRetainerExpanded)
                                      ? (jr.invoiceSlots || [])
                                        .filter(s => (s.ref && String(s.ref).trim() !== "") || (s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0))
                                        .map(s => ({ ...s, rowNum: jr.rowNum, slotNum: s.slotNum, client: job.client, jobName: job.jobName, isRetainer: true }))
                                      : getJobInvoiceItems(job, false);
                                    const displayInvoiceItems = groupSlotItemsForDisplay(rawRowInvoices, "invoice");
                                    const monthLbl = isRetainer ? getRetainerRowMonthLabel(jr, rIdx, job) : "";
                                    const isAnyRowPlacing =
                                      invoicesSavingCell === getNewRowSavingKey(job) ||
                                      jobRows.some(r => String(invoicesSavingCell || "").startsWith(`${r.rowNum}-`));

                                    return (
                                      <div
                                        key={jr.rowNum}
                                        style={{
                                          borderTop: "1px solid #f1f5f9",
                                          paddingTop: "8px",
                                          display: "flex",
                                          flexDirection: "column",
                                          gap: "6px",
                                        }}
                                      >
                                        {isRetainer && isRetainerExpanded && monthLbl && (
                                          <div style={{ fontSize: "11.5px", fontWeight: "700", color: "#475569" }}>
                                            {monthLbl}
                                          </div>
                                        )}

                                        {displayInvoiceItems.length > 0 && (
                                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: "6px" }}>
                                            {displayInvoiceItems.map((invItem, itemIdx) => {
                                              const isPlhdr = isPlaceholderInvoice(invItem.ref, invItem.status) ||
                                                String(invItem.ref || "").toUpperCase().startsWith("PLACE") ||
                                                String(invItem.ref || "").toUpperCase().startsWith("MANUAL") ||
                                                (!invItem.ref && !!invItem.amount);
                                              return (
                                                <div
                                                  key={itemIdx}
                                                  onClick={() => {
                                                    setInvoicesEditSlot({
                                                      rowNum: invItem.rowNum,
                                                      slotNum: invItem.slotNum,
                                                      slot: invItem,
                                                      jobClient: job.client,
                                                      jobName: job.jobName,
                                                      job,
                                                    });
                                                  }}
                                                  style={{
                                                    padding: "6px 8px",
                                                    borderRadius: "6px",
                                                    border: isPlhdr ? "1px dashed #c084fc" : "1px solid #e2e8f0",
                                                    background: isPlhdr ? "#faf5ff" : "#f8fafc",
                                                    fontSize: "11px",
                                                    cursor: "pointer",
                                                  }}
                                                >
                                                  <div style={{ display: "flex", justifyContent: "space-between", gap: "4px", fontWeight: "700", color: isPlhdr ? "#9333ea" : "#0f172a" }}>
                                                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                      {isPlhdr ? (isAutoPlaceholder(invItem.ref) ? "Placeholder (A)" : "Placeholder (M)") : (invItem.ref?.startsWith("#") ? invItem.ref : `#${invItem.ref}`)}
                                                    </span>
                                                    <span>{formatCurrency(invItem.amount)}</span>
                                                  </div>
                                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "4px", marginTop: "2px", fontSize: "10px", color: "#64748b" }}>
                                                    <span>{invItem.sentDate || "-"}</span>
                                                    {invItem.status && (
                                                      <span style={{ ...getStatusPill(invItem.status), padding: "1px 5px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                        {invItem.status}
                                                      </span>
                                                    )}
                                                  </div>
                                                </div>
                                              );
                                            })}
                                          </div>
                                        )}

                                        {isAnyRowPlacing ? (
                                          <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px", padding: "7px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "12px", fontWeight: "600" }}>
                                            <Spinner size={12} color="#2563eb" /> Saving...
                                          </div>
                                        ) : isPlacing ? (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              if (isRetainer && !isRetainerExpanded && hasMultipleRows) {
                                                toggleRetainerExpand(jobKey);
                                                return;
                                              }
                                              handleInitiateJobPlacement(job, isRetainer ? jr.rowNum : null, activePlaceList, monthLbl || "");
                                            }}
                                            style={{
                                              width: "100%",
                                              padding: "8px 12px",
                                              borderRadius: "7px",
                                              border: "1px solid #2563eb",
                                              background: "#2563eb",
                                              color: "#ffffff",
                                              fontSize: "12.5px",
                                              fontWeight: "600",
                                              cursor: "pointer",
                                            }}
                                          >
                                            {activePlaceList.length > 1
                                              ? `+ Place ${activePlaceList.length} invoices${isRetainer && monthLbl ? ` (${monthLbl})` : ""}`
                                              : `+ Place invoice${isRetainer && monthLbl ? ` (${monthLbl})` : ""}`}
                                          </button>
                                        ) : invoicesInbox && invoicesInbox.length > 0 ? (
                                          <select
                                            onChange={(e) => {
                                              const selectedInvNo = e.target.value;
                                              if (!selectedInvNo) return;
                                              const chosenInv = invoicesInbox.find((i) => i.invoiceNo === selectedInvNo);
                                              if (chosenInv) {
                                                if (isRetainer && !isRetainerExpanded && hasMultipleRows) {
                                                  toggleRetainerExpand(jobKey);
                                                  return;
                                                }
                                                handleInitiateJobPlacement(job, isRetainer ? jr.rowNum : null, [chosenInv], monthLbl || "");
                                              }
                                              e.target.value = "";
                                            }}
                                            defaultValue=""
                                            style={{
                                              width: "100%",
                                              padding: "7px 10px",
                                              borderRadius: "6px",
                                              border: "1px solid #cbd5e1",
                                              background: "#ffffff",
                                              color: "#475569",
                                              fontSize: "12px",
                                              cursor: "pointer",
                                            }}
                                          >
                                            <option value="" disabled>Select invoice to place...</option>
                                            {invoicesInbox.map((inv) => (
                                              <option key={inv.invoiceNo} value={inv.invoiceNo}>
                                                #{inv.invoiceNo} - {inv.client} ({formatCurrency(inv.amount)})
                                              </option>
                                            ))}
                                          </select>
                                        ) : null}
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })
                          )}
                        </div>
                      </>
                    )}
                  </>
                )}

                {invoicesSubTab === "byInvoiceNo" && (
                  <div>
                    {/* Controls Bar: Search & Sort */}
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
                      <div style={{ position: "relative", width: "100%", maxWidth: "340px" }}>
                        <span style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", color: "#94a3b8", fontSize: "14px", pointerEvents: "none" }}>🔍</span>
                        <DeferredSearchInput
                          bare
                          className="pma-invoices-search-input"
                          type="text"
                          placeholder="Search invoices..."
                          value={invoiceSearchTerm}
                          onChange={e => setInvoiceSearchTerm(e.target.value)}
                          showClearButton
                          spinnerSize={12}
                          spinnerRight="8px"
                          style={{
                            width: "100%",
                            padding: "7px 44px 7px 32px",
                            borderRadius: "6px",
                            border: "1px solid #cbd5e1",
                            fontSize: "13px",
                            outline: "none",
                            boxSizing: "border-box",
                            backgroundColor: "#ffffff",
                          }}
                        />
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <button
                          type="button"
                          onClick={() => setOverdueOnly(prev => !prev)}
                          style={{
                            padding: "6px 12px",
                            borderRadius: "6px",
                            border: `1px solid ${overdueOnly ? "#dc2626" : "#cbd5e1"}`,
                            background: overdueOnly ? "#fef2f2" : "#ffffff",
                            color: overdueOnly ? "#b91c1c" : "#475569",
                            fontSize: "12.5px",
                            fontWeight: overdueOnly ? "700" : "600",
                            cursor: "pointer",
                            whiteSpace: "nowrap",
                          }}
                        >
                          Overdue only ({overdueInvoicesCount})
                        </button>
                        <span style={{ fontSize: "13px", color: "#475569", fontWeight: "600" }}>Sort by:</span>
                        <select
                          value={invoiceSortOrder}
                          onChange={e => setInvoiceSortOrder(e.target.value)}
                          style={{
                            padding: "6px 12px",
                            borderRadius: "6px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            fontSize: "13px",
                            color: "#1e293b",
                            fontWeight: "500",
                            cursor: "pointer",
                            outline: "none",
                          }}
                        >
                          {INVOICE_SORT_OPTIONS.map(opt => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                        <span style={{ fontSize: "12px", color: "#64748b", marginLeft: "4px" }}>
                          ({filteredAndSortedInvoices.length} {filteredAndSortedInvoices.length === 1 ? "invoice" : "invoices"})
                        </span>
                      </div>
                    </div>

                    {/* Invoices List Table */}
                    <div style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", overflowX: "auto", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px", textAlign: "left" }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", fontSize: "12px", fontWeight: "600" }}>
                            <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Invoice No.</th>
                            <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Client Name</th>
                            <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Job Name</th>
                            <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Project Code</th>
                            <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Amount</th>
                            <th style={{ padding: "10px 12px", minWidth: "160px" }}>Description</th>
                            <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Sent Date</th>
                            <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Expected Pay Date</th>
                            <th style={{ padding: "10px 12px", textAlign: "center", whiteSpace: "nowrap" }}>Status</th>
                            <th style={{ padding: "10px 12px", textAlign: "center", whiteSpace: "nowrap" }}>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredAndSortedInvoices.length === 0 ? (
                            <tr>
                              <td colSpan={10} style={{ padding: "36px", textAlign: "center", color: "#94a3b8" }}>
                                {invoiceSearchTerm ? `No invoices match "${invoiceSearchTerm}"` : "No invoices found for this client."}
                              </td>
                            </tr>
                          ) : (
                            filteredAndSortedInvoices.map((inv, idx) => {
                              const isPlaceholder = isPlaceholderInvoice(inv.invoiceNo, inv.status);
                              return (
                                <tr
                                  key={inv.id || idx}
                                  style={{
                                    borderBottom: "1px solid #f1f5f9",
                                    backgroundColor: idx % 2 === 0 ? "#ffffff" : "#fafafa",
                                    transition: "background 0.15s ease",
                                  }}
                                  onMouseEnter={e => { e.currentTarget.style.backgroundColor = "#f0f7ff"; }}
                                  onMouseLeave={e => { e.currentTarget.style.backgroundColor = idx % 2 === 0 ? "#ffffff" : "#fafafa"; }}
                                >
                                  {/* Invoice No. */}
                                  <td style={{ padding: "10px 12px", fontWeight: "700", color: isPlaceholder ? "#9333ea" : "#1e293b", whiteSpace: "nowrap" }}>
                                    {isPlaceholder
                                      ? (isAdmin && inv.invoiceNo ? `⚠️ ${inv.invoiceNo.startsWith("#") ? inv.invoiceNo : `#${inv.invoiceNo}`}` : "⚠️ Placeholder")
                                      : (inv.invoiceNo ? (inv.invoiceNo.startsWith("#") ? inv.invoiceNo : `#${inv.invoiceNo}`) : "-")}
                                  </td>

                                  {/* Client Name */}
                                  <td style={{ padding: "10px 12px", color: "#334155", fontWeight: "500", whiteSpace: "nowrap" }}>
                                    {inv.client || "-"}
                                  </td>

                                  {/* Job Name */}
                                  <td style={{ padding: "10px 12px", color: "#0f172a", fontWeight: "600" }}>
                                    {inv.jobName || "-"}
                                  </td>

                                  {/* Project Code */}
                                  <td style={{ padding: "10px 12px", color: "#64748b", fontFamily: "monospace", fontSize: "12px", whiteSpace: "nowrap" }}>
                                    {inv.projectCode || "-"}
                                  </td>

                                  {/* Invoice Amount */}
                                  <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: "700", color: "#0f172a", whiteSpace: "nowrap" }}>
                                    {formatCurrency(inv.amount) || (inv.amount ? `£${inv.amount}` : "£0.00")}
                                  </td>

                                  {/* Description */}
                                  <td style={{ padding: "10px 12px", color: "#475569", fontSize: "12px", maxWidth: "240px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={inv.description}>
                                    {inv.description || "-"}
                                  </td>

                                  {/* Sent Date */}
                                  <td style={{ padding: "10px 12px", color: "#475569", fontSize: "12px", whiteSpace: "nowrap" }}>
                                    {inv.sentDate || "-"}
                                  </td>

                                  {/* Expected Pay Date */}
                                  <td style={{ padding: "10px 12px", color: "#475569", fontSize: "12px", whiteSpace: "nowrap" }}>
                                    {inv.expectedPaymentDate || "-"}
                                  </td>

                                  {/* Status */}
                                  <td style={{ padding: "10px 12px", textAlign: "center", whiteSpace: "nowrap" }}>
                                    {inv.status ? (
                                      <span style={{ ...getStatusPill(inv.status), padding: "2px 8px", borderRadius: "12px", fontSize: "11px", fontWeight: "600" }}>
                                        {inv.status}
                                      </span>
                                    ) : (
                                      <span style={{ color: "#94a3b8", fontSize: "12px" }}>-</span>
                                    )}
                                  </td>

                                  {/* Action */}
                                  <td style={{ padding: "10px 12px", textAlign: "center", whiteSpace: "nowrap" }}>
                                    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                                      {!isPlaceholder && inv.invoiceNo && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setViewingInvoiceDetails({
                                              invoiceNo: inv.invoiceNo,
                                              fallbackSummary: {
                                                client: inv.client,
                                                jobName: inv.jobName,
                                                amount: inv.amount,
                                                sentDate: inv.sentDate,
                                                dueDate: inv.expectedPaymentDate && inv.expectedPaymentDate !== "-" ? inv.expectedPaymentDate : "",
                                                status: inv.status,
                                              },
                                            });
                                          }}
                                          style={{
                                            padding: "4px 10px",
                                            borderRadius: "5px",
                                            background: "#ffffff",
                                            border: "1px solid #cbd5e1",
                                            color: "#334155",
                                            fontSize: "11px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                          }}
                                          title="View invoice details and line breakdown"
                                        >
                                          Details
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const matchedJob = (invoicesJobs || []).find((j) =>
                                            (inv.jobUuid && j.jobUuid)
                                              ? j.jobUuid === inv.jobUuid
                                              : (inv.rowNum && j.rows?.some((r) => Number(r.rowNum) === Number(inv.rowNum)))
                                                ? true
                                                : (!inv.jobUuid && !inv.rowNum && j.client === inv.client && j.jobName === inv.jobName)
                                          );
                                          setInvoicesEditSlot({
                                            rowNum: inv.rowNum,
                                            slotNum: inv.slotNum,
                                            slot: inv.slot,
                                            jobClient: inv.client,
                                            jobName: inv.jobName,
                                            job: matchedJob
                                          });
                                        }}
                                        style={{
                                          padding: "4px 10px",
                                          borderRadius: "5px",
                                          background: "#eff6ff",
                                          border: "1px solid #bfdbfe",
                                          color: "#1d4ed8",
                                          fontSize: "11px",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                        }}
                                        title="Edit invoice details"
                                      >
                                        Edit
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}