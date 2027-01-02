import { SYSTEM_VERSION } from "../config/version.js";
import { getSharedMailTransporter } from "./mailTransport.js";
import { createHash } from "crypto";
import { getAllUsers, canAccessPma, canViewSalariesAndDividends, getCanonicalAcSheetId } from "./userPermissions.js";
import { readAlertMemory, queryAlertMemoryTargeted, ensureAlertMemoryTab, readHandledAlertHashes, buildAlertFingerprint } from "./alertMemory.js";
import { getSheetsClient, getPrimaryRawGoogleClients, withRetry, extractSheetIdFromUrl } from "./sheetsClient.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive, fetchAllPagedRows } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
const PRECOMPUTED_KEY = "triage_precomputed";
import {
  isActiveClientRow,
  matchesClientName,
  stripRowInfo,
  parseSheetDate,
  mapWithConcurrency,
  ADMIN_ONLY_ALERT_TYPES,
  KNOWN_PROACTIVE_ALERT_TYPES,
  getAlertPriorityTier,
  sanitizeSpreadsheetTerms,
  isRetiredAlertType,
} from "../utils/helpers.js";
import { logPmaActivity } from "./pmaLogger.js";
import {
  getExcludedClientNamesSet,
  AUTOLOG_TYPE_PATTERNS,
  PRECOMPUTED_INDEX_KEY,
  PRECOMPUTED_CLIENT_PREFIX,
  readPrecomputedCache,
} from "./triageShared.js";
import { getOpenClientNotesForDigest } from "./pulseNotesService.js";
import { isFinishedUninvoicedNewJobAlert } from "./utils/proactiveJobAlertSuperseding.js";
import { verifyBridgedClientsParity } from "./clientSheetBridgeService.js";
import { verifyRelationalJobsParity, verifyRelationalJobsReadParity } from "./relationalJobsService.js";
import { verifyRelationalInputsParity, verifyRelationalInputsReadParity } from "./relationalInputsService.js";
import {
  checkPhase4MasterSchemaStatus,
  verifyRelationalMasterParity,
  verifyRelationalMasterReadParity,
} from "./relationalMasterService.js";
import {
  checkPhase4ReconSchemaStatus,
  verifyRelationalReconParity,
  verifyRelationalReconReadParity,
} from "./relationalReconService.js";
import {
  checkPhase5FinancialsSchemaStatus,
  verifyRelationalFinancialsParity,
  verifyRelationalFinancialsReadParity,
} from "./relationalFinancialsService.js";
import { verifyRelationalAccountingInvariants } from "./relationalAccountingInvariantsService.js";
import {
  computeAndPersistNativeMasterComparisons,
  verifyNativeMasterComparisonParity,
} from "./nativeMasterComparisonService.js";
import {
  checkPhase6NativeSyncSchemaStatus,
  verifyNativeSyncStateParity,
} from "./nativeSyncOrchestratorService.js";
import {
  checkPhase7aDiscrepanciesSchemaStatus,
  verifyRelationalDiscrepanciesParity,
} from "./relationalComparisonEngine.js";
import { checkPulseAlertsSchemaStatus } from "./pulseAlertsSchemaStatus.js";
import {
  ALERTS_BURNIN_TELEMETRY_KEY,
  verifyRelationalAlertsParity,
} from "./alertsParityWatchdogService.js";
import {
  auditPhase12Stage4InputsAndBudgetIntegrity,
  auditPhase12Stage5MasterAndAutomatorsIntegrity,
  auditPhase12Stage6ReconIntegrity,
  auditPhase12Stage7EomAndSetupIntegrity,
  auditPhase12Stage8FirewallAndBridgeHealth,
} from "./systemHealthWatchdog.js";
import { flushPendingClientRecomputes, isVirtualSupabaseSheetId } from "./masterEngineService.js";
import { listClientSnapshots } from "./supabaseBackupService.js";
import { extractHealTimeoutSeq_, isExecFailureRecoveredBySubsequentRuns_, isTransientBridgeNetworkError_ } from "./systemHealthWatchdog.js";
import {
  readSequenceLocksFromFlags,
  parseSequenceLockTimestampMs,
  SEQUENCE_LOCK_FORCE_CLEAR_MS,
} from "./automators/sequenceLockService.js";

/**
 * Format today's date in UK format: e.g. "Tuesday, 29 September"
 */
export function getFormattedDigestDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long"
  }).format(d);
}

export function normalizeDigestAppBaseUrl_(rawUrl) {
  const fallback = "https://app.pulsedashboard.co.uk";
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return fallback;
    const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\/pma$/i, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return fallback;
  }
}

export function filterAlertMemoryRowsForDigestFallback(memoryRows = [], excludedClientNamesSet = new Set(), { now = new Date() } = {}) {
  const candidates = [];
  for (const r of memoryRows || []) {
    if (!r || r.status !== "cached") continue;
    if (isRetiredAlertType(r.alertType || r.flagType)) continue;
    const cNameNorm = String(r.clientName || "").trim().toLowerCase();
    if (cNameNorm && excludedClientNamesSet.has(cNameNorm)) continue;

    let effCategory = r.category || "discrepancy";
    if (Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, r.alertType)) {
      effCategory = "info";
    }
    if (effCategory === "discrepancy" && !r.cachedOptionsJSON) continue;

    const summaryStr = String(r.alertSummary || "");
    if (r.alertType === "expenseUnreconGaps" && (summaryStr.includes("Manual Gap") || summaryStr.includes("Placeholder Gap"))) {
      continue;
    }
    if (
      r.alertType === "crmCopiedConfChecked" &&
      (summaryStr.includes("Skipped Copy: Job with Project Code") || summaryStr.includes("already exists in Confirmed"))
    ) {
      continue;
    }

    let snap = {};
    try {
      snap = r.dataSnapshot ? JSON.parse(r.dataSnapshot) : {};
    } catch {
      snap = {};
    }
    if (
      r.alertType === "crmPipeAppDiscr" ||
      r.alertType === "crmPipeDashDiscr" ||
      snap?.alertType === "crmPipeAppDiscr" ||
      snap?.alertType === "crmPipeDashDiscr"
    ) {
      const sd = Array.isArray(snap?.data?.sheetData) ? snap.data.sheetData : [];
      const shtLikely = String(sd[7] ?? "").trim();
      const shtCopied = String(sd[13] ?? sd[8] ?? sd[10] ?? "").trim().toLowerCase();
      if (shtLikely === "0" || shtLikely === "0%" || shtCopied === "yes" || shtCopied === "true") {
        continue;
      }
    }

    if (
      isFinishedUninvoicedNewJobAlert(
        {
          alertType: r.alertType,
          endDate: snap?.endDate ?? snap?.metadata?.endDate,
          isRetainer: snap?.isRetainer ?? snap?.metadata?.isRetainer,
          jobType: snap?.jobType ?? snap?.metadata?.jobType,
        },
        now
      )
    ) {
      continue;
    }

    const stableJobKey = String(snap?.stableJobKey || snap?.metadata?.stableJobKey || "").trim();
    const isAdminOnly = Boolean(snap?.isAdminOnly || ADMIN_ONLY_ALERT_TYPES.has(r.alertType));
    candidates.push({
      clientName: r.clientName,
      alertType: r.alertType,
      summary: r.alertSummary,
      status: r.status,
      category: effCategory,
      isAdminOnly,
      stableJobKey,
      rechargedOnlyMismatch: Boolean(snap?.rechargedOnlyMismatch),
      totalInvoiced: snap?.totalInvoiced ?? snap?.metadata?.totalInvoiced,
      billableBudget: snap?.billableBudget ?? snap?.revenue ?? snap?.metadata?.billableBudget ?? snap?.metadata?.revenue,
      dataSnapshot: r.dataSnapshot || "",
    });
  }

  const completedRevenueKeys = new Set(
    candidates
      .filter((a) => a.alertType === "uninvoiced_revenue" && a.clientName && a.stableJobKey)
      .map((a) => `${String(a.clientName).trim().toLowerCase()}:::${a.stableJobKey}`)
  );
  if (completedRevenueKeys.size === 0) return candidates;
  return candidates.filter((a) => {
    if (a.clientName && a.stableJobKey) {
      const key = `${String(a.clientName).trim().toLowerCase()}:::${a.stableJobKey}`;
      if (completedRevenueKeys.has(key)) {
        if (a.alertType === "uninvoiced_new_job") return false;
        if (a.alertType === "revenue_mismatch" && !a.rechargedOnlyMismatch) {
          const totalInv = parseFloat(String(a.totalInvoiced ?? "0").replace(/[£$€,\s]/g, ""));
          const budget = parseFloat(String(a.billableBudget ?? "0").replace(/[£$€,\s]/g, ""));
          if (Number.isFinite(totalInv) && Number.isFinite(budget) && budget > 0 && totalInv < budget - 0.01) {
            return false;
          }
        }
      }
    }
    return true;
  });
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Extracts a clean single-line summary string for daily alert digest bullets,
 * unwrapping structured `{ summary }` objects and formatting CRM/no-action alerts.
 */
export function extractDigestAlertSummary(alert) {
  if (!alert || typeof alert !== "object") return String(alert || "").trim();
  if (typeof alert.summary === "string" && alert.summary.trim()) {
    return alert.summary.trim();
  }
  if (alert.summary && typeof alert.summary === "object") {
    const inner = alert.summary.summary || alert.summary.title || alert.summary.detail || alert.summary.description;
    if (typeof inner === "string" && inner.trim()) return inner.trim();
    const parts = [
      alert.summary.reference || alert.summary.invoiceNo || alert.summary.client || "",
      alert.summary.job || alert.summary.description || "",
      alert.summary.amount !== undefined && alert.summary.amount !== "" ? `£${alert.summary.amount}` : "",
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(" • ");
  }
  for (const field of [alert.alertSummary, alert.flagDetail, alert.detail, alert.heading, alert.flagName]) {
    if (typeof field === "string" && field.trim()) return field.trim();
  }
  if (alert.data?.crmData || alert.data?.sheetData) {
    const client = String(alert.data?.crmData?.[0] || alert.data?.sheetData?.[0] || "").trim();
    const job = String(alert.data?.crmData?.[1] || alert.data?.sheetData?.[1] || "").trim();
    const prefix = alert.subType === "field_mismatch" ? "CRM field mismatch" : "CRM discrepancy";
    const label = [client, job].filter(Boolean).join(" — ");
    return label ? `${prefix}: ${label}` : prefix;
  }
  if (typeof alert.dataSnapshot === "string" && alert.dataSnapshot.trim()) {
    try {
      const snap = JSON.parse(alert.dataSnapshot);
      if (snap && typeof snap === "object") {
        const fromSnap = snap.summary?.summary || (typeof snap.summary === "string" ? snap.summary : "") || snap.alertSummary || snap.heading || snap.detail;
        if (typeof fromSnap === "string" && fromSnap.trim()) return fromSnap.trim();
      }
    } catch { }
    return alert.dataSnapshot.slice(0, 100);
  }
  const fallbackType = String(alert.flagType || alert.alertType || alert.type || "").trim();
  return fallbackType ? `${fallbackType} alert` : "";
}

/**
 * Classifies an alert into digest pill buckets without misclassifying
 * contractor/pass-through discrepancies as proactive or proactive invoice/expense alerts.
 */
export function classifyDigestAlertCategory(alert) {
  const rawType = String(alert?.alertType || alert?.flagType || alert?.type || "").trim();
  const type = rawType.toLowerCase();
  if (alert?.status === "task" || type === "task") return "task";
  if (KNOWN_PROACTIVE_ALERT_TYPES.has(rawType) || alert?.category === "proactive") return "proactive";
  if (
    rawType === "contractorsDashboardDiscr" ||
    rawType === "passThroughDashboardDiscr" ||
    rawType === "expenseDashboardDiscr" ||
    rawType === "expenseUnreconGaps" ||
    type.includes("expense")
  ) {
    return "expense";
  }
  if (
    rawType === "invoiceDashboardDiscr" ||
    rawType === "invoiceStaleUnsentChanges" ||
    type.includes("invoice")
  ) {
    return "invoice";
  }
  if (type.includes("crm")) return "crm";
  return "proactive";
}

const PRIORITY_SORT_RANK_ = {
  action_required: 0,
  financial_check: 1,
  info: 2,
};

function buildDigestStableFingerprint_(alert) {
  if (!alert || typeof alert !== "object") return String(alert || "");
  if (alert.fingerprintHash) return String(alert.fingerprintHash);
  if (alert.alertKey) return String(alert.alertKey);
  const cName = String(alert.clientName || "").trim();
  const aType = String(alert.alertType || alert.flagType || alert.type || "").trim();
  const summary = extractDigestAlertSummary(alert);
  return `${cName}||${aType}||${summary}`;
}

export function computeDigestDayOverDayDelta_(alerts = [], previousFingerprints = new Set()) {
  const prevSet = previousFingerprints instanceof Set
    ? previousFingerprints
    : new Set(Array.isArray(previousFingerprints) ? previousFingerprints : []);
  const hasPreviousSnapshot = prevSet.size > 0;
  const currentFingerprints = new Set();
  const isNewByFp = new Set();
  let newTodayCount = 0;
  let carriedOverCount = 0;

  for (const alert of Array.isArray(alerts) ? alerts : []) {
    const fp = buildDigestStableFingerprint_(alert);
    if (!fp) continue;
    currentFingerprints.add(fp);
    if (hasPreviousSnapshot) {
      if (prevSet.has(fp)) {
        carriedOverCount++;
      } else {
        newTodayCount++;
        isNewByFp.add(fp);
      }
    } else {
      carriedOverCount++;
    }
  }

  return {
    hasPreviousSnapshot,
    newTodayCount,
    carriedOverCount,
    currentFingerprints,
    isNewByFp,
  };
}

/**
 * Build rich HTML email body for daily alert digest
 */
export function buildDigestHtml({ user, formattedDate, totalAlerts, clientSummaries, appUrl, systemNotice = "", deltaSummary = null }) {
  const baseAppUrl = String(appUrl || "").replace(/\/+$/, "");
  const totalsByPriority = (clientSummaries || []).reduce((acc, cs) => {
    acc.actionRequired += Number(cs.actionRequiredCount || 0);
    acc.financialCheck += Number(cs.financialCheckCount || 0);
    acc.info += Number(cs.infoCount || 0);
    return acc;
  }, { actionRequired: 0, financialCheck: 0, info: 0 });

  const clientRowsHtml = clientSummaries.map(cs => {
    const breakdownPills = [];
    if (cs.actionRequiredCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:700;margin-right:5px;margin-bottom:4px;">Action required: ${cs.actionRequiredCount}</span>`);
    if (cs.financialCheckCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#fffbeb;color:#b45309;border:1px solid #fde68a;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">Financial check: ${cs.financialCheckCount}</span>`);
    if (cs.infoCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">Info: ${cs.infoCount}</span>`);
    if (cs.invoiceCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#eff6ff;color:#1e40af;border:1px solid #bfdbfe;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">Invoices: ${cs.invoiceCount}</span>`);
    if (cs.expenseCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#fef2f2;color:#991b1b;border:1px solid #fecaca;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">Expenses: ${cs.expenseCount}</span>`);
    if (cs.crmCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#f0fdf4;color:#166534;border:1px solid #bbf7d0;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">CRM: ${cs.crmCount}</span>`);
    if (cs.proactiveCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#fffbeb;color:#92400e;border:1px solid #fde68a;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">Proactive: ${cs.proactiveCount}</span>`);
    if (cs.taskCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#f3e8ff;color:#6b21a8;border:1px solid #e9d5ff;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">Tasks: ${cs.taskCount}</span>`);
    if (cs.clientNotesCount > 0) breakdownPills.push(`<span style="display:inline-block;background:#e0f2fe;color:#0369a1;border:1px solid #bae6fd;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;margin-right:5px;margin-bottom:4px;">Client notes: ${cs.clientNotesCount}</span>`);

    const alertBullets = (cs.alerts || []).slice(0, 4).map(a => {
      const newBadge = a.isNewToday
        ? `<span style="display:inline-block;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:4px;padding:0px 5px;font-size:10px;font-weight:700;margin-right:5px;vertical-align:middle;">New</span>`
        : "";
      return `<li style="margin-bottom:4px;color:#4b5563;font-size:13px;line-height:1.4;">${newBadge}${escapeHtml(a.summary)}</li>`;
    }).join("");

    const moreNotice = (cs.alerts || []).length > 4
      ? `<div style="font-size:12px;color:#9ca3af;margin-top:4px;font-style:italic;">+ ${cs.alerts.length - 4} more alert${cs.alerts.length - 4 > 1 ? "s" : ""} in Pulse</div>`
      : "";

    const clientDeepLink = `${baseAppUrl}/pma/alerts?client=${encodeURIComponent(cs.clientName || "")}`;

    return `
      <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin-bottom:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <a href="${escapeHtml(clientDeepLink)}" target="_blank" style="font-size:15px;font-weight:700;color:#111827;text-decoration:none;">${escapeHtml(cs.clientName)}</a>
          <span style="background:#1e3a8a;color:#ffffff;border-radius:12px;padding:2px 9px;font-size:11px;font-weight:700;">${cs.totalClientAlerts} alert${cs.totalClientAlerts !== 1 ? "s" : ""}</span>
        </div>
        <div style="margin-bottom:8px;">
          ${breakdownPills.join("")}
        </div>
        ${alertBullets ? `<ul style="margin:8px 0 4px 0;padding-left:18px;">${alertBullets}</ul>${moreNotice}` : ""}
        <div style="margin-top:8px;">
          <a href="${escapeHtml(clientDeepLink)}" target="_blank" style="font-size:12px;font-weight:600;color:#0066cc;text-decoration:none;">Review client alerts &rarr;</a>
        </div>
      </div>
    `;
  }).join("");

  const hasAnyPriorityCounts = (totalsByPriority.actionRequired + totalsByPriority.financialCheck + totalsByPriority.info) > 0;
  const deltaBannerHtml = deltaSummary?.hasPreviousSnapshot
    ? `<div style="font-size:12px;color:#475569;margin-top:6px;"><strong>${deltaSummary.newTodayCount}</strong> new since yesterday &middot; <strong>${deltaSummary.carriedOverCount}</strong> carried over</div>`
    : "";

  return `
    <div style="font-family:'Kumbh Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:620px;margin:0 auto;background:#f9fafb;padding:24px;border-radius:10px;color:#1f2937;">
      <!-- Header -->
      <div style="background:#1a1a2e;color:#ffffff;padding:18px 24px;border-radius:8px 8px 0 0;display:flex;align-items:center;gap:12px;">
        <div style="width:28px;height:28px;background:#0066cc;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;color:#ffffff;line-height:28px;text-align:center;">P</div>
        <div>
          <div style="font-size:16px;font-weight:700;letter-spacing:0.3px;">Pulse Management Area</div>
          <div style="font-size:12px;color:#94a3b8;">Daily alerts digest - ${escapeHtml(formattedDate)}</div>
        </div>
      </div>

      <!-- Main Container -->
      <div style="background:#f3f4f6;padding:20px 24px;border:1px solid #e5e7eb;border-top:none;">
        <p style="font-size:15px;line-height:1.5;margin-top:0;margin-bottom:14px;">
          Hello ${escapeHtml(user.name || "there")},
        </p>
        <p style="font-size:14px;color:#4b5563;line-height:1.5;margin-bottom:18px;">
          Here is your 5:00 AM summary of outstanding alerts across the clients you manage:
        </p>

        <!-- Stats Overview Banner -->
        ${systemNotice ? `
          <div style="background:#fef2f2;border:1px solid #fecaca;border-left:4px solid #dc2626;border-radius:6px;padding:12px 16px;margin-bottom:16px;font-size:13px;color:#991b1b;line-height:1.45;">
            <strong>System health notice:</strong> ${escapeHtml(systemNotice)}
          </div>
        ` : ""}
        <div style="background:#ffffff;border:1px solid #e5e7eb;border-left:4px solid #0066cc;border-radius:6px;padding:14px 18px;margin-bottom:20px;">
          <div style="font-size:22px;font-weight:700;color:#0066cc;">${totalAlerts}</div>
          <div style="font-size:13px;color:#4b5563;font-weight:500;">
            Outstanding alert${totalAlerts === 1 ? "" : "s"} across ${clientSummaries.length} client${clientSummaries.length === 1 ? "" : "s"}
          </div>
          ${deltaBannerHtml}
          ${hasAnyPriorityCounts ? `
            <div style="margin-top:8px;">
              ${totalsByPriority.actionRequired > 0 ? `<span style="display:inline-block;background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-radius:4px;padding:2px 8px;font-size:11px;font-weight:700;margin-right:6px;">Action required: ${totalsByPriority.actionRequired}</span>` : ""}
              ${totalsByPriority.financialCheck > 0 ? `<span style="display:inline-block;background:#fffbeb;color:#b45309;border:1px solid #fde68a;border-radius:4px;padding:2px 8px;font-size:11px;font-weight:600;margin-right:6px;">Financial check: ${totalsByPriority.financialCheck}</span>` : ""}
              ${totalsByPriority.info > 0 ? `<span style="display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;border-radius:4px;padding:2px 8px;font-size:11px;font-weight:600;">Info: ${totalsByPriority.info}</span>` : ""}
            </div>
          ` : ""}
        </div>

        <!-- Client Summaries -->
        <div style="margin-bottom:24px;">
          ${clientRowsHtml}
        </div>

        <!-- Call to Action -->
        <div style="text-align:center;margin:28px 0 16px 0;">
          <a href="${escapeHtml(baseAppUrl)}/pma/alerts" target="_blank" style="background:#0066cc;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 28px;border-radius:6px;display:inline-block;box-shadow:0 2px 4px rgba(0,102,204,0.2);">
            Open alerts in PMA &rarr;
          </a>
        </div>
      </div>

      <!-- Footer -->
      <div style="padding:16px 20px;font-size:11px;color:#9ca3af;line-height:1.6;text-align:center;">
        <p style="margin:0 0 4px 0;">
          You are receiving this summary because you have notifications enabled in the Pulse Management Area.
        </p>
        <p style="margin:0 0 6px 0;">
          To stop receiving this email, update your notification preferences in <strong>PMA &gt; Settings</strong>.
        </p>
        <p style="margin:0;">
          &copy; ${new Date().getFullYear()} Thrive Organisational Consulting Ltd. Automated message &mdash; please do not reply.
        </p>
      </div>
    </div>
  `;
}

/**
 * Core Orchestrator: Sends daily alert digests to eligible active users.
 * Accepts either positional (sheets, automationCommanderSheetId) or ({ sheets, automationCommanderSheetId }).
 */
export async function sendDailyAlertsSummary(sheetsOrOptions, maybeAcId) {
  let sheets = null;
  let acId = null;

  if (
    sheetsOrOptions &&
    typeof sheetsOrOptions === "object" &&
    !sheetsOrOptions.spreadsheets &&
    ("sheets" in sheetsOrOptions || "automationCommanderSheetId" in sheetsOrOptions)
  ) {
    sheets = sheetsOrOptions.sheets || null;
    acId = sheetsOrOptions.automationCommanderSheetId || maybeAcId || getCanonicalAcSheetId();
  } else {
    sheets = sheetsOrOptions || null;
    acId = maybeAcId || getCanonicalAcSheetId();
  }

  if (!sheets) {
    sheets = await getSheetsClient().catch(() => null);
  }

  const formattedDate = getFormattedDigestDate();
  const subject = `Pulse Management Area Daily Digest - ${formattedDate}`;

  console.log(`\n📬 Daily Alerts Notifier starting for ${formattedDate}...`);

  // 1. Fetch all users from Users tab (bypassing Redis to ensure live opt-in status)
  const users = await getAllUsers(sheets, acId, true);
  const eligibleUsers = (users || []).filter(u =>
    u.status === "Active" &&
    canAccessPma(u) &&
    String(u.dailyAlertsEmail || "Yes").toLowerCase() !== "no" &&
    u.email && u.email.includes("@")
  );

  console.log(`  Found ${users.length} total users, ${eligibleUsers.length} active with Daily Alerts Email enabled.`);

  if (eligibleUsers.length === 0) {
    return { success: true, message: "No eligible active users configured for daily email digests.", sentCount: 0 };
  }

  // 2. Fetch active alerts from precomputed cache or AlertMemory
  let allAlerts = [];
  let precomputedStaleNotice = "";
  let precomputedLoaded = false;
  try {
    await ensureRedisConnected(2000).catch(() => false);
    const handledMap = await readHandledAlertHashes(sheets, acId, false).catch(() => ({}));
    const isAlertActiveInMemory = (a) => {
      const hash = a?.fingerprintHash || buildAlertFingerprint(a);
      const st = hash ? handledMap[hash] : null;
      return !st || st === "cached";
    };
    const isProactiveActiveInMemory = (pa) => {
      if (isFinishedUninvoicedNewJobAlert(pa)) return false;
      const hash = pa?.fingerprintHash || (pa?.alertKey ? createHash("sha256").update(pa.alertKey).digest("hex").substring(0, 16) : "");
      const st = hash ? handledMap[hash] : null;
      if (st) return st === "cached";
      if (pa?.legacyAlertKey) {
        const legHash = createHash("sha256").update(pa.legacyAlertKey).digest("hex").substring(0, 16);
        if (handledMap[legHash] === "ignored") return false;
      }
      return true;
    };
    const isNoActionActiveInMemory = (na) => {
      if (isRetiredAlertType(na?.flagType || na?.alertType)) return false;
      if (na?.flagType === "expenseUnreconGaps") {
        const detail = String(na.flagDetail || na.alertSummary || "");
        if (detail.includes("Manual Gap") || detail.includes("Placeholder Gap")) return false;
      }
      if (!na?.fingerprintHash) return true;
      let st = handledMap[na.fingerprintHash];
      if (!st && na.legacyFingerprint) st = handledMap[na.legacyFingerprint];
      return !st || st === "cached";
    };
    const evaluateStaleNotice_ = (computedAt) => {
      const computedMs = typeof computedAt === "number"
        ? computedAt
        : (Date.parse(computedAt || "") || 0);
      const ageMins = computedMs > 0 ? Math.round((Date.now() - computedMs) / 60000) : null;
      if (ageMins === null || ageMins > 90) {
        return ageMins === null
          ? "Precomputed alert cache timestamp is missing; alert sweep health should be checked on the PMA home page."
          : `Precomputed alert cache was ${ageMins} minutes old when this digest ran; background alert sweeps may have stalled.`;
      }
      return "";
    };

    let streamedShards = false;
    if (redisClient?.isOpen) {
      const idxRaw = await redisClient.get(PRECOMPUTED_INDEX_KEY).catch(() => null);
      if (idxRaw) {
        try {
          const idxObj = JSON.parse(idxRaw);
          if (idxObj?.schemaVersion === 2 && idxObj.clientSlugs && typeof idxObj.clientSlugs === "object") {
            streamedShards = true;
            precomputedLoaded = true;
            precomputedStaleNotice = evaluateStaleNotice_(idxObj.computedAt);
            const shardKeys = Object.keys(idxObj.clientSlugs).map((slug) => `${PRECOMPUTED_CLIENT_PREFIX}${slug}`);
            for (let i = 0; i < shardKeys.length; i += 10) {
              const slice = shardKeys.slice(i, i + 10);
              const raws = typeof redisClient.mGet === "function"
                ? await redisClient.mGet(slice)
                : await Promise.all(slice.map((k) => redisClient.get(k).catch(() => null)));
              for (const sr of Array.isArray(raws) ? raws : []) {
                if (!sr) continue;
                try {
                  const sh = JSON.parse(sr);
                  if (Array.isArray(sh?.alerts)) allAlerts.push(...sh.alerts.filter(isAlertActiveInMemory));
                  if (Array.isArray(sh?.proactiveAlerts)) allAlerts.push(...sh.proactiveAlerts.filter(isProactiveActiveInMemory));
                  if (Array.isArray(sh?.noActionAlerts)) allAlerts.push(...sh.noActionAlerts.filter(isNoActionActiveInMemory));
                } catch { }
              }
            }
            console.log(`  Loaded ${allAlerts.length} total active alerts from sharded Redis cache (${shardKeys.length} client shard(s)).`);
          }
        } catch { }
      }
    }

    if (!streamedShards) {
      const preData = await readPrecomputedCache({ bypassMemory: true });
      if (preData) {
        precomputedLoaded = true;
        precomputedStaleNotice = evaluateStaleNotice_(preData.computedAt);
        allAlerts = [
          ...(preData.alerts || []).filter(isAlertActiveInMemory),
          ...(preData.proactiveAlerts || []).filter(isProactiveActiveInMemory),
          ...(preData.noActionAlerts || []).filter(isNoActionActiveInMemory),
        ];
        console.log(`  Loaded ${allAlerts.length} total active alerts from Redis cache.`);
      } else {
        precomputedStaleNotice = "Precomputed alert cache was empty when this digest ran; alerts fell back to persisted alert memory.";
      }
    }
  } catch (e) {
    console.warn("  Redis cache fetch warning, falling back to AlertMemory:", e.message);
    precomputedStaleNotice = "Precomputed alert cache could not be read when this digest ran; alerts fell back to persisted alert memory.";
  }

  if (!precomputedLoaded) {
    const supabaseActive = await isSupabaseControlPlaneActive().catch(() => false);
    if (supabaseActive || (sheets && acId)) {
      await ensureAlertMemoryTab(sheets, acId);
      const [memoryRows, excludedFallbackSet] = await Promise.all([
        queryAlertMemoryTargeted(sheets, acId, { statuses: ["cached"] }),
        getExcludedClientNamesSet({ bypassCache: true }).catch(() => new Set()),
      ]);
      allAlerts = filterAlertMemoryRowsForDigestFallback(memoryRows, excludedFallbackSet);
      console.log(`  Loaded ${allAlerts.length} active alerts directly from AlertMemory.`);
    }
  }

  let excludedClientsSet = new Set();
  // Filter out alerts belonging to setup/inactive/archived/suspended clients
  try {
    excludedClientsSet = await getExcludedClientNamesSet({ bypassCache: true });
    if (allAlerts.length > 0 && excludedClientsSet.size > 0) {
      allAlerts = allAlerts.filter((a) => !excludedClientsSet.has(String(a?.clientName || "").trim().toLowerCase()));
    }
  } catch (statusErr) {
    console.warn("  Excluded client status filter warning:", statusErr.message);
  }

  // 3. Setup Email Transport
  const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
  const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
  const appUrl = normalizeDigestAppBaseUrl_(process.env.APP_BASE_URL);

  if (!emailPass) {
    console.warn("⚠️ PMA_EMAIL_APP_PASSWORD is not set. Emails will be skipped or simulated in development.");
  }

  let transporter = null;
  if (emailPass) {
    transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });
  }

  const results = {
    sent: [],
    skippedZeroAlerts: [],
    errors: []
  };

  const openClientNotesRaw = await getOpenClientNotesForDigest().catch(() => []);
  const openClientNotes = excludedClientsSet.size > 0
    ? openClientNotesRaw.filter((n) => !excludedClientsSet.has(String(n?.client_name || "").trim().toLowerCase()))
    : openClientNotesRaw;

  // 4. Process each eligible user
  for (const user of eligibleUsers) {
    const isAdminUser = user.role === "Admin" || Boolean(user.isAdmin);
    const isGlobal = isAdminUser || user.assignedClients === "*";
    const assignedList = Array.isArray(user.assignedClients) ? user.assignedClients : [];

    const allowSalaries = canViewSalariesAndDividends(user);

    // Filter alerts to this user's authorized clients and exclude admin-only alerts for non-admins
    const userAlerts = allAlerts.filter(a => {
      if (!a.clientName) return false;
      if (!isAdminUser) {
        const aType = a.alertType || a.flagType || a.type || "";
        if (a.isAdminOnly || ADMIN_ONLY_ALERT_TYPES.has(aType)) return false;
        if (!allowSalaries && (aType === "salary_forecast_in_actual_month" || aType === "unlinked_commission_payee" || aType === "commission_payable_on_payment" || (aType === "stale_cash_recon_carryover" && (a.isSensitiveCategory || a.metadata?.isSensitiveCategory || ["salaries_adjustment", "dividends_adjustment"].includes(a.metadata?.targetRowKey))))) return false;
      }
      if (isGlobal) return true;
      return assignedList.some(assigned => matchesClientName(assigned, a.clientName));
    });

    const userClientNotes = openClientNotes.filter((n) => {
      if (!n.client_name) return false;
      if (!allowSalaries && n.visibility_scope === "restricted_salary") return false;
      if (isGlobal) return true;
      return assignedList.some((assigned) => matchesClientName(assigned, n.client_name));
    });

    // Requirement #1: If user has 0 alerts and 0 open client notes (and no admin system notice), skip completely
    const adminSystemNotice = isAdminUser ? precomputedStaleNotice : "";
    if (userAlerts.length === 0 && userClientNotes.length === 0 && !adminSystemNotice) {
      console.log(`  ⏭️ Skipped ${user.email}: 0 active alerts for assigned clients.`);
      results.skippedZeroAlerts.push(user.email);
      continue;
    }

    // Load yesterday's fingerprint set for day-over-day delta (fail-open)
    const emailHash = createHash("sha256").update(String(user.email || "").trim().toLowerCase()).digest("hex");
    const deltaRedisKey = `pulse:daily_digest_prev_fps:${emailHash}`;
    let prevFingerprints = new Set();
    try {
      const overrideMap = sheetsOrOptions && typeof sheetsOrOptions === "object" ? sheetsOrOptions.previousFingerprintsByEmail : null;
      if (overrideMap && overrideMap[user.email]) {
        prevFingerprints = new Set(overrideMap[user.email]);
      } else if (redisClient?.isOpen) {
        const cachedFps = await redisClient.get(deltaRedisKey);
        if (cachedFps) {
          const parsedFps = JSON.parse(cachedFps);
          if (Array.isArray(parsedFps)) prevFingerprints = new Set(parsedFps);
        }
      }
    } catch { }

    const deltaSummary = computeDigestDayOverDayDelta_(userAlerts, prevFingerprints);

    // Group alerts by client for the user's digest
    const clientMap = {};
    const ensureClientDigestEntry_ = (cName) => {
      if (!clientMap[cName]) {
        clientMap[cName] = {
          clientName: cName,
          totalClientAlerts: 0,
          actionRequiredCount: 0,
          financialCheckCount: 0,
          infoCount: 0,
          newTodayCount: 0,
          invoiceCount: 0,
          expenseCount: 0,
          crmCount: 0,
          proactiveCount: 0,
          taskCount: 0,
          clientNotesCount: 0,
          alerts: []
        };
      }
      return clientMap[cName];
    };

    for (const alert of userAlerts) {
      const cName = alert.clientName || "Unknown Client";
      const cm = ensureClientDigestEntry_(cName);
      cm.totalClientAlerts++;

      const priorityTier = getAlertPriorityTier(alert);
      if (priorityTier === "action_required") cm.actionRequiredCount++;
      else if (priorityTier === "financial_check") cm.financialCheckCount++;
      else cm.infoCount++;

      const fp = buildDigestStableFingerprint_(alert);
      const isNewToday = deltaSummary.isNewByFp.has(fp);
      if (isNewToday) cm.newTodayCount++;

      const bucket = classifyDigestAlertCategory(alert);
      if (bucket === "invoice") cm.invoiceCount++;
      else if (bucket === "expense") cm.expenseCount++;
      else if (bucket === "crm") cm.crmCount++;
      else if (bucket === "task") cm.taskCount++;
      else cm.proactiveCount++;

      const rawSummaryText = extractDigestAlertSummary(alert);
      const summaryText = isAdminUser ? rawSummaryText : sanitizeSpreadsheetTerms(stripRowInfo(rawSummaryText));
      if (summaryText) {
        cm.alerts.push({
          summary: summaryText,
          priorityTier,
          isNewToday,
        });
      }
    }

    for (const note of userClientNotes) {
      const cName = note.client_name || "Unknown Client";
      const cm = ensureClientDigestEntry_(cName);
      cm.totalClientAlerts++;
      cm.infoCount++;
      cm.clientNotesCount++;
      const label = sanitizeSpreadsheetTerms(note.entity_label || note.entity_type || "Note");
      const snippet = sanitizeSpreadsheetTerms(String(note.body || "").trim().slice(0, 90));
      cm.alerts.push({
        summary: `Client note (${label}): ${snippet}`,
        priorityTier: "info",
        isNewToday: false,
      });
    }

    const totalItems = userAlerts.length + userClientNotes.length;
    const clientSummaries = Object.values(clientMap)
      .map(cs => ({
        ...cs,
        alerts: [...(cs.alerts || [])].sort((a, b) => {
          const rankA = PRIORITY_SORT_RANK_[a.priorityTier] ?? 9;
          const rankB = PRIORITY_SORT_RANK_[b.priorityTier] ?? 9;
          if (rankA !== rankB) return rankA - rankB;
          if (Boolean(a.isNewToday) !== Boolean(b.isNewToday)) return a.isNewToday ? -1 : 1;
          return 0;
        }),
      }))
      .sort((a, b) => (b.actionRequiredCount - a.actionRequiredCount) || (b.totalClientAlerts - a.totalClientAlerts));

    const htmlBody = buildDigestHtml({
      user,
      formattedDate,
      totalAlerts: totalItems,
      clientSummaries,
      appUrl,
      systemNotice: adminSystemNotice,
      deltaSummary,
    });

    const baseAppUrl = String(appUrl || "").replace(/\/+$/, "");
    const deltaTextLine = deltaSummary.hasPreviousSnapshot
      ? `Since yesterday: ${deltaSummary.newTodayCount} new, ${deltaSummary.carriedOverCount} carried over.\n`
      : "";
    const textBody = `Hello ${user.name || "there"},\n\n` +
      (adminSystemNotice ? `System health notice: ${adminSystemNotice}\n\n` : "") +
      `Here is your Pulse Management Area daily summary for ${formattedDate}:\n` +
      `Total active alerts: ${totalItems} across ${clientSummaries.length} clients.\n` +
      deltaTextLine + "\n" +
      clientSummaries.map(cs => `• ${cs.clientName}: ${cs.totalClientAlerts} alert(s) -> ${baseAppUrl}/pma/alerts?client=${encodeURIComponent(cs.clientName)}`).join("\n") +
      `\n\nOpen PMA Alerts: ${baseAppUrl}/pma/alerts\n\n` +
      `To opt out of daily summaries, update your notification preferences in PMA > Settings.`;

    if (transporter) {
      try {
        await transporter.sendMail({
          from: `"Pulse" <${emailUser}>`,
          to: user.email,
          subject,
          text: textBody,
          html: htmlBody
        });
        if (redisClient?.isOpen) {
          try {
            await redisClient.set(deltaRedisKey, JSON.stringify(Array.from(deltaSummary.currentFingerprints)), { EX: 14 * 86400 });
          } catch { }
        }
        console.log(`  ✅ Daily digest sent to ${user.email} (${totalItems} alerts).`);
        results.sent.push({ email: user.email, alertsCount: totalItems });

        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          user: "Pulse System",
          action: "Daily Digest Sent",
          summary: `Daily alert digest sent to ${user.email} (${totalItems} alerts across ${clientSummaries.length} clients)`
        }).catch(() => { });

      } catch (sendErr) {
        console.error(`  ❌ Failed sending digest to ${user.email}:`, sendErr.message);
        results.errors.push({ email: user.email, error: sendErr.message });
      }
    } else {
      console.log(`  [SIMULATED] Would send daily digest to ${user.email} (${totalItems} alerts).`);
      results.sent.push({ email: user.email, alertsCount: totalItems, simulated: true });
    }
  }

  console.log(`📬 Daily Alerts Notifier finished: ${results.sent.length} sent, ${results.skippedZeroAlerts.length} skipped (zero alerts), ${results.errors.length} errors.\n`);
  return {
    success: true,
    sentCount: results.sent.length,
    skippedCount: results.skippedZeroAlerts.length,
    errors: results.errors,
    results
  };
}

/**
 * Seeds persisted Confirmed / Pipeline tab error notification flags from AutoUpdates!A2:CF100
 * if Supabase `amd_tab_error_notifications` does not exist yet.
 */
async function seedAmdTabErrorStateFromAcSheet_(sheets, acId) {
  const initialClients = {};
  if (!sheets || !acId) {
    return { clients: initialClients, updatedAt: new Date().toISOString() };
  }
  try {
    const resp = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: acId,
        range: "AutoUpdates!A2:CG100",
        valueRenderOption: "FORMATTED_VALUE",
      })
    );
    const rows = resp.data.values || [];
    const headerRow = rows[0] || [];
    const confStatIdxRaw = headerRow.findIndex((h) => String(h || "").trim().toLowerCase() === "errors - conf - notified?");
    const pipeStatIdxRaw = headerRow.findIndex((h) => String(h || "").trim().toLowerCase() === "errors - pipe - notified?");
    const idxConfStat = confStatIdxRaw !== -1 ? confStatIdxRaw : 82;
    const idxPipeStat = pipeStatIdxRaw !== -1 ? pipeStatIdxRaw : 83;

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] || [];
      const clientName = String(row[0] || "").trim();
      if (!clientName) continue;
      const confVal = String(row[idxConfStat] || "").trim() === "Notified" ? "Notified" : "";
      const pipeVal = String(row[idxPipeStat] || "").trim() === "Notified" ? "Notified" : "";
      initialClients[clientName] = { confirmed: confVal, pipeline: pipeVal };
    }
  } catch (err) {
    console.warn("[checkAndNotifyTabErrors] Non-fatal AC seed note:", err.message);
  }
  return {
    clients: initialClients,
    seededAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Checks each client's Confirmed and Pipeline ErrorCheck!B3:B4 status (100% verbatim equivalent
 * of legacy GAS `checkAMDErrors()`) and sends "[AMD] Errors present" when newly detected errors
 * appear, resetting "Notified" when resolved.
 */
export async function checkAndNotifyTabErrors({
  sheets: providedSheets = undefined,
  automationCommanderSheetId = undefined,
  recipientOverride = undefined,
  dryRunEmail = false,
  persistState = null,
} = {}) {
  const sb = getSupabaseAdmin();
  const sheets = providedSheets || (await getSheetsClient().catch(() => null));
  const acId = automationCommanderSheetId || getCanonicalAcSheetId();
  const shouldPersistState = persistState !== null ? Boolean(persistState) : !dryRunEmail;

  // 1. Load or seed notification state in Supabase system_config
  let notifState = null;
  if (sb) {
    try {
      const { data: cfgRow } = await sb
        .from("system_config")
        .select("value")
        .eq("key", "amd_tab_error_notifications")
        .maybeSingle();
      if (cfgRow?.value && typeof cfgRow.value === "object") {
        notifState = {
          ...cfgRow.value,
          clients: { ...(cfgRow.value.clients || {}) },
        };
      }
    } catch (err) {
      console.warn("[checkAndNotifyTabErrors] Failed reading amd_tab_error_notifications:", err.message);
    }
  }

  let stateNeedsSave = false;
  if (!notifState) {
    notifState = await seedAmdTabErrorStateFromAcSheet_(sheets, acId);
    stateNeedsSave = true;
  }

  // 2. Load active clients (Supabase primary, AC fallback)
  let clientList = [];
  if (sb) {
    try {
      const { data: dbClients, error } = await sb
        .from("clients")
        .select("id, client_name, status, metadata, client_sheet_id, master_sheet_id")
        .order("client_name", { ascending: true });
      if (!error && Array.isArray(dbClients) && dbClients.length > 0) {
        clientList = dbClients
          .filter((c) => {
            const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
            return c.client_name && st !== "inactive" && st !== "archived" && st !== "suspended";
          })
          .map((c) => ({
            clientId: c.id || null,
            clientName: String(c.client_name).trim(),
            clientMode: "supabase",
            clientSheetId: extractSheetIdFromUrl(c.client_sheet_id) || String(c.client_sheet_id || "").trim(),
            sheetBridgeMode: String(c?.metadata?.sheet_bridge_mode || "off").trim().toLowerCase(),
          }));
      }
    } catch (err) {
      console.warn("[checkAndNotifyTabErrors] Supabase clients load warning:", err.message);
    }
  }

  if (clientList.length === 0) {
    return { success: true, checked: 0, errorDetails: [], emailed: false };
  }

  // 3. Evaluate live SQL `pulse_jobs` dates/tokens + live bridged Client Google Sheets `ErrorCheck!B3:B4`
  const sqlJobErrorsByClientId = new Map();
  const sheetErrorsByClientName = new Map();
  const supaClients = clientList.filter((c) => c.clientMode === "supabase" && !isTestParityClient(c.clientName));
  const supaClientIds = supaClients.map((c) => c.clientId).filter(Boolean);

  if (sb && supaClientIds.length > 0) {
    try {
      const jobRows = await fetchAllRowsForHealth_(
        sb,
        "pulse_jobs",
        "id, client_id, tab_type, start_date, end_date, jc_start_date, jc_end_date, no_end_date",
        (q) => q.in("client_id", supaClientIds)
      );
      for (const j of jobRows) {
        if (!j?.client_id) continue;
        const tabKey = String(j.tab_type || "confirmed").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
        let hasTabError = false;
        for (const field of ["start_date", "end_date", "jc_start_date", "jc_end_date"]) {
          const val = String(j[field] ?? "").trim();
          if (!val) continue;
          if (/^#(REF!|ERROR!|NAME\?|VALUE!|NUM!|N\/A)/i.test(val) || /^1970-/.test(val) || !parseSheetDate(val)) {
            hasTabError = true;
            break;
          }
        }
        if (
          !hasTabError &&
          !j.no_end_date &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(j.start_date || "")) &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(j.end_date || "")) &&
          j.end_date < j.start_date
        ) {
          hasTabError = true;
        }
        if (hasTabError) {
          const prev = sqlJobErrorsByClientId.get(j.client_id) || { confirmed: false, pipeline: false };
          prev[tabKey] = true;
          sqlJobErrorsByClientId.set(j.client_id, prev);
        }
      }
    } catch (err) {
      console.warn("[checkAndNotifyTabErrors] Failed evaluating SQL pulse_jobs errors:", err.message);
    }
  }

  const bridgedSupaClients = supaClients.filter(
    (c) => c.sheetBridgeMode === "live" && c.clientSheetId && !isVirtualSupabaseSheetId(c.clientSheetId)
  );
  if (bridgedSupaClients.length > 0) {
    let rawSheets = null;
    try {
      ({ rawSheets } = getPrimaryRawGoogleClients());
    } catch (_) {
      rawSheets = null;
    }
    if (rawSheets) {
      await mapWithConcurrency(bridgedSupaClients, 4, async (client) => {
        try {
          const ecResp = await withRetry(() =>
            rawSheets.spreadsheets.values.get({
              spreadsheetId: client.clientSheetId,
              range: "ErrorCheck!B3:B4",
              valueRenderOption: "FORMATTED_VALUE",
            })
          );
          const vals = ecResp.data.values || [];
          sheetErrorsByClientName.set(client.clientName.toLowerCase(), {
            b3: String(vals[0]?.[0] ?? "").trim().toLowerCase(),
            b4: String(vals[1]?.[0] ?? "").trim().toLowerCase(),
            readOk: true,
          });
        } catch (err) {
          console.warn(`[checkAndNotifyTabErrors] Could not read live ErrorCheck!B3:B4 for ${client.clientName}: ${err.message}`);
        }
      });
    }
  }

  // 4. Inspect Confirmed & Pipeline error status per client
  const errorDetails = [];
  let checkedCount = 0;

  for (const client of clientList) {
    if (isTestParityClient(client.clientName)) continue;

    let b3 = "";
    let b4 = "";
    let readOk = false;

    if (client.clientMode === "supabase") {
      const sqlFlags = client.clientId ? sqlJobErrorsByClientId.get(client.clientId) : null;
      const sheetFlags = sheetErrorsByClientName.get(client.clientName.toLowerCase()) || null;
      if (client.clientId || sheetFlags?.readOk) {
        readOk = true;
        b3 = sqlFlags?.confirmed || sheetFlags?.b3 === "yes" ? "Yes" : "No";
        b4 = sqlFlags?.pipeline || sheetFlags?.b4 === "yes" ? "Yes" : "No";
      }
    }

    if (!readOk) continue;
    checkedCount++;

    const prevState = notifState.clients[client.clientName] || { confirmed: "", pipeline: "" };
    const nextState = { ...prevState };

    const confErr = String(b3 || "").trim().toLowerCase() === "yes";
    const confNotified = String(prevState.confirmed || "") === "Notified";

    if (confErr && !confNotified) {
      errorDetails.push(`${client.clientName}: Confirmed tab error`);
      nextState.confirmed = "Notified";
      stateNeedsSave = true;
    } else if (!confErr && confNotified) {
      nextState.confirmed = "";
      stateNeedsSave = true;
    }

    const pipeErr = String(b4 || "").trim().toLowerCase() === "yes";
    const pipeNotified = String(prevState.pipeline || "") === "Notified";

    if (pipeErr && !pipeNotified) {
      errorDetails.push(`${client.clientName}: Pipeline tab error`);
      nextState.pipeline = "Notified";
      stateNeedsSave = true;
    } else if (!pipeErr && pipeNotified) {
      nextState.pipeline = "";
      stateNeedsSave = true;
    }

    notifState.clients[client.clientName] = nextState;
  }

  // 5. Persist updated notification state in Supabase system_config
  if (sb && stateNeedsSave && shouldPersistState) {
    try {
      notifState.updatedAt = new Date().toISOString();
      const { error: stateErr } = await sb.from("system_config").upsert({
        key: "amd_tab_error_notifications",
        value: notifState,
        description: "Confirmed & Pipeline tab error notification tracking (replaces AutoUpdates!CE:CF)",
        updated_by: "System (Cron)",
      });
      if (stateErr) {
        console.warn("[checkAndNotifyTabErrors] Failed persisting amd_tab_error_notifications:", stateErr.message);
      }
    } catch (err) {
      console.warn("[checkAndNotifyTabErrors] Failed persisting amd_tab_error_notifications:", err.message);
    }
  }

  // 6. Send email if new errors were detected
  let emailed = false;
  if (errorDetails.length > 0) {
    const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
    const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
    const recipient = String(recipientOverride || process.env.DAILY_ALERTS_RECIPIENT || process.env.WATCHDOG_ALERT_EMAIL || "").trim();
    const subject = "[AMD] Errors present";
    const textBody = errorDetails.join("\n");

    if (!dryRunEmail && emailPass && recipient) {
      const transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });
      await transporter.sendMail({
        from: `"Pulse" <${emailUser}>`,
        to: recipient,
        subject,
        text: textBody,
      });
      emailed = true;
      console.log(`🚨 [AMD Errors] Sent "${subject}" to ${recipient}: ${errorDetails.join("; ")}`);
      await logPmaActivity(sheets, {
        automationCommanderSheetId: acId,
        user: "Pulse System",
        action: "AMD Tab Error Alert Sent",
        summary: `${subject}: ${errorDetails.join("; ")}`,
      }).catch(() => { });
    } else {
      console.warn(`⚠️ [AMD Errors] ${dryRunEmail ? "Dry-run" : !recipient ? "DAILY_ALERTS_RECIPIENT / WATCHDOG_ALERT_EMAIL not set" : "PMA_EMAIL_APP_PASSWORD not set"}. ${recipient ? `Would send to ${recipient}: ` : ""}${errorDetails.join("; ")}`);
    }
  }

  return {
    success: true,
    checked: checkedCount,
    errorDetails,
    emailed,
    wouldEmail: errorDetails.length > 0,
  };
}

function formatParityCellSnippet_(val) {
  if (val === undefined || val === null || val === "") return "blank";
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(Math.round(val * 100) / 100);
  }
  if (typeof val === "object") {
    try {
      const s = JSON.stringify(val);
      return s.length > 80 ? `${s.slice(0, 77)}...` : s;
    } catch {
      return String(val);
    }
  }
  const s = String(val);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

export function normalizeRelationalDbDiff_(suiteLabel, d = {}) {
  const tabSuffix = d.tabName || d.tab || "";
  const cellCoord =
    d.cellKey ||
    d.cell ||
    (Number.isInteger(d.r0) && Number.isInteger(d.c0) ? `R${d.r0 + 1}C${d.c0 + 1}` : d.kind || d.rowLabel || "table");
  const rawExpected = d.expected !== undefined ? d.expected : d.sheetValue;
  const rawActual = d.actual !== undefined ? d.actual : d.supabaseValue;
  return {
    tab: `${suiteLabel}${tabSuffix ? ` (${tabSuffix})` : ""}`,
    cell: cellCoord,
    rowLabel: d.rowLabel || (d.kind ? `${d.kind} (${cellCoord})` : cellCoord),
    colLabel: d.colLabel || "Grid vs DB",
    sheetValue: formatParityCellSnippet_(rawExpected),
    supabaseValue: formatParityCellSnippet_(rawActual),
  };
}

function normalizeRelationalReadDiff_(suiteLabel, d = {}) {
  const pathStr = String(d.path || "$");
  const shortPath = pathStr.length > 56 ? `${pathStr.slice(0, 53)}...` : pathStr;
  return {
    tab: suiteLabel,
    cell: shortPath,
    rowLabel: shortPath,
    colLabel: "Grid vs Relational API",
    sheetValue: formatParityCellSnippet_(d.expected),
    supabaseValue: formatParityCellSnippet_(d.actual),
  };
}

function indexSuiteResultsByClient_(suiteReport) {
  const map = new Map();
  for (const r of suiteReport?.results || []) {
    if (r?.clientName) map.set(r.clientName, r);
  }
  return map;
}

async function fetchAllRowsForHealth_(sb, tableName, selectCols, filterFn = null) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(tableName).select(selectCols).order("id", { ascending: true }).range(from, from + 999);
    if (typeof filterFn === "function") q = filterFn(q);
    const { data, error } = await q;
    if (error) throw new Error(`${tableName} health query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function runSuiteSafe_(label, suiteFailures, fn) {
  try {
    const res = await fn();
    if (res && typeof res === "object") return res;
    return { results: [] };
  } catch (err) {
    const msg = err?.message || String(err);
    suiteFailures.push({ label, error: msg });
    console.warn(`[checkAndNotifyClientParity] Verifier suite "${label}" threw:`, msg);
    return { results: [], suiteError: msg };
  }
}

/**
 * Evaluates 24h `pulse_execution_logs` for 2 consecutive failures per client/function
 * (partitioning `healStaleAutomatorLocks_` by sequence key so CRM/Invoice/Expense timeouts
 * never combine or mask each other) and suppresses already-recovered failures whose
 * affected sequence(s) subsequently completed cleanly.
 */
export function filterActiveConsecutiveSyncFailures_({
  execLogs = [],
  activeById = null,
  activeByName = null,
  nowMs = Date.now(),
  lookbackMs = 24 * 3600 * 1000,
} = {}) {
  const inWindow = [];
  const logsByClient = new Map();

  for (const l of Array.isArray(execLogs) ? execLogs : []) {
    if (!l || typeof l !== "object") continue;
    const rawName = String(l.client_name || "").trim();
    let canonicalName = rawName;
    if (activeById || activeByName) {
      const cl =
        (l.client_id && activeById?.get?.(l.client_id)) ||
        (rawName && activeByName?.get?.(rawName.toLowerCase()));
      if (!cl?.client_name) continue;
      canonicalName = String(cl.client_name).trim();
    }
    if (!canonicalName || isTestParityClient(canonicalName)) continue;

    const execMs = new Date(l.executed_at || 0).getTime();
    if (!Number.isFinite(execMs) || nowMs - execMs > lookbackMs) continue;

    const normLog = { ...l, client_name: canonicalName, _execMs: execMs };
    inWindow.push(normLog);
    const clientKey = canonicalName.toLowerCase();
    if (!logsByClient.has(clientKey)) logsByClient.set(clientKey, []);
    logsByClient.get(clientKey).push(normLog);
  }

  inWindow.sort((a, b) => b._execMs - a._execMs);
  const logsByBucket = new Map();
  for (const l of inWindow) {
    const fnName = String(l.function_name || "sync").trim();
    const fnLower = fnName.toLowerCase();
    const bucketSuffix =
      fnLower === "healstaleautomatorlocks_"
        ? `healStaleAutomatorLocks_::${extractHealTimeoutSeq_(l.summary) || "generic"}`
        : fnName;
    const key = `${l.client_name.toLowerCase()}::${bucketSuffix}`;
    if (!logsByBucket.has(key)) {
      logsByBucket.set(key, { clientName: l.client_name, fnName, entries: [] });
    }
    const grp = logsByBucket.get(key);
    if (grp.entries.length < 2) grp.entries.push(l);
  }

  const active = [];
  for (const grp of logsByBucket.values()) {
    if (grp.entries.length === 2 && grp.entries.every((e) => /fail|error/i.test(String(e.status || "")))) {
      const clientLogs = logsByClient.get(grp.clientName.toLowerCase()) || [];
      if (isExecFailureRecoveredBySubsequentRuns_(grp.entries[0], clientLogs)) {
        continue;
      }
      active.push({
        clientName: grp.clientName,
        issue: {
          tab: "Native sync",
          cell: grp.fnName,
          rowLabel: `${grp.fnName} consecutive failures`,
          colLabel: "Execution log",
          sheetValue: "Completed",
          supabaseValue: formatParityCellSnippet_(grp.entries[0]?.summary || grp.entries[0]?.status || "Failed"),
        },
      });
    }
  }
  return active;
}

export async function collectZeroGridHealthAndMetrics_(sb, activeClients = [], suiteFailures = [], { phase7aReady = false } = {}) {
  const perClientMetrics = new Map();
  const perClientIssues = new Map();
  const platformIssues = [];

  for (const sErr of suiteFailures) {
    platformIssues.push({
      tab: "Verifier suite error",
      cell: sErr.label,
      rowLabel: sErr.label,
      colLabel: "Suite execution",
      sheetValue: "Passed",
      supabaseValue: `Error: ${sErr.error}`,
    });
  }

  if (!sb) {
    return { perClientMetrics, perClientIssues, platformIssues };
  }

  const activeById = new Map();
  const activeByName = new Map();
  for (const c of activeClients || []) {
    if (!c?.id || !c?.client_name) continue;
    activeById.set(c.id, c);
    activeByName.set(String(c.client_name).trim().toLowerCase(), c);
    perClientMetrics.set(c.client_name, {
      outgoingsNotesCount: 0,
      confirmedNotesCount: 0,
      contractorEntriesCount: 0,
      confirmedJobsCount: 0,
      dirDiscrepancies: 0,
      invDiscrepancies: 0,
    });
  }

  const pushClientIssue = (clientName, issue) => {
    if (!perClientIssues.has(clientName)) perClientIssues.set(clientName, []);
    perClientIssues.get(clientName).push(issue);
  };

  const allClientIds = (activeClients || [])
    .filter((c) => c?.id)
    .map((c) => c.id);

  try {
    const [
      schedRes,
      execLogsRes,
      intRes,
      cronCfgRes,
      snapshotsRes,
    ] = await Promise.all([
      sb.from("sync_schedules").select("client_name, flags"),
      sb
        .from("pulse_execution_logs")
        .select("client_id, client_name, function_name, status, executed_at, summary")
        .order("executed_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(400),
      sb.from("tenant_integrations").select("client_id, tool, status"),
      sb
        .from("system_config")
        .select("key, value")
        .in("key", ["supabase_cron_clock", ALERTS_BURNIN_TELEMETRY_KEY, "daily_log_retention_state"]),
      listClientSnapshots().catch((err) => ({ error: err?.message || "Failed listing snapshots", snapshots: [] })),
    ]);

    for (const [tblName, res] of [
      ["sync_schedules", schedRes],
      ["pulse_execution_logs", execLogsRes],
      ["tenant_integrations", intRes],
      ["system_config", cronCfgRes],
    ]) {
      if (res?.error) {
        throw new Error(`${tblName} health query failed: ${res.error.message || res.error}`);
      }
    }

    const countNotes_ = (r) => {
      const cn = r?.cell_notes && typeof r.cell_notes === "object" ? r.cell_notes : {};
      const fn = r?.field_notes && typeof r.field_notes === "object" ? r.field_notes : {};
      const cnCnt = Object.keys(cn).filter((k) => String(cn[k] ?? "").trim() !== "").length;
      const fnCnt = Object.keys(fn).filter((k) => String(fn[k] ?? "").trim() !== "").length;
      return Math.max(cnCnt, fnCnt);
    };

    // Stream heavy JSONB tables in bounded 10-client chunks so peak RAM stays flat at 10x fleet scale
    const CLIENT_CHUNK_SIZE = 10;
    for (let cIdx = 0; cIdx < allClientIds.length; cIdx += CLIENT_CHUNK_SIZE) {
      const chunkIds = allClientIds.slice(cIdx, cIdx + CLIENT_CHUNK_SIZE);
      const [outgRows, contrRows, jobRows, confInvRows, confExpRows, discMetaRes] = await Promise.all([
        fetchAllRowsForHealth_(sb, "pulse_outgoing_items", "client_id, cell_notes, field_notes", (q) =>
          q.in("client_id", chunkIds)
        ),
        fetchAllRowsForHealth_(sb, "pulse_contractor_entries", "client_id", (q) => q.in("client_id", chunkIds)),
        fetchAllRowsForHealth_(sb, "pulse_jobs", "id, client_id, cell_notes, field_notes", (q) =>
          q.in("client_id", chunkIds).eq("tab_type", "confirmed")
        ),
        fetchAllRowsForHealth_(sb, "pulse_job_invoices", "client_id, job_id, cell_notes, field_notes", (q) =>
          q.in("client_id", chunkIds)
        ),
        fetchAllRowsForHealth_(sb, "pulse_job_expenses", "client_id, job_id, cell_notes, field_notes", (q) =>
          q.in("client_id", chunkIds)
        ),
        fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_discrepancies")
            .select("client_id, domain, app_snapshot")
            .in("client_id", chunkIds)
            .eq("side", "meta")
            .in("domain", ["dir", "inv"])
            .order("id", { ascending: true })
            .range(from, to)
        ),
      ]);
      if (discMetaRes?.error) {
        throw new Error(`pulse_discrepancies health query failed: ${discMetaRes.error.message || discMetaRes.error}`);
      }

      for (const r of outgRows || []) {
        const cl = activeById.get(r.client_id);
        if (!cl) continue;
        perClientMetrics.get(cl.client_name).outgoingsNotesCount += countNotes_(r);
      }

      const confirmedJobIds = new Set();
      for (const r of jobRows || []) {
        const cl = activeById.get(r.client_id);
        if (!cl) continue;
        perClientMetrics.get(cl.client_name).confirmedJobsCount += 1;
        if (r.id) confirmedJobIds.add(r.id);
        perClientMetrics.get(cl.client_name).confirmedNotesCount += countNotes_(r);
      }
      for (const r of [...(confInvRows || []), ...(confExpRows || [])]) {
        const cl = activeById.get(r.client_id);
        if (!cl || !r.job_id || !confirmedJobIds.has(r.job_id)) continue;
        perClientMetrics.get(cl.client_name).confirmedNotesCount += countNotes_(r);
      }

      for (const r of contrRows || []) {
        const cl = activeById.get(r.client_id);
        if (!cl) continue;
        perClientMetrics.get(cl.client_name).contractorEntriesCount += 1;
      }

      for (const r of discMetaRes?.data || []) {
        const cl = activeById.get(r.client_id);
        if (!cl) continue;
        const m = perClientMetrics.get(cl.client_name);
        const snap = r.app_snapshot && typeof r.app_snapshot === "object" ? r.app_snapshot : {};
        if (r.domain === "dir" && snap.dirDiscrepancyCount !== undefined) {
          m.dirDiscrepancies = Number(snap.dirDiscrepancyCount) || 0;
        } else if (r.domain === "inv" && snap.invDiscrepancyCount !== undefined) {
          m.invDiscrepancies = Number(snap.invDiscrepancyCount) || 0;
        }
      }
    }

    const nowMs = Date.now();

    // Stuck sync_schedules (> 45 min)
    for (const s of schedRes.data || []) {
      const cl = activeByName.get(String(s.client_name || "").trim().toLowerCase());
      if (!cl) continue;
      const inFlightSince = s.flags?.in_flight_since;
      if (inFlightSince) {
        const ts = new Date(inFlightSince).getTime();
        const ageMins = Number.isFinite(ts) ? Math.round((nowMs - ts) / 60000) : null;
        if (ageMins !== null && ageMins > 45) {
          pushClientIssue(cl.client_name, {
            tab: "Sync scheduler",
            cell: "in_flight_since",
            rowLabel: "Stuck in-flight sync",
            colLabel: "Schedule lock",
            sheetValue: "<= 45 min",
            supabaseValue: `Stuck ${ageMins} min`,
          });
        }
      }
      const seqLocks = readSequenceLocksFromFlags(s.flags);
      const maxSeqLockAgeMs = SEQUENCE_LOCK_FORCE_CLEAR_MS + 5 * 60 * 1000;
      for (const domain of ["invoice", "outgoings", "expense", "crm"]) {
        const slot = seqLocks?.[domain];
        if (!slot?.locked) continue;
        const lockedMs = parseSequenceLockTimestampMs(slot.locked_at);
        if (!Number.isFinite(lockedMs) || nowMs - lockedMs > maxSeqLockAgeMs) {
          const ageDesc = Number.isFinite(lockedMs)
            ? `Stuck ${Math.max(0, Math.round((nowMs - lockedMs) / 60000))} min`
            : "Locked with invalid timestamp";
          pushClientIssue(cl.client_name, {
            tab: "Sync scheduler",
            cell: `sequence_locks.${domain}`,
            rowLabel: `Stuck ${domain} sequence lock`,
            colLabel: "Sequence lock",
            sheetValue: "<= 35 min",
            supabaseValue: ageDesc,
          });
        }
      }
    }

    // Repeated recent execution log failures (2 consecutive failures within 24h per client+function, auto-recovering resolved sequences)
    const activeConsecutiveSyncFailures = filterActiveConsecutiveSyncFailures_({
      execLogs: execLogsRes.data || [],
      activeById,
      activeByName,
      nowMs,
    });
    for (const item of activeConsecutiveSyncFailures) {
      pushClientIssue(item.clientName, item.issue);
    }

    // Integration auth / token health (skip setup-mode clients whose tokens may still be onboarding)
    for (const ti of intRes.data || []) {
      const cl = activeById.get(ti.client_id);
      if (!cl || cl?.metadata?.setupMode === true) continue;
      const st = String(ti.status || "").trim().toLowerCase();
      if (st === "error" || st === "expired" || st === "revoked" || st === "reauth_required" || st === "reconnect_required") {
        pushClientIssue(cl.client_name, {
          tab: "Integration auth",
          cell: ti.tool || "integration",
          rowLabel: `${ti.tool || "Integration"} connection status`,
          colLabel: "Token vault",
          sheetValue: "connected",
          supabaseValue: st,
        });
      }
    }

    // Platform cron clock freshness (> 75 min)
    const sysCfgByKey = new Map();
    if (Array.isArray(cronCfgRes?.data)) {
      for (const r of cronCfgRes.data) {
        if (r?.key) sysCfgByKey.set(r.key, r.value);
      }
    } else if (cronCfgRes?.data?.value) {
      sysCfgByKey.set("supabase_cron_clock", cronCfgRes.data.value);
    }
    const lastCronAt = sysCfgByKey.get("supabase_cron_clock")?.lastWebhookReceivedAt;
    const lastCronMs = lastCronAt ? new Date(lastCronAt).getTime() : NaN;
    if (!Number.isFinite(lastCronMs) || nowMs - lastCronMs > 75 * 60000) {
      const ageDesc = Number.isFinite(lastCronMs)
        ? `${Math.round((nowMs - lastCronMs) / 60000)} min ago`
        : "missing";
      platformIssues.push({
        tab: "Cron clock",
        cell: "supabase_cron_clock",
        rowLabel: "Last 30-minute cron webhook",
        colLabel: "Scheduler",
        sheetValue: "<= 75 min ago",
        supabaseValue: ageDesc,
      });
    }

    // Relational pulse_alerts shadow parity & freshness
    const alertsBurnInVal = sysCfgByKey.get(ALERTS_BURNIN_TELEMETRY_KEY) || null;
    if (alertsBurnInVal && Number(alertsBurnInVal.shadowClientsChecked || 0) > 0) {
      const lastAlertsMs = alertsBurnInVal.lastRunAt ? Date.parse(String(alertsBurnInVal.lastRunAt)) : NaN;
      if (alertsBurnInVal.lastRunStatus === "mismatch") {
        const rawMismatches = Array.isArray(alertsBurnInVal.lastMismatches) ? alertsBurnInVal.lastMismatches : [];
        const prodMismatches = rawMismatches.filter((m) => !isTestParityClient(m?.clientName));
        if (!(rawMismatches.length > 0 && prodMismatches.length === 0)) {
          const fallbackCount =
            Number(alertsBurnInVal.lastRunMismatchesCount || 0) +
              Number(alertsBurnInVal.lastRunErrorsCount || 0) ||
            1;
          const failedAlertsCount = prodMismatches.length > 0 ? prodMismatches.length : fallbackCount;
          platformIssues.push({
            tab: "Alerts parity",
            cell: ALERTS_BURNIN_TELEMETRY_KEY,
            rowLabel: "Relational pulse_alerts shadow parity",
            colLabel: "Alerts watchdog",
            sheetValue: "0 mismatches",
            supabaseValue: `${failedAlertsCount} client issue(s)`,
          });
        }
      } else if (!Number.isFinite(lastAlertsMs) || nowMs - lastAlertsMs > 6 * 3600 * 1000) {
        const ageDesc = Number.isFinite(lastAlertsMs)
          ? `${Math.round((nowMs - lastAlertsMs) / 3600000)}h ago`
          : "missing";
        platformIssues.push({
          tab: "Alerts parity",
          cell: ALERTS_BURNIN_TELEMETRY_KEY,
          rowLabel: "Relational pulse_alerts shadow parity",
          colLabel: "Alerts watchdog",
          sheetValue: "<= 6h ago",
          supabaseValue: ageDesc,
        });
      }
    }

    // Daily log and alerts retention sweep freshness (> 36h)
    const retentionStateVal = sysCfgByKey.get("daily_log_retention_state") || null;
    if (retentionStateVal?.lastRunAt) {
      const lastRetMs = Date.parse(String(retentionStateVal.lastRunAt));
      if (Number.isFinite(lastRetMs) && nowMs - lastRetMs > 36 * 3600 * 1000) {
        platformIssues.push({
          tab: "Retention sweep",
          cell: "daily_log_retention_state",
          rowLabel: "Daily alerts and log retention sweep",
          colLabel: "Housekeeping",
          sheetValue: "<= 36h ago",
          supabaseValue: `${Math.round((nowMs - lastRetMs) / 3600000)}h ago`,
        });
      }
    }

    // Daily automated backup sweep freshness (> 30 hours)
    const latestDailyAuto = (snapshotsRes?.snapshots || []).find((s) => s.triggerType === "daily_auto");
    const lastAutoMs = latestDailyAuto?.createdAt ? new Date(latestDailyAuto.createdAt).getTime() : NaN;
    if (!Number.isFinite(lastAutoMs) || nowMs - lastAutoMs > 30 * 3600 * 1000) {
      const ageDesc = Number.isFinite(lastAutoMs)
        ? `${Math.round((nowMs - lastAutoMs) / 3600000)}h ago`
        : (snapshotsRes && "error" in snapshotsRes ? snapshotsRes.error : null) || "missing";
      platformIssues.push({
        tab: "Backup health",
        cell: "daily_auto",
        rowLabel: "Latest daily Format v2 snapshot",
        colLabel: "Supabase Storage",
        sheetValue: "<= 30h ago",
        supabaseValue: ageDesc,
      });
    }
  } catch (healthErr) {
    perClientMetrics.clear();
    perClientIssues.clear();
    platformIssues.push({
      tab: "Health telemetry",
      cell: "collector",
      rowLabel: "Health metrics collection error",
      colLabel: "Telemetry",
      sheetValue: "OK",
      supabaseValue: healthErr.message,
    });
  }

  return { perClientMetrics, perClientIssues, platformIssues };
}

export function selectDateRolledMasterComparisonClients({
  activeClients = [],
  compRows = [],
  discMetaRows = [],
  todayUtcPrefix = new Date().toISOString().slice(0, 10),
  phase7aReady = false,
  currentSystemVersion = "",
} = {}) {
  const cleanCurrentVersion = String(currentSystemVersion || "").trim();
  const compByClient = new Map();
  for (const row of compRows || []) {
    if (!row?.client_id) continue;
    let map = compByClient.get(row.client_id);
    if (!map) {
      map = new Map();
      compByClient.set(row.client_id, map);
    }
    map.set(row.comparison_type, String(row.updated_at || ""));
  }

  const discByClient = new Map();
  const staleVersionClients = new Set();
  for (const row of discMetaRows || []) {
    if (!row?.client_id) continue;
    const prev = discByClient.get(row.client_id);
    const ts = String(row.computed_at || "");
    if (!prev || (ts && ts < prev)) {
      discByClient.set(row.client_id, ts);
    }
    if (cleanCurrentVersion) {
      const rowVersion = String(row?.app_snapshot?.systemVersion || "").trim();
      if (rowVersion !== cleanCurrentVersion) {
        staleVersionClients.add(row.client_id);
      }
    }
  }

  const stale = [];
  for (const cl of activeClients || []) {
    const mode = "native";
    const compExec = "relational";
    if (compExec === "relational" && phase7aReady) {
      const oldestDisc = discByClient.get(cl.id) || "";
      if (
        !oldestDisc ||
        oldestDisc.slice(0, 10) < todayUtcPrefix ||
        (cleanCurrentVersion && staleVersionClients.has(cl.id))
      ) {
        stale.push(cl);
      }
      continue;
    }
    const cMap = compByClient.get(cl.id);
    if (!cMap || cMap.size === 0) {
      if (mode === "native" || Boolean(cl?.metadata?.native_master_comp_state?.lastBackfilledAt)) {
        stale.push(cl);
      }
      continue;
    }
    let needsRefresh = mode === "native" && (
      !cMap.has("inv_comp") || !cMap.has("dir_comp") || !cMap.has("crm_comp")
    );
    if (!needsRefresh) {
      for (const ts of cMap.values()) {
        if (!ts || ts.slice(0, 10) < todayUtcPrefix) {
          needsRefresh = true;
          break;
        }
      }
    }
    if (needsRefresh) stale.push(cl);
  }
  return stale;
}

export function selectDateRolledClientFinancials({
  activeClients = [],
  finUpdatedRows = [],
  todayUtcPrefix = new Date().toISOString().slice(0, 10),
} = {}) {
  const latestFinByClient = new Map();
  for (const row of finUpdatedRows || []) {
    if (!row?.client_id) continue;
    const prev = latestFinByClient.get(row.client_id) || "";
    const ts = String(row.updated_at || "");
    if (ts && (!prev || ts > prev)) {
      latestFinByClient.set(row.client_id, ts);
    }
  }

  const stale = [];
  for (const cl of activeClients || []) {
    const latestTs = latestFinByClient.get(cl.id) || "";
    if (!latestTs || latestTs.slice(0, 10) < todayUtcPrefix) {
      stale.push(cl);
    }
  }
  return stale;
}

export async function runParityMonitorWorkerSuite({
  suiteGroup = undefined,
  clientNames = null,
  hasUnretiredClients = false,
  healStaleSheetRecalc = false,
  phaseFlags = {},
} = {}) {
  const ALLOWED_GROUPS = new Set(["client_calc_part", "bridged_and_health", "relational_and_master"]);
  if (!ALLOWED_GROUPS.has(suiteGroup)) {
    throw new Error(`Invalid parity worker suiteGroup: ${String(suiteGroup)}`);
  }

  const suiteFailures = [];
  const noopSuite = Promise.resolve({ results: [] });
  /** @type {Record<string, any>} */
  const _phaseFlags = phaseFlags || {};
  const {
    phase4Ready = false,
    phase4ReconReady = false,
    phase5FinReady = false,
    phase6Ready = false,
    phase6cReady = false,
    phase6dReady = false,
    phase7aReady = false,
    pulseAlertsReady = false,
    skipPhase12StageAudits = false,
  } = _phaseFlags;

  if (suiteGroup === "client_calc_part") {
    return { suiteGroup, suiteFailures, report: { results: [] } };
  }

  if (suiteGroup === "bridged_and_health") {
    const sb = getSupabaseAdmin();
    const clientsRes = sb
      ? await sb
        .from("clients")
        .select("id, client_name, status, recon_sheet_id, master_sheet_id, client_sheet_id, metadata")
        .order("client_name", { ascending: true })
      : { data: [] };
    const activeClients = (clientsRes?.data || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c) && c?.metadata?.setupMode !== true);
    const [sheetReport, zeroGridHealth] = await Promise.all([
      runSuiteSafe_("Bridged & headline parity", suiteFailures, () =>
        verifyBridgedClientsParity({
          includePureSupabase: true,
          settleOnMismatch: true,
          healStaleSheetRecalc: Boolean(healStaleSheetRecalc),
          skipRelationalSummary: true,
        })
      ),
      collectZeroGridHealthAndMetrics_(sb, activeClients, suiteFailures, { phase7aReady }),
    ]);
    return {
      suiteGroup,
      suiteFailures,
      sheetReport,
      zeroGridHealth: {
        perClientMetrics:
          zeroGridHealth?.perClientMetrics instanceof Map
            ? Object.fromEntries(zeroGridHealth.perClientMetrics)
            : (zeroGridHealth?.perClientMetrics || {}),
        perClientIssues:
          zeroGridHealth?.perClientIssues instanceof Map
            ? Object.fromEntries(zeroGridHealth.perClientIssues)
            : (zeroGridHealth?.perClientIssues || {}),
        platformIssues: Array.isArray(zeroGridHealth?.platformIssues) ? zeroGridHealth.platformIssues : [],
      },
    };
  }

  // "relational_and_master": run Wave 1 (Master/Recon/Comp/Phase 7A) then Wave 2 (Connectors/Sync/Invariants/Unretired)
  const [masterDbRep, reconDbRep, natMasterRep, phase7aDiscRep] = await Promise.all([
    phase4Ready
      ? runSuiteSafe_("Master DB", suiteFailures, () =>
        verifyRelationalMasterParity({ source: "db", onlyIngestionEnabled: true, onlyActive: true })
      )
      : noopSuite,
    phase4ReconReady
      ? runSuiteSafe_("Recon DB", suiteFailures, () =>
        verifyRelationalReconParity({ source: "db", onlyReconEnabled: true, onlyActive: true })
      )
      : noopSuite,
    phase6Ready
      ? runSuiteSafe_("Native master comp", suiteFailures, () =>
        verifyNativeMasterComparisonParity({
          source: "db",
          onlyActiveOrShadow: true,
          onlyActive: true,
          skipPhase7aTabs: phase7aReady,
        })
      )
      : noopSuite,
    phase7aReady
      ? runSuiteSafe_("Phase 7A discrepancies", suiteFailures, () =>
        verifyRelationalDiscrepanciesParity({ onlyActive: true, onlyActiveOrShadow: true })
      )
      : noopSuite,
  ]);

  const [
    natConnRep,
    natSyncRep,
    invariantsRep,
    alertsParityRep,
    typedMetaRep,
    jobsFkRep,
    stage4InputsBudgetRep,
    stage5MasterAutoRep,
    stage6ReconRep,
    stage7EomSetupRep,
    stage8BridgeFirewallRep,
    jobsDbRep,
    inputsDbRep,
    jobsReadRep,
    inputsReadRep,
    masterReadRep,
    reconReadRep,
    finDbRep,
    finReadRep,
  ] = await Promise.all([
    Promise.resolve(noopSuite),
    phase6dReady
      ? runSuiteSafe_("Native sync & logs", suiteFailures, () =>
        verifyNativeSyncStateParity({ onlyActiveOrShadow: true, onlyActive: true })
      )
      : noopSuite,
    runSuiteSafe_("Accounting invariants", suiteFailures, () =>
      verifyRelationalAccountingInvariants({ onlyActive: true })
    ),
    pulseAlertsReady
      ? runSuiteSafe_("Relational alerts", suiteFailures, async () => {
        const r = await verifyRelationalAlertsParity({ onlyActive: true });
        return r?.parityReport || { results: [] };
      })
      : noopSuite,
    skipPhase12StageAudits
      ? noopSuite
      : runSuiteSafe_("Typed metadata & bank balances", suiteFailures, async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return { results: [] };
      const { data: clRows } = await sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true });
      const act = (clRows || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));
      const normMap = new Map(
        act.map((c) => [String(c.client_name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_"), c])
      );
      const [{ data: cfgRows }, { data: balRows }] = await Promise.all([
        sb.from("system_config").select("key, value").like("key", "cash_bank_breakdowns:%").limit(200),
        fetchAllPagedRows((from, to) =>
          sb.from("pulse_cash_bank_balances").select("client_id, period_ym, total_balance").order("id", { ascending: true }).range(from, to)
        ),
      ]);
      const balByKey = new Map((balRows || []).map((r) => [`${r.client_id}::${r.period_ym}`, Number(r.total_balance)]));
      const missingByClient = new Map();
      for (const cfg of cfgRows || []) {
        const suffix = String(cfg?.key || "").slice("cash_bank_breakdowns:".length);
        const cl = normMap.get(suffix);
        if (!cl?.id) continue;
        const months = cfg?.value?.months && typeof cfg.value.months === "object" ? cfg.value.months : {};
        for (const [ym, entry] of Object.entries(months)) {
          if (!/^\d{4}-\d{2}$/.test(ym) || !Array.isArray(entry?.accounts) || entry.accounts.length === 0) continue;
          if (!balByKey.has(`${cl.id}::${ym}`)) {
            if (!missingByClient.has(cl.client_name)) missingByClient.set(cl.client_name, []);
            missingByClient.get(cl.client_name).push({
              tab: "pulse_cash_bank_balances",
              cell: ym,
              field: "total_balance",
              expected: Number(entry.total) || 0,
              actual: "missing",
            });
          }
        }
      }
      return {
        results: act.map((c) => {
          const diffs = missingByClient.get(c.client_name) || [];
          return {
            clientName: c.client_name,
            matched: diffs.length === 0,
            mismatchCount: diffs.length,
            totalMismatchCount: diffs.length,
            sampleMismatches: diffs.slice(0, 5),
          };
        }),
      };
    }),
    skipPhase12StageAudits
      ? noopSuite
      : runSuiteSafe_("Jobs & retainers FK integrity", suiteFailures, async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return { results: [] };
      const fetchAll_ = async (table, cols) => {
        const out = [];
        for (let from = 0; ; from += 1000) {
          const { data, error } = await sb.from(table).select(cols).order("id", { ascending: true }).range(from, from + 999);
          if (error) throw error;
          if (!data || data.length === 0) break;
          out.push(...data);
          if (data.length < 1000) break;
        }
        return out;
      };
      const [{ data: clRows }, allJobs, allSeries, allInvs, allExps, allPeriods] = await Promise.all([
        sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true }),
        fetchAll_("pulse_jobs", "id, client_id, retainer_series_id"),
        fetchAll_("pulse_retainer_series", "id, client_id"),
        fetchAll_("pulse_job_invoices", "id, client_id, job_id"),
        fetchAll_("pulse_job_expenses", "id, client_id, job_id"),
        fetchAll_("pulse_retainer_periods", "id, client_id, job_id, retainer_series_id"),
      ]);
      const act = (clRows || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));
      const jobIdsByClient = new Map();
      const seriesIdsByClient = new Map();
      for (const j of allJobs) {
        if (!jobIdsByClient.has(j.client_id)) jobIdsByClient.set(j.client_id, new Set());
        jobIdsByClient.get(j.client_id).add(j.id);
      }
      for (const s of allSeries) {
        if (!seriesIdsByClient.has(s.client_id)) seriesIdsByClient.set(s.client_id, new Set());
        seriesIdsByClient.get(s.client_id).add(s.id);
      }
      const diffsByClient = new Map();
      const pushDiff_ = (cid, tab, cell, field) => {
        if (!diffsByClient.has(cid)) diffsByClient.set(cid, []);
        diffsByClient.get(cid).push({ tab, cell, field, expected: "valid FK", actual: "orphan/missing" });
      };
      for (const inv of allInvs) {
        if (!inv.job_id || !jobIdsByClient.get(inv.client_id)?.has(inv.job_id)) pushDiff_(inv.client_id, "pulse_job_invoices", inv.id, "job_id");
      }
      for (const exp of allExps) {
        if (!exp.job_id || !jobIdsByClient.get(exp.client_id)?.has(exp.job_id)) pushDiff_(exp.client_id, "pulse_job_expenses", exp.id, "job_id");
      }
      for (const p of allPeriods) {
        if (!p.job_id || !jobIdsByClient.get(p.client_id)?.has(p.job_id)) pushDiff_(p.client_id, "pulse_retainer_periods", p.id, "job_id");
        if (p.retainer_series_id && !seriesIdsByClient.get(p.client_id)?.has(p.retainer_series_id)) pushDiff_(p.client_id, "pulse_retainer_periods", p.id, "retainer_series_id");
      }
      for (const j of allJobs) {
        if (j.retainer_series_id && !seriesIdsByClient.get(j.client_id)?.has(j.retainer_series_id)) pushDiff_(j.client_id, "pulse_jobs", j.id, "retainer_series_id");
      }
      return {
        results: act.map((c) => {
          const diffs = diffsByClient.get(c.id) || [];
          return {
            clientName: c.client_name,
            matched: diffs.length === 0,
            mismatchCount: diffs.length,
            totalMismatchCount: diffs.length,
            sampleMismatches: diffs.slice(0, 5),
          };
        }),
      };
    }),
    skipPhase12StageAudits
      ? noopSuite
      : runSuiteSafe_("Inputs, multi-dividends & N-FY budget", suiteFailures, async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return { results: [] };
      const r = await auditPhase12Stage4InputsAndBudgetIntegrity({ supabase: sb });
      return { results: Array.isArray(r?.results) ? r.results : [] };
    }),
    skipPhase12StageAudits
      ? noopSuite
      : runSuiteSafe_("Master ingestion, comparisons & automators", suiteFailures, async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return { results: [] };
      const r = await auditPhase12Stage5MasterAndAutomatorsIntegrity({ supabase: sb });
      return { results: Array.isArray(r?.results) ? r.results : [] };
    }),
    skipPhase12StageAudits
      ? noopSuite
      : runSuiteSafe_("Bank recon & cashflow recon integrity", suiteFailures, async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return { results: [] };
      const r = await auditPhase12Stage6ReconIntegrity({ supabase: sb });
      return { results: Array.isArray(r?.results) ? r.results : [] };
    }),
    skipPhase12StageAudits
      ? noopSuite
      : runSuiteSafe_("EoM reporting & setup integrity", suiteFailures, async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return { results: [] };
      const r = await auditPhase12Stage7EomAndSetupIntegrity({ supabase: sb });
      return { results: Array.isArray(r?.results) ? r.results : [] };
    }),
    skipPhase12StageAudits
      ? noopSuite
      : runSuiteSafe_("Phase 12 bridge & firewall health", suiteFailures, async () => {
      const sb = getSupabaseAdmin();
      if (!sb) return { results: [] };
      const r = await auditPhase12Stage8FirewallAndBridgeHealth({ supabase: sb });
      return { results: Array.isArray(r?.results) ? r.results : [] };
    }),
    hasUnretiredClients
      ? runSuiteSafe_("Jobs DB", suiteFailures, () => verifyRelationalJobsParity({ source: "db", onlyActive: true }))
      : noopSuite,
    hasUnretiredClients
      ? runSuiteSafe_("Inputs DB", suiteFailures, () => verifyRelationalInputsParity({ source: "db", onlyActive: true }))
      : noopSuite,
    hasUnretiredClients
      ? runSuiteSafe_("Jobs API read", suiteFailures, () => verifyRelationalJobsReadParity({ onlyActive: true }))
      : noopSuite,
    hasUnretiredClients
      ? runSuiteSafe_("Inputs API read", suiteFailures, () => verifyRelationalInputsReadParity({ onlyActive: true }))
      : noopSuite,
    hasUnretiredClients && phase4Ready
      ? runSuiteSafe_("Master SQL read", suiteFailures, () =>
        verifyRelationalMasterReadParity({ source: "db", onlyReadEnabled: true, onlyActive: true })
      )
      : noopSuite,
    hasUnretiredClients && phase4ReconReady
      ? runSuiteSafe_("Recon SQL read", suiteFailures, () =>
        verifyRelationalReconReadParity({ source: "db", onlyReadEnabled: true, onlyActive: true })
      )
      : noopSuite,
    hasUnretiredClients && phase5FinReady
      ? runSuiteSafe_("Financials DB", suiteFailures, () =>
        verifyRelationalFinancialsParity({ source: "db", onlyFinancialsEnabled: true, onlyActive: true })
      )
      : noopSuite,
    hasUnretiredClients && phase5FinReady
      ? runSuiteSafe_("Financials SQL read", suiteFailures, () =>
        verifyRelationalFinancialsReadParity({ source: "db", onlyReadEnabled: true, onlyActive: true })
      )
      : noopSuite,
  ]);

  return {
    suiteGroup,
    suiteFailures,
    reports: {
      jobsDbRep,
      inputsDbRep,
      jobsReadRep,
      inputsReadRep,
      masterDbRep,
      masterReadRep,
      reconDbRep,
      reconReadRep,
      finDbRep,
      finReadRep,
      natMasterRep,
      natConnRep,
      natSyncRep,
      invariantsRep,
      alertsParityRep,
      typedMetaRep,
      jobsFkRep,
      stage4InputsBudgetRep,
      stage5MasterAutoRep,
      stage6ReconRep,
      stage7EomSetupRep,
      stage8BridgeFirewallRep,
      phase7aDiscRep,
    },
  };
}

async function runFullActiveClientsParityCheck_({
  baseUrl = "",
  cronSecret = "",
  bypassToken = "",
  healStaleSheetRecalc = false,
  precomputedIntegrityPromise = null,
} = {}) {
  const checkStartMs = Date.now();
  const sb = getSupabaseAdmin();
  const [
    clientsRes,
    phase4Schema,
    phase4ReconSchema,
    phase5FinSchema,
    phase6Schema,
    phase6dSchema,
    phase7aSchema,
    pulseAlertsSchema,
  ] = await Promise.all([
    sb
      ? sb
        .from("clients")
        .select("id, client_name, status, recon_sheet_id, master_sheet_id, client_sheet_id, metadata")
        .order("client_name", { ascending: true })
      : Promise.resolve({ data: [] }),
    checkPhase4MasterSchemaStatus().catch(() => ({ schemaReady: false })),
    checkPhase4ReconSchemaStatus().catch(() => ({ schemaReady: false })),
    checkPhase5FinancialsSchemaStatus().catch(() => ({ schemaReady: false })),
    Promise.resolve({ schemaReady: true }),
    checkPhase6NativeSyncSchemaStatus().catch(() => ({ schemaReady: false })),
    checkPhase7aDiscrepanciesSchemaStatus().catch(() => ({ schemaReady: false })),
    sb ? checkPulseAlertsSchemaStatus(sb).catch(() => ({ alertsTableReady: false })) : Promise.resolve({ alertsTableReady: false }),
  ]);

  const activeClients = (clientsRes?.data || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));
  const hasUnretiredClients = false;

  const phase4Ready = Boolean(phase4Schema?.schemaReady);
  const phase4ReconReady = Boolean(phase4ReconSchema?.schemaReady);
  const phase5FinReady = Boolean(phase5FinSchema?.schemaReady);
  const phase6Ready = Boolean(phase6Schema?.schemaReady);
  const phase6cReady = false;
  const phase6dReady = Boolean(phase6dSchema?.schemaReady);
  const phase7aReady = Boolean(phase7aSchema?.schemaReady);
  const pulseAlertsReady = Boolean(pulseAlertsSchema?.alertsTableReady);

  // Refresh TODAY()-dependent stored client financials (Pipeline status / horizon rollovers)
  if (sb && phase5FinReady && phase6Ready) {
    try {
      const finClientIds = activeClients.map((c) => c.id);
      if (finClientIds.length > 0) {
        const { checkStage5SchemaStatus } = await import("./stage5SchemaStatus.js");
        const stage5Status = await checkStage5SchemaStatus({ supabase: sb }).catch(() => ({ stage5Ready: false }));
        let dateRolledFinClients = [];

        if (stage5Status?.stage5Ready) {
          const { computeClientCalendarBucket } = await import("./calcEngine/pureRelationalCalcEngine.js");
          const dagData = [];
          const tkiData = [];
          const pipeJobs = [];
          for (let i = 0; i < finClientIds.length; i += 25) {
            const idChunk = finClientIds.slice(i, i + 25);
            const [dagRes, tkiRes, jobsChunkRes] = await Promise.all([
              sb
                .from("pulse_calc_dag_states")
                .select("client_id, pipeline_date_bucket, horizon_fy_idx")
                .in("client_id", idChunk)
                .eq("scenario_id", "base"),
              sb
                .from("tenant_key_info")
                .select("client_id, fy_start_date, date_adjustment_rules")
                .in("client_id", idChunk),
              fetchAllPagedRows((from, to) =>
                sb
                  .from("pulse_jobs")
                  .select("client_id, tab_type, copied_to_confirmed, likelihood_pct, start_date")
                  .in("client_id", idChunk)
                  .eq("tab_type", "pipeline")
                  .order("id", { ascending: true })
                  .range(from, to)
              ),
            ]);
            if (jobsChunkRes?.error) throw jobsChunkRes.error;
            if (Array.isArray(dagRes?.data)) dagData.push(...dagRes.data);
            if (Array.isArray(tkiRes?.data)) tkiData.push(...tkiRes.data);
            if (Array.isArray(jobsChunkRes?.data)) pipeJobs.push(...jobsChunkRes.data);
          }
          const dagByClient = new Map(dagData.map((r) => [r.client_id, r]));
          const tkiByClient = new Map(tkiData.map((r) => [r.client_id, r]));
          const jobsByClient = new Map();
          for (const j of pipeJobs) {
            if (!jobsByClient.has(j.client_id)) jobsByClient.set(j.client_id, []);
            jobsByClient.get(j.client_id).push(j);
          }
          for (const cl of activeClients) {
            const dag = dagByClient.get(cl.id);
            const calBucket = computeClientCalendarBucket({
              tenantKeyInfo: tkiByClient.get(cl.id) || {},
              jobs: jobsByClient.get(cl.id) || [],
            });
            const horizonChanged = !dag || Number(dag.horizon_fy_idx || 0) !== Number(calBucket.horizonFyIdx || 0);
            const pipelineBucketChanged =
              calBucket.hasPastEligiblePipelineJob &&
              String(dag?.pipeline_date_bucket || "") !== String(calBucket.pipelineDateBucket || "");
            if (horizonChanged || pipelineBucketChanged) {
              dateRolledFinClients.push(cl);
            }
          }
        } else {
          const finUpdatedRows = [];
          for (let i = 0; i < finClientIds.length; i += 25) {
            const idChunk = finClientIds.slice(i, i + 25);
            const { data: finChunk } = await sb
              .from("pulse_financial_statements")
              .select("client_id, updated_at")
              .in("client_id", idChunk)
              .eq("statement_type", "dashboard")
              .eq("row_index", 1);
            if (Array.isArray(finChunk)) finUpdatedRows.push(...finChunk);
          }
          const todayUtcPrefix = new Date().toISOString().slice(0, 10);
          dateRolledFinClients = selectDateRolledClientFinancials({
            activeClients,
            finUpdatedRows,
            todayUtcPrefix,
          });
        }

        if (dateRolledFinClients.length > 0) {
          const { recomputeClientFinancialsForDateRollover } = await import("./masterEngineService.js");
          const FIN_CONCURRENCY = 3;
          for (let i = 0; i < dateRolledFinClients.length; i += FIN_CONCURRENCY) {
            if (i > 0) {
              await new Promise((r) => setTimeout(r, 150));
            }
            const batch = dateRolledFinClients.slice(i, i + FIN_CONCURRENCY);
            await Promise.all(
              batch.map((cl) =>
                recomputeClientFinancialsForDateRollover(cl.client_name, { skipMasterCompRefresh: false }).catch((err) => {
                  console.warn(
                    `[checkAndNotifyClientParity] Daily financials rollover refresh warning (${cl.client_name}):`,
                    err?.message || err
                  );
                })
              )
            );
          }
        }
      }
    } catch (finRollErr) {
      console.warn("[checkAndNotifyClientParity] Daily financials rollover pre-refresh warning:", finRollErr?.message || finRollErr);
    }
  }

  // Refresh TODAY()-dependent and version-stale stored master comparisons (InvComp/DirComp/CRMComp) when UTC date or SYSTEM_VERSION has rolled over
  if (sb && phase6Ready) {
    try {
      const targetIds = activeClients.map((c) => c.id);
      if (targetIds.length > 0) {
        let discMetaRowsAll = [];
        if (phase7aReady) {
          for (let i = 0; i < targetIds.length; i += 25) {
            const idChunk = targetIds.slice(i, i + 25);
            const discChunkRes = await fetchAllPagedRows((from, to) =>
              sb
                .from("pulse_discrepancies")
                .select("client_id, computed_at, app_snapshot")
                .in("client_id", idChunk)
                .eq("side", "meta")
                .order("id", { ascending: true })
                .range(from, to)
            );
            if (discChunkRes?.error) {
              console.warn("[checkAndNotifyClientParity] Failed loading pulse_discrepancies meta chunk:", discChunkRes.error?.message || discChunkRes.error);
            } else if (Array.isArray(discChunkRes?.data)) {
              discMetaRowsAll.push(...discChunkRes.data);
            }
          }
        }
        const todayUtcPrefix = new Date().toISOString().slice(0, 10);
        const dateRolledClients = selectDateRolledMasterComparisonClients({
          activeClients,
          compRows: [],
          discMetaRows: discMetaRowsAll,
          todayUtcPrefix,
          phase7aReady,
          currentSystemVersion: SYSTEM_VERSION,
        });
        if (dateRolledClients.length > 0) {
          const CONCURRENCY = 4;
          for (let i = 0; i < dateRolledClients.length; i += CONCURRENCY) {
            const batch = dateRolledClients.slice(i, i + CONCURRENCY);
            await Promise.all(
              batch.map((cl) =>
                computeAndPersistNativeMasterComparisons(
                  {
                    clientId: cl.id,
                    clientName: cl.client_name,
                    masterSheetId: cl.master_sheet_id || "",
                    clientSheetId: cl.client_sheet_id || "",
                    masterMode: "supabase",
                    clientMode: "supabase",
                    jobsMode: "relational",
                    inputsMode: "relational",
                    phase8Mode: "pure_relational",
                    masterComputeMode: "native",
                    comparisonExecMode: "relational",
                    masterReadMode: "relational",
                    reconReadMode: "relational",
                    reconSheetId: cl.recon_sheet_id || `sb-recon-${String(cl.client_name).toLowerCase()}`,
                  },
                  { source: "db" }
                ).catch((err) => {
                  console.warn(
                    `[checkAndNotifyClientParity] Daily/version comparison refresh warning (${cl.client_name}):`,
                    err?.message || err
                  );
                })
              )
            );
          }
        }
      }
    } catch (rollErr) {
      console.warn("[checkAndNotifyClientParity] Daily comparison rollover pre-refresh warning:", rollErr?.message || rollErr);
    }
  }

  const suiteFailures = [];
  const hasPrecomputedIntegrity = Boolean(
    precomputedIntegrityPromise && typeof precomputedIntegrityPromise.then === "function"
  );
  const phaseFlags = {
    phase4Ready,
    phase4ReconReady,
    phase5FinReady,
    phase6Ready,
    phase6cReady,
    phase6dReady,
    phase7aReady,
    pulseAlertsReady,
    skipPhase12StageAudits: hasPrecomputedIntegrity,
  };

  const invokeParityWorker_ = async (payload) => {
    const canDispatchHttp = Boolean(baseUrl && cronSecret);
    if (canDispatchHttp) {
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cronSecret}`,
        "x-cron-secret": cronSecret,
        ...(bypassToken ? { "x-vercel-protection-bypass": bypassToken } : {}),
      };
      try {
        const resp = await fetch(`${baseUrl}/api/cron?onlyParityWorker=true`, {
          method: "POST",
          headers,
          redirect: "manual",
          body: JSON.stringify({
            ...payload,
            onlyParityWorker: true,
            secret: cronSecret,
          }),
        });
        if (resp.ok) {
          const json = await resp.json().catch(() => null);
          if (json?.success && json?.data) {
            for (const sf of json.data.suiteFailures || []) {
              suiteFailures.push(sf);
            }
            return json.data;
          }
        }
        console.warn(
          `[checkAndNotifyClientParity] Parity worker (${payload.suiteGroup}) returned HTTP ${resp.status}; falling back inline.`
        );
      } catch (err) {
        console.warn(
          `[checkAndNotifyClientParity] Parity worker (${payload.suiteGroup}) fetch failed (${err?.message || err}); falling back inline.`
        );
      }
    }
    const inlineRes = await runParityMonitorWorkerSuite(payload);
    for (const sf of inlineRes?.suiteFailures || []) {
      suiteFailures.push(sf);
    }
    return inlineRes;
  };

  const [bridgedHealthRes, relMasterRes, precomputedIntegrityRes] = await Promise.all([
    invokeParityWorker_({ suiteGroup: "bridged_and_health", healStaleSheetRecalc: Boolean(healStaleSheetRecalc) }),
    invokeParityWorker_({ suiteGroup: "relational_and_master", hasUnretiredClients, phaseFlags }),
    hasPrecomputedIntegrity ? Promise.resolve(precomputedIntegrityPromise).catch(() => null) : Promise.resolve(null),
  ]);

  const sheetReport = bridgedHealthRes?.sheetReport || { results: [] };
  const rawHealth = bridgedHealthRes?.zeroGridHealth || {};
  const zeroGridHealth = {
    perClientMetrics:
      rawHealth.perClientMetrics instanceof Map
        ? rawHealth.perClientMetrics
        : new Map(Object.entries(rawHealth.perClientMetrics || {})),
    perClientIssues:
      rawHealth.perClientIssues instanceof Map
        ? rawHealth.perClientIssues
        : new Map(Object.entries(rawHealth.perClientIssues || {})),
    platformIssues: Array.isArray(rawHealth.platformIssues) ? [...rawHealth.platformIssues] : [],
  };
  const natClientRep = { results: [] };
  const relReports = { ...(relMasterRes?.reports || {}) };

  if (hasPrecomputedIntegrity) {
    const p12 = precomputedIntegrityRes?._phase12Reports || null;
    if (p12) {
      relReports.typedMetaRep = p12.typedMetaRep || { results: [] };
      relReports.jobsFkRep = p12.jobsFkRep || { results: [] };
      relReports.stage4InputsBudgetRep = p12.stage4InputsBudgetRep || { results: [] };
      relReports.stage5MasterAutoRep = p12.stage5MasterAutoRep || { results: [] };
      relReports.stage6ReconRep = p12.stage6ReconRep || { results: [] };
      relReports.stage7EomSetupRep = p12.stage7EomSetupRep || { results: [] };
      relReports.stage8BridgeFirewallRep = p12.stage8BridgeFirewallRep || { results: [] };
      for (const te of Array.isArray(precomputedIntegrityRes?.telemetryErrors) ? precomputedIntegrityRes.telemetryErrors : []) {
        if (/^phase12_stage/i.test(String(te?.check || ""))) {
          suiteFailures.push({ label: te.check, error: te.error || "Phase 12 stage audit error" });
        }
      }
    } else if (sb) {
      // Fallback: if precomputedIntegrityPromise failed or omitted reports, run Phase 12 audits inline
      const fallbackS = await Promise.all([
        runSuiteSafe_("Inputs, multi-dividends & N-FY budget", suiteFailures, async () => {
          const r = await auditPhase12Stage4InputsAndBudgetIntegrity({ supabase: sb });
          return { results: Array.isArray(r?.results) ? r.results : [] };
        }),
        runSuiteSafe_("Master ingestion, comparisons & automators", suiteFailures, async () => {
          const r = await auditPhase12Stage5MasterAndAutomatorsIntegrity({ supabase: sb });
          return { results: Array.isArray(r?.results) ? r.results : [] };
        }),
        runSuiteSafe_("Bank recon & cashflow recon integrity", suiteFailures, async () => {
          const r = await auditPhase12Stage6ReconIntegrity({ supabase: sb });
          return { results: Array.isArray(r?.results) ? r.results : [] };
        }),
        runSuiteSafe_("EoM reporting & setup integrity", suiteFailures, async () => {
          const r = await auditPhase12Stage7EomAndSetupIntegrity({ supabase: sb });
          return { results: Array.isArray(r?.results) ? r.results : [] };
        }),
        runSuiteSafe_("Phase 12 bridge & firewall health", suiteFailures, async () => {
          const r = await auditPhase12Stage8FirewallAndBridgeHealth({ supabase: sb });
          return { results: Array.isArray(r?.results) ? r.results : [] };
        }),
      ]);
      relReports.stage4InputsBudgetRep = fallbackS[0];
      relReports.stage5MasterAutoRep = fallbackS[1];
      relReports.stage6ReconRep = fallbackS[2];
      relReports.stage7EomSetupRep = fallbackS[3];
      relReports.stage8BridgeFirewallRep = fallbackS[4];
    }
  }
  const {
    jobsDbRep = { results: [] },
    inputsDbRep = { results: [] },
    jobsReadRep = { results: [] },
    inputsReadRep = { results: [] },
    masterDbRep = { results: [] },
    masterReadRep = { results: [] },
    reconDbRep = { results: [] },
    reconReadRep = { results: [] },
    finDbRep = { results: [] },
    finReadRep = { results: [] },
    natMasterRep = { results: [] },
    natConnRep = { results: [] },
    natSyncRep = { results: [] },
    invariantsRep = { results: [] },
    alertsParityRep = { results: [] },
    typedMetaRep = { results: [] },
    jobsFkRep = { results: [] },
    stage4InputsBudgetRep = { results: [] },
    stage5MasterAutoRep = { results: [] },
    stage6ReconRep = { results: [] },
    stage7EomSetupRep = { results: [] },
    stage8BridgeFirewallRep = { results: [] },
    phase7aDiscRep = { results: [] },
  } = relReports;

  // Re-attach any suite errors caught during parallel execution
  if (suiteFailures.length > 0 && zeroGridHealth?.platformIssues) {
    const existingLabels = new Set(zeroGridHealth.platformIssues.map((p) => p.rowLabel));
    for (const sf of suiteFailures) {
      if (!existingLabels.has(sf.label)) {
        zeroGridHealth.platformIssues.push({
          tab: "Verifier suite error",
          cell: sf.label,
          rowLabel: sf.label,
          colLabel: "Suite execution",
          sheetValue: "Passed",
          supabaseValue: `Error: ${sf.error}`,
        });
      }
    }
  }

  const jobsDbMap = indexSuiteResultsByClient_(jobsDbRep);
  const inputsDbMap = indexSuiteResultsByClient_(inputsDbRep);
  const jobsReadMap = indexSuiteResultsByClient_(jobsReadRep);
  const inputsReadMap = indexSuiteResultsByClient_(inputsReadRep);
  const masterDbMap = indexSuiteResultsByClient_(masterDbRep);
  const masterReadMap = indexSuiteResultsByClient_(masterReadRep);
  const reconDbMap = indexSuiteResultsByClient_(reconDbRep);
  const reconReadMap = indexSuiteResultsByClient_(reconReadRep);
  const finDbMap = indexSuiteResultsByClient_(finDbRep);
  const finReadMap = indexSuiteResultsByClient_(finReadRep);
  const natClientMap = indexSuiteResultsByClient_(natClientRep);
  const natMasterMap = indexSuiteResultsByClient_(natMasterRep);
  const natConnMap = indexSuiteResultsByClient_(natConnRep);
  const natSyncMap = indexSuiteResultsByClient_(natSyncRep);
  const invariantsMap = indexSuiteResultsByClient_(invariantsRep);
  const alertsParityMap = indexSuiteResultsByClient_(alertsParityRep);
  const typedMetaMap = indexSuiteResultsByClient_(typedMetaRep);
  const jobsFkMap = indexSuiteResultsByClient_(jobsFkRep);
  const stage4InputsBudgetMap = indexSuiteResultsByClient_(stage4InputsBudgetRep);
  const stage5MasterAutoMap = indexSuiteResultsByClient_(stage5MasterAutoRep);
  const stage6ReconMap = indexSuiteResultsByClient_(stage6ReconRep);
  const stage7EomSetupMap = indexSuiteResultsByClient_(stage7EomSetupRep);
  const stage8BridgeFirewallMap = indexSuiteResultsByClient_(stage8BridgeFirewallRep);
  const phase7aDiscMap = indexSuiteResultsByClient_(phase7aDiscRep);

  const activeNames = (sheetReport?.results || []).map((r) => r?.clientName).filter(Boolean);
  const clientsNeedingSettle = [];
  for (const name of activeNames) {
    const jDb = jobsDbMap.get(name);
    const iDb = inputsDbMap.get(name);
    const jRead = jobsReadMap.get(name);
    const iRead = inputsReadMap.get(name);
    const mDb = masterDbMap.get(name);
    const mRead = masterReadMap.get(name);
    const rDb = reconDbMap.get(name);
    const rRead = reconReadMap.get(name);
    const fDb = finDbMap.get(name);
    const fRead = finReadMap.get(name);
    const nClient = natClientMap.get(name);
    const nMaster = natMasterMap.get(name);
    const nConn = natConnMap.get(name);
    const nSync = natSyncMap.get(name);
    const inv = invariantsMap.get(name);
    const aPar = alertsParityMap.get(name);
    const p7a = phase7aDiscMap.get(name);
    const hasRelIssue =
      (jDb && (jDb.error || !jDb.matched)) ||
      (iDb && (iDb.error || !iDb.matched)) ||
      (jRead && (jRead.error || !jRead.matched)) ||
      (iRead && (iRead.error || !iRead.matched)) ||
      (mDb && (mDb.error || !mDb.matched)) ||
      (mRead && (mRead.error || !mRead.matched)) ||
      (rDb && (rDb.error || !rDb.matched)) ||
      (rRead && (rRead.error || !rRead.matched)) ||
      (fDb && (fDb.error || !fDb.matched)) ||
      (fRead && (fRead.error || !fRead.matched)) ||
      (nClient && (nClient.error || !nClient.matched)) ||
      (nMaster && (nMaster.error || !nMaster.matched)) ||
      (nConn && (nConn.error || !nConn.matched)) ||
      (nSync && (nSync.error || !nSync.matched)) ||
      (inv && (inv.error || !inv.matched)) ||
      (aPar && (aPar.error || !aPar.matched)) ||
      (p7a && (p7a.error || !p7a.matched));
    if (hasRelIssue) {
      clientsNeedingSettle.push(name);
    }
  }

  const RETRY_BUDGET_CUTOFF_MS = 210_000;
  if (clientsNeedingSettle.length > 0 && Date.now() - checkStartMs < RETRY_BUDGET_CUTOFF_MS) {
    await Promise.all(
      clientsNeedingSettle.map((name) => flushPendingClientRecomputes(null, name).catch(() => { }))
    );
    await new Promise((resolve) => setTimeout(resolve, 2500));

    await Promise.all(
      clientsNeedingSettle.map(async (name) => {
        if (Date.now() - checkStartMs >= RETRY_BUDGET_CUTOFF_MS) return;
        const retries = [];
        const jDb = jobsDbMap.get(name);
        const iDb = inputsDbMap.get(name);
        const jRead = jobsReadMap.get(name);
        const iRead = inputsReadMap.get(name);
        const mDb = masterDbMap.get(name);
        const mRead = masterReadMap.get(name);
        const rDb = reconDbMap.get(name);
        const rRead = reconReadMap.get(name);
        const fDb = finDbMap.get(name);
        const fRead = finReadMap.get(name);
        const nClient = natClientMap.get(name);
        const nMaster = natMasterMap.get(name);
        const nConn = natConnMap.get(name);
        const nSync = natSyncMap.get(name);
        const inv = invariantsMap.get(name);
        const aPar = alertsParityMap.get(name);
        const p7a = phase7aDiscMap.get(name);

        if (jDb && (jDb.error || !jDb.matched)) {
          retries.push(
            verifyRelationalJobsParity({ clientName: name, source: "db" })
              .then((r) => { if (r?.results?.[0]) jobsDbMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (iDb && (iDb.error || !iDb.matched)) {
          retries.push(
            verifyRelationalInputsParity({ clientName: name, source: "db" })
              .then((r) => { if (r?.results?.[0]) inputsDbMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (jRead && (jRead.error || !jRead.matched)) {
          retries.push(
            verifyRelationalJobsReadParity({ clientName: name })
              .then((r) => { if (r?.results?.[0]) jobsReadMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (iRead && (iRead.error || !iRead.matched)) {
          retries.push(
            verifyRelationalInputsReadParity({ clientName: name })
              .then((r) => { if (r?.results?.[0]) inputsReadMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (mDb && (mDb.error || !mDb.matched)) {
          retries.push(
            verifyRelationalMasterParity({ clientName: name, source: "db", onlyIngestionEnabled: true })
              .then((r) => { if (r?.results?.[0]) masterDbMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (mRead && (mRead.error || !mRead.matched)) {
          retries.push(
            verifyRelationalMasterReadParity({ clientName: name, source: "db", onlyReadEnabled: true })
              .then((r) => { if (r?.results?.[0]) masterReadMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (rDb && (rDb.error || !rDb.matched)) {
          retries.push(
            verifyRelationalReconParity({ clientName: name, source: "db", onlyReconEnabled: true })
              .then((r) => { if (r?.results?.[0]) reconDbMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (rRead && (rRead.error || !rRead.matched)) {
          retries.push(
            verifyRelationalReconReadParity({ clientName: name, source: "db", onlyReadEnabled: true })
              .then((r) => { if (r?.results?.[0]) reconReadMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (fDb && (fDb.error || !fDb.matched)) {
          retries.push(
            verifyRelationalFinancialsParity({ clientName: name, source: "db", onlyFinancialsEnabled: true })
              .then((r) => { if (r?.results?.[0]) finDbMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (fRead && (fRead.error || !fRead.matched)) {
          retries.push(
            verifyRelationalFinancialsReadParity({ clientName: name, source: "db", onlyReadEnabled: true })
              .then((r) => { if (r?.results?.[0]) finReadMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (nMaster && (nMaster.error || !nMaster.matched)) {
          retries.push(
            verifyNativeMasterComparisonParity({
              clientName: name,
              source: "db",
              onlyActiveOrShadow: true,
              skipPhase7aTabs: phase7aReady,
            })
              .then((r) => { if (r?.results?.[0]) natMasterMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (nSync && (nSync.error || !nSync.matched)) {
          retries.push(
            verifyNativeSyncStateParity({ clientName: name, onlyActiveOrShadow: true })
              .then((r) => { if (r?.results?.[0]) natSyncMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (inv && (inv.error || !inv.matched)) {
          retries.push(
            verifyRelationalAccountingInvariants({ clientName: name, onlyActive: true })
              .then((r) => { if (r?.results?.[0]) invariantsMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (aPar && (aPar.error || !aPar.matched)) {
          retries.push(
            verifyRelationalAlertsParity({ clientName: name, onlyActive: true })
              .then((r) => { if (r?.parityReport?.results?.[0]) alertsParityMap.set(name, r.parityReport.results[0]); })
              .catch(() => { })
          );
        }
        if (p7a && (p7a.error || !p7a.matched)) {
          retries.push(
            verifyRelationalDiscrepanciesParity({ clientName: name, onlyActive: true, onlyActiveOrShadow: true })
              .then((r) => { if (r?.results?.[0]) phase7aDiscMap.set(name, r.results[0]); })
              .catch(() => { })
          );
        }
        if (retries.length > 0) await Promise.all(retries);
      })
    );
  } else if (clientsNeedingSettle.length > 0) {
    console.warn(
      `[checkAndNotifyClientParity] Skipping settle retries for ${clientsNeedingSettle.length} client(s) due to ${Date.now() - checkStartMs}ms elapsed time budget.`
    );
  }

  const mergedResults = (sheetReport?.results || []).map((row) => {
    const name = row?.clientName;
    if (!name) return row;

    const jDb = jobsDbMap.get(name) || null;
    const iDb = inputsDbMap.get(name) || null;
    const jRead = jobsReadMap.get(name) || null;
    const iRead = inputsReadMap.get(name) || null;
    const mDb = masterDbMap.get(name) || null;
    const mRead = masterReadMap.get(name) || null;
    const rDb = reconDbMap.get(name) || null;
    const rRead = reconReadMap.get(name) || null;
    const fDb = finDbMap.get(name) || null;
    const fRead = finReadMap.get(name) || null;
    const nClient = natClientMap.get(name) || null;
    const nMaster = natMasterMap.get(name) || null;
    const nConn = natConnMap.get(name) || null;
    const nSync = natSyncMap.get(name) || null;
    const inv = invariantsMap.get(name) || null;
    const aPar = alertsParityMap.get(name) || null;
    const tMeta = typedMetaMap.get(name) || null;
    const jFk = jobsFkMap.get(name) || null;
    const s4In = stage4InputsBudgetMap.get(name) || null;
    const s5Ma = stage5MasterAutoMap.get(name) || null;
    const s6Rc = stage6ReconMap.get(name) || null;
    const s7Eo = stage7EomSetupMap.get(name) || null;
    const s8Bf = stage8BridgeFirewallMap.get(name) || null;
    const p7a = phase7aDiscMap.get(name) || null;

    const suites = [
      { label: "Jobs DB", rec: jDb, isRead: false },
      { label: "Inputs DB", rec: iDb, isRead: false },
      { label: "Jobs API read", rec: jRead, isRead: true },
      { label: "Inputs API read", rec: iRead, isRead: true },
      { label: "Master DB", rec: mDb, isRead: false },
      { label: "Master SQL read", rec: mRead, isRead: false },
      { label: "Recon DB", rec: rDb, isRead: false },
      { label: "Recon SQL read", rec: rRead, isRead: false },
      { label: "Financials DB", rec: fDb, isRead: false },
      { label: "Financials SQL read", rec: fRead, isRead: false },
      { label: "Native client calc", rec: nClient, isRead: false },
      { label: "Native master comp", rec: nMaster, isRead: false },
      { label: "Native connectors", rec: nConn, isRead: false },
      { label: "Native sync & logs", rec: nSync, isRead: false },
      { label: "Accounting invariants", rec: inv, isRead: false },
      { label: "Relational alerts", rec: aPar, isRead: false },
      { label: "Typed metadata & bank balances", rec: tMeta, isRead: false },
      { label: "Jobs & retainers FK integrity", rec: jFk, isRead: false },
      { label: "Inputs, multi-dividends & N-FY budget", rec: s4In, isRead: false },
      { label: "Master ingestion, comparisons & automators", rec: s5Ma, isRead: false },
      { label: "Bank recon & cashflow recon integrity", rec: s6Rc, isRead: false },
      { label: "EoM reporting & setup integrity", rec: s7Eo, isRead: false },
      { label: "Phase 12 bridge & firewall health", rec: s8Bf, isRead: false },
      { label: "Phase 7A discrepancies", rec: p7a, isRead: false },
    ];

    const relDiffs = [];
    const relErrors = [];
    let relationalMismatchCount = 0;

    for (const s of suites) {
      if (!s.rec) continue;
      if (s.rec.error) {
        relErrors.push(`${s.label}: ${s.rec.error}`);
      } else if (!s.rec.matched) {
        const count = s.rec.totalMismatchCount ?? s.rec.mismatchCount ?? (s.rec.sampleMismatches?.length || 1);
        relationalMismatchCount += count;
        for (const d of s.rec.sampleMismatches || []) {
          relDiffs.push(s.isRead ? normalizeRelationalReadDiff_(s.label, d) : normalizeRelationalDbDiff_(s.label, d));
        }
      }
    }

    const liveMetrics = zeroGridHealth?.perClientMetrics?.get(name) || null;
    const clientHealthIssues = zeroGridHealth?.perClientIssues?.get(name) || [];
    for (const issue of clientHealthIssues) {
      relationalMismatchCount++;
      relDiffs.push(issue);
    }

    const combinedError = row.error || (relErrors.length > 0 ? relErrors.join("; ") : null);
    const totalMismatchCount = (row.dashboardMismatchCount || 0) + (row.cashMismatchCount || 0) + relationalMismatchCount;
    const sampleMismatches = [...(row.sampleMismatches || []).slice(0, 5), ...relDiffs.slice(0, 8)].slice(0, 12);

    return {
      ...row,
      error: combinedError,
      liveMetrics,
      relationalMismatchCount,
      relationalJobsDbMatched: jDb ? Boolean(jDb.matched && !jDb.error) : true,
      relationalInputsDbMatched: iDb ? Boolean(iDb.matched && !iDb.error) : true,
      relationalJobsReadMatched: jRead ? Boolean(jRead.matched && !jRead.error) : true,
      relationalInputsReadMatched: iRead ? Boolean(iRead.matched && !iRead.error) : true,
      relationalMasterDbMatched: mDb ? Boolean(mDb.matched && !mDb.error) : true,
      relationalMasterReadMatched: mRead ? Boolean(mRead.matched && !mRead.error) : true,
      relationalReconDbMatched: rDb ? Boolean(rDb.matched && !rDb.error) : true,
      relationalReconReadMatched: rRead ? Boolean(rRead.matched && !rRead.error) : true,
      relationalFinancialsDbMatched: fDb ? Boolean(fDb.matched && !fDb.error) : true,
      relationalFinancialsReadMatched: fRead ? Boolean(fRead.matched && !fRead.error) : true,
      nativeClientCalcMatched: nClient ? Boolean(nClient.matched && !nClient.error) : true,
      nativeMasterCompMatched: nMaster ? Boolean(nMaster.matched && !nMaster.error) : true,
      nativeConnectorsMatched: nConn ? Boolean(nConn.matched && !nConn.error) : true,
      nativeSyncMatched: nSync ? Boolean(nSync.matched && !nSync.error) : true,
      accountingInvariantsMatched: inv ? Boolean(inv.matched && !inv.error) : true,
      relationalAlertsMatched: aPar ? Boolean(aPar.matched && !aPar.error) : true,
      totalMismatchCount,
      sampleMismatches,
    };
  });

  if (Array.isArray(zeroGridHealth?.platformIssues) && zeroGridHealth.platformIssues.length > 0) {
    mergedResults.push({
      clientName: "System (platform health)",
      dashboardMismatchCount: 0,
      cashMismatchCount: 0,
      relationalMismatchCount: zeroGridHealth.platformIssues.length,
      totalMismatchCount: zeroGridHealth.platformIssues.length,
      sampleMismatches: zeroGridHealth.platformIssues.slice(0, 12),
      error: null,
    });
  }

  const errorClientsCount = mergedResults.filter((r) => Boolean(r.error || r.lastError)).length;
  const mismatchClientsCount = mergedResults.filter((r) => !r.error && r.totalMismatchCount > 0).length;
  const matchedClientsCount = mergedResults.filter((r) => !r.error && !r.lastError && r.totalMismatchCount === 0).length;

  return {
    ...sheetReport,
    clientsChecked: mergedResults.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results: mergedResults,
  };
}

export function isTestParityClient(clientName) {
  return /^(?:apptest|ayefour\s+design)$/i.test(String(clientName || "").trim());
}

function buildParityFingerprint_(row) {
  if (row?.error) {
    return `read_error:${String(row.error).slice(0, 120)}`;
  }
  const samples = Array.isArray(row?.sampleMismatches) ? row.sampleMismatches : [];
  const parts = samples
    .map((m) => `${m.tab || ""}:${m.cell || ""}:${m.rowLabel || ""}:${m.colLabel || ""}:${m.sheetValue}->${m.supabaseValue}`)
    .sort();
  return `${row?.dashboardMismatchCount || 0}:${row?.cashMismatchCount || 0}:${row?.relationalMismatchCount || 0}|${parts.join("|")}`.slice(0, 500);
}

function buildParityAlertHtml_({ flaggedClients, checkedAt, clientsChecked, appUrl }) {
  const orderedClients = [
    ...flaggedClients.filter((c) => !(c?.isTestClient || isTestParityClient(c?.clientName))),
    ...flaggedClients.filter((c) => Boolean(c?.isTestClient || isTestParityClient(c?.clientName))),
  ];
  const prodCount = orderedClients.filter((c) => !(c?.isTestClient || isTestParityClient(c?.clientName))).length;
  const testClients = orderedClients.filter((c) => Boolean(c?.isTestClient || isTestParityClient(c?.clientName)));
  const testOnly = prodCount === 0 && testClients.length > 0;

  const clientCards = orderedClients
    .map((c) => {
      const isTest = Boolean(c?.isTestClient || isTestParityClient(c?.clientName));
      const counts = [];
      if (c.dashboardMismatchCount > 0) counts.push(`Dashboard: ${c.dashboardMismatchCount}`);
      if (c.cashMismatchCount > 0) counts.push(`Cashflow: ${c.cashMismatchCount}`);
      if (c.relationalMismatchCount > 0) counts.push(`Relational: ${c.relationalMismatchCount}`);
      if (c.error) counts.push(`Read error: ${c.error}`);

      const rowsHtml = (c.sampleMismatches || [])
        .slice(0, 10)
        .map(
          (m) => `
          <tr>
            <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#334155;">${escapeHtml(m.tab)}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#0f172a;font-weight:600;">${escapeHtml(m.rowLabel || m.cell)}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#475569;">${escapeHtml(m.colLabel || m.cell)}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#0f172a;text-align:right;">${escapeHtml(String(m.sheetValue ?? "—"))}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:12px;color:#b91c1c;text-align:right;font-weight:600;">${escapeHtml(String(m.supabaseValue ?? "—"))}</td>
          </tr>`
        )
        .join("");

      const tableHtml = rowsHtml
        ? `
          <table style="width:100%;border-collapse:collapse;margin-top:10px;">
            <thead>
              <tr style="background:#f8fafc;">
                <th style="padding:6px 8px;text-align:left;font-size:11px;color:#64748b;border-bottom:1px solid #e2e8f0;">Area</th>
                <th style="padding:6px 8px;text-align:left;font-size:11px;color:#64748b;border-bottom:1px solid #e2e8f0;">Metric</th>
                <th style="padding:6px 8px;text-align:left;font-size:11px;color:#64748b;border-bottom:1px solid #e2e8f0;">Period / scope</th>
                <th style="padding:6px 8px;text-align:right;font-size:11px;color:#64748b;border-bottom:1px solid #e2e8f0;">Expected</th>
                <th style="padding:6px 8px;text-align:right;font-size:11px;color:#64748b;border-bottom:1px solid #e2e8f0;">Actual</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>`
        : "";

      const extraNote =
        (c.totalMismatchCount || 0) > (c.sampleMismatches || []).length
          ? `<div style="font-size:11px;color:#64748b;margin-top:6px;">Showing ${(c.sampleMismatches || []).length} of ${c.totalMismatchCount} detected cell differences.</div>`
          : "";

      const testBadge = isTest
        ? `<span style="background:#eef2ff;color:#3730a3;border:1px solid #c7d2fe;border-radius:12px;padding:2px 9px;font-size:11px;font-weight:700;margin-left:8px;">Test client</span>`
        : "";

      return `
        <div style="background:#ffffff;border:1px solid ${isTest ? "#c7d2fe" : "#e5e7eb"};border-radius:8px;padding:16px;margin-bottom:14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <div>
              <strong style="font-size:15px;color:#111827;">${escapeHtml(isTest ? `${c.clientName} (test client)` : c.clientName)}</strong>
              ${testBadge}
            </div>
            <span style="background:${isTest ? "#eef2ff" : "#fef2f2"};color:${isTest ? "#3730a3" : "#991b1b"};border:1px solid ${isTest ? "#c7d2fe" : "#fecaca"};border-radius:12px;padding:2px 9px;font-size:11px;font-weight:700;">
              ${escapeHtml(counts.join(" · "))}
            </span>
          </div>
          ${tableHtml}
          ${extraNote}
        </div>`;
    })
    .join("");

  const introSentence = testOnly
    ? `The hourly parity check scanned ${clientsChecked} active client${clientsChecked === 1 ? "" : "s"}. All live clients matched; disparities were detected on test client ${escapeHtml(testClients.map((c) => c.clientName).join(", "))}:`
    : `The hourly parity check scanned ${clientsChecked} active client${clientsChecked === 1 ? "" : "s"} and found new sheet or relational disparities on ${prodCount} client${prodCount === 1 ? "" : "s"}${testClients.length > 0 ? ` and ${testClients.length} test client${testClients.length === 1 ? "" : "s"} (${escapeHtml(testClients.map((c) => c.clientName).join(", "))})` : ""}.`;

  return `
    <div style="font-family:'Kumbh Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:660px;margin:0 auto;background:#f9fafb;padding:24px;border-radius:10px;color:#1f2937;">
      <div style="background:#1a1a2e;color:#ffffff;padding:18px 24px;border-radius:8px 8px 0 0;">
        <div style="font-size:16px;font-weight:700;">${testOnly ? "Pulse parity check (test client)" : "Pulse parity check"}</div>
        <div style="font-size:12px;color:#94a3b8;">Hourly sheet and relational parity alert · ${escapeHtml(checkedAt)}</div>
      </div>
      <div style="background:#f3f4f6;padding:20px 24px;border:1px solid #e5e7eb;border-top:none;">
        <p style="font-size:14px;color:#374151;line-height:1.5;margin-top:0;">
          ${introSentence}
        </p>
        ${clientCards}
        <div style="text-align:center;margin:24px 0 10px 0;">
          <a href="${escapeHtml(appUrl)}/pma" target="_blank" style="background:#0066cc;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 24px;border-radius:6px;display:inline-block;">
            Open Pulse Management Area
          </a>
        </div>
      </div>
    </div>`;
}

export const PARITY_MONITOR_TELEMETRY_KEY = "parity_monitor_telemetry";

/**
 * Best-effort persistence of parity monitor attempt/duration/error telemetry in a dedicated
 * `system_config` key (never touching `client_parity_monitor_state.lastCheckedAt` on failure).
 */
export async function recordParityMonitorTelemetry_(sb, patch = {}) {
  if (!sb) return null;
  try {
    const { data: existingRow } = await sb
      .from("system_config")
      .select("value")
      .eq("key", PARITY_MONITOR_TELEMETRY_KEY)
      .maybeSingle();
    const prev = existingRow?.value && typeof existingRow.value === "object" ? existingRow.value : {};
    const nextValue = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const { error: telemetryErr } = await sb.from("system_config").upsert({
      key: PARITY_MONITOR_TELEMETRY_KEY,
      value: nextValue,
      description: "Hourly parity monitor run attempt, completion, duration, and error telemetry",
      updated_by: "System (Cron)",
    });
    if (telemetryErr) {
      console.warn("[recordParityMonitorTelemetry_] Non-fatal telemetry write failed:", telemetryErr.message);
      return null;
    }
    return nextValue;
  } catch (err) {
    console.warn("[recordParityMonitorTelemetry_] Non-fatal telemetry write failed:", err?.message || err);
    return null;
  }
}

function extractParityMismatchTabs_(rowOrEntry) {
  const tabs = new Set();
  const samples = Array.isArray(rowOrEntry?.sampleMismatches) ? rowOrEntry.sampleMismatches : [];
  for (const m of samples) {
    const t = String(m?.tab || "").trim();
    if (t) tabs.add(t);
  }
  if (Number(rowOrEntry?.dashboardMismatchCount || 0) > 0) tabs.add("Dashboard");
  if (Number(rowOrEntry?.cashMismatchCount || 0) > 0) tabs.add("Cash");
  if (Number(rowOrEntry?.relationalMismatchCount || 0) > 0 && tabs.size === 0) tabs.add("Relational");
  return [...tabs].sort();
}

function buildNotifiedParityEntry_(fp, nowIso, enrichedRow, curTabs) {
  return {
    fingerprint: fp,
    notifiedAt: nowIso,
    isTestClient: Boolean(enrichedRow?.isTestClient || isTestParityClient(enrichedRow?.clientName)),
    totalMismatchCount: enrichedRow.totalMismatchCount,
    dashboardMismatchCount: enrichedRow.dashboardMismatchCount,
    cashMismatchCount: enrichedRow.cashMismatchCount,
    relationalMismatchCount: enrichedRow.relationalMismatchCount || 0,
    tabs: curTabs,
    sampleMismatches: enrichedRow.sampleMismatches || [],
  };
}

/**
 * Evaluates whether a parity mismatch should trigger an email on this tick or be
 * debounced across consecutive hourly checks / suppressed during active bridge syncs.
 */
export function evaluateClientParityNotificationTransition_({
  name = "",
  enrichedRow = null,
  fp = "",
  anomalyDiffsCount = 0,
  nowIso = new Date().toISOString(),
  prevNotified = null,
  prevPending = null,
  requireConsecutiveRuns = 2,
} = {}) {
  const relMismatchCount = Number(enrichedRow?.relationalMismatchCount || 0);
  const totalMismatchCount = Number(enrichedRow?.totalMismatchCount || 0);

  if (
    enrichedRow?.bridgePendingSync === true &&
    !enrichedRow?.error &&
    relMismatchCount === 0 &&
    anomalyDiffsCount === 0
  ) {
    return {
      shouldNotify: false,
      nextNotified: prevNotified,
      nextPending: prevPending,
      suppressedByBridgePending: true,
    };
  }

  if (totalMismatchCount <= 0) {
    return {
      shouldNotify: false,
      nextNotified: null,
      nextPending: null,
      suppressedByBridgePending: false,
    };
  }

  const curTabs = extractParityMismatchTabs_(enrichedRow);
  const samples = Array.isArray(enrichedRow?.sampleMismatches) ? enrichedRow.sampleMismatches : [];
  const isTransientPlatformOnly =
    name === "System (platform health)" &&
    samples.length > 0 &&
    samples.every(
      (m) =>
        (m?.tab === "Health telemetry" || m?.tab === "Verifier suite error") &&
        isTransientBridgeNetworkError_(m?.supabaseValue)
    );
  const isImmediate =
    (name === "System (platform health)" && !isTransientPlatformOnly) ||
    anomalyDiffsCount > 0 ||
    Number(requireConsecutiveRuns) <= 1;

  if (isImmediate) {
    if (prevNotified?.fingerprint === fp) {
      return {
        shouldNotify: false,
        nextNotified: prevNotified,
        nextPending: null,
        suppressedByBridgePending: false,
      };
    }
    return {
      shouldNotify: true,
      nextNotified: buildNotifiedParityEntry_(fp, nowIso, enrichedRow, curTabs),
      nextPending: null,
      suppressedByBridgePending: false,
    };
  }

  if (prevNotified?.fingerprint === fp) {
    return {
      shouldNotify: false,
      nextNotified: prevNotified,
      nextPending: null,
      suppressedByBridgePending: false,
    };
  }

  const prevPendingTabs = Array.isArray(prevPending?.tabs) ? prevPending.tabs : [];
  const overlapsPending = Boolean(
    prevPending && (prevPending.fingerprint === fp || curTabs.some((t) => prevPendingTabs.includes(t)))
  );
  const prevNotifiedTabs = prevNotified
    ? Array.isArray(prevNotified.tabs)
      ? prevNotified.tabs
      : extractParityMismatchTabs_(prevNotified)
    : [];
  const overlapsNotified = Boolean(
    prevNotified && curTabs.some((t) => prevNotifiedTabs.includes(t))
  );

  const nextCount = overlapsPending
    ? (Number(prevPending.count) || 1) + 1
    : overlapsNotified
      ? 2
      : 1;

  if (nextCount >= Number(requireConsecutiveRuns)) {
    return {
      shouldNotify: true,
      nextNotified: buildNotifiedParityEntry_(fp, nowIso, enrichedRow, curTabs),
      nextPending: null,
      suppressedByBridgePending: false,
    };
  }

  return {
    shouldNotify: false,
    nextNotified: overlapsNotified ? prevNotified : null,
    nextPending: {
      count: nextCount,
      firstSeenAt: prevPending?.firstSeenAt || nowIso,
      lastSeenAt: nowIso,
      fingerprint: fp,
      tabs: curTabs,
      totalMismatchCount,
    },
    suppressedByBridgePending: false,
  };
}

/**
 * Runs the hourly Dashboard + Year0Data + Cashflow + Relational DB/API read parity check across all active clients
 * (both live Google Sheet bridge and pure-Supabase tenants) and emails Paul once per new disparity fingerprint.
 */
export async function checkAndNotifyClientParity({
  recipientOverride = undefined,
  dryRunEmail = false,
  parityReportOverride = null,
  resetBaselines = false,
  persistState = null,
  persistTelemetry = null,
  triggerSource = "cron",
  baseUrl = "",
  cronSecret = "",
  bypassToken = "",
  requireConsecutiveMismatchRuns = 2,
  precomputedIntegrityPromise = null,
} = {}) {
  const sb = getSupabaseAdmin();
  const shouldPersistState = persistState !== null ? Boolean(persistState) : !dryRunEmail;
  const shouldPersistTelemetry = persistTelemetry !== null ? Boolean(persistTelemetry) : shouldPersistState;
  const attemptStartMs = Date.now();
  const attemptStartedAt = new Date(attemptStartMs).toISOString();

  if (sb && shouldPersistTelemetry) {
    await recordParityMonitorTelemetry_(sb, {
      lastAttemptStartedAt: attemptStartedAt,
      lastStatus: "running",
      lastError: null,
      triggerSource,
    });
  }

  let report;
  let prevState = { clients: {}, pendingMismatches: {}, transientErrors: {}, baselines: {} };
  let evalResults = [];
  let finalMatchedClientsCount = 0;
  let finalMismatchClientsCount = 0;
  let finalBridgePendingClientsCount = 0;
  let finalErrorClientsCount = 0;
  let finalProductionMismatchClientsCount = 0;
  let finalTestMismatchClientsCount = 0;
  let finalProductionErrorClientsCount = 0;
  let finalTestErrorClientsCount = 0;
  let newlyFlagged = [];
  let nowIso = attemptStartedAt;
  let emailed = false;
  let emailSubject = "";
  let emailHtml = "";
  let emailText = "";

  try {
    report = parityReportOverride || await runFullActiveClientsParityCheck_({
      baseUrl,
      cronSecret,
      bypassToken,
      healStaleSheetRecalc: shouldPersistState,
      precomputedIntegrityPromise,
    });
    nowIso = report?.checkedAt || new Date().toISOString();
    if (sb) {
      try {
        const { data: cfgRow } = await sb
          .from("system_config")
          .select("value")
          .eq("key", "client_parity_monitor_state")
          .maybeSingle();
        if (cfgRow?.value && typeof cfgRow.value === "object") {
          prevState = {
            ...cfgRow.value,
            clients: { ...(cfgRow.value.clients || {}) },
            pendingMismatches: { ...(cfgRow.value.pendingMismatches || {}) },
            transientErrors: { ...(cfgRow.value.transientErrors || {}) },
            baselines: { ...(cfgRow.value.baselines || {}) },
          };
        }
      } catch (err) {
        console.warn("[checkAndNotifyClientParity] Failed reading state:", err.message);
      }
    }

    const nextClients = { ...(prevState.clients || {}) };
    const nextPendingMismatches = { ...(prevState.pendingMismatches || {}) };
    const nextTransientErrors = { ...(prevState.transientErrors || {}) };
    const nextBaselines = { ...(prevState.baselines || {}) };
    newlyFlagged = [];
    evalResults = [];
    for (const row of report?.results || []) {
      const name = row?.clientName;
      if (!name) continue;

      // Anomaly guard: compare live counts against stored per-client baselines
      const curMetrics = row.liveMetrics || null;
      const prevBase = prevState.baselines?.[name] || null;
      const anomalyDiffs = [];
      const nextClientBase = curMetrics ? { ...curMetrics } : prevBase ? { ...prevBase } : null;

      if (curMetrics && prevBase && !resetBaselines && !row.error) {
        const checkDrop = (field, label, minRatioDrop, minAbsDrop) => {
          const prevVal = Number(prevBase[field]) || 0;
          const curVal = Number(curMetrics[field]) || 0;
          if (prevVal <= 0) return false;
          const drop = prevVal - curVal;
          const wipedToZero = prevVal >= 5 && curVal === 0;
          const largeDrop = drop >= minAbsDrop && drop / prevVal >= minRatioDrop;
          if (wipedToZero || largeDrop) {
            anomalyDiffs.push({
              tab: "Anomaly guard",
              cell: field,
              rowLabel: label,
              colLabel: "Previous vs current",
              sheetValue: String(prevVal),
              supabaseValue: String(curVal),
            });
            // Keep higher baseline latched until restored or reset
            nextClientBase[field] = prevVal;
            return true;
          }
          return false;
        };

        checkDrop("outgoingsNotesCount", "Outgoings notes count", 0.5, 5);
        checkDrop("confirmedNotesCount", "Confirmed notes count", 0.5, 5);
        checkDrop("contractorEntriesCount", "Contractor entries count", 0.5, 5);
        checkDrop("confirmedJobsCount", "Confirmed jobs count", 0.25, 5);

        for (const [discField, discLabel] of [
          ["dirDiscrepancies", "Contractor cost discrepancies"],
          ["invDiscrepancies", "Invoice discrepancies"],
        ]) {
          const prevVal = Number(prevBase[discField]) || 0;
          const curVal = Number(curMetrics[discField]) || 0;
          if (curVal - prevVal >= 15) {
            anomalyDiffs.push({
              tab: "Anomaly guard",
              cell: discField,
              rowLabel: discLabel,
              colLabel: "Previous vs current",
              sheetValue: String(prevVal),
              supabaseValue: String(curVal),
            });
          }
        }
      }

      if (nextClientBase) {
        nextBaselines[name] = nextClientBase;
      }

      const baseEnrichedRow = anomalyDiffs.length > 0
        ? {
          ...row,
          relationalMismatchCount: (row.relationalMismatchCount || 0) + anomalyDiffs.length,
          totalMismatchCount: (row.totalMismatchCount || 0) + anomalyDiffs.length,
          sampleMismatches: [...anomalyDiffs, ...(row.sampleMismatches || [])].slice(0, 12),
        }
        : row;
      const isTestClient = isTestParityClient(name);
      const enrichedRow = { ...baseEnrichedRow, isTestClient };
      evalResults.push(enrichedRow);

      if (enrichedRow.error) {
        delete nextPendingMismatches[name];
        const failCount = (Number(nextTransientErrors[name]) || 0) + 1;
        nextTransientErrors[name] = failCount;
        // Only notify on persistent read failures (2+ consecutive hourly runs) to avoid single transient API blips
        if (failCount >= 2) {
          const fp = buildParityFingerprint_(enrichedRow);
          if (nextClients[name]?.fingerprint !== fp) {
            newlyFlagged.push(enrichedRow);
            nextClients[name] = {
              fingerprint: fp,
              notifiedAt: nowIso,
              isTestClient,
              error: enrichedRow.error,
            };
          }
        }
        continue;
      }

      delete nextTransientErrors[name];

      const fp = (enrichedRow.totalMismatchCount || 0) > 0 ? buildParityFingerprint_(enrichedRow) : "";
      const transition = evaluateClientParityNotificationTransition_({
        name,
        enrichedRow,
        fp,
        anomalyDiffsCount: anomalyDiffs.length,
        nowIso,
        prevNotified: nextClients[name] || null,
        prevPending: nextPendingMismatches[name] || null,
        requireConsecutiveRuns: requireConsecutiveMismatchRuns,
      });
      enrichedRow.suppressedByBridgePending = Boolean(transition.suppressedByBridgePending);
      if (transition.shouldNotify) {
        newlyFlagged.push(enrichedRow);
      }
      if (transition.nextNotified) {
        nextClients[name] = transition.nextNotified;
      } else {
        delete nextClients[name];
      }
      if (transition.nextPending) {
        nextPendingMismatches[name] = transition.nextPending;
      } else {
        delete nextPendingMismatches[name];
      }
    }

    const hasPlatformRow = evalResults.some((r) => r?.clientName === "System (platform health)");
    if (!hasPlatformRow && nextClients["System (platform health)"]) {
      delete nextClients["System (platform health)"];
    }

    const isActionableMismatch_ = (r) =>
      !r.error &&
      (r.totalMismatchCount || 0) > 0 &&
      (!r.suppressedByBridgePending ||
        Boolean(nextClients[r.clientName]) ||
        Boolean(nextPendingMismatches[r.clientName]));
    const isSuppressedBridgePending_ = (r) =>
      !r.error &&
      Boolean(r.suppressedByBridgePending) &&
      !nextClients[r.clientName] &&
      !nextPendingMismatches[r.clientName];

    finalErrorClientsCount = evalResults.filter((r) => Boolean(r.error || r.lastError)).length;
    finalMismatchClientsCount = evalResults.filter(isActionableMismatch_).length;
    finalBridgePendingClientsCount = evalResults.filter(isSuppressedBridgePending_).length;
    finalMatchedClientsCount = evalResults.filter(
      (r) => !r.error && !r.lastError && ((r.totalMismatchCount || 0) === 0 || isSuppressedBridgePending_(r))
    ).length;
    finalProductionErrorClientsCount = evalResults.filter((r) => !r.isTestClient && Boolean(r.error || r.lastError)).length;
    finalTestErrorClientsCount = evalResults.filter((r) => Boolean(r.isTestClient) && Boolean(r.error || r.lastError)).length;
    finalProductionMismatchClientsCount = evalResults.filter((r) => !r.isTestClient && isActionableMismatch_(r)).length;
    finalTestMismatchClientsCount = evalResults.filter((r) => Boolean(r.isTestClient) && isActionableMismatch_(r)).length;

    if (sb && shouldPersistState) {
      try {
        const { error: parityStateErr } = await sb.from("system_config").upsert({
          key: "client_parity_monitor_state",
          value: {
            lastCheckedAt: nowIso,
            clientsChecked: evalResults.length,
            matchedClientsCount: finalMatchedClientsCount,
            mismatchClientsCount: finalMismatchClientsCount,
            bridgePendingClientsCount: finalBridgePendingClientsCount,
            productionMismatchClientsCount: finalProductionMismatchClientsCount,
            testMismatchClientsCount: finalTestMismatchClientsCount,
            errorClientsCount: finalErrorClientsCount,
            productionErrorClientsCount: finalProductionErrorClientsCount,
            testErrorClientsCount: finalTestErrorClientsCount,
            clients: nextClients,
            pendingMismatches: nextPendingMismatches,
            transientErrors: nextTransientErrors,
            baselines: nextBaselines,
          },
          description: "Hourly Dashboard, Cashflow, and zero-grid health/parity monitor state",
          updated_by: "System (Cron)",
        });
        if (parityStateErr) {
          console.warn("[checkAndNotifyClientParity] Failed persisting state:", parityStateErr.message);
        }
      } catch (err) {
        console.warn("[checkAndNotifyClientParity] Failed persisting state:", err.message);
      }
    }

    if (newlyFlagged.length > 0) {
      const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
      const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
      const appUrl = normalizeDigestAppBaseUrl_(process.env.APP_BASE_URL);
      const recipient = String(recipientOverride || process.env.DAILY_ALERTS_RECIPIENT || process.env.WATCHDOG_ALERT_EMAIL || "").trim();

      const flaggedProd = newlyFlagged.filter((c) => !(c?.isTestClient || isTestParityClient(c?.clientName)));
      const flaggedTest = newlyFlagged.filter((c) => Boolean(c?.isTestClient || isTestParityClient(c?.clientName)));
      const orderedFlagged = [...flaggedProd, ...flaggedTest];

      if (flaggedProd.length === 0 && flaggedTest.length > 0) {
        emailSubject = `Pulse parity check (test client): disparities detected (${flaggedTest.map((c) => c.clientName).join(", ")})`;
      } else if (flaggedProd.length > 0 && flaggedTest.length > 0) {
        emailSubject = `Pulse parity check: disparities detected (${flaggedProd.length} client${flaggedProd.length === 1 ? "" : "s"}, ${flaggedTest.length} test client${flaggedTest.length === 1 ? "" : "s"})`;
      } else {
        emailSubject = `Pulse parity check: disparities detected (${flaggedProd.length} client${flaggedProd.length === 1 ? "" : "s"})`;
      }

      emailHtml = buildParityAlertHtml_({
        flaggedClients: orderedFlagged,
        checkedAt: nowIso,
        clientsChecked: report?.clientsChecked || 0,
        appUrl,
      });
      const textIntro =
        flaggedProd.length === 0 && flaggedTest.length > 0
          ? `Pulse parity check scanned ${report?.clientsChecked || 0} client(s) at ${nowIso}. All live clients matched; disparities were detected on test client ${flaggedTest.map((c) => c.clientName).join(", ")}:`
          : `Pulse parity check scanned ${report?.clientsChecked || 0} client(s) at ${nowIso} and detected disparities on ${flaggedProd.length} client(s)${flaggedTest.length > 0 ? ` and ${flaggedTest.length} test client(s) (${flaggedTest.map((c) => c.clientName).join(", ")})` : ""}:`;
      emailText =
        `${textIntro}\n\n` +
        orderedFlagged
          .map((c) => {
            const label = (c?.isTestClient || isTestParityClient(c?.clientName)) ? `${c.clientName} (test client)` : c.clientName;
            const header = `${label} (Dashboard: ${c.dashboardMismatchCount || 0}, Cashflow: ${c.cashMismatchCount || 0}, Relational: ${c.relationalMismatchCount || 0}${c.error ? `, Error: ${c.error}` : ""})`;
            const lines = (c.sampleMismatches || [])
              .slice(0, 10)
              .map((m) => `  - ${m.tab} | ${m.rowLabel || m.cell} | ${m.colLabel || m.cell}: Expected=${m.sheetValue} vs Actual=${m.supabaseValue}`);
            return [header, ...lines].join("\n");
          })
          .join("\n\n") +
        `\n\nOpen Pulse Management Area: ${appUrl}/pma`;

      if (!dryRunEmail && emailPass && recipient) {
        const transporter = getSharedMailTransporter({ user: emailUser, pass: emailPass });
        await transporter.sendMail({
          from: `"Pulse" <${emailUser}>`,
          to: recipient,
          subject: emailSubject,
          text: emailText,
          html: emailHtml,
        });
        emailed = true;
        console.log(`CRON: Sent parity alert "${emailSubject}" to ${recipient}`);
        const sheets = await getSheetsClient().catch(() => null);
        const acId = getCanonicalAcSheetId();
        await logPmaActivity(sheets, {
          automationCommanderSheetId: acId,
          user: "Pulse System",
          action: "Parity Disparity Alert Sent",
          summary: `${emailSubject}: ${newlyFlagged.map((c) => c.clientName).join(", ")}`,
        }).catch(() => { });
      } else if (!recipient) {
        console.warn("CRON: Skipping parity alert email because DAILY_ALERTS_RECIPIENT / WATCHDOG_ALERT_EMAIL is not configured.");
      }
    }

    if (sb && shouldPersistTelemetry) {
      await recordParityMonitorTelemetry_(sb, {
        lastAttemptStartedAt: attemptStartedAt,
        lastStatus: "success",
        lastCompletedAt: new Date().toISOString(),
        lastSuccessAt: nowIso,
        lastDurationMs: Date.now() - attemptStartMs,
        lastError: null,
        clientsChecked: evalResults.length,
        matchedClientsCount: finalMatchedClientsCount,
        mismatchClientsCount: finalMismatchClientsCount,
        bridgePendingClientsCount: finalBridgePendingClientsCount,
        productionMismatchClientsCount: finalProductionMismatchClientsCount,
        testMismatchClientsCount: finalTestMismatchClientsCount,
        errorClientsCount: finalErrorClientsCount,
        productionErrorClientsCount: finalProductionErrorClientsCount,
        testErrorClientsCount: finalTestErrorClientsCount,
        triggerSource,
      });
    }
  } catch (err) {
    if (sb && shouldPersistTelemetry) {
      await recordParityMonitorTelemetry_(sb, {
        lastAttemptStartedAt: attemptStartedAt,
        lastStatus: "error",
        lastCompletedAt: new Date().toISOString(),
        lastDurationMs: Date.now() - attemptStartMs,
        lastError: String(err?.message || err).slice(0, 500),
        triggerSource,
      });
    }
    throw err;
  }

  return {
    success: true,
    ...report,
    clientsChecked: evalResults.length,
    matchedClientsCount: finalMatchedClientsCount,
    mismatchClientsCount: finalMismatchClientsCount,
    bridgePendingClientsCount: finalBridgePendingClientsCount,
    productionMismatchClientsCount: finalProductionMismatchClientsCount,
    testMismatchClientsCount: finalTestMismatchClientsCount,
    errorClientsCount: finalErrorClientsCount,
    productionErrorClientsCount: finalProductionErrorClientsCount,
    testErrorClientsCount: finalTestErrorClientsCount,
    results: evalResults,
    newlyFlaggedCount: newlyFlagged.length,
    flaggedClients: newlyFlagged.map((c) => c.clientName),
    emailed,
    emailSubject,
    emailHtml,
    emailText,
  };
}
