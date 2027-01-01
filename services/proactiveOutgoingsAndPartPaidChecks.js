// Split module from services/proactiveChecks.js — verbatim extraction (no logic changes).

import { createHash } from "crypto";
import { isPlaceholderInvoice, isPlaceholderExpense, toSheetDateFormat, toInputDateFormat, parseVariableRetainerTag, sanitizeSpreadsheetTerms, DEFAULT_POST_MONTH_END_ALERT_DAYS, parsePostMonthEndAlertDays, formatTextForSheetUserEntered } from "../utils/helpers.js";
import { serialToDate } from "./utils/sheetValueUtils.js";
import { withRetry, colIndexToLetter, applySheetFontFormat, getSheetGid, sanitizeFormulaInput } from "./sheetsClient.js";
import { getAllClients } from "./workspaces.js";
import { redisClient, scanRedisKeys } from "./redisClient.js";
import { ensureAlertMemoryTab, queryAlertMemoryTargeted, updateAlertMemoryRowsBatch, appendAlertMemoryRow, updateHandledAlertHashesBatch, invalidateAlertMemoryCache } from "./alertMemory.js";
import { applyAlertRemovalToTriageData, PRECOMPUTED_KEY, scheduleWaitUntil_, writePrecomputedCache, TRIAGE_SESSION_TTL_SECONDS, writeTriageSessionWithCappedTtl_ } from "./alertState.js";
import { invalidatePrecomputedMemoryCache } from "./triageEngine.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../utils/yeJournalHelpers.js";
import { round2 } from "./commissionsScheduleEngine.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import { findForecastOnlyEmployeesInMonth_, applySalaryForecastResolution_, parseHeaderMonthMeta_, colIdxToLetter } from "./salariesService.js";
import { getEomPayrollRunTargetMonthsForClient_ } from "./eomTools.js";
import { syncExpenseBreakdownToClientSheetNative } from "./masterSyncEngine.js";
import { detectPLSectionForAccount, matchJournalTransactionsForCategory_, withClientPlClassifyWriteLock, acquireCoalescedPlOutgoingsSyncSlot, releaseCoalescedPlOutgoingsSyncSlot, consumeCoalescedPlOutgoingsSyncRerun, recordReleasedQuarantineCategory } from "./plQuarantineService.js";
import { isDirectRelationalWriteEnabled, provisionPlCategoryInOutgoingsDirect, updatePartPaidDateDirect } from "./relationalWorkspaceService.js";
import { updateJobFieldsDirect } from "./relationalWorkspaceJobsCoreService.js";
import { checkAutoLogErrorsFromEntities_, checkRetroactiveOutgoingsChangesFromEntities_, checkAutoLogInfiniteLoopsFromEntities_, checkStaleUnreconGapExpensesFromEntities_, checkQuarantinedPLCategoriesFromEntities_, checkPartPaidBalancesFromEntities_, checkSalaryForecastInActualMonthFromEntities_ } from "./proactiveEntityChecks.js";
import { parseConfirmedDate_, parseMoney_ } from "./proactiveChecks.js";
import { buildCleanCompletionByCategoryMap, isTransientLeaseTimeoutClearedByCleanRun } from "./alertFingerprint.js";

function cleanAutoLogVal_(v) {
  if (!v) return "";
  let s = String(v).trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizeAutoLogFieldName_(rawField) {
  const f = rawField.toLowerCase().trim();
  if (f.includes("day") || f.includes("extend")) return "invoice_days_to_pay";
  if (f.includes("paid date") || f.includes("fully paid")) return "invoice_paid_date";
  if (f.includes("client") || f.includes("customer")) return "client_name";
  if (f.includes("copied status") || f.includes("copied to conf")) return "copied_status";
  if (f.includes("revenue") || f.includes("amount")) return "amount";
  if (f.includes("status")) return "status";
  if (f.includes("date moved") || f.includes("sent date") || f.includes("invoice date")) return "invoice_date";
  return f.replace(/[^a-z0-9_]/g, "_");
}

function extractEntityFromAutoLogLine_(line) {
  const invMatch = line.match(/(?:Inv(?:oice)?\s*(?:#|no\.?)?\s*[:#]?\s*([A-Za-z0-9\-_]+))/i);
  let invNo = "";
  if (invMatch) {
    const candidate = invMatch[1].replace(/^#/, "").trim();
    if (candidate.toLowerCase() !== "s" && candidate.toLowerCase() !== "summary" && /\d/.test(candidate)) {
      invNo = candidate;
    }
  }

  const rowMatch = line.match(/Row\s*(\d+)/i);
  const rowNo = rowMatch ? rowMatch[1].trim() : "";

  let jobName = "";
  let endClientName = "";
  const clientJobMatch = line.match(/(?:Row\s*\d+,\s*|\(\s*)([^|\n]+)\s*\|\s*((?:[^,\n\-:\(\)]+|\([^,\n\-:\(\)]*\))+)/);
  if (clientJobMatch) {
    endClientName = clientJobMatch[1].trim();
    jobName = clientJobMatch[2].trim();
  }

  const slotMatch = line.match(/Slot\s*(\d+)/i);
  const slotNo = slotMatch ? slotMatch[1].trim() : "";

  return { invNo, rowNo, endClientName, jobName, slotNo };
}

function parseAutoLogLineTransitions_(line) {
  if (!line || !line.includes("->")) return [];
  const results = [];
  const matchedSpans = [];
  const seen = new Set();

  const recordMatch = (rawField, rawFrom, rawTo, span) => {
    const field = rawField.trim();
    const fromVal = cleanAutoLogVal_(rawFrom);
    const toVal = cleanAutoLogVal_(rawTo);
    if (field.length > 35 || !fromVal || !toVal || fromVal.toLowerCase() === toVal.toLowerCase()) {
      return;
    }
    const dedupKey = `${normalizeAutoLogFieldName_(field)}|${fromVal.toLowerCase()}|${toVal.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    results.push({ rawField: field, fromVal, toVal });
    if (span) matchedSpans.push(span);
  };

  // Pass 1: colon-separated field with single-quoted values (supports colons/apostrophes inside quotes and parens/symbols in field names)
  const pQuoted = /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'\s*->\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'(?=\s*(?:[\r\n,;]|$))/g;
  let m;
  while ((m = pQuoted.exec(line)) !== null) {
    recordMatch(m[1], m[2], m[3], [m.index, m.index + m[0].length]);
  }

  // Pass 2: colon-separated field with unquoted fallback values
  const pUnquoted = /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*([^':\r\n]+?)\s*->\s*([^':\r\n;]+?)(?=\s*(?:[\r\n,;]|$))/g;
  while ((m = pUnquoted.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }

  // Pass 3: colonless legacy patterns ("Extended days", "Date moved")
  const p2 = /(?:[-–•,:\n]|^)\s*(Extended days|Date moved)\s+('?[^':\r\n]+?'?)\s*->\s*('?[^':\r\n;]+?'?)(?=\s*(?:[\r\n,;]|$))/gi;
  while ((m = p2.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }

  return results;
}

export async function checkAutoLogErrors_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkAutoLogErrorsFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const rawData = sharedData?.autoLogData || [];
    const data = rawData.slice(0, 100);
    const gasLocks = sharedData?.gasLocks || null;
    if (!data.length && !gasLocks) return alerts;

    const errorRegex = /error:\s*([^\n\r]+)/i;
    const secondaryFailureRegex = /\b((?:oauth\s+token\s+(?:expired|revoked|invalid)|token\s+refresh\s+failed|http\s+(?:401|403|429|5\d\d)\b|unhandled\s+exception|exception:|fatal:|failed\s+to\s+(?:pull|sync|fetch|refresh|authenticate|connect|write|load))[^\n\r]*)/i;
    const errorsBySignature = new Map();
    const cleanByCategory = buildCleanCompletionByCategoryMap(data.map((row) => ({ timestamp: row?.[0], category: row?.[1], summary: row?.[2], details: row?.[3] })));

    const normalizeSignature = (text) =>
      String(text || "")
        .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}[^\s]*/g, "")
        .replace(/;\s*started at\s+\d{1,2}:\d{2}/gi, "")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
        .slice(0, 80);

    for (let r = 0; r < data.length; r++) {
      const row = data[r];
      const timestamp = row[0];
      const category = String(row[1] || "").trim();
      const summary = String(row[2] || "").trim();
      const details = String(row[3] || "").trim();

      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }

      // Extract error text, prioritizing the richer/more descriptive message
      const detailsMatch = details.match(errorRegex);
      const summaryMatch = summary.match(errorRegex);

      let rawErrorText = "";
      if (detailsMatch && detailsMatch[1]?.trim()) {
        const detailsErr = detailsMatch[1].trim();
        const summaryErr = summaryMatch ? summaryMatch[1]?.trim() : "";
        if (!summaryErr || detailsErr.length >= summaryErr.length) {
          rawErrorText = detailsErr;
        } else {
          rawErrorText = summaryErr;
        }
      } else if (summaryMatch && summaryMatch[1]?.trim()) {
        const summaryErr = summaryMatch[1].trim();
        if (details && !details.toLowerCase().includes(summaryErr.toLowerCase())) {
          rawErrorText = `${summaryErr} - ${details}`;
        } else if (details && details.length > summaryErr.length) {
          rawErrorText = details;
        } else {
          rawErrorText = summaryErr;
        }
      } else {
        const combinedText = `${summary}\n${details}`;
        const match = combinedText.match(errorRegex) || combinedText.match(secondaryFailureRegex);
        if (match && match[1]?.trim()) {
          rawErrorText = match[1].trim();
        }
      }

      rawErrorText = rawErrorText.replace(/[\r\n]+/g, " ").trim();
      if (!rawErrorText || isTransientLeaseTimeoutClearedByCleanRun({ errorText: rawErrorText, category, entryTimestamp: timestamp, entryIndex: r, cleanByCategory, gasLocks })) continue;

      const cleanSignature = normalizeSignature(rawErrorText);
      const tsStr = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || "");
      const detailsText = (details || rawErrorText).slice(0, 500);

      if (!errorsBySignature.has(cleanSignature)) {
        errorsBySignature.set(cleanSignature, {
          latestTs: tsStr,
          count: 1,
          category,
          summary,
          errorText: rawErrorText,
          detailsSnippet: detailsText,
        });
      } else {
        const item = errorsBySignature.get(cleanSignature);
        item.count += 1;
      }
    }

    // Also include any stale/timed-out GAS lock detected in DataChgAlert!B4:I4 before AutoLog self-heal completes
    if (gasLocks && typeof gasLocks === "object") {
      for (const lockKey of ["invoice", "expense", "crm"]) {
        const staleTimeout = gasLocks[lockKey]?.staleTimeout;
        if (!staleTimeout || !staleTimeout.errorText) continue;
        const cleanSig = normalizeSignature(staleTimeout.errorText);
        if (!errorsBySignature.has(cleanSig)) {
          errorsBySignature.set(cleanSig, {
            latestTs: staleTimeout.startedAt || new Date().toISOString(),
            count: 1,
            category: staleTimeout.category || lockKey.toUpperCase(),
            summary: staleTimeout.summary || "Error: Sequence Timeout",
            errorText: staleTimeout.errorText,
            detailsSnippet: `Error: ${staleTimeout.errorText}`,
          });
        }
      }
    }

    for (const [signature, info] of errorsBySignature.entries()) {
      const countNote = info.count > 1 ? ` (occurred ${info.count} times in last 100 logs)` : "";
      alerts.push({
        alertType: "autolog_error",
        alertKey: `autolog_error|${clientName}|${signature}`,
        legacyAlertKey: `autolog_error|${clientName}|${signature}`,
        heading: `Automation error${info.category ? ` in ${info.category}` : ""}`,
        detail: `Error in AutoLog: "${info.errorText}"${countNote}. Latest: ${info.latestTs || "recently"}.`,
        clientName,
        timestamp: info.latestTs,
        category: info.category,
        summary: info.summary,
        errorSnippet: info.errorText,
        occurrenceCount: String(info.count),
        detailsSnippet: info.detailsSnippet,
        rawSnippet: info.detailsSnippet,
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogErrors_ for ${clientName}:`, e.message);
  }
  return alerts;
}


export async function checkRetroactiveOutgoingsChanges_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkRetroactiveOutgoingsChangesFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const rawData = sharedData?.autoLogData || [];
    const data = rawData.slice(0, 100);
    if (!data.length) return alerts;

    const fyStartDateRaw =
      sharedData?.relationalBundle?.tenantKeyInfo?.fy_start_date ||
      sharedData?.keyInfo?.fy_start_date ||
      "";
    const seenSummaries = new Set();
    for (let r = 0; r < data.length; r++) {
      const row = data[r];
      const timestamp = row[0];
      const category = String(row[1] || "").trim();
      const summary = String(row[2] || "").trim();
      const details = String(row[3] || "").trim();

      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }

      // Detect P&L Outgoings updates from automated sequence or bank transaction fallbacks
      const isOutgoingsUpdate = summary.toLowerCase().startsWith("p&l outgoings updated:");
      const isBankTxnFallback = summary.toLowerCase().includes("bank transaction added from unreconciled") ||
        summary.toLowerCase().includes("bank transaction added from unrecon");

      if (isOutgoingsUpdate || isBankTxnFallback) {
        const dedupeKey = summary.toLowerCase();
        if (seenSummaries.has(dedupeKey)) continue;
        seenSummaries.add(dedupeKey);

        const tsStr = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || "");
        const alertKey = `retroactive_outgoings_update|${clientName}|${summary}`;
        const yeLink = classifyRetroactiveOutgoingsYeJournalLink({ summary, details, fyStartDateRaw });

        alerts.push({
          alertType: "retroactive_outgoings_update",
          alertKey,
          legacyAlertKey: alertKey,
          severity: "info",
          category: "Expenses",
          heading: summary,
          title: summary,
          detail: details,
          clientName,
          timestamp: tsStr,
          metadata: {
            summary,
            details,
            timestamp: tsStr,
            ...(yeLink.isYeJournalDriven
              ? {
                  yeJournalOrigin: yeLink.yeJournalOrigin,
                  yeJournalLabel: yeLink.yeJournalLabel,
                  yeJournalPeriodYm: yeLink.yeJournalPeriodYm,
                }
              : {}),
          }
        });
      }
    }
  } catch (e) {
    console.error(`Error in checkRetroactiveOutgoingsChanges_ for ${clientName}:`, e.message);
  }
  return alerts;
}


export function parseAutoLogTimestampMs_(ts) {
  if (!ts) return null;
  if (ts instanceof Date) {
    const t = ts.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 20000 && ts < 90000) {
    const dt = serialToDate(ts);
    return dt && !Number.isNaN(dt.getTime()) ? dt.getTime() : null;
  }
  const str = String(ts).trim();
  if (!str) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (Number.isFinite(num) && num > 20000 && num < 90000) {
      const dt = serialToDate(num);
      return dt && !Number.isNaN(dt.getTime()) ? dt.getTime() : null;
    }
  }
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const mSheet = str.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mSheet) {
    const mon = months[mSheet[2].toLowerCase()];
    if (mon !== undefined) {
      const yr = mSheet[3].length === 2 ? 2000 + parseInt(mSheet[3], 10) : parseInt(mSheet[3], 10);
      const dd = parseInt(mSheet[1], 10);
      const hh = mSheet[4] ? parseInt(mSheet[4], 10) : 0;
      const mm = mSheet[5] ? parseInt(mSheet[5], 10) : 0;
      const ss = mSheet[6] ? parseInt(mSheet[6], 10) : 0;
      return Date.UTC(yr, mon, dd, hh, mm, ss);
    }
  }
  const mUk = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mUk) {
    const yr = mUk[3].length === 2 ? 2000 + parseInt(mUk[3], 10) : parseInt(mUk[3], 10);
    const mon = parseInt(mUk[2], 10) - 1;
    const dd = parseInt(mUk[1], 10);
    const hh = mUk[4] ? parseInt(mUk[4], 10) : 0;
    const mm = mUk[5] ? parseInt(mUk[5], 10) : 0;
    const ss = mUk[6] ? parseInt(mUk[6], 10) : 0;
    return Date.UTC(yr, mon, dd, hh, mm, ss);
  }
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : parsed;
}

export function isAutoLogTimestampNewer_(newTs, oldTs) {
  if (!newTs || !oldTs) return false;
  const newStr = String(newTs).trim();
  const oldStr = String(oldTs).trim();
  if (!newStr || !oldStr || newStr === oldStr) return false;
  const newMs = parseAutoLogTimestampMs_(newTs);
  const oldMs = parseAutoLogTimestampMs_(oldTs);
  if (newMs !== null && oldMs !== null) {
    return newMs > oldMs;
  }
  return newStr !== oldStr;
}

function formatAutoLogTimestamp_(ts) {
  if (!ts) return "";
  if (ts instanceof Date && !Number.isNaN(ts.getTime())) {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const dd = String(ts.getDate()).padStart(2, "0");
    const mmm = months[ts.getMonth()];
    const yy = String(ts.getFullYear()).slice(-2);
    const hh = String(ts.getHours()).padStart(2, "0");
    const mm = String(ts.getMinutes()).padStart(2, "0");
    return `${dd}-${mmm}-${yy} ${hh}:${mm}`;
  }
  const str = String(ts).trim();
  const num = typeof ts === "number" ? ts : (/^\d{5}(?:\.\d+)?$/.test(str) ? parseFloat(str) : NaN);
  if (Number.isFinite(num) && num > 20000 && num < 90000) {
    const dt = serialToDate(num);
    if (dt && !Number.isNaN(dt.getTime())) {
      return formatAutoLogTimestamp_(dt);
    }
  }
  return str;
}

export async function checkAutoLogInfiniteLoops_(clientName, masterSheetId, sharedData) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.automationLogEntries)) {
    return checkAutoLogInfiniteLoopsFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const rawData = sharedData?.autoLogData || [];
    const data = rawData.slice(0, 100);
    if (!data.length) return alerts;

    const chronologicalRows = [...data].reverse();
    const transitionHistory = new Map();

    for (let r = 0; r < chronologicalRows.length; r++) {
      const row = chronologicalRows[r];
      const timestamp = row[0];
      const category = String(row[1] || "").trim();
      const details = String(row[3] || "");
      const lines = details.split(/\r?\n/);
      const tsStr = formatAutoLogTimestamp_(timestamp);

      let currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const lineEntity = extractEntityFromAutoLogLine_(line);
        const isNewRow = Boolean(lineEntity.rowNo && lineEntity.rowNo !== currentContext.rowNo);
        const hasOwnEntityWithoutInv = Boolean(
          !lineEntity.invNo && (lineEntity.rowNo || lineEntity.endClientName || lineEntity.jobName)
        );
        if (isNewRow) {
          currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };
        } else if (hasOwnEntityWithoutInv) {
          currentContext.invNo = "";
          currentContext.slotNo = "";
        }

        if (lineEntity.invNo) currentContext.invNo = lineEntity.invNo;
        if (lineEntity.rowNo) currentContext.rowNo = lineEntity.rowNo;
        if (lineEntity.endClientName) currentContext.endClientName = lineEntity.endClientName;
        if (lineEntity.jobName) currentContext.jobName = lineEntity.jobName;
        if (lineEntity.slotNo) currentContext.slotNo = lineEntity.slotNo;

        const transitions = parseAutoLogLineTransitions_(line);
        if (!transitions.length) continue;

        for (const t of transitions) {
          const invNo = lineEntity.invNo || currentContext.invNo;
          const rowNo = lineEntity.rowNo || currentContext.rowNo;
          const endClientName = lineEntity.endClientName || currentContext.endClientName;
          const jobName = lineEntity.jobName || currentContext.jobName;

          const entityKey = rowNo ? `row_${rowNo}`
            : (invNo ? `inv_${invNo}`
              : (jobName ? `job_${jobName.toLowerCase()}` : "unknown"));

          if (entityKey === "unknown") continue;

          const displayEntity = invNo
            ? `Invoice #${invNo}${rowNo ? ` (Row ${rowNo})` : ""}`
            : (rowNo
              ? `Row ${rowNo}${jobName ? ` (${jobName})` : ""}`
              : (jobName || "Job"));

          const normalizedField = normalizeAutoLogFieldName_(t.rawField);
          const key = `${entityKey}|${normalizedField}`;

          if (!transitionHistory.has(key)) transitionHistory.set(key, []);
          transitionHistory.get(key).push({
            runIndex: r,
            tsStr,
            category,
            line,
            rawField: t.rawField,
            fromVal: t.fromVal,
            toVal: t.toVal,
            displayEntity,
            endClientName: endClientName || "",
            jobName: jobName || "",
            rowNo: rowNo || "",
            invNo: invNo || "",
          });
        }
      }
    }

    // Evaluate full oscillations / flip-flops for each entity & field
    for (const [key, history] of transitionHistory.entries()) {
      if (history.length < 2) continue;

      // Pair from newest to oldest so the latest oscillation is anchored to the most recent
      // reversal and does not flip-flop when older transitions age out of the 100-row slice.
      const completedOscillations = [];
      let i = history.length - 1;
      while (i >= 0) {
        const tEnd = history[i];
        let revIdx = -1;
        for (let j = i - 1; j >= 0; j--) {
          const tPrev = history[j];
          if (
            tPrev.fromVal.toLowerCase() === tEnd.toVal.toLowerCase() &&
            tPrev.toVal.toLowerCase() === tEnd.fromVal.toLowerCase()
          ) {
            revIdx = j;
            break;
          }
        }

        if (revIdx !== -1) {
          const tStart = history[revIdx];
          completedOscillations.push({
            tStart,
            tEnd,
            intraRun: tStart.runIndex === tEnd.runIndex,
          });
          // Advance past the opening transition to ensure distinct cycles
          i = revIdx - 1;
        } else {
          i--;
        }
      }
      completedOscillations.reverse();

      // Require at least TWO full oscillations / flip-flops
      if (completedOscillations.length < 2) continue;

      const [entityKey, normalizedField] = key.split("|");
      const latestOsc = completedOscillations[completedOscillations.length - 1];
      const t1 = latestOsc.tStart;
      const t2 = latestOsc.tEnd;
      const allIntraRun = completedOscillations.every(o => o.intraRun);
      const conflictType = allIntraRun ? "intra_run" : "inter_run";

      let suggestion = "";
      if (normalizedField === "invoice_days_to_pay" || normalizedField === "invoice_paid_date") {
        suggestion = "Likely caused by invoice having a pay date recorded without a 'Paid' status, causing payment terms to fight with the overdue date extender.";
      } else if (normalizedField === "client_name") {
        const isMultiInvoiceSlotConflict = completedOscillations.some(
          (o) =>
            o.tStart.category === "INVOICES" &&
            o.tEnd.category === "INVOICES" &&
            o.tStart.invNo &&
            o.tEnd.invNo &&
            o.tStart.invNo !== o.tEnd.invNo
        );
        suggestion = isMultiInvoiceSlotConflict
          ? "Likely caused by multiple linked invoices on the same job referencing different customer names in accounting software (Xero)."
          : "Likely caused by a naming mismatch between accounting software (Xero) and CRM.";
      } else if (normalizedField === "copied_status") {
        suggestion = "Likely caused by Pipeline source data reverting copied status.";
      }

      const transition1 = allIntraRun
        ? `${t1.rawField}: ${t1.fromVal} -> ${t1.toVal}`
        : `At ${t1.tsStr}: ${t1.rawField} '${t1.fromVal}' -> '${t1.toVal}'`;
      const transition2 = allIntraRun
        ? `${t2.rawField}: ${t2.fromVal} -> ${t2.toVal}`
        : `At ${t2.tsStr}: ${t2.rawField} '${t2.fromVal}' -> '${t2.toVal}'`;

      const hint = suggestion ? ` Possible cause: ${suggestion}` : "";
      const countNote = `${completedOscillations.length} full oscillations detected across recent runs`;

      alerts.push({
        alertType: "infinite_loop",
        alertKey: `infinite_loop|${clientName}|${key}`,
        legacyAlertKey: `infinite_loop|${clientName}|${key}`,
        heading: `Automation conflict: ${t2.displayEntity}`,
        detail: `The automation is fighting itself on ${t2.displayEntity} (${t2.rawField}). ${transition1} was reversed by ${transition2} (${countNote}).${hint}`,
        clientName,
        timestamp: t2.tsStr,
        jobName: t2.jobName || t1.jobName,
        endClientName: t2.endClientName || t1.endClientName,
        confirmedRow: t2.rowNo || t1.rowNo,
        invoiceNo: t2.invNo || t1.invNo,
        fieldName: t2.rawField,
        conflictType,
        transition1,
        transition2,
        suggestion,
        occurrenceCount: String(completedOscillations.length),
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogInfiniteLoops_ for ${clientName}:`, e.message);
  }
  return alerts;
}


export async function checkStaleUnreconGapExpenses_(clientName, clientSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.outgoingItems)) {
    return checkStaleUnreconGapExpensesFromEntities_(clientName, sharedData);
  }
  const alerts = [];
  try {
    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(sharedData?.postMonthEndAlertDays, DEFAULT_POST_MONTH_END_ALERT_DAYS);
    const postMonthEndMs = graceDays * 24 * 60 * 60 * 1000;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const fmtDate = (d) => `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;

    // 1. Check Outgoings tab
    let outgoingsData = sharedData?.outgoingsData || null;
    if (!outgoingsData && clientSheetId && sheets) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.get({
          spreadsheetId: clientSheetId,
          ranges: ["Outgoings!A1:AZ350"],
          fields: "sheets(data(rowData(values(formattedValue,note))))"
        }));
        outgoingsData = resp.data?.sheets?.[0]?.data?.[0]?.rowData || [];
        if (sharedData) sharedData.outgoingsData = outgoingsData;
      } catch (e) {
        // Outgoings tab may not exist or error reading
      }
    }

    if (outgoingsData && outgoingsData.length >= 2) {
      const headerRow = outgoingsData[0]?.values || [];
      const colHeaders = headerRow.map(c => String(c?.formattedValue || "").trim());
      const mMap = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

      for (let rIdx = 1; rIdx < outgoingsData.length; rIdx++) {
        const rowCells = outgoingsData[rIdx]?.values || [];
        const contractor = String(rowCells[0]?.formattedValue || "").trim();
        if (!contractor) continue;
        const contrLower = contractor.toLowerCase();
        if (contrLower === "contractors" || contrLower.startsWith("total") || contrLower.startsWith("=")) continue;
        const isContractorRow = rIdx + 1 >= 13 && rIdx + 1 <= 110;

        for (let cIdx = 1; cIdx < rowCells.length; cIdx++) {
          const cell = rowCells[cIdx];
          const note = String(cell?.note || "");
          if (!note) continue;
          const rawCellStr = String(cell?.formattedValue ?? "").trim();
          const cellBudgetNum = parseMoney_(rawCellStr);
          if (rawCellStr !== "" && Math.abs(cellBudgetNum) < 0.01) continue;

          const blocks = note.split(/(?=\{App ID:)/i).map(b => b.trim()).filter(Boolean);
          let realReceivedTotal = 0;
          for (const blk of blocks) {
            const bId = blk.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const bDesc = blk.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const bSt = blk.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
            const bAmt = parseMoney_(blk.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
            if (["void", "deleted", "cancelled"].includes(bSt)) continue;
            if (!isPlaceholderExpense(bId, bDesc, bSt) && bAmt > 0.005) realReceivedTotal += bAmt;
          }
          realReceivedTotal = Math.round(realReceivedTotal * 100) / 100;

          const monthHeader = colHeaders[cIdx] || "";
          let monthYm = "";
          let monthEndDate = null;
          const hm = monthHeader.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s'-]*(\d{2,4})$/i);
          if (hm) {
            const mo0 = mMap[hm[1].toLowerCase().slice(0, 3)];
            const yr = hm[2].length === 2 ? 2000 + parseInt(hm[2], 10) : parseInt(hm[2], 10);
            if (mo0 !== undefined) {
              monthYm = `${yr}-${String(mo0 + 1).padStart(2, "0")}`;
              monthEndDate = new Date(yr, mo0 + 1, 0);
              monthEndDate.setHours(0, 0, 0, 0);
            }
          }

          for (const block of blocks) {
            const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const upperRef = (appId || block).toUpperCase();
            const isGapBlock =
              upperRef.includes("UNRECON-GAP") ||
              upperRef.includes("PLACE-GAP") ||
              upperRef.includes("MANUAL-GAP");
            const isContractorPlaceholderBlock =
              !isGapBlock &&
              isContractorRow &&
              !upperRef.includes("PLACE-COMM") &&
              (upperRef.includes("PLACE-EXP") || upperRef.includes("MANUAL-EXP") || upperRef.includes("MANUAL-ENTRY"));
            if (!isGapBlock && !isContractorPlaceholderBlock) continue;

            const amtStr = block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const amount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
            const status = block.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
            const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const desc = block.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";

            if (["paid", "complete", "received", "part-paid (paid)", "void", "deleted", "cancelled"].includes(status)) continue;
            if (amount < 0.01) continue;

            const recDate = parseConfirmedDate_(recDateRaw) || parseConfirmedDate_(monthHeader) || monthEndDate;
            const dueAnchor = monthEndDate && recDate ? (recDate > monthEndDate ? recDate : monthEndDate) : (recDate || monthEndDate);
            if (!dueAnchor) continue;

            const diffMs = today.getTime() - dueAnchor.getTime();
            if (diffMs > postMonthEndMs) {
              const daysOverdue = Math.floor(diffMs / (24 * 60 * 60 * 1000));
              const weeksAgo = Math.floor(daysOverdue / 7);
              const recDateFormatted = fmtDate(recDate || dueAnchor);
              const colLetter = colIndexToLetter(cIdx + 1);
              const cellCoord = `${colLetter}${rIdx + 1}`;
              const prefix = isGapBlock ? "UNRECON-GAP" : "PLACE-EXP";
              const safeAppId = (appId && appId !== "UNRECON-GAP") ? appId : `${prefix}-${monthHeader}-${contractor.replace(/[^a-zA-Z0-9]/g, "")}-${cellCoord}`;
              const overdueDesc = daysOverdue < 14 ? `${daysOverdue} days overdue` : `${weeksAgo} weeks ago - overdue`;
              const heading = isGapBlock ? "Overdue contractor balance" : "Unreceived contractor placeholder";
              const detail = isGapBlock
                ? `${contractor} (${monthHeader || "Outgoings"}): balance [${appId || "Gap"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`
                : `${contractor} (${monthHeader || "Contractors"}): placeholder [${appId || "Placeholder"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`;
              const cellBudgetTotal = cellBudgetNum > 0.005 ? cellBudgetNum : Math.round((realReceivedTotal + amount) * 100) / 100;

              alerts.push({
                alertType: "stale_unrecon_gap",
                alertKey: `stale_unrecon_gap|${clientName}|${safeAppId}|${recDateFormatted}`,
                legacyAlertKey: `stale_unrecon_gap|${clientName}|${safeAppId}`,
                heading,
                detail,
                contractor,
                jobName: contractor,
                endClientName: contractor,
                month: monthHeader,
                cellCoord,
                appId,
                amount: amount.toFixed(2),
                recDate: recDateFormatted,
                daysOverdue: String(daysOverdue),
                weeksAgo: String(weeksAgo),
                isGapBlock,
                realReceivedTotal: realReceivedTotal.toFixed(2),
                cellBudgetTotal: cellBudgetTotal.toFixed(2),
                sourceTab: "Outgoings",
                rowNum: rIdx + 1,
                periodYm: monthYm,
                stableJobKey: safeAppId,
                metadata: {
                  sourceTab: "Outgoings",
                  contractor,
                  jobName: contractor,
                  endClientName: contractor,
                  month: monthHeader,
                  cellCoord,
                  appId,
                  amount: amount.toFixed(2),
                  recDate: recDateFormatted,
                  payDate: payDateRaw,
                  daysOverdue: String(daysOverdue),
                  weeksAgo: String(weeksAgo),
                  isGapBlock,
                  realReceivedTotal: realReceivedTotal.toFixed(2),
                  cellBudgetTotal: cellBudgetTotal.toFixed(2),
                  description: desc || (isGapBlock ? "Manual/Unaccounted balance (Gap)" : "Unreceived placeholder entry"),
                  rowNum: rIdx + 1,
                  periodYm: monthYm,
                  stableJobKey: safeAppId,
                }
              });
            }
          }
        }
      }
    }
  } catch (e) {
    console.error(`Error in checkStaleUnreconGapExpenses_ for ${clientName}:`, e.message);
  }
  return alerts;
}


// detectPLSectionForAccount moved to ./plQuarantineService.js and re-exported above.

export async function checkQuarantinedPLCategories_(clientName, masterSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.quarantinedPlCategories)) {
    return checkQuarantinedPLCategoriesFromEntities_(clientName, masterSheetId, sharedData);
  }
  const alerts = [];
  try {
    let plFromAppRows = [];
    let rows = [];
    const relBundle = sharedData?.relationalBundle;
    if (relBundle && Array.isArray(relBundle.plCompQuarantineRows)) {
      rows = relBundle.plCompQuarantineRows;
      plFromAppRows = Array.isArray(relBundle.plFromAppColA) ? relBundle.plFromAppColA : [];
    } else {
      if (!masterSheetId || !sheets) return alerts;

      let compResp = null;
      try {
        compResp = await withRetry(() =>
          sheets.spreadsheets.values.batchGet({
            spreadsheetId: masterSheetId,
            ranges: [
              "PLComp!B180:B229",
              "PLFromApp!A1:A350"
            ]
          })
        );
        plFromAppRows = compResp.data.valueRanges?.[1]?.values || [];
      } catch (_) {
        // Fallback to PLComp alone if PLFromApp is not found on master sheet
        compResp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: masterSheetId,
            range: "PLComp!B180:B229"
          })
        );
      }

      rows = compResp.data.valueRanges ? (compResp.data.valueRanges[0]?.values || []) : (compResp.data.values || []);
    }
    const quarantinedCats = [];
    rows.forEach((r, idx) => {
      const val = String(r[0] || "").trim();
      const lower = val.toLowerCase();
      const isInvalid = !val || val.startsWith("#") || lower.includes("#n/a") ||
        lower.includes("#ref!") || lower.includes("#value!") ||
        lower.includes("#name?") || lower.includes("#error!") ||
        lower === "extra ignore";
      if (!isInvalid) {
        quarantinedCats.push({ name: val, rowNum: 180 + idx });
      }
    });

    if (quarantinedCats.length === 0) return alerts;

    // Check AutoLog for recent quarantine timestamp/details if available
    const autoLogData = sharedData?.autoLogData || [];
    const logDetailsMap = new Map();
    for (let i = 0; i < Math.min(autoLogData.length, 100); i++) {
      const logSummary = String(autoLogData[i]?.[2] || "").trim();
      const match = logSummary.match(/New P&L Category Quarantined:\s*"([^"]+)"/i);
      if (match) {
        const catName = match[1].trim();
        const ts = autoLogData[i]?.[0];
        const tsStr = ts instanceof Date ? ts.toISOString() : String(ts || "");
        if (!logDetailsMap.has(catName.toLowerCase())) {
          logDetailsMap.set(catName.toLowerCase(), {
            timestamp: tsStr,
            details: String(autoLogData[i]?.[3] || "").trim()
          });
        }
      }
    }

    for (const q of quarantinedCats) {
      const catName = q.name;
      const cleanCat = String(catName || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      const isOtherExpenses = /^other\s+expenses?$/i.test(cleanCat);
      const logInfo = logDetailsMap.get(catName.toLowerCase());
      const tsStr = logInfo?.timestamp || new Date().toISOString();
      const alertKey = `unmapped_pl_category|${clientName}|${catName}`;
      const sectionInfo = detectPLSectionForAccount(plFromAppRows, catName);
      const suggestedChoice = isOtherExpenses
        ? "non_delivery_expense"
        : (sectionInfo?.suggestedClassification || "delivery_expense");

      alerts.push({
        alertType: "unmapped_pl_category",
        alertKey,
        legacyAlertKey: `unmapped_pl_category|${clientName}|${catName}`,
        severity: "actionable",
        category: "Expenses",
        heading: `Unmapped P&L category: "${catName}"`,
        title: `Unmapped P&L category: "${catName}"`,
        categoryName: catName,
        cleanName: catName,
        quarantineRow: q.rowNum,
        plSection: sectionInfo?.rawSection || null,
        plSectionType: sectionInfo?.sectionType || null,
        suggestedClassification: suggestedChoice,
        detail: `The nominal account "${catName}" was detected in the P&L report${sectionInfo?.sectionType ? ` under ${sectionInfo.sectionType}` : ""} but has not yet been classified. It has been temporarily quarantined to protect expenses from unverified accounts. Please choose how this account should be classified.`,
        clientName,
        timestamp: tsStr,
        metadata: {
          clientName,
          categoryName: catName,
          cleanName: catName,
          quarantineRow: q.rowNum,
          masterSheetId,
          timestamp: tsStr,
          logDetails: logInfo?.details || "",
          plSection: sectionInfo?.rawSection || null,
          plSectionType: sectionInfo?.sectionType || null,
          suggestedClassification: suggestedChoice
        }
      });
    }
  } catch (e) {
    console.error(`Error in checkQuarantinedPLCategories_ for ${clientName}:`, e.message);
    sharedData?._failedProactiveTypes?.add?.("unmapped_pl_category");
  }
  return alerts;
}


/**
 * Pushes historical and forecast P&L amounts for a category directly from Master Sheet (PLFromApp / PLComp)
 * to the newly created row on Outgoings (Columns G onwards).
 */
/**
 * Parses P&L / Outgoings header strings like "Jul 26", "July 2026", or ISO dates into "YYYY-MM".
 */
function parsePLHeaderToMonthKey_(str) {
  if (str === null || str === undefined || str === "") return null;
  if (typeof str === "number" && Number.isFinite(str) && str > 20000 && str < 80000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(str) * 86400000);
    if (!Number.isNaN(dt.getTime()) && dt.getUTCFullYear() > 2010) {
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(str).trim();
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 20000 && serial < 80000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000);
      if (!Number.isNaN(dt.getTime()) && dt.getUTCFullYear() > 2010) {
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }
  const m = s.match(/^([A-Za-z]{3})[\s\-_]*(\d{2})$/);
  if (m) {
    const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const mIdx = monthNames.indexOf(m[1].toLowerCase());
    if (mIdx !== -1) {
      const yr = 2000 + parseInt(m[2], 10);
      return `${yr}-${String(mIdx + 1).padStart(2, '0')}`;
    }
  }
  const mLong = s.match(/^([A-Za-z]+)[\s\-_]*(\d{2,4})$/);
  if (mLong) {
    const monthNamesLong = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    const mIdx = monthNamesLong.indexOf(mLong[1].toLowerCase());
    if (mIdx !== -1) {
      let yr = parseInt(mLong[2], 10);
      if (yr < 100) yr += 2000;
      return `${yr}-${String(mIdx + 1).padStart(2, '0')}`;
    }
  }
  const d = new Date(s);
  if (!isNaN(d.getTime()) && d.getFullYear() > 2010) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  return null;
}

/**
 * Converts a 1-indexed column number to an A1 notation column letter.
 */
function colIndexToA1_(colIdx) {
  let temp = colIdx;
  let letter = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

/**
 * Computes monthly P&L columns (G onwards) and currency formatting targets for an Outgoings row.
 */
export function computeOutgoingsPLRowValues_(categoryName, targetSheetRow, plAppRows, plCompRows, outHeaders, templateRow) {
  const normClean = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
  if (!outHeaders || outHeaders.length <= 6) return null;

  const monthlyAmounts = new Map(); // 'YYYY-MM' -> number

  if (Array.isArray(plAppRows) && plAppRows.length > 0) {
    const plAppHeaders = plAppRows[0] || [];
    const plAppCatRow = normClean
      ? plAppRows.slice(1).find(r => {
          const name = String(r?.[0] || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          return Boolean(name) && name === normClean;
        })
      : null;

    if (plAppCatRow) {
      for (let c = 1; c < plAppHeaders.length; c++) {
        const mKey = parsePLHeaderToMonthKey_(plAppHeaders[c]);
        if (mKey) {
          const val = parseFloat(String(plAppCatRow[c] || "0").replace(/[£$€,\s]/g, "")) || 0;
          monthlyAmounts.set(mKey, val);
        }
      }
    }
  }

  if (Array.isArray(plCompRows) && plCompRows.length > 0) {
    const plCompHeaders = plCompRows[0] || [];
    const plCompCatRow = normClean
      ? plCompRows.slice(1).find(r => {
          const bVal = String(r?.[1] || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          const eVal = String(r?.[4] || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          return (Boolean(bVal) && bVal === normClean) || (Boolean(eVal) && eVal === normClean);
        })
      : null;

    if (plCompCatRow) {
      // Pass 1: Standard PLFromApp columns (F..K => indices 5..10)
      for (let c = 5; c <= Math.min(10, plCompHeaders.length - 1); c++) {
        const hStr = plCompHeaders[c];
        if (!hStr) continue;
        const mKey = parsePLHeaderToMonthKey_(hStr);
        if (mKey) {
          const val = parseFloat(String(plCompCatRow[c] || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (val !== 0 || !monthlyAmounts.has(mKey)) {
            monthlyAmounts.set(mKey, val);
          }
        }
      }
      // Pass 2: Combined PLComp columns with PLAdds (T..Y => indices 19..24),
      // skipping M..R (12..17) which only contain PLAdds adjustments.
      for (let c = 19; c <= Math.min(24, plCompHeaders.length - 1); c++) {
        const hStr = plCompHeaders[c];
        if (!hStr) continue;
        const rawCell = plCompCatRow[c];
        if (rawCell === "" || rawCell === null || rawCell === undefined) continue;
        const mKey = parsePLHeaderToMonthKey_(hStr);
        if (mKey) {
          const val = parseFloat(String(rawCell).replace(/[£$€,\s]/g, "")) || 0;
          if (val !== 0 || !monthlyAmounts.has(mKey)) {
            monthlyAmounts.set(mKey, val);
          }
        }
      }
    }
  }

  const maxCols = Math.max(outHeaders.length, templateRow.length, 50);
  const rowValues = [];
  const decimalColIndices = [];

  for (let c = 6; c < maxCols; c++) {
    const tmplVal = templateRow[c] !== undefined ? String(templateRow[c]).trim() : "";
    const headerStr = outHeaders[c] !== undefined ? String(outHeaders[c]).trim() : "";

    // A. If template row has a formula (e.g. "=SUM(G126:S126)"), adapt and preserve it
    if (tmplVal.startsWith("=")) {
      const adaptedFormula = tmplVal.replace(/(?<=[A-Za-z])126(?!\d)/g, String(targetSheetRow));
      rowValues.push(adaptedFormula);
      continue;
    }

    // B. If column header is empty/spacer or not a month, keep it completely blank ("")
    const mKey = parsePLHeaderToMonthKey_(headerStr);
    if (!mKey) {
      rowValues.push("");
      continue;
    }

    // C. Valid month column: if an amount exists from P&L, write it; otherwise keep blank ("")
    const amount = monthlyAmounts.get(mKey);
    if (amount !== undefined && amount !== 0) {
      rowValues.push(amount);
      if (Math.abs(amount % 1) > 0.001) {
        decimalColIndices.push(c);
      }
    } else {
      rowValues.push("");
    }
  }

  return {
    rowValues,
    decimalColIndices,
    endColLetter: colIndexToA1_(6 + rowValues.length),
  };
}

/**
 * Applies Arial 9pt font and optional currency decimal formatting to an Outgoings row.
 */
async function applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, decimalColIndices = []) {
  try {
    const outSheetId = await getSheetGid(sheets, clientSheetId, "Outgoings");
    const requests = [
      {
        repeatCell: {
          range: {
            sheetId: outSheetId,
            startRowIndex: targetSheetRow - 1,
            endRowIndex: targetSheetRow,
            startColumnIndex: 0,
            endColumnIndex: 50
          },
          cell: {
            userEnteredFormat: {
              textFormat: {
                fontFamily: "Arial",
                fontSize: 9
              }
            }
          },
          fields: "userEnteredFormat.textFormat.fontFamily,userEnteredFormat.textFormat.fontSize"
        }
      },
      ...decimalColIndices.map(colIdx => ({
        repeatCell: {
          range: {
            sheetId: outSheetId,
            startRowIndex: targetSheetRow - 1,
            endRowIndex: targetSheetRow,
            startColumnIndex: colIdx,
            endColumnIndex: colIdx + 1
          },
          cell: {
            userEnteredFormat: {
              numberFormat: {
                type: "CURRENCY",
                pattern: "\"£\"#,##0.00"
              }
            }
          },
          fields: "userEnteredFormat.numberFormat"
        }
      }))
    ];

    await withRetry(() => sheets.spreadsheets.batchUpdate({
      spreadsheetId: clientSheetId,
      requestBody: { requests }
    }));
  } catch (fmtErr) {
    console.warn("[P&L Amount Push] Could not apply row formatting:", fmtErr.message);
  }
}

export async function pushCategoryPLAmountsToOutgoings_(sheets, masterSheetId, clientSheetId, categoryName, targetSheetRow, options = {}) {
  if (!masterSheetId || !clientSheetId || !categoryName || !targetSheetRow) return false;
  if (Number(targetSheetRow) === 225 || Number(targetSheetRow) === 226 || Number(targetSheetRow) === 238) return false;
  const normClean = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
  if (normClean === "recharged expenses (forecast)" || normClean === "recharged expenses recovery") return false;

  const [plAppRes, plCompRes, outHRes, tmplRes] = await Promise.all([
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: masterSheetId,
      range: "PLFromApp!A1:AZ100"
    })).catch((e) => {
      console.warn("[P&L Amount Push] Could not read PLFromApp:", e.message);
      return null;
    }),
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: masterSheetId,
      range: "PLComp!A1:AZ200"
    })).catch((e) => {
      console.warn("[P&L Amount Push] Could not read PLComp:", e.message);
      return null;
    }),
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: "Outgoings!1:1"
    })),
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: "Outgoings!126:126",
      valueRenderOption: "FORMULA"
    }))
  ]);

  const computed = computeOutgoingsPLRowValues_(
    categoryName,
    targetSheetRow,
    plAppRes?.data?.values || [],
    plCompRes?.data?.values || [],
    outHRes.data.values?.[0] || [],
    tmplRes.data.values?.[0] || []
  );
  if (!computed) return false;

  const { rowValues, decimalColIndices, endColLetter } = computed;
  const startColLetter = "G";

  await withRetry(() => sheets.spreadsheets.values.update({
    spreadsheetId: clientSheetId,
    range: `Outgoings!${startColLetter}${targetSheetRow}:${endColLetter}${targetSheetRow}`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [rowValues] },
    _deferBackgroundRecompute: true,
  }));

  if (Array.isArray(options?.deferredFormattingTasks)) {
    options.deferredFormattingTasks.push(() =>
      applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, decimalColIndices)
    );
  } else {
    await applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, decimalColIndices);
  }

  const nonZeroCount = rowValues.filter(v => typeof v === "number" && v !== 0).length;
  console.log(`[P&L Amount Push] Successfully populated row ${targetSheetRow} (${nonZeroCount} actual months, formulas preserved, spacers blank) into Outgoings!${startColLetter}${targetSheetRow}:${endColLetter}${targetSheetRow} for "${categoryName}".`);
  return true;
}

export async function ensureCategoryInOutgoings_(sheets, clientSheetId, categoryName, isDeliveryExpense = false, masterSheetId = null, options = {}) {
  if (!clientSheetId || !categoryName) return null;
  const directProv = await provisionPlCategoryInOutgoingsDirect({
    clientSheetId,
    clientName: options?.clientName || "",
    categoryName,
    isDeliveryExpense,
    masterSheetId,
    options,
  });
  if (directProv?.handled) {
    return directProv.result;
  }
  const cleanName = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim();
  const normClean = cleanName.toLowerCase();
  if (normClean === "recharged expenses (forecast)" || normClean === "recharged expenses recovery") return null;

  const MIN_CATEGORY_ROW = 126;
  const MAX_CATEGORY_ROW = 223; // Fixed: Last usable row of the Other expenses section is Row 223
  const prefetched = options?.prefetched || null;
  const deferredFormattingTasks = Array.isArray(options?.deferredFormattingTasks) ? options.deferredFormattingTasks : null;

  let rows = prefetched?.outRows || null;
  let outHeaders = prefetched?.outHeaders || null;
  let templateRow = prefetched?.templateRow || null;
  let jnlsRows = prefetched?.jnlsRows ?? null;
  let plAppRows = prefetched?.plAppRows ?? null;
  let plCompRows = prefetched?.plCompRows ?? null;

  // Read Client Outgoings and Master inputs in one parallel wave when not already prefetched
  if (!rows || (masterSheetId && (!outHeaders || !templateRow || jnlsRows === null || plAppRows === null || plCompRows === null))) {
    const [clientBatchRes, clientTmplRes, masterBatchRes] = await Promise.all([
      (!rows || (masterSheetId && !outHeaders))
        ? withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetId,
          ranges: masterSheetId
            ? [`Outgoings!A124:A${MAX_CATEGORY_ROW + 2}`, "Outgoings!1:1"]
            : [`Outgoings!A124:A${MAX_CATEGORY_ROW + 2}`],
        }))
        : Promise.resolve(null),
      masterSheetId && !templateRow
        ? withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Outgoings!126:126",
          valueRenderOption: "FORMULA",
        })).catch(() => null)
        : Promise.resolve(null),
      masterSheetId && (jnlsRows === null || plAppRows === null || plCompRows === null)
        ? withRetry(() => sheets.spreadsheets.values.batchGet({
          spreadsheetId: masterSheetId,
          ranges: ["JnlsFromApp!A2:G500", "PLFromApp!A1:AZ100", "PLComp!A1:AZ200"],
        })).catch((err) => {
          console.warn(`[Outgoings Provision] Batch master read warning: ${err.message}`);
          return null;
        })
        : Promise.resolve(null),
    ]);

    if (clientBatchRes?.data?.valueRanges) {
      if (!rows) rows = clientBatchRes.data.valueRanges[0]?.values || [];
      if (masterSheetId && !outHeaders) outHeaders = clientBatchRes.data.valueRanges[1]?.values?.[0] || [];
    }
    if (clientTmplRes && !templateRow) {
      templateRow = clientTmplRes.data?.values?.[0] || [];
    }
    if (masterBatchRes?.data?.valueRanges) {
      if (jnlsRows === null) jnlsRows = masterBatchRes.data.valueRanges[0]?.values || [];
      if (plAppRows === null) plAppRows = masterBatchRes.data.valueRanges[1]?.values || [];
      if (plCompRows === null) plCompRows = masterBatchRes.data.valueRanges[2]?.values || [];
    }
  }

  rows = rows || [];
  const existingCats = new Set();
  const populatedCategoryRows = [];

  // Gather existing populated categories strictly within rows 126 up to 223
  for (let r = MIN_CATEGORY_ROW; r <= MAX_CATEGORY_ROW; r++) {
    const raw = String(rows[r - 124]?.[0] || "").trim();
    const lower = raw.toLowerCase();

    if (
      raw &&
      !raw.startsWith("#") &&
      !lower.includes("#n/a") &&
      !lower.startsWith("total") &&
      !lower.startsWith("---") &&
      !lower.startsWith("===") &&
      lower !== "other expenses" &&
      lower !== "recharged expenses (forecast)" &&
      lower !== "recharged expenses recovery"
    ) {
      const norm = raw.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      existingCats.add(norm);
      populatedCategoryRows.push(r);
    }
  }

  // If already exists on Outgoings, nothing to do
  if (existingCats.has(normClean)) {
    console.log(`[Outgoings Provision] Category "${cleanName}" already exists on Outgoings tab.`);
    return { alreadyExisted: true };
  }

  // Target row: strictly the first blank row UNDERNEATH ALL EXISTING CATEGORIES.
  // We take Math.max of all populated category rows across the entire expense section (both overheads and direct expenses).
  // This guarantees we never place it into row 125 or any intermediate gap within "Other expenses".
  const maxUsedCategoryRow = populatedCategoryRows.length > 0 ? Math.max(...populatedCategoryRows) : (MIN_CATEGORY_ROW - 1);
  const targetSheetRow = maxUsedCategoryRow + 1;

  if (targetSheetRow > MAX_CATEGORY_ROW) {
    console.warn(`[Outgoings Provision] Cannot insert "${cleanName}": row ${targetSheetRow} exceeds maximum usable category row ${MAX_CATEGORY_ROW}.`);
    return null;
  }

  // Determine VAT setting:
  // Default to "Yes". If actual transactions exist in JnlsFromApp for this category, base on them:
  // - If any matching transaction has VAT > 0, set "Yes".
  // - If matching transactions exist and all have VAT == 0, set "No".
  // - If no matching transactions exist, default to "Yes".
  let vatSetting = "Yes";
  if (masterSheetId && Array.isArray(jnlsRows)) {
    try {
      const matchingTxns = matchJournalTransactionsForCategory_(
        jnlsRows,
        normClean,
        (r) => r?.[6],
        (r) => r?.[1]
      );

      if (matchingTxns.length > 0) {
        const hasVat = matchingTxns.some(r => {
          const v = parseFloat(String(r[3] || "0").replace(/[£$€,\s]/g, "")) || 0;
          return Math.abs(v) > 0.001;
        });
        vatSetting = hasVat ? "Yes" : "No";
        console.log(`[Outgoings Provision] Determined VAT setting "${vatSetting}" from ${matchingTxns.length} matching transaction(s) in JnlsFromApp for "${cleanName}".`);
      } else {
        console.log(`[Outgoings Provision] No transactions in JnlsFromApp for "${cleanName}". Defaulting VAT to "Yes".`);
      }
    } catch (jnlErr) {
      console.warn(`[Outgoings Provision] Error checking JnlsFromApp for VAT: ${jnlErr.message}. Defaulting VAT to "Yes".`);
    }
  }

  const defaults = [
    vatSetting,
    "Curr",
    "Curr",
    isDeliveryExpense ? "100%" : "0%",
    "100%"
  ];
  const metaCells = [formatTextForSheetUserEntered(String(cleanName || "")), ...defaults];

  let computedPL = null;
  if (masterSheetId && Array.isArray(outHeaders) && Array.isArray(templateRow)) {
    try {
      computedPL = computeOutgoingsPLRowValues_(
        cleanName,
        targetSheetRow,
        plAppRows || [],
        plCompRows || [],
        outHeaders,
        templateRow
      );
    } catch (plErr) {
      console.warn(`[Outgoings Provision] Could not compute P&L amounts for "${cleanName}":`, plErr.message);
      computedPL = null;
    }
  }

  // Write Columns A:F + G onwards in ONE atomic values.update so Client Sheet / Supabase only persists and recomputes once
  if (computedPL) {
    const combinedRow = [...metaCells, ...computedPL.rowValues];
    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `Outgoings!A${targetSheetRow}:${computedPL.endColLetter}${targetSheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [combinedRow] },
      _deferBackgroundRecompute: true,
    }));

    const nonZeroCount = computedPL.rowValues.filter(v => typeof v === "number" && v !== 0).length;
    console.log(`[P&L Amount Push] Successfully populated row ${targetSheetRow} (${nonZeroCount} actual months, formulas preserved, spacers blank) into Outgoings!A${targetSheetRow}:${computedPL.endColLetter}${targetSheetRow} for "${cleanName}".`);

    const fmtTask = () => applyOutgoingsRowFormatting_(sheets, clientSheetId, targetSheetRow, computedPL.decimalColIndices);
    if (deferredFormattingTasks) {
      deferredFormattingTasks.push(fmtTask);
    } else {
      await fmtTask();
    }
  } else {
    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `Outgoings!A${targetSheetRow}:F${targetSheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [metaCells] },
      _deferBackgroundRecompute: true,
    }));

    const fmtTask = () => applySheetFontFormat(sheets, clientSheetId, "Outgoings", targetSheetRow - 1, targetSheetRow, 0, 50, "Arial", 9);
    if (deferredFormattingTasks) {
      deferredFormattingTasks.push(fmtTask);
    } else {
      await fmtTask();
    }
  }

  console.log(`[Outgoings Provision] Successfully inserted "${cleanName}" into Outgoings!Row ${targetSheetRow} (${isDeliveryExpense ? "CoS" : "Overhead"}, VAT: ${vatSetting}).`);
  return { targetSheetRow, cleanName, vatSetting };
}

const _inFlightOutgoingsClassifySync = new Map();
const _queuedOutgoingsClassifySync = new Set();

async function runCoalescedOutgoingsBreakdownSync_(clientName) {
  const clientKey = String(clientName || "").trim().toLowerCase();
  if (!clientKey) return;
  if (_inFlightOutgoingsClassifySync.has(clientKey)) {
    _queuedOutgoingsClassifySync.add(clientKey);
    return;
  }
  const slot = await acquireCoalescedPlOutgoingsSyncSlot(clientName);
  if (!slot.acquired) {
    return;
  }
  const runPromise = (async () => {
    try {
      do {
        _queuedOutgoingsClassifySync.delete(clientKey);
        try {
          await syncExpenseBreakdownToClientSheetNative(null, clientName);
        } catch (err) {
          console.warn("⚠️ Native ExpenseBreakdown sync error:", err?.message || err);
        }
        try {
          await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName);
        } catch (_) { }
      } while (
        _queuedOutgoingsClassifySync.delete(clientKey) ||
        (slot.distributed && (await consumeCoalescedPlOutgoingsSyncRerun(clientName)))
      );
    } finally {
      if (slot.distributed) {
        await releaseCoalescedPlOutgoingsSyncSlot(clientName, slot.token);
      }
    }
  })();
  _inFlightOutgoingsClassifySync.set(clientKey, runPromise);
  try {
    await runPromise;
  } finally {
    if (_inFlightOutgoingsClassifySync.get(clientKey) === runPromise) {
      _inFlightOutgoingsClassifySync.delete(clientKey);
    }
  }
}

export async function handleClassifyPLCategory(sheets, {
  clientName,
  categoryName,
  classification,
  automationCommanderSheetId,
  masterSheetId,
  clientSheetId,
  userEmail,
  isAdmin = false,
  sessionId,
  alertKey: providedAlertKey,
  fingerprintHash: providedFp
}) {
  if (!clientName || !categoryName || !classification) {
    throw new Error("Missing clientName, categoryName, or classification");
  }
  const tStart = Date.now();
  const timings = {};

  // Sanitize category name if a formatted heading was passed
  let cleanCategory = String(categoryName || "").trim();
  const headingMatch = cleanCategory.match(/Unmapped P&L (?:category|Account):\s*["“]?([^"”]+)["”]?/i);
  if (headingMatch) {
    cleanCategory = headingMatch[1].trim();
  }
  cleanCategory = cleanCategory.replace(/^["“]+|["”]+$/g, "").trim();
  categoryName = cleanCategory;

  if (categoryName.startsWith("#") || categoryName.toLowerCase().includes("#n/a")) {
    throw new Error(`Cannot classify invalid error value as category: "${categoryName}"`);
  }

  // 1. Resolve masterSheetId and clientSheetId (Supabase context first to avoid Sheets calls in pure_relational)
  const supaCtx = await resolveSupabaseSheetContext({
    clientName,
    spreadsheetId: masterSheetId || clientSheetId || "",
  }).catch(() => null);
  let targetMasterSheetId = masterSheetId || supaCtx?.masterSheetId || "";
  let targetClientSheetId = clientSheetId || supaCtx?.clientSheetId || "";
  if ((!targetMasterSheetId || (!targetClientSheetId && supaCtx?.masterMode !== "supabase")) && sheets) {
    const clientsData = await getAllClients(sheets, { isAdmin: true }, false, automationCommanderSheetId);
    const clientObj = clientsData?.clientsObj?.[clientName];
    if (!targetMasterSheetId) targetMasterSheetId = clientObj?.masterSheetId;
    if (!targetClientSheetId) targetClientSheetId = clientObj?.clientSheetId;
  }
  if (!targetMasterSheetId && supaCtx?.masterMode === "supabase" && supaCtx?.clientId) {
    targetMasterSheetId = `rel:${supaCtx.clientId}`;
  }
  if (!targetMasterSheetId) {
    throw new Error(`Could not find Master Sheet ID for client "${clientName}"`);
  }
  masterSheetId = targetMasterSheetId;

  if (!targetClientSheetId && supaCtx?.masterMode !== "supabase" && sheets) {
    try {
      const x28Res = await withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: masterSheetId,
        range: "KeyInfo!X28"
      }));
      targetClientSheetId = String(x28Res.data.values?.[0]?.[0] || "").trim();
    } catch (e) { }
  }

  const cleanName = categoryName.replace(/^\d+\s*[-–]\s*/, "").trim();

  const CLASSIFICATION_LABELS = {
    delivery_expense: "Delivery expense",
    non_delivery_expense: "Non-delivery expense",
    revenue: "Revenue",
    cos_staff: "CoS staff cost",
    non_cos_staff: "Non-CoS staff cost",
    contractor: "Track as a Contractor",
    passthrough: "Track as pass-through",
    corporation_tax: "Corporation tax",
    depreciation: "Depreciation",
    non_operating_income: "Non-operating income",
    non_operating_expense: "Non-operating expense",
    ignore: "Ignore entirely"
  };

  const classificationLabel = CLASSIFICATION_LABELS[classification] || classification;

  const throwProtectedKeyInfoError_ = (err) => {
    const isProtected = err && typeof err.message === "string" && (
      err.message.includes("protected cell or object") ||
      err.message.includes("protected range") ||
      err.message.includes("PERMISSION_DENIED")
    );
    if (!isProtected) throw err;
    if (!isAdmin) {
      throw new Error("Unable to apply category mapping because configuration permissions are restricted for this workspace. Please contact your system administrator.");
    }
    const primarySa = process.env.SERVICE_ACCOUNT_EMAIL || "alert-triage-backend@automation-commander.iam.gserviceaccount.com";
    throw new Error(`Master sheet configuration is protected: KeyInfo restricts editing. Please ensure '${primarySa}' has editor access to the KeyInfo sheet protection on the Master Sheet for '${clientName}' (or run 'Sync Protection Editors' in Bulk Updater).`);
  };

  const SECTION_MAPPING = {
    revenue: { label: "Revenue", fallbackStart: 2, fallbackEnd: 17 },
    cos_staff: { label: "CoS staff costs", fallbackStart: 19, fallbackEnd: 28 },
    non_cos_staff: { label: "Non-CoS staff costs", fallbackStart: 35, fallbackEnd: 43 },
    corporation_tax: { label: "Corporation tax", fallbackStart: 50, fallbackEnd: 52 },
    depreciation: { label: "Depreciation", fallbackStart: 54, fallbackEnd: 56 },
    delivery_expense: { label: "Other costs of sale", fallbackStart: 59, fallbackEnd: 78 },
    non_operating_income: { label: "Non-operating income", fallbackStart: 81, fallbackEnd: 93 },
    non_operating_expense: { label: "Non-operating expenses", fallbackStart: 101, fallbackEnd: 110 },
    ignore: { label: "Ignore", fallbackStart: 128, fallbackEnd: 180 }
  };

  const needsOutgoingsProvision = Boolean(
    (targetClientSheetId || (supaCtx?.clientMode === "supabase" && isDirectRelationalWriteEnabled(supaCtx, "inputs"))) &&
      (classification === "non_delivery_expense" || classification === "delivery_expense")
  );
  const needsContractorKeyInfo = classification === "contractor";
  const needsPassthroughKeyInfo = classification === "passthrough";
  const needsSectionKeyInfo = !needsContractorKeyInfo && !needsPassthroughKeyInfo && classification !== "non_delivery_expense";

  if (needsSectionKeyInfo && !SECTION_MAPPING[classification]) {
    throw new Error(`Unknown classification: "${classification}"`);
  }

  const alertKey = providedAlertKey || `unmapped_pl_category|${clientName}|${categoryName}`;
  const legacyAlertKey = `unmapped_pl_category|${clientName}|${cleanName}`;
  const fp = providedFp || createHash("sha256").update(alertKey).digest("hex").substring(0, 16);
  const legacyFp = createHash("sha256").update(legacyAlertKey).digest("hex").substring(0, 16);

  const acId = (!automationCommanderSheetId || automationCommanderSheetId === "default")
    ? (process.env.AUTOMATION_COMMANDER_SHEET_ID || "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M")
    : automationCommanderSheetId;

  // Stage 1: Direct relational Master path when masterMode === "supabase" (zero Sheets calls)
  if (supaCtx && supaCtx.masterMode === "supabase" && supaCtx.clientId && isSupabaseConfigured()) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const SECTION_TO_ACC_MAP = {
        revenue: { key: "revenue", maxSlots: 500, label: "Revenue" },
        cos_staff: { key: "cosStaffCosts", maxSlots: 500, label: "CoS staff costs" },
        non_cos_staff: { key: "nonCosStaffCosts", maxSlots: 500, label: "Non-CoS staff costs" },
        corporation_tax: { key: "corporationTax", maxSlots: 500, label: "Corporation tax" },
        depreciation: { key: "depreciation", maxSlots: 500, label: "Depreciation" },
        delivery_expense: { key: "otherCostOfSale", maxSlots: 500, label: "Other costs of sale" },
        non_operating_income: { key: "nonOperatingIncome", maxSlots: 500, label: "Non-operating income" },
        non_operating_expense: { key: "nonOperatingExpenses", maxSlots: 500, label: "Non-operating expenses" },
        ignore: { key: "ignore", maxSlots: 500, label: "Ignore" },
      };

      const tPrefetchStart = Date.now();
      const [
        { loadTenantKeyInfo, upsertTenantKeyInfo },
        { preloadClientRelationalMasterBundle, buildBaseRawMasterTabsFromBundle },
        { saveConnectorConfigPatch },
        { invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons, loadPersistedOrEvaluateMasterComparisonTab },
        { insertAutomationLogEntries },
      ] = await Promise.all([
        import("./tenantKeyInfoService.js"),
        import("./relationalMasterService.js"),
        import("./nativeConnectorUtils.js"),
        import("./nativeMasterComparisonService.js"),
        import("./nativeSyncOrchestratorService.js"),
      ]);

      const [
        plPrefetch,
        supabaseActive,
        prefetchedMemoryRows,
        callerSessionRaw,
      ] = await Promise.all([
        needsOutgoingsProvision
          ? Promise.all([
            preloadClientRelationalMasterBundle(supaCtx, { source: "db", tabs: ["PLFromApp"] })
              .then((mb) => buildBaseRawMasterTabsFromBundle(mb, ["PLFromApp"])?.PLFromApp || [])
              .catch(() => []),
            loadPersistedOrEvaluateMasterComparisonTab(supaCtx, "PLComp").catch(() => []),
          ])
          : Promise.resolve([null, null]),
        isSupabaseControlPlaneActive(),
        acId
          ? queryAlertMemoryTargeted(null, acId, {
            hashes: [fp, legacyFp],
            clientName,
            alertType: "unmapped_pl_category",
          }).catch((amErr) => {
            console.warn("Could not query AlertMemory row for classified category:", amErr.message);
            return [];
          })
          : Promise.resolve([]),
        sessionId && redisClient?.isOpen
          ? redisClient.get(`triage_alerts:${sessionId}`).catch(() => null)
          : Promise.resolve(null),
      ]);
      timings.prefetchMs = Date.now() - tPrefetchStart;

      const [plAppRows, plCompRows] = plPrefetch;
      const outgoingsPrefetchedRel = needsOutgoingsProvision
        ? { plAppRows: plAppRows || [], plCompRows: plCompRows || [] }
        : null;

      const tWriteStart = Date.now();
      /** @type {any} */
      let provisionResult = null;
      await withClientPlClassifyWriteLock(supaCtx.clientName || clientName, async () => {
        const [tki, syncCfgLoaded] = await Promise.all([
          loadTenantKeyInfo(supaCtx.clientId, { supabase, bypassCache: true }),
          loadTenantConnectorConfig(supaCtx, { supabase, throwOnError: true }),
        ]);

        /** @type {any} */
        const syncCfg = syncCfgLoaded || {};
        const tkiPatch = {};
        if (needsContractorKeyInfo || needsPassthroughKeyInfo) {
          const coaList = (
            Array.isArray(tki?.chart_of_accounts) && tki.chart_of_accounts.length > 0
              ? tki.chart_of_accounts
              : Array.isArray(syncCfg.accounting_coa_categories)
                ? syncCfg.accounting_coa_categories
                : []
          ).map((v) => String(v || "").trim()).filter(Boolean);

          let trackedEntry = coaList.find((item) => {
            const itemClean = item.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
            return itemClean === cleanName.toLowerCase() || item.toLowerCase() === categoryName.toLowerCase();
          });
          if (!trackedEntry) {
            trackedEntry = coaList.find((item) => item.toLowerCase().includes(cleanName.toLowerCase())) || categoryName;
          }
          const matchesTracked_ = (v) => {
            const s = String(v || "").trim();
            const sClean = s.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
            return Boolean(s && (s.toLowerCase() === String(trackedEntry || "").trim().toLowerCase() || sClean === cleanName.toLowerCase() || s.toLowerCase() === categoryName.toLowerCase()));
          };

          const targetField = needsPassthroughKeyInfo ? "passthrough_categories" : "contractor_categories";
          const targetLabel = needsPassthroughKeyInfo ? "pass-through" : "contractor";
          const existingList = Array.isArray(tki?.[targetField]) ? [...tki[targetField]] : [];
          if (!existingList.some(matchesTracked_)) {
            const emptyIdx = existingList.findIndex((v) => !String(v || "").trim());
            if (emptyIdx !== -1 && emptyIdx < 500) {
              existingList[emptyIdx] = trackedEntry;
            } else if (existingList.length < 500) {
              existingList.push(trackedEntry);
            } else {
              throw new Error(`Maximum ${targetLabel} category mappings limit (500) reached.`);
            }
            tkiPatch[targetField] = existingList;
          }
          if (needsPassthroughKeyInfo) {
            const prevContractors = Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : [];
            const nextContractors = prevContractors.filter((v) => !matchesTracked_(v));
            if (nextContractors.length !== prevContractors.length) {
              tkiPatch.contractor_categories = nextContractors;
            }
            const curMap = tki?.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
              ? { ...tki.accounting_category_mappings }
              : null;
            if (curMap && Array.isArray(curMap.ignore)) {
              const nextIgnore = curMap.ignore.filter((v) => !matchesTracked_(v));
              if (nextIgnore.length !== curMap.ignore.length) {
                curMap.ignore = nextIgnore;
                tkiPatch.accounting_category_mappings = curMap;
              }
            }
          }
        } else if (needsSectionKeyInfo) {
          const secCfg = SECTION_TO_ACC_MAP[classification];
          const existingAccMap =
            tki?.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
              ? { ...tki.accounting_category_mappings }
              : {};
          const secList = Array.isArray(existingAccMap[secCfg.key]) ? [...existingAccMap[secCfg.key]] : [];
          const alreadyInSection = secList.some(
            (v) => String(v || "").trim().toLowerCase() === cleanName.toLowerCase()
          );
          if (!alreadyInSection) {
            const emptyIdx = secList.findIndex((v) => !String(v || "").trim());
            if (emptyIdx !== -1 && emptyIdx < secCfg.maxSlots) {
              secList[emptyIdx] = cleanName;
            } else if (secList.length < secCfg.maxSlots) {
              secList.push(cleanName);
            } else {
              throw new Error(`No available slots in KeyInfo section "${secCfg.label}".`);
            }
            existingAccMap[secCfg.key] = secList;
            tkiPatch.accounting_category_mappings = existingAccMap;
          }
        }

        const existingPlCats = Array.isArray(tki?.pl_categories) ? [...tki.pl_categories] : [];
        const alreadyInPlCats = existingPlCats.some(
          (v) => String(v || "").trim().toLowerCase() === cleanName.toLowerCase()
        );
        if (!alreadyInPlCats && cleanName) {
          existingPlCats.push(cleanName);
          tkiPatch.pl_categories = existingPlCats;
        }

        // Remove classified category from PLComp quarantine (`pl_comp_meta.seedColsAtoE` rows 180+, `extraCells`, overflow `quarantinedCategories`, and `tki.accounting_category_mappings.quarantined`)
        const prevMeta = syncCfg?.pl_comp_meta && typeof syncCfg.pl_comp_meta === "object" ? syncCfg.pl_comp_meta : {};
        const matchQuarantinedName_ = (rawVal) => {
          const val = String(rawVal || "").trim();
          const valClean = val.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
          return Boolean(val && (valClean === cleanName.toLowerCase() || val.toLowerCase() === categoryName.toLowerCase()));
        };
        const nextSeed = Array.isArray(prevMeta.seedColsAtoE)
          ? prevMeta.seedColsAtoE.map((r) => (Array.isArray(r) ? [...r] : []))
          : [];
        let seedCleared = false;
        for (let r0 = 179; r0 < nextSeed.length; r0++) {
          if (matchQuarantinedName_(nextSeed[r0]?.[1])) {
            nextSeed[r0][1] = "";
            seedCleared = true;
          }
        }
        const prevExtraCells = Array.isArray(prevMeta.extraCells) ? prevMeta.extraCells : [];
        const nextExtraCells = prevExtraCells.filter((cell) => {
          if (!cell || typeof cell !== "object") return true;
          const cr = Number(cell.r);
          const cc = Number(cell.c);
          if (cr >= 179 && cc === 1 && matchQuarantinedName_(cell.v)) {
            return false;
          }
          return true;
        });
        const extraCellsCleared = nextExtraCells.length !== prevExtraCells.length;
        const prevOverflowQ = Array.isArray(prevMeta.quarantinedCategories) ? prevMeta.quarantinedCategories : [];
        const nextOverflowQ = prevOverflowQ.filter((entry) => {
          const val = String(entry || "").trim();
          return val && !matchQuarantinedName_(val);
        });
        const overflowCleared = nextOverflowQ.length !== prevOverflowQ.length;
        const curAccMap =
          tkiPatch.accounting_category_mappings && typeof tkiPatch.accounting_category_mappings === "object"
            ? { ...tkiPatch.accounting_category_mappings }
            : tki?.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
              ? { ...tki.accounting_category_mappings }
              : null;
        if (curAccMap && Array.isArray(curAccMap.quarantined)) {
          const nextTkiQuarantined = curAccMap.quarantined.filter((entry) => {
            const val = String(entry || "").trim();
            return val && !matchQuarantinedName_(val);
          });
          if (nextTkiQuarantined.length !== curAccMap.quarantined.length) {
            curAccMap.quarantined = nextTkiQuarantined;
            tkiPatch.accounting_category_mappings = curAccMap;
          }
        }
        const cfgPatch = {};
        if (seedCleared || extraCellsCleared || overflowCleared) {
          cfgPatch.pl_comp_meta = {
            ...prevMeta,
            seedColsAtoE: nextSeed,
            ...(Array.isArray(prevMeta.extraCells) ? { extraCells: nextExtraCells } : {}),
            quarantinedCategories: nextOverflowQ,
          };
        }
        await Promise.all([
          Object.keys(tkiPatch).length > 0 ? upsertTenantKeyInfo(supaCtx, tkiPatch, { supabase }) : Promise.resolve(),
          Object.keys(cfgPatch).length > 0 ? saveConnectorConfigPatch(supaCtx, cfgPatch) : Promise.resolve(),
        ]);

        if (needsOutgoingsProvision) {
          provisionResult = await ensureCategoryInOutgoings_(
            null,
            targetClientSheetId || supaCtx.clientSheetId || `rel:${supaCtx.clientId}`,
            cleanName,
            classification === "delivery_expense",
            masterSheetId,
            { clientName: supaCtx.clientName, prefetched: outgoingsPrefetchedRel, skipComparisonRecompute: true }
          );
        }

        invalidateClientNativeMasterCompCache(supaCtx.clientName);
        await computeAndPersistNativeMasterComparisons(supaCtx, { domains: ["pl"], source: "db" }).catch(() => { });
      });

      const memoryRows = Array.isArray(prefetchedMemoryRows) ? prefetchedMemoryRows : [];
      const matchingRows = memoryRows.filter((r) =>
        r.alertType === "unmapped_pl_category" &&
        r.clientName === clientName &&
        (r.fingerprintHash === fp ||
          r.fingerprintHash === legacyFp ||
          r.alertSummary.toLowerCase().includes(cleanName.toLowerCase()) ||
          r.alertSummary.toLowerCase().includes(categoryName.toLowerCase()))
      );
      const targetIds = [alertKey, legacyAlertKey, fp, legacyFp].filter(Boolean);
      for (const mr of matchingRows) {
        if (mr.fingerprintHash) targetIds.push(mr.fingerprintHash);
        if (mr.rowIndex != null) targetIds.push(String(mr.rowIndex));
      }

      const nowStr = new Date().toLocaleString("en-GB", { timeZone: "Europe/London" });
      await Promise.all([
        (acId && supabaseActive)
          ? (async () => {
            try {
              const alreadyCoveredHashes = new Set();
              if (matchingRows.length > 0) {
                const nowIso = new Date().toISOString();
                for (const mr of matchingRows) {
                  if (mr.fingerprintHash) alreadyCoveredHashes.add(mr.fingerprintHash);
                }
                await updateAlertMemoryRowsBatch(
                  null,
                  acId,
                  matchingRows.map((row) => ({
                    rowIndex: row.rowIndex,
                    updates: { ...row, status: "accepted", lastRechecked: nowIso },
                  }))
                );
              } else {
                alreadyCoveredHashes.add(fp);
                await appendAlertMemoryRow(null, acId, {
                  fingerprintHash: fp,
                  alertType: "unmapped_pl_category",
                  clientName,
                  alertSummary: `Unmapped P&L category: "${cleanName}"`,
                  cachedOptionsJSON: "",
                  status: "accepted",
                  category: "proactive",
                  dataSnapshot: JSON.stringify({
                    alertType: "unmapped_pl_category",
                    alertKey,
                    legacyAlertKey,
                    clientName,
                    categoryName: cleanName,
                    cleanName,
                    status: "accepted",
                  }),
                });
              }
              const missingHandledByHash = {};
              if (fp && !alreadyCoveredHashes.has(fp)) missingHandledByHash[fp] = "accepted";
              if (legacyFp && legacyFp !== fp && !alreadyCoveredHashes.has(legacyFp)) missingHandledByHash[legacyFp] = "accepted";
              if (Object.keys(missingHandledByHash).length > 0) {
                await updateHandledAlertHashesBatch(acId, missingHandledByHash);
              }
            } catch (amErr) {
              console.warn("Could not update AlertMemory row for classified category:", amErr.message);
            }
          })()
          : Promise.resolve(),
        (sessionId && redisClient?.isOpen && callerSessionRaw)
          ? (async () => {
            try {
              const parsed = JSON.parse(callerSessionRaw);
              const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
              if (removedCount > 0) {
                await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
              }
            } catch (sErr) {
              console.warn("Could not prune classified category from session:", sErr.message);
            }
          })()
          : Promise.resolve(),
        insertAutomationLogEntries(supaCtx, [[
          nowStr,
          "EXPENSES",
          `P&L Category Classified: "${cleanName}" -> ${classificationLabel}`,
          `User ${userEmail || "admin"} classified quarantined category "${categoryName}" as ${classificationLabel}. Updated settings and cleared from quarantine.`,
        ]], { source: "triage" }).catch((logErr) => {
          console.warn("⚠️ Could not write classification to pulse_automation_logs:", logErr.message);
        }),
      ]);

      timings.writeMs = Date.now() - tWriteStart;
      invalidatePrecomputedMemoryCache();

      if (needsOutgoingsProvision && provisionResult) {
        await recordReleasedQuarantineCategory(supaCtx.clientName || clientName, {
          categoryName: cleanName,
          prePopulatedBaselineZero: !provisionResult.alreadyExisted,
        }).catch(() => {});
      }

      const runRelBackground = async (yieldBeforeStart = false) => {
        if (yieldBeforeStart) {
          await new Promise((r) => setTimeout(r, 75));
        }

        await logPmaActivity(null, {
          clientName: supaCtx.clientName || clientName,
          category: "EXPENSES",
          action: "CLASSIFY_PL_CATEGORY",
          summary: `Classified P&L category "${cleanName}" as ${classificationLabel}`,
          details: `User ${userEmail || "admin"} classified "${categoryName}" as ${classificationLabel}.`,
          user: userEmail || "admin",
        }).catch(() => { });

        if (redisClient?.isOpen) {
          try {
            const preRaw = await redisClient.get(PRECOMPUTED_KEY);
            if (preRaw) {
              const pre = JSON.parse(preRaw);
              const { removedCount } = applyAlertRemovalToTriageData(pre, targetIds);
              if (removedCount > 0) await writePrecomputedCache(pre);
            }
          } catch (_) { }
          try {
            const allSessionKeys = await scanRedisKeys("triage_alerts:*");
            const otherKeys = allSessionKeys.filter((sk) => sk && sk !== `triage_alerts:${sessionId}`).slice(0, 50);
            for (let i = 0; i < otherKeys.length; i += 10) {
              await Promise.all(
                otherKeys.slice(i, i + 10).map(async (sk) => {
                  try {
                    const sData = await redisClient.get(sk);
                    if (sData) {
                      const parsed = JSON.parse(sData);
                      const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
                      if (removedCount > 0) {
                        await writeTriageSessionWithCappedTtl_(sk, JSON.stringify(parsed), {
                          preserveRemaining: true,
                        });
                      }
                    }
                  } catch (_) { }
                })
              );
            }
          } catch (_) { }
        }

        await runCoalescedOutgoingsBreakdownSync_(supaCtx.clientName || clientName);
        await invalidatePmaClientCache(
          supaCtx?.clientSheetId || null,
          supaCtx?.masterSheetId || masterSheetId || null,
          ["outgoings", "budget", "expenses", "cash", "views", "dashboard"]
        ).catch(() => { });
      };

      timings.beforeBgMs = Date.now() - tStart;
      try {
        const { waitUntil } = await import("@vercel/functions");
        if (typeof waitUntil === "function") {
          waitUntil(runRelBackground(true));
        } else {
          await runRelBackground(false);
        }
      } catch (_) {
        await runRelBackground(false);
      }

      const tInvStart = Date.now();
      await Promise.all([
        invalidatePmaClientCache(
          supaCtx?.clientSheetId || null,
          supaCtx?.masterSheetId || masterSheetId || null,
          ["outgoings", "expenses", "cash", "views"]
        ).catch(() => { }),
        import("./clientSettingsService.js")
          .then(({ invalidateClientSettingsOnlyCache }) =>
            invalidateClientSettingsOnlyCache(supaCtx.clientName || clientName, { includeCrmPreview: false })
          )
          .catch(() => { }),
      ]);
      timings.invMs = Date.now() - tInvStart;

      console.log(
        `[classify_pl_category timing] client="${clientName}" cat="${cleanName}" relational=true preMs=${timings.prefetchMs} writeMs=${timings.writeMs} invMs=${timings.invMs} beforeBgMs=${timings.beforeBgMs} totalMs=${Date.now() - tStart}`
      );

      return {
        success: true,
        handledRelational: true,
        message: `Successfully classified "${cleanName}" as ${classificationLabel} and triggered Outgoings sync.`,
      };
    }
  }

  // Stage 1 (Legacy Google Sheets path): Single parallel prefetch across Master Sheet, Client Sheet, AlertMemory, and caller Redis session
  const tPrefetchStart = Date.now();
  const masterRanges = ["PLComp!B180:B229"];
  if (needsContractorKeyInfo || needsPassthroughKeyInfo) {
    masterRanges.push("KeyInfo!AW2:AW161", "KeyInfo!AT4:AT22");
    if (needsPassthroughKeyInfo) masterRanges.push("KeyInfo!AT24:AT40");
  } else if (needsSectionKeyInfo) {
    masterRanges.push("KeyInfo!AZ1:BA185");
  }
  if (needsOutgoingsProvision) {
    masterRanges.push("JnlsFromApp!A2:G500", "PLFromApp!A1:AZ100", "PLComp!A1:AZ200");
  }

  const directOutgoingsReady = needsOutgoingsProvision && isDirectRelationalWriteEnabled(supaCtx, "inputs");

  const [
    masterBatchRes,
    clientBatchRes,
    clientTmplRes,
    supabaseActive,
    prefetchedMemoryRows,
    callerSessionRaw,
  ] = await Promise.all([
    withRetry(() => sheets.spreadsheets.values.batchGet({
      spreadsheetId: masterSheetId,
      ranges: masterRanges,
    })),
    needsOutgoingsProvision && !directOutgoingsReady && targetClientSheetId
      ? withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: targetClientSheetId,
        ranges: ["Outgoings!A124:A225", "Outgoings!1:1"],
      }))
      : Promise.resolve(null),
    needsOutgoingsProvision && !directOutgoingsReady && targetClientSheetId
      ? withRetry(() => sheets.spreadsheets.values.get({
        spreadsheetId: targetClientSheetId,
        range: "Outgoings!126:126",
        valueRenderOption: "FORMULA",
      })).catch(() => null)
      : Promise.resolve(null),
    acId && sheets ? isSupabaseControlPlaneActive() : Promise.resolve(false),
    acId && sheets
      ? queryAlertMemoryTargeted(sheets, acId, {
        hashes: [fp, legacyFp],
        clientName,
        alertType: "unmapped_pl_category",
      }).catch((amErr) => {
        console.warn("Could not query AlertMemory row for classified category:", amErr.message);
        return [];
      })
      : Promise.resolve([]),
    sessionId && redisClient?.isOpen
      ? redisClient.get(`triage_alerts:${sessionId}`).catch(() => null)
      : Promise.resolve(null),
  ]);
  timings.prefetchMs = Date.now() - tPrefetchStart;

  const masterValueRanges = masterBatchRes?.data?.valueRanges || [];
  let mrIdx = 0;
  const plCompQuarantineRows = masterValueRanges[mrIdx++]?.values || [];
  const awRawRows = (needsContractorKeyInfo || needsPassthroughKeyInfo) ? (masterValueRanges[mrIdx++]?.values || []) : [];
  const atRows = (needsContractorKeyInfo || needsPassthroughKeyInfo) ? (masterValueRanges[mrIdx++]?.values || []) : [];
  const atPtRows = needsPassthroughKeyInfo ? (masterValueRanges[mrIdx++]?.values || []) : [];
  const azBaRows = needsSectionKeyInfo ? (masterValueRanges[mrIdx++]?.values || []) : [];
  const jnlsRows = needsOutgoingsProvision ? (masterValueRanges[mrIdx++]?.values || []) : null;
  const plAppRows = needsOutgoingsProvision ? (masterValueRanges[mrIdx++]?.values || []) : null;
  const plCompRows = needsOutgoingsProvision ? (masterValueRanges[mrIdx++]?.values || []) : null;

  const clientValueRanges = clientBatchRes?.data?.valueRanges || [];
  const outgoingsPrefetched = needsOutgoingsProvision
    ? {
      ...(clientBatchRes ? {
        outRows: clientValueRanges[0]?.values || [],
        outHeaders: clientValueRanges[1]?.values?.[0] || [],
        templateRow: clientTmplRes?.data?.values?.[0] || [],
      } : {}),
      jnlsRows,
      plAppRows,
      plCompRows,
    }
    : null;

  const mutatedMasterTabs = new Set();
  const deferredFormattingTasks = [];

  // Validate slots synchronously before firing any parallel writes
  let keyInfoUpdatePromise = null;
  if (needsContractorKeyInfo || needsPassthroughKeyInfo) {
    const awRows = awRawRows.map(r => String(r[0] || "").trim()).filter(Boolean);
    let trackedEntry = awRows.find(item => {
      const itemClean = item.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
      return itemClean === cleanName.toLowerCase() || item.toLowerCase() === categoryName.toLowerCase();
    });
    if (!trackedEntry) {
      trackedEntry = awRows.find(item => item.toLowerCase().includes(cleanName.toLowerCase())) || categoryName;
    }

    const slotRows = needsPassthroughKeyInfo ? atPtRows : atRows;
    const slotCount = needsPassthroughKeyInfo ? 17 : 19;
    const slotStartRow = needsPassthroughKeyInfo ? 24 : 4;
    const slotRangeLabel = needsPassthroughKeyInfo ? "KeyInfo!AT24:AT40 for pass-through categories" : "KeyInfo!AT4:AT22 for Contractors";
    const matchesTracked_ = (v) => {
      const s = String(v || "").trim();
      const sClean = s.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
      return Boolean(s && (s.toLowerCase() === String(trackedEntry || "").trim().toLowerCase() || sClean === cleanName.toLowerCase() || s.toLowerCase() === categoryName.toLowerCase()));
    };
    const alreadyExists = slotRows.slice(0, slotCount).some(r => matchesTracked_(r?.[0]));
    const batchData = [];
    if (!alreadyExists) {
      let targetAtRow = -1;
      for (let i = 0; i < slotCount; i++) {
        if (!String(slotRows[i]?.[0] || "").trim()) {
          targetAtRow = slotStartRow + i;
          break;
        }
      }
      if (targetAtRow === -1) {
        throw new Error(`No empty slots available in ${slotRangeLabel}.`);
      }
      batchData.push({
        range: `KeyInfo!AT${targetAtRow}`,
        values: [[formatTextForSheetUserEntered(String(trackedEntry || ""))]],
      });
    }
    if (needsPassthroughKeyInfo) {
      for (let i = 0; i < 19; i++) {
        if (matchesTracked_(atRows[i]?.[0])) {
          batchData.push({ range: `KeyInfo!AT${4 + i}`, values: [[""]] });
        }
      }
    }

    if (batchData.length > 0) {
      mutatedMasterTabs.add("KeyInfo");
      keyInfoUpdatePromise = withRetry(() => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: masterSheetId,
        requestBody: { valueInputOption: "USER_ENTERED", data: batchData },
        _skipMasterFormulaRecompute: true,
      })).catch((writeErr) => throwProtectedKeyInfoError_(writeErr));
    }
  } else if (needsSectionKeyInfo) {
    const targetConfig = SECTION_MAPPING[classification];
    let sectionStartRow = -1;
    let sectionEndRow = 185;

    for (let i = 0; i < azBaRows.length; i++) {
      const azVal = String(azBaRows[i]?.[0] || "").trim().toLowerCase();
      if (azVal === targetConfig.label.toLowerCase()) {
        sectionStartRow = i + 1; // 1-indexed
        for (let j = i + 1; j < azBaRows.length; j++) {
          const nextAz = String(azBaRows[j]?.[0] || "").trim();
          if (nextAz) {
            sectionEndRow = j; // 1-indexed
            break;
          }
        }
        break;
      }
    }

    if (sectionStartRow === -1) {
      sectionStartRow = targetConfig.fallbackStart;
      sectionEndRow = targetConfig.fallbackEnd;
    }

    let targetBaRow = -1;
    for (let r = sectionStartRow; r <= sectionEndRow; r++) {
      const baVal = String(azBaRows[r - 1]?.[1] || "").trim();
      if (!baVal) {
        targetBaRow = r;
        break;
      }
    }

    if (targetBaRow === -1) {
      throw new Error(`No available slots in KeyInfo section "${targetConfig.label}".`);
    }

    mutatedMasterTabs.add("KeyInfo");
    keyInfoUpdatePromise = withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: masterSheetId,
      range: `KeyInfo!BA${targetBaRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[formatTextForSheetUserEntered(String(cleanName || ""))]] },
      _skipMasterFormulaRecompute: true,
    })).catch((writeErr) => throwProtectedKeyInfoError_(writeErr));
  }

  // Prepare PLComp quarantine clear
  const plCompClearData = [];
  for (let i = 0; i < plCompQuarantineRows.length; i++) {
    const val = String(plCompQuarantineRows[i]?.[0] || "").trim();
    const valClean = val.replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
    if (valClean === cleanName.toLowerCase() || val.toLowerCase() === categoryName.toLowerCase()) {
      const clearRow = 180 + i;
      plCompClearData.push({
        range: `PLComp!B${clearRow}`,
        values: [[""]],
      });
    }
  }
  if (plCompClearData.length > 0) {
    mutatedMasterTabs.add("PLComp");
  }
  const plCompClearPromise = plCompClearData.length > 0
    ? withRetry(() => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: masterSheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: plCompClearData,
      },
      _skipMasterFormulaRecompute: true,
    }))
    : Promise.resolve();

  // Prepare Outgoings provisioning write
  const outgoingsPromise = needsOutgoingsProvision
    ? ensureCategoryInOutgoings_(
      sheets,
      targetClientSheetId,
      cleanName,
      classification === "delivery_expense",
      masterSheetId,
      { clientName, prefetched: outgoingsPrefetched, deferredFormattingTasks }
    )
    : Promise.resolve();

  // Prepare AlertMemory + handled hashes update
  const memoryRows = Array.isArray(prefetchedMemoryRows) ? prefetchedMemoryRows : [];
  const matchingRows = memoryRows.filter(r =>
    r.alertType === "unmapped_pl_category" &&
    r.clientName === clientName &&
    (r.fingerprintHash === fp ||
      r.fingerprintHash === legacyFp ||
      r.alertSummary.toLowerCase().includes(cleanName.toLowerCase()) ||
      r.alertSummary.toLowerCase().includes(categoryName.toLowerCase()))
  );

  const targetIds = [alertKey, legacyAlertKey, fp, legacyFp].filter(Boolean);
  for (const mr of matchingRows) {
    if (mr.fingerprintHash) targetIds.push(mr.fingerprintHash);
    if (mr.rowIndex != null) targetIds.push(String(mr.rowIndex));
  }

  const alertMemoryWritePromise = (acId && sheets)
    ? (async () => {
      try {
        await ensureAlertMemoryTab(sheets, acId);
        const alreadyCoveredHashes = new Set();
        if (matchingRows.length > 0) {
          const nowIso = new Date().toISOString();
          for (const mr of matchingRows) {
            if (mr.fingerprintHash) alreadyCoveredHashes.add(mr.fingerprintHash);
          }
          await updateAlertMemoryRowsBatch(
            sheets,
            acId,
            matchingRows.map(row => ({
              rowIndex: row.rowIndex,
              updates: {
                ...row,
                status: "accepted",
                lastRechecked: nowIso,
              },
            }))
          );
        } else {
          alreadyCoveredHashes.add(fp);
          await appendAlertMemoryRow(sheets, acId, {
            fingerprintHash: fp,
            alertType: "unmapped_pl_category",
            clientName,
            alertSummary: `Unmapped P&L category: "${cleanName}"`,
            cachedOptionsJSON: "",
            status: "accepted",
            category: "proactive",
            dataSnapshot: JSON.stringify({
              alertType: "unmapped_pl_category",
              alertKey,
              legacyAlertKey,
              clientName,
              categoryName: cleanName,
              cleanName,
              status: "accepted"
            })
          });
        }

        // Only make a separate handled-hashes call for hashes not already updated above
        const missingHandledByHash = {};
        if (fp && !alreadyCoveredHashes.has(fp)) missingHandledByHash[fp] = "accepted";
        if (legacyFp && legacyFp !== fp && !alreadyCoveredHashes.has(legacyFp)) missingHandledByHash[legacyFp] = "accepted";
        if (Object.keys(missingHandledByHash).length > 0) {
          await updateHandledAlertHashesBatch(acId, missingHandledByHash);
        }

        if (!supabaseActive) {
          invalidateAlertMemoryCache(acId);
        }
      } catch (amErr) {
        console.warn("Could not update AlertMemory row for classified category:", amErr.message);
      }
    })()
    : Promise.resolve();

  // Prepare caller's Redis session prune
  const sessionWritePromise = (sessionId && redisClient?.isOpen && callerSessionRaw)
    ? (async () => {
      try {
        const parsed = JSON.parse(callerSessionRaw);
        const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
        if (removedCount > 0) {
          await redisClient.set(`triage_alerts:${sessionId}`, JSON.stringify(parsed), { EX: TRIAGE_SESSION_TTL_SECONDS });
        }
      } catch (sErr) {
        console.warn("Could not prune classified category from session:", sErr.message);
      }
    })()
    : Promise.resolve();

  // Stage 2: Execute all critical Master, Outgoings, AlertMemory, and caller session writes in parallel
  const tWriteStart = Date.now();
  const [, provisionResult] = await Promise.all([
    keyInfoUpdatePromise || Promise.resolve(),
    outgoingsPromise,
    plCompClearPromise,
    alertMemoryWritePromise,
    sessionWritePromise,
  ]);
  timings.writeMs = Date.now() - tWriteStart;
  invalidatePrecomputedMemoryCache();

  if (needsOutgoingsProvision && provisionResult && supaCtx && supaCtx.masterMode === "supabase") {
    await recordReleasedQuarantineCategory(supaCtx.clientName || clientName, {
      categoryName: cleanName,
      prePopulatedBaselineZero: !provisionResult.alreadyExisted,
    }).catch(() => {});
  }

  // Stage 3: Non-critical formatting, PRECOMPUTED_KEY pruning, AutoLog, other Redis sessions, Master formula recompute,
  //          and full Outgoings/Expense Breakdown sync run cleanly in background via waitUntil
  const nowStr = new Date().toLocaleString("en-GB", { timeZone: "Europe/London" });

  const runBackgroundWork = async (yieldBeforeStart = false) => {
    if (yieldBeforeStart) {
      await new Promise((r) => setTimeout(r, 75));
    }

    // 0. Cosmetic row font/currency formatting on Client Outgoings
    for (const fmtTask of deferredFormattingTasks) {
      await fmtTask().catch(() => { });
    }

    // A. Log to AutoLog on Master Sheet
    try {
      await withRetry(() => sheets.spreadsheets.values.append({
        spreadsheetId: masterSheetId,
        range: "AutoLog!A:D",
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [[
            nowStr,
            "EXPENSES",
            sanitizeFormulaInput(`P&L Category Classified: "${cleanName}" -> ${classificationLabel}`),
            sanitizeFormulaInput(`User ${userEmail || "admin"} classified quarantined category "${categoryName}" as ${classificationLabel}. Added to KeyInfo and cleared from PLComp quarantine. Full expense & Outgoings sync triggered.`)
          ]]
        }
      }));
    } catch (logErr) {
      console.warn("⚠️ Could not write classification to AutoLog:", logErr.message);
    }

    // B. Prune PRECOMPUTED_KEY and sweep other active Redis sessions with non-blocking SCAN + parallel chunks
    if (redisClient?.isOpen) {
      try {
        const preRaw = await redisClient.get(PRECOMPUTED_KEY);
        if (preRaw) {
          const pre = JSON.parse(preRaw);
          const { removedCount } = applyAlertRemovalToTriageData(pre, targetIds);
          if (removedCount > 0) {
            await writePrecomputedCache(pre);
          }
        }
      } catch (pErr) {
        console.warn("Could not prune classified category from precomputed cache:", pErr.message);
      }

      try {
        const allSessionKeys = await scanRedisKeys("triage_alerts:*");
        const otherKeys = allSessionKeys.filter((sk) => sk && sk !== `triage_alerts:${sessionId}`).slice(0, 50);
        for (let i = 0; i < otherKeys.length; i += 10) {
          const chunk = otherKeys.slice(i, i + 10);
          await Promise.all(
            chunk.map(async (sk) => {
              try {
                const sData = await redisClient.get(sk);
                if (sData) {
                  const parsed = JSON.parse(sData);
                  const { removedCount } = applyAlertRemovalToTriageData(parsed, targetIds);
                  if (removedCount > 0) {
                    await writeTriageSessionWithCappedTtl_(sk, JSON.stringify(parsed), {
                      preserveRemaining: true,
                    });
                  }
                }
              } catch (_) { }
            })
          );
        }
      } catch (keysErr) {
        console.warn("Could not sweep active sessions for classified category:", keysErr.message);
      }
    }

    // C. Master sync (native ExpenseBreakdown in Supabase mode; avoids clobbering finalized months via stale PLComp!F87:K87 checkboxes)
    if (supaCtx && supaCtx.masterMode === "supabase") {
      const targetClient = supaCtx.clientName || clientName;
      try {
        await syncExpenseBreakdownToClientSheetNative(sheets, targetClient);
      } catch (err) {
        console.warn("⚠️ Native ExpenseBreakdown sync error:", err.message);
      }
      try {
        await flushImmediateAndScheduleBackgroundClientRecomputes();
      } catch (_) { }
      await invalidatePmaClientCache(
        supaCtx?.clientSheetId || null,
        supaCtx?.masterSheetId || masterSheetId || null,
        ["outgoings", "budget", "expenses", "cash", "views", "dashboard"]
      ).catch(() => { });
    }
  };

  timings.beforeBgMs = Date.now() - tStart;
  try {
    const { waitUntil } = await import("@vercel/functions");
    if (typeof waitUntil === "function") {
      waitUntil(runBackgroundWork(true));
    } else {
      await runBackgroundWork(false);
    }
  } catch (_) {
    await runBackgroundWork(false);
  }

  const tInvStart = Date.now();
  await invalidatePmaClientCache(
    supaCtx?.clientSheetId || null,
    supaCtx?.masterSheetId || masterSheetId || null,
    ["outgoings", "expenses", "cash", "views"]
  ).catch(() => { });
  timings.invMs = Date.now() - tInvStart;

  console.log(
    `[classify_pl_category timing] client="${clientName}" cat="${cleanName}" preMs=${timings.prefetchMs} writeMs=${timings.writeMs} invMs=${timings.invMs} beforeBgMs=${timings.beforeBgMs} totalMs=${Date.now() - tStart}`
  );

  return {
    success: true,
    message: `Successfully classified "${cleanName}" as ${classificationLabel} and triggered Outgoings sync.`
  };
}

/**
 * PART-PAID BALANCES CHECK
 * Scans Confirmed and Outgoings for part-paid balance items ("Part-paid (balance)")
 * and raises proactive alerts explaining the projected payment date, with an interactive
 * date adjustment option directly on the alert card.
 */
export async function checkPartPaidBalances_(clientName, clientSheetId, masterSheetId, sharedData, sheets) {
  if (
    sharedData?.relationalBundle &&
    (Array.isArray(sharedData.relationalBundle.confirmedJobs) ||
      Array.isArray(sharedData.relationalBundle.outgoingItems))
  ) {
    return checkPartPaidBalancesFromEntities_(clientName, clientSheetId, masterSheetId, sharedData);
  }
  const alerts = [];
  if (!clientSheetId) return alerts;

  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtDate = (d) => {
    if (!d || isNaN(d.getTime())) return "";
    return `${d.getDate()}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  };

  const normalizeInvoiceRefKey_ = (raw) => {
    const cleaned = String(raw ?? "").trim().toUpperCase().replace(/[\s\u00A0]/g, "");
    if (!cleaned) return "";
    const stripped = cleaned.replace(/^INV[-_]?/i, "");
    return stripped || cleaned;
  };

  const normalizeExpenseBaseId_ = (raw) =>
    String(raw || "").trim().replace(/-(?:bal|p\d+)$/i, "").trim().toLowerCase();

  try {
    // 1. INVOICE PART-PAID BALANCES (in Confirmed tab)
    let confirmedData = sharedData?.confirmedData || null;
    if (!confirmedData && sheets) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "Confirmed!A1:CR5000",
          valueRenderOption: "UNFORMATTED_VALUE"
        }));
        confirmedData = resp.data?.values || [];
        if (sharedData) sharedData.confirmedData = confirmedData;
      } catch (e) {
        // Confirmed tab read failed
      }
    }

    if (confirmedData && confirmedData.length >= 2) {
      const headerRow = (confirmedData[0] || []).map(h => String(h || "").trim().toLowerCase());
      const clientCol = headerRow.indexOf("client");
      const jobCol = headerRow.indexOf("job name");

      const slotCols = {
        1: { amt: 41, ref: 42, sendDate: 43, days: 44, status: 45 },
        2: { amt: 48, ref: 49, sendDate: 50, days: 51, status: 52 },
        3: { amt: 55, ref: 56, sendDate: 57, days: 58, status: 59 },
      };

      const jobRefTotals = new Map();
      const globalRefTotals = new Map();
      for (let r = 1; r < confirmedData.length; r++) {
        const row = confirmedData[r];
        if (!row || row.length === 0) continue;

        const rowClient = String((clientCol !== -1 ? row[clientCol] : row[0]) || "").trim();
        const rowJob = String((jobCol !== -1 ? row[jobCol] : row[1]) || "").trim();
        if (!rowClient && !rowJob) continue;

        for (let s = 1; s <= 3; s++) {
          const cfg = slotCols[s];
          const normRef = normalizeInvoiceRefKey_(row[cfg.ref]);
          if (!normRef) continue;
          const sAmt = parseFloat(String(row[cfg.amt] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          if (sAmt <= 0.005) continue;

          const jobKey = `${rowClient.toLowerCase()}|||${rowJob.toLowerCase()}|||${normRef}`;
          const jBucket = jobRefTotals.get(jobKey) || { total: 0, count: 0 };
          jBucket.total += sAmt;
          jBucket.count += 1;
          jobRefTotals.set(jobKey, jBucket);

          const gBucket = globalRefTotals.get(normRef) || { total: 0, count: 0 };
          gBucket.total += sAmt;
          gBucket.count += 1;
          globalRefTotals.set(normRef, gBucket);
        }
      }

      for (let r = 1; r < confirmedData.length; r++) {
        const row = confirmedData[r];
        if (!row || row.length === 0) continue;

        const rowClient = String((clientCol !== -1 ? row[clientCol] : row[0]) || "").trim();
        const rowJob = String((jobCol !== -1 ? row[jobCol] : row[1]) || "").trim();
        if (!rowClient && !rowJob) continue;

        for (let s = 1; s <= 3; s++) {
          const cfg = slotCols[s];
          const rawStatus = String(row[cfg.status] || "").trim().toLowerCase();
          if (!rawStatus.includes("balance") || !rawStatus.includes("part")) continue;

          const rawAmt = row[cfg.amt];
          const balanceAmt = parseFloat(String(rawAmt || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (balanceAmt <= 0.005) continue;

          const refVal = String(row[cfg.ref] || "").trim();
          const normRef = normalizeInvoiceRefKey_(refVal);
          const jobBucket = normRef ? jobRefTotals.get(`${rowClient.toLowerCase()}|||${rowJob.toLowerCase()}|||${normRef}`) : null;
          const globalBucket = normRef ? globalRefTotals.get(normRef) : null;
          let totalInvoiceAmt = null;
          if (jobBucket && jobBucket.count >= 2 && jobBucket.total > balanceAmt + 0.005) {
            totalInvoiceAmt = Math.round(jobBucket.total * 100) / 100;
          } else if (globalBucket && globalBucket.count >= 2 && globalBucket.total > balanceAmt + 0.005) {
            totalInvoiceAmt = Math.round(globalBucket.total * 100) / 100;
          }
          const totalAmountStr = totalInvoiceAmt !== null ? totalInvoiceAmt.toFixed(2) : "";

          const sendDateRaw = row[cfg.sendDate];
          const sendDateObj = parseConfirmedDate_(sendDateRaw) || new Date();
          const daysToPay = parseInt(row[cfg.days], 10) || 0;

          const projectedDateObj = new Date(sendDateObj.getTime() + daysToPay * 86400000);
          const sendDateStr = fmtDate(sendDateObj);
          const projectedDateStr = fmtDate(projectedDateObj);
          const isoTargetDate = toInputDateFormat(projectedDateObj);

          const endClient = rowClient || clientName;
          const displayRef = refVal ? (/[A-Za-z]/.test(refVal) ? refVal : `INV-${refVal}`) : "Unreferenced";

          const explanation = `Pulse has projected the remaining balance of £${balanceAmt.toFixed(2)} to be collected on ${projectedDateStr} based on the overdue mid-month collection rule (${daysToPay} days from send date). You can adjust this expected collection date below if agreed otherwise.`;

          let resolvedJobUuid = null;
          let resolvedInvoiceUuid = null;
          const confRowNum = r + 1;
          const jobsByRowMap = sharedData?.confirmedJobsByRow;
          const invsByJobMap = sharedData?.invoicesByJobId;
          if (jobsByRowMap instanceof Map) {
            let matchedJob = jobsByRowMap.get(confRowNum) || null;
            if (!matchedJob) {
              for (const candJob of jobsByRowMap.values()) {
                if (candJob?.sheet_row_num === null || candJob?.sheet_row_num === undefined || candJob?.sheet_row_num === "") continue;
                const startR = Number(candJob.sheet_row_num);
                const endR = startR + Math.max(0, Number(candJob?.sheet_child_row_count) || 0);
                if (Number.isInteger(startR) && confRowNum >= startR && confRowNum <= endR) {
                  matchedJob = candJob;
                  break;
                }
              }
            }
            if (matchedJob?.id) {
              resolvedJobUuid = matchedJob.id;
              const hasJobRow = matchedJob.sheet_row_num !== null && matchedJob.sheet_row_num !== undefined && matchedJob.sheet_row_num !== "";
              let anchorRow = hasJobRow ? Number(matchedJob.sheet_row_num) : null;
              if (anchorRow === null) {
                for (const [rKey, cand] of jobsByRowMap.entries()) {
                  if (cand?.id === matchedJob.id && Number.isInteger(rKey)) {
                    if (anchorRow === null || rKey < anchorRow) anchorRow = rKey;
                  }
                }
              }
              const offset = anchorRow !== null ? confRowNum - anchorRow : -1;
              const invList = invsByJobMap instanceof Map ? (invsByJobMap.get(matchedJob.id) || []) : [];
              let matchedInv = offset >= 0 ? invList.find(
                (inv) =>
                  inv.slot_index !== null &&
                  inv.slot_index !== undefined &&
                  inv.slot_index !== "" &&
                  Number(inv.row_offset || 0) === offset &&
                  Number(inv.slot_index) === s - 1
              ) : null;
              if (!matchedInv) {
                const slotBalanceCands = invList.filter(
                  (inv) =>
                    Number(inv.slot_index) === s - 1 &&
                    /balance/i.test(String(inv.status || ""))
                );
                const cleanRef = String(refVal || "").trim().toLowerCase();
                const cleanSend = String(sendDateStr || "").trim().toLowerCase();
                matchedInv =
                  (cleanRef
                    ? slotBalanceCands.find((inv) => String(inv.invoice_ref || "").trim().toLowerCase() === cleanRef)
                    : null) ||
                  (cleanSend
                    ? slotBalanceCands.find((inv) => String(inv.send_date || "").trim().toLowerCase() === cleanSend)
                    : null) ||
                  (slotBalanceCands.length === 1 ? slotBalanceCands[0] : null);
              }
              if (matchedInv?.id) resolvedInvoiceUuid = matchedInv.id;
            }
          }

          alerts.push({
            alertType: "part_paid_balance",
            alertKey: `part_paid_balance|${clientName}|invoice|${r + 1}|${s}|${refVal || "noref"}`,
            legacyAlertKey: `part_paid_balance|${clientName}|${refVal || (r + 1)}`,
            heading: "Part-paid invoice balance",
            detail: `${endClient} | ${rowJob}: invoice ${displayRef}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${balanceAmt.toFixed(2)}. Projected payment date: ${projectedDateStr}.`,
            itemType: "invoice",
            clientName,
            endClientName: endClient,
            jobName: rowJob,
            confirmedRow: r + 1,
            slot: s,
            ...(resolvedJobUuid ? { jobUuid: resolvedJobUuid } : {}),
            ...(resolvedInvoiceUuid ? { invoiceUuid: resolvedInvoiceUuid } : {}),
            ref: displayRef,
            rawRef: refVal,
            balanceAmount: balanceAmt.toFixed(2),
            ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
            sendDate: sendDateStr,
            daysToPay: String(daysToPay),
            targetDate: projectedDateStr,
            isoTargetDate,
            explanation,
            stableJobKey: `${endClient}|${rowJob}`,
            metadata: {
              itemType: "invoice",
              clientName,
              endClientName: endClient,
              jobName: rowJob,
              confirmedRow: r + 1,
              slot: s,
              ...(resolvedJobUuid ? { jobUuid: resolvedJobUuid } : {}),
              ...(resolvedInvoiceUuid ? { invoiceUuid: resolvedInvoiceUuid } : {}),
              ref: displayRef,
              rawRef: refVal,
              balanceAmount: balanceAmt.toFixed(2),
              ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
              sendDate: sendDateStr,
              daysToPay: String(daysToPay),
              targetDate: projectedDateStr,
              isoTargetDate,
              explanation,
              clientSheetId,
              masterSheetId
            }
          });
        }
      }
    }

    // 2. EXPENSE PART-PAID BALANCES (in Outgoings tab)
    let outgoingsData = sharedData?.outgoingsData || null;
    if (!outgoingsData && clientSheetId && sheets) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.get({
          spreadsheetId: clientSheetId,
          ranges: ["Outgoings!A1:AZ350"],
          fields: "sheets(data(rowData(values(formattedValue,note))))"
        }));
        outgoingsData = resp.data?.sheets?.[0]?.data?.[0]?.rowData || [];
        if (sharedData) sharedData.outgoingsData = outgoingsData;
      } catch (e) {
        // Outgoings tab read error
      }
    }

    if (outgoingsData && outgoingsData.length >= 2) {
      for (let rIdx = 1; rIdx < outgoingsData.length; rIdx++) {
        const rowCells = outgoingsData[rIdx]?.values || [];
        const contractor = String(rowCells[0]?.formattedValue || "").trim();
        if (!contractor || contractor.toLowerCase() === "contractors" || contractor.toLowerCase().startsWith("total")) continue;

        const rowAppIdTotals = new Map();
        for (let cIdx = 1; cIdx < rowCells.length; cIdx++) {
          const scanNote = String(rowCells[cIdx]?.note || "");
          if (!/\{App ID:/i.test(scanNote)) continue;
          const scanBlocks = scanNote.split(/(?=\{App ID:)/i).map(b => b.trim()).filter(Boolean);
          for (const sb of scanBlocks) {
            const bAppId = sb.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const bBaseId = normalizeExpenseBaseId_(bAppId);
            if (!bBaseId) continue;
            const bAmtStr = sb.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const bAmt = parseFloat(bAmtStr.replace(/[£$€,\s]/g, "")) || 0;
            if (bAmt <= 0.005) continue;
            const bucket = rowAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
            bucket.total += bAmt;
            bucket.count += 1;
            rowAppIdTotals.set(bBaseId, bucket);
          }
        }

        for (let cIdx = 1; cIdx < rowCells.length; cIdx++) {
          const cell = rowCells[cIdx];
          const note = String(cell?.note || "");
          if (!note.toLowerCase().includes("balance") || !note.toLowerCase().includes("part")) continue;

          const blocks = note.split(/(?=\{App ID:)/i).map(b => b.trim()).filter(Boolean);
          const cellAppIdTotals = new Map();
          for (const b of blocks) {
            const bAppId = b.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const bBaseId = normalizeExpenseBaseId_(bAppId);
            if (!bBaseId) continue;
            const bAmtStr = b.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const bAmt = parseFloat(bAmtStr.replace(/[£$€,\s]/g, "")) || 0;
            if (bAmt <= 0.005) continue;
            const bucket = cellAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
            bucket.total += bAmt;
            bucket.count += 1;
            cellAppIdTotals.set(bBaseId, bucket);
          }

          for (const block of blocks) {
            const statusMatch = block.match(/\{Status:\s*([^}]*)\}/i);
            const status = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
            if (!status.includes("balance") || !status.includes("part")) continue;

            const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
            const amtStr = block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
            const amount = parseFloat(amtStr.replace(/[£$€,\s]/g, "")) || 0;
            if (amount <= 0.005) continue;

            const baseId = normalizeExpenseBaseId_(appId);
            const cellBucket = baseId ? cellAppIdTotals.get(baseId) : null;
            const rowBucket = baseId ? rowAppIdTotals.get(baseId) : null;
            let matchedBucket = null;
            if (cellBucket && cellBucket.count >= 2 && cellBucket.total > amount + 0.005) {
              matchedBucket = cellBucket;
            } else if (rowBucket && rowBucket.count >= 2 && rowBucket.total > amount + 0.005) {
              matchedBucket = rowBucket;
            }
            const totalExpenseAmt = matchedBucket ? Math.round(matchedBucket.total * 100) / 100 : null;
            const totalAmountStr = totalExpenseAmt !== null ? totalExpenseAmt.toFixed(2) : "";

            const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
            const colLetter = colIndexToLetter(cIdx + 1);
            const cellCoord = `${colLetter}${rIdx + 1}`;

            let outgoingItemUuid = null;
            let periodYm = "";
            const relOutgoingItems = sharedData?.outgoingItems || sharedData?.relationalBundle?.outgoingItems || null;
            if (Array.isArray(relOutgoingItems)) {
              const normContr = String(contractor || "").trim().toLowerCase();
              const matchedOutg =
                relOutgoingItems.find((it) => it?.sheet_row_num != null && Number(it.sheet_row_num) === rIdx + 1) ||
                (normContr
                  ? relOutgoingItems.find(
                      (it) =>
                        ["contractor", "expense"].includes(String(it?.section || "").toLowerCase()) &&
                        String(it?.name || "").trim().toLowerCase() === normContr
                    )
                  : null);
              if (matchedOutg?.id) outgoingItemUuid = matchedOutg.id;
            }
            const hdrCell = outgoingsData?.[0]?.values?.[cIdx]?.formattedValue || "";
            if (hdrCell) {
              const mHdr = String(hdrCell).trim().match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s'-]*(\d{2,4})$/i);
              if (mHdr) {
                const mIdx = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(mHdr[1].toLowerCase().slice(0, 3));
                const yr = mHdr[2].length === 2 ? `20${mHdr[2]}` : mHdr[2];
                if (mIdx >= 0) periodYm = `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
              }
            }

            const explanation = `Pulse has projected this remaining expense balance of £${amount.toFixed(2)} to be paid on ${payDateRaw || "the estimated date"} based on the contractor monthly pay run rule (28th of the month, cutoff 20th). You can adjust this expected payment date below if agreed otherwise.`;

            alerts.push({
              alertType: "part_paid_balance",
              alertKey: `part_paid_balance|${clientName}|expense|${cellCoord}|${appId || "part"}`,
              legacyAlertKey: `part_paid_balance|${clientName}|expense|${cellCoord}`,
              heading: "Part-paid expense balance",
              detail: `${contractor}${hdrCell ? ` (${hdrCell})` : ""}: expense ${appId || ""}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${amount.toFixed(2)}. Projected payment date: ${payDateRaw || "estimated"}.`,
              itemType: "expense",
              clientName,
              endClientName: contractor,
              jobName: contractor,
              contractor,
              cellCoord,
              rowNum: rIdx + 1,
              ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
              ...(periodYm ? { periodYm } : {}),
              appId,
              balanceAmount: amount.toFixed(2),
              ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
              recDate: recDateRaw,
              targetDate: payDateRaw,
              isoTargetDate: toInputDateFormat(payDateRaw),
              explanation,
              stableJobKey: `${contractor}|${cellCoord}`,
              metadata: {
                itemType: "expense",
                clientName,
                endClientName: contractor,
                jobName: contractor,
                contractor,
                cellCoord,
                rowNum: rIdx + 1,
                ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
                ...(periodYm ? { periodYm } : {}),
                appId,
                balanceAmount: amount.toFixed(2),
                ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
                recDate: recDateRaw,
                targetDate: payDateRaw,
                isoTargetDate: toInputDateFormat(payDateRaw),
                explanation,
                clientSheetId,
                masterSheetId
              }
            });
          }
        }
      }
    }
  } catch (err) {
    console.error(`Error in checkPartPaidBalances_ for ${clientName}:`, err.message);
  }

  return alerts;
}


export function computeAdjustedUninvoicedRevenueValues_({
  currentFeeRevenue = 0,
  currentRechargedExpenses = 0,
  liveFeeInvoiced = 0,
  liveRechargedInvoiced = 0,
  liveTotalRealInvoiced = 0,
  mode = "",
  newFeeRevenue,
  newRechargedExpenses,
  includeRecharged = false,
}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const curFee = round2(currentFeeRevenue);
  const curRech = round2(currentRechargedExpenses);
  const feeInv = round2(liveFeeInvoiced);
  const rechInv = round2(liveRechargedInvoiced);
  const totalInv = round2(liveTotalRealInvoiced);

  if (mode !== "match_invoiced" && mode !== "zero" && mode !== "custom") {
    return { valid: false, error: "Invalid adjustment mode." };
  }

  let targetFeeRevenue = curFee;
  let targetRechargedExpenses = curRech;

  if (mode === "match_invoiced") {
    targetFeeRevenue = Math.max(0, feeInv);
    targetRechargedExpenses = includeRecharged ? Math.max(0, rechInv) : curRech;
  } else if (mode === "zero") {
    targetFeeRevenue = 0;
    targetRechargedExpenses = includeRecharged ? 0 : curRech;
  } else {
    if (newFeeRevenue === undefined || newFeeRevenue === null || String(newFeeRevenue).trim() === "") {
      return { valid: false, error: "Enter a revenue amount." };
    }
    const parsedFee = parseFloat(String(newFeeRevenue).replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(parsedFee) || parsedFee < 0 || parsedFee > 1e9) {
      return { valid: false, error: "Revenue must be a valid non-negative amount." };
    }
    targetFeeRevenue = round2(parsedFee);

    if (newRechargedExpenses !== undefined && newRechargedExpenses !== null && String(newRechargedExpenses).trim() !== "") {
      const parsedRech = parseFloat(String(newRechargedExpenses).replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedRech) || parsedRech < 0 || parsedRech > 1e9) {
        return { valid: false, error: "Recharged expenses must be a valid non-negative amount." };
      }
      targetRechargedExpenses = round2(parsedRech);
    }
  }

  const billableBudget = round2(targetFeeRevenue + targetRechargedExpenses);
  const rawUninvoiced = round2(billableBudget - totalInv);
  const uninvoicedAmount = Math.max(0, rawUninvoiced);
  const uninvoicedFee = Math.max(0, round2(targetFeeRevenue - feeInv));
  const uninvoicedRecharged = Math.max(0, round2(targetRechargedExpenses - rechInv));
  const resolved = rawUninvoiced <= 1.00;

  return {
    valid: true,
    targetFeeRevenue,
    targetRechargedExpenses,
    billableBudget,
    totalInvoiced: totalInv,
    feeInvoiced: feeInv,
    rechargedInvoiced: rechInv,
    uninvoicedAmount,
    uninvoicedFee,
    uninvoicedRecharged,
    resolved,
  };
}

export async function handleAdjustUninvoicedRevenue(sheets, {
  clientName,
  clientSheetId,
  masterSheetId = "",
  jobUuid = null,
  confirmedRow = null,
  endClientName = "",
  jobName = "",
  projectCode = "",
  mode = "",
  newFeeRevenue,
  newRechargedExpenses,
  includeRecharged = false,
  crmOverride = false,
  crmOverrideNote = "",
  confirmFormulaOverride = false,
  isFixedRetainerPeriod = false,
  retainerPeriodId = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
  isSysAdmin = false,
  canOverrideCrm = false,
  userEmail = "",
  userRole = "",
  sessionId = "",
  alertKey = "",
  fingerprintHash = "",
}) {
  if (mode !== "match_invoiced" && mode !== "zero" && mode !== "custom") {
    return { success: false, statusCode: 400, error: "Invalid adjustment mode." };
  }
  if (!clientSheetId && !clientName) {
    return { success: false, statusCode: 400, error: "Missing client context." };
  }

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sbCtx?.clientId || !supabase) {
    return { success: false, statusCode: 500, error: "Could not resolve client workspace." };
  }

  const effectiveClientSheetId = sbCtx.clientSheetId || clientSheetId || "";
  const effectiveMasterSheetId = sbCtx.masterSheetId || masterSheetId || "";
  const effectiveClientName = sbCtx.clientName || clientName || "";

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const JOB_SELECT_COLS =
    "id, tab_type, sheet_row_num, customer_name, job_name, project_code, revenue, recharged_expenses, job_type, uneven_split, retainer_series_id, is_job_costing, jc_job_revenue, extra_fields";

  let job = null;
  if (jobUuid && UUID_RE.test(String(jobUuid).trim())) {
    const { data: byId } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("id", String(jobUuid).trim())
      .limit(1)
      .maybeSingle();
    if (byId?.id) job = byId;
  }

  const parsedRow = parseInt(confirmedRow, 10);
  if (!job && Number.isInteger(parsedRow) && parsedRow >= 2 && parsedRow <= 50000) {
    const { data: byRow } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedRow)
      .limit(1)
      .maybeSingle();
    if (byRow?.id) job = byRow;
  }

  if (!job && (endClientName || jobName)) {
    const allConfirmedJobs = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select(JOB_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .order("sheet_row_num", { ascending: true })
    ).then((r) => r?.data || []).catch(() => []);
    const ecNorm = String(endClientName || "").trim().toLowerCase();
    const jnNorm = String(jobName || "").trim().toLowerCase();
    const pcNorm = String(projectCode || "").trim().toLowerCase();
    job =
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm &&
          (!pcNorm || String(j.project_code || "").trim().toLowerCase() === pcNorm)
      ) ||
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm
      ) ||
      null;
  }

  if (!job?.id) {
    return { success: false, statusCode: 404, error: "Could not locate this confirmed job." };
  }

  const isRetainerJob = Boolean(
    job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")
  );
  const isFixedRetJob = isRetainerJob && !parseVariableRetainerTag(job?.uneven_split || job?.extra_fields?.unevenSplit || "");
  if (isFixedRetJob) {
    const { data: periodInvs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, retainer_period_id, row_offset, invoice_ref, amount, of_which_recharged, status")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));
    const targetRowOff =
      rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : (isFixedRetainerPeriod ? null : 0));
    if (targetRowOff === null && !retainerPeriodId && !periodYm) {
      return { success: false, statusCode: 400, error: "Could not resolve the target billing period for this retainer." };
    }
    let livePeriodFeeInvoiced = 0;
    for (const inv of periodInvs || []) {
      const inPeriod = retainerPeriodId
        ? inv.retainer_period_id === retainerPeriodId || (!inv.retainer_period_id && targetRowOff !== null && Number(inv.row_offset) === targetRowOff)
        : (targetRowOff !== null && Number(inv.row_offset) === targetRowOff);
      if (!inPeriod) continue;
      const ref = String(inv?.invoice_ref || "").trim();
      if (!ref || isPlaceholderInvoice(ref, inv?.status)) continue;
      const status = String(inv?.status || "").trim().toLowerCase();
      const isDraftOrUnsent = !status || status.includes("draft") || status.includes("unsent");
      if (!isDraftOrUnsent && (status === "sent" || /\bsent\b/.test(status) || status.includes("paid") || status.includes("overdue"))) {
        livePeriodFeeInvoiced += (parseMoney_(inv.amount) - parseMoney_(inv.of_which_recharged));
      }
    }
    livePeriodFeeInvoiced = Math.max(0, Math.round(livePeriodFeeInvoiced * 100) / 100);

    let targetPeriodRev = livePeriodFeeInvoiced;
    if (mode === "zero") {
      targetPeriodRev = 0;
    } else if (mode === "custom") {
      const parsedRev = parseFloat(String(newFeeRevenue ?? "").replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedRev) || parsedRev < 0 || parsedRev > 1e9) {
        return { success: false, statusCode: 400, error: "Revenue must be a valid non-negative amount." };
      }
      targetPeriodRev = Math.round(parsedRev * 100) / 100;
    }

    const { updateFixedRetainerPeriodRevenueDirect } = await import("./relationalRetainersService.js");
    const pRes = await updateFixedRetainerPeriodRevenueDirect({
      clientId: sbCtx.clientId,
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      retainerPeriodId: retainerPeriodId || null,
      periodIndex,
      rowOffset: targetRowOff,
      periodYm: periodYm || "",
      newPeriodRevenue: targetPeriodRev,
      resetToBase: false,
      allowPlacedPeriod: true,
      isSysAdmin: Boolean(isSysAdmin),
      userEmail: String(userEmail || ""),
    });
    if (!pRes?.handled || !pRes?.success) {
      const rawErr = pRes?.error || "Could not update retainer period expected fee.";
      return {
        success: false,
        statusCode: pRes?.statusCode || 400,
        error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      };
    }

    const uninvFee = Math.max(0, Math.round((targetPeriodRev - livePeriodFeeInvoiced) * 100) / 100);
    const resolved = uninvFee <= 1.0;
    const pLbl = pRes.periodYm || periodYm || "period";
    const msg = resolved
      ? `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} — alert resolved.`
      : `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} (£${uninvFee.toFixed(2)} uninvoiced remaining).`;

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "ADJUST_UNINVOICED_REVENUE",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${pLbl}): ${msg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved,
      jobUuid: job.id,
      retainerPeriodId: pRes.retainerPeriodId,
      periodYm: pRes.periodYm,
      feeRevenue: targetPeriodRev,
      rechargedExpenses: 0,
      billableBudget: targetPeriodRev,
      totalInvoiced: livePeriodFeeInvoiced,
      feeInvoiced: livePeriodFeeInvoiced,
      rechargedInvoiced: 0,
      uninvoicedAmount: uninvFee,
      uninvoicedFee: uninvFee,
      uninvoicedRecharged: 0,
      message: msg,
    };
  }

  const { data: jobInvoices } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_invoices")
      .select("id, invoice_ref, amount, of_which_recharged, status")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("slot_order", { ascending: true })
      .order("id", { ascending: true })
  ).catch(() => ({ data: [] }));

  let liveTotalRealInvoiced = 0;
  let liveRechargedInvoiced = 0;
  for (const inv of jobInvoices || []) {
    const ref = String(inv?.invoice_ref || "").trim();
    if (!ref || isPlaceholderInvoice(ref)) continue;
    if (inv?.amount === "" || inv?.amount === null || inv?.amount === undefined) continue;
    const amt = parseMoney_(inv.amount);
    const rechAmt = parseMoney_(inv.of_which_recharged);
    const status = String(inv?.status || "").trim().toLowerCase();
    const isDraftOrUnsent = !status || status.includes("draft") || status.includes("unsent");
    const isRealSentOrPaid =
      !isDraftOrUnsent &&
      (status === "sent" || /\bsent\b/.test(status) || status.includes("paid") || status.includes("overdue"));
    if (isRealSentOrPaid) {
      liveTotalRealInvoiced += amt;
      liveRechargedInvoiced += rechAmt;
    }
  }
  liveTotalRealInvoiced = Math.round(liveTotalRealInvoiced * 100) / 100;
  liveRechargedInvoiced = Math.round(liveRechargedInvoiced * 100) / 100;
  const liveFeeInvoiced = Math.max(0, Math.round((liveTotalRealInvoiced - liveRechargedInvoiced) * 100) / 100);

  const rawRev = Number(job.revenue) || 0;
  const currentFeeRevenue = Math.round(
    (job.is_job_costing && rawRev === 0 && Number(job.jc_job_revenue) ? Number(job.jc_job_revenue) : rawRev) * 100
  ) / 100;
  const currentRechargedExpenses = Math.round((Number(job.recharged_expenses) || 0) * 100) / 100;

  const calc = computeAdjustedUninvoicedRevenueValues_({
    currentFeeRevenue,
    currentRechargedExpenses,
    liveFeeInvoiced,
    liveRechargedInvoiced,
    liveTotalRealInvoiced,
    mode,
    newFeeRevenue,
    newRechargedExpenses,
    includeRecharged,
  });

  if (!calc.valid) {
    return { success: false, statusCode: 400, error: calc.error || "Invalid revenue amount." };
  }

  const parentRow = Number(job.sheet_row_num) || (Number.isInteger(parsedRow) && parsedRow >= 2 ? parsedRow : 2);
  const normalizedUpdates = [
    {
      cellRef: `AG${parentRow}`,
      value: String(calc.targetFeeRevenue),
      _coord: { colLetters: "AG", rowNum: parentRow, cellRef: `AG${parentRow}` },
    },
  ];
  if (Math.abs(calc.targetRechargedExpenses - currentRechargedExpenses) >= 0.01) {
    normalizedUpdates.push({
      cellRef: `R${parentRow}`,
      value: String(calc.targetRechargedExpenses),
      _coord: { colLetters: "R", rowNum: parentRow, cellRef: `R${parentRow}` },
    });
  }

  /** @type {any} */
  const updateRes = await updateJobFieldsDirect({
    clientSheetId: effectiveClientSheetId,
    masterSheetId: effectiveMasterSheetId,
    clientName: effectiveClientName,
    tabName: "Confirmed",
    rowNum: parentRow,
    jobUuid: job.id,
    normalizedUpdates,
    endClientName: job.customer_name || endClientName,
    jobName: job.job_name || jobName,
    isSysAdmin: Boolean(isSysAdmin),
    canOverrideCrm: Boolean(canOverrideCrm),
    confirmFormulaOverride: Boolean(confirmFormulaOverride),
    crmOverride: Boolean(crmOverride),
    crmOverrideNote: String(crmOverrideNote || ""),
    userEmail: String(userEmail || ""),
    userRole: String(userRole || ""),
  });

  if (!updateRes?.handled) {
    return { success: false, statusCode: 500, error: "Direct job update is unavailable for this client." };
  }

  if (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride || updateRes.success === false) {
    const rawErr = updateRes.error || updateRes.message || "Could not update job revenue.";
    const safeErr = isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr);
    return {
      ...updateRes,
      success: false,
      statusCode: updateRes.statusCode || (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride ? 409 : 400),
      error: safeErr,
      ...(typeof updateRes.message === "string" ? { message: isSysAdmin ? updateRes.message : sanitizeSpreadsheetTerms(updateRes.message) } : {}),
    };
  }

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      sessionId,
      alertKey,
      fingerprintHash,
      action: "ADJUST_UNINVOICED_REVENUE",
      clientName: effectiveClientName || "Unknown",
      details: `Adjusted revenue on ${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} from £${currentFeeRevenue.toFixed(2)} to £${calc.targetFeeRevenue.toFixed(2)}${Math.abs(calc.targetRechargedExpenses - currentRechargedExpenses) >= 0.01 ? ` (recharged: £${currentRechargedExpenses.toFixed(2)} → £${calc.targetRechargedExpenses.toFixed(2)})` : ""} via uninvoiced revenue alert.`,
    }), 25);

  await invalidatePmaClientCache(
    effectiveClientSheetId || null,
    effectiveMasterSheetId || null,
    ["jobs", "retainers", "invoices", "cash", "views", "dashboard"]
  ).catch(() => { });

  const msg = calc.resolved
    ? `Revenue updated to £${calc.targetFeeRevenue.toFixed(2)} — alert resolved.`
    : `Revenue updated to £${calc.targetFeeRevenue.toFixed(2)} (£${calc.uninvoicedAmount.toFixed(2)} uninvoiced remaining).`;

  return {
    success: true,
    statusCode: 200,
    resolved: calc.resolved,
    jobUuid: job.id,
    previousFeeRevenue: currentFeeRevenue,
    previousRechargedExpenses: currentRechargedExpenses,
    feeRevenue: calc.targetFeeRevenue,
    rechargedExpenses: calc.targetRechargedExpenses,
    billableBudget: calc.billableBudget,
    totalInvoiced: calc.totalInvoiced,
    feeInvoiced: calc.feeInvoiced,
    rechargedInvoiced: calc.rechargedInvoiced,
    uninvoicedAmount: calc.uninvoicedAmount,
    uninvoicedFee: calc.uninvoicedFee,
    uninvoicedRecharged: calc.uninvoicedRecharged,
    message: msg,
  };
}

export async function handleUpdatePartPaidDate(sheets, {
  clientName,
  clientSheetId,
  masterSheetId,
  itemType,
  rowNumber,
  slot,
  jobUuid,
  invoiceUuid,
  outgoingItemUuid,
  periodYm,
  sendDate,
  cellCoord,
  appId,
  newDate,
  userEmail,
  isAdmin = false,
  sessionId,
  alertKey: providedAlertKey,
  fingerprintHash: providedFp
}) {
  if (!clientSheetId || !newDate) {
    throw new Error("Missing clientSheetId or newDate");
  }

  const parsedNewDate = parseConfirmedDate_(newDate);
  if (!parsedNewDate) {
    throw new Error("Invalid target date format selected");
  }
  const formattedNewDate = toSheetDateFormat(parsedNewDate);
  const now = new Date();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const timestamp = `${now.getDate()}-${months[now.getMonth()]} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  const directPartPaid = await updatePartPaidDateDirect({
    clientName,
    clientSheetId,
    itemType,
    rowNumber,
    slot,
    jobUuid,
    invoiceUuid,
    outgoingItemUuid,
    periodYm,
    sendDate,
    cellCoord,
    appId,
    formattedNewDate,
    parsedNewDate,
    timestamp,
    userEmail,
  });
  if (directPartPaid?.handled) {
    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey: providedAlertKey,
        fingerprintHash: providedFp,
        action: itemType === "invoice" ? "UPDATE_PART_PAID_INVOICE_DATE" : "UPDATE_PART_PAID_EXPENSE_DATE",
        clientName: clientName || directPartPaid.clientName || "Unknown",
        details: itemType === "invoice"
          ? `Updated part-paid invoice expected payment date to ${formattedNewDate} (${directPartPaid.newDaysToPay} days to pay) in confirmed jobs.`
          : `Updated part-paid expense expected payment date to ${formattedNewDate} in Outgoings.`,
      }), 25);
    await invalidatePmaClientCache(
      clientSheetId || null,
      masterSheetId || directPartPaid.masterSheetId || null,
      ["jobs", "invoices", "outgoings", "cash", "views"]
    ).catch(() => { });
    if (itemType === "invoice") {
      return {
        success: true,
        itemType: "invoice",
        newDaysToPay: directPartPaid.newDaysToPay,
        formattedNewDate,
        isoDate: toInputDateFormat(parsedNewDate),
        message: `Expected payment date updated to ${formattedNewDate} (${directPartPaid.newDaysToPay} days).`,
      };
    }
    return {
      success: true,
      itemType: "expense",
      formattedNewDate,
      isoDate: toInputDateFormat(parsedNewDate),
      message: `Expected payment date updated to ${formattedNewDate}.`,
    };
  }

  if (itemType === "invoice") {
    const parsedRowNum = parseInt(rowNumber, 10);
    if (!rowNumber || isNaN(parsedRowNum) || parsedRowNum < 2 || parsedRowNum > 5000 || !slot) {
      throw new Error("Missing or invalid rowNumber or slot for invoice date update");
    }
    rowNumber = parsedRowNum;
    const slotDaysCols = { 1: "AS", 2: "AZ", 3: "BG" };
    const colLetter = slotDaysCols[slot];
    if (!colLetter) throw new Error(`Invalid slot index: ${slot}`);

    const parsedSendDate = parseConfirmedDate_(sendDate) || now;
    const newDaysToPay = Math.max(0, Math.round((parsedNewDate.getTime() - parsedSendDate.getTime()) / 86400000));

    // 1. Update Days to Pay in Confirmed sheet (defer downstream Client tab recompute)
    await withRetry(() => sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `Confirmed!${colLetter}${rowNumber}`,
      valueInputOption: "RAW",
      _deferBackgroundRecompute: true,
      requestBody: { values: [[newDaysToPay]] }
    }));

    // 2. Append cell note and log activity cleanly in background via waitUntil
    scheduleWaitUntil_(async () => {
      try {
        const metaResp = await sheets.spreadsheets.get({
          spreadsheetId: clientSheetId,
          fields: "sheets(properties.sheetId,properties.title)"
        });
        const confSheet = metaResp.data?.sheets?.find(s => s.properties.title === "Confirmed");
        if (confSheet) {
          const gridSheetId = confSheet.properties.sheetId;
          const colIdx = (slot === 1 ? 44 : (slot === 2 ? 51 : 58)); // 0-indexed column
          const auditNote = `${timestamp}: Expected payment date adjusted to ${formattedNewDate} (${newDaysToPay} days to pay) by ${userEmail || "user"}.`;
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: clientSheetId,
            requestBody: {
              requests: [{
                updateCells: {
                  range: {
                    sheetId: gridSheetId,
                    startRowIndex: rowNumber - 1,
                    endRowIndex: rowNumber,
                    startColumnIndex: colIdx,
                    endColumnIndex: colIdx + 1
                  },
                  rows: [{
                    values: [{
                      note: auditNote
                    }]
                  }],
                  fields: "note"
                }
              }]
            }
          });
        }
      } catch (noteErr) {
        console.warn("Could not append audit note on Confirmed cell:", noteErr.message);
      }

      await logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey: providedAlertKey,
        fingerprintHash: providedFp,
        action: "UPDATE_PART_PAID_INVOICE_DATE",
        clientName: clientName || "Unknown",
        details: `Updated part-paid invoice expected payment date to ${formattedNewDate} (${newDaysToPay} days to pay) in confirmed jobs.`
      });
    }, 25);

    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, clientName).catch(() => { });
    await invalidatePmaClientCache(
      clientSheetId || null,
      masterSheetId || null,
      ["jobs", "invoices", "outgoings", "cash", "views"]
    ).catch(() => { });

    return {
      success: true,
      itemType: "invoice",
      newDaysToPay,
      formattedNewDate,
      isoDate: toInputDateFormat(parsedNewDate),
      message: `Expected payment date updated to ${formattedNewDate} (${newDaysToPay} days).`
    };

  } else if (itemType === "expense") {
    if (!cellCoord) {
      throw new Error("Missing cellCoord for expense date update");
    }
    const coordMatch = String(cellCoord).trim().match(/^([A-Z]{1,2})(\d{1,3})$/i);
    if (!coordMatch) {
      throw new Error(`Invalid cell coordinate: ${cellCoord}`);
    }
    const cleanCellCoord = `${coordMatch[1].toUpperCase()}${parseInt(coordMatch[2], 10)}`;
    const colLetters = coordMatch[1].toUpperCase();
    const parsedExpRow = parseInt(coordMatch[2], 10);
    let colIdx = 0;
    for (let i = 0; i < colLetters.length; i++) {
      colIdx = colIdx * 26 + (colLetters.charCodeAt(i) - 64);
    }
    colIdx -= 1; // 0-indexed
    const isEditableOutgoingsRow =
      parsedExpRow !== 225 &&
      parsedExpRow !== 226 &&
      ((parsedExpRow >= 13 && parsedExpRow <= 110) || (parsedExpRow >= 126 && parsedExpRow <= 224));
    const isEditableMonthlyCol =
      (colIdx >= 6 && colIdx <= 17) ||
      (colIdx >= 21 && colIdx <= 32) ||
      (colIdx >= 36 && colIdx <= 47);
    if (!isEditableOutgoingsRow || !isEditableMonthlyCol) {
      throw new Error(`Invalid Outgoings cell coordinate: ${cellCoord}`);
    }
    cellCoord = cleanCellCoord;

    const cellRange = `Outgoings!${cellCoord}`;
    const metaResp = await sheets.spreadsheets.get({
      spreadsheetId: clientSheetId,
      ranges: [cellRange],
      fields: "sheets(properties.sheetId,properties.title,data(rowData(values(note))))"
    });
    const sheetObj = metaResp.data?.sheets?.[0];
    const gridSheetId = sheetObj?.properties?.sheetId;
    const currentNote = sheetObj?.data?.[0]?.rowData?.[0]?.values?.[0]?.note || "";

    let updatedNote = currentNote;
    if (appId && updatedNote.includes(appId)) {
      const blocks = updatedNote.split(/(?=\{App ID:)/i);
      const hasBalanceStatus = blocks.some(b => b.includes(appId) && (b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")));
      const newBlocks = blocks.map(b => {
        if (b.includes(appId)) {
          if (!hasBalanceStatus || b.toLowerCase().includes("balance") || b.toLowerCase().includes("part-paid (balance)")) {
            if (/\{Pay date:\s*[^}]*\}/i.test(b)) {
              return b.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
            } else {
              return b + `{Pay date: ${formattedNewDate}}`;
            }
          }
        }
        return b;
      });
      updatedNote = newBlocks.join("");
    } else if (/\{Pay date:\s*[^}]*\}/i.test(updatedNote)) {
      updatedNote = updatedNote.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${formattedNewDate}}`);
    } else {
      updatedNote = `${updatedNote}\n\n[${timestamp}]: Expected pay date adjusted to ${formattedNewDate} by ${userEmail || "user"}.`;
    }

    const rowNum = parsedExpRow;

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: clientSheetId,
      _deferBackgroundRecompute: true,
      requestBody: {
        requests: [{
          updateCells: {
            range: {
              sheetId: gridSheetId,
              startRowIndex: rowNum - 1,
              endRowIndex: rowNum,
              startColumnIndex: colIdx,
              endColumnIndex: colIdx + 1
            },
            rows: [{
              values: [{
                note: updatedNote
              }]
            }],
            fields: "note"
          }
        }]
      }
    });

    const safeOutgNotesVal = typeof updatedNote === "string" && /^[\s'’]*[=+\-@]/.test(updatedNote)
      ? `'${updatedNote.replace(/^[\s'’]+/, "")}`
      : String(updatedNote ?? "");
    await sheets.spreadsheets.values.update({
      spreadsheetId: clientSheetId,
      range: `OutgNotes!${cellCoord}`,
      valueInputOption: "RAW",
      _deferBackgroundRecompute: true,
      requestBody: { values: [[safeOutgNotesVal]] },
    }).catch((err) => console.warn("⚠️ OutgNotes mirror warning (handleUpdatePartPaidDate):", err.message));

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey: providedAlertKey,
        fingerprintHash: providedFp,
        action: "UPDATE_PART_PAID_EXPENSE_DATE",
        clientName: clientName || "Unknown",
        details: `Updated part-paid expense expected payment date to ${formattedNewDate} on Outgoings cell ${cellCoord}.`
      })
      , 25);

    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, clientName).catch(() => { });
    await invalidatePmaClientCache(
      clientSheetId || null,
      masterSheetId || null,
      ["jobs", "invoices", "outgoings", "cash", "views"]
    ).catch(() => { });

    return {
      success: true,
      itemType: "expense",
      formattedNewDate,
      isoDate: toInputDateFormat(parsedNewDate),
      message: `Expected payment date updated to ${formattedNewDate}.`
    };
  }

  throw new Error(`Unknown itemType: "${itemType}"`);
}

/**
 * Checks the Client Sheet "Salaries" tab for recent months where salary actuals/overrides
 * have been captured for at least one employee, one or more employees still have blank
 * actuals (rows 4..53) and are therefore silently pulling non-zero forecast costs
 * (rows 154..203), AND either:
 *   a) the relevant month's payroll has been run via the EoM "Import payroll" flow, or
 *   b) today is on or after the 15th of the subsequent month.
 */
export async function checkSalaryForecastInActualMonth_(clientName, clientSheetId, masterSheetId, sharedData, sheets) {
  if (sharedData?.relationalBundle && Array.isArray(sharedData.relationalBundle.employees)) {
    return checkSalaryForecastInActualMonthFromEntities_(
      clientName,
      clientSheetId,
      masterSheetId,
      sharedData,
      sheets
    );
  }
  const alerts = [];
  const relSalaryData = sharedData?.relationalBundle?.salaryCheckData || null;
  if (!relSalaryData && (!clientSheetId || !sheets)) return alerts;

  try {
    let salHeaderRow = [];
    let employeesRows = [];
    let actualsRows = [];
    let salForecast = [];
    let outgHeaderRow = [];
    let contractorsRows = [];

    if (relSalaryData) {
      salHeaderRow = relSalaryData.salHeaderRow || [];
      employeesRows = relSalaryData.employeesRows || [];
      actualsRows = relSalaryData.actualsRows || [];
      salForecast = relSalaryData.salForecast || [];
      outgHeaderRow = relSalaryData.outgHeaderRow || [];
      contractorsRows = relSalaryData.contractorsRows || [];
      if (employeesRows.length === 0) return alerts;
    } else {
      const resp = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientSheetId,
          ranges: [
            "Salaries!A1:JC53",
            "Salaries!L154:JC203",
            "Outgoings!A1:AZ112",
          ],
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );

      const ranges = resp.data?.valueRanges || [];
      const salTop = ranges[0]?.values || [];
      salForecast = ranges[1]?.values || [];
      const outgoingsGrid = ranges[2]?.values || [];

      if (salTop.length < 4) return alerts;

      salHeaderRow = salTop[0] || [];
      employeesRows = salTop.slice(3, 53); // Rows 4..53
      actualsRows = employeesRows.map((r) => (r || []).slice(11)); // Col L onwards
      outgHeaderRow = outgoingsGrid[0] || [];
      contractorsRows = outgoingsGrid.slice(11, 112); // Outgoings rows 12..112
    }

    // Build month -> colIndex map for Outgoings
    const outgColByKey = new Map();
    for (let c = 6; c < outgHeaderRow.length; c++) {
      const m = parseHeaderMonthMeta_(outgHeaderRow[c]);
      if (m) {
        outgColByKey.set(`${m.year}-${m.monthIdx}`, c);
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const minCheckMonthStart = new Date(now.getFullYear(), now.getMonth() - 3, 1);

    const candidateMonths = [];
    for (let c = 11; c < salHeaderRow.length; c += 7) {
      const mMeta = parseHeaderMonthMeta_(salHeaderRow[c]);
      if (!mMeta) continue;

      const monthKey = `${mMeta.year}-${mMeta.monthIdx}`;
      const monthStart = new Date(mMeta.year, mMeta.monthIdx, 1);
      if (monthStart < minCheckMonthStart) continue;

      const colOffset = c - 11;
      const outgoingsMonthColIdx = outgColByKey.has(monthKey) ? outgColByKey.get(monthKey) : -1;

      const { actualEmployeeCount, forecastOnlyEmployees } = findForecastOnlyEmployeesInMonth_({
        employeesRows,
        actualsRows,
        forecastRows: salForecast,
        colOffset,
        monthMeta: mMeta,
        contractorsRows,
        outgoingsMonthColIdx,
        employeeMetaBySlot: relSalaryData?.employeeMetaBySlot || [],
      });

      if (actualEmployeeCount < 1) continue;
      if (forecastOnlyEmployees.length === 0) continue;

      const targetMonthKey = `${mMeta.year}-${String(mMeta.monthIdx + 1).padStart(2, "0")}`;
      const subsequentMonth15th = new Date(mMeta.year, mMeta.monthIdx + 1, 15);
      const isOnOrAfter15thOfNextMonth = todayStart >= subsequentMonth15th;

      candidateMonths.push({
        c,
        mMeta,
        targetMonthKey,
        actualEmployeeCount,
        forecastOnlyEmployees,
        isOnOrAfter15thOfNextMonth,
      });
    }

    if (candidateMonths.length === 0) return alerts;

    const monthsNeedingEomCheck = candidateMonths
      .filter((cm) => !cm.isOnOrAfter15thOfNextMonth)
      .map((cm) => cm.targetMonthKey);

    let payrollRunTargetMonths = new Set();
    if (monthsNeedingEomCheck.length > 0) {
      if (sharedData?.eomPayrollRunTargetMonths instanceof Set) {
        payrollRunTargetMonths = sharedData.eomPayrollRunTargetMonths;
      } else {
        payrollRunTargetMonths = await getEomPayrollRunTargetMonthsForClient_(
          sheets,
          clientName,
          monthsNeedingEomCheck
        );
      }
    }

    for (const cm of candidateMonths) {
      const hasPayrollBeenRun = payrollRunTargetMonths.has(cm.targetMonthKey);
      if (!hasPayrollBeenRun && !cm.isOnOrAfter15thOfNextMonth) continue;

      const { c, mMeta, targetMonthKey, actualEmployeeCount, forecastOnlyEmployees } = cm;
      const colStartLetter = colIdxToLetter(c);

      for (const emp of forecastOnlyEmployees) {
        const contractorNote = emp.contractorAmount > 0
          ? ` Also has £${emp.contractorAmount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} recorded under Contractors in ${mMeta.label}.`
          : "";
        const rolePart = emp.role ? ` (${emp.role})` : "";
        const costFmt = emp.forecastEmployerCost.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        alerts.push({
          alertType: "salary_forecast_in_actual_month",
          alertKey: `salary_forecast_in_actual_month|${clientName}|${emp.sheetRow ?? emp.employeeUuid ?? emp.name}|${mMeta.label}`,
          legacyAlertKey: `salary_forecast_in_actual_month|${clientName}|${emp.name}|${mMeta.label}`,
          heading: `${emp.name} still on salary forecast in ${mMeta.label}`,
          detail: `${emp.name}${rolePart} has no salary actuals recorded for ${mMeta.label} and is still contributing £${costFmt} from forecast.${contractorNote}`,
          explanation: `Salary actuals are recorded for ${actualEmployeeCount} team member${actualEmployeeCount !== 1 ? "s" : ""} in ${mMeta.label}, but ${emp.name} has no actuals entered so Pulse is still including £${costFmt} from forecast (Salary £${emp.forecastSalary.toFixed(2)}, Er NICs £${emp.forecastErNic.toFixed(2)}, Er pension £${emp.forecastErPen.toFixed(2)}).${contractorNote}`,
          clientName,
          employeeName: emp.name,
          employeeUuid: emp.employeeUuid || null,
          role: emp.role,
          monthLabel: mMeta.label,
          monthKey: targetMonthKey,
          sheetRow: emp.sheetRow,
          colStartLetter,
          forecastSalary: emp.forecastSalary,
          forecastErNic: emp.forecastErNic,
          forecastErPen: emp.forecastErPen,
          forecastEmployerCost: emp.forecastEmployerCost,
          deliveryPct: emp.deliveryPct,
          startDate: emp.startDate,
          isoStartDate: emp.isoStartDate,
          suggestedNextStartIso: emp.suggestedNextStartIso,
          contractorAmount: emp.contractorAmount,
          actualEmployeeCount,
          metadata: {
            clientName,
            clientSheetId,
            masterSheetId,
            employeeName: emp.name,
            employeeUuid: emp.employeeUuid || null,
            role: emp.role,
            monthLabel: mMeta.label,
            monthKey: targetMonthKey,
            sheetRow: emp.sheetRow,
            colStartLetter,
            forecastSalary: emp.forecastSalary,
            forecastErNic: emp.forecastErNic,
            forecastErPen: emp.forecastErPen,
            forecastEmployerCost: emp.forecastEmployerCost,
            deliveryPct: emp.deliveryPct,
            startDate: emp.startDate,
            isoStartDate: emp.isoStartDate,
            suggestedNextStartIso: emp.suggestedNextStartIso,
            contractorAmount: emp.contractorAmount,
            actualEmployeeCount,
            explanation: `Salary actuals are recorded for ${actualEmployeeCount} team member${actualEmployeeCount !== 1 ? "s" : ""} in ${mMeta.label}, but ${emp.name} has no actuals entered so Pulse is still including £${costFmt} from forecast (Salary £${emp.forecastSalary.toFixed(2)}, Er NICs £${emp.forecastErNic.toFixed(2)}, Er pension £${emp.forecastErPen.toFixed(2)}).${contractorNote}`,
          },
        });
      }
    }
  } catch (err) {
    console.error(`Error in checkSalaryForecastInActualMonth_ for ${clientName}:`, err.message);
  }

  return alerts;
}

export async function handleResolveSalaryForecastMismatch(sheets, {
  clientName,
  clientSheetId,
  masterSheetId,
  sheetRow,
  employeeUuid = null,
  employeeName = "",
  colStartLetter,
  monthKey = null,
  monthLabel,
  resolutionAction,
  newStartDate,
  sessionUser,
}) {
  return await applySalaryForecastResolution_({
    sheets,
    clientSheetId,
    masterSheetId,
    clientName,
    sheetRow,
    employeeUuid,
    employeeName,
    colStartLetter,
    monthKey,
    monthLabel,
    resolutionAction,
    newStartDate,
    sessionUser,
  });
}
