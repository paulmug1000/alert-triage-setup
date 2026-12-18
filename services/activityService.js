/**
 * ACTIVITY SERVICE
 * 
 * Aggregates, parses, synthesizes plain-English timelines, and caches
 * activity from:
 * 1) Master Sheet `AutoLog` (automated syncs: Invoices, CRM, Expenses, Integrations)
 * 2) Client Sheet `AppLog` (user actions: Job creation/edits, Salaries, Outgoings, Logins & Page Views)
 * 
 * Strict Quota Defense:
 * - Reads only bounded ranges (AutoLog!A2:D40, AppLog!A2:E50)
 * - 100% of Sheets API calls wrapped in withRetry with exponential backoff
 * - Redis caching (30-minute TTL)
 * - Paced batch processing across clients
 */

import { withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { redisClient } from "./redisClient.js";
import { fetchPmaActivity, DEFAULT_AC_SHEET_ID } from "./pmaLogger.js";
import { fetchPulseActivity } from "./pulseLogger.js";
import { getSessionUser } from "./authService.js";
import { isUserAuthorizedForClient, filterClientsForUser, matchesClientName, getCanonicalAcSheetId, canViewSalariesAndDividends, getAllUsers } from "./userPermissions.js";
import { getAllClients } from "./workspaces.js";
import { sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId } from "./masterEngineService.js";
import { formatGridForDisplay } from "./utils/sheetValueUtils.js";
import {
  buildAdminActivityMatcher,
  getSparseSupabaseCategoriesForEventType,
  isAdminActivityEvent,
  matchesActivityEventType,
} from "../utils/activityEventTypes.js";

const REDIS_ACTIVITY_PREFIX = "pulse:activity:v2:";
const CACHE_TTL_SECONDS = 5 * 60; // 5 minutes for aggregated timelines (invalidated immediately on sync)
const AUTOLOG_CACHE_TTL_SECONDS = 15 * 60; // 15 minutes for per-client AutoLog slices (invalidated immediately on sync)

/**
 * Robust date parser for both AutoLog (dd-MMM-yy HH:mm) and AppLog (YYYY-MM-DD HH:MM:SS / ISO)
 */
export function parseLogDate(rawStr) {
  if (!rawStr) return null;
  const str = String(rawStr).trim();

  // Format 0: Google Sheets 5-digit serial date/timestamp (e.g., "46335" or "46335.2979")
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const serial = parseFloat(str);
    if (serial >= 20000 && serial <= 75000) {
      return new Date(Math.round((serial - 25569) * 86400000));
    }
  }

  // Format 1: dd-MMM-yy HH:mm (e.g., "24-Sep-26 12:21") or date-only "24-Sep-26"
  const m1 = str.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m1) {
    const day = parseInt(m1[1], 10);
    const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const month = monthNames.indexOf(m1[2].toLowerCase());
    let year = parseInt(m1[3], 10);
    if (year < 100) year += 2000;
    const hours = m1[4] !== undefined ? parseInt(m1[4], 10) : 0;
    const minutes = m1[5] !== undefined ? parseInt(m1[5], 10) : 0;
    const seconds = m1[6] !== undefined ? parseInt(m1[6], 10) : 0;
    if (month !== -1) {
      return new Date(Date.UTC(year, month, day, hours, minutes, seconds));
    }
  }

  // Format 2: YYYY-MM-DD HH:MM:SS or ISO (e.g., "2026-09-15 00:54:25")
  const m2 = str.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2}):?(\d{2})?/);
  if (m2) {
    const year = parseInt(m2[1], 10);
    const month = parseInt(m2[2], 10) - 1;
    const day = parseInt(m2[3], 10);
    const hours = parseInt(m2[4], 10);
    const minutes = parseInt(m2[5], 10);
    const seconds = m2[6] ? parseInt(m2[6], 10) : 0;
    return new Date(Date.UTC(year, month, day, hours, minutes, seconds));
  }

  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Human-friendly relative date formatting (e.g. "Today 10:15 am", "Yesterday 8:20 pm")
 */
export function formatRelativeTime(date, baseDate = new Date()) {
  if (!date) return "";
  const d = new Date(date);
  const now = new Date(baseDate);

  const isSameDay = (d1, d2) =>
    d1.getUTCFullYear() === d2.getUTCFullYear() &&
    d1.getUTCMonth() === d2.getUTCMonth() &&
    d1.getUTCDate() === d2.getUTCDate();

  const timeStr = d.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "UTC"
  }).toLowerCase();

  const yesterday = new Date(now);
  yesterday.setUTCDate(now.getUTCDate() - 1);

  if (isSameDay(d, now)) {
    return `Today ${timeStr}`;
  } else if (isSameDay(d, yesterday)) {
    return `Yesterday ${timeStr}`;
  } else {
    const diffDays = Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays < 7) {
      const weekday = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
      return `${weekday} ${timeStr}`;
    } else {
      const dayMonth = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
      return `${dayMonth}, ${timeStr}`;
    }
  }
}

/**
 * Check if a date falls within the last 30 days
 */
export function isWithin30Days(date) {
  if (!date) return false;
  const ms = date.getTime();
  const now = Date.now();
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  const maxFuture = now + 7 * 24 * 60 * 60 * 1000;
  return ms >= cutoff && ms <= maxFuture;
}

/**
 * Parse an AutoLog row into a normalized event
 */
export function parseAutoLogRow(row, clientName, rowIndex) {
  if (!row || !row[0]) return null;
  const rawTimestamp = row[0];
  const category = String(row[1] || "").trim().toUpperCase();
  const rawSummary = String(row[2] || "").trim();
  const rawDetails = String(row[3] || "").trim();

  const date = parseLogDate(rawTimestamp);
  if (!date || !isWithin30Days(date)) return null;

  // Detect routine zero-change runs
  let isRoutine =
    rawSummary.toLowerCase().includes("no change") ||
    rawSummary.toLowerCase().includes("no updates") ||
    rawDetails.toLowerCase().includes("no new or updated") &&
    (rawDetails.toLowerCase().includes("no updates found") || rawDetails.toLowerCase().includes("no invoices matched") || rawDetails.toLowerCase().includes("no new expenses matched"));

  // Synthesize plain-English summary and extract structured data
  let summary = rawSummary || "Automated sync completed";
  let structuredDetails = { type: category, raw: rawDetails };

  if (category === "INVOICES") {
    // Check for invoice counts
    const newMatch = rawDetails.match(/New Invoices \((\d+)\)/i);
    const updatedMatch = rawDetails.match(/Updated Invoices \((\d+)\)/i);
    const matchedMatch = rawDetails.match(/Matched\/Updated\s*(\d+)\s*Invoices/i) || rawDetails.match(/Matched:?\s*#?([0-9a-zA-Z_-]+)/gi);
    const gapsMatch = rawDetails.match(/Created\/Adjusted (\d+) Invoice Gaps/i) || rawDetails.match(/Invoice Gaps:\s*\(?(\d+)\)?/i);

    const newCount = newMatch ? parseInt(newMatch[1], 10) : 0;
    const updatedCount = updatedMatch ? parseInt(updatedMatch[1], 10) : 0;
    const matchedCount = matchedMatch ? (Array.isArray(matchedMatch) ? matchedMatch.length : parseInt(matchedMatch[1], 10)) : 0;
    const gapsCount = gapsMatch ? parseInt(gapsMatch[1], 10) : 0;

    // Parse individual invoice items and gaps from lines
    const accountingInvoices = [];
    const matchedInvoices = [];
    const invoiceGaps = [];
    const lines = rawDetails.split("\n");

    for (const rawLine of lines) {
      const line = rawLine.trim().replace(/^[•\-*]\s*/, "");
      if (!line) continue;
      if (/^(?:Updated|New)\s*Invoices\s*\(\d+\):?$/i.test(line)) continue;
      if (/^Matched\/Updated\s*\d+\s*Invoices/i.test(line)) continue;
      if (/^No new or updated invoices/i.test(line)) continue;
      if (/^No invoices matched/i.test(line)) continue;
      if (/^\[Accounting Download\]/i.test(line)) continue;

      // 1. Inv #RV-1214 (Omnis Intelligence Limited | Phase 2 - September) - Amount: ...
      // Handles nested parens like Inv #INV-1817 (Outside In (Cambridge) Ltd | Klaviyo support) - ...
      const invMatch = line.match(/^Inv\s*#([^\s(]+)\s*\((.+)\)\s*-\s*(.+)/i);
      if (invMatch) {
        const invNum = invMatch[1].trim();
        const inside = invMatch[2].trim();
        const rest = invMatch[3].trim();
        const pipeIdx = inside.indexOf("|");
        const cName = pipeIdx !== -1 ? inside.substring(0, pipeIdx).trim() : inside;
        const jName = pipeIdx !== -1 ? inside.substring(pipeIdx + 1).trim() : "";

        // Amount extraction
        let amount = "";
        const totalChangeMatch = rest.match(/Total:\s*(?:'([^']+)'|([^\s,]+))\s*->\s*(?:'([^']+)'|([^\s,]+))/i);
        const amtPaidMatch = rest.match(/Amount\s*Paid:\s*(?:'[^']+'\s*->\s*)?'?([1-9][\d,]+(?:\.\d{2})?)'?/i);
        const amtDueChangeMatch = rest.match(/Amount\s*Due:\s*(?:'([^']+)'|([^\s,]+))\s*->\s*(?:'([^']+)'|([^\s,]+))/i);

        if (totalChangeMatch) {
          const fromVal = totalChangeMatch[1] || totalChangeMatch[2];
          const toVal = totalChangeMatch[3] || totalChangeMatch[4];
          amount = `£${toVal} (was £${fromVal})`;
        } else if (amtPaidMatch) {
          amount = `£${amtPaidMatch[1]}`;
        } else if (amtDueChangeMatch) {
          const fromVal = amtDueChangeMatch[1] || amtDueChangeMatch[2];
          const toVal = amtDueChangeMatch[3] || amtDueChangeMatch[4];
          if (toVal !== "0.00" && toVal !== "0") {
            amount = `£${toVal} (was £${fromVal})`;
          } else {
            amount = `£${fromVal}`;
          }
        } else {
          const amtMatch = rest.match(/Amount:\s*(£[\d,]+(?:\.\d{2})?(?:\s*\+VAT)?)/i) ||
            rest.match(/£([1-9][\d,]+(?:\.\d{2})?(?:\s*\+VAT)?)/) ||
            rest.match(/Amount:\s*£([\d,]+(?:\.\d{2})?)/i);
          if (amtMatch) {
            const raw = amtMatch[1].trim();
            amount = raw.startsWith("£") ? raw : `£${raw}`;
          }
        }

        // Dates (strictly matching calendar dates dd-mmm-yy)
        const dates = [];
        const sentM = rest.match(/(?:^|[|\s])Sent(?:\s*Date)?:\s*'?(\d{1,2}-[A-Za-z]{3}-\d{2,4})'?/i);
        if (sentM) dates.push(`Sent: ${sentM[1]}`);
        const dueM = rest.match(/(?:^|[|\s])Due(?:\s*Date)?:\s*(?:'[^']+'\s*->\s*)?'?(\d{1,2}-[A-Za-z]{3}-\d{2,4})'?/i);
        if (dueM) dates.push(`Due: ${dueM[1]}`);
        const paidDateM = rest.match(/Fully\s*Paid\s*Date:\s*(?:'[^']+'\s*->\s*)?'?(\d{1,2}-[A-Za-z]{3}-\d{2,4})'?/i);
        if (paidDateM) dates.push(`Paid: ${paidDateM[1]}`);

        // Status & Action
        let status = "Updated";
        let action = "Invoice Updated";
        let statusType = "updated";
        const statusMatch = rest.match(/Status:\s*'([^\']+)'\s*->\s*'([^\']+)'/i);
        if (statusMatch) {
          const from = statusMatch[1].toUpperCase();
          const to = statusMatch[2].toUpperCase();
          if (to === "PAID") {
            status = "Paid";
            action = `Paid (was ${from === "AUTHORISED" ? "Authorised" : from})`;
            statusType = "paid";
          } else if (to === "OVERDUE") {
            status = "Overdue";
            action = `Overdue (was ${from})`;
            statusType = "overdue";
          } else {
            status = `${to} (was ${from})`;
            action = `${to} (was ${from})`;
            statusType = "transition";
          }
        } else if (rest.includes("Amount:")) {
          status = "New Invoice";
          action = "New Invoice";
          statusType = "new";
        } else if (totalChangeMatch || amtDueChangeMatch) {
          action = "Amount Updated";
        }

        accountingInvoices.push({
          invoiceNumber: invNum,
          clientName: cName,
          jobName: jName,
          amount,
          dates,
          action,
          status,
          statusType,
          rawChanges: rest
        });
        continue;
      }

      // 2. [Confirmed|Pipeline] Updated Invoice 2181-1: Row 362, BW&P Ltd | RMO Outsource, Slot 1 - Status: 'Paid' -> 'Sent'
      const updatedInvMatch = line.match(/^\[(Pipeline|Confirmed)\]\s*Updated\s*Invoice\s*([^:]+):\s*Row\s*(\d+),\s*([^,|]+)(?:\|\s*([^,]+))?(?:,\s*Slot\s*(\d+))?(?:\s*-\s*(.+))?/i);
      if (updatedInvMatch) {
        const rest = updatedInvMatch[7] ? updatedInvMatch[7].trim() : "";
        let status = "Updated";
        let action = "Updated in Pulse";
        let statusType = "updated";
        const statusMatch = rest.match(/Status:\s*'([^\']+)'\s*->\s*'([^\']+)'/i);
        if (statusMatch) {
          const from = statusMatch[1];
          const to = statusMatch[2];
          const toUpper = to.toUpperCase();
          const fromUpper = from.toUpperCase();
          if (toUpper === "PAID") {
            status = "Paid";
            action = `Paid (was ${from})`;
            statusType = "paid";
          } else if (toUpper === "SENT") {
            status = `Sent (was ${from})`;
            action = `Sent (was ${from})`;
            statusType = fromUpper === "PAID" ? "overdue" : "transition";
          } else {
            status = `${to} (was ${from})`;
            action = `${to} (was ${from})`;
            statusType = "transition";
          }
        } else if (rest.includes("Client (Block Update)")) {
          status = "Client Name Updated";
          action = "Client Name Updated";
          statusType = "updated";
        } else if (rest.includes("Days to Pay")) {
          const dtpMatch = rest.match(/Days to Pay:\s*(\d+\s*->\s*\d+)/i);
          action = dtpMatch ? `Days to Pay: ${dtpMatch[1]}` : "Days to Pay Updated";
          status = rest;
          statusType = "updated";
        }

        let amount = "";
        const amtM = rest.match(/£([\d,]+(?:\.\d{2})?)/);
        if (amtM) amount = `£${amtM[1]}`;

        const dates = [];
        const movedM = rest.match(/Date\s*moved\s*([0-9a-zA-Z-]+)\s*->\s*([0-9a-zA-Z-]+)/i);
        if (movedM) dates.push(`Date Moved: ${movedM[1]} -> ${movedM[2]}`);

        matchedInvoices.push({
          sheet: updatedInvMatch[1],
          invoiceNumber: updatedInvMatch[2].trim(),
          row: updatedInvMatch[3],
          clientName: updatedInvMatch[4].trim(),
          jobName: updatedInvMatch[5] ? updatedInvMatch[5].trim() : "",
          slot: updatedInvMatch[6] ? `Slot ${updatedInvMatch[6]}` : "",
          amount,
          dates,
          action,
          status,
          statusType,
          rawChanges: rest
        });
        continue;
      }

      // 3. Invoice gaps (Created or Adjusted): [Pipeline|Confirmed] (Created|Adjusted) (Manual|Placeholder|Retainer)? Invoice: Row ...
      const gapMatch = line.match(/^\[(Pipeline|Confirmed)\]\s*(?:Created|Adjusted)\s*(Manual|Placeholder|Retainer)?\s*Invoice:\s*Row\s*(\d+),\s*([^,-]+)(?:,\s*([^,]+))?(?:,\s*(£[\d,]+(?:\.\d{2})?))?(?:,\s*Slot\s*(\d+))?(?:\s*-\s*(.+))?/i);
      if (gapMatch) {
        invoiceGaps.push({
          sheet: gapMatch[1],
          invoiceType: gapMatch[2] ? `${gapMatch[2]} Invoice` : "Invoice",
          action: "Gap Created/Adjusted",
          row: gapMatch[3],
          client: gapMatch[4].trim(),
          jobName: gapMatch[5] ? gapMatch[5].trim() : "",
          amount: gapMatch[6] ? gapMatch[6].trim() : "",
          slot: gapMatch[7] ? `Slot ${gapMatch[7]}` : "",
          rawChanges: gapMatch[8] ? gapMatch[8].trim() : ""
        });
        continue;
      }

      // 4. Stale invoices: [Confirmed] Stale Invoice - Row 382, Northoaks Capital Ltd | Brand identity and sales enablement, Slot 1: Date moved 05-Sep-26 -> 28-Sep-26
      const staleMatch = line.match(/^\[(Pipeline|Confirmed)\]\s*Stale\s*Invoice\s*-\s*Row\s*(\d+),\s*([^|]+)\|\s*([^,]+),\s*Slot\s*(\d+):\s*(.+)/i);
      if (staleMatch) {
        matchedInvoices.push({
          sheet: staleMatch[1],
          invoiceNumber: "Stale",
          row: staleMatch[2],
          clientName: staleMatch[3].trim(),
          jobName: staleMatch[4].trim(),
          slot: `Slot ${staleMatch[5]}`,
          amount: "-",
          action: "Stale Date Moved",
          status: "Stale Date Moved",
          statusType: "updated",
          rawChanges: staleMatch[6].trim()
        });
        continue;
      }

      // 5. Fallback for bullet line
      if (line.startsWith("•") || line.startsWith("-")) {
        const desc = line.replace(/^[•\-]\s*/, "");
        if (desc.includes("Inv #")) {
          accountingInvoices.push({ description: desc, invoiceNumber: "-", action: "Updated" });
        } else {
          matchedInvoices.push({ description: desc, invoiceNumber: "-", action: "Updated" });
        }
      }
    }

    const totalAccounting = accountingInvoices.length;
    const totalMatched = matchedInvoices.length;
    const totalGaps = invoiceGaps.length;

    if (totalAccounting > 0 && totalMatched > 0) {
      summary = `${totalAccounting} invoice${totalAccounting > 1 ? "s" : ""} updated from accounting, ${totalMatched} matched in Pulse`;
    } else if (totalAccounting > 0) {
      summary = `${totalAccounting} invoice${totalAccounting > 1 ? "s" : ""} adjusted / imported from accounting tool`;
    } else if (totalMatched > 0 && totalGaps > 0) {
      summary = `${totalMatched} invoice${totalMatched > 1 ? "s" : ""} matched in Pulse, ${totalGaps} gap${totalGaps > 1 ? "s" : ""} created/adjusted`;
    } else if (totalMatched > 0) {
      summary = `${totalMatched} invoice${totalMatched > 1 ? "s" : ""} matched & updated in Pulse`;
    } else if (totalGaps > 0) {
      summary = `${totalGaps} invoice gap${totalGaps > 1 ? "s" : ""} created / adjusted`;
    } else if (isRoutine) {
      summary = "Routine invoice sync (no changes)";
    } else {
      summary = rawSummary || "Invoice sync completed";
    }

    if (accountingInvoices.length > 0) structuredDetails.accountingInvoices = accountingInvoices;
    if (matchedInvoices.length > 0) structuredDetails.matchedInvoices = matchedInvoices;
    if (invoiceGaps.length > 0) structuredDetails.invoiceGaps = invoiceGaps;
    structuredDetails.invoices = [...accountingInvoices, ...matchedInvoices];
  } else if (category === "CRM") {
    const updatedMatch = rawDetails.match(/Updated Opportunities \((\d+)\)/i);
    const newMatch = rawDetails.match(/New Opportunities \((\d+)\)/i);
    const updatedCount = updatedMatch ? parseInt(updatedMatch[1], 10) : 0;
    const newCount = newMatch ? parseInt(newMatch[1], 10) : 0;

    const skippedJobs = [];
    const createdJobs = [];
    const oppItems = [];

    const oppLines = rawDetails.split("\n");
    for (const rawLine of oppLines) {
      const line = rawLine.trim().replace(/^[•\-*]\s*/, "");
      if (!line) continue;
      if (/^\[CRM Download\]/i.test(line)) continue;
      if (/^No new or updated opportunities/i.test(line)) continue;
      if (/^No updates found in Pipeline/i.test(line)) continue;

      // Created New Confirmed Job: Row 138, Nevine El-Warraky (Accenture) | Transition 121 coaching (self funding)
      const createdJobMatch = line.match(/^Created New Confirmed Job:\s*Row\s*(\d+),\s*([^|]+)\|\s*(.+)/i);
      if (createdJobMatch) {
        createdJobs.push({
          row: createdJobMatch[1],
          client: createdJobMatch[2].trim(),
          jobName: createdJobMatch[3].trim()
        });
        continue;
      }

      // Skipped Copy: Job with Project Code "..." already exists in Confirmed.
      const skippedMatch = line.match(/^Skipped Copy:\s*Job with Project Code\s*"([^"]+)"\s*(.+)/i);
      if (skippedMatch) {
        skippedJobs.push({
          projectCode: skippedMatch[1],
          reason: skippedMatch[2].trim()
        });
        continue;
      }

      // [ID: ...] Name - Details
      const opMatch = line.match(/^\[ID:\s*([^\]]+)\]\s*([^-]+)-\s*(.+)/i);
      if (opMatch) {
        oppItems.push({
          id: opMatch[1].trim(),
          name: opMatch[2].trim(),
          details: opMatch[3].trim()
        });
        continue;
      }

      if (line.startsWith("Updated Pipeline:") || line.startsWith("•")) {
        oppItems.push({ note: line });
      }
    }

    const hasRealChanges = newCount > 0 || updatedCount > 0 || createdJobs.length > 0;

    if (!hasRealChanges && skippedJobs.length > 0) {
      // ONLY skipped jobs existed - this was a routine check where nothing was added or updated
      isRoutine = true;
      summary = `Routine CRM sync (${skippedJobs.length} existing job${skippedJobs.length > 1 ? "s" : ""} verified)`;
    } else if (newCount > 0 && createdJobs.length > 0) {
      summary = `${newCount} new opportunit${newCount > 1 ? "ies" : "y"} imported, ${createdJobs.length} job${createdJobs.length > 1 ? "s" : ""} created in Confirmed`;
    } else if (newCount > 0 && updatedCount > 0) {
      summary = `${newCount} new opportunit${newCount > 1 ? "ies" : "y"}, ${updatedCount} updated`;
    } else if (newCount > 0) {
      summary = `${newCount} new opportunit${newCount > 1 ? "ies" : "y"} imported`;
    } else if (createdJobs.length > 0) {
      summary = `${createdJobs.length} new job${createdJobs.length > 1 ? "s" : ""} created in Confirmed from CRM`;
    } else if (updatedCount > 0) {
      if (rawDetails.toLowerCase().includes("project start")) {
        summary = `${updatedCount} opportunit${updatedCount > 1 ? "ies" : "y"} updated (project start date changed)`;
      } else {
        summary = `${updatedCount} opportunit${updatedCount > 1 ? "ies" : "y"} updated`;
      }
    } else if (isRoutine) {
      summary = "Routine CRM sync (no changes)";
    } else {
      summary = rawSummary || "CRM sync completed";
    }

    if (oppItems.length > 0) structuredDetails.opportunities = oppItems;
    if (createdJobs.length > 0) structuredDetails.createdJobs = createdJobs;
    if (skippedJobs.length > 0) structuredDetails.skippedJobs = skippedJobs;
  } else if (category === "EXPENSES") {
    const newMatch = rawDetails.match(/New Expenses \((\d+)\)/i);
    const updatedExpMatch = rawDetails.match(/Updated Expenses \((\d+)\)/i);
    const adjMatch = rawDetails.match(/Adjusted\/Refreshed (\d+) (?:Manual|Placeholder) Entries/i);
    const pushedMatch = rawDetails.match(/Pushed (\d+) Expense Updates/i);
    const overdueMatch = rawDetails.match(/Fixed (\d+) overdue expenses/i);
    const gapsMatch = rawDetails.match(/Created (\d+) Unreconciled Gaps/i);

    const newCount = newMatch ? parseInt(newMatch[1], 10) : 0;
    const updatedCount = updatedExpMatch ? parseInt(updatedExpMatch[1], 10) : 0;
    const adjCount = adjMatch ? parseInt(adjMatch[1], 10) : 0;
    const pushedCount = pushedMatch ? parseInt(pushedMatch[1], 10) : 0;
    const overdueCount = overdueMatch ? parseInt(overdueMatch[1], 10) : 0;
    const gapsCount = gapsMatch ? parseInt(gapsMatch[1], 10) : 0;

    const accountingExpenses = [];
    const matchedExpenses = [];
    const manualAdjustments = [];
    const lines = rawDetails.split("\n");

    for (const rawLine of lines) {
      const line = rawLine.trim().replace(/^[•\-*]\s*/, "");
      if (!line) continue;
      if (/^(?:Updated|New)\s*Expenses\s*\(\d+\):?$/i.test(line)) continue;
      if (/^No new or updated expenses/i.test(line)) continue;
      if (/^No new expenses matched/i.test(line)) continue;
      if (/^\[Expenses Download\]/i.test(line)) continue;

      // 0a. [Confirmed|Pipeline|Outgoings] (Created|Changed|Adjusted|Removed) (Manual|Placeholder) Gap: Row 45, Client | Job (Slot X) - Changes
      const gapMatch = line.match(/^\[(Confirmed|Pipeline|Outgoings)\]\s*(Created|Changed|Adjusted|Removed)\s*(?:Manual|Placeholder)\s*Gap:\s*Row\s*(\d+),\s*([^|:]+)(?:\|\s*([^(\n]+))?(?:\((Slot\s*\d+)\))?\s*-\s*(.+)/i);
      if (gapMatch) {
        const sheet = gapMatch[1];
        const actionVerb = gapMatch[2].trim();
        const row = gapMatch[3].trim();
        const cName = gapMatch[4].trim();
        const jName = gapMatch[5] ? gapMatch[5].trim() : "";
        const slot = gapMatch[6] ? gapMatch[6].trim() : "";
        const changes = gapMatch[7].trim();

        let amount = "";
        const amtChange = changes.match(/Amt:\s*[£Â]?([\d,]+(?:\.\d{2})?)\s*(?:->\s*[£Â]?([\d,]+(?:\.\d{2})?))?/i);
        if (amtChange) {
          amount = amtChange[2] ? `£${amtChange[2]} (was £${amtChange[1]})` : `£${amtChange[1]}`;
        }

        const dates = [];
        const dateMatch = changes.match(/Date:\s*([0-9a-zA-Z-]+)\s*(?:->\s*([0-9a-zA-Z-]+))?/i);
        if (dateMatch) {
          dates.push(dateMatch[2] ? `${dateMatch[1]} -> ${dateMatch[2]}` : dateMatch[1]);
        }

        const actionText = actionVerb.toLowerCase() === "created"
          ? "Placeholder Gap Created"
          : actionVerb.toLowerCase() === "removed"
            ? "Placeholder Gap Removed"
            : "Placeholder Gap Changed";

        const actionType = actionVerb.toLowerCase() === "created"
          ? "new"
          : actionVerb.toLowerCase() === "removed"
            ? "removed"
            : "updated";

        manualAdjustments.push({
          sheet,
          row,
          slot,
          entry: cName,
          supplier: cName,
          jobOrRef: jName,
          description: `${cName}${jName ? ` • ${jName}` : ""}${slot ? ` (${slot})` : ""}`,
          action: actionText,
          actionType,
          amount,
          dates,
          status: actionText,
          statusType: actionType,
          rawChanges: changes
        });
        continue;
      }

      // 0b. [Outgoings] (Created|Adjusted|Removed) Gap - Nov 2026 Row 12, John Doe: £200.00 -> £250.00
      const outGapMatch = line.match(/^\[Outgoings\]\s*(Created|Adjusted|Removed)\s*Gap\s*-\s*([A-Za-z]{3}\s*\d{4})\s*(?:Row\s*(\d+))?,\s*([^:]+):\s*(.+)/i);
      if (outGapMatch) {
        const actionVerb = outGapMatch[1].trim();
        const dateStr = outGapMatch[2].trim();
        const row = outGapMatch[3] ? outGapMatch[3].trim() : "";
        const contractor = outGapMatch[4].trim();
        const rest = outGapMatch[5].trim();

        let amount = "";
        const amtChange = rest.match(/[£Â]?([\d,]+(?:\.\d{2})?)\s*->\s*[£Â]?([\d,]+(?:\.\d{2})?)/);
        if (amtChange) {
          amount = `£${amtChange[2]} (was £${amtChange[1]})`;
        } else {
          const singleAmt = rest.match(/[£Â]?([\d,]+(?:\.\d{2})?)/);
          if (singleAmt) amount = `£${singleAmt[1]}`;
        }

        const actionText = `Gap ${actionVerb}`;
        manualAdjustments.push({
          sheet: "Outgoings",
          row,
          entry: contractor,
          supplier: contractor,
          jobOrRef: dateStr,
          description: `${contractor} (${dateStr})`,
          action: actionText,
          actionType: actionVerb.toLowerCase() === "created" ? "new" : "updated",
          amount,
          dates: [dateStr],
          status: actionText,
          statusType: actionVerb.toLowerCase() === "created" ? "new" : "updated",
          rawChanges: rest
        });
        continue;
      }

      // 1. [Outgoings|Confirmed] Adjusted/Created Manual/Placeholder Entry - Oct 2026 row 111, Making up CoS to 55.%: £4015.46 -> £4627.33
      const manualMatch = line.match(/^\[(Confirmed|Outgoings)\]\s*(?:Adjusted|Created)\s*(?:Manual|Placeholder)\s*Entry\s*-\s*([A-Za-z]{3}\s*\d{4})\s*row\s*(\d+),\s*([^:]+):\s*(.+)/i);
      if (manualMatch) {
        const sheet = manualMatch[1];
        const dateStr = manualMatch[2];
        const row = manualMatch[3];
        const desc = manualMatch[4].trim();
        const rest = manualMatch[5].trim();

        let amount = "";
        const amtChange = rest.match(/[£Â]?([\d,]+(?:\.\d{2})?)\s*->\s*[£Â]?([\d,]+(?:\.\d{2})?)/);
        if (amtChange) {
          amount = `£${amtChange[2]} (was £${amtChange[1]})`;
        }

        manualAdjustments.push({
          sheet,
          row,
          entry: desc,
          supplier: desc,
          jobOrRef: dateStr,
          description: desc,
          action: "Placeholder Adjusted",
          actionType: "manual",
          amount,
          dates: [dateStr],
          status: "Placeholder Adjusted",
          statusType: "manual",
          rawChanges: rest
        });
        continue;
      }

      // 2. Stale / Overdue expense updates
      // [Confirmed] Row 382, Northoaks Capital Ltd | Brand identity, Slot 1: Rec Date updated 05-Sep-26 -> 28-Sep-26
      // [Outgoings] Row 45, Studio Design: Updated stale Manual/Gap date (Rec: UNK->01-Oct-26, Pay: UNK->05-Oct-26)
      const staleExpMatch = line.match(/^\[(Confirmed|Outgoings)\]\s*Row\s*(\d+),\s*([^,|:]+)(?:\|\s*([^,:]+))?(?:,\s*Slot\s*(\d+))?:\s*(.+)/i);
      if (staleExpMatch) {
        const sheet = staleExpMatch[1];
        const row = staleExpMatch[2];
        const cName = staleExpMatch[3].trim();
        const jName = staleExpMatch[4] ? staleExpMatch[4].trim() : "";
        const slot = staleExpMatch[5] ? `Slot ${staleExpMatch[5]}` : "";
        const changes = staleExpMatch[6].trim();

        const dates = [];
        const dateMoved = changes.match(/([0-9a-zA-Z-]+)\s*->\s*([0-9a-zA-Z-]+)/);
        if (dateMoved) dates.push(`${dateMoved[1]} -> ${dateMoved[2]}`);

        manualAdjustments.push({
          sheet,
          row,
          slot,
          entry: cName,
          supplier: cName,
          jobOrRef: jName,
          description: `${cName}${jName ? ` • ${jName}` : ""}${slot ? ` (${slot})` : ""}`,
          action: "Date Moved",
          actionType: "updated",
          amount: "",
          dates,
          status: "Date Moved",
          statusType: "updated",
          rawChanges: changes
        });
        continue;
      }

      // 3. [Confirmed|Outgoings] Matched/Updated/Created entries
      // [Confirmed] Matched Row 138: Contractor A - Retainer Fee (£1,200.00) - Slot 1 updated.
      // [Outgoings] Updated existing entry for Cloud Hosting (£450.00)
      // [Outgoings] Created New Row: Software Subscription (£99.00)
      const expMatch = line.match(/^\[(Confirmed|Outgoings)\]\s*(Matched|Updated|Created(?:\s*New\s*Row)?:?)\s*(?:(?:existing entry for|Row:?)\s*(\d+)?:?)?\s*(.+)/i);
      if (expMatch) {
        const sheet = expMatch[1];
        const actionType = expMatch[2].replace(/:$/, "").trim();
        const row = expMatch[3] || "";
        const rest = expMatch[4].trim();

        let amt = "";
        const amtM = rest.match(/£([\d,]+(?:\.\d{2})?)/);
        if (amtM) amt = `£${amtM[1]}`;

        let cleanDesc = rest.replace(/\(£[\d,]+(?:\.\d{2})?\)/, "").trim();
        let slot = "";
        const slotMatch = cleanDesc.match(/-\s*(Slot\s*\d+(?:\s*updated)?)/i);
        if (slotMatch) {
          slot = slotMatch[1];
          cleanDesc = cleanDesc.replace(/-\s*Slot\s*\d+(?:\s*updated)?/i, "").trim().replace(/\s+-\s*$/, "");
        }

        const action = actionType.toLowerCase().includes("matched")
          ? `Matched in ${sheet}`
          : `${actionType} in ${sheet}`;

        matchedExpenses.push({
          sheet,
          row,
          slot,
          supplier: cleanDesc || rest,
          jobOrRef: "",
          description: cleanDesc || rest,
          action,
          actionType: actionType.toLowerCase().includes("created") ? "new" : "updated",
          amount: amt,
          dates: [],
          status: actionType,
          statusType: actionType.toLowerCase().includes("created") ? "new" : "updated",
          rawChanges: rest
        });
        continue;
      }

      // 4. [ID: 123] Supplier - Job/Ref - Changes
      const idMatch = line.match(/^\[ID:\s*([^\]]+)\]\s*(.+)/i);
      if (idMatch) {
        const rawRest = idMatch[2].trim();
        const parts = rawRest.split(/\s+-\s+(?!>)/);
        let supplier = parts[0] || "Expense";
        let jobOrRef = "";
        let changes = "";

        if (parts.length >= 3) {
          supplier = parts[0];
          jobOrRef = parts[1];
          changes = parts.slice(2).join(" - ");
        } else if (parts.length === 2) {
          if (parts[1].includes(":") || parts[1].includes("->")) {
            supplier = parts[0];
            changes = parts[1];
          } else {
            supplier = parts[0];
            jobOrRef = parts[1];
          }
        }

        let amount = "";
        let status = "Updated";
        let action = "Expense Updated";
        let statusType = "updated";
        const dates = [];

        // VAT change
        const vatMatch = rawRest.match(/VAT:\s*(?:'([^']+)'|([^\s->]+))\s*->\s*(?:'([^']+)'|([^\s,]+))/i);
        if (vatMatch) {
          status = "VAT Adjusted";
          action = "VAT Adjusted";
          statusType = "transition";
          const toVal = vatMatch[3] || vatMatch[4] || "";
          amount = `VAT: £${toVal}`;
        }

        // Amount change
        const amtChangeMatch = rawRest.match(/(?:Total|Amount|Amount Due|SubTotal):\s*'?([^'->]+)'?\s*->\s*'?([^']+)'?/i);
        if (amtChangeMatch) {
          const fromVal = amtChangeMatch[1].trim();
          const toVal = amtChangeMatch[2].trim();
          amount = `£${toVal} (was £${fromVal})`;
          status = "Amount Adjusted";
          action = "Amount Adjusted";
        } else if (!amount) {
          const standaloneAmt = rawRest.match(/Amount:\s*(£[\d,]+(?:\.\d{2})?(?:\s*\+VAT)?)/i) || rawRest.match(/£([\d,]+(?:\.\d{2})?)/);
          if (standaloneAmt) {
            amount = standaloneAmt[1].startsWith("£") ? standaloneAmt[1] : `£${standaloneAmt[1]}`;
          }
        }

        // Dates
        const dateMatch = rawRest.match(/Date:\s*([0-9a-zA-Z-]+)/i);
        if (dateMatch) dates.push(`Date: ${dateMatch[1]}`);

        // Status
        const statusMatch = rawRest.match(/Status:\s*'?([^'->]+)'?\s*->\s*'?([^']+)'?/i) || rawRest.match(/Status:\s*([A-Z_]+)/i);
        if (statusMatch) {
          if (statusMatch[2]) {
            status = `${statusMatch[2]} (was ${statusMatch[1]})`;
            action = `${statusMatch[2]} (was ${statusMatch[1]})`;
            statusType = "transition";
          } else {
            status = statusMatch[1];
            action = statusMatch[1];
            statusType = status.toUpperCase() === "PAID" ? "paid" : "updated";
          }
        } else if (rawRest.includes("Amount:") && !statusMatch) {
          status = "New Expense";
          action = "New Expense";
          statusType = "new";
        }

        accountingExpenses.push({
          ref: `ID: ${idMatch[1].trim()}`,
          supplier: supplier.trim(),
          jobOrRef: jobOrRef.trim(),
          description: supplier.trim(),
          amount,
          dates,
          action,
          status,
          statusType,
          rawChanges: changes.trim() || rawRest
        });
        continue;
      }

      // 5. Pre-Match / Post-Match adjustments (fallback only if no individual entries found)
      if (line.includes("Adjusted/Refreshed") || line.includes("Unreconciled Gaps") || line.includes("overdue expenses")) {
        if (/\[(Confirmed|Pipeline|Outgoings)\]/i.test(rawDetails)) {
          continue;
        }
        manualAdjustments.push({
          sheet: "Outgoings",
          entry: line,
          supplier: line,
          description: line,
          action: "Adjustment",
          actionType: "updated",
          amount: "",
          dates: []
        });
        continue;
      }

      // 6. Fallback bullet line
      if (line.startsWith("•") || line.startsWith("-")) {
        const desc = line.replace(/^[•\-]\s*/, "");
        if (desc.includes("[ID:") || desc.toLowerCase().includes("vat:") || desc.toLowerCase().includes("status:")) {
          accountingExpenses.push({ description: desc, supplier: desc, action: "Updated" });
        } else {
          matchedExpenses.push({ sheet: "Outgoings", description: desc, supplier: desc, action: "Updated" });
        }
      }
    }

    const totalAccounting = accountingExpenses.length;
    const totalMatched = matchedExpenses.length;
    const totalManual = manualAdjustments.length;

    if (totalAccounting > 0 && totalMatched > 0) {
      summary = `${totalAccounting} expense${totalAccounting > 1 ? "s" : ""} adjusted from accounting, ${totalMatched} matched in Pulse`;
    } else if (totalAccounting > 0) {
      summary = `${totalAccounting} expense${totalAccounting > 1 ? "s" : ""} adjusted / imported from accounting tool`;
    } else if (totalMatched > 0 && totalManual > 0) {
      summary = `${totalMatched} expense${totalMatched > 1 ? "s" : ""} matched in Pulse, ${totalManual} placeholder entr${totalManual > 1 ? "ies" : "y"} adjusted`;
    } else if (totalMatched > 0) {
      summary = `${totalMatched} expense${totalMatched > 1 ? "s" : ""} matched & updated in Pulse`;
    } else if (totalManual > 0) {
      summary = `${totalManual} placeholder expense entr${totalManual > 1 ? "ies" : "y"} / gap${totalManual > 1 ? "s" : ""} adjusted in Pulse`;
    } else if (isRoutine) {
      summary = "Routine expense sync (no changes)";
    } else {
      summary = rawSummary || "Expenses sync completed";
    }

    if (accountingExpenses.length > 0) structuredDetails.accountingExpenses = accountingExpenses;
    if (matchedExpenses.length > 0) structuredDetails.matchedExpenses = matchedExpenses;
    if (manualAdjustments.length > 0) structuredDetails.manualAdjustments = manualAdjustments;
    structuredDetails.expenses = [...accountingExpenses, ...matchedExpenses, ...manualAdjustments];
  } else if (category === "CLIENT_AUTH") {
    summary = rawSummary || "Third-party integration authorized";
    structuredDetails.portalNote = rawDetails;
  }

  return {
    id: `auto_${clientName}_${date.getTime()}_${rowIndex}`,
    clientName,
    source: "auto",
    category,
    timestamp: date.toISOString(),
    timestampMs: date.getTime(),
    relativeTime: formatRelativeTime(date),
    userEmail: null,
    summary,
    isRoutine,
    rawDetails,
    structuredDetails
  };
}

/**
 * Parse AppLog rows and group contiguous sessions/page views (within 1-hour window per user)
 */
export function parseAppLogRows(rows, clientName) {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const rawEvents = [];
  rows.forEach((row, idx) => {
    if (!row || !row[0]) return;
    const date = parseLogDate(row[0]);
    if (!date || !isWithin30Days(date)) return;

    const action = String(row[1] || "").trim().toUpperCase();
    const userEmail = String(row[2] || "").trim().toLowerCase();
    let detailsObj = {};
    try {
      if (row[3]) detailsObj = JSON.parse(row[3]);
    } catch {
      detailsObj = { raw: row[3] };
    }
    const sessionId = String(row[4] || "").trim();

    rawEvents.push({
      date,
      timestampMs: date.getTime(),
      action,
      userEmail: userEmail === "unknown" || userEmail === "user" || userEmail === "anonymous" ? "" : userEmail,
      details: detailsObj,
      sessionId,
      rowIndex: idx
    });
  });

  const processedEvents = [];
  const userBuckets = new Map(); // userEmail -> array of session-related events
  const ONE_HOUR_MS = 60 * 60 * 1000;

  for (const ev of rawEvents) {
    const { date, action, userEmail, details, rowIndex } = ev;

    // Session-related events
    const isSessionAction = [
      "LOGIN_SUCCESS",
      "PAGE_VIEW_BATCH",
      "SESSION_RETURN",
      "HOME_PAGE_ACCESS",
      "DASHBOARD_LOADED"
    ].includes(action);

    if (isSessionAction) {
      const uKey = userEmail || "anonymous";
      if (!userBuckets.has(uKey)) userBuckets.set(uKey, []);
      userBuckets.get(uKey).push(ev);
      continue;
    }

    // Skip low-value background noise
    if (["AUTH_CODE_SENT", "LOGIN_SCREEN_SHOWN", "SESSION_EXPIRED_ON_ACCESS", "LOG_CLEANUP"].includes(action)) {
      continue;
    }

    // Discrete User Actions: Job Created, Job Modified, Salaries, Expenses, etc.
    let summary = `Performed ${action}`;
    let category = "USER_ACTION";
    let structuredDetails = { action, ...details };

    if (action === "JOB_CREATED") {
      category = "JOB";
      const jobName = details.jobName || "Untitled Job";
      const cName = details.clientName || clientName;
      summary = `Created new job: "${jobName}" (${cName})`;
    } else if (action === "JOB_MODIFIED") {
      category = "JOB";
      const jobName = details.jobName || "Job";
      const count = details.fieldsChangedCount || (details.changeDetails ? Object.keys(details.changeDetails).length : 1);
      summary = `Updated job: "${jobName}" (${count} field${count > 1 ? "s" : ""} changed)`;
      structuredDetails.changes = details.changeDetails;
    } else if (action === "SALARIES_MODIFIED") {
      category = "OUTGOINGS";
      const count = details.cellsChanged || 0;
      summary = `Updated salary figures (${count} cell${count > 1 ? "s" : ""} updated)`;
    } else if (action === "EXPENSES_MODIFIED") {
      category = "OUTGOINGS";
      const count = details.cellsChanged || 0;
      summary = `Updated expense figures (${count} cell${count > 1 ? "s" : ""} updated)`;
    } else if (action === "CONTRACTORS_MODIFIED") {
      category = "OUTGOINGS";
      const count = details.cellsChanged || 0;
      summary = `Updated contractor figures (${count} cell${count > 1 ? "s" : ""} updated)`;
    } else if (action === "DIVIDENDS_MODIFIED") {
      category = "OUTGOINGS";
      const count = details.cellsChanged || 0;
      summary = `Updated dividend figures (${count} cell${count > 1 ? "s" : ""} updated)`;
    }

    processedEvents.push({
      id: `user_${clientName}_${date.getTime()}_${rowIndex}`,
      clientName,
      source: "user",
      category,
      timestamp: date.toISOString(),
      timestampMs: date.getTime(),
      relativeTime: formatRelativeTime(date),
      userEmail: userEmail || "User",
      summary,
      isRoutine: false,
      rawDetails: JSON.stringify(details, null, 2),
      structuredDetails
    });
  }

  // 1-Hour Window Session Clustering per User
  for (const [userEmail, events] of userBuckets.entries()) {
    // Sort chronological (oldest to newest) to bundle sessions forward
    events.sort((a, b) => a.timestampMs - b.timestampMs);

    let curSession = null;
    for (const ev of events) {
      if (curSession && (ev.timestampMs - curSession.firstTimestampMs) <= ONE_HOUR_MS) {
        // Extend current session
        curSession.lastTimestampMs = ev.timestampMs;
        curSession.lastDate = ev.date;
        if (ev.action === "LOGIN_SUCCESS") curSession.hasLogin = true;
        if (ev.action === "SESSION_RETURN") curSession.hasReturn = true;
        if (ev.action === "PAGE_VIEW_BATCH" && Array.isArray(ev.details.views)) {
          curSession.views.push(...ev.details.views);
        } else if (ev.action === "HOME_PAGE_ACCESS" || ev.action === "DASHBOARD_LOADED") {
          curSession.views.push({ page: ev.action.toLowerCase().replace(/_/g, " "), time: ev.date.toISOString() });
        }
      } else {
        if (curSession) finalizeSession(curSession, processedEvents, clientName);
        curSession = {
          userEmail: userEmail === "anonymous" ? "User" : userEmail,
          firstDate: ev.date,
          lastDate: ev.date,
          firstTimestampMs: ev.timestampMs,
          lastTimestampMs: ev.timestampMs,
          hasLogin: ev.action === "LOGIN_SUCCESS",
          hasReturn: ev.action === "SESSION_RETURN",
          views: ev.action === "PAGE_VIEW_BATCH" && Array.isArray(ev.details.views)
            ? [...ev.details.views]
            : (ev.action === "HOME_PAGE_ACCESS" || ev.action === "DASHBOARD_LOADED")
              ? [{ page: ev.action.toLowerCase().replace(/_/g, " "), time: ev.date.toISOString() }]
              : [],
          rowIndex: ev.rowIndex
        };
      }
    }
    if (curSession) finalizeSession(curSession, processedEvents, clientName);
  }

  return processedEvents;
}

function finalizeSession(sess, targetArray, clientName) {
  const viewCount = sess.views.length;
  const uniquePages = Array.from(new Set(sess.views.map(v => v.page || "view"))).filter(Boolean);

  const pageFrequencies = {};
  for (const v of sess.views) {
    const pageName = v.page || "view";
    pageFrequencies[pageName] = (pageFrequencies[pageName] || 0) + 1;
  }

  let summaryText = "";
  let isRoutine = false;

  if (sess.hasLogin) {
    if (viewCount > 0) {
      summaryText = `Logged in and viewed ${viewCount} page${viewCount > 1 ? "s" : ""}`;
    } else {
      summaryText = "Logged in";
    }
  } else if (sess.hasReturn) {
    if (viewCount > 0) {
      summaryText = `Active in WebApp (${viewCount} page${viewCount > 1 ? "s" : ""} viewed)`;
    } else {
      summaryText = "Session ping (idle return)";
      isRoutine = true;
    }
  } else if (viewCount > 0) {
    summaryText = `Viewed ${viewCount} page${viewCount > 1 ? "s" : ""}`;
  } else {
    summaryText = "Active in WebApp";
    isRoutine = true;
  }

  const durationMins = Math.round((sess.lastTimestampMs - sess.firstTimestampMs) / 60000);
  const timeSpanText = durationMins >= 1 ? `${durationMins} min${durationMins > 1 ? "s" : ""}` : "< 1 min";

  const structuredDetails = {
    userEmail: sess.userEmail,
    pagesVisited: uniquePages,
    pageFrequencies,
    totalViews: viewCount,
    firstSeen: sess.firstDate.toISOString(),
    lastSeen: sess.lastDate.toISOString(),
    durationMins,
    timeSpanText,
    viewsLog: sess.views
  };

  targetArray.push({
    id: `user_sess_${clientName}_${sess.lastTimestampMs}_${sess.rowIndex}`,
    clientName,
    source: "user",
    category: "SESSION",
    timestamp: sess.lastDate.toISOString(),
    timestampMs: sess.lastTimestampMs,
    relativeTime: formatRelativeTime(sess.lastDate),
    userEmail: sess.userEmail,
    summary: summaryText,
    isRoutine,
    rawDetails: JSON.stringify(structuredDetails, null, 2),
    structuredDetails
  });
}

/**
 * Deduplicate adjacent identical events
 */
function deduplicateEvents(events) {
  if (!Array.isArray(events) || events.length < 2) return events;
  const deduped = [];
  for (let i = 0; i < events.length; i++) {
    const cur = events[i];
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.clientName === cur.clientName &&
      prev.summary === cur.summary &&
      Math.abs(prev.timestampMs - cur.timestampMs) < 60000 // within 1 minute
    ) {
      continue;
    }
    deduped.push(cur);
  }
  return deduped;
}

function parseAutoLogRowsFromGrid_(rows, clientName, includeRoutine) {
  const autoLogEvents = [];
  if (!Array.isArray(rows)) return autoLogEvents;
  rows.forEach((row, idx) => {
    const ev = parseAutoLogRow(row, clientName, idx);
    if (ev && (includeRoutine || !ev.isRoutine)) {
      autoLogEvents.push(ev);
    }
  });
  return autoLogEvents;
}

function extractFormattedAutoLogRows_(gridRow) {
  const fullGrid = Array.isArray(gridRow?.values_grid) ? gridRow.values_grid : [];
  if (fullGrid.length <= 1) return [];
  const sliced = fullGrid.slice(1, 250).map((r) => (Array.isArray(r) ? r.slice(0, 4) : []));
  return formatGridForDisplay("master", "AutoLog", sliced, 1, 0, fullGrid, gridRow?.notes_grid || {});
}

async function fetchSupabaseAutoLogGridsBatch_(canonicalClientNames = []) {
  const names = [...new Set((canonicalClientNames || []).map((n) => String(n || "").trim()).filter(Boolean))];
  const byLowerClientName = new Map();
  if (names.length === 0 || !isSupabaseConfigured()) {
    return { byLowerClientName, failed: false };
  }
  if (!getSupabaseAdmin()) {
    return { byLowerClientName, failed: true };
  }
  try {
    const { loadBatchClientAutomationLogGrids } = await import("./nativeSyncOrchestratorService.js");
    const sinceIso = new Date(Date.now() - 31 * 86400000).toISOString();
    const relRes = await loadBatchClientAutomationLogGrids(names, { limitPerClient: 250, sinceIso });
    if (relRes && !relRes.failed && relRes.byLowerClientName) {
      for (const [k, row] of relRes.byLowerClientName.entries()) {
        byLowerClientName.set(k, row);
      }
      return { byLowerClientName, failed: false };
    }
    return { byLowerClientName, failed: Boolean(relRes?.failed), error: relRes?.error };
  } catch (err) {
    return { byLowerClientName, failed: true, error: err?.message || "Supabase query error" };
  }
}

function isSupabaseMasterContext_(ctx, fallbackMasterSheetId = "") {
  if (ctx && (ctx.masterMode === "supabase" || isVirtualSupabaseSheetId(ctx.masterSheetId))) {
    return true;
  }
  return isVirtualSupabaseSheetId(fallbackMasterSheetId);
}

function isSupabaseClientContext_(ctx, fallbackClientSheetId = "") {
  if (ctx && (ctx.clientMode === "supabase" || isVirtualSupabaseSheetId(ctx.clientSheetId))) {
    return true;
  }
  return isVirtualSupabaseSheetId(fallbackClientSheetId);
}

/**
 * Fetch and parse activity for a single client with Redis caching
 */
export async function fetchClientActivity(sheets, client, includeRoutine = false, forceRefresh = false, automationCommanderSheetId = DEFAULT_AC_SHEET_ID, skipPma = false, skipPulse = false) {
  const { clientId, clientName, clientSheetId, masterSheetId } = client;
  if (!clientId && !clientName && !clientSheetId && !masterSheetId) {
    return { clientName, events: [], totalEvents: 0 };
  }

  const modeKey = includeRoutine ? "with_routine" : "normal";
  const cacheKey = `${REDIS_ACTIVITY_PREFIX}client:${clientName}:${modeKey}`;

  if (!forceRefresh) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (e) {
      // Redis fallback
    }
  }

  const events = [];
  let autoLogFetchFailed = false;

  // Kick off Supabase PULSE & PMA activity reads concurrently with AutoLog
  const pulsePromise = !skipPulse
    ? fetchPulseActivity(sheets, automationCommanderSheetId, clientName).catch((err) => {
      console.warn(`⚠️ Could not read PulseActivityLog for ${clientName}:`, err.message);
      return [];
    })
    : Promise.resolve([]);
  const pmaPromise = !skipPma
    ? fetchPmaActivity(sheets, automationCommanderSheetId, clientName).catch((err) => {
      console.warn(`⚠️ Could not read PMA activity for ${clientName}:`, err.message);
      return [];
    })
    : Promise.resolve([]);

  // 1. Read Master Sheet AutoLog (Expanded bounded range A2:D250 to capture full 30 days)
  if (masterSheetId || clientId || clientName) {
    const autologCacheKey = `${REDIS_ACTIVITY_PREFIX}autolog:${clientName}:${modeKey}`;
    let autoLogEvents = null;
    if (!forceRefresh) {
      try {
        const cachedAuto = await redisClient.get(autologCacheKey);
        if (cachedAuto) {
          autoLogEvents = JSON.parse(cachedAuto);
        }
      } catch (e) {
        // Redis fallback
      }
    }

    if (!autoLogEvents) {
      let handledViaSupabase = false;
      let isSupabaseMaster = false;
      try {
        if (isSupabaseConfigured()) {
          const masterCtx = await resolveSupabaseSheetContext({ clientId, spreadsheetId: masterSheetId, clientName });
          isSupabaseMaster = isSupabaseMasterContext_(masterCtx, masterSheetId);
          if (isSupabaseMaster) {
            const targetName = String(masterCtx?.clientName || clientName || "").trim();
            if (targetName) {
              const batchRes = await fetchSupabaseAutoLogGridsBatch_([targetName]);
              if (!batchRes.failed) {
                const gridRow = batchRes.byLowerClientName.get(targetName.toLowerCase()) || null;
                const formattedRows = gridRow ? extractFormattedAutoLogRows_(gridRow) : [];
                autoLogEvents = parseAutoLogRowsFromGrid_(formattedRows, clientName || targetName, includeRoutine);
                handledViaSupabase = true;
              } else {
                autoLogFetchFailed = true;
                console.warn(`⚠️ Supabase AutoLog query failed for ${clientName || targetName}:`, batchRes.error || "unknown");
              }
            }
          }
        }
      } catch (sbAutoErr) {
        autoLogFetchFailed = true;
        console.warn(`⚠️ Supabase AutoLog fast-read error for ${clientName}:`, sbAutoErr.message);
      }

      if (!handledViaSupabase && !autoLogFetchFailed && !isSupabaseMaster && masterSheetId && !isVirtualSupabaseSheetId(masterSheetId)) {
        try {
          const resp = await withRetry(() =>
            sheets.spreadsheets.values.get({
              spreadsheetId: masterSheetId,
              range: "AutoLog!A2:D250",
              valueRenderOption: "FORMATTED_VALUE"
            })
          );
          const rows = resp.data.values || [];
          autoLogEvents = parseAutoLogRowsFromGrid_(rows, clientName, includeRoutine);
          handledViaSupabase = true;
        } catch (err) {
          autoLogFetchFailed = true;
          console.warn(`⚠️ Could not read AutoLog for ${clientName}:`, err.message);
          autoLogEvents = [];
        }
      }

      if (!handledViaSupabase && !Array.isArray(autoLogEvents)) {
        autoLogEvents = [];
      }

      if (!autoLogFetchFailed && Array.isArray(autoLogEvents)) {
        try {
          await redisClient.set(autologCacheKey, JSON.stringify(autoLogEvents), { EX: AUTOLOG_CACHE_TTL_SECONDS });
        } catch (e) { }
      }
    }

    if (Array.isArray(autoLogEvents)) {
      events.push(...autoLogEvents);
    }
  }

  const [pulseEvents, pmaEvents] = await Promise.all([pulsePromise, pmaPromise]);

  // 2. Append Pulse Activity from central activity_logs
  if (!skipPulse) {
    pulseEvents.forEach(ev => {
      if (includeRoutine || !ev.isRoutine) {
        events.push(ev);
      }
    });
  }

  // Fallback: Read Client Sheet AppLog only when Pulse activity was requested (not skipped by bulk fetch),
  // no user events were found in central logs, and the client sheet is a real legacy Google Sheet.
  if (!skipPulse && clientSheetId && !isVirtualSupabaseSheetId(clientSheetId) && events.filter(e => e.source === "user").length === 0) {
    try {
      const clientCtx = await resolveSupabaseSheetContext({ clientId, spreadsheetId: clientSheetId, clientName });
      if (!isSupabaseClientContext_(clientCtx, clientSheetId)) {
        const resp = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: clientSheetId,
            range: "AppLog!A2:E200",
            valueRenderOption: "FORMATTED_VALUE"
          })
        );
        const rows = resp.data.values || [];
        const userEvents = parseAppLogRows(rows, clientName);
        userEvents.forEach(ev => {
          if (includeRoutine || !ev.isRoutine) {
            events.push(ev);
          }
        });
      }
    } catch (err) {
      // Legacy AppLog might not exist or fail gracefully
    }
  }

  // 3. Append PMA Activity from central activity_logs (if not skipped by bulk fetch)
  if (!skipPma) {
    events.push(...pmaEvents);
  }

  // Sort newest first
  events.sort((a, b) => b.timestampMs - a.timestampMs);

  const cleanEvents = deduplicateEvents(events);

  const result = {
    clientName,
    events: cleanEvents,
    totalEvents: cleanEvents.length,
    cachedAt: new Date().toISOString()
  };

  if (!skipPma && !skipPulse && !autoLogFetchFailed) {
    try {
      await redisClient.set(cacheKey, JSON.stringify(result), { EX: CACHE_TTL_SECONDS });
    } catch (e) {
      // Ignore cache write errors
    }
  }

  return result;
}

/**
 * Fetch activity across all clients:
 * - Checks Redis cache first
 * - Batch-reads AutoLog grids in a single Supabase query for Supabase Master tenants
 * - Falls back to paced Google Sheets reads (batch size: 2, 400ms delay) only for legacy Sheet Masters
 */
export async function fetchAllClientsActivity(sheets, clientsList, forceRefresh = false, includeRoutine = false, automationCommanderSheetId = DEFAULT_AC_SHEET_ID, allowGlobalCacheWrite = true) {
  if (!Array.isArray(clientsList) || clientsList.length === 0) {
    return { clients: {}, allEvents: [], cachedAt: null };
  }

  const modeKey = includeRoutine ? "with_routine" : "normal";
  const cacheKey = `${REDIS_ACTIVITY_PREFIX}all:${modeKey}`;

  // 1. Try Redis cache if not forced refresh
  if (!forceRefresh) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        console.log(`⚡ Returned cached activity for ${Object.keys(parsed.clients || {}).length} clients`);
        return parsed;
      }
    } catch (cacheErr) {
      console.warn("⚠️ Redis read error in fetchAllClientsActivity:", cacheErr.message);
    }
  }

  console.log(`🔄 Fetching fresh activity for ${clientsList.length} clients...`);

  // Start central Pulse & PMA activity queries immediately in parallel with AutoLog batch reads
  const centralActivityPromise = Promise.all([
    fetchPulseActivity(sheets, automationCommanderSheetId, null).catch((err) => {
      console.warn("⚠️ Could not fetch all Pulse activity in fetchAllClientsActivity:", err.message);
      return [];
    }),
    fetchPmaActivity(sheets, automationCommanderSheetId, null).catch((err) => {
      console.warn("⚠️ Could not fetch all PMA activity in fetchAllClientsActivity:", err.message);
      return [];
    }),
  ]);

  const clientsData = {};
  const clientKeyByLower = new Map();
  for (const c of clientsList) {
    if (!c?.clientName) continue;
    clientsData[c.clientName] = { events: [], totalEvents: 0 };
    clientKeyByLower.set(c.clientName.toLowerCase(), c.clientName);
  }
  const allEvents = [];

  // Partition Supabase Master tenants (1 batch query) vs legacy Google Sheet Masters (paced batches)
  const supaEnabled = isSupabaseConfigured();
  const contexts = supaEnabled
    ? await Promise.all(
      clientsList.map((client) =>
        resolveSupabaseSheetContext({
          clientId: client.clientId,
          spreadsheetId: client.masterSheetId,
          clientName: client.clientName,
        }).catch(() => null)
      )
    )
    : clientsList.map(() => null);

  const supabaseMasterItems = [];
  const legacySheetClients = [];
  let autoLogBatchFailed = false;

  clientsList.forEach((client, idx) => {
    const ctx = contexts[idx];
    if (supaEnabled && isSupabaseMasterContext_(ctx, client?.masterSheetId)) {
      supabaseMasterItems.push({
        client,
        canonicalName: String(ctx?.clientName || client.clientName || "").trim(),
      });
    } else {
      legacySheetClients.push(client);
    }
  });

  if (supabaseMasterItems.length > 0) {
    const uncachedSupaItems = [];
    if (!forceRefresh && redisClient?.isOpen) {
      await Promise.all(
        supabaseMasterItems.map(async (item) => {
          const autologCacheKey = `${REDIS_ACTIVITY_PREFIX}autolog:${item.client.clientName}:${modeKey}`;
          try {
            const cachedAuto = await redisClient.get(autologCacheKey);
            if (cachedAuto) {
              const autoEvents = JSON.parse(cachedAuto);
              if (Array.isArray(autoEvents)) {
                clientsData[item.client.clientName].events.push(...autoEvents);
                clientsData[item.client.clientName].totalEvents = clientsData[item.client.clientName].events.length;
                allEvents.push(...autoEvents);
                return;
              }
            }
          } catch (_) { }
          uncachedSupaItems.push(item);
        })
      );
    } else {
      uncachedSupaItems.push(...supabaseMasterItems);
    }

    if (uncachedSupaItems.length > 0) {
      const canonicalNames = uncachedSupaItems.map((x) => x.canonicalName).filter(Boolean);
      const batchRes = await fetchSupabaseAutoLogGridsBatch_(canonicalNames);
      if (batchRes.failed) {
        autoLogBatchFailed = true;
        console.warn(`⚠️ Batch Supabase AutoLog query failed (${batchRes.error || "unknown"}); skipping cache write.`);
      } else {
        const redisWrites = [];
        for (const item of uncachedSupaItems) {
          const gridRow = batchRes.byLowerClientName.get(item.canonicalName.toLowerCase()) || null;
          const formattedRows = gridRow ? extractFormattedAutoLogRows_(gridRow) : [];
          const autoEvents = parseAutoLogRowsFromGrid_(formattedRows, item.client.clientName, includeRoutine);
          clientsData[item.client.clientName].events.push(...autoEvents);
          clientsData[item.client.clientName].totalEvents = clientsData[item.client.clientName].events.length;
          allEvents.push(...autoEvents);

          if (redisClient?.isOpen) {
            const autologCacheKey = `${REDIS_ACTIVITY_PREFIX}autolog:${item.client.clientName}:${modeKey}`;
            redisWrites.push(
              redisClient.set(autologCacheKey, JSON.stringify(autoEvents), { EX: AUTOLOG_CACHE_TTL_SECONDS }).catch(() => { })
            );
          }
        }
        if (redisWrites.length > 0) {
          await Promise.all(redisWrites);
        }
      }
    }
  }

  if (legacySheetClients.length > 0) {
    const BATCH_SIZE = 2;
    const DELAY_MS = 400;

    for (let i = 0; i < legacySheetClients.length; i += BATCH_SIZE) {
      const batch = legacySheetClients.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(client => fetchClientActivity(sheets, client, includeRoutine, forceRefresh, automationCommanderSheetId, true, true))
      );

      for (const res of batchResults) {
        clientsData[res.clientName] = {
          events: res.events,
          totalEvents: res.totalEvents
        };
        allEvents.push(...res.events);
      }

      // Delay between batches to respect Google Sheets rate limits
      if (i + BATCH_SIZE < legacySheetClients.length) {
        await new Promise(r => setTimeout(r, DELAY_MS));
      }
    }
  }

  // 2 & 3. Await Pulse Activity & PMA Activity started in parallel above
  const [pulseEvents, pmaEvents] = await centralActivityPromise;

  const isGlobalSystemClientName = (rawName, evObj) => {
    const lower = String(rawName || "").trim().toLowerCase();
    if (!lower || lower === "system" || lower === "multi-client" || lower === "unregistered" || lower === "global") {
      return true;
    }
    const cat = String(evObj?.category || "").trim().toUpperCase();
    return (cat === "AUTH" || cat === "SECURITY" || cat === "PORTAL") && !clientKeyByLower.has(lower);
  };

  const appendCentralEvents = (eventsArr) => {
    for (const ev of eventsArr) {
      let attachedToTenant = false;
      if (ev?.clientName) {
        const targetKey = clientsData[ev.clientName]
          ? ev.clientName
          : clientKeyByLower.get(String(ev.clientName).trim().toLowerCase());
        if (targetKey && targetKey !== "SYSTEM" && clientsData[targetKey]) {
          clientsData[targetKey].events.push(ev);
          attachedToTenant = true;
        }
      }
      if (Array.isArray(ev?.structuredDetails?.assignedClients)) {
        for (const ac of ev.structuredDetails.assignedClients) {
          const acKey = clientKeyByLower.get(String(ac || "").trim().toLowerCase());
          if (acKey && acKey !== "SYSTEM" && clientsData[acKey]) {
            clientsData[acKey].events.push(ev);
            attachedToTenant = true;
          }
        }
      }
      if (allowGlobalCacheWrite && (!attachedToTenant || isGlobalSystemClientName(ev?.clientName, ev))) {
        if (!clientsData.SYSTEM) {
          clientsData.SYSTEM = { events: [], totalEvents: 0 };
        }
        clientsData.SYSTEM.events.push(ev);
      }
      allEvents.push(ev);
    }
  };

  appendCentralEvents(pulseEvents);
  appendCentralEvents(pmaEvents);

  // Deduplicate and sort each client's combined timeline, and refresh per-client Redis cache
  const nowIso = new Date().toISOString();
  const perClientCacheWrites = [];
  for (const [cName, entry] of Object.entries(clientsData)) {
    entry.events.sort((a, b) => b.timestampMs - a.timestampMs);
    entry.events = deduplicateEvents(entry.events);
    entry.totalEvents = entry.events.length;
    if (allowGlobalCacheWrite && cName !== "SYSTEM" && !autoLogBatchFailed && redisClient?.isOpen) {
      const clientCacheKey = `${REDIS_ACTIVITY_PREFIX}client:${cName}:${modeKey}`;
      const clientPayload = {
        clientName: cName,
        events: entry.events,
        totalEvents: entry.totalEvents,
        cachedAt: nowIso,
      };
      perClientCacheWrites.push(
        redisClient.set(clientCacheKey, JSON.stringify(clientPayload), { EX: CACHE_TTL_SECONDS }).catch(() => { })
      );
    }
  }
  if (perClientCacheWrites.length > 0) {
    await Promise.all(perClientCacheWrites);
  }

  // Sort overall allEvents newest first and deduplicate
  allEvents.sort((a, b) => b.timestampMs - a.timestampMs);
  const cleanAllEvents = deduplicateEvents(allEvents);

  const payload = {
    clients: clientsData,
    allEvents: cleanAllEvents,
    cachedAt: nowIso
  };

  // Cache in Redis only when fetching the full global client set without batch errors
  if (allowGlobalCacheWrite && !autoLogBatchFailed) {
    try {
      await redisClient.set(cacheKey, JSON.stringify(payload), { EX: CACHE_TTL_SECONDS });
      console.log(`✅ Cached activity for ${clientsList.length} clients (${supabaseMasterItems.length} Supabase batch, ${legacySheetClients.length} sheet; TTL: ${CACHE_TTL_SECONDS}s)`);
    } catch (cacheErr) {
      console.warn("⚠️ Redis write error in fetchAllClientsActivity:", cacheErr.message);
    }
  }

  return payload;
}

function sanitizeActivityStructuredObject(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => (typeof item === "string" ? sanitizeSpreadsheetTerms(item) : sanitizeActivityStructuredObject(item)));
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (["cellRef", "sheetRow", "colLetter", "tab", "tabName", "range", "row", "rowNum", "clearedRows", "sheet", "clientSheetId", "masterSheetId", "assignedClients"].includes(k)) {
      continue;
    }
    if (typeof v === "string") {
      out[k] = sanitizeSpreadsheetTerms(v);
    } else if (v && typeof v === "object") {
      out[k] = sanitizeActivityStructuredObject(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sanitizeActivityEventsForUser(events, sessionUser) {
  if (!Array.isArray(events) || !sessionUser || sessionUser.isAdmin) return events;
  const hideSalaries = !canViewSalariesAndDividends(sessionUser);
  const filtered = hideSalaries
    ? events.filter((e) => {
      const cat = String(e?.category || "").toUpperCase();
      if (cat === "SALARIES" || cat === "DIVIDENDS") return false;
      const detailsText = typeof e?.details === "string" ? e.details : JSON.stringify(e?.details || "");
      const text = `${e?.title || ""} ${e?.summary || ""} ${e?.action || ""} ${e?.rawSummary || ""} ${e?.rawDetails || ""} ${detailsText}`;
      return !/salar|divid|payroll|wages|director|remuneration|net pay/i.test(text);
    })
    : events;
  return filtered.map((e) => ({
    ...e,
    title: e.title ? sanitizeSpreadsheetTerms(e.title) : e.title,
    summary: e.summary ? sanitizeSpreadsheetTerms(e.summary) : e.summary,
    rawSummary: undefined,
    rawDetails: undefined,
    structuredDetails: e.structuredDetails ? sanitizeActivityStructuredObject(e.structuredDetails) : e.structuredDetails,
    details: Array.isArray(e.details)
      ? e.details.map((d) => (typeof d === "string" ? sanitizeSpreadsheetTerms(d) : sanitizeActivityStructuredObject(d)))
      : e.details && typeof e.details === "object"
        ? sanitizeActivityStructuredObject(e.details)
        : typeof e.details === "string"
          ? sanitizeSpreadsheetTerms(e.details)
          : e.details,
  }));
}

/**
 * API Route Handler for Activity feed
 */
export async function handleGetActivity(req, res, sheets) {
  const { clientName, forceRefresh, includeRoutine, clients, eventType, excludeAdmin } = req.body;
  const cleanEventType = String(eventType || "all").trim().toLowerCase() || "all";
  const sparseCategories = getSparseSupabaseCategoriesForEventType(cleanEventType);
  const acId = getCanonicalAcSheetId();

  try {
    const isCronOrSystem = Boolean(req.isSystemAuthorized);
    const sessionUser = getSessionUser(req) || (isCronOrSystem ? { email: "system@cron", isAdmin: true, assignedClients: "*" } : null);
    if (!sessionUser) {
      return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
    }

    const isEffectiveAdmin = Boolean(sessionUser?.isAdmin && !sessionUser?.isReadOnly);
    const shouldExcludeAdmin = Boolean(isEffectiveAdmin && excludeAdmin);
    const [allUsers, allRes] = await Promise.all([
      isEffectiveAdmin ? getAllUsers(sheets, acId).catch(() => []) : Promise.resolve([]),
      getAllClients(sheets, sessionUser, false, acId),
    ]);

    let adminMatcher = null;
    if (isEffectiveAdmin) {
      const usersForMatcher = Array.isArray(allUsers) ? [...allUsers] : [];
      const selfEmail = String(sessionUser.email || "").trim().toLowerCase();
      if (
        selfEmail &&
        selfEmail !== "system@cron" &&
        !usersForMatcher.some((u) => String(u?.email || "").trim().toLowerCase() === selfEmail)
      ) {
        usersForMatcher.push({
          email: selfEmail,
          name: sessionUser.name || "",
          role: "Admin",
          isAdmin: true,
        });
      }
      adminMatcher = buildAdminActivityMatcher(usersForMatcher);
    }

    const withFreshRelativeTime = (ev) => {
      if (!ev || typeof ev !== "object") return ev;
      const ts = ev.timestampMs || ev.timestamp;
      if (!ts) return ev;
      return { ...ev, relativeTime: formatRelativeTime(ts) };
    };

    const applyAdminTagAndFilter = (eventsArr) => {
      const list = Array.isArray(eventsArr) ? eventsArr : [];
      if (!isEffectiveAdmin || !adminMatcher) {
        return list.map(withFreshRelativeTime);
      }
      const tagged = list.map((ev) => ({
        ...withFreshRelativeTime(ev),
        isAdminActivity: isAdminActivityEvent(ev, adminMatcher),
      }));
      return shouldExcludeAdmin ? tagged.filter((ev) => !ev.isAdminActivity) : tagged;
    };

    const canonicalClients = (allRes?.clientsArray || []).map(c => ({
      clientId: c.clientId,
      clientName: c.clientName,
      clientSheetId: c.clientSheetId,
      masterSheetId: c.masterSheetId,
    }));

    const canonicalById = new Map();
    const canonicalByName = new Map();
    for (const cc of canonicalClients) {
      if (cc.clientId) canonicalById.set(String(cc.clientId).trim().toLowerCase(), cc);
      if (cc.clientName) canonicalByName.set(String(cc.clientName).trim().toLowerCase(), cc);
    }

    let clientsList = [];
    let isGlobalScope = false;

    if (sessionUser.isAdmin && Array.isArray(clients) && clients.length > 0) {
      const suppliedLowerNames = new Set();
      clientsList = clients
        .filter(Boolean)
        .map(c => {
          const cid = String(c.clientId || "").trim().toLowerCase();
          const cname = String(c.clientName || "").trim().toLowerCase();
          const canonical = (cid && canonicalById.get(cid)) || (cname && canonicalByName.get(cname)) || null;
          const resolvedName = canonical?.clientName || c.clientName || "";
          if (resolvedName) suppliedLowerNames.add(String(resolvedName).trim().toLowerCase());
          return {
            clientId: canonical?.clientId || c.clientId || "",
            clientName: resolvedName,
            clientSheetId: canonical?.clientSheetId || c.clientSheetId || "",
            masterSheetId: canonical?.masterSheetId || c.masterSheetId || "",
          };
        })
        .filter(c => c.clientName || c.clientId);

      const coversAllCanonical =
        canonicalClients.length > 0 &&
        canonicalClients.every(cc => suppliedLowerNames.has(String(cc.clientName || "").trim().toLowerCase()));
      isGlobalScope = Boolean(coversAllCanonical);
    } else {
      clientsList = canonicalClients;
      isGlobalScope = Boolean(sessionUser.isAdmin);
    }

    // 1. Single Client or System View
    if (clientName && String(clientName).trim().toUpperCase() !== "ALL") {
      if (String(clientName).trim().toUpperCase() === "SYSTEM") {
        if (!sessionUser.isAdmin) {
          return res.status(403).json({ success: false, error: "Access denied to system logs" });
        }
        const sparseOpts = sparseCategories ? { categories: sparseCategories } : {};
        const [pulseEvents, pmaEvents] = await Promise.all([
          fetchPulseActivity(sheets, acId, "SYSTEM", sparseOpts),
          fetchPmaActivity(sheets, acId, "SYSTEM", sparseOpts),
        ]);
        let merged = deduplicateEvents([...pulseEvents, ...pmaEvents].sort((a, b) => b.timestampMs - a.timestampMs));
        if (cleanEventType !== "all") {
          merged = merged.filter((ev) => matchesActivityEventType(ev, cleanEventType));
        }
        merged = applyAdminTagAndFilter(merged);
        return res.status(200).json({
          success: true,
          clientName: "SYSTEM",
          eventType: cleanEventType,
          excludeAdmin: shouldExcludeAdmin,
          data: {
            clientName: "SYSTEM",
            events: merged,
            totalEvents: merged.length,
            cachedAt: new Date().toISOString()
          }
        });
      }

      if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientName)) {
        return res.status(403).json({ success: false, error: "Access denied to this client" });
      }
      const reqClientIdLower = String(req.body?.clientId || "").trim().toLowerCase();
      const reqClientNameLower = String(clientName || "").trim().toLowerCase();
      let targetClient =
        clientsList.find(c =>
          (reqClientIdLower && String(c.clientId || "").trim().toLowerCase() === reqClientIdLower) ||
          String(c.clientName || "").trim().toLowerCase() === reqClientNameLower
        ) ||
        canonicalClients.find(c =>
          (reqClientIdLower && String(c.clientId || "").trim().toLowerCase() === reqClientIdLower) ||
          String(c.clientName || "").trim().toLowerCase() === reqClientNameLower
        );
      if (!targetClient) {
        // Fallback: use clientId/clientName directly
        targetClient = { clientId: req.body?.clientId || "", clientName };
      }
      const [data, sparsePulse, sparsePma] = await Promise.all([
        fetchClientActivity(sheets, targetClient, !!includeRoutine, !!forceRefresh, acId),
        sparseCategories
          ? fetchPulseActivity(sheets, acId, targetClient.clientName, { categories: sparseCategories }).catch(() => [])
          : Promise.resolve([]),
        sparseCategories
          ? fetchPmaActivity(sheets, acId, targetClient.clientName, { categories: sparseCategories }).catch(() => [])
          : Promise.resolve([]),
      ]);
      let workingEvents = Array.isArray(data?.events) ? [...data.events] : [];
      if (sparseCategories) {
        const filteredSparsePulse = sparsePulse.filter((ev) => includeRoutine || !ev.isRoutine);
        workingEvents = deduplicateEvents(
          [...workingEvents, ...filteredSparsePulse, ...sparsePma].sort((a, b) => b.timestampMs - a.timestampMs)
        );
      }
      if (cleanEventType !== "all") {
        workingEvents = workingEvents.filter((ev) => matchesActivityEventType(ev, cleanEventType));
      }
      if (isEffectiveAdmin) {
        workingEvents = applyAdminTagAndFilter(workingEvents);
      } else {
        workingEvents = workingEvents.map(withFreshRelativeTime);
      }
      const clonedData = data
        ? { ...data, events: workingEvents, totalEvents: workingEvents.length }
        : { clientName, events: workingEvents, totalEvents: workingEvents.length, cachedAt: null };
      const safeData = !sessionUser.isAdmin
        ? {
          ...clonedData,
          events: sanitizeActivityEventsForUser(clonedData.events, sessionUser),
        }
        : clonedData;
      return res.status(200).json({
        success: true,
        clientName,
        eventType: cleanEventType,
        ...(isEffectiveAdmin ? { excludeAdmin: shouldExcludeAdmin } : {}),
        data: safeData,
      });
    }

    // 2. All Clients View
    if (!sessionUser.isAdmin) {
      clientsList = filterClientsForUser(clientsList, sessionUser);
    }
    const [baseData, sparsePulse, sparsePma] = await Promise.all([
      fetchAllClientsActivity(sheets, clientsList, !!forceRefresh, !!includeRoutine, acId, isGlobalScope),
      sparseCategories
        ? fetchPulseActivity(sheets, acId, null, { categories: sparseCategories }).catch(() => [])
        : Promise.resolve([]),
      sparseCategories
        ? fetchPmaActivity(sheets, acId, null, { categories: sparseCategories }).catch(() => [])
        : Promise.resolve([]),
    ]);

    // Clone baseData so sparse-category merging and per-user redaction never mutate cached objects
    const workingClients = {};
    for (const [k, v] of Object.entries(baseData?.clients || {})) {
      if (v && typeof v === "object") {
        const evs = Array.isArray(v.events) ? [...v.events] : [];
        workingClients[k] = { ...v, events: evs, totalEvents: evs.length };
      }
    }
    let workingAllEvents = Array.isArray(baseData?.allEvents) ? [...baseData.allEvents] : [];

    // Supplement sparse categories (e.g. Logins & access) directly from Supabase so older events are never masked by MAX_FETCH_ROWS
    if (sparseCategories) {
      const clientKeyLower = new Map(
        Object.keys(workingClients)
          .filter((k) => k !== "SYSTEM")
          .map((k) => [k.toLowerCase(), k])
      );
      const supplementEvents = [
        ...sparsePulse.filter((ev) => includeRoutine || !ev.isRoutine),
        ...sparsePma,
      ];
      const mergedByClient = new Map();
      const ensureBucket = (key) => {
        if (!mergedByClient.has(key)) {
          mergedByClient.set(key, [...(workingClients[key]?.events || [])]);
        }
        return mergedByClient.get(key);
      };
      for (const ev of supplementEvents) {
        let attached = false;
        if (ev?.clientName) {
          const targetKey = workingClients[ev.clientName]
            ? ev.clientName
            : clientKeyLower.get(String(ev.clientName).trim().toLowerCase());
          if (targetKey && targetKey !== "SYSTEM") {
            ensureBucket(targetKey).push(ev);
            attached = true;
          }
        }
        if (Array.isArray(ev?.structuredDetails?.assignedClients)) {
          for (const ac of ev.structuredDetails.assignedClients) {
            const acKey = clientKeyLower.get(String(ac || "").trim().toLowerCase());
            if (acKey && acKey !== "SYSTEM") {
              ensureBucket(acKey).push(ev);
              attached = true;
            }
          }
        }
        if (sessionUser.isAdmin && isGlobalScope) {
          const lower = String(ev?.clientName || "").trim().toLowerCase();
          const catUpper = String(ev?.category || "").trim().toUpperCase();
          const isSys =
            !attached ||
            !lower ||
            lower === "system" ||
            lower === "multi-client" ||
            lower === "unregistered" ||
            lower === "global" ||
            ((catUpper === "AUTH" || catUpper === "SECURITY" || catUpper === "PORTAL") && !clientKeyLower.has(lower));
          if (isSys) {
            ensureBucket("SYSTEM").push(ev);
          }
        }
      }
      for (const [k, evArr] of mergedByClient.entries()) {
        const cleanArr = deduplicateEvents(evArr.sort((a, b) => b.timestampMs - a.timestampMs));
        workingClients[k] = {
          ...(workingClients[k] || {}),
          events: cleanArr,
          totalEvents: cleanArr.length,
        };
      }
      workingAllEvents = deduplicateEvents(
        [...workingAllEvents, ...supplementEvents].sort((a, b) => b.timestampMs - a.timestampMs)
      );
    }

    let responseData = {
      clients: workingClients,
      allEvents: workingAllEvents,
      cachedAt: baseData?.cachedAt || null,
    };

    // Filter aggregated data for non-admins to prevent SYSTEM leakage, cache bleeding, and spreadsheet term leakage
    if (!sessionUser.isAdmin) {
      const assignedList = Array.isArray(sessionUser.assignedClients) ? sessionUser.assignedClients : [];
      responseData.allEvents = sanitizeActivityEventsForUser(
        responseData.allEvents.filter((e) => {
          if (assignedList.some((assigned) => matchesClientName(assigned, e.clientName))) {
            return true;
          }
          return (
            Array.isArray(e?.structuredDetails?.assignedClients) &&
            e.structuredDetails.assignedClients.some((ac) =>
              assignedList.some((assigned) => matchesClientName(assigned, ac))
            )
          );
        }),
        sessionUser
      );
      responseData.clients = Object.fromEntries(
        Object.entries(responseData.clients)
          .filter(([k]) => k !== "SYSTEM" && assignedList.some(assigned => matchesClientName(assigned, k)))
          .map(([k, v]) => [
            k,
            v && typeof v === "object"
              ? { ...v, events: sanitizeActivityEventsForUser(v.events, sessionUser) }
              : v,
          ])
      );
    }

    if (cleanEventType !== "all") {
      responseData.allEvents = responseData.allEvents.filter((ev) => matchesActivityEventType(ev, cleanEventType));
      responseData.clients = Object.fromEntries(
        Object.entries(responseData.clients).map(([k, v]) => {
          const evs = (v?.events || []).filter((ev) => matchesActivityEventType(ev, cleanEventType));
          return [k, { ...v, events: evs, totalEvents: evs.length }];
        })
      );
    }

    if (isEffectiveAdmin) {
      responseData.allEvents = applyAdminTagAndFilter(responseData.allEvents);
      responseData.clients = Object.fromEntries(
        Object.entries(responseData.clients).map(([k, v]) => {
          const evs = applyAdminTagAndFilter(v?.events || []);
          return [k, { ...v, events: evs, totalEvents: evs.length }];
        })
      );
    } else {
      responseData.allEvents = responseData.allEvents.map(withFreshRelativeTime);
      responseData.clients = Object.fromEntries(
        Object.entries(responseData.clients).map(([k, v]) => {
          const evs = (v?.events || []).map(withFreshRelativeTime);
          return [k, { ...v, events: evs, totalEvents: evs.length }];
        })
      );
    }

    return res.status(200).json({
      success: true,
      eventType: cleanEventType,
      ...(isEffectiveAdmin ? { excludeAdmin: shouldExcludeAdmin } : {}),
      data: responseData,
    });
  } catch (err) {
    console.error("❌ handleGetActivity error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Non-destructive live update to Redis activity cache:
 * Instead of busting (deleting) the 30-second AutoLog scrape,
 * this prepends the new live event into the existing cached payload in Redis.
 */
export async function appendLiveActivityToCache(newEvent, clientName = null) {
  if (!newEvent || !redisClient.isOpen) return;
  try {
    const keys = [
      `${REDIS_ACTIVITY_PREFIX}all:normal`,
      `${REDIS_ACTIVITY_PREFIX}all:with_routine`
    ];
    const cleanClient = String(clientName || newEvent.clientName || "").trim();
    if (cleanClient && cleanClient.toLowerCase() !== "system") {
      keys.push(
        `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:normal`,
        `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:with_routine`
      );
    }

    for (const key of keys) {
      const cached = await redisClient.get(key);
      if (!cached) continue;
      const parsed = JSON.parse(cached);

      // 1. All-clients cache structure ({ clients: {}, allEvents: [] })
      if (parsed.allEvents) {
        const existingAll = parsed.allEvents || [];
        parsed.allEvents = deduplicateEvents([newEvent, ...existingAll]);

        if (!parsed.clients) parsed.clients = {};
        const clientKeyLower = new Map(
          Object.keys(parsed.clients)
            .filter((k) => k !== "SYSTEM")
            .map((k) => [k.toLowerCase(), k])
        );
        const lowerClient = cleanClient.toLowerCase();
        const catUpper = String(newEvent?.category || "").trim().toUpperCase();
        let attachedToTenant = false;

        if (cleanClient && !["system", "multi-client", "unregistered", "global"].includes(lowerClient)) {
          const targetKey = parsed.clients[cleanClient]
            ? cleanClient
            : clientKeyLower.get(lowerClient) || cleanClient;
          if (!parsed.clients[targetKey]) {
            parsed.clients[targetKey] = { events: [], totalEvents: 0 };
          }
          const clientEvents = parsed.clients[targetKey].events || [];
          parsed.clients[targetKey].events = deduplicateEvents([newEvent, ...clientEvents]);
          parsed.clients[targetKey].totalEvents = parsed.clients[targetKey].events.length;
          attachedToTenant = true;
        }

        if (Array.isArray(newEvent?.structuredDetails?.assignedClients)) {
          for (const ac of newEvent.structuredDetails.assignedClients) {
            const acKey = clientKeyLower.get(String(ac || "").trim().toLowerCase());
            if (acKey && parsed.clients[acKey]) {
              const acEvents = parsed.clients[acKey].events || [];
              parsed.clients[acKey].events = deduplicateEvents([newEvent, ...acEvents]);
              parsed.clients[acKey].totalEvents = parsed.clients[acKey].events.length;
              attachedToTenant = true;
            }
          }
        }

        const isSys =
          !attachedToTenant ||
          !lowerClient ||
          ["system", "multi-client", "unregistered", "global"].includes(lowerClient) ||
          ((catUpper === "AUTH" || catUpper === "SECURITY" || catUpper === "PORTAL") && !clientKeyLower.has(lowerClient));
        if (isSys) {
          if (!parsed.clients.SYSTEM) {
            parsed.clients.SYSTEM = { events: [], totalEvents: 0 };
          }
          const sysEvents = parsed.clients.SYSTEM.events || [];
          parsed.clients.SYSTEM.events = deduplicateEvents([newEvent, ...sysEvents]);
          parsed.clients.SYSTEM.totalEvents = parsed.clients.SYSTEM.events.length;
        }

        parsed.cachedAt = new Date().toISOString();
        await redisClient.set(key, JSON.stringify(parsed), { EX: CACHE_TTL_SECONDS });
      }
      // 2. Single client cache structure ({ clientName, events: [], totalEvents })
      else if (parsed.events) {
        const existingClientEvents = parsed.events || [];
        parsed.events = deduplicateEvents([newEvent, ...existingClientEvents]);
        parsed.totalEvents = parsed.events.length;
        parsed.cachedAt = new Date().toISOString();
        await redisClient.set(key, JSON.stringify(parsed), { EX: CACHE_TTL_SECONDS });
      }
    }
  } catch (err) {
    console.warn("⚠️ Could not prepend live event to Redis activity cache:", err.message);
  }
}

/**
 * Invalidates Redis activity cache keys for a specific client (and global all-clients cache)
 * after an automated AutoLog sequence completes.
 */
export async function invalidateClientActivityCache(clientName) {
  if (!redisClient?.isOpen) return;
  const cleanClient = String(clientName || "").trim();
  const keys = [
    `${REDIS_ACTIVITY_PREFIX}all:normal`,
    `${REDIS_ACTIVITY_PREFIX}all:with_routine`,
  ];
  if (cleanClient) {
    keys.push(
      `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:normal`,
      `${REDIS_ACTIVITY_PREFIX}client:${cleanClient}:with_routine`,
      `${REDIS_ACTIVITY_PREFIX}autolog:${cleanClient}:normal`,
      `${REDIS_ACTIVITY_PREFIX}autolog:${cleanClient}:with_routine`
    );
  }
  try {
    await redisClient.del(keys);
  } catch (err) {
    console.warn("⚠️ Could not invalidate Redis activity cache:", err.message);
  }
}
