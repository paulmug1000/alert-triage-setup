import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { checkDirectCostsV2SchemaStatus } from "./directCostsV2SchemaStatus.js";
import { classifyRevenueMismatchInvoiceSlot, parseVariableRetainerTag } from "../utils/helpers.js";
import { parseMoney } from "../utils/formatMoney.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";
import { normalizeOverrideProjectCode } from "../utils/crmSyncPermissions.js";
import { extractStaleOverrideJobDetailPatch_ } from "./crmOverrideStaleEnrichmentHelper.js";

const EXPENSE_ALERT_TYPES_FOR_HYDRATION_ = new Set([
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
]);
const HYDRATION_UUID_RE_ = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isExpenseDiscrepancyAlertForHydration_(alert) {
  if (!alert || typeof alert !== "object") return false;
  if (alert.type === "expense" || alert.sheetName === "DirComp") return true;
  const fType = String(alert.flagType || alert.alertType || "").trim();
  return EXPENSE_ALERT_TYPES_FOR_HYDRATION_.has(fType);
}

/**
 * Hydrates missing `sourceType` on expense discrepancy alerts from
 * `accounting_direct_costs.source_type` (cloning objects, fail-open).
 */
export async function hydrateExpenseAlertSourceTypes_(alerts, { supabase = null } = {}) {
  if (!Array.isArray(alerts) || alerts.length === 0) return alerts;

  const needsHydration = [];
  for (let i = 0; i < alerts.length; i++) {
    const a = alerts[i];
    if (!isExpenseDiscrepancyAlertForHydration_(a)) continue;
    const existing = String(a.sourceType || a.summary?.sourceType || "").trim();
    if (existing) continue;
    needsHydration.push(a);
  }
  if (needsHydration.length === 0) return alerts;

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return alerts;

  try {
    const acctUuids = new Set();
    const extPairs = new Map();
    for (const a of needsHydration) {
      const acctId = String(a.entityMeta?.accountingId || "").trim();
      if (acctId && HYDRATION_UUID_RE_.test(acctId)) {
        acctUuids.add(acctId);
      }
      const cName = String(a.clientName || "").trim();
      const extId = String(
        a.summary?.transactionId || a.data?.accounting?.[6] || a.entityMeta?.entityKey || ""
      ).replace(/^'/, "").trim();
      if (cName && extId) {
        const pairKey = `${cName.toLowerCase()}::${extId.toLowerCase()}`;
        if (!extPairs.has(pairKey)) {
          extPairs.set(pairKey, { clientName: cName, externalId: extId });
        }
      }
    }

    const byId = new Map();
    const byTenantExt = new Map();

    const uuidList = [...acctUuids];
    const runPagedOrDirect_ = async (buildBaseQuery) => {
      const probe = buildBaseQuery();
      if (probe && typeof probe.order === "function" && typeof probe.range === "function") {
        let pageIdx = 0;
        return fetchAllPagedRows((from, to) => {
          const q = pageIdx === 0 ? probe : buildBaseQuery();
          pageIdx++;
          return q.order("id", { ascending: true }).range(from, to);
        });
      }
      if (probe && typeof probe.limit === "function") {
        return probe.limit(1000);
      }
      return probe;
    };

    for (let i = 0; i < uuidList.length; i += 200) {
      const chunk = uuidList.slice(i, i + 200);
      const { data, error } = await runPagedOrDirect_(() =>
        sb
          .from("accounting_direct_costs")
          .select("id, client_name, external_id, source_type")
          .in("id", chunk)
      );
      if (error || !Array.isArray(data)) continue;
      for (const row of data) {
        const st = String(row?.source_type || "").trim();
        if (!st) continue;
        if (row.id) byId.set(String(row.id), st);
        const cLow = String(row.client_name || "").trim().toLowerCase();
        const eLow = String(row.external_id || "").replace(/^'/, "").trim().toLowerCase();
        if (cLow && eLow) byTenantExt.set(`${cLow}::${eLow}`, st);
      }
    }

    const unresolvedPairs = [];
    for (const a of needsHydration) {
      const acctId = String(a.entityMeta?.accountingId || "").trim();
      if (acctId && byId.has(acctId)) continue;
      const cName = String(a.clientName || "").trim();
      const extId = String(
        a.summary?.transactionId || a.data?.accounting?.[6] || a.entityMeta?.entityKey || ""
      ).replace(/^'/, "").trim();
      if (cName && extId) {
        const k = `${cName.toLowerCase()}::${extId.toLowerCase()}`;
        if (!byTenantExt.has(k) && extPairs.has(k)) {
          unresolvedPairs.push(extPairs.get(k));
        }
      }
    }

    const uniqClients = [...new Set(unresolvedPairs.map((p) => p.clientName))];
    const uniqExts = [...new Set(unresolvedPairs.map((p) => p.externalId))];
    if (uniqClients.length > 0 && uniqExts.length > 0) {
      for (let ci = 0; ci < uniqClients.length; ci += 200) {
        const clientChunk = uniqClients.slice(ci, ci + 200);
        for (let ei = 0; ei < uniqExts.length; ei += 200) {
          const extChunk = uniqExts.slice(ei, ei + 200);
          const { data, error } = await runPagedOrDirect_(() =>
            sb
              .from("accounting_direct_costs")
              .select("id, client_name, external_id, source_type")
              .in("client_name", clientChunk)
              .in("external_id", extChunk)
          );
          if (error || !Array.isArray(data)) continue;
          for (const row of data) {
            const st = String(row?.source_type || "").trim();
            if (!st) continue;
            const cLow = String(row.client_name || "").trim().toLowerCase();
            const eLow = String(row.external_id || "").replace(/^'/, "").trim().toLowerCase();
            if (cLow && eLow) byTenantExt.set(`${cLow}::${eLow}`, st);
          }
        }
      }
    }

    return alerts.map((a) => {
      if (!isExpenseDiscrepancyAlertForHydration_(a)) return a;
      const existing = String(a.sourceType || a.summary?.sourceType || "").trim();
      if (existing) {
        if (a.sourceType === existing && (!a.summary || typeof a.summary !== "object" || a.summary.sourceType === existing)) {
          return a;
        }
        return {
          ...a,
          sourceType: existing,
          ...(a.summary && typeof a.summary === "object"
            ? { summary: { ...a.summary, sourceType: existing } }
            : {}),
        };
      }
      const acctId = String(a.entityMeta?.accountingId || "").trim();
      let resolved = acctId ? (byId.get(acctId) || "") : "";
      if (!resolved) {
        const cName = String(a.clientName || "").trim().toLowerCase();
        const extId = String(
          a.summary?.transactionId || a.data?.accounting?.[6] || a.entityMeta?.entityKey || ""
        ).replace(/^'/, "").trim().toLowerCase();
        if (cName && extId) {
          resolved = byTenantExt.get(`${cName}::${extId}`) || "";
        }
      }
      if (!resolved) return a;
      return {
        ...a,
        sourceType: resolved,
        ...(a.summary && typeof a.summary === "object"
          ? { summary: { ...a.summary, sourceType: resolved } }
          : {}),
      };
    });
  } catch (err) {
    console.warn("hydrateExpenseAlertSourceTypes_ warning (non-fatal):", err?.message || err);
    return alerts;
  }
}

const HYDRATE_REV_MISMATCH_UUID_RE_ = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HYDRATE_FIN_ALERT_TYPES_ = new Set([
  "revenue_mismatch",
  "uninvoiced_revenue",
  "unreceived_expenses",
  "direct_costs_mismatch",
  "deleted_invoice",
]);

function alertNeedsFinancialHydration_(a) {
  if (!a || !HYDRATE_FIN_ALERT_TYPES_.has(a.alertType)) return false;
  const m = a.metadata || {};
  if (a.alertType === "revenue_mismatch") {
    const hasTopCount = a.manualPlaceholderCount !== undefined && a.manualPlaceholderCount !== null;
    const hasMetaCount = m.manualPlaceholderCount !== undefined && m.manualPlaceholderCount !== null;
    if (!hasTopCount && !hasMetaCount) return true;
  }
  if (a.alertType === "uninvoiced_revenue") {
    if (!a.jobType && !m.jobType) return true;
  }
  if (a.alertType === "deleted_invoice") {
    return a.isRetainer === undefined && m.isRetainer === undefined;
  }
  return !a.recognitionSource && !m.recognitionSource;
}

function alertNeedsRetainerAttachedJobHydration_(a) {
  if (!a || a.alertType !== "retainer_invoice") return false;
  const m = a.metadata || {};
  const hasMatchHint = Boolean(
    a.possibleMatchInvoiceNo ||
      m.possibleMatchInvoiceNo ||
      a.possibleMatchConfirmedRow ||
      m.possibleMatchConfirmedRow ||
      a.possibleMatchJobUuid ||
      m.possibleMatchJobUuid
  );
  if (!hasMatchHint) return false;
  return !(a.possibleMatchJobName || m.possibleMatchJobName);
}

/**
 * Hydrates attached-job identity (`possibleMatchJobUuid`, `possibleMatchParentRow`,
 * `possibleMatchJobClient`, `possibleMatchJobName`, `possibleMatchJobProjectCode`,
 * `possibleMatchRetainerSeriesId`) onto cached `retainer_invoice` alerts without
 * mutating input arrays or cached objects.
 */
async function hydrateRetainerInvoiceAttachedJobInfo_(alerts, { supabase = null } = {}) {
  if (!Array.isArray(alerts) || alerts.length === 0) return alerts;
  const needs = alerts.filter(alertNeedsRetainerAttachedJobHydration_);
  if (needs.length === 0) return alerts;

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return alerts;

  try {
    const uniqueClientNames = [
      ...new Set(needs.map((a) => String(a.clientName || "").trim()).filter(Boolean)),
    ];
    if (uniqueClientNames.length === 0) return alerts;

    const clientIdByLower = new Map();
    for (let ci = 0; ci < uniqueClientNames.length; ci += 200) {
      const chunk = uniqueClientNames.slice(ci, ci + 200);
      const { data: clientRows, error: clientErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("clients")
          .select("id, client_name")
          .in("client_name", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (clientErr || !Array.isArray(clientRows)) continue;
      for (const row of clientRows) {
        const lower = String(row?.client_name || "").trim().toLowerCase();
        if (lower && row?.id) clientIdByLower.set(lower, row.id);
      }
    }

    const clientIds = [...new Set([...clientIdByLower.values()])];
    if (clientIds.length === 0) return hydrateAuxiliaryProactiveAlerts_(alerts, { supabase: sb });

    const jobById = new Map();
    const jobsByClientId = new Map();
    for (let ii = 0; ii < clientIds.length; ii += 200) {
      const idChunk = clientIds.slice(ii, ii + 200);
      const { data: jobRows, error: jobsErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_jobs")
          .select(
            "id, client_id, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, retainer_series_id"
          )
          .eq("tab_type", "confirmed")
          .in("client_id", idChunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (jobsErr || !Array.isArray(jobRows)) continue;
      for (const j of jobRows) {
        if (!j?.id || !j?.client_id) continue;
        jobById.set(j.id, j);
        if (!jobsByClientId.has(j.client_id)) jobsByClientId.set(j.client_id, []);
        jobsByClientId.get(j.client_id).push(j);
      }
    }

    const normRef_ = (r) =>
      String(r || "")
        .replace(/^['#\s]+/, "")
        .trim()
        .toLowerCase();
    const rawRefs = [
      ...new Set(
        needs
          .map((a) => String(a.metadata?.possibleMatchInvoiceNo || a.possibleMatchInvoiceNo || "").replace(/^['#\s]+/, "").trim())
          .filter(Boolean)
      ),
    ];
    const invRowsByClientRef = new Map();
    if (rawRefs.length > 0) {
      for (let ci = 0; ci < clientIds.length; ci += 200) {
        const cChunk = clientIds.slice(ci, ci + 200);
        for (let ri = 0; ri < rawRefs.length; ri += 200) {
          const rChunk = rawRefs.slice(ri, ri + 200);
          const { data: invRows, error: invErr } = await fetchAllPagedRows((from, to) =>
            sb
              .from("pulse_job_invoices")
              .select("job_id, client_id, invoice_ref, row_offset")
              .in("client_id", cChunk)
              .in("invoice_ref", rChunk)
              .order("job_id", { ascending: true })
              .range(from, to)
          );
          if (invErr || !Array.isArray(invRows)) continue;
          for (const inv of invRows) {
            const key = `${inv.client_id}::${normRef_(inv.invoice_ref)}`;
            if (!invRowsByClientRef.has(key)) invRowsByClientRef.set(key, []);
            invRowsByClientRef.get(key).push(inv);
          }
        }
      }
    }

    return alerts.map((a) => {
      if (!alertNeedsRetainerAttachedJobHydration_(a)) return a;
      const m = a.metadata && typeof a.metadata === "object" ? a.metadata : {};
      const cid = clientIdByLower.get(String(a.clientName || "").trim().toLowerCase());
      if (!cid) return a;
      const cJobs = jobsByClientId.get(cid) || [];
      if (cJobs.length === 0) return a;

      // Identify the alert's own retainer job so we never mislabel it as the attached source job
      let alertJobId = String(a.jobUuid || m.jobUuid || "").trim();
      if (!alertJobId || !jobById.has(alertJobId)) {
        const ecLow = String(m.endClientName || a.endClientName || "").trim().toLowerCase();
        const jnLow = String(m.jobName || a.jobName || "").trim().toLowerCase();
        const ownRow = parseInt(String(m.confirmedRow ?? a.confirmedRow ?? ""), 10);
        const ownMatch =
          (Number.isInteger(ownRow) && ownRow >= 2
            ? cJobs.find((j) => Number(j.sheet_row_num) === ownRow && (!jnLow || String(j.job_name || "").trim().toLowerCase() === jnLow))
            : null) ||
          (ecLow && jnLow
            ? cJobs.find((j) => String(j.customer_name || "").trim().toLowerCase() === ecLow && String(j.job_name || "").trim().toLowerCase() === jnLow)
            : null);
        alertJobId = ownMatch?.id || "";
      }

      let matchedJob = null;
      const candUuid = String(m.possibleMatchJobUuid || a.possibleMatchJobUuid || "").trim();
      if (candUuid && HYDRATE_REV_MISMATCH_UUID_RE_.test(candUuid)) {
        const byUuid = jobById.get(candUuid);
        if (byUuid && byUuid.client_id === cid && byUuid.id !== alertJobId) matchedJob = byUuid;
      }

      if (!matchedJob) {
        const invKey = `${cid}::${normRef_(m.possibleMatchInvoiceNo || a.possibleMatchInvoiceNo)}`;
        const hits = invRowsByClientRef.get(invKey) || [];
        const hit = hits.find((h) => h.job_id && h.job_id !== alertJobId && jobById.has(h.job_id));
        if (hit) matchedJob = jobById.get(hit.job_id) || null;
      }

      if (!matchedJob) {
        const matchRow = parseInt(String(m.possibleMatchConfirmedRow ?? a.possibleMatchConfirmedRow ?? ""), 10);
        if (Number.isInteger(matchRow) && matchRow >= 2) {
          matchedJob =
            cJobs.find((j) => j.id !== alertJobId && Number(j.sheet_row_num) === matchRow) ||
            cJobs.find((j) => {
              if (j.id === alertJobId) return false;
              const sr = Number(j.sheet_row_num);
              const cc = Math.max(0, Number(j.sheet_child_row_count) || 0);
              return Number.isInteger(sr) && sr >= 2 && sr < matchRow && sr + cc >= matchRow;
            }) ||
            null;
        }
      }

      if (!matchedJob?.id) {
        if (alertJobId && !a.jobUuid) {
          return {
            ...a,
            jobUuid: alertJobId,
            metadata: { ...m, ...(m.jobUuid ? {} : { jobUuid: alertJobId }) },
          };
        }
        return a;
      }

      const patch = {
        possibleMatchJobUuid: matchedJob.id,
        ...(Number(matchedJob.sheet_row_num) >= 2 ? { possibleMatchParentRow: String(matchedJob.sheet_row_num) } : {}),
        possibleMatchJobClient: String(matchedJob.customer_name || "").trim(),
        possibleMatchJobName: String(matchedJob.job_name || "").trim(),
        ...(matchedJob.project_code ? { possibleMatchJobProjectCode: String(matchedJob.project_code).trim() } : {}),
        ...(matchedJob.retainer_series_id ? { possibleMatchRetainerSeriesId: String(matchedJob.retainer_series_id) } : {}),
      };
      return {
        ...a,
        ...(alertJobId && !a.jobUuid ? { jobUuid: alertJobId } : {}),
        ...patch,
        metadata: {
          ...m,
          ...(alertJobId && !m.jobUuid ? { jobUuid: alertJobId } : {}),
          ...patch,
        },
      };
    });
  } catch (err) {
    console.warn("hydrateRetainerInvoiceAttachedJobInfo_ warning (non-fatal):", err?.message || err);
    return alerts;
  }
}

function alertNeedsCrmOverrideStaleJobHydration_(a) {
  if (!a || a.alertType !== "crm_override_stale") return false;
  const m = a.metadata || {};
  if (a.hasMatchedJob === false || m.hasMatchedJob === false) return false;
  return !a.jobType && !m.jobType;
}

/**
 * Hydrates missing job detail fields (`jobType`, `isRetainer`, `jobStage`,
 * `jobLikelihoodPct`, `jobStartDate`, `jobEndDate`, `jobNoEndDate`, and
 * `jobRevenue` if absent) onto cached/legacy `crm_override_stale` alerts
 * without mutating the input array or cached objects.
 */
export async function hydrateCrmOverrideStaleJobInfo_(alerts, { supabase = null } = {}) {
  if (!Array.isArray(alerts) || alerts.length === 0) return alerts;
  const needs = alerts.filter(alertNeedsCrmOverrideStaleJobHydration_);
  if (needs.length === 0) return alerts;

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return alerts;

  try {
    const uniqueClientNames = [
      ...new Set(needs.map((a) => String(a.clientName || "").trim()).filter(Boolean)),
    ];
    if (uniqueClientNames.length === 0) return alerts;

    const clientIdByLower = new Map();
    for (let ci = 0; ci < uniqueClientNames.length; ci += 200) {
      const chunk = uniqueClientNames.slice(ci, ci + 200);
      const { data: clientRows, error: clientErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("clients")
          .select("id, client_name")
          .in("client_name", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (clientErr || !Array.isArray(clientRows)) continue;
      for (const row of clientRows) {
        const lower = String(row?.client_name || "").trim().toLowerCase();
        if (lower && row?.id) clientIdByLower.set(lower, row.id);
      }
    }

    const clientIds = [...new Set([...clientIdByLower.values()])];
    if (clientIds.length === 0) return alerts;

    const overrideJobIdByClientCode = new Map();
    for (let ii = 0; ii < clientIds.length; ii += 200) {
      const idChunk = clientIds.slice(ii, ii + 200);
      const { data: ovRows, error: ovErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_crm_overrides")
          .select("id, client_id, project_code_norm, job_id")
          .in("client_id", idChunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (ovErr || !Array.isArray(ovRows)) continue;
      for (const ov of ovRows) {
        if (!ov?.client_id || !ov?.job_id) continue;
        const codeNorm = normalizeOverrideProjectCode(ov.project_code_norm);
        if (codeNorm) {
          overrideJobIdByClientCode.set(`${ov.client_id}::${codeNorm}`, String(ov.job_id));
        }
      }
    }

    const jobById = new Map();
    const jobByClientCode = new Map();
    for (let ii = 0; ii < clientIds.length; ii += 200) {
      const idChunk = clientIds.slice(ii, ii + 200);
      const { data: jobRows, error: jobsErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_jobs")
          .select(
            "id, client_id, project_code, tab_type, retainer_series_id, job_type, uneven_split, revenue, start_date, end_date, no_end_date, likelihood_pct, is_job_costing, jc_start_date, jc_end_date, jc_job_revenue, jc_likelihood_input"
          )
          .in("client_id", idChunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (jobsErr || !Array.isArray(jobRows)) continue;
      for (const j of jobRows) {
        if (!j?.id || !j?.client_id) continue;
        jobById.set(String(j.id), j);
        const cn = normalizeOverrideProjectCode(j.project_code);
        if (cn) {
          const key = `${j.client_id}::${cn}`;
          const prev = jobByClientCode.get(key);
          if (!prev || j.tab_type === "confirmed") {
            jobByClientCode.set(key, j);
          }
        }
      }
    }

    const matchedJobByAlertIdx = new Map();
    const seriesIdsToFetch = new Set();
    for (let i = 0; i < alerts.length; i++) {
      const a = alerts[i];
      if (!alertNeedsCrmOverrideStaleJobHydration_(a)) continue;
      const m = a.metadata || {};
      const cid = clientIdByLower.get(String(a.clientName || "").trim().toLowerCase());
      if (!cid) continue;
      const codeNorm = normalizeOverrideProjectCode(a.projectCode || m.projectCode);
      const ovJobId = codeNorm ? overrideJobIdByClientCode.get(`${cid}::${codeNorm}`) : "";
      let matchedJob = null;
      if (ovJobId) {
        const byId = jobById.get(ovJobId);
        if (byId && String(byId.client_id) === String(cid)) matchedJob = byId;
      }
      if (!matchedJob && codeNorm) {
        matchedJob = jobByClientCode.get(`${cid}::${codeNorm}`) || null;
      }
      if (!matchedJob) continue;
      matchedJobByAlertIdx.set(i, matchedJob);
      if (matchedJob.retainer_series_id) {
        seriesIdsToFetch.add(String(matchedJob.retainer_series_id));
      }
    }

    if (matchedJobByAlertIdx.size === 0) return alerts;

    const seriesById = new Map();
    const seriesIdList = [...seriesIdsToFetch];
    for (let si = 0; si < seriesIdList.length; si += 200) {
      const sChunk = seriesIdList.slice(si, si + 200);
      const { data: serRows, error: serErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_retainer_series")
          .select("id, client_id, series_type, start_date, end_date, no_end_date")
          .in("id", sChunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (serErr || !Array.isArray(serRows)) continue;
      for (const s of serRows) {
        if (s?.id && s?.client_id) {
          seriesById.set(String(s.id), s);
        }
      }
    }

    return alerts.map((a, idx) => {
      const matchedJob = matchedJobByAlertIdx.get(idx);
      if (!matchedJob) return a;
      const m = a.metadata && typeof a.metadata === "object" ? a.metadata : {};
      const matchedSeries = matchedJob.retainer_series_id
        ? seriesById.get(String(matchedJob.retainer_series_id))
        : null;
      const scopedSeriesById =
        matchedSeries && String(matchedSeries.client_id) === String(matchedJob.client_id)
          ? new Map([[String(matchedSeries.id), matchedSeries]])
          : null;
      /** @type {Record<string, any>} */
      const patch = {
        hasMatchedJob: true,
        ...extractStaleOverrideJobDetailPatch_(matchedJob, { seriesById: scopedSeriesById }),
      };

      const hasExistingRev =
        (a.jobRevenue !== undefined && a.jobRevenue !== null && a.jobRevenue !== "") ||
        (m.jobRevenue !== undefined && m.jobRevenue !== null && m.jobRevenue !== "");
      if (!hasExistingRev) {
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
          patch.jobRevenue = (Math.round(revNum * 100) / 100).toFixed(2);
        }
      }

      return {
        ...a,
        ...patch,
        metadata: {
          ...m,
          ...patch,
        },
      };
    });
  } catch (err) {
    console.warn("hydrateCrmOverrideStaleJobInfo_ warning (non-fatal):", err?.message || err);
    return alerts;
  }
}

async function hydrateAuxiliaryProactiveAlerts_(alerts, { supabase = null } = {}) {
  const withRetainer = await hydrateRetainerInvoiceAttachedJobInfo_(alerts, { supabase });
  return hydrateCrmOverrideStaleJobInfo_(withRetainer, { supabase });
}

/**
 * Hydrates cached financial proactive alerts (`revenue_mismatch`, `uninvoiced_revenue`,
 * `unreceived_expenses`, `direct_costs_mismatch`, `deleted_invoice`) that predate
 * manual-placeholder breakdowns, explicit `jobType`, or recognition impact fields,
 * and attaches source job metadata onto `retainer_invoice` possible matches and
 * job detail fields onto legacy `crm_override_stale` alerts,
 * without mutating the input array or cached objects.
 */
export async function hydrateRevenueMismatchPlaceholderInfo_(alerts, { supabase = null } = {}) {
  if (!Array.isArray(alerts) || alerts.length === 0) return alerts;

  const needsHydration = [];
  for (let i = 0; i < alerts.length; i++) {
    const a = alerts[i];
    if (!alertNeedsFinancialHydration_(a)) continue;
    needsHydration.push(a);
  }
  if (needsHydration.length === 0) {
    return hydrateAuxiliaryProactiveAlerts_(alerts, { supabase });
  }

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return alerts;

  try {
    const uniqueClientNames = [...new Set(
      needsHydration.map((a) => String(a.clientName || "").trim()).filter(Boolean)
    )];
    if (uniqueClientNames.length === 0) return hydrateAuxiliaryProactiveAlerts_(alerts, { supabase: sb });

    const clientIdByLower = new Map();
    for (let ci = 0; ci < uniqueClientNames.length; ci += 200) {
      const chunk = uniqueClientNames.slice(ci, ci + 200);
      const { data: clientRows, error: clientErr } = await fetchAllPagedRows((from, to) =>
        sb
          .from("clients")
          .select("id, client_name")
          .in("client_name", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (clientErr || !Array.isArray(clientRows)) continue;
      for (const row of clientRows) {
        const lower = String(row?.client_name || "").trim().toLowerCase();
        if (lower && row?.id) clientIdByLower.set(lower, row.id);
      }
    }

    const clientIds = [...new Set([...clientIdByLower.values()])];
    if (clientIds.length === 0) return hydrateAuxiliaryProactiveAlerts_(alerts, { supabase: sb });

    const dcV2Status = await checkDirectCostsV2SchemaStatus({ supabase: sb });
    const jobCols = dcV2Status?.jobsReady
      ? "id, client_id, sheet_row_num, customer_name, job_name, project_code, job_type, uneven_split, revenue, direct_costs, jc_contractor_costs, jc_external_costs, job_costing_opt_out"
      : "id, client_id, sheet_row_num, customer_name, job_name, project_code, job_type, uneven_split, revenue, direct_costs, jc_contractor_costs, jc_external_costs";
    const jobsByClientId = new Map();
    const jobById = new Map();
    for (let ii = 0; ii < clientIds.length; ii += 200) {
      const idChunk = clientIds.slice(ii, ii + 200);
      const { data: jobRows, error: jobsErr } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_jobs")
          .select(jobCols)
          .eq("tab_type", "confirmed")
          .in("client_id", idChunk)
          .order("id", { ascending: true })
      );
      if (jobsErr || !Array.isArray(jobRows)) continue;
      for (const j of jobRows) {
        if (!j?.id || !j?.client_id) continue;
        jobById.set(j.id, j);
        if (!jobsByClientId.has(j.client_id)) jobsByClientId.set(j.client_id, []);
        jobsByClientId.get(j.client_id).push(j);
      }
    }

    const matchJobForAlert_ = (a) => {
      const cLower = String(a.clientName || "").trim().toLowerCase();
      const cid = clientIdByLower.get(cLower);
      if (!cid) return null;
      const m = a.metadata || {};
      const candUuid = String(a.jobUuid || m.jobUuid || "").trim();
      if (candUuid && HYDRATE_REV_MISMATCH_UUID_RE_.test(candUuid)) {
        const byUuid = jobById.get(candUuid);
        if (byUuid && byUuid.client_id === cid) return byUuid;
      }
      const cJobs = jobsByClientId.get(cid) || [];
      if (cJobs.length === 0) return null;

      const ecNorm = String(m.endClientName || a.endClientName || "").trim().toLowerCase();
      const jnNorm = String(m.jobName || a.jobName || "").trim().toLowerCase();
      const pcNorm = String(m.projectCode || a.projectCode || "").trim().toLowerCase();
      const rowNum = parseInt(m.confirmedRow ?? a.confirmedRow, 10);

      if (Number.isInteger(rowNum) && rowNum >= 2) {
        const byRow = cJobs.find((j) => Number(j.sheet_row_num) === rowNum);
        if (byRow) {
          const rowEc = String(byRow.customer_name || "").trim().toLowerCase();
          const rowJn = String(byRow.job_name || "").trim().toLowerCase();
          if ((!ecNorm || rowEc === ecNorm) && (!jnNorm || rowJn === jnNorm)) {
            return byRow;
          }
        }
      }
      if (ecNorm || jnNorm) {
        const byAll = cJobs.find(
          (j) =>
            String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
            String(j.job_name || "").trim().toLowerCase() === jnNorm &&
            (!pcNorm || String(j.project_code || "").trim().toLowerCase() === pcNorm)
        );
        if (byAll) return byAll;
        const byClientJob = cJobs.find(
          (j) =>
            String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
            String(j.job_name || "").trim().toLowerCase() === jnNorm
        );
        if (byClientJob) return byClientJob;
      }
      return null;
    };

    const matchedJobByAlertIdx = new Map();
    const matchedJobIds = new Set();
    const expenseFetchJobIds = new Set();
    for (let i = 0; i < alerts.length; i++) {
      const a = alerts[i];
      if (!alertNeedsFinancialHydration_(a)) continue;
      const matchedJob = matchJobForAlert_(a);
      if (!matchedJob?.id) continue;
      matchedJobByAlertIdx.set(i, matchedJob);
      matchedJobIds.add(matchedJob.id);

      const isRet = String(matchedJob.job_type || "").toLowerCase().includes("retainer");
      const isVarRet = isRet && Boolean(parseVariableRetainerTag(matchedJob.uneven_split || ""));
      const isFixedRet = isRet && !isVarRet;
      if (
        isFixedRet &&
        (a.alertType === "unreceived_expenses" || a.alertType === "direct_costs_mismatch")
      ) {
        expenseFetchJobIds.add(matchedJob.id);
      }
    }
    if (matchedJobIds.size === 0) return hydrateAuxiliaryProactiveAlerts_(alerts, { supabase: sb });

    const invoicesByJobId = new Map();
    const jobIdList = [...matchedJobIds];
    for (let ji = 0; ji < jobIdList.length; ji += 200) {
      const jobChunk = jobIdList.slice(ji, ji + 200);
      const { data: invRows, error: invErr } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_job_invoices")
          .select("id, client_id, job_id, retainer_period_id, row_offset, slot_index, invoice_ref, status, amount, of_which_recharged")
          .in("job_id", jobChunk)
          .order("id", { ascending: true })
      );
      if (invErr || !Array.isArray(invRows)) continue;
      for (const inv of invRows) {
        if (!inv?.job_id) continue;
        if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
        invoicesByJobId.get(inv.job_id).push(inv);
      }
    }

    const expensesByJobId = new Map();
    const expJobIdList = [...expenseFetchJobIds];
    for (let ei = 0; ei < expJobIdList.length; ei += 200) {
      const expChunk = expJobIdList.slice(ei, ei + 200);
      const { data: expRows, error: expErr } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_job_expenses")
          .select("id, client_id, job_id, retainer_period_id, row_offset, slot_index, external_app_id, description, status, amount")
          .in("job_id", expChunk)
          .order("id", { ascending: true })
      );
      if (expErr || !Array.isArray(expRows)) continue;
      for (const exp of expRows) {
        if (!exp?.job_id) continue;
        if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
        expensesByJobId.get(exp.job_id).push(exp);
      }
    }

    const r2 = (n) => Math.round(n * 100) / 100;
    const parseAmt_ = (v) => {
      if (v === "" || v === null || v === undefined) return 0;
      if (typeof v === "number") return Number.isFinite(v) ? v : 0;
      const n = parseMoney(v);
      return Number.isFinite(n) ? n : 0;
    };

    const revBreakdownByJobId = new Map();
    for (const jobId of jobIdList) {
      const invs = invoicesByJobId.get(jobId) || [];
      let actualTotal = 0;
      let actualRecharged = 0;
      let manualPlaceholderCount = 0;
      let manualPlaceholderTotal = 0;
      let manualPlaceholderRecharged = 0;
      let autoPlaceholderCount = 0;
      let autoPlaceholderTotal = 0;

      for (const inv of invs) {
        const amt = parseAmt_(inv?.amount);
        const rech = parseAmt_(inv?.of_which_recharged);
        if (Math.abs(amt) <= 0.004 && Math.abs(rech) <= 0.004) continue;
        const cls = classifyRevenueMismatchInvoiceSlot(inv?.invoice_ref, inv?.status);
        if (cls.isManualPlaceholder) {
          manualPlaceholderCount++;
          manualPlaceholderTotal += amt;
          manualPlaceholderRecharged += rech;
        } else if (cls.isAutoPlaceholder) {
          autoPlaceholderCount++;
          autoPlaceholderTotal += amt;
        } else {
          actualTotal += amt;
          actualRecharged += rech;
        }
      }

      const actTotal = r2(actualTotal);
      const actRech = r2(actualRecharged);
      const actFee = r2(actTotal - actRech);
      const manTotal = r2(manualPlaceholderTotal);
      const manRech = r2(manualPlaceholderRecharged);
      const manFee = r2(manTotal - manRech);
      const autoTotal = r2(autoPlaceholderTotal);

      revBreakdownByJobId.set(jobId, {
        manualPlaceholderCount,
        manualPlaceholderTotal: manTotal.toFixed(2),
        manualPlaceholderFee: manFee.toFixed(2),
        manualPlaceholderRecharged: manRech.toFixed(2),
        autoPlaceholderCount,
        autoPlaceholderTotal: autoTotal.toFixed(2),
        actualTotalInvoiced: actTotal.toFixed(2),
        actualFeeInvoiced: actFee.toFixed(2),
        actualRechargedInvoiced: actRech.toFixed(2),
      });
    }

    const resolveTargetRowOffset_ = (a, m, matchedJob) => {
      const rawOff = m.rowOffset ?? a.rowOffset;
      if (rawOff !== undefined && rawOff !== null && rawOff !== "" && Number.isInteger(Number(rawOff))) {
        return Number(rawOff);
      }
      const rawIdx = m.periodIndex ?? a.periodIndex;
      if (rawIdx !== undefined && rawIdx !== null && rawIdx !== "" && Number.isInteger(Number(rawIdx))) {
        return Number(rawIdx) + 1;
      }
      const alertRow = parseInt(m.confirmedRow ?? a.confirmedRow, 10);
      const jobRow = parseInt(matchedJob.sheet_row_num, 10);
      if (Number.isInteger(alertRow) && Number.isInteger(jobRow) && alertRow > jobRow) {
        return alertRow - jobRow;
      }
      return null;
    };

    const hydratedFinancial = alerts.map((a, idx) => {
      const matchedJob = matchedJobByAlertIdx.get(idx);
      if (!matchedJob) return a;
      const m = a.metadata && typeof a.metadata === "object" ? a.metadata : {};
      const patch = {};

      const isRet = String(matchedJob.job_type || "").toLowerCase().includes("retainer");
      const isVarRet = isRet && Boolean(parseVariableRetainerTag(matchedJob.uneven_split || ""));
      const isFixedRet = isRet && !isVarRet;
      const jobTypeLabel = isRet ? "Retainer" : "Project";
      const baseMonthlyRev = r2(parseAmt_(matchedJob.revenue));
      const rawDc = r2(parseAmt_(matchedJob.direct_costs));
      const baseMonthlyDc = rawDc !== 0
        ? rawDc
        : r2(parseAmt_(matchedJob.jc_contractor_costs) + parseAmt_(matchedJob.jc_external_costs));
      const jobInvs = invoicesByJobId.get(matchedJob.id) || [];
      const jobExps = expensesByJobId.get(matchedJob.id) || [];

      if (a.alertType === "revenue_mismatch") {
        const hasTopCount = a.manualPlaceholderCount !== undefined && a.manualPlaceholderCount !== null;
        const hasMetaCount = m.manualPlaceholderCount !== undefined && m.manualPlaceholderCount !== null;
        if (!hasTopCount && !hasMetaCount) {
          const bd = revBreakdownByJobId.get(matchedJob.id);
          if (bd) Object.assign(patch, bd);
        }
      }

      if (!a.jobType && !m.jobType) patch.jobType = jobTypeLabel;
      if (a.isRetainer === undefined && m.isRetainer === undefined) patch.isRetainer = isRet;
      if (isVarRet && a.isVariableRetainer === undefined && m.isVariableRetainer === undefined) {
        patch.isVariableRetainer = true;
      }

      if (a.alertType === "deleted_invoice") {
        const refNorm = String(m.invoiceRef || a.invoiceRef || m.stableJobKey || a.stableJobKey || "").trim().toLowerCase();
        const matchedInv = refNorm
          ? jobInvs.find((i) => String(i.invoice_ref || "").trim().toLowerCase() === refNorm)
          : null;
        if (isFixedRet && matchedInv && Number(matchedInv.row_offset) > 0) {
          patch.isFixedRetainerPeriod = true;
        }
      } else if (!a.recognitionSource && !m.recognitionSource) {
        const targetRowOff = resolveTargetRowOffset_(a, m, matchedJob);
        const targetPeriodId = String(m.retainerPeriodId || a.retainerPeriodId || "").trim();
        const hasPeriodFlag =
          Boolean(m.isFixedRetainerPeriod || a.isFixedRetainerPeriod) ||
          Boolean(isFixedRet && (targetPeriodId || (targetRowOff !== null && targetRowOff > 0) || m.periodLabel || a.periodLabel || m.periodYm || a.periodYm));

        if (isFixedRet && hasPeriodFlag) {
          const periodInvs = jobInvs.filter((inv) =>
            targetPeriodId
              ? inv.retainer_period_id === targetPeriodId || (!inv.retainer_period_id && targetRowOff !== null && Number(inv.row_offset) === targetRowOff)
              : targetRowOff !== null && Number(inv.row_offset) === targetRowOff
          );
          const periodExps = jobExps.filter((exp) =>
            targetPeriodId
              ? exp.retainer_period_id === targetPeriodId || (!exp.retainer_period_id && targetRowOff !== null && Number(exp.row_offset) === targetRowOff)
              : targetRowOff !== null && Number(exp.row_offset) === targetRowOff
          );
          const periodNetSum = periodInvs.reduce(
            (sum, inv) => sum + Math.max(0, parseAmt_(inv.amount) - parseAmt_(inv.of_which_recharged)),
            0
          );
          const explicitMonths = Number(m.expectedPeriodMonths || a.expectedPeriodMonths || 0);
          const inferredInterval = explicitMonths >= 1
            ? explicitMonths
            : baseMonthlyRev > 0 && periodNetSum > 0
              ? Math.max(1, Math.round(periodNetSum / baseMonthlyRev))
              : 1;
          const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
            periodInvoices: periodInvs,
            periodExpenses: periodExps,
            baseMonthlyRevenue: baseMonthlyRev,
            baseMonthlyDirectCosts: baseMonthlyDc,
            rowInterval: inferredInterval,
          });
          patch.isFixedRetainerPeriod = true;
          Object.assign(patch, recSnap);
        } else {
          patch.recognitionSource = "job_budget";
          if (a.alertType === "uninvoiced_revenue" || a.alertType === "revenue_mismatch") {
            patch.recognisedRevenue = baseMonthlyRev.toFixed(2);
          } else if (a.alertType === "unreceived_expenses" || a.alertType === "direct_costs_mismatch") {
            patch.recognisedDirectCosts = baseMonthlyDc.toFixed(2);
          }
        }
      }

      const nextMeta = {
        ...m,
        ...patch,
        ...(matchedJob.id && !m.jobUuid ? { jobUuid: matchedJob.id } : {}),
      };
      return {
        ...a,
        ...patch,
        ...(matchedJob.id && !a.jobUuid ? { jobUuid: matchedJob.id } : {}),
        metadata: nextMeta,
      };
    });
    return hydrateAuxiliaryProactiveAlerts_(hydratedFinancial, { supabase: sb });
  } catch (err) {
    console.warn("hydrateRevenueMismatchPlaceholderInfo_ warning (non-fatal):", err?.message || err);
    return hydrateAuxiliaryProactiveAlerts_(alerts, { supabase: sb });
  }
}
