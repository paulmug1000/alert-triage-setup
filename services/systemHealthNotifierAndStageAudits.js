// Split module from services/systemHealthWatchdog.js — verbatim extraction (no logic changes).

import { getSharedMailTransporter } from "./mailTransport.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { logPmaActivity } from "./pmaLogger.js";
import { isActiveClientRow } from "../utils/helpers.js";
import { isVirtualSupabaseSheetId } from "./masterEngineService.js";
import { SYSTEM_VERSION } from "../config/version.js";
import { synthesizeAccountingInvoiceRow, synthesizeDirectCostRow, synthesizePlLineRow, synthesizeCrmDealRow, synthesizeTimeEntryRow } from "./relationalMasterService.js";
import { toSerialOrNull } from "./utils/sheetPrimitives.js";
import { WATCHDOG_STATE_KEY, buildWatchdogEmailHtml_, collectAndPersistSystemIntegrityTelemetry, getSystemHealthSummary, isTransientBridgeNetworkError_, parseTimestampMs_ } from "./systemHealthWatchdog.js";

if (typeof window !== "undefined") {
  throw new Error("systemHealthWatchdog is server-only.");
}

function extractIncidentScopeSignature_(iss) {
  const detail = String(iss?.detail || "").trim();
  const segments = detail
    .split(/[;.\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tokens = new Set();
  for (const seg of segments) {
    const lead = seg.split(/[:(—]/)[0]?.trim().toLowerCase() || "";
    const cleaned = lead
      .replace(/\b\d+(?:\.\d+)?\s*(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|ms|s|sec|secs)\s*(?:ago)?\b/gi, "")
      .replace(/\b\d+\b/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) tokens.add(cleaned.slice(0, 60));
  }
  return [...tokens].sort().join("|").slice(0, 240);
}

/**
 * Runs at the start of `/api/cron`: checks all watchdog health gates, deduplicates
 * incident notifications in `system_config`, and emails the admin on new/reminder
 * or resolved incidents.
 */
export async function checkAndNotifySystemHealth({
  recipientOverride = "",
  dryRunEmail = false,
  persistState = null,
  includeIntegrityCollection = false,
} = {}) {
  const sb = getSupabaseAdmin();
  if (sb && includeIntegrityCollection) {
    await collectAndPersistSystemIntegrityTelemetry({ sb }).catch((err) => {
      console.warn("[checkAndNotifySystemHealth] Integrity telemetry collection warning:", err?.message || err);
      return null;
    });
  }
  const summary = await getSystemHealthSummary({ bypassCache: true });
  const now = Date.now();
  const nowIso = summary.checkedAt || new Date(now).toISOString();
  const REMINDER_COOLDOWN_MS = 6 * 3600 * 1000;

  let prevState = { activeIncidents: {}, transientCounts: {}, pendingResolvedTitles: [] };
  if (sb) {
    try {
      const { data: cfgRow } = await sb
        .from("system_config")
        .select("value")
        .eq("key", WATCHDOG_STATE_KEY)
        .maybeSingle();
      if (cfgRow?.value && typeof cfgRow.value === "object") {
        prevState = {
          activeIncidents: { ...(cfgRow.value.activeIncidents || {}) },
          transientCounts: { ...(cfgRow.value.transientCounts || {}) },
          pendingResolvedTitles: Array.isArray(cfgRow.value.pendingResolvedTitles)
            ? [...cfgRow.value.pendingResolvedTitles].slice(0, 20)
            : [],
        };
      }
    } catch (err) {
      console.warn("[checkAndNotifySystemHealth] Failed reading watchdog state:", err.message);
    }
  }

  const nextActiveIncidents = {};
  const nextTransientCounts = {};
  const issuesToNotify = [];
  const currentIssueIds = new Set(summary.issues.map((i) => i.id));

  for (const iss of summary.issues) {
    const count = (Number(prevState.transientCounts?.[iss.id]) || 0) + 1;
    nextTransientCounts[iss.id] = count;
    const prevInc = prevState.activeIncidents?.[iss.id] || null;
    const scopeSig = extractIncidentScopeSignature_(iss);
    const prevScopeSig = String(prevInc?.scopeSig || "");
    const shouldNotifyByRule = iss.immediateEmail || iss.needsEmail || count >= 2;
    const lastNotifiedMs = parseTimestampMs_(prevInc?.lastNotifiedAt);
    const cooldownElapsed = !lastNotifiedMs || (now - lastNotifiedMs) >= REMINDER_COOLDOWN_MS;
    const escalated =
      Boolean(prevInc?.lastNotifiedAt) &&
      ((prevInc.severity !== "critical" && iss.severity === "critical") ||
        (prevScopeSig && scopeSig && prevScopeSig !== scopeSig && scopeSig.length > prevScopeSig.length));

    if (shouldNotifyByRule && (cooldownElapsed || escalated)) {
      issuesToNotify.push(iss);
      nextActiveIncidents[iss.id] = {
        id: iss.id,
        title: iss.title,
        severity: iss.severity,
        isTestClient: Boolean(iss.isTestClient),
        scopeSig,
        firstDetectedAt: prevInc?.firstDetectedAt || nowIso,
        lastNotifiedAt: nowIso,
      };
    } else if (prevInc) {
      nextActiveIncidents[iss.id] = {
        ...prevInc,
        title: iss.title,
        severity: iss.severity,
        isTestClient: Boolean(iss.isTestClient),
        scopeSig: scopeSig || prevScopeSig,
      };
    } else {
      nextActiveIncidents[iss.id] = {
        id: iss.id,
        title: iss.title,
        severity: iss.severity,
        isTestClient: Boolean(iss.isTestClient),
        scopeSig,
        firstDetectedAt: nowIso,
        lastNotifiedAt: null,
      };
    }
  }

  const resolvedIncidents = [];
  const resolvedCriticalProd = [];
  for (const [prevId, prevInc] of Object.entries(prevState.activeIncidents || {})) {
    if (!currentIssueIds.has(prevId) && prevInc?.lastNotifiedAt) {
      const label = prevInc.title || prevId;
      resolvedIncidents.push(label);
      if (prevInc.severity === "critical" && !prevInc.isTestClient) {
        resolvedCriticalProd.push(label);
      }
    }
  }

  const combinedResolved = [
    ...new Set([...prevState.pendingResolvedTitles, ...resolvedIncidents].filter(Boolean)),
  ].slice(0, 20);
  const activeCriticalProdCount = summary.issues.filter(
    (i) => i.severity === "critical" && !i.isTestClient
  ).length;
  const shouldSendCriticalRecovery =
    resolvedCriticalProd.length > 0 && activeCriticalProdCount === 0;
  const shouldSendEmail =
    issuesToNotify.length > 0 ||
    (summary.issues.length === 0 && combinedResolved.length > 0) ||
    shouldSendCriticalRecovery;
  const nextPendingResolvedTitles = shouldSendEmail ? [] : combinedResolved;
  let emailed = false;
  let emailSubject = "";
  let emailText = "";
  let emailHtml = "";

  if (shouldSendEmail) {
    const emailUser = process.env.PMA_EMAIL_USER || "pulse@pulsedashboard.co.uk";
    const emailPass = process.env.PMA_EMAIL_APP_PASSWORD;
    const appUrl = process.env.APP_BASE_URL || "https://app.pulsedashboard.co.uk";
    const recipient = String(recipientOverride || process.env.WATCHDOG_ALERT_EMAIL || process.env.DAILY_ALERTS_RECIPIENT || "").trim();

    const prodIssuesToNotify = issuesToNotify.filter((i) => !i?.isTestClient);
    const testIssuesToNotify = issuesToNotify.filter((i) => Boolean(i?.isTestClient));

    if (issuesToNotify.length > 0) {
      if (prodIssuesToNotify.length === 0 && testIssuesToNotify.length > 0) {
        emailSubject = `Pulse system monitor (test client): ${testIssuesToNotify.length} test client ${testIssuesToNotify.length === 1 ? "issue" : "issues"} detected`;
      } else if (prodIssuesToNotify.length > 0 && testIssuesToNotify.length > 0) {
        emailSubject = `Pulse system monitor: ${prodIssuesToNotify.length} pipeline ${prodIssuesToNotify.length === 1 ? "issue" : "issues"} and ${testIssuesToNotify.length} test client ${testIssuesToNotify.length === 1 ? "issue" : "issues"} detected`;
      } else {
        emailSubject = `Pulse system monitor: ${prodIssuesToNotify.length} pipeline ${prodIssuesToNotify.length === 1 ? "issue" : "issues"} detected`;
      }
    } else if (summary.issues.length === 0) {
      emailSubject = "Pulse system monitor: all pipeline issues resolved";
    } else {
      emailSubject = "Pulse system monitor: critical pipeline issues resolved";
    }

    emailHtml = buildWatchdogEmailHtml_({
      issues: issuesToNotify.length > 0 ? issuesToNotify : [],
      resolvedIds: combinedResolved,
      checkedAt: nowIso,
      appUrl,
    });
    const textHeader = issuesToNotify.length === 0
      ? summary.issues.length === 0
        ? `Pulse system monitor: all previously notified issues resolved as of ${nowIso}.`
        : `Pulse system monitor: critical pipeline issues resolved as of ${nowIso} (minor or test-client warnings remain).`
      : prodIssuesToNotify.length === 0 && testIssuesToNotify.length > 0
        ? `Pulse system monitor (test client): all live production clients are healthy. Detected ${testIssuesToNotify.length} test client issue(s) at ${nowIso}:`
        : `Pulse system monitor detected ${issuesToNotify.length} issue(s) at ${nowIso}:`;
    emailText =
      (issuesToNotify.length > 0
        ? `${textHeader}\n\n` +
        issuesToNotify
          .map((i) => `- [${i.isTestClient ? "test client" : i.severity}] ${i.title}: ${i.detail}`)
          .join("\n")
        : textHeader) +
      (combinedResolved.length > 0 ? `\n\nResolved: ${combinedResolved.join(", ")}` : "") +
      `\n\nOpen Pulse Management Area: ${appUrl}/pma`;

    if (!dryRunEmail) {
      const webhookUrl = String(process.env.WATCHDOG_ALERT_WEBHOOK_URL || "").trim();
      if (/^https:\/\//i.test(webhookUrl)) {
        try {
          await fetch(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
            body: JSON.stringify({
              subject: emailSubject,
              text: emailText,
              healthy: summary.healthy,
              checkedAt: nowIso,
              issues: issuesToNotify,
              resolved: combinedResolved,
            }),
          });
        } catch (whErr) {
          console.warn("[checkAndNotifySystemHealth] Alert webhook warning:", whErr?.message || whErr);
        }
      }
    }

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
      console.log(`CRON Watchdog: Sent "${emailSubject}" to ${recipient}`);
      await logPmaActivity({
        user: "Pulse System",
        action: "System Health Watchdog Alert",
        summary: emailSubject,
        details: {
          checkedAt: nowIso,
          issues: issuesToNotify.map((i) => ({ id: i.id, severity: i.severity, title: i.title, detail: i.detail })),
          resolved: combinedResolved,
        },
      }).catch(() => { });
    } else if (!recipient) {
      console.warn("CRON Watchdog: Skipping alert email because WATCHDOG_ALERT_EMAIL / DAILY_ALERTS_RECIPIENT is not configured.");
    }
  }

  const shouldPersist = persistState !== null ? Boolean(persistState) : !dryRunEmail;
  if (sb && shouldPersist) {
    try {
      const { error: wdStateErr } = await sb.from("system_config").upsert({
        key: WATCHDOG_STATE_KEY,
        value: {
          lastCheckedAt: nowIso,
          healthy: summary.healthy,
          activeIncidents: nextActiveIncidents,
          transientCounts: nextTransientCounts,
          pendingResolvedTitles: nextPendingResolvedTitles,
        },
        description: "Deduplication and cooldown state for Pulse system health watchdog alerts",
        updated_by: "System (Cron)",
      });
      if (wdStateErr) {
        console.warn("[checkAndNotifySystemHealth] Failed persisting watchdog state:", wdStateErr.message);
      }
    } catch (err) {
      console.warn("[checkAndNotifySystemHealth] Failed persisting watchdog state:", err.message);
    }
  }

  return {
    ...summary,
    notifiedIssuesCount: issuesToNotify.length,
    resolvedIncidents: combinedResolved,
    emailed,
    emailSubject,
    emailText,
    emailHtml,
  };
}

/**
 * Phase 12 Stage 4 integrity & telemetry audit (read-only):
 *   1. Detects orphan `pulse_contractor_entries.outgoing_item_id` references.
 *   2. Detects non-finite or out-of-range `delivery_pct` (< 0 or > 1) on dividend rows.
 *   3. Reports adoption telemetry: multi-dividend clients, unpinned employees/expenses/budget items, N-FY budget items.
 */
export async function auditPhase12Stage4InputsAndBudgetIntegrity({ supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return {
      ok: true,
      issues: [],
      results: [],
      summary: {
        checkedClientsCount: 0,
        multiDividendClientsCount: 0,
        unpinnedEmployeesCount: 0,
        unpinnedExpensesCount: 0,
        unpinnedBudgetItemsCount: 0,
        nFyBudgetItemsCount: 0,
        orphanContractorOutgoingFkCount: 0,
        invalidDividendDeliveryPctCount: 0,
      },
    };
  }

  const fetchAll_ = async (table, cols) => {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from(table)
        .select(cols)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`${table} query failed: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      out.push(...data);
      if (data.length < 1000) break;
    }
    return out;
  };

  const [clRes, outItems, contrEntries, budItems, employees, tkiRes] = await Promise.all([
    sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true }),
    fetchAll_("pulse_outgoing_items", "id, client_id, section, sheet_row_num, delivery_pct"),
    fetchAll_("pulse_contractor_entries", "id, client_id, outgoing_item_id"),
    fetchAll_("pulse_budget_items", "id, client_id, section, sheet_row_num, fy_start_ym, delivery_pct"),
    fetchAll_("pulse_employees", "id, client_id, sheet_row_num"),
    sb.from("tenant_key_info").select("client_id, fy_start_date"),
  ]);
  if (clRes?.error) throw new Error(`clients query failed: ${clRes.error.message}`);
  const activeClients = (clRes?.data || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));
  const activeById = new Map(activeClients.map((c) => [c.id, c]));

  const fy3EndByClientId = new Map();
  for (const t of tkiRes?.data || []) {
    const s = String(t?.fy_start_date || "").slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(s)) continue;
    const [y, m] = s.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + 36, 1));
    fy3EndByClientId.set(t.client_id, `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`);
  }

  const outIdsByClient = new Map();
  const divCountByClient = new Map();
  const issuesByClient = new Map();
  const ensureIssueRec_ = (clientId) => {
    const cl = activeById.get(clientId);
    if (!cl) return null;
    if (!issuesByClient.has(clientId)) {
      issuesByClient.set(clientId, {
        clientId,
        clientName: cl.client_name,
        orphanContractorOutgoingFkCount: 0,
        invalidDividendDeliveryPctCount: 0,
      });
    }
    return issuesByClient.get(clientId);
  };

  let unpinnedExpensesCount = 0;
  let invalidDividendDeliveryPctCount = 0;
  for (const oi of outItems) {
    if (!oi?.client_id || !activeById.has(oi.client_id)) continue;
    if (!outIdsByClient.has(oi.client_id)) outIdsByClient.set(oi.client_id, new Set());
    outIdsByClient.get(oi.client_id).add(oi.id);
    const sec = String(oi.section || "").trim().toLowerCase();
    const rn = oi.sheet_row_num != null ? Number(oi.sheet_row_num) : null;
    if (sec === "expense" && rn === null) unpinnedExpensesCount++;
    if ((sec === "dividend" || sec === "dividends") && rn !== 117 && rn !== 120 && rn !== 121 && rn !== 122 && rn !== 123) {
      divCountByClient.set(oi.client_id, (divCountByClient.get(oi.client_id) || 0) + 1);
      if (oi.delivery_pct !== null && oi.delivery_pct !== undefined && oi.delivery_pct !== "") {
        const dp = Number(oi.delivery_pct);
        if (!Number.isFinite(dp) || dp < 0 || dp > 1) {
          invalidDividendDeliveryPctCount++;
          const rec = ensureIssueRec_(oi.client_id);
          if (rec) rec.invalidDividendDeliveryPctCount++;
        }
      }
    }
  }

  let orphanContractorOutgoingFkCount = 0;
  for (const ce of contrEntries) {
    if (!ce?.client_id || !activeById.has(ce.client_id) || !ce.outgoing_item_id) continue;
    const validIds = outIdsByClient.get(ce.client_id);
    if (!validIds || !validIds.has(ce.outgoing_item_id)) {
      orphanContractorOutgoingFkCount++;
      const rec = ensureIssueRec_(ce.client_id);
      if (rec) rec.orphanContractorOutgoingFkCount++;
    }
  }

  let unpinnedEmployeesCount = 0;
  for (const emp of employees) {
    if (!emp?.client_id || !activeById.has(emp.client_id)) continue;
    if (emp.sheet_row_num === null || emp.sheet_row_num === undefined) unpinnedEmployeesCount++;
  }

  let unpinnedBudgetItemsCount = 0;
  let nFyBudgetItemsCount = 0;
  for (const bi of budItems) {
    if (!bi?.client_id || !activeById.has(bi.client_id)) continue;
    if (bi.sheet_row_num === null || bi.sheet_row_num === undefined) unpinnedBudgetItemsCount++;
    const sec = String(bi.section || "").trim().toLowerCase();
    const rn = bi.sheet_row_num != null ? Number(bi.sheet_row_num) : null;
    if ((sec === "dividend" || sec === "dividends") && rn !== 118 && rn !== 120 && rn !== 121 && rn !== 122) {
      if (bi.delivery_pct !== null && bi.delivery_pct !== undefined && bi.delivery_pct !== "") {
        const dp = Number(bi.delivery_pct);
        if (!Number.isFinite(dp) || dp < 0 || dp > 1) {
          invalidDividendDeliveryPctCount++;
          const rec = ensureIssueRec_(bi.client_id);
          if (rec) rec.invalidDividendDeliveryPctCount++;
        }
      }
    }
    const fy4Start = fy3EndByClientId.get(bi.client_id);
    const biFy = String(bi.fy_start_ym || "").trim();
    if (fy4Start && /^\d{4}-\d{2}$/.test(biFy) && biFy >= fy4Start) {
      nFyBudgetItemsCount++;
    }
  }

  let multiDividendClientsCount = 0;
  for (const cnt of divCountByClient.values()) {
    if (cnt > 1) multiDividendClientsCount++;
  }

  const issues = [...issuesByClient.values()].filter(
    (r) => r.orphanContractorOutgoingFkCount > 0 || r.invalidDividendDeliveryPctCount > 0
  );
  const results = activeClients.map((c) => {
    const rec = issuesByClient.get(c.id);
    const diffs = [];
    if (rec?.orphanContractorOutgoingFkCount > 0) {
      diffs.push({
        tab: "pulse_contractor_entries",
        cell: "outgoing_item_id",
        field: `orphan_fk (${rec.orphanContractorOutgoingFkCount})`,
      });
    }
    if (rec?.invalidDividendDeliveryPctCount > 0) {
      diffs.push({
        tab: "dividends",
        cell: "delivery_pct",
        field: `out_of_range (${rec.invalidDividendDeliveryPctCount})`,
      });
    }
    return {
      clientName: c.client_name,
      matched: diffs.length === 0,
      mismatchCount: diffs.length,
      totalMismatchCount: diffs.length,
      sampleMismatches: diffs,
    };
  });

  return {
    ok: issues.length === 0,
    issues,
    results,
    summary: {
      checkedClientsCount: activeClients.length,
      multiDividendClientsCount,
      unpinnedEmployeesCount,
      unpinnedExpensesCount,
      unpinnedBudgetItemsCount,
      nFyBudgetItemsCount,
      orphanContractorOutgoingFkCount,
      invalidDividendDeliveryPctCount,
    },
  };
}

/**
 * Phase 12 Stage 5: Read-only audit of master ingestion, comparisons, TimeComp & automators.
 * Checks:
 *   1. `accounting_invoices` rows whose `raw_row[19]` contains a JSON object but typed `credit_note_meta` is null.
 *   2. `pulse_discrepancies` rows with invalid `domain` / `side`.
 *   3. Telemetry: typed `credit_note_meta` count, `TimeComp` staff count & overflow clients,
 *      `jobs` overflow clients (`> 5001` or `> 1002`), and quarantined P&L categories count (including overflow).
 */
export async function auditPhase12Stage5MasterAndAutomatorsIntegrity({ supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return {
      ok: true,
      issues: [],
      results: [],
      summary: {
        checkedClientsCount: 0,
        typedCreditNoteMetaCount: 0,
        missingTypedCreditNoteMetaCount: 0,
        invalidDiscrepancyCount: 0,
        synthesizerDriftCount: 0,
        misalignedCrmDealsCount: 0,
        timeCompStaffCount: 0,
        overflowTimeCompClientsCount: 0,
        overflowJobsCompClientsCount: 0,
        quarantinedPlCategoriesCount: 0,
        overflowQuarantinedPlCategoriesCount: 0,
      },
    };
  }

  const fetchAll_ = async (table, cols) => {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from(table)
        .select(cols)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`${table} query failed: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      out.push(...data);
      if (data.length < 1000) break;
    }
    return out;
  };

  const [clRes, invRows, dirRows, plRows, crmRows, timeRows, discRows, jobRows, tkiRes] = await Promise.all([
    sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true }),
    fetchAll_(
      "accounting_invoices",
      "id, client_id, record_kind, external_id, invoice_number, contact_name, description, reference, issue_date, due_date, fully_paid_date, sent_to_contact, status, invoice_type, sub_total, tax_total, total, amount_paid, amount_due, currency_code, currency_rate, recharged_amount, draft_amount, line_items, credit_note_meta, raw_row"
    ),
    fetchAll_(
      "accounting_direct_costs",
      "id, client_id, external_id, txn_date, due_date, paid_date, supplier_name, description, account_name, net_amount, vat_amount, gross_amount, amount_due, amount_paid, status, reference, currency_code, currency_rate, source_type, source_id, raw_row"
    ),
    fetchAll_("accounting_pl_lines", "id, client_id, source_tab, account_name, monthly_amounts, raw_row"),
    fetchAll_(
      "crm_deals_raw",
      "id, client_id, sheet_row_num, external_id, company_name, deal_name, project_code, revenue, likelihood, status, crm_list_row, raw_row"
    ),
    fetchAll_(
      "time_entries_raw",
      "id, client_id, entry_kind, sheet_row_num, month_date, staff_name, client_label, job_label, total_hours, hours_logged, billable_amount, billable_cost, non_billable_cost, budget_hours, budget_amount, status, visibility, fte, util_target_pct, days_pattern, is_included, monthly_overrides, raw_row"
    ),
    fetchAll_("pulse_discrepancies", "id, client_id, domain, side, row_index"),
    fetchAll_("pulse_jobs", "id, client_id, tab_type"),
    sb.from("tenant_key_info").select("client_id, connector_state"),
  ]);
  if (clRes?.error) throw new Error(`clients query failed: ${clRes.error.message}`);
  const activeClients = (clRes?.data || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));
  const activeById = new Map(activeClients.map((c) => [c.id, c]));
  const connStateByClient = new Map();
  for (const t of tkiRes?.data || []) {
    if (t?.client_id && t?.connector_state && typeof t.connector_state === "object") {
      connStateByClient.set(t.client_id, t.connector_state);
    }
  }

  const canonicalizeJson_ = (v) => {
    if (Array.isArray(v)) return v.map(canonicalizeJson_);
    if (v && typeof v === "object") {
      const sorted = {};
      for (const k of Object.keys(v).sort()) sorted[k] = canonicalizeJson_(v[k]);
      return sorted;
    }
    return v;
  };
  const isCellEquiv_ = (rawVal, synthVal) => {
    if ((rawVal === null || rawVal === undefined || rawVal === "") && (synthVal === null || synthVal === undefined || synthVal === "")) {
      return true;
    }
    if (typeof rawVal === "boolean" || typeof synthVal === "boolean") {
      return String(rawVal).trim().toLowerCase() === String(synthVal).trim().toLowerCase();
    }
    const rs = String(rawVal ?? "").trim();
    const ss = String(synthVal ?? "").trim();
    if (rs === ss) return true;
    if ((rs.startsWith("{") && ss.startsWith("{")) || (rs.startsWith("[") && ss.startsWith("["))) {
      try {
        return JSON.stringify(canonicalizeJson_(JSON.parse(rs))) === JSON.stringify(canonicalizeJson_(JSON.parse(ss)));
      } catch {
        // fall through
      }
    }
    const rClean = rs.replace(/[£$€,\s]/g, "");
    const sClean = ss.replace(/[£$€,\s]/g, "");
    if (/^[-+]?\d+(?:\.\d+)?%?$/.test(rClean) && /^[-+]?\d+(?:\.\d+)?%?$/.test(sClean)) {
      const rn = rClean.endsWith("%") ? Number(rClean.slice(0, -1)) / 100 : Number(rClean);
      const sn = sClean.endsWith("%") ? Number(sClean.slice(0, -1)) / 100 : Number(sClean);
      if (Number.isFinite(rn) && Number.isFinite(sn) && Math.abs(rn - sn) <= 1e-4) return true;
    }
    const rSer = toSerialOrNull(rawVal);
    const sSer = toSerialOrNull(synthVal);
    if (rSer !== null && sSer !== null && Math.floor(rSer) === Math.floor(sSer)) return true;
    return false;
  };
  const hasRowSynthDrift_ = (rawRow, synthRow, { isNamedStaffConfig = false, overridesObj = null } = {}) => {
    const maxLen = Math.max(rawRow.length, synthRow.length);
    for (let c = 0; c < maxLen; c++) {
      if (isNamedStaffConfig && c === 4 && (rawRow[4] === undefined || rawRow[4] === null || rawRow[4] === "") && synthRow[4] === true) {
        continue;
      }
      if (overridesObj && Object.prototype.hasOwnProperty.call(overridesObj, String(c))) {
        continue;
      }
      if (!isCellEquiv_(rawRow[c], synthRow[c])) return true;
    }
    return false;
  };
  const normHdr_ = (h) => String(h ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const findHdrCol_ = (hdrs, cands) => {
    if (!Array.isArray(hdrs)) return -1;
    const normList = hdrs.map(normHdr_);
    for (const c of cands) {
      const idx = normList.indexOf(c);
      if (idx >= 0) return idx;
    }
    return -1;
  };
  const isUuidOrInt_ = (s) => /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
  const isNonUniqueId_ = (s) => {
    const u = String(s || "").trim().toUpperCase();
    return !u || u === "UPDATE" || u === "IGNORE" || u === "<IGNORE>";
  };

  const issuesByClient = new Map();
  const ensureIssueRec_ = (clientId) => {
    const cl = activeById.get(clientId);
    if (!cl) return null;
    if (!issuesByClient.has(clientId)) {
      issuesByClient.set(clientId, {
        clientId,
        clientName: cl.client_name,
        missingTypedCreditNoteMetaCount: 0,
        invalidDiscrepancyCount: 0,
        synthesizerDriftCount: 0,
        misalignedCrmDealsCount: 0,
      });
    }
    return issuesByClient.get(clientId);
  };

  let typedCreditNoteMetaCount = 0;
  let missingTypedCreditNoteMetaCount = 0;
  let synthesizerDriftCount = 0;
  let misalignedCrmDealsCount = 0;
  for (const inv of invRows) {
    if (!inv?.client_id || !activeById.has(inv.client_id)) continue;
    if (Array.isArray(inv.raw_row) && inv.raw_row.length > 0) {
      const cs = connStateByClient.get(inv.client_id) || {};
      const hdrs = (inv.record_kind || "invoice") === "revenue_line" ? (cs.rev_headers || []) : (cs.inv_headers || []);
      if (hasRowSynthDrift_(inv.raw_row, synthesizeAccountingInvoiceRow(inv, hdrs))) {
        synthesizerDriftCount++;
        const rec = ensureIssueRec_(inv.client_id);
        if (rec) rec.synthesizerDriftCount++;
      }
    }
    const hasTyped =
      inv.credit_note_meta && typeof inv.credit_note_meta === "object" && Object.keys(inv.credit_note_meta).length > 0;
    if (hasTyped) {
      typedCreditNoteMetaCount++;
      continue;
    }
    const raw19 = Array.isArray(inv.raw_row) && inv.raw_row.length > 19 ? inv.raw_row[19] : null;
    if (typeof raw19 === "string" && raw19.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(raw19);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
          missingTypedCreditNoteMetaCount++;
          const rec = ensureIssueRec_(inv.client_id);
          if (rec) rec.missingTypedCreditNoteMetaCount++;
        }
      } catch {
        // ignore unparseable legacy strings
      }
    }
  }

  for (const dir of dirRows) {
    if (!dir?.client_id || !activeById.has(dir.client_id)) continue;
    if (Array.isArray(dir.raw_row) && dir.raw_row.length > 0) {
      const cs = connStateByClient.get(dir.client_id) || {};
      if (hasRowSynthDrift_(dir.raw_row, synthesizeDirectCostRow(dir, cs.jnl_headers || []))) {
        synthesizerDriftCount++;
        const rec = ensureIssueRec_(dir.client_id);
        if (rec) rec.synthesizerDriftCount++;
      }
    }
  }

  for (const pl of plRows) {
    if (!pl?.client_id || !activeById.has(pl.client_id)) continue;
    if (Array.isArray(pl.raw_row) && pl.raw_row.length > 0) {
      if (hasRowSynthDrift_(pl.raw_row, synthesizePlLineRow(pl))) {
        synthesizerDriftCount++;
        const rec = ensureIssueRec_(pl.client_id);
        if (rec) rec.synthesizerDriftCount++;
      }
    }
  }

  for (const crm of crmRows) {
    if (!crm?.client_id || !activeById.has(crm.client_id)) continue;
    const cs = connStateByClient.get(crm.client_id) || {};
    const crmHdrs = Array.isArray(cs.crm_raw_headers) ? cs.crm_raw_headers : [];
    const hasRaw = Array.isArray(crm.raw_row) && crm.raw_row.some((v) => v !== "" && v !== null && v !== undefined);
    if (hasRaw && hasRowSynthDrift_(crm.raw_row, synthesizeCrmDealRow(crm, crmHdrs))) {
      synthesizerDriftCount++;
      const rec = ensureIssueRec_(crm.client_id);
      if (rec) rec.synthesizerDriftCount++;
    }
    const lr = Array.isArray(crm.crm_list_row) ? crm.crm_list_row : [];
    const hasLr = lr.some((v) => v !== "" && v !== null && v !== undefined);
    if (hasRaw && hasLr) {
      let misaligned = false;
      const dDeal = String(crm.deal_name ?? "").trim();
      const dCode = String(crm.project_code ?? "").trim();
      const lrDeal = String(lr[1] ?? "").trim();
      const lrCode = String(lr[2] ?? "").trim();
      const lrRev = Number(String(lr[3] ?? "").replace(/[£$€,\s]/g, "")) || 0;
      const dRev = Number(crm.revenue) || 0;
      if ((dDeal !== lrDeal) || (dCode !== lrCode) || Math.abs(dRev - lrRev) > 0.01) {
        misaligned = true;
      }
      const extId = String(crm.external_id ?? "").trim();
      const lrExt = String(lr[13] ?? "").trim();
      if (!misaligned && !isNonUniqueId_(extId) && !isNonUniqueId_(lrExt) && extId !== lrExt) {
        misaligned = true;
      }
      const cId = findHdrCol_(crmHdrs, ["id", "opportunityid", "taskid", "dealid", "externalid"]);
      if (!misaligned && cId >= 0) {
        const rawId = String(crm.raw_row[cId] ?? "").trim();
        if (
          !isNonUniqueId_(rawId) &&
          !isNonUniqueId_(lrCode) &&
          isUuidOrInt_(rawId) &&
          isUuidOrInt_(lrCode) &&
          rawId.toLowerCase() !== lrCode.toLowerCase()
        ) {
          misaligned = true;
        }
      } else if (!misaligned && cId < 0) {
        const cComp = findHdrCol_(crmHdrs, ["client", "company", "companyname", "clientname"]);
        const cDeal = findHdrCol_(crmHdrs, ["job", "dealname", "name", "title", "projectname"]);
        if (cComp >= 0 && cDeal >= 0) {
          const rComp = String(crm.raw_row[cComp] ?? "").trim().toLowerCase();
          const rDeal = String(crm.raw_row[cDeal] ?? "").trim().toLowerCase();
          const lrComp = String(lr[0] ?? "").trim().toLowerCase();
          if ((rComp && lrComp && rComp !== lrComp) || (rDeal && lrDeal && rDeal !== lrDeal.toLowerCase())) {
            misaligned = true;
          }
        }
      }
      if (misaligned) {
        misalignedCrmDealsCount++;
        const rec = ensureIssueRec_(crm.client_id);
        if (rec) rec.misalignedCrmDealsCount++;
      }
    }
  }

  let timeCompStaffCount = 0;
  const staffCountByClient = new Map();
  for (const tr of timeRows) {
    if (!tr?.client_id || !activeById.has(tr.client_id)) continue;
    if (Array.isArray(tr.raw_row) && tr.raw_row.length > 0) {
      const cs = connStateByClient.get(tr.client_id) || {};
      const hdrs = tr.entry_kind === "project_month" ? (cs.time_projects_headers || []) : (cs.time_data_headers || []);
      const isNamedCfg = tr.entry_kind === "staff_config" && String(tr.staff_name || tr.raw_row[0] || "").trim() !== "";
      if (
        hasRowSynthDrift_(tr.raw_row, synthesizeTimeEntryRow(tr, hdrs), {
          isNamedStaffConfig: isNamedCfg,
          overridesObj: tr.entry_kind === "staff_config" ? tr.monthly_overrides : null,
        })
      ) {
        synthesizerDriftCount++;
        const rec = ensureIssueRec_(tr.client_id);
        if (rec) rec.synthesizerDriftCount++;
      }
    }
    if (tr.entry_kind !== "staff_config") continue;
    if (!String(tr.staff_name || "").trim()) continue;
    timeCompStaffCount++;
    staffCountByClient.set(tr.client_id, (staffCountByClient.get(tr.client_id) || 0) + 1);
  }
  let overflowTimeCompClientsCount = 0;
  for (const cnt of staffCountByClient.values()) {
    if (cnt > 51) overflowTimeCompClientsCount++;
  }

  const validDomains = new Set(["inv", "dir", "crm"]);
  const validSides = new Set(["app_vs_pulse", "pulse_vs_app", "meta"]);
  let invalidDiscrepancyCount = 0;
  for (const d of discRows) {
    if (!d?.client_id || !activeById.has(d.client_id)) continue;
    if (!validDomains.has(String(d.domain || "")) || !validSides.has(String(d.side || ""))) {
      invalidDiscrepancyCount++;
      const rec = ensureIssueRec_(d.client_id);
      if (rec) rec.invalidDiscrepancyCount++;
    }
  }

  const jobsCountByClient = new Map();
  for (const j of jobRows) {
    if (!j?.client_id || !activeById.has(j.client_id)) continue;
    const mode = String(j.tab_type || "").toLowerCase() === "pipeline" ? "pipe" : "conf";
    const key = `${j.client_id}:${mode}`;
    jobsCountByClient.set(key, (jobsCountByClient.get(key) || 0) + 1);
  }
  const overflowJobClients = new Set();
  for (const [key, cnt] of jobsCountByClient.entries()) {
    const [cid, mode] = key.split(":");
    if ((mode === "pipe" && cnt > 1002) || (mode === "conf" && cnt > 5001)) {
      overflowJobClients.add(cid);
    }
  }

  let quarantinedPlCategoriesCount = 0;
  let overflowQuarantinedPlCategoriesCount = 0;
  for (const t of tkiRes?.data || []) {
    if (!t?.client_id || !activeById.has(t.client_id)) continue;
    const plMeta = t?.connector_state?.pl_comp_meta;
    if (!plMeta || typeof plMeta !== "object") continue;
    const seed = Array.isArray(plMeta.seedColsAtoE) ? plMeta.seedColsAtoE : [];
    for (let r0 = 179; r0 <= 228 && r0 < seed.length; r0++) {
      if (String(seed[r0]?.[1] || "").trim()) quarantinedPlCategoriesCount++;
    }
    const extra = Array.isArray(plMeta.quarantinedCategories) ? plMeta.quarantinedCategories : [];
    for (const item of extra) {
      if (String(item || "").trim()) {
        quarantinedPlCategoriesCount++;
        overflowQuarantinedPlCategoriesCount++;
      }
    }
  }

  const issues = [...issuesByClient.values()].filter(
    (r) =>
      r.missingTypedCreditNoteMetaCount > 0 ||
      r.invalidDiscrepancyCount > 0 ||
      r.synthesizerDriftCount > 0 ||
      r.misalignedCrmDealsCount > 0
  );
  const results = activeClients.map((c) => {
    const rec = issuesByClient.get(c.id);
    const diffs = [];
    if (rec?.missingTypedCreditNoteMetaCount > 0) {
      diffs.push({
        tab: "accounting_invoices",
        cell: "credit_note_meta",
        field: `missing_typed (${rec.missingTypedCreditNoteMetaCount})`,
      });
    }
    if (rec?.invalidDiscrepancyCount > 0) {
      diffs.push({
        tab: "pulse_discrepancies",
        cell: "domain/side",
        field: `invalid_enum (${rec.invalidDiscrepancyCount})`,
      });
    }
    if (rec?.synthesizerDriftCount > 0) {
      diffs.push({
        tab: "master_synthesizers",
        cell: "raw_row",
        field: `synth_drift (${rec.synthesizerDriftCount})`,
      });
    }
    if (rec?.misalignedCrmDealsCount > 0) {
      diffs.push({
        tab: "crm_deals_raw",
        cell: "crm_list_row",
        field: `row_align_drift (${rec.misalignedCrmDealsCount})`,
      });
    }
    return {
      clientName: c.client_name,
      matched: diffs.length === 0,
      mismatchCount: diffs.length,
      totalMismatchCount: diffs.length,
      sampleMismatches: diffs,
    };
  });

  return {
    ok: issues.length === 0,
    issues,
    results,
    summary: {
      checkedClientsCount: activeClients.length,
      typedCreditNoteMetaCount,
      missingTypedCreditNoteMetaCount,
      invalidDiscrepancyCount,
      synthesizerDriftCount,
      misalignedCrmDealsCount,
      timeCompStaffCount,
      overflowTimeCompClientsCount,
      overflowJobsCompClientsCount: overflowJobClients.size,
      quarantinedPlCategoriesCount,
      overflowQuarantinedPlCategoriesCount,
    },
  };
}

/**
 * Phase 12 Stage 6: Read-only audit of bank reconciliation & cashflow recon integrity.
 * Checks:
 *   1. `bank_recon_items` with orphan `period_id` (missing from active `bank_recon_periods`)
 *      or invalid `item_type` (outside `reconciled`, `unreconciled`, `non_cash`, `pl_add`).
 *   2. Completed `bank_recon_periods` (`is_complete = true`) where non-zero `pl_adds_json`
 *      category count mismatches `pulse_pl_adjustments` row count for `(client_id, month_key)`.
 */
export async function auditPhase12Stage6ReconIntegrity({ supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return {
      ok: true,
      issues: [],
      results: [],
      summary: {
        checkedClientsCount: 0,
        reconPeriodsCount: 0,
        completedPeriodsCount: 0,
        reconciledTxnsCount: 0,
        unreconciledTxnsCount: 0,
        overflowTxnPeriodsCount: 0,
        orphanReconItemFkCount: 0,
        invalidReconItemTypeCount: 0,
        driftedPlAdjustmentsPeriodsCount: 0,
      },
    };
  }

  const fetchAll_ = async (table, cols) => {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from(table)
        .select(cols)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`${table} query failed: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      out.push(...data);
      if (data.length < 1000) break;
    }
    return out;
  };

  const [clRes, periods, items, plAdjs] = await Promise.all([
    sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true }),
    fetchAll_("bank_recon_periods", "id, client_id, month_key, is_complete, pl_adds_json"),
    fetchAll_("bank_recon_items", "id, client_id, period_id, month_key, item_type"),
    fetchAll_("pulse_pl_adjustments", "id, client_id, month_key, account_name, amount"),
  ]);
  if (clRes?.error) throw new Error(`clients query failed: ${clRes.error.message}`);
  const activeClients = (clRes?.data || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));
  const activeById = new Map(activeClients.map((c) => [c.id, c]));

  const periodIdsByClient = new Map();
  let reconPeriodsCount = 0;
  let completedPeriodsCount = 0;
  for (const p of periods) {
    if (!p?.client_id || !activeById.has(p.client_id)) continue;
    reconPeriodsCount++;
    if (p.is_complete) completedPeriodsCount++;
    if (!periodIdsByClient.has(p.client_id)) periodIdsByClient.set(p.client_id, new Set());
    periodIdsByClient.get(p.client_id).add(p.id);
  }

  const issuesByClient = new Map();
  const ensureIssueRec_ = (clientId) => {
    const cl = activeById.get(clientId);
    if (!cl) return null;
    if (!issuesByClient.has(clientId)) {
      issuesByClient.set(clientId, {
        clientId,
        clientName: cl.client_name,
        orphanReconItemFkCount: 0,
        invalidReconItemTypeCount: 0,
        driftedPlAdjustmentsPeriodsCount: 0,
      });
    }
    return issuesByClient.get(clientId);
  };

  const validItemTypes = new Set(["reconciled", "unreconciled", "non_cash", "pl_add"]);
  const recCountsByPeriod = new Map();
  const unrecCountsByPeriod = new Map();
  let reconciledTxnsCount = 0;
  let unreconciledTxnsCount = 0;
  let orphanReconItemFkCount = 0;
  let invalidReconItemTypeCount = 0;
  for (const it of items) {
    if (!it?.client_id || !activeById.has(it.client_id)) continue;
    const validPeriodIds = periodIdsByClient.get(it.client_id);
    if (it.period_id && (!validPeriodIds || !validPeriodIds.has(it.period_id))) {
      orphanReconItemFkCount++;
      const rec = ensureIssueRec_(it.client_id);
      if (rec) rec.orphanReconItemFkCount++;
    }
    const iType = String(it.item_type || "");
    if (!validItemTypes.has(iType)) {
      invalidReconItemTypeCount++;
      const rec = ensureIssueRec_(it.client_id);
      if (rec) rec.invalidReconItemTypeCount++;
    }
    const pk = `${it.client_id}:${it.month_key}`;
    if (iType === "reconciled") {
      reconciledTxnsCount++;
      recCountsByPeriod.set(pk, (recCountsByPeriod.get(pk) || 0) + 1);
    } else if (iType === "unreconciled") {
      unreconciledTxnsCount++;
      unrecCountsByPeriod.set(pk, (unrecCountsByPeriod.get(pk) || 0) + 1);
    }
  }

  let overflowTxnPeriodsCount = 0;
  const allPeriodKeys = new Set([...recCountsByPeriod.keys(), ...unrecCountsByPeriod.keys()]);
  for (const pk of allPeriodKeys) {
    if ((recCountsByPeriod.get(pk) || 0) > 148 || (unrecCountsByPeriod.get(pk) || 0) > 57) {
      overflowTxnPeriodsCount++;
    }
  }

  const adjCountByPeriod = new Map();
  for (const a of plAdjs) {
    if (!a?.client_id || !activeById.has(a.client_id)) continue;
    const amt = Number(a.amount) || 0;
    if (Math.abs(amt) < 0.005) continue;
    const pk = `${a.client_id}:${a.month_key}`;
    adjCountByPeriod.set(pk, (adjCountByPeriod.get(pk) || 0) + 1);
  }

  let driftedPlAdjustmentsPeriodsCount = 0;
  for (const p of periods) {
    if (!p?.client_id || !activeById.has(p.client_id) || !p.is_complete) continue;
    const plJson = Array.isArray(p.pl_adds_json) ? p.pl_adds_json : [];
    const expectedCount = plJson.filter((e) => {
      const rawAmt = e?.amount;
      const amtNum = typeof rawAmt === "number" ? rawAmt : parseFloat(String(rawAmt || "").replace(/[£$€,\s]/g, "")) || 0;
      return Math.abs(amtNum) >= 0.005;
    }).length;
    const pk = `${p.client_id}:${p.month_key}`;
    const actualCount = adjCountByPeriod.get(pk) || 0;
    if (expectedCount !== actualCount) {
      driftedPlAdjustmentsPeriodsCount++;
      const rec = ensureIssueRec_(p.client_id);
      if (rec) rec.driftedPlAdjustmentsPeriodsCount++;
    }
  }

  const issues = [...issuesByClient.values()].filter(
    (r) =>
      r.orphanReconItemFkCount > 0 ||
      r.invalidReconItemTypeCount > 0 ||
      r.driftedPlAdjustmentsPeriodsCount > 0
  );
  const results = activeClients.map((c) => {
    const rec = issuesByClient.get(c.id);
    const diffs = [];
    if (rec?.orphanReconItemFkCount > 0) {
      diffs.push({
        tab: "bank_recon_items",
        cell: "period_id",
        field: `orphan_fk (${rec.orphanReconItemFkCount})`,
      });
    }
    if (rec?.invalidReconItemTypeCount > 0) {
      diffs.push({
        tab: "bank_recon_items",
        cell: "item_type",
        field: `invalid_enum (${rec.invalidReconItemTypeCount})`,
      });
    }
    if (rec?.driftedPlAdjustmentsPeriodsCount > 0) {
      diffs.push({
        tab: "pulse_pl_adjustments",
        cell: "pl_adds_json",
        field: `count_drift (${rec.driftedPlAdjustmentsPeriodsCount})`,
      });
    }
    return {
      clientName: c.client_name,
      matched: diffs.length === 0,
      mismatchCount: diffs.length,
      totalMismatchCount: diffs.length,
      sampleMismatches: diffs,
    };
  });

  return {
    ok: issues.length === 0,
    issues,
    results,
    summary: {
      checkedClientsCount: activeClients.length,
      reconPeriodsCount,
      completedPeriodsCount,
      reconciledTxnsCount,
      unreconciledTxnsCount,
      overflowTxnPeriodsCount,
      orphanReconItemFkCount,
      invalidReconItemTypeCount,
      driftedPlAdjustmentsPeriodsCount,
    },
  };
}

/**
 * Phase 12 Stage 7: Read-only audit of EoM / MgmtRep & client setup metadata integrity.
 * Checks:
 *   1. `pulse_year0_lines` rows with populated `raw_row[55..68]` (BD:BQ) but empty typed
 *      `breakdown_label` and empty `breakdown_months`.
 *   2. `tenant_key_info` rows where `bank_account_details` is non-empty yet shorter than
 *      `tracked_bank_accounts` (legacy 10-account truncation signature).
 */
export async function auditPhase12Stage7EomAndSetupIntegrity({ supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return {
      ok: true,
      issues: [],
      results: [],
      summary: {
        checkedClientsCount: 0,
        year0LinesWithTypedBreakdownCount: 0,
        missingTypedYear0BreakdownCount: 0,
        overflowLeadSourceClientsCount: 0,
        overflowBankAccountClientsCount: 0,
        mismatchedBankAccountDetailsCount: 0,
      },
    };
  }

  const fetchAll_ = async (table, cols) => {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from(table)
        .select(cols)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`${table} query failed: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      out.push(...data);
      if (data.length < 1000) break;
    }
    return out;
  };

  const [clRes, y0Rows, tkiRes] = await Promise.all([
    sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true }),
    fetchAll_("pulse_year0_lines", "id, client_id, row_index, breakdown_label, breakdown_months, breakdown_total, raw_row"),
    sb.from("tenant_key_info").select("client_id, tracked_bank_accounts, bank_account_details, lead_sources"),
  ]);
  if (clRes?.error) throw new Error(`clients query failed: ${clRes.error.message}`);
  const activeClients = (clRes?.data || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));
  const activeById = new Map(activeClients.map((c) => [c.id, c]));

  const issuesByClient = new Map();
  const ensureIssueRec_ = (clientId) => {
    const cl = activeById.get(clientId);
    if (!cl) return null;
    if (!issuesByClient.has(clientId)) {
      issuesByClient.set(clientId, {
        clientId,
        clientName: cl.client_name,
        missingTypedYear0BreakdownCount: 0,
        mismatchedBankAccountDetailsCount: 0,
      });
    }
    return issuesByClient.get(clientId);
  };

  let year0LinesWithTypedBreakdownCount = 0;
  let missingTypedYear0BreakdownCount = 0;
  for (const r of y0Rows) {
    if (!r?.client_id || !activeById.has(r.client_id)) continue;
    const hasTypedMonths = Array.isArray(r.breakdown_months) && r.breakdown_months.some((v) => v !== "" && v !== null && v !== undefined);
    const hasTypedLabel = Boolean(String(r.breakdown_label || "").trim());
    if (hasTypedMonths || hasTypedLabel) {
      year0LinesWithTypedBreakdownCount++;
      continue;
    }
    const raw = Array.isArray(r.raw_row) ? r.raw_row : [];
    const hasRawBd = raw.slice(55, 69).some((v) => v !== "" && v !== null && v !== undefined);
    if (hasRawBd) {
      missingTypedYear0BreakdownCount++;
      const rec = ensureIssueRec_(r.client_id);
      if (rec) rec.missingTypedYear0BreakdownCount++;
    }
  }

  let overflowLeadSourceClientsCount = 0;
  let overflowBankAccountClientsCount = 0;
  let mismatchedBankAccountDetailsCount = 0;
  for (const t of tkiRes?.data || []) {
    if (!t?.client_id || !activeById.has(t.client_id)) continue;
    const leads = Array.isArray(t.lead_sources) ? t.lead_sources : [];
    if (leads.length > 41) overflowLeadSourceClientsCount++;
    const tracked = Array.isArray(t.tracked_bank_accounts) ? t.tracked_bank_accounts.filter((x) => String(x || "").trim()) : [];
    const details = Array.isArray(t.bank_account_details) ? t.bank_account_details.filter((x) => String(x?.name || "").trim()) : [];
    if (tracked.length > 10) overflowBankAccountClientsCount++;
    if (details.length > 0 && details.length < tracked.length) {
      mismatchedBankAccountDetailsCount++;
      const rec = ensureIssueRec_(t.client_id);
      if (rec) rec.mismatchedBankAccountDetailsCount++;
    }
  }

  const issues = [...issuesByClient.values()].filter(
    (r) => r.missingTypedYear0BreakdownCount > 0 || r.mismatchedBankAccountDetailsCount > 0
  );
  const results = activeClients.map((c) => {
    const rec = issuesByClient.get(c.id);
    const diffs = [];
    if (rec?.missingTypedYear0BreakdownCount > 0) {
      diffs.push({
        tab: "pulse_year0_lines",
        cell: "breakdown_months",
        field: `missing_typed (${rec.missingTypedYear0BreakdownCount})`,
      });
    }
    if (rec?.mismatchedBankAccountDetailsCount > 0) {
      diffs.push({
        tab: "tenant_key_info",
        cell: "bank_account_details",
        field: `truncated_details (${rec.mismatchedBankAccountDetailsCount})`,
      });
    }
    return {
      clientName: c.client_name,
      matched: diffs.length === 0,
      mismatchCount: diffs.length,
      totalMismatchCount: diffs.length,
      sampleMismatches: diffs,
    };
  });

  return {
    ok: issues.length === 0,
    issues,
    results,
    summary: {
      checkedClientsCount: activeClients.length,
      year0LinesWithTypedBreakdownCount,
      missingTypedYear0BreakdownCount,
      overflowLeadSourceClientsCount,
      overflowBankAccountClientsCount,
      mismatchedBankAccountDetailsCount,
    },
  };
}

/**
 * Phase 12 Stage 8: Read-only audit of Rule 17 permanent live Google Sheet Bridge
 * health and unified system version telemetry across active tenants.
 */
export async function auditPhase12Stage8FirewallAndBridgeHealth({
  supabase = null,
  nowMs = Date.now(),
} = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return {
      ok: true,
      issues: [],
      results: [],
      summary: {
        checkedClientsCount: 0,
        liveBridgedClientsCount: 0,
        pureSupabaseClientsCount: 0,
        nonTransientBridgeErrorCount: 0,
        staleLiveBridgeCount: 0,
        systemVersion: SYSTEM_VERSION,
      },
    };
  }

  const clRes = await sb
    .from("clients")
    .select("id, client_name, status, client_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (clRes?.error) throw new Error(`clients query failed: ${clRes.error.message}`);

  const activeClients = (clRes?.data || []).filter((c) => Boolean(c?.client_name) && isActiveClientRow(c));

  let liveBridgedClientsCount = 0;
  let pureSupabaseClientsCount = 0;
  let nonTransientBridgeErrorCount = 0;
  let staleLiveBridgeCount = 0;
  const issues = [];
  const results = [];

  for (const c of activeClients) {
    const bridgeMode = String(c?.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
    const bridgeState = c?.metadata?.sheet_bridge_state && typeof c.metadata.sheet_bridge_state === "object"
      ? c.metadata.sheet_bridge_state
      : {};
    const hasLiveGoogleBridge =
      bridgeMode === "live" &&
      Boolean(c?.client_sheet_id) &&
      !isVirtualSupabaseSheetId(c.client_sheet_id);

    if (hasLiveGoogleBridge) liveBridgedClientsCount++;
    else pureSupabaseClientsCount++;

    const lastErr = String(bridgeState?.lastError || "").trim();
    const clientNonTransientErr = Boolean(lastErr && !isTransientBridgeNetworkError_(lastErr));
    let clientStaleBridge = false;
    let staleHours = null;

    if (hasLiveGoogleBridge) {
      const lastSuccessMs = parseTimestampMs_(bridgeState?.lastSuccessAt);
      const hasExplicitNullSuccess =
        Object.prototype.hasOwnProperty.call(bridgeState, "lastSuccessAt") ||
        Boolean(bridgeState?.lastOutboundAt || bridgeState?.lastInboundAt || bridgeState?.lastOutboundCheckedAt);
      if (!lastSuccessMs && hasExplicitNullSuccess) {
        clientStaleBridge = true;
      } else if (lastSuccessMs > 0 && nowMs - lastSuccessMs > 24 * 3600 * 1000) {
        clientStaleBridge = true;
        staleHours = Math.round((nowMs - lastSuccessMs) / 3600000);
      }
    }

    const diffs = [];
    if (clientNonTransientErr) {
      nonTransientBridgeErrorCount++;
      diffs.push({
        tab: "sheet_bridge_state",
        cell: "lastError",
        field: `non_transient_error (${lastErr.slice(0, 80)})`,
      });
    }
    if (clientStaleBridge) {
      staleLiveBridgeCount++;
      diffs.push({
        tab: "sheet_bridge_state",
        cell: "lastSuccessAt",
        field: staleHours !== null ? `stale_${staleHours}h` : "missing_last_success_at",
      });
    }

    if (clientNonTransientErr || clientStaleBridge) {
      issues.push({
        clientId: c.id,
        clientName: c.client_name,
        nonTransientBridgeErrorCount: clientNonTransientErr ? 1 : 0,
        staleLiveBridgeCount: clientStaleBridge ? 1 : 0,
        lastError: clientNonTransientErr ? lastErr.slice(0, 120) : "",
        staleHours,
      });
    }

    results.push({
      clientName: c.client_name,
      matched: diffs.length === 0,
      mismatchCount: diffs.length,
      totalMismatchCount: diffs.length,
      sampleMismatches: diffs,
    });
  }

  return {
    ok: issues.length === 0,
    issues,
    results,
    summary: {
      checkedClientsCount: activeClients.length,
      liveBridgedClientsCount,
      pureSupabaseClientsCount,
      nonTransientBridgeErrorCount,
      staleLiveBridgeCount,
      systemVersion: SYSTEM_VERSION,
    },
  };
}
