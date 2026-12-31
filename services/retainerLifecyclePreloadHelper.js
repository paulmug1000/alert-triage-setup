// @ts-check
/**
 * ============================================================================
 * RETAINER LIFECYCLE PRELOAD & CACHE-SAFE HYDRATION HELPER
 * (`services/retainerLifecyclePreloadHelper.js`)
 * ============================================================================
 * Pre-compiles `retainerLifecycle` and stamps `retainerPeriodId` /
 * `retainerPeriodYm` onto retainer invoice/expense slots directly from the
 * already-loaded `preloadClientRelationalJobsBundle` payload so opening the
 * retainer modal renders the contract timeline instantaneously (0ms).
 *
 * Cache-safe redaction (`AGENTS.md` Rules 13 & 15):
 *   - Cached objects hold ONLY redacted `{ linked, lastSyncedAt, lastStatus }`
 *     inside `retainerLifecycle.compiled.periods[i].externalLinks`.
 *   - Full link metadata sits in `_staffRetainerPeriodExternalLinks` and is
 *     stripped/promoted per-session inside `hydrateJobsRetainerLifecycleForSession`.
 *
 * Strictly server-only. Zero `sheetsClient` imports.
 * ============================================================================
 */

import { compileRetainerContractTimeline } from "../utils/retainerLifecycleEngine.js";
import { extractFallbackSeriesRateTiers } from "./retainerLifecycleSchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/retainerLifecyclePreloadHelper.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;

function getLondonTodayYm_() {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    if (y && m) return `${y}-${m}`;
  } catch {
    // ignore Intl fallback
  }
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Enriches retainer jobs with pre-compiled `retainerLifecycle` and stamps
 * `retainerPeriodId` / `retainerPeriodYm` onto their invoice and expense items.
 * Leaves non-retainer jobs untouched and keeps external link metadata cache-safe.
 *
 * @param {any[]} jobsList
 * @param {any} relBundle
 * @returns {any[]}
 */
export function enrichPortalJobsWithRetainerLifecycle(jobsList, relBundle) {
  if (!Array.isArray(jobsList) || jobsList.length === 0 || !relBundle?.relLookup) {
    return jobsList;
  }

  const todayYm = getLondonTodayYm_();
  const horizonMonths = Math.max(
    12,
    Math.min(120, Math.round(Number(relBundle?.tenantKeyInfo?.no_end_date_retainer_months) || 18))
  );
  const reconciledThroughYm = String(relBundle?.reconciledThroughYm || "").trim();
  const signedOffMonths = Array.isArray(relBundle?.signedOffMonths) ? relBundle.signedOffMonths : [];

  return jobsList.map((j) => {
    if (!j || typeof j !== "object" || !j.jobUuid || j.isVariableRetainerSeries) return j;
    if (!String(j.projectRetainer || "").toLowerCase().includes("retainer")) return j;

    const relJob = relBundle.relLookup.jobsByUuid?.get(j.jobUuid);
    if (!relJob) return j;
    if (String(relJob.uneven_split ?? "").trim().startsWith("[VarRetainer]")) return j;

    const seriesRow =
      (relJob.retainer_series_id && relBundle.relLookup.seriesById?.get(relJob.retainer_series_id)) || null;
    const periodsForJob = relBundle.retainerPeriodsByJobId?.get(relJob.id) || [];
    const invsForJob = relBundle.invoicesByJobId?.get(relJob.id) || [];
    const expsForJob = relBundle.expensesByJobId?.get(relJob.id) || [];
    const rawTiers =
      (seriesRow?.id && relBundle.retainerRateTiersBySeriesId?.get(seriesRow.id)) ||
      extractFallbackSeriesRateTiers(seriesRow) ||
      [];

    const periodYmById = new Map();
    for (const p of periodsForJob) {
      const ym = String(p?.period_ym || "").trim();
      if (p?.id && YM_RE.test(ym)) periodYmById.set(p.id, ym);
    }

    const invPeriodByUuid = new Map();
    for (const ri of invsForJob) {
      if (ri?.id && ri?.retainer_period_id) {
        invPeriodByUuid.set(ri.id, {
          retainerPeriodId: ri.retainer_period_id,
          retainerPeriodYm: periodYmById.get(ri.retainer_period_id) || "",
        });
      }
    }

    const expPeriodByUuid = new Map();
    for (const re of expsForJob) {
      if (re?.id && re?.retainer_period_id) {
        expPeriodByUuid.set(re.id, {
          retainerPeriodId: re.retainer_period_id,
          retainerPeriodYm: periodYmById.get(re.retainer_period_id) || "",
        });
      }
    }

    const nextInvoices = Array.isArray(j.invoices)
      ? j.invoices.map((inv) => {
          const hit = inv?.invoiceUuid ? invPeriodByUuid.get(inv.invoiceUuid) : null;
          if (!hit) return inv;
          return {
            ...inv,
            retainerPeriodId: hit.retainerPeriodId,
            ...(hit.retainerPeriodYm ? { retainerPeriodYm: hit.retainerPeriodYm } : {}),
          };
        })
      : j.invoices;

    const nextExpenses = Array.isArray(j.directExpenses)
      ? j.directExpenses.map((exp) => {
          const hit = exp?.expenseUuid ? expPeriodByUuid.get(exp.expenseUuid) : null;
          if (!hit) return exp;
          return {
            ...exp,
            retainerPeriodId: hit.retainerPeriodId,
            ...(hit.retainerPeriodYm ? { retainerPeriodYm: hit.retainerPeriodYm } : {}),
          };
        })
      : j.directExpenses;

    const compiledRaw = compileRetainerContractTimeline({
      series: seriesRow,
      job: relJob,
      rateTiers: rawTiers,
      existingPeriods: periodsForJob,
      invoices: invsForJob,
      expenses: expsForJob,
      reconciledThroughYm,
      horizonMonths,
      todayYm,
    });

    /** @type {Record<string, any>} */
    const staffPeriodLinksByYm = {};
    let hasStaffPeriodLinks = false;

    const redactedPeriods = (compiledRaw.periods || []).map((p) => {
      const raw = p?.externalLinks;
      if (!raw || typeof raw !== "object") {
        return { ...p, externalLinks: null };
      }
      /** @type {Record<string, any>} */
      const redactedLinks = {};
      /** @type {Record<string, any>} */
      const fullLinks = {};
      let foundAny = false;
      for (const fType of ["revenue", "directCosts"]) {
        const cfg = raw[fType];
        if (!cfg || typeof cfg !== "object") continue;
        foundAny = true;
        redactedLinks[fType] = {
          linked: true,
          lastSyncedAt: cfg.lastSyncedAt || null,
          lastStatus: cfg.lastStatus || "ok",
        };
        fullLinks[fType] = { ...cfg, linked: true };
      }
      if (!foundAny) {
        return { ...p, externalLinks: null };
      }
      hasStaffPeriodLinks = true;
      staffPeriodLinksByYm[p.periodYm] = fullLinks;
      return { ...p, externalLinks: redactedLinks };
    });

    return {
      ...j,
      invoices: nextInvoices,
      directExpenses: nextExpenses,
      retainerLifecycle: {
        schemaReady: true,
        isLegacyVariableRetainer: false,
        reconciledThroughYm,
        signedOffMonths,
        compiled: {
          ...compiledRaw,
          periods: redactedPeriods,
        },
      },
      ...(hasStaffPeriodLinks ? { _staffRetainerPeriodExternalLinks: staffPeriodLinksByYm } : {}),
    };
  });
}

/**
 * Cache-safely clones job entries for the active session, promoting full
 * per-period external link metadata only when `canManageExternalLinks` is true
 * and always stripping `_staffRetainerPeriodExternalLinks` from the response.
 *
 * @param {any[]} jobsArr
 * @param {boolean} canManageExternalLinks
 * @returns {any[]}
 */
export function hydrateJobsRetainerLifecycleForSession(jobsArr, canManageExternalLinks) {
  if (!Array.isArray(jobsArr)) return jobsArr;
  return jobsArr.map((j) => {
    if (!j || !Object.prototype.hasOwnProperty.call(j, "_staffRetainerPeriodExternalLinks")) {
      return j;
    }
    const { _staffRetainerPeriodExternalLinks, ...jr } = j;
    if (
      !canManageExternalLinks ||
      !_staffRetainerPeriodExternalLinks ||
      !Array.isArray(jr?.retainerLifecycle?.compiled?.periods)
    ) {
      return jr;
    }
    return {
      ...jr,
      retainerLifecycle: {
        ...jr.retainerLifecycle,
        compiled: {
          ...jr.retainerLifecycle.compiled,
          periods: jr.retainerLifecycle.compiled.periods.map((p) => {
            const staffCfg =
              p?.periodYm && Object.prototype.hasOwnProperty.call(_staffRetainerPeriodExternalLinks, p.periodYm)
                ? _staffRetainerPeriodExternalLinks[p.periodYm]
                : null;
            return staffCfg ? { ...p, externalLinks: staffCfg } : p;
          }),
        },
      },
    };
  });
}
