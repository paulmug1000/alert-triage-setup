/**
 * ============================================================================
 * PULSE PORTAL PAYLOAD COMPACTION & LOSSLESS CLIENT HYDRATION
 * ============================================================================
 * Shared pure-JS wire compaction / hydration helpers safe for both Next.js
 * API routes and browser React components (zero server-only imports).
 *
 * Service builders continue returning their full canonical objects so all
 * direct server callers and reliability tests stay 100% unchanged. Compaction
 * runs only at HTTP JSON serialization and hydration restores the exact
 * in-memory shape on receipt.
 * ============================================================================
 */

import { getExpenseSourceTypeInfo } from "./helpers.js";

const INVOICE_STATIC_ATTACHED_JOB_KEYS = [
  "statsKey",
  "seriesKey",
  "jobUuid",
  "retainerSeriesId",
  "rowNumber",
  "type",
  "client",
  "jobName",
  "displayJobName",
  "projectRetainer",
  "isFixedRetainer",
  "isVariableRetainer",
  "projectCode",
  "startDate",
  "endDate",
  "noEndDate",
  "dateRangeLabel",
  "isDatePushed",
  "rawStartDate",
  "rawEndDate",
  "rawDateRangeLabel",
  "vat",
  "revNum",
  "dcNum",
  "rechargedExpenses",
  "fixedRetainerRevenuePeriods",
  "retainerToDateRevenueSummary",
  "invoicedTotal",
  "leftToInvoice",
];

const INVOICE_STATIC_ATTACHED_JOB_KEY_SET = new Set(INVOICE_STATIC_ATTACHED_JOB_KEYS);

const DIRECT_COST_STATIC_ATTACHED_JOB_KEYS = [
  "statsKey",
  "seriesKey",
  "jobUuid",
  "retainerSeriesId",
  "rowNumber",
  "type",
  "client",
  "jobName",
  "displayJobName",
  "projectRetainer",
  "isFixedRetainer",
  "isVariableRetainer",
  "projectCode",
  "startDate",
  "endDate",
  "noEndDate",
  "dateRangeLabel",
  "isDatePushed",
  "rawStartDate",
  "rawEndDate",
  "rawDateRangeLabel",
  "vat",
  "monthlyDcNum",
  "dcNum",
  "fixedRetainerPeriods",
  "varSeriesPeriods",
  "retainerToDateSummary",
  "committedDirectCosts",
  "remainingBudget",
];

const DIRECT_COST_STATIC_ATTACHED_JOB_KEY_SET = new Set(DIRECT_COST_STATIC_ATTACHED_JOB_KEYS);

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function buildJobsByIdFromList_(fallbackJobs) {
  const out = {};
  if (!Array.isArray(fallbackJobs)) return out;
  for (const j of fallbackJobs) {
    if (j?.id && !PROTOTYPE_KEYS.has(String(j.id)) && !Object.prototype.hasOwnProperty.call(out, j.id)) {
      out[j.id] = j;
    }
  }
  return out;
}

/**
 * Omits duplicate `jobs.all` (`[...confirmed, ...pipeline]`) on the wire.
 */
export function compactPortalKeyDataForWire(data) {
  if (!data || typeof data !== "object") return data;
  if (!data.jobs || !Array.isArray(data.jobs.confirmed) || !Array.isArray(data.jobs.pipeline)) {
    return data;
  }
  const { all: _omittedAll, ...restJobs } = data.jobs;
  return {
    ...data,
    _wireCompactV: 1,
    jobs: restJobs,
  };
}

/**
 * Reconstructs `jobs.all = [...confirmed, ...pipeline]` when omitted on the wire.
 * Safe and idempotent on both compact and full payloads.
 */
export function hydratePortalKeyDataPayload(data) {
  if (!data || typeof data !== "object") return data;
  if (!data.jobs || typeof data.jobs !== "object") return data;
  if (Array.isArray(data.jobs.all)) return data;
  if (!Array.isArray(data.jobs.confirmed) && !Array.isArray(data.jobs.pipeline)) {
    return data;
  }
  return {
    ...data,
    jobs: {
      ...data.jobs,
      all: [...(data.jobs.confirmed || []), ...(data.jobs.pipeline || [])],
    },
  };
}

function compactRowsWithJobTemplates_(rows, staticKeys, staticKeySet, { isInvoice = false } = {}) {
  const templates = {};
  const compactedRows = rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const { _searchText: _st, lineItems, attachedJobs, ...restRow } = row;
    const nextRow = restRow;
    if (row.isUnassigned || (isInvoice && row.lineItems !== undefined && row.isUnassigned)) {
      nextRow.lineItems = Array.isArray(lineItems) ? lineItems : [];
    } else if (!isInvoice && lineItems !== undefined && row.isUnassigned) {
      nextRow.lineItems = Array.isArray(lineItems) ? lineItems : [];
    }
    if (Array.isArray(attachedJobs) && attachedJobs.length > 0) {
      nextRow.attachedJobs = attachedJobs.map((aj) => {
        if (!aj || typeof aj !== "object") return aj;
        const jobId = aj.jobId;
        if (!jobId || PROTOTYPE_KEYS.has(String(jobId))) return aj;
        const delta = { jobId };
        let tpl = Object.prototype.hasOwnProperty.call(templates, jobId) ? templates[jobId] : null;
        if (!tpl) {
          tpl = {};
          for (const k of staticKeys) {
            if (Object.prototype.hasOwnProperty.call(aj, k)) {
              tpl[k] = aj[k];
            }
          }
          templates[jobId] = tpl;
        }
        for (const [k, v] of Object.entries(aj)) {
          if (k === "jobId" || PROTOTYPE_KEYS.has(k)) continue;
          if (staticKeySet.has(k)) {
            // Preserve per-row override if a field ever differs from the template
            if (tpl[k] !== v && JSON.stringify(tpl[k]) !== JSON.stringify(v)) {
              delta[k] = v;
            }
          } else {
            delta[k] = v;
          }
        }
        return delta;
      });
    } else if (Array.isArray(attachedJobs)) {
      nextRow.attachedJobs = [];
    }
    return nextRow;
  });
  return { templates, compactedRows };
}

function buildInvoiceSearchText_(inv, attachedJobs) {
  const jobNamesJoined = attachedJobs.map((aj) => aj?.displayJobName || aj?.jobName).filter(Boolean).join(", ");
  return [
    inv?.invoiceNo || "",
    inv?.canonicalInvoiceNo && inv.canonicalInvoiceNo !== inv.invoiceNo ? inv.canonicalInvoiceNo : "",
    inv?.rawAccountingInvoiceNo && inv.rawAccountingInvoiceNo !== inv.invoiceNo ? inv.rawAccountingInvoiceNo : "",
    inv?.isPlaceholder ? (inv?.isAutoPlaceholder ? "placeholder - auto" : "placeholder - manual") : "",
    inv?.client || "",
    inv?.displayDescription || "",
    inv?.secondaryDescription || "",
    inv?.rawDescription || "",
    inv?.reference || "",
    inv?.lineSummary || "",
    inv?.slotDesc || "",
    jobNamesJoined,
    ...attachedJobs.flatMap((aj) => [aj?.client || "", aj?.jobName || "", aj?.dateRangeLabel || "", aj?.projectCode || "", aj?.monthLabel || ""]),
    inv?.isUnassigned ? (inv?.isPrePulse ? "pre-pulse" : "unassigned") : (inv?.isPrePulse ? "pre-pulse" : ""),
    inv?.isCreditNote ? "credit note" : "",
    inv?.hasActiveOverride ? "custom" : "",
    inv?.hasLapsedOverride ? "missed" : "",
    inv?.overrideNote || "",
    inv?.status || "",
    inv?.currencyCode || "",
    String(inv?.netAmount ?? ""),
    String(inv?.grossAmount ?? ""),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

function buildDirectCostSearchText_(it, attachedJobs) {
  const jobNamesJoined = attachedJobs.map((aj) => aj?.displayJobName || aj?.jobName).filter(Boolean).join(", ");
  const derivedSrcInfo = it?.sourceTypeInfo || (it?.sourceType ? getExpenseSourceTypeInfo(it.sourceType) : null);
  const isNonBill = Boolean(derivedSrcInfo?.isNonBill || it?.isNonBill);
  const srcLabel = derivedSrcInfo?.label || "";
  return [
    it?.isPlaceholder ? (it?.isAutoPlaceholder ? "placeholder - auto" : "placeholder - manual") : "",
    it?.supplier || "",
    it?.displayDescription || "",
    it?.secondaryDescription || "",
    it?.rawDescription || "",
    it?.reference || "",
    it?.accountName || "",
    it?.slotDesc || "",
    jobNamesJoined,
    ...attachedJobs.flatMap((aj) => [aj?.client || "", aj?.jobName || "", aj?.dateRangeLabel || "", aj?.projectCode || ""]),
    it?.isUnassigned ? (it?.isPrePulse ? "pre-pulse" : "unassigned") : (it?.isPrePulse ? "pre-pulse" : ""),
    it?.isCreditNote ? "credit note" : "",
    it?.hasActiveOverride ? "custom" : "",
    it?.hasLapsedOverride ? "missed" : "",
    it?.overrideNote || "",
    isNonBill ? `${srcLabel} not a bill` : "",
    it?.status || "",
    it?.currencyCode || "",
    String(it?.netAmount ?? ""),
    String(it?.grossAmount ?? ""),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

/**
 * Compacts `/api/portal/invoices` JSON for HTTP wire transfer while preserving
 * unassigned `lineItems` and deduplicating static `attachedJobs` fields.
 */
export function compactPortalInvoicesForWire(data, { omitJobsById = false } = {}) {
  if (!data || typeof data !== "object" || !Array.isArray(data.invoices)) return data;
  const { templates, compactedRows } = compactRowsWithJobTemplates_(
    data.invoices,
    INVOICE_STATIC_ATTACHED_JOB_KEYS,
    INVOICE_STATIC_ATTACHED_JOB_KEY_SET,
    { isInvoice: true }
  );
  const { jobsById, ...rest } = data;
  return {
    ...rest,
    _wireCompactV: 1,
    invoices: compactedRows,
    attachedJobTemplatesById: templates,
    ...(omitJobsById ? { _jobsByIdOmitted: true } : { jobsById: jobsById || {} }),
  };
}

/**
 * Losslessly hydrates a compacted (or already full) `/api/portal/invoices` payload.
 */
export function hydratePortalInvoicesPayload(data, { fallbackJobs = null } = {}) {
  if (!data || typeof data !== "object" || !Array.isArray(data.invoices)) return data;
  const isCompact = Boolean(data._wireCompactV || data.attachedJobTemplatesById || data._jobsByIdOmitted);
  const templates = data.attachedJobTemplatesById && typeof data.attachedJobTemplatesById === "object"
    ? data.attachedJobTemplatesById
    : {};
  const needsJobsFallback =
    (data._jobsByIdOmitted || !data.jobsById || Object.keys(data.jobsById).length === 0) &&
    Array.isArray(fallbackJobs) &&
    fallbackJobs.length > 0;

  if (!isCompact && !needsJobsFallback) return data;

  const invoices = isCompact
    ? data.invoices.map((inv) => {
        if (!inv || typeof inv !== "object") return inv;
        const attachedJobs = Array.isArray(inv.attachedJobs)
          ? inv.attachedJobs.map((aj) => {
              if (!aj || typeof aj !== "object") return aj;
              const tpl = aj.jobId && Object.prototype.hasOwnProperty.call(templates, aj.jobId)
                ? templates[aj.jobId]
                : null;
              return tpl ? { ...tpl, ...aj } : aj;
            })
          : [];
        return {
          ...inv,
          lineItems: Array.isArray(inv.lineItems) ? inv.lineItems : [],
          attachedJobs,
          _searchText: typeof inv._searchText === "string" ? inv._searchText : buildInvoiceSearchText_(inv, attachedJobs),
        };
      })
    : data.invoices;

  const { attachedJobTemplatesById: _t, _jobsByIdOmitted: _om, _wireCompactV: _wv, ...rest } = data;
  return {
    ...rest,
    invoices,
    jobsById: needsJobsFallback ? buildJobsByIdFromList_(fallbackJobs) : (data.jobsById || {}),
  };
}

/**
 * Compacts `/api/portal/direct-costs` JSON for HTTP wire transfer.
 */
export function compactPortalDirectCostsForWire(data, { omitJobsById = false } = {}) {
  if (!data || typeof data !== "object" || !Array.isArray(data.items)) return data;
  const { templates, compactedRows } = compactRowsWithJobTemplates_(
    data.items,
    DIRECT_COST_STATIC_ATTACHED_JOB_KEYS,
    DIRECT_COST_STATIC_ATTACHED_JOB_KEY_SET,
    { isInvoice: false }
  );
  const { jobsById, ...rest } = data;
  return {
    ...rest,
    _wireCompactV: 1,
    items: compactedRows,
    attachedJobTemplatesById: templates,
    ...(omitJobsById ? { _jobsByIdOmitted: true } : { jobsById: jobsById || {} }),
  };
}

/**
 * Losslessly hydrates a compacted (or already full) `/api/portal/direct-costs` payload.
 */
export function hydratePortalDirectCostsPayload(data, { fallbackJobs = null } = {}) {
  if (!data || typeof data !== "object" || !Array.isArray(data.items)) return data;
  const isCompact = Boolean(data._wireCompactV || data.attachedJobTemplatesById || data._jobsByIdOmitted);
  const templates = data.attachedJobTemplatesById && typeof data.attachedJobTemplatesById === "object"
    ? data.attachedJobTemplatesById
    : {};
  const needsJobsFallback =
    (data._jobsByIdOmitted || !data.jobsById || Object.keys(data.jobsById).length === 0) &&
    Array.isArray(fallbackJobs) &&
    fallbackJobs.length > 0;

  if (!isCompact && !needsJobsFallback) return data;

  const items = isCompact
    ? data.items.map((it) => {
        if (!it || typeof it !== "object") return it;
        const attachedJobs = Array.isArray(it.attachedJobs)
          ? it.attachedJobs.map((aj) => {
              if (!aj || typeof aj !== "object") return aj;
              const tpl = aj.jobId && Object.prototype.hasOwnProperty.call(templates, aj.jobId)
                ? templates[aj.jobId]
                : null;
              return tpl ? { ...tpl, ...aj } : aj;
            })
          : [];
        return {
          ...it,
          attachedJobs,
          _searchText: typeof it._searchText === "string" ? it._searchText : buildDirectCostSearchText_(it, attachedJobs),
        };
      })
    : data.items;

  const { attachedJobTemplatesById: _t, _jobsByIdOmitted: _om, _wireCompactV: _wv, ...rest } = data;
  return {
    ...rest,
    items,
    jobsById: needsJobsFallback ? buildJobsByIdFromList_(fallbackJobs) : (data.jobsById || {}),
  };
}

