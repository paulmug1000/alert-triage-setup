import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import Skeleton, { PmaOutgoingsTableSkeleton, PmaInvoicesTableSkeleton } from "./Skeleton";
import OutgoingsEditModal from "./OutgoingsEditModal";
import ExpenseDetailsModal from "./ExpenseDetailsModal";
import DirectCostsEditModal from "./DirectCostsEditModal";
import OutgoingsEstimateModal from "./OutgoingsEstimateModal";
import OutgoingsNewVendorModal from "./OutgoingsNewVendorModal";
import OutgoingsEditVendorModal from "./OutgoingsEditVendorModal";
import ContractorCategoriesModal from "./ContractorCategoriesModal";
import {
  groupContractorsWithCategories,
  isContractorCategoryHeader,
  resolveContractorCategoryName,
  applyOptimisticCategoryReorder,
  applyOptimisticContractorReorder,
} from "../utils/contractorCategoriesHelpers";
import JobDetailModal from "./JobDetailModal";
import CellNoteIndicator from "./CellNoteIndicator";
import EditClientSelector from "./EditClientSelector";
import PlaceholderChoiceModal from "./PlaceholderChoiceModal";
import PlaceholderPill, { isAutoPlaceholder } from "./PlaceholderPill";
import {
  getJobExpenseItems,
  groupAssignmentJobsForDisplay,
  getVisibleVarSeriesMonths,
  toAssignmentMonthKey,
  formatAssignmentMonthYear,
} from "../utils/jobItemsHelpers";
import { useOutgoings } from "../hooks/useOutgoings";
import { useAppGlobals } from "../hooks/useAppGlobals";
import PmaClientNoteBadge from "./PmaClientNoteBadge";
import { useTriage } from "../contexts/TriageContext";
import { useAuth } from "../hooks/useAuth";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import {
  isPlaceholderExpense,
  groupSlotItemsForDisplay,
  getRetainerRowMonthLabel,
  getRetainerDurationMonths,
  toSheetDateFormat,
  countAssignedActiveIds,
  sanitizeSpreadsheetTerms,
  formatJobEndDateDisplay,
} from "../utils/helpers";
import { resolveSpreadsheetKeyAction, findNextGridCoordinate, scrollGridCellIntoView } from "../utils/spreadsheetNav";
import {
  resolvePmaOutgoingsOverlappedFys,
  evaluatePmaContractorWindowRelevance,
  doesContractorMatchInboxBills,
  isOutgoingPinnedInFy,
  normalizeOutgoingMatchName,
} from "../utils/outgoingFyVisibilityHelpers";

const formatCurrency = (val) => {
  const s = String(val || "").trim();
  if (!s) return "";
  const hasSymbol = /^[£$€]/.test(s);
  const symbol = hasSymbol ? s.charAt(0) : "£";
  const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
  if (isNaN(num)) return s;
  return symbol + num.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

function PmaDragGripIcon({ size = 12, color = "currentColor" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 16" fill="none" aria-hidden="true">
      <circle cx="3.5" cy="3" r="1.25" fill={color} />
      <circle cx="8.5" cy="3" r="1.25" fill={color} />
      <circle cx="3.5" cy="8" r="1.25" fill={color} />
      <circle cx="8.5" cy="8" r="1.25" fill={color} />
      <circle cx="3.5" cy="13" r="1.25" fill={color} />
      <circle cx="8.5" cy="13" r="1.25" fill={color} />
    </svg>
  );
}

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

const rowHasExpense = (r) => r.expenseSlots && r.expenseSlots.some(s => {
  const hasDesc = !!(s.description && String(s.description).trim() !== "");
  const hasAmt = !!(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
  const hasTx = !!(s.transactionId && String(s.transactionId).trim() !== "");
  return hasDesc || hasAmt || hasTx;
});

function parseVendorAndDescription(exp) {
  let rawVendor = String(exp?.contactName || "").trim();
  let rawDesc = String(exp?.description || "").trim();
  const rawAccount = String(exp?.accountName || "").trim();

  // Pattern: "Vendor Name (Item Description)" or "Vendor Name [Item Description]"
  const bracketRegex = /^([^(]+?)\s*[\(\[]([^)\]]+)[\)\]]$/;

  let vendor = "";
  let description = "";

  if (rawVendor) {
    const vMatch = rawVendor.match(bracketRegex);
    if (vMatch) {
      vendor = vMatch[1].trim();
      description = vMatch[2].trim();
    } else {
      vendor = rawVendor;
    }
  }

  if (rawDesc) {
    const dMatch = rawDesc.match(bracketRegex);
    if (dMatch) {
      if (!vendor) vendor = dMatch[1].trim();
      if (!description || description === rawDesc) description = dMatch[2].trim();
    } else if (!description) {
      // Also match "Vendor Name - Item Description" if brackets are not used
      const dashMatch = rawDesc.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      if (dashMatch) {
        if (!vendor || vendor === rawDesc) {
          vendor = dashMatch[1].trim();
        }
        description = dashMatch[2].trim();
      } else if (!vendor || rawDesc.toLowerCase() !== vendor.toLowerCase()) {
        description = rawDesc;
      }
    }
  }

  if (!vendor) {
    vendor = rawDesc || rawAccount || "Expense";
    if (vendor === description) description = "";
  }

  if (description && vendor && description.toLowerCase() === vendor.toLowerCase()) {
    description = "";
  }

  return { vendor, description };
}

function formatContractorExpenseDescription(exp) {
  const { vendor, description } = parseVendorAndDescription(exp);
  if (vendor && description) {
    return `${vendor} (${description})`;
  }
  return vendor || description || exp?.description || exp?.contactName || exp?.accountName || "";
}

const CONTRACTOR_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parseContractorAmount(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return NaN;
  return isNeg ? -Math.abs(num) : num;
}

function getContractorMonthDetails(monthObj) {
  if (monthObj?.isoMonth) {
    const match = String(monthObj.isoMonth).match(/^(\d{4})-(\d{2})/);
    if (match) {
      const year = parseInt(match[1], 10);
      const monthIdx = parseInt(match[2], 10) - 1;
      return {
        baseDate: new Date(year, monthIdx, 1),
        dateStr: `${CONTRACTOR_MONTH_NAMES[monthIdx]}-${String(year).slice(-2)}`,
      };
    }
  }
  if (monthObj?.dateObj) {
    const d = new Date(monthObj.dateObj);
    if (!isNaN(d.getTime())) {
      return {
        baseDate: new Date(d.getFullYear(), d.getMonth(), 1),
        dateStr: `${CONTRACTOR_MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`,
      };
    }
  }
  const txtMatch = String(monthObj?.label || "").match(/([a-zA-Z]{3})[- ]?(\d{2,4})/);
  if (txtMatch) {
    const mIdx = CONTRACTOR_MONTH_NAMES.findIndex(m => m.toLowerCase() === txtMatch[1].toLowerCase());
    let yr = parseInt(txtMatch[2], 10);
    if (yr < 100) yr += 2000;
    if (mIdx !== -1 && !isNaN(yr)) {
      return {
        baseDate: new Date(yr, mIdx, 1),
        dateStr: `${CONTRACTOR_MONTH_NAMES[mIdx]}-${String(yr).slice(-2)}`,
      };
    }
  }
  const now = new Date();
  return {
    baseDate: new Date(now.getFullYear(), now.getMonth(), 1),
    dateStr: `${CONTRACTOR_MONTH_NAMES[now.getMonth()]}-${String(now.getFullYear()).slice(-2)}`,
  };
}

function computeContractorPlaceholderDates(baseDate, invTiming, payTiming) {
  const today = new Date();
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const recDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
  if (String(invTiming || "").trim().toLowerCase().includes("next")) {
    recDate.setMonth(recDate.getMonth() + 1);
  }
  recDate.setDate(5);
  if (recDate < currentMonthStart) {
    recDate.setFullYear(today.getFullYear(), today.getMonth(), 5);
  }

  const payDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
  if (String(payTiming || "").trim().toLowerCase().includes("next")) {
    payDate.setMonth(payDate.getMonth() + 1);
  }
  payDate.setDate(28);
  if (payDate < currentMonthStart) {
    const targetPayMonth = today.getDate() > 20 ? today.getMonth() + 1 : today.getMonth();
    payDate.setFullYear(today.getFullYear(), targetPayMonth, 28);
  }

  const fmt = (d) => `${d.getDate()}-${CONTRACTOR_MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  return { recDate: fmt(recDate), payDate: fmt(payDate) };
}

function createContractorPlaceholderBlock(contractor, monthObj, amount) {
  const roundedAmt = Math.round((parseFloat(amount) || 0) * 100) / 100;
  if (roundedAmt <= 0) return null;
  const { baseDate, dateStr } = getContractorMonthDetails(monthObj);
  const { recDate, payDate } = computeContractorPlaceholderDates(baseDate, contractor?.invTiming, contractor?.payTiming);
  const cleanName = String(contractor?.name || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
  const shortCode = cleanName.slice(0, 5) || "Vend";
  const rand = Math.floor(1000 + Math.random() * 9000);
  return {
    appId: `PLACE-EXP-${dateStr}-${shortCode}-${rand}`,
    amount: roundedAmt,
    status: "",
    recDate,
    payDate,
    description: `Placeholder Entry - ${contractor?.name || "Contractor"}`,
  };
}

function getContractorCellNumericValue(cell) {
  if (!cell) return 0;
  if (typeof cell.numericValue === "number" && Number.isFinite(cell.numericValue)) {
    return Math.round(cell.numericValue * 100) / 100;
  }
  const parsed = parseContractorAmount(cell.value);
  return isNaN(parsed) ? 0 : Math.round(parsed * 100) / 100;
}

function buildOptimisticContractorCellState(existingCell = {}, newBlocks, newTopNote) {
  if (newBlocks === undefined) {
    return {
      ...existingCell,
      topNote: newTopNote,
    };
  }
  const nextBlocks = Array.isArray(newBlocks) ? newBlocks : [];
  const nextTotal = Math.round(
    nextBlocks.reduce((s, b) => s + (parseFloat(b?.amount) || 0), 0) * 100
  ) / 100;
  return {
    ...existingCell,
    blocks: nextBlocks,
    topNote: newTopNote,
    numericValue: Math.abs(nextTotal) > 0.001 ? nextTotal : null,
    value: Math.abs(nextTotal) > 0.001
      ? `£${nextTotal.toLocaleString("en-GB", { maximumFractionDigits: 2 })}`
      : "",
  };
}

function isCommissionManagedBlock(b) {
  return String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-");
}

function isCommissionBaseBlock(b) {
  return String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-EXP-COMMBASE-");
}

function analyzeContractorCell(contractor, colLetter) {
  const cell = contractor?.cells?.[colLetter] || { blocks: [], topNote: "" };
  const realBlocks = (cell.blocks || []).filter(b => !String(b.appId || "").startsWith("UNRECON-GAP"));
  const syncedBills = realBlocks.filter(b => b.appId && !isPlaceholderExpense(b.appId));
  const placeholderBlocks = realBlocks.filter(b => !b.appId || isPlaceholderExpense(b.appId));
  const commissionBlocks = realBlocks.filter(isCommissionManagedBlock);
  const paidBlocks = realBlocks.filter(b => {
    const st = String(b.status || "").trim().toLowerCase();
    return st === "paid" || st.includes("part-paid (paid)");
  });
  const blocksTotal = Math.round(realBlocks.reduce((s, b) => s + (parseFloat(b.amount) || 0), 0) * 100) / 100;
  const cellValue = getContractorCellNumericValue(cell);
  const hasRawCellValue =
    (typeof cell.numericValue === "number" && Number.isFinite(cell.numericValue) && Math.abs(cell.numericValue) > 0.001) ||
    (String(cell.value ?? "").trim() !== "" && !isNaN(parseContractorAmount(cell.value)));
  const hasCellValueOnly = realBlocks.length === 0 && Math.abs(cellValue) > 0.001;
  const mismatchTolerance = typeof cell.numericValue === "number" ? 0.01 : 1.01;
  const hasValueNoteMismatch =
    realBlocks.length > 0 &&
    hasRawCellValue &&
    Math.abs(cellValue - blocksTotal) > mismatchTolerance;
  const total = hasCellValueOnly ? cellValue : blocksTotal;
  return {
    cell,
    realBlocks,
    syncedBills,
    placeholderBlocks,
    commissionBlocks,
    paidBlocks,
    blocksTotal,
    cellValue,
    hasCellValueOnly,
    hasValueNoteMismatch,
    total,
    hasSyncedBills: syncedBills.length > 0,
    hasPlaceholders: placeholderBlocks.length > 0,
    hasCommissionBlocks: commissionBlocks.length > 0,
    hasPaidBlocks: paidBlocks.length > 0,
  };
}

const CONTRACTOR_STATUS_COLOURS = {
  "Paid": { bg: "#e8f5e9", border: "#4caf50", text: "#2e7d32", dot: "#2e7d32", label: "Paid" },
  "Received": { bg: "#e3f2fd", border: "#2196f3", text: "#1565c0", dot: "#1565c0", label: "Received" },
  "Part-paid": { bg: "#fef3c7", border: "#f59e0b", text: "#92400e", dot: "#d97706", label: "Part-paid" },
  "Draft": { bg: "#ffedd5", border: "#fb923c", text: "#9a3412", dot: "#ea580c", label: "Draft" },
  "": { bg: "#f1f5f9", border: "#cbd5e1", text: "#475569", dot: "#64748b", label: "Placeholder" },
};

const CONTRACTOR_STATUS_VALUE_ONLY = {
  bg: "#eef2ff",
  border: "#c7d2fe",
  text: "#3730a3",
  dot: "#4f46e5",
  label: "Value only",
};

const CONTRACTOR_STATUS_LEGEND = [
  CONTRACTOR_STATUS_COLOURS["Paid"],
  CONTRACTOR_STATUS_COLOURS["Received"],
  CONTRACTOR_STATUS_COLOURS["Part-paid"],
  CONTRACTOR_STATUS_COLOURS["Draft"],
  CONTRACTOR_STATUS_COLOURS[""],
];

function getContractorStatusColour(s) {
  if (!s) return CONTRACTOR_STATUS_COLOURS[""];
  const raw = String(s).trim();
  if (CONTRACTOR_STATUS_COLOURS[raw]) return CONTRACTOR_STATUS_COLOURS[raw];
  const lower = raw.toLowerCase();
  if (lower.includes("part-paid") || lower.includes("part paid") || lower.includes("balance")) {
    return CONTRACTOR_STATUS_COLOURS["Part-paid"];
  }
  if (lower === "paid") return CONTRACTOR_STATUS_COLOURS["Paid"];
  if (lower === "received") return CONTRACTOR_STATUS_COLOURS["Received"];
  if (lower === "draft") return CONTRACTOR_STATUS_COLOURS["Draft"];
  return CONTRACTOR_STATUS_COLOURS[""];
}

function formatCompactChipAmount(amount) {
  const n = parseFloat(amount);
  if (isNaN(n)) return "£0";
  const abs = Math.abs(n);
  const isWhole = Math.abs(abs - Math.round(abs)) < 0.005;
  const formatted = abs.toLocaleString("en-GB", {
    minimumFractionDigits: isWhole ? 0 : 2,
    maximumFractionDigits: isWhole ? 0 : 2,
  });
  return n < 0 ? `-£${formatted}` : `£${formatted}`;
}

function getBlockChipColour(block) {
  if (isCommissionManagedBlock(block)) {
    const st = String(block?.status || "").trim().toLowerCase();
    if (st === "paid" || st.includes("part-paid (paid)")) return CONTRACTOR_STATUS_COLOURS["Paid"];
    return { bg: "#eef2ff", border: "#a5b4fc", text: "#3730a3", dot: "#4f46e5", label: "Commission" };
  }
  return getContractorStatusColour(block?.status);
}

function getBlockStatusLabel(block) {
  if (isCommissionManagedBlock(block)) {
    const rawComm = String(block?.status || "").trim();
    return rawComm ? `${rawComm} · Comm.` : "Commission";
  }
  if (isCommissionBaseBlock(block)) {
    return "Base forecast";
  }
  const raw = String(block?.status || "").trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower.includes("part-paid") || lower.includes("part paid")) return "Part-paid";
    return raw;
  }
  return !block?.appId || isPlaceholderExpense(block.appId) ? "Placeholder" : "Unassigned";
}

function isBlockSplitAcrossMonths(block, contractor, colLetter, allMonths) {
  if (!block?.appId || isPlaceholderExpense(block.appId)) return false;
  return (allMonths || []).some(
    (mo) =>
      mo.colLetter !== colLetter &&
      (contractor?.cells?.[mo.colLetter]?.blocks || []).some((ob) => ob.appId === block.appId)
  );
}

export default function OutgoingsView({
  allOutgoingsClients,
  styles,
  isAdmin: propIsAdmin = false,
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  isModalOverlay = false,
  screenMode = "contractors"
}) {
  const isPassThroughScreen = screenMode === "passthrough";
  const auth = useAuth();
  const isAdmin = propIsAdmin || (!auth.user?.isReadOnly && !!(auth.user?.isAdmin || auth.user?.role === "Admin"));

  const {
    assignedAppIds, assignedByClient,
    setAssignedByClient, setAssignedAppIds, outgoingsPullPendingRef, addAssignedAppId, removeAssignedAppId,
    invalidateCachedClientData,
  } = useAppGlobals();
  const { clientsWithFlags, setClientsWithFlags, setClientAlerts, sessionId } = useTriage();

  const removeAssignedExpenseAlerts = (appIds, clientName) => {
    const idSet = new Set((appIds || []).map(id => String(id || "").trim().replace(/^#/, "")).filter(Boolean));
    if (idSet.size === 0 || !setClientAlerts) return;
    setClientAlerts(prev => {
      if (!Array.isArray(prev)) return prev;
      const toRemove = [];
      const next = prev.filter(a => {
        const isExp = a.type === "expense" || a.type === "expenseDashboardDiscr" || a.flagType === "contractorsDashboardDiscr" || a.flagType === "passThroughDashboardDiscr" || a.flagType === "expenseDashboardDiscr";
        if (isExp && (!clientName || a.clientName === clientName)) {
          const txId = String(
            a.summary?.transactionId ||
            a.summary?.appId ||
            a.data?.accounting?.[6] ||
            a.data?.accounting?.[10] ||
            a.data?.accounting?.[11] ||
            a.data?.accounting?.[0] ||
            ""
          ).trim().replace(/^#/, "");
          const isMissing = String(a.data?.flags?.[0] ?? "1").trim() === "1";
          if (isMissing && txId && idSet.has(txId)) {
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

  const applyExpenseUpdatesToJobRows = (existingRows, placedList = [], placeholderUpdates = [], fallbackClient = "", fallbackJobName = "") => {
    const baseRows = Array.isArray(existingRows) ? existingRows : [];
    const knownRowNums = new Set(baseRows.map(r => Number(r.rowNum)));
    const extraRowNums = new Set();
    for (const p of (placedList || [])) {
      if (p?.rowNum && !knownRowNums.has(Number(p.rowNum))) extraRowNums.add(Number(p.rowNum));
    }
    for (const u of (placeholderUpdates || [])) {
      if (u?.rowNum && !knownRowNums.has(Number(u.rowNum))) extraRowNums.add(Number(u.rowNum));
    }
    const parentTemplate = baseRows[0] || {};
    const synthesizedRows = [...extraRowNums].sort((a, b) => a - b).map(rNum => ({
      rowNum: rNum,
      isParent: false,
      client: fallbackClient || parentTemplate.client || "",
      jobName: fallbackJobName || parentTemplate.jobName || "",
      projectCode: "",
      revenue: "",
      directCosts: "",
      projectRetainer: parentTemplate.projectRetainer || "Project",
      startDate: "",
      endDate: "",
      expenseSlots: [1, 2, 3].map(sNum => ({
        slotNum: sNum,
        description: "",
        amount: "",
        vat: "",
        date: "",
        daysToPay: "",
        status: "",
        transactionId: ""
      }))
    }));
    const allRows = [...baseRows, ...synthesizedRows];
    return allRows.map(r => {
      const placedForThisRow = (placedList || []).filter(p => Number(p.rowNum) === Number(r.rowNum));
      const plhdrForThisRow = (placeholderUpdates || []).filter(u => Number(u.rowNum) === Number(r.rowNum));
      if (placedForThisRow.length === 0 && plhdrForThisRow.length === 0) return r;
      return {
        ...r,
        expenseSlots: (r.expenseSlots || []).map(sl => {
          const match = placedForThisRow.find(p => Number(p.slotNum) === Number(sl.slotNum));
          if (match) {
            return {
              ...sl,
              description: match.description,
              amount: match.amount,
              vat: match.vat,
              date: match.date,
              status: match.status,
              transactionId: match.transactionId
            };
          }
          const plhdrMatch = plhdrForThisRow.find(u => Number(u.slotNum) === Number(sl.slotNum));
          if (plhdrMatch) {
            return {
              ...sl,
              description: plhdrMatch.description ?? "",
              amount: plhdrMatch.amount ?? "",
              vat: plhdrMatch.vat ?? "",
              date: plhdrMatch.date ?? "",
              daysToPay: plhdrMatch.daysToPay ?? "",
              status: plhdrMatch.status ?? "",
              transactionId: plhdrMatch.transactionId ?? ""
            };
          }
          return sl;
        })
      };
    });
  };
  const {
    outgoingsData, setOutgoingsData,
    outgoingsLoading, setOutgoingsLoading,
    outgoingsInboxLoading, setOutgoingsInboxLoading,
    outgoingsClient, setOutgoingsClient,
    outgoingsMonthOffset, setOutgoingsMonthOffset,
    outgoingsEditCell, setOutgoingsEditCell,
    directCostsEditSlot, setDirectCostsEditSlot,
    outgoingsInbox, setOutgoingsInbox,
    outgoingsPlacing, setOutgoingsPlacing, outgoingsPlacingRef,
    outgoingsEstimate, setOutgoingsEstimate,
    outgoingsNewVendor, setOutgoingsNewVendor,
    vendorsSubTab, setVendorsSubTab,
    directCostsJobs, setDirectCostsJobs,
    directCostsLoading, setDirectCostsLoading,
    directCostsShowAll, setDirectCostsShowAll,
    directCostsSavingCell, setDirectCostsSavingCell,
    outgoingsError,
    loadOutgoings, loadDirectCostsJobs
  } = useOutgoings(assignedAppIds, assignedByClient, setAssignedByClient, setAssignedAppIds, outgoingsPullPendingRef, managedClient || initialClient, { isModalOverlay });

  const prevInitialClientRef = React.useRef(null);
  const prevManagedClientRef = React.useRef(null);
  const lastTriggeredClientKeyRef = React.useRef("");
  // Auto-select managedClient when in manage mode, or initialClient when passed, or clear when cancelled
  useEffect(() => {
    if (managedClient) {
      const currentName = managedClient.clientName?.toLowerCase();
      const hasFullClient = Boolean(outgoingsClient?.clientId && outgoingsData);
      const clientWithId =
        (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === currentName && c.clientId) ||
        (clientsWithFlags || []).find(c => c.clientName?.toLowerCase() === currentName && c.clientId) ||
        (managedClient.clientId ? managedClient : null);
      if (prevManagedClientRef.current !== currentName || (!hasFullClient && clientWithId)) {
        const clientObj = clientWithId || (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === currentName) || managedClient;
        if (clientObj?.clientId) {
          prevManagedClientRef.current = currentName;
          const triggerKey = `${currentName}::${clientObj.clientId}`;
          if (lastTriggeredClientKeyRef.current !== triggerKey) {
            lastTriggeredClientKeyRef.current = triggerKey;
            loadOutgoings(clientObj, false, false, Boolean(isModalOverlay));
          }
        }
      }
    } else if (initialClient && (initialClient !== prevInitialClientRef.current || (!outgoingsClient?.clientId && initialClient?.clientId))) {
      const initName = (typeof initialClient === "string" ? initialClient : initialClient?.clientName)?.trim()?.toLowerCase();
      const matched = initName
        ? (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === initName && c.clientId) ||
          (clientsWithFlags || []).find(c => c.clientName?.toLowerCase() === initName && c.clientId)
        : null;
      const clientObj = matched || (typeof initialClient === "object" ? initialClient : (initName ? { clientName: initialClient.trim() } : null));
      if (clientObj?.clientId) {
        prevInitialClientRef.current = initialClient;
        const triggerKey = `${initName}::${clientObj.clientId}`;
        if (lastTriggeredClientKeyRef.current !== triggerKey) {
          lastTriggeredClientKeyRef.current = triggerKey;
          loadOutgoings(clientObj, false, false, Boolean(isModalOverlay));
        }
      } else if (clientObj) {
        setOutgoingsClient(clientObj);
      }
    } else if (prevManagedClientRef.current && !managedClient) {
      prevManagedClientRef.current = null;
      lastTriggeredClientKeyRef.current = "";
      setOutgoingsData(null);
      setOutgoingsClient(null);
      setOutgoingsInbox([]);
      setDirectCostsShowAll(false);
      if (typeof clearInboxSelection === "function") clearInboxSelection();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedClient, initialClient, allOutgoingsClients, clientsWithFlags, outgoingsClient?.clientId, outgoingsData]);

  const effectiveClientObj = outgoingsClient || (managedClient?.clientName ? (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === managedClient.clientName.toLowerCase()) || managedClient : null) || initialClient;
  const resolvedClientForVendor = React.useMemo(() => {
    const base = effectiveClientObj || outgoingsClient || managedClient || initialClient;
    if (!base) return null;
    const name = String(base.clientName || base.name || "").trim().toLowerCase();
    const fromAll = (allOutgoingsClients || []).find(c => String(c.clientName || c.name || "").trim().toLowerCase() === name);
    return {
      ...(fromAll || {}),
      ...base,
      clientId: base.clientId || fromAll?.clientId || "",
      clientName: base.clientName || fromAll?.clientName || base.name || "",
    };
  }, [effectiveClientObj, outgoingsClient, managedClient, initialClient, allOutgoingsClients]);
  const effectiveClientId = outgoingsClient?.clientId || managedClient?.clientId || (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === (outgoingsClient?.clientName || managedClient?.clientName)?.toLowerCase())?.clientId;
  const effectiveClientName = outgoingsClient?.clientName || managedClient?.clientName || "";
  const clientDirectCostsMode = outgoingsData?.directCostsMode || effectiveClientObj?.directCostsMode || "Contractors";
  const isPassThroughClient = clientDirectCostsMode === "Pass-through";
  const effectiveSubTab = isPassThroughScreen
    ? "directCosts"
    : (isPassThroughClient ? "contractors" : vendorsSubTab);

  const displayedInbox = React.useMemo(() => {
    const raw = outgoingsInbox || [];
    if (isPassThroughScreen) {
      return raw.filter(exp => exp.expenseCategoryType === "passthrough");
    }
    if (isPassThroughClient) {
      return raw.filter(exp => exp.expenseCategoryType !== "passthrough");
    }
    return raw;
  }, [outgoingsInbox, isPassThroughScreen, isPassThroughClient]);

  const viewMode = "modern";
  const [expandedRetainerKeys, setExpandedRetainerKeys] = useState(() => new Set());
  const [expandedAllFutureSeriesKeys, setExpandedAllFutureSeriesKeys] = useState(() => new Set());
  const [dcPlacementToast, setDcPlacementToast] = useState(null);
  const getNewRowSavingKey = (j) => `newrow-${j?.jobUuid || j?.rows?.[0]?.rowNum || `${j?.client || ""}|||${j?.jobName || ""}`}`;
  const toggleRetainerExpand = (key) => {
    setExpandedRetainerKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const [clearedClients, setClearedClients] = useState(new Set());
  const [selectedInboxAppIds, setSelectedInboxAppIds] = useState(new Set());
  const [outgoingsReplacePrompt, setOutgoingsReplacePrompt] = useState(null); // { exp, contractor, colLetter, realBlocks, manualTotal, blocksToKeep }
  const [replacingCellAction, setReplacingCellAction] = useState(null);
  const [savingContractorCellKey, setSavingContractorCellKey] = useState(null);
  const [savingCosMonths, setSavingCosMonths] = useState({});
  const pendingCosZeroMapRef = useRef({});
  const cosZeroDebounceTimerRef = useRef(null);
  useEffect(() => {
    pendingCosZeroMapRef.current = {};
    if (cosZeroDebounceTimerRef.current) {
      clearTimeout(cosZeroDebounceTimerRef.current);
      cosZeroDebounceTimerRef.current = null;
    }
    setSavingCosMonths({});
  }, [outgoingsClient?.clientId]);
  useEffect(() => {
    return () => {
      if (cosZeroDebounceTimerRef.current) {
        clearTimeout(cosZeroDebounceTimerRef.current);
        cosZeroDebounceTimerRef.current = null;
      }
    };
  }, []);
  const [isEditingTarget, setIsEditingTarget] = useState(false);
  const [targetInputValue, setTargetInputValue] = useState("");
  const [isSavingTarget, setIsSavingTarget] = useState(false);
  const [contractorSearch, setContractorSearch] = useState("");
  const [showUnusedContractors, setShowUnusedContractors] = useState(false);
  const [optimisticContractorFyVis, setOptimisticContractorFyVis] = useState({});
  const [togglingContractorVisKey, setTogglingContractorVisKey] = useState(null);
  const [showCategoriesModal, setShowCategoriesModal] = useState(false);
  const [collapsedCategories, setCollapsedCategories] = useState(() => new Set());
  const contractorDragArmedKeyRef = useRef(null);
  const contractorRowDragRef = useRef(null);
  const [contractorRowDrag, setContractorRowDrag] = useState(null);
  const contractorReorderQueueRef = useRef(Promise.resolve());
  const pendingReorderCountRef = useRef(0);
  const [pendingReorderCount, setPendingReorderCount] = useState(0);
  const preReorderSnapshotRef = useRef(null);
  const [reorderSavedToast, setReorderSavedToast] = useState(false);
  const reorderSavedTimerRef = useRef(null);
  const [recentlyMovedId, setRecentlyMovedId] = useState(null);
  const recentlyMovedTimerRef = useRef(null);
  const [contractorReorderError, setContractorReorderError] = useState("");
  const [directCostsJobSearch, setDirectCostsJobSearch] = useState("");

  useEffect(() => {
    const clearDragArm = () => {
      contractorDragArmedKeyRef.current = null;
    };
    window.addEventListener("mouseup", clearDragArm);
    return () => {
      window.removeEventListener("mouseup", clearDragArm);
      if (reorderSavedTimerRef.current) clearTimeout(reorderSavedTimerRef.current);
      if (recentlyMovedTimerRef.current) clearTimeout(recentlyMovedTimerRef.current);
    };
  }, []);
  const [selectedJobForDetail, setSelectedJobForDetail] = useState(null);
  const [placeholderChoicePrompt, setPlaceholderChoicePrompt] = useState(null);
  const [editingContractor, setEditingContractor] = useState(null);
  const [vendorMismatchPrompt, setVendorMismatchPrompt] = useState(null);
  const [outgoingsNotice, setOutgoingsNotice] = useState(null);
  const [viewingExpenseDetails, setViewingExpenseDetails] = useState(null);

  // Contractors Spreadsheet Copy/Paste, Drag-to-Fill & Undo/Redo
  const canEditContractors = !auth.user?.isReadOnly;
  const [activeContractorCell, setActiveContractorCell] = useState(null); // { sheetRow, colLetter }
  const [copiedContractorCell, setCopiedContractorCell] = useState(null); // { sheetRow, colLetter, amount, formattedAmount, topNote }
  const [contractorDragRange, setContractorDragRange] = useState(null); // { startRowIdx, startMonthIdx, endRowIdx, endMonthIdx, axis }
  const [contractorContextMenu, setContractorContextMenu] = useState(null);
  const [contractorUndoStack, setContractorUndoStack] = useState([]);
  const [contractorRedoStack, setContractorRedoStack] = useState([]);
  const [contractorSaveStatus, setContractorSaveStatus] = useState("idle"); // "idle" | "saving" | "saved" | "error"
  const [inlineEditCell, setInlineEditCell] = useState(null); // { sheetRow, colLetter, rowIdx, monthIdx }
  const [inlineEditValue, setInlineEditValue] = useState("");
  const [selectionBarHeight, setSelectionBarHeight] = useState(0);
  const [isInboxOutOfView, setIsInboxOutOfView] = useState(false);
  const [gridHelpPopover, setGridHelpPopover] = useState(null); // { left, top, width }
  const [cellOverflowPopover, setCellOverflowPopover] = useState(null); // { x, y, contractor, monthObj, realBlocks, total, topNote }

  const outgoingsDataRef = useRef(outgoingsData);
  outgoingsDataRef.current = outgoingsData;
  const outgoingsClientRef = useRef(outgoingsClient);
  outgoingsClientRef.current = outgoingsClient;

  const isDraggingContractorFillRef = useRef(false);
  const latestContractorDragRangeRef = useRef(null);
  const inlineEditCellRef = useRef(null);
  const inlineEditValueRef = useRef("");
  const inlineEditCancelledRef = useRef(false);
  const internalContractorClipboardRef = useRef(null); // { amount, formattedAmount, topNote, syncedToSystem }
  const pendingContractorUpdatesRef = useRef(new Map()); // `${sheetRow}_${colLetter}` -> { sheetRow, colLetter, contractorName, blocks, topNote }
  const contractorSaveTimeoutRef = useRef(null);
  const contractorTableScrollRef = useRef(null);
  const inboxSectionRef = useRef(null);
  const selectionBarRef = useRef(null);
  const gridHelpRef = useRef(null);
  const cellOverflowPopoverRef = useRef(null);
  const contractorSearchSectionRef = useRef(null);
  const contractorSearchFocusedRef = useRef(false);
  const directCostsSearchSectionRef = useRef(null);
  const directCostsSearchFocusedRef = useRef(false);

  const scrollSearchIntoViewOnMobile = React.useCallback((sectionRef) => {
    if (typeof window === "undefined" || window.innerWidth > 768) return;
    const el = sectionRef?.current;
    if (!el) return;
    window.setTimeout(() => {
      if (sectionRef.current) {
        sectionRef.current.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    }, 180);
  }, []);

  useEffect(() => {
    if (contractorSearchFocusedRef.current) {
      scrollSearchIntoViewOnMobile(contractorSearchSectionRef);
    }
  }, [contractorSearch, scrollSearchIntoViewOnMobile]);

  useEffect(() => {
    if (directCostsSearchFocusedRef.current) {
      scrollSearchIntoViewOnMobile(directCostsSearchSectionRef);
    }
  }, [directCostsJobSearch, scrollSearchIntoViewOnMobile]);

  const contractorGrouping = React.useMemo(
    () =>
      groupContractorsWithCategories(
        outgoingsData?.contractors || [],
        outgoingsData?.contractorCategories || []
      ),
    [outgoingsData?.contractors, outgoingsData?.contractorCategories]
  );

  const allCategoryKeys = React.useMemo(
    () => (contractorGrouping?.groups || []).map((g) => g.key),
    [contractorGrouping]
  );

  const allCategoriesCollapsed = React.useMemo(
    () => allCategoryKeys.length > 0 && allCategoryKeys.every((k) => collapsedCategories.has(k)),
    [allCategoryKeys, collapsedCategories]
  );

  const toggleCategoryCollapse = useCallback((catKey) => {
    setCollapsedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(catKey)) next.delete(catKey);
      else next.add(catKey);
      return next;
    });
  }, []);

  const toggleAllCategories = useCallback(() => {
    if (allCategoryKeys.length === 0) return;
    setCollapsedCategories((prev) => {
      const allNow = allCategoryKeys.every((k) => prev.has(k));
      return allNow ? new Set() : new Set(allCategoryKeys);
    });
  }, [allCategoryKeys]);

  const canDragContractors = Boolean(
    canEditContractors &&
      !contractorSearch.trim() &&
      selectedInboxAppIds.size === 0 &&
      !outgoingsPlacing &&
      !contractorDragRange
  );

  const flashMovedIndicator = useCallback((movedId) => {
    if (!movedId) return;
    setRecentlyMovedId(movedId);
    if (recentlyMovedTimerRef.current) clearTimeout(recentlyMovedTimerRef.current);
    recentlyMovedTimerRef.current = window.setTimeout(() => {
      setRecentlyMovedId(null);
      recentlyMovedTimerRef.current = null;
    }, 800);
  }, []);

  const triggerOrderSavedToast = useCallback(() => {
    setReorderSavedToast(true);
    if (reorderSavedTimerRef.current) clearTimeout(reorderSavedTimerRef.current);
    reorderSavedTimerRef.current = window.setTimeout(() => {
      setReorderSavedToast(false);
      reorderSavedTimerRef.current = null;
    }, 2000);
  }, []);

  const handleReorderCategoryDrag = useCallback(
    (draggedCategoryUuid, targetCategoryUuid, position) => {
      if (!draggedCategoryUuid || !targetCategoryUuid || draggedCategoryUuid === targetCategoryUuid) return;
      const curData = outgoingsDataRef.current;
      const curContractors = curData?.contractors || [];
      const curCategories = curData?.contractorCategories || [];
      const next = applyOptimisticCategoryReorder(curContractors, curCategories, {
        draggedCategoryUuid,
        targetCategoryUuid,
        position,
      });
      if (!next.changed) return;

      const cId = resolvedClientForVendor?.clientId || effectiveClientId || "";
      const cName = resolvedClientForVendor?.clientName || effectiveClientName || "";
      if (pendingReorderCountRef.current === 0 && curData) {
        preReorderSnapshotRef.current = {
          clientId: curData.clientId || cId,
          contractors: curContractors,
          contractorCategories: curCategories,
        };
      }

      setOutgoingsData((prev) => {
        if (!prev) return prev;
        const updated = {
          ...prev,
          contractors: next.contractors,
          contractorCategories: next.categories,
        };
        outgoingsDataRef.current = updated;
        return updated;
      });
      flashMovedIndicator(draggedCategoryUuid);
      setContractorReorderError("");
      setReorderSavedToast(false);
      if (reorderSavedTimerRef.current) {
        clearTimeout(reorderSavedTimerRef.current);
        reorderSavedTimerRef.current = null;
      }

      pendingReorderCountRef.current += 1;
      setPendingReorderCount(pendingReorderCountRef.current);

      const orderedCategoryUuids = next.orderedCategoryUuids;
      contractorReorderQueueRef.current = contractorReorderQueueRef.current
        .then(async () => {
          const res = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "manage_contractor_categories",
              subAction: "reorder",
              clientId: cId,
              clientName: cName,
              orderedCategoryUuids,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.success) {
            throw new Error(data?.error || "Failed to reorder categories.");
          }
        })
        .then(async () => {
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            preReorderSnapshotRef.current = null;
            triggerOrderSavedToast();
            const clientToReload = resolvedClientForVendor || effectiveClientObj || outgoingsClientRef.current;
            if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
              invalidateCachedClientData(clientToReload.clientId, "outgoings");
            }
            if (clientToReload) {
              await loadOutgoings(clientToReload, true, true);
            }
          }
        })
        .catch(async (err) => {
          const msg = err?.message || "Failed to reorder categories.";
          setContractorReorderError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            const snap = preReorderSnapshotRef.current;
            preReorderSnapshotRef.current = null;
            if (snap) {
              setOutgoingsData((prev) => {
                if (!prev || (snap.clientId && prev.clientId && prev.clientId !== snap.clientId)) return prev;
                const reverted = {
                  ...prev,
                  contractors: snap.contractors,
                  contractorCategories: snap.contractorCategories,
                };
                outgoingsDataRef.current = reverted;
                return reverted;
              });
            }
            const clientToReload = resolvedClientForVendor || effectiveClientObj || outgoingsClientRef.current;
            if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
              invalidateCachedClientData(clientToReload.clientId, "outgoings");
            }
            if (clientToReload) {
              await loadOutgoings(clientToReload, true, true);
            }
          }
        });
    },
    [
      resolvedClientForVendor,
      effectiveClientId,
      effectiveClientName,
      effectiveClientObj,
      setOutgoingsData,
      invalidateCachedClientData,
      loadOutgoings,
      isAdmin,
      flashMovedIndicator,
      triggerOrderSavedToast,
    ]
  );

  const handleReorderContractorDrag = useCallback(
    ({
      contractorUuid,
      targetCategoryName = "",
      beforeContractorUuid = "",
      afterContractorUuid = "",
      insertPosition = "end",
      expandCategoryKey = "",
    }) => {
      if (!contractorUuid) return;
      const curData = outgoingsDataRef.current;
      const curContractors = curData?.contractors || [];
      const curCategories = curData?.contractorCategories || [];
      const next = applyOptimisticContractorReorder(curContractors, curCategories, {
        contractorUuid,
        targetCategoryName,
        beforeContractorUuid,
        afterContractorUuid,
        insertPosition,
      });
      if (!next.changed) return;

      const cId = resolvedClientForVendor?.clientId || effectiveClientId || "";
      const cName = resolvedClientForVendor?.clientName || effectiveClientName || "";
      if (pendingReorderCountRef.current === 0 && curData) {
        preReorderSnapshotRef.current = {
          clientId: curData.clientId || cId,
          contractors: curContractors,
          contractorCategories: curCategories,
        };
      }

      setOutgoingsData((prev) => {
        if (!prev) return prev;
        const updated = {
          ...prev,
          contractors: next.contractors,
          contractorCategories: next.categories,
        };
        outgoingsDataRef.current = updated;
        return updated;
      });
      if (expandCategoryKey) {
        setCollapsedCategories((prev) => {
          if (!prev.has(expandCategoryKey)) return prev;
          const n = new Set(prev);
          n.delete(expandCategoryKey);
          return n;
        });
      }
      flashMovedIndicator(contractorUuid);
      setContractorReorderError("");
      setReorderSavedToast(false);
      if (reorderSavedTimerRef.current) {
        clearTimeout(reorderSavedTimerRef.current);
        reorderSavedTimerRef.current = null;
      }

      pendingReorderCountRef.current += 1;
      setPendingReorderCount(pendingReorderCountRef.current);

      contractorReorderQueueRef.current = contractorReorderQueueRef.current
        .then(async () => {
          const res = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "manage_contractor_categories",
              subAction: "reorder_contractor",
              clientId: cId,
              clientName: cName,
              contractorUuid,
              targetCategoryName,
              beforeContractorUuid,
              afterContractorUuid,
              insertPosition,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.success) {
            throw new Error(data?.error || "Failed to reorder contractor.");
          }
        })
        .then(async () => {
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            preReorderSnapshotRef.current = null;
            triggerOrderSavedToast();
            const clientToReload = resolvedClientForVendor || effectiveClientObj || outgoingsClientRef.current;
            if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
              invalidateCachedClientData(clientToReload.clientId, "outgoings");
            }
            if (clientToReload) {
              await loadOutgoings(clientToReload, true, true);
            }
          }
        })
        .catch(async (err) => {
          const msg = err?.message || "Failed to reorder contractor.";
          setContractorReorderError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            const snap = preReorderSnapshotRef.current;
            preReorderSnapshotRef.current = null;
            if (snap) {
              setOutgoingsData((prev) => {
                if (!prev || (snap.clientId && prev.clientId && prev.clientId !== snap.clientId)) return prev;
                const reverted = {
                  ...prev,
                  contractors: snap.contractors,
                  contractorCategories: snap.contractorCategories,
                };
                outgoingsDataRef.current = reverted;
                return reverted;
              });
            }
            const clientToReload = resolvedClientForVendor || effectiveClientObj || outgoingsClientRef.current;
            if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
              invalidateCachedClientData(clientToReload.clientId, "outgoings");
            }
            if (clientToReload) {
              await loadOutgoings(clientToReload, true, true);
            }
          }
        });
    },
    [
      resolvedClientForVendor,
      effectiveClientId,
      effectiveClientName,
      effectiveClientObj,
      setOutgoingsData,
      invalidateCachedClientData,
      loadOutgoings,
      isAdmin,
      flashMovedIndicator,
      triggerOrderSavedToast,
    ]
  );

  const filteredDirectCostsJobs = React.useMemo(() => {
    const list = directCostsJobs || [];
    if (!directCostsJobSearch.trim()) return list;
    const q = directCostsJobSearch.toLowerCase().trim();
    return list.filter(j =>
      (j.client || "").toLowerCase().includes(q) ||
      (j.jobName || "").toLowerCase().includes(q) ||
      (j.projectCode || "").toLowerCase().includes(q)
    );
  }, [directCostsJobs, directCostsJobSearch]);

  const groupedFilteredDirectCostsJobs = React.useMemo(
    () => groupAssignmentJobsForDisplay(filteredDirectCostsJobs),
    [filteredDirectCostsJobs]
  );

  const selectedExpenseMonthKeys = React.useMemo(() => {
    const active = selectedInboxAppIds.size > 0
      ? displayedInbox.filter(e => selectedInboxAppIds.has(e.appId))
      : (outgoingsPlacing ? [outgoingsPlacing] : []);
    const keys = new Set();
    for (const exp of active) {
      const mk = toAssignmentMonthKey(exp?.date);
      if (mk) keys.add(mk);
    }
    return keys;
  }, [selectedInboxAppIds, displayedInbox, outgoingsPlacing]);

  useEffect(() => {
    if (!dcPlacementToast) return;
    const t = window.setTimeout(() => setDcPlacementToast(null), 9000);
    return () => window.clearTimeout(t);
  }, [dcPlacementToast]);

  const markClientCleared = useCallback((clientName) => {
    if (!clientName) return;
    setClearedClients(prev => new Set([...prev, clientName]));
    setClientsWithFlags?.(prev => prev.map(f => {
      if (f.clientName !== clientName) return f;
      if (isPassThroughScreen) {
        const ptMissingIds = Array.isArray(f.activePassThroughExpenseIds) ? f.activePassThroughExpenseIds : [];
        const clearCount = ptMissingIds.length;
        const currentCount = f.alertCounts?.passThroughDashboardDiscr || 0;
        const remainingCount = clearCount > 0 ? Math.max(0, currentCount - clearCount) : currentCount;
        return {
          ...f,
          activePassThroughExpenseIds: [],
          flags: { ...f.flags, ...(remainingCount === 0 ? { passThroughDashboardDiscr: false } : {}) },
          alertCounts: { ...f.alertCounts, passThroughDashboardDiscr: remainingCount }
        };
      }
      const contrMissingIds = Array.isArray(f.activeContractorExpenseIds)
        ? f.activeContractorExpenseIds
        : (f.activeExpenseIds || []);
      const clearCount = contrMissingIds.length;
      const curContrCount = f.alertCounts?.contractorsDashboardDiscr || 0;
      const curLegacyCount = f.alertCounts?.expenseDashboardDiscr || 0;
      const remContrCount = clearCount > 0 ? Math.max(0, curContrCount - clearCount) : curContrCount;
      const remLegacyCount = clearCount > 0 ? Math.max(0, curLegacyCount - clearCount) : curLegacyCount;
      return {
        ...f,
        activeContractorExpenseIds: [],
        ...(!Array.isArray(f.activePassThroughExpenseIds) ? { activeExpenseIds: [] } : {}),
        flags: {
          ...f.flags,
          ...(remContrCount === 0 ? { contractorsDashboardDiscr: false } : {}),
          ...(remLegacyCount === 0 ? { expenseDashboardDiscr: false } : {}),
          dirCompMismatch: false
        },
        alertCounts: {
          ...f.alertCounts,
          contractorsDashboardDiscr: remContrCount,
          expenseDashboardDiscr: remLegacyCount,
          dirCompMismatch: 0
        }
      };
    }));
  }, [setClientsWithFlags, isPassThroughScreen]);

  const decrementClientExpenseCount = useCallback((clientName, count = 1, placedIds = []) => {
    if (!clientName || count <= 0) return;
    const placedNormSet = new Set(
      (Array.isArray(placedIds) ? placedIds : [...(placedIds || [])])
        .map((id) => String(id ?? "").trim().replace(/^#/, "").toLowerCase())
        .filter(Boolean)
    );
    const stripPlacedIds = (arr) => {
      if (!Array.isArray(arr) || arr.length === 0) return arr;
      if (placedNormSet.size > 0) {
        return arr.filter((id) => !placedNormSet.has(String(id ?? "").trim().replace(/^#/, "").toLowerCase()));
      }
      return arr.slice(count);
    };
    setClientsWithFlags?.(prev => prev.map(f => {
      if (f.clientName !== clientName) return f;
      if (isPassThroughScreen) {
        const currentCount = f.alertCounts?.passThroughDashboardDiscr || 0;
        const newCount = Math.max(0, currentCount - count);
        return {
          ...f,
          activePassThroughExpenseIds: stripPlacedIds(f.activePassThroughExpenseIds),
          activeExpenseIds: stripPlacedIds(f.activeExpenseIds),
          flags: { ...f.flags, ...(newCount === 0 ? { passThroughDashboardDiscr: false } : {}) },
          alertCounts: { ...f.alertCounts, passThroughDashboardDiscr: newCount }
        };
      }
      const currentContractorCount = f.alertCounts?.contractorsDashboardDiscr || 0;
      const newContractorCount = Math.max(0, currentContractorCount - count);
      const currentLegacyCount = f.alertCounts?.expenseDashboardDiscr || 0;
      const newLegacyCount = Math.max(0, currentLegacyCount - count);
      return {
        ...f,
        activeContractorExpenseIds: stripPlacedIds(f.activeContractorExpenseIds),
        activeExpenseIds: stripPlacedIds(f.activeExpenseIds),
        flags: {
          ...f.flags,
          ...(newContractorCount === 0 ? { contractorsDashboardDiscr: false } : {}),
          ...(newLegacyCount === 0 ? { expenseDashboardDiscr: false } : {}),
        },
        alertCounts: {
          ...f.alertCounts,
          contractorsDashboardDiscr: newContractorCount,
          expenseDashboardDiscr: newLegacyCount,
        }
      };
    }));
  }, [setClientsWithFlags, isPassThroughScreen]);

  useEffect(() => {
    if (
      outgoingsClient &&
      !outgoingsLoading &&
      !outgoingsInboxLoading &&
      !directCostsSavingCell &&
      !savingContractorCellKey &&
      !replacingCellAction &&
      outgoingsData &&
      displayedInbox.length === 0
    ) {
      markClientCleared(outgoingsClient.clientName);
    }
  }, [
    displayedInbox.length,
    outgoingsClient,
    outgoingsLoading,
    outgoingsInboxLoading,
    directCostsSavingCell,
    savingContractorCellKey,
    replacingCellAction,
    outgoingsData,
    markClientCleared,
  ]);

  useEffect(() => {
    if (outgoingsClient?.clientId && !directCostsJobs && !directCostsLoading && (effectiveSubTab === "directCosts" || outgoingsData)) {
      loadDirectCostsJobs(outgoingsClient, directCostsShowAll);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveSubTab, outgoingsClient?.clientId, outgoingsData, directCostsJobs, directCostsLoading, directCostsShowAll, loadDirectCostsJobs]);

  const toggleInboxSelection = (exp) => {
    const next = new Set(selectedInboxAppIds);
    if (next.has(exp.appId)) next.delete(exp.appId);
    else next.add(exp.appId);
    setSelectedInboxAppIds(next);
    if (next.size === 0) {
      setOutgoingsPlacing(null);
    } else if (next.has(exp.appId)) {
      setOutgoingsPlacing(exp);
    } else {
      const firstRemaining = displayedInbox.find(e => next.has(e.appId)) || null;
      setOutgoingsPlacing(firstRemaining);
    }
  };

  const selectAllInbox = () => {
    const allIds = new Set(displayedInbox.map(e => e.appId));
    setSelectedInboxAppIds(allIds);
    if (displayedInbox.length > 0) setOutgoingsPlacing(displayedInbox[0]);
  };

  const clearInboxSelection = () => {
    setSelectedInboxAppIds(new Set());
    setOutgoingsPlacing(null);
  };

  const executeExpensePlacement = async (job, toPlace, rowNum, slotNum, createNewRow = false, cellSavingKey = null) => {
    if (!toPlace || toPlace.length === 0 || directCostsSavingCell) return;
    const savingKey = cellSavingKey || (createNewRow ? getNewRowSavingKey(job) : `${rowNum}-${slotNum}`);
    setDirectCostsSavingCell(savingKey);

    const placedIds = new Set(toPlace.map(e => e.appId));
    const prevInbox = outgoingsInbox;
    setOutgoingsInbox(prev => prev.filter(e => !placedIds.has(e.appId)));

    const jobLastRow = job.rows[job.rows.length - 1]?.rowNum;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 45000);

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          action: "assign_expense_to_job",
          sessionId,
          clientId: outgoingsClient?.clientId || "",
          clientName: outgoingsClient?.clientName || outgoingsClient?.name || "",
          createNewRow: !!createNewRow,
          rowNum: !createNewRow ? rowNum : undefined,
          slotNum: !createNewRow ? slotNum : undefined,
          ...(job?.jobUuid ? { jobUuid: job.jobUuid } : {}),
          jobLastRow: createNewRow ? jobLastRow : undefined,
          expenses: toPlace,
          jobClient: job.client,
          jobName: job.jobName,
          jobRows: job.rows,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Failed to place expense (HTTP ${res.status})`);
      }

      toPlace.forEach(exp => addAssignedAppId(exp.appId, outgoingsClient?.clientName));
      removeAssignedExpenseAlerts([...placedIds], outgoingsClient?.clientName);
      decrementClientExpenseCount(outgoingsClient?.clientName, toPlace.length, [...placedIds]);
      if (prevInbox.filter(e => !placedIds.has(e.appId)).length === 0 && outgoingsClient) {
        markClientCleared(outgoingsClient.clientName);
      }
      clearInboxSelection();
      setOutgoingsPlacing(null);
      outgoingsPlacingRef.current = null;

      if (outgoingsClient?.clientId) {
        outgoingsPullPendingRef.current = { clientId: outgoingsClient.clientId, clientName: outgoingsClient.clientName };
      }
      if (data.placed && Array.isArray(data.placed)) {
        const placeholderUpdates = Array.isArray(data.placeholderAdjustment?.slotUpdates)
          ? data.placeholderAdjustment.slotUpdates
          : [];
        setDirectCostsJobs(prev => prev && prev.map(j => {
          const sameJob = (job.jobUuid && j.jobUuid)
            ? j.jobUuid === job.jobUuid
            : (job.rows?.[0]?.rowNum && j.rows?.some((r) => Number(r.rowNum) === Number(job.rows[0].rowNum)))
              ? true
              : (!job.jobUuid && !job.rows?.[0]?.rowNum && j.client === job.client && j.jobName === job.jobName);
          if (!sameJob) return j;
          return {
            ...j,
            rows: applyExpenseUpdatesToJobRows(j.rows, data.placed, placeholderUpdates, j.client, j.jobName)
          };
        }));
        const targetDesc = `${job.client ? `${job.client} — ` : ""}${job.jobName}`;
        setDcPlacementToast({
          message: toPlace.length === 1
            ? `Placed direct cost "${toPlace[0]?.description || toPlace[0]?.appId || "expense"}" on ${targetDesc}`
            : `Placed ${toPlace.length} direct costs on ${targetDesc}`,
        });
        const clientToReload = effectiveClientObj || outgoingsClient;
        if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
          invalidateCachedClientData(clientToReload.clientId, "direct_costs_jobs_active");
          invalidateCachedClientData(clientToReload.clientId, "direct_costs_jobs_all");
        }
        if (clientToReload) {
          loadDirectCostsJobs(clientToReload, directCostsShowAll, true);
        }
      } else {
        const clientToReload = effectiveClientObj || outgoingsClient;
        if (clientToReload) {
          loadDirectCostsJobs(clientToReload, directCostsShowAll, true);
        }
      }
    } catch (e) {
      console.error("assign_expense_to_job error:", e);
      setOutgoingsInbox(prevInbox);
      const rawMsg =
        e?.name === "AbortError"
          ? "Saving timed out. Please refresh to check whether the expense was placed, then try again."
          : (e?.message || "Failed to place expense on job.");
      const safeMsg = isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
      alert(safeMsg);
    } finally {
      window.clearTimeout(timeoutId);
      setDirectCostsSavingCell(null);
    }
  };

  const proceedWithAutoExpensePlacement = (job, toPlace, targetRowNum = null) => {
    const targetRows = targetRowNum
      ? (job.rows || []).filter(r => r.rowNum === targetRowNum)
      : (job.rows || []);

    // 1. Look for auto-placeholder slot
    for (const r of targetRows) {
      for (const s of (r.expenseSlots || [])) {
        const hasDesc = !!(s.description && String(s.description).trim() !== "");
        const isPlhdr = isPlaceholderExpense(s) || String(s.description || "").toUpperCase().startsWith("PLACE");
        if (hasDesc && isPlhdr && isAutoPlaceholder(s.transactionId || s.description)) {
          executeExpensePlacement(job, toPlace, r.rowNum, s.slotNum, false, `${r.rowNum}-${s.slotNum}`);
          return;
        }
      }
    }

    // 2. Look for empty slot
    for (const r of targetRows) {
      for (const s of (r.expenseSlots || [])) {
        const hasDesc = !!(s.description && String(s.description).trim() !== "");
        const hasAmt = !!(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
        if (!hasDesc && !hasAmt) {
          executeExpensePlacement(job, toPlace, r.rowNum, s.slotNum, false, `${r.rowNum}-${s.slotNum}`);
          return;
        }
      }
    }

    // 3. If no auto-placeholders and no empty slots:
    const isFixedRetainer =
      String(job.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer") &&
      !job.rows?.[0]?.isVariableRetainer;
    if (!isFixedRetainer) {
      executeExpensePlacement(job, toPlace, null, null, true);
      return;
    } else {
      setOutgoingsNotice({
        title: "No available slots",
        message: "All direct cost slots for this retainer month are already occupied by actual expenses."
      });
    }
  };

  const handleInitiateExpensePlacement = (job, targetRowNum = null, explicitExpenses = null) => {
    const toPlace = explicitExpenses
      ? (Array.isArray(explicitExpenses) ? explicitExpenses : [explicitExpenses])
      : (selectedInboxAppIds.size > 0
        ? displayedInbox.filter(e => selectedInboxAppIds.has(e.appId))
        : (outgoingsPlacingRef.current ? [outgoingsPlacingRef.current] : []));

    if (toPlace.length === 0) return;

    const targetRows = targetRowNum
      ? (job.rows || []).filter(r => r.rowNum === targetRowNum)
      : (job.rows || []);

    // Check for manual placeholders
    const manualPlaceholders = [];
    for (const r of targetRows) {
      for (const s of (r.expenseSlots || [])) {
        const hasDesc = !!(s.description && String(s.description).trim() !== "");
        const hasAmt = !!(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
        const isPlhdr = isPlaceholderExpense(s) || String(s.description || "").toUpperCase().startsWith("MANUAL") || (!hasDesc && hasAmt);
        if ((hasDesc || hasAmt) && isPlhdr && !isAutoPlaceholder(s.transactionId || s.description)) {
          manualPlaceholders.push({ ...s, rowNum: r.rowNum, slotNum: s.slotNum });
        }
      }
    }

    if (manualPlaceholders.length > 0) {
      setPlaceholderChoicePrompt({
        job,
        itemToPlace: toPlace[0],
        allExpensesToPlace: toPlace,
        targetRowNum,
        manualPlaceholders,
      });
      return;
    }

    proceedWithAutoExpensePlacement(job, toPlace, targetRowNum);
  };

  const getContractorRowKey = (c) => (c?.outgoingItemUuid ? `uuid:${c.outgoingItemUuid}` : `row:${c?.sheetRow}`);

  const updateCell = async (contractor, colLetter, newBlocks, newTopNote) => {
    const existingTopNote = contractor.cells[colLetter]?.topNote || "";
    const topNoteToSave = newTopNote !== undefined ? newTopNote : existingTopNote;
    const contractorKey = getContractorRowKey(contractor);
    const monthObj = (outgoingsData?.months || []).find((m) => m.colLetter === colLetter) || null;
    const periodYm = String(monthObj?.isoMonth || "").trim();
    const prevContractors = outgoingsData?.contractors;
    setOutgoingsData(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        contractors: prev.contractors.map(c =>
          getContractorRowKey(c) === contractorKey
            ? {
                ...c,
                cells: {
                  ...c.cells,
                  [colLetter]: buildOptimisticContractorCellState(c.cells?.[colLetter], newBlocks, topNoteToSave),
                },
              }
            : c
        ),
      };
    });
    const cellKey = `${contractor.outgoingItemUuid || contractor.sheetRow}-${colLetter}`;
    setSavingContractorCellKey(cellKey);
    try {
      const reqPayload = {
        action: "update_outgoing_note",
        sessionId,
        clientId: outgoingsClient?.clientId || "",
        clientName: outgoingsClient?.clientName || outgoingsClient?.name || "",
        contractorName: contractor?.name || "",
        sheetRow: contractor.sheetRow,
        ...(contractor?.outgoingItemUuid ? { outgoingItemUuid: contractor.outgoingItemUuid } : {}),
        colLetter,
        ...(periodYm ? { periodYm } : {}),
        topNote: topNoteToSave,
      };
      if (newBlocks !== undefined) {
        reqPayload.blocks = newBlocks;
      }
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqPayload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || (isAdmin ? `Failed to update cell (HTTP ${res.status})` : `Failed to update amount (HTTP ${res.status})`));
      }
      invalidateCachedClientData(outgoingsClient?.clientId, "outgoings");
      if (data.updatedCosCell) {
        setOutgoingsData(prev => {
          if (!prev?.makingUpCos) return prev;
          return {
            ...prev,
            makingUpCos: {
              ...prev.makingUpCos,
              cells: {
                ...prev.makingUpCos.cells,
                [colLetter]: {
                  ...(prev.makingUpCos.cells?.[colLetter] || {}),
                  amount: data.updatedCosCell.amount,
                  formatted: data.updatedCosCell.formatted,
                },
              },
            },
          };
        });
      }
      if (outgoingsClient?.clientId) {
        outgoingsPullPendingRef.current = { clientId: outgoingsClient.clientId, clientName: outgoingsClient.clientName };
      }
      return true;
    } catch (e) {
      console.error("updateCell error:", e);
      if (prevContractors) {
        setOutgoingsData(prev => prev ? { ...prev, contractors: prevContractors } : prev);
      }
      alert(isAdmin ? (e.message || "Failed to update cell") : sanitizeSpreadsheetTerms(e.message || "Failed to update amount"));
      return false;
    } finally {
      setSavingContractorCellKey(prev => (prev === cellKey ? null : prev));
    }
  };

  const updateCellsBatch = async (contractor, cellUpdates = []) => {
    if (!contractor || !Array.isArray(cellUpdates) || cellUpdates.length === 0) return true;
    const targetClientId = outgoingsClient?.clientId;
    const contractorKey = getContractorRowKey(contractor);
    const prevContractors = outgoingsData?.contractors;
    const normalized = cellUpdates.map(u => {
      const existingTopNote = contractor.cells?.[u.colLetter]?.topNote || "";
      const mObj = (outgoingsData?.months || []).find((m) => m.colLetter === u.colLetter) || null;
      return {
        colLetter: u.colLetter,
        periodYm: String(u.periodYm || mObj?.isoMonth || "").trim(),
        blocks: u.blocks,
        topNote: u.topNote !== undefined ? u.topNote : existingTopNote,
      };
    });
    setOutgoingsData(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        contractors: prev.contractors.map(c => {
          if (getContractorRowKey(c) !== contractorKey) return c;
          const nextCells = { ...c.cells };
          normalized.forEach(u => {
            nextCells[u.colLetter] = buildOptimisticContractorCellState(nextCells[u.colLetter], u.blocks, u.topNote);
          });
          return { ...c, cells: nextCells };
        }),
      };
    });
    const firstKey = `${contractor.outgoingItemUuid || contractor.sheetRow}-${normalized[0].colLetter}`;
    setSavingContractorCellKey(firstKey);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_outgoing_notes_batch",
          sessionId,
          clientId: targetClientId || "",
          clientName: outgoingsClient?.clientName || outgoingsClient?.name || "",
          updates: normalized.map(u => ({
            sheetRow: contractor.sheetRow,
            ...(contractor?.outgoingItemUuid ? { outgoingItemUuid: contractor.outgoingItemUuid } : {}),
            colLetter: u.colLetter,
            ...(u.periodYm ? { periodYm: u.periodYm } : {}),
            contractorName: contractor?.name || "",
            blocks: u.blocks,
            topNote: u.topNote,
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || (isAdmin ? `Failed to update contractor cells (HTTP ${res.status})` : `Failed to update contractor amounts (HTTP ${res.status})`));
      }
      invalidateCachedClientData(targetClientId, "outgoings");
      if (data.updatedCosCells && Object.keys(data.updatedCosCells).length > 0 && outgoingsClientRef.current?.clientId === targetClientId) {
        setOutgoingsData(prev => {
          if (!prev?.makingUpCos) return prev;
          const nextCells = { ...prev.makingUpCos.cells };
          Object.entries(data.updatedCosCells).forEach(([col, cosInfo]) => {
            nextCells[col] = {
              ...(nextCells[col] || {}),
              amount: cosInfo.amount,
              formatted: cosInfo.formatted,
            };
          });
          return {
            ...prev,
            makingUpCos: {
              ...prev.makingUpCos,
              cells: nextCells,
            },
          };
        });
      }
      if (outgoingsClient?.clientId) {
        outgoingsPullPendingRef.current = { clientId: outgoingsClient.clientId, clientName: outgoingsClient.clientName };
      }
      return true;
    } catch (e) {
      console.error("updateCellsBatch error:", e);
      if (prevContractors) {
        setOutgoingsData(prev => prev ? { ...prev, contractors: prevContractors } : prev);
      }
      alert(isAdmin ? (e.message || "Failed to update contractor cells") : sanitizeSpreadsheetTerms(e.message || "Failed to update contractor amounts"));
      return false;
    } finally {
      setSavingContractorCellKey(prev => (prev === firstKey ? null : prev));
    }
  };

  const executeContractorCellPlacement = async (contractor, colLetter, toPlace, cell, realBlocks) => {
    const allBlocks = cell.blocks || [];
    const placeholderBlocks = allBlocks.filter(b => b.appId && isPlaceholderExpense(b.appId));
    if (placeholderBlocks.length > 0) {
      const totalManual = placeholderBlocks.reduce((s, b) => s + (parseFloat(b.amount) || 0), 0);
      setOutgoingsReplacePrompt({
        expenses: toPlace,
        contractor,
        colLetter,
        allBlocks,
        totalManual,
        blocksWithoutManual: allBlocks.filter(b => !b.appId || !isPlaceholderExpense(b.appId)),
        placeholderBlocks,
      });
      return;
    }
    if (allBlocks.length === 0 && realBlocks.length === 0) {
      const cellInfo = analyzeContractorCell(contractor, colLetter);
      if (cellInfo.hasCellValueOnly && cellInfo.cellValue > 0.001) {
        const monthObj = (outgoingsDataRef.current?.months || []).find(m => m.colLetter === colLetter);
        const syntheticPlaceholder = monthObj
          ? createContractorPlaceholderBlock(contractor, monthObj, cellInfo.cellValue)
          : null;
        const syntheticList = syntheticPlaceholder ? [syntheticPlaceholder] : [];
        setOutgoingsReplacePrompt({
          expenses: toPlace,
          contractor,
          colLetter,
          allBlocks: syntheticList,
          totalManual: cellInfo.cellValue,
          blocksWithoutManual: [],
          placeholderBlocks: syntheticList,
        });
        return;
      }
    }
    const newBlocks = toPlace.map(item => {
      const descToStore = formatContractorExpenseDescription(item);
      return {
        appId: item.appId,
        amount: item.amount,
        status: item.status || "",
        recDate: item.date ? toSheetDateFormat(item.date) : "",
        payDate: item.datePaid ? toSheetDateFormat(item.datePaid) : "",
        description: descToStore || item.description || item.contactName || item.accountName || ""
      };
    });
    const placedIds = new Set(toPlace.map(e => e.appId));
    const prevInbox = outgoingsInbox;
    setOutgoingsInbox(prev => prev.filter(e => !placedIds.has(e.appId)));
    const ok = await updateCell(contractor, colLetter, [...realBlocks, ...newBlocks]);
    if (ok === false) {
      setOutgoingsInbox(prevInbox);
      return;
    }
    toPlace.forEach(exp => {
      addAssignedAppId(exp.appId, outgoingsClient?.clientName);
    });
    removeAssignedExpenseAlerts([...placedIds], outgoingsClient?.clientName);
    decrementClientExpenseCount(outgoingsClient?.clientName, toPlace.length, [...placedIds]);
    if (prevInbox.filter(e => !placedIds.has(e.appId)).length === 0 && outgoingsClient) {
      markClientCleared(outgoingsClient.clientName);
    }
    clearInboxSelection();
    setOutgoingsPlacing(null);
    outgoingsPlacingRef.current = null;
  };

  const flushPendingMakingUpCosZero = async (clientSnapshot) => {
    const batchMap = pendingCosZeroMapRef.current;
    pendingCosZeroMapRef.current = {};
    const entries = Object.entries(batchMap);
    if (entries.length === 0 || !clientSnapshot) return;

    const updates = entries.map(([cl, z]) => ({ colLetter: cl, zero: Boolean(z) }));
    const lastEntry = updates[updates.length - 1];
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_making_up_cos_zero",
          clientId: clientSnapshot.clientId || "",
          clientName: clientSnapshot.clientName || clientSnapshot.name || "",
          colLetter: lastEntry.colLetter,
          zero: lastEntry.zero,
          updates,
        }),
      });
      const data = await res.json();
      if (data?.success) {
        const returnedCells =
          data.cells && typeof data.cells === "object" && Object.keys(data.cells).length > 0
            ? data.cells
            : {
                [data.colLetter || lastEntry.colLetter]: {
                  isZero: data.isZero,
                  amount: data.amount,
                  formatted: data.formatted,
                  overrideValue: data.overrideValue,
                },
              };
        setOutgoingsData(prev => {
          if (!prev?.makingUpCos) return prev;
          const nextCells = { ...prev.makingUpCos.cells };
          for (const [cl, info] of Object.entries(returnedCells)) {
            const curCell = nextCells[cl] || {};
            nextCells[cl] = {
              ...curCell,
              isZero: info.isZero,
              amount: info.amount,
              formatted: info.formatted,
              overrideValue: info.overrideValue,
              _prevAmount: !info.isZero ? info.amount : curCell._prevAmount,
              _prevFormatted: !info.isZero ? info.formatted : curCell._prevFormatted,
            };
          }
          return {
            ...prev,
            makingUpCos: {
              ...prev.makingUpCos,
              cells: nextCells,
            },
          };
        });
        if (typeof invalidateCachedClientData === "function" && clientSnapshot?.clientId) {
          invalidateCachedClientData(clientSnapshot.clientId, "outgoings");
        }
      } else {
        console.error("Failed to update Making up Cos:", data?.error);
        loadOutgoings(clientSnapshot, true);
      }
    } catch (err) {
      console.error("Error updating Making up Cos zero:", err);
      loadOutgoings(clientSnapshot, true);
    } finally {
      setSavingCosMonths(prev => {
        const next = { ...prev };
        for (const [cl] of entries) delete next[cl];
        return next;
      });
    }
  };

  const handleToggleMakingUpCosZero = (colLetter, newZeroState) => {
    setSavingCosMonths(prev => ({ ...prev, [colLetter]: true }));

    // Optimistic UI update
    setOutgoingsData(prev => {
      if (!prev?.makingUpCos) return prev;
      const curCell = prev.makingUpCos.cells?.[colLetter] || {};
      const previousAmount = curCell._prevAmount !== undefined ? curCell._prevAmount : curCell.amount;
      const previousFormatted = curCell._prevFormatted !== undefined ? curCell._prevFormatted : curCell.formatted;
      return {
        ...prev,
        makingUpCos: {
          ...prev.makingUpCos,
          cells: {
            ...prev.makingUpCos.cells,
            [colLetter]: {
              ...curCell,
              isZero: newZeroState,
              amount: newZeroState ? 0 : (previousAmount || 0),
              formatted: newZeroState ? "£0" : (previousFormatted || "£0"),
              _prevAmount: previousAmount,
              _prevFormatted: previousFormatted,
            }
          }
        }
      };
    });

    pendingCosZeroMapRef.current[colLetter] = Boolean(newZeroState);
    if (cosZeroDebounceTimerRef.current) {
      clearTimeout(cosZeroDebounceTimerRef.current);
    }
    const clientSnapshot = outgoingsClient;
    cosZeroDebounceTimerRef.current = setTimeout(() => {
      cosZeroDebounceTimerRef.current = null;
      flushPendingMakingUpCosZero(clientSnapshot);
    }, 300);
  };

  const handleSaveTarget = async (inputVal) => {
    setIsEditingTarget(false);
    const cleanNum = Math.min(100, Math.max(0, parseInt(String(inputVal).replace(/[^0-9]/g, ""), 10) || 0));
    const newTargetFormatted = `${cleanNum}%`;
    const curNumeric = parseFloat(String(outgoingsData?.makingUpCos?.pct ?? "").replace(/[^0-9.]/g, "")) || 0;
    const curTargetFormatted = `${curNumeric}%`;

    if (newTargetFormatted === curTargetFormatted && outgoingsData?.makingUpCos?.pct !== undefined) {
      return;
    }

    setIsSavingTarget(true);

    // Optimistic UI update
    setOutgoingsData(prev => {
      if (!prev?.makingUpCos) return prev;
      return {
        ...prev,
        makingUpCos: {
          ...prev.makingUpCos,
          pct: newTargetFormatted,
        }
      };
    });

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_making_up_cos_target",
          clientId: outgoingsClient?.clientId || "",
          clientName: outgoingsClient?.clientName || outgoingsClient?.name || "",
          targetPct: cleanNum,
        }),
      });
      const data = await res.json();
      if (data?.success && data.makingUpCos) {
        setOutgoingsData(prev => ({
          ...prev,
          makingUpCos: data.makingUpCos,
        }));
        if (typeof invalidateCachedClientData === "function" && outgoingsClient?.clientId) {
          invalidateCachedClientData(outgoingsClient.clientId, "outgoings");
        }
      } else {
        console.error("Failed to save Making up CoS target:", data?.error);
        loadOutgoings(outgoingsClient, true);
      }
    } catch (err) {
      console.error("Error saving Making up CoS target:", err);
      loadOutgoings(outgoingsClient, true);
    } finally {
      setIsSavingTarget(false);
    }
  };

  const STATUS_COLOURS = CONTRACTOR_STATUS_COLOURS;
  const getStatusColour = getContractorStatusColour;

  const OUTGOINGS_WINDOW = 7;
  const visibleMonths = useMemo(
    () => (outgoingsData ? outgoingsData.months.slice(outgoingsMonthOffset, outgoingsMonthOffset + OUTGOINGS_WINDOW) : []),
    [outgoingsData, outgoingsMonthOffset]
  );

  const windowFyInfo = useMemo(
    () => resolvePmaOutgoingsOverlappedFys(outgoingsData?.months || [], visibleMonths),
    [outgoingsData?.months, visibleMonths]
  );

  const activeInboxBillsForMatch = useMemo(() => {
    if (selectedInboxAppIds.size > 0) {
      return displayedInbox.filter((e) => selectedInboxAppIds.has(e.appId));
    }
    return outgoingsPlacing ? [outgoingsPlacing] : [];
  }, [selectedInboxAppIds, displayedInbox, outgoingsPlacing]);

  const contractorRelevanceInfo = useMemo(() => {
    const byKey = new Map();
    const unusedContractors = [];
    const list = (outgoingsData?.contractors || []).filter((c) => !isContractorCategoryHeader(c));
    const pendingCellKeys =
      pendingContractorUpdatesRef.current && pendingContractorUpdatesRef.current.size > 0
        ? new Set(pendingContractorUpdatesRef.current.keys())
        : null;

    for (const c of list) {
      const cKey = c?.outgoingItemUuid ? `uuid:${c.outgoingItemUuid}` : `row:${c?.sheetRow}`;
      const rel = evaluatePmaContractorWindowRelevance(c, windowFyInfo.overlappedBands, {
        optimisticVis: optimisticContractorFyVis[cKey] || null,
        pendingCellKeys,
      });
      const inboxMatched = !rel.isRelevant && doesContractorMatchInboxBills(c, activeInboxBillsForMatch);
      const entry = { ...rel, inboxMatched };
      byKey.set(cKey, entry);
      if (c?.name) byKey.set(`name:${normalizeOutgoingMatchName(c.name)}`, entry);
      if (!rel.isRelevant) {
        unusedContractors.push(c);
      }
    }
    return {
      byKey,
      unusedContractors,
      unusedCount: unusedContractors.length,
    };
  }, [outgoingsData?.contractors, windowFyInfo.overlappedBands, optimisticContractorFyVis, activeInboxBillsForMatch]);

  const categoryHeaderByName = useMemo(() => {
    const map = new Map();
    for (const cat of outgoingsData?.contractorCategories || []) {
      const nm = normalizeOutgoingMatchName(cat?.name);
      if (nm) map.set(nm, cat);
    }
    return map;
  }, [outgoingsData?.contractorCategories]);

  const displayContractorGroups = useMemo(() => {
    const groups = contractorGrouping?.groups || [];
    const q = contractorSearch.toLowerCase().trim();
    const isSearching = Boolean(q);
    const isDragging = Boolean(contractorRowDrag);

    const out = [];
    for (const grp of groups) {
      const catMatchesSearch = isSearching && (grp.name || "").toLowerCase().includes(q);
      const filteredItems = grp.items.filter((c) => {
        const cKey = c?.outgoingItemUuid ? `uuid:${c.outgoingItemUuid}` : `row:${c?.sheetRow}`;
        const rel = contractorRelevanceInfo.byKey.get(cKey) || contractorRelevanceInfo.byKey.get(`name:${normalizeOutgoingMatchName(c?.name)}`);
        const matchesSearch = !isSearching || catMatchesSearch || (c.name || "").toLowerCase().includes(q);
        if (!matchesSearch) return false;
        return Boolean(
          rel?.isRelevant ||
            rel?.inboxMatched ||
            showUnusedContractors ||
            isSearching
        );
      });

      const headerObj = !grp.isUncategorised ? categoryHeaderByName.get(normalizeOutgoingMatchName(grp.name)) : null;
      const isHeaderPinned = Boolean(
        headerObj &&
          windowFyInfo.overlappedFyStartYms.some((ym) => isOutgoingPinnedInFy(headerObj, ym))
      );

      if (
        filteredItems.length === 0 &&
        !showUnusedContractors &&
        !catMatchesSearch &&
        !isDragging &&
        !isHeaderPinned
      ) {
        continue;
      }
      out.push({ ...grp, items: filteredItems });
    }
    return out;
  }, [
    contractorGrouping,
    contractorSearch,
    contractorRowDrag,
    contractorRelevanceInfo,
    showUnusedContractors,
    categoryHeaderByName,
    windowFyInfo.overlappedFyStartYms,
  ]);

  const filteredContractors = useMemo(() => {
    const q = contractorSearch.toLowerCase().trim();
    const isSearching = Boolean(q);
    if (!contractorGrouping?.hasCategories) {
      const list = (outgoingsData?.contractors || []).filter((c) => !isContractorCategoryHeader(c));
      return list.filter((c) => {
        const cKey = c?.outgoingItemUuid ? `uuid:${c.outgoingItemUuid}` : `row:${c?.sheetRow}`;
        const rel = contractorRelevanceInfo.byKey.get(cKey) || contractorRelevanceInfo.byKey.get(`name:${normalizeOutgoingMatchName(c?.name)}`);
        const matchesSearch = !isSearching || (c.name || "").toLowerCase().includes(q);
        if (!matchesSearch) return false;
        return Boolean(rel?.isRelevant || rel?.inboxMatched || showUnusedContractors || isSearching);
      });
    }
    const out = [];
    for (const grp of displayContractorGroups) {
      if (isSearching || !collapsedCategories.has(grp.key)) {
        out.push(...grp.items);
      }
    }
    return out;
  }, [
    contractorGrouping,
    outgoingsData?.contractors,
    contractorSearch,
    contractorRelevanceInfo,
    showUnusedContractors,
    displayContractorGroups,
    collapsedCategories,
  ]);

  const handleSetContractorFyVisibility = useCallback(
    async (targetContractors = [], visibility = "pinned") => {
      const cId = resolvedClientForVendor?.clientId || effectiveClientId || "";
      const cName = resolvedClientForVendor?.clientName || effectiveClientName || "";
      const fyStartYms = windowFyInfo.overlappedFyStartYms || [];
      const fyStartYm = windowFyInfo.primaryFyStartYm || fyStartYms[0] || "";
      if (!cId || !canEditContractors || !fyStartYm || !Array.isArray(targetContractors) || targetContractors.length === 0) {
        return false;
      }

      const cleanVis = visibility === "hidden" ? "hidden" : "pinned";
      const targetFys = fyStartYms.length > 0 ? fyStartYms : [fyStartYm];
      const items = targetContractors.map((c) => ({
        ...(c.outgoingItemUuid ? { outgoingItemUuid: c.outgoingItemUuid } : {}),
        ...(c.sheetRow != null ? { sheetRow: c.sheetRow } : {}),
        section: "contractor",
        name: c.name || "",
      }));

      const prevSnapshot = {};
      const firstKey = targetContractors.length === 1
        ? (targetContractors[0]?.outgoingItemUuid ? `uuid:${targetContractors[0].outgoingItemUuid}` : `row:${targetContractors[0]?.sheetRow}`)
        : `batch:${targetContractors.length}`;
      setTogglingContractorVisKey(firstKey);

      setOptimisticContractorFyVis((prev) => {
        const next = { ...prev };
        for (const c of targetContractors) {
          const cKey = c?.outgoingItemUuid ? `uuid:${c.outgoingItemUuid}` : `row:${c?.sheetRow}`;
          prevSnapshot[cKey] = prev[cKey];
          const patch = { ...(prev[cKey] || {}) };
          for (const ym of targetFys) patch[ym] = cleanVis;
          next[cKey] = patch;
        }
        return next;
      });

      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_outgoing_fy_visibility",
            clientId: cId,
            clientName: cName,
            fyStartYm,
            fyStartYms: targetFys,
            visibility: cleanVis,
            items,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to update contractor visibility.");
        }
        const clientToReload = resolvedClientForVendor || effectiveClientObj || outgoingsClientRef.current;
        if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
          invalidateCachedClientData(clientToReload.clientId, "outgoings");
        }
        if (clientToReload) {
          await loadOutgoings(clientToReload, true, true);
        }
        setOptimisticContractorFyVis((prev) => {
          const next = { ...prev };
          for (const c of targetContractors) {
            const cKey = c?.outgoingItemUuid ? `uuid:${c.outgoingItemUuid}` : `row:${c?.sheetRow}`;
            delete next[cKey];
          }
          return next;
        });
        return true;
      } catch (err) {
        console.error("Set contractor FY visibility error:", err);
        setOptimisticContractorFyVis((prev) => {
          const next = { ...prev };
          for (const [k, oldVal] of Object.entries(prevSnapshot)) {
            if (oldVal === undefined) delete next[k];
            else next[k] = oldVal;
          }
          return next;
        });
        const msg = err?.message || "Failed to update contractor visibility.";
        setOutgoingsNotice(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        return false;
      } finally {
        setTogglingContractorVisKey(null);
      }
    },
    [
      resolvedClientForVendor,
      effectiveClientId,
      effectiveClientName,
      effectiveClientObj,
      windowFyInfo.overlappedFyStartYms,
      windowFyInfo.primaryFyStartYm,
      canEditContractors,
      invalidateCachedClientData,
      loadOutgoings,
      isAdmin,
    ]
  );

  const totalMonthsCount = outgoingsData?.months?.length || 0;
  const maxOutgoingsMonthOffset = Math.max(0, totalMonthsCount - OUTGOINGS_WINDOW);
  const canScrollMonthsBack = outgoingsMonthOffset > 0;
  const canScrollMonthsForward = outgoingsMonthOffset < maxOutgoingsMonthOffset;

  const shiftOutgoingsMonths = useCallback((delta) => {
    setContractorDragRange(null);
    setContractorContextMenu(null);
    setCellOverflowPopover(null);
    inlineEditCellRef.current = null;
    setInlineEditCell(null);
    setOutgoingsMonthOffset(prev => Math.max(0, Math.min(maxOutgoingsMonthOffset, prev + delta)));
  }, [maxOutgoingsMonthOffset, setOutgoingsMonthOffset]);

  useEffect(() => {
    if (outgoingsMonthOffset > maxOutgoingsMonthOffset) {
      setOutgoingsMonthOffset(maxOutgoingsMonthOffset);
    }
  }, [outgoingsMonthOffset, maxOutgoingsMonthOffset, setOutgoingsMonthOffset]);

  const fmtMonthLabel = (labelOrIso) => {
    if (!labelOrIso) return "";
    const isoMatch = String(labelOrIso).match(/^(\d{4})-(\d{2})/);
    if (isoMatch) {
      const d = new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, 1);
      return d.toLocaleString("en-GB", { month: "short", year: "2-digit" });
    }
    return String(labelOrIso).slice(0, 7);
  };

  const visibleMonthRangeLabel = visibleMonths.length > 0
    ? `${fmtMonthLabel(visibleMonths[0]?.isoMonth || visibleMonths[0]?.label)} – ${fmtMonthLabel(visibleMonths[visibleMonths.length - 1]?.isoMonth || visibleMonths[visibleMonths.length - 1]?.label)}`
    : "";

  const isCurrentMonth = (labelOrIso) => {
    const now = new Date();
    const cur = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const isoMatch = String(labelOrIso).match(/^(\d{4})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}` === cur;
    return false;
  };

  const allClients = allOutgoingsClients.length > 0
    ? allOutgoingsClients
    : [...(clientsWithFlags || [])].sort((a, b) => a.clientName.localeCompare(b.clientName));
  const noClient = !outgoingsClient && !managedClient && !initialClient;
  const hasActiveSelection = selectedInboxAppIds.size > 0 || !!outgoingsPlacing;
  const stickyHeaderTop = hasActiveSelection ? Math.ceil(selectionBarHeight) + 12 : 0;

  // Measure sticky selection banner height so the sticky table header sits cleanly underneath it
  useEffect(() => {
    if (!hasActiveSelection) {
      setSelectionBarHeight(0);
      return;
    }
    const el = selectionBarRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.getBoundingClientRect().height;
      setSelectionBarHeight(h || 0);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasActiveSelection, selectedInboxAppIds.size, outgoingsPlacing, isInboxOutOfView]);

  // Observe whether the unmatched expenses inbox has scrolled out of view
  useEffect(() => {
    if (noClient || displayedInbox.length === 0 || effectiveSubTab !== "contractors") {
      setIsInboxOutOfView(false);
      return;
    }
    const el = inboxSectionRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setIsInboxOutOfView(false);
      return;
    }
    const scrollRoot = el.closest(".pma-assign-overlay-body") || null;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        const rootTop = entry.rootBounds ? entry.rootBounds.top : 0;
        setIsInboxOutOfView(!entry.isIntersecting && entry.boundingClientRect.bottom < rootTop + 8);
      },
      { root: scrollRoot, threshold: 0 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [noClient, displayedInbox.length, effectiveSubTab, outgoingsClient?.clientId]);

  useModalEscape(Boolean(vendorMismatchPrompt), () => setVendorMismatchPrompt(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  useModalEscape(Boolean(outgoingsNotice), () => setOutgoingsNotice(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  useModalEscape(Boolean(outgoingsReplacePrompt), () => setOutgoingsReplacePrompt(null), {
    isSaving: Boolean(replacingCellAction),
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  useModalEscape(Boolean(gridHelpPopover), () => setGridHelpPopover(null), {
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });
  useModalEscape(Boolean(cellOverflowPopover), () => setCellOverflowPopover(null), {
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });
  useModalEscape(Boolean(contractorContextMenu), () => setContractorContextMenu(null), {
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });

  // Close grid shortcuts popover on outside click, scroll, or resize
  useEffect(() => {
    if (!gridHelpPopover) return;
    const handleMouseDown = (e) => {
      if (gridHelpRef.current && !gridHelpRef.current.contains(e.target)) {
        setGridHelpPopover(null);
      }
    };
    const handleDismiss = () => setGridHelpPopover(null);
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("resize", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [gridHelpPopover]);

  // Close cell overflow popover on outside click or outer scroll
  useEffect(() => {
    if (!cellOverflowPopover) return;
    const handleMouseDown = (e) => {
      if (cellOverflowPopoverRef.current && cellOverflowPopoverRef.current.contains(e.target)) return;
      setCellOverflowPopover(null);
    };
    const handleScroll = (e) => {
      if (cellOverflowPopoverRef.current && cellOverflowPopoverRef.current.contains(e.target)) return;
      setCellOverflowPopover(null);
    };
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [cellOverflowPopover]);

  useEffect(() => {
    if (hasActiveSelection) {
      setCellOverflowPopover(null);
    }
  }, [hasActiveSelection]);

  // Reset contractor grid interaction and search/filter state on client switch
  const prevResetClientKeyRef = useRef(`${outgoingsClient?.clientId || ""}::${outgoingsClient?.clientName || ""}`);
  useEffect(() => {
    const nextClientKey = `${outgoingsClient?.clientId || ""}::${outgoingsClient?.clientName || ""}`;
    if (prevResetClientKeyRef.current === nextClientKey) return;
    prevResetClientKeyRef.current = nextClientKey;
    setActiveContractorCell(null);
    setCopiedContractorCell(null);
    setContractorDragRange(null);
    setContractorContextMenu(null);
    setCellOverflowPopover(null);
    setGridHelpPopover(null);
    setViewingExpenseDetails(null);
    inlineEditCellRef.current = null;
    inlineEditValueRef.current = "";
    inlineEditCancelledRef.current = false;
    setInlineEditCell(null);
    setInlineEditValue("");
    setContractorUndoStack([]);
    setContractorRedoStack([]);
    setContractorSaveStatus("idle");
    setCollapsedCategories(new Set());
    setContractorSearch("");
    setShowUnusedContractors(false);
    setOptimisticContractorFyVis({});
    setTogglingContractorVisKey(null);
    setDirectCostsJobSearch("");
    setDirectCostsShowAll(false);
    setExpandedRetainerKeys(new Set());
    setExpandedAllFutureSeriesKeys(new Set());
    setSelectedInboxAppIds(new Set());
    setOutgoingsPlacing(null);
    contractorDragArmedKeyRef.current = null;
    contractorRowDragRef.current = null;
    setContractorRowDrag(null);
    preReorderSnapshotRef.current = null;
    pendingReorderCountRef.current = 0;
    setPendingReorderCount(0);
    setReorderSavedToast(false);
    setRecentlyMovedId(null);
    setContractorReorderError("");
    pendingContractorUpdatesRef.current.clear();
    if (contractorSaveTimeoutRef.current) {
      clearTimeout(contractorSaveTimeoutRef.current);
      contractorSaveTimeoutRef.current = null;
    }
  }, [outgoingsClient?.clientId, outgoingsClient?.clientName, setDirectCostsShowAll, setOutgoingsPlacing]);

  useEffect(() => {
    return () => {
      if (contractorSaveTimeoutRef.current) clearTimeout(contractorSaveTimeoutRef.current);
    };
  }, []);

  const contractorRowIndexMap = useMemo(() => {
    const map = new Map();
    filteredContractors.forEach((c, idx) => {
      map.set(getContractorRowKey(c), idx);
      if (c.sheetRow != null) map.set(c.sheetRow, idx);
    });
    return map;
  }, [filteredContractors]);

  const contractorMonthIndexMap = useMemo(() => {
    const map = new Map();
    visibleMonths.forEach((m, idx) => map.set(m.colLetter, idx));
    return map;
  }, [visibleMonths]);

  const hasAnyCellValueOnly = useMemo(() => {
    return (outgoingsData?.contractors || []).some(c =>
      !isContractorCategoryHeader(c) &&
      Object.keys(c.cells || {}).some(col => analyzeContractorCell(c, col).hasCellValueOnly)
    );
  }, [outgoingsData?.contractors]);

  const triggerContractorBatchSave = useCallback(async () => {
    const client = outgoingsClientRef.current;
    if (!client?.clientId) return;

    const entries = Array.from(pendingContractorUpdatesRef.current.entries());
    if (entries.length === 0) return;

    setContractorSaveStatus("saving");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_outgoing_notes_batch",
          sessionId,
          clientId: client.clientId,
          clientName: client.clientName || client.name || "",
          updates: entries.map(([, v]) => v),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || (isAdmin ? `Failed to update contractor cells (HTTP ${res.status})` : `Failed to update contractor amounts (HTTP ${res.status})`));
      }
      invalidateCachedClientData(client.clientId, "outgoings");

      entries.forEach(([k, sentItem]) => {
        if (pendingContractorUpdatesRef.current.get(k) === sentItem) {
          pendingContractorUpdatesRef.current.delete(k);
        }
      });

      if (data.updatedCosCells && Object.keys(data.updatedCosCells).length > 0 && outgoingsClientRef.current?.clientId === client.clientId) {
        setOutgoingsData(prev => {
          if (!prev?.makingUpCos) return prev;
          const nextCells = { ...prev.makingUpCos.cells };
          Object.entries(data.updatedCosCells).forEach(([col, cosInfo]) => {
            nextCells[col] = {
              ...(nextCells[col] || {}),
              amount: cosInfo.amount,
              formatted: cosInfo.formatted,
            };
          });
          return {
            ...prev,
            makingUpCos: {
              ...prev.makingUpCos,
              cells: nextCells,
            },
          };
        });
      }

      if (client.clientId) {
        outgoingsPullPendingRef.current = { clientId: client.clientId, clientName: client.clientName };
      }
      if (typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(client.clientId, "outgoings");
      }

      if (pendingContractorUpdatesRef.current.size > 0) {
        triggerContractorBatchSave();
      } else {
        setContractorSaveStatus("saved");
        setTimeout(() => {
          setContractorSaveStatus(prev => (prev === "saved" ? "idle" : prev));
        }, 2500);
      }
    } catch (err) {
      console.error("triggerContractorBatchSave error:", err);
      setContractorSaveStatus("error");
      setOutgoingsNotice({
        title: "Save failed",
        message: err?.message || "Failed to save contractor changes. Click Retry save to try again.",
      });
    }
  }, [sessionId, outgoingsPullPendingRef, invalidateCachedClientData, setOutgoingsData, isAdmin]);

  const queueContractorBatchSave = useCallback((updates = [], immediate = false) => {
    if (!updates.length) return;
    updates.forEach(up => {
      pendingContractorUpdatesRef.current.set(`${up.outgoingItemUuid || up.sheetRow}_${up.colLetter}`, up);
    });

    setContractorSaveStatus("saving");
    if (contractorSaveTimeoutRef.current) {
      clearTimeout(contractorSaveTimeoutRef.current);
      contractorSaveTimeoutRef.current = null;
    }

    if (immediate) {
      triggerContractorBatchSave();
    } else {
      contractorSaveTimeoutRef.current = setTimeout(() => {
        contractorSaveTimeoutRef.current = null;
        triggerContractorBatchSave();
      }, 450);
    }
  }, [triggerContractorBatchSave]);

  const applyContractorCellChanges = useCallback((changes = [], { isUndoRedo = false, immediate = false } = {}) => {
    const prevData = outgoingsDataRef.current;
    if (!changes.length || !prevData?.contractors) return false;

    const undoRecord = [];
    const queuedUpdates = [];
    const nextContractors = prevData.contractors.map(c => ({ ...c }));
    const contractorIdxByRow = new Map();
    nextContractors.forEach((c, idx) => {
      contractorIdxByRow.set(getContractorRowKey(c), idx);
      if (c.sheetRow != null) contractorIdxByRow.set(c.sheetRow, idx);
    });

    changes.forEach(({ sheetRow, outgoingItemUuid, colLetter, targetBlocks, targetTopNote }) => {
      const targetKey = outgoingItemUuid ? `uuid:${outgoingItemUuid}` : `row:${sheetRow}`;
      const idx = contractorIdxByRow.get(targetKey) ?? contractorIdxByRow.get(sheetRow);
      if (idx === undefined) return;
      const contractor = nextContractors[idx];
      const monthObj = (prevData.months || []).find(m => m.colLetter === colLetter);
      const periodYm = String(monthObj?.isoMonth || "").trim();
      const existingCell = contractor.cells?.[colLetter] || { blocks: [], topNote: "" };
      const oldBlocksRaw = (existingCell.blocks || []).filter(b => !String(b.appId || "").startsWith("UNRECON-GAP"));
      const oldNumericVal = getContractorCellNumericValue(existingCell);
      let oldBlocks = oldBlocksRaw;
      if (oldBlocksRaw.length === 0 && oldNumericVal > 0.001) {
        const undoPlaceholder = monthObj ? createContractorPlaceholderBlock(contractor, monthObj, oldNumericVal) : null;
        if (undoPlaceholder) oldBlocks = [undoPlaceholder];
      }
      const oldTopNote = existingCell.topNote || "";

      const finalBlocks = Array.isArray(targetBlocks) ? targetBlocks : oldBlocksRaw;
      const finalTopNote = targetTopNote !== undefined ? String(targetTopNote).trim() : oldTopNote;

      nextContractors[idx] = {
        ...contractor,
        cells: {
          ...contractor.cells,
          [colLetter]: buildOptimisticContractorCellState(existingCell, finalBlocks, finalTopNote),
        },
      };

      undoRecord.push({
        sheetRow: contractor.sheetRow,
        outgoingItemUuid: contractor.outgoingItemUuid || null,
        colLetter,
        oldBlocks,
        newBlocks: finalBlocks,
        oldTopNote,
        newTopNote: finalTopNote,
      });

      queuedUpdates.push({
        sheetRow: contractor.sheetRow,
        ...(contractor.outgoingItemUuid ? { outgoingItemUuid: contractor.outgoingItemUuid } : {}),
        colLetter,
        ...(periodYm ? { periodYm } : {}),
        contractorName: contractor.name || "",
        blocks: finalBlocks,
        topNote: finalTopNote,
      });
    });

    if (undoRecord.length === 0) return false;

    const nextData = {
      ...prevData,
      contractors: nextContractors,
    };
    outgoingsDataRef.current = nextData;
    setOutgoingsData(nextData);

    if (!isUndoRedo) {
      setContractorUndoStack(prev => [...prev, undoRecord]);
      setContractorRedoStack([]);
    }

    queueContractorBatchSave(queuedUpdates, immediate);
    return true;
  }, [setOutgoingsData, queueContractorBatchSave]);

  const handleContractorUndo = useCallback(() => {
    if (!canEditContractors || contractorUndoStack.length === 0) return;
    const lastAction = contractorUndoStack[contractorUndoStack.length - 1];
    setContractorUndoStack(prev => prev.slice(0, -1));

    const reverseChanges = lastAction.map(item => ({
      sheetRow: item.sheetRow,
      colLetter: item.colLetter,
      targetBlocks: item.oldBlocks,
      targetTopNote: item.oldTopNote,
    }));

    applyContractorCellChanges(reverseChanges, { isUndoRedo: true });
    setContractorRedoStack(prev => [...prev, lastAction]);
  }, [canEditContractors, contractorUndoStack, applyContractorCellChanges]);

  const handleContractorRedo = useCallback(() => {
    if (!canEditContractors || contractorRedoStack.length === 0) return;
    const actionToRedo = contractorRedoStack[contractorRedoStack.length - 1];
    setContractorRedoStack(prev => prev.slice(0, -1));

    const redoChanges = actionToRedo.map(item => ({
      sheetRow: item.sheetRow,
      colLetter: item.colLetter,
      targetBlocks: item.newBlocks,
      targetTopNote: item.newTopNote,
    }));

    applyContractorCellChanges(redoChanges, { isUndoRedo: true });
    setContractorUndoStack(prev => [...prev, actionToRedo]);
  }, [canEditContractors, contractorRedoStack, applyContractorCellChanges]);

  const handleCopyContractorCell = useCallback((target = activeContractorCell, writeSystemClipboard = true) => {
    if (!target) return false;
    const contractor = (outgoingsDataRef.current?.contractors || []).find(c => c.sheetRow === target.sheetRow);
    if (!contractor) return false;
    const { cell, total } = analyzeContractorCell(contractor, target.colLetter);
    const roundedAmount = Math.round((parseFloat(total) || 0) * 100) / 100;
    const formattedAmount = `£${roundedAmount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    const clipEntry = {
      amount: roundedAmount,
      formattedAmount,
      topNote: cell.topNote || "",
      syncedToSystem: false,
    };
    internalContractorClipboardRef.current = clipEntry;
    setCopiedContractorCell({
      sheetRow: target.sheetRow,
      colLetter: target.colLetter,
      amount: roundedAmount,
      formattedAmount,
      topNote: cell.topNote || "",
    });

    if (writeSystemClipboard && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(formattedAmount).then(() => {
        if (internalContractorClipboardRef.current === clipEntry) {
          clipEntry.syncedToSystem = true;
        }
      }).catch(() => { });
    }
    return true;
  }, [activeContractorCell]);

  const applyPasteToActiveContractorCell = useCallback((clipText = "", fromButton = false) => {
    if (!canEditContractors || !activeContractorCell) return;
    const data = outgoingsDataRef.current;
    if (!data?.contractors || !data?.months) return;

    const targetContractor = data.contractors.find(c => c.sheetRow === activeContractorCell.sheetRow);
    const targetMonth = data.months.find(m => m.colLetter === activeContractorCell.colLetter);
    if (!targetContractor || !targetMonth) return;

    const internal = internalContractorClipboardRef.current;
    const trimmedClip = String(clipText ?? "").trim();
    const useInternal = Boolean(
      internal &&
      (
        (fromButton && (!trimmedClip || !internal.syncedToSystem || trimmedClip === internal.formattedAmount || parseContractorAmount(trimmedClip) === internal.amount)) ||
        (!fromButton && (trimmedClip === "" || !internal.syncedToSystem || trimmedClip === internal.formattedAmount))
      )
    );

    if (useInternal) {
      const info = analyzeContractorCell(targetContractor, targetMonth.colLetter);
      if (info.hasSyncedBills || info.hasPaidBlocks || info.hasCommissionBlocks) {
        setOutgoingsNotice({
          title: "Cannot overwrite protected expenses",
          message: `${targetContractor.name} (${fmtMonthLabel(targetMonth.isoMonth || targetMonth.label)}) contains ${info.hasSyncedBills ? "synced accounting bills" : info.hasCommissionBlocks ? "managed commission entries" : "paid entries"} and cannot be overwritten by pasting.`,
        });
        return;
      }
      const newBlock = createContractorPlaceholderBlock(targetContractor, targetMonth, internal.amount);
      applyContractorCellChanges([{
        sheetRow: targetContractor.sheetRow,
        colLetter: targetMonth.colLetter,
        targetBlocks: newBlock ? [newBlock] : [],
        targetTopNote: internal.topNote || "",
      }]);
      return;
    }

    if (!trimmedClip) return;

    // Parse 1x1 or multi-cell TSV text from external spreadsheets
    const startRowIdx = contractorRowIndexMap.get(activeContractorCell.sheetRow);
    const startMonthIdx = contractorMonthIndexMap.get(activeContractorCell.colLetter);
    if (startRowIdx === undefined || startMonthIdx === undefined) return;

    const normalized = String(clipText).replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
    const grid = normalized.split("\n").map(line => line.split("\t"));

    const changes = [];
    let skippedProtected = 0;

    for (let rOff = 0; rOff < grid.length; rOff++) {
      const rowContractor = filteredContractors[startRowIdx + rOff];
      if (!rowContractor) continue;
      for (let cOff = 0; cOff < grid[rOff].length; cOff++) {
        const colMonth = visibleMonths[startMonthIdx + cOff];
        if (!colMonth) continue;
        const parsedAmt = parseContractorAmount(grid[rOff][cOff]);
        if (isNaN(parsedAmt)) continue;
        const info = analyzeContractorCell(rowContractor, colMonth.colLetter);
        if (info.hasSyncedBills || info.hasPaidBlocks || info.hasCommissionBlocks) {
          skippedProtected++;
          continue;
        }
        const newBlock = createContractorPlaceholderBlock(rowContractor, colMonth, parsedAmt);
        changes.push({
          sheetRow: rowContractor.sheetRow,
          colLetter: colMonth.colLetter,
          targetBlocks: newBlock ? [newBlock] : [],
        });
      }
    }

    if (changes.length > 0) {
      applyContractorCellChanges(changes);
    } else if (skippedProtected > 0) {
      setOutgoingsNotice({
        title: "Cannot overwrite synced expenses",
        message: "This entry contains synced accounting bills and cannot be overwritten.",
      });
    }
  }, [
    canEditContractors,
    activeContractorCell,
    contractorRowIndexMap,
    contractorMonthIndexMap,
    filteredContractors,
    visibleMonths,
    applyContractorCellChanges,
  ]);

  const handlePasteContractorFromMenu = useCallback(async () => {
    if (!canEditContractors || !activeContractorCell) return;
    let clipText = "";
    if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
      try {
        clipText = await navigator.clipboard.readText();
      } catch {
        clipText = "";
      }
    }
    applyPasteToActiveContractorCell(clipText, true);
  }, [canEditContractors, activeContractorCell, applyPasteToActiveContractorCell]);

  const startInlineContractorEdit = useCallback((contractor, colLetter, rowIdx, monthIdx, initialText = null, options = {}) => {
    if (!canEditContractors || !contractor || !colLetter) return;
    const info = analyzeContractorCell(contractor, colLetter);
    const monthObj = (outgoingsDataRef.current?.months || []).find(m => m.colLetter === colLetter);
    const monthDisplay = monthObj ? fmtMonthLabel(monthObj.isoMonth || monthObj.label) : colLetter;
    if (info.hasSyncedBills || info.hasPaidBlocks || info.hasCommissionBlocks) {
      setOutgoingsNotice({
        title: "Cannot edit inline",
        message: `${contractor.name} (${monthDisplay}) contains ${info.hasSyncedBills ? "synced accounting bills" : info.hasCommissionBlocks ? "managed commission entries" : "paid entries"} and cannot be edited inline. Double-click to view details or add another expense.`,
      });
      return;
    }
    const seedVal = initialText !== null
      ? String(initialText)
      : (info.total > 0 ? String(Math.round(info.total * 100) / 100) : "");
    const nextCell = {
      sheetRow: contractor.sheetRow,
      colLetter,
      rowIdx,
      monthIdx,
      quickEntry: options.quickEntry !== undefined ? Boolean(options.quickEntry) : initialText !== null,
      selectAllOnOpen: options.selectAllOnOpen !== undefined ? Boolean(options.selectAllOnOpen) : initialText === null,
      caretAtEnd: options.caretAtEnd !== undefined ? Boolean(options.caretAtEnd) : initialText !== null,
    };
    inlineEditCancelledRef.current = false;
    inlineEditCellRef.current = nextCell;
    inlineEditValueRef.current = seedVal;
    setContractorContextMenu(null);
    setInlineEditCell(nextCell);
    setInlineEditValue(seedVal);
  }, [canEditContractors]);

  const commitInlineContractorEdit = useCallback((navDir = null) => {
    const activeInline = inlineEditCellRef.current;
    if (!activeInline) return;
    inlineEditCellRef.current = null;
    setInlineEditCell(null);

    if (inlineEditCancelledRef.current) {
      inlineEditCancelledRef.current = false;
      return;
    }

    const rawVal = inlineEditValueRef.current;
    const trimmed = String(rawVal ?? "").trim();
    const data = outgoingsDataRef.current;
    const contractor = (data?.contractors || []).find(c => c.sheetRow === activeInline.sheetRow);
    const monthObj = (data?.months || []).find(m => m.colLetter === activeInline.colLetter);

    if (contractor && monthObj) {
      const info = analyzeContractorCell(contractor, monthObj.colLetter);
      if (!info.hasSyncedBills && !info.hasPaidBlocks && !info.hasCommissionBlocks) {
        if (trimmed === "") {
          if (info.realBlocks.length > 0 || info.hasCellValueOnly) {
            applyContractorCellChanges([{
              sheetRow: contractor.sheetRow,
              colLetter: monthObj.colLetter,
              targetBlocks: [],
            }]);
          }
        } else {
          const parsedAmt = parseContractorAmount(trimmed);
          if (!isNaN(parsedAmt)) {
            if (parsedAmt <= 0) {
              if (info.realBlocks.length > 0 || info.hasCellValueOnly) {
                applyContractorCellChanges([{
                  sheetRow: contractor.sheetRow,
                  colLetter: monthObj.colLetter,
                  targetBlocks: [],
                }]);
              }
            } else {
              const roundedAmt = Math.round(parsedAmt * 100) / 100;
              const prevRounded = Math.round((parseFloat(info.total) || 0) * 100) / 100;
              const isUnchangedSingleBlock =
                info.realBlocks.length === 1 && !info.hasValueNoteMismatch && Math.abs(prevRounded - roundedAmt) < 0.005;
              const isUnchangedValueOnly = info.hasCellValueOnly && Math.abs(prevRounded - roundedAmt) < 0.005;
              if (!isUnchangedSingleBlock && !isUnchangedValueOnly) {
                let targetBlocks = [];
                if (info.realBlocks.length === 1) {
                  targetBlocks = [{ ...info.realBlocks[0], amount: roundedAmt }];
                } else {
                  const firstPlaceholder = info.placeholderBlocks[0];
                  const newBlock = createContractorPlaceholderBlock(contractor, monthObj, roundedAmt);
                  if (newBlock && firstPlaceholder) {
                    if (firstPlaceholder.recDate) newBlock.recDate = firstPlaceholder.recDate;
                    if (firstPlaceholder.payDate) newBlock.payDate = firstPlaceholder.payDate;
                  }
                  targetBlocks = newBlock ? [newBlock] : [];
                }
                applyContractorCellChanges([{
                  sheetRow: contractor.sheetRow,
                  colLetter: monthObj.colLetter,
                  targetBlocks,
                }]);
              }
            }
          }
        }
      }
    }

    if (navDir && activeInline.rowIdx !== undefined && activeInline.monthIdx !== undefined && filteredContractors.length > 0 && visibleMonths.length > 0) {
      const nextCoord = findNextGridCoordinate({
        row: activeInline.rowIdx,
        col: activeInline.monthIdx,
        rowCount: filteredContractors.length,
        colCount: visibleMonths.length,
        dir: navDir,
        wrapHorizontal: true,
        isEditable: (r, c) => {
          const candContractor = filteredContractors[r];
          const candMonth = visibleMonths[c];
          if (!candContractor || !candMonth) return false;
          const candInfo = analyzeContractorCell(candContractor, candMonth.colLetter);
          return !candInfo.hasSyncedBills && !candInfo.hasPaidBlocks && !candInfo.hasCommissionBlocks;
        },
      });
      if (nextCoord) {
        const nextContractor = filteredContractors[nextCoord.row];
        const nextMonth = visibleMonths[nextCoord.col];
        setActiveContractorCell({ sheetRow: nextContractor.sheetRow, colLetter: nextMonth.colLetter });
        scrollGridCellIntoView('[data-outgoings-active="true"]');
      }
    }
  }, [applyContractorCellChanges, filteredContractors, visibleMonths]);

  // Keyboard shortcuts, clipboard events & arrow navigation for Contractors grid
  useEffect(() => {
    if (effectiveSubTab !== "contractors" || noClient) return;

    const anyModalOpen = Boolean(
      inlineEditCell ||
      outgoingsEditCell ||
      outgoingsEstimate ||
      outgoingsNewVendor ||
      editingContractor ||
      outgoingsReplacePrompt ||
      vendorMismatchPrompt ||
      outgoingsNotice ||
      selectedJobForDetail ||
      directCostsEditSlot ||
      placeholderChoicePrompt ||
      viewingExpenseDetails ||
      showCategoriesModal
    );

    const isTypingInFormControl = () => {
      const el = document.activeElement;
      if (!el) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
    };

    const handleKeyDown = (e) => {
      if (anyModalOpen || isTypingInFormControl()) return;

      if (e.key === "Escape") {
        if (contractorContextMenu) {
          setContractorContextMenu(null);
          return;
        }
        if (copiedContractorCell) {
          setCopiedContractorCell(null);
          return;
        }
        if (activeContractorCell) {
          setActiveContractorCell(null);
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (!canEditContractors) return;
        e.preventDefault();
        handleContractorUndo();
        return;
      }

      if (
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z")
      ) {
        if (!canEditContractors) return;
        e.preventDefault();
        handleContractorRedo();
        return;
      }

      if (!activeContractorCell) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
        if (!selection) {
          handleCopyContractorCell(activeContractorCell, true);
        }
        return;
      }

      const curRowIdx = contractorRowIndexMap.get(activeContractorCell.sheetRow);
      const curMonthIdx = contractorMonthIndexMap.get(activeContractorCell.colLetter);

      if (curRowIdx !== undefined && curMonthIdx !== undefined) {
        if (e.key === "ArrowRight" || (e.key === "Tab" && !e.shiftKey)) {
          if (curMonthIdx < visibleMonths.length - 1) {
            e.preventDefault();
            setContractorContextMenu(null);
            setActiveContractorCell({
              sheetRow: activeContractorCell.sheetRow,
              colLetter: visibleMonths[curMonthIdx + 1].colLetter,
            });
            scrollGridCellIntoView('[data-outgoings-active="true"]');
            return;
          }
          if (e.key === "Tab" && curRowIdx < filteredContractors.length - 1 && visibleMonths[0]) {
            e.preventDefault();
            setContractorContextMenu(null);
            setActiveContractorCell({
              sheetRow: filteredContractors[curRowIdx + 1].sheetRow,
              colLetter: visibleMonths[0].colLetter,
            });
            scrollGridCellIntoView('[data-outgoings-active="true"]');
            return;
          }
          if (canScrollMonthsForward && outgoingsData?.months?.[outgoingsMonthOffset + OUTGOINGS_WINDOW]) {
            e.preventDefault();
            setContractorContextMenu(null);
            const nextCol = outgoingsData.months[outgoingsMonthOffset + OUTGOINGS_WINDOW].colLetter;
            setOutgoingsMonthOffset(prev => Math.min(maxOutgoingsMonthOffset, prev + 1));
            setActiveContractorCell({
              sheetRow: activeContractorCell.sheetRow,
              colLetter: nextCol,
            });
            scrollGridCellIntoView('[data-outgoings-active="true"]');
            return;
          }
        }
        if (e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey)) {
          if (curMonthIdx > 0) {
            e.preventDefault();
            setContractorContextMenu(null);
            setActiveContractorCell({
              sheetRow: activeContractorCell.sheetRow,
              colLetter: visibleMonths[curMonthIdx - 1].colLetter,
            });
            scrollGridCellIntoView('[data-outgoings-active="true"]');
            return;
          }
          if (e.key === "Tab" && curRowIdx > 0 && visibleMonths[visibleMonths.length - 1]) {
            e.preventDefault();
            setContractorContextMenu(null);
            setActiveContractorCell({
              sheetRow: filteredContractors[curRowIdx - 1].sheetRow,
              colLetter: visibleMonths[visibleMonths.length - 1].colLetter,
            });
            scrollGridCellIntoView('[data-outgoings-active="true"]');
            return;
          }
          if (canScrollMonthsBack && outgoingsData?.months?.[outgoingsMonthOffset - 1]) {
            e.preventDefault();
            setContractorContextMenu(null);
            const prevCol = outgoingsData.months[outgoingsMonthOffset - 1].colLetter;
            setOutgoingsMonthOffset(prev => Math.max(0, prev - 1));
            setActiveContractorCell({
              sheetRow: activeContractorCell.sheetRow,
              colLetter: prevCol,
            });
            scrollGridCellIntoView('[data-outgoings-active="true"]');
            return;
          }
        }
        if (e.key === "ArrowDown" && curRowIdx < filteredContractors.length - 1) {
          e.preventDefault();
          setContractorContextMenu(null);
          setActiveContractorCell({
            sheetRow: filteredContractors[curRowIdx + 1].sheetRow,
            colLetter: activeContractorCell.colLetter,
          });
          scrollGridCellIntoView('[data-outgoings-active="true"]');
          return;
        }
        if (e.key === "ArrowUp" && curRowIdx > 0) {
          e.preventDefault();
          setContractorContextMenu(null);
          setActiveContractorCell({
            sheetRow: filteredContractors[curRowIdx - 1].sheetRow,
            colLetter: activeContractorCell.colLetter,
          });
          scrollGridCellIntoView('[data-outgoings-active="true"]');
          return;
        }
      }

      if (!canEditContractors) return;
      const contractor = (outgoingsDataRef.current?.contractors || []).find(c => c.sheetRow === activeContractorCell.sheetRow);
      const monthObj = (outgoingsDataRef.current?.months || []).find(m => m.colLetter === activeContractorCell.colLetter);
      if (!contractor || !monthObj) return;

      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        setContractorContextMenu(null);
        const cell = contractor.cells?.[monthObj.colLetter] || { blocks: [], topNote: "" };
        setOutgoingsEditCell({
          contractor,
          colLetter: monthObj.colLetter,
          monthLabel: monthObj.label,
          topNote: cell.topNote || "",
        });
        return;
      }

      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        const info = analyzeContractorCell(contractor, monthObj.colLetter);
        if (info.hasSyncedBills || info.hasPaidBlocks || info.hasCommissionBlocks) {
          setOutgoingsNotice({
            title: "Cannot clear protected expenses",
            message: `${contractor.name} (${fmtMonthLabel(monthObj.isoMonth || monthObj.label)}) contains ${info.hasSyncedBills ? "synced accounting bills" : info.hasCommissionBlocks ? "managed commission entries" : "paid entries"}. Open the entry to manage them.`,
          });
          return;
        }
        if (info.hasPlaceholders || info.hasCellValueOnly) {
          applyContractorCellChanges([{
            sheetRow: contractor.sheetRow,
            colLetter: monthObj.colLetter,
            targetBlocks: [],
          }]);
        }
        return;
      }

      const curSym = outgoingsDataRef.current?.currencySymbol || "£";
      if (!e.ctrlKey && !e.metaKey && !e.altKey && (/^[0-9.]$/.test(e.key) || e.key === curSym || e.key === "£")) {
        e.preventDefault();
        startInlineContractorEdit(
          contractor,
          monthObj.colLetter,
          curRowIdx,
          curMonthIdx,
          e.key === curSym || e.key === "£" ? "" : e.key
        );
      }
    };

    const handleCopyEvent = (e) => {
      if (anyModalOpen || isTypingInFormControl() || !activeContractorCell) return;
      const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (selection) return;

      const contractor = (outgoingsDataRef.current?.contractors || []).find(c => c.sheetRow === activeContractorCell.sheetRow);
      if (!contractor) return;
      const { cell, total } = analyzeContractorCell(contractor, activeContractorCell.colLetter);
      const roundedAmount = Math.round((parseFloat(total) || 0) * 100) / 100;
      const formattedAmount = `£${roundedAmount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

      if (e.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData("text/plain", formattedAmount);
      }
      internalContractorClipboardRef.current = {
        amount: roundedAmount,
        formattedAmount,
        topNote: cell.topNote || "",
        syncedToSystem: true,
      };
      setCopiedContractorCell({
        sheetRow: activeContractorCell.sheetRow,
        colLetter: activeContractorCell.colLetter,
        amount: roundedAmount,
        formattedAmount,
        topNote: cell.topNote || "",
      });
    };

    const handlePasteEvent = (e) => {
      if (anyModalOpen || isTypingInFormControl() || !activeContractorCell || !canEditContractors) return;
      e.preventDefault();
      const clipText = e.clipboardData?.getData("text/plain") ?? "";
      applyPasteToActiveContractorCell(clipText, false);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("copy", handleCopyEvent);
    window.addEventListener("paste", handlePasteEvent);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("copy", handleCopyEvent);
      window.removeEventListener("paste", handlePasteEvent);
    };
  }, [
    effectiveSubTab,
    noClient,
    canEditContractors,
    activeContractorCell,
    copiedContractorCell,
    contractorContextMenu,
    inlineEditCell,
    outgoingsEditCell,
    outgoingsEstimate,
    outgoingsNewVendor,
    editingContractor,
    outgoingsReplacePrompt,
    vendorMismatchPrompt,
    outgoingsNotice,
    selectedJobForDetail,
    directCostsEditSlot,
    placeholderChoicePrompt,
    viewingExpenseDetails,
    filteredContractors,
    visibleMonths,
    outgoingsMonthOffset,
    maxOutgoingsMonthOffset,
    canScrollMonthsBack,
    canScrollMonthsForward,
    outgoingsData,
    setOutgoingsMonthOffset,
    contractorRowIndexMap,
    contractorMonthIndexMap,
    handleCopyContractorCell,
    applyPasteToActiveContractorCell,
    applyContractorCellChanges,
    handleContractorUndo,
    handleContractorRedo,
    startInlineContractorEdit,
    setOutgoingsEditCell,
    showCategoriesModal,
  ]);

  // Close contractor context menu on outside click or scroll
  useEffect(() => {
    if (!contractorContextMenu) return undefined;
    const closeMenu = () => setContractorContextMenu(null);
    window.addEventListener("click", closeMenu);
    window.addEventListener("scroll", closeMenu, true);
    return () => {
      window.removeEventListener("click", closeMenu);
      window.removeEventListener("scroll", closeMenu, true);
    };
  }, [contractorContextMenu]);

  // Drag-to-fill handler along row or column for Contractors tab (creates placeholder notes)
  const handleContractorDragFillMouseDown = (e, contractor, monthObj, rowIdx, monthIdx) => {
    if (!canEditContractors) return;
    e.stopPropagation();
    e.preventDefault();
    setContractorContextMenu(null);

    isDraggingContractorFillRef.current = true;
    const initialRange = {
      startRowIdx: rowIdx,
      startMonthIdx: monthIdx,
      endRowIdx: rowIdx,
      endMonthIdx: monthIdx,
      axis: "row",
    };
    latestContractorDragRangeRef.current = initialRange;
    setContractorDragRange(initialRange);

    const handleWindowMouseMove = (moveEvent) => {
      if (!isDraggingContractorFillRef.current) return;

      const scroller = contractorTableScrollRef.current;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        if (moveEvent.clientX > rect.right - 40) {
          scroller.scrollLeft += 18;
        } else if (moveEvent.clientX < rect.left + 40) {
          scroller.scrollLeft -= 18;
        }
      }
      const modalScroller = scroller?.closest(".pma-assign-overlay-body");
      if (modalScroller) {
        const mRect = modalScroller.getBoundingClientRect();
        if (moveEvent.clientY > mRect.bottom - 48) {
          modalScroller.scrollTop += 18;
        } else if (moveEvent.clientY < mRect.top + 64) {
          modalScroller.scrollTop -= 18;
        }
      } else if (typeof window !== "undefined") {
        if (moveEvent.clientY > window.innerHeight - 48) {
          window.scrollBy(0, 18);
        } else if (moveEvent.clientY < 64) {
          window.scrollBy(0, -18);
        }
      }

      const targetElem = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
      const cellElem = targetElem?.closest("[data-contractor-row-idx][data-contractor-month-idx]");
      if (cellElem) {
        const hoverRowIdx = parseInt(cellElem.getAttribute("data-contractor-row-idx"), 10);
        const hoverMonthIdx = parseInt(cellElem.getAttribute("data-contractor-month-idx"), 10);
        if (!isNaN(hoverRowIdx) && !isNaN(hoverMonthIdx)) {
          const dRow = Math.abs(hoverRowIdx - rowIdx);
          const dCol = Math.abs(hoverMonthIdx - monthIdx);
          const nextRange = dCol >= dRow
            ? { startRowIdx: rowIdx, startMonthIdx: monthIdx, endRowIdx: rowIdx, endMonthIdx: hoverMonthIdx, axis: "row" }
            : { startRowIdx: rowIdx, startMonthIdx: monthIdx, endRowIdx: hoverRowIdx, endMonthIdx: monthIdx, axis: "col" };
          latestContractorDragRangeRef.current = nextRange;
          setContractorDragRange(nextRange);
        }
      }
    };

    const handleWindowMouseUp = () => {
      isDraggingContractorFillRef.current = false;
      window.removeEventListener("mousemove", handleWindowMouseMove);
      window.removeEventListener("mouseup", handleWindowMouseUp);

      const finalRange = latestContractorDragRangeRef.current;
      latestContractorDragRangeRef.current = null;
      setContractorDragRange(null);

      if (!finalRange) return;
      const srcContractor = filteredContractors[finalRange.startRowIdx];
      const srcMonth = visibleMonths[finalRange.startMonthIdx];
      if (!srcContractor || !srcMonth) return;

      const srcInfo = analyzeContractorCell(srcContractor, srcMonth.colLetter);
      const srcAmount = Math.round((parseFloat(srcInfo.total) || 0) * 100) / 100;
      const srcTopNote = srcInfo.cell.topNote || "";
      const changes = [];

      if (finalRange.axis === "row") {
        const minM = Math.min(finalRange.startMonthIdx, finalRange.endMonthIdx);
        const maxM = Math.max(finalRange.startMonthIdx, finalRange.endMonthIdx);
        for (let mIdx = minM; mIdx <= maxM; mIdx++) {
          if (mIdx === finalRange.startMonthIdx) continue;
          const targetMonth = visibleMonths[mIdx];
          if (!targetMonth) continue;
          const targetInfo = analyzeContractorCell(srcContractor, targetMonth.colLetter);
          if (targetInfo.hasSyncedBills || targetInfo.hasPaidBlocks || targetInfo.hasCommissionBlocks) continue;
          const newBlock = createContractorPlaceholderBlock(srcContractor, targetMonth, srcAmount);
          changes.push({
            sheetRow: srcContractor.sheetRow,
            colLetter: targetMonth.colLetter,
            targetBlocks: newBlock ? [newBlock] : [],
            targetTopNote: srcTopNote,
          });
        }
      } else {
        const minR = Math.min(finalRange.startRowIdx, finalRange.endRowIdx);
        const maxR = Math.max(finalRange.startRowIdx, finalRange.endRowIdx);
        const targetMonth = visibleMonths[finalRange.startMonthIdx];
        if (targetMonth) {
          for (let rIdx = minR; rIdx <= maxR; rIdx++) {
            if (rIdx === finalRange.startRowIdx) continue;
            const targetContractor = filteredContractors[rIdx];
            if (!targetContractor) continue;
            const targetInfo = analyzeContractorCell(targetContractor, targetMonth.colLetter);
            if (targetInfo.hasSyncedBills || targetInfo.hasPaidBlocks || targetInfo.hasCommissionBlocks) continue;
            const newBlock = createContractorPlaceholderBlock(targetContractor, targetMonth, srcAmount);
            changes.push({
              sheetRow: targetContractor.sheetRow,
              colLetter: targetMonth.colLetter,
              targetBlocks: newBlock ? [newBlock] : [],
              targetTopNote: srcTopNote,
            });
          }
        }
      }

      if (changes.length > 0) {
        applyContractorCellChanges(changes);
      }
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
  };

  useFocusRevalidate({
    enabled: Boolean(outgoingsClient?.clientId),
    resetKey: `${outgoingsClient?.clientId || ""}_${effectiveSubTab}_${directCostsShowAll ? "all" : "active"}`,
    canRevalidate: () =>
      !outgoingsLoading &&
      !outgoingsInboxLoading &&
      !directCostsLoading &&
      !savingContractorCellKey &&
      Object.keys(savingCosMonths).length === 0 &&
      Object.keys(pendingCosZeroMapRef.current).length === 0 &&
      !isEditingTarget &&
      !isSavingTarget &&
      !directCostsSavingCell &&
      !replacingCellAction &&
      contractorSaveStatus !== "saving" &&
      pendingContractorUpdatesRef.current.size === 0 &&
      selectedInboxAppIds.size === 0 &&
      !outgoingsPlacing &&
      !inlineEditCell &&
      !outgoingsEditCell &&
      !outgoingsEstimate &&
      !outgoingsNewVendor &&
      !editingContractor &&
      !outgoingsReplacePrompt &&
      !vendorMismatchPrompt &&
      !outgoingsNotice &&
      !selectedJobForDetail &&
      !directCostsEditSlot &&
      !placeholderChoicePrompt &&
      !viewingExpenseDetails,
    onRevalidate: () => {
      const client = outgoingsClientRef.current;
      if (!client?.clientId) return;
      loadOutgoings(client, true, true);
      if (effectiveSubTab === "directCosts") {
        loadDirectCostsJobs(client, directCostsShowAll, true, true);
      }
    },
  });

  return (
    <>
      {outgoingsEditCell && (
        <OutgoingsEditModal
          editCellData={outgoingsEditCell}
          outgoingsData={outgoingsData}
          client={resolvedClientForVendor || effectiveClientObj || outgoingsClient}
          isAdmin={isAdmin}
          updateCell={updateCell}
          updateCellsBatch={updateCellsBatch}
          onReturnToInbox={(exp) => {
            if (exp?.appId && removeAssignedAppId) {
              removeAssignedAppId(exp.appId, outgoingsClient?.clientName);
            }
            setOutgoingsInbox(prev => {
              if (prev.some(e => e.appId === exp.appId)) return prev;
              return [...prev, exp];
            });
          }}
          onClose={() => setOutgoingsEditCell(null)}
        />
      )}
      {viewingExpenseDetails && (
        <ExpenseDetailsModal
          isOpen={Boolean(viewingExpenseDetails)}
          target={viewingExpenseDetails}
          expensesClient={resolvedClientForVendor || effectiveClientObj || outgoingsClient}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingExpenseDetails(null)}
        />
      )}
      {placeholderChoicePrompt && (
        <PlaceholderChoiceModal
          isOpen={!!placeholderChoicePrompt}
          type="expense"
          job={placeholderChoicePrompt.job}
          itemToPlace={placeholderChoicePrompt.itemToPlace}
          manualPlaceholders={placeholderChoicePrompt.manualPlaceholders}
          onReplaceManual={(p) => {
            const { job, allExpensesToPlace } = placeholderChoicePrompt;
            setPlaceholderChoicePrompt(null);
            executeExpensePlacement(job, allExpensesToPlace, p.rowNum, p.slotNum, false, `${p.rowNum}-${p.slotNum}`);
          }}
          onUseAuto={() => {
            const { job, allExpensesToPlace, targetRowNum } = placeholderChoicePrompt;
            setPlaceholderChoicePrompt(null);
            proceedWithAutoExpensePlacement(job, allExpensesToPlace, targetRowNum);
          }}
          onClose={() => setPlaceholderChoicePrompt(null)}
        />
      )}
      {directCostsEditSlot && (
        <DirectCostsEditModal
          editSlot={directCostsEditSlot}
          client={outgoingsClient}
          availableJobs={directCostsShowAll ? (directCostsJobs || []) : undefined}
          isAdmin={isAdmin}
          onClose={() => setDirectCostsEditSlot(null)}
          onMarkPullPending={(pending) => {
            outgoingsPullPendingRef.current = (pending && typeof pending === "object")
              ? pending
              : { clientId: pending || effectiveClientId || "", clientName: effectiveClientName || "" };
          }}
          onExpenseMoved={async () => {
            if (effectiveClientId) invalidateCachedClientData?.(effectiveClientId);
            await loadDirectCostsJobs(effectiveClientObj, directCostsShowAll, true);
          }}
          onExpenseDeleted={async () => {
            if (effectiveClientId) invalidateCachedClientData?.(effectiveClientId);
            await Promise.all([
              loadDirectCostsJobs(effectiveClientObj, directCostsShowAll, true),
              loadOutgoings(effectiveClientObj, true),
            ]);
          }}
          onUpdateJobs={(rNum, sNum, newData, resData) => {
            const placeholderUpdates = Array.isArray(resData?.placeholderAdjustment?.slotUpdates)
              ? resData.placeholderAdjustment.slotUpdates
              : [];
            setDirectCostsJobs(prev => prev && prev.map(j => {
              const hasRow = j.rows?.some(r => r.rowNum === rNum);
              if (!hasRow) return j;
              const rowsWithEditedSlot = j.rows.map(r => r.rowNum !== rNum ? r : {
                ...r,
                expenseSlots: r.expenseSlots.map(sl => sl.slotNum !== sNum ? sl : { ...sl, ...newData })
              });
              return {
                ...j,
                rows: placeholderUpdates.length > 0
                  ? applyExpenseUpdatesToJobRows(rowsWithEditedSlot, [], placeholderUpdates, j.client, j.jobName)
                  : rowsWithEditedSlot,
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
            if (saved && effectiveClientId) {
              invalidateCachedClientData?.(effectiveClientId);
              loadDirectCostsJobs(effectiveClientObj, directCostsShowAll, true);
              loadOutgoings(effectiveClientObj, true);
            }
          }}
          onJobSaved={(info) => {
            if (info?.draftEdits || info?.directCosts !== undefined || info?.revenue !== undefined || info?.rechargedExpenses !== undefined) {
              setDirectCostsJobs((prevJobs) => {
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

                  return {
                    ...job,
                    client: info.draftEdits?.client || job.client,
                    jobName: info.draftEdits?.jobName || job.jobName,
                    projectCode: info.draftEdits?.projectCode !== undefined ? info.draftEdits.projectCode : job.projectCode,
                    rows: nextRows,
                  };
                });
              });
            }
            if (!info?.autoClosed) {
              if (effectiveClientId) {
                invalidateCachedClientData?.(effectiveClientId);
              }
              loadDirectCostsJobs(effectiveClientObj, directCostsShowAll, true);
              loadOutgoings(effectiveClientObj, true);
            }
          }}
          onMarkPullPending={(pending) => {
            outgoingsPullPendingRef.current = (pending && typeof pending === "object")
              ? pending
              : { clientId: pending || effectiveClientId || "", clientName: effectiveClientName || "" };
          }}
        />
      )}
      {outgoingsEstimate && (
        <OutgoingsEstimateModal
          estimateData={outgoingsEstimate}
          outgoingsData={outgoingsData}
          updateCell={updateCell}
          onClose={() => setOutgoingsEstimate(null)}
        />
      )}
      {outgoingsNewVendor && (
        <OutgoingsNewVendorModal
          newVendorData={outgoingsNewVendor}
          outgoingsClient={resolvedClientForVendor || effectiveClientObj || outgoingsClient}
          categories={contractorGrouping.categories}
          defaultCategoryName={outgoingsNewVendor?.categoryName || ""}
          fyStartYm={windowFyInfo.primaryFyStartYm}
          unusedContractors={contractorRelevanceInfo.unusedContractors}
          onClose={() => setOutgoingsNewVendor(null)}
          onCreated={async (newVendor) => {
            if (newVendor?.name) {
              setOutgoingsData(prev => {
                if (!prev) return prev;
                const existing = prev.contractors || [];
                const targetNorm = normalizeOutgoingMatchName(newVendor.name);
                let matched = false;
                const updatedList = existing.map(c => {
                  const isMatch =
                    (newVendor.outgoingItemUuid && c.outgoingItemUuid === newVendor.outgoingItemUuid) ||
                    (newVendor.sheetRow != null && c.sheetRow === newVendor.sheetRow) ||
                    normalizeOutgoingMatchName(c.name) === targetNorm;
                  if (isMatch) {
                    matched = true;
                    return {
                      ...c,
                      ...newVendor,
                      fyVisibility: { ...(c.fyVisibility || {}), ...(newVendor.fyVisibility || {}) },
                    };
                  }
                  return c;
                });
                if (matched) {
                  return { ...prev, contractors: updatedList };
                }
                return {
                  ...prev,
                  contractors: [newVendor, ...existing]
                };
              });
              setContractorSearch(newVendor.name);
            }
            const clientToReload = resolvedClientForVendor || effectiveClientObj || outgoingsClient;
            if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
              invalidateCachedClientData(clientToReload.clientId, "outgoings");
              invalidateCachedClientData(clientToReload.clientId, "outgoings_inbox");
            }
            if (clientToReload) {
              loadOutgoings(clientToReload, true);
            }
          }}
        />
      )}
      {editingContractor && (
        <OutgoingsEditVendorModal
          contractor={editingContractor}
          outgoingsClient={resolvedClientForVendor || effectiveClientObj || outgoingsClient}
          categories={contractorGrouping.categories}
          onClose={() => setEditingContractor(null)}
          onUpdated={async (updatedVendor) => {
            if (updatedVendor) {
              setOutgoingsData(prev => {
                if (!prev) return prev;
                return {
                  ...prev,
                  contractors: (prev.contractors || []).map(c =>
                    (updatedVendor.outgoingItemUuid && c.outgoingItemUuid === updatedVendor.outgoingItemUuid) ||
                    (updatedVendor.sheetRow != null && c.sheetRow === updatedVendor.sheetRow)
                      ? {
                        ...c,
                        name: updatedVendor.name,
                        vatFlag: updatedVendor.vatFlag,
                        invTiming: updatedVendor.invTiming,
                        payTiming: updatedVendor.payTiming,
                        deliveryPct: updatedVendor.deliveryPct,
                        categoryName: updatedVendor.categoryName !== undefined ? updatedVendor.categoryName : c.categoryName,
                      }
                      : c
                  )
                };
              });
            }
            const clientToReload = resolvedClientForVendor || effectiveClientObj || outgoingsClient;
            if (clientToReload?.clientId && typeof invalidateCachedClientData === "function") {
              invalidateCachedClientData(clientToReload.clientId, "outgoings");
            }
            if (clientToReload) {
              loadOutgoings(clientToReload, true);
            }
          }}
        />
      )}
      <ContractorCategoriesModal
        isOpen={showCategoriesModal}
        surface="pma"
        clientId={resolvedClientForVendor?.clientId || effectiveClientId || ""}
        clientName={resolvedClientForVendor?.clientName || effectiveClientName || ""}
        fyStartYm={windowFyInfo.primaryFyStartYm}
        categories={contractorGrouping.categories}
        contractors={contractorGrouping.realContractors}
        isReadOnly={!canEditContractors}
        onClose={() => setShowCategoriesModal(false)}
        onChanged={() => {
          const c = resolvedClientForVendor || effectiveClientObj || outgoingsClient;
          if (c?.clientId && typeof invalidateCachedClientData === "function") {
            invalidateCachedClientData(c.clientId, "outgoings");
          }
          if (c) loadOutgoings(c, true);
        }}
      />
      {vendorMismatchPrompt && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Vendor mismatch confirmation"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.45)",
            backdropFilter: "blur(2px)",
            zIndex: 3100,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setVendorMismatchPrompt(null);
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "24px",
              width: "min(94vw, 440px)",
              boxShadow: "0 20px 50px -10px rgba(0, 0, 0, 0.25)",
              fontFamily: "var(--font-pulse-sans)",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", gap: "12px", marginBottom: "16px" }}>
              <div
                style={{
                  width: "36px",
                  height: "36px",
                  borderRadius: "50%",
                  background: "#fef3c7",
                  color: "#d97706",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  fontSize: "18px",
                  fontWeight: "700",
                }}
              >
                !
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h3 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#1e293b" }}>
                  Vendor mismatch?
                </h3>
                <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.4" }}>
                  The expense name doesn&apos;t match this contractor.
                </p>
              </div>
            </div>

            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px 14px",
                marginBottom: "16px",
                fontSize: "13px",
              }}
            >
              <div style={{ marginBottom: "6px" }}>
                <span style={{ color: "#64748b" }}>Contractor: </span>
                <strong style={{ color: "#1e293b" }}>&ldquo;{vendorMismatchPrompt.contractor?.name}&rdquo;</strong>
              </div>
              <div style={{ color: "#64748b", marginBottom: "6px" }}>
                Placing {vendorMismatchPrompt.toPlace?.length} expense{vendorMismatchPrompt.toPlace?.length > 1 ? "s" : ""}:
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px", maxHeight: "120px", overflowY: "auto" }}>
                {vendorMismatchPrompt.toPlace?.map((exp, idx) => (
                  <div
                    key={exp.appId || idx}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      background: "#ffffff",
                      padding: "6px 8px",
                      borderRadius: "4px",
                      border: "1px solid #e2e8f0",
                      fontSize: "12px",
                    }}
                  >
                    <span style={{ color: "#334155", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "250px" }}>
                      {exp.vendor || exp.contactName || exp.description || exp.accountName || "Expense"}
                    </span>
                    <span style={{ fontWeight: "600", color: "#0f172a" }}>
                      {formatCurrency(exp.amount)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <p style={{ margin: "0 0 20px", fontSize: "13px", color: "#334155", fontWeight: "500" }}>
              Place anyway?
            </p>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button
                type="button"
                onClick={() => setVendorMismatchPrompt(null)}
                style={{
                  padding: "8px 16px",
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "13px",
                  fontWeight: "500",
                  color: "#475569",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  const prompt = vendorMismatchPrompt;
                  setVendorMismatchPrompt(null);
                  await executeContractorCellPlacement(
                    prompt.contractor,
                    prompt.colLetter,
                    prompt.toPlace,
                    prompt.cell,
                    prompt.realBlocks
                  );
                }}
                style={{
                  padding: "8px 20px",
                  background: "#2563eb",
                  border: "none",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "13px",
                  fontWeight: "600",
                  color: "#ffffff",
                }}
              >
                Place anyway
              </button>
            </div>
          </div>
        </div>
      )}
      {outgoingsNotice && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={outgoingsNotice.title || "Notice"}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.45)",
            backdropFilter: "blur(2px)",
            zIndex: 3200,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setOutgoingsNotice(null);
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "24px",
              width: "min(94vw, 440px)",
              boxShadow: "0 20px 50px -10px rgba(0, 0, 0, 0.25)",
              fontFamily: "var(--font-pulse-sans)",
            }}
          >
            <h3 style={{ margin: "0 0 8px", fontSize: "16px", fontWeight: "700", color: "#1e293b" }}>
              {outgoingsNotice.title || "Notice"}
            </h3>
            <p style={{ margin: "0 0 20px", fontSize: "13px", color: "#475569", lineHeight: "1.4" }}>
              {outgoingsNotice.message}
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => setOutgoingsNotice(null)}
                style={{
                  padding: "8px 18px",
                  background: "#2563eb",
                  border: "none",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "13px",
                  fontWeight: "600",
                  color: "#ffffff",
                }}
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}
      {outgoingsReplacePrompt && (() => {
        const { expenses, exp, contractor, colLetter, allBlocks, realBlocks, totalManual, blocksWithoutManual, placeholderBlocks } = outgoingsReplacePrompt;
        const expenseList = expenses || (exp ? [exp] : []);
        const currentAllBlocks = allBlocks || realBlocks || [];
        const currentPlaceholderBlocks = placeholderBlocks || currentAllBlocks.filter(b => b.appId && isPlaceholderExpense(b.appId));
        const currentBlocksWithoutManual = blocksWithoutManual || currentAllBlocks.filter(b => !b.appId || !isPlaceholderExpense(b.appId));
        const totalExpenseAmount = expenseList.reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
        const canUseUp = totalExpenseAmount <= totalManual + 0.001;

        const doPlace = async (keepManual) => {
          setReplacingCellAction(keepManual ? "alongside" : "replace");
          try {
            const base = keepManual ? currentAllBlocks : currentBlocksWithoutManual;
            const newBlocks = expenseList.map(item => {
              const descToStore = formatContractorExpenseDescription(item);
              return {
                appId: item.appId,
                amount: item.amount,
                status: item.status || "",
                recDate: item.date ? toSheetDateFormat(item.date) : "",
                payDate: item.datePaid ? toSheetDateFormat(item.datePaid) : "",
                description: descToStore || item.description || item.contactName || item.accountName || ""
              };
            });
            const placedIds = new Set(expenseList.map(e => e.appId));
            const prevInbox = outgoingsInbox;
            setOutgoingsInbox(prev => prev.filter(e => !placedIds.has(e.appId)));
            const ok = await updateCell(contractor, colLetter, [...base, ...newBlocks]);
            if (ok === false) {
              setOutgoingsInbox(prevInbox);
              return;
            }
            expenseList.forEach(item => {
              addAssignedAppId(item.appId, outgoingsClient?.clientName);
            });
            removeAssignedExpenseAlerts([...placedIds], outgoingsClient?.clientName);
            decrementClientExpenseCount(outgoingsClient?.clientName, expenseList.length, [...placedIds]);
            if (prevInbox.filter(e => !placedIds.has(e.appId)).length === 0 && outgoingsClient) {
              markClientCleared(outgoingsClient.clientName);
            }
            clearInboxSelection();
            setOutgoingsPlacing(null);
            outgoingsPlacingRef.current = null;
            setOutgoingsReplacePrompt(null);
          } finally {
            setReplacingCellAction(null);
          }
        };

        const doUseUp = async () => {
          setReplacingCellAction("useup");
          try {
            let remaining = totalExpenseAmount;
            const reducedPlaceholderBlocks = [];
            for (const pb of currentPlaceholderBlocks) {
              const pbAmount = parseFloat(pb.amount) || 0;
              const used = Math.min(remaining, pbAmount);
              const newAmount = pbAmount - used;
              remaining -= used;
              if (newAmount > 0.004) {
                reducedPlaceholderBlocks.push({ ...pb, amount: newAmount });
              }
            }
            const newBlocks = expenseList.map(item => {
              const descToStore = formatContractorExpenseDescription(item);
              return {
                appId: item.appId,
                amount: item.amount,
                status: item.status || "",
                recDate: item.date ? toSheetDateFormat(item.date) : "",
                payDate: item.datePaid ? toSheetDateFormat(item.datePaid) : "",
                description: descToStore || item.description || item.contactName || item.accountName || ""
              };
            });
            const placedIds = new Set(expenseList.map(e => e.appId));
            const prevInbox = outgoingsInbox;
            setOutgoingsInbox(prev => prev.filter(e => !placedIds.has(e.appId)));
            const ok = await updateCell(contractor, colLetter, [...currentBlocksWithoutManual, ...reducedPlaceholderBlocks, ...newBlocks]);
            if (ok === false) {
              setOutgoingsInbox(prevInbox);
              return;
            }
            expenseList.forEach(item => {
              addAssignedAppId(item.appId, outgoingsClient?.clientName);
            });
            removeAssignedExpenseAlerts([...placedIds], outgoingsClient?.clientName);
            decrementClientExpenseCount(outgoingsClient?.clientName, expenseList.length, [...placedIds]);
            if (prevInbox.filter(e => !placedIds.has(e.appId)).length === 0 && outgoingsClient) {
              markClientCleared(outgoingsClient.clientName);
            }
            clearInboxSelection();
            setOutgoingsPlacing(null);
            outgoingsPlacingRef.current = null;
            setOutgoingsReplacePrompt(null);
          } finally {
            setReplacingCellAction(null);
          }
        };

        return (
          <div role="dialog" aria-modal="true" aria-label="Placeholder replacement" style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 3000, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <div style={{ background: "#fff", borderRadius: "12px", padding: "24px", width: "min(92vw, 480px)", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
              <h3 style={{ margin: "0 0 12px", fontSize: "15px", fontWeight: "700" }}>Placeholder / Unrecon gap exists</h3>
              <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#555" }}>
                This month already contains a placeholder / gap of <strong>£{totalManual.toFixed(2)}</strong>.<br />
                You are placing <strong>{expenseList.length}</strong> expense{expenseList.length > 1 ? "s" : ""} totaling <strong>£{totalExpenseAmount.toFixed(2)}</strong>.<br /><br />
                Would you like to replace it, keep both, or use up part of the estimate?
              </p>
              <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end", flexWrap: "wrap" }}>
                <button onClick={() => setOutgoingsReplacePrompt(null)}
                  disabled={!!replacingCellAction}
                  style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: replacingCellAction ? "default" : "pointer", fontSize: "13px", opacity: replacingCellAction ? 0.6 : 1 }}>
                  Cancel
                </button>
                <button onClick={() => doPlace(true)}
                  disabled={!!replacingCellAction}
                  style={{ padding: "8px 18px", background: "#f0f9ff", border: "1px solid #93c5fd", borderRadius: "6px", cursor: replacingCellAction ? "default" : "pointer", fontSize: "13px", fontWeight: "600", color: "#1d4ed8", display: "inline-flex", alignItems: "center", gap: "6px", opacity: replacingCellAction ? 0.7 : 1 }}>
                  {replacingCellAction === "alongside" ? <><Spinner size={12} color="#1d4ed8" /> Saving...</> : "Add alongside"}
                </button>
                {canUseUp && (
                  <button onClick={doUseUp}
                    disabled={!!replacingCellAction}
                    style={{ padding: "8px 18px", background: "#f0fdf4", border: "1px solid #86efac", borderRadius: "6px", cursor: replacingCellAction ? "default" : "pointer", fontSize: "13px", fontWeight: "600", color: "#166534", display: "inline-flex", alignItems: "center", gap: "6px", opacity: replacingCellAction ? 0.7 : 1 }}>
                    {replacingCellAction === "useup" ? <><Spinner size={12} color="#166534" /> Saving...</> : "Use up"}
                  </button>
                )}
                <button onClick={() => doPlace(false)}
                  disabled={!!replacingCellAction}
                  style={{ padding: "8px 18px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: replacingCellAction ? "default" : "pointer", fontSize: "13px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "6px", opacity: replacingCellAction ? 0.7 : 1 }}>
                  {replacingCellAction === "replace" ? <><Spinner size={12} color="#ffffff" /> Replacing...</> : "Replace"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      <style>{`
        .pma-outgoings-table-wrap {
          overflow-x: clip;
          overflow-y: visible;
        }
        .pma-outgoings-table {
          width: 100%;
          min-width: 0;
          table-layout: fixed;
        }
        .pma-outgoings-col-contractor {
          width: 185px;
        }
        .pma-outgoings-col-month {
          width: auto;
        }
        .pma-outgoings-th-contractor {
          position: sticky;
          top: var(--outgoings-sticky-top, 0px);
          left: 0;
          z-index: 30;
        }
        .pma-outgoings-th-month {
          position: sticky;
          top: var(--outgoings-sticky-top, 0px);
          z-index: 20;
        }
        @media (max-width: 1024px) {
          .pma-outgoings-table-wrap {
            overflow-x: auto;
            overflow-y: visible;
            -webkit-overflow-scrolling: touch;
          }
          .pma-outgoings-table {
            min-width: 980px;
          }
          .pma-outgoings-col-contractor {
            width: 175px;
          }
          .pma-outgoings-col-month {
            width: 115px;
          }
          .pma-outgoings-th-contractor {
            position: sticky;
            top: auto;
            left: 0;
            z-index: 20;
          }
          .pma-outgoings-th-month {
            position: static;
            top: auto;
            z-index: auto;
          }
        }
        @media (max-width: 768px) {
          .pma-outgoings-inbox-grid {
            max-height: 185px;
            overflow-y: auto;
            -webkit-overflow-scrolling: touch;
            padding-right: 2px;
          }
        }
      `}</style>

      <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: isModalOverlay ? "16px 24px 32px" : "20px 32px 60px", boxSizing: "border-box" }}>
        {hasActiveSelection && (() => {
          const selectedList = selectedInboxAppIds.size > 0
            ? displayedInbox.filter(e => selectedInboxAppIds.has(e.appId))
            : (outgoingsPlacing ? [outgoingsPlacing] : []);
          const totalAmt = selectedList.reduce((s, e) => s + (e.amount || 0), 0);
          return (
            <div
              ref={selectionBarRef}
              style={{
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
                margin: "0 0 12px",
                boxShadow: "0 4px 14px rgba(26,86,219,0.25)",
                position: "sticky",
                top: "8px",
                zIndex: 40,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <span style={{ fontWeight: "700", background: "rgba(255,255,255,0.2)", padding: "2px 8px", borderRadius: "10px" }}>
                  {selectedList.length} {selectedList.length === 1 ? "expense" : "expenses"} selected
                </span>
                <span>Total: <strong>£{totalAmt.toLocaleString("en-GB", { minimumFractionDigits: 2 })}</strong></span>
                <span style={{ opacity: 0.9 }}>
                  {effectiveSubTab === "contractors"
                    ? "· Click a contractor month to allocate all selected items"
                    : "· Click an expense entry to allocate each item sequentially"}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {effectiveSubTab === "contractors" && totalMonthsCount > OUTGOINGS_WINDOW && (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", background: "rgba(255,255,255,0.14)", padding: "3px 8px", borderRadius: "6px" }}>
                    <button
                      type="button"
                      disabled={!canScrollMonthsBack}
                      onClick={() => shiftOutgoingsMonths(-1)}
                      title="Previous month"
                      aria-label="Previous month"
                      style={{
                        background: "rgba(255,255,255,0.18)",
                        border: "none",
                        color: "#ffffff",
                        borderRadius: "4px",
                        padding: "2px 8px",
                        cursor: canScrollMonthsBack ? "pointer" : "not-allowed",
                        opacity: canScrollMonthsBack ? 1 : 0.4,
                        fontSize: "12px",
                        fontWeight: "700",
                      }}
                    >
                      ◀
                    </button>
                    <span style={{ fontSize: "12px", fontWeight: "600", whiteSpace: "nowrap" }}>
                      {visibleMonthRangeLabel}
                    </span>
                    <button
                      type="button"
                      disabled={!canScrollMonthsForward}
                      onClick={() => shiftOutgoingsMonths(1)}
                      title="Next month"
                      aria-label="Next month"
                      style={{
                        background: "rgba(255,255,255,0.18)",
                        border: "none",
                        color: "#ffffff",
                        borderRadius: "4px",
                        padding: "2px 8px",
                        cursor: canScrollMonthsForward ? "pointer" : "not-allowed",
                        opacity: canScrollMonthsForward ? 1 : 0.4,
                        fontSize: "12px",
                        fontWeight: "700",
                      }}
                    >
                      ▶
                    </button>
                  </div>
                )}
                {isInboxOutOfView && displayedInbox.length > 0 && (
                  <button
                    type="button"
                    onClick={() => inboxSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                    style={{
                      background: "rgba(255,255,255,0.16)",
                      border: "1px solid rgba(255,255,255,0.28)",
                      color: "#fff",
                      borderRadius: "4px",
                      padding: "4px 10px",
                      cursor: "pointer",
                      fontSize: "12px",
                      fontWeight: "600",
                    }}
                  >
                    ↑ Inbox
                  </button>
                )}
                <button type="button" onClick={clearInboxSelection}
                  style={{ background: "rgba(255,255,255,0.2)", border: "none", color: "#fff", borderRadius: "4px", padding: "5px 14px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>
                  Cancel
                </button>
              </div>
            </div>
          );
        })()}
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
              {outgoingsClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    if (managedClient && onClearManagedClient) {
                      onClearManagedClient();
                    } else {
                      setOutgoingsData(null);
                      setOutgoingsClient(null);
                      setOutgoingsInbox([]);
                      setDirectCostsShowAll(false);
                      clearInboxSelection();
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
                  <span>{isPassThroughScreen ? "Pass-through costs" : "Contractors"}</span>
                </h1>
                {outgoingsClient && (
                  <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                    {outgoingsClient.clientName}
                  </div>
                )}
              </div>
            </div>

            {outgoingsClient && (
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <button
                  className="triage-btn"
                  disabled={outgoingsLoading || directCostsLoading || contractorSaveStatus === "saving"}
                  onClick={() => {
                    loadOutgoings(outgoingsClient, true);
                    if (effectiveSubTab === "directCosts") {
                      loadDirectCostsJobs(outgoingsClient, directCostsShowAll, true);
                    }
                  }}
                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", display: "inline-flex", alignItems: "center", gap: "6px", opacity: (outgoingsLoading || directCostsLoading || contractorSaveStatus === "saving") ? 0.7 : 1 }}
                  title={isAdmin ? "Refresh expenses from live sheets" : "Refresh expenses"}
                >
                  {(outgoingsLoading || directCostsLoading) ? <><Spinner size={12} color="#475569" /> Refreshing...</> : "↻ Refresh"}
                </button>
                <PmaClientNoteBadge
                  clientName={outgoingsClient.clientName}
                  entityType={isPassThroughScreen ? "outgoing" : "contractor"}
                  label="Client notes"
                  user={auth.user}
                />
              </div>
            )}
          </div>
        )}

        {noClient && (
          <EditClientSelector
            clients={isPassThroughScreen ? allClients.filter(c => c.directCostsMode === "Pass-through") : allClients}
            onSelectClient={(c) => {
              const targetName = String(c?.clientName || c?.name || "").trim().toLowerCase();
              const fullC =
                (allOutgoingsClients || []).find(item => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId) ||
                (clientsWithFlags || []).find(item => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId) ||
                c;
              prevInitialClientRef.current = fullC;
              setOutgoingsClient(fullC);
              setOutgoingsData(null);
              setDirectCostsJobs(null);
              setDirectCostsShowAll(false);
              setOutgoingsLoading(true);
              setOutgoingsInboxLoading(true);
              onSelectClient?.(fullC);
              if (fullC.clientId) {
                loadOutgoings(fullC);
              }
            }}
            loading={allClients.length === 0}
            title={isPassThroughScreen ? "Select a client to view pass-through costs:" : "Select a client to view contractor expenses:"}
            renderExtra={(c) => {
              if (clearedClients.has(c.clientName)) return null;
              const f = clientsWithFlags?.find(item => item.clientName === c.clientName);
              if (!f) return null;
              const hasFlag = isPassThroughScreen
                ? !!(f.flags?.passThroughDashboardDiscr)
                : !!(f.flags?.contractorsDashboardDiscr || f.flags?.expenseDashboardDiscr || f.flags?.dirCompMismatch);
              if (!hasFlag) return null;
              const scopedExpenseIds = isPassThroughScreen
                ? (Array.isArray(f.activePassThroughExpenseIds) ? f.activePassThroughExpenseIds : (f.activeExpenseIds || []))
                : (Array.isArray(f.activeContractorExpenseIds) ? f.activeContractorExpenseIds : (f.activeExpenseIds || []));
              const validAssignedExp = countAssignedActiveIds(scopedExpenseIds, c.clientName, assignedByClient, assignedAppIds);
              const rawCount = isPassThroughScreen
                ? (f.alertCounts?.passThroughDashboardDiscr || 0)
                : ((f.alertCounts?.contractorsDashboardDiscr || 0) + (f.alertCounts?.expenseDashboardDiscr || 0) + (f.alertCounts?.dirCompMismatch || 0));
              const remainingCount = Math.max(0, (rawCount > 0 ? rawCount : 1) - validAssignedExp);
              if (remainingCount <= 0) return null;
              return (
                <span style={{ fontSize: "11px", background: "#f97316", color: "#fff", borderRadius: "10px", padding: "1px 7px", fontWeight: "600" }}>
                  {remainingCount} to assign
                </span>
              );
            }}
          />
        )}

        {!noClient && (
          <div
            ref={inboxSectionRef}
            style={{
              background: "#fff",
              border: `1px solid ${displayedInbox.length > 0 ? "#ffc107" : "#e0e0e0"}`,
              borderRadius: "10px",
              padding: "10px 14px",
              marginBottom: "12px",
              scrollMarginTop: "12px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: displayedInbox.length > 0 ? "8px" : "0" }}>
              <div style={{ fontSize: "13px", fontWeight: "700", color: displayedInbox.length > 0 ? "#e65100" : "#888" }}>
                {outgoingsInboxLoading && displayedInbox.length === 0 ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", color: "#1d4ed8" }}>
                    <Spinner size={13} color="#2563eb" /> Synchronising unmatched {isPassThroughScreen ? "pass-through costs" : "contractor expenses"} from accounting...
                  </span>
                ) : displayedInbox.length > 0 ? (
                  `${isPassThroughScreen ? "Unmatched pass-through costs" : "Unmatched expenses"} (${displayedInbox.length}) - select one or more items to place`
                ) : (
                  `${isPassThroughScreen ? "No unmatched pass-through costs" : "No unmatched expenses"} - inbox is clear ✓`
                )}
              </div>
              {displayedInbox.length > 0 && (
                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                  <button onClick={selectAllInbox}
                    style={{ fontSize: "11px", padding: "4px 10px", background: "#f0f4ff", border: "1px solid #bfdbfe", borderRadius: "5px", cursor: "pointer", color: "#1d4ed8", fontWeight: "600" }}>
                    Select all ({displayedInbox.length})
                  </button>
                  {selectedInboxAppIds.size > 0 && (
                    <button onClick={clearInboxSelection}
                      style={{ fontSize: "11px", padding: "4px 10px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: "pointer", color: "#64748b" }}>
                      Clear selection
                    </button>
                  )}
                </div>
              )}
            </div>
            {displayedInbox.length > 0 && (
              <div className="pma-outgoings-inbox-grid" style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {displayedInbox.map((exp, i) => {
                  const isSelected = selectedInboxAppIds.has(exp.appId);
                  const { vendor, description } = parseVendorAndDescription(exp);
                  return (
                    <div
                      key={exp.appId || i}
                      onClick={() => toggleInboxSelection(exp)}
                      style={{
                        background: isSelected ? "#eff6ff" : "#fff",
                        border: `${isSelected ? "2px" : "1.5px"} solid ${isSelected ? "#1a56db" : "#f59e0b"}`,
                        borderRadius: "7px",
                        padding: "6px 9px",
                        fontSize: "11px",
                        cursor: "pointer",
                        textAlign: "left",
                        color: "#1e293b",
                        transition: "background 0.1s, border-color 0.1s",
                        display: "flex",
                        flexDirection: "column",
                        justifyContent: "space-between",
                        gap: "3px",
                        userSelect: "none",
                        flex: "0 1 220px",
                        minWidth: "195px",
                        maxWidth: "240px",
                        boxSizing: "border-box",
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                          <div style={{ fontWeight: "700", fontSize: "12px", color: isSelected ? "#1a56db" : "#111827", lineHeight: "1.2", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                            title={vendor}>
                            {vendor}
                          </div>
                          <input type="checkbox" checked={isSelected} readOnly
                            style={{ cursor: "pointer", accentColor: "#1a56db", margin: 0, width: "13px", height: "13px", flexShrink: 0 }} />
                        </div>

                        {description && (
                          <div style={{ fontSize: "10.5px", color: "#334155", background: isSelected ? "#dbeafe" : "#fef3c7", padding: "1px 5px", borderRadius: "3px", lineHeight: "1.25", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                            title={description}>
                            {description}
                          </div>
                        )}

                        {exp.reference && (
                          <div style={{ fontSize: "9.5px", color: "#6b7280", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                            title={exp.reference}>
                            Ref: {exp.reference}
                          </div>
                        )}
                      </div>

                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", marginTop: "1px", fontSize: "10.5px", color: "#4b5563" }}>
                        <div style={{ display: "flex", alignItems: "baseline", gap: "6px", minWidth: 0 }}>
                          <span style={{ fontWeight: "700", color: "#111827", fontSize: "11.5px", whiteSpace: "nowrap" }}>
                            £{(exp.amount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2 })}
                          </span>
                          {exp.date && (
                            <span style={{ fontSize: "10px", color: "#64748b", whiteSpace: "nowrap" }}>
                              {toSheetDateFormat(exp.date)}
                            </span>
                          )}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                          {exp.appId && !isPlaceholderExpense(exp.appId) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setViewingExpenseDetails({
                                  expenseId: exp.appId,
                                  reference: exp.reference || "",
                                  description: exp.description || "",
                                  fallbackSummary: {
                                    supplierName: vendor || exp.contactName || "",
                                    description: description || exp.description || "",
                                    amount: Number(exp.amount) || 0,
                                    date: exp.date || "",
                                    datePaid: exp.datePaid || "",
                                    status: exp.status || "",
                                    accountName: exp.accountName || "",
                                  },
                                });
                              }}
                              title="View bill details and attachments"
                              style={{
                                fontSize: "9.5px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                background: "#ffffff",
                                border: "1px solid #bfdbfe",
                                borderRadius: "4px",
                                cursor: "pointer",
                                color: "#1d4ed8",
                                whiteSpace: "nowrap",
                                flexShrink: 0,
                              }}
                            >
                              Details
                            </button>
                          )}
                          {!isPassThroughScreen && (
                            <button
                              type="button"
                              onClick={e => { e.stopPropagation(); setOutgoingsNewVendor({ exp }); }}
                              title="Create new vendor for this expense"
                              style={{
                                fontSize: "9.5px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                background: "#f8fafc",
                                border: "1px solid #cbd5e1",
                                borderRadius: "4px",
                                cursor: "pointer",
                                color: "#475569",
                                whiteSpace: "nowrap",
                                flexShrink: 0,
                              }}
                            >
                              + Vendor
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {!noClient && (outgoingsLoading || (!outgoingsData && !outgoingsError)) && !outgoingsData && (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 16px", marginBottom: "12px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", color: "#1e40af", fontSize: "13px", fontWeight: 600 }}>
              <Spinner size={14} color="#2563eb" />
              <span>Loading {isPassThroughScreen ? "pass-through costs and confirmed jobs" : "contractor costs"} for {effectiveClientName || "client"}...</span>
            </div>
            {isPassThroughScreen ? <PmaInvoicesTableSkeleton /> : <PmaOutgoingsTableSkeleton />}
          </div>
        )}

        {!noClient && !outgoingsLoading && !outgoingsData && outgoingsError && (
          <div style={{ background: "#fff", border: "1px solid #fecaca", borderRadius: "10px", padding: "24px", textAlign: "center", marginBottom: "16px" }}>
            <div style={{ fontSize: "14px", fontWeight: 600, color: "#b91c1c", marginBottom: "8px" }}>
              {outgoingsError || "Unable to load contractor expenses data."}
            </div>
            <button
              type="button"
              onClick={() => {
                if (effectiveClientObj?.clientId) {
                  loadOutgoings(effectiveClientObj, true);
                }
              }}
              style={{
                padding: "7px 16px",
                backgroundColor: "#0047AB",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: "pointer"
              }}
            >
              ↻ Retry loading expenses
            </button>
          </div>
        )}

        {!noClient && !outgoingsLoading && outgoingsData && (!isPassThroughScreen && !isPassThroughClient || isModalOverlay) && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "14px", borderBottom: (!isPassThroughScreen && !isPassThroughClient) ? "1px solid #e0e0e0" : "none" }}>
              {!isPassThroughScreen && !isPassThroughClient ? (
                <div style={{ display: "flex", gap: "8px" }}>
                  <a
                    href={`/pma?nav=outgoings&subtab=contractors${outgoingsClient?.clientName ? `&client=${encodeURIComponent(outgoingsClient.clientName)}` : ""}`}
                    onClick={(e) => {
                      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                        e.preventDefault();
                        setVendorsSubTab("contractors");
                      }
                    }}
                    style={{
                      padding: "8px 16px", background: "none", border: "none",
                      borderBottom: effectiveSubTab === "contractors" ? "2px solid #0066cc" : "2px solid transparent",
                      color: effectiveSubTab === "contractors" ? "#0066cc" : "#666",
                      fontWeight: effectiveSubTab === "contractors" ? "700" : "500", fontSize: "14px", cursor: "pointer",
                      textDecoration: "none", display: "inline-block", boxSizing: "border-box"
                    }}>
                    By month
                  </a>
                  <a
                    href={`/pma?nav=outgoings&subtab=directCosts${outgoingsClient?.clientName ? `&client=${encodeURIComponent(outgoingsClient.clientName)}` : ""}`}
                    onClick={(e) => {
                      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                        e.preventDefault();
                        setVendorsSubTab("directCosts");
                        if (!directCostsJobs && outgoingsClient) loadDirectCostsJobs(outgoingsClient, false);
                      }
                    }}
                    style={{
                      padding: "8px 16px", background: "none", border: "none",
                      borderBottom: effectiveSubTab === "directCosts" ? "2px solid #0066cc" : "2px solid transparent",
                      color: effectiveSubTab === "directCosts" ? "#0066cc" : "#666",
                      fontWeight: effectiveSubTab === "directCosts" ? "700" : "500", fontSize: "14px", cursor: "pointer",
                      textDecoration: "none", display: "inline-block", boxSizing: "border-box"
                    }}>
                    By job
                  </a>
                </div>
              ) : <div />}
              {isModalOverlay && outgoingsClient && (
                <div style={{ display: "flex", alignItems: "center", gap: "8px", paddingBottom: "6px" }}>
                  <button
                    className="triage-btn"
                    disabled={outgoingsLoading || directCostsLoading || contractorSaveStatus === "saving"}
                    onClick={() => {
                      loadOutgoings(outgoingsClient, true);
                      if (effectiveSubTab === "directCosts") {
                        loadDirectCostsJobs(outgoingsClient, directCostsShowAll, true);
                      }
                    }}
                    style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", display: "inline-flex", alignItems: "center", gap: "6px", opacity: (outgoingsLoading || directCostsLoading || contractorSaveStatus === "saving") ? 0.7 : 1 }}
                    title={isAdmin ? "Refresh expenses from live sheets" : "Refresh expenses"}
                  >
                    {(outgoingsLoading || directCostsLoading) ? <><Spinner size={12} color="#475569" /> Refreshing...</> : "↻ Refresh"}
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {!noClient && outgoingsData && effectiveSubTab === "contractors" && (
          <>
            <div
              ref={contractorSearchSectionRef}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "10px",
                marginBottom: "8px",
                scrollMarginTop: hasActiveSelection ? `${stickyHeaderTop + 8}px` : "10px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", flex: 1, minWidth: "260px" }}>
                <div style={{ position: "relative", width: "100%", maxWidth: "340px" }}>
                  <span style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", color: "#94a3b8", fontSize: "14px", pointerEvents: "none" }}>🔍</span>
                  <DeferredSearchInput
                    bare
                    resetKey={outgoingsClient?.clientId || outgoingsClient?.clientName || ""}
                    className="pma-outgoings-search-input"
                    type="text"
                    placeholder="Search vendors..."
                    value={contractorSearch}
                    onChange={e => setContractorSearch(e.target.value)}
                    onFocus={() => {
                      contractorSearchFocusedRef.current = true;
                      scrollSearchIntoViewOnMobile(contractorSearchSectionRef);
                    }}
                    onBlur={() => {
                      contractorSearchFocusedRef.current = false;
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
                <button
                  type="button"
                  onClick={() => setOutgoingsNewVendor({})}
                  style={{
                    padding: "7px 14px",
                    background: "#0066cc",
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: "600",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
                  }}
                >
                  <span style={{ fontSize: "14px", lineHeight: "1" }}>+</span> Add new vendor
                </button>
                {canEditContractors && (
                  <button
                    type="button"
                    onClick={() => setShowCategoriesModal(true)}
                    style={{
                      padding: "7px 12px",
                      background: "#ffffff",
                      color: "#334155",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.04)"
                    }}
                  >
                    Manage categories
                  </button>
                )}
                {contractorGrouping.hasCategories && (
                  <button
                    type="button"
                    onClick={toggleAllCategories}
                    style={{
                      padding: "7px 10px",
                      background: "#f8fafc",
                      color: "#475569",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {allCategoriesCollapsed ? "Expand all" : "Collapse all"}
                  </button>
                )}
                {contractorRelevanceInfo.unusedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowUnusedContractors((prev) => !prev)}
                    style={{
                      padding: "6px 11px",
                      background: showUnusedContractors ? "#eff6ff" : "#ffffff",
                      color: showUnusedContractors ? "#1d4ed8" : "#475569",
                      border: `1px solid ${showUnusedContractors ? "#93c5fd" : "#cbd5e1"}`,
                      borderRadius: "999px",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {showUnusedContractors
                      ? `Hide unused (${contractorRelevanceInfo.unusedCount})`
                      : `Show unused (${contractorRelevanceInfo.unusedCount})`}
                  </button>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {canEditContractors && (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <div style={{ display: "inline-flex", border: "1px solid #cbd5e1", borderRadius: "6px", overflow: "hidden" }}>
                      <button
                        type="button"
                        onClick={handleContractorUndo}
                        disabled={contractorUndoStack.length === 0}
                        style={{
                          background: contractorUndoStack.length > 0 ? "#ffffff" : "#f1f5f9",
                          border: "none",
                          padding: "5px 9px",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: contractorUndoStack.length > 0 ? "#1e293b" : "#94a3b8",
                          cursor: contractorUndoStack.length > 0 ? "pointer" : "not-allowed",
                          borderRight: "1px solid #cbd5e1",
                        }}
                        title="Undo (Ctrl+Z)"
                      >
                        ↶ Undo
                      </button>
                      <button
                        type="button"
                        onClick={handleContractorRedo}
                        disabled={contractorRedoStack.length === 0}
                        style={{
                          background: contractorRedoStack.length > 0 ? "#ffffff" : "#f1f5f9",
                          border: "none",
                          padding: "5px 9px",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: contractorRedoStack.length > 0 ? "#1e293b" : "#94a3b8",
                          cursor: contractorRedoStack.length > 0 ? "pointer" : "not-allowed",
                        }}
                        title="Redo (Ctrl+Y)"
                      >
                        ↷ Redo
                      </button>
                    </div>
                    {contractorSaveStatus === "saving" && (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#64748b" }}>
                        <Spinner size={12} color="#0047AB" />
                        <span>Saving changes...</span>
                      </span>
                    )}
                    {contractorSaveStatus === "saved" && (
                      <span style={{ fontSize: "12px", color: "#16a34a", fontWeight: 600 }}>
                        ✓ All changes saved
                      </span>
                    )}
                    {contractorSaveStatus === "error" && (
                      <button
                        type="button"
                        onClick={triggerContractorBatchSave}
                        style={{
                          background: "#fee2e2",
                          border: "1px solid #fca5a5",
                          color: "#dc2626",
                          borderRadius: "6px",
                          padding: "4px 8px",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Retry save
                      </button>
                    )}
                  </div>
                )}
                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "3px 6px" }}>
                  <button
                    type="button"
                    onClick={() => shiftOutgoingsMonths(-3)}
                    disabled={!canScrollMonthsBack}
                    title="Back 3 months"
                    aria-label="Back 3 months"
                    style={{
                      padding: "3px 8px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "4px",
                      fontSize: "12px",
                      fontWeight: "600",
                      color: canScrollMonthsBack ? "#334155" : "#94a3b8",
                      cursor: canScrollMonthsBack ? "pointer" : "not-allowed",
                      opacity: canScrollMonthsBack ? 1 : 0.4,
                    }}
                  >
                    «
                  </button>
                  <button
                    type="button"
                    onClick={() => shiftOutgoingsMonths(-1)}
                    disabled={!canScrollMonthsBack}
                    title="Previous month"
                    aria-label="Previous month"
                    style={{
                      padding: "3px 9px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "4px",
                      fontSize: "12px",
                      fontWeight: "600",
                      color: canScrollMonthsBack ? "#334155" : "#94a3b8",
                      cursor: canScrollMonthsBack ? "pointer" : "not-allowed",
                      opacity: canScrollMonthsBack ? 1 : 0.4,
                    }}
                  >
                    ‹
                  </button>
                  <span style={{ fontSize: "12.5px", fontWeight: "600", color: "#334155", minWidth: "130px", textAlign: "center", padding: "0 4px" }}>
                    {visibleMonthRangeLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => shiftOutgoingsMonths(1)}
                    disabled={!canScrollMonthsForward}
                    title="Next month"
                    aria-label="Next month"
                    style={{
                      padding: "3px 9px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "4px",
                      fontSize: "12px",
                      fontWeight: "600",
                      color: canScrollMonthsForward ? "#334155" : "#94a3b8",
                      cursor: canScrollMonthsForward ? "pointer" : "not-allowed",
                      opacity: canScrollMonthsForward ? 1 : 0.4,
                    }}
                  >
                    ›
                  </button>
                  <button
                    type="button"
                    onClick={() => shiftOutgoingsMonths(3)}
                    disabled={!canScrollMonthsForward}
                    title="Forward 3 months"
                    aria-label="Forward 3 months"
                    style={{
                      padding: "3px 8px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "4px",
                      fontSize: "12px",
                      fontWeight: "600",
                      color: canScrollMonthsForward ? "#334155" : "#94a3b8",
                      cursor: canScrollMonthsForward ? "pointer" : "not-allowed",
                      opacity: canScrollMonthsForward ? 1 : 0.4,
                    }}
                  >
                    »
                  </button>
                </div>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "8px",
                marginBottom: "8px",
                padding: "4px 2px",
                fontSize: "11px",
                color: "#475569",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                {(outgoingsData?.isNotesMode === false || hasAnyCellValueOnly
                  ? [...CONTRACTOR_STATUS_LEGEND, CONTRACTOR_STATUS_VALUE_ONLY]
                  : CONTRACTOR_STATUS_LEGEND
                ).map((item) => (
                  <span key={item.label} style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "#475569" }}>
                    <span
                      style={{
                        width: "9px",
                        height: "9px",
                        borderRadius: "2px",
                        background: item.bg,
                        border: `1px solid ${item.border}`,
                        display: "inline-block",
                        flexShrink: 0,
                      }}
                    />
                    <span>{item.label}</span>
                  </span>
                ))}
                {isAdmin && outgoingsData?.contractorsMethod && (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      fontSize: "10.5px",
                      fontWeight: 600,
                      padding: "1px 7px",
                      borderRadius: "999px",
                      background: outgoingsData.isNotesMode === false ? "#eef2ff" : "#f1f5f9",
                      border: `1px solid ${outgoingsData.isNotesMode === false ? "#c7d2fe" : "#cbd5e1"}`,
                      color: outgoingsData.isNotesMode === false ? "#3730a3" : "#475569",
                    }}
                    title="Active cashflow contractors method configured in KeyInfo"
                  >
                    {outgoingsData.isNotesMode === false ? "Cell values mode" : "Notes metadata mode"}
                  </span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {copiedContractorCell && (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      background: "#f0fdf4",
                      border: "1px solid #bbf7d0",
                      color: "#166534",
                      padding: "2px 8px",
                      borderRadius: "4px",
                      fontWeight: 600,
                    }}
                  >
                    <span>
                      Copied: {copiedContractorCell.formattedAmount}{copiedContractorCell.topNote ? " (with note)" : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => setCopiedContractorCell(null)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#166534",
                        cursor: "pointer",
                        padding: 0,
                        fontSize: "12px",
                        lineHeight: 1,
                      }}
                      title="Clear copied indicator"
                    >
                      ×
                    </button>
                  </span>
                )}
                {canEditContractors && (
                  <div ref={gridHelpRef} style={{ position: "relative", display: "inline-flex" }}>
                    <button
                      type="button"
                      onClick={(e) => {
                        if (gridHelpPopover) {
                          setGridHelpPopover(null);
                          return;
                        }
                        const rect = e.currentTarget.getBoundingClientRect();
                        const cb = e.currentTarget.closest(".pma-assign-overlay-backdrop");
                        const cbRect = cb
                          ? cb.getBoundingClientRect()
                          : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
                        const popW = Math.min(300, Math.max(220, cbRect.width - 24));
                        const estH = 215;
                        const desiredLeft = rect.right - popW;
                        const clampedLeft = Math.min(
                          Math.max(cbRect.left + 12, desiredLeft),
                          cbRect.left + cbRect.width - popW - 12
                        );
                        const fitsBelow = rect.bottom + 6 + estH <= cbRect.top + cbRect.height - 8;
                        const clampedTop = fitsBelow
                          ? rect.bottom + 6
                          : Math.max(cbRect.top + 12, rect.top - estH - 6);
                        setGridHelpPopover({
                          left: clampedLeft - cbRect.left,
                          top: clampedTop - cbRect.top,
                          width: popW,
                        });
                      }}
                      aria-expanded={Boolean(gridHelpPopover)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        border: `1px solid ${gridHelpPopover ? "#93c5fd" : "#cbd5e1"}`,
                        background: gridHelpPopover ? "#eff6ff" : "#ffffff",
                        color: gridHelpPopover ? "#1d4ed8" : "#475569",
                        fontSize: "11px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: "13px", height: "13px", borderRadius: "50%", background: "#e2e8f0", color: "#334155", fontSize: "9.5px", fontWeight: 700 }}>?</span>
                      <span>Shortcuts</span>
                    </button>
                    {gridHelpPopover && (
                      <div
                        style={{
                          position: "fixed",
                          left: `${gridHelpPopover.left}px`,
                          top: `${gridHelpPopover.top}px`,
                          width: `${gridHelpPopover.width}px`,
                          maxWidth: "calc(100vw - 24px)",
                          boxSizing: "border-box",
                          zIndex: 3050,
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "8px",
                          boxShadow: "0 12px 28px -6px rgba(15, 23, 42, 0.18), 0 4px 10px -2px rgba(15, 23, 42, 0.08)",
                          padding: "10px 12px",
                          color: "#334155",
                          fontSize: "11.5px",
                          lineHeight: 1.45,
                        }}
                      >
                        <div style={{ fontWeight: 700, fontSize: "12px", color: "#0f172a", marginBottom: "6px" }}>
                          Grid shortcuts
                        </div>
                        <ul style={{ margin: 0, paddingLeft: "15px", display: "flex", flexDirection: "column", gap: "4px" }}>
                          <li>Click an entry to select and navigate with arrow keys.</li>
                          <li>Type a number, double-click, or press Enter to edit.</li>
                          <li>Use Ctrl+C / Ctrl+V or right-click to copy amounts as placeholder entries.</li>
                          <li>Drag the selection corner handle along a row or column to fill.</li>
                          <li>Use Ctrl+Z / Ctrl+Y to undo or redo edits.</li>
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div
              ref={contractorTableScrollRef}
              className="pma-outgoings-table-wrap"
              style={{
                "--outgoings-sticky-top": `${stickyHeaderTop}px`,
                borderRadius: "8px",
                border: "1px solid #e0e0e0",
                position: "relative",
                background: "#ffffff",
              }}
            >
              <table className="pma-outgoings-table" style={{ borderCollapse: "separate", borderSpacing: 0, userSelect: contractorDragRange ? "none" : undefined }}>
                <colgroup>
                  <col className="pma-outgoings-col-contractor" />
                  {visibleMonths.map(m => <col key={m.colLetter} className="pma-outgoings-col-month" />)}
                </colgroup>
                <thead>
                  <tr>
                    <th className="pma-outgoings-th-contractor" style={{ padding: "9px 12px", background: "#f5f6fa", borderBottom: "2px solid #ddd", borderRight: "1px solid #e0e0e0", borderTopLeftRadius: "7px", boxShadow: "0 1px 0 #cbd5e1", fontSize: "12px", fontWeight: "700", textAlign: "left" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                        <span>Contractor</span>
                      </div>
                    </th>
                    {visibleMonths.map((m, monthIdx) => {
                      const isCurr = isCurrentMonth(m.isoMonth || m.label);
                      return (
                        <th key={m.colLetter} className="pma-outgoings-th-month" style={{ padding: "9px 8px", background: isCurr ? "#e8f0fe" : "#f5f6fa", borderBottom: "2px solid #ddd", borderRight: monthIdx === visibleMonths.length - 1 ? "none" : "1px solid #e0e0e0", borderTopRightRadius: monthIdx === visibleMonths.length - 1 ? "7px" : undefined, boxShadow: "0 1px 0 #cbd5e1", fontSize: "12px", fontWeight: "700", textAlign: "center", color: isCurr ? "#1a56db" : "#444" }}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "4px" }}>
                            <span style={{ flex: 1, textAlign: "center" }}>
                              {fmtMonthLabel(m.isoMonth || m.label)}
                            </span>
                          </div>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {(() => {
                    const renderContractorRow = (contractor, rowIdx) => {
                      const itemUuid = contractor.outgoingItemUuid || "";
                      const cKey = itemUuid ? `uuid:${itemUuid}` : `row:${contractor.sheetRow}`;
                      const rel = contractorRelevanceInfo.byKey.get(cKey) || contractorRelevanceInfo.byKey.get(`name:${normalizeOutgoingMatchName(contractor.name)}`);
                      const isUnusedRow = Boolean(rel && !rel.isRelevant);
                      const isTogglingThis = togglingContractorVisKey === cKey;
                      const canDragThisItem = Boolean(canDragContractors && itemUuid);
                      const isDraggingThisItem =
                        contractorRowDrag?.kind === "contractor" && contractorRowDrag.id === itemUuid;
                      const isItemDropTarget =
                        contractorRowDrag?.kind === "contractor" &&
                        contractorRowDrag.id !== itemUuid &&
                        contractorRowDrag.overKind === "contractor" &&
                        contractorRowDrag.overId === itemUuid;
                      const dropItemBefore = isItemDropTarget && contractorRowDrag.position === "before";
                      const dropItemAfter = isItemDropTarget && contractorRowDrag.position === "after";
                      const itemDropBoxShadow = dropItemBefore
                        ? "inset 0 2.5px 0 #2563eb"
                        : dropItemAfter
                          ? "inset 0 -2.5px 0 #2563eb"
                          : undefined;
                      const isRecentlyMoved = Boolean(itemUuid && recentlyMovedId === itemUuid);
                      const rowBg = isDraggingThisItem
                        ? "#eff6ff"
                        : isRecentlyMoved
                          ? "#dbeafe"
                          : rowIdx % 2 === 0
                            ? "#fff"
                            : "#fafbfd";

                      return (
                      <tr
                        key={itemUuid || contractor.sheetRow || rowIdx}
                        draggable={canDragThisItem}
                        onDragStart={(e) => {
                          if (!canDragThisItem || contractorDragArmedKeyRef.current !== `item:${itemUuid}` || contractorDragRange) {
                            e.preventDefault();
                            return;
                          }
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", itemUuid);
                          const dragPayload = {
                            kind: "contractor",
                            id: itemUuid,
                            categoryName: resolveContractorCategoryName(contractor),
                            overKind: null,
                            overId: null,
                            position: null,
                          };
                          contractorRowDragRef.current = dragPayload;
                          setContractorRowDrag(dragPayload);
                        }}
                        onDragOver={(e) => {
                          const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                          if (!canDragThisItem || activeDrag?.kind !== "contractor" || activeDrag.id === itemUuid) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          const rect = e.currentTarget.getBoundingClientRect();
                          const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                          if (
                            activeDrag.overKind !== "contractor" ||
                            activeDrag.overId !== itemUuid ||
                            activeDrag.position !== pos
                          ) {
                            const updatedDrag = { ...activeDrag, overKind: "contractor", overId: itemUuid, position: pos };
                            contractorRowDragRef.current = updatedDrag;
                            setContractorRowDrag(updatedDrag);
                          }
                        }}
                        onDrop={(e) => {
                          const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                          if (!canDragThisItem || activeDrag?.kind !== "contractor" || activeDrag.id === itemUuid) return;
                          e.preventDefault();
                          contractorRowDragRef.current = null;
                          setContractorRowDrag(null);
                          contractorDragArmedKeyRef.current = null;
                          const rect = e.currentTarget.getBoundingClientRect();
                          const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                          handleReorderContractorDrag({
                            contractorUuid: activeDrag.id,
                            targetCategoryName: contractorGrouping.hasCategories ? resolveContractorCategoryName(contractor) : "",
                            beforeContractorUuid: pos === "before" ? itemUuid : "",
                            afterContractorUuid: pos === "after" ? itemUuid : "",
                          });
                        }}
                        onDragEnd={() => {
                          contractorRowDragRef.current = null;
                          setContractorRowDrag(null);
                          contractorDragArmedKeyRef.current = null;
                        }}
                        style={{
                          background: rowBg,
                          opacity: isDraggingThisItem ? 0.45 : 1,
                          boxShadow: itemDropBoxShadow,
                          transition: "background-color 0.35s ease",
                        }}
                      >
                        <td style={{ padding: "8px 12px", borderBottom: "1px solid #eee", borderRight: "1px solid #e0e0e0", fontSize: "12px", background: rowBg, position: "sticky", left: 0, zIndex: 10, verticalAlign: "top", boxShadow: itemDropBoxShadow, transition: "background-color 0.35s ease", opacity: isUnusedRow && !rel?.inboxMatched ? 0.85 : 1 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "6px", paddingLeft: contractorGrouping.hasCategories ? "10px" : 0 }}>
                            {canEditContractors && itemUuid && (
                              <span
                                data-testid={`pma-contractor-grip-${itemUuid}`}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  if (canDragThisItem) {
                                    contractorDragArmedKeyRef.current = `item:${itemUuid}`;
                                  }
                                }}
                                title={
                                  contractorSearch.trim()
                                    ? "Clear search to reorder"
                                    : contractorGrouping.hasCategories
                                      ? "Drag to reorder or move to another category"
                                      : "Drag to reorder contractor"
                                }
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  padding: "3px 2px",
                                  color: "#94a3b8",
                                  opacity: contractorSearch.trim() ? 0.35 : 1,
                                  cursor: contractorSearch.trim() ? "not-allowed" : "grab",
                                  flexShrink: 0,
                                  marginTop: "1px",
                                }}
                              >
                                <PmaDragGripIcon size={11} />
                              </span>
                            )}
                            <div
                              onClick={() => setEditingContractor({ ...contractor, categoryName: resolveContractorCategoryName(contractor) })}
                              title="Click to edit contractor information"
                            style={{
                              cursor: "pointer",
                              flex: 1,
                              minWidth: 0,
                              padding: "2px 4px",
                              margin: "-2px -4px",
                              borderRadius: "4px",
                              transition: "background-color 0.15s ease",
                            }}
                            onMouseEnter={e => { e.currentTarget.style.backgroundColor = "#eef2ff"; }}
                            onMouseLeave={e => { e.currentTarget.style.backgroundColor = "transparent"; }}
                          >
                            <div style={{ fontWeight: "600", color: isUnusedRow ? "#64748b" : "#1e293b", display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                              <span style={{ textDecoration: "underline", textDecorationStyle: "dotted", textDecorationColor: "#94a3b8", textUnderlineOffset: "3px" }}>
                                {contractor.name}
                              </span>
                              <span style={{ fontSize: "11px", color: "#3b82f6", opacity: 0.8 }} title="Edit contractor">✎</span>
                              {isUnusedRow && (
                                <span
                                  style={{
                                    fontSize: "10px",
                                    fontWeight: "600",
                                    color: rel?.inboxMatched ? "#1d4ed8" : "#64748b",
                                    background: rel?.inboxMatched ? "#eff6ff" : "#f1f5f9",
                                    border: `1px solid ${rel?.inboxMatched ? "#bfdbfe" : "#cbd5e1"}`,
                                    borderRadius: "999px",
                                    padding: "0px 6px",
                                  }}
                                >
                                  {rel?.inboxMatched ? "Matched" : "Unused"}
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: "10px", color: "#64748b", marginTop: "2px" }}>
                              VAT:{contractor.vatFlag || "Yes"} · Inv:{contractor.invTiming || "Next"} · Pay:{contractor.payTiming || "Next"} · Del:{contractor.deliveryPct || "100%"}
                            </div>
                          </div>
                          <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0, marginLeft: "4px" }}>
                            {canEditContractors && rel?.canPin && windowFyInfo.primaryFyStartYm && (
                              <button
                                type="button"
                                disabled={Boolean(togglingContractorVisKey)}
                                onClick={() => handleSetContractorFyVisibility([contractor], "pinned")}
                                title="Keep visible in this window"
                                style={{
                                  background: "#eff6ff",
                                  border: "1px solid #bfdbfe",
                                  borderRadius: "4px",
                                  cursor: togglingContractorVisKey ? "wait" : "pointer",
                                  color: "#1d4ed8",
                                  fontSize: "10.5px",
                                  fontWeight: "600",
                                  padding: "2px 6px",
                                }}
                              >
                                {isTogglingThis ? "..." : "Pin"}
                              </button>
                            )}
                            {canEditContractors && rel?.canHide && windowFyInfo.primaryFyStartYm && (
                              <button
                                type="button"
                                disabled={Boolean(togglingContractorVisKey)}
                                onClick={() => handleSetContractorFyVisibility([contractor], "hidden")}
                                title="Hide unused contractor from this window"
                                style={{
                                  background: "#f8fafc",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "4px",
                                  cursor: togglingContractorVisKey ? "wait" : "pointer",
                                  color: "#475569",
                                  fontSize: "10.5px",
                                  fontWeight: "600",
                                  padding: "2px 6px",
                                }}
                              >
                                {isTogglingThis ? "..." : "Hide"}
                              </button>
                            )}
                            <button
                              onClick={() => {
                                const curM = visibleMonths.find(m => isCurrentMonth(m.label)) || visibleMonths[3] || visibleMonths[0];
                                if (curM) setOutgoingsEstimate({ contractor, colLetter: curM.colLetter, monthLabel: curM.label });
                              }}
                              title="Add estimate"
                              style={{ background: "none", border: "1px solid #ddd", borderRadius: "4px", cursor: "pointer", color: "#888", fontSize: "16px", padding: "0 5px", lineHeight: "18px" }}>+</button>
                          </div>
                        </div>
                      </td>
                      {visibleMonths.map((m, monthIdx) => {
                        const cellInfo = analyzeContractorCell(contractor, m.colLetter);
                        const { cell, realBlocks, blocksTotal, cellValue, hasCellValueOnly, hasValueNoteMismatch, total, hasSyncedBills, hasPlaceholders, hasCommissionBlocks, hasPaidBlocks } = cellInfo;
                        const isEmpty = realBlocks.length === 0 && !hasCellValueOnly;
                        const isTarget = selectedInboxAppIds.size > 0 || !!outgoingsPlacing;
                        const isCurr = isCurrentMonth(m.isoMonth || m.label);

                        const isActive = !isTarget && activeContractorCell?.sheetRow === contractor.sheetRow && activeContractorCell?.colLetter === m.colLetter;
                        const isInlineEditing = !isTarget && inlineEditCell?.sheetRow === contractor.sheetRow && inlineEditCell?.colLetter === m.colLetter;
                        const isCopied = copiedContractorCell?.sheetRow === contractor.sheetRow && copiedContractorCell?.colLetter === m.colLetter;
                        const canOverwrite = canEditContractors && !hasSyncedBills && !hasPaidBlocks && !hasCommissionBlocks;

                        const isDragTarget = Boolean(
                          contractorDragRange &&
                          (
                            (contractorDragRange.axis === "row" &&
                              rowIdx === contractorDragRange.startRowIdx &&
                              monthIdx >= Math.min(contractorDragRange.startMonthIdx, contractorDragRange.endMonthIdx) &&
                              monthIdx <= Math.max(contractorDragRange.startMonthIdx, contractorDragRange.endMonthIdx)) ||
                            (contractorDragRange.axis === "col" &&
                              monthIdx === contractorDragRange.startMonthIdx &&
                              rowIdx >= Math.min(contractorDragRange.startRowIdx, contractorDragRange.endRowIdx) &&
                              rowIdx <= Math.max(contractorDragRange.startRowIdx, contractorDragRange.endRowIdx))
                          )
                        );
                        const isDragSource = Boolean(
                          contractorDragRange &&
                          rowIdx === contractorDragRange.startRowIdx &&
                          monthIdx === contractorDragRange.startMonthIdx
                        );

                        const handleCellClick = async () => {
                          setContractorContextMenu(null);
                          const toPlace = selectedInboxAppIds.size > 0
                            ? displayedInbox.filter(e => selectedInboxAppIds.has(e.appId))
                            : (outgoingsPlacingRef.current ? [outgoingsPlacingRef.current] : []);

                          if (toPlace.length > 0) {
                            const contrWords = contractor.name.toLowerCase().replace(/[()]/g, " ").split(/\s+/).filter(w => w.length > 3);
                            const anyMismatch = toPlace.some(exp => {
                              const expDesc = ((exp.contactName || "") + " " + (exp.description || "") + " " + (exp.accountName || "")).toLowerCase();
                              return !contrWords.some(w => expDesc.includes(w));
                            });
                            if (anyMismatch) {
                              setVendorMismatchPrompt({
                                contractor,
                                colLetter: m.colLetter,
                                monthLabel: m.label,
                                toPlace,
                                cell,
                                realBlocks,
                              });
                              return;
                            }
                            await executeContractorCellPlacement(contractor, m.colLetter, toPlace, cell, realBlocks);
                          } else {
                            setActiveContractorCell({ sheetRow: contractor.sheetRow, colLetter: m.colLetter });
                          }
                        };

                        const handleCellDoubleClick = () => {
                          if (isTarget) return;
                          setContractorContextMenu(null);
                          setActiveContractorCell({ sheetRow: contractor.sheetRow, colLetter: m.colLetter });
                          setOutgoingsEditCell({ contractor, colLetter: m.colLetter, monthLabel: m.label, topNote: cell.topNote || "" });
                        };

                        let baseBg = isTarget ? "#f0f4ff" : isCurr && !isEmpty ? "#f0f8f0" : isEmpty ? "transparent" : "#f8fff8";
                        if (isDragTarget && !isDragSource) {
                          baseBg = canOverwrite ? "#dbeafe" : "#f1f5f9";
                        } else if (isActive) {
                          baseBg = "#eff6ff";
                        }

                        let cellBoxShadow = "none";
                        if (isActive) {
                          cellBoxShadow = "inset 0 0 0 2px #0066cc";
                        } else if (isDragTarget) {
                          cellBoxShadow = canOverwrite ? "inset 0 0 0 1.5px #3b82f6" : "inset 0 0 0 1px #94a3b8";
                        } else if (isCopied) {
                          cellBoxShadow = "inset 0 0 0 2px dashed #16a34a";
                        }

                        return (
                          <td
                            key={m.colLetter}
                            data-contractor-row-idx={rowIdx}
                            data-contractor-month-idx={monthIdx}
                            data-outgoings-active={isActive ? "true" : undefined}
                            onClick={handleCellClick}
                            onDoubleClick={handleCellDoubleClick}
                            onContextMenu={(e) => {
                              if (!canEditContractors || isTarget) return;
                              e.preventDefault();
                              setActiveContractorCell({ sheetRow: contractor.sheetRow, colLetter: m.colLetter });
                              const menuW = 230;
                              const menuH = 210;
                              const x = typeof window !== "undefined" ? Math.min(e.clientX, window.innerWidth - menuW - 8) : e.clientX;
                              const y = typeof window !== "undefined" ? Math.min(e.clientY, window.innerHeight - menuH - 8) : e.clientY;
                              setContractorContextMenu({
                                x,
                                y,
                                sheetRow: contractor.sheetRow,
                                colLetter: m.colLetter,
                                rowIdx,
                                monthIdx,
                                monthLabel: m.label,
                                contractor,
                                cell,
                                total,
                                canOverwrite,
                                hasSyncedBills,
                                hasPaidBlocks,
                                hasPlaceholders,
                                hasCellValueOnly,
                                hasValueNoteMismatch,
                                cellValue,
                                blocksTotal,
                                syncedBills: cellInfo.syncedBills || [],
                              });
                            }}
                            style={{
                              padding: "5px 6px", borderBottom: "1px solid #eee", borderRight: monthIdx === visibleMonths.length - 1 ? "none" : "1px solid #e0e0e0", verticalAlign: "top",
                              cursor: isTarget ? "pointer" : "cell", minHeight: "48px", position: "relative",
                              background: baseBg,
                              boxShadow: cellBoxShadow,
                              outline: isTarget ? "2px dashed #1a56db" : "none", outlineOffset: "-2px",
                              userSelect: "none",
                            }}
                            onMouseEnter={e => {
                              if (!isActive && !isDragTarget) e.currentTarget.style.background = "#f0f4ff";
                            }}
                            onMouseLeave={e => {
                              if (!isActive && !isDragTarget) {
                                e.currentTarget.style.background = isTarget ? "#f0f4ff" : isCurr && !isEmpty ? "#f0f8f0" : isEmpty ? "transparent" : "#f8fff8";
                              }
                            }}
                            title={
                              isTarget
                                ? "Click to allocate selected expense"
                                : hasSyncedBills || hasPaidBlocks || hasCommissionBlocks
                                  ? hasCommissionBlocks
                                    ? "Contains managed commission entries · Double-click to view or add another expense"
                                    : "Contains synced or paid bills · Click to select, double-click to view details, Ctrl+C to copy amount, or drag corner handle to copy as placeholder"
                                  : "Click to select · Type a number to edit inline · Double-click for details · Ctrl+C/V or drag corner handle to fill"
                            }
                          >
                            <CellNoteIndicator note={cell.topNote} />
                            {savingContractorCellKey === `${contractor.sheetRow}-${m.colLetter}` && (
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "10px", color: "#2563eb", fontWeight: 600, marginBottom: "2px" }}>
                                <Spinner size={10} color="#2563eb" /> Saving...
                              </div>
                            )}
                            {isInlineEditing ? (
                              <input
                                key={`outgoings-edit-${contractor.outgoingItemUuid || contractor.sheetRow}-${m.isoMonth || m.monthKey || m.colLetter}`}
                                data-pma-sum-ignore="true"
                                type="text"
                                inputMode="decimal"
                                autoFocus
                                value={inlineEditValue}
                                onMouseDown={() => {
                                  if (inlineEditCellRef.current) {
                                    inlineEditCellRef.current = { ...inlineEditCellRef.current, quickEntry: false };
                                  }
                                  setInlineEditCell((prev) => prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev);
                                }}
                                onFocus={(e) => {
                                  if (inlineEditCell?.caretAtEnd) {
                                    const len = e.target.value.length;
                                    try { e.target.setSelectionRange(len, len); } catch { }
                                  } else if (inlineEditCell?.selectAllOnOpen || e.target.value.length > 1) {
                                    e.target.select();
                                  }
                                }}
                                onChange={(e) => {
                                  inlineEditValueRef.current = e.target.value;
                                  setInlineEditValue(e.target.value);
                                }}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.key === "F2") {
                                    e.preventDefault();
                                    if (inlineEditCellRef.current) {
                                      inlineEditCellRef.current = { ...inlineEditCellRef.current, quickEntry: false };
                                    }
                                    setInlineEditCell((prev) => prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev);
                                    return;
                                  }
                                  const navAction = resolveSpreadsheetKeyAction(e, {
                                    quickEntryMode: Boolean(inlineEditCellRef.current?.quickEntry ?? inlineEditCell?.quickEntry),
                                    allowVertical: true,
                                    allowTab: true,
                                  });
                                  if (!navAction) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  if (navAction.action === "cancel") {
                                    inlineEditCancelledRef.current = true;
                                    inlineEditCellRef.current = null;
                                    setInlineEditCell(null);
                                    return;
                                  }
                                  commitInlineContractorEdit(navAction.dir);
                                }}
                                onBlur={() => commitInlineContractorEdit(null)}
                                placeholder="0.00"
                                style={{
                                  width: "100%",
                                  boxSizing: "border-box",
                                  padding: "4px 6px",
                                  fontSize: "12px",
                                  fontWeight: "700",
                                  color: "#0f172a",
                                  background: "#ffffff",
                                  border: "1.5px solid #2563eb",
                                  borderRadius: "4px",
                                  outline: "none",
                                  textAlign: "right",
                                }}
                              />
                            ) : !isEmpty ? (
                              hasCellValueOnly ? (() => {
                                const valueOnlyTitle = isAdmin
                                  ? `Outgoings cell value (£${cellValue.toLocaleString("en-GB", { minimumFractionDigits: 2 })}) with no metadata note · Type to edit inline or double-click to itemise`
                                  : "Entered as a total without itemised expenses · Type to edit or double-click to itemise";
                                return (
                                  <>
                                    <div style={{ fontWeight: "700", fontSize: "12px", lineHeight: 1.25, color: "#1a56db", marginBottom: "3px" }}>
                                      {`${cellValue < 0 ? "-" : ""}£${Math.abs(cellValue).toLocaleString("en-GB", { minimumFractionDigits: 2 })}`}
                                    </div>
                                    <div
                                      title={valueOnlyTitle}
                                      style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "3px",
                                        maxWidth: "100%",
                                        fontSize: "10px",
                                        fontWeight: 600,
                                        lineHeight: 1.35,
                                        background: CONTRACTOR_STATUS_VALUE_ONLY.bg,
                                        border: `1px solid ${CONTRACTOR_STATUS_VALUE_ONLY.border}`,
                                        borderRadius: "3px",
                                        padding: "1px 5px",
                                        color: CONTRACTOR_STATUS_VALUE_ONLY.text,
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                      }}
                                    >
                                      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>Value only</span>
                                    </div>
                                  </>
                                );
                              })() : realBlocks.length === 1 ? (() => {
                                const b = realBlocks[0];
                                const sc = getBlockChipColour(b);
                                const isSplit = isBlockSplitAcrossMonths(b, contractor, m.colLetter, outgoingsData?.months);
                                const statusLabel = getBlockStatusLabel(b);
                                const fullTooltip = `${formatCompactChipAmount(b.amount)} · ${b.status || statusLabel}${b.description ? ` · ${b.description}` : ""}${isSplit ? " (split)" : ""}`;
                                const mismatchTooltip = isAdmin
                                  ? `Amount mismatch: Outgoings cell value is £${cellValue.toLocaleString("en-GB", { minimumFractionDigits: 2 })} while metadata note totals £${blocksTotal.toLocaleString("en-GB", { minimumFractionDigits: 2 })}. Double-click to reconcile.`
                                  : `Amount mismatch: Forecast total is £${cellValue.toLocaleString("en-GB", { minimumFractionDigits: 2 })} while itemised entries total £${blocksTotal.toLocaleString("en-GB", { minimumFractionDigits: 2 })}. Double-click to reconcile.`;
                                return (
                                  <>
                                    <div style={{ fontWeight: "700", fontSize: "12px", lineHeight: 1.25, color: "#1a56db", marginBottom: "3px" }}>
                                      £{total.toLocaleString("en-GB", { minimumFractionDigits: 2 })}
                                    </div>
                                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "3px" }}>
                                      <div
                                        title={fullTooltip}
                                        style={{
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "3px",
                                          maxWidth: "100%",
                                          fontSize: "10px",
                                          fontWeight: 600,
                                          lineHeight: 1.35,
                                          background: sc.bg,
                                          border: `1px solid ${sc.border}`,
                                          borderRadius: "3px",
                                          padding: "1px 5px",
                                          color: sc.text,
                                          whiteSpace: "nowrap",
                                          overflow: "hidden",
                                          textOverflow: "ellipsis",
                                        }}
                                      >
                                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{statusLabel}</span>
                                        {isSplit && (
                                          <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.85 }} aria-label="Split across months">
                                            <path d="M10 3h3v3" />
                                            <path d="M10 13h3v-3" />
                                            <path d="M3 8h4l3-4h3" />
                                            <path d="M7 8l3 4h3" />
                                          </svg>
                                        )}
                                      </div>
                                      {hasValueNoteMismatch && (
                                        <span
                                          title={mismatchTooltip}
                                          style={{
                                            display: "inline-flex",
                                            alignItems: "center",
                                            fontSize: "9.5px",
                                            fontWeight: 700,
                                            lineHeight: 1.35,
                                            background: "#fef3c7",
                                            border: "1px solid #f59e0b",
                                            borderRadius: "3px",
                                            padding: "1px 4px",
                                            color: "#92400e",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          {isAdmin ? `Cell: ${formatCompactChipAmount(cellValue)}` : `Total: ${formatCompactChipAmount(cellValue)}`}
                                        </span>
                                      )}
                                    </div>
                                  </>
                                );
                              })() : (() => {
                                const visibleBlocks = realBlocks.length > 4 ? realBlocks.slice(0, 3) : realBlocks;
                                const hiddenBlocks = realBlocks.length > 4 ? realBlocks.slice(3) : [];
                                const hiddenCount = hiddenBlocks.length;
                                const hiddenSummary = hiddenBlocks
                                  .slice(0, 3)
                                  .map(hb => `${formatCompactChipAmount(hb.amount)} (${getBlockStatusLabel(hb)})`)
                                  .join(", ") + (hiddenBlocks.length > 3 ? ", ..." : "");
                                const mismatchTooltip = isAdmin
                                  ? `Amount mismatch: Outgoings cell value is £${cellValue.toLocaleString("en-GB", { minimumFractionDigits: 2 })} while metadata note totals £${blocksTotal.toLocaleString("en-GB", { minimumFractionDigits: 2 })}. Double-click to reconcile.`
                                  : `Amount mismatch: Forecast total is £${cellValue.toLocaleString("en-GB", { minimumFractionDigits: 2 })} while itemised entries total £${blocksTotal.toLocaleString("en-GB", { minimumFractionDigits: 2 })}. Double-click to reconcile.`;
                                return (
                                  <>
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", marginBottom: "3px" }}>
                                      <span style={{ fontWeight: "700", fontSize: "12px", lineHeight: 1.25, color: "#1a56db" }}>
                                        £{total.toLocaleString("en-GB", { minimumFractionDigits: 2 })}
                                      </span>
                                      {hasValueNoteMismatch && (
                                        <span
                                          title={mismatchTooltip}
                                          style={{
                                            fontSize: "9.5px",
                                            fontWeight: 700,
                                            lineHeight: 1.35,
                                            background: "#fef3c7",
                                            border: "1px solid #f59e0b",
                                            borderRadius: "3px",
                                            padding: "0 4px",
                                            color: "#92400e",
                                            whiteSpace: "nowrap",
                                            flexShrink: 0,
                                          }}
                                        >
                                          {isAdmin ? `Cell: ${formatCompactChipAmount(cellValue)}` : `Total: ${formatCompactChipAmount(cellValue)}`}
                                        </span>
                                      )}
                                      {realBlocks.length > 4 && (
                                        <span
                                          style={{
                                            fontSize: "9.5px",
                                            fontWeight: 600,
                                            color: "#64748b",
                                            background: "#f1f5f9",
                                            borderRadius: "999px",
                                            padding: "0 5px",
                                            lineHeight: 1.4,
                                            flexShrink: 0,
                                          }}
                                          title={`${realBlocks.length} items in this month`}
                                        >
                                          {realBlocks.length}
                                        </span>
                                      )}
                                    </div>
                                    <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "3px" }}>
                                      {visibleBlocks.map((b, bi) => {
                                        const sc = getBlockChipColour(b);
                                        const isSplit = isBlockSplitAcrossMonths(b, contractor, m.colLetter, outgoingsData?.months);
                                        const statusLabel = getBlockStatusLabel(b);
                                        const chipTooltip = `${formatCompactChipAmount(b.amount)} · ${b.status || statusLabel}${b.description ? ` · ${b.description}` : ""}${isSplit ? " (split)" : ""}`;
                                        return (
                                          <div
                                            key={bi}
                                            title={chipTooltip}
                                            style={{
                                              fontSize: "10px",
                                              fontWeight: 600,
                                              lineHeight: 1.35,
                                              background: sc.bg,
                                              border: `1px solid ${sc.border}`,
                                              borderRadius: "3px",
                                              padding: "1px 4px",
                                              color: sc.text,
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: "center",
                                              gap: "2px",
                                              whiteSpace: "nowrap",
                                              overflow: "hidden",
                                              textOverflow: "ellipsis",
                                            }}
                                          >
                                            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                                              {formatCompactChipAmount(b.amount)}
                                            </span>
                                            {isSplit && (
                                              <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.85 }} aria-label="Split across months">
                                                <path d="M10 3h3v3" />
                                                <path d="M10 13h3v-3" />
                                                <path d="M3 8h4l3-4h3" />
                                                <path d="M7 8l3 4h3" />
                                              </svg>
                                            )}
                                          </div>
                                        );
                                      })}
                                      {hiddenCount > 0 && (
                                        <button
                                          type="button"
                                          title={`${hiddenCount} more item${hiddenCount === 1 ? "" : "s"}: ${hiddenSummary} — Click to view all`}
                                          onClick={(e) => {
                                            if (isTarget) return;
                                            e.stopPropagation();
                                            const rect = e.currentTarget.getBoundingClientRect();
                                            const popW = 290;
                                            const popH = 320;
                                            const x = typeof window !== "undefined" ? Math.min(Math.max(8, rect.left), window.innerWidth - popW - 8) : rect.left;
                                            const y = typeof window !== "undefined"
                                              ? (rect.bottom + 6 + popH > window.innerHeight ? Math.max(8, rect.top - popH - 6) : rect.bottom + 6)
                                              : rect.bottom + 6;
                                            setContractorContextMenu(null);
                                            setActiveContractorCell({ sheetRow: contractor.sheetRow, colLetter: m.colLetter });
                                            setCellOverflowPopover({
                                              x,
                                              y,
                                              contractor,
                                              monthObj: m,
                                              realBlocks,
                                              total,
                                              topNote: cell.topNote || "",
                                            });
                                          }}
                                          onDoubleClick={(e) => {
                                            if (isTarget) return;
                                            e.stopPropagation();
                                            setCellOverflowPopover(null);
                                            handleCellDoubleClick();
                                          }}
                                          style={{
                                            fontSize: "10px",
                                            fontWeight: 700,
                                            lineHeight: 1.35,
                                            background: "#eff6ff",
                                            border: "1px solid #93c5fd",
                                            borderRadius: "3px",
                                            padding: "1px 3px",
                                            color: "#1d4ed8",
                                            cursor: isTarget ? "pointer" : "pointer",
                                            whiteSpace: "nowrap",
                                            overflow: "hidden",
                                            textOverflow: "ellipsis",
                                            textAlign: "center",
                                          }}
                                        >
                                          +{hiddenCount} more
                                        </button>
                                      )}
                                    </div>
                                  </>
                                );
                              })()
                            ) : (
                              <div style={{ color: isTarget ? "#1a56db" : "#d0d0d0", fontSize: "18px", textAlign: "center", paddingTop: "4px" }}>{isTarget ? "+" : "+"}</div>
                            )}

                            {/* Bottom-right Drag Fill Handle on Active Cell */}
                            {isActive && canEditContractors && (
                              <div
                                data-pma-sum-ignore="true"
                                onMouseDown={(e) => handleContractorDragFillMouseDown(e, contractor, m, rowIdx, monthIdx)}
                                style={{
                                  position: "absolute",
                                  bottom: "-5px",
                                  right: "-5px",
                                  width: "14px",
                                  height: "14px",
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "crosshair",
                                  zIndex: 5,
                                }}
                                title="Drag along row or column to copy amount as placeholder entries"
                              >
                                <div
                                  style={{
                                    width: "8px",
                                    height: "8px",
                                    background: "#0066cc",
                                    border: "1.5px solid #ffffff",
                                    borderRadius: "1px",
                                    boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                                  }}
                                />
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                    );
                    };

                    const currencySym = outgoingsData?.currencySymbol || "£";
                    const isSearching = Boolean(contractorSearch.trim());

                    if (contractorGrouping.hasCategories) {
                      if (displayContractorGroups.length === 0) {
                        return (
                          <tr>
                            <td colSpan={visibleMonths.length + 1} style={{ padding: "32px", textAlign: "center", color: "#64748b" }}>
                              <div style={{ marginBottom: "10px" }}>
                                {isSearching
                                  ? "No matching vendors found."
                                  : contractorRelevanceInfo.unusedCount > 0
                                    ? "No active contractors in this window."
                                    : "No vendors found."}
                              </div>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
                                {!isSearching && contractorRelevanceInfo.unusedCount > 0 && !showUnusedContractors && (
                                  <button
                                    type="button"
                                    onClick={() => setShowUnusedContractors(true)}
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "6px",
                                      padding: "6px 14px",
                                      background: "#ffffff",
                                      border: "1px solid #cbd5e1",
                                      borderRadius: "6px",
                                      color: "#334155",
                                      fontSize: "12px",
                                      fontWeight: "600",
                                      cursor: "pointer"
                                    }}
                                  >
                                    Show unused ({contractorRelevanceInfo.unusedCount})
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setOutgoingsNewVendor({})}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "6px",
                                    padding: "6px 14px",
                                    background: "#f0f4ff",
                                    border: "1px solid #c5cff0",
                                    borderRadius: "6px",
                                    color: "#1a56db",
                                    fontSize: "12px",
                                    fontWeight: "600",
                                    cursor: "pointer"
                                  }}
                                >
                                  <span style={{ fontSize: "14px", lineHeight: "1" }}>+</span> Add new vendor
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      }

                      return displayContractorGroups.map((grp) => {
                        const isExpanded = isSearching || !collapsedCategories.has(grp.key);
                        const catUuid = grp.outgoingItemUuid || "";
                        const canDragThisCat = Boolean(canDragContractors && !grp.isUncategorised && catUuid);
                        const isDraggingThisCat =
                          contractorRowDrag?.kind === "category" && contractorRowDrag.id === catUuid;
                        const isCatReorderDropTarget =
                          contractorRowDrag?.kind === "category" &&
                          !grp.isUncategorised &&
                          catUuid &&
                          contractorRowDrag.id !== catUuid &&
                          contractorRowDrag.overKind === "category" &&
                          contractorRowDrag.overId === catUuid;
                        const isContractorOverCatHeader =
                          contractorRowDrag?.kind === "contractor" &&
                          contractorRowDrag.overKind === "category" &&
                          contractorRowDrag.overId === grp.key;
                        const isContractorOverEmptyCat =
                          contractorRowDrag?.kind === "contractor" &&
                          contractorRowDrag.overKind === "category-empty" &&
                          contractorRowDrag.overId === grp.key;
                        const catDropBoxShadow = isContractorOverCatHeader
                          ? "inset 0 0 0 2px #2563eb"
                          : isCatReorderDropTarget && contractorRowDrag.position === "before"
                            ? "inset 0 2.5px 0 #1d4ed8"
                            : isCatReorderDropTarget && contractorRowDrag.position === "after"
                              ? "inset 0 -2.5px 0 #1d4ed8"
                              : undefined;
                        const isRecentlyMovedCat = Boolean(catUuid && recentlyMovedId === catUuid);
                        const catBg = isContractorOverCatHeader || isRecentlyMovedCat ? "#dbeafe" : "#eef4ff";

                        return (
                          <React.Fragment key={grp.key}>
                            <tr
                              draggable={canDragThisCat}
                              onDragStart={(e) => {
                                if (!canDragThisCat || contractorDragArmedKeyRef.current !== `cat:${catUuid}` || contractorDragRange) {
                                  e.preventDefault();
                                  return;
                                }
                                e.dataTransfer.effectAllowed = "move";
                                e.dataTransfer.setData("text/plain", catUuid);
                                const dragPayload = {
                                  kind: "category",
                                  id: catUuid,
                                  overKind: null,
                                  overId: null,
                                  position: null,
                                };
                                contractorRowDragRef.current = dragPayload;
                                setContractorRowDrag(dragPayload);
                              }}
                              onDragOver={(e) => {
                                const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                                if (!canDragContractors || !activeDrag) return;
                                if (activeDrag.kind === "category") {
                                  if (grp.isUncategorised || !catUuid || activeDrag.id === catUuid) return;
                                  e.preventDefault();
                                  e.dataTransfer.dropEffect = "move";
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                                  if (
                                    activeDrag.overKind !== "category" ||
                                    activeDrag.overId !== catUuid ||
                                    activeDrag.position !== pos
                                  ) {
                                    const updatedDrag = { ...activeDrag, overKind: "category", overId: catUuid, position: pos };
                                    contractorRowDragRef.current = updatedDrag;
                                    setContractorRowDrag(updatedDrag);
                                  }
                                } else if (activeDrag.kind === "contractor") {
                                  e.preventDefault();
                                  e.dataTransfer.dropEffect = "move";
                                  if (
                                    activeDrag.overKind !== "category" ||
                                    activeDrag.overId !== grp.key ||
                                    activeDrag.position !== "inside"
                                  ) {
                                    const updatedDrag = { ...activeDrag, overKind: "category", overId: grp.key, position: "inside" };
                                    contractorRowDragRef.current = updatedDrag;
                                    setContractorRowDrag(updatedDrag);
                                  }
                                }
                              }}
                              onDrop={(e) => {
                                const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                                if (!canDragContractors || !activeDrag) return;
                                if (activeDrag.kind === "category") {
                                  if (grp.isUncategorised || !catUuid || activeDrag.id === catUuid) return;
                                  e.preventDefault();
                                  const draggedId = activeDrag.id;
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                                  contractorRowDragRef.current = null;
                                  setContractorRowDrag(null);
                                  contractorDragArmedKeyRef.current = null;
                                  handleReorderCategoryDrag(draggedId, catUuid, pos);
                                } else if (activeDrag.kind === "contractor") {
                                  e.preventDefault();
                                  const draggedId = activeDrag.id;
                                  contractorRowDragRef.current = null;
                                  setContractorRowDrag(null);
                                  contractorDragArmedKeyRef.current = null;
                                  handleReorderContractorDrag({
                                    contractorUuid: draggedId,
                                    targetCategoryName: grp.isUncategorised ? "" : grp.name,
                                    insertPosition: "start",
                                    expandCategoryKey: grp.key,
                                  });
                                }
                              }}
                              onDragEnd={() => {
                                contractorRowDragRef.current = null;
                                setContractorRowDrag(null);
                                contractorDragArmedKeyRef.current = null;
                              }}
                              style={{
                                background: catBg,
                                opacity: isDraggingThisCat ? 0.45 : 1,
                                boxShadow: catDropBoxShadow,
                                transition: "background-color 0.35s ease",
                              }}
                            >
                              <td
                                style={{
                                  padding: "8px 12px",
                                  borderTop: "1px solid #dbeafe",
                                  borderBottom: "1px solid #dbeafe",
                                  borderRight: "1px solid #dbeafe",
                                  background: catBg,
                                  position: "sticky",
                                  left: 0,
                                  zIndex: 10,
                                  boxShadow: catDropBoxShadow,
                                  transition: "background-color 0.35s ease",
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                                  <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", minWidth: 0, flex: 1 }}>
                                    {canEditContractors && !grp.isUncategorised && catUuid && (
                                      <span
                                        data-testid={`pma-category-grip-${catUuid}`}
                                        onMouseDown={(e) => {
                                          e.stopPropagation();
                                          if (canDragThisCat) {
                                            contractorDragArmedKeyRef.current = `cat:${catUuid}`;
                                          }
                                        }}
                                        title={
                                          contractorSearch.trim()
                                            ? "Clear search to reorder"
                                            : "Drag to reorder category"
                                        }
                                        style={{
                                          display: "inline-flex",
                                          alignItems: "center",
                                          justifyContent: "center",
                                          padding: "2px 2px",
                                          color: "#64748b",
                                          opacity: contractorSearch.trim() ? 0.35 : 1,
                                          cursor: contractorSearch.trim() ? "not-allowed" : "grab",
                                          flexShrink: 0,
                                        }}
                                      >
                                        <PmaDragGripIcon size={11} />
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => toggleCategoryCollapse(grp.key)}
                                      style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "6px",
                                        background: "none",
                                        border: "none",
                                        padding: 0,
                                        cursor: "pointer",
                                        color: "#1e3a8a",
                                        fontWeight: "700",
                                        fontSize: "12.5px",
                                        textAlign: "left",
                                        minWidth: 0,
                                      }}
                                      title={isExpanded ? "Collapse category" : "Expand category"}
                                    >
                                      <span style={{ fontSize: "10px", lineHeight: 1 }}>{isExpanded ? "▼" : "▶"}</span>
                                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{grp.name}</span>
                                      <span
                                        style={{
                                          background: "#dbeafe",
                                          color: "#1e40af",
                                          borderRadius: "999px",
                                          padding: "1px 6px",
                                          fontSize: "10.5px",
                                          fontWeight: "700",
                                          flexShrink: 0,
                                        }}
                                      >
                                        {grp.items.length}
                                      </span>
                                    </button>
                                  </div>
                                  {canEditContractors && !grp.isUncategorised && (
                                    <button
                                      type="button"
                                      onClick={() => setOutgoingsNewVendor({ categoryName: grp.name })}
                                      style={{
                                        background: "#ffffff",
                                        border: "1px solid #bfdbfe",
                                        color: "#1d4ed8",
                                        borderRadius: "4px",
                                        padding: "1px 6px",
                                        fontSize: "10.5px",
                                        fontWeight: "600",
                                        cursor: "pointer",
                                        flexShrink: 0,
                                      }}
                                      title="Add vendor to this category"
                                    >
                                      + Add
                                    </button>
                                  )}
                                </div>
                              </td>
                              {visibleMonths.map((m, monthIdx) => {
                                const sub = grp.items.reduce(
                                  (sum, c) => sum + (analyzeContractorCell(c, m.colLetter).total || 0),
                                  0
                                );
                                return (
                                  <td
                                    key={m.colLetter}
                                    style={{
                                      padding: "8px 10px",
                                      textAlign: "right",
                                      borderTop: "1px solid #dbeafe",
                                      borderBottom: "1px solid #dbeafe",
                                      borderRight: monthIdx === visibleMonths.length - 1 ? "none" : "1px solid #dbeafe",
                                      background: catBg,
                                      color: "#1e3a8a",
                                      fontWeight: "700",
                                      fontSize: "11.5px",
                                    }}
                                  >
                                    {sub > 0 ? `${currencySym}${Math.round(sub).toLocaleString("en-GB")}` : "—"}
                                  </td>
                                );
                              })}
                            </tr>
                            {isExpanded && grp.items.length === 0 && (
                              <tr
                                onDragOver={(e) => {
                                  const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                                  if (!canDragContractors || activeDrag?.kind !== "contractor") return;
                                  e.preventDefault();
                                  e.dataTransfer.dropEffect = "move";
                                  if (
                                    activeDrag.overKind !== "category-empty" ||
                                    activeDrag.overId !== grp.key
                                  ) {
                                    const updatedDrag = { ...activeDrag, overKind: "category-empty", overId: grp.key, position: "inside" };
                                    contractorRowDragRef.current = updatedDrag;
                                    setContractorRowDrag(updatedDrag);
                                  }
                                }}
                                onDrop={(e) => {
                                  const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                                  if (!canDragContractors || activeDrag?.kind !== "contractor") return;
                                  e.preventDefault();
                                  const draggedId = activeDrag.id;
                                  contractorRowDragRef.current = null;
                                  setContractorRowDrag(null);
                                  contractorDragArmedKeyRef.current = null;
                                  handleReorderContractorDrag({
                                    contractorUuid: draggedId,
                                    targetCategoryName: grp.isUncategorised ? "" : grp.name,
                                    insertPosition: "start",
                                    expandCategoryKey: grp.key,
                                  });
                                }}
                                style={{
                                  background: isContractorOverEmptyCat ? "#eff6ff" : "#fafcff",
                                  boxShadow: isContractorOverEmptyCat ? "inset 0 0 0 2px #2563eb" : undefined,
                                }}
                              >
                                <td
                                  colSpan={visibleMonths.length + 1}
                                  style={{
                                    padding: "8px 24px",
                                    borderBottom: "1px solid #eee",
                                    color: isContractorOverEmptyCat ? "#1d4ed8" : "#64748b",
                                    fontSize: "11.5px",
                                    fontStyle: "italic",
                                  }}
                                >
                                  No contractors in this category yet.
                                </td>
                              </tr>
                            )}
                            {isExpanded &&
                              grp.items.map((contractor) =>
                                renderContractorRow(
                                  contractor,
                                  contractorRowIndexMap.get(getContractorRowKey(contractor)) ?? 0
                                )
                              )}
                          </React.Fragment>
                        );
                      });
                    }

                    if (filteredContractors.length === 0) {
                      return (
                        <tr>
                          <td colSpan={visibleMonths.length + 1} style={{ padding: "32px", textAlign: "center", color: "#64748b" }}>
                            <div style={{ marginBottom: "10px" }}>
                              {isSearching
                                ? "No matching vendors found."
                                : contractorRelevanceInfo.unusedCount > 0
                                  ? "No active contractors in this window."
                                  : "No matching vendors found."}
                            </div>
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
                              {!isSearching && contractorRelevanceInfo.unusedCount > 0 && !showUnusedContractors && (
                                <button
                                  type="button"
                                  onClick={() => setShowUnusedContractors(true)}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "6px",
                                    padding: "6px 14px",
                                    background: "#ffffff",
                                    border: "1px solid #cbd5e1",
                                    borderRadius: "6px",
                                    color: "#334155",
                                    fontSize: "12px",
                                    fontWeight: "600",
                                    cursor: "pointer"
                                  }}
                                >
                                  Show unused ({contractorRelevanceInfo.unusedCount})
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setOutgoingsNewVendor({})}
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "6px",
                                  padding: "6px 14px",
                                  background: "#f0f4ff",
                                  border: "1px solid #c5cff0",
                                  borderRadius: "6px",
                                  color: "#1a56db",
                                  fontSize: "12px",
                                  fontWeight: "600",
                                  cursor: "pointer"
                                }}
                              >
                                <span style={{ fontSize: "14px", lineHeight: "1" }}>+</span> Add new vendor
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    }

                    return filteredContractors.map((contractor, rowIdx) => renderContractorRow(contractor, rowIdx));
                  })()}
                  {filteredContractors.length > 0 && (
                    <tr style={{ background: "#ffffff" }}>
                      <td style={{
                        padding: "10px 12px",
                        borderRight: "1px solid #e0e0e0",
                        background: "#ffffff",
                        position: "sticky",
                        left: 0,
                        zIndex: 10,
                      }}>
                        <button
                          type="button"
                          onClick={() => setOutgoingsNewVendor({})}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            padding: "6px 12px",
                            background: "#f0f4ff",
                            border: "1px solid #c5cff0",
                            borderRadius: "6px",
                            color: "#1a56db",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: "pointer",
                            transition: "all 0.15s ease",
                          }}
                          onMouseEnter={e => { e.currentTarget.style.background = "#e1ecff"; }}
                          onMouseLeave={e => { e.currentTarget.style.background = "#f0f4ff"; }}
                        >
                          <span style={{ fontSize: "14px", lineHeight: "1" }}>+</span> Add new vendor
                        </button>
                      </td>
                      {visibleMonths.map((m, monthIdx) => (
                        <td key={m.colLetter} style={{ borderRight: monthIdx === visibleMonths.length - 1 ? "none" : "1px solid #e0e0e0", background: "#ffffff" }} />
                      ))}
                    </tr>
                  )}
                  {/* Making up Cos row beneath the table */}
                  {outgoingsData && (() => {
                    const rawTargetPct = outgoingsData.makingUpCos?.pct;
                    const numericTargetPct = parseFloat(String(rawTargetPct ?? "").replace(/[^0-9.]/g, "")) || 0;
                    const isCosZeroTarget = numericTargetPct === 0;

                    return (
                      <tr style={{ background: "#f8fafc" }}>
                        <td style={{
                          padding: "10px 12px",
                          borderTop: "2px solid #cbd5e1",
                          borderBottom: "none",
                          borderRight: "1px solid #e0e0e0",
                          borderBottomLeftRadius: "7px",
                          background: "#f8fafc",
                          position: "sticky",
                          left: 0,
                          zIndex: 10,
                        }}>
                          <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                            <div style={{ fontWeight: "700", fontSize: "12px", color: "#1e293b", display: "flex", alignItems: "center", gap: "6px" }}>
                              <span>Making up CoS</span>
                              {isAdmin && (
                                <span style={{ fontSize: "10px", fontWeight: "normal", color: "#64748b" }}>
                                  (row 111)
                                </span>
                              )}
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginTop: "3px" }}>
                              <span style={{ fontSize: "11px", color: "#64748b" }}>Target:</span>
                              {isEditingTarget ? (
                                <div style={{ position: "relative", display: "inline-flex", alignItems: "center", width: "58px" }}>
                                  <input
                                    type="text"
                                    autoFocus
                                    value={targetInputValue}
                                    disabled={isSavingTarget}
                                    onChange={(e) => {
                                      const raw = e.target.value.replace(/[^0-9]/g, "");
                                      if (raw === "") {
                                        setTargetInputValue("");
                                        return;
                                      }
                                      const num = parseInt(raw, 10);
                                      if (num > 100) {
                                        setTargetInputValue("100");
                                      } else {
                                        setTargetInputValue(String(num));
                                      }
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        handleSaveTarget(targetInputValue);
                                      } else if (e.key === "Escape") {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setIsEditingTarget(false);
                                      }
                                    }}
                                    onBlur={() => {
                                      handleSaveTarget(targetInputValue);
                                    }}
                                    style={{
                                      width: "100%",
                                      padding: "2px 16px 2px 6px",
                                      fontSize: "11px",
                                      fontWeight: "600",
                                      borderRadius: "4px",
                                      border: "1px solid #2563eb",
                                      outline: "none",
                                      background: "#ffffff",
                                      color: "#0f172a",
                                      textAlign: "right",
                                      boxSizing: "border-box",
                                    }}
                                  />
                                  <span style={{
                                    position: "absolute",
                                    right: "5px",
                                    pointerEvents: "none",
                                    fontSize: "11px",
                                    fontWeight: "600",
                                    color: "#64748b",
                                  }}>%</span>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setTargetInputValue(String(numericTargetPct));
                                    setIsEditingTarget(true);
                                  }}
                                  disabled={isSavingTarget}
                                  title="Click to edit target % (0-100)"
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "4px",
                                    background: isCosZeroTarget ? "#f1f5f9" : "#eff6ff",
                                    border: `1px solid ${isCosZeroTarget ? "#cbd5e1" : "#bfdbfe"}`,
                                    borderRadius: "4px",
                                    padding: "2px 6px",
                                    fontSize: "11px",
                                    fontWeight: "600",
                                    color: isCosZeroTarget ? "#64748b" : "#1d4ed8",
                                    cursor: isSavingTarget ? "wait" : "pointer",
                                    transition: "all 0.15s ease",
                                  }}
                                >
                                  <span>{numericTargetPct}%</span>
                                  <span style={{ fontSize: "10px", opacity: 0.7 }}>✎</span>
                                </button>
                              )}
                              {isSavingTarget && <Spinner size={10} color="#2563eb" />}
                            </div>
                          </div>
                        </td>
                        {visibleMonths.map((m, monthIdx) => {
                          const cosCell = outgoingsData.makingUpCos?.cells?.[m.colLetter] || { amount: 0, formatted: "£0", isZero: false };
                          const isZero = !!cosCell.isZero;
                          const isSaving = Boolean(savingCosMonths[m.colLetter]);
                          const isCurr = isCurrentMonth(m.isoMonth || m.label);
                          const cellDisabled = isCosZeroTarget || isSaving;

                          return (
                            <td
                              key={m.colLetter}
                              style={{
                                padding: "8px 10px",
                                borderTop: "2px solid #cbd5e1",
                                borderBottom: "none",
                                borderRight: monthIdx === visibleMonths.length - 1 ? "none" : "1px solid #e0e0e0",
                                borderBottomRightRadius: monthIdx === visibleMonths.length - 1 ? "7px" : undefined,
                                background: isCosZeroTarget ? "#f8fafc" : (isCurr ? "#f1f5f9" : "#f8fafc"),
                                verticalAlign: "middle",
                                opacity: isCosZeroTarget ? 0.6 : 1,
                              }}
                              title={isCosZeroTarget ? "Making up CoS target is 0%" : ""}
                            >
                              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                                <div style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: "4px",
                                }}>
                                  <span style={{
                                    fontWeight: "700",
                                    fontSize: "12px",
                                    color: (isCosZeroTarget || isZero) ? "#94a3b8" : "#1e293b",
                                    textDecoration: (!isCosZeroTarget && isZero) ? "line-through" : "none",
                                  }}>
                                    {cosCell.formatted || (cosCell.amount ? `£${cosCell.amount.toLocaleString("en-GB")}` : "£0")}
                                  </span>
                                  {isSaving && (
                                    <span style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "3px",
                                      fontSize: "10px",
                                      color: "#2563eb",
                                    }}>
                                      <Spinner size={10} color="#2563eb" /> Saving...
                                    </span>
                                  )}
                                </div>
                                <label style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "5px",
                                  fontSize: "11px",
                                  color: isCosZeroTarget ? "#94a3b8" : (isZero ? "#b91c1c" : "#475569"),
                                  fontWeight: isZero ? "600" : "500",
                                  cursor: cellDisabled ? "not-allowed" : "pointer",
                                  userSelect: "none",
                                }}>
                                  <input
                                    type="checkbox"
                                    checked={isZero && !isCosZeroTarget}
                                    disabled={cellDisabled}
                                    onChange={(e) => handleToggleMakingUpCosZero(m.colLetter, e.target.checked)}
                                    style={{
                                      cursor: cellDisabled ? "not-allowed" : "pointer",
                                      accentColor: "#b91c1c",
                                      width: "13px",
                                      height: "13px",
                                      margin: 0,
                                    }}
                                  />
                                  <span>Zero</span>
                                </label>
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })()}
                </tbody>
              </table>
            </div>
            {isInboxOutOfView && displayedInbox.length > 0 && !hasActiveSelection && (
              <div
                style={{
                  position: "sticky",
                  bottom: "16px",
                  zIndex: 35,
                  height: 0,
                  overflow: "visible",
                  display: "flex",
                  justifyContent: "flex-end",
                  pointerEvents: "none",
                }}
              >
                <button
                  type="button"
                  onClick={() => inboxSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                  style={{
                    pointerEvents: "auto",
                    transform: "translateY(-100%)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    padding: "8px 14px",
                    borderRadius: "999px",
                    border: "1px solid #fbbf24",
                    background: "#fffbeb",
                    color: "#92400e",
                    fontSize: "12px",
                    fontWeight: 700,
                    cursor: "pointer",
                    boxShadow: "0 8px 20px -4px rgba(15, 23, 42, 0.2), 0 2px 6px rgba(245, 158, 11, 0.25)",
                  }}
                >
                  <span>↑</span>
                  <span>Unmatched expenses ({displayedInbox.length})</span>
                </button>
              </div>
            )}
          </>
        )}

        {!noClient && outgoingsData && effectiveSubTab === "directCosts" && (
          <>
            {(directCostsLoading || !directCostsJobs) && !directCostsJobs && (
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 16px", marginBottom: "12px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", color: "#1e40af", fontSize: "13px", fontWeight: 600 }}>
                  <Spinner size={14} color="#2563eb" />
                  <span>Loading confirmed jobs and direct cost allocations for {effectiveClientName || "client"}...</span>
                </div>
                <PmaInvoicesTableSkeleton />
              </div>
            )}
            {directCostsJobs && (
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
                    background: directCostsShowAll ? "#f8fafc" : "#eff6ff",
                    border: `1px solid ${directCostsShowAll ? "#e2e8f0" : "#bfdbfe"}`,
                    borderRadius: "8px",
                    marginBottom: "14px"
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", color: directCostsShowAll ? "#334155" : "#1e40af" }}>
                    <span style={{ fontSize: "15px" }}>ℹ️</span>
                    <span>
                      {directCostsShowAll ? (
                        <>Showing <strong>all confirmed jobs</strong> ({directCostsJobs.length} jobs). Jobs with zero direct costs are visible.</>
                      ) : (
                        <>By default showing jobs with <strong>direct costs</strong> started within the last 6 months ({directCostsJobs.length} jobs). Jobs with no direct costs are hidden.</>
                      )}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const next = !directCostsShowAll;
                      setDirectCostsShowAll(next);
                      loadDirectCostsJobs(outgoingsClient, next);
                    }}
                    disabled={directCostsLoading}
                    style={{
                      padding: "5px 12px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "600",
                      color: "#1e293b",
                      cursor: "pointer",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
                      transition: "all 0.15s ease"
                    }}
                  >
                    {directCostsShowAll ? "Show only jobs with direct costs" : "Show all jobs"}
                  </button>
                </div>

                {/* Search Bar for Direct Costs Jobs */}
                <div
                  ref={directCostsSearchSectionRef}
                  style={{
                    marginBottom: "12px",
                    scrollMarginTop: (selectedInboxAppIds.size > 0 || outgoingsPlacing) ? "68px" : "10px",
                  }}
                >
                  <div style={{ position: "relative", maxWidth: "340px" }}>
                    <span style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)", color: "#94a3b8", fontSize: "14px", pointerEvents: "none" }}>🔍</span>
                    <DeferredSearchInput
                      bare
                      resetKey={outgoingsClient?.clientId || outgoingsClient?.clientName || ""}
                      className="pma-outgoings-search-input"
                      type="text"
                      placeholder="Search jobs..."
                      value={directCostsJobSearch}
                      onChange={e => setDirectCostsJobSearch(e.target.value)}
                      onFocus={() => {
                        directCostsSearchFocusedRef.current = true;
                        scrollSearchIntoViewOnMobile(directCostsSearchSectionRef);
                      }}
                      onBlur={() => {
                        directCostsSearchFocusedRef.current = false;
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

                {dcPlacementToast && (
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
                    <span>{dcPlacementToast.message}</span>
                    <button
                      type="button"
                      onClick={() => setDcPlacementToast(null)}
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
                  <div style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", boxShadow: "0 1px 3px rgba(0,0,0,0.04)", overflowX: "auto" }}>
                    <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "12px", minWidth: "1200px" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", fontSize: "11px", fontWeight: "600", textTransform: "uppercase", letterSpacing: "0.03em" }}>

                          <th style={{ padding: "10px 12px", width: "160px", textAlign: "left" }}>Client</th>
                          <th style={{ padding: "10px 12px", width: "200px", textAlign: "left" }}>Job name</th>
                          <th style={{ padding: "10px 10px", width: "80px", textAlign: "left" }}>Code</th>
                          <th style={{ padding: "10px 10px", width: "110px", textAlign: "left" }}>Type</th>
                          <th style={{ padding: "10px 10px", width: "110px", textAlign: "left" }}>Budget</th>
                          <th style={{ padding: "10px 10px", width: "100px", textAlign: "left" }}>Revenue</th>
                          <th style={{ padding: "10px 10px", width: "150px", textAlign: "left" }}>Dates</th>
                          <th style={{ padding: "10px 10px", minWidth: "340px", textAlign: "left" }}>Direct costs</th>
                          <th style={{ padding: "10px 8px", width: "160px", textAlign: "center" }}>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {groupedFilteredDirectCostsJobs.length === 0 ? (
                          <tr>
                            <td colSpan={9} style={{ padding: "36px", textAlign: "center", color: "#64748b" }}>
                              No matching jobs found.
                            </td>
                          </tr>
                        ) : (
                          groupedFilteredDirectCostsJobs.map((job, jobIdx) => {
                            if (job.isVariableRetainerSeries) {
                              const seriesKey = job.seriesKey;
                              const isSeriesExpanded = expandedRetainerKeys.has(seriesKey) || Boolean(directCostsJobSearch.trim());
                              const isPlacing = selectedInboxAppIds.size > 0 || !!outgoingsPlacing;
                              const matchingMonthsCount = (job.varSeriesMonths || []).filter((m) =>
                                selectedExpenseMonthKeys.has(toAssignmentMonthKey(m.rows?.[0]?.startDate))
                              ).length;
                              const { visibleMonths, hiddenFutureCount } = getVisibleVarSeriesMonths(job.varSeriesMonths || [], {
                                showAllFuture: expandedAllFutureSeriesKeys.has(seriesKey),
                                searchTerm: directCostsJobSearch,
                                matchingMonthKeys: selectedExpenseMonthKeys,
                              });
                              const totalSeriesUnreceived = (job.varSeriesMonths || []).reduce((sum, m) => sum + Math.max(0, Number(m.unreceivedCosts) || 0), 0);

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
                                    <td style={{ padding: "8px 12px", verticalAlign: "top", fontWeight: "600", color: "#0f172a" }}>
                                      {job.client}
                                    </td>
                                    <td style={{ padding: "8px 12px", verticalAlign: "top" }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                        <span style={{ fontSize: "11px", color: "#64748b" }}>{isSeriesExpanded ? "▼" : "▶"}</span>
                                        <div style={{ fontWeight: "600", color: "#1e293b" }}>{job.seriesName}</div>
                                      </div>
                                      {matchingMonthsCount > 0 && (
                                        <span style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "999px", background: "#dcfce7", color: "#166534", border: "1px solid #86efac", fontSize: "10px", fontWeight: "600" }}>
                                          Includes matching expense month
                                        </span>
                                      )}
                                    </td>
                                    <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#64748b", fontSize: "11px" }}>
                                      {job.projectCode || "-"}
                                    </td>
                                    <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                      <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: "12px", background: "#f0fdf4", color: "#166534", border: "1px solid #bbf7d0", fontSize: "11px", fontWeight: "600" }}>
                                        Retainer (variable · {job.varSeriesMonths.length}m)
                                      </span>
                                    </td>
                                    <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                      <div style={{ fontWeight: "600", color: "#0f172a" }}>{formatCurrency(job.baseDC)}/m</div>
                                      {totalSeriesUnreceived > 0 && (
                                        <div style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "10px", fontWeight: "600" }}>
                                          £{totalSeriesUnreceived.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                        </div>
                                      )}
                                    </td>
                                    <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569" }}>
                                      {formatCurrency(job.baseRev)}/m
                                    </td>
                                    <td style={{ padding: "8px 10px", verticalAlign: "top", fontSize: "11px", color: "#475569", whiteSpace: "nowrap" }}>
                                      <div>{job.startDate || "-"}</div>
                                      <div style={{ color: "#94a3b8" }}>{job.endDate && job.endDate !== "-" ? `to ${formatJobEndDateDisplay(job.endDate)}` : ""}</div>
                                    </td>
                                    <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569", fontSize: "11.5px" }}>
                                      {isSeriesExpanded ? "Select a specific month row below" : `${job.varSeriesMonths.length} months — click to expand`}
                                    </td>
                                    <td style={{ padding: "8px 10px", verticalAlign: "top", textAlign: "center" }}>
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); toggleRetainerExpand(seriesKey); }}
                                        style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#1e293b", fontSize: "11px", fontWeight: "600", cursor: "pointer", whiteSpace: "nowrap" }}
                                      >
                                        {isSeriesExpanded ? "Hide months" : "Choose month"}
                                      </button>
                                    </td>
                                  </tr>

                                  {isSeriesExpanded && visibleMonths.map((mrJob, mIdx) => {
                                    const jr = mrJob.rows?.[0] || {};
                                    const mLabel = formatAssignmentMonthYear(jr.startDate) || getRetainerRowMonthLabel(jr, mIdx, mrJob);
                                    const mKey = toAssignmentMonthKey(jr.startDate);
                                    const isMatchingMonth = Boolean(mKey && selectedExpenseMonthKeys.has(mKey));
                                    const jobTotalExpenses = (mrJob.rows || []).reduce((sum, r) => sum + (r.expenseSlots || []).reduce((s, slot) => {
                                      const isReal = (slot.transactionId || slot.description) && !isPlaceholderExpense(slot.transactionId, slot.description, slot.status);
                                      return s + (isReal ? (parseFloat(String(slot.amount).replace(/[£$€,\s]/g, "")) || 0) : 0);
                                    }, 0), 0);
                                    const jobBudget = parseFloat(String(jr.directCosts || "").replace(/[£$€,\s]/g, "")) || 0;
                                    const unreceived = jobBudget - jobTotalExpenses;
                                    const rawJobExpenses = getJobExpenseItems(mrJob, false);
                                    const displayExpenseItems = groupSlotItemsForDisplay(rawJobExpenses, "expense");
                                    const isNewRowPlacing = directCostsSavingCell === getNewRowSavingKey(mrJob);
                                    const isAnyRowPlacing = isNewRowPlacing || (mrJob.rows || []).some(r => String(directCostsSavingCell || "").startsWith(`${r.rowNum}-`));
                                    const isSavingIntoEmptyOrNewSlot = isAnyRowPlacing && !displayExpenseItems.some(item => `${item.rowNum}-${item.slotNum}` === directCostsSavingCell);
                                    const isLastMonthRow = mIdx === visibleMonths.length - 1 && hiddenFutureCount === 0;

                                    return (
                                      <tr
                                        key={mrJob.jobUuid || jr.rowNum || `${seriesKey}_${mIdx}`}
                                        onClick={() => {
                                          if (isPlacing) handleInitiateExpensePlacement(mrJob, jr.rowNum || null);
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
                                        title={isPlacing ? `Click to place direct cost against ${mrJob.jobName}` : undefined}
                                      >
                                        <td style={{ padding: "8px 12px", verticalAlign: "top", fontSize: "11px", color: "#64748b" }}>
                                          {isMatchingMonth && (
                                            <span style={{ display: "inline-block", padding: "1px 6px", borderRadius: "999px", background: "#dcfce7", color: "#166534", border: "1px solid #86efac", fontSize: "10px", fontWeight: "700" }}>
                                              Matches expense
                                            </span>
                                          )}
                                        </td>
                                        <td style={{ padding: "8px 12px", verticalAlign: "top" }}>
                                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", paddingLeft: "10px" }}>
                                            <div>
                                              <div style={{ fontWeight: "700", color: "#0f172a", fontSize: "12px" }}>↳ {mLabel}</div>
                                              <div style={{ fontSize: "11px", color: "#64748b" }}>{mrJob.jobName}</div>
                                            </div>
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                const rawCode = mrJob.projectCode || jr.projectCode || "";
                                                const cleanCode = (rawCode === "-" || rawCode.toLowerCase() === "n/a" || rawCode.toLowerCase() === "none") ? "" : rawCode;
                                                setSelectedJobForDetail({
                                                  client: mrJob.client,
                                                  endClientName: mrJob.client,
                                                  jobName: mrJob.jobName,
                                                  projectCode: cleanCode,
                                                  jobUuid: mrJob.jobUuid || jr.jobUuid || null,
                                                  rowNum: jr.rowNum,
                                                  tabName: "Confirmed",
                                                  clientId: effectiveClientId,
                                                  clientName: effectiveClientName,
                                                  crmTool: effectiveClientObj?.crmTool,
                                                  crmDrives: effectiveClientObj?.crmDrives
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
                                          <div style={{ fontWeight: "600", color: "#0f172a" }}>{formatCurrency(jobBudget)}</div>
                                          {unreceived > 0 && (
                                            <div style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "10px", fontWeight: "600" }}>
                                              £{unreceived.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                            </div>
                                          )}
                                        </td>
                                        <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569" }}>
                                          {formatCurrency(jr.revenue) || jr.revenue || "-"}
                                        </td>
                                        <td style={{ padding: "8px 10px", verticalAlign: "top", fontSize: "11px", color: "#475569", whiteSpace: "nowrap" }}>
                                          <div>{jr.startDate || "-"}</div>
                                          <div style={{ color: "#94a3b8" }}>{jr.endDate ? `to ${formatJobEndDateDisplay(jr.endDate)}` : ""}</div>
                                        </td>
                                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                          {displayExpenseItems.length === 0 ? (
                                            isAnyRowPlacing ? (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", padding: "5px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                                <Spinner size={11} color="#2563eb" /> Placing cost...
                                              </div>
                                            ) : (
                                              <span style={{ color: "#94a3b8", fontSize: "11px", fontStyle: "italic" }}>No direct costs found.</span>
                                            )
                                          ) : (
                                            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "6px", width: "100%" }}>
                                              {displayExpenseItems.map((expItem, itemIdx) => {
                                                const isPlhdr = isPlaceholderExpense(expItem) ||
                                                  String(expItem.description || "").toUpperCase().startsWith("PLACE") ||
                                                  String(expItem.description || "").toUpperCase().startsWith("MANUAL") ||
                                                  (!expItem.description && !!expItem.amount);
                                                const cellSavingKey = `${expItem.rowNum}-${expItem.slotNum}`;
                                                const isSaving = directCostsSavingCell === cellSavingKey;
                                                return (
                                                  <div
                                                    key={itemIdx}
                                                    onClick={(e) => {
                                                      e.stopPropagation();
                                                      if (isSaving) return;
                                                      setDirectCostsEditSlot({
                                                        rowNum: expItem.rowNum,
                                                        slotNum: expItem.slotNum,
                                                        slot: expItem,
                                                        jobClient: mrJob.client,
                                                        jobName: mrJob.jobName,
                                                        tabName: "Confirmed",
                                                        jobUuid: mrJob.jobUuid || jr.jobUuid || null,
                                                        expenseUuid: expItem.expenseUuid || null,
                                                        job: mrJob,
                                                      });
                                                    }}
                                                    style={{ padding: "6px 8px", borderRadius: "6px", border: isPlhdr ? "1px dashed #c084fc" : "1px solid #e2e8f0", background: isPlhdr ? "#faf5ff" : "#ffffff", boxShadow: "0 1px 2px rgba(0,0,0,0.03)", cursor: isSaving ? "default" : "pointer", width: "100%", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "3px" }}
                                                    title="Click to edit direct cost details"
                                                  >
                                                    {isSaving ? (
                                                      <div style={{ display: "flex", alignItems: "center", gap: "4px", color: "#64748b", fontSize: "10px" }}>
                                                        <Spinner size={10} color="#2563eb" /> Saving...
                                                      </div>
                                                    ) : (
                                                      <>
                                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "4px" }}>
                                                          <span style={{ fontWeight: "700", fontSize: "11px", color: isPlhdr ? "#9333ea" : "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                            {isPlhdr ? (isAutoPlaceholder(expItem.transactionId || expItem.description) ? "Placeholder (A)" : "Placeholder (M)") : (expItem.description || (expItem.transactionId ? `#${expItem.transactionId}` : "Expense"))}
                                                          </span>
                                                          <span style={{ fontWeight: "700", fontSize: "11px", color: "#0f172a", flexShrink: 0 }}>
                                                            {formatCurrency(expItem.amount)}
                                                          </span>
                                                        </div>
                                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "4px", fontSize: "10px", color: "#64748b" }}>
                                                          <span>{expItem.date ? toSheetDateFormat(expItem.date) : "-"}</span>
                                                          {expItem.status && (
                                                            <span style={{ ...getStatusPill(expItem.status), padding: "1px 5px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                              {expItem.status}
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
                                                  <Spinner size={11} color="#2563eb" /> Placing cost...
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
                                                  handleInitiateExpensePlacement(mrJob, jr.rowNum || null);
                                                }}
                                                style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #2563eb", background: "#2563eb", color: "#ffffff", fontSize: "11px", fontWeight: "600", cursor: "pointer", whiteSpace: "nowrap" }}
                                              >
                                                + Place expense
                                              </button>
                                            )}
                                            {!isPlacing && outgoingsInbox && outgoingsInbox.length > 0 && (
                                              <select
                                                onChange={(e) => {
                                                  const selectedAppId = e.target.value;
                                                  if (!selectedAppId) return;
                                                  const chosenExp = outgoingsInbox.find((i) => i.appId === selectedAppId);
                                                  if (chosenExp) handleInitiateExpensePlacement(mrJob, jr.rowNum || null, chosenExp);
                                                  e.target.value = "";
                                                }}
                                                defaultValue=""
                                                style={{ padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "11px", cursor: "pointer", width: "100%" }}
                                              >
                                                <option value="" disabled>Select expense to place...</option>
                                                {outgoingsInbox.map((exp) => (
                                                  <option key={exp.appId} value={exp.appId}>
                                                    {exp.description} - {exp.vendor} ({formatCurrency(exp.amount)})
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
                                      <td colSpan={9} style={{ padding: "8px 16px" }}>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setExpandedAllFutureSeriesKeys((prev) => new Set(prev).add(seriesKey));
                                          }}
                                          style={{ padding: "4px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}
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

                            const isRetainer = String(jobRows[0]?.projectRetainer || "").toLowerCase().includes("retainer");
                            const isPlacing = selectedInboxAppIds.size > 0 || !!outgoingsPlacing;
                            const jr = jobRows[0] || {};

                            const jobTotalExpenses = jobRows.reduce((sum, r) => sum + (r.expenseSlots || []).reduce((s, slot) => {
                              const isReal = (slot.transactionId || slot.description) && !isPlaceholderExpense(slot.transactionId, slot.description, slot.status);
                              return s + (isReal ? (parseFloat(String(slot.amount).replace(/[£$€,\s]/g, "")) || 0) : 0);
                            }, 0), 0);
                            const jobBudget = parseFloat(String(jobRows[0]?.directCosts || "").replace(/[£$€,\s]/g, "")) || 0;
                            const unreceived = jobBudget - jobTotalExpenses;

                            return (
                              <tr
                                key={job.jobUuid || jr.rowNum || `${job.client}|||${job.jobName}|||${jobIdx}`}
                                onClick={() => {
                                  if (isPlacing) {
                                    handleInitiateExpensePlacement(job, null);
                                  }
                                }}
                                style={{
                                  borderBottom: "1px solid #e2e8f0",
                                  backgroundColor: "#ffffff",
                                  cursor: isPlacing ? "pointer" : "default",
                                  transition: "background-color 0.1s ease"
                                }}
                                onMouseEnter={(e) => {
                                  if (isPlacing) {
                                    e.currentTarget.style.backgroundColor = "#eff6ff";
                                  }
                                }}
                                onMouseLeave={(e) => {
                                  if (isPlacing) {
                                    e.currentTarget.style.backgroundColor = "#ffffff";
                                  }
                                }}
                                title={isPlacing ? `Click to place direct cost against ${job.jobName}` : undefined}
                              >
                                {/* Client */}
                                <td style={{ padding: "8px 12px", verticalAlign: "top", fontWeight: "600", color: "#0f172a" }}>
                                  {jr.client}
                                </td>

                                {/* Job Name */}
                                <td style={{ padding: "8px 12px", verticalAlign: "top" }}>
                                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                                    <div style={{ fontWeight: "600", color: "#1e293b" }}>{jr.jobName}</div>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const rawCode = job.projectCode || jr.projectCode || "";
                                        const cleanCode = (rawCode === "-" || rawCode.toLowerCase() === "n/a" || rawCode.toLowerCase() === "none") ? "" : rawCode;
                                        setSelectedJobForDetail({
                                          client: job.client,
                                          endClientName: job.client,
                                          jobName: job.jobName,
                                          projectCode: cleanCode,
                                          jobUuid: job.jobUuid || jr.jobUuid || null,
                                          rowNum: jr.rowNum,
                                          tabName: "Confirmed",
                                          clientId: effectiveClientId,
                                          clientName: effectiveClientName,
                                          crmTool: effectiveClientObj?.crmTool,
                                          crmDrives: effectiveClientObj?.crmDrives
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
                                </td>

                                {/* Project Code */}
                                <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#64748b", fontSize: "11px" }}>
                                  {jr.projectCode || "-"}
                                </td>

                                {/* Type */}
                                <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                  {isRetainer ? (
                                    <span
                                      style={{
                                        display: "inline-block",
                                        padding: "2px 8px",
                                        borderRadius: "12px",
                                        background: "#f0fdf4",
                                        color: "#166534",
                                        border: "1px solid #bbf7d0",
                                        fontSize: "11px",
                                        fontWeight: "600"
                                      }}
                                    >
                                      Retainer ({getRetainerDurationMonths(job)}m)
                                    </span>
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
                                  )}
                                </td>

                                {/* Budget */}
                                <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                  <div>
                                    <div style={{ fontWeight: "600", color: "#0f172a" }}>{formatCurrency(jobBudget)}</div>
                                    {unreceived > 0 && (
                                      <div style={{ display: "inline-block", marginTop: "3px", padding: "1px 6px", borderRadius: "4px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", fontSize: "10px", fontWeight: "600" }}>
                                        £{unreceived.toLocaleString("en-GB", { minimumFractionDigits: 2 })} left
                                      </div>
                                    )}
                                  </div>
                                </td>

                                {/* Revenue */}
                                <td style={{ padding: "8px 10px", verticalAlign: "top", color: "#475569" }}>
                                  {formatCurrency(jr.revenue) || jr.revenue || "-"}
                                </td>

                                {/* Dates */}
                                <td style={{ padding: "8px 10px", verticalAlign: "top", fontSize: "11px", color: "#475569", whiteSpace: "nowrap" }}>
                                  <div>{jr.startDate || "-"}</div>
                                  <div style={{ color: "#94a3b8" }}>{jr.endDate ? `to ${formatJobEndDateDisplay(jr.endDate)}` : ""}</div>
                                </td>

                                {/* Direct Costs */}
                                <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                                  {(() => {
                                    const rawJobExpenses = getJobExpenseItems(job, false);
                                    const displayExpenseItems = groupSlotItemsForDisplay(rawJobExpenses, "expense");
                                    const isNewRowPlacing = directCostsSavingCell === getNewRowSavingKey(job);
                                    const isAnyRowPlacing = isNewRowPlacing || (job.rows || []).some(r => String(directCostsSavingCell || "").startsWith(`${r.rowNum}-`));
                                    const isSavingIntoEmptyOrNewSlot = isAnyRowPlacing && !displayExpenseItems.some(item => `${item.rowNum}-${item.slotNum}` === directCostsSavingCell);

                                    if (displayExpenseItems.length === 0) {
                                      if (isAnyRowPlacing) {
                                        return (
                                          <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", padding: "5px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: 600 }}>
                                            <Spinner size={11} color="#2563eb" /> Placing cost...
                                          </div>
                                        );
                                      }
                                      return (
                                        <span style={{ color: "#94a3b8", fontSize: "11px", fontStyle: "italic" }}>
                                          No direct costs found.
                                        </span>
                                      );
                                    }

                                    return (
                                      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "6px", width: "100%" }}>
                                        {displayExpenseItems.map((expItem, itemIdx) => {
                                          const isPlhdr = isPlaceholderExpense(expItem) ||
                                            String(expItem.description || "").toUpperCase().startsWith("PLACE") ||
                                            String(expItem.description || "").toUpperCase().startsWith("MANUAL") ||
                                            (!expItem.description && !!expItem.amount);
                                          const cellSavingKey = `${expItem.rowNum}-${expItem.slotNum}`;
                                          const isSaving = directCostsSavingCell === cellSavingKey;

                                          return (
                                            <div
                                              key={itemIdx}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                if (isSaving) return;
                                                setDirectCostsEditSlot({
                                                  rowNum: expItem.rowNum,
                                                  slotNum: expItem.slotNum,
                                                  slot: expItem,
                                                  jobClient: job.client,
                                                  jobName: job.jobName,
                                                  tabName: "Confirmed",
                                                  jobUuid: job.jobUuid || jr.jobUuid || null,
                                                  expenseUuid: expItem.expenseUuid || null,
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
                                              title="Click to edit direct cost details"
                                            >
                                              {isSaving ? (
                                                <div style={{ display: "flex", alignItems: "center", gap: "4px", color: "#64748b", fontSize: "10px" }}>
                                                  <Spinner size={10} color="#2563eb" /> Saving...
                                                </div>
                                              ) : (
                                                <>
                                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "4px" }}>
                                                    <span
                                                      title={expItem.description || "Placeholder"}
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
                                                        ? (isAutoPlaceholder(expItem.transactionId || expItem.description) ? "Placeholder (A)" : "Placeholder (M)")
                                                        : (expItem.description || (expItem.transactionId ? `#${expItem.transactionId}` : "Expense"))}
                                                    </span>
                                                    <span style={{ fontWeight: "700", fontSize: "11px", color: "#0f172a", flexShrink: 0 }}>
                                                      {formatCurrency(expItem.amount)}
                                                    </span>
                                                  </div>
                                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "4px", fontSize: "10px", color: "#64748b" }}>
                                                    <span>{expItem.date ? toSheetDateFormat(expItem.date) : "-"}</span>
                                                    {expItem.status && (
                                                      <span style={{ ...getStatusPill(expItem.status), padding: "1px 5px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                        {expItem.status}
                                                      </span>
                                                    )}
                                                  </div>
                                                  {expItem.isGroupedTranche && (
                                                    <div style={{ display: "flex", flexWrap: "wrap", gap: "3px", marginTop: "2px" }}>
                                                      <span style={{ background: "#dcfce7", color: "#166534", padding: "1px 4px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                        Rec: {formatCurrency(expItem.receivedAmount)}
                                                      </span>
                                                      <span style={{ background: "#fef3c7", color: "#92400e", padding: "1px 4px", borderRadius: "3px", fontSize: "9px", fontWeight: "600" }}>
                                                        Bal: {formatCurrency(expItem.balanceAmount)}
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
                                            <Spinner size={11} color="#2563eb" /> Placing cost...
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}
                                </td>

                                {/* Actions */}
                                <td style={{ padding: "8px 10px", verticalAlign: "top", textAlign: "center" }}>
                                  <div style={{ display: "flex", flexDirection: "column", gap: "6px", alignItems: "stretch", width: "100%", maxWidth: "160px", margin: "0 auto" }}>
                                    {(directCostsSavingCell === getNewRowSavingKey(job) || (job.rows || []).some(r => String(directCostsSavingCell || "").startsWith(`${r.rowNum}-`))) && (
                                      <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px", padding: "5px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1d4ed8", fontSize: "11px", fontWeight: "600" }}>
                                        <Spinner size={11} color="#2563eb" /> Saving...
                                      </div>
                                    )}
                                    {(selectedInboxAppIds.size > 0 || outgoingsPlacing) && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleInitiateExpensePlacement(job, null);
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
                                        + Place expense
                                      </button>
                                    )}

                                    {!(selectedInboxAppIds.size > 0 || outgoingsPlacing) && outgoingsInbox && outgoingsInbox.length > 0 && (
                                      <select
                                        onChange={(e) => {
                                          const selectedAppId = e.target.value;
                                          if (!selectedAppId) return;
                                          const chosenExp = outgoingsInbox.find((i) => i.appId === selectedAppId);
                                          if (chosenExp) {
                                            handleInitiateExpensePlacement(job, null, chosenExp);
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
                                        <option value="" disabled>Select expense to place...</option>
                                        {outgoingsInbox.map((exp) => (
                                          <option key={exp.appId} value={exp.appId}>
                                            {exp.description} - {exp.vendor} ({formatCurrency(exp.amount)})
                                          </option>
                                        ))}
                                      </select>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* ── CELL OVERFLOW BREAKDOWN POPOVER (+N MORE) ── */}
      {cellOverflowPopover && (
        <div
          ref={cellOverflowPopoverRef}
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            top: `${cellOverflowPopover.y}px`,
            left: `${cellOverflowPopover.x}px`,
            zIndex: 3050,
            width: "290px",
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "10px",
            boxShadow: "0 16px 36px -8px rgba(15, 23, 42, 0.24), 0 4px 12px -2px rgba(15, 23, 42, 0.08)",
            overflow: "hidden",
            fontSize: "12px",
            color: "#1e293b",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              padding: "10px 12px",
              background: "#f8fafc",
              borderBottom: "1px solid #e2e8f0",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: "12.5px", color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {cellOverflowPopover.contractor?.name} · {fmtMonthLabel(cellOverflowPopover.monthObj?.isoMonth || cellOverflowPopover.monthObj?.label)}
              </div>
              <div style={{ fontSize: "11px", color: "#1a56db", fontWeight: 700, marginTop: "1px" }}>
                Total: £{(cellOverflowPopover.total || 0).toLocaleString("en-GB", { minimumFractionDigits: 2 })} ({cellOverflowPopover.realBlocks?.length || 0} items)
              </div>
            </div>
            <button
              type="button"
              aria-label="Close breakdown"
              onClick={() => setCellOverflowPopover(null)}
              style={{
                width: "24px",
                height: "24px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                fontSize: "14px",
                lineHeight: 1,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              ×
            </button>
          </div>
          <div style={{ maxHeight: "220px", overflowY: "auto", padding: "8px 10px", display: "flex", flexDirection: "column", gap: "6px" }}>
            {(cellOverflowPopover.realBlocks || []).map((b, idx) => {
              const sc = getStatusColour(b.status);
              const statusLabel = getBlockStatusLabel(b);
              const isSplit = isBlockSplitAcrossMonths(b, cellOverflowPopover.contractor, cellOverflowPopover.monthObj?.colLetter, outgoingsData?.months);
              const amtNum = parseFloat(b.amount) || 0;
              return (
                <div
                  key={b.appId || idx}
                  style={{
                    padding: "6px 8px",
                    borderRadius: "6px",
                    border: "1px solid #e2e8f0",
                    background: "#ffffff",
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                    <span style={{ fontWeight: 700, fontSize: "12px", color: "#0f172a" }}>
                      £{amtNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      {isSplit && <span style={{ fontSize: "10.5px", fontWeight: 600, color: "#64748b", marginLeft: "4px" }}>(split)</span>}
                    </span>
                    <span
                      style={{
                        fontSize: "10px",
                        fontWeight: 600,
                        padding: "1px 6px",
                        borderRadius: "4px",
                        background: sc.bg,
                        border: `1px solid ${sc.border}`,
                        color: sc.text,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {b.status || statusLabel}
                    </span>
                  </div>
                  {b.description && (
                    <div style={{ fontSize: "11px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={b.description}>
                      {b.description}
                    </div>
                  )}
                  {Boolean(b.appId && !isPlaceholderExpense(b.appId)) && (
                    <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "3px" }}>
                      <button
                        type="button"
                        onClick={() => {
                          const popContractor = cellOverflowPopover.contractor;
                          setCellOverflowPopover(null);
                          setViewingExpenseDetails({
                            expenseId: b.appId,
                            reference: b.reference || "",
                            description: b.description || "",
                            fallbackSummary: {
                              supplierName: popContractor?.name || "",
                              description: b.description || "",
                              amount: amtNum,
                              date: b.recDate || "",
                              datePaid: b.payDate || "",
                              status: b.status || "",
                            },
                          });
                        }}
                        style={{
                          padding: "2px 7px",
                          fontSize: "10.5px",
                          fontWeight: 600,
                          background: "#ffffff",
                          border: "1px solid #93c5fd",
                          borderRadius: "4px",
                          color: "#1d4ed8",
                          cursor: "pointer",
                        }}
                      >
                        View bill details
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div style={{ padding: "8px 10px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              onClick={() => {
                const target = cellOverflowPopover;
                setCellOverflowPopover(null);
                setOutgoingsEditCell({
                  contractor: target.contractor,
                  colLetter: target.monthObj.colLetter,
                  monthLabel: target.monthObj.label,
                  topNote: target.topNote || "",
                });
              }}
              style={{
                padding: "5px 12px",
                fontSize: "11.5px",
                fontWeight: 600,
                background: "#0066cc",
                color: "#ffffff",
                border: "none",
                borderRadius: "5px",
                cursor: "pointer",
              }}
            >
              Edit all items
            </button>
          </div>
        </div>
      )}

      {/* ── CONTRACTOR CELL RIGHT-CLICK CONTEXT MENU ── */}
      {contractorContextMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            top: `${contractorContextMenu.y}px`,
            left: `${contractorContextMenu.x}px`,
            zIndex: 10000,
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "6px",
            boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 4px 10px -2px rgba(0, 0, 0, 0.08)",
            minWidth: "220px",
            padding: "4px 0",
            fontSize: "12.5px",
            color: "#1e293b",
          }}
        >
          <button
            type="button"
            onClick={() => {
              handleCopyContractorCell({
                sheetRow: contractorContextMenu.sheetRow,
                colLetter: contractorContextMenu.colLetter,
              }, true);
              setContractorContextMenu(null);
            }}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: "#1e293b",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#f1f5f9"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Copy amount</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>Ctrl+C</span>
          </button>

          <button
            type="button"
            disabled={!contractorContextMenu.canOverwrite}
            onClick={() => {
              if (!contractorContextMenu.canOverwrite) return;
              setContractorContextMenu(null);
              handlePasteContractorFromMenu();
            }}
            title={contractorContextMenu.hasSyncedBills ? "Cannot overwrite synced accounting bills" : undefined}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: contractorContextMenu.canOverwrite ? "pointer" : "not-allowed",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: contractorContextMenu.canOverwrite ? "#1e293b" : "#94a3b8",
            }}
            onMouseEnter={(e) => { if (contractorContextMenu.canOverwrite) e.currentTarget.style.background = "#f1f5f9"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Paste as placeholder</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>Ctrl+V</span>
          </button>

          <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />

          <button
            type="button"
            disabled={!contractorContextMenu.canOverwrite}
            onClick={() => {
              if (!contractorContextMenu.canOverwrite) return;
              const target = contractorContextMenu;
              setContractorContextMenu(null);
              startInlineContractorEdit(target.contractor, target.colLetter, target.rowIdx, target.monthIdx, null);
            }}
            title={!contractorContextMenu.canOverwrite ? "Contains synced or paid expenses" : undefined}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: contractorContextMenu.canOverwrite ? "pointer" : "not-allowed",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: contractorContextMenu.canOverwrite ? "#1e293b" : "#94a3b8",
            }}
            onMouseEnter={(e) => { if (contractorContextMenu.canOverwrite) e.currentTarget.style.background = "#f1f5f9"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Quick edit amount</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>0–9</span>
          </button>

          {contractorContextMenu.syncedBills?.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const target = contractorContextMenu;
                const bills = target.syncedBills || [];
                setContractorContextMenu(null);
                if (bills.length === 1) {
                  const bill = bills[0];
                  setViewingExpenseDetails({
                    expenseId: bill.appId,
                    reference: bill.reference || "",
                    description: bill.description || "",
                    fallbackSummary: {
                      supplierName: target.contractor?.name || "",
                      description: bill.description || "",
                      amount: parseFloat(String(bill.amount ?? "").replace(/[£$€,\s]/g, "")) || 0,
                      date: bill.recDate || "",
                      datePaid: bill.payDate || "",
                      status: bill.status || "",
                    },
                  });
                } else {
                  setOutgoingsEditCell({
                    contractor: target.contractor,
                    colLetter: target.colLetter,
                    monthLabel: target.monthLabel,
                    topNote: target.cell?.topNote || "",
                  });
                }
              }}
              style={{
                width: "100%",
                padding: "7px 12px",
                background: "transparent",
                border: "none",
                textAlign: "left",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                color: "#1d4ed8",
                fontWeight: 600,
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "#eff6ff"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
            >
              <span>View bill details</span>
              {contractorContextMenu.syncedBills.length > 1 && (
                <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 500 }}>
                  {contractorContextMenu.syncedBills.length} bills
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const target = contractorContextMenu;
              setContractorContextMenu(null);
              setOutgoingsEditCell({
                contractor: target.contractor,
                colLetter: target.colLetter,
                monthLabel: target.monthLabel,
                topNote: target.cell?.topNote || "",
              });
            }}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: "#1e293b",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#f1f5f9"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Edit details</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>Enter</span>
          </button>

          <button
            type="button"
            disabled={!contractorContextMenu.canOverwrite || (!contractorContextMenu.hasPlaceholders && !contractorContextMenu.hasCellValueOnly)}
            onClick={() => {
              if (!contractorContextMenu.canOverwrite || (!contractorContextMenu.hasPlaceholders && !contractorContextMenu.hasCellValueOnly)) return;
              const target = contractorContextMenu;
              setContractorContextMenu(null);
              applyContractorCellChanges([{
                sheetRow: target.sheetRow,
                colLetter: target.colLetter,
                targetBlocks: [],
              }]);
            }}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: (contractorContextMenu.canOverwrite && (contractorContextMenu.hasPlaceholders || contractorContextMenu.hasCellValueOnly)) ? "pointer" : "not-allowed",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: (contractorContextMenu.canOverwrite && (contractorContextMenu.hasPlaceholders || contractorContextMenu.hasCellValueOnly)) ? "#dc2626" : "#94a3b8",
            }}
            onMouseEnter={(e) => {
              if (contractorContextMenu.canOverwrite && (contractorContextMenu.hasPlaceholders || contractorContextMenu.hasCellValueOnly)) {
                e.currentTarget.style.background = "#fef2f2";
              }
            }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>{contractorContextMenu.hasCellValueOnly && !contractorContextMenu.hasPlaceholders ? "Clear amount" : "Clear placeholders"}</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>Del</span>
          </button>
        </div>
      )}

      {(pendingReorderCount > 0 || reorderSavedToast || contractorReorderError) && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            bottom: "20px",
            right: "20px",
            zIndex: 2400,
            display: "inline-flex",
            alignItems: "center",
            gap: "8px",
            padding: "9px 14px",
            borderRadius: "8px",
            fontSize: "12.5px",
            fontWeight: 600,
            boxShadow: "0 10px 25px -5px rgba(15, 23, 42, 0.18), 0 4px 10px -2px rgba(15, 23, 42, 0.08)",
            background: contractorReorderError ? "#fef2f2" : pendingReorderCount > 0 ? "#ffffff" : "#f0fdf4",
            border: contractorReorderError
              ? "1px solid #fecaca"
              : pendingReorderCount > 0
                ? "1px solid #bfdbfe"
                : "1px solid #bbf7d0",
            color: contractorReorderError ? "#b91c1c" : pendingReorderCount > 0 ? "#1e40af" : "#166534",
          }}
        >
          {pendingReorderCount > 0 ? (
            <>
              <Spinner size={13} color="#1d4ed8" />
              <span>Saving order...</span>
            </>
          ) : contractorReorderError ? (
            <>
              <span>{contractorReorderError}</span>
              <button
                type="button"
                onClick={() => setContractorReorderError("")}
                style={{
                  background: "none",
                  border: "none",
                  color: "#b91c1c",
                  cursor: "pointer",
                  fontSize: "15px",
                  fontWeight: 700,
                  lineHeight: 1,
                  padding: "0 2px",
                }}
                aria-label="Dismiss error"
              >
                ×
              </button>
            </>
          ) : (
            <>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>Order saved</span>
            </>
          )}
        </div>
      )}
    </>
  );
}