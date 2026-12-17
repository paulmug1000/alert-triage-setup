/**
 * ============================================================================
 * PULSE CRM WRITE CIRCUIT BREAKER (PRE-COMMIT DUPLICATE & CREATION-SPIKE GUARD)
 * ============================================================================
 * Evaluates in-memory pre/post CRM automator mutations BEFORE committing SQL
 * changes or pushing outbound Google Sheet Bridge writes.
 *
 * Shared cleanly by both Stage 3 pure automators (`services/automators/`) and
 * native grid automators — zero forbidden Stage 3 legacy dependencies.
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/crmWriteCircuitBreaker.js must never run in browser code.");
}

function normalizeBreakerText_(v) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeBreakerMoney_(v) {
  if (typeof v === "number") {
    return Number.isFinite(v) && Math.abs(v) > 0.004 ? v.toFixed(2) : "0.00";
  }
  const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return "0.00";
  const n = Number(s);
  return Number.isFinite(n) && Math.abs(n) > 0.004 ? n.toFixed(2) : "0.00";
}

function formatYmdUtc_(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const MONTH_NAME_MAP = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12",
};

export function normalizeBreakerDate_(v) {
  if (v === null || v === undefined || v === "") return "";
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? "" : formatYmdUtc_(v);
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    if (v >= 20000 && v <= 80000) {
      const ms = Date.UTC(1899, 11, 30) + Math.round(v) * 86400000;
      return formatYmdUtc_(new Date(ms));
    }
    return String(v);
  }
  const raw = String(v).trim();
  if (!raw) return "";
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const dmyMatch = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, "0");
    const mon = dmyMatch[2].padStart(2, "0");
    const yrRaw = dmyMatch[3];
    const yr = yrRaw.length === 2 ? `20${yrRaw}` : yrRaw;
    return `${yr}-${mon}-${day}`;
  }

  const dMonYMatch = raw.match(/^(\d{1,2})[\s\-\/]([A-Za-z]{3,9})[\s\-\/](\d{2,4})$/);
  if (dMonYMatch) {
    const day = dMonYMatch[1].padStart(2, "0");
    const mon = MONTH_NAME_MAP[dMonYMatch[2].toLowerCase()];
    if (mon) {
      const yrRaw = dMonYMatch[3];
      const yr = yrRaw.length === 2 ? `20${yrRaw}` : yrRaw;
      return `${yr}-${mon}-${day}`;
    }
  }

  const num = Number(raw);
  if (Number.isFinite(num) && num >= 20000 && num <= 80000) {
    const ms = Date.UTC(1899, 11, 30) + Math.round(num) * 86400000;
    return formatYmdUtc_(new Date(ms));
  }

  return normalizeBreakerText_(raw);
}

export function buildJobContentSignature({
  tabType = "confirmed",
  customerName = "",
  jobName = "",
  revenue = 0,
  startDate = "",
  endDate = "",
} = {}) {
  const cust = normalizeBreakerText_(customerName);
  const job = normalizeBreakerText_(jobName);
  if (!cust && !job) return "";
  return [
    String(tabType || "confirmed").trim().toLowerCase(),
    cust,
    job,
    normalizeBreakerMoney_(revenue),
    normalizeBreakerDate_(startDate),
    normalizeBreakerDate_(endDate),
  ].join("|");
}

function hasUsableNumericValue_(v) {
  if (v === null || v === undefined || v === "") return false;
  if (typeof v === "number") return Number.isFinite(v);
  const s = String(v).replace(/[£$€,\s]/g, "").trim();
  if (!s) return false;
  return Number.isFinite(Number(s));
}

export function snapshotEntityJobsForCrmBreaker(jobs = [], tabType = "confirmed") {
  const normTab = String(tabType || "confirmed").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  const out = [];
  for (const j of jobs || []) {
    if (!j || typeof j !== "object") continue;
    const customerName = String(j.customer_name || "").trim();
    const jobName = String(j.job_name || "").trim();
    if (!customerName && !jobName) continue;
    const projectCode = String(j.project_code || "").trim().toUpperCase();
    const seriesId = String(j.retainer_series_id || "").trim();
    const revenue =
      hasUsableNumericValue_(j.revenue)
        ? j.revenue
        : Boolean(j.is_job_costing) && hasUsableNumericValue_(j.jc_job_revenue)
          ? j.jc_job_revenue
          : j.revenue;
    const startDate =
      String(j.start_date || "").trim() ||
      (Boolean(j.is_job_costing) ? String(j.jc_start_date || "").trim() : "");
    const endDate =
      String(j.end_date || "").trim() ||
      (Boolean(j.is_job_costing) ? String(j.jc_end_date || "").trim() : "");
    out.push({
      rowKey: String(j.id || ""),
      tabType: normTab,
      projectCode,
      seriesKey: seriesId || projectCode || String(j.id || ""),
      customerName,
      jobName,
      revenue,
      startDate,
      endDate,
    });
  }
  return out;
}

export function snapshotGridJobsForCrmBreaker(valuesGrid = [], tabType = "confirmed") {
  const normTab = String(tabType || "confirmed").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  if (!Array.isArray(valuesGrid) || valuesGrid.length <= 1) return [];
  const headers = Array.isArray(valuesGrid[0]) ? valuesGrid[0] : [];
  const normHdr = (h) => String(h ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const hNorms = headers.map(normHdr);
  const findCol = (candidates, fallbackIdx) => {
    for (const c of candidates) {
      const target = normHdr(c);
      const idx = hNorms.indexOf(target);
      if (idx !== -1) return idx;
    }
    return fallbackIdx;
  };

  const clientIdx = findCol(["Client", "Customer"], 0);
  const jobIdx = findCol(["Job name", "Job"], 1);
  const codeIdx = findCol(["Project code", "Code", "Job ID"], 2);
  const revIdx = findCol(["Revenue (Proj total / Ongoing pm) - excl VAT", "Revenue"], 30);
  const jcRevIdx = findCol(["Job revenue"], -1);
  const startIdx = findCol(["Start date", "Date job will start"], 37);
  const endIdx = findCol(["End date", "Date job will end"], 38);

  const out = [];
  for (let r = 1; r < valuesGrid.length; r++) {
    const row = valuesGrid[r];
    if (!Array.isArray(row)) continue;
    const customerName = String(row[clientIdx] ?? "").trim();
    const jobName = String(row[jobIdx] ?? "").trim();
    if (!customerName && !jobName) continue;
    if (customerName.toLowerCase() === "client" && (jobName.toLowerCase() === "job name" || jobName.toLowerCase() === "job")) {
      continue;
    }
    const projectCode = String(row[codeIdx] ?? "").trim().toUpperCase();
    const stdRev = revIdx >= 0 ? row[revIdx] : 0;
    const jcRev = jcRevIdx >= 0 ? row[jcRevIdx] : null;
    const revenue =
      hasUsableNumericValue_(jcRev) && Number(String(stdRev ?? "0").replace(/[£$€,\s]/g, "")) === 0
        ? jcRev
        : stdRev;
    const startDate = startIdx >= 0 ? row[startIdx] : "";
    const endDate = endIdx >= 0 ? row[endIdx] : "";
    out.push({
      rowKey: `row:${r}`,
      tabType: normTab,
      projectCode,
      seriesKey: projectCode || `row:${r}`,
      customerName,
      jobName,
      revenue,
      startDate,
      endDate,
    });
  }
  return out;
}

/**
 * Evaluates pre- and post-mutation Confirmed/Pipeline snapshots before commit.
 * Aborts if incoming CRM deals duplicate existing jobs under different project codes
 * or if a single scheduled run attempts an abnormal creation spike.
 */
export function evaluateCrmPreCommitDuplicateAndSpikeGuard({
  preConfirmed = [],
  postConfirmed = [],
  prePipeline = [],
  postPipeline = [],
  isAutomated = true,
  allowOverride = false,
  clientName = "",
} = {}) {
  if (allowOverride) {
    return { tripped: false, overrideUsed: true };
  }

  const prePipelineCodes = new Set(prePipeline.map((j) => j.projectCode).filter(Boolean));
  const tabs = [
    {
      tabName: "Pipeline",
      pre: prePipeline,
      post: postPipeline,
      promotedSourceCodes: null,
    },
    {
      tabName: "Confirmed",
      pre: preConfirmed,
      post: postConfirmed,
      promotedSourceCodes: prePipelineCodes,
    },
  ];

  for (const { tabName, pre, post, promotedSourceCodes } of tabs) {
    const preCodesOnTab = new Set();
    const preCodesBySig = new Map();
    const baselineDealKeys = new Set();

    for (const j of pre || []) {
      const dealKey = j.seriesKey || j.projectCode || j.rowKey;
      if (dealKey) baselineDealKeys.add(dealKey);
      if (j.projectCode) {
        preCodesOnTab.add(j.projectCode);
        const sig = buildJobContentSignature(j);
        if (sig) {
          if (!preCodesBySig.has(sig)) preCodesBySig.set(sig, new Set());
          preCodesBySig.get(sig).add(j.projectCode);
        }
      }
    }

    const newDealsMap = new Map();
    for (const j of post || []) {
      if (!j?.projectCode || preCodesOnTab.has(j.projectCode)) continue;
      const dealKey = j.seriesKey || j.projectCode;
      if (!newDealsMap.has(dealKey)) {
        newDealsMap.set(dealKey, {
          projectCode: j.projectCode,
          isPromotion: Boolean(promotedSourceCodes && promotedSourceCodes.has(j.projectCode)),
          rows: [],
        });
      }
      newDealsMap.get(dealKey).rows.push(j);
    }

    const totalNewDeals = newDealsMap.size;
    if (totalNewDeals === 0) continue;

    let conflictingCount = 0;
    let brandNewUnpromotedCount = 0;
    const conflictingSamples = [];

    for (const deal of newDealsMap.values()) {
      if (!deal.isPromotion) brandNewUnpromotedCount++;
      let matchedConflictSample = "";
      for (const row of deal.rows) {
        const sig = buildJobContentSignature(row);
        if (!sig) continue;
        const existingCodes = preCodesBySig.get(sig);
        if (!existingCodes || existingCodes.size === 0) continue;
        for (const existingCode of existingCodes) {
          if (existingCode && existingCode !== row.projectCode) {
            matchedConflictSample = `${row.customerName || "?"} — ${row.jobName || "?"} (new=${row.projectCode}, existing=${existingCode})`;
            break;
          }
        }
        if (matchedConflictSample) break;
      }
      if (matchedConflictSample) {
        conflictingCount++;
        if (conflictingSamples.length < 5) conflictingSamples.push(matchedConflictSample);
      }
    }

    if (
      conflictingCount >= 3 ||
      (totalNewDeals >= 2 && conflictingCount >= 2 && conflictingCount / totalNewDeals >= 0.5)
    ) {
      const reason =
        `[CRM Content-Duplicate Circuit Breaker] Aborted ${tabName} commit for ${clientName || "client"}: ` +
        `${conflictingCount} of ${totalNewDeals} incoming new CRM deal(s) match existing ${tabName} jobs that already carry different project codes ` +
        `(${conflictingSamples.slice(0, 3).join("; ")}).`;
      return {
        tripped: true,
        kind: "content_duplicate",
        tabName,
        conflictingCount,
        totalNewDeals,
        samples: conflictingSamples,
        reason,
      };
    }

    const baselineLogicalDeals = baselineDealKeys.size;
    const spikeLimit = Math.max(15, Math.ceil(0.25 * baselineLogicalDeals));
    if (isAutomated && baselineLogicalDeals >= 4 && brandNewUnpromotedCount > spikeLimit) {
      const reason =
        `[CRM Creation-Spike Circuit Breaker] Aborted automated ${tabName} commit for ${clientName || "client"}: ` +
        `attempted to create ${brandNewUnpromotedCount} brand-new CRM jobs in a single scheduled run against ` +
        `${baselineLogicalDeals} existing ${tabName} deals (limit ${spikeLimit}). Run a manual sync or approve a one-time override if intentional.`;
      return {
        tripped: true,
        kind: "creation_spike",
        tabName,
        brandNewCount: brandNewUnpromotedCount,
        baselineCount: baselineLogicalDeals,
        limit: spikeLimit,
        reason,
      };
    }
  }

  return { tripped: false };
}
