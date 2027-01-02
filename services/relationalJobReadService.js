/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 1: DIRECT TYPED RELATIONAL JOB, RETAINER & CATALOG READS
 * ============================================================================
 * Builds Portal, PMA Job/Invoice/Direct-Cost Assignment, Retainer, and
 * Accounting Catalog payloads directly from normalized SQL bundles
 * (`pulse_jobs`, `pulse_job_invoices`, `pulse_job_expenses`,
 * `pulse_retainer_series`, `pulse_retainer_periods`, `accounting_invoices`,
 * `accounting_direct_costs`, `pulse_outgoing_items`, `pulse_contractor_entries`)
 * WITHOUT allocating 265-wide dense 2D `rows[r][c]` virtual sheet arrays or
 * routing through `handleVirtualSheetsCall` / `sheetsClient.js`.
 *
 * 100% verbatim field-level parity with legacy parsers (`Rule 14`).
 * ============================================================================
 */

import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { computeUnallocatedInvoiceRemainder, groupOtherPlacementsByJob } from "./invoiceLineAllocationsSchemaStatus.js";
import { computeUnallocatedDirectCostRemainder } from "./apTimingAndAllocationsSchemaStatus.js";
import { pickTypedOverRawValue } from "./utils/sheetPrimitives.js";
import {
  computeParentJobDatesAndMonths_,
  getLondonTodaySerial_,
  parseDateToExcelSerial,
} from "./calcEngine/jobVectors.js";
import {
  preloadClientRelationalJobsBundle,
  buildPhase8PlacedJobsList_,
  buildCanonicalJobTabHeaderRow,
  reconstructHeaderArrayFromSparse_,
  NOTE_COL_INDICES_2C,
  ROLLUP_CALCS_COL_SET,
  LIVE_VECTOR_CALCS_COL_SET,
  buildLiveJobCalcsLookupFromBundle,
  resolveLiveJobCalcsRow,
  computeLiveJobParentAndChildRollupCols,
  getInvoiceSlotDefs_,
  getExpenseSlotDefs_,
  extractJobAddedMeta,
  resolveAuthoritativeJobAnchor,
} from "./relationalJobsService.js";
import {
  preloadClientRelationalInputsBundle,
} from "./relationalInputsService.js";
import { buildClientHeaderYmLookups } from "./phase8BridgeLayoutService.js";
import { preloadClientRelationalMasterBundle, synthesizeAccountingInvoiceRow } from "./relationalMasterService.js";
import { evaluateRelationalDomainPayload } from "./relationalComparisonEngine.js";
import { loadTenantKeyInfo, patchMasterGridsFromTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadClientMatchingLearningBundle } from "./matchingLearningService.js";
import { isSmartMatchingEnabled, serializeLearnedMatchingBundleForClient } from "../utils/matchingLearningEngine.js";
import { extractExpenseCostCategoryForRead, extractWave10JobModalFieldsFromRelJob } from "./directCostsV2JobReadWriteHelpers.js";
import { buildJobDeliveryMonthsList, compileJobRecognitionSchedule } from "../utils/jobRecognitionScheduleEngine.js";
import { extractJobBookingsMeta } from "../utils/bookingAdjustmentsEngine.js";
import { isSupportedAccountingTool } from "../utils/accountingProviderRegistry.js";
import { sanitizeExternalLinksForPortal } from "./externalSheetLinksService.js";
import { serializeCrmOverridesForClient } from "./crmOverridesService.js";
import { extractCrmFieldMappingsFromTki, resolveCrmFieldLocksForClient } from "../utils/crmSyncPermissions.js";
import { buildInvFromAppMetaMap, lookupInvFromAppMeta } from "./sharedHelpers.js";
import {
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  classifyExpenseCategory,
  formatInvoiceRefForDisplay,
  formatLikelihood,
  hasActiveAccountingIntegration,
  isDraftInvoice,
  isJobCostingStyle,
  isNoEndDateSentinel,
  isPlaceholderExpense,
  isPlaceholderInvoice,
  normalizePeriodDirectCostOverridesMap,
  normalizePeriodRevenueOverridesMap,
  parseSheetDate,
  parseVariableRetainerTag,
} from "../utils/helpers.js";
import { buildPushedDateFields, getLondonTodayYmd } from "../utils/pipelineDateShiftHelpers.js";
import { NO_CLIENT_NAME_LABEL, isNoClientNamePlaceholder } from "../utils/noClientNameHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalJobReadService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function buildPeriodDirectCostOverridesForJob_(relJob, relLookup, isFixedRetainer) {
  if (!relJob || !isFixedRetainer) return null;
  const merged = normalizePeriodDirectCostOverridesMap(relJob?.extra_fields?._periodDirectCostOverrides);
  const periodsByJobId = relLookup?.retainerPeriodsByJobId;
  const periodsForJob =
    periodsByJobId instanceof Map && relJob.id ? periodsByJobId.get(relJob.id) || [] : [];
  for (const p of periodsForJob) {
    if (!p || !(p.metadata?.directCostOverridden === true || Boolean(p.metadata?._externalLinks?.directCosts?.spreadsheetId) || p.period_status === "closed_pin")) continue;
    const pIdx = Number(p.period_index);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    const amt = Number(p.direct_costs);
    if (!Number.isFinite(amt) || amt < 0) continue;
    const metaOff = Number(p.metadata?.sourceRowOffset);
    const rOff = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : pIdx + 1;
    const ym = /^\d{4}-\d{2}$/.test(String(p.period_ym || "").trim()) ? String(p.period_ym).trim() : (merged[String(pIdx)]?.ym || "");
    merged[String(pIdx)] = {
      amount: Math.round(amt * 100) / 100,
      ym,
      rowOffset: rOff,
      ...(p.id ? { retainerPeriodId: p.id } : {}),
    };
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

function buildPeriodRevenueOverridesForJob_(relJob, relLookup, isFixedRetainer) {
  if (!relJob || !isFixedRetainer) return null;
  const merged = normalizePeriodRevenueOverridesMap(relJob?.extra_fields?._periodRevenueOverrides);
  const periodsByJobId = relLookup?.retainerPeriodsByJobId;
  const periodsForJob =
    periodsByJobId instanceof Map && relJob.id ? periodsByJobId.get(relJob.id) || [] : [];
  for (const p of periodsForJob) {
    if (!p || !(p.metadata?.revenueOverridden === true || Boolean(p.metadata?._externalLinks?.revenue?.spreadsheetId) || p.period_status === "closed_pin")) continue;
    const pIdx = Number(p.period_index);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    const amt = Number(p.revenue);
    if (!Number.isFinite(amt) || amt < 0) continue;
    const metaOff = Number(p.metadata?.sourceRowOffset);
    const rOff = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : pIdx + 1;
    const ym = /^\d{4}-\d{2}$/.test(String(p.period_ym || "").trim()) ? String(p.period_ym).trim() : (merged[String(pIdx)]?.ym || "");
    merged[String(pIdx)] = {
      amount: Math.round(amt * 100) / 100,
      ym,
      rowOffset: rOff,
      ...(p.id ? { retainerPeriodId: p.id } : {}),
    };
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

function resolveRetainerMetaFromSeriesOrTag_(
  relJob,
  rawSplitAe,
  seriesById,
  { rowRevNum = null, rowDcNum = null } = {}
) {
  const series =
    relJob?.retainer_series_id && seriesById instanceof Map
      ? seriesById.get(relJob.retainer_series_id) || null
      : null;
  const tagMeta = parseVariableRetainerTag(rawSplitAe);
  if (series) {
    const sType = String(series.series_type || "").trim().toLowerCase();
    if (sType === "fixed") {
      return { isVariableRetainer: false, varRetainerMeta: null, series };
    }
    if (sType === "variable") {
      const baseRev =
        series.base_revenue !== undefined && series.base_revenue !== null && series.base_revenue !== ""
          ? Number(series.base_revenue)
          : (tagMeta?.baseRev ?? 0);
      const baseDC =
        series.base_direct_costs !== undefined && series.base_direct_costs !== null && series.base_direct_costs !== ""
          ? Number(series.base_direct_costs)
          : (tagMeta?.baseDC ?? 0);
      const sendDay =
        series.invoice_send_day !== undefined && series.invoice_send_day !== null && series.invoice_send_day !== ""
          ? Number(series.invoice_send_day)
          : (tagMeta?.sendDay ?? 28);
      const endDate = series.end_date || tagMeta?.endDate || "31-Dec-2050";
      const noEndDate =
        series.no_end_date !== undefined && series.no_end_date !== null
          ? Boolean(series.no_end_date)
          : Boolean(tagMeta?.noEndDate);
      const overrideRev = tagMeta
        ? Boolean(tagMeta.overrideRev)
        : (rowRevNum !== null && Math.abs(rowRevNum - baseRev) > 0.005);
      const overrideDc = tagMeta
        ? Boolean(tagMeta.overrideDc)
        : (rowDcNum !== null && Math.abs(rowDcNum - baseDC) > 0.005);
      return {
        isVariableRetainer: true,
        varRetainerMeta: {
          ...(tagMeta || {}),
          seriesName: series.series_name || tagMeta?.seriesName || "",
          baseRev,
          baseDC,
          sendDay,
          endDate,
          noEndDate,
          overrideRev,
          overrideDc,
        },
        series,
      };
    }
  }
  return { isVariableRetainer: Boolean(tagMeta), varRetainerMeta: tagMeta, series: null };
}
const ALLOWED_LOOKBACK_MONTHS = new Set([3, 6, 12]);
const SHORT_MONTHS_LC = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};
const SHORT_MONTHS_CAP = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const INV_SLOT_COLS = [
  { slotNum: 1, base: 41 },
  { slotNum: 2, base: 48 },
  { slotNum: 3, base: 55 },
];
const EXP_SLOT_COLS = [
  { slotNum: 1, base: 75 },
  { slotNum: 2, base: 82 },
  { slotNum: 3, base: 89 },
];

function isNonEmptyCell_(v) {
  return v !== undefined && v !== null && v !== "";
}

function normalizeStr_(v) {
  return String(v ?? "").trim();
}

function normalizeKey_(v) {
  return normalizeStr_(v).toLowerCase();
}

function parseMoneyLocal_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (!val) return 0;
  const s = String(val).trim();
  const neg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const n = parseFloat(s.replace(/[£$€,\s()]/g, ""));
  if (!Number.isFinite(n)) return 0;
  return neg ? -Math.abs(n) : n;
}

function parseMoneySimple_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const n = parseFloat(String(val ?? "").replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function formatDateYmd_(val) {
  if (!val && val !== 0) return "";
  if (typeof val === "number" || (!isNaN(Number(val)) && !String(val).includes("-") && !String(val).includes("/"))) {
    const num = Number(val);
    if (num > 30000 && num < 100000) {
      const d = new Date((num - 25569) * 86400 * 1000);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    }
  }
  const str = String(val).trim();
  const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (ukMatch) {
    return `${ukMatch[3]}-${String(ukMatch[2]).padStart(2, "0")}-${String(ukMatch[1]).padStart(2, "0")}`;
  }
  const shortUk = str.match(/^(\d{1,2})[\-\/\s]([a-zA-Z]{3})[\-\/\s](\d{2,4})/);
  if (shortUk) {
    const months = {
      jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
      jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
    };
    const mi = months[shortUk[2].toLowerCase()];
    let yr = parseInt(shortUk[3], 10);
    if (yr < 100) yr += 2000;
    if (mi !== undefined) return `${yr}-${mi}-${String(shortUk[1]).padStart(2, "0")}`;
  }
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  return str;
}

function parseMonthDateToYmd_(val, isEnd = false) {
  if (!val && val !== 0) return "";
  const str = String(val).trim();
  const myMatch = str.match(/^(?:(\d{1,2})[\/\-\s])?([a-zA-Z]{3,})[\/\-\s](\d{2,4})$/);
  if (myMatch) {
    const months = {
      jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
      jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
    };
    const mi = months[myMatch[2].toLowerCase().substring(0, 3)];
    let yr = parseInt(myMatch[3], 10);
    if (yr < 100) yr += 2000;
    if (mi !== undefined) {
      let day = myMatch[1] ? String(myMatch[1]).padStart(2, "0") : (isEnd ? "28" : "01");
      if (isEnd && !myMatch[1]) {
        day = String(new Date(yr, parseInt(mi, 10), 0).getDate()).padStart(2, "0");
      }
      return `${yr}-${mi}-${day}`;
    }
  }
  return formatDateYmd_(val);
}

function parseSheetDateStrict_(d) {
  if (!d) return null;
  const m = String(d).match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const mIdx = SHORT_MONTHS_LC[m[2].toLowerCase()];
  if (mIdx === undefined) return null;
  const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
  return new Date(yr, mIdx, parseInt(m[1], 10));
}

function sortAssignmentJobsByRelevanceLocal_(jobs = []) {
  const now = new Date();
  const endOfCurrentMonthMs = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999).getTime();
  return [...jobs].sort((a, b) => {
    const da = parseSheetDateStrict_(a.rows?.[0]?.startDate || a.startDate);
    const db = parseSheetDateStrict_(b.rows?.[0]?.startDate || b.startDate);
    if (!da && !db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    const ta = da.getTime();
    const tb = db.getTime();
    const aFuture = ta > endOfCurrentMonthMs;
    const bFuture = tb > endOfCurrentMonthMs;
    if (aFuture !== bFuture) return aFuture ? 1 : -1;
    return aFuture ? ta - tb : tb - ta;
  });
}

function buildHeaderColIndex_(headerRow = []) {
  const colMap = Object.create(null);
  (headerRow || []).forEach((h, idx) => {
    if (h) {
      const k = String(h).toLowerCase().trim().replace(/\s+/g, " ");
      if (!PROTOTYPE_KEYS.has(k)) colMap[k] = idx;
    }
  });
  return colMap;
}

function resolveColFromHeaderNames_(colMap, headerNames, fallbackIdx = -1) {
  const names = Array.isArray(headerNames) ? headerNames : [headerNames];
  for (const name of names) {
    const normalized = String(name || "").toLowerCase().trim().replace(/\s+/g, " ");
    if (Object.prototype.hasOwnProperty.call(colMap, normalized)) {
      return colMap[normalized];
    }
  }
  return fallbackIdx;
}

function getMappedCellStr_(cells, colMap, headerNames, fallbackIdx = -1) {
  const idx = resolveColFromHeaderNames_(colMap, headerNames, -1);
  if (idx >= 0) {
    const val = cells?.[idx];
    if (val !== undefined && val !== null) return String(val).trim();
    return "";
  }
  if (fallbackIdx >= 0 && cells?.[fallbackIdx] !== undefined && cells[fallbackIdx] !== null) {
    return String(cells[fallbackIdx]).trim();
  }
  return "";
}

function getCellRawStr_(cells, colIdx) {
  return cells?.[colIdx] !== undefined && cells[colIdx] !== null ? cells[colIdx] : "";
}

function trimTrailingEmptyHeader_(row) {
  if (!Array.isArray(row)) return [];
  let end = row.length - 1;
  while (end >= 0 && (row[end] === "" || row[end] === undefined || row[end] === null)) end--;
  return row.slice(0, end + 1);
}

/**
 * Resolves formatted sparse job row records + metadata directly from a
 * preloaded `preloadClientRelationalJobsBundle` without allocating a 265-wide
 * full-sheet `rows[r][c]` 2D grid.
 *
 * Also mutates `bundle.relLookup` (`jobsByTabAndRow`, `invoicesByJobRowSlot`,
 * `expensesByJobRowSlot`) identically to `buildRelationalFormattedTabRowsFromBundle`.
 */
export function buildTypedJobReadRecordsFromBundle(
  bundle,
  tabName = "Confirmed",
  { useCalcsTab = false, maxColLimit = null, isJobCosting = null } = {}
) {
  if (!bundle) {
    return {
      headerRow: [],
      trimmedHeader: [],
      colMap: Object.create(null),
      isJobCosting: false,
      rowRecords: [],
      rowsByRowNum: new Map(),
      notesByRowCol: {},
      maxRowNum: 1,
    };
  }
  const isPipeline = tabName === "Pipeline";
  const calcsTabName = isPipeline ? "PipeCalcs" : "ConfCalcs";
  const hasCalcs = Boolean(bundle.tabHeaders?.[`has${calcsTabName}`]);
  const useCalcs = Boolean(useCalcsTab && hasCalcs);
  const displayTabName = useCalcs ? calcsTabName : tabName;

  const jobsList = isPipeline ? (bundle.jobsByTab?.Pipeline || []) : (bundle.jobsByTab?.Confirmed || []);
  const resolvedIsJobCosting =
    typeof isJobCosting === "boolean"
      ? isJobCosting
      : Boolean(
          jobsList.some((j) => Boolean(j?.is_job_costing)) ||
            (bundle.jobsByTab?.Confirmed || []).some((j) => Boolean(j?.is_job_costing)) ||
            (bundle.jobsByTab?.Pipeline || []).some((j) => Boolean(j?.is_job_costing))
        );

  const rawHeaderSparse =
    (useCalcs && bundle.tabHeaders?.[calcsTabName]) ||
    bundle.tabHeaders?.[tabName] ||
    {};
  let headerRow = reconstructHeaderArrayFromSparse_(rawHeaderSparse);
  if (headerRow.length === 0) {
    headerRow = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting: resolvedIsJobCosting });
  }
  if (Number.isInteger(maxColLimit) && maxColLimit >= 0 && headerRow.length > maxColLimit + 1) {
    headerRow = headerRow.slice(0, maxColLimit + 1);
  }
  const trimmedHeader = trimTrailingEmptyHeader_(headerRow);
  const colMap = buildHeaderColIndex_(trimmedHeader);
  const headerStubGrid = [headerRow];
  const tabTypeKey = isPipeline ? "pipeline" : "confirmed";
  const bridgeLayoutMap = bundle.bridgeLayoutByTab?.[tabName] || null;
  const invDefs = getInvoiceSlotDefs_(tabName);
  const expDefs = getExpenseSlotDefs_();

  const placedJobs = buildPhase8PlacedJobsList_({
    jobs: jobsList,
    invoicesByJobId: bundle.invoicesByJobId,
    expensesByJobId: bundle.expensesByJobId,
    retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
    seriesById: bundle.relLookup?.seriesById,
    bridgeLayoutByEntityKey: bridgeLayoutMap,
    tabName,
  });

  const rowRecords = [];
  const rowsByRowNum = new Map();
  const notesByRowCol = {};
  let maxRowNum = 1;
  const liveCalcsLookup = useCalcsTab ? buildLiveJobCalcsLookupFromBundle(bundle, tabName) : null;

  for (const pj of placedJobs) {
    const {
      job,
      jobPin,
      baseRow,
      maxChild: maxOff,
      periods,
      periodBaseOffByIdx,
      periodSpanByIdx,
      mappedInvMeta,
      mappedExpMeta,
    } = pj;
    const baseRow0 = baseRow - 1;
    if (!Number.isInteger(baseRow0) || baseRow0 < 1) continue;

    if (bundle.relLookup) {
      if (bundle.relLookup.jobsByTabAndRow && job.id) {
        bundle.relLookup.jobsByTabAndRow.set(`${tabTypeKey}:${baseRow}`, job);
      }
      for (const { item: inv, rowOffset, slotIndex } of mappedInvMeta) {
        if (bundle.relLookup.invoicesByJobRowSlot && inv.id) {
          bundle.relLookup.invoicesByJobRowSlot.set(`${job.id}:${rowOffset}:${slotIndex}`, inv);
        }
      }
      for (const { item: exp, rowOffset, slotIndex } of mappedExpMeta) {
        if (bundle.relLookup.expensesByJobRowSlot && exp.id) {
          bundle.relLookup.expensesByJobRowSlot.set(`${job.id}:${rowOffset}:${slotIndex}`, exp);
        }
      }
    }

    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const rawExtraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const extraFields = { ...rawExtraFields };
    const periodIdByBaseOff = new Map();
    for (const p of periods) {
      const pIdx = Number(p.period_index);
      const off =
        Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)
          ? periodBaseOffByIdx.get(pIdx)
          : Number(p.period_index || 0) + 1;
      if (p?.id && !periodIdByBaseOff.has(off)) periodIdByBaseOff.set(off, p.id);
      if (bundle.relLookup?.retainerPeriodsByJobOffset && job.id && off > 0 && !bundle.relLookup.retainerPeriodsByJobOffset.has(`${job.id}:${off}`)) {
        bundle.relLookup.retainerPeriodsByJobOffset.set(`${job.id}:${off}`, p);
      }
      const span =
        Number.isInteger(pIdx) && periodSpanByIdx?.has(pIdx)
          ? Math.max(1, periodSpanByIdx.get(pIdx))
          : 1;
      const origCols = p.metadata?.childCols || {};
      const ovClient = origCols["0"] || p.customer_name || job.customer_name || "";
      const ovJob = origCols["1"] || p.job_name || job.job_name || "";
      const ovVat = origCols["34"] ?? p.vat_applicable ?? job.vat_applicable ?? "";

      for (let k = 0; k < span; k++) {
        const ovOff = off + k;
        for (const ek of Object.keys(extraFields)) {
          if (ek.startsWith(`${ovOff}:`)) delete extraFields[ek];
        }
      }
      for (const [cStr, val] of Object.entries(origCols)) {
        if (PROTOTYPE_KEYS.has(cStr)) continue;
        extraFields[`${off}:${cStr}`] = val;
      }
      if ((extraFields[`${off}:0`] === undefined || extraFields[`${off}:0`] === "") && ovClient) {
        extraFields[`${off}:0`] = ovClient;
      }
      if ((extraFields[`${off}:1`] === undefined || extraFields[`${off}:1`] === "") && ovJob) {
        extraFields[`${off}:1`] = ovJob;
      }
      if (
        !Object.prototype.hasOwnProperty.call(origCols, "34") &&
        (extraFields[`${off}:34`] === undefined || extraFields[`${off}:34`] === "") &&
        ovVat !== "" &&
        ovVat !== undefined &&
        ovVat !== null
      ) {
        extraFields[`${off}:34`] = ovVat;
      }
      for (let k = 1; k < span; k++) {
        const ovOff = off + k;
        if (ovClient) extraFields[`${ovOff}:0`] = ovClient;
        if (ovJob) extraFields[`${ovOff}:1`] = ovJob;
        if (ovVat !== "" && ovVat !== undefined && ovVat !== null) extraFields[`${ovOff}:34`] = ovVat;
      }
    }

    const cellNotes = {
      ...(jobPin?.sheet_cell_notes || {}),
      ...(job.cell_notes && typeof job.cell_notes === "object" ? job.cell_notes : {}),
    };
    const calcsObj = extraFields._calcs && typeof extraFields._calcs === "object" ? extraFields._calcs : {};
    const dateCellsRaw = extraFields._dateCells && typeof extraFields._dateCells === "object" ? extraFields._dateCells : {};

    const scalarFallback = {
      0: job.customer_name || "",
      1: job.job_name || "",
      2: job.project_code || "",
      3: job.date_confirmed || "",
      4: job.lead_source || "",
      30: job.uneven_split || "",
      32: job.revenue ?? "",
      33: job.direct_costs ?? "",
      34: job.vat_applicable || "",
      35: job.job_type || "",
      36: job.product_line || "",
      37: job.start_date || "",
      38: job.end_date || "",
      39: job.likelihood_pct ?? "",
      107: job.copied_to_confirmed || "",
    };
    if (job.is_job_costing) {
      if ((scalarFallback[32] === "" || scalarFallback[32] === undefined || scalarFallback[32] === null || Number(scalarFallback[32]) === 0) && job.jc_job_revenue !== null && job.jc_job_revenue !== undefined && Number(job.jc_job_revenue) !== 0) {
        scalarFallback[32] = job.jc_job_revenue;
      }
      if (!scalarFallback[37] && job.jc_start_date) scalarFallback[37] = job.jc_start_date;
      if (!scalarFallback[38] && job.jc_end_date) scalarFallback[38] = job.jc_end_date;
      scalarFallback[10] = job.jc_contractor_costs ?? "";
      scalarFallback[16] = job.jc_external_costs ?? "";
      scalarFallback[17] = job.recharged_expenses ?? "";
    } else if (tabName === "Confirmed") {
      scalarFallback[17] = job.recharged_expenses ?? "";
    }

    const __dateCells = Object.create(null);
    for (const [dk, dv] of Object.entries(dateCellsRaw)) {
      if (!dv) continue;
      const colon = dk.indexOf(":");
      if (colon <= 0) continue;
      const offNum = parseInt(dk.slice(0, colon), 10);
      const colNum = parseInt(dk.slice(colon + 1), 10);
      if (Number.isInteger(offNum) && Number.isInteger(colNum)) {
        __dateCells[`${baseRow0 + offNum}:${colNum}`] = true;
      }
    }
    const dateCellsStub = { __dateCells };

    for (let off = 0; off <= maxOff; off++) {
      const r0 = baseRow0 + off;
      const rowNum = r0 + 1;
      const rawCellsMap = Object.create(null);

      // 1. Non-slot parent/child scalars
      for (let c = 0; c <= 39; c++) {
        if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
        if (job.is_job_costing && (c === 5 || c === 6 || c === 7 || c === 8 || c === 9 || c === 19 || c === 20 || c === 21 || c === 23 || c === 24 || c === 27)) continue;
        const k = `${off}:${c}`;
        let val = "";
        if (off === 0) {
          const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, String(c));
          const hasTyped = Object.prototype.hasOwnProperty.call(scalarFallback, c);
          val = hasTyped
            ? pickTypedOverRawValue({
                typedVal: scalarFallback[c],
                rawVal: hasRaw ? rawScalars[String(c)] : "",
                hasRaw,
                isDateCol: c === 3 || c === 37 || c === 38,
                suppressZeroWithoutRaw: c === 17 || c === 32 || c === 33,
              })
            : (hasRaw ? rawScalars[String(c)] : "");
        } else if (Object.prototype.hasOwnProperty.call(extraFields, k)) {
          val = extraFields[k];
        }
        if (isNonEmptyCell_(val)) rawCellsMap[c] = val;
      }
      if (!Number.isInteger(maxColLimit) || 107 <= maxColLimit) {
        const val107 =
          off === 0
            ? pickTypedOverRawValue({
                typedVal: scalarFallback[107],
                rawVal: Object.prototype.hasOwnProperty.call(rawScalars, "107") ? rawScalars["107"] : "",
                hasRaw: Object.prototype.hasOwnProperty.call(rawScalars, "107"),
              })
            : Object.prototype.hasOwnProperty.call(extraFields, `${off}:107`)
              ? extraFields[`${off}:107`]
              : "";
        if (isNonEmptyCell_(val107)) rawCellsMap[107] = val107;
      }

      if (NOTE_COL_INDICES_2C.includes(0) && cellNotes[`${off}:0`]) {
        notesByRowCol[`${rowNum}:0`] = cellNotes[`${off}:0`];
      }

      // 2. Invoice slots for this row offset
      for (const { item: inv, pin, rowOffset, slotIndex } of mappedInvMeta) {
        if (rowOffset !== off) continue;
        const def = invDefs[slotIndex];
        if (!def) continue;
        const rawCells = Array.isArray(inv.raw_cells) ? inv.raw_cells : [];
        const fallback = [
          inv.amount ?? "",
          inv.invoice_ref || "",
          inv.send_date || "",
          inv.days_to_pay ?? "",
          inv.status || "",
          inv.of_which_recharged ?? "",
          inv.cost_month || "",
        ];
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          const v = pickTypedOverRawValue({
            typedVal: fallback[rel],
            rawVal: rawCells[rel],
            hasRaw: rawCells.length > rel && rawCells[rel] !== undefined && rawCells[rel] !== null && rawCells[rel] !== "",
            isDateCol: rel === 2,
          });
          if (isNonEmptyCell_(v)) rawCellsMap[c] = v;
        }
        const invNote0 = inv.cell_notes?.["0"] || pin?.sheet_cell_notes?.["0"];
        if (invNote0) {
          notesByRowCol[`${rowNum}:${def.startCol}`] = invNote0;
        }
      }

      // 3. Expense slots for this row offset
      for (const { item: exp, pin, rowOffset, slotIndex } of mappedExpMeta) {
        if (rowOffset !== off) continue;
        const def = expDefs[slotIndex];
        if (!def) continue;
        const rawCells = Array.isArray(exp.raw_cells) ? exp.raw_cells : [];
        const fallback = [
          exp.description || "",
          exp.amount ?? "",
          exp.vat_applicable || "",
          exp.received_date || "",
          exp.days_to_pay ?? "",
          exp.status || "",
          exp.external_app_id || "",
        ];
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          const v = pickTypedOverRawValue({
            typedVal: fallback[rel],
            rawVal: rawCells[rel],
            hasRaw: rawCells.length > rel && rawCells[rel] !== undefined && rawCells[rel] !== null && rawCells[rel] !== "",
            isDateCol: rel === 3,
          });
          if (isNonEmptyCell_(v)) rawCellsMap[c] = v;
        }
        const expNote0 = exp.cell_notes?.["0"] || pin?.sheet_cell_notes?.["0"];
        if (expNote0) {
          notesByRowCol[`${rowNum}:${def.startCol}`] = expNote0;
        }
      }

      // 4. Reconciled rollup columns
      const tabRollups = calcsObj.tab?.[String(off)];
      if (tabRollups && typeof tabRollups === "object") {
        for (const [ck, cv] of Object.entries(tabRollups)) {
          const c = parseInt(ck, 10);
          if (!Number.isInteger(c)) continue;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          if (isNonEmptyCell_(cv)) rawCellsMap[c] = cv;
        }
      }
      if (useCalcs) {
        const calcsRollups = calcsObj.calcs?.[String(off)];
        if (calcsRollups && typeof calcsRollups === "object") {
          for (const [ck, cv] of Object.entries(calcsRollups)) {
            const c = parseInt(ck, 10);
            if (!Number.isInteger(c) || !ROLLUP_CALCS_COL_SET.has(c) || LIVE_VECTOR_CALCS_COL_SET.has(c)) continue;
            if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
            if (isNonEmptyCell_(cv)) rawCellsMap[c] = cv;
          }
        }
      }
      if (useCalcsTab && liveCalcsLookup) {
        const liveCols = resolveLiveJobCalcsRow(
          liveCalcsLookup,
          job.id,
          off,
          off > 0 ? (periodIdByBaseOff.get(off) || null) : null
        );
        if (liveCols) {
          for (const [ck, cv] of Object.entries(liveCols)) {
            const c = parseInt(ck, 10);
            if (!Number.isInteger(c)) continue;
            if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
            if (isNonEmptyCell_(cv)) rawCellsMap[c] = cv;
          }
        }
      }

      const liveRollupCols = computeLiveJobParentAndChildRollupCols({
        job,
        tabName,
        off,
        rawScalars,
        scalarFallback,
        mappedInvMeta,
        mappedExpMeta,
        headerRow,
      });
      for (const [ck, cv] of Object.entries(liveRollupCols)) {
        const c = parseInt(ck, 10);
        if (!Number.isInteger(c)) continue;
        if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
        if (isNonEmptyCell_(cv)) rawCellsMap[c] = cv;
        else delete rawCellsMap[c];
      }

      // 5. Format populated sparse fields identically to FORMATTED_VALUE
      const cells = Object.create(null);
      let hasAnyCell = false;
      for (const [ck, rv] of Object.entries(rawCellsMap)) {
        const c = Number(ck);
        const fmtd = formatCellForDisplay("client", displayTabName, r0, c, rv, headerStubGrid, dateCellsStub);
        if (fmtd !== "" && fmtd !== undefined && fmtd !== null) {
          cells[c] = fmtd;
          hasAnyCell = true;
        }
      }

      if (hasAnyCell || (off === 0 && (job.customer_name || job.job_name))) {
        const rec = {
          r0,
          rowNum,
          offset: off,
          baseRow,
          relJob: job,
          relPeriod: off > 0 && periodIdByBaseOff.has(off) ? periods.find((p) => p.id === periodIdByBaseOff.get(off)) || null : null,
          cells,
        };
        rowRecords.push(rec);
        rowsByRowNum.set(rowNum, rec);
        if (rowNum > maxRowNum) maxRowNum = rowNum;
      }
    }
  }

  return {
    headerRow,
    trimmedHeader,
    colMap,
    isJobCosting: resolvedIsJobCosting,
    rowRecords,
    rowsByRowNum,
    notesByRowCol,
    maxRowNum,
  };
}

/**
 * Converts sparse typed `rowRecords` into a compact array indexed by `r0` ONLY
 * for legacy triage/analyzer helpers that index `rows[r0][col]` directly,
 * without serializing 265-wide trailing cells or allocating skipped blank rows.
 */
export function buildCompatRowArrayFromTypedRecords(typed) {
  if (!typed || !Array.isArray(typed.rowRecords)) return [];
  const out = [];
  out[0] = typed.trimmedHeader || [];
  for (const rec of typed.rowRecords) {
    const row = [];
    for (const [ck, val] of Object.entries(rec.cells)) {
      row[Number(ck)] = val;
    }
    out[rec.r0] = row;
  }
  for (let i = 0; i < out.length; i++) {
    if (!Array.isArray(out[i])) out[i] = [];
  }
  return out;
}

/**
 * Builds Portal Confirmed/Pipeline job DTOs directly from normalized SQL bundle
 * (`parsePortalJobsFromFormattedRows` + `attachPortalExtLinks_` equivalent).
 */
export function buildPortalJobsDirectFromBundle(
  bundle,
  tabName = "Confirmed",
  { isJobCosting = false, extLinksMap = null, deletedSigsSet = null } = {}
) {
  const typed = buildTypedJobReadRecordsFromBundle(bundle, tabName, {
    useCalcsTab: true,
    maxColLimit: 265,
    isJobCosting,
  });
  const colMap = typed.colMap;
  const relLookup = bundle?.relLookup || null;

  let realLastRowNum = 0;
  for (let i = typed.rowRecords.length - 1; i >= 0; i--) {
    const c = typed.rowRecords[i].cells;
    if (
      (c[0] && String(c[0]).trim() !== "") ||
      (c[1] && String(c[1]).trim() !== "") ||
      (c[32] !== undefined && String(c[32]).trim() !== "") ||
      (c[33] !== undefined && String(c[33]).trim() !== "") ||
      (tabName === "Confirmed" && c[17] !== undefined && String(c[17]).trim() !== "")
    ) {
      realLastRowNum = typed.rowRecords[i].rowNum;
      break;
    }
  }
  if (realLastRowNum < 2) return [];

  const getByH = (cells, names) => getMappedCellStr_(cells, colMap, names, -1);
  const parsed = [];
  const rowsByNum = typed.rowsByRowNum;
  const portalTodayYmd = getLondonTodayYmd();
  const portalDateRules = bundle?.tenantKeyInfo?.date_adjustment_rules || {};
  let curRowNum = 2;

  while (curRowNum <= realLastRowNum) {
    const rec = rowsByNum.get(curRowNum);
    if (!rec) {
      curRowNum++;
      continue;
    }
    const cells = rec.cells;
    const rowNum = curRowNum;
    const client = getByH(cells, "client");
    const jobName = getByH(cells, ["job name", "job"]);
    const revenue = getByH(cells, ["revenue (proj total / ongoing pm) - excl vat", "revenue"]);
    const directCosts = getByH(cells, ["direct costs (proj total / ongoing pm) - excl vat", "direct costs"]);
    const rechargedExpenses =
      tabName === "Confirmed"
        ? getByH(cells, ["recharged expenses (excl vat)", "recharged expenses", "rechgd exp"]) ||
          (cells[17] !== undefined ? String(cells[17]).trim() : "")
        : "";

    const isParent =
      (revenue && String(revenue).trim() !== "" && Math.abs(parseMoneyLocal_(revenue)) > 0.001) ||
      (directCosts && String(directCosts).trim() !== "" && Math.abs(parseMoneyLocal_(directCosts)) > 0.001) ||
      (rechargedExpenses && String(rechargedExpenses).trim() !== "" && Math.abs(parseMoneyLocal_(rechargedExpenses)) > 0.001);

    if (!client && !jobName && !isParent) {
      curRowNum++;
      continue;
    }

    const rowSig = `${rowNum}:${String(client || "").trim().toLowerCase()}:${String(jobName || "").trim().toLowerCase()}`;
    if (deletedSigsSet && deletedSigsSet.has(rowSig)) {
      curRowNum++;
      continue;
    }

    const rawJobTypeCell = getByH(cells, ["project / retainer", "proj / ret"]);
    const hasExplicitJobType = Boolean(String(rawJobTypeCell || "").trim());
    const projectRetainer = hasExplicitJobType ? rawJobTypeCell : "Project";
    const isRetainer = projectRetainer.toLowerCase().includes("retainer");
    const rawSplitAe = getByH(cells, ["revunevensplit"]) || (cells[30] !== undefined ? String(cells[30]) : "");
    const retResolved = isRetainer
      ? resolveRetainerMetaFromSeriesOrTag_(rec.relJob, rawSplitAe, relLookup?.seriesById, {
          rowRevNum: parseMoneyLocal_(revenue),
          rowDcNum: parseMoneyLocal_(directCosts),
        })
      : { isVariableRetainer: false, varRetainerMeta: null, series: null };
    const varRetainerMeta = retResolved.varRetainerMeta;
    const isVariableRetainer = Boolean(isRetainer && retResolved.isVariableRetainer);
    const isFixedRetainer = isRetainer && !isVariableRetainer;

    let nextRowNum = rowNum + 1;
    const childRows = [];
    const hasIdentityForChildren = Boolean(client) || Boolean(jobName) || Boolean(rec.relJob?.id);
    while (hasIdentityForChildren && nextRowNum <= realLastRowNum) {
      const nextRec = rowsByNum.get(nextRowNum);
      if (!nextRec) break;
      if (rec.relJob?.id && nextRec.relJob?.id) {
        if (nextRec.relJob.id === rec.relJob.id && nextRec.offset > 0) {
          childRows.push({ cells: nextRec.cells, rowNum: nextRowNum });
          nextRowNum++;
          continue;
        }
        break;
      }
      const nc = nextRec.cells;
      const nextClient = getByH(nc, "client");
      const nextJobName = getByH(nc, ["job name", "job"]);
      const nextRev = getByH(nc, ["revenue (proj total / ongoing pm) - excl vat", "revenue"]);
      const nextDC = getByH(nc, ["direct costs (proj total / ongoing pm) - excl vat", "direct costs"]);
      const nextRech =
        tabName === "Confirmed"
          ? getByH(nc, ["recharged expenses (excl vat)", "recharged expenses", "rechgd exp"]) ||
            (nc[17] !== undefined ? String(nc[17]).trim() : "")
          : "";
      const nextStart = getMappedCellStr_(nc, colMap, "start date", 37);
      const nextEnd = getMappedCellStr_(nc, colMap, "end date", 38);
      const nextSplitAe = getByH(nc, ["revunevensplit"]) || (nc[30] !== undefined ? String(nc[30]) : "");
      const hasParentIndicators =
        nextStart !== "" ||
        nextEnd !== "" ||
        Boolean(parseVariableRetainerTag(nextSplitAe)) ||
        (nextRev !== "" && Math.abs(parseMoneyLocal_(nextRev)) >= 0.001) ||
        (nextDC !== "" && Math.abs(parseMoneyLocal_(nextDC)) >= 0.001) ||
        (nextRech !== "" && Math.abs(parseMoneyLocal_(nextRech)) >= 0.001);
      if (hasParentIndicators) break;

      const clientMatches = !nextClient || nextClient.toLowerCase() === String(client || "").toLowerCase();
      const jobMatches =
        (nextJobName && nextJobName.toLowerCase() === String(jobName || "").toLowerCase()) ||
        (!nextJobName && Boolean(
          nc[41] || nc[42] || (tabName === "Confirmed" && (nc[46] || nc[47])) || nc[75] || nc[76]
        ));

      if (clientMatches && jobMatches) {
        childRows.push({ cells: nc, rowNum: nextRowNum });
        nextRowNum++;
      } else {
        break;
      }
    }

    if (tabName === "Pipeline") {
      const copied =
        getByH(cells, ["copied to confirmed tab?", "copied to confirmed?", "copied to confirmed"]) ||
        (cells[107] !== undefined ? String(cells[107]).trim() : "");
      if (["yes", "y", "true"].includes(String(copied).toLowerCase().trim())) {
        curRowNum = nextRowNum;
        continue;
      }
    }

    const invoices = [];
    let currentInvNum = 1;
    const extractInv = (cMap, slot) => {
      const amtH =
        slot === 1
          ? ["project invoice 1 / monthly retainer (excl vat)", "project invoice 1", "inv 1 amount"]
          : [`project invoice ${slot} (excl vat)`, `project invoice ${slot}`, `inv ${slot} amount`];
      const refH = [`inv ${slot} ref`, `inv. ${slot} ref`, `invoice ${slot} ref`, `inv ${slot} reference`, `inv ${slot} no`, `inv ${slot} no.`];
      const dateH = [`inv ${slot} send date`, `inv. ${slot} send date`, `inv ${slot} date`, `inv ${slot} sent date`];
      const daysH = [`inv ${slot} days to pay`, `inv. ${slot} days to pay`, `inv ${slot} days`];
      const statusH = [`inv ${slot} status`, `inv. ${slot} status`, `invoice ${slot} status`, `inv ${slot} status?`, `inv ${slot} state`];
      const rechgdH = [`inv ${slot} of which rechgd`, `inv. ${slot} of which rechgd`, `inv ${slot} recharged`, `inv ${slot} rechgd`];
      const costMonthH = [`inv ${slot} cost month`, `inv. ${slot} cost month`];
      const defaultBase = slot === 1 ? 41 : slot === 2 ? 48 : 55;
      const amt = getByH(cMap, amtH) || (cMap[defaultBase] !== undefined ? String(cMap[defaultBase]).trim() : "");
      const ref = getByH(cMap, refH) || (cMap[defaultBase + 1] !== undefined ? String(cMap[defaultBase + 1]).trim() : "");
      const sendDateRaw = getByH(cMap, dateH) || (cMap[defaultBase + 2] !== undefined ? String(cMap[defaultBase + 2]).trim() : "");
      const days = getByH(cMap, daysH) || (cMap[defaultBase + 3] !== undefined ? String(cMap[defaultBase + 3]).trim() : "") || "30";
      const status = getByH(cMap, statusH) || (cMap[defaultBase + 4] !== undefined ? String(cMap[defaultBase + 4]).trim() : "");
      const ofWhichRechgd =
        tabName === "Confirmed"
          ? getByH(cMap, rechgdH) || (cMap[defaultBase + 5] !== undefined ? String(cMap[defaultBase + 5]).trim() : "")
          : "";
      const costMonth =
        tabName === "Confirmed"
          ? getByH(cMap, costMonthH) || (cMap[defaultBase + 6] !== undefined ? String(cMap[defaultBase + 6]).trim() : "")
          : "";
      if (amt || ref || sendDateRaw || ofWhichRechgd) {
        return {
          num: currentInvNum++,
          ref,
          amount: amt,
          status: canonicalizeInvoiceStatus(status),
          sendDate: formatDateYmd_(sendDateRaw),
          days,
          ...(tabName === "Confirmed" ? { ofWhichRechgd, costMonth } : {}),
        };
      }
      return null;
    };

    const attachInvTranches_ = (relInv) => {
      if (!relInv?.id) return {};
      const trs = relLookup?.paymentTranchesByInvoiceId?.get(relInv.id);
      if (!Array.isArray(trs) || trs.length < 2) return {};
      return {
        paymentTranches: [...trs].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0)),
      };
    };
    const attachExpTranches_ = (relExp) => {
      if (!relExp?.id) return {};
      const trs = relLookup?.paymentTranchesByExpenseId?.get(relExp.id);
      if (!Array.isArray(trs) || trs.length < 2) return {};
      return {
        paymentTranches: [...trs].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0)),
      };
    };
    const relJob = rowsByNum?.get(rowNum)?.relJob || relLookup?.jobsByTabAndRow?.get(`${tabName.toLowerCase()}:${rowNum}`) || null;
    let parentHasInvoice = false;
    for (let s = 1; s <= 3; s++) {
      const inv = extractInv(cells, s);
      if (inv) {
        const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:0:${s - 1}`) : null;
        invoices.push({
          ...inv,
          isChild: false,
          isParent: true,
          ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null, ...attachInvTranches_(relInv) } : {}),
        });
        parentHasInvoice = true;
      }
    }

    const childRetainers = [];
    for (const cr of childRows) {
      const childOffset = cr.rowNum - rowNum;
      if (isFixedRetainer) {
        let childInvSum = 0;
        let childRechgdSum = 0;
        for (let s = 1; s <= 3; s++) {
          const inv = extractInv(cr.cells, s);
          if (inv) {
            const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
            invoices.push({
              ...inv,
              isChild: true,
              childRowNum: cr.rowNum,
              rowOffset: childOffset,
              slotNum: s,
              ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null, ...attachInvTranches_(relInv) } : {}),
            });
            childInvSum += parseMoneyLocal_(inv.amount);
            childRechgdSum += parseMoneyLocal_(inv.ofWhichRechgd);
          }
        }
        const invAmtRaw =
          getByH(cr.cells, ["project invoice 1 / monthly retainer (excl vat)", "project invoice 1", "inv 1 amount"]) ||
          cr.cells[41];
        const invAmt = childInvSum > 0 ? childInvSum : parseMoneyLocal_(invAmtRaw);
        const startRaw = cr.cells[146] !== undefined && String(cr.cells[146]).trim() !== "" ? cr.cells[146] : getByH(cr.cells, ["start month"]);
        const endRaw = cr.cells[147] !== undefined && String(cr.cells[147]).trim() !== "" ? cr.cells[147] : getByH(cr.cells, ["end month"]);
        const monthsRaw = cr.cells[148] !== undefined && String(cr.cells[148]).trim() !== "" ? cr.cells[148] : getByH(cr.cells, ["months"]);
        const revPmRaw = cr.cells[149] !== undefined && String(cr.cells[149]).trim() !== "" ? cr.cells[149] : getByH(cr.cells, ["revenue pm"]);
        const incPmRaw = cr.cells[150] !== undefined && String(cr.cells[150]).trim() !== "" ? cr.cells[150] : getByH(cr.cells, ["income pm"]);
        const dcPmRaw = cr.cells[152] !== undefined && String(cr.cells[152]).trim() !== "" ? cr.cells[152] : getByH(cr.cells, ["3p costs pm"]);
        const startMonth = parseMonthDateToYmd_(startRaw, false);
        const endMonth = parseMonthDateToYmd_(endRaw, true);
        const months = parseInt(monthsRaw, 10) || 1;
        const childPureInvAmt = Math.max(0, invAmt - childRechgdSum);
        const revPm = parseMoneyLocal_(revPmRaw) || (months > 0 ? childPureInvAmt / months : childPureInvAmt);
        const incPm = parseMoneyLocal_(incPmRaw) || revPm;
        const dcPm = parseMoneyLocal_(dcPmRaw) || 0;
        if (invAmt > 0 && startMonth && endMonth) {
          childRetainers.push({ amount: invAmt, startMonth, endMonth, months, revPm, incPm, dcPm });
        } else if ((revPm > 0 || dcPm > 0) && startMonth && endMonth) {
          childRetainers.push({ amount: invAmt, startMonth, endMonth, months, revPm, incPm, dcPm });
        }
      } else {
        for (let s = 1; s <= 3; s++) {
          const inv = extractInv(cr.cells, s);
          if (inv) {
            const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
            invoices.push({
              ...inv,
              isChild: true,
              childRowNum: cr.rowNum,
              rowOffset: childOffset,
              slotNum: s,
              ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null, ...attachInvTranches_(relInv) } : {}),
            });
          }
        }
      }
    }

    const directExpenses = [];
    let currentExpNum = 1;
    const extractExp = (cMap, slot) => {
      const amt = getByH(cMap, [`direct inv ${slot} amt`, `direct inv ${slot} amount`]);
      const desc = getByH(cMap, [`direct inv ${slot} descr.`, `direct inv ${slot} desc`]);
      const vat = getByH(cMap, [`dir inv. ${slot} vat?`, `dir inv ${slot} vat?`, `direct inv ${slot} vat?`]) || "Yes";
      const recDateRaw = getByH(cMap, [`dir inv. ${slot} rec date`, `direct inv ${slot} rec date`]);
      const days = getByH(cMap, [`dir inv ${slot} days to pay`, `dir inv. ${slot} days to pay`]) || "30";
      const status = getByH(cMap, [`dir inv ${slot} status`]) || "";
      const appId = getByH(cMap, [`dir inv ${slot} app id`, `dir inv. ${slot} app id`, `direct inv ${slot} app id`]) || "";
      if (amt || desc || recDateRaw || appId) {
        return {
          num: currentExpNum++,
          desc,
          amount: amt,
          vat,
          recDate: formatDateYmd_(recDateRaw),
          days,
          status: canonicalizeExpenseStatus(status),
          appId,
        };
      }
      return null;
    };

    for (let s = 1; s <= 3; s++) {
      const exp = extractExp(cells, s);
      if (exp) {
        const relExp = relJob ? relLookup.expensesByJobRowSlot?.get(`${relJob.id}:0:${s - 1}`) : null;
        const linkedAdc = relExp?.accounting_direct_cost_id
          ? relLookup.accountingDirectCostById?.get(relExp.accounting_direct_cost_id)
          : null;
        directExpenses.push({
          ...exp,
          isChild: false,
          isParent: true,
          rowOffset: 0,
          ...(relExp
            ? {
                expenseUuid: relExp.id,
                accountingDirectCostId: relExp.accounting_direct_cost_id || null,
                isPlaceholder: Boolean(relExp.is_placeholder),
                overridePaymentDate: String(relExp.override_payment_date || "").trim(),
                overrideNote: String(relExp.override_note || "").trim(),
                overrideStatus: String(relExp.override_status || "").trim(),
                termsDueDate: String(relExp.terms_due_date || "").trim(),
                paymentDateSource: String(relExp.payment_date_source || "").trim(),
                ...extractExpenseCostCategoryForRead(relExp, bundle?.tenantKeyInfo || null),
                ...attachExpTranches_(relExp),
              }
            : {}),
          ...(linkedAdc?.supplier_name ? { vendor: String(linkedAdc.supplier_name).trim() } : {}),
          ...(linkedAdc?.cost_type ? { costType: String(linkedAdc.cost_type).trim() } : {}),
        });
      }
    }
    for (const cr of childRows) {
      const childOffset = cr.rowNum - rowNum;
      for (let s = 1; s <= 3; s++) {
        const exp = extractExp(cr.cells, s);
        if (exp) {
          const relExp = relJob ? relLookup.expensesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
          const linkedAdc = relExp?.accounting_direct_cost_id
            ? relLookup.accountingDirectCostById?.get(relExp.accounting_direct_cost_id)
            : null;
          directExpenses.push({
            ...exp,
            isChild: true,
            childRowNum: cr.rowNum,
            rowOffset: childOffset,
            ...(relExp
              ? {
                  expenseUuid: relExp.id,
                  accountingDirectCostId: relExp.accounting_direct_cost_id || null,
                  isPlaceholder: Boolean(relExp.is_placeholder),
                  overridePaymentDate: String(relExp.override_payment_date || "").trim(),
                  overrideNote: String(relExp.override_note || "").trim(),
                  overrideStatus: String(relExp.override_status || "").trim(),
                  termsDueDate: String(relExp.terms_due_date || "").trim(),
                  paymentDateSource: String(relExp.payment_date_source || "").trim(),
                  ...extractExpenseCostCategoryForRead(relExp, bundle?.tenantKeyInfo || null),
                  ...attachExpTranches_(relExp),
                }
              : {}),
            ...(linkedAdc?.supplier_name ? { vendor: String(linkedAdc.supplier_name).trim() } : {}),
            ...(linkedAdc?.cost_type ? { costType: String(linkedAdc.cost_type).trim() } : {}),
          });
        }
      }
    }

    const startDateRaw = getByH(cells, ["start date", "start month"]);
    const endDateRaw = getByH(cells, ["end date", "end month"]);
    const likelihoodRaw = getByH(cells, ["% likel.", "% likelihood", "% likely", "likelihood"]);
    const likelihood = likelihoodRaw ? formatLikelihood(likelihoodRaw) : (tabName === "Confirmed" ? "100%" : "50%");
    const revNum = parseMoneyLocal_(revenue);
    const dcNum = parseMoneyLocal_(directCosts);
    const parsedLikel = parseFloat(String(likelihood).replace("%", ""));
    const likelihoodNum = !isNaN(parsedLikel)
      ? (String(likelihood).includes("%") || parsedLikel > 1 ? parsedLikel / 100 : parsedLikel)
      : (tabName === "Confirmed" ? 1 : 0.5);
    const startDate = formatDateYmd_(startDateRaw);
    const endDate = formatDateYmd_(endDateRaw);
    let rawEqStart = cells[146] !== undefined && String(cells[146]).trim() !== "" ? cells[146] : (getByH(cells, ["start month"]) || startDateRaw);
    let rawErEnd = cells[147] !== undefined && String(cells[147]).trim() !== "" ? cells[147] : (getByH(cells, ["end month"]) || endDateRaw);
    if (!hasExplicitJobType && startDateRaw) {
      const fbDates = computeParentJobDatesAndMonths_({
        jobType: "Project",
        alSerial: parseDateToExcelSerial(startDateRaw),
        amSerial: parseDateToExcelSerial(endDateRaw),
        likelihoodPct: likelihoodNum,
        copiedToConfirmed: /^(yes|true|1)$/i.test(String(cells[107] ?? relJob?.copied_to_confirmed ?? "").trim()),
        dateRules: bundle?.tenantKeyInfo?.date_adjustment_rules || {},
        isPipeline: tabName === "Pipeline",
        todaySerial: getLondonTodaySerial_(),
      });
      if (fbDates.eqSerial !== null) rawEqStart = fbDates.eqSerial;
      if (fbDates.erSerial !== null) rawErEnd = fbDates.erSerial;
    }
    const addedMeta = extractJobAddedMeta(relJob);

    const rawExt =
      (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) ||
      extLinksMap?.byTabRow?.[`${tabName}:${rowNum}`] ||
      null;
    const cleanExt = rawExt ? sanitizeExternalLinksForPortal(rawExt) : null;

    const jobObj = {
      id: `${tabName.toLowerCase()}-${rowNum}`,
      jobUuid: relJob?.id || null,
      retainerSeriesId: relJob?.retainer_series_id || null,
      ...(addedMeta.addedAt ? { addedAt: addedMeta.addedAt } : {}),
      ...(addedMeta.addedSource ? { addedSource: addedMeta.addedSource } : {}),
      ...(addedMeta.createdAt ? { createdAt: addedMeta.createdAt } : {}),
      rowNumber: rowNum,
      type: tabName,
      isJobCosting,
      client: client || NO_CLIENT_NAME_LABEL,
      jobName: jobName || `Job #${rowNum}`,
      revenue,
      revNum,
      directCosts,
      dcNum,
      rechargedExpenses,
      ...(isJobCosting
        ? {
            fixedVariable: "",
            jobRevenue: String(revNum || ""),
            contractorCosts: cells[10] !== undefined ? String(cells[10]).trim() : "",
            equivDays: cells[12] !== undefined ? String(cells[12]).trim() : "",
            equivContractorCosts: cells[13] !== undefined ? String(cells[13]).trim() : "",
            contractorCostsCheck: cells[14] !== undefined ? String(cells[14]).trim() : "",
            externalCosts: cells[16] !== undefined ? String(cells[16]).trim() : "",
            propSuccFeePct: "",
            propSuccFeeAmt: "",
            propSuccFeeRec: "",
            invNo: "",
          }
        : {}),
      ...extractWave10JobModalFieldsFromRelJob(relJob, cells, bundle?.tenantKeyInfo || null),
      ...(relJob?.extra_fields?._matchContractorToBills ? { matchContractorToBills: true } : {}),
      leftToInvoice: cells[74] !== undefined ? String(cells[74]).trim() : "",
      grossProfit: getByH(cells, ["gross profit"]),
      grossMargin: getByH(cells, ["margin", "gross profit margin"]),
      productLine: getByH(cells, ["prod. line", "product line"]),
      leadSource: getByH(cells, ["lead src", "lead source"]),
      projectRetainer,
      isVariableRetainer,
      ...(varRetainerMeta ? { varRetainerMeta } : {}),
      ...(cleanExt ? { externalSheetLinks: cleanExt } : {}),
      ...(() => {
        const pOv = buildPeriodDirectCostOverridesForJob_(relJob, relLookup, isFixedRetainer);
        const rOv = buildPeriodRevenueOverridesForJob_(relJob, relLookup, isFixedRetainer);
        return {
          ...(pOv ? { periodDirectCostOverrides: pOv } : {}),
          ...(rOv ? { periodRevenueOverrides: rOv } : {}),
        };
      })(),
      startDate,
      endDate,
      noEndDate: Boolean(relJob?.no_end_date || isNoEndDateSentinel(endDate)),
      likelihood,
      likelihoodNum,
      weightedRevenue: Math.round(revNum * likelihoodNum),
      vat: getByH(cells, ["vat?", "vat"]),
      projectCode: getByH(cells, ["project code"]),
      dateConfirmed: formatDateYmd_(getByH(cells, ["date conf", "date originally added to pipeline", "date added", "date confirmed"])),
      ...(() => {
        const bm = extractJobBookingsMeta(relJob);
        return bm.excludeFromBookings
          ? {
              excludeFromBookings: true,
              excludeFromBookingsReason: bm.excludeFromBookingsReason || "",
            }
          : {};
      })(),
      invoices,
      directExpenses,
      childRowNumbers: childRows.map((cr) => cr.rowNum),
      hasChildRows: childRows.length > 0,
      parentHasInvoice,
      parentId: rowNum - 2,
      isParent: true,
      totalAmount: revNum,
      totalRev: revenue,
      totalDC: directCosts,
      eqStartDate: parseMonthDateToYmd_(rawEqStart, false),
      erEndDate: parseMonthDateToYmd_(rawErEnd, true),
      adjStartDate: parseMonthDateToYmd_(rawEqStart, false),
      adjEndDate: parseMonthDateToYmd_(rawErEnd, true),
      ...(tabName === "Pipeline" ? buildPushedDateFields({ jobType: projectRetainer, startDate: startDateRaw, endDate: endDateRaw, noEndDate: Boolean(relJob?.no_end_date || isNoEndDateSentinel(endDate)), likelihoodPct: likelihoodNum, copiedToConfirmed: false, dateRules: portalDateRules, isPipeline: true, todayYmd: portalTodayYmd }) : {}),
      ...(() => {
        const extra = {};
        const tkiCurrency = String(bundle?.tenantKeyInfo?.primary_currency || bundle?.tenantKeyInfo?.currency_code || bundle?.tenantKeyInfo?.key_info_extra?.currencyCode || "GBP").trim().toUpperCase();
        const jCurrency = String(relJob?.currency_code || relJob?.raw_scalars?.currencyCode || "").trim().toUpperCase();
        const rawFx = Number(relJob?.fx_rate ?? relJob?.exchange_rate ?? relJob?.currency_rate ?? relJob?.raw_scalars?.exchangeRate ?? relJob?.raw_scalars?.fxRate);
        if (jCurrency && jCurrency !== tkiCurrency && Number.isFinite(rawFx) && rawFx > 0) {
          extra.fxMult = rawFx;
        }
        const recRows = relJob?.id ? relLookup?.jobRecognitionSchedulesByJobId?.get(relJob.id) : null;
        if (Array.isArray(recRows) && recRows.length > 0) {
          const hasClosedPin = recRows.some(
            (rr) => rr?.revenue_mode === "closed_pin" || rr?.direct_cost_mode === "closed_pin"
          );
          const hasCustomDc =
            recRows.some((rr) => rr?.direct_cost_mode && rr.direct_cost_mode !== "follow_revenue") ||
            ["auto_even", "custom_schedule"].includes(String(relJob?.direct_cost_phasing_mode || "").trim().toLowerCase());
          if (hasClosedPin) extra.hasClosedPinSchedule = true;
          if (hasCustomDc) {
            const dcMap = {};
            const shortMos = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
            const jMonths = buildJobDeliveryMonthsList(relJob?.start_date, relJob?.end_date);
            const compiled = compileJobRecognitionSchedule({
              months: jMonths,
              scheduleRows: recRows,
              totalRevenue: Number(relJob?.revenue) || 0,
              totalDirectCosts: Number(relJob?.direct_costs) || 0,
              recognitionMode: String(relJob?.recognition_mode || "straight_line"),
              directCostPhasingMode: String(relJob?.direct_cost_phasing_mode || "follow_revenue"),
            });
            for (const mr of compiled?.months || []) {
              const ym = String(mr?.periodYm || "").trim();
              if (!/^\d{4}-\d{2}$/.test(ym)) continue;
              const mKey = `${shortMos[Number(ym.slice(5, 7)) - 1]}-${ym.slice(2, 4)}`;
              dcMap[mKey] = Number(mr?.directCostAmount) || 0;
            }
            if (Object.keys(dcMap).length > 0) extra.directCostSplitMap = dcMap;
          }
        }
        return extra;
      })(),
      splitStr: getByH(cells, ["revunevensplit"]) || (cells[30] !== undefined ? String(cells[30]) : ""),
      hasSplit: getByH(cells, ["has split"]) || (cells[253] !== undefined ? String(cells[253]) : ""),
      origBaseRev: getByH(cells, ["orig base rev"]) || (cells[258] !== undefined ? String(cells[258]) : ""),
      origBaseIncome: getByH(cells, ["orig base income"]) || (cells[259] !== undefined ? String(cells[259]) : ""),
      childRetainers: childRetainers.length > 0 ? childRetainers : undefined,
    };

    invoices.forEach((inv, idx) => {
      const slot = idx + 1;
      jobObj[`inv${slot}Amount`] = inv.amount;
      jobObj[`inv${slot}Ref`] = inv.ref;
      jobObj[`inv${slot}SendDate`] = inv.sendDate;
      jobObj[`inv${slot}Days`] = inv.days;
      jobObj[`inv${slot}Status`] = inv.status;
      jobObj[`inv${slot}IsChild`] = !!inv.isChild;
      if (tabName === "Confirmed") {
        jobObj[`inv${slot}OfWhichRechgd`] = inv.ofWhichRechgd || "";
        jobObj[`inv${slot}CostMonth`] = inv.costMonth || "";
      }
    });
    directExpenses.forEach((exp, idx) => {
      const slot = idx + 1;
      jobObj[`dirInv${slot}Amount`] = exp.amount;
      jobObj[`dirInv${slot}Desc`] = exp.desc;
      jobObj[`dirInv${slot}Vat`] = exp.vat;
      jobObj[`dirInv${slot}RecDate`] = exp.recDate;
      jobObj[`dirInv${slot}SendDate`] = exp.recDate;
      jobObj[`dirInv${slot}Days`] = exp.days;
      jobObj[`dirInv${slot}Status`] = exp.status;
    });

    parsed.push(jobObj);
    curRowNum = nextRowNum;
  }

  parsed.sort((a, b) => {
    const dA = a.startDate ? new Date(a.startDate).getTime() : 0;
    const dB = b.startDate ? new Date(b.startDate).getTime() : 0;
    return (isNaN(dB) ? 0 : dB) - (isNaN(dA) ? 0 : dA);
  });

  return parsed;
}

function buildAssignmentSlotRowData_(rowNum, cells, isParent) {
  return {
    rowNum,
    isParent,
    client: getCellRawStr_(cells, 0),
    jobName: getCellRawStr_(cells, 1),
    projectCode: getCellRawStr_(cells, 2),
    rechargedExpenses: getCellRawStr_(cells, 17),
    splitStr: getCellRawStr_(cells, 30),
    revenue: getCellRawStr_(cells, 32),
    directCosts: getCellRawStr_(cells, 33),
    vat: getCellRawStr_(cells, 34),
    projectRetainer: getCellRawStr_(cells, 35),
    startDate: getCellRawStr_(cells, 37),
    endDate: getCellRawStr_(cells, 38),
    leftToInvoice: getCellRawStr_(cells, 74),
    likelihood: null,
    copiedToConf: null,
    invoiceSlots: INV_SLOT_COLS.map(({ slotNum, base }) => ({
      slotNum,
      amount: getCellRawStr_(cells, base),
      ref: getCellRawStr_(cells, base + 1),
      sentDate: getCellRawStr_(cells, base + 2),
      daysToPay: getCellRawStr_(cells, base + 3),
      status: canonicalizeInvoiceStatus(getCellRawStr_(cells, base + 4)),
      ofWhichRechgd: getCellRawStr_(cells, base + 5),
      costMonth: getCellRawStr_(cells, base + 6),
      highlighted: false,
    })),
    expenseSlots: EXP_SLOT_COLS.map(({ slotNum, base }) => ({
      slotNum,
      description: getCellRawStr_(cells, base),
      amount: getCellRawStr_(cells, base + 1),
      vat: getCellRawStr_(cells, base + 2),
      date: getCellRawStr_(cells, base + 3),
      daysToPay: getCellRawStr_(cells, base + 4),
      status: canonicalizeExpenseStatus(getCellRawStr_(cells, base + 5)),
      transactionId: getCellRawStr_(cells, base + 6),
      highlighted: false,
    })),
  };
}

function enrichWorkspaceJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum) {
  if (!relJob || !Array.isArray(jobRows)) return;
  for (const r of jobRows) {
    const rowOffset = Number(r.rowNum) - parentRowNum;
    if (r.isParent) {
      r.jobUuid = relJob.id;
      r.retainerSeriesId = relJob.retainer_series_id || null;
    } else if (rowOffset > 0 && relLookup?.retainerPeriodsByJobOffset) {
      const pRec = relLookup.retainerPeriodsByJobOffset.get(`${relJob.id}:${rowOffset}`);
      if (pRec?.id) r.retainerPeriodId = pRec.id;
    }
    if (Array.isArray(r.invoiceSlots)) {
      r.invoiceSlots = r.invoiceSlots.map((slot) => {
        const relInv = relLookup?.invoicesByJobRowSlot?.get(`${relJob.id}:${rowOffset}:${Number(slot.slotNum) - 1}`);
        return relInv
          ? { ...slot, invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null }
          : slot;
      });
    }
    if (Array.isArray(r.expenseSlots)) {
      r.expenseSlots = r.expenseSlots.map((slot) => {
        const relExp = relLookup?.expensesByJobRowSlot?.get(`${relJob.id}:${rowOffset}:${Number(slot.slotNum) - 1}`);
        return relExp
          ? { ...slot, expenseUuid: relExp.id, accountingDirectCostId: relExp.accounting_direct_cost_id || null }
          : slot;
      });
    }
  }
}

/**
 * Shared grouped job-slot builder for Direct Costs & Invoice assignment endpoints.
 */
function buildAssignmentJobsDirectFromBundle_(
  relBundle,
  { mode = "direct_costs", showAll = false, sharedMeta = /** @type {any} */ ({}), extLinksMap = null }
) {
  const typed = buildTypedJobReadRecordsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 });
  const isJobCosting = isJobCostingStyle({ headers: typed.trimmedHeader || [] });
  const relLookup = relBundle?.relLookup || null;
  const rowsByNum = typed.rowsByRowNum;
  const maxRowNum = typed.maxRowNum;
  const sixMonthsAgo = new Date();
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

  const jobs = [];
  let ri = 2;
  while (ri <= maxRowNum) {
    const rec = rowsByNum.get(ri);
    if (!rec) {
      ri++;
      continue;
    }
    const cells = rec.cells;
    const client = String(cells[0] || "").trim();
    const jobName = String(cells[1] || "").trim();
    if (!client && !jobName) {
      ri++;
      continue;
    }

    const parentRowNum = ri;
    const jobRows = [buildAssignmentSlotRowData_(parentRowNum, cells, true)];
    let cj = ri + 1;
    while (cj <= maxRowNum) {
      const nextRec = rowsByNum.get(cj);
      if (!nextRec) break;
      if (rec.relJob?.id && nextRec.relJob?.id && nextRec.relJob.id !== rec.relJob.id) break;
      const next = nextRec.cells;
      const nc = String(next[0] || "").trim();
      const nj = String(next[1] || "").trim();
      const nRevenue = String(next[32] || "").trim();
      const nBudget = parseFloat(String(next[33] || "").replace(/[£$€,\s]/g, "")) || 0;
      const nStart = String(next[37] || "").trim();
      const nRecharged = parseFloat(String(next[17] || "").replace(/[£$€,\s]/g, "")) || 0;
      const childMatch =
        mode === "invoice"
          ? nc === client && nj === jobName && !nRevenue && !nBudget && !nRecharged && !nStart
          : nc === client && nj === jobName && !nRevenue && !nBudget && !nStart;
      if (childMatch) {
        jobRows.push(buildAssignmentSlotRowData_(cj, next, false));
        cj++;
      } else {
        break;
      }
    }
    ri = cj;

    let passesFilter = Boolean(showAll);
    let metricKey = "unreceivedCosts";
    let metricVal = 0;

    if (mode === "direct_costs") {
      const budgetNum = parseFloat(String(cells[33] || "").replace(/[£$€,\s]/g, "")) || 0;
      let realCostsTotal = 0;
      let hasAnyExpenses = false;
      for (const jr of jobRows) {
        for (const slot of jr.expenseSlots) {
          const isReal = (slot.transactionId || slot.description) && !isPlaceholderExpense(slot);
          if (isReal) {
            realCostsTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
            hasAnyExpenses = true;
          } else if (slot.amount || slot.description || slot.transactionId) {
            hasAnyExpenses = true;
          }
        }
      }
      metricVal = budgetNum - realCostsTotal;
      if (!passesFilter) {
        const hasDirectCosts = budgetNum > 0 || hasAnyExpenses;
        const parentStart = parseSheetDateStrict_(cells[37]);
        const parentEnd = parseSheetDateStrict_(cells[38]);
        let hasRecentDate = (parentStart && parentStart >= sixMonthsAgo) || (parentEnd && parentEnd >= sixMonthsAgo);
        if (!hasRecentDate) {
          for (const jr of jobRows) {
            const rStart = parseSheetDateStrict_(jr.startDate);
            const rEnd = parseSheetDateStrict_(jr.endDate);
            if ((rStart && rStart >= sixMonthsAgo) || (rEnd && rEnd >= sixMonthsAgo)) {
              hasRecentDate = true;
              break;
            }
            for (const slot of jr.expenseSlots) {
              const sDate = parseSheetDateStrict_(slot.date);
              if (sDate && sDate >= sixMonthsAgo) {
                hasRecentDate = true;
                break;
              }
            }
            if (hasRecentDate) break;
          }
        }
        passesFilter = hasDirectCosts && hasRecentDate;
      }
    } else {
      metricKey = "uninvoicedAmount";
      const rechargedNum = parseFloat(String(cells[17] || "").replace(/[£$€,\s]/g, "")) || 0;
      const revenueNum = parseFloat(String(cells[32] || "").replace(/[£$€,\s]/g, "")) || 0;
      let realInvoicedTotal = 0;
      for (const jr of jobRows) {
        for (const slot of jr.invoiceSlots) {
          const ref = String(slot.ref || "").trim();
          const isReal = ref && !isPlaceholderInvoice(ref, slot.status) && !isDraftInvoice(ref, slot.status);
          if (isReal) realInvoicedTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
        }
      }
      metricVal = revenueNum + rechargedNum - realInvoicedTotal;
      if (!passesFilter) passesFilter = metricVal > 0;
    }

    if (!passesFilter) continue;

    const relJob = rowsByNum?.get(parentRowNum)?.relJob || relLookup?.jobsByTabAndRow?.get(`confirmed:${parentRowNum}`) || null;
    const retResolvedAsg = String(getCellRawStr_(cells, 35) || "").toLowerCase().includes("retainer")
      ? resolveRetainerMetaFromSeriesOrTag_(relJob, getCellRawStr_(cells, 30), relLookup?.seriesById)
      : { isVariableRetainer: false, varRetainerMeta: null };
    const vrMeta = retResolvedAsg.varRetainerMeta;
    const isVarRet = retResolvedAsg.isVariableRetainer;
    const extLinks = (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) || extLinksMap?.byTabRow?.[`Confirmed:${parentRowNum}`] || null;
    if (relJob) enrichWorkspaceJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
    const isFixedRetAsg =
      String(getCellRawStr_(cells, 35) || "").toLowerCase().includes("retainer") && !isVarRet;
    const asgPeriodOv = buildPeriodDirectCostOverridesForJob_(relJob, relLookup, isFixedRetAsg);
    const asgPeriodRevOv = buildPeriodRevenueOverridesForJob_(relJob, relLookup, isFixedRetAsg);
    if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
    if (isVarRet && jobRows[0]) {
      jobRows[0].isVariableRetainer = true;
      if (vrMeta) jobRows[0].varRetainerMeta = vrMeta;
    }
    jobs.push({
      client,
      jobName,
      projectCode: cells[2] || "",
      isJobCosting,
      ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || null } : {}),
      isVariableRetainer: isVarRet,
      ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
      ...(asgPeriodOv ? { periodDirectCostOverrides: asgPeriodOv } : {}),
      ...(asgPeriodRevOv ? { periodRevenueOverrides: asgPeriodRevOv } : {}),
      ...(extLinks ? { externalSheetLinks: extLinks } : {}),
      rows: jobRows,
      [metricKey]: metricVal,
    });
  }

  const sortedJobs = sortAssignmentJobsByRelevanceLocal_(jobs);
  if (mode === "direct_costs") {
    return {
      success: true,
      schemaV: 2,
      jobs: sortedJobs,
      directCostsMode: sharedMeta.directCostsMode || "Contractors",
    };
  }
  const accountingTool = sharedMeta.accountingTool || "None";
  return {
    success: true,
    schemaV: 2,
    jobs: sortedJobs,
    accountingTool,
    crmTool: sharedMeta.crmTool || "None",
    crmDrives: sharedMeta.crmDrives || "NA",
    hasAccountingIntegration: isSupportedAccountingTool(accountingTool),
  };
}

export function buildDirectCostsJobsDirectFromBundle(relBundle, opts = {}) {
  return buildAssignmentJobsDirectFromBundle_(relBundle, { ...opts, mode: "direct_costs" });
}

export function buildInvoiceJobsDirectFromBundle(relBundle, opts = {}) {
  return buildAssignmentJobsDirectFromBundle_(relBundle, { ...opts, mode: "invoice" });
}

/**
 * Direct typed replacement for `handleGetAllClientJobs` (`workspacesJobsService.js`).
 */
export function buildAllClientJobsDirectFromBundle(
  relBundle,
  {
    tabName = "All",
    sbCtx = null,
    shared = /** @type {any} */ ({}),
    extLinksMap = null,
    deletedConfEntries = new Set(),
    deletedPipeEntries = new Set(),
    tki = null,
    crmOverridesMap = null,
  } = {}
) {
  const relLookup = relBundle?.relLookup || null;
  const typedConf = tabName !== "Pipeline" ? buildTypedJobReadRecordsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 }) : null;
  const typedPipe = tabName !== "Confirmed" ? buildTypedJobReadRecordsFromBundle(relBundle, "Pipeline", { maxColLimit: 107 }) : null;

  let productLines = [...(shared.productLines || [])];
  let leadSources = [...(shared.leadSources || [])];
  const accountingTool = shared.accountingTool || "None";
  const crmTool = shared.crmTool || "None";
  const crmDrives = shared.crmDrives || "NA";
  const noEndDateRetainerMonths = shared.noEndDateRetainerMonths || 18;
  const jobCostingStyle = shared.jobCostingStyle || "Standard";
  const standardChargeOutRate = shared.standardChargeOutRate || 0;
  const contractorDayRate = shared.contractorDayRate || 0;
  const splitEnabled = Boolean(shared.splitEnabled);
  const splitMethod = shared.splitMethod || "EvenByMonth";
  const allJobsTodayYmd = getLondonTodayYmd();
  const allJobsDateRules = (tki || relBundle?.tenantKeyInfo || shared?.tenantKeyInfo)?.date_adjustment_rules || {};

  let pipelineCopiedColIdx = 107;
  if (typedPipe?.trimmedHeader?.length > 0) {
    const found = typedPipe.trimmedHeader.findIndex((h) => {
      const s = String(h || "").trim().toLowerCase();
      return s.includes("copied") || s.includes("conf?");
    });
    if (found !== -1) pipelineCopiedColIdx = found;
  }

  const isJobCosting = isJobCostingStyle({
    keyInfoD11: jobCostingStyle,
    headers: typedConf?.trimmedHeader || typedPipe?.trimmedHeader || [],
  });

  const parseTabJobs = (typed, currentTab) => {
    if (!typed) return [];
    const deletedEntriesSet = currentTab === "Pipeline" ? deletedPipeEntries : deletedConfEntries;
    const notesByRowCol = typed.notesByRowCol || {};
    const getNote = (rowNum, colIdx) => notesByRowCol[`${rowNum}:${colIdx}`] || "";
    const rowsByNum = typed.rowsByRowNum;
    const maxRowNum = typed.maxRowNum;

    const buildRowData = (rowNum, cells, isParent) => ({
      rowNum,
      isParent,
      tabName: currentTab,
      isJobCosting,
      note: getNote(rowNum, 0),
      client: getCellRawStr_(cells, 0),
      jobName: getCellRawStr_(cells, 1),
      projectCode: getCellRawStr_(cells, 2),
      dateConf: getCellRawStr_(cells, 3),
      leadSrc: getCellRawStr_(cells, 4),
      unevenSplit: getCellRawStr_(cells, 30),
      revenue: getCellRawStr_(cells, 32),
      directCosts: getCellRawStr_(cells, 33),
      vat: getCellRawStr_(cells, 34),
      projectRetainer: getCellRawStr_(cells, 35),
      prodLine: getCellRawStr_(cells, 36),
      startDate: getCellRawStr_(cells, 37),
      endDate: getCellRawStr_(cells, 38),
      rechargedExpenses: currentTab === "Confirmed" ? getCellRawStr_(cells, 17) : "",
      ...(isJobCosting
        ? {
            fixedVariable: "",
            jobRevenue: getCellRawStr_(cells, 32),
            contractorCosts: getCellRawStr_(cells, 10),
            equivDays: getCellRawStr_(cells, 12),
            equivContractorCosts: getCellRawStr_(cells, 13),
            contractorCostsCheck: getCellRawStr_(cells, 14),
            externalCosts: getCellRawStr_(cells, 16),
            propSuccFeePct: "",
            propSuccFeeAmt: "",
            propSuccFeeRec: "",
            invNo: "",
          }
        : {}),
      ...extractWave10JobModalFieldsFromRelJob(
        rowsByNum?.get(rowNum)?.relJob || relLookup?.jobsByTabAndRow?.get(`${currentTab.toLowerCase()}:${rowNum}`) || null,
        cells,
        tki || relBundle?.tenantKeyInfo || null
      ),
      ...(rowsByNum?.get(rowNum)?.relJob?.extra_fields?._matchContractorToBills || relLookup?.jobsByTabAndRow?.get(`${currentTab.toLowerCase()}:${rowNum}`)?.extra_fields?._matchContractorToBills
        ? { matchContractorToBills: true }
        : {}),
      likelihood:
        currentTab === "Pipeline"
          ? formatLikelihood(getCellRawStr_(cells, 39))
          : formatLikelihood(getCellRawStr_(cells, 39)) || "100%",
      copiedToConf: currentTab === "Pipeline" ? getCellRawStr_(cells, pipelineCopiedColIdx) : null,
      leftToInvoice: getCellRawStr_(cells, 74),
      costsOutstanding: getCellRawStr_(cells, 106),
      invoiceSlots: INV_SLOT_COLS.map(({ slotNum, base }) => ({
        slotNum,
        amount: getCellRawStr_(cells, base),
        ref: getCellRawStr_(cells, base + 1),
        sentDate: getCellRawStr_(cells, base + 2),
        daysToPay: getCellRawStr_(cells, base + 3),
        status: canonicalizeInvoiceStatus(getCellRawStr_(cells, base + 4)),
        ofWhichRechgd: currentTab === "Confirmed" ? getCellRawStr_(cells, base + 5) : "",
        costMonth: currentTab === "Confirmed" ? getCellRawStr_(cells, base + 6) : "",
        highlighted: false,
        note: getNote(rowNum, base),
      })),
      expenseSlots: EXP_SLOT_COLS.map(({ slotNum, base }) => ({
        slotNum,
        description: getCellRawStr_(cells, base),
        amount: getCellRawStr_(cells, base + 1),
        vat: getCellRawStr_(cells, base + 2),
        date: getCellRawStr_(cells, base + 3),
        daysToPay: getCellRawStr_(cells, base + 4),
        status: canonicalizeExpenseStatus(getCellRawStr_(cells, base + 5)),
        transactionId: getCellRawStr_(cells, base + 6),
        highlighted: false,
        note: getNote(rowNum, base),
      })),
    });

    const tabJobs = [];
    const startRowNum = 2;
    let ri = startRowNum;
    while (ri <= maxRowNum) {
      const rec = rowsByNum.get(ri);
      if (!rec) {
        ri++;
        continue;
      }
      const cells = rec.cells;
      const parentRowNum = ri;
      const client = String(cells[0] || "").trim();
      const jobName = String(cells[1] || "").trim();
      if (!client && !jobName) {
        ri++;
        continue;
      }
      const rowSig = `${parentRowNum}:${client.toLowerCase()}:${jobName.toLowerCase()}`;
      if (deletedEntriesSet.has(rowSig)) {
        ri++;
        continue;
      }

      /** @type {any[]} */
      const jobRows = [buildRowData(parentRowNum, cells, true)];
      let cj = ri + 1;
      while (cj <= maxRowNum) {
        const nextRec = rowsByNum.get(cj);
        if (!nextRec) break;
        const next = nextRec.cells;
        const nc = String(next[0] || "").trim();
        const nj = String(next[1] || "").trim();
        const nRecharged = currentTab === "Confirmed" ? String(next[17] || "").trim() : "";
        const nRevenue = String(next[32] || "").trim();
        const nStart = String(next[37] || "").trim();
        const nEnd = String(next[38] || "").trim();

        const hasParentIndicators =
          nStart !== "" ||
          nEnd !== "" ||
          (nRevenue !== "" && parseFloat(String(nRevenue).replace(/[^0-9.-]/g, "")) > 0) ||
          (nRecharged !== "" && parseFloat(String(nRecharged).replace(/[^0-9.-]/g, "")) > 0);
        if (hasParentIndicators) break;

        const clientMatches = !nc || nc.toLowerCase() === client.toLowerCase();
        const jobMatches =
          (nj && nj.toLowerCase() === jobName.toLowerCase()) ||
          (!nj && (next[41] || next[42] || (currentTab === "Confirmed" && (next[46] || next[47])) || next[75] || next[76]));

        if (clientMatches && jobMatches) {
          jobRows.push(buildRowData(cj, next, false));
          cj++;
        } else {
          break;
        }
      }
      ri = cj;

      if (currentTab === "Pipeline") {
        const parentCopiedVal = String(getCellRawStr_(cells, pipelineCopiedColIdx) || "").trim().toLowerCase();
        if (parentCopiedVal === "yes" || parentCopiedVal === "y") continue;
      }

      const relJob = rowsByNum?.get(parentRowNum)?.relJob || relLookup?.jobsByTabAndRow?.get(`${currentTab.toLowerCase()}:${parentRowNum}`) || null;
      const retResolvedTab = String(getCellRawStr_(cells, 35) || "").toLowerCase().includes("retainer")
        ? resolveRetainerMetaFromSeriesOrTag_(relJob, getCellRawStr_(cells, 30), relLookup?.seriesById)
        : { isVariableRetainer: false, varRetainerMeta: null };
      const vrMeta = retResolvedTab.varRetainerMeta;
      const isVarRet = retResolvedTab.isVariableRetainer;
      const extLinks =
        (relJob?.id && extLinksMap?.byJobId?.[relJob.id]) ||
        extLinksMap?.byTabRow?.[`${currentTab}:${parentRowNum}`] ||
        null;
      if (relJob) {
        enrichWorkspaceJobRowsWithRelLookup_(jobRows, relJob, relLookup, parentRowNum);
        if (extLinks && jobRows[0]) jobRows[0].externalSheetLinks = extLinks;
      } else if (extLinks) {
        jobRows.forEach((r) => {
          if (r.isParent) r.externalSheetLinks = extLinks;
        });
      }
      const addedMeta = extractJobAddedMeta(relJob);
      const pushedFields = currentTab === "Pipeline" ? buildPushedDateFields({ jobType: getCellRawStr_(cells, 35) || "Project", startDate: getCellRawStr_(cells, 37), endDate: getCellRawStr_(cells, 38), noEndDate: Boolean(relJob?.no_end_date || isNoEndDateSentinel(getCellRawStr_(cells, 38))), likelihoodPct: getCellRawStr_(cells, 39), copiedToConfirmed: getCellRawStr_(cells, pipelineCopiedColIdx), dateRules: allJobsDateRules, isPipeline: true, todayYmd: allJobsTodayYmd }) : {};
      tabJobs.push({
        id: `${currentTab.toLowerCase()}_${parentRowNum}`,
        jobUuid: relJob?.id || null,
        retainerSeriesId: relJob?.retainer_series_id || null,
        ...(addedMeta.addedAt ? { addedAt: addedMeta.addedAt } : {}),
        ...(addedMeta.addedSource ? { addedSource: addedMeta.addedSource } : {}),
        ...(addedMeta.createdAt ? { createdAt: addedMeta.createdAt } : {}),
        tabName: currentTab,
        status: currentTab,
        isJobCosting,
        ...(relJob?.extra_fields?._matchContractorToBills ? { matchContractorToBills: true } : {}),
        client,
        jobName,
        projectCode: cells[2] || "",
        copiedToConf: currentTab === "Pipeline" ? getCellRawStr_(cells, pipelineCopiedColIdx) : null,
        note: getNote(parentRowNum, 0),
        isVariableRetainer: isVarRet,
        ...(vrMeta ? { varRetainerMeta: vrMeta } : {}),
        ...(extLinks ? { externalSheetLinks: extLinks } : {}),
        ...pushedFields,
        ...(() => {
          const isFixedRetAll =
            String(getCellRawStr_(cells, 35) || "").toLowerCase().includes("retainer") && !isVarRet;
          const pOv = buildPeriodDirectCostOverridesForJob_(relJob, relLookup, isFixedRetAll);
          const rOv = buildPeriodRevenueOverridesForJob_(relJob, relLookup, isFixedRetAll);
          return {
            ...(pOv ? { periodDirectCostOverrides: pOv } : {}),
            ...(rOv ? { periodRevenueOverrides: rOv } : {}),
          };
        })(),
        rows: jobRows,
      });
    }
    return tabJobs;
  };

  let jobs = [];
  if (tabName === "All" || !tabName) {
    jobs = [...parseTabJobs(typedConf, "Confirmed"), ...parseTabJobs(typedPipe, "Pipeline")];
  } else if (tabName === "Confirmed") {
    jobs = parseTabJobs(typedConf, "Confirmed");
  } else {
    jobs = parseTabJobs(typedPipe, "Pipeline");
  }

  jobs.sort((a, b) => {
    const da = parseSheetDateStrict_(a.rows[0]?.startDate);
    const db = parseSheetDateStrict_(b.rows[0]?.startDate);
    if (!da && !db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    return db.getTime() - da.getTime();
  });

  const distinctPl = new Set(productLines);
  const distinctLs = new Set(leadSources);
  const distinctClients = new Set();
  jobs.forEach((j) => {
    if (j.client && !isNoClientNamePlaceholder(j.client)) distinctClients.add(String(j.client).trim());
    j.rows?.forEach((r) => {
      if (r.client && !isNoClientNamePlaceholder(r.client)) distinctClients.add(String(r.client).trim());
      if (r.prodLine) distinctPl.add(String(r.prodLine).trim());
      if (r.leadSrc) distinctLs.add(String(r.leadSrc).trim());
    });
  });

  const effTki = tki || relBundle?.tenantKeyInfo || shared?.tenantKeyInfo || null;
  const crmFieldLocks = resolveCrmFieldLocksForClient({
    crmTool,
    crmDrives,
    crmFieldMappings: extractCrmFieldMappingsFromTki(effTki),
    crmRules: effTki?.automation_config?.crm?.rules || null,
    isJobCosting,
  });
  const crmOverridesByCode = serializeCrmOverridesForClient(crmOverridesMap, { isPortal: false });

  return {
    success: true,
    jobs,
    productLines: Array.from(distinctPl).filter(Boolean).sort(),
    leadSources: Array.from(distinctLs).filter(Boolean).sort(),
    existingClients: Array.from(distinctClients).filter(Boolean).sort(),
    accountingTool,
    crmTool,
    crmDrives,
    crmFieldLocks,
    crmOverridesByCode,
    clientMode: sbCtx?.clientMode || "sheet",
    jobsMode: sbCtx?.jobsMode || "grid",
    jobsReadMode: "relational",
    fetchedAt: new Date().toISOString(),
    hasAccountingIntegration: isSupportedAccountingTool(accountingTool),
    noEndDateRetainerMonths,
    isJobCosting,
    jobCostingStyle: isJobCosting ? "JobCosting" : "Standard",
    standardChargeOutRate,
    contractorDayRate,
    splitEnabled,
    splitMethod,
    fyStartDate: String(effTki?.fy_start_date || effTki?.sheet_fy_start_date || "").trim(),
    invoiceNumberFormatting: String(effTki?.automation_config?.invoiceNumberFormatting || "Full").trim() || "Full",
    commissionsEnabled: Boolean(effTki?.key_info_extra?.commissions?.enabled),
    externalSheetLinkingEnabled: Boolean(shared?.externalSheetLinkingEnabled),
  };
}

/**
 * Direct typed replacement for `handleGetRetainerJobs` (`services/retainersCore.js`).
 */
export function buildRetainerJobsDirectFromBundle(relBundle) {
  const typed = buildTypedJobReadRecordsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 });
  const relLookup = relBundle?.relLookup || null;
  const rowsByNum = typed.rowsByRowNum;
  const maxRowNum = typed.maxRowNum;
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const buildRowData = (rowNum, cells, isParent, relJob = null, parentRowNumRef = null) => {
    const offset = relJob?.id
      ? Math.max(0, Number(rowNum) - Number(parentRowNumRef != null ? parentRowNumRef : rowNum))
      : 0;
    const period = relJob?.id ? (relLookup?.retainerPeriodsByJobOffset?.get(`${relJob.id}:${offset}`) || null) : null;
    return {
      rowNum,
      isParent,
      ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || period?.retainer_series_id || null } : {}),
      ...(period ? { retainerPeriodId: period.id, ...(period.retainer_series_id ? { retainerSeriesId: period.retainer_series_id } : {}) } : {}),
      client: getCellRawStr_(cells, 0),
      jobName: getCellRawStr_(cells, 1),
      projectCode: getCellRawStr_(cells, 2),
      revenue: getCellRawStr_(cells, 32),
      directCosts: getCellRawStr_(cells, 33),
      vat: getCellRawStr_(cells, 34),
      projectRetainer: getCellRawStr_(cells, 35),
      startDate: getCellRawStr_(cells, 37),
      endDate: getCellRawStr_(cells, 38),
      unevenSplit: getCellRawStr_(cells, 30),
      invoiceSlots: INV_SLOT_COLS.map(({ slotNum, base }) => {
        const relInv = relJob?.id ? (relLookup?.invoicesByJobRowSlot?.get(`${relJob.id}:${offset}:${slotNum - 1}`) || null) : null;
        return {
          slotNum,
          amount: getCellRawStr_(cells, base),
          ref: getCellRawStr_(cells, base + 1),
          sentDate: getCellRawStr_(cells, base + 2),
          daysToPay: getCellRawStr_(cells, base + 3),
          status: getCellRawStr_(cells, base + 4),
          ...(relInv ? { invoiceUuid: relInv.id } : {}),
        };
      }),
      expenseSlots: EXP_SLOT_COLS.map(({ slotNum, base }) => {
        const relExp = relJob?.id ? (relLookup?.expensesByJobRowSlot?.get(`${relJob.id}:${offset}:${slotNum - 1}`) || null) : null;
        return {
          slotNum,
          description: getCellRawStr_(cells, base),
          amount: getCellRawStr_(cells, base + 1),
          vat: getCellRawStr_(cells, base + 2),
          date: getCellRawStr_(cells, base + 3),
          daysToPay: getCellRawStr_(cells, base + 4),
          status: canonicalizeExpenseStatus(getCellRawStr_(cells, base + 5)),
          transactionId: getCellRawStr_(cells, base + 6),
          ...(relExp ? { expenseUuid: relExp.id, accountingDirectCostId: relExp.accounting_direct_cost_id || null } : {}),
        };
      }),
    };
  };

  // 1. Fixed retainers
  const jobs = [];
  let ri = 2;
  while (ri <= maxRowNum) {
    const rec = rowsByNum.get(ri);
    if (!rec) {
      ri++;
      continue;
    }
    const row = rec.cells;
    const client = String(row[0] || "").trim();
    const jobName = String(row[1] || "").trim();
    const revenue = String(row[32] || "").trim();
    const type = String(row[35] || "").trim();
    if (!client && !jobName) {
      ri++;
      continue;
    }
    const isRetainer = type.toLowerCase().includes("retainer");
    const retCheckFixed = isRetainer
      ? resolveRetainerMetaFromSeriesOrTag_(rec.relJob, row[30], relLookup?.seriesById)
      : { isVariableRetainer: false };
    if (!isRetainer || !revenue || retCheckFixed.isVariableRetainer) {
      ri++;
      continue;
    }

    const parentRowNum = ri;
    const childRows = [];
    let cj = ri + 1;
    while (cj <= maxRowNum) {
      const nextRec = rowsByNum.get(cj);
      if (!nextRec) break;
      if (rec.relJob?.id && nextRec.relJob?.id && nextRec.relJob.id !== rec.relJob.id) break;
      const next = nextRec.cells;
      const nc = String(next[0] || "").trim();
      const nj = String(next[1] || "").trim();
      const nRevenue = String(next[32] || "").trim();
      const nStart = String(next[37] || "").trim();
      if (nc === client && nj === jobName && !nRevenue && !nStart) {
        childRows.push({ rowNum: cj, cells: next });
        cj++;
      } else {
        break;
      }
    }
    ri = cj;

    const endDateObj = parseSheetDateStrict_(row[38]);
    const rawEnd = getCellRawStr_(row, 38);
    const isNoEnd = isNoEndDateSentinel(rawEnd);
    const isCompleted = Boolean(!isNoEnd && endDateObj && endDateObj < todayStart);
    const relJob = rowsByNum?.get(parentRowNum)?.relJob || relLookup?.jobsByTabAndRow?.get(`confirmed:${parentRowNum}`) || null;
    const jobPeriods = relJob?.id ? (relLookup?.retainerPeriodsByJobId?.get(relJob.id) || []) : [];
    const parentPeriod = relJob?.id
      ? (relLookup?.retainerPeriodsByJobOffset?.get(`${relJob.id}:1`) ||
          jobPeriods.find((p) => Number(p.period_index) === 0) ||
          jobPeriods[0] ||
          null)
      : null;
    jobs.push({
      client,
      jobName,
      projectCode: String(row[2] || "").trim(),
      revenue,
      directCosts: String(row[33] || "").trim(),
      vat: String(row[34] || "").trim(),
      projectRetainer: type,
      leadSrc: String(row[4] || "").trim(),
      prodLine: String(row[36] || "").trim(),
      startDate: getCellRawStr_(row, 37),
      endDate: rawEnd,
      noEndDate: isNoEnd,
      parentRowNum,
      ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || parentPeriod?.retainer_series_id || null } : {}),
      ...(parentPeriod ? { retainerPeriodId: parentPeriod.id } : {}),
      isCompleted,
      isVariableRetainer: false,
      rows: [buildRowData(parentRowNum, row, true, relJob, parentRowNum)]
        .concat(childRows.map((cr) => buildRowData(cr.rowNum, cr.cells, false, relJob, parentRowNum))),
    });
  }

  // 2. Variable retainer series
  const seriesMap = Object.create(null);
  let vri = 2;
  while (vri <= maxRowNum) {
    const rec = rowsByNum.get(vri);
    if (!rec) {
      vri++;
      continue;
    }
    const row = rec.cells;
    const client = String(row[0] || "").trim();
    const jobName = String(row[1] || "").trim();
    const type = String(row[35] || "").trim();
    const rowRevNum = parseFloat(String(row[32] || "").replace(/[£$€,\s]/g, ""));
    const rowDcNum = parseFloat(String(row[33] || "").replace(/[£$€,\s]/g, ""));
    const retResolvedVr = type.toLowerCase().includes("retainer")
      ? resolveRetainerMetaFromSeriesOrTag_(rec.relJob, row[30], relLookup?.seriesById, {
          rowRevNum: Number.isFinite(rowRevNum) ? rowRevNum : null,
          rowDcNum: Number.isFinite(rowDcNum) ? rowDcNum : null,
        })
      : { isVariableRetainer: false, varRetainerMeta: null, series: null };
    const vrMeta = retResolvedVr.varRetainerMeta;
    if (!client || !type.toLowerCase().includes("retainer") || !retResolvedVr.isVariableRetainer || !vrMeta) {
      vri++;
      continue;
    }
    const monthRowNum = vri;
    const overflowRows = [];
    let cj = vri + 1;
    while (cj <= maxRowNum) {
      const nextRec = rowsByNum.get(cj);
      if (!nextRec) break;
      if (rec.relJob?.id && nextRec.relJob?.id && nextRec.relJob.id !== rec.relJob.id) break;
      const next = nextRec.cells;
      const nc = String(next[0] || "").trim();
      const nj = String(next[1] || "").trim();
      const nRev = String(next[32] || "").trim();
      const nStart = String(next[37] || "").trim();
      const nType = String(next[35] || "").trim();
      if (nc === client && nj === jobName && !nRev && !nStart && !nType) {
        overflowRows.push({ rowNum: cj, cells: next });
        cj++;
      } else {
        break;
      }
    }
    const seriesName = retResolvedVr.series?.series_name || vrMeta.seriesName || jobName.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim() || jobName;
    const cKey = client.toLowerCase();
    const sKey = seriesName.toLowerCase();
    if (!PROTOTYPE_KEYS.has(cKey) && !PROTOTYPE_KEYS.has(sKey)) {
      const mapKey = rec.relJob?.retainer_series_id ? `series:${rec.relJob.retainer_series_id}` : `${cKey}|||${sKey}`;
      if (!Object.prototype.hasOwnProperty.call(seriesMap, mapKey)) {
        seriesMap[mapKey] = { client, seriesName, series: retResolvedVr.series || null, months: [] };
      }
      if (!seriesMap[mapKey].series && retResolvedVr.series) {
        seriesMap[mapKey].series = retResolvedVr.series;
      }
      seriesMap[mapKey].months.push({
        rowNum: monthRowNum,
        cells: row,
        overflowRows,
        vrMeta,
        startDate: parseSheetDateStrict_(row[37]),
        endDate: parseSheetDateStrict_(row[38]),
      });
    }
    vri = cj;
  }

  for (const group of Object.values(seriesMap)) {
    group.months.sort((a, b) => {
      const ta = a.startDate ? a.startDate.getTime() : Number.POSITIVE_INFINITY;
      const tb = b.startDate ? b.startDate.getTime() : Number.POSITIVE_INFINITY;
      if (ta !== tb) return ta - tb;
      return a.rowNum - b.rowNum;
    });
    const first = group.months.find((m) => m.startDate) || group.months[0];
    const latest = [...group.months].reverse().find((m) => m.startDate) || group.months[group.months.length - 1];
    const meta = latest?.vrMeta || {};
    const endDateObj = parseSheetDateStrict_(meta.endDate || "31-Dec-2050");
    const isCompleted = Boolean(!meta.noEndDate && endDateObj && endDateObj < todayStart);
    const firstRelJob = first ? (rowsByNum?.get(first.rowNum)?.relJob || relLookup?.jobsByTabAndRow?.get(`confirmed:${first.rowNum}`) || null) : null;

    const monthRows = group.months.map((m) => {
      const mRelJob = rowsByNum?.get(m.rowNum)?.relJob || relLookup?.jobsByTabAndRow?.get(`confirmed:${m.rowNum}`) || null;
      const baseData = buildRowData(m.rowNum, m.cells, true, mRelJob, m.rowNum);
      const extraExpSlots = [];
      for (const ov of m.overflowRows) {
        const ovOffset = Number(ov.rowNum) - Number(m.rowNum);
        for (const { slotNum, base } of EXP_SLOT_COLS) {
          const d = getCellRawStr_(ov.cells, base);
          const a = getCellRawStr_(ov.cells, base + 1);
          const tid = getCellRawStr_(ov.cells, base + 6);
          if (d || a || tid) {
            const relExp = mRelJob?.id
              ? relLookup?.expensesByJobRowSlot?.get(`${mRelJob.id}:${ovOffset}:${slotNum - 1}`) || null
              : null;
            extraExpSlots.push({
              rowNum: ov.rowNum,
              slotNum,
              description: d,
              amount: a,
              vat: getCellRawStr_(ov.cells, base + 2),
              date: getCellRawStr_(ov.cells, base + 3),
              daysToPay: getCellRawStr_(ov.cells, base + 4),
              status: canonicalizeExpenseStatus(getCellRawStr_(ov.cells, base + 5)),
              transactionId: tid,
              ...(relExp ? { expenseUuid: relExp.id, accountingDirectCostId: relExp.accounting_direct_cost_id || null } : {}),
            });
          }
        }
      }
      return {
        ...baseData,
        overflowRowNums: m.overflowRows.map((o) => o.rowNum),
        isRevOverridden: Boolean(m.vrMeta?.overrideRev),
        isDcOverridden: Boolean(m.vrMeta?.overrideDc),
        varRetainerMeta: m.vrMeta,
        expenseSlots: [
          ...baseData.expenseSlots.map((s) => ({ ...s, rowNum: m.rowNum })),
          ...extraExpSlots,
        ],
      };
    });

    const seriesRec = group.series || null;
    const baseRev = seriesRec?.base_revenue !== undefined && seriesRec?.base_revenue !== null ? Number(seriesRec.base_revenue) : (meta.baseRev ?? 0);
    const baseDC = seriesRec?.base_direct_costs !== undefined && seriesRec?.base_direct_costs !== null ? Number(seriesRec.base_direct_costs) : (meta.baseDC ?? 0);
    const resolvedSendDay = seriesRec?.invoice_send_day !== undefined && seriesRec?.invoice_send_day !== null ? Number(seriesRec.invoice_send_day) : (meta.sendDay || 28);
    const resolvedEndDate = seriesRec?.end_date || meta.endDate || "31-Dec-2050";
    const resolvedNoEndDate = seriesRec?.no_end_date !== undefined && seriesRec?.no_end_date !== null ? Boolean(seriesRec.no_end_date) : Boolean(meta.noEndDate);
    jobs.push({
      client: seriesRec?.customer_name || group.client,
      jobName: seriesRec?.series_name || group.seriesName,
      seriesName: seriesRec?.series_name || group.seriesName,
      projectCode: String(seriesRec?.project_code || latest?.cells?.[2] || first?.cells?.[2] || "").trim(),
      revenue: `£${Number(baseRev || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      directCosts: `£${Number(baseDC || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      baseRevenue: baseRev,
      baseDirectCosts: baseDC,
      sendDay: resolvedSendDay,
      startDate: seriesRec?.start_date || (first ? getCellRawStr_(first.cells, 37) : ""),
      endDate: resolvedEndDate,
      noEndDate: resolvedNoEndDate,
      vat: String(seriesRec?.vat_applicable || latest?.cells?.[34] || first?.cells?.[34] || "Yes").trim(),
      projectRetainer: "Retainer",
      leadSrc: String(seriesRec?.lead_source || latest?.cells?.[4] || first?.cells?.[4] || "").trim(),
      prodLine: String(seriesRec?.product_line || latest?.cells?.[36] || first?.cells?.[36] || "").trim(),
      parentRowNum: first ? first.rowNum : 2,
      ...(firstRelJob ? { jobUuid: firstRelJob.id, retainerSeriesId: firstRelJob.retainer_series_id || null } : {}),
      isCompleted,
      isVariableRetainer: true,
      rows: monthRows,
    });
  }

  jobs.sort((a, b) => {
    const ca = String(a.client || "").toLowerCase();
    const cb = String(b.client || "").toLowerCase();
    if (ca !== cb) return ca.localeCompare(cb);
    return String(a.jobName || "").toLowerCase().localeCompare(String(b.jobName || "").toLowerCase());
  });

  // 3. Pipeline jobs & existing clients list (for renewal matching and client autocomplete)
  const typedPipe = buildTypedJobReadRecordsFromBundle(relBundle, "Pipeline", { maxColLimit: 108 });
  let pipelineCopiedColIdx = 107;
  if (typedPipe?.trimmedHeader?.length > 0) {
    const found = typedPipe.trimmedHeader.findIndex((h) => {
      const s = String(h || "").trim().toLowerCase();
      return s.includes("copied") || s.includes("conf?");
    });
    if (found !== -1) pipelineCopiedColIdx = found;
  }

  const distinctClientsMap = Object.create(null);
  const recordClient = (name) => {
    const clean = String(name || "").trim();
    if (!clean || isNoClientNamePlaceholder(clean)) return;
    const key = clean.toLowerCase();
    if (!PROTOTYPE_KEYS.has(key) && !Object.prototype.hasOwnProperty.call(distinctClientsMap, key)) {
      distinctClientsMap[key] = clean;
    }
  };
  for (const j of jobs) {
    recordClient(j.client);
  }

  const pipelineJobs = [];
  if (typedPipe?.rowsByRowNum) {
    const pipeRowsByNum = typedPipe.rowsByRowNum;
    const pipeMaxRow = typedPipe.maxRowNum || 0;
    let pri = 2;
    while (pri <= pipeMaxRow) {
      const rec = pipeRowsByNum.get(pri);
      if (!rec) {
        pri++;
        continue;
      }
      const cells = rec.cells;
      const client = String(cells[0] || "").trim();
      const jobName = String(cells[1] || "").trim();
      if (!client && !jobName) {
        pri++;
        continue;
      }
      const relPipeJob = rec.relJob || relLookup?.jobsByTabAndRow?.get(`pipeline:${pri}`) || null;
      const copiedVal = String(getCellRawStr_(cells, pipelineCopiedColIdx) || "").trim();
      recordClient(client);
      pipelineJobs.push({
        rowNum: pri,
        ...(relPipeJob?.id ? { jobUuid: relPipeJob.id } : {}),
        client,
        jobName,
        projectCode: getCellRawStr_(cells, 2),
        revenue: getCellRawStr_(cells, 32),
        directCosts: getCellRawStr_(cells, 33),
        vat: getCellRawStr_(cells, 34),
        projectRetainer: getCellRawStr_(cells, 35),
        prodLine: getCellRawStr_(cells, 36),
        leadSrc: getCellRawStr_(cells, 4),
        startDate: getCellRawStr_(cells, 37),
        endDate: getCellRawStr_(cells, 38),
        likelihood: formatLikelihood(getCellRawStr_(cells, 39)),
        copiedToConf: Boolean(copiedVal || relPipeJob?.copied_to_confirmed),
      });

      let pcj = pri + 1;
      while (pcj <= pipeMaxRow) {
        const nextRec = pipeRowsByNum.get(pcj);
        if (!nextRec) break;
        if (rec.relJob?.id && nextRec.relJob?.id && nextRec.relJob.id !== rec.relJob.id) break;
        const next = nextRec.cells;
        const nc = String(next[0] || "").trim();
        const nj = String(next[1] || "").trim();
        const nRev = String(next[32] || "").trim();
        const nStart = String(next[37] || "").trim();
        if (nc === client && nj === jobName && !nRev && !nStart) {
          pcj++;
        } else {
          break;
        }
      }
      pri = pcj;
    }
  }

  const existingClients = Object.values(distinctClientsMap).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );

  return { success: true, _schemaV: 2, jobs, pipelineJobs, existingClients, jobsReadMode: "relational" };
}

function findCatalogHeaderCol_(headers, candidates, fallbackIdx) {
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const list = Array.isArray(headers) ? headers.map(norm) : [];
  for (const c of candidates) {
    const idx = list.indexOf(norm(c));
    if (idx !== -1) return idx;
  }
  return fallbackIdx;
}

function parseCatalogAnyDate_(val) {
  if (!val && val !== 0) return null;
  if (typeof val === "number" && val > 20000 && val < 90000) {
    return new Date(Math.round((val - 25569) * 86400 * 1000));
  }
  const s = normalizeStr_(val).replace(/^'/, "");
  if (!s) return null;
  const serialNum = Number(s);
  if (/^\d{5}(?:\.\d+)?$/.test(s) && serialNum > 20000 && serialNum < 90000) {
    return new Date(Math.round((serialNum - 25569) * 86400 * 1000));
  }
  const d = parseSheetDate(s);
  if (d && !isNaN(d.getTime())) return d;
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
  }
  const ukMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (ukMatch) {
    let yr = parseInt(ukMatch[3], 10);
    if (yr < 100) yr += 2000;
    return new Date(yr, parseInt(ukMatch[2], 10) - 1, parseInt(ukMatch[1], 10));
  }
  const parsed = new Date(s);
  return !isNaN(parsed.getTime()) ? parsed : null;
}

function formatCatalogDateDisplay_(val) {
  const d = parseCatalogAnyDate_(val);
  if (!d) return normalizeStr_(val).replace(/^'/, "");
  return `${d.getDate()}-${SHORT_MONTHS_CAP[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function formatCatalogMonthHeader_(val) {
  if (typeof val === "number" && val > 20000 && val < 90000) {
    const d = new Date(new Date(1899, 11, 30).getTime() + val * 86400000);
    return d.toLocaleString("en-GB", { month: "short", year: "2-digit" });
  }
  const s = normalizeStr_(val).replace(/^'/, "");
  const ymMatch = /^(\d{4})-(\d{1,2})$/.exec(s);
  if (ymMatch) {
    const d = new Date(Number(ymMatch[1]), Number(ymMatch[2]) - 1, 1);
    return d.toLocaleString("en-GB", { month: "short", year: "2-digit" });
  }
  const d = parseCatalogAnyDate_(s);
  if (d) {
    const local = new Date(d.getUTCFullYear(), d.getUTCMonth(), 1);
    return local.toLocaleString("en-GB", { month: "short", year: "2-digit" });
  }
  return s;
}

function parseOutgoingsNoteBlocksLocal_(noteStr = "") {
  const blocks = [];
  const raw = String(noteStr || "");
  if (!raw.includes("{App ID:")) return blocks;
  const re = /\{([^}]+)\}/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const inside = m[1];
    if (!/App ID:/i.test(inside)) continue;
    const obj = {};
    for (const part of inside.split("|")) {
      const idx = part.indexOf(":");
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k === "app id") obj.appId = v;
      else if (k === "amt") obj.amt = v;
      else if (k === "status") obj.status = v;
      else if (k === "rec date") obj.recDate = v;
      else if (k === "pay date") obj.payDate = v;
      else if (k === "description") obj.description = v;
    }
    if (obj.appId) blocks.push(obj);
  }
  return blocks;
}

function matchCatalogJobRecord_(jobs, targetJob) {
  if (!Array.isArray(jobs) || !targetJob) return null;
  const cleanCode = (v) => {
    const s = normalizeKey_(v);
    return ["", "-", "n/a", "none", "—"].includes(s) ? "" : s;
  };
  if (targetJob.jobUuid) {
    const byUuid = jobs.find((j) => j.jobUuid === targetJob.jobUuid);
    if (byUuid) return byUuid;
  }
  const targetCode = cleanCode(targetJob.projectCode);
  const targetClient = normalizeKey_(targetJob.client);
  const targetName = normalizeKey_(targetJob.jobName);
  const targetRowNum = Number(targetJob.rowNum || targetJob.rowNumber || 0) || null;

  if (targetCode) {
    const codeMatches = jobs.filter((j) => cleanCode(j.projectCode) === targetCode);
    if (codeMatches.length === 1) return codeMatches[0];
    if (codeMatches.length > 1) {
      if (targetRowNum) {
        const byRow = codeMatches.find((j) => j.rowNums.includes(targetRowNum));
        if (byRow) return byRow;
      }
      if (targetClient && targetName) {
        const byClientName = codeMatches.find(
          (j) => normalizeKey_(j.client) === targetClient && normalizeKey_(j.jobName) === targetName
        );
        if (byClientName) return byClientName;
      }
      if (targetName) {
        const byName = codeMatches.find((j) => normalizeKey_(j.jobName) === targetName);
        if (byName) return byName;
      }
      return codeMatches[0];
    }
  }
  if (targetClient && targetName) {
    const matches = jobs.filter(
      (j) => normalizeKey_(j.client) === targetClient && normalizeKey_(j.jobName) === targetName
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      if (targetRowNum) return matches.find((j) => j.rowNums.includes(targetRowNum)) || matches[0];
      return matches[0];
    }
  }
  if (targetRowNum) {
    return jobs.find((j) => j.rowNums.includes(targetRowNum)) || null;
  }
  return null;
}

/**
 * Pure relational replacement for `getAccountingCatalog` (`accountingCatalogService.js`)
 * using SQL bundles + `evaluateRelationalDomainPayload` directly without virtual sheet calls.
 */
export async function loadAccountingCatalogDirect({
  sbCtx = undefined,
  itemType = "invoice",
  targetJob = null,
  lookbackMonths = 3,
} = {}) {
  const { scoreAccountingItemMatch, buildExpenseDescription_ } = await import("./accountingCatalogService.js");
  if (!sbCtx?.clientId) throw new Error("Missing resolved Supabase client context.");
  const cleanLookback = ALLOWED_LOOKBACK_MONTHS.has(Number(lookbackMonths)) ? Number(lookbackMonths) : 3;

  const [relBundle, tki, lmRes] = await Promise.all([
    preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false }),
    loadTenantKeyInfo(sbCtx.clientId).catch(() => null),
    loadClientMatchingLearningBundle(null, { clientId: sbCtx.clientId }).catch(() => null),
  ]);
  const learnedBundle = isSmartMatchingEnabled(tki) ? lmRes : null;

  const accountingTool =
    normalizeStr_(tki?.accounting_tool) ||
    normalizeStr_(tki?.accounting_system) ||
    "None";
  const revFocus = normalizeStr_(tki?.revenue_or_income_mode) || "Revenue";
  const rawDcMode = normalizeStr_(tki?.direct_costs_mode) || "Contractors";
  const directCostsMode =
    revFocus.toLowerCase() === "income"
      ? "Pass-through"
      : rawDcMode === "Pass-through"
        ? "Pass-through"
        : "Contractors";

  if (!hasActiveAccountingIntegration(accountingTool)) {
    return {
      success: true,
      hasAccounting: false,
      itemType,
      accountingTool,
      lookbackMonths: cleanLookback,
      unassigned: [],
      assignedToCurrentJob: [],
      assignedToOtherJobs: [],
      directCostsMode,
    };
  }

  // Parse Confirmed jobs & slot maps from typed job records
  const typedConf = buildTypedJobReadRecordsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 });
  const rowsByNum = typedConf.rowsByRowNum;
  const maxRowNum = typedConf.maxRowNum;
  const jobs = [];
  const invoiceSlotMap = new Map();
  const expenseSlotMap = new Map();

  let ri = 2;
  while (ri <= maxRowNum) {
    const rec = rowsByNum.get(ri);
    if (!rec) {
      ri++;
      continue;
    }
    const row = rec.cells;
    const client = normalizeStr_(row[0]);
    const jobName = normalizeStr_(row[1]);
    const projectCode = normalizeStr_(row[2]);
    const revStr = normalizeStr_(row[32]);
    const dcStr = normalizeStr_(row[33]);
    const typeStr = normalizeStr_(row[35]);
    const startStr = normalizeStr_(row[37]);
    const hasRech = Math.abs(parseMoneySimple_(row[17])) > 0.001;
    const isParentRow = Boolean(revStr || dcStr || typeStr || startStr || hasRech);
    if (!client && !jobName && !isParentRow) {
      ri++;
      continue;
    }

    const parentRowNum = ri;
    const rowNums = [parentRowNum];
    let cj = ri + 1;
    while (cj <= maxRowNum) {
      const nextRec = rowsByNum.get(cj);
      if (!nextRec) break;
      if (rec.relJob?.id && nextRec.relJob?.id && nextRec.relJob.id !== rec.relJob.id) break;
      const next = nextRec.cells;
      const nc = normalizeStr_(next[0]);
      const nj = normalizeStr_(next[1]);
      const nRev = normalizeStr_(next[32]);
      const nDc = normalizeStr_(next[33]);
      const nType = normalizeStr_(next[35]);
      const nStart = normalizeStr_(next[37]);
      const nRech = Math.abs(parseMoneySimple_(next[17])) > 0.001;
      if (
        nc.toLowerCase() === client.toLowerCase() &&
        nj.toLowerCase() === jobName.toLowerCase() &&
        !nRev &&
        !nDc &&
        !nType &&
        !nStart &&
        !nRech
      ) {
        rowNums.push(cj);
        cj++;
      } else {
        break;
      }
    }

    const jobObj = {
      jobUuid: rec.relJob?.id || null,
      client,
      jobName,
      projectCode,
      isRetainer: typeStr.toLowerCase().includes("retainer"),
      isVariableRetainer: Boolean(typeStr.toLowerCase().includes("retainer") && parseVariableRetainerTag(row[30])),
      parentRowNum,
      rowNums,
    };
    jobs.push(jobObj);

    for (const rNum of rowNums) {
      const recRow = rowsByNum.get(rNum);
      const r = recRow?.cells || {};
      const relInvsOnRow = Array.isArray(recRow?.relInvoices)
        ? recRow.relInvoices
        : (rec.relJob?.id && Array.isArray(relBundle?.invoicesByJobId?.get(rec.relJob.id))
            ? relBundle.invoicesByJobId.get(rec.relJob.id).filter((ji) => Number(ji?.row_offset || 0) === rNum - parentRowNum)
            : []);
      for (const { slotNum: s, base } of INV_SLOT_COLS) {
        const invAmt = r[base];
        const invRef = normalizeStr_(r[base + 1]);
        const invSent = normalizeStr_(r[base + 2]);
        const invDays = normalizeStr_(r[base + 3]) || "30";
        const invStatus = canonicalizeInvoiceStatus(r[base + 4]);
        const invRech = r[base + 5] ?? "";
        const invCm = normalizeStr_(r[base + 6]);
        if (invRef && !isPlaceholderInvoice(invRef, invStatus)) {
          const matchedRelInv = relInvsOnRow.find(
            (ji) => Number(ji?.slot_index ?? -1) === s - 1 && String(ji?.invoice_ref || "").trim().toLowerCase() === invRef.toLowerCase()
          ) || relInvsOnRow.find((ji) => String(ji?.invoice_ref || "").trim().toLowerCase() === invRef.toLowerCase()) || null;
          const key = invRef.toLowerCase();
          if (!invoiceSlotMap.has(key)) invoiceSlotMap.set(key, []);
          invoiceSlotMap.get(key).push({
            job: jobObj,
            rowNum: rNum,
            slotNum: s,
            slotRow: matchedRelInv,
            slot: {
              ref: invRef,
              amount: invAmt,
              sentDate: formatCatalogDateDisplay_(invSent),
              daysToPay: invDays,
              status: invStatus,
              ofWhichRechgd: invRech,
              costMonth: invCm,
            },
          });
        }
      }
      const relExpsOnRow = Array.isArray(recRow?.relExpenses)
        ? recRow.relExpenses
        : (rec.relJob?.id && Array.isArray(relBundle?.expensesByJobId?.get(rec.relJob.id))
            ? relBundle.expensesByJobId.get(rec.relJob.id).filter((je) => Number(je?.row_offset || 0) === rNum - parentRowNum)
            : []);
      for (const { slotNum: s, base } of EXP_SLOT_COLS) {
        const expDesc = normalizeStr_(r[base]);
        const expAmt = r[base + 1];
        const expVat = normalizeStr_(r[base + 2]) || "No";
        const expDate = normalizeStr_(r[base + 3]);
        const expDays = normalizeStr_(r[base + 4]) || "30";
        const expStatus = canonicalizeExpenseStatus(r[base + 5]);
        const expId = normalizeStr_(r[base + 6]);
        if (expId && !isPlaceholderExpense(expId, expDesc, expStatus)) {
          const matchedRelExp = relExpsOnRow.find(
            (je) => Number(je?.slot_index ?? -1) === s - 1 && String(je?.external_app_id || "").trim().toLowerCase() === expId.toLowerCase()
          ) || relExpsOnRow.find((je) => String(je?.external_app_id || "").trim().toLowerCase() === expId.toLowerCase()) || null;
          const key = expId.toLowerCase();
          if (!expenseSlotMap.has(key)) expenseSlotMap.set(key, []);
          expenseSlotMap.get(key).push({
            job: jobObj,
            rowNum: rNum,
            slotNum: s,
            slotRow: matchedRelExp,
            slot: {
              description: expDesc,
              amount: expAmt,
              vat: expVat,
              date: formatCatalogDateDisplay_(expDate),
              daysToPay: expDays,
              status: expStatus,
              appId: expId,
            },
          });
        }
      }
    }
    ri = cj;
  }

  let resolvedTargetJob = targetJob;
  if (targetJob?.jobUuid) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sbCtx.clientSheetId || "",
      clientName: sbCtx.clientName,
      jobUuid: targetJob.jobUuid,
      expectedTabName: "Confirmed",
      fallbackRowNum: targetJob.rowNum || targetJob.rowNumber,
    }).catch(() => null);
    if (anchor?.resolved && anchor.rowNum) {
      resolvedTargetJob = { ...targetJob, rowNum: anchor.rowNum, rowNumber: anchor.rowNum };
    }
  }
  const matchedCurrentJob = matchCatalogJobRecord_(jobs, resolvedTargetJob);

  const cutoffDate = new Date();
  cutoffDate.setHours(0, 0, 0, 0);
  cutoffDate.setMonth(cutoffDate.getMonth() - cleanLookback);
  const cutoffMs = cutoffDate.getTime();

  const unassigned = [];
  const assignedToCurrentJob = [];
  const assignedToOtherJobs = [];

  if (itemType === "invoice") {
    const domainEval = await evaluateRelationalDomainPayload(sbCtx, "inv");
    const loaded = domainEval?.loaded;
    const invRes = domainEval?.domainRes;
    const invAppSeed = loaded?.seedTabs?.InvAppList || [];
    const buHeaders = (invAppSeed[2] || []).slice(72, 85);
    const invFormatRule = normalizeStr_(
      loaded?.tenantKeyInfo?.automation_config?.invoiceNumberFormatting ??
        invRes?.controls?.f1Format ??
        invAppSeed?.[0]?.[5]
    );
    const excludeDeleted = normalizeStr_(invRes?.controls?.ca1Excl ?? invAppSeed?.[0]?.[78]).toLowerCase() !== "no";

    // Build InvFromApp rows cleanly from masterBundle.accountingInvoices + config.inv_headers for metaIndex
    const invHeaders = Array.isArray(loaded?.masterBundle?.config?.inv_headers)
      ? loaded.masterBundle.config.inv_headers
      : [];
    const invFromAppRows = invHeaders.length > 0 ? [invHeaders] : [[]];
    const sortedInvRecs = [...(loaded?.masterBundle?.accountingInvoices || [])]
      .filter((rec) => (rec?.record_kind || "invoice") === "invoice")
      .sort((a, b) => (Number(a?.sort_order ?? a?.sheet_row_num ?? 0) || 0) - (Number(b?.sort_order ?? b?.sheet_row_num ?? 0) || 0));
    for (const rec of sortedInvRecs) {
      const row =
        Array.isArray(rec.raw_row) && rec.raw_row.length > 0
          ? rec.raw_row
          : synthesizeAccountingInvoiceRow(rec, invHeaders);
      if (row.length > 0) invFromAppRows.push(row);
    }
    const metaIndex = buildInvFromAppMetaMap(invFromAppRows, invFormatRule);

    const idxClient = findCatalogHeaderCol_(buHeaders, ["client", "contact", "contactname"], 0);
    const idxJob = findCatalogHeaderCol_(buHeaders, ["job", "reference", "ref"], 1);
    const idxGross = findCatalogHeaderCol_(buHeaders, ["invoice amount", "total", "gross"], 2);
    const idxExcl = findCatalogHeaderCol_(buHeaders, ["total excl vat", "excl vat", "subtotal", "net"], 3);
    const idxVat = findCatalogHeaderCol_(buHeaders, ["vat included", "vat", "totaltax"], 4);
    const idxInvNo = findCatalogHeaderCol_(buHeaders, ["invoice no", "invoice number", "invoiceno"], 5);
    const idxSent = findCatalogHeaderCol_(buHeaders, ["sent date", "date"], 6);
    const idxDue = findCatalogHeaderCol_(buHeaders, ["due date", "duedate"], 7);
    const idxPaid = findCatalogHeaderCol_(buHeaders, ["fully paid on", "fullypaidondate", "paid on"], 8);
    const idxStatus = findCatalogHeaderCol_(buHeaders, ["status"], 9);
    const idxCurr = findCatalogHeaderCol_(buHeaders, ["currency", "currencycode"], 10);

    const items = [];
    const byKey = new Set();
    const sortedRows = invRes?.invAppSortedRows || [];
    for (let rIdx = 0; rIdx < sortedRows.length; rIdx++) {
      const rawRow = sortedRows[rIdx];
      if (!Array.isArray(rawRow) || rawRow.length === 0) continue;
      const r0 = 3 + rIdx;
      const fmtRow = rawRow.map((val, cRel) =>
        formatCellForDisplay("master", "InvAppList", r0, 72 + cRel, val, invAppSeed, {})
      );
      const invoiceNo = normalizeStr_(fmtRow[idxInvNo]).replace(/^'/, "");
      if (!invoiceNo) continue;
      const rawStatus = normalizeStr_(fmtRow[idxStatus]);
      const upperStatus = rawStatus.toUpperCase();
      if (excludeDeleted && (upperStatus === "VOIDED" || upperStatus === "DELETED")) continue;

      const sentDateObj = parseCatalogAnyDate_(fmtRow[idxSent]);
      const dueDateObj = parseCatalogAnyDate_(fmtRow[idxDue]);
      let daysToPay = 30;
      if (sentDateObj && dueDateObj) {
        const diff = Math.round((dueDateObj.getTime() - sentDateObj.getTime()) / 86400000);
        if (Number.isFinite(diff) && diff >= 0 && diff <= 365) daysToPay = diff;
      }
      const grossAmt = round2_(parseMoneySimple_(fmtRow[idxGross]));
      const exclAmt = round2_(parseMoneySimple_(fmtRow[idxExcl]));
      const key = invoiceNo.toLowerCase();
      if (byKey.has(key)) continue;
      byKey.add(key);

      const meta = lookupInvFromAppMeta(metaIndex, invoiceNo);
      const netAmt = exclAmt !== 0 ? exclAmt : grossAmt;
      const isCreditNote = Boolean(meta?.isCreditNote || netAmt < -0.005 || grossAmt < -0.005);
      const displayRef =
        (invFormatRule
          ? formatInvoiceRefForDisplay(invoiceNo, invFormatRule, {
              invoiceType: meta?.invoiceType || (isCreditNote ? "ACCRECCREDIT" : "ACCREC"),
              isCreditNote,
            })
          : invoiceNo) || invoiceNo;
      items.push({
        key,
        itemType: "invoice",
        invoiceNo,
        rawInvoiceNo: invoiceNo,
        displayRef,
        client: normalizeStr_(fmtRow[idxClient]),
        job: normalizeStr_(fmtRow[idxJob]),
        reference: normalizeStr_(fmtRow[idxJob]),
        amount: netAmt,
        grossAmount: grossAmt,
        vatAmount: round2_(parseMoneySimple_(fmtRow[idxVat])),
        sentDate: formatCatalogDateDisplay_(fmtRow[idxSent]),
        dueDate: formatCatalogDateDisplay_(fmtRow[idxDue]),
        fullyPaidOn: formatCatalogDateDisplay_(fmtRow[idxPaid]),
        daysToPay,
        status: canonicalizeInvoiceStatus(rawStatus) || "Sent",
        currency: normalizeStr_(fmtRow[idxCurr]) || "GBP",
        dateTs: sentDateObj ? sentDateObj.getTime() : 0,
        monthKey: sentDateObj ? `${sentDateObj.getFullYear()}-${String(sentDateObj.getMonth() + 1).padStart(2, "0")}` : "",
        isCreditNote,
        invoiceType: meta?.invoiceType || (isCreditNote ? "ACCRECCREDIT" : "ACCREC"),
        allocatedInvoiceNumbers: Array.isArray(meta?.allocatedInvoiceNumbers) ? meta.allocatedInvoiceNumbers : [],
        hasCashRefund: Boolean(meta?.hasCashRefund),
        remainingCredit: Number(meta?.remainingCredit) || 0,
        detectedRechargedAmount: round2_(meta?.rechargedAmountGbp || 0),
        lineItems: Array.isArray(meta?.lineItems) ? meta.lineItems : [],
      });
    }

    const matchedJobRefs = [];
    if (matchedCurrentJob) {
      for (const [k, placements] of invoiceSlotMap.entries()) {
        if (placements.some((p) => p.job.parentRowNum === matchedCurrentJob.parentRowNum)) {
          matchedJobRefs.push(placements.find((p) => p.job.parentRowNum === matchedCurrentJob.parentRowNum)?.slot?.ref || k);
        }
      }
    }
    const scoringTargetJob = resolvedTargetJob
      ? { ...resolvedTargetJob, invoiceRefs: matchedJobRefs.filter(Boolean) }
      : resolvedTargetJob;

    const seenKeys = new Set();
    const resolveCatalogPlacements_ = (item) => {
      const candidateKeys = [item.key];
      const dispKey = String(item.displayRef || "").trim().toLowerCase();
      if (dispKey && !candidateKeys.includes(dispKey)) candidateKeys.push(dispKey);
      if (/^\d+$/.test(String(item.displayRef || "").trim())) {
        const noZero = String(item.displayRef).trim().replace(/^0+(?=\d)/, "").toLowerCase();
        if (noZero && !candidateKeys.includes(noZero)) candidateKeys.push(noZero);
      }
      const combined = [];
      const seenPlacement = new Set();
      for (const ck of candidateKeys) {
        seenKeys.add(ck);
        const list = invoiceSlotMap.get(ck) || [];
        for (const p of list) {
          const pKey = `${p.job?.parentRowNum}:${p.slot?.rowNum ?? ""}:${p.slot?.slotNum ?? ""}:${p.slot?.ref ?? ""}`;
          if (seenPlacement.has(pKey)) continue;
          seenPlacement.add(pKey);
          combined.push(p);
        }
      }
      return combined;
    };
    for (const item of items) {
      const placements = resolveCatalogPlacements_(item);
      const currentPlacements = matchedCurrentJob
        ? placements.filter((p) => p.job.parentRowNum === matchedCurrentJob.parentRowNum)
        : [];
      const otherPlacements = matchedCurrentJob
        ? placements.filter((p) => p.job.parentRowNum !== matchedCurrentJob.parentRowNum)
        : placements;

      if (currentPlacements.length > 0) {
        const totalOnJob = round2_(currentPlacements.reduce((s, p) => s + parseMoneySimple_(p.slot.amount), 0));
        assignedToCurrentJob.push({
          ...item,
          amountOnJob: totalOnJob || item.amount,
          trancheCount: currentPlacements.length,
          isPartPaidSplit: currentPlacements.length > 1,
        });
        continue;
      }
      if (item.dateTs && item.dateTs < cutoffMs) continue;
      const { score, isLikelyMatch, matchReason } = scoreAccountingItemMatch(item, scoringTargetJob, "invoice", { learnedBundle });
      if (otherPlacements.length > 0) {
        const groupedOthers = groupOtherPlacementsByJob(otherPlacements, parseMoneySimple_);
        for (const og of groupedOthers) {
          const otherJob = og.job;
          assignedToOtherJobs.push({
            ...item,
            placementKey: `${item.key}::${og.jobKey}`,
            amountOnJob: og.amountOnJob || item.amount,
            matchScore: score,
            isLikelyMatch,
            ...(matchReason ? { matchReason } : {}),
            sourceType: "job",
            trancheCount: og.placements.length,
            isPartPaidSplit: og.placements.length > 1,
            assignedJob: {
              jobUuid: otherJob.jobUuid || otherJob.id || null,
              rowNum: otherJob.parentRowNum ?? null,
              client: otherJob.client,
              jobName: otherJob.jobName,
              projectCode: otherJob.projectCode,
              isRetainer: otherJob.isRetainer,
            },
          });
        }
        const remInfo = computeUnallocatedInvoiceRemainder(item.amount, otherPlacements, /** @type {any} */ (item).rawLineItems || item.lineItems || /** @type {any} */ (item).line_items || []);
        if (remInfo.hasRemainder) {
          unassigned.push({
            ...item,
            amount: remInfo.remainingAmount,
            isPartiallyAllocatedRemainder: true,
            alreadyAllocatedAmount: remInfo.placedSum,
            unallocatedLineIds: remInfo.unallocatedLineIds,
            matchScore: score,
            isLikelyMatch,
            ...(matchReason ? { matchReason } : {}),
          });
        }
      } else {
        unassigned.push({
          ...item,
          matchScore: score,
          isLikelyMatch,
          ...(matchReason ? { matchReason } : {}),
        });
      }
    }

    if (matchedCurrentJob) {
      for (const [key, placements] of invoiceSlotMap.entries()) {
        if (seenKeys.has(key)) continue;
        const cur = placements.filter((p) => p.job.parentRowNum === matchedCurrentJob.parentRowNum);
        if (cur.length === 0) continue;
        const first = cur[0].slot;
        const totalOnJob = round2_(cur.reduce((s, p) => s + parseMoneySimple_(p.slot.amount), 0));
        assignedToCurrentJob.push({
          key,
          itemType: "invoice",
          invoiceNo: first.ref,
          client: matchedCurrentJob.client,
          job: matchedCurrentJob.jobName,
          reference: matchedCurrentJob.projectCode,
          amount: totalOnJob,
          amountOnJob: totalOnJob,
          grossAmount: totalOnJob,
          vatAmount: 0,
          sentDate: first.sentDate,
          dueDate: "",
          fullyPaidOn: "",
          daysToPay: parseInt(first.daysToPay, 10) || 30,
          status: first.status || "Sent",
          currency: "GBP",
          dateTs: parseCatalogAnyDate_(first.sentDate)?.getTime() || 0,
          trancheCount: cur.length,
          isPartPaidSplit: cur.length > 1,
          detectedRechargedAmount: round2_(cur.reduce((s, p) => s + parseMoneySimple_(p.slot.ofWhichRechgd), 0)),
          lineItems: [],
        });
      }
    }
  } else {
    const [domainEval, inputsBundle] = await Promise.all([
      evaluateRelationalDomainPayload(sbCtx, "dir"),
      preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true, includeOutgNotes: true }),
    ]);

    const loaded = domainEval?.loaded;
    const dirRes = domainEval?.domainRes;
    const jnlSeed = loaded?.seedTabs?.JnlAppList || [];
    const jnlHeaders = (jnlSeed[2] || []).slice(78, 93);
    const effContractorsList = (Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : [])
      .map((s) => normalizeStr_(s))
      .filter(Boolean);
    const effPassThroughList = (Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories : [])
      .map((s) => normalizeStr_(s))
      .filter(Boolean);

    // Build Outgoings contractor App-ID map directly from SQL `pulse_outgoing_items` + `pulse_contractor_entries`
    const outgoingsByAppId = new Map();
    const contractorPlacementsByAppKey = new Map();
    const overheadPlacementsByAppKey = new Map();
    const billLinesByAppKey = new Map();
    const dcRowsForLines = Array.isArray(loaded?.masterBundle?.accountingDirectCosts)
      ? loaded.masterBundle.accountingDirectCosts
      : [];
    for (const dcRec of dcRowsForLines) {
      const dcKey = normalizeKey_(dcRec?.external_app_id || dcRec?.app_id || dcRec?.transaction_id || "");
      if (!dcKey) continue;
      const lines =
        Array.isArray(dcRec?.line_items) && dcRec.line_items.length > 0
          ? dcRec.line_items
          : Array.isArray(dcRec?.raw_row?.line_items)
            ? dcRec.raw_row.line_items
            : Array.isArray(dcRec?.raw_row?.LineItems)
              ? dcRec.raw_row.LineItems
              : [];
      if (lines.length > 0) billLinesByAppKey.set(dcKey, lines);
    }
    for (const alloc of inputsBundle?.directCostOverheadAllocations || []) {
      if (!alloc || String(alloc.target_domain || "").trim().toLowerCase() !== "outgoing_overhead") continue;
      const aKey = normalizeKey_(alloc.external_app_id || alloc.app_id || "");
      if (!aKey) continue;
      if (!overheadPlacementsByAppKey.has(aKey)) overheadPlacementsByAppKey.set(aKey, []);
      overheadPlacementsByAppKey.get(aKey).push({
        slotRow: alloc,
        amount: alloc.net_amount ?? alloc.amount ?? 0,
        net_amount: alloc.net_amount ?? 0,
        outgoingItemName: alloc.outgoing_item_name || "Overhead",
        periodYm: alloc.period_ym || "",
      });
    }
    const ymLookups = inputsBundle ? buildClientHeaderYmLookups({ rollups: inputsBundle.rollups, inputsBundle }) : null;
    const outColToLabel = new Map();
    if (ymLookups?.Outgoings?.colToYm instanceof Map) {
      for (const [cIdx, ym] of ymLookups.Outgoings.colToYm.entries()) {
        outColToLabel.set(Number(cIdx), formatCatalogMonthHeader_(ym));
      }
    } else if (tki?.fyCalendar?.months) {
      for (const m of tki.fyCalendar.months) {
        outColToLabel.set(m.colIdx, formatCatalogMonthHeader_(m.ym || m.label));
      }
    }
    const contractorEntries = inputsBundle?.contractorEntries || [];
    const hasNormalizedContractorEntries = contractorEntries.length > 0;
    const itemById = new Map();
    const itemByRow = new Map();
    for (const it of inputsBundle?.outgoingItems || []) {
      if (it?.id) itemById.set(it.id, it);
      const hasValidRow = it?.sheet_row_num != null && it?.sheet_row_num !== "" && Number.isInteger(Number(it.sheet_row_num));
      const sheetRow = hasValidRow ? Number(it.sheet_row_num) : null;
      if (sheetRow !== null) itemByRow.set(sheetRow, it);
      if (hasNormalizedContractorEntries) continue;
      const itemSecLow = String(it?.section || "").trim().toLowerCase();
      if ((sheetRow !== null && sheetRow >= 13 && sheetRow <= 110) || (sheetRow === null && itemSecLow === "contractor")) {
        const cName = normalizeStr_(it.name || it.raw_scalars?.["0"]) || "Contractor";
        const notesObj = it?.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};
        const seenAppMonth = new Set();
        for (const [colKey, noteVal] of Object.entries(notesObj)) {
          const cIdx = Number(colKey);
          if (!Number.isInteger(cIdx)) continue;
          const mLabel = outColToLabel.get(cIdx) || "";
          for (const blk of parseOutgoingsNoteBlocksLocal_(noteVal)) {
            const idKey = normalizeKey_(blk.appId);
            if (!idKey) continue;
            seenAppMonth.add(`${idKey}::${mLabel}`);
            if (!outgoingsByAppId.has(idKey)) outgoingsByAppId.set(idKey, []);
            outgoingsByAppId.get(idKey).push({
              contractorName: cName,
              monthLabel: mLabel,
            });
          }
        }
        const fieldNotesObj = it?.field_notes && typeof it.field_notes === "object" ? it.field_notes : {};
        for (const [fKey, noteVal] of Object.entries(fieldNotesObj)) {
          if (!fKey.startsWith("ym:")) continue;
          const ym = fKey.slice(3).trim();
          const mLabel = ym ? formatCatalogMonthHeader_(ym) : "";
          for (const blk of parseOutgoingsNoteBlocksLocal_(noteVal)) {
            const idKey = normalizeKey_(blk.appId);
            if (!idKey) continue;
            const dedKey = `${idKey}::${mLabel}`;
            if (seenAppMonth.has(dedKey)) continue;
            seenAppMonth.add(dedKey);
            if (!outgoingsByAppId.has(idKey)) outgoingsByAppId.set(idKey, []);
            outgoingsByAppId.get(idKey).push({
              contractorName: cName,
              monthLabel: mLabel,
            });
          }
        }
      }
    }
    for (const ce of contractorEntries) {
      const hasCeRow = ce?.sheet_row_num != null && ce?.sheet_row_num !== "" && Number.isInteger(Number(ce.sheet_row_num));
      const ceRow = hasCeRow ? Number(ce.sheet_row_num) : null;
      const parentItem =
        (ce.outgoing_item_id && itemById.get(ce.outgoing_item_id)) ||
        (ceRow !== null && itemByRow.get(ceRow)) ||
        null;
      const parentSecLow = String(parentItem?.section || "").trim().toLowerCase();
      if (ceRow === 111 || parentSecLow === "making_up_cos") continue;
      const cName = normalizeStr_(parentItem?.name || parentItem?.raw_scalars?.["0"]) || "Contractor";
      const ym = normalizeStr_(ce.period_ym);
      const mLabel = ym
        ? formatCatalogMonthHeader_(ym)
        : outColToLabel.get(Number(ce.sheet_col_idx)) || "";
      const blks = parseOutgoingsNoteBlocksLocal_(ce.raw_block);
      if (blks.length > 0) {
        for (const blk of blks) {
          const idKey = normalizeKey_(blk.appId);
          if (!idKey) continue;
          if (!outgoingsByAppId.has(idKey)) outgoingsByAppId.set(idKey, []);
          outgoingsByAppId.get(idKey).push({
            contractorName: cName,
            monthLabel: mLabel,
          });
          if (!contractorPlacementsByAppKey.has(idKey)) contractorPlacementsByAppKey.set(idKey, []);
          contractorPlacementsByAppKey.get(idKey).push({
            slotRow: ce,
            amount: blk.amount ?? ce.amount ?? 0,
          });
        }
      } else if (ce.external_app_id) {
        const idKey = normalizeKey_(ce.external_app_id);
        if (idKey) {
          if (!outgoingsByAppId.has(idKey)) outgoingsByAppId.set(idKey, []);
          outgoingsByAppId.get(idKey).push({
            contractorName: cName,
            monthLabel: mLabel,
          });
          if (!contractorPlacementsByAppKey.has(idKey)) contractorPlacementsByAppKey.set(idKey, []);
          contractorPlacementsByAppKey.get(idKey).push({
            slotRow: ce,
            amount: ce.amount ?? 0,
          });
        }
      }
    }

    const idxDate = findCatalogHeaderCol_(jnlHeaders, ["date", "rec date"], 0);
    const idxDesc = findCatalogHeaderCol_(jnlHeaders, ["description", "descr"], 1);
    const idxNet = findCatalogHeaderCol_(jnlHeaders, ["amount", "net", "excl"], 2);
    const idxRef = findCatalogHeaderCol_(jnlHeaders, ["reference", "ref"], 3);
    const idxAccount = findCatalogHeaderCol_(jnlHeaders, ["account name", "account"], 4);
    const idxStatus = findCatalogHeaderCol_(jnlHeaders, ["status"], 5);
    const idxAppId = findCatalogHeaderCol_(jnlHeaders, ["transaction id", "app id", "txid", "id"], 6);
    const idxPaid = findCatalogHeaderCol_(jnlHeaders, ["date paid", "paid date", "fully paid"], 7);
    const idxVat = findCatalogHeaderCol_(jnlHeaders, ["vat", "tax"], 8);
    const idxGross = findCatalogHeaderCol_(jnlHeaders, ["gross", "incl"], 9);
    const idxCurr = findCatalogHeaderCol_(jnlHeaders, ["currency"], 10);
    const idxContact = findCatalogHeaderCol_(jnlHeaders, ["contact", "supplier", "vendor", "payee"], -1);

    const items = [];
    const seenAppKeys = new Set();
    const sortedRows = dirRes?.jnlSortedRows || [];
    for (let rIdx = 0; rIdx < sortedRows.length; rIdx++) {
      const rawRow = sortedRows[rIdx];
      if (!Array.isArray(rawRow) || rawRow.length === 0) continue;
      const r0 = 3 + rIdx;
      const fmtRow = rawRow.map((val, cRel) =>
        formatCellForDisplay("master", "JnlAppList", r0, 78 + cRel, val, jnlSeed, {})
      );
      const appId = normalizeStr_(fmtRow[idxAppId]).replace(/^'/, "");
      if (!appId) continue;
      const rawStatus = normalizeStr_(fmtRow[idxStatus]);
      const upperStatus = rawStatus.toUpperCase();
      if (upperStatus === "VOIDED" || upperStatus === "DELETED") continue;

      const key = appId.toLowerCase();
      if (seenAppKeys.has(key)) continue;
      seenAppKeys.add(key);

      const dateObj = parseCatalogAnyDate_(fmtRow[idxDate]);
      const description = normalizeStr_(fmtRow[idxDesc]);
      const accountName = normalizeStr_(fmtRow[idxAccount]);
      const contactName =
        idxContact >= 0
          ? normalizeStr_(fmtRow[idxContact])
          : normalizeStr_(fmtRow[11] && !/^\d+(\.\d+)?$/.test(String(fmtRow[11]).trim()) ? fmtRow[11] : "");
      const amount = round2_(parseMoneySimple_(fmtRow[idxNet]));
      const vatAmount = round2_(parseMoneySimple_(fmtRow[idxVat]));
      const grossAmount = round2_(parseMoneySimple_(fmtRow[idxGross]) || amount + vatAmount);
      const rawLower = rawStatus.toLowerCase();
      const status =
        canonicalizeExpenseStatus(rawStatus) ||
        (rawLower === "draft" ? "Draft" : rawLower === "authorised" ? "Received" : "Received");
      const { expenseCategoryType } = classifyExpenseCategory(
        accountName,
        effContractorsList,
        effPassThroughList,
        directCostsMode
      );

      const displayDesc = buildExpenseDescription_({ contactName, description, accountName });

      items.push({
        key,
        itemType: "directCost",
        appId,
        description,
        displayDescription: displayDesc,
        reference: normalizeStr_(fmtRow[idxRef]),
        accountName,
        contactName,
        amount,
        vatAmount,
        grossAmount,
        vatYesNo: Math.abs(vatAmount) > 0.005 ? "Yes" : "No",
        date: formatCatalogDateDisplay_(fmtRow[idxDate]),
        datePaid: formatCatalogDateDisplay_(fmtRow[idxPaid]),
        daysToPay: 30,
        status,
        currency: normalizeStr_(fmtRow[idxCurr]) || "GBP",
        dateTs: dateObj ? dateObj.getTime() : 0,
        monthKey: dateObj ? `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}` : "",
        expenseCategoryType,
      });
    }

    const seenKeys = new Set();
    for (const item of items) {
      seenKeys.add(item.key);
      const placements = expenseSlotMap.get(item.key) || [];
      const currentPlacements = matchedCurrentJob
        ? placements.filter((p) => p.job.parentRowNum === matchedCurrentJob.parentRowNum)
        : [];
      const otherJobPlacements = matchedCurrentJob
        ? placements.filter((p) => p.job.parentRowNum !== matchedCurrentJob.parentRowNum)
        : placements;
      const outgoingsMatches = outgoingsByAppId.get(item.key) || [];
      const contractorPlacements = contractorPlacementsByAppKey.get(item.key) || [];
      const overheadPlacements = overheadPlacementsByAppKey.get(item.key) || [];
      const billLines = billLinesByAppKey.get(item.key) || [];
      const allOtherPlacements = [...otherJobPlacements, ...contractorPlacements, ...overheadPlacements];

      if (currentPlacements.length > 0) {
        const totalOnJob = round2_(currentPlacements.reduce((s, p) => s + parseMoneySimple_(p.slot.amount), 0));
        assignedToCurrentJob.push({
          ...item,
          amountOnJob: totalOnJob || item.amount,
          trancheCount: currentPlacements.length,
          isPartPaidSplit: currentPlacements.length > 1,
        });
        continue;
      }
      if (item.dateTs && item.dateTs < cutoffMs) continue;
      const { score, isLikelyMatch, matchReason } = scoreAccountingItemMatch(item, resolvedTargetJob, "directCost", { learnedBundle });
      if (otherJobPlacements.length > 0) {
        const groupedOthers = groupOtherPlacementsByJob(otherJobPlacements, parseMoneySimple_);
        for (const og of groupedOthers) {
          const otherJob = og.job;
          assignedToOtherJobs.push({
            ...item,
            placementKey: `${item.key}::${og.jobKey}`,
            amountOnJob: og.amountOnJob || item.amount,
            matchScore: score,
            isLikelyMatch,
            ...(matchReason ? { matchReason } : {}),
            sourceType: "job",
            trancheCount: og.placements.length,
            isPartPaidSplit: og.placements.length > 1,
            assignedJob: {
              jobUuid: otherJob.jobUuid || otherJob.id || null,
              rowNum: otherJob.parentRowNum ?? null,
              client: otherJob.client,
              jobName: otherJob.jobName,
              projectCode: otherJob.projectCode,
              isRetainer: otherJob.isRetainer,
            },
          });
        }
        const dcRemInfo = computeUnallocatedDirectCostRemainder(item.amount, allOtherPlacements, billLines);
        if (dcRemInfo.hasRemainder) {
          unassigned.push({
            ...item,
            amount: dcRemInfo.remainingAmount,
            isPartiallyAllocatedRemainder: true,
            alreadyAllocatedAmount: dcRemInfo.placedSum,
            unallocatedLineIds: dcRemInfo.unallocatedLineIds,
            matchScore: score,
            isLikelyMatch,
          });
        }
      } else if (outgoingsMatches.length > 0 || overheadPlacements.length > 0) {
        if (outgoingsMatches.length > 0) {
          const uniqueContractors = [...new Set(outgoingsMatches.map((m) => m.contractorName).filter(Boolean))];
          const uniqueMonths = [...new Set(outgoingsMatches.map((m) => m.monthLabel).filter(Boolean))];
          assignedToOtherJobs.push({
            ...item,
            matchScore: score,
            isLikelyMatch,
            sourceType: "outgoings",
            trancheCount: outgoingsMatches.length,
            isPartPaidSplit: outgoingsMatches.length > 1,
            assignedContractor: {
              name: uniqueContractors.join(", ") || "Contractors",
              monthLabel: uniqueMonths.join(", "),
            },
          });
        }
        if (overheadPlacements.length > 0) {
          const uniqueOverheads = [...new Set(overheadPlacements.map((m) => m.outgoingItemName).filter(Boolean))];
          const uniqueMonths = [...new Set(overheadPlacements.map((m) => m.periodYm ? formatCatalogMonthHeader_(m.periodYm) : "").filter(Boolean))];
          assignedToOtherJobs.push({
            ...item,
            placementKey: `${item.key}::overhead`,
            matchScore: score,
            isLikelyMatch,
            sourceType: "overhead",
            trancheCount: overheadPlacements.length,
            isPartPaidSplit: overheadPlacements.length > 1,
            assignedOverhead: {
              name: uniqueOverheads.join(", ") || "Overheads",
              monthLabel: uniqueMonths.join(", "),
            },
          });
        }
        const dcRemInfo = computeUnallocatedDirectCostRemainder(item.amount, allOtherPlacements, billLines);
        if (dcRemInfo.hasRemainder) {
          unassigned.push({
            ...item,
            amount: dcRemInfo.remainingAmount,
            isPartiallyAllocatedRemainder: true,
            alreadyAllocatedAmount: dcRemInfo.placedSum,
            unallocatedLineIds: dcRemInfo.unallocatedLineIds,
            matchScore: score,
            isLikelyMatch,
          });
        }
      } else {
        unassigned.push({ ...item, matchScore: score, isLikelyMatch });
      }
    }

    if (matchedCurrentJob) {
      for (const [key, placements] of expenseSlotMap.entries()) {
        if (seenKeys.has(key)) continue;
        const cur = placements.filter((p) => p.job.parentRowNum === matchedCurrentJob.parentRowNum);
        if (cur.length === 0) continue;
        const first = cur[0].slot;
        const totalOnJob = round2_(cur.reduce((s, p) => s + parseMoneySimple_(p.slot.amount), 0));
        assignedToCurrentJob.push({
          key,
          itemType: "directCost",
          appId: first.appId,
          description: first.description,
          displayDescription: first.description || first.appId,
          reference: "",
          accountName: "",
          contactName: "",
          amount: totalOnJob,
          amountOnJob: totalOnJob,
          vatAmount: 0,
          grossAmount: totalOnJob,
          vatYesNo: first.vat || "No",
          date: first.date,
          datePaid: "",
          daysToPay: parseInt(first.daysToPay, 10) || 30,
          status: first.status || "Received",
          currency: "GBP",
          dateTs: parseCatalogAnyDate_(first.date)?.getTime() || 0,
          trancheCount: cur.length,
          isPartPaidSplit: cur.length > 1,
        });
      }
    }
  }

  const sortRanked = (a, b) => {
    if ((b.matchScore || 0) !== (a.matchScore || 0)) return (b.matchScore || 0) - (a.matchScore || 0);
    return (b.dateTs || 0) - (a.dateTs || 0);
  };
  unassigned.sort(sortRanked);
  assignedToOtherJobs.sort(sortRanked);
  assignedToCurrentJob.sort((a, b) => (b.dateTs || 0) - (a.dateTs || 0));

  return {
    success: true,
    hasAccounting: true,
    clientName: sbCtx.clientName,
    itemType,
    accountingTool,
    directCostsMode,
    lookbackMonths: cleanLookback,
    unassigned,
    assignedToCurrentJob,
    assignedToOtherJobs,
    smartMatchingEnabled: isSmartMatchingEnabled(tki),
    learnedMatchingBundle: serializeLearnedMatchingBundleForClient(learnedBundle),
  };
}

