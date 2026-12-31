/**
 * Server-only helper enriching `crm_override_stale` proactive alerts with:
 *   1. `totalInvoiced` (real non-placeholder, non-draft invoices) and `jobRevenue`
 *   2. `initialDiscrepancyFirstSeen` (earliest matching CRM discrepancy alert `first_seen_at`,
 *      falling back to override `forcedAt`)
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { parseMoney } from "../utils/formatMoney.js";
import { classifyRevenueMismatchInvoiceSlot, isDraftInvoice } from "../utils/helpers.js";
import { normalizeOverrideProjectCode } from "../utils/crmSyncPermissions.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/crmOverrideStaleEnrichmentHelper.js must never run in browser code."
  );
}

const CRM_DISCREPANCY_ALERT_TYPES = [
  "crmPipeDashDiscr",
  "crmConfDashDiscr",
  "crmPipeAppDiscr",
  "crmConfAppDiscr",
];

function r2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function minIso_(a, b) {
  const msA = a ? Date.parse(String(a)) : NaN;
  const msB = b ? Date.parse(String(b)) : NaN;
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA <= msB ? String(a) : String(b);
  }
  if (Number.isFinite(msA)) return String(a);
  if (Number.isFinite(msB)) return String(b);
  return "";
}

function extractCodesFromPulseAlertRow_(row) {
  const out = new Set();
  const payload = row?.payload && typeof row.payload === "object" ? row.payload : {};
  const candidates = [
    payload.projectCode,
    payload.entityMeta?.entityKey,
    payload.appSnapshot?.projectCode,
    payload.pulseSnapshot?.projectCode,
    payload.summary?.projectCode,
    payload.metadata?.projectCode,
  ];
  for (const c of candidates) {
    const norm = normalizeOverrideProjectCode(c);
    if (norm) out.add(norm);
  }
  const sk = String(row?.subject_key || "").trim();
  if (sk) {
    const parts = sk.split(":");
    if (parts.length >= 2) {
      const last = normalizeOverrideProjectCode(parts[parts.length - 1]);
      if (last) out.add(last);
    }
  }
  return out;
}

/**
 * Looks up the earliest `first_seen_at` across CRM discrepancy alerts for a client,
 * keyed by `job_id` and normalized `project_code`. Bounded to 500 earliest rows.
 */
export async function lookupEarliestCrmDiscrepancyFirstSeen({
  supabase = null,
  clientId = null,
  jobIds = [],
  projectCodesNorm = [],
} = {}) {
  const byJobId = new Map();
  const byCodeNorm = new Map();
  if (!clientId) return { byJobId, byCodeNorm };

  const targetJobIds = new Set((jobIds || []).filter(Boolean).map(String));
  const targetCodes = new Set(
    (projectCodesNorm || []).map((c) => normalizeOverrideProjectCode(c)).filter(Boolean)
  );
  if (targetJobIds.size === 0 && targetCodes.size === 0) {
    return { byJobId, byCodeNorm };
  }

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { byJobId, byCodeNorm };

  try {
    const { data, error } = await sb
      .from("pulse_alerts")
      .select("job_id, subject_key, first_seen_at, payload")
      .eq("client_id", clientId)
      .in("alert_type", CRM_DISCREPANCY_ALERT_TYPES)
      .order("first_seen_at", { ascending: true })
      .limit(500);
    if (error || !Array.isArray(data)) {
      return { byJobId, byCodeNorm };
    }

    for (const row of data) {
      const firstSeen = row?.first_seen_at ? String(row.first_seen_at) : "";
      if (!firstSeen) continue;
      if (row.job_id) {
        const jId = String(row.job_id);
        if (targetJobIds.has(jId)) {
          const prev = byJobId.get(jId);
          byJobId.set(jId, prev ? minIso_(prev, firstSeen) : firstSeen);
        }
      }
      if (targetCodes.size > 0) {
        const codes = extractCodesFromPulseAlertRow_(row);
        for (const c of codes) {
          if (targetCodes.has(c)) {
            const prev = byCodeNorm.get(c);
            byCodeNorm.set(c, prev ? minIso_(prev, firstSeen) : firstSeen);
          }
        }
      }
    }
  } catch {
    // Non-fatal: falls back to override forcedAt timestamp
  }

  return { byJobId, byCodeNorm };
}

function sumRealInvoicedForInvoices_(invoices = []) {
  let total = 0;
  for (const inv of invoices) {
    if (!inv) continue;
    const rawAmt = inv.amountNum !== undefined ? inv.amountNum : inv.amountRaw ?? inv.amount;
    const amt = typeof rawAmt === "number" ? rawAmt : parseMoney(rawAmt);
    if (!Number.isFinite(amt) || Math.abs(amt) <= 0.004) continue;
    const ref = String(inv.invoiceRef ?? inv.invoice_ref ?? "").trim();
    const status = String(inv.status ?? "").trim();
    const cls = classifyRevenueMismatchInvoiceSlot(ref, status);
    if (cls.isAutoPlaceholder || cls.isManualPlaceholder) continue;
    if (isDraftInvoice(ref, status)) continue;
    total += amt;
  }
  return r2_(total);
}

/**
 * Enriches `crm_override_stale` alert objects in-place (and returns them) with
 * `totalInvoiced`, `hasMatchedJob`, `jobRevenue`, `initialDiscrepancyFirstSeen`,
 * and `currencySymbol`. Uses `relBundle` when provided to avoid extra DB queries.
 */
export async function enrichStaleCrmOverrideAlerts({
  supabase = null,
  clientId = null,
  staleAlerts = [],
  overridesMap = new Map(),
  relBundle = null,
} = {}) {
  if (!clientId || !Array.isArray(staleAlerts) || staleAlerts.length === 0) {
    return staleAlerts;
  }

  const sb = supabase || getSupabaseAdmin();
  const codesNorm = [];
  const jobIdsFromOverrides = [];
  const needsLiveDiscrLookup = [];

  for (const alert of staleAlerts) {
    const codeNorm = normalizeOverrideProjectCode(alert?.projectCode || alert?.metadata?.projectCode);
    if (!codeNorm) continue;
    codesNorm.push(codeNorm);
    const ovRow = overridesMap instanceof Map ? overridesMap.get(codeNorm) : null;
    if (ovRow?.job_id) jobIdsFromOverrides.push(String(ovRow.job_id));

    const m = alert?.metadata || {};
    const hasPersistedDiscrTs = Boolean(
      m.staleStage?.discrepancyFirstSeenAt ||
        (Array.isArray(m.staleFields) && m.staleFields.some((sf) => sf?.discrepancyFirstSeenAt))
    );
    if (!hasPersistedDiscrTs) {
      needsLiveDiscrLookup.push(codeNorm);
    }
  }

  // 1. Resolve matching jobs & real invoices (prefer relBundle to save queries)
  const jobByCodeNorm = new Map();
  const jobById = new Map();
  const invoicesByJobId = new Map();
  let currencySymbol = String(relBundle?.tenantKeyInfo?.currency_symbol || "").trim() || "";

  const bundleJobs = [
    ...(Array.isArray(relBundle?.confirmedJobs) ? relBundle.confirmedJobs : []),
    ...(Array.isArray(relBundle?.pipelineJobs) ? relBundle.pipelineJobs : []),
  ];
  if (bundleJobs.length > 0) {
    for (const bj of bundleJobs) {
      const codeN = normalizeOverrideProjectCode(bj.projectCode ?? bj.project_code);
      if (codeN && !jobByCodeNorm.has(codeN)) jobByCodeNorm.set(codeN, bj);
      if (bj.id) {
        jobById.set(String(bj.id), bj);
        if (Array.isArray(bj.allInvoices)) {
          invoicesByJobId.set(String(bj.id), bj.allInvoices);
        }
      }
    }
  } else if (sb && (codesNorm.length > 0 || jobIdsFromOverrides.length > 0)) {
    try {
      const { data: jobsData } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_jobs")
          .select("id, project_code, revenue, tab_type")
          .eq("client_id", clientId)
          .order("id", { ascending: true })
          .range(from, to)
      );
      const codeSet = new Set(codesNorm);
      const idSet = new Set(jobIdsFromOverrides);
      const matchedIds = [];
      for (const j of jobsData || []) {
        const cn = normalizeOverrideProjectCode(j.project_code);
        const idMatch = j.id && idSet.has(String(j.id));
        const codeMatch = cn && codeSet.has(cn);
        if (!idMatch && !codeMatch) continue;
        if (cn && (!jobByCodeNorm.has(cn) || j.tab_type === "confirmed")) {
          jobByCodeNorm.set(cn, j);
        }
        if (j.id) {
          const jIdStr = String(j.id);
          jobById.set(jIdStr, j);
          matchedIds.push(jIdStr);
        }
      }

      if (matchedIds.length > 0) {
        for (let i = 0; i < matchedIds.length; i += 200) {
          const chunk = matchedIds.slice(i, i + 200);
          const { data: invData } = await fetchAllPagedRows((from, to) =>
            sb
              .from("pulse_job_invoices")
              .select("job_id, invoice_ref, amount, status")
              .eq("client_id", clientId)
              .in("job_id", chunk)
              .order("id", { ascending: true })
              .range(from, to)
          );
          for (const inv of invData || []) {
            if (!inv?.job_id) continue;
            const k = String(inv.job_id);
            if (!invoicesByJobId.has(k)) invoicesByJobId.set(k, []);
            invoicesByJobId.get(k).push(inv);
          }
        }
      }

      if (!currencySymbol) {
        const { data: tki } = await sb
          .from("tenant_key_info")
          .select("currency_symbol")
          .eq("client_id", clientId)
          .maybeSingle();
        if (tki?.currency_symbol) currencySymbol = String(tki.currency_symbol).trim();
      }
    } catch {
      // Non-fatal: omit totalInvoiced if DB unavailable
    }
  }

  // 2. Fallback lookup in pulse_alerts for earliest CRM discrepancy timestamp
  const discrLookup =
    needsLiveDiscrLookup.length > 0 && sb
      ? await lookupEarliestCrmDiscrepancyFirstSeen({
          supabase: sb,
          clientId,
          jobIds: jobIdsFromOverrides,
          projectCodesNorm: needsLiveDiscrLookup,
        })
      : { byJobId: new Map(), byCodeNorm: new Map() };

  // 3. Attach computed fields to each stale alert & metadata
  for (const alert of staleAlerts) {
    const m = alert.metadata && typeof alert.metadata === "object" ? alert.metadata : {};
    const codeNorm = normalizeOverrideProjectCode(alert.projectCode || m.projectCode);
    const ovRow = overridesMap instanceof Map ? overridesMap.get(codeNorm) : null;
    const matchedJob =
      (ovRow?.job_id ? jobById.get(String(ovRow.job_id)) : null) ||
      (codeNorm ? jobByCodeNorm.get(codeNorm) : null) ||
      null;

    let initialDiscrepancyFirstSeen = "";
    if (m.staleStage?.discrepancyFirstSeenAt) {
      initialDiscrepancyFirstSeen = minIso_(initialDiscrepancyFirstSeen, m.staleStage.discrepancyFirstSeenAt);
    }
    for (const sf of Array.isArray(m.staleFields) ? m.staleFields : []) {
      if (sf?.discrepancyFirstSeenAt) {
        initialDiscrepancyFirstSeen = minIso_(initialDiscrepancyFirstSeen, sf.discrepancyFirstSeenAt);
      }
    }
    if (!initialDiscrepancyFirstSeen) {
      const fromJob = ovRow?.job_id ? discrLookup.byJobId.get(String(ovRow.job_id)) : "";
      const fromCode = codeNorm ? discrLookup.byCodeNorm.get(codeNorm) : "";
      initialDiscrepancyFirstSeen = minIso_(fromJob, fromCode);
    }
    if (!initialDiscrepancyFirstSeen) {
      if (m.staleStage?.forcedAt) {
        initialDiscrepancyFirstSeen = minIso_(initialDiscrepancyFirstSeen, m.staleStage.forcedAt);
      }
      for (const sf of Array.isArray(m.staleFields) ? m.staleFields : []) {
        if (sf?.forcedAt) {
          initialDiscrepancyFirstSeen = minIso_(initialDiscrepancyFirstSeen, sf.forcedAt);
        }
      }
      if (!initialDiscrepancyFirstSeen && ovRow?.created_at) {
        initialDiscrepancyFirstSeen = String(ovRow.created_at);
      }
    }

    /** @type {Record<string, any>} */
    const patch = {
      hasMatchedJob: Boolean(matchedJob),
      ...(initialDiscrepancyFirstSeen ? { initialDiscrepancyFirstSeen } : {}),
      ...(currencySymbol ? { currencySymbol } : {}),
    };

    if (matchedJob) {
      const jobIdStr = matchedJob.id ? String(matchedJob.id) : "";
      const invs = jobIdStr ? invoicesByJobId.get(jobIdStr) || [] : [];
      const totalInvoiced = sumRealInvoicedForInvoices_(invs);
      patch.totalInvoiced = totalInvoiced.toFixed(2);
      const rawRev = matchedJob.revenueRaw !== undefined ? matchedJob.revenueRaw : matchedJob.revenue;
      const revNum = typeof rawRev === "number" ? rawRev : parseMoney(rawRev);
      if (Number.isFinite(revNum)) {
        patch.jobRevenue = r2_(revNum).toFixed(2);
      }
    }

    Object.assign(alert, patch);
    alert.metadata = { ...m, ...patch };
  }

  return staleAlerts;
}
