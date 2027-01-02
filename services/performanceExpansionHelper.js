/**
 * performanceExpansionHelper.js
 * Pure multi-period inline expansion & drill-down engine for Pulse Portal tables.
 * Reuses DeepDiveEngine, CashDeepDiveEngine, PulseMath, and parseMoney from deepDiveHelper.js.
 */

import {
  DeepDiveEngine,
  CashDeepDiveEngine,
  parseMoney,
  formatMoney,
  getSortedYearNums_,
  resolveJobDirectCostBreakdownForMonth_,
} from "./deepDiveHelper.js";
import { isEmployeeCommissionOutgoingRow } from "../utils/outgoingFyVisibilityHelpers.js";
import { formatClientNameDisplay, isNoClientNamePlaceholder, NO_CLIENT_NAME_LABEL } from "../utils/noClientNameHelpers.js";
import { resolveNbMonthlyDualDirectCosts, resolveScenarioDualFlags } from "../utils/scenarioDualDirectCostsHelper.js";
import {
  COMMISSION_PHASING_TOOLTIP,
  foldCommissionExpenseScope,
  isCommissionPhasingItem,
  isEmployeeCommissionItem,
  isSystemExpenseBreakdownLabel,
  splitAccountingSupplierAndDesc,
  compareBreakdownLabelsAlphaWithSystemLast,
  resolveUnifiedExternalChildLabel,
  resolveOpenCommissionPayoutsForTargetYm,
  resolveCommissionJobSeriesForScope,
  formatCommissionPhasingDetail,
  formatCommissionRecognisedDetail,
  buildCommissionTopPopoverSections,
} from "../utils/commissionExpenseFolding.js";
import { formatCashAdjustmentDisplayMeta } from "../utils/cashflowHorizonAndBasisHelper.js";

export const REVENUE_GROUP_DIMENSIONS = Object.freeze([
  { id: "jobType", label: "Job type" },
  { id: "client", label: "Client" },
  { id: "job", label: "Job" },
  { id: "productLine", label: "Product line" },
  { id: "leadSource", label: "Lead source" },
]);

export const PIPELINE_LIKELIHOOD_BUCKETS = Object.freeze([
  "0-24%",
  "25-49%",
  "50-74%",
  "75%+",
]);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sumArr = (arr = []) => arr.reduce((s, v) => s + (Number(v) || 0), 0);
const hasNonZero = (arr = [], eps = 0.005) => arr.some((v) => Math.abs(Number(v) || 0) >= eps);
export const isUnassignedLabel = (lbl) => {
  const s = String(lbl || "").trim();
  return (
    s.toLowerCase() === "unassigned" ||
    isNoClientNamePlaceholder(s) ||
    s.startsWith(`${NO_CLIENT_NAME_LABEL} – `) ||
    s.startsWith(`${NO_CLIENT_NAME_LABEL} - `)
  );
};

function compareAlphaWithUnassignedLast(aLabel, bLabel) {
  const aUn = isUnassignedLabel(aLabel);
  const bUn = isUnassignedLabel(bLabel);
  if (aUn !== bUn) return aUn ? 1 : -1;
  return String(aLabel || "").localeCompare(String(bLabel || ""), undefined, {
    sensitivity: "base",
    numeric: true,
  });
}

export function parseJobLikelihoodPct(rawLikelihood) {
  if (rawLikelihood === null || rawLikelihood === undefined || rawLikelihood === "") return 50;
  if (typeof rawLikelihood === "number") {
    if (!Number.isFinite(rawLikelihood)) return 50;
    const pct = rawLikelihood > 0 && rawLikelihood <= 1 ? rawLikelihood * 100 : rawLikelihood;
    return Math.max(0, Math.min(100, pct));
  }
  const s = String(rawLikelihood).trim();
  if (!s) return 50;
  const hasPct = s.includes("%");
  const num = parseFloat(s.replace(/[%,\s]/g, ""));
  if (!Number.isFinite(num)) return 50;
  const pct = !hasPct && num > 0 && num <= 1 ? num * 100 : num;
  return Math.max(0, Math.min(100, pct));
}

export function resolveLikelihoodBucketLabel(rawLikelihood) {
  const pct = parseJobLikelihoodPct(rawLikelihood);
  if (pct < 25) return "0-24%";
  if (pct < 50) return "25-49%";
  if (pct < 75) return "50-74%";
  return "75%+";
}

export function getDefaultGroupByForExpansion(expType = "", availableDims = null) {
  if (Array.isArray(availableDims) && availableDims.length > 0) {
    if (availableDims.some((d) => d.id === "jobType")) return "jobType";
    return availableDims[0].id;
  }
  if (
    expType === "confRev" ||
    expType === "pipeRev" ||
    expType === "totalRev" ||
    expType === "totalRevSummary" ||
    expType === "conf" ||
    expType === "pipe" ||
    expType === "cashConfInflow" ||
    expType === "cashPipeInflow"
  ) {
    return "jobType";
  }
  return "client";
}

function isJobRetainerRecord(job) {
  if (!job) return false;
  if (job.isRetainer === true) return true;
  const raw = String(job.projectRetainer || job.jobType || "").trim().toLowerCase();
  if (raw.includes("retainer")) return true;
  const t = String(job.type || "").trim().toLowerCase();
  return t.includes("retainer");
}

const normCategory = (s) => String(s || "").replace(/^\d+\s*[-–]\s*/, "").trim().toLowerCase();
const normNameKey = (s) =>
  String(s || "")
    .replace(/^\d+\s*[-–]\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * Resolves a job's productLine value against the tenant's configured product_lines list.
 * When `strictUsedCheck` is true, lone unconfigured `"PL1"` with an empty configured list
 * is treated as unused default so the Product line pill stays hidden.
 */
export function resolveJobProductLineLabel(
  rawPl,
  configuredProductLines = [],
  { strictUsedCheck = false } = {}
) {
  const s = String(rawPl || "").trim();
  if (!s) return "";
  const cfg = Array.isArray(configuredProductLines)
    ? configuredProductLines.map((x) => String(x || "").trim()).filter(Boolean)
    : [];
  const plMatch = /^PL(\d+)$/i.exec(s);
  if (plMatch) {
    const idx = Number(plMatch[1]) - 1;
    if (idx >= 0 && idx < cfg.length && cfg[idx]) {
      return cfg[idx];
    }
    if (strictUsedCheck && cfg.length === 0) {
      return "";
    }
    return cfg.length > 0 ? s : (strictUsedCheck ? "" : s);
  }
  return s;
}

/**
 * Returns the category grouping dimensions relevant for the current client.
 * `Job type` is shown only when the scope contains both Project and Retainer jobs.
 * `Product line` and `Lead source` are included only when actually used by the client.
 */
export function getAvailableGroupDimensions(
  keyData,
  { includeLineOption = false, includeLikelihoodOption = false, jobsScope = "all" } = {}
) {
  const allJobs = keyData?.jobs?.all || [
    ...(keyData?.jobs?.confirmed || []),
    ...(keyData?.jobs?.pipeline || []),
  ];
  let scopedJobs = allJobs;
  if (jobsScope === "confirmed") {
    const filtered = keyData?.jobs?.confirmed?.length
      ? keyData.jobs.confirmed
      : allJobs.filter((j) => String(j?.type || "").toLowerCase() === "confirmed");
    if (filtered.length > 0) scopedJobs = filtered;
  } else if (jobsScope === "pipeline") {
    const filtered = keyData?.jobs?.pipeline?.length
      ? keyData.jobs.pipeline
      : allJobs.filter((j) => String(j?.type || "").toLowerCase() === "pipeline");
    if (filtered.length > 0) scopedJobs = filtered;
  }

  let hasRetainer = false;
  let hasProject = false;
  for (const j of scopedJobs) {
    if (isJobRetainerRecord(j)) hasRetainer = true;
    else hasProject = true;
    if (hasRetainer && hasProject) break;
  }
  const hasMixedJobTypes = hasRetainer && hasProject;

  const configuredPls = keyData?.formOptions?.productLines || keyData?.productLines || [];

  const hasProductLines =
    configuredPls.length > 0 ||
    allJobs.some((j) => resolveJobProductLineLabel(j?.productLine, configuredPls, { strictUsedCheck: true }) !== "");
  const hasLeadSources = allJobs.some((j) => String(j?.leadSource || "").trim() !== "");

  const dims = [];
  if (hasMixedJobTypes) {
    dims.push({ id: "jobType", label: "Job type" });
  }
  dims.push(
    { id: "client", label: "Client" },
    { id: "job", label: "Job" }
  );
  if (includeLikelihoodOption) {
    dims.push({ id: "likelihood", label: "% likelihood" });
  }
  if (hasProductLines) {
    dims.push({ id: "productLine", label: "Product line" });
  }
  if (hasLeadSources) {
    dims.push({ id: "leadSource", label: "Lead source" });
  }
  if (includeLineOption) {
    dims.push({ id: "line", label: "Category" });
  }
  return dims;
}

/**
 * Wraps grouping dimensions as lazy Level 1 folder nodes whose children expand on click.
 */
export function buildDimensionFolderNodes({
  prefix,
  dimensions = [],
  openMap = {},
  buildChildrenForDim,
  isVariance = false,
}) {
  if (!Array.isArray(dimensions) || dimensions.length === 0) return [];
  return dimensions.map((dim) => {
    const dimKey = `${prefix}:dim:${dim.id}`;
    const isExpanded = Boolean(openMap?.[dimKey]);
    let children = [];
    if (isExpanded && typeof buildChildrenForDim === "function") {
      const raw = buildChildrenForDim(dim.id) || [];
      children =
        raw.length > 0
          ? raw.map((c) => shiftDepth(c, 1))
          : [
              {
                key: `${dimKey}:empty`,
                label: "No breakdown items in this period",
                depth: 2,
                isDimensionEmpty: true,
                isAdjustment: true,
                monthlyValues: [],
                totalValue: 0,
                ...(isVariance
                  ? { actMonthlyValues: [], budMonthlyValues: null, actTotal: 0, budTotal: null, hideVariance: true }
                  : {}),
                children: [],
              },
            ];
    }
    return {
      key: dimKey,
      label: dim.label,
      dimId: dim.id,
      depth: 1,
      isDimensionGroup: true,
      hasChildren: true,
      monthlyValues: [],
      totalValue: 0,
      ...(isVariance
        ? { actMonthlyValues: [], budMonthlyValues: null, actTotal: 0, budTotal: null, hideVariance: true }
        : {}),
      children,
    };
  });
}

/**
 * Maps a performance table row label to its inline expansion type, or null if non-expandable.
 */
export function getPerformanceRowExpansionType(
  rowLabel = "",
  { isNoGrossProfitMode = false, isRestricted = false, isRowRedacted = false } = {}
) {
  if (isRowRedacted) return null;
  const l = String(rowLabel || "").toLowerCase().trim();
  if (!l || l === "hide") return null;

  if (
    l.includes("margin") ||
    l.includes("ratio") ||
    l.includes("%") ||
    l === "gross profit" ||
    l === "operating profit" ||
    l === "total overheads" ||
    l === "total costs of sale" ||
    l === "total cost of sales" ||
    l === "total outgoings"
  ) {
    return null;
  }

  if (l === "total revenue" || l === "total income" || l === "total turnover") return "totalRev";
  if (l.includes("confirmed revenue") || l.includes("confirmed income")) return "confRev";
  if (l.includes("pipeline revenue") || l.includes("pipeline income")) return "pipeRev";
  if (l.includes("pass-through costs") || l === "direct costs" || l === "direct cost") return "dirCosts";

  if (l.includes("staff costs - delivery") || l.includes("delivery staff")) {
    return isRestricted ? null : "staffDel";
  }
  if (l.includes("staff costs - non-delivery") || l.includes("non-delivery staff")) {
    return isRestricted ? null : "staffNonDel";
  }
  if (isNoGrossProfitMode && l === "staff costs") {
    return isRestricted ? null : "staffCombined";
  }

  if (l.includes("other expenses - delivery") || l.includes("delivery expenses")) return "expDel";
  if (l.includes("other expenses - non-delivery") || l.includes("non-delivery expenses")) return "expNonDel";
  if (isNoGrossProfitMode && l === "other expenses") return "expCombined";

  return null;
}

export function isGroupingExpansionType(expType) {
  return (
    expType === "confRev" ||
    expType === "pipeRev" ||
    expType === "totalRev" ||
    expType === "totalRevSummary" ||
    expType === "dirCosts" ||
    expType === "dirCash_excl" ||
    expType === "cashDirCosts" ||
    expType === "cashConfInflow" ||
    expType === "cashPipeInflow"
  );
}

function resolveMonthDates(headerMonths = [], yearIdx = 1) {
  const firstHdr = headerMonths?.[0];
  const fyStart = DeepDiveEngine.parseHeaderDate(firstHdr) || new Date(2025 + Math.max(0, yearIdx - 1), 3, 1);
  return (headerMonths || []).map((mStr, idx) => {
    const parsed = mStr ? DeepDiveEngine.parseHeaderDate(mStr) : null;
    return parsed || new Date(fyStart.getFullYear(), fyStart.getMonth() + idx, 1);
  });
}

function getEffectiveClientConfig(keyData, isIncomeMode = false) {
  const effectiveIncomeMode =
    Boolean(isIncomeMode) ||
    String(keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income";
  const rawDirectCostsMode =
    keyData?.outgoingsMeta?.directCostsMode ||
    keyData?.directCostsMode ||
    keyData?.nbtofind?.directCostsMode ||
    "Contractors";
  const directCostsMode = effectiveIncomeMode
    ? "Pass-through"
    : String(rawDirectCostsMode).trim() === "Pass-through"
      ? "Pass-through"
      : "Contractors";
  const effectiveSplitEnabled =
    keyData?.splitEnabled !== undefined
      ? Boolean(keyData.splitEnabled)
      : keyData?.formOptions?.splitEnabled !== undefined
        ? Boolean(keyData.formOptions.splitEnabled)
        : true;
  const revenueSpreadMethod = String(
    keyData?.revenueSpreadMethod ||
      keyData?.outgoingsMeta?.revenueSpreadMethod ||
      keyData?.splitMethod ||
      keyData?.formOptions?.splitMethod ||
      "EvenByMonth"
  ).trim();
  const ccySep = keyData?.thousandsSeparator || null;
  const rawTenantVat = keyData?.vatRate ?? keyData?.keyInfo?.vatRate;
  const tenantVatRate = (() => {
    if (rawTenantVat === undefined || rawTenantVat === null || rawTenantVat === "") return 0.2;
    const n = parseFloat(String(rawTenantVat).replace(/[^0-9.-]/g, ""));
    if (!Number.isFinite(n) || n < 0) return 0.2;
    return n > 1 ? n / 100 : n;
  })();
  return { effectiveIncomeMode, directCostsMode, effectiveSplitEnabled, revenueSpreadMethod, ccySep, tenantVatRate };
}

function getNbDirectCostsForMonth(currDate, fallbackYearIdx, fallbackColIdx, keyData, isIncomeMode, isScenarioView, scenariosConfig, bucket = "all") {
  if ((isIncomeMode && bucket !== "contractor") || !keyData?.nbtofind?.directCosts) return 0;
  let foundY = fallbackYearIdx, foundC = fallbackColIdx;
  const hdrSource = keyData.nbtofind?.headers || keyData.outgoings?.headers;
  if (hdrSource) {
    for (const y of getSortedYearNums_(hdrSource)) {
      const hdrs = hdrSource[y] || [];
      for (let c = 0; c < hdrs.length; c++) {
        const hd = DeepDiveEngine.parseHeaderDate(hdrs[c]);
        if (hd && hd.getFullYear() === currDate.getFullYear() && hd.getMonth() === currDate.getMonth()) { foundY = y; foundC = c; break; }
      }
    }
  }
  if (isScenarioView && scenariosConfig?.adjs?.nbChecked && scenariosConfig.adjs.nbChecked[foundC] === false) return 0;
  const cfg = getEffectiveClientConfig(keyData, isIncomeMode);
  const d = resolveNbMonthlyDualDirectCosts(keyData.nbtofind, foundY, foundC, resolveScenarioDualFlags(scenariosConfig, keyData, !isIncomeMode), cfg.ccySep);
  return round2(bucket === "contractor" ? d.contrNbDc : bucket === "passthrough" ? d.ptNbDc : d.totalNbDc);
}

function appendMonthlyAdjustmentNodes({
  nodes,
  prefix,
  monthCount,
  parentMonthlyValues = [],
  parentTotalValue = 0,
  manualAdjValues = null,
  manualLabel = "Manual scenario adjustment",
  isScenarioView = false,
  hasScenarioMeta = false,
}) {
  if (Array.isArray(manualAdjValues) && hasNonZero(manualAdjValues, 0.01)) {
    const cleanAdj = manualAdjValues.slice(0, monthCount).map((v) => round2(v));
    nodes.push({
      key: `${prefix}:manualAdj`,
      label: manualLabel,
      depth: 1,
      monthlyValues: cleanAdj,
      totalValue: round2(sumArr(cleanAdj)),
      isAdjustment: true,
      children: [],
    });
  }

  const level1Sums = new Array(monthCount).fill(0);
  for (const n of nodes) {
    for (let m = 0; m < monthCount; m++) {
      level1Sums[m] += Number(n.monthlyValues?.[m]) || 0;
    }
  }

  const parentNums = Array.from({ length: monthCount }, (_, m) => Number(parentMonthlyValues?.[m]) || 0);
  const driftMonthly = parentNums.map((pv, m) => round2(pv - level1Sums[m]));
  const totalParent = Number.isFinite(Number(parentTotalValue)) && parentTotalValue !== null
    ? Number(parentTotalValue)
    : sumArr(parentNums);
  const driftTotal = round2(totalParent - sumArr(level1Sums));

  const needsDrift =
    driftMonthly.some((d) => Math.abs(d) > 2) || Math.abs(driftTotal) > 2;
  if (needsDrift) {
    nodes.push({
      key: `${prefix}:roundingAdj`,
      label: isScenarioView && !hasScenarioMeta ? "Manual scenario adjustment" : "Rounding adjustment",
      depth: 1,
      monthlyValues: driftMonthly,
      totalValue: round2(sumArr(driftMonthly)),
      isAdjustment: true,
      children: [],
    });
  }
}

function buildGroupedJobNodes({
  prefix,
  monthCount,
  monthlyJobLists,
  groupBy = "jobType",
  configuredProductLines = [],
  extraJobSeries = [],
  isPipelineMixed = false,
}) {
  const jobMap = new Map();

  for (let m = 0; m < monthCount; m++) {
    for (const item of monthlyJobLists[m] || []) {
      const key = `${item.jobKey || `${item.client}|${item.name}`}|${item.status || ""}`;
      let rec = jobMap.get(key);
      if (!rec) {
        const isPipe = String(item.status || "").toLowerCase() === "pipeline" || Boolean(item.isPipeline);
        const typeLabel = item.isRetainer || String(item.type || "").toLowerCase().includes("retainer")
          ? "Retainer"
          : "Project";
        const plLabel = resolveJobProductLineLabel(item.productLine, configuredProductLines);
        const lsLabel = String(item.leadSource || "").trim();
        const rawLik = item.likelihood || (isPipe ? "50%" : "100%");
        rec = {
          key,
          client: formatClientNameDisplay(item.client),
          name: String(item.name || "Unnamed job").trim(),
          typeLabel,
          productLine: plLabel || "Unassigned",
          leadSource: lsLabel || "Unassigned",
          isPipeline: isPipe,
          likelihood: rawLik,
          likelihoodBucket: resolveLikelihoodBucketLabel(rawLik),
          jobTarget: item.jobTarget || null,
          monthlyValues: new Array(monthCount).fill(0),
        };
        jobMap.set(key, rec);
      } else if (!rec.jobTarget && item.jobTarget) {
        rec.jobTarget = item.jobTarget;
      }
      rec.monthlyValues[m] = round2(rec.monthlyValues[m] + (Number(item.amount) || 0));
    }
  }

  const activeJobs = Array.from(jobMap.values())
    .map((r) => ({ ...r, totalValue: round2(sumArr(r.monthlyValues)) }))
    .filter((r) => hasNonZero(r.monthlyValues));

  if (groupBy === "job") {
    const nodes = activeJobs
      .map((j, idx) => {
        const statusTag = isPipelineMixed ? `${j.isPipeline ? `Pipeline (${j.likelihood})` : "Confirmed"} · ` : (j.isPipeline ? `${j.likelihood} · ` : "");
        return {
          key: `${prefix}:job:${idx}:${j.key}`,
          label: `${j.client} – ${j.name}`,
          clientLabel: j.client,
          jobName: j.name,
          subLabel: `${statusTag}${j.typeLabel}`,
          depth: 1,
          ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
          monthlyValues: j.monthlyValues,
          totalValue: j.totalValue,
          children: [],
        };
      })
      .sort((a, b) => compareAlphaWithUnassignedLast(a.label, b.label));
    for (const ex of extraJobSeries) {
      if (hasNonZero(ex.monthlyValues)) {
        nodes.push({ ...ex, depth: 1, children: [] });
      }
    }
    return nodes;
  }

  const getGroupValue = (j) => {
    if (groupBy === "jobType") return j.typeLabel;
    if (groupBy === "likelihood") return j.likelihoodBucket;
    if (groupBy === "productLine") return j.productLine;
    if (groupBy === "leadSource") return j.leadSource;
    return j.client;
  };

  const groupsMap = new Map();
  for (const j of activeJobs) {
    const grp = getGroupValue(j) || "Unassigned";
    let g = groupsMap.get(grp);
    if (!g) {
      g = {
        label: grp,
        monthlyValues: new Array(monthCount).fill(0),
        jobs: [],
      };
      groupsMap.set(grp, g);
    }
    for (let m = 0; m < monthCount; m++) {
      g.monthlyValues[m] = round2(g.monthlyValues[m] + j.monthlyValues[m]);
    }
    g.jobs.push(j);
  }

  const nodes = Array.from(groupsMap.values())
    .map((g) => {
      const grpTotal = round2(sumArr(g.monthlyValues));
      const children = g.jobs
        .map((j) => {
          const childLabel = groupBy === "client" ? j.name : `${j.client} – ${j.name}`;
          const statusPrefix = isPipelineMixed
            ? `${j.isPipeline ? `Pipeline (${j.likelihood})` : "Confirmed"} · `
            : j.isPipeline && groupBy !== "likelihood"
              ? `${j.likelihood} · `
              : j.isPipeline && groupBy === "likelihood"
                ? `${j.likelihood} · `
                : "";
          const childSub = groupBy === "jobType" ? (j.isPipeline ? `${j.likelihood} likelihood` : "") : `${statusPrefix}${j.typeLabel}`;
          return {
            key: `${prefix}:grp:${g.label}:job:${j.key}`,
            label: childLabel,
            clientLabel: j.client,
            jobName: j.name,
            subLabel: childSub || undefined,
            depth: 2,
            ...(j.jobTarget ? { jobTarget: j.jobTarget } : {}),
            monthlyValues: j.monthlyValues,
            totalValue: j.totalValue,
            children: [],
          };
        })
        .sort((a, b) => compareAlphaWithUnassignedLast(a.label, b.label));

      return {
        key: `${prefix}:grp:${g.label}`,
        label: g.label,
        depth: 1,
        monthlyValues: g.monthlyValues,
        totalValue: grpTotal,
        children,
      };
    })
    .sort((a, b) => {
      if (groupBy === "likelihood") {
        const ia = PIPELINE_LIKELIHOOD_BUCKETS.indexOf(a.label);
        const ib = PIPELINE_LIKELIHOOD_BUCKETS.indexOf(b.label);
        if (ia !== -1 || ib !== -1) {
          return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        }
      }
      return compareAlphaWithUnassignedLast(a.label, b.label);
    });

  for (const ex of extraJobSeries) {
    if (hasNonZero(ex.monthlyValues)) {
      nodes.push({ ...ex, depth: 1, children: ex.children || [] });
    }
  }

  return nodes;
}

function buildExpenseCategoryAndSupplierNodes({
  prefix,
  isDel,
  includeAllDelivery = false,
  monthDates,
  yearIdx,
  keyData,
  isIncomeMode,
  directCostsMode,
  isScenarioView,
  scenariosConfig,
  parentMonthlyValues,
  parentTotalValue,
}) {
  const monthCount = monthDates.length;
  const outgHeaderYmMap = CashDeepDiveEngine.getOutgoingsHeaderYmMap(keyData?.outgoings?.headers);
  const allOutgoingsExpenses = keyData?.outgoings?.expenses || [];
  const expenses = includeAllDelivery
    ? allOutgoingsExpenses
    : allOutgoingsExpenses.filter((e) => (isDel ? e.isDelivery : !e.isDelivery));
  const txnsByMonth = keyData?.outgoings?.transactionsByMonth || {};
  const commDetails = keyData?.outgoings?.commissionExpenseDetails || null;
  const periodYms = monthDates.map((d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);

  const allExpMap = new Map();
  allOutgoingsExpenses.forEach((e) => {
    allExpMap.set(normCategory(e.name), e);
  });

  const rawCategoryRecords = [];

  expenses.forEach((e, eIdx) => {
    const eNorm = normCategory(e.name);
    const catMonthly = new Array(monthCount).fill(0);
    const supplierMap = new Map();

    for (let m = 0; m < monthCount; m++) {
      const currDate = monthDates[m];
      let foundY = yearIdx;
      let foundC = currDate.getMonth();
      const eHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
      if (eHit) {
        foundY = eHit.y;
        foundC = eHit.c;
      }

      const allocs =
        e.rawAllocations?.[foundY] ||
        e.allocations?.[foundY] ||
        e.rawMonthlyAllocations ||
        e.monthlyAllocations ||
        [];
      let monthAllocAmt = parseMoney(allocs[foundC] || 0);

      const mList = txnsByMonth[foundY]?.[foundC] || [];
      let matchedInMonth = false;
      let txnMonthSum = 0;
      const monthTxns = [];

      mList.forEach((t) => {
        if (normCategory(t.c) === eNorm) {
          matchedInMonth = true;
          const tAmt = t.n !== undefined ? Number(t.n) : Number(t.g || 0);
          const cleanAmt = Number.isFinite(tAmt) ? tAmt : 0;
          txnMonthSum += cleanAmt;
          const { supplier: baseSup, lineDesc, isSystemSupplier } = splitAccountingSupplierAndDesc(t.s);
          const cleanRef = String(t.r || "").trim();
          monthTxns.push({
            date: t.d || "",
            supplier: baseSup,
            isSystemSupplier,
            ref: cleanRef,
            ...(lineDesc
              ? {
                  labelOverride: lineDesc,
                  subLabelOverride: [t.d || "", cleanRef, t.u ? "Pending" : ""].filter(Boolean).join(" · ") || undefined,
                }
              : {}),
            amount: round2(cleanAmt),
            isUnreconciled: Boolean(t.u),
          });
        }
      });

      if (
        matchedInMonth &&
        Math.abs(monthAllocAmt - Math.round(monthAllocAmt)) < 0.001 &&
        Math.abs(txnMonthSum - monthAllocAmt) <= 1 &&
        Math.abs(txnMonthSum - Math.round(txnMonthSum)) >= 0.001
      ) {
        monthAllocAmt = round2(txnMonthSum);
      }

      const isMonthReconciled =
        Boolean(keyData?.outgoings?.reconciledMonths?.[foundY]?.[foundC]) || mList.length > 0;
      const isRechForecast = eNorm === "recharged expenses (forecast)";
      const isRechRecovery = eNorm === "recharged expenses recovery";
      if (
        !matchedInMonth &&
        Math.abs(monthAllocAmt) >= 0.01 &&
        ((eNorm.includes("depreciation") && isMonthReconciled) || isRechForecast || isRechRecovery)
      ) {
        const lastDayOfMonth = new Date(currDate.getFullYear(), currDate.getMonth() + 1, 0);
        const synthSupplier = isRechForecast
          ? "Recharged expenses forecast (from Confirmed jobs)"
          : isRechRecovery
            ? "Recharged expenses offset (contra recovery)"
            : "Depreciation (from P&L)";
        monthTxns.push({
          date: DeepDiveEngine.formatShortDate(lastDayOfMonth),
          supplier: synthSupplier,
          ref: isRechForecast || isRechRecovery ? "System" : "P&L",
          amount: round2(monthAllocAmt),
          isUnreconciled: false,
        });
      }

      if (!matchedInMonth && commDetails && !isCommissionPhasingItem(e) && !isEmployeeCommissionItem(e)) {
        const openPayouts = resolveOpenCommissionPayoutsForTargetYm(commDetails, {
          itemId: e.outgoingItemUuid || e.id || null,
          categoryName: e.name,
          ym: periodYms[m],
          isDel,
          includeAll: includeAllDelivery,
        });
        for (const p of openPayouts) {
          monthTxns.push({
            date: "",
            supplier: String(p.payee || "External payee"),
            ref: String(p.statusLabel || ""),
            labelOverride: String(p.jobLabel || p.payee || "Commission"),
            subLabelOverride: p.statusLabel ? String(p.statusLabel) : undefined,
            jobTarget: p.jobTarget || null,
            amount: round2(Number(p.amount) || 0),
            isUnreconciled: false,
          });
        }
      }

      catMonthly[m] = round2(monthAllocAmt);

      for (const tx of monthTxns) {
        const supKey = String(tx.supplier || "").trim().toLowerCase().replace(/\s+/g, " ") || "unspecified supplier";
        let sup = supplierMap.get(supKey);
        if (!sup) {
          sup = {
            supplier: String(tx.supplier || "").trim() || "Unspecified supplier",
            isSystemSupplier: Boolean(/** @type {any} */ (tx).isSystemSupplier),
            monthlyValues: new Array(monthCount).fill(0),
            txns: [],
          };
          supplierMap.set(supKey, sup);
        } else if (/** @type {any} */ (tx).isSystemSupplier) {
          sup.isSystemSupplier = true;
        }
        sup.monthlyValues[m] = round2(sup.monthlyValues[m] + tx.amount);
        sup.txns.push({ ...tx, monthIdx: m });
      }
    }

    rawCategoryRecords.push({
      rawExpense: e,
      outgoingItemUuid: e.outgoingItemUuid || e.id || null,
      name: e.name,
      isCommissionPhasingRow: Boolean(e.isCommissionPhasingRow || isCommissionPhasingItem(e)),
      isEmployeeCommissionRow: Boolean(e.isEmployeeCommissionRow || isEmployeeCommissionItem(e)),
      commissionExclusiveRow: Boolean(e.commissionExclusiveRow),
      hasCommissionProjected: Boolean(e.hasCommissionProjected),
      commissionPhasingByTarget: e.commissionPhasingByTarget || e.raw_scalars?._commissionPhasingByTarget || null,
      monthlyValues: catMonthly,
      supplierMap,
      hasTransactions: supplierMap.size > 0,
      scenarioAdjMonthly: new Array(monthCount).fill(0),
      keyHint: normCategory(e.name) || String(e.name || eIdx),
    });
  });

  // Unmapped categories in transactionsByMonth
  const unmappedCatMap = new Map();
  for (let m = 0; m < monthCount; m++) {
    const currDate = monthDates[m];
    let foundY = yearIdx;
    let foundC = currDate.getMonth();
    const uHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
    if (uHit) {
      foundY = uHit.y;
      foundC = uHit.c;
    }
    const mList = txnsByMonth[foundY]?.[foundC] || [];
    mList.forEach((t) => {
      const norm = normCategory(t.c);
      if (norm && !allExpMap.has(norm)) {
        const isNonExpense =
          norm.includes("pension") ||
          norm.includes("salary") ||
          norm.includes("salaries") ||
          norm.includes("wages") ||
          norm.includes("paye") ||
          norm.includes("nic") ||
          norm.includes("national insurance") ||
          norm.includes("director") ||
          norm.includes("dividend") ||
          norm.includes("corporation tax") ||
          norm.includes("tax") ||
          norm.includes("vat") ||
          norm.includes("loan") ||
          norm.includes("bank") ||
          norm.includes("capital");
        if (isNonExpense) return;
        const isCatDel =
          norm.includes("cost of sale") ||
          norm.includes("direct expense") ||
          norm.includes("direct cost");
        if (includeAllDelivery || isCatDel === isDel) {
          let entry = unmappedCatMap.get(norm);
          if (!entry) {
            entry = { name: t.c, monthlyValues: new Array(monthCount).fill(0), supplierMap: new Map() };
            unmappedCatMap.set(norm, entry);
          }
          const tAmt = round2(t.n !== undefined ? Number(t.n) : Number(t.g || 0));
          entry.monthlyValues[m] = round2(entry.monthlyValues[m] + tAmt);
          const { supplier: baseSup, lineDesc, isSystemSupplier } = splitAccountingSupplierAndDesc(t.s);
          const supKey = baseSup.toLowerCase().replace(/\s+/g, " ") || "unspecified supplier";
          let sup = entry.supplierMap.get(supKey);
          if (!sup) {
            sup = {
              supplier: baseSup,
              isSystemSupplier: Boolean(isSystemSupplier),
              monthlyValues: new Array(monthCount).fill(0),
              txns: [],
            };
            entry.supplierMap.set(supKey, sup);
          } else if (isSystemSupplier) {
            sup.isSystemSupplier = true;
          }
          const cleanRef = String(t.r || "").trim();
          sup.monthlyValues[m] = round2(sup.monthlyValues[m] + tAmt);
          sup.txns.push({
            date: t.d || "",
            ref: cleanRef,
            ...(lineDesc
              ? {
                  labelOverride: lineDesc,
                  subLabelOverride: [t.d || "", cleanRef, t.u ? "Pending" : ""].filter(Boolean).join(" · ") || undefined,
                }
              : {}),
            amount: tAmt,
            isUnreconciled: Boolean(t.u),
            monthIdx: m,
          });
        }
      }
    });
  }

  unmappedCatMap.forEach((entry) => {
    if (!hasNonZero(entry.monthlyValues) && entry.supplierMap.size === 0) return;
    const uCatKey = normCategory(entry.name) || String(entry.name || "unmapped");
    rawCategoryRecords.push({
      rawExpense: null,
      outgoingItemUuid: null,
      name: entry.name,
      isUnmapped: true,
      isCommissionPhasingRow: isCommissionPhasingItem({ name: entry.name }),
      isEmployeeCommissionRow: isEmployeeCommissionItem({ name: entry.name }),
      commissionExclusiveRow: false,
      hasCommissionProjected: false,
      commissionPhasingByTarget: null,
      monthlyValues: entry.monthlyValues,
      supplierMap: entry.supplierMap,
      hasTransactions: entry.supplierMap.size > 0,
      scenarioAdjMonthly: new Array(monthCount).fill(0),
      keyHint: uCatKey,
    });
  });

  if (isScenarioView && scenariosConfig?.scenarioMeta) {
    const sm = scenariosConfig.scenarioMeta;
    const catDeltaMap = new Map();
    const limitM = Math.min(monthCount, 12);
    const collectCatArr = (arr) => {
      if (!Array.isArray(arr)) return;
      for (let m = 0; m < limitM; m++) {
        const monthMap = arr[m];
        if (!monthMap || typeof monthMap !== "object") continue;
        for (const [catName, dVal] of Object.entries(monthMap)) {
          const dNum = round2(Number(dVal) || 0);
          if (Math.abs(dNum) < 0.005) continue;
          const nKey = normCategory(catName);
          let entry = catDeltaMap.get(nKey);
          if (!entry) {
            entry = { label: catName, monthly: new Array(monthCount).fill(0) };
            catDeltaMap.set(nKey, entry);
          }
          entry.monthly[m] = round2(entry.monthly[m] + dNum);
        }
      }
    };
    if (includeAllDelivery) {
      collectCatArr(sm.commExpByCategoryDel);
      collectCatArr(sm.commExpByCategoryNonDel);
    } else {
      collectCatArr(isDel ? sm.commExpByCategoryDel : sm.commExpByCategoryNonDel);
    }

    catDeltaMap.forEach(({ label: catLabel, monthly }, nKey) => {
      if (!hasNonZero(monthly)) return;
      const existingRec = rawCategoryRecords.find((r) => normCategory(r.name) === nKey);
      if (existingRec) {
        for (let m = 0; m < monthCount; m++) {
          existingRec.monthlyValues[m] = round2((Number(existingRec.monthlyValues[m]) || 0) + monthly[m]);
          existingRec.scenarioAdjMonthly[m] = round2((Number(existingRec.scenarioAdjMonthly[m]) || 0) + monthly[m]);
        }
      } else {
        rawCategoryRecords.push({
          rawExpense: null,
          outgoingItemUuid: null,
          name: catLabel,
          isCommissionPhasingRow: isCommissionPhasingItem({ name: catLabel }),
          isEmployeeCommissionRow: isEmployeeCommissionItem({ name: catLabel }),
          commissionExclusiveRow: false,
          hasCommissionProjected: false,
          commissionPhasingByTarget: null,
          monthlyValues: [...monthly],
          supplierMap: new Map(),
          hasTransactions: false,
          scenarioAdjMonthly: [...monthly],
          keyHint: nKey,
        });
      }
    });
  }

  const buildSupplierChildrenForRecord = (rec, catMonthlyValues, keyPrefixBase, { includeScenarioAdj = true } = {}) => {
    const children = [];
    const supSums = new Array(monthCount).fill(0);
    if (rec?.supplierMap && rec.supplierMap.size > 0) {
      const sortedSups = Array.from(rec.supplierMap.values())
        .map((s) => ({ ...s, totalValue: round2(sumArr(s.monthlyValues)) }))
        .filter((s) => hasNonZero(s.monthlyValues) || s.txns.length > 0)
        .sort((a, b) =>
          compareBreakdownLabelsAlphaWithSystemLast(a.supplier, b.supplier, {
            aIsSystem: Boolean(a.isSystemSupplier),
            bIsSystem: Boolean(b.isSystemSupplier),
          })
        );

      sortedSups.forEach((s) => {
        for (let m = 0; m < monthCount; m++) {
          supSums[m] = round2(supSums[m] + s.monthlyValues[m]);
        }
        const isSysSup = Boolean(s.isSystemSupplier || isSystemExpenseBreakdownLabel(s.supplier));
        const allSynthRefs =
          isSysSup &&
          s.txns.length > 0 &&
          s.txns.every((tx) => tx.ref === "P&L" || tx.ref === "System");
        const txnChildren = allSynthRefs
          ? []
          : s.txns
              .map((tx) => ({
                tx,
                lbl: tx.labelOverride || (tx.ref ? `${tx.date || "Txn"} · ${tx.ref}` : (tx.date || "Transaction")),
              }))
              .sort((a, b) =>
                a.lbl.localeCompare(b.lbl, undefined, { sensitivity: "base", numeric: true }) ||
                a.tx.monthIdx - b.tx.monthIdx
              )
              .map(({ tx, lbl }, tIdx) => {
                const mv = new Array(monthCount).fill(0);
                mv[tx.monthIdx] = tx.amount;
                const subLbl = tx.subLabelOverride !== undefined ? tx.subLabelOverride : (tx.isUnreconciled ? "Pending" : undefined);
                return {
                  key: `${keyPrefixBase}:sup:${s.supplier}:txn:${tIdx}`,
                  label: lbl,
                  subLabel: subLbl,
                  depth: 3,
                  monthlyValues: mv,
                  totalValue: tx.amount,
                  isTransaction: true,
                  ...(tx.jobTarget ? { jobTarget: tx.jobTarget } : {}),
                  children: [],
                };
              });

        children.push({
          key: `${keyPrefixBase}:sup:${s.supplier}`,
          label: s.supplier,
          depth: 2,
          monthlyValues: s.monthlyValues,
          totalValue: s.totalValue,
          ...(isSysSup ? { isAdjustment: true } : {}),
          children: txnChildren,
        });
      });

      if (includeScenarioAdj && hasNonZero(rec.scenarioAdjMonthly, 0.01)) {
        for (let m = 0; m < monthCount; m++) {
          supSums[m] = round2(supSums[m] + rec.scenarioAdjMonthly[m]);
        }
        children.push({
          key: `${keyPrefixBase}:scen_comm_adj`,
          label: "Scenario pipeline commission adjustment",
          depth: 2,
          monthlyValues: [...rec.scenarioAdjMonthly],
          totalValue: round2(sumArr(rec.scenarioAdjMonthly)),
          isAdjustment: true,
          children: [],
        });
      }
    }

    const remMonthly = catMonthlyValues.map((cv, m) => round2((Number(cv) || 0) - supSums[m]));
    return { children, remMonthly, hasSuppliers: children.length > 0 };
  };

  const folded = foldCommissionExpenseScope({
    items: rawCategoryRecords,
    periodCount: monthCount,
    periodYms,
    commissionsMeta: keyData?.outgoings?.commissionsMeta || null,
    getMonthlyBaseline: (rec) => rec.monthlyValues,
    getPhasingByTarget: (rec) => rec.commissionPhasingByTarget || null,
    hasItemTransactions: (rec) => Boolean(rec.hasTransactions),
  });

  const nodes = [];

  const pushRegularRecordNode = (rec, monthlyVals) => {
    if (!hasNonZero(monthlyVals) && !rec.hasTransactions) return;
    const catKey = rec.keyHint || normCategory(rec.name);
    const nodePrefix = rec.isUnmapped ? `${prefix}:ucat:${catKey}` : `${prefix}:cat:${catKey}`;
    const { children, remMonthly, hasSuppliers } = buildSupplierChildrenForRecord(rec, monthlyVals, nodePrefix);
    if (hasSuppliers && hasNonZero(remMonthly, 0.01)) {
      children.push({
        key: `${nodePrefix}:forecast_rem`,
        label: "Forecast / unallocated",
        depth: 2,
        monthlyValues: remMonthly,
        totalValue: round2(sumArr(remMonthly)),
        isAdjustment: true,
        children: [],
      });
    }
    if (!hasNonZero(monthlyVals) && children.length === 0) return;
    if (!hasNonZero(monthlyVals) && children.every((ch) => ch.isAdjustment)) return;
    nodes.push({
      key: nodePrefix,
      label: rec.name,
      depth: 1,
      monthlyValues: monthlyVals,
      totalValue: round2(sumArr(monthlyVals)),
      children,
    });
  };

  for (const reg of folded.regularItems) {
    pushRegularRecordNode(reg.item, reg.monthly);
  }
  for (const inact of folded.inactiveExt) {
    if (inact.item.hasTransactions) {
      pushRegularRecordNode(inact.item, inact.baseline);
    }
  }

  const buildPhasingJobChildren = (jobSeries, parentPhasingVec, phasingKeyPrefix, childDepth = 3) => {
    if (!Array.isArray(jobSeries) || jobSeries.length === 0) return [];
    const phasingChildren = [];
    const sumChildren = new Array(monthCount).fill(0);
    for (const js of jobSeries) {
      if (!hasNonZero(js.monthlyPhasing, 0.005)) continue;
      for (let m = 0; m < monthCount; m++) {
        sumChildren[m] = round2(sumChildren[m] + (Number(js.monthlyPhasing[m]) || 0));
      }
      phasingChildren.push({
        key: `${phasingKeyPrefix}:job:${js.key}`,
        label: `${js.payee} · ${js.jobLabel}`,
        subLabel: js.spanLabel || undefined,
        depth: childDepth,
        monthlyValues: [...js.monthlyPhasing],
        totalValue: round2(sumArr(js.monthlyPhasing)),
        isAdjustment: false,
        ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
        phasingExplain: {
          monthlyRecognised: [...js.monthlyRecognised],
          monthlyBaseline: [...js.monthlyBaseline],
          spanLabel: js.spanLabel || "",
        },
        children: [],
      });
    }
    phasingChildren.sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: "base", numeric: true })
    );
    if (phasingChildren.length > 0) {
      const residual = Array.from({ length: monthCount }, (_, m) =>
        round2((Number(parentPhasingVec?.[m]) || 0) - sumChildren[m])
      );
      if (hasNonZero(residual, 0.01)) {
        phasingChildren.push({
          key: `${phasingKeyPrefix}:other_adj`,
          label: "Other phasing adjustment",
          depth: childDepth,
          monthlyValues: residual,
          totalValue: round2(sumArr(residual)),
          isAdjustment: true,
          children: [],
        });
      }
    }
    return phasingChildren;
  };

  if (folded.mode === "employee_only") {
    nodes.push({
      key: `${prefix}:cat:employee_commissions`,
      label: "Employee commissions",
      depth: 1,
      monthlyValues: folded.empCommMonthly,
      totalValue: round2(sumArr(folded.empCommMonthly)),
      children: [],
    });
  } else if (folded.mode === "multi_external_unphased") {
    for (const ext of folded.activeExt) {
      pushRegularRecordNode(ext.item, ext.baseline);
    }
  } else if (folded.mode === "single_external") {
    const ext = folded.activeExt[0];
    const rec = ext.item;
    const catKey = rec.keyHint || normCategory(ext.name);
    const nodePrefix = `${prefix}:cat:${catKey}`;
    const { children, remMonthly, hasSuppliers } = buildSupplierChildrenForRecord(rec, ext.baseline, nodePrefix);
    const singleJobSeries = ext.hasPhasing
      ? resolveCommissionJobSeriesForScope(commDetails, {
          targetItems: [rec],
          periodYms,
          isDel,
          includeAll: includeAllDelivery,
        })
      : [];

    if (ext.hasPhasing) {
      if (hasNonZero(remMonthly, 0.01)) {
        children.push({
          key: hasSuppliers ? `${nodePrefix}:forecast_rem` : `${nodePrefix}:billed_forecast`,
          label: hasSuppliers ? "Forecast / unallocated" : "Billed / forecast",
          depth: 2,
          monthlyValues: remMonthly,
          totalValue: round2(sumArr(remMonthly)),
          isAdjustment: hasSuppliers,
          children: [],
        });
      }
      const phasingKey = `${nodePrefix}:comm_phasing`;
      /** @type {any[]} */ (children).push({
        key: phasingKey,
        label: "Commission phasing",
        tooltip: COMMISSION_PHASING_TOOLTIP,
        depth: 2,
        monthlyValues: ext.attributedPhasing,
        totalValue: round2(sumArr(ext.attributedPhasing)),
        isAdjustment: true,
        children: buildPhasingJobChildren(singleJobSeries, ext.attributedPhasing, phasingKey, 3),
      });
    } else if (hasSuppliers && hasNonZero(remMonthly, 0.01)) {
      children.push({
        key: `${nodePrefix}:forecast_rem`,
        label: "Forecast / unallocated",
        depth: 2,
        monthlyValues: remMonthly,
        totalValue: round2(sumArr(remMonthly)),
        isAdjustment: true,
        children: [],
      });
    }

    if (hasNonZero(ext.netValues) || children.length > 0) {
      const topMeta =
        ext.hasPhasing && singleJobSeries.length > 0
          ? {
              jobSeries: singleJobSeries.map((js) => ({
                key: js.key,
                payee: js.payee,
                jobLabel: js.jobLabel,
                spanLabel: js.spanLabel || "",
                ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
                monthlyRecognised: [...js.monthlyRecognised],
                monthlyBaseline: [...js.monthlyBaseline],
                monthlyPhasing: [...js.monthlyPhasing],
              })),
              monthlyBaselineTotal: [...ext.baseline],
              monthlyPhasingTotal: [...ext.attributedPhasing],
              monthlyEmpTotal: new Array(monthCount).fill(0),
            }
          : null;
      nodes.push({
        key: nodePrefix,
        label: ext.name,
        depth: 1,
        monthlyValues: ext.netValues,
        totalValue: round2(sumArr(ext.netValues)),
        ...(topMeta ? { commissionTopPopoverMeta: topMeta } : {}),
        children,
      });
    }
  } else if (folded.mode === "unified_commissions") {
    const commPrefix = `${prefix}:cat:commissions`;
    const commChildren = [];
    const unifiedTargetItems = folded.activeExt.map((e) => e.item);
    const unifiedJobSeries = folded.hasPhasingTotal
      ? resolveCommissionJobSeriesForScope(commDetails, {
          targetItems: unifiedTargetItems,
          periodYms,
          isDel,
          includeAll: includeAllDelivery,
        })
      : [];

    folded.activeExt.forEach((ext, extIdx) => {
      const rec = ext.item;
      const extKey = rec.keyHint || normCategory(ext.name) || String(extIdx);
      const childBasePrefix = `${commPrefix}:ext:${extKey}`;
      const { children: rawSub, remMonthly, hasSuppliers } = buildSupplierChildrenForRecord(rec, ext.baseline, childBasePrefix);
      if (hasSuppliers && hasNonZero(remMonthly, 0.01)) {
        rawSub.push({
          key: `${childBasePrefix}:forecast_rem`,
          label: "Forecast / unallocated",
          depth: 2,
          monthlyValues: remMonthly,
          totalValue: round2(sumArr(remMonthly)),
          isAdjustment: true,
          children: [],
        });
      }
      const shiftedChildren = rawSub.map((ch) => shiftDepth(ch, 1));
      commChildren.push({
        key: childBasePrefix,
        label: resolveUnifiedExternalChildLabel(ext.name),
        depth: 2,
        monthlyValues: ext.baseline,
        totalValue: round2(sumArr(ext.baseline)),
        children: shiftedChildren,
      });
    });

    if (folded.hasEmpActivity) {
      commChildren.push({
        key: `${commPrefix}:emp`,
        label: "Employee commissions",
        depth: 2,
        monthlyValues: folded.empCommMonthly,
        totalValue: round2(sumArr(folded.empCommMonthly)),
        children: [],
      });
    }

    if (folded.hasPhasingTotal) {
      const phasingKey = `${commPrefix}:phasing`;
      commChildren.push({
        key: phasingKey,
        label: "Commission phasing",
        tooltip: COMMISSION_PHASING_TOOLTIP,
        depth: 2,
        monthlyValues: folded.totalPhasing,
        totalValue: round2(sumArr(folded.totalPhasing)),
        isAdjustment: true,
        children: buildPhasingJobChildren(unifiedJobSeries, folded.totalPhasing, phasingKey, 3),
      });
    }

    if (hasNonZero(folded.unifiedNetValues) || commChildren.length > 0) {
      const unifiedBaselineTotal = Array.from({ length: monthCount }, (_, m) =>
        round2(folded.activeExt.reduce((s, e) => s + (Number(e.baseline?.[m]) || 0), 0))
      );
      const topMeta =
        folded.hasPhasingTotal && unifiedJobSeries.length > 0
          ? {
              jobSeries: unifiedJobSeries.map((js) => ({
                key: js.key,
                payee: js.payee,
                jobLabel: js.jobLabel,
                spanLabel: js.spanLabel || "",
                ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
                monthlyRecognised: [...js.monthlyRecognised],
                monthlyBaseline: [...js.monthlyBaseline],
                monthlyPhasing: [...js.monthlyPhasing],
              })),
              monthlyBaselineTotal: unifiedBaselineTotal,
              monthlyPhasingTotal: [...folded.totalPhasing],
              monthlyEmpTotal: [...folded.empCommMonthly],
            }
          : null;
      nodes.push({
        key: commPrefix,
        label: "Commissions",
        depth: 1,
        monthlyValues: folded.unifiedNetValues,
        totalValue: round2(sumArr(folded.unifiedNetValues)),
        ...(topMeta ? { commissionTopPopoverMeta: topMeta } : {}),
        children: commChildren,
      });
    }
  }

  nodes.sort((a, b) =>
    compareBreakdownLabelsAlphaWithSystemLast(a.label, b.label, {
      aIsSystem: Boolean(/** @type {any} */ (a).isAdjustment),
      bIsSystem: Boolean(/** @type {any} */ (b).isAdjustment),
    })
  );

  let manualAdjValues = null;
  if (isScenarioView && scenariosConfig?.scenarioMeta) {
    const sm = scenariosConfig.scenarioMeta;
    if (includeAllDelivery) {
      manualAdjValues = Array.from({ length: monthCount }, (_, m) => (Number(sm.adjDelExp?.[m]) || 0) + (Number(sm.adjNonDelExp?.[m]) || 0) + (Number(sm.adjPassthrough?.[m]) || 0));
    } else {
      const arr = isDel ? sm.adjDelExp : sm.adjNonDelExp;
      if (Array.isArray(arr)) {
        manualAdjValues = arr.slice(0, monthCount).map((v) => Number(v) || 0);
      }
    }
  }

  const dualFlagsEx = resolveScenarioDualFlags(scenariosConfig, keyData, !isIncomeMode);
  if (includeAllDelivery && !isIncomeMode && dualFlagsEx.usePt) {
    const allJobs = keyData?.jobs?.all || [...(keyData?.jobs?.confirmed || []), ...(keyData?.jobs?.pipeline || [])];
    const cfgEx = getEffectiveClientConfig(keyData, false);
    const effSpreadEx = scenariosConfig?.revenueSpreadMethod || cfgEx.revenueSpreadMethod;
    const dcMonthly = monthDates.map((md, m) =>
      round2(
        DeepDiveEngine.getJobsForMonth(allJobs, md, dualFlagsEx.isWave10 ? "passthroughCosts" : "dirCosts", false, isScenarioView, scenariosConfig, cfgEx.effectiveSplitEnabled, effSpreadEx, cfgEx.ccySep, dualFlagsEx).reduce((s, x) => s + (Number(x.amount) || 0), 0) +
          getNbDirectCostsForMonth(md, yearIdx, m, keyData, false, isScenarioView, scenariosConfig, dualFlagsEx.isWave10 ? "passthrough" : "all")
      )
    );
    if (hasNonZero(dcMonthly)) {
      nodes.push({
        key: `${prefix}:dirCostsIncluded`,
        label: "Pass-through costs",
        depth: 1,
        monthlyValues: dcMonthly,
        totalValue: round2(sumArr(dcMonthly)),
        children: [],
      });
    }
  }

  appendMonthlyAdjustmentNodes({
    nodes,
    prefix,
    monthCount,
    parentMonthlyValues,
    parentTotalValue,
    manualAdjValues,
    isScenarioView,
    hasScenarioMeta: Boolean(scenariosConfig?.scenarioMeta),
  });

  return nodes;
}

function buildStaffNodes({
  prefix,
  isDel,
  includeBoth = false,
  monthDates,
  yearIdx,
  keyData,
  isIncomeMode,
  directCostsMode,
  isRestricted,
  isScenarioView,
  scenariosConfig,
  parentMonthlyValues,
  parentTotalValue,
}) {
  if (isRestricted) return [];
  const monthCount = monthDates.length;
  const outgHeaderYmMap = CashDeepDiveEngine.getOutgoingsHeaderYmMap(keyData?.outgoings?.headers);
  const modes = includeBoth ? [true, false] : [Boolean(isDel)];

  const salEmpMap = new Map();
  const salMonthly = new Array(monthCount).fill(0);
  const allowanceMonthly = new Array(monthCount).fill(0);
  const excludeEmployeeCommissions = Boolean(
    keyData?.outgoings?.expenses?.some((e) => isEmployeeCommissionOutgoingRow(e))
  );
  const salOpts = excludeEmployeeCommissions ? { excludeEmployeeCommissions: true } : undefined;

  for (let m = 0; m < monthCount; m++) {
    const currDate = monthDates[m];
    let calcMonthSum = 0;
    for (const delFlag of modes) {
      const emps = DeepDiveEngine.getSalariesForMonth(keyData?.salaries, currDate, delFlag, salOpts);
      for (const emp of emps) {
        const key = `${emp.name}|${emp.role || ""}`;
        let rec = salEmpMap.get(key);
        if (!rec) {
          rec = {
            name: emp.name,
            role: emp.role || "",
            monthlyValues: new Array(monthCount).fill(0),
          };
          salEmpMap.set(key, rec);
        }
        const amt = Number(emp.amount) || 0;
        rec.monthlyValues[m] = round2(rec.monthlyValues[m] + amt);
        calcMonthSum += amt;
      }
    }

    let foundYIdx = -1;
    let foundMIdx = -1;
    if (keyData?.outgoings?.headers && keyData?.outgoingsMeta) {
      const hHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
      if (hHit) {
        foundYIdx = hHit.y - 1;
        foundMIdx = hHit.c;
      }
    } else if (yearIdx >= 1) {
      foundYIdx = yearIdx - 1;
      foundMIdx = m % 12;
    }

    let actualSal = 0;
    if (foundYIdx !== -1 && foundMIdx !== -1) {
      for (const delFlag of modes) {
        const arr = delFlag ? keyData?.outgoingsMeta?.salariesDel?.[foundYIdx] : keyData?.outgoingsMeta?.salariesNonDel?.[foundYIdx];
        const relArr = delFlag ? keyData?.outgoingsMeta?.profitShareReleaseDel?.[foundYIdx] : keyData?.outgoingsMeta?.profitShareReleaseNonDel?.[foundYIdx];
        if (arr) actualSal += parseMoney(arr[foundMIdx] || 0);
        if (relArr) actualSal += parseMoney(relArr[foundMIdx] || 0);
      }
    }
    const diff = round2(actualSal - calcMonthSum);
    if (Math.abs(diff) > 2) {
      allowanceMonthly[m] = diff;
      salMonthly[m] = round2(calcMonthSum + diff);
    } else {
      salMonthly[m] = round2(calcMonthSum);
    }
  }

  if (isScenarioView && !isRestricted && scenariosConfig?.scenarioMeta) {
    const sm = scenariosConfig.scenarioMeta;
    const limitM = Math.min(monthCount, 12);
    for (const delFlag of modes) {
      const empArr = delFlag ? sm.commEmpDelStaff : sm.commEmpNonDelStaff;
      const eaArr = delFlag ? sm.commEaDelStaff : sm.commEaNonDelStaff;
      const empLabel = delFlag ? "Employee commissions (delivery)" : "Employee commissions (non-delivery)";
      let empRec = null;
      salEmpMap.forEach((rec) => {
        if (!empRec && String(rec.name || "").trim().toLowerCase() === empLabel.toLowerCase()) {
          empRec = rec;
        }
      });
      for (let m = 0; m < limitM; m++) {
        const dEmp = round2(Number(empArr?.[m]) || 0);
        if (Math.abs(dEmp) >= 0.005) {
          if (!empRec) {
            empRec = {
              name: empLabel,
              role: "Auto-calculated commissions",
              monthlyValues: new Array(monthCount).fill(0),
            };
            salEmpMap.set(`${empLabel}|Auto-calculated commissions`, empRec);
          }
          empRec.monthlyValues[m] = round2((Number(empRec.monthlyValues[m]) || 0) + dEmp);
          salMonthly[m] = round2((Number(salMonthly[m]) || 0) + dEmp);
        }
        const dEa = round2(Number(eaArr?.[m]) || 0);
        if (Math.abs(dEa) >= 0.005) {
          allowanceMonthly[m] = round2((Number(allowanceMonthly[m]) || 0) + dEa);
          salMonthly[m] = round2((Number(salMonthly[m]) || 0) + dEa);
        }
      }
    }
  }

  const salaryChildren = Array.from(salEmpMap.values())
    .map((e, idx) => ({
      key: `${prefix}:sal:emp:${idx}:${e.name}`,
      label: e.role ? `${e.name} – ${e.role}` : e.name,
      staffKind: "employee",
      depth: 2,
      monthlyValues: e.monthlyValues,
      totalValue: round2(sumArr(e.monthlyValues)),
      children: [],
    }))
    .filter((n) => hasNonZero(n.monthlyValues))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));

  if (hasNonZero(allowanceMonthly, 2)) {
    /** @type {any[]} */ (salaryChildren).push({
      key: `${prefix}:sal:allowance`,
      label: "Employment allowance",
      depth: 2,
      monthlyValues: allowanceMonthly,
      totalValue: round2(sumArr(allowanceMonthly)),
      children: [],
    });
  }

  // Dividends as salary
  const divItems = [];
  (keyData?.outgoings?.dividends || []).forEach((d, idx) => {
    let delPct = 0.5;
    if (d.deliveryPct !== undefined && String(d.deliveryPct).trim() !== "") {
      delPct = parseMoney(d.deliveryPct);
      if (String(d.deliveryPct).includes("%") || delPct > 1) delPct /= 100;
    }
    const pct = includeBoth ? 1 : isDel ? delPct : 1 - delPct;
    if (pct <= 0.001) return;
    const mv = new Array(monthCount).fill(0);
    for (let m = 0; m < monthCount; m++) {
      const currDate = monthDates[m];
      let foundY = yearIdx;
      let foundC = currDate.getMonth();
      const dHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
      if (dHit) {
        foundY = dHit.y;
        foundC = dHit.c;
      }
      const allocs = d.rawAllocations?.[foundY] || d.allocations?.[foundY] || d.rawMonthlyAllocations || d.monthlyAllocations || [];
      mv[m] = round2(parseMoney(allocs[foundC] || 0) * pct);
    }
    if (hasNonZero(mv)) {
      divItems.push({
        key: `${prefix}:div:${idx}:${d.name || "div"}`,
        label: d.name || "Dividends as salary",
        depth: 2,
        monthlyValues: mv,
        totalValue: round2(sumArr(mv)),
        children: [],
      });
    }
  });
  const divMonthly = new Array(monthCount).fill(0);
  for (const di of divItems) {
    for (let m = 0; m < monthCount; m++) divMonthly[m] = round2(divMonthly[m] + di.monthlyValues[m]);
  }

  // Contractors + Job direct costs (when in Contractors mode)
  const contractorChildren = [];
  (keyData?.outgoings?.contractors || []).forEach((c, idx) => {
    let delPct = 1.0;
    if (c.deliveryPct !== undefined && String(c.deliveryPct).trim() !== "") {
      delPct = parseMoney(c.deliveryPct);
      if (String(c.deliveryPct).includes("%") || delPct > 1) delPct /= 100;
    }
    const pct = includeBoth ? 1 : isDel ? delPct : 1 - delPct;
    if (pct <= 0.001) return;
    const mv = new Array(monthCount).fill(0);
    for (let m = 0; m < monthCount; m++) {
      const currDate = monthDates[m];
      let foundY = yearIdx;
      let foundC = currDate.getMonth();
      const cHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
      if (cHit) {
        foundY = cHit.y;
        foundC = cHit.c;
      }
      const allocs = c.rawAllocations?.[foundY] || c.allocations?.[foundY] || c.rawMonthlyAllocations || c.monthlyAllocations || [];
      mv[m] = round2(parseMoney(allocs[foundC] || 0) * pct);
    }
    if (hasNonZero(mv)) {
      contractorChildren.push({
        key: `${prefix}:con:${idx}:${c.name}`,
        label: c.name,
        staffKind: "contractor",
        depth: 2,
        monthlyValues: mv,
        totalValue: round2(sumArr(mv)),
        children: [],
      });
    }
  });

  const dualFlagsSt = resolveScenarioDualFlags(scenariosConfig, keyData, !isIncomeMode);
  if ((isDel || includeBoth) && dualFlagsSt.useContr) {
    const allJobs = keyData?.jobs?.all || [...(keyData?.jobs?.confirmed || []), ...(keyData?.jobs?.pipeline || [])];
    const cfgDc = getEffectiveClientConfig(keyData, false);
    const effSpreadDc = scenariosConfig?.revenueSpreadMethod || cfgDc.revenueSpreadMethod;
    const dcJobMap = new Map();
    const nbDcMonthly = new Array(monthCount).fill(0);
    for (let m = 0; m < monthCount; m++) {
      const currDate = monthDates[m];
      const dcItems = DeepDiveEngine.getJobsForMonth(allJobs, currDate, "contractorCosts", isIncomeMode, isScenarioView, scenariosConfig, cfgDc.effectiveSplitEnabled, effSpreadDc, cfgDc.ccySep, dualFlagsSt);
      for (const j of dcItems) {
        const jobLabel = j.client ? `${j.client} – ${j.name}` : j.name;
        const breakdown = resolveJobDirectCostBreakdownForMonth_(j, currDate, Number(j.amount) || 0, false);
        for (const b of breakdown) {
          const key = `${j.jobKey || `${j.client}|${j.name}`}|${b.vendor}|${j.status || ""}`;
          let rec = dcJobMap.get(key);
          if (!rec) {
            rec = {
              label: jobLabel ? `${b.vendor} (${jobLabel})` : b.vendor,
              subLabel: j.status === "pipeline" ? `${j.likelihood || "50%"} likelihood` : undefined,
              jobTarget: j.jobTarget || null,
              monthlyValues: new Array(monthCount).fill(0),
            };
            dcJobMap.set(key, rec);
          } else if (!rec.jobTarget && j.jobTarget) {
            rec.jobTarget = j.jobTarget;
          }
          rec.monthlyValues[m] = round2(rec.monthlyValues[m] + (Number(b.amount) || 0));
        }
      }
      nbDcMonthly[m] = getNbDirectCostsForMonth(currDate, yearIdx, m, keyData, isIncomeMode, isScenarioView, scenariosConfig, "contractor");
    }
    let dcIdx = 0;
    dcJobMap.forEach((rec) => {
      if (hasNonZero(rec.monthlyValues)) {
        contractorChildren.push({
          key: `${prefix}:con_dc:${dcIdx++}:${rec.label}`,
          label: rec.label,
          subLabel: rec.subLabel,
          ...(rec.jobTarget ? { jobTarget: rec.jobTarget } : {}),
          depth: 2,
          monthlyValues: rec.monthlyValues,
          totalValue: round2(sumArr(rec.monthlyValues)),
          children: [],
        });
      }
    });
    if (hasNonZero(nbDcMonthly)) {
      contractorChildren.push({
        key: `${prefix}:con_nb_dc`,
        label: "New business to find",
        subLabel: "Direct costs",
        depth: 2,
        monthlyValues: nbDcMonthly,
        totalValue: round2(sumArr(nbDcMonthly)),
        children: [],
      });
    }
  }

  if (isScenarioView && !isRestricted && scenariosConfig?.scenarioMeta) {
    const sm = scenariosConfig.scenarioMeta;
    const limitM = Math.min(monthCount, 12);
    const conDeltaMap = new Map();
    const collectConArr = (arr) => {
      if (!Array.isArray(arr)) return;
      for (let m = 0; m < limitM; m++) {
        const monthMap = arr[m];
        if (!monthMap || typeof monthMap !== "object") continue;
        for (const [cName, dVal] of Object.entries(monthMap)) {
          const dNum = round2(Number(dVal) || 0);
          if (Math.abs(dNum) < 0.005) continue;
          const lcKey = String(cName || "").trim().toLowerCase();
          let entry = conDeltaMap.get(lcKey);
          if (!entry) {
            entry = { name: cName, monthly: new Array(monthCount).fill(0) };
            conDeltaMap.set(lcKey, entry);
          }
          entry.monthly[m] = round2(entry.monthly[m] + dNum);
        }
      }
    };
    if (includeBoth) {
      collectConArr(sm.commContractorByNameDel);
      collectConArr(sm.commContractorByNameNonDel);
    } else {
      collectConArr(isDel ? sm.commContractorByNameDel : sm.commContractorByNameNonDel);
    }

    conDeltaMap.forEach(({ name: cName, monthly }, lcKey) => {
      if (!hasNonZero(monthly)) return;
      const existingIdx = contractorChildren.findIndex(
        (ch) => !ch.jobTarget && String(ch.label || "").trim().toLowerCase() === lcKey
      );
      if (existingIdx !== -1) {
        const ch = contractorChildren[existingIdx];
        for (let m = 0; m < monthCount; m++) {
          ch.monthlyValues[m] = round2((Number(ch.monthlyValues[m]) || 0) + monthly[m]);
        }
        ch.totalValue = round2(sumArr(ch.monthlyValues));
        if (!hasNonZero(ch.monthlyValues)) {
          contractorChildren.splice(existingIdx, 1);
        }
      } else {
        contractorChildren.push({
          key: `${prefix}:con:scen_comm:${cName}`,
          label: cName,
          staffKind: "contractor",
          depth: 2,
          monthlyValues: monthly,
          totalValue: round2(sumArr(monthly)),
          children: [],
        });
      }
    });
  }

  const conMonthly = new Array(monthCount).fill(0);
  for (const ch of contractorChildren) {
    for (let m = 0; m < monthCount; m++) conMonthly[m] = round2(conMonthly[m] + ch.monthlyValues[m]);
  }

  // Making up CoS, Profit share & Profit share accrual release
  const ccySepStaff = keyData?.thousandsSeparator || null;
  const del111PctStaff = Number.isFinite(Number(keyData?.outgoingsMeta?.makingUpCosDeliveryPct))
    ? Number(keyData.outgoingsMeta.makingUpCosDeliveryPct)
    : 1;
  const cosShareStaff = includeBoth ? 1 : (isDel ? del111PctStaff : (1 - del111PctStaff));
  const cosMonthly = new Array(monthCount).fill(0);
  const psMonthly = new Array(monthCount).fill(0);
  const psReleaseMonthly = new Array(monthCount).fill(0);
  let manualAdjValues = isScenarioView && scenariosConfig?.scenarioMeta ? new Array(monthCount).fill(0) : null;

  for (let m = 0; m < monthCount; m++) {
    const currDate = monthDates[m];
    let foundYIdx = -1;
    let foundMIdx = -1;
    if (keyData?.outgoings?.headers) {
      const mHit = outgHeaderYmMap.get(`${currDate.getFullYear()}-${currDate.getMonth()}`);
      if (mHit) {
        foundYIdx = mHit.y - 1;
        foundMIdx = mHit.c;
      }
    } else if (yearIdx >= 1) {
      foundYIdx = yearIdx - 1;
      foundMIdx = m % 12;
    }

    if (foundYIdx !== -1 && foundMIdx !== -1) {
      if (isScenarioView && scenariosConfig?.scenarioMeta) {
        const sm = scenariosConfig.scenarioMeta;
        if (cosShareStaff > 0) {
          const mRaw = sm.mCos?.[foundMIdx] !== undefined
            ? sm.mCos[foundMIdx]
            : parseMoney(keyData?.outgoingsMeta?.makingUpCosBase?.[foundYIdx]?.[foundMIdx] || 0, ccySepStaff);
          cosMonthly[m] = round2(mRaw * cosShareStaff);
        }
        let ps = 0;
        if (isDel || includeBoth) {
          ps += sm.psDel?.[foundMIdx] !== undefined
            ? sm.psDel[foundMIdx]
            : parseMoney(keyData?.outgoingsMeta?.profitShareBaseDel?.[foundYIdx]?.[foundMIdx] || 0, ccySepStaff);
        }
        if (!isDel || includeBoth) {
          ps += sm.psNonDel?.[foundMIdx] !== undefined
            ? sm.psNonDel[foundMIdx]
            : parseMoney(keyData?.outgoingsMeta?.profitShareBaseNonDel?.[foundYIdx]?.[foundMIdx] || 0, ccySepStaff);
        }
        psMonthly[m] = round2(ps);
        if (manualAdjValues) {
          let adj = 0;
          if (isDel || includeBoth) adj += Number(sm.adjDelStaff?.[foundMIdx]) || 0;
          if (!isDel || includeBoth) adj += Number(sm.adjNonDelStaff?.[foundMIdx]) || 0;
          manualAdjValues[m] = round2(adj);
        }
      } else {
        if (cosShareStaff > 0 && keyData?.outgoingsMeta?.makingUpCosBase?.[foundYIdx]) {
          cosMonthly[m] = round2(parseMoney(keyData.outgoingsMeta.makingUpCosBase[foundYIdx][foundMIdx] || 0, ccySepStaff) * cosShareStaff);
        }
        let ps = 0;
        if ((isDel || includeBoth) && keyData?.outgoingsMeta?.profitShareBaseDel?.[foundYIdx]) {
          ps += parseMoney(keyData.outgoingsMeta.profitShareBaseDel[foundYIdx][foundMIdx] || 0, ccySepStaff);
        }
        if ((!isDel || includeBoth) && keyData?.outgoingsMeta?.profitShareBaseNonDel?.[foundYIdx]) {
          ps += parseMoney(keyData.outgoingsMeta.profitShareBaseNonDel[foundYIdx][foundMIdx] || 0, ccySepStaff);
        }
        psMonthly[m] = round2(ps);
      }

      let psRel = 0;
      if ((isDel || includeBoth) && keyData?.outgoingsMeta?.profitShareReleaseDel?.[foundYIdx]) {
        psRel += parseMoney(keyData.outgoingsMeta.profitShareReleaseDel[foundYIdx][foundMIdx] || 0, ccySepStaff);
      }
      if ((!isDel || includeBoth) && keyData?.outgoingsMeta?.profitShareReleaseNonDel?.[foundYIdx]) {
        psRel += parseMoney(keyData.outgoingsMeta.profitShareReleaseNonDel[foundYIdx][foundMIdx] || 0, ccySepStaff);
      }
      psReleaseMonthly[m] = round2(-psRel);
    }
  }

  const nodes = [];
  if (hasNonZero(salMonthly) || salaryChildren.length > 0) {
    nodes.push({
      key: `${prefix}:salaries`,
      label: "Salaries",
      depth: 1,
      monthlyValues: salMonthly,
      totalValue: round2(sumArr(salMonthly)),
      children: salaryChildren,
    });
  }
  if (hasNonZero(divMonthly)) {
    nodes.push({
      key: `${prefix}:dividends`,
      label: "Dividends as salary",
      depth: 1,
      monthlyValues: divMonthly,
      totalValue: round2(sumArr(divMonthly)),
      children: divItems.length > 1 ? divItems : [],
    });
  }
  if (hasNonZero(conMonthly) || contractorChildren.length > 0) {
    nodes.push({
      key: `${prefix}:contractors`,
      label: "Contractors",
      depth: 1,
      monthlyValues: conMonthly,
      totalValue: round2(sumArr(conMonthly)),
      children: contractorChildren,
    });
  }
  if (hasNonZero(cosMonthly)) {
    nodes.push({
      key: `${prefix}:makingUpCos`,
      label: "Making up CoS",
      depth: 1,
      monthlyValues: cosMonthly,
      totalValue: round2(sumArr(cosMonthly)),
      children: [],
    });
  }
  if (hasNonZero(psMonthly)) {
    nodes.push({
      key: `${prefix}:profitShare`,
      label: "Profit share",
      depth: 1,
      monthlyValues: psMonthly,
      totalValue: round2(sumArr(psMonthly)),
      children: [],
    });
  }
  if (hasNonZero(psReleaseMonthly)) {
    nodes.push({
      key: `${prefix}:profitShareRelease`,
      label: "Profit share accrual release",
      depth: 1,
      monthlyValues: psReleaseMonthly,
      totalValue: round2(sumArr(psReleaseMonthly)),
      children: [],
    });
  }

  appendMonthlyAdjustmentNodes({
    nodes,
    prefix,
    monthCount,
    parentMonthlyValues,
    parentTotalValue,
    manualAdjValues,
    isScenarioView,
    hasScenarioMeta: Boolean(scenariosConfig?.scenarioMeta),
  });

  return nodes;
}

/**
 * Builds Level 1 / 2 / 3 expansion nodes for FY, YTD, and Scenarios P&L tables.
 */
export function buildPerformanceExpansionNodes({
  expType = undefined,
  groupBy = null,
  headerMonths = [],
  parentMonthlyValues = [],
  parentTotalValue = 0,
  yearIdx = 1,
  keyData = undefined,
  isIncomeMode = false,
  directCostsMode = null,
  isRestricted = false,
  isScenarioView = false,
  scenariosConfig = null,
  nbMonthlyValues = null,
  confMonthlyValues = null,
  pipeMonthlyValues = null,
} = {}) {
  if (!keyData || yearIdx === 0 || !expType || !Array.isArray(headerMonths) || headerMonths.length === 0) {
    return [];
  }

  const resolvedGroupBy = groupBy || getDefaultGroupByForExpansion(expType);
  const monthDates = resolveMonthDates(headerMonths, yearIdx);
  const monthCount = monthDates.length;
  const cfg = getEffectiveClientConfig(keyData, isIncomeMode);
  const ccySep = cfg.ccySep;
  const effectiveSpreadMethod = scenariosConfig?.revenueSpreadMethod || cfg.revenueSpreadMethod;
  const effectiveDcMode = directCostsMode || cfg.directCostsMode;
  const configuredPls = keyData?.formOptions?.productLines || keyData?.productLines || [];
  const allJobs = keyData?.jobs?.all || [
    ...(keyData?.jobs?.confirmed || []),
    ...(keyData?.jobs?.pipeline || []),
  ];
  const prefix = `${expType}`;

  if (expType === "confRev" || expType === "pipeRev") {
    const monthlyJobLists = monthDates.map((d) =>
      DeepDiveEngine.getJobsForMonth(
        allJobs,
        d,
        expType,
        cfg.effectiveIncomeMode,
        isScenarioView,
        scenariosConfig,
        cfg.effectiveSplitEnabled,
        effectiveSpreadMethod,
        ccySep,
        keyData
      )
    );
    const nodes = buildGroupedJobNodes({
      prefix: `${prefix}:${resolvedGroupBy}`,
      monthCount,
      monthlyJobLists,
      groupBy: resolvedGroupBy,
      configuredProductLines: configuredPls,
    });
    const manualAdj =
      expType === "confRev" && isScenarioView && scenariosConfig?.scenarioMeta?.adjRev
        ? scenariosConfig.scenarioMeta.adjRev.slice(0, monthCount).map((v) => Number(v) || 0)
        : null;
    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues,
      parentTotalValue,
      manualAdjValues: manualAdj,
      isScenarioView,
      hasScenarioMeta: Boolean(scenariosConfig?.scenarioMeta),
    });
    return nodes;
  }

  if (expType === "totalRev" || expType === "totalRevSummary") {
    const confLists = monthDates.map((d) =>
      DeepDiveEngine.getJobsForMonth(
        allJobs,
        d,
        "confRev",
        cfg.effectiveIncomeMode,
        isScenarioView,
        scenariosConfig,
        cfg.effectiveSplitEnabled,
        effectiveSpreadMethod,
        ccySep,
        keyData
      )
    );
    const pipeLists = monthDates.map((d) =>
      DeepDiveEngine.getJobsForMonth(
        allJobs,
        d,
        "pipeRev",
        cfg.effectiveIncomeMode,
        isScenarioView,
        scenariosConfig,
        cfg.effectiveSplitEnabled,
        effectiveSpreadMethod,
        ccySep,
        keyData
      )
    );

    const nbClean = Array.isArray(nbMonthlyValues)
      ? nbMonthlyValues.slice(0, monthCount).map((v) => round2(parseMoney(v, ccySep)))
      : new Array(monthCount).fill(0);
    const manualAdj =
      isScenarioView && scenariosConfig?.scenarioMeta?.adjRev
        ? scenariosConfig.scenarioMeta.adjRev.slice(0, monthCount).map((v) => Number(v) || 0)
        : null;

    if (resolvedGroupBy === "line") {
      const nodes = [];
      const confParent = Array.isArray(confMonthlyValues)
        ? confMonthlyValues.slice(0, monthCount).map((v) => round2(parseMoney(v, ccySep)))
        : confLists.map((l) => round2(l.reduce((s, x) => s + (Number(x.amount) || 0), 0)));
      const pipeParent = Array.isArray(pipeMonthlyValues)
        ? pipeMonthlyValues.slice(0, monthCount).map((v) => round2(parseMoney(v, ccySep)))
        : pipeLists.map((l) => round2(l.reduce((s, x) => s + (Number(x.amount) || 0), 0)));

      if (hasNonZero(confParent) || confLists.some((l) => l.length > 0)) {
        const confChildren = buildGroupedJobNodes({
          prefix: `${prefix}:line:conf`,
          monthCount,
          monthlyJobLists: confLists,
          groupBy: "client",
          configuredProductLines: configuredPls,
        }).map((n) => ({ ...n, depth: 2, children: [] }));
        nodes.push({
          key: `${prefix}:line:confRev`,
          label: cfg.effectiveIncomeMode ? "Confirmed income" : "Confirmed revenue",
          depth: 1,
          monthlyValues: confParent,
          totalValue: round2(sumArr(confParent)),
          children: confChildren,
        });
      }
      if (hasNonZero(pipeParent) || pipeLists.some((l) => l.length > 0)) {
        const pipeChildren = buildGroupedJobNodes({
          prefix: `${prefix}:line:pipe`,
          monthCount,
          monthlyJobLists: pipeLists,
          groupBy: "client",
          configuredProductLines: configuredPls,
        }).map((n) => ({ ...n, depth: 2, children: [] }));
        nodes.push({
          key: `${prefix}:line:pipeRev`,
          label: cfg.effectiveIncomeMode ? "Pipeline income" : "Pipeline revenue",
          depth: 1,
          monthlyValues: pipeParent,
          totalValue: round2(sumArr(pipeParent)),
          children: pipeChildren,
        });
      }
      if (hasNonZero(nbClean)) {
        nodes.push({
          key: `${prefix}:line:nbToFind`,
          label: "New business to find",
          depth: 1,
          monthlyValues: nbClean,
          totalValue: round2(sumArr(nbClean)),
          children: [],
        });
      }
      appendMonthlyAdjustmentNodes({
        nodes,
        prefix,
        monthCount,
        parentMonthlyValues,
        parentTotalValue,
        manualAdjValues: manualAdj,
        isScenarioView,
        hasScenarioMeta: Boolean(scenariosConfig?.scenarioMeta),
      });
      return nodes;
    }

    const combinedLists = monthDates.map((_, m) => [...confLists[m], ...pipeLists[m]]);
    const extraJobSeries = hasNonZero(nbClean)
      ? [{ key: `${prefix}:nbToFind`, label: "New business to find", monthlyValues: nbClean, totalValue: round2(sumArr(nbClean)) }]
      : [];
    const nodes = buildGroupedJobNodes({
      prefix: `${prefix}:${resolvedGroupBy}`,
      monthCount,
      monthlyJobLists: combinedLists,
      groupBy: resolvedGroupBy,
      configuredProductLines: configuredPls,
      extraJobSeries,
      isPipelineMixed: true,
    });
    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues,
      parentTotalValue,
      manualAdjValues: manualAdj,
      isScenarioView,
      hasScenarioMeta: Boolean(scenariosConfig?.scenarioMeta),
    });
    return nodes;
  }

  if (expType === "dirCosts") {
    const dualFlagsDc = resolveScenarioDualFlags(scenariosConfig, keyData, !cfg.effectiveIncomeMode);
    const monthlyJobLists = monthDates.map((d) =>
      DeepDiveEngine.getJobsForMonth(allJobs, d, dualFlagsDc.isWave10 ? "passthroughCosts" : "dirCosts", cfg.effectiveIncomeMode, isScenarioView, scenariosConfig, cfg.effectiveSplitEnabled, effectiveSpreadMethod, ccySep, dualFlagsDc)
    );
    const nbDcArr = monthDates.map((d, m) =>
      getNbDirectCostsForMonth(d, yearIdx, m, keyData, cfg.effectiveIncomeMode, isScenarioView, scenariosConfig, dualFlagsDc.isWave10 ? "passthrough" : "all")
    );
    const extraJobSeries = hasNonZero(nbDcArr) ? [{ key: `${prefix}:nbDirCosts`, label: "New business to find", subLabel: (dualFlagsDc.isWave10 || effectiveDcMode === "Pass-through") ? "Pass-through costs" : "Direct costs", monthlyValues: nbDcArr, totalValue: round2(sumArr(nbDcArr)) }] : [];
    const nodes = buildGroupedJobNodes({ prefix: `${prefix}:${resolvedGroupBy}`, monthCount, monthlyJobLists, groupBy: resolvedGroupBy, configuredProductLines: configuredPls, extraJobSeries, isPipelineMixed: true });
    const manualPtAdj = isScenarioView && Array.isArray(scenariosConfig?.scenarioMeta?.adjPassthrough) ? scenariosConfig.scenarioMeta.adjPassthrough.slice(0, monthCount).map((v) => Number(v) || 0) : null;
    appendMonthlyAdjustmentNodes({ nodes, prefix, monthCount, parentMonthlyValues, parentTotalValue, manualAdjValues: manualPtAdj, isScenarioView, hasScenarioMeta: Boolean(scenariosConfig?.scenarioMeta) });
    return nodes;
  }

  if (expType === "staffDel" || expType === "staffNonDel" || expType === "staffCombined") {
    return buildStaffNodes({
      prefix,
      isDel: expType === "staffDel",
      includeBoth: expType === "staffCombined",
      monthDates,
      yearIdx,
      keyData,
      isIncomeMode: cfg.effectiveIncomeMode,
      directCostsMode: effectiveDcMode,
      isRestricted,
      isScenarioView,
      scenariosConfig,
      parentMonthlyValues,
      parentTotalValue,
    });
  }

  if (expType === "expDel" || expType === "expNonDel" || expType === "expCombined") {
    return buildExpenseCategoryAndSupplierNodes({
      prefix,
      isDel: expType === "expDel",
      includeAllDelivery: expType === "expCombined",
      monthDates,
      yearIdx,
      keyData,
      isIncomeMode: cfg.effectiveIncomeMode,
      directCostsMode: effectiveDcMode,
      isScenarioView,
      scenariosConfig,
      parentMonthlyValues,
      parentTotalValue,
    });
  }

  return [];
}

/**
 * Buckets 12-month expansion nodes into Quarters (Q1–Q4) or Halves (H1–H2).
 */
export function bucketExpansionNodesByPeriods(nodes = [], periods = []) {
  if (!Array.isArray(nodes) || !Array.isArray(periods) || periods.length === 0) return [];
  const sumVecByPeriods = (vec) =>
    periods.map((p) => {
      let s = 0;
      for (let m = p.startIdx; m <= p.endIdx; m++) {
        s += Number(vec?.[m]) || 0;
      }
      return round2(s);
    });
  const out = [];
  for (const node of nodes) {
    const periodValues = sumVecByPeriods(node.monthlyValues);
    const bucketedChildren = node.children?.length
      ? bucketExpansionNodesByPeriods(node.children, periods)
      : [];
    if (!hasNonZero(periodValues) && bucketedChildren.length === 0) continue;
    const nextNode = {
      ...node,
      monthlyValues: periodValues,
      totalValue: round2(sumArr(periodValues)),
      children: bucketedChildren,
    };
    if (node.phasingExplain) {
      nextNode.phasingExplain = {
        ...node.phasingExplain,
        monthlyRecognised: sumVecByPeriods(node.phasingExplain.monthlyRecognised),
        monthlyBaseline: sumVecByPeriods(node.phasingExplain.monthlyBaseline),
      };
    }
    if (node.commissionTopPopoverMeta) {
      nextNode.commissionTopPopoverMeta = {
        ...node.commissionTopPopoverMeta,
        jobSeries: (node.commissionTopPopoverMeta.jobSeries || []).map((js) => ({
          ...js,
          monthlyRecognised: sumVecByPeriods(js.monthlyRecognised),
          monthlyBaseline: sumVecByPeriods(js.monthlyBaseline),
          monthlyPhasing: sumVecByPeriods(js.monthlyPhasing),
        })),
        monthlyBaselineTotal: sumVecByPeriods(node.commissionTopPopoverMeta.monthlyBaselineTotal),
        monthlyPhasingTotal: sumVecByPeriods(node.commissionTopPopoverMeta.monthlyPhasingTotal),
        monthlyEmpTotal: sumVecByPeriods(node.commissionTopPopoverMeta.monthlyEmpTotal),
      };
    }
    out.push(nextNode);
  }
  return out;
}

/**
 * Builds Quarters / Halves expansion nodes for `totalRev`, `totalCos`, `totalOverheads`.
 */
export function buildSummarySectionExpansionNodes({
  summaryKey,
  groupBy = null,
  periods = [],
  headerMonths = [],
  yearIdx = 1,
  keyData,
  isIncomeMode = false,
  directCostsMode = null,
  isRestricted = false,
  subRows = [],
  parentPeriodValues = [],
}) {
  if (!keyData || yearIdx === 0 || !Array.isArray(periods) || periods.length === 0) return [];
  if ((summaryKey === "totalCos" || summaryKey === "totalOverheads") && isRestricted) {
    return [];
  }

  const resolvedGroupBy = groupBy || getDefaultGroupByForExpansion(summaryKey === "totalRev" ? "totalRevSummary" : summaryKey);

  const getRowMonthly = (r) =>
    headerMonths.map((_, m) => {
      if (typeof r?.monthlyMath?.[m] === "number" && Number.isFinite(r.monthlyMath[m])) return r.monthlyMath[m];
      return parseMoney(r?.monthlyValues?.[m]);
    });

  if (summaryKey === "totalRev") {
    const confRow = subRows.find((r) => String(r?.label || "").toLowerCase().includes("confirmed"));
    const pipeRow = subRows.find((r) => String(r?.label || "").toLowerCase().includes("pipeline"));
    const nbRow = subRows.find((r) => String(r?.label || "").toLowerCase().includes("new business"));
    const confM = confRow ? getRowMonthly(confRow) : new Array(headerMonths.length).fill(0);
    const pipeM = pipeRow ? getRowMonthly(pipeRow) : new Array(headerMonths.length).fill(0);
    const nbM = nbRow ? getRowMonthly(nbRow) : new Array(headerMonths.length).fill(0);
    const parent12 = headerMonths.map((_, m) => round2(confM[m] + pipeM[m] + nbM[m]));

    const monthlyNodes = buildPerformanceExpansionNodes({
      expType: "totalRevSummary",
      groupBy: resolvedGroupBy,
      headerMonths,
      parentMonthlyValues: parent12,
      parentTotalValue: sumArr(parent12),
      yearIdx,
      keyData,
      isIncomeMode,
      directCostsMode,
      isRestricted,
      nbMonthlyValues: nbM,
      confMonthlyValues: confM,
      pipeMonthlyValues: pipeM,
    });
    return bucketExpansionNodesByPeriods(monthlyNodes, periods);
  }

  if (summaryKey === "totalCos" || summaryKey === "totalOverheads") {
    const nodes = [];
    for (const sr of subRows) {
      const mVals = getRowMonthly(sr);
      const expType = getPerformanceRowExpansionType(sr.label, { isRestricted });
      const childrenMonthly = expType
        ? buildPerformanceExpansionNodes({
            expType,
            groupBy: "client",
            headerMonths,
            parentMonthlyValues: mVals,
            parentTotalValue: sumArr(mVals),
            yearIdx,
            keyData,
            isIncomeMode,
            directCostsMode,
            isRestricted,
          })
        : [];
      const bucketed = bucketExpansionNodesByPeriods(
        [{ key: `sum:${summaryKey}:${sr.label}`, label: sr.label, depth: 1, monthlyValues: mVals, children: childrenMonthly.map((c) => shiftDepth(c, 1)) }],
        periods
      );
      if (bucketed.length > 0) nodes.push(bucketed[0]);
    }
    return nodes;
  }

  return [];
}

function shiftDepth(node, delta) {
  return {
    ...node,
    depth: (node.depth || 1) + delta,
    children: Array.isArray(node.children) ? node.children.map((c) => shiftDepth(c, delta)) : [],
  };
}

/**
 * Builds 12-month + Total expansion nodes for BudgetView from `data.breakdown`.
 */
export function buildBudgetExpansionNodes({
  ddType = undefined,
  selectedYearIdx = 0,
  parentMonthlyValues = [],
  parentTotalValue = 0,
  breakdown = null,
  isRestricted = false,
} = {}) {
  if (!breakdown || !ddType) return [];
  const monthCount = 12;
  const startM = Math.max(0, Number(selectedYearIdx) || 0) * 12;
  const clamp01 = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
  };
  const slice12 = (arr) =>
    Array.from({ length: monthCount }, (_, m) => {
      const n = Number(arr?.[startM + m]);
      return Number.isFinite(n) ? n : 0;
    });
  const useGpMethod = breakdown?.useGpMethod !== false;
  const prefix = `bud:${ddType}`;

  if (ddType === "staffDel" || ddType === "staffNonDel") {
    if (isRestricted) return [];
    const isDel = ddType === "staffDel";
    const pctFor = (delPct) => {
      if (!useGpMethod) return isDel ? 0 : 1;
      const p = clamp01(delPct);
      return isDel ? p : 1 - p;
    };

    const salChildren = (breakdown.salaries || [])
      .map((s, idx) => {
        const pct = pctFor(s?.delPct ?? 0);
        const mv = slice12(s?.months).map((v) => round2(v * pct));
        return {
          key: `${prefix}:sal:${idx}:${s?.name || "emp"}`,
          label: String(s?.name || "").trim() || "Unnamed employee",
          depth: 2,
          monthlyValues: mv,
          totalValue: round2(sumArr(mv)),
          children: [],
        };
      })
      .filter((x) => hasNonZero(x.monthlyValues))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));

    const salMonthly = Array.from({ length: monthCount }, (_, m) =>
      round2(salChildren.reduce((s, c) => s + c.monthlyValues[m], 0))
    );

    let eaMonthly = new Array(monthCount).fill(0);
    if (breakdown.employmentAllowance) {
      eaMonthly =
        !useGpMethod && !isDel
          ? Array.from({ length: monthCount }, (_, m) =>
              -round2(slice12(breakdown.employmentAllowance.del)[m] + slice12(breakdown.employmentAllowance.nonDel)[m])
            )
          : slice12(isDel ? breakdown.employmentAllowance.del : breakdown.employmentAllowance.nonDel).map(
              (v) => -round2(v)
            );
    }

    let divMonthly = new Array(monthCount).fill(0);
    if (breakdown.dividends) {
      const divPct = pctFor(breakdown.dividends.delPct ?? 0.5);
      divMonthly = slice12(breakdown.dividends.months).map((v) => round2(v * divPct));
    }

    const conChildren = (breakdown.contractors || [])
      .map((c, idx) => {
        const pct = pctFor(c?.delPct ?? 1);
        const mv = slice12(c?.months).map((v) => round2(v * pct));
        return {
          key: `${prefix}:con:${idx}:${c?.name || "con"}`,
          label: String(c?.name || "").trim() || "Unnamed contractor",
          depth: 2,
          monthlyValues: mv,
          totalValue: round2(sumArr(mv)),
          children: [],
        };
      })
      .filter((x) => hasNonZero(x.monthlyValues))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));

    if (
      ((isDel && useGpMethod) ||
        (!isDel && !useGpMethod && !breakdown.isIncomeMode && breakdown.directCostsMode === "Contractors" && breakdown.wave9FormulaV2 !== false)) &&
      Array.isArray(breakdown.directCosts)
    ) {
      breakdown.directCosts.forEach((dc, idx) => {
        const mv = slice12(dc?.months).map((v) => round2(v));
        if (hasNonZero(mv)) {
          conChildren.push({
            key: `${prefix}:con_dc:${idx}:${dc?.name || "dc"}`,
            label: String(dc?.name || "").trim() || "Other direct costs",
            subLabel: dc?.detail || undefined,
            depth: 2,
            monthlyValues: mv,
            totalValue: round2(sumArr(mv)),
            children: [],
          });
        }
      });
    }

    const conMonthly = Array.from({ length: monthCount }, (_, m) =>
      round2(conChildren.reduce((s, c) => s + c.monthlyValues[m], 0))
    );

    let cosMonthly = new Array(monthCount).fill(0);
    if (breakdown.makingUpCos) {
      const cosPct = pctFor(breakdown.makingUpCos.delPct ?? 1);
      cosMonthly = slice12(breakdown.makingUpCos.months).map((v) => round2(v * cosPct));
    }

    let psMonthly = new Array(monthCount).fill(0);
    if (breakdown.profitShare) {
      psMonthly = !useGpMethod && !isDel
        ? Array.from({ length: monthCount }, (_, m) => round2(slice12(breakdown.profitShare.del)[m] + slice12(breakdown.profitShare.nonDel)[m]))
        : slice12(isDel ? breakdown.profitShare.del : breakdown.profitShare.nonDel).map((v) => round2(v));
    }

    const nodes = [];
    if (hasNonZero(salMonthly)) {
      nodes.push({ key: `${prefix}:salaries`, label: "Salaries", depth: 1, monthlyValues: salMonthly, totalValue: round2(sumArr(salMonthly)), children: salChildren });
    }
    if (hasNonZero(eaMonthly)) {
      nodes.push({ key: `${prefix}:employmentAllowance`, label: "Employment allowance", depth: 1, monthlyValues: eaMonthly, totalValue: round2(sumArr(eaMonthly)), children: [] });
    }
    if (hasNonZero(divMonthly)) {
      nodes.push({ key: `${prefix}:dividends`, label: "Dividends as salary", depth: 1, monthlyValues: divMonthly, totalValue: round2(sumArr(divMonthly)), children: [] });
    }
    if (hasNonZero(conMonthly)) {
      nodes.push({ key: `${prefix}:contractors`, label: "Contractors", depth: 1, monthlyValues: conMonthly, totalValue: round2(sumArr(conMonthly)), children: conChildren });
    }
    if (hasNonZero(cosMonthly)) {
      nodes.push({ key: `${prefix}:makingUpCos`, label: "Making up CoS", depth: 1, monthlyValues: cosMonthly, totalValue: round2(sumArr(cosMonthly)), children: [] });
    }
    if (hasNonZero(psMonthly)) {
      nodes.push({ key: `${prefix}:profitShare`, label: "Profit share", depth: 1, monthlyValues: psMonthly, totalValue: round2(sumArr(psMonthly)), children: [] });
    }

    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues,
      parentTotalValue,
    });
    return nodes;
  }

  if (ddType === "expDel" || ddType === "expNonDel") {
    const isDel = ddType === "expDel";
    const pctFor = (delPct) => {
      if (!useGpMethod) return isDel ? 0 : 1;
      const p = clamp01(delPct);
      return isDel ? p : 1 - p;
    };

    const nodes = (breakdown.expenses || [])
      .map((e, idx) => {
        const mv =
          Array.isArray(e?.del) && Array.isArray(e?.nonDel)
            ? (!useGpMethod && !isDel
                ? slice12(e?.months).map((v) => round2(v))
                : useGpMethod
                  ? slice12(isDel ? e.del : e.nonDel).map((v) => round2(v))
                  : new Array(monthCount).fill(0))
            : slice12(e?.months).map((v) => round2(v * pctFor(e?.delPct ?? 0)));
        return {
          key: `${prefix}:exp:${idx}:${e?.name || "exp"}`,
          label: String(e?.name || "").trim() || "Unnamed expense",
          depth: 1,
          monthlyValues: mv,
          totalValue: round2(sumArr(mv)),
          children: [],
        };
      })
      .filter((x) => hasNonZero(x.monthlyValues));

    if (!useGpMethod && !isDel && !breakdown.isIncomeMode && breakdown.directCostsMode !== "Contractors" && Array.isArray(breakdown.directCosts)) {
      breakdown.directCosts.forEach((dc, idx) => {
        const mv = slice12(dc?.months).map((v) => round2(v));
        if (hasNonZero(mv)) {
          nodes.push({
            key: `${prefix}:exp_dc:${idx}:${dc?.name || "dc"}`,
            label: String(dc?.name || "").trim() || "Other direct costs",
            subLabel: dc?.detail || undefined,
            depth: 1,
            monthlyValues: mv,
            totalValue: round2(sumArr(mv)),
            children: [],
          });
        }
      });
    }

    nodes.sort((a, b) =>
    compareBreakdownLabelsAlphaWithSystemLast(a.label, b.label, {
      aIsSystem: Boolean(/** @type {any} */ (a).isAdjustment),
      bIsSystem: Boolean(/** @type {any} */ (b).isAdjustment),
    })
  );
    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues,
      parentTotalValue,
    });
    return nodes;
  }

  return [];
}

/**
 * Aligns Actual and Budget trees by normalized label for BudgetVarianceView across month / ytd / fy.
 */
export function buildBudgetVarianceExpansionNodes({
  metricKey = undefined,
  groupBy = null,
  viewMode = "ytd",
  limit = 12,
  selectedMonthIdx = 0,
  selectedYearIdx = 0,
  headerMonths = [],
  actParentMonthly = [],
  budParentMonthly = [],
  actConfMonthly = [],
  actPipeMonthly = [],
  actNbMonthly = [],
  budConfMonthly = [],
  budPipeMonthly = [],
  budNbMonthly = [],
  keyData = undefined,
  budgetBreakdown = null,
  isIncomeMode = false,
  directCostsMode = "Contractors",
  isRestricted = false,
} = {}) {
  const resolvedGroupBy = groupBy || getDefaultGroupByForExpansion(metricKey);
  const fullMonthCount = Math.max(12, headerMonths.length || 12);
  const fullHeaders = Array.from({ length: fullMonthCount }, (_, m) => headerMonths[m] || `M${m + 1}`);
  const toViewSlice = (arr12) => {
    if (viewMode === "month") return [round2(Number(arr12?.[selectedMonthIdx]) || 0)];
    return Array.from({ length: limit }, (_, m) => round2(Number(arr12?.[m]) || 0));
  };
  const sumPeriodSlice = (arr12) => {
    if (viewMode === "month") return round2(Number(arr12?.[selectedMonthIdx]) || 0);
    let s = 0;
    for (let m = 0; m < limit; m++) s += Number(arr12?.[m]) || 0;
    return round2(s);
  };

  const isNoGp = Boolean(
    budgetBreakdown?.useGpMethod === false ||
    keyData?.outgoingsMeta?.useGrossProfitMethod === false ||
    String(keyData?.outgoingsMeta?.useGrossProfitMethod || "").trim().toLowerCase() === "no"
  );
  const actExpTypeMap = {
    conf: "confRev",
    pipe: "pipeRev",
    totalRev: "totalRevSummary",
    dirCosts: "dirCosts",
    staffDel: "staffDel",
    staffNonDel: isNoGp ? "staffCombined" : "staffNonDel",
    expDel: "expDel",
    expNonDel: isNoGp ? "expCombined" : "expNonDel",
  };
  const expType = actExpTypeMap[metricKey];
  if (!expType) return [];
  if ((metricKey === "staffDel" || metricKey === "staffNonDel") && isRestricted) return [];

  const actYearIdx = selectedYearIdx + 1; // performanceData year 0 = hist, year 1.. = bud 0..
  const actNodes12 = keyData
    ? buildPerformanceExpansionNodes({
        expType,
        groupBy: resolvedGroupBy,
        headerMonths: fullHeaders,
        parentMonthlyValues: actParentMonthly,
        parentTotalValue: sumArr(actParentMonthly),
        yearIdx: actYearIdx,
        keyData,
        isIncomeMode,
        directCostsMode,
        isRestricted,
        nbMonthlyValues: actNbMonthly,
        confMonthlyValues: actConfMonthly,
        pipeMonthlyValues: actPipeMonthly,
      })
    : [];

  const isCost = ["dirCosts", "staffDel", "staffNonDel", "expDel", "expNonDel"].includes(metricKey);

  // Revenue / Direct costs: Actual breakdown, plus Budget matching when totalRev grouped by line
  if (metricKey === "conf" || metricKey === "pipe" || metricKey === "totalRev" || metricKey === "dirCosts") {
    const budLineMap = new Map();
    if (metricKey === "totalRev" && resolvedGroupBy === "line") {
      budLineMap.set(normNameKey(isIncomeMode ? "Confirmed income" : "Confirmed revenue"), budConfMonthly);
      budLineMap.set(normNameKey(isIncomeMode ? "Pipeline income" : "Pipeline revenue"), budPipeMonthly);
      budLineMap.set(normNameKey("New business to find"), budNbMonthly);
    }

    const mapActualOnlyNode = (node) => {
      const actSlice = toViewSlice(node.monthlyValues);
      const actTotal = sumPeriodSlice(node.monthlyValues);
      const budArr = node.depth === 1 ? budLineMap.get(normNameKey(node.label)) : null;
      const budSlice = budArr ? toViewSlice(budArr) : null;
      const budTotal = budArr ? sumPeriodSlice(budArr) : null;
      const children = (node.children || []).map(mapActualOnlyNode).filter((c) => hasNonZero(c.actMonthlyValues) || Math.abs(c.actTotal) >= 0.005);
      return {
        key: node.key,
        label: node.label,
        subLabel: node.subLabel,
        depth: node.depth,
        isAdjustment: Boolean(node.isAdjustment),
        actMonthlyValues: actSlice,
        budMonthlyValues: budSlice,
        actTotal,
        budTotal,
        isCost,
        hideVariance: true,
        ...(node.jobTarget ? { jobTarget: node.jobTarget } : {}),
        children,
      };
    };

    return actNodes12
      .map(mapActualOnlyNode)
      .filter((n) => hasNonZero(n.actMonthlyValues) || Math.abs(n.actTotal) >= 0.005 || (n.budTotal !== null && Math.abs(n.budTotal) >= 0.005) || n.children.length > 0);
  }

  // Staff & Expenses: merge Actual + Budget trees by normalized label
  const rawBudNodes12 = budgetBreakdown
    ? buildBudgetExpansionNodes({
        ddType: metricKey,
        selectedYearIdx,
        parentMonthlyValues: budParentMonthly,
        parentTotalValue: sumArr(budParentMonthly),
        breakdown: budgetBreakdown,
        isRestricted,
      })
    : [];

  const foldMakingUpCosIntoContractors = (nodesList = [], keyPrefix = "bv") => {
    if (!Array.isArray(nodesList) || nodesList.length === 0) return [];
    const cosKey = normNameKey("Making up CoS");
    const conKey = normNameKey("Contractors");
    const cosIdx = nodesList.findIndex((n) => normNameKey(n?.label) === cosKey);
    if (cosIdx === -1) return nodesList;

    const cosNode = nodesList[cosIdx];
    const rest = nodesList.filter((_, idx) => idx !== cosIdx);
    const cosMonthlyCopy = Array.from({ length: fullMonthCount }, (_, m) => round2(Number(cosNode?.monthlyValues?.[m]) || 0));
    const cosChild = {
      ...cosNode,
      key: `${keyPrefix}:con:making_up_cos`,
      depth: 2,
      isMakingUpCos: true,
      monthlyValues: cosMonthlyCopy,
      totalValue: round2(sumArr(cosMonthlyCopy)),
      children: [],
    };

    const conIdx = rest.findIndex((n) => normNameKey(n?.label) === conKey);
    if (conIdx !== -1) {
      const conNode = rest[conIdx];
      const nextMonthly = Array.from({ length: fullMonthCount }, (_, m) =>
        round2((Number(conNode?.monthlyValues?.[m]) || 0) + (cosMonthlyCopy[m] || 0))
      );
      rest[conIdx] = {
        ...conNode,
        monthlyValues: nextMonthly,
        totalValue: round2(sumArr(nextMonthly)),
        children: [...(conNode.children || []), cosChild],
      };
    } else {
      rest.push({
        key: `${keyPrefix}:contractors`,
        label: "Contractors",
        depth: 1,
        monthlyValues: cosMonthlyCopy,
        totalValue: round2(sumArr(cosMonthlyCopy)),
        children: [cosChild],
      });
    }
    return rest;
  };

  const isStaffMetric = metricKey === "staffDel" || metricKey === "staffNonDel";
  const effectiveActNodes12 = isStaffMetric ? foldMakingUpCosIntoContractors(actNodes12, `act:${metricKey}`) : actNodes12;
  const budNodes12 = isStaffMetric ? foldMakingUpCosIntoContractors(rawBudNodes12, `bud:${metricKey}`) : rawBudNodes12;

  const mergeTrees = (actList = [], budList = [], depth = 1, keyPrefix = "bv") => {
    const mergedMap = new Map();

    const ensureEntry = (rawLabel, isAdj = false, isMakingUpCos = false) => {
      const nk = normNameKey(rawLabel);
      let entry = mergedMap.get(nk);
      if (!entry) {
        entry = {
          key: `${keyPrefix}:d${depth}:${nk}`,
          label: rawLabel,
          subLabel: undefined,
          tooltip: undefined,
          depth,
          isAdjustment: isAdj,
          isMakingUpCos: Boolean(isMakingUpCos),
          actMonthly12: new Array(fullMonthCount).fill(0),
          budMonthly12: new Array(fullMonthCount).fill(0),
          actChildren: [],
          budChildren: [],
          hasActualNode: false,
          hasBudgetNode: false,
          commissionTopPopoverMeta: null,
          jobTarget: null,
        };
        mergedMap.set(nk, entry);
      }
      return entry;
    };

    for (const a of actList) {
      const e = ensureEntry(a.label, Boolean(a.isAdjustment), Boolean(a.isMakingUpCos));
      e.hasActualNode = true;
      if (a.isMakingUpCos) e.isMakingUpCos = true;
      if (a.subLabel) e.subLabel = a.subLabel;
      if (a.tooltip && !e.tooltip) e.tooltip = a.tooltip;
      if (a.jobTarget && !e.jobTarget) e.jobTarget = a.jobTarget;
      if (a.commissionTopPopoverMeta && !e.commissionTopPopoverMeta) {
        e.commissionTopPopoverMeta = a.commissionTopPopoverMeta;
      }
      for (let m = 0; m < fullMonthCount; m++) {
        e.actMonthly12[m] = round2(e.actMonthly12[m] + (Number(a.monthlyValues?.[m]) || 0));
      }
      if (a.children?.length) e.actChildren.push(...a.children);
    }

    for (const b of budList) {
      const e = ensureEntry(b.label, Boolean(b.isAdjustment), Boolean(b.isMakingUpCos));
      e.hasBudgetNode = true;
      if (b.isMakingUpCos) e.isMakingUpCos = true;
      for (let m = 0; m < fullMonthCount; m++) {
        e.budMonthly12[m] = round2(e.budMonthly12[m] + (Number(b.monthlyValues?.[m]) || 0));
      }
      if (b.children?.length) e.budChildren.push(...b.children);
    }

    const result = [];
    mergedMap.forEach((e) => {
      const actSlice = toViewSlice(e.actMonthly12);
      const actTotal = sumPeriodSlice(e.actMonthly12);
      const hasBudValue = depth === 1 || e.hasBudgetNode;
      const budSlice = hasBudValue ? toViewSlice(e.budMonthly12) : null;
      const budTotal = hasBudValue ? sumPeriodSlice(e.budMonthly12) : null;

      let children = [];
      if (depth === 1 && (metricKey === "expDel" || metricKey === "expNonDel")) {
        // Under Expense Categories, children are Actual Level 2 Suppliers -> Level 3 Transactions
        const mapExpSub = (node) => ({
          key: node.key,
          label: node.label,
          subLabel: node.subLabel,
          ...(node.tooltip ? { tooltip: node.tooltip } : {}),
          depth: node.depth,
          isAdjustment: Boolean(node.isAdjustment),
          actMonthlyValues: toViewSlice(node.monthlyValues),
          budMonthlyValues: null,
          actTotal: sumPeriodSlice(node.monthlyValues),
          budTotal: null,
          isCost: true,
          hideVariance: true,
          ...(node.jobTarget ? { jobTarget: node.jobTarget } : {}),
          ...(node.phasingExplain
            ? {
                phasingExplain: {
                  ...node.phasingExplain,
                  monthlyRecognised: toViewSlice(node.phasingExplain.monthlyRecognised),
                  monthlyBaseline: toViewSlice(node.phasingExplain.monthlyBaseline),
                },
              }
            : {}),
          children: (node.children || []).map(mapExpSub).filter((c) => hasNonZero(c.actMonthlyValues) || Math.abs(c.actTotal) >= 0.005 || c.children.length > 0),
        });
        children = e.actChildren.map(mapExpSub).filter((c) => hasNonZero(c.actMonthlyValues) || Math.abs(c.actTotal) >= 0.005 || c.children.length > 0);
      } else if (e.actChildren.length > 0 || e.budChildren.length > 0) {
        children = mergeTrees(e.actChildren, e.budChildren, depth + 1, e.key);
      }

      if (
        !hasNonZero(actSlice) &&
        Math.abs(actTotal) < 0.005 &&
        (budTotal === null || Math.abs(budTotal) < 0.005) &&
        (!budSlice || !hasNonZero(budSlice)) &&
        children.length === 0
      ) {
        return;
      }

      result.push({
        key: e.key,
        label: e.label,
        subLabel: e.subLabel,
        ...(e.tooltip ? { tooltip: e.tooltip } : {}),
        depth,
        isAdjustment: e.isAdjustment,
        actMonthlyValues: actSlice,
        budMonthlyValues: budSlice,
        actTotal,
        budTotal,
        isCost,
        ...(e.commissionTopPopoverMeta
          ? {
              commissionTopPopoverMeta: {
                ...e.commissionTopPopoverMeta,
                jobSeries: (e.commissionTopPopoverMeta.jobSeries || []).map((js) => ({
                  ...js,
                  monthlyRecognised: toViewSlice(js.monthlyRecognised),
                  monthlyBaseline: toViewSlice(js.monthlyBaseline),
                  monthlyPhasing: toViewSlice(js.monthlyPhasing),
                })),
                monthlyBaselineTotal: toViewSlice(e.commissionTopPopoverMeta.monthlyBaselineTotal),
                monthlyPhasingTotal: toViewSlice(e.commissionTopPopoverMeta.monthlyPhasingTotal),
                monthlyEmpTotal: toViewSlice(e.commissionTopPopoverMeta.monthlyEmpTotal),
              },
            }
          : {}),
        isMakingUpCos: Boolean(e.isMakingUpCos),
        hideVariance: Boolean(e.isAdjustment) || depth > 1,
        ...(e.jobTarget ? { jobTarget: e.jobTarget } : {}),
        children,
      });
    });

    // Keep standard ordering: non-adjustments sorted alphabetically (with Making up CoS after named contractors), adjustments at bottom
    result.sort((a, b) => {
      if (Boolean(a.isAdjustment) !== Boolean(b.isAdjustment)) return a.isAdjustment ? 1 : -1;
      if (Boolean(a.isMakingUpCos) !== Boolean(b.isMakingUpCos)) return a.isMakingUpCos ? 1 : -1;
      return compareAlphaWithUnassignedLast(a.label, b.label);
    });
    return result;
  };

  return mergeTrees(effectiveActNodes12, budNodes12, 1, `bv:${metricKey}`);
}

export function buildCashSalariesBreakdownNodes({
  prefix,
  monthDates = [],
  parentValues = [],
  salariesData = null,
  keyData = null,
}) {
  const monthCount = monthDates.length;
  if (!salariesData?.deepDive || !salariesData?.monthHeaders) return [];

  const staffByRow = {};
  (salariesData.staff || []).forEach((s) => {
    if (s?.rowNumber) staffByRow[s.rowNumber - 4] = s;
  });

  const colIdxByYm = new Map();
  for (let i = 11; i < salariesData.monthHeaders.length; i += 7) {
    const hd = DeepDiveEngine.parseHeaderDate(salariesData.monthHeaders[i]);
    if (hd) colIdxByYm.set(`${hd.getFullYear()}-${hd.getMonth()}`, i);
  }

  const maxEmpRows = Math.max(
    0,
    Math.min(
      salariesData.deepDive.length,
      Math.max(50, Array.isArray(salariesData.staff) ? salariesData.staff.length : 0, salariesData.deepDive.length - 10)
    )
  );
  const netParent = new Array(monthCount).fill(0);
  const hmrcParent = new Array(monthCount).fill(0);
  const pensionParent = new Array(monthCount).fill(0);

  const netEmpMap = new Map();
  const hmrcEmpMap = new Map();
  const penEmpMap = new Map();

  const netManualAdj = new Array(monthCount).fill(0);
  const hmrcEaAdj = new Array(monthCount).fill(0);
  const hmrcManualAdj = new Array(monthCount).fill(0);
  const penManualAdj = new Array(monthCount).fill(0);

  const ensureEmp = (map, key, label) => {
    let rec = map.get(key);
    if (!rec) {
      rec = { key, label, monthlyValues: new Array(monthCount).fill(0) };
      map.set(key, rec);
    }
    return rec;
  };

  for (let m = 0; m < monthCount; m++) {
    const currDate = monthDates[m];
    const colIdx = colIdxByYm.get(`${currDate.getFullYear()}-${currDate.getMonth()}`) ?? -1;
    if (colIdx === -1) continue;

    const rawNet = salariesData.deepDive[56]?.[colIdx];
    const rawHmrc = salariesData.deepDive[57]?.[colIdx];
    const rawPen = salariesData.deepDive[58]?.[colIdx];

    const netTotal = rawNet !== undefined && rawNet !== "" ? -Math.abs(parseMoney(rawNet)) : 0;
    const hmrcTotal = rawHmrc !== undefined && rawHmrc !== "" ? -Math.abs(parseMoney(rawHmrc)) : 0;
    const penTotal = rawPen !== undefined && rawPen !== "" ? -Math.abs(parseMoney(rawPen)) : 0;

    netParent[m] = round2(netTotal);
    hmrcParent[m] = round2(hmrcTotal);
    pensionParent[m] = round2(penTotal);

    // Determine HMRC source month columns (Monthly = colIdx - 7; Quarterly Apr/Jul/Oct/Jan = -21, -14, -7)
    let hmrcSrcCols = [];
    if (Math.abs(hmrcTotal) > 0.01 && colIdx - 7 >= 11) {
      const m0 = currDate.getMonth();
      const isQtrMonth = m0 === 0 || m0 === 3 || m0 === 6 || m0 === 9;
      const isQuarterly =
        isQtrMonth &&
        colIdx - 21 >= 11 &&
        Math.abs(parseMoney(salariesData.deepDive[57]?.[colIdx - 7])) < 0.01 &&
        Math.abs(parseMoney(salariesData.deepDive[57]?.[colIdx - 14])) < 0.01 &&
        (Math.abs(parseMoney(salariesData.deepDive[51]?.[colIdx - 14])) > 0.01 ||
          Math.abs(parseMoney(salariesData.deepDive[51]?.[colIdx - 21])) > 0.01);
      hmrcSrcCols = isQuarterly ? [colIdx - 21, colIdx - 14, colIdx - 7] : [colIdx - 7];
    }

    let sumEmpNet = 0;
    let sumEmpHmrc = 0;
    let sumErNicHmrc = 0;
    let sumEmpPen = 0;

    for (let i = 0; i < maxEmpRows; i++) {
      const row = salariesData.deepDive[i];
      if (!row) continue;
      const staffObj = staffByRow[i];
      const name = String((staffObj && staffObj.name) || row[0] || "").trim();
      if (!name) continue;
      const role = String((staffObj && staffObj.role) || row[1] || "").trim();
      const label = role ? `${name} – ${role}` : name;
      const empKey = `${i}:${name}|${role}`;

      if (Math.abs(netTotal) > 0.01) {
        const sal = parseMoney(row[colIdx]);
        const eeNic = parseMoney(row[colIdx + 1]);
        const stuLoan = parseMoney(row[colIdx + 3]);
        const eePen = parseMoney(row[colIdx + 4]);
        const erPen = parseMoney(row[colIdx + 5]);
        const paye = parseMoney(row[colIdx + 6]);
        // Month 0 vs Month 1+ matches salariesCalc.js R73 verbatim
        const empNet =
          colIdx === 11
            ? sal - eeNic - erPen - paye
            : sal - eeNic - stuLoan - eePen - paye;
        if (Math.abs(empNet) >= 0.01) {
          const val = round2(-Math.abs(empNet));
          ensureEmp(netEmpMap, empKey, label).monthlyValues[m] = round2(
            ensureEmp(netEmpMap, empKey, label).monthlyValues[m] + val
          );
          sumEmpNet += val;
        }
      }

      if (hmrcSrcCols.length > 0) {
        let empHmrcGross = 0;
        let empErNic = 0;
        for (const sc of hmrcSrcCols) {
          const eeNic = parseMoney(row[sc + 1]);
          const erNic = parseMoney(row[sc + 2]);
          const stuLoan = parseMoney(row[sc + 3]);
          const paye = parseMoney(row[sc + 6]);
          empHmrcGross += eeNic + erNic + stuLoan + paye;
          empErNic += erNic;
        }
        if (Math.abs(empHmrcGross) >= 0.01) {
          const val = round2(-empHmrcGross || 0);
          ensureEmp(hmrcEmpMap, empKey, label).monthlyValues[m] = round2(
            ensureEmp(hmrcEmpMap, empKey, label).monthlyValues[m] + val
          );
          sumEmpHmrc += val;
          sumErNicHmrc += empErNic;
        }
      }

      if (Math.abs(penTotal) > 0.01 && colIdx - 7 >= 11) {
        const pc = colIdx - 7;
        const empPen = parseMoney(row[pc + 4]) + parseMoney(row[pc + 5]);
        if (Math.abs(empPen) >= 0.01) {
          const val = round2(-Math.abs(empPen));
          ensureEmp(penEmpMap, empKey, label).monthlyValues[m] = round2(
            ensureEmp(penEmpMap, empKey, label).monthlyValues[m] + val
          );
          sumEmpPen += val;
        }
      }
    }

    if (Math.abs(netTotal) > 0.01) {
      const diffNet = round2(netTotal - sumEmpNet);
      if (Math.abs(diffNet) > 2) netManualAdj[m] = diffNet;
    }

    if (Math.abs(hmrcTotal) > 0.01) {
      const diffHmrc = round2(hmrcTotal - sumEmpHmrc);
      if (diffHmrc > 2 && sumErNicHmrc > 0.01) {
        const eaCredit = round2(Math.min(diffHmrc, sumErNicHmrc));
        hmrcEaAdj[m] = eaCredit;
        const rem = round2(diffHmrc - eaCredit);
        if (Math.abs(rem) > 2) hmrcManualAdj[m] = rem;
      } else if (Math.abs(diffHmrc) > 2) {
        hmrcManualAdj[m] = diffHmrc;
      }
    }

    if (Math.abs(penTotal) > 0.01) {
      const diffPen = round2(penTotal - sumEmpPen);
      if (Math.abs(diffPen) > 2) penManualAdj[m] = diffPen;
    }
  }

  const buildEmpChildren = (subPrefix, empMap, { eaArr = null, adjArr = null } = {}) => {
    const ch = Array.from(empMap.values())
      .filter((r) => hasNonZero(r.monthlyValues))
      .sort((a, b) => compareAlphaWithUnassignedLast(a.label, b.label))
      .map((r, idx) => ({
        key: `${subPrefix}:emp:${idx}:${r.key}`,
        label: r.label,
        depth: 2,
        monthlyValues: r.monthlyValues,
        totalValue: round2(sumArr(r.monthlyValues)),
        children: [],
      }));
    if (eaArr && hasNonZero(eaArr, 2)) {
      ch.push({
        key: `${subPrefix}:ea`,
        label: "Employment allowance",
        depth: 2,
        monthlyValues: eaArr,
        totalValue: round2(sumArr(eaArr)),
        children: [],
      });
    }
    if (adjArr && hasNonZero(adjArr, 2)) {
      /** @type {any[]} */ (ch).push({
        key: `${subPrefix}:adj`,
        label: "Manual adjustment",
        depth: 2,
        monthlyValues: adjArr,
        totalValue: round2(sumArr(adjArr)),
        isAdjustment: true,
        children: [],
      });
    }
    return ch;
  };

  const nodes = [];
  if (hasNonZero(netParent)) {
    nodes.push({
      key: `${prefix}:sal:netPayroll`,
      label: "Net Payroll",
      depth: 1,
      monthlyValues: netParent,
      totalValue: round2(sumArr(netParent)),
      children: buildEmpChildren(`${prefix}:sal:net`, netEmpMap, { adjArr: netManualAdj }),
    });
  }
  if (hasNonZero(hmrcParent)) {
    nodes.push({
      key: `${prefix}:sal:hmrc`,
      label: "HMRC (PAYE & NICs)",
      depth: 1,
      monthlyValues: hmrcParent,
      totalValue: round2(sumArr(hmrcParent)),
      children: buildEmpChildren(`${prefix}:sal:hmrc`, hmrcEmpMap, { eaArr: hmrcEaAdj, adjArr: hmrcManualAdj }),
    });
  }
  if (hasNonZero(pensionParent)) {
    nodes.push({
      key: `${prefix}:sal:pension`,
      label: "Pension",
      depth: 1,
      monthlyValues: pensionParent,
      totalValue: round2(sumArr(pensionParent)),
      children: buildEmpChildren(`${prefix}:sal:pen`, penEmpMap, { adjArr: penManualAdj }),
    });
  }

  if (keyData?.outgoingsMeta?.profitShareCash && keyData?.outgoings?.headers) {
    const outgYmMap = CashDeepDiveEngine.getOutgoingsHeaderYmMap(keyData.outgoings.headers);
    const psCashMonthly = monthDates.map((d) => {
      const hit = outgYmMap.get(`${d.getFullYear()}-${d.getMonth()}`);
      if (!hit) return 0;
      const psCash = parseMoney(keyData.outgoingsMeta.profitShareCash?.[hit.y - 1]?.[hit.c] || 0);
      return Math.abs(psCash) >= 0.01 ? round2(-psCash) : 0;
    });
    if (hasNonZero(psCashMonthly)) {
      nodes.push({
        key: `${prefix}:sal:profitSharePayment`,
        label: "Profit share payment",
        depth: 1,
        monthlyValues: psCashMonthly,
        totalValue: round2(sumArr(psCashMonthly)),
        children: [],
      });
    }
  }

  appendMonthlyAdjustmentNodes({
    nodes,
    prefix,
    monthCount,
    parentMonthlyValues: parentValues,
    parentTotalValue: sumArr(parentValues),
  });
  return nodes;
}

/**
 * Groups composable cashflow adjustment items across visible months into
 * individual named child nodes carrying full item metadata for clickable popovers.
 */
function buildComposableAdjustmentExpansionNodes({
  prefix,
  monthCount,
  getAdjustmentItems = null,
  getNote = null,
  fallbackAdjMonthly = null,
  parentCategoryLabel = "",
}) {
  const rowMap = new Map();
  const itemSumsByMonth = new Array(monthCount).fill(0);
  let hasAnyItems = false;

  if (typeof getAdjustmentItems === "function") {
    for (let m = 0; m < monthCount; m++) {
      const rawItems = getAdjustmentItems(m);
      const list = Array.isArray(rawItems)
        ? rawItems.filter((it) => it && typeof it === "object" && !it.supersededByRecon)
        : [];
      for (const it of list) {
        const amt = Number.isFinite(Number(it.resolvedDelta))
          ? round2(Number(it.resolvedDelta))
          : round2(Number(it.amount) || 0);
        if (Math.abs(amt) < 0.005) continue;
        hasAnyItems = true;
        const meta = formatCashAdjustmentDisplayMeta(it);
        const displayTitle = String(it.displayTitle || meta.displayTitle || "Forecast adjustment").trim();
        const fullDescription = String(it.fullDescription ?? meta.fullDescription ?? "").trim();
        const sourceBadge = String(it.sourceBadge || meta.sourceBadge || "Forecast adjustment").trim();
        const targetRowKey = String(it.targetRowKey || it.target_row_key || "").trim();
        const enriched = {
          ...it,
          resolvedDelta: amt,
          displayTitle,
          fullDescription,
          sourceBadge,
        };
        const groupKey = it.scheduleId
          ? `sched:${it.scheduleId}:${it.legRole || ""}`
          : `item:${targetRowKey}:${displayTitle.toLowerCase()}`;
        let rec = rowMap.get(groupKey);
        if (!rec) {
          rec = {
            key: `${prefix}:compAdj:${groupKey}`,
            label: displayTitle,
            monthlyValues: new Array(monthCount).fill(0),
            adjustmentItemsByMonth: Array.from({ length: monthCount }, () => []),
          };
          rowMap.set(groupKey, rec);
        }
        rec.monthlyValues[m] = round2(rec.monthlyValues[m] + amt);
        rec.adjustmentItemsByMonth[m].push(enriched);
        itemSumsByMonth[m] = round2(itemSumsByMonth[m] + amt);
      }
    }
  }

  const adjNodes = Array.from(rowMap.values())
    .filter((rec) => hasNonZero(rec.monthlyValues, 0.005))
    .map((rec) => ({
      key: rec.key,
      label: rec.label,
      depth: 1,
      monthlyValues: rec.monthlyValues,
      totalValue: round2(sumArr(rec.monthlyValues)),
      isAdjustment: true,
      parentCategoryLabel,
      adjustmentItemsByMonth: rec.adjustmentItemsByMonth,
      children: [],
    }));

  if (Array.isArray(fallbackAdjMonthly)) {
    const residualMonthly = fallbackAdjMonthly.map((v, m) =>
      round2((Number(v) || 0) - itemSumsByMonth[m])
    );
    if (hasNonZero(residualMonthly, 2)) {
      const notesByMonth = Array.from({ length: monthCount }, (_, m) =>
        typeof getNote === "function" ? String(getNote(m) || "").trim() : ""
      );
      /** @type {any[]} */ (adjNodes).push({
        key: `${prefix}:adjResidual`,
        label: hasAnyItems ? "Unitemised adjustment" : "Manual adjustment",
        depth: 1,
        monthlyValues: residualMonthly,
        totalValue: round2(sumArr(residualMonthly)),
        isAdjustment: true,
        parentCategoryLabel,
        adjustmentNotesByMonth: notesByMonth,
        children: [],
      });
    }
  }

  return adjNodes;
}

/**
 * Builds multi-month expansion nodes for CashflowView across `rollingMonths`.
 */
export function buildCashflowExpansionNodes({
  ddType = undefined,
  groupBy = null,
  rollingMonths = [],
  parentValues = [],
  getBreakdown = null,
  getNote = null,
  getAdjustmentItems = null,
  parentCategoryLabel = "",
  keyData = undefined,
  isRestricted = false,
  sectionKey = "excl",
} = {}) {
  if (!ddType || !Array.isArray(rollingMonths) || rollingMonths.length === 0) return [];
  if (ddType === "cashSalaries" && isRestricted) return [];

  const resolvedGroupBy = groupBy || getDefaultGroupByForExpansion(ddType);

  const KEY_DATA_TYPES = [
    "cashConfInflow",
    "cashPipeInflow",
    "dirCash_excl",
    "cashDirCosts",
    "cashSalaries",
    "conCash_excl",
    "cashContractors",
    "cashOutgoings",
  ];
  if (KEY_DATA_TYPES.includes(ddType) && !keyData) return [];

  const monthCount = rollingMonths.length;
  const monthDates = rollingMonths.map((m) => DeepDiveEngine.parseHeaderDate(m) || new Date());
  const { effectiveIncomeMode, directCostsMode, tenantVatRate } = getEffectiveClientConfig(keyData, false);
  const isPassThroughMode = effectiveIncomeMode || directCostsMode === "Pass-through";
  const allJobs = keyData?.jobs?.all || [
    ...(keyData?.jobs?.confirmed || []),
    ...(keyData?.jobs?.pipeline || []),
  ];
  const configuredPls = keyData?.formOptions?.productLines || keyData?.productLines || [];
  const prefix = `cf:${sectionKey}:${ddType}`;

  // 1. Confirmed / Pipeline Cash Incoming (supports Group by)
  if (ddType === "cashConfInflow" || ddType === "cashPipeInflow") {
    const monthlyJobLists = monthDates.map((d) =>
      CashDeepDiveEngine.getJobCash(allJobs, d, ddType, tenantVatRate).map((j) => ({
        ...j,
        type: j.jobType || j.type || "Project",
        isRetainer: String(j.jobType || j.type || "").toLowerCase().includes("retainer"),
        status: j.isPipeline ? "pipeline" : "confirmed",
      }))
    );
    const nodes = buildGroupedJobNodes({
      prefix: `${prefix}:${resolvedGroupBy}`,
      monthCount,
      monthlyJobLists,
      groupBy: resolvedGroupBy,
      configuredProductLines: configuredPls,
    });
    const compAdjNodes = buildComposableAdjustmentExpansionNodes({
      prefix,
      monthCount,
      getAdjustmentItems,
      getNote,
      parentCategoryLabel: parentCategoryLabel || "Cash incoming",
    });
    /** @type {any[]} */ (nodes).push(...compAdjNodes);
    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues: parentValues,
      parentTotalValue: sumArr(parentValues),
      manualLabel: "Manual adjustment",
    });
    return nodes;
  }

  // 2. Direct / Pass-through Costs Outgoing
  if (ddType === "dirCash_excl" || ddType === "cashDirCosts") {
    const monthlyJobLists = monthDates.map((d) =>
      CashDeepDiveEngine.getJobCash(allJobs, d, ddType, tenantVatRate, isPassThroughMode).map((j) => ({
        ...j,
        type: j.jobType || j.type || "Project",
        isRetainer: String(j.jobType || j.type || "").toLowerCase().includes("retainer"),
        status: j.isPipeline ? "pipeline" : "confirmed",
      }))
    );
    const nodes = buildGroupedJobNodes({
      prefix: `${prefix}:${resolvedGroupBy}`,
      monthCount,
      monthlyJobLists,
      groupBy: resolvedGroupBy,
      configuredProductLines: configuredPls,
      isPipelineMixed: ddType === "cashDirCosts",
    });
    const compAdjNodes = buildComposableAdjustmentExpansionNodes({
      prefix,
      monthCount,
      getAdjustmentItems,
      getNote,
      parentCategoryLabel: parentCategoryLabel || "Direct costs",
    });
    /** @type {any[]} */ (nodes).push(...compAdjNodes);
    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues: parentValues,
      parentTotalValue: sumArr(parentValues),
    });
    return nodes;
  }

  // 3. Salaries Cash Outgoing (Net Payroll, HMRC, Pension -> Individual Employees)
  if (ddType === "cashSalaries") {
    const salNodes = buildCashSalariesBreakdownNodes({
      prefix,
      monthDates,
      parentValues,
      salariesData: keyData.salaries,
      keyData,
    });
    const compAdjNodes = buildComposableAdjustmentExpansionNodes({
      prefix,
      monthCount,
      getAdjustmentItems,
      getNote,
      parentCategoryLabel: parentCategoryLabel || "Salaries",
    });
    if (compAdjNodes.length > 0) {
      const filteredSal = salNodes.filter((n) => n.key !== `${prefix}:roundingAdj`);
      filteredSal.push(...compAdjNodes);
      appendMonthlyAdjustmentNodes({
        nodes: filteredSal,
        prefix,
        monthCount,
        parentMonthlyValues: parentValues,
        parentTotalValue: sumArr(parentValues),
      });
      return filteredSal;
    }
    return salNodes;
  }

  // 4. Contractors Outgoing (merges job direct costs into a single unified list in Contractors mode)
  if (ddType === "conCash_excl" || ddType === "cashContractors") {
    const conType = ddType === "conCash_excl" ? "conCash_excl" : "conCash_incl";
    const isNotesMode = String(
      keyData?.outgoingsMeta?.contractorSource || keyData?.outgoings?.contractorSource || ""
    ).toLowerCase().includes("notes");
    const vendorMap = new Map();
    for (let m = 0; m < monthCount; m++) {
      const list = CashDeepDiveEngine.getOutgoingsCash(monthDates[m], conType, keyData, tenantVatRate);
      for (const item of list) {
        const name = String(item.vendor || item.name || "Contractor").trim();
        const isMakingUpCos = /^making\s+up\s+cos\b/i.test(name);
        const recKey = isMakingUpCos
          ? "outg::making_up_cos"
          : `outg::${item.contractorKey || name.toLowerCase()}`;
        let rec = vendorMap.get(recKey);
        if (!rec) {
          rec = {
            label: name,
            isMakingUpCos,
            staffKind: isMakingUpCos ? "" : "contractor",
            monthlyValues: new Array(monthCount).fill(0),
            txns: [],
          };
          vendorMap.set(recKey, rec);
        } else if (isMakingUpCos && name) {
          rec.label = name;
        }
        const amt = Number(item.amount) || 0;
        rec.monthlyValues[m] = round2(rec.monthlyValues[m] + amt);
        if (isNotesMode && !isMakingUpCos && (item.payDateStr || item.payDate || item.desc || item.isPlaceholder)) {
          rec.txns.push({
            monthIdx: m,
            payDate: item.payDate || "",
            payDateStr: item.payDateStr || "",
            desc: item.desc || (item.isPlaceholder ? "Forecast" : ""),
            status: item.status || "",
            isPartPayment: Boolean(item.isPartPayment),
            amount: round2(amt),
          });
        }
      }

      if (!isPassThroughMode) {
        const dirType = ddType === "conCash_excl" ? "dirCash_excl" : "cashDirCosts";
        const jobList = CashDeepDiveEngine.getJobCash(allJobs, monthDates[m], dirType, tenantVatRate, false);
        for (const j of jobList) {
          const vendor = String(j.vendor || j.name || "Contractor TBC").trim();
          const jobLabel = j.jobLabel || (j.client ? `${j.client} – ${j.name || ""}` : (j.name || ""));
          const displayLabel = jobLabel ? `${vendor} (${jobLabel})` : vendor;
          const recKey = `jobdc::${j.jobKey || jobLabel}|${vendor.toLowerCase()}|${j.jobStatus || ""}`;
          let rec = vendorMap.get(recKey);
          if (!rec) {
            rec = {
              label: displayLabel,
              clientLabel: j.client || "",
              jobName: j.jobName || j.name || "",
              subLabel: ddType === "cashContractors" && j.jobStatus === "pipeline"
                ? `Pipeline (${j.likelihood || "50%"})`
                : undefined,
              jobTarget: j.jobTarget || null,
              isMakingUpCos: false,
              monthlyValues: new Array(monthCount).fill(0),
              txns: [],
            };
            vendorMap.set(recKey, rec);
          } else if (!rec.jobTarget && j.jobTarget) {
            rec.jobTarget = j.jobTarget;
          }
          rec.monthlyValues[m] = round2(rec.monthlyValues[m] + (Number(j.amount) || 0));
        }
      }
    }
    const nodes = Array.from(vendorMap.values())
      .filter((n) => hasNonZero(n.monthlyValues))
      .sort((a, b) => {
        if (a.isMakingUpCos !== b.isMakingUpCos) return a.isMakingUpCos ? 1 : -1;
        return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
      })
      .map((n, idx) => {
        const nodeKey = `${prefix}:con:${idx}:${n.label}`;
        let children = [];
        if (Array.isArray(n.txns) && n.txns.length > 0 && !n.isMakingUpCos) {
          const sortedTxns = [...n.txns].sort((a, b) => {
            if (a.monthIdx !== b.monthIdx) return a.monthIdx - b.monthIdx;
            const da = CashDeepDiveEngine.parsePayDate(a.payDate);
            const db = CashDeepDiveEngine.parsePayDate(b.payDate);
            const ta = da ? da.getTime() : 0;
            const tb = db ? db.getTime() : 0;
            if (ta !== tb) return ta - tb;
            return String(a.desc || "").localeCompare(String(b.desc || ""), undefined, { sensitivity: "base" });
          });
          children = sortedTxns.map((tx, tIdx) => {
            const mv = new Array(monthCount).fill(0);
            mv[tx.monthIdx] = tx.amount;
            const datePart = tx.payDateStr || "Payment";
            const descPart = tx.desc || "Payment";
            const st = String(tx.status || "").trim();
            const subLbl = st
              ? (tx.isPartPayment && st.toLowerCase() === "paid" ? "Paid (part)" : st)
              : undefined;
            return {
              key: `${nodeKey}:txn:${tIdx}`,
              label: `${datePart} · ${descPart}`,
              ...(subLbl ? { subLabel: subLbl } : {}),
              depth: 2,
              monthlyValues: mv,
              totalValue: tx.amount,
              isTransaction: true,
              children: [],
            };
          });
        }
        return {
          key: nodeKey,
          label: n.label,
          ...(n.clientLabel ? { clientLabel: n.clientLabel } : {}),
          ...(n.jobName ? { jobName: n.jobName } : {}),
          ...(n.subLabel ? { subLabel: n.subLabel } : {}),
          ...(n.staffKind ? { staffKind: n.staffKind } : {}),
          ...(n.jobTarget ? { jobTarget: n.jobTarget } : {}),
          depth: 1,
          monthlyValues: n.monthlyValues,
          totalValue: round2(sumArr(n.monthlyValues)),
          children,
        };
      });
    const compAdjNodes = buildComposableAdjustmentExpansionNodes({
      prefix,
      monthCount,
      getAdjustmentItems,
      getNote,
      parentCategoryLabel: parentCategoryLabel || "Contractors",
    });
    /** @type {any[]} */ (nodes).push(...compAdjNodes);
    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues: parentValues,
      parentTotalValue: sumArr(parentValues),
    });
    return nodes;
  }

  // 5. Other Expenses Outgoing (Category -> Option A Supplier -> Dated cash transaction)
  if (ddType === "cashOutgoings") {
    const catMap = new Map();
    for (let m = 0; m < monthCount; m++) {
      const list = CashDeepDiveEngine.getOutgoingsCash(monthDates[m], "expCash", keyData, tenantVatRate);
      for (const item of list) {
        const catName = String(item.name || "General Expenses").trim();
        let cat = catMap.get(catName);
        if (!cat) {
          cat = { label: catName, monthlyValues: new Array(monthCount).fill(0), supplierMap: new Map() };
          catMap.set(catName, cat);
        }
        cat.monthlyValues[m] = round2(cat.monthlyValues[m] + (Number(item.amount) || 0));
        if (Array.isArray(item.transactions)) {
          for (const tx of item.transactions) {
            const { supplier: baseSup, lineDesc, isSystemSupplier } = splitAccountingSupplierAndDesc(tx.supplier);
            const supKey = baseSup.toLowerCase().replace(/\s+/g, " ") || "unspecified supplier";
            let sup = cat.supplierMap.get(supKey);
            if (!sup) {
              sup = {
                supplier: baseSup,
                isSystemSupplier: Boolean(isSystemSupplier),
                monthlyValues: new Array(monthCount).fill(0),
                txns: [],
              };
              cat.supplierMap.set(supKey, sup);
            } else if (isSystemSupplier) {
              sup.isSystemSupplier = true;
            }
            const tAmt = round2(Number(tx.amount) || 0);
            sup.monthlyValues[m] = round2(sup.monthlyValues[m] + tAmt);
            sup.txns.push({
              date: tx.paidDate || tx.date || "",
              ref: String(tx.ref || "").trim(),
              ...(lineDesc ? { labelOverride: lineDesc } : {}),
              amount: tAmt,
              isUnreconciled: Boolean(tx.isUnreconciled),
              monthIdx: m,
            });
          }
        }
      }
    }

    const nodes = Array.from(catMap.values())
      .filter((c) => hasNonZero(c.monthlyValues))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }))
      .map((cat, cIdx) => {
        const children = [];
        if (cat.supplierMap.size > 0) {
          const supSums = new Array(monthCount).fill(0);
          Array.from(cat.supplierMap.values())
            .filter((s) => hasNonZero(s.monthlyValues) || s.txns.length > 0)
            .sort((a, b) =>
              compareBreakdownLabelsAlphaWithSystemLast(a.supplier, b.supplier, {
                aIsSystem: Boolean(a.isSystemSupplier),
                bIsSystem: Boolean(b.isSystemSupplier),
              })
            )
            .forEach((sup, sIdx) => {
              for (let m = 0; m < monthCount; m++) supSums[m] = round2(supSums[m] + sup.monthlyValues[m]);
              children.push({
                key: `${prefix}:cat:${cIdx}:sup:${sIdx}:${sup.supplier}`,
                label: sup.supplier,
                depth: 2,
                monthlyValues: sup.monthlyValues,
                totalValue: round2(sumArr(sup.monthlyValues)),
                ...(sup.isSystemSupplier ? { isAdjustment: true } : {}),
                children: sup.txns.map((tx, tIdx) => {
                  const mv = new Array(monthCount).fill(0);
                  mv[tx.monthIdx] = tx.amount;
                  return {
                    key: `${prefix}:cat:${cIdx}:sup:${sIdx}:txn:${tIdx}`,
                    label: tx.labelOverride
                      ? `${tx.date ? `${tx.date} · ` : ""}${tx.labelOverride}`
                      : tx.ref
                        ? `${tx.date || "Txn"} · ${tx.ref}`
                        : tx.date || "Transaction",
                    subLabel: tx.isUnreconciled ? "Pending" : (tx.labelOverride && tx.ref ? tx.ref : undefined),
                    depth: 3,
                    monthlyValues: mv,
                    totalValue: tx.amount,
                    isTransaction: true,
                    children: [],
                  };
                }),
              });
            });
          const rem = cat.monthlyValues.map((cv, m) => round2(cv - supSums[m]));
          if (hasNonZero(rem, 0.01)) {
            children.push({
              key: `${prefix}:cat:${cIdx}:forecast_rem`,
              label: "Forecast / unallocated",
              depth: 2,
              monthlyValues: rem,
              totalValue: round2(sumArr(rem)),
              isAdjustment: true,
              children: [],
            });
          }
        }
        return {
          key: `${prefix}:cat:${cIdx}:${cat.label}`,
          label: cat.label,
          depth: 1,
          monthlyValues: cat.monthlyValues,
          totalValue: round2(sumArr(cat.monthlyValues)),
          children,
        };
      });

    const compAdjNodes = buildComposableAdjustmentExpansionNodes({
      prefix,
      monthCount,
      getAdjustmentItems,
      getNote,
      parentCategoryLabel: parentCategoryLabel || "Other expenses",
    });
    /** @type {any[]} */ (nodes).push(...compAdjNodes);
    appendMonthlyAdjustmentNodes({
      nodes,
      prefix,
      monthCount,
      parentMonthlyValues: parentValues,
      parentTotalValue: sumArr(parentValues),
    });
    return nodes;
  }

  // 6. Flat cash rows (Tax payments, Dividends as salary, Non-op income/expenses, Other movements)
  if (typeof getBreakdown === "function") {
    const baseMap = new Map();
    const adjMonthly = new Array(monthCount).fill(0);
    for (let m = 0; m < monthCount; m++) {
      const fb = getBreakdown(m);
      for (const bi of fb?.baseItems || []) {
        let rec = baseMap.get(bi.title);
        if (!rec) {
          rec = { label: bi.title, monthlyValues: new Array(monthCount).fill(0) };
          baseMap.set(bi.title, rec);
        }
        rec.monthlyValues[m] = round2(rec.monthlyValues[m] + (Number(bi.amount) || 0));
      }
      adjMonthly[m] = round2(Number(fb?.adjTotal) || 0);
    }
    const nodes = Array.from(baseMap.values())
      .filter((n) => hasNonZero(n.monthlyValues))
      .map((n, idx) => ({
        key: `${prefix}:base:${idx}:${n.label}`,
        label: n.label,
        depth: 1,
        monthlyValues: n.monthlyValues,
        totalValue: round2(sumArr(n.monthlyValues)),
        children: [],
      }));
    const compAdjNodes = buildComposableAdjustmentExpansionNodes({
      prefix,
      monthCount,
      getAdjustmentItems,
      getNote,
      fallbackAdjMonthly: adjMonthly,
      parentCategoryLabel: parentCategoryLabel || (ddType === "cashTaxes" ? "Tax" : ""),
    });
    nodes.push(...compAdjNodes);
    // Only return breakdown if there are >1 sub-rows or an explicit adjustment/split (e.g. Corp tax + VAT)
    if (nodes.length > 1 || (nodes.length === 1 && (/** @type {any} */ (nodes[0]).isAdjustment || ddType === "cashTaxes"))) {
      return nodes;
    }
  }

  return [];
}

/**
 * Recursively emits CSV rows for any currently expanded nodes.
 */
export function flattenExpandedNodesForCsv(nodes = [], openMap = {}, formatRowFn) {
  const rows = [];
  if (!Array.isArray(nodes)) return rows;
  for (const node of nodes) {
    rows.push(formatRowFn(node));
    if (node.children?.length && openMap?.[node.key]) {
      rows.push(...flattenExpandedNodesForCsv(node.children, openMap, formatRowFn));
    }
  }
  return rows;
}

/**
 * Returns true only when clicking the cell on `node` (for month/period `mIdx`,
 * or `-1` for Total) has at least one non-zero child breakdown item to display.
 * Leaf rows (transactions, individual jobs, employees, adjustments, etc.) return false.
 */
export function hasNodeCellPopoverBreakdown(node, mIdx = 0) {
  if (!node || node.isDimensionGroup || node.isDimensionEmpty) return false;
  if (mIdx >= 0) {
    if (Array.isArray(node.adjustmentItemsByMonth?.[mIdx]) && node.adjustmentItemsByMonth[mIdx].length > 0) {
      return true;
    }
    if (typeof node.adjustmentNotesByMonth?.[mIdx] === "string" && node.adjustmentNotesByMonth[mIdx].trim() !== "") {
      return true;
    }
  }
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0 && !node.commissionTopPopoverMeta) return false;
  const isTotal = mIdx === -1;
  const readChildAmt = (ch) =>
    isTotal
      ? Number(ch.totalValue ?? ch.actTotal) || 0
      : Number((ch.monthlyValues ?? ch.actMonthlyValues)?.[mIdx]) || 0;
  if (node.commissionTopPopoverMeta) {
    const meta = node.commissionTopPopoverMeta;
    const recHit = (meta.jobSeries || []).some((js) => {
      const amt = isTotal ? sumArr(js.monthlyRecognised || []) : Number(js.monthlyRecognised?.[mIdx]) || 0;
      return Math.abs(amt) >= 0.005;
    });
    if (recHit) return true;
  }
  return children.some((ch) => {
    if (!ch || ch.isDimensionEmpty) return false;
    return Math.abs(readChildAmt(ch)) >= 0.005;
  });
}

/**
 * Builds a DeepDivePopover payload when clicking a monthly or total cell on an expanded sub-row.
 */
export function buildNodeCellPopoverData({
  node,
  mIdx = 0,
  periodLabel = "",
  cellVal = 0,
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  if (!node || node.isDimensionGroup || node.isDimensionEmpty) return null;
  const isTotal = mIdx === -1;
  const children = Array.isArray(node.children) ? node.children : [];
  const formatAmt = (n) => formatMoney(n, 0, currencySymbol, thousandsSeparator);
  const readNodeAmt = (n) =>
    isTotal
      ? Number(n?.totalValue ?? n?.actTotal) || 0
      : Number((n?.monthlyValues ?? n?.actMonthlyValues)?.[mIdx]) || 0;
  const readVecAmt = (vec) =>
    isTotal ? round2(sumArr(Array.isArray(vec) ? vec : [])) : round2(Number(vec?.[mIdx]) || 0);

  if (!isTotal && Array.isArray(node.adjustmentItemsByMonth?.[mIdx]) && node.adjustmentItemsByMonth[mIdx].length > 0) {
    const adjList = node.adjustmentItemsByMonth[mIdx];
    const sections = adjList.map((it) => {
      const amt = Number.isFinite(Number(it.resolvedDelta))
        ? round2(Number(it.resolvedDelta))
        : round2(Number(it.amount) || 0);
      const title = String(it.displayTitle || it.title || node.label || "Forecast adjustment").trim();
      const desc = String(it.fullDescription || it.clientNote || "").trim();
      return {
        title,
        ...(it.sourceBadge ? { sourceBadge: it.sourceBadge } : {}),
        ...(desc && desc !== title ? { subtitle: desc } : {}),
        amount: amt,
        isAdjustment: true,
        isAccordion: false,
        adjustmentItem: it,
      };
    });
    return {
      title: node.parentCategoryLabel ? `${node.parentCategoryLabel} — adjustment` : node.label,
      period: periodLabel,
      total: round2(Number(cellVal) || sections.reduce((s, x) => s + x.amount, 0)),
      items: [],
      sections,
      _expandedAdjItem: adjList.find((x) => x && x.id && !String(x.id).startsWith("legacy_")) || adjList[0] || null,
    };
  }

  if (!isTotal && typeof node.adjustmentNotesByMonth?.[mIdx] === "string" && node.adjustmentNotesByMonth[mIdx].trim() !== "") {
    return {
      title: node.parentCategoryLabel ? `${node.parentCategoryLabel} — adjustment` : node.label,
      period: periodLabel,
      total: round2(Number(cellVal) || 0),
      items: [],
      sections: [
        {
          title: node.label || "Forecast adjustment",
          subtitle: node.adjustmentNotesByMonth[mIdx].trim(),
          amount: round2(Number(cellVal) || 0),
          isAdjustment: true,
          isAccordion: false,
        },
      ],
    };
  }

  if (node.commissionTopPopoverMeta) {
    const meta = node.commissionTopPopoverMeta;
    const targetNetTotal = round2(Number(cellVal) || 0);
    const recognisedItems = (meta.jobSeries || [])
      .map((js) => {
        const recAmt = readVecAmt(js.monthlyRecognised);
        const baseAmt = readVecAmt(js.monthlyBaseline);
        const phAmt = readVecAmt(js.monthlyPhasing);
        if (Math.abs(recAmt) < 0.005) return null;
        return {
          vendor: js.payee,
          jobLabel: js.jobLabel,
          ...(js.jobTarget ? { jobTarget: js.jobTarget } : {}),
          detail: formatCommissionRecognisedDetail({
            baseline: baseAmt,
            phasing: phAmt,
            spanLabel: js.spanLabel || "",
            formatAmt,
          }),
          amount: recAmt,
        };
      })
      .filter(Boolean)
      .sort((a, b) =>
        `${a?.vendor || a?.name || ""} · ${a?.jobLabel || ""}`.localeCompare(
          `${b?.vendor || b?.name || ""} · ${b?.jobLabel || ""}`,
          undefined,
          { sensitivity: "base", numeric: true }
        )
      );

    const payoutItems = [];
    const phasingItems = [];
    for (const ch of children) {
      if (!ch || ch.isDimensionEmpty) continue;
      const chAmt = readNodeAmt(ch);
      const isPhChild = String(ch.key || "").includes("comm_phasing") || String(ch.key || "").endsWith(":phasing") || String(ch.label || "").toLowerCase() === "commission phasing";
      const isEmpChild = String(ch.key || "").endsWith(":emp") || String(ch.label || "").toLowerCase() === "employee commissions";
      if (isPhChild) {
        const grand = Array.isArray(ch.children) ? ch.children : [];
        for (const g of grand) {
          const gAmt = readNodeAmt(g);
          if (Math.abs(gAmt) < 0.005) continue;
          const detail = g.phasingExplain
            ? formatCommissionPhasingDetail({
                recognised: readVecAmt(g.phasingExplain.monthlyRecognised),
                baseline: readVecAmt(g.phasingExplain.monthlyBaseline),
                spanLabel: g.phasingExplain.spanLabel || "",
                formatAmt,
              })
            : (g.subLabel || "");
          phasingItems.push({
            vendor: g.label,
            detail,
            ...(g.jobTarget ? { jobTarget: g.jobTarget } : {}),
            amount: round2(gAmt),
          });
        }
        continue;
      }
      if (isEmpChild) continue;
      if (Math.abs(chAmt) < 0.005) continue;
      const grand = Array.isArray(ch.children) ? ch.children : [];
      if (grand.length > 0 && grand.some((g) => Math.abs(readNodeAmt(g)) >= 0.005)) {
        for (const g of grand) {
          const gAmt = readNodeAmt(g);
          if (Math.abs(gAmt) < 0.005) continue;
          payoutItems.push({
            vendor: ch.label,
            jobLabel: g.label,
            detail: g.subLabel || "",
            ...(g.jobTarget ? { jobTarget: g.jobTarget } : {}),
            amount: round2(gAmt),
          });
        }
      } else {
        payoutItems.push({
          vendor: ch.label,
          detail: ch.subLabel || "",
          ...(ch.jobTarget ? { jobTarget: ch.jobTarget } : {}),
          amount: round2(chAmt),
        });
      }
    }

    const baseTotal = readVecAmt(meta.monthlyBaselineTotal);
    const phTotal = readVecAmt(meta.monthlyPhasingTotal);
    const empAmt = readVecAmt(meta.monthlyEmpTotal);
    const sections = buildCommissionTopPopoverSections({
      recognisedItems,
      payoutItems,
      phasingItems,
      employeeAmount: empAmt,
      baselineTotal: baseTotal,
      phasingTotal: phTotal,
      netTotal: targetNetTotal,
      otherLabel: "Other / manual expenses",
    });

    return {
      title: node.label,
      period: periodLabel,
      total: targetNetTotal,
      items: [],
      sections,
    };
  }

  const items = [];
  for (const ch of children) {
    if (!ch || ch.isDimensionEmpty) continue;
    const amt = readNodeAmt(ch);
    if (Math.abs(amt) < 0.005) continue;
    const detail = ch.phasingExplain
      ? formatCommissionPhasingDetail({
          recognised: readVecAmt(ch.phasingExplain.monthlyRecognised),
          baseline: readVecAmt(ch.phasingExplain.monthlyBaseline),
          spanLabel: ch.phasingExplain.spanLabel || "",
          formatAmt,
        })
      : (ch.subLabel || "");
    items.push({
      name: ch.label,
      detail,
      amount: round2(amt),
      ...(ch.jobTarget ? { jobTarget: ch.jobTarget } : {}),
    });
  }

  if (items.length === 0) return null;

  return {
    title: node.label,
    period: periodLabel,
    total: round2(Number(cellVal) || 0),
    items,
    sections: null,
  };
}
