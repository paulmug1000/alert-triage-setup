/**
 * Server-only helper enriching `crm_override_stale` proactive alerts with:
 *   1. `totalInvoiced` (real non-placeholder, non-draft invoices) and `jobRevenue`
 *   2. `initialDiscrepancyFirstSeen` (earliest matching CRM discrepancy alert `first_seen_at`,
 *      falling back to override `forcedAt`)
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { parseMoney } from "../utils/formatMoney.js";
import {
  classifyRevenueMismatchInvoiceSlot,
  isDraftInvoice,
  toSheetDateFormat,
  isNoEndDateSentinel,
  NO_END_DATE_DISPLAY_LABEL,
  parseVariableRetainerTag,
} from "../utils/helpers.js";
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

function firstNonEmpty_(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null && String(v).trim() !== "") return v;
  }
  return "";
}

/**
 * Extracts sentence-case job metadata (`jobType`, `isRetainer`, `jobStage`,
 * `jobLikelihoodPct`, `jobStartDate`, `jobEndDate`, `jobNoEndDate`) for
 * `crm_override_stale` alerts without emitting bare `endDate`/`revenue` keys
 * that would alter `condition_hash` in `relationalAlertsIdentityService`.
 */
export function extractStaleOverrideJobDetailPatch_(
  matchedJob,
  { seriesById = null, inferredTabType = "" } = {}
) {
  if (!matchedJob || typeof matchedJob !== "object") return {};

  const seriesId = matchedJob.retainer_series_id || matchedJob.retainerSeriesId || null;
  const series =
    seriesId && seriesById instanceof Map
      ? seriesById.get(seriesId) || seriesById.get(String(seriesId)) || null
      : null;

  const unevenSplitRaw = String(
    matchedJob.uneven_split ?? matchedJob.unevenSplit ?? matchedJob.raw_scalars?.["30"] ?? ""
  ).trim();
  const vrMeta = unevenSplitRaw ? parseVariableRetainerTag(unevenSplitRaw) : null;
  const isVariableRetainer =
    String(series?.series_type || "").trim().toLowerCase() === "variable" || Boolean(vrMeta);

  const rawType = String(
    matchedJob.job_type ?? matchedJob.jobType ?? matchedJob.raw_scalars?.["35"] ?? ""
  ).trim();
  const isRetainer = /retainer/i.test(rawType) || Boolean(series) || Boolean(vrMeta);
  const jobType = isRetainer ? "Retainer" : "Project";

  const rawTab = String(
    matchedJob.tab_type ?? matchedJob.tabType ?? inferredTabType ?? ""
  )
    .trim()
    .toLowerCase();
  const jobStage = rawTab === "confirmed" ? "Confirmed" : rawTab === "pipeline" ? "Pipeline" : "";

  /** @type {Record<string, any>} */
  const patch = {
    jobType,
    isRetainer,
  };
  if (jobStage) patch.jobStage = jobStage;

  if (jobStage === "Pipeline") {
    const rawLik = firstNonEmpty_(
      matchedJob.likelihood_pct,
      matchedJob.likelihoodPct,
      matchedJob.is_job_costing ? matchedJob.jc_likelihood_input : undefined,
      matchedJob.jc_likelihood_input,
      matchedJob.raw_scalars?.["39"]
    );
    if (rawLik !== "") {
      const rawStr = String(rawLik).trim();
      const num = Number(rawStr.replace(/%/g, ""));
      if (Number.isFinite(num)) {
        const pct =
          num === 0
            ? 0
            : rawStr.includes("%") || num > 1
              ? Math.round(num)
              : Math.round(num * 100);
        patch.jobLikelihoodPct = Math.max(0, Math.min(100, pct));
      }
    }
  }

  const rawStart =
    isVariableRetainer && series?.start_date
      ? series.start_date
      : firstNonEmpty_(
          matchedJob.start_date,
          matchedJob.startDate,
          matchedJob.raw_scalars?.["37"],
          matchedJob.jc_start_date,
          matchedJob.jcStartDate,
          series?.start_date
        );
  if (rawStart !== "") {
    const formattedStart = toSheetDateFormat(rawStart);
    if (formattedStart) patch.jobStartDate = formattedStart;
  }

  const noEndFlag =
    isVariableRetainer && series
      ? Boolean(series.no_end_date || isNoEndDateSentinel(series.end_date))
      : Boolean(
          matchedJob.no_end_date ??
            matchedJob.noEndDate ??
            series?.no_end_date ??
            vrMeta?.noEndDate
        );
  const rawEnd =
    isVariableRetainer && series?.end_date
      ? series.end_date
      : firstNonEmpty_(
          matchedJob.end_date,
          matchedJob.endDate,
          matchedJob.raw_scalars?.["38"],
          matchedJob.jc_end_date,
          matchedJob.jcEndDate,
          series?.end_date,
          vrMeta?.endDate
        );
  const isNoEnd = Boolean(noEndFlag || isNoEndDateSentinel(rawEnd));
  if (isNoEnd) {
    patch.jobNoEndDate = true;
    patch.jobEndDate = NO_END_DATE_DISPLAY_LABEL;
  } else if (rawEnd !== "") {
    const formattedEnd = toSheetDateFormat(rawEnd);
    if (formattedEnd) {
      patch.jobNoEndDate = false;
      patch.jobEndDate = formattedEnd;
    }
  }

  return patch;
}

/**
 * Enriches `crm_override_stale` alert objects in-place (and returns them) with
 * `totalInvoiced`, `hasMatchedJob`, `jobRevenue`, `initialDiscrepancyFirstSeen`,
 * `currencySymbol`, and job detail fields (`jobType`, `isRetainer`, `jobStage`,
 * `jobLikelihoodPct`, `jobStartDate`, `jobEndDate`, `jobNoEndDate`).
 * Uses `relBundle` when provided to avoid extra DB queries.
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

  // 1. Resolve matching jobs, retainer series & real invoices (prefer relBundle to save queries)
  const jobByCodeNorm = new Map();
  const jobById = new Map();
  const inferredTabByJobId = new Map();
  const inferredTabByCodeNorm = new Map();
  const invoicesByJobId = new Map();
  const seriesById = new Map(relBundle?.seriesById instanceof Map ? relBundle.seriesById : []);
  let currencySymbol = String(relBundle?.tenantKeyInfo?.currency_symbol || "").trim() || "";

  const bundleConfJobs = Array.isArray(relBundle?.confirmedJobs) ? relBundle.confirmedJobs : [];
  const bundlePipeJobs = Array.isArray(relBundle?.pipelineJobs) ? relBundle.pipelineJobs : [];
  if (bundleConfJobs.length > 0 || bundlePipeJobs.length > 0) {
    const registerBundleJob_ = (bj, inferredTab) => {
      if (!bj || typeof bj !== "object") return;
      const codeN = normalizeOverrideProjectCode(bj.projectCode ?? bj.project_code);
      if (codeN && (!jobByCodeNorm.has(codeN) || inferredTab === "confirmed")) {
        jobByCodeNorm.set(codeN, bj);
        inferredTabByCodeNorm.set(codeN, inferredTab);
      }
      if (bj.id) {
        const jIdStr = String(bj.id);
        jobById.set(jIdStr, bj);
        inferredTabByJobId.set(jIdStr, inferredTab);
        if (Array.isArray(bj.allInvoices)) {
          invoicesByJobId.set(jIdStr, bj.allInvoices);
        } else if (relBundle?.invoicesByJobId instanceof Map) {
          const mapped = relBundle.invoicesByJobId.get(bj.id) || relBundle.invoicesByJobId.get(jIdStr);
          if (Array.isArray(mapped)) invoicesByJobId.set(jIdStr, mapped);
        }
      }
    };
    for (const bj of bundleConfJobs) registerBundleJob_(bj, "confirmed");
    for (const bj of bundlePipeJobs) registerBundleJob_(bj, "pipeline");
  } else if (sb && (codesNorm.length > 0 || jobIdsFromOverrides.length > 0)) {
    try {
      const { data: jobsData } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_jobs")
          .select(
            "id, project_code, tab_type, retainer_series_id, job_type, uneven_split, revenue, start_date, end_date, no_end_date, likelihood_pct, is_job_costing, jc_start_date, jc_end_date, jc_job_revenue, jc_likelihood_input"
          )
          .eq("client_id", clientId)
          .order("id", { ascending: true })
          .range(from, to)
      );
      const codeSet = new Set(codesNorm);
      const idSet = new Set(jobIdsFromOverrides);
      const matchedIds = [];
      const matchedSeriesIds = new Set();
      for (const j of jobsData || []) {
        const cn = normalizeOverrideProjectCode(j.project_code);
        const idMatch = j.id && idSet.has(String(j.id));
        const codeMatch = cn && codeSet.has(cn);
        if (!idMatch && !codeMatch) continue;
        if (cn && (!jobByCodeNorm.has(cn) || j.tab_type === "confirmed")) {
          jobByCodeNorm.set(cn, j);
          if (j.tab_type) inferredTabByCodeNorm.set(cn, String(j.tab_type).toLowerCase());
        }
        if (j.id) {
          const jIdStr = String(j.id);
          jobById.set(jIdStr, j);
          if (j.tab_type) inferredTabByJobId.set(jIdStr, String(j.tab_type).toLowerCase());
          matchedIds.push(jIdStr);
        }
        if (j.retainer_series_id) {
          matchedSeriesIds.add(String(j.retainer_series_id));
        }
      }

      const seriesIdList = [...matchedSeriesIds].filter((sid) => !seriesById.has(sid));
      if (seriesIdList.length > 0) {
        for (let i = 0; i < seriesIdList.length; i += 200) {
          const chunk = seriesIdList.slice(i, i + 200);
          const { data: serData } = await fetchAllPagedRows((from, to) =>
            sb
              .from("pulse_retainer_series")
              .select("id, series_type, start_date, end_date, no_end_date")
              .eq("client_id", clientId)
              .in("id", chunk)
              .order("id", { ascending: true })
              .range(from, to)
          );
          for (const ser of serData || []) {
            if (ser?.id) seriesById.set(String(ser.id), ser);
          }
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
      // Non-fatal: omit totalInvoiced / job details if DB unavailable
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
      const inferredTabType =
        (jobIdStr ? inferredTabByJobId.get(jobIdStr) : "") ||
        (codeNorm ? inferredTabByCodeNorm.get(codeNorm) : "") ||
        "";
      const detailPatch = extractStaleOverrideJobDetailPatch_(matchedJob, {
        seriesById,
        inferredTabType,
      });
      Object.assign(patch, detailPatch);

      const invs = jobIdStr ? invoicesByJobId.get(jobIdStr) || [] : [];
      const totalInvoiced = sumRealInvoicedForInvoices_(invs);
      patch.totalInvoiced = totalInvoiced.toFixed(2);
      let rawRev = matchedJob.revenueRaw !== undefined ? matchedJob.revenueRaw : matchedJob.revenue;
      if (
        matchedJob.is_job_costing &&
        (rawRev === "" || rawRev === undefined || rawRev === null || Number(rawRev) === 0) &&
        matchedJob.jc_job_revenue !== null &&
        matchedJob.jc_job_revenue !== undefined
      ) {
        rawRev = matchedJob.jc_job_revenue;
      }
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
