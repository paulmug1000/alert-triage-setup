/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 3B: PURE ENTITY INVOICE AUTOMATOR
 * ============================================================================
 * Pure-relational replacements for all 7 Master Invoice Automator entrypoints:
 *   - `pushMatchedInvoicesToConfirmedDirect`       -> `runPurePushInvDetailsDirect`
 *   - `processPartPaidInvoicesDirect`              -> `runPureUpdatePartPaidInvoicesDirect`
 *   - `updateStaleUnsentInvoicesDirect`            -> `runPureRollForwardUnsentStaleInvoicesDirect`
 *   - `updateOverdueInvoicesInConfirmedDirect`     -> `runPureRollForwardOverdueInvoicesDirect`
 *   - `runRetainerInvoiceFixDirect`                -> `runPureRetainerAuditDirect`
 *   - `runManualInvoiceGapScanDirect`              -> `runPureAuditInvoiceGapsDirect`
 *   - `runNativeInvoiceSequenceDirect`             -> `runPureInvoiceSequenceDirect`
 *
 * Also exports `auditInvoiceGapsOnRepo` so `3D` Pure CRM (`InstantConfirmed`)
 * can execute invoice gap reconciliation on the same shared `repo` UoW.
 *
 * Architectural boundaries:
 *   - Zero `NativeGridTab`, `relationalAutomatorCore`, `jobCalcsGridSynthesizer`,
 *     or `clientFormulaEngine` imports.
 *   - Reuses stateless math/policy helpers from `nativeInvoiceAutomatorService.js`
 *     and `invoiceMatchingHelpers.js`, `jobItemsDomainService.js`, and
 *     `evaluateRelationalInvDomain` (`entityInputs: repo.buildComparisonEntityInputs()`).
 * ============================================================================
 */

import { loadPureAutomatorRepo, syncProjectChildRowExtraFields } from "./relationalAutomatorRepo.js";
import { compileAccountingPaymentsToTranches } from "../../utils/paymentTranchesEngine.js";
import {
  loadClientCustomerPaymentStats,
  lookupCustomerPaymentStat,
} from "../customerPaymentStatsService.js";
import { getSupabaseAdmin } from "../supabaseClient.js";
import { resolvePureAutomatorConfig } from "./pureAutomatorConfigHelpers.js";
import { acquireSequenceLock, persistRollingExecHistory, releaseSequenceLock } from "./sequenceLockService.js";
import { buildMasterComparisonSeedGridsFromBundle, synthesizeAccountingInvoiceRow } from "../relationalMasterService.js";
import {
  evaluateRelationalInvDomain,
  loadRelationalDiscrepancies,
} from "../relationalComparisonEngine.js";
import { healMissingRetainerPeriodPlaceholders } from "../utils/retainerPeriodPlaceholderHealer.js";
import {
  buildCompatRawCellsForExpense,
  buildCompatRawCellsForInvoice,
  buildRetainerPeriodPlaceholderInvoice,
  classifyInvoiceEntityTier,
  generateAutoPlaceholderRef,
  isFixedScheduleRetainerEntity,
  normalizeJobItemsOrder,
  retDetectIntervalMonths,
} from "../domain/jobItemsDomainService.js";
import { dateToSerial, formatGasDate, serialToDate } from "../utils/sheetValueUtils.js";
import { pullNativeAccountingInvoices } from "../nativeAccountingPullService.js";
import { sanitizeSheetCell_ } from "../nativeConnectorUtils.js";
import { invalidatePmaClientCache } from "../cacheService.js";
import { invalidateClientActivityCache } from "../activityService.js";
import { reconcileClientInvoiceCommissionTriggers } from "../commissionsService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "../calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "../clientSheetBridgeService.js";
import { insertAutomationLogEntries } from "../nativeSyncOrchestratorService.js";
import { resolveCanonicalInvoiceMatch } from "../sharedHelpers.js";
import {
  reconcileResolvedDiscrepancyAlertsInMemoryAndCache,
  resolveAssignedAlertsInMemoryAndCache,
} from "../alertState.js";
import {
  buildConsolidatedClientsMap_,
  buildInvoiceMetaLookupFromMasterBundle_,
  buildTriageSplitInvoiceRecommendation_,
  collectKnownProjectCodes_,
  evaluateDraftMatchPolicy_,
  evaluateMultiJobLineGuard_,
  formatInvoiceNoByRule_,
  getNonZeroLineItems_,
  shouldBlockConsolidatedClientAutoMatch_,
} from "../invoiceMatchingHelpers.js";
import {
  applyJobInvoiceLineIdsToMemory,
  extractJobInvoiceLineIds,
} from "../invoiceLineAllocationsSchemaStatus.js";
import { analyzeRetainerInvoiceMixedLines_ } from "../proactiveEntityChecks.js";
import {
  calculateDaysBetween_,
  calculateRevenueSplit_,
  checkDateWindow_,
  checkJobDateWindow_,
  checkStaleNoteDateGrace_,
  computeInclusiveRetainerMonths_,
  computeJobHintBonus_,
  computeSlotDateDiffDays_,
  computeUpdatedRollingLog_,
  countRowsWithFlags_,
  findSlotWithTolerance_,
  getDiscrepancySettings_,
  getHeaderMap_,
  isCellEmpty_,
  isNonZeroRecharged_,
  isPlaceholderExpense_,
  isPlaceholderInvoice_,
  isSheetErrorToken_,
  normalizeClientMatchText_,
  normalizeInvoiceRef,
  normalizeInvoiceRef_,
  parsePaymentDate_,
  parseShortDdMmmYy_,
  parseSplitDateVal_,
  parseVariableRetainerTag_,
  safeParseDays_,
  scoreClientMatch_,
  selectBestSlotCandidate_,
} from "../nativeInvoiceAutomatorService.js";
import {
  DEFAULT_AUTO_MATCH_DRAFTS,
  DEFAULT_STALE_PUSH_DAYS,
  DEFAULT_STALE_ROLL_GRACE_DAYS,
  formatVarRetainerMonthJobName,
  parseAutoMatchDrafts,
  parseStalePushDays,
  resolveFixedRetainerPeriodTargetRevenue,
} from "../../utils/helpers.js";
import { ymToStartEndDates } from "../../utils/retainerLifecycleEngine.js";
import {
  extractAccountingInvoiceOverrideMeta,
  extractJobInvoiceTimingMeta,
  getFallbackAccountingOverridesMap,
} from "../invoiceTimingSchemaStatus.js";
import {
  buildConfirmedPeriodYmMaps,
  buildConfirmedTabAdapter,
  clearInvoiceAmountFormulas_,
  clearInvoiceDaysToPayFormulas_,
  clearInvoiceSendDateFormulas_,
  clearOriginalSendDateOnSlot,
  recordOriginalSendDateOnRoll,
} from "../utils/retainerMatchingAndOriginalDateHelpers.js";
import {
  applyCreditAdjustedRetainerMatchOnRepo_,
  finalizeCreditAdjustedRetainerMatchesPostCommit_,
} from "../retainerCreditAdjustedInvoiceService.js";
import { applyRechargedExpensesUpdateOnRepo_ } from "../utils/rechargedFeeInvoiceMatcher.js";
export { clearInvoiceAmountFormulas_, clearInvoiceDaysToPayFormulas_, clearInvoiceSendDateFormulas_ };
import {
  computePredictedInvoiceTiming,
  normalizePaymentDateYmd,
  resolveExpectedPaymentDateMode,
  resolveInvoicePaymentDates,
} from "../../utils/invoicePaymentDateEngine.js";

if (typeof window !== "undefined") {
  throw new Error("services/automators/pureInvoiceAutomatorService.js is server-only.");
}

const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();

const CONFIRMED_PROJ_HEADERS = (() => {
  const h = [];
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[3] = "Date conf";
  h[4] = "Lead src";
  h[5] = "VAT?";
  h[6] = "Project / retainer";
  h[7] = "Start date";
  h[8] = "End date";
  h[9] = "No end date?";
  h[10] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  h[11] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  h[12] = "Recharged expenses (excl VAT)";
  h[30] = "Uneven split";
  h[33] = "Direct costs - excl VAT";
  h[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  h[42] = "Inv 1 ref";
  h[43] = "Inv 1 SEND date";
  h[44] = "Inv 1 days to pay";
  h[45] = "Inv 1 status";
  h[46] = "Inv 1 of which rechgd";
  h[47] = "Inv 1 cost month";
  h[48] = "Project invoice 2 (excl VAT)";
  h[49] = "Inv 2 ref";
  h[50] = "Inv 2 SEND date";
  h[51] = "Inv 2 days to pay";
  h[52] = "Inv 2 status";
  h[53] = "Inv 2 of which rechgd";
  h[54] = "Inv 2 cost month";
  h[55] = "Project invoice 3 (excl VAT)";
  h[56] = "Inv 3 ref";
  h[57] = "Inv 3 SEND date";
  h[58] = "Inv 3 days to pay";
  h[59] = "Inv 3 status";
  h[60] = "Inv 3 of which rechgd";
  h[61] = "Inv 3 cost month";
  return h;
})();
const CONFIRMED_PROJ_HEADER_MAP = getHeaderMap_(CONFIRMED_PROJ_HEADERS);

function round2_(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function fuzzyMatchName_(str) {
  return String(str || "").toLowerCase().replace(/&/g, "and").replace(/\s+/g, "");
}

function isLegacyUnmergedSiblingJob_(parentJob, candJob, { isConfTab = true, prevClientOverride = undefined } = {}) {
  if (!parentJob || !candJob || candJob.id === parentJob.id) return false;
  if ((Number(candJob.sheet_child_row_count) || 0) !== 0 || candJob.retainer_series_id) return false;
  if (fuzzyMatchName_(candJob.job_name) !== fuzzyMatchName_(parentJob.job_name)) return false;
  const parentClientRef = prevClientOverride !== undefined ? prevClientOverride : parentJob.customer_name;
  const custMatches =
    fuzzyMatchName_(candJob.customer_name) === fuzzyMatchName_(parentClientRef) ||
    (isCellEmpty_(candJob.customer_name) && isCellEmpty_(candJob.project_code));
  if (!custMatches) return false;
  return (
    parseMoneyLocal_(candJob.revenue) === 0 &&
    (isConfTab ? parseMoneyLocal_(candJob.recharged_expenses) : 0) === 0 &&
    isCellEmpty_(candJob.start_date) &&
    isCellEmpty_(candJob.project_code)
  );
}

function parseMoneyLocal_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function parseDateAny_(v) {
  if (!v && v !== 0) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === "number" && v > 20000 && v < 100000) {
    return new Date(EPOCH_1899_MS + Math.round(v * 86400000));
  }
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const ser = parseFloat(s);
    if (ser > 20000 && ser < 100000) return new Date(EPOCH_1899_MS + Math.round(ser * 86400000));
  }
  const shortMatch = parseShortDdMmmYy_(s);
  if (shortMatch) return shortMatch;
  const slashMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (slashMatch) {
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += yr >= 70 ? 1900 : 2000;
    const d = new Date(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
    if (!Number.isNaN(d.getTime())) return d;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatShortDateLocal_(dateObj) {
  if (!(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return "";
  return formatGasDate(dateObj, "Europe/London", "d-MMM-yy");
}

function isSameCalendarDay_(a, b) {
  const da = parseDateAny_(a);
  const db = parseDateAny_(b);
  if (!da || !db) return !da && !db;
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

function formatNoteTsLocal_(nowDate = new Date()) {
  const dt = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  return formatGasDate(dt, "Europe/London", "dd-MMM HH:mm");
}

function appendInvFieldNote_(inv, fieldKey, entryText) {
  if (!inv || !entryText) return;
  if (!inv.field_notes || typeof inv.field_notes !== "object") inv.field_notes = {};
  if (!inv.cell_notes || typeof inv.cell_notes !== "object") inv.cell_notes = {};
  const cellKey = fieldKey === "send_date" ? "2" : fieldKey === "days_to_pay" ? "3" : null;
  const existingField = String(inv.field_notes[fieldKey] || "").trim();
  const existingCell = cellKey ? String(inv.cell_notes[cellKey] || "").trim() : "";
  const existing = existingField || existingCell;
  const next = existing ? `${existing}\n${entryText}` : entryText;
  inv.field_notes[fieldKey] = next;
  if (cellKey) inv.cell_notes[cellKey] = next;
  if (fieldKey === "send_date") {
    inv._sendDateNote = next;
  }
}

function getInvSendDateNoteText_(inv) {
  if (!inv) return "";
  if (inv._sendDateNote) return String(inv._sendDateNote);
  if (inv.field_notes && typeof inv.field_notes === "object" && inv.field_notes.send_date) {
    return String(inv.field_notes.send_date);
  }
  if (inv.cell_notes && typeof inv.cell_notes === "object") {
    return String(
      inv.cell_notes.send_date || inv.cell_notes["2"] || inv.cell_notes["43"] || inv.cell_notes["50"] || inv.cell_notes["57"] || ""
    );
  }
  return "";
}

function cloneInvoiceFormulaObjects_(inv) {
  const cf = inv?.custom_formulas && typeof inv.custom_formulas === "object" ? { ...inv.custom_formulas } : {};
  const ff = inv?.field_formulas && typeof inv.field_formulas === "object" ? { ...inv.field_formulas } : {};
  const sfRaw = inv?.semantic_formulas && typeof inv.semantic_formulas === "object" ? inv.semantic_formulas : null;
  const sf = sfRaw ? { ...sfRaw, ...(sfRaw._exact && typeof sfRaw._exact === "object" ? { _exact: { ...sfRaw._exact } } : {}) } : {};
  return { custom_formulas: cf, field_formulas: ff, semantic_formulas: sf };
}

/**
 * @param {any} repo
 * @param {string} jobId
 * @param {Iterable<any>} [affectedOffsets]
 */
function compactJobRowInvoiceSlotsOnRepo_(repo, jobId, affectedOffsets = []) {
  if (!repo || !jobId || typeof repo.getInvoicesForJob !== "function") return;
  const offsets = new Set(
    (Array.isArray(affectedOffsets) ? affectedOffsets : Array.from(affectedOffsets || [])).map(
      (o) => Number(o) || 0
    )
  );
  if (offsets.size === 0) return;
  const allInvs = repo.getInvoicesForJob(jobId) || [];
  for (const off of offsets) {
    const rowInvs = allInvs
      .filter((inv) => inv && (Number(inv.row_offset) || 0) === off)
      .sort((a, b) => (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0));
    for (let idx = 0; idx < rowInvs.length; idx++) {
      const inv = rowInvs[idx];
      if ((Number(inv.slot_index) || 0) !== idx) {
        inv.slot_index = idx;
        repo.syncInvoiceRawCells(inv);
        repo.upsertInvoice(inv);
      }
    }
  }
}

function makeMatrixAccessor_(grid = []) {
  const g = Array.isArray(grid) ? grid : [];
  return {
    getCell(a1) {
      const m = /^([A-Z]+)(\d+)$/i.exec(String(a1 || "").trim());
      if (!m) return "";
      let col = 0;
      const letters = m[1].toUpperCase();
      for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
      const r0 = parseInt(m[2], 10) - 1;
      const c0 = col - 1;
      return g[r0]?.[c0] ?? "";
    },
    setCell(a1, val) {
      const m = /^([A-Z]+)(\d+)$/i.exec(String(a1 || "").trim());
      if (!m) return;
      let col = 0;
      const letters = m[1].toUpperCase();
      for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
      const r0 = parseInt(m[2], 10) - 1;
      const c0 = col - 1;
      while (g.length <= r0) g.push([]);
      while (g[r0].length <= c0) g[r0].push("");
      g[r0][c0] = val;
    },
    getRange(r1, c1, nr, nc) {
      const out = [];
      for (let r = r1 - 1; r < r1 - 1 + nr; r++) {
        const rowOut = [];
        for (let c = c1 - 1; c < c1 - 1 + nc; c++) {
          rowOut.push(g[r]?.[c] ?? "");
        }
        out.push(rowOut);
      }
      return out;
    },
  };
}

function readDiscrepancySettingsFromAlertGrid_(alertGrid) {
  const acc = makeMatrixAccessor_(alertGrid);
  const rows = acc.getRange(40, 1, 6, 2); // A40:B45
  const settings = { include: [], exclude: [], ignore: [] };
  for (const row of rows) {
    const headerName = String(row[0] ?? "").trim().replace(/\s+/g, " ");
    const action = String(row[1] ?? "").toLowerCase().trim();
    if (!headerName) continue;
    if (action === "include") settings.include.push(headerName);
    else if (action === "exclude") settings.exclude.push(headerName);
    else if (action === "ignore") settings.ignore.push(headerName);
  }
  return settings;
}

function getVarRetainerTagFromJob_(job) {
  const raw = String(job?.uneven_split ?? job?.raw_scalars?.["30"] ?? "").trim();
  if (!raw || raw.indexOf("[VarRetainer]") !== 0) return { raw: "", meta: null };
  return { raw, meta: parseVariableRetainerTag_(raw) };
}

function isFixedRetainerJob_(repo, job) {
  if (!job) return false;
  const { meta } = getVarRetainerTagFromJob_(job);
  if (meta) return false;
  const seriesKey = job.retainer_series_id || job.series_id;
  const seriesRec = seriesKey ? repo.seriesById.get(seriesKey) : null;
  if (isFixedScheduleRetainerEntity(job, seriesRec)) return true;
  return String(job.job_type || "").trim().toLowerCase().includes("retainer");
}

function repackJobSortOrders_(jobs = []) {
  jobs.sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
  for (let i = 0; i < jobs.length; i++) {
    jobs[i].sort_order = i;
  }
}

/**
 * Builds a lightweight sparse matrix projection of Confirmed jobs & their
 * `(row_offset, slot_index)` invoice slots so stateless matchers
 * (`findSlotWithTolerance_`, `evaluateMultiJobLineGuard_`,
 * `shouldBlockConsolidatedClientAutoMatch_`) run 100% verbatim on entities.
 */
function buildConfirmedSlotProjection_(repo) {
  const data = [CONFIRMED_PROJ_HEADERS];
  const rowMeta = [null];
  const jobs = [...repo.confirmedJobs].sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));

  for (const job of jobs) {
    const invs = repo.getInvoicesForJob(job.id);
    const periods = repo.getPeriodsForJob(job.id);
    let maxOffset = Math.max(0, Number(job.sheet_child_row_count) || 0);
    for (const inv of invs) {
      const off = Math.max(0, Number(inv.row_offset) || 0);
      if (off > maxOffset) maxOffset = off;
    }
    if (isFixedRetainerJob_(repo, job) && periods.length > maxOffset) {
      maxOffset = Math.max(maxOffset, periods.length);
    }

    const invMap = new Map();
    for (const inv of invs) {
      const off = Math.max(0, Number(inv.row_offset) || 0);
      const slot = Math.max(0, Math.min(2, Number(inv.slot_index) || 0));
      invMap.set(`${off}:${slot}`, inv);
    }

    const { periodById, periodYmByOff } = buildConfirmedPeriodYmMaps(isFixedRetainerJob_(repo, job), periods);
    const { raw: vrRaw } = getVarRetainerTagFromJob_(job);
    const parsedStart = parseDateAny_(job.start_date) || "";
    const parsedEnd = job.no_end_date && isCellEmpty_(job.end_date) ? new Date(2050, 11, 31) : (parseDateAny_(job.end_date) || "");
    const rawRevVal = job.raw_scalars?.["32"] ?? job.raw_scalars?.revenue ?? job.revenue ?? 0;
    const rawDcVal = job.raw_scalars?.["33"] ?? job.raw_scalars?.direct_costs ?? job.direct_costs ?? 0;
    const rawRechVal = job.raw_scalars?.["17"] ?? job.raw_scalars?.recharged_expenses ?? job.recharged_expenses ?? 0;

    for (let off = 0; off <= maxOffset; off++) {
      const row = [];
      row[0] = job.customer_name || "";
      row[1] = job.job_name || "";
      row[2] = job.project_code || "";
      row[3] = off === 0 ? (job.date_confirmed || "") : "";
      row[4] = off === 0 ? (job.lead_source || "") : "";
      row[5] = job.vat_applicable || "Yes";
      row[6] = off === 0 ? (job.job_type || "Project") : "";
      row[7] = off === 0 ? parsedStart : "";
      row[8] = off === 0 ? parsedEnd : "";
      row[9] = off === 0 ? (job.no_end_date ? true : "") : "";
      row[10] = off === 0 ? rawRevVal : "";
      row[11] = off === 0 ? rawDcVal : "";
      row[12] = off === 0 ? rawRechVal : "";
      row[30] = off === 0 ? vrRaw : "";
      row[33] = row[11];

      for (let s = 0; s < 3; s++) {
        const inv = invMap.get(`${off}:${s}`);
        const base = 41 + s * 7;
        if (inv) {
          row[base] = inv.amount ?? "";
          row[base + 1] = inv.invoice_ref ?? "";
          row[base + 2] = parseDateAny_(inv.send_date) || "";
          row[base + 3] = inv.days_to_pay ?? "";
          row[base + 4] = inv.status ?? "";
          row[base + 5] = inv.of_which_recharged ?? 0;
          row[base + 6] = inv.cost_month ?? "";
        } else {
          row[base] = "";
          row[base + 1] = "";
          row[base + 2] = "";
          row[base + 3] = "";
          row[base + 4] = "";
          row[base + 5] = "";
          row[base + 6] = "";
        }
      }
      data.push(row);
      const slot0Inv = invMap.get(`${off}:0`) || null;
      const rowPeriodYm =
        (slot0Inv?.retainer_period_id && periodById.get(slot0Inv.retainer_period_id)?.period_ym) ||
        periodYmByOff.get(off) ||
        "";
      rowMeta.push({ job, rowOffset: off, invMap, periodYm: String(rowPeriodYm || "").trim() });
    }
  }
  const confirmedTabAdapter = buildConfirmedTabAdapter(rowMeta, getInvSendDateNoteText_);
  return { data, headerMap: CONFIRMED_PROJ_HEADER_MAP, rowMeta, confirmedTabAdapter };
}

function getSlotInvoiceForProjection_(repo, job, rowOffset, slotIdx) {
  const invs = repo.getInvoicesForJob(job.id);
  return (
    invs.find(
      (i) => Math.max(0, Number(i.row_offset) || 0) === rowOffset && Math.max(0, Number(i.slot_index) || 0) === slotIdx
    ) || null
  );
}

function upsertSlotInvoiceOnJob_(repo, job, rowOffset, slotIdx, mutatorFn) {
  let inv = getSlotInvoiceForProjection_(repo, job, rowOffset, slotIdx);
  if (!inv) {
    let matchedPeriodId = null;
    if (rowOffset >= 1 && isFixedRetainerJob_(repo, job)) {
      const periods = repo.getPeriodsForJob(job.id);
      const matchedPeriod = periods.find(
        (p) => Number(p.period_index) === rowOffset - 1 || Number(p.metadata?.sourceRowOffset) === rowOffset
      );
      matchedPeriodId = matchedPeriod?.id || null;
    }
    inv = {
      id: repo.newUuid(),
      client_id: repo.clientId,
      client_name: repo.clientName,
      job_id: job.id,
      retainer_period_id: matchedPeriodId,
      accounting_invoice_id: null,
      row_offset: rowOffset,
      slot_index: slotIdx,
      slot_order: rowOffset * 3 + slotIdx,
      amount: 0,
      invoice_ref: "",
      send_date: "",
      days_to_pay: 30,
      status: "",
      of_which_recharged: 0,
      cost_month: "",
      description: "",
      is_placeholder: false,
      raw_cells: [],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    };
  }
  mutatorFn(inv);
  inv.is_placeholder = Boolean(isPlaceholderInvoice_(inv.invoice_ref));
  if (!inv.is_placeholder) clearOriginalSendDateOnSlot(inv);
  repo.syncInvoiceRawCells(inv);
  repo.upsertInvoice(inv);
  if (rowOffset > (Number(job.sheet_child_row_count) || 0)) {
    job.sheet_child_row_count = rowOffset;
    repo.upsertJob("Confirmed", job);
  }
  repo.markJobTabDirty("Confirmed");
  return inv;
}

// ============================================================================
// 1. VARIABLE RETAINER RUNWAYS & FIXED RETAINER AUDIT ON REPO
// ============================================================================

function rollVariableRetainerRunwaysOnRepo_(repo, { targetDay = 28, defaultDays = 30, logs = [], nowDate = new Date() } = {}) {
  const seriesMap = Object.create(null);
  const confirmed = [...repo.confirmedJobs].sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));

  for (const job of confirmed) {
    const { meta: tag } = getVarRetainerTagFromJob_(job);
    if (!tag) continue;
    const rawRev = parseMoneyLocal_(job.revenue);
    const rawStart = parseDateAny_(job.start_date);
    if (!rawStart) continue;
    const client = String(job.customer_name || "").trim();
    const jobNameRaw = String(job.job_name || "").trim();
    const derivedSeries = tag.series
      ? tag.series
      : jobNameRaw.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
    if (!client || !derivedSeries) continue;

    const key = `${client.toLowerCase()}||${derivedSeries.toLowerCase()}`;
    if (!seriesMap[key]) {
      seriesMap[key] = {
        client,
        series: derivedSeries,
        tag,
        baseRev: tag.baseRev > 0 ? tag.baseRev : rawRev,
        baseDc: tag.baseDc > 0 ? tag.baseDc : parseMoneyLocal_(job.direct_costs),
        sendDay: tag.sendDay || targetDay || 28,
        endStr: tag.end || "",
        latestMonthYm: -1,
        latestJob: job,
        monthSet: new Set(),
      };
    }
    const ym = rawStart.getFullYear() * 12 + rawStart.getMonth();
    seriesMap[key].monthSet.add(ym);
    if (ym >= seriesMap[key].latestMonthYm) {
      seriesMap[key].latestMonthYm = ym;
      seriesMap[key].latestJob = job;
      if (tag.series) seriesMap[key].tag = tag;
      if (tag.baseRev > 0) seriesMap[key].baseRev = tag.baseRev;
      if (tag.baseDc > 0) seriesMap[key].baseDc = tag.baseDc;
      if (tag.end) seriesMap[key].endStr = tag.end;
    }
  }

  const now = new Date(nowDate);
  const currentYm = now.getFullYear() * 12 + now.getMonth();
  const maxRunwayYm = currentYm + 18;
  let totalCreated = 0;

  for (const entry of Object.values(seriesMap)) {
    if (entry.latestMonthYm < 0 || entry.baseRev <= 0) continue;
    let endYm = maxRunwayYm;
    if (entry.endStr && entry.endStr !== "31-Dec-2050") {
      const parsedEnd = parseDateAny_(entry.endStr);
      if (parsedEnd) endYm = Math.min(maxRunwayYm, parsedEnd.getFullYear() * 12 + parsedEnd.getMonth());
    }
    if (endYm <= entry.latestMonthYm) continue;

    const monthsToAdd = [];
    const startBuildYm = Math.max(entry.latestMonthYm + 1, currentYm);
    for (let ym = startBuildYm; ym <= endYm; ym++) {
      if (!entry.monthSet.has(ym)) monthsToAdd.push(ym);
    }
    if (monthsToAdd.length === 0) continue;

    const anchorJob = entry.latestJob;
    let insertIdx = repo.confirmedJobs.findIndex((j) => j.id === anchorJob.id);
    if (insertIdx === -1) insertIdx = repo.confirmedJobs.length - 1;
    while (
      insertIdx + 1 < repo.confirmedJobs.length &&
      isLegacyUnmergedSiblingJob_(anchorJob, repo.confirmedJobs[insertIdx + 1], { isConfTab: true })
    ) {
      insertIdx++;
    }
    const endTag = entry.endStr || "31-Dec-2050";
    const safeSeries = String(entry.series || "").replace(/[\|\r\n\t]+/g, " ").trim();
    const aeTag = `[VarRetainer] ${safeSeries} | baseRev:${entry.baseRev} | baseDC:${entry.baseDc} | end:${endTag} | day:${entry.sendDay}`;
    const safeDefaultDays =
      defaultDays !== undefined && defaultDays !== null && String(defaultDays).trim() !== "" && Number.isFinite(Number(defaultDays)) && Number(defaultDays) >= 0
        ? Number(defaultDays)
        : 30;

    const newJobs = [];
    for (let k = 0; k < monthsToAdd.length; k++) {
      const ymVal = monthsToAdd[k];
      const yr = Math.floor(ymVal / 12);
      const mo = ymVal % 12;
      const mStart = new Date(yr, mo, 1);
      const mEnd = new Date(yr, mo + 1, 0);
      const clampDay = Math.min(entry.sendDay || 28, mEnd.getDate());
      const invSendDate = new Date(yr, mo, clampDay);
      const newJobId = repo.newUuid();
      const jobName = formatVarRetainerMonthJobName(entry.series, mStart);
      const newJob = {
        id: newJobId,
        client_id: repo.clientId,
        client_name: repo.clientName,
        tab_type: "confirmed",
        retainer_series_id: anchorJob.retainer_series_id || anchorJob.series_id || null,
        retainer_period_ym: `${yr}-${String(mo + 1).padStart(2, "0")}`,
        sort_order: 0,
        sheet_row_num: null,
        sheet_child_row_count: 0,
        customer_name: entry.client,
        job_name: jobName,
        project_code: anchorJob.project_code || "",
        lead_owner: anchorJob.lead_owner || "",
        date_confirmed: "",
        lead_source: anchorJob.lead_source || "",
        job_type: "Retainer",
        product_line: anchorJob.product_line || "",
        vat_applicable: anchorJob.vat_applicable || "Yes",
        revenue: entry.baseRev,
        direct_costs: entry.baseDc,
        recharged_expenses: 0,
        start_date: formatShortDateLocal_(mStart),
        end_date: formatShortDateLocal_(mEnd),
        no_end_date: false,
        likelihood_pct: null,
        copied_to_confirmed: "",
        is_job_costing: false,
        uneven_split: aeTag,
        raw_scalars: (() => {
          const rs = { ...(anchorJob.raw_scalars || {}), "30": aeTag };
          delete rs["3"];
          delete rs["39"];
          delete rs["107"];
          return rs;
        })(),
        extra_fields: anchorJob.extra_fields ? { ...anchorJob.extra_fields } : {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      };
      repo.syncJobRawScalars(newJob, {
        customer_name: entry.client,
        job_name: jobName,
        vat_applicable: newJob.vat_applicable,
        job_type: "Retainer",
        revenue: entry.baseRev,
        direct_costs: entry.baseDc,
        recharged_expenses: 0,
        start_date: newJob.start_date,
        end_date: newJob.end_date,
        uneven_split: aeTag,
      });
      newJobs.push(newJob);

      const phInv = {
        id: repo.newUuid(),
        client_id: repo.clientId,
        client_name: repo.clientName,
        job_id: newJobId,
        retainer_period_id: null,
        accounting_invoice_id: null,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: round2_(entry.baseRev),
        invoice_ref: generateAutoPlaceholderRef("PLACE-INV"),
        send_date: formatShortDateLocal_(invSendDate),
        days_to_pay: safeDefaultDays,
        status: "",
        of_which_recharged: 0,
        cost_month: "",
        description: "",
        is_placeholder: true,
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      };
      repo.syncInvoiceRawCells(phInv);
      repo.upsertInvoice(phInv);

      if (entry.baseDc > 0) {
        const phExp = {
          id: repo.newUuid(),
          client_id: repo.clientId,
          client_name: repo.clientName,
          job_id: newJobId,
          retainer_period_id: null,
          accounting_direct_cost_id: null,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          description: `Auto Direct Cost - ${jobName}`,
          amount: round2_(entry.baseDc),
          vat_applicable: anchorJob.vat_applicable || "Yes",
          received_date: formatShortDateLocal_(mStart),
          days_to_pay: safeDefaultDays,
          status: "",
          external_app_id: generateAutoPlaceholderRef("PLACE-EXP"),
          is_placeholder: true,
          raw_cells: [],
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
          semantic_formulas: {},
        };
        repo.syncExpenseRawCells(phExp);
        repo.upsertExpense(phExp);
      }
    }

    repo.confirmedJobs.splice(insertIdx + 1, 0, ...newJobs);
    repackJobSortOrders_(repo.confirmedJobs);
    for (const j of repo.confirmedJobs) repo.upsertJob("Confirmed", j);
    repo.markJobTabDirty("Confirmed");
    totalCreated += newJobs.length;
    logs.push(
      `[VarRetainer Runway] Added ${newJobs.length} month row(s) for ${entry.client} | ${entry.series} (horizon to ${endYm % 12 + 1}/${Math.floor(endYm / 12)}).`
    );
  }
  return totalCreated;
}

export function auditRetainerInvoicesOnRepo_(repo, { alertGrid = [], keyInfoGrid = [], nowDate = new Date() } = {}) {
  const logs = [];
  let fixesApplied = 0;
  const dca = makeMatrixAccessor_(alertGrid);
  const ki = makeMatrixAccessor_(keyInfoGrid);
  const rawTargetDay = parseInt(dca.getCell("B51"), 10);
  const targetDay = !Number.isNaN(rawTargetDay) && rawTargetDay > 0 ? rawTargetDay : 28;
  const rawDefaultDays = parseInt(dca.getCell("B52"), 10);
  const defaultDays = !Number.isNaN(rawDefaultDays) && rawDefaultDays >= 0 ? rawDefaultDays : 30;
  const retainerDurMode = String(ki.getCell("F18") || "Raw date rounding").trim() || "Raw date rounding";

  fixesApplied += rollVariableRetainerRunwaysOnRepo_(repo, { targetDay, defaultDays, logs, nowDate });

  const today = new Date(nowDate);
  const currentMonthVal = today.getFullYear() * 12 + today.getMonth();

  for (const job of repo.confirmedJobs) {
    if (!isFixedRetainerJob_(repo, job)) continue;
    const startD = parseDateAny_(job.start_date);
    const endD = parseDateAny_(job.end_date) || new Date(2050, 11, 31);
    const monthlyFee = parseMoneyLocal_(job.revenue);
    if (monthlyFee <= 0 || !startD || Number.isNaN(startD.getTime())) continue;
    if (endD && !Number.isNaN(endD.getTime()) && endD.getFullYear() < 2035 && endD.getTime() < startD.getTime()) continue;

    const existingInvs = [...repo.getInvoicesForJob(job.id)].sort(
      (a, b) =>
        (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) ||
        (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0)
    );
    const existingExps = repo.getExpensesForJob(job.id);
    const existingPeriodsPre = repo.getPeriodsForJob(job.id);
    const parentInvsAll = existingInvs.filter((i) => (Number(i.row_offset) || 0) === 0);
    const parentInvNetSum = parentInvsAll.reduce(
      (sum, i) => sum + (parseMoneyLocal_(i.amount) - parseMoneyLocal_(i.of_which_recharged)),
      0
    );
    const parentInvAmt = Math.max(0, parentInvNetSum);
    let jobTargetDay = targetDay;
    if (parentInvAmt > 0) {
      const hasAnyChildOrPeriod =
        existingInvs.some((i) => (Number(i.row_offset) || 0) >= 1) ||
        existingExps.some((e) => (Number(e.row_offset) || 0) >= 1) ||
        existingPeriodsPre.length > 0;
      const isFiniteEndPre = Boolean(endD && !Number.isNaN(endD.getTime()) && endD.getFullYear() < 2035);
      const safeDurationPre = isFiniteEndPre ? computeInclusiveRetainerMonths_(startD, endD, retainerDurMode) : 999;
      const effectiveEndValPre = isFiniteEndPre
        ? startD.getFullYear() * 12 + startD.getMonth() + safeDurationPre - 1
        : 2050 * 12 + 11;
      const isMultiMonthActiveOrFuture =
        (!isFiniteEndPre || safeDurationPre > 1) && !(isFiniteEndPre && effectiveEndValPre < currentMonthVal);
      const allParentInvsAreUnbilledPlaceholders =
        parentInvsAll.length > 0 &&
        parentInvsAll.every((inv) => {
          if (!inv) return true;
          if (String(inv.accounting_invoice_id || "").trim()) return false;
          const st = String(inv.status || "").trim().toLowerCase();
          if (st === "paid" || st === "sent" || st.includes("part")) return false;
          const ref = String(inv.invoice_ref || "").trim();
          if (!ref || ref === "0") return true;
          return isPlaceholderInvoice_(ref) || Boolean(inv.is_placeholder && /^(?:place|manual|unrecon)/i.test(ref));
        });
      if (hasAnyChildOrPeriod || !isMultiMonthActiveOrFuture || !allParentInvsAreUnbilledPlaceholders) {
        continue;
      }

      let parentSeedDay = null;
      for (const pInv of parentInvsAll) {
        const pDt = parseDateAny_(pInv?.send_date);
        if (pDt && !Number.isNaN(pDt.getTime())) {
          const diffM = Math.abs(
            pDt.getFullYear() * 12 + pDt.getMonth() - (startD.getFullYear() * 12 + startD.getMonth())
          );
          if (diffM <= 1) {
            parentSeedDay = pDt.getDate();
            break;
          }
        }
      }
      if (parentSeedDay) jobTargetDay = parentSeedDay;

      for (const pInv of parentInvsAll) {
        if (pInv?.id) repo.removeInvoice(job.id, pInv.id);
      }
      for (let idx = existingInvs.length - 1; idx >= 0; idx--) {
        if ((Number(existingInvs[idx]?.row_offset) || 0) === 0) {
          existingInvs.splice(idx, 1);
        }
      }
      repo.markJobTabDirty("Confirmed");
      logs.push(
        `[Retainers - Confirmed] Cleared ${parentInvsAll.length} unbilled parent-row placeholder invoice(s) for ${job.customer_name} | ${job.job_name} before generating monthly child schedule.`
      );
    }

    // Build childEntries ordered by row_offset >= 1 (mirroring Confirmed child rows, summing all slots)
    const childOffsetsSet = new Set();
    for (const inv of existingInvs) {
      if ((Number(inv.row_offset) || 0) >= 1) childOffsetsSet.add(Number(inv.row_offset));
    }
    const sortedOffsets = [...childOffsetsSet].sort((a, b) => a - b);
    const childEntries = sortedOffsets.map((off) => {
      const allOffInvs = existingInvs.filter((i) => Number(i.row_offset) === off);
      const slot1Inv = allOffInvs.find((i) => (Number(i.slot_index) || 0) === 0) || allOffInvs[0] || null;
      let netAmt = 0;
      let posAmt = 0;
      let earliestPosDate = null;
      let earliestAnyDate = null;
      for (const inv of allOffInvs) {
        if (!inv) continue;
        const fee = parseMoneyLocal_(inv.amount) - parseMoneyLocal_(inv.of_which_recharged);
        netAmt += fee;
        if (fee > 0) posAmt += fee;
        const parsedDt = parseDateAny_(inv.send_date);
        if (parsedDt && !Number.isNaN(parsedDt.getTime())) {
          if (fee > 0 && (!earliestPosDate || parsedDt.getTime() < earliestPosDate.getTime())) earliestPosDate = parsedDt;
          if (!earliestAnyDate || parsedDt.getTime() < earliestAnyDate.getTime()) earliestAnyDate = parsedDt;
        }
      }
      const spanAmt = netAmt > 0.005 ? netAmt : posAmt;
      const isStandaloneCreditRow = posAmt <= 0.005 && netAmt < -0.005;
      const dt = isStandaloneCreditRow ? null : (earliestPosDate || earliestAnyDate);
      return {
        rowOffset: off,
        inv: slot1Inv,
        allInvs: allOffInvs,
        allExps: existingExps.filter((e) => Number(e.row_offset) === off),
        amt: spanAmt,
        netAmt,
        isStandaloneCreditRow,
        date: dt,
      };
    });

    let lastDate = new Date(startD);
    let maxChildDate = null;
    for (const ce of childEntries) {
      if (ce.date && (!maxChildDate || ce.date.getTime() > maxChildDate.getTime())) {
        maxChildDate = ce.date;
        lastDate = maxChildDate;
      }
    }

    let childDates = childEntries.map((e) => e.date).filter(Boolean);
    const childAmts = childEntries.map((e) => e.amt).filter((a) => a > 0);
    const rawTypeLower = String(job.job_type || "").trim().toLowerCase();
    let intervalMonths = 1;
    if (rawTypeLower.includes("quarter")) intervalMonths = 3;
    else if (rawTypeLower.includes("semi-annual") || rawTypeLower.includes("semiannual") || rawTypeLower.includes("half")) {
      intervalMonths = 6;
    } else if (rawTypeLower.includes("annual") || rawTypeLower.includes("year")) intervalMonths = 12;
    else if (rawTypeLower.includes("bi-month") || rawTypeLower.includes("bimonth")) intervalMonths = 2;
    else if (rawTypeLower.includes("month")) intervalMonths = 1;
    else {
      let inferred = 0;
      if (monthlyFee > 0 && childAmts.length > 0) {
        for (const m of [2, 3, 6, 12]) {
          if (childAmts.every((a) => Math.abs(a / monthlyFee - m) <= 0.15)) {
            inferred = m;
            break;
          }
        }
      }
      if (inferred > 0 && (childDates.length < 2 || inferred >= 3)) {
        intervalMonths = inferred;
      } else if (childDates.length >= 2) {
        intervalMonths = retDetectIntervalMonths(childDates, job.job_type || "Retainer") || 1;
      }
    }

    if (childEntries.length === 0) {
      const prevMonth = new Date(startD.getFullYear(), startD.getMonth() - intervalMonths, 1);
      const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
      lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(jobTargetDay, maxDayPrev));
    }

    const isFiniteEnd = endD && !Number.isNaN(endD.getTime()) && endD.getFullYear() < 2035;
    const safeDuration = isFiniteEnd ? computeInclusiveRetainerMonths_(startD, endD, retainerDurMode) : 999;
    const effectiveEndVal = isFiniteEnd
      ? startD.getFullYear() * 12 + startD.getMonth() + safeDuration - 1
      : 2050 * 12 + 11;

    let timingMonthAdjust = 0;
    if (childDates.length > 0 && !Number.isNaN(startD.getTime())) {
      const firstSent = childDates[0];
      const firstWinStart = new Date(startD.getFullYear(), startD.getMonth() - intervalMonths, 1);
      const firstWinEnd = new Date(startD.getFullYear(), startD.getMonth() + 2 * intervalMonths, 0, 23, 59, 59);
      if (firstSent.getTime() >= firstWinStart.getTime() && firstSent.getTime() <= firstWinEnd.getTime()) {
        let beforeVotes = 0;
        let duringVotes = 0;
        let afterVotes = 0;
        for (let di = 0; di < childDates.length; di++) {
          const sent = childDates[di];
          const prevStart = new Date(startD.getFullYear(), startD.getMonth() + (di - 1) * intervalMonths, 1);
          const prevEnd = new Date(startD.getFullYear(), startD.getMonth() + di * intervalMonths, 0, 23, 59, 59);
          const pStart = new Date(startD.getFullYear(), startD.getMonth() + di * intervalMonths, 1);
          const pEnd = new Date(startD.getFullYear(), startD.getMonth() + (di + 1) * intervalMonths, 0, 23, 59, 59);
          const nextStart = new Date(startD.getFullYear(), startD.getMonth() + (di + 1) * intervalMonths, 1);
          const nextEnd = new Date(startD.getFullYear(), startD.getMonth() + (di + 2) * intervalMonths, 0, 23, 59, 59);
          if (sent.getTime() >= prevStart.getTime() && sent.getTime() <= prevEnd.getTime()) beforeVotes++;
          else if (sent.getTime() >= nextStart.getTime() && sent.getTime() <= nextEnd.getTime()) afterVotes++;
          else if (sent.getTime() >= pStart.getTime() && sent.getTime() <= pEnd.getTime()) duringVotes++;
        }
        const totalVotes = beforeVotes + duringVotes + afterVotes;
        if (totalVotes > 0) {
          if (beforeVotes / totalVotes >= 2 / 3) timingMonthAdjust = 1;
          else if (afterVotes / totalVotes >= 2 / 3) timingMonthAdjust = -1;
        }
      }
    }

    const periods = [...repo.getPeriodsForJob(job.id)].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
    const isUnifiedAnchor = periods.some((p) => p?.metadata?.unifiedPeriodAnchor === true);
    const actualMaxChildOffset = Math.max(
      sortedOffsets[sortedOffsets.length - 1] || 0,
      existingExps.reduce((mx, e) => Math.max(mx, Number(e.row_offset) || 0), 0),
      periods.reduce((mx, p) => Math.max(mx, Number(p?.metadata?.sourceRowOffset) || 0), 0)
    );

    // Trim excess child rows backward when effectiveEndVal shrunk
    if (childEntries.length > 0) {
      let stopTrimming = false;
      let trimCount = 0;
      for (let c = childEntries.length - 1; c >= 0; c--) {
        if (stopTrimming) break;
        const ce = childEntries[c];
        let childMonthVal = 0;
        if (ce.date) {
          childMonthVal = ce.date.getFullYear() * 12 + ce.date.getMonth();
        } else {
          const childStart = new Date(startD);
          childStart.setMonth(childStart.getMonth() + c * intervalMonths);
          childMonthVal = childStart.getFullYear() * 12 + childStart.getMonth();
        }
        if (childMonthVal + timingMonthAdjust > effectiveEndVal) {
          const hasActualInv = ce.allInvs.some((inv) => {
            const ref = String(inv.invoice_ref || "").toUpperCase();
            return ref && ref !== "0" && !isPlaceholderInvoice_(ref);
          });
          const hasActualExp = ce.allExps.some((exp) => {
            const appId = String(exp.external_app_id || "").toUpperCase();
            return appId && appId !== "0" && !isPlaceholderExpense_(appId);
          });
          if (hasActualInv || hasActualExp) {
            stopTrimming = true;
            logs.push(`⚠️ WARNING: Retainer shrunk, but unable to trim excess child row for ${job.customer_name} | ${job.job_name} due to actuals in row.`);
          } else {
            for (const inv of ce.allInvs) repo.removeInvoice(job.id, inv.id);
            for (const ex of ce.allExps) {
              const exId = String(ex.external_app_id || "").trim();
              if (!exId || isPlaceholderExpense_(exId)) {
                repo.removeExpense(job.id, ex.id);
              }
            }
            const pMatch = ce.inv?.retainer_period_id || periods[c]?.id;
            if (pMatch) {
              const pList = repo.getPeriodsForJob(job.id);
              const idx = pList.findIndex((p) => p.id === pMatch);
              if (idx !== -1) pList.splice(idx, 1);
            }
            trimCount++;
          }
        } else {
          stopTrimming = true;
        }
      }
      if (trimCount > 0) {
        // Also prune orphaned non-invoiced multi-month retainer periods beyond effectiveEndVal
        const pList = repo.getPeriodsForJob(job.id);
        for (let pi = pList.length - 1; pi >= 0; pi--) {
          const ymMatch = /^(\d{4})-(\d{2})$/.exec(String(pList[pi]?.period_ym || "").trim());
          if (!ymMatch) continue;
          const pVal = parseInt(ymMatch[1], 10) * 12 + (parseInt(ymMatch[2], 10) - 1);
          if (pVal > effectiveEndVal) {
            pList.splice(pi, 1);
          }
        }
        periods.splice(
          0,
          periods.length,
          ...[...pList].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0))
        );
        logs.push(`[Retainers - Confirmed] Trimmed ${trimCount} excess child row(s) for ${job.customer_name} | ${job.job_name}`);
        fixesApplied++;
        repo.markJobTabDirty("Confirmed");
        childEntries.splice(Math.max(0, childEntries.length - trimCount), trimCount);
        childDates = childEntries.map((e) => e.date).filter(Boolean);
        if (childDates.length > 0) {
          lastDate = childDates.reduce((m, d) => (d.getTime() > m.getTime() ? d : m), childDates[0]);
        } else {
          const prevMonthT = new Date(startD.getFullYear(), startD.getMonth() - intervalMonths, 1);
          const maxDayPrevT = new Date(prevMonthT.getFullYear(), prevMonthT.getMonth() + 1, 0).getDate();
          lastDate = new Date(prevMonthT.getFullYear(), prevMonthT.getMonth(), Math.min(jobTargetDay, maxDayPrevT));
        }
      }
    }

    if (isFiniteEnd && effectiveEndVal < currentMonthVal) continue;

    let pastCount = 0;
    const usePeriodTimeline = isUnifiedAnchor && periods.length > 0;
    if (usePeriodTimeline) {
      for (const p of periods) {
        const ymMatch = /^(\d{4})-(\d{2})$/.exec(String(p?.period_ym || "").trim());
        if (ymMatch) {
          const pVal = parseInt(ymMatch[1], 10) * 12 + (parseInt(ymMatch[2], 10) - 1);
          if (pVal <= currentMonthVal) pastCount++;
        }
      }
    } else {
      for (const d of childDates) {
        if (d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust <= currentMonthVal) pastCount++;
      }
      if (childDates.length === 0) {
        let probeIdx = 1;
        while (true) {
          const probeDate = new Date(lastDate.getFullYear(), lastDate.getMonth() + probeIdx * intervalMonths, 1);
          const probeVal = probeDate.getFullYear() * 12 + probeDate.getMonth();
          if (probeVal > currentMonthVal || probeVal > effectiveEndVal) break;
          pastCount++;
          probeIdx++;
        }
      }
    }

    const perInvoiceFee = Math.round(monthlyFee * intervalMonths * 100) / 100;
    const stepMonths = usePeriodTimeline ? 1 : intervalMonths;
    const seriesIdForTiers = String(job.retainer_series_id || job.series_id || "");
    const rawSeriesTiers = usePeriodTimeline && seriesIdForTiers && typeof repo.getRateTiersForSeries === "function"
      ? repo.getRateTiersForSeries(seriesIdForTiers)
      : (usePeriodTimeline && Array.isArray(repo.retainerRateTiers) ? repo.retainerRateTiers.filter((t) => String(t?.retainer_series_id || "") === seriesIdForTiers) : []);
    const resolveTierForYm_ = (ym) => {
      if (!Array.isArray(rawSeriesTiers) || rawSeriesTiers.length === 0) return null;
      return rawSeriesTiers.filter((t) => (!String(t?.effective_from_ym || "").trim() || ym >= String(t.effective_from_ym).trim()) && (!String(t?.effective_to_ym || "").trim() || ym <= String(t.effective_to_ym).trim())).sort((a, b) => String(b?.effective_from_ym || "").localeCompare(String(a?.effective_from_ym || "")))[0] || null;
    };
    const healedInvs = periods.length > 0 ? healMissingRetainerPeriodPlaceholders({ clientId: repo.clientId, clientName: repo.clientName, job, periods, existingInvoices: repo.getInvoicesForJob(job.id), existingExpenses: repo.getExpensesForJob(job.id), rateTiers: rawSeriesTiers, intervalMonths, sendDay: childDates.length > 0 ? lastDate.getDate() : jobTargetDay, defaultDaysToPay: defaultDays, effectiveEndYmVal: effectiveEndVal, timingMonthAdjust }) : [];
    if (healedInvs.length > 0) {
      for (const hi of healedInvs) { hi.id = hi.id || repo.newUuid(); repo.syncInvoiceRawCells(hi); repo.upsertInvoice(hi); const d = parseDateAny_(hi.send_date); childEntries.push({ rowOffset: hi.row_offset, inv: hi, allInvs: [hi], allExps: [], amt: hi.amount, netAmt: hi.amount, isStandaloneCreditRow: false, date: d }); if (d) { childDates.push(d); if (!maxChildDate || d.getTime() > maxChildDate.getTime()) { maxChildDate = d; lastDate = d; } } }
      if (!usePeriodTimeline) { pastCount = childDates.filter((d) => d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust <= currentMonthVal).length; }
      repo.markJobTabDirty("Confirmed"); fixesApplied++; logs.push(`[Retainers - Confirmed] Restored ${healedInvs.length} missing period placeholder invoice(s) for ${job.customer_name} | ${job.job_name}`);
    }
    const targetCount = usePeriodTimeline ? pastCount + 18 : pastCount + Math.ceil(18 / intervalMonths);

    const nonCreditChildCount = usePeriodTimeline
      ? periods.length
      : childEntries.filter((ce) => !ce.isStandaloneCreditRow).length;
    if (nonCreditChildCount < targetCount) {
      let maxToAdd = targetCount - nonCreditChildCount;
      if (isFiniteEnd) {
        const maxTotalRows = usePeriodTimeline ? Math.max(1, safeDuration) : Math.max(1, Math.ceil(safeDuration / intervalMonths));
        const maxByRowCount = Math.max(0, maxTotalRows - nonCreditChildCount);
        if (usePeriodTimeline) {
          maxToAdd = Math.min(maxToAdd, maxByRowCount);
        } else {
          let coveredMonths = 0;
          for (const ce of childEntries) {
            if (ce.isStandaloneCreditRow) continue;
            coveredMonths += ce.amt > 0 && monthlyFee > 0 ? Math.max(1, Math.round(ce.amt / monthlyFee)) : intervalMonths;
          }
          const maxByCovered = Math.ceil(Math.max(0, safeDuration - coveredMonths) / intervalMonths);
          maxToAdd = Math.min(maxToAdd, maxByRowCount, maxByCovered);
        }
      }

      const lastPeriodRec = usePeriodTimeline ? periods[periods.length - 1] : null;
      const lastPeriodYmMatch = /^(\d{4})-(\d{2})$/.exec(String(lastPeriodRec?.period_ym || "").trim());
      const anchorBaseDate = lastPeriodYmMatch
        ? new Date(parseInt(lastPeriodYmMatch[1], 10), parseInt(lastPeriodYmMatch[2], 10) - 1, Math.min(jobTargetDay, 28))
        : lastDate;

      let rowsToAdd = 0;
      for (let k = 0; k < maxToAdd; k++) {
        const nextTestDate = new Date(anchorBaseDate.getFullYear(), anchorBaseDate.getMonth() + (k + 1) * stepMonths, 1);
        const testVal = nextTestDate.getFullYear() * 12 + nextTestDate.getMonth();
        if (testVal + (usePeriodTimeline ? 0 : timingMonthAdjust) > effectiveEndVal) break;
        rowsToAdd++;
      }

      if (rowsToAdd > 0) {
        const baseOffset = actualMaxChildOffset + 1;
        const desiredDay = childDates.length > 0 ? lastDate.getDate() : jobTargetDay;
        const jobVat = job.vat_applicable || "Yes";
        job.extra_fields = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
        // Track multi-month billing_group_key continuation across existing trailing periods
        let activeGroupKey = usePeriodTimeline ? String(lastPeriodRec?.billing_group_key || "") : "";
        let activeGroupFilled = 0;
        if (usePeriodTimeline && activeGroupKey) {
          activeGroupFilled = periods.filter((p) => String(p?.billing_group_key || "") === activeGroupKey).length;
        }
        for (let k = 0; k < rowsToAdd; k++) {
          const pDate = new Date(anchorBaseDate.getFullYear(), anchorBaseDate.getMonth() + (k + 1) * stepMonths, 1);
          const maxD = new Date(pDate.getFullYear(), pDate.getMonth() + 1, 0).getDate();
          pDate.setDate(Math.min(desiredDay, maxD));
          const rowOff = baseOffset + k;
          const periodIdx = usePeriodTimeline ? periods.length + k : rowOff - 1;
          const periodYm = formatGasDate(pDate, "Europe/London", "yyyy-MM");
          const activeTier = resolveTierForYm_(periodYm);
          const tierStatus = activeTier?.tier_status === "paused" ? "paused" : "active";
          const effInterval = activeTier ? Math.max(1, Number(activeTier.billing_interval_months) || intervalMonths) : intervalMonths;
          const effMonthlyRev = activeTier ? (tierStatus === "paused" ? 0 : Number(activeTier.monthly_revenue) || 0) : monthlyFee;
          const effMonthlyDc = activeTier ? (tierStatus === "paused" ? 0 : Number(activeTier.monthly_direct_costs) || 0) : parseMoneyLocal_(job.direct_costs);
          const periodRevTarget = resolveFixedRetainerPeriodTargetRevenue({
            baseMonthlyRevenue: effMonthlyRev,
            rowInterval: usePeriodTimeline ? 1 : effInterval,
            jobExtraFields: job.extra_fields,
            periodIndex: periodIdx,
            rowOffset: rowOff,
            periodYm,
          });
          let billingGroupKey = "";
          let shouldCreateInvoice = true;
          if (usePeriodTimeline) {
            if (tierStatus === "paused") {
              activeGroupKey = "";
              activeGroupFilled = 0;
              shouldCreateInvoice = false;
            } else if (effInterval <= 1) {
              activeGroupKey = "";
              activeGroupFilled = 0;
              shouldCreateInvoice = true;
            } else if (activeGroupKey && activeGroupFilled > 0 && activeGroupFilled < effInterval) {
              billingGroupKey = activeGroupKey;
              activeGroupFilled++;
              shouldCreateInvoice = false;
            } else {
              activeGroupKey = `bg_${seriesIdForTiers || job.id}_${periodYm}_${effInterval}m`;
              billingGroupKey = activeGroupKey;
              activeGroupFilled = 1;
              shouldCreateInvoice = true;
            }
          }
          job.extra_fields[`${rowOff}:0`] = job.customer_name || "";
          job.extra_fields[`${rowOff}:1`] = job.job_name || "";
          job.extra_fields[`${rowOff}:34`] = jobVat;
          const ymDates = usePeriodTimeline ? ymToStartEndDates(periodYm) : { startSheetDate: "", endSheetDate: "" };
          const periodRec = {
            id: repo.newUuid(),
            client_id: repo.clientId,
            client_name: repo.clientName,
            job_id: job.id,
            retainer_series_id: job.retainer_series_id || job.series_id || null,
            tab_type: job.tab_type || "confirmed",
            period_index: periodIdx,
            period_ym: periodYm,
            customer_name: job.customer_name || "",
            job_name: job.job_name || "",
            ...(usePeriodTimeline
              ? {
                  start_date: ymDates.startSheetDate || "",
                  end_date: ymDates.endSheetDate || "",
                  rate_tier_id: activeTier?.id ?? lastPeriodRec?.rate_tier_id ?? null,
                  period_status: tierStatus,
                  is_manual_override: Boolean(periodRevTarget.isOverridden),
                  billing_group_key: billingGroupKey,
                }
              : {}),
            vat_applicable: jobVat,
            revenue: usePeriodTimeline
              ? (periodRevTarget.isOverridden ? periodRevTarget.targetRevenue : effMonthlyRev)
              : (periodRevTarget.isOverridden ? periodRevTarget.targetRevenue : 0),
            direct_costs: usePeriodTimeline ? effMonthlyDc : 0,
            metadata: {
              sourceRowOffset: rowOff,
              ...(usePeriodTimeline ? { unifiedPeriodAnchor: true } : {}),
              ...(periodRevTarget.isOverridden ? { revenueOverridden: true } : {}),
              childCols: {
                "0": job.customer_name || "",
                "1": job.job_name || "",
                "34": jobVat,
              },
            },
          };
          repo.upsertPeriod(periodRec);
          if (shouldCreateInvoice) {
            const invAmt = usePeriodTimeline
              ? Math.round((periodRevTarget.isOverridden ? periodRevTarget.targetRevenue : effMonthlyRev) * effInterval * 100) / 100
              : (periodRevTarget.isOverridden ? periodRevTarget.targetRevenue : perInvoiceFee);
            if (invAmt > 0 || !usePeriodTimeline) {
              const ph = buildRetainerPeriodPlaceholderInvoice({
                clientId: repo.clientId, clientName: repo.clientName, job, period: periodRec,
                amount: invAmt, previousSendDate: formatShortDateLocal_(pDate),
                defaultDaysToPay: defaultDays, slotOrder: periodIdx, intervalMonths: effInterval,
              });
              ph.id = ph.id || repo.newUuid();
              repo.syncInvoiceRawCells(ph);
              repo.upsertInvoice(ph);
            }
          }
        }
        job.sheet_child_row_count = Math.max(Number(job.sheet_child_row_count) || 0, baseOffset + rowsToAdd - 1);
        repo.upsertJob("Confirmed", job);
        repo.markJobTabDirty("Confirmed");
        fixesApplied++;
        logs.push(`[Retainers - Confirmed] Added ${rowsToAdd} child row(s) for ${job.customer_name} | ${job.job_name}`);
      } else if ((Number(job.sheet_child_row_count) || 0) !== actualMaxChildOffset) {
        job.sheet_child_row_count = actualMaxChildOffset;
        repo.upsertJob("Confirmed", job);
      }
    } else if ((Number(job.sheet_child_row_count) || 0) !== actualMaxChildOffset) {
      job.sheet_child_row_count = actualMaxChildOffset;
      repo.upsertJob("Confirmed", job);
    }
  }

  return { count: fixesApplied, logs, flagAlertSheet: fixesApplied > 0 };
}

// ============================================================================
// 2. INVOICE GAP AUDIT ON REPO (Confirmed + Pipeline, Shared with 3D CRM)
// ============================================================================

export function auditInvoiceGapsOnRepo(
  repo,
  {
    alertGrid = [],
    keyInfoGrid = [],
    nowDate = new Date(),
    pushDays = DEFAULT_STALE_PUSH_DAYS,
    useHistoricalCustomerDaysOnPlaceholders = false,
    customerPaymentStats = null,
  } = {}
) {
  const logs = [];
  let updateCount = 0;
  let confirmedOverflowRowsCreated = 0;

  const dca = makeMatrixAccessor_(alertGrid);
  const logicMode = String(dca.getCell("B50") || "50-50").trim() || "50-50";
  const rawRetDay = parseInt(dca.getCell("B51"), 10);
  const retainerDay = !Number.isNaN(rawRetDay) && rawRetDay > 0 ? rawRetDay : 28;
  const rawDefDays = parseInt(dca.getCell("B52"), 10);
  const defaultDays = !Number.isNaN(rawDefDays) && rawDefDays >= 0 ? rawDefDays : 30;
  const resolvedMode =
    useHistoricalCustomerDaysOnPlaceholders === true
      ? "predicted"
      : resolveExpectedPaymentDateMode(
          repo?.keyInfoExtra && Object.keys(repo.keyInfoExtra).length > 0
            ? repo.keyInfoExtra
            : repo?.tenantKeyInfo || repo
        );
  const useHistDays = resolvedMode === "predicted";
  const statsMap = customerPaymentStats || repo?.customerPaymentStats || null;
  const resolvePlaceholderDaysForJob_ = (targetJob) => {
    if (!useHistDays || !statsMap || !targetJob) return defaultDays;
    const stat = lookupCustomerPaymentStat(statsMap, targetJob.customer_name);
    const pred = computePredictedInvoiceTiming({
      termsDays: defaultDays,
      customerStat: stat,
      isCreditNote: false,
    });
    if (pred.hasPrediction && Number.isFinite(pred.predictedDaysToPay)) {
      return Math.max(0, Math.min(365, Math.round(pred.predictedDaysToPay)));
    }
    return defaultDays;
  };
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetSeedDate = new Date(today);
  if (effectivePushDays > 0) targetSeedDate.setDate(today.getDate() + effectivePushDays);

  const fuzzy_ = fuzzyMatchName_;

  for (const tabName of ["Confirmed", "Pipeline"]) {
    const isConfTab = tabName === "Confirmed";
    const jobs = [...repo.getJobs(tabName)];
    const calcMeta = repo.computeJobCalcMeta(tabName, nowDate);

    for (let jIdx = 0; jIdx < jobs.length; jIdx++) {
      const job = jobs[jIdx];
      const siblings = [];
      if (
        !isCellEmpty_(job.job_name) &&
        parseMoneyLocal_(job.revenue) + (isConfTab ? parseMoneyLocal_(job.recharged_expenses) : 0) > 0
      ) {
        while (jIdx + 1 + siblings.length < jobs.length) {
          const nx = jobs[jIdx + 1 + siblings.length];
          if (isLegacyUnmergedSiblingJob_(job, nx, { isConfTab })) {
            siblings.push(nx);
          } else {
            break;
          }
        }
      }
      jIdx += siblings.length;

      if (!isConfTab) {
        const likRaw = job.likelihood_pct ?? job.raw_scalars?.["39"];
        const likNum = parseFloat(String(likRaw ?? "").replace(/[^0-9.-]/g, ""));
        const isZeroLik = !isCellEmpty_(likRaw) && Number.isFinite(likNum) && likNum === 0;
        const copiedRaw = String(job.copied_to_confirmed ?? job.raw_scalars?.["107"] ?? "").trim().toLowerCase();
        if (isZeroLik || copiedRaw === "yes") continue;
      }

      const isFixedRet = isFixedRetainerJob_(repo, job);
      const rev = parseMoneyLocal_(job.revenue);
      const recharged = isConfTab ? parseMoneyLocal_(job.recharged_expenses) : 0;
      const effectiveBillable = round2_(rev + recharged);
      const vec = calcMeta.get(job.id);
      const startDate = vec?.eqSerial ? serialToDate(vec.eqSerial) : parseDateAny_(job.start_date);
      const endDate = vec?.erSerial ? serialToDate(vec.erSerial) : parseDateAny_(job.end_date);
      const hasDates = Boolean(startDate && !Number.isNaN(startDate.getTime()) && endDate && !Number.isNaN(endDate.getTime()));

      // Multi-row unmerged sibling pulse_jobs group (matches native isParentWithChildren_)
      if (siblings.length > 0) {
        const groupJobs = [job, ...siblings];
        if (isFixedRet) {
          for (const gJob of groupJobs) {
            const hasCh = isConfTab && (repo.getPeriodsForJob(gJob.id).length > 0 || repo.getInvoicesForJob(gJob.id).some((x) => (Number(x.row_offset) || 0) >= 1));
            for (const inv of [...repo.getInvoicesForJob(gJob.id)]) {
              const isPeriodPh = isConfTab && ((Number(inv.row_offset) || 0) >= 1 || Boolean(inv.retainer_period_id)) && (Number(inv.slot_index) || 0) === 0;
              const isParentStray = isConfTab && !hasCh && (Number(inv.row_offset) || 0) === 0;
              if (!isPeriodPh && !isParentStray && classifyInvoiceEntityTier(inv, false).isAuto) {
                repo.removeInvoice(gJob.id, inv.id); repo.markJobTabDirty(tabName); updateCount++;
              }
            }
          }
          continue;
        }

        const cleanupTrailingEmptySiblings_ = () => {
          for (let gIdx = groupJobs.length - 1; gIdx >= 1; gIdx--) {
            const gJob = groupJobs[gIdx];
            if (repo.getInvoicesForJob(gJob.id).length === 0 && repo.getExpensesForJob(gJob.id).length === 0) {
              repo.removeJob(gJob.id);
              repo.markJobTabDirty(tabName);
              updateCount++;
            } else {
              break;
            }
          }
        };

        const nonAutoInvs = [];
        const autoInvs = [];
        let nonAutoTotal = 0;
        let allocatedRech = 0;
        let latestRealDate = null;

        for (let gIdx = 0; gIdx < groupJobs.length; gIdx++) {
          const gJob = groupJobs[gIdx];
          const gInvs = [...repo.getInvoicesForJob(gJob.id)].sort(
            (a, b) =>
              (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) ||
              (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0) ||
              (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
          );
          for (const inv of gInvs) {
            const cls = classifyInvoiceEntityTier(inv, isConfTab);
            if (cls.isEmpty) continue;
            if (cls.isAuto) {
              autoInvs.push(inv);
            } else {
              nonAutoInvs.push(inv);
              nonAutoTotal += cls.amt;
              allocatedRech += cls.rech;
              const sd = parseDateAny_(inv.send_date);
              if (sd && (!latestRealDate || sd.getTime() > latestRealDate.getTime())) {
                latestRealDate = sd;
              }
            }
          }
        }

        const remainingToInvoice = Math.max(0, round2_(effectiveBillable - nonAutoTotal));
        if (effectiveBillable <= 0.01 || !hasDates || remainingToInvoice <= 0.05) {
          if (autoInvs.length > 0) {
            for (const a of autoInvs) {
              repo.removeInvoice(a.job_id, a.id);
              repo.markJobTabDirty(tabName);
              updateCount++;
            }
            logs.push(`[${tabName}] Cleared unneeded PLACE-INV placeholder(s) for ${job.customer_name} | ${job.job_name}`);
          }
          cleanupTrailingEmptySiblings_();
          continue;
        }

        const remRech = isConfTab ? Math.max(0, Math.min(remainingToInvoice, round2_(recharged - allocatedRech))) : 0;
        const remNonRech = Math.max(0, round2_(remainingToInvoice - remRech));
        const occCount = nonAutoInvs.length;

        const allocations =
          remNonRech > 0
            ? calculateRevenueSplit_(remNonRech, logicMode, startDate, endDate, retainerDay, occCount, latestRealDate)
            : [{ date: endDate || startDate, amt: 0 }];
        if (remRech > 0 && allocations.length > 0) {
          allocations[allocations.length - 1].amt = round2_((allocations[allocations.length - 1].amt || 0) + remRech);
        }

        const groupAutoSlots = [];
        const groupEmptySlots = [];
        for (let gIdx = 0; gIdx < groupJobs.length; gIdx++) {
          const gJob = groupJobs[gIdx];
          const gInvs = repo.getInvoicesForJob(gJob.id);
          for (let sIdx = 0; sIdx < 3; sIdx++) {
            const invAtSlot = gInvs.find((x) => (Number(x.row_offset) || 0) === 0 && (Number(x.slot_index) || 0) === sIdx) || null;
            if (invAtSlot) {
              const cls = classifyInvoiceEntityTier(invAtSlot, isConfTab);
              if (cls.isAuto) groupAutoSlots.push({ gIdx, slotIdx: sIdx, existingAuto: invAtSlot });
              else if (cls.isEmpty) groupEmptySlots.push({ gIdx, slotIdx: sIdx, existingAuto: invAtSlot });
            } else {
              groupEmptySlots.push({ gIdx, slotIdx: sIdx, existingAuto: null });
            }
          }
        }
        const groupAvailableSlots = [...groupAutoSlots, ...groupEmptySlots].sort(
          (a, b) => a.gIdx - b.gIdx || a.slotIdx - b.slotIdx
        );

        const applySlotAllocation_ = (entry, allocAmt, allocDate, rechVal) => {
          const existingAuto = entry.existingAuto;
          const isPlaceholder = Boolean(existingAuto && classifyInvoiceEntityTier(existingAuto, isConfTab).isAuto);
          const rawPlannedDate =
            allocDate instanceof Date && !Number.isNaN(allocDate.getTime())
              ? new Date(allocDate.getTime())
              : new Date(targetSeedDate.getTime());
          rawPlannedDate.setHours(0, 0, 0, 0);
          let dateToWrite = rawPlannedDate < today ? new Date(targetSeedDate.getTime()) : new Date(rawPlannedDate.getTime());
          let dateChanged = false;
          const exDate = existingAuto ? parseDateAny_(existingAuto.send_date) : null;
          if (exDate) {
            if (isConfTab && rawPlannedDate < today) {
              dateToWrite = exDate;
              dateChanged = false;
            } else if (!isConfTab && rawPlannedDate < today && dateToWrite.getTime() < exDate.getTime()) {
              dateToWrite = exDate;
              dateChanged = false;
            } else if (Math.abs(dateToWrite.getTime() - exDate.getTime()) > 172800000) {
              dateChanged = true;
            }
          } else {
            dateChanged = true;
          }
          const targetDateStr = formatShortDateLocal_(dateToWrite);

          if (existingAuto && isPlaceholder) {
            const sameAmt = Math.abs(parseMoneyLocal_(existingAuto.amount) - allocAmt) <= 0.01;
            const sameRech = !isConfTab || Math.abs(parseMoneyLocal_(existingAuto.of_which_recharged) - rechVal) <= 0.01;
            if (!sameAmt || dateChanged || !sameRech) {
              existingAuto.amount = allocAmt;
              clearInvoiceAmountFormulas_(existingAuto);
              if (dateChanged) {
                existingAuto.send_date = targetDateStr;
                clearInvoiceSendDateFormulas_(existingAuto);
              }
              if (isConfTab) existingAuto.of_which_recharged = rechVal;
              repo.syncInvoiceRawCells(existingAuto);
              repo.upsertInvoice(existingAuto);
              repo.markJobTabDirty(tabName);
              updateCount++;
            }
          } else {
            const ownerJob = groupJobs[entry.gIdx];
            const created = existingAuto
              ? {
                  ...existingAuto,
                  ...cloneInvoiceFormulaObjects_(existingAuto),
                  amount: allocAmt,
                  invoice_ref: generateAutoPlaceholderRef("PLACE-INV"),
                  send_date: targetDateStr,
                  days_to_pay: resolvePlaceholderDaysForJob_(ownerJob),
                  status: "",
                  of_which_recharged: isConfTab ? rechVal : 0,
                  is_placeholder: true,
                }
              : {
                  id: repo.newUuid(),
                  client_id: repo.clientId,
                  client_name: repo.clientName,
                  job_id: ownerJob.id,
                  retainer_period_id: null,
                  accounting_invoice_id: null,
                  row_offset: 0,
                  slot_index: entry.slotIdx,
                  slot_order: entry.slotIdx,
                  amount: allocAmt,
                  invoice_ref: generateAutoPlaceholderRef("PLACE-INV"),
                  send_date: targetDateStr,
                  days_to_pay: resolvePlaceholderDaysForJob_(ownerJob),
                  status: "",
                  of_which_recharged: isConfTab ? rechVal : 0,
                  cost_month: "",
                  description: "",
                  is_placeholder: true,
                  raw_cells: [],
                  custom_formulas: {},
                  cell_notes: {},
                  field_formulas: {},
                  field_notes: {},
                  semantic_formulas: {},
                };
            if (existingAuto) {
              clearInvoiceAmountFormulas_(created);
              clearInvoiceSendDateFormulas_(created);
              clearInvoiceDaysToPayFormulas_(created);
            }
            repo.syncInvoiceRawCells(created);
            repo.upsertInvoice(created);
            repo.markJobTabDirty(tabName);
            updateCount++;
          }
        };

        if (groupAvailableSlots.length >= allocations.length) {
          for (let k = 0; k < allocations.length; k++) {
            const allocAmt = round2_(allocations[k].amt);
            const rechVal = isConfTab && k === allocations.length - 1 && remRech > 0 ? remRech : 0;
            applySlotAllocation_(groupAvailableSlots[k], allocAmt, allocations[k].date, rechVal);
          }
          for (let g = allocations.length; g < groupAvailableSlots.length; g++) {
            const extra = groupAvailableSlots[g].existingAuto;
            if (extra && isPlaceholderInvoice_(extra.invoice_ref)) {
              repo.removeInvoice(extra.job_id, extra.id);
              repo.markJobTabDirty(tabName);
              updateCount++;
            }
          }
          cleanupTrailingEmptySiblings_();
        } else {
          for (let k = 0; k < groupAvailableSlots.length; k++) {
            const allocAmt = round2_(allocations[k].amt);
            applySlotAllocation_(groupAvailableSlots[k], allocAmt, allocations[k].date, 0);
          }
          const lastJob = groupJobs[groupJobs.length - 1];
          const prevLastJobChildCount = Number(lastJob.sheet_child_row_count) || 0;
          const existingLastJobMaxOff = repo.getInvoicesForJob(lastJob.id).reduce(
            (mx, x) => Math.max(mx, Number(x.row_offset) || 0),
            0
          );
          const startOverflowOffset = Math.max(prevLastJobChildCount, existingLastJobMaxOff) + 1;
          let maxNewOffset = prevLastJobChildCount;
          for (let k = groupAvailableSlots.length; k < allocations.length; k++) {
            const extraIdx = k - groupAvailableSlots.length;
            const rowOffset = startOverflowOffset + Math.floor(extraIdx / 3);
            const slotIdx = extraIdx % 3;
            maxNewOffset = Math.max(maxNewOffset, rowOffset);
            const allocAmt = round2_(allocations[k].amt);
            const rechVal = isConfTab && k === allocations.length - 1 && remRech > 0 ? remRech : 0;
            const rawPlannedDate =
              allocations[k].date instanceof Date && !Number.isNaN(allocations[k].date.getTime())
                ? new Date(allocations[k].date.getTime())
                : new Date(targetSeedDate.getTime());
            rawPlannedDate.setHours(0, 0, 0, 0);
            const dateToWrite = rawPlannedDate < today ? new Date(targetSeedDate.getTime()) : new Date(rawPlannedDate.getTime());
            const created = {
              id: repo.newUuid(),
              client_id: repo.clientId,
              client_name: repo.clientName,
              job_id: lastJob.id,
              retainer_period_id: null,
              accounting_invoice_id: null,
              row_offset: rowOffset,
              slot_index: slotIdx,
              slot_order: rowOffset * 3 + slotIdx,
              amount: allocAmt,
              invoice_ref: generateAutoPlaceholderRef("PLACE-INV"),
              send_date: formatShortDateLocal_(dateToWrite),
              days_to_pay: resolvePlaceholderDaysForJob_(lastJob),
              status: "",
              of_which_recharged: isConfTab ? rechVal : 0,
              cost_month: "",
              description: "",
              is_placeholder: true,
              raw_cells: [],
              custom_formulas: {},
              cell_notes: {},
              field_formulas: {},
              field_notes: {},
              semantic_formulas: {},
            };
            repo.syncInvoiceRawCells(created);
            repo.upsertInvoice(created);
          }
          if (maxNewOffset > (Number(lastJob.sheet_child_row_count) || 0)) {
            if (isConfTab) confirmedOverflowRowsCreated += maxNewOffset - (Number(lastJob.sheet_child_row_count) || 0);
            syncProjectChildRowExtraFields(lastJob, maxNewOffset);
            repo.upsertJob(tabName, lastJob);
          }
          repo.markJobTabDirty(tabName);
          updateCount++;
        }
        continue;
      }

      const curInvs = [...repo.getInvoicesForJob(job.id)].sort(
        (a, b) =>
          (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) ||
          (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0) ||
          (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
      );
      const prevMaxOffset = curInvs.reduce((mx, i) => Math.max(mx, Number(i.row_offset) || 0), 0);

      if (isFixedRet) {
        if (isConfTab) {
          const hasCh = repo.getPeriodsForJob(job.id).length > 0 || curInvs.some((x) => (Number(x.row_offset) || 0) >= 1);
          for (const inv of curInvs) {
            const isPeriodPh = ((Number(inv.row_offset) || 0) >= 1 || Boolean(inv.retainer_period_id)) && (Number(inv.slot_index) || 0) === 0;
            const isParentStray = hasCh && (Number(inv.row_offset) || 0) === 0 && !inv.retainer_period_id;
            if ((isParentStray || (!isPeriodPh && (Number(inv.slot_index) || 0) > 0)) && isPlaceholderInvoice_(inv.invoice_ref)) {
              repo.removeInvoice(job.id, inv.id); repo.markJobTabDirty(tabName); updateCount++;
            }
          }
        } else {
          // Pipeline Fixed Retainer: maintain single PLACE-INV on slot 0 unless non-auto exists or rev <= 0.01 or !hasDates
          const nonAutos = [];
          const autos = [];
          for (const inv of curInvs) {
            const cls = classifyInvoiceEntityTier(inv, false);
            if (cls.isEmpty) continue;
            if (cls.isAuto) autos.push(inv);
            else nonAutos.push(inv);
          }
          if (nonAutos.length > 0 || rev <= 0.01 || !hasDates) {
            if (autos.length > 0) {
              for (const a of autos) repo.removeInvoice(job.id, a.id);
              repo.markJobTabDirty(tabName);
              updateCount++;
            }
          } else {
            const slot1 = curInvs.find((i) => (Number(i.row_offset) || 0) === 0 && (Number(i.slot_index) || 0) === 0) || autos[0] || null;
            const slot1IsAuto = Boolean(slot1 && isPlaceholderInvoice_(slot1.invoice_ref));
            const existingSend = slot1 ? parseDateAny_(slot1.send_date) : null;
            const startYm = startDate.getFullYear() * 12 + startDate.getMonth();
            const sendYm = existingSend ? existingSend.getFullYear() * 12 + existingSend.getMonth() : -1;
            const anchorD =
              existingSend && (!slot1IsAuto || (startYm !== -1 && sendYm === startYm))
                ? existingSend
                : new Date(
                    startDate.getFullYear(),
                    startDate.getMonth(),
                    Math.min(retainerDay, new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).getDate())
                  );
            const rawPlanned = new Date(anchorD.getTime());
            rawPlanned.setHours(0, 0, 0, 0);
            let dateToWrite = rawPlanned < today ? new Date(targetSeedDate.getTime()) : new Date(anchorD.getTime());
            let dateChanged = false;
            if (existingSend) {
              if (rawPlanned < today && dateToWrite.getTime() < existingSend.getTime()) {
                dateChanged = false;
                dateToWrite = existingSend;
              } else if (Math.abs(dateToWrite.getTime() - existingSend.getTime()) > 172800000) {
                dateChanged = true;
              }
            } else {
              dateChanged = true;
            }
            const nextAmt = round2_(rev);
            const isNewCreation = !slot1 || (!slot1IsAuto && parseMoneyLocal_(slot1.amount) === 0 && isCellEmpty_(slot1.invoice_ref));
            const amtChanged = !slot1 || Math.abs(parseMoneyLocal_(slot1.amount) - nextAmt) > 0.01;
            if (amtChanged || (slot1IsAuto && dateChanged) || isNewCreation) {
              const nextDateStr = formatShortDateLocal_(dateToWrite);
              const slot1HasValidDays =
                slot1 &&
                slot1.days_to_pay !== "" &&
                slot1.days_to_pay !== null &&
                slot1.days_to_pay !== undefined &&
                !Number.isNaN(Number(slot1.days_to_pay));
              const nextInv = slot1
                ? {
                    ...slot1,
                    ...cloneInvoiceFormulaObjects_(slot1),
                    amount: nextAmt,
                    send_date: dateChanged || isNewCreation ? nextDateStr : slot1.send_date,
                    days_to_pay: slot1HasValidDays ? Number(slot1.days_to_pay) : defaultDays,
                    status: "",
                    invoice_ref: slot1IsAuto ? slot1.invoice_ref : generateAutoPlaceholderRef("PLACE-INV"),
                    is_placeholder: true,
                  }
                : {
                    id: repo.newUuid(),
                    client_id: repo.clientId,
                    client_name: repo.clientName,
                    job_id: job.id,
                    retainer_period_id: null,
                    accounting_invoice_id: null,
                    row_offset: 0,
                    slot_index: 0,
                    slot_order: 0,
                    amount: nextAmt,
                    invoice_ref: generateAutoPlaceholderRef("PLACE-INV"),
                    send_date: nextDateStr,
                    days_to_pay: resolvePlaceholderDaysForJob_(job),
                    status: "",
                    of_which_recharged: 0,
                    cost_month: "",
                    description: "",
                    is_placeholder: true,
                    raw_cells: [],
                    custom_formulas: {},
                    cell_notes: {},
                    field_formulas: {},
                    field_notes: {},
                    semantic_formulas: {},
                  };
              if (slot1) {
                if (amtChanged || isNewCreation) clearInvoiceAmountFormulas_(nextInv);
                if (dateChanged || isNewCreation) clearInvoiceSendDateFormulas_(nextInv);
                if (!slot1HasValidDays || isNewCreation) clearInvoiceDaysToPayFormulas_(nextInv);
              }
              repo.syncInvoiceRawCells(nextInv);
              repo.upsertInvoice(nextInv);
              repo.markJobTabDirty(tabName);
              updateCount++;
            }
          }
        }
        continue;
      }

      // Project or Variable Retainer
      const nonAutoInvs = [];
      const autoInvs = [];
      let nonAutoTotal = 0;
      let allocatedRech = 0;
      let latestRealDate = null;

      for (const inv of curInvs) {
        const cls = classifyInvoiceEntityTier(inv, isConfTab);
        if (cls.isEmpty) continue;
        if (cls.isAuto) {
          autoInvs.push(inv);
        } else {
          nonAutoInvs.push(inv);
          nonAutoTotal += cls.amt;
          allocatedRech += cls.rech;
          const sd = parseDateAny_(inv.send_date);
          if (sd && (!latestRealDate || sd.getTime() > latestRealDate.getTime())) {
            latestRealDate = sd;
          }
        }
      }

      if (effectiveBillable <= 0.01 || !hasDates) {
        if (autoInvs.length > 0) {
          for (const a of autoInvs) repo.removeInvoice(job.id, a.id);
          repo.markJobTabDirty(tabName);
          updateCount++;
        }
        continue;
      }

      const remainingToInvoice = Math.max(0, round2_(effectiveBillable - nonAutoTotal));
      if (remainingToInvoice <= 0.05) {
        if (autoInvs.length > 0) {
          for (const a of autoInvs) repo.removeInvoice(job.id, a.id);
          repo.markJobTabDirty(tabName);
          updateCount++;
          logs.push(`[${tabName}] Cleared unneeded PLACE-INV placeholder(s) for ${job.customer_name} | ${job.job_name}`);
        }
        continue;
      }

      const remRech = isConfTab ? Math.max(0, Math.min(remainingToInvoice, round2_(recharged - allocatedRech))) : 0;
      const remNonRech = Math.max(0, round2_(remainingToInvoice - remRech));
      const occCount = nonAutoInvs.length;

      const allocations =
        remNonRech > 0
          ? calculateRevenueSplit_(remNonRech, logicMode, startDate, endDate, retainerDay, occCount, latestRealDate)
          : [{ date: endDate || startDate, amt: 0 }];
      if (remRech > 0 && allocations.length > 0) {
        allocations[allocations.length - 1].amt = round2_((allocations[allocations.length - 1].amt || 0) + remRech);
      }

      const slotCapacity = Math.max(3, Math.ceil((occCount + Math.max(autoInvs.length, allocations.length)) / 3) * 3);
      const slotsToUse = Math.min(allocations.length, Math.max(0, slotCapacity - occCount));

      let jobChanged = false;
      let changedSlots = 0;
      const changedOffsets = new Set();
      const nextAutoIds = new Set();

      for (let k = 0; k < slotsToUse; k++) {
        const existingAuto = autoInvs[k] || null;
        let amt = round2_(allocations[k].amt);
        if (k === slotsToUse - 1 && allocations.length > slotsToUse) {
          for (let j = k + 1; j < allocations.length; j++) amt += allocations[j].amt;
          amt = round2_(amt);
        }
        const isFinal = k === slotsToUse - 1;
        const rechVal = isConfTab && isFinal && remRech > 0 ? remRech : 0;

        const rawPlannedDate =
          allocations[k].date instanceof Date && !Number.isNaN(allocations[k].date.getTime())
            ? new Date(allocations[k].date.getTime())
            : new Date(targetSeedDate.getTime());
        rawPlannedDate.setHours(0, 0, 0, 0);
        let dateToWrite = rawPlannedDate < today ? new Date(targetSeedDate.getTime()) : new Date(rawPlannedDate.getTime());
        let dateChanged = false;

        const exDate = existingAuto ? parseDateAny_(existingAuto.send_date) : null;
        if (exDate) {
          if (isConfTab && rawPlannedDate < today) {
            dateToWrite = exDate;
            dateChanged = false;
          } else if (!isConfTab && rawPlannedDate < today && dateToWrite.getTime() < exDate.getTime()) {
            dateToWrite = exDate;
            dateChanged = false;
          } else if (Math.abs(dateToWrite.getTime() - exDate.getTime()) > 172800000) {
            dateChanged = true;
          }
        } else {
          dateChanged = true;
        }
        const targetDateStr = formatShortDateLocal_(dateToWrite);

        if (existingAuto) {
          nextAutoIds.add(existingAuto.id);
          const hasFormulaAmt = Boolean(
            String(existingAuto.field_formulas?.amount || existingAuto.custom_formulas?.["0"] || "").trim()
          );
          const sameAmt = hasFormulaAmt || Math.abs(parseMoneyLocal_(existingAuto.amount) - amt) <= 0.01;
          const sameRech = !isConfTab || Math.abs(parseMoneyLocal_(existingAuto.of_which_recharged) - rechVal) <= 0.01;
          if (!sameAmt || dateChanged || !sameRech) {
            if (!hasFormulaAmt) existingAuto.amount = amt;
            if (dateChanged) {
              existingAuto.send_date = targetDateStr;
              clearInvoiceSendDateFormulas_(existingAuto);
            }
            if (isConfTab) existingAuto.of_which_recharged = rechVal;
            repo.syncInvoiceRawCells(existingAuto);
            repo.upsertInvoice(existingAuto);
            jobChanged = true;
            changedSlots++;
            changedOffsets.add(Number(existingAuto.row_offset) || 0);
          }
        } else {
          const created = {
            id: repo.newUuid(),
            client_id: repo.clientId,
            client_name: repo.clientName,
            job_id: job.id,
            retainer_period_id: null,
            accounting_invoice_id: null,
            row_offset: null,
            slot_index: null,
            slot_order: nonAutoInvs.length + k,
            amount: amt,
            invoice_ref: generateAutoPlaceholderRef("PLACE-INV"),
            send_date: targetDateStr,
            days_to_pay: resolvePlaceholderDaysForJob_(job),
            status: "",
            of_which_recharged: isConfTab ? rechVal : 0,
            cost_month: "",
            description: "",
            is_placeholder: true,
            raw_cells: [],
            custom_formulas: {},
            cell_notes: {},
            field_formulas: {},
            field_notes: {},
            semantic_formulas: {},
          };
          nextAutoIds.add(created.id);
          repo.syncInvoiceRawCells(created);
          repo.upsertInvoice(created);
          jobChanged = true;
          changedSlots++;
          changedOffsets.add(Math.floor((nonAutoInvs.length + k) / 3));
        }
      }

      // Remove excess stale auto placeholders beyond slotsToUse
      for (const a of autoInvs) {
        if (!nextAutoIds.has(a.id)) {
          repo.removeInvoice(job.id, a.id);
          jobChanged = true;
          changedSlots++;
          changedOffsets.add(Number(a.row_offset) || 0);
        }
      }

      // Normalize invoice slot order / clean empty trailing offsets without touching expenses
      const hasEmptyInvs = repo.getInvoicesForJob(job.id).some((i) => classifyInvoiceEntityTier(i, isConfTab).isEmpty);
      if (jobChanged || hasEmptyInvs || (!isConfTab && (Number(job.sheet_child_row_count) || 0) > 0)) {
        const postList = [...repo.getInvoicesForJob(job.id)];
        const norm = normalizeJobItemsOrder({
          tabName,
          job,
          retainerPeriods: repo.getPeriodsForJob(job.id),
          seriesRecord: (job.retainer_series_id || job.series_id) ? repo.seriesById.get(job.retainer_series_id || job.series_id) : null,
          invoices: postList,
          expenses: repo.getExpensesForJob(job.id),
          kinds: ["invoice"],
        });
        const keptIds = new Set(norm.invoices.map((ni) => ni.id));
        for (const oldInv of postList) {
          if (!keptIds.has(oldInv.id)) {
            repo.removeInvoice(job.id, oldInv.id);
          }
        }
        const postMaxOffset = norm.invoices.reduce((mx, i) => Math.max(mx, Number(i.row_offset) || 0), 0);
        if (jobChanged) {
          for (const ni of norm.invoices) {
            repo.syncInvoiceRawCells(ni);
            repo.upsertInvoice(ni);
          }
        }
        if (isConfTab && postMaxOffset > prevMaxOffset) {
          confirmedOverflowRowsCreated += postMaxOffset - prevMaxOffset;
        }
        if (!isConfTab) {
          // Pipeline empty trailing cleanup only updates job child row count without touching expenses
          if ((Number(job.sheet_child_row_count) || 0) !== postMaxOffset) {
            syncProjectChildRowExtraFields(job, postMaxOffset);
            repo.upsertJob(tabName, job);
            jobChanged = true;
          }
        } else {
          const expMaxOffset = repo.getExpensesForJob(job.id).reduce((mx, e) => Math.max(mx, Number(e.row_offset) || 0), 0);
          const targetChildCount = Math.max(postMaxOffset, expMaxOffset);
          if (targetChildCount !== (Number(job.sheet_child_row_count) || 0)) {
            syncProjectChildRowExtraFields(job, targetChildCount);
            repo.upsertJob(tabName, job);
          }
        }

        if (jobChanged) {
          repo.markJobTabDirty(tabName);
          if (prevMaxOffset > 0) {
            updateCount += Math.max(1, changedSlots + Math.max(0, prevMaxOffset - postMaxOffset));
          } else {
            updateCount += Math.max(1, (changedOffsets.has(0) ? 1 : 0) + postMaxOffset);
          }
          logs.push(`[${tabName}] Gap-audited placeholders for ${job.customer_name} | ${job.job_name} (rem: ${remainingToInvoice})`);
        }
      }
    }
  }

  return { count: updateCount, logs, confirmedOverflowRowsCreated };
}

// ============================================================================
// 3. STALE UNSENT & OVERDUE SWEEPS ON REPO
// ============================================================================

export function updateStaleUnsentInvoicesOnRepo_(repo, { keyInfoGrid = [], nowDate = new Date(), pushDays = DEFAULT_STALE_PUSH_DAYS, graceDays = DEFAULT_STALE_ROLL_GRACE_DAYS } = {}) {
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  if (effectivePushDays <= 0) return { count: 0, logs: [] };
  const effectiveGraceDays = Number.isFinite(Number(graceDays))
    ? Math.max(0, Math.trunc(Number(graceDays)))
    : DEFAULT_STALE_ROLL_GRACE_DAYS;
  const logs = [];
  let updatedCount = 0;

  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const todayMid = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const targetDateObj = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + effectivePushDays);
  const targetStr = formatShortDateLocal_(targetDateObj);
  const tsStr = formatNoteTsLocal_(nowDate);

  for (const job of repo.confirmedJobs) {
    const invs = repo.getInvoicesForJob(job.id);
    for (const inv of invs) {
      const ref = String(inv.invoice_ref || "").trim();
      const statusStr = String(inv.status || "").trim();
      if (statusStr !== "") continue;
      const sendDate = parseDateAny_(inv.send_date);
      if (!sendDate) continue;
      const sendDay = new Date(sendDate);
      sendDay.setHours(0, 0, 0, 0);
      if (sendDay.getTime() >= today.getTime()) continue;

      const prevSendStr = formatShortDateLocal_(sendDay);
      const isPh = isPlaceholderInvoice_(ref);
      const daysSinceOriginal = Number(calculateDaysBetween_(sendDay, todayMid)) || 0;
      if (daysSinceOriginal < effectiveGraceDays) continue;
      recordOriginalSendDateOnRoll(inv, sendDay);

      inv.send_date = targetStr;
      clearInvoiceSendDateFormulas_(inv);
      appendInvFieldNote_(
        inv,
        "send_date",
        `[${tsStr}] Send date of stale unsent invoice changed from ${prevSendStr} to ${targetStr} (${daysSinceOriginal}d overdue)`
      );
      logs.push(
        isPh
          ? `[Confirmed] Auto-Placeholder Invoice (${ref || "Auto"}): ${job.customer_name} | ${job.job_name} - pushed ${prevSendStr} -> ${targetStr}`
          : `[Confirmed] Stale Invoice (${ref || "Manual"}): ${job.customer_name} | ${job.job_name} - pushed ${prevSendStr} -> ${targetStr}`
      );
      repo.syncInvoiceRawCells(inv);
      repo.upsertInvoice(inv);
      repo.markJobTabDirty("Confirmed");
      updatedCount++;
    }
  }

  return { count: updatedCount, logs };
}

export function updateOverdueInvoicesOnRepo_(repo, { alertGrid = [], keyInfoGrid = [], nowDate = new Date(), pushDays = DEFAULT_STALE_PUSH_DAYS, enforceGate = true } = {}) {
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  const logs = [];
  let updatedCount = 0;

  const dca = makeMatrixAccessor_(alertGrid);
  if (enforceGate) {
    if (String(dca.getCell("B47")).trim().toLowerCase() !== "yes") {
      return { count: 0, logs };
    }
  }
  const rawDefDays = parseInt(dca.getCell("B52"), 10);
  const defaultDays = !Number.isNaN(rawDefDays) && rawDefDays >= 0 ? rawDefDays : 30;
  const validFixDaysStatuses = ["", "sent", "draft", "part-paid (balance)"];
  const overdueStatuses = ["sent", "draft", "part-paid (balance)"];

  const todayMid = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const todayYmd = `${todayMid.getFullYear()}-${String(todayMid.getMonth() + 1).padStart(2, "0")}-${String(todayMid.getDate()).padStart(2, "0")}`;
  const targetDateObj = new Date(todayMid);
  if (effectivePushDays > 0) targetDateObj.setDate(todayMid.getDate() + effectivePushDays);
  const tsStr = formatNoteTsLocal_(nowDate);
  const expectedMode = resolveExpectedPaymentDateMode(repo?.tenantKeyInfo || repo?.keyInfoExtra || {});
  const statsMap = repo?.customerPaymentStats || null;
  const fallbackAcctOverrides = getFallbackAccountingOverridesMap(repo?.tenantKeyInfo);
  const acctInvById = new Map();
  for (const r of repo?.masterBundle?.accountingInvoices || []) {
    if (r?.id) acctInvById.set(r.id, r);
  }

  const applyTimingMetaToInv_ = (inv, resolved, extraSetBy = "", extraSetAt = null) => {
    inv.terms_due_date = resolved.termsDueDateYmd;
    inv.terms_days_to_pay = resolved.termsDaysToPay;
    inv.predicted_payment_date = resolved.predictedPaymentDateYmd;
    inv.predicted_days_to_pay = resolved.predictedDaysToPay;
    inv.override_payment_date = resolved.overridePaymentDateYmd;
    inv.override_note = resolved.overrideNote;
    inv.override_status = resolved.overrideStatus;
    if (extraSetBy) inv.override_set_by = extraSetBy;
    if (extraSetAt) inv.override_set_at = extraSetAt;
    inv.payment_date_source = resolved.paymentDateSource;
    if (!inv.field_notes || typeof inv.field_notes !== "object") inv.field_notes = {};
    inv.field_notes._paymentTiming = {
      termsDueDate: resolved.termsDueDateYmd,
      termsDaysToPay: resolved.termsDaysToPay,
      predictedPaymentDate: resolved.predictedPaymentDateYmd,
      predictedDaysToPay: resolved.predictedDaysToPay,
      overridePaymentDate: resolved.overridePaymentDateYmd,
      overrideNote: resolved.overrideNote,
      overrideStatus: resolved.overrideStatus,
      overrideSetBy: inv.override_set_by || extraSetBy || "",
      overrideSetAt: inv.override_set_at || extraSetAt || null,
      paymentDateSource: resolved.paymentDateSource,
    };
  };

  for (const job of repo.confirmedJobs) {
    const invs = repo.getInvoicesForJob(job.id);
    for (const inv of invs) {
      const ref = String(inv.invoice_ref || "").trim();
      const statusRaw = String(inv.status || "").trim();
      const statusLower = statusRaw.toLowerCase();
      if (!validFixDaysStatuses.includes(statusLower)) continue;

      const sendDate = parseDateAny_(inv.send_date);
      if (!sendDate) continue;
      const sendMid = new Date(sendDate.getFullYear(), sendDate.getMonth(), sendDate.getDate());
      const sendYmd = `${sendMid.getFullYear()}-${String(sendMid.getMonth() + 1).padStart(2, "0")}-${String(sendMid.getDate()).padStart(2, "0")}`;

      const linkedAcct = inv.accounting_invoice_id ? acctInvById.get(inv.accounting_invoice_id) || null : null;
      const existingMeta = extractJobInvoiceTimingMeta(inv);
      const acctOv = linkedAcct ? extractAccountingInvoiceOverrideMeta(linkedAcct, fallbackAcctOverrides) : null;
      const effOvDate = existingMeta.overridePaymentDate || acctOv?.overridePaymentDate || "";
      const effOvNote = existingMeta.overrideNote || acctOv?.overrideNote || "";
      const effOvStatus = existingMeta.overrideStatus || acctOv?.overrideStatus || "";
      const effOvSetBy = existingMeta.overrideSetBy || acctOv?.overrideSetBy || "";
      const effOvSetAt = existingMeta.overrideSetAt || acctOv?.overrideSetAt || null;

      let curDays = parseInt(inv.days_to_pay, 10);
      const isBlankDays =
        inv.days_to_pay === "" || inv.days_to_pay === null || inv.days_to_pay === undefined || Number.isNaN(curDays);

      // If an invoice carries explicit timing intelligence or client history, resolve through the 3-tier engine
      const hasTimingAwareness = Boolean(
        effOvDate ||
          existingMeta.termsDueDate ||
          existingMeta.predictedPaymentDate ||
          linkedAcct?.due_date ||
          (expectedMode === "predicted" && statsMap && lookupCustomerPaymentStat(statsMap, linkedAcct?.contact_name || job.customer_name))
      );

      if (hasTimingAwareness) {
        const resolved = resolveInvoicePaymentDates({
          status: statusRaw,
          isCreditNote: false,
          sendDateYmd: normalizePaymentDateYmd(linkedAcct?.issue_date || sendYmd),
          termsDueDateYmd: existingMeta.termsDueDate,
          termsDays: existingMeta.termsDaysToPay,
          acctDueDateYmd: linkedAcct?.due_date || "",
          defaultDaysToPay: defaultDays,
          expectedPaymentDateMode: expectedMode,
          customerStat: statsMap ? lookupCustomerPaymentStat(statsMap, linkedAcct?.contact_name || job.customer_name) : null,
          overridePaymentDateYmd: effOvDate,
          overrideNote: effOvNote,
          overrideStatus: effOvStatus,
          todayYmd,
          stalePushDays: effectivePushDays,
          rollPastDueToFuture: effectivePushDays > 0,
          existingDaysToPay: isBlankDays ? null : curDays,
        });

        const nextDays = resolved.effectiveDaysToPay;
        const metaChanged =
          existingMeta.termsDueDate !== resolved.termsDueDateYmd ||
          existingMeta.predictedPaymentDate !== resolved.predictedPaymentDateYmd ||
          existingMeta.overrideStatus !== resolved.overrideStatus ||
          existingMeta.paymentDateSource !== resolved.paymentDateSource;

        if (isBlankDays || nextDays !== curDays || metaChanged) {
          const prevVal = isBlankDays ? "Blank" : curDays;
          const prevOvStatus = existingMeta.overrideStatus;
          inv.days_to_pay = nextDays;
          if (isBlankDays || nextDays !== curDays) {
            clearInvoiceDaysToPayFormulas_(inv);
          }
          applyTimingMetaToInv_(inv, resolved, effOvSetBy, effOvSetAt);
          if (resolved.hasLapsedOverride && prevOvStatus !== "lapsed") {
            appendInvFieldNote_(
              inv,
              "days_to_pay",
              `[${tsStr}] Missed promised payment date (${resolved.overridePaymentDateYmd}); cashflow rolled to ${resolved.effectivePaymentDateYmd}`
            );
            logs.push(`[Confirmed] Missed promised date (${ref || "Manual"}): ${job.customer_name} | ${job.job_name} - promised ${resolved.overridePaymentDateYmd}, rolled days_to_pay ${prevVal} -> ${nextDays}`);
          } else if (isBlankDays || nextDays !== curDays) {
            appendInvFieldNote_(
              inv,
              "days_to_pay",
              `[${tsStr}] Expected payment date (${resolved.paymentDateSource}): days to pay ${prevVal} -> ${nextDays}`
            );
            logs.push(`[Confirmed] Updated Days (${ref || "Manual"}): ${job.customer_name} | ${job.job_name} - ${prevVal} -> ${nextDays} (${resolved.paymentDateSource})`);
          }
          repo.syncInvoiceRawCells(inv);
          repo.upsertInvoice(inv);
          repo.markJobTabDirty("Confirmed");
          updatedCount++;
        }
        continue;
      }

      const daysToApply =
        statusLower === "part-paid (balance)" && effectivePushDays > 0
          ? Math.max(0, Math.round((targetDateObj.getTime() - sendMid.getTime()) / 86400000))
          : defaultDays;
      if (isBlankDays || (curDays === 0 && daysToApply > 0)) {
        const prevVal =
          inv.days_to_pay === "" || inv.days_to_pay === null || inv.days_to_pay === undefined ? "Blank" : inv.days_to_pay;
        inv.days_to_pay = daysToApply;
        clearInvoiceDaysToPayFormulas_(inv);
        appendInvFieldNote_(
          inv,
          "days_to_pay",
          `[${tsStr}] 'Days to Pay' was ${prevVal} but Send Date exists. Auto-set to ${daysToApply}.`
        );
        repo.syncInvoiceRawCells(inv);
        repo.upsertInvoice(inv);
        repo.markJobTabDirty("Confirmed");
        updatedCount++;
        logs.push(`[Confirmed] Fixed Days (${ref || "Manual"}): ${job.customer_name} | ${job.job_name} - ${prevVal} -> ${daysToApply}`);
        curDays = daysToApply;
      }

      if (effectivePushDays > 0 && overdueStatuses.includes(statusLower) && !Number.isNaN(curDays) && curDays >= 0) {
        const expectedPay = new Date(sendMid);
        expectedPay.setDate(sendMid.getDate() + curDays);
        expectedPay.setHours(0, 0, 0, 0);
        if (expectedPay.getTime() < todayMid.getTime()) {
          const newDays = Math.max(1, Math.round((targetDateObj.getTime() - sendMid.getTime()) / 86400000));
          if (newDays !== curDays) {
            const oldDays = curDays;
            inv.days_to_pay = newDays;
            clearInvoiceDaysToPayFormulas_(inv);
            appendInvFieldNote_(
              inv,
              "days_to_pay",
              `[${tsStr}] Overdue invoice: days to pay rolled from ${oldDays} to ${newDays}`
            );
            repo.syncInvoiceRawCells(inv);
            repo.upsertInvoice(inv);
            repo.markJobTabDirty("Confirmed");
            updatedCount++;
            logs.push(`[Confirmed] Overdue Invoice (${ref || "Manual"}): ${job.customer_name} | ${job.job_name} - days_to_pay ${oldDays} -> ${newDays}`);
          }
        }
      }
    }
  }

  return { count: updatedCount, logs };
}

// ============================================================================
// 4. PART-PAID INVOICE SPLIT & FULL-PAYMENT RESOLUTION ON REPO
// ============================================================================

function parsePaymentArrayLocal_(rawVal) {
  if (!rawVal) return [];
  if (Array.isArray(rawVal)) return rawVal;
  if (typeof rawVal === "string" && rawVal.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(rawVal);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function buildAccountingInvoicePaymentSummary_(repo) {
  const masterCfg = repo.masterBundle?.config || {};
  const headers = masterCfg.inv_headers || [];
  const f1Rule = String(
    masterCfg.inv_app_list_meta?.headerRows?.[0]?.[5] ||
      repo.tenantKeyInfo?.automation_config?.invoiceNumberFormatting ||
      "Full"
  ).trim();
  const hMap = Object.create(null);
  headers.forEach((h, i) => {
    const clean = String(h ?? "").trim();
    if (clean && hMap[clean] === undefined) hMap[clean] = i;
  });

  const idxInvNo = hMap["InvoiceNumber"] ?? hMap["Invoice Number"] ?? hMap["DocNumber"] ?? hMap["Ref"] ?? 0;
  const idxStatus = hMap["Status"] ?? -1;
  const idxNet = hMap["SubTotal"] ?? hMap["Total (Excl Tax)"] ?? -1;
  const idxGross = hMap["Total"] ?? hMap["Total (Incl Tax)"] ?? hMap["TotalAmt"] ?? -1;
  const idxAmtPaid = hMap["AmountPaid"] ?? hMap["Amount Paid"] ?? -1;
  const idxAmtDue = hMap["AmountDue"] ?? hMap["Amount Due"] ?? hMap["Balance"] ?? -1;
  const idxRate = hMap["CurrencyRate"] ?? hMap["Exchange Rate"] ?? -1;
  const idxPayments = hMap["Payments"] ?? hMap["LinkedTxn"] ?? -1;
  const idxPaidDate = hMap["FullyPaidOnDate"] ?? hMap["Fully Paid On"] ?? hMap["Date Paid"] ?? -1;
  const idxDueDate = hMap["DueDate"] ?? hMap["Due Date"] ?? -1;

  const isQbTool = /quickbooks/i.test(String(repo.tenantKeyInfo?.accounting_tool || ""));
  const grouped = Object.create(null);
  for (const rec of repo.masterBundle?.accountingInvoices || []) {
    if ((rec.record_kind || "invoice") !== "invoice") continue;
    const isCreditNoteRow = ["ACCRECCREDIT", "CREDITMEMO"].includes(String(rec.invoice_type || "").trim().toUpperCase());
    if (isCreditNoteRow) continue;

    const row =
      Array.isArray(rec.raw_row) && rec.raw_row.length > 0
        ? rec.raw_row
        : synthesizeAccountingInvoiceRow(rec, headers);
    const rawRef = rec.invoice_number ?? row[idxInvNo] ?? "";
    const formattedRef = formatInvoiceNoByRule_(rawRef, f1Rule, rec.invoice_type || "") || String(rawRef || "").trim();
    const normKey = normalizeInvoiceRef(formattedRef);
    if (!normKey) continue;

    const hasCell = (idx) => idx >= 0 && row[idx] !== "" && row[idx] !== undefined && row[idx] !== null;
    const rateVal = hasCell(idxRate) ? parseMoneyLocal_(row[idxRate]) : Number(rec.currency_rate);
    const rate = rateVal > 0 ? rateVal : 1;
    const toHome = (rawV) => round2_(isQbTool ? parseMoneyLocal_(rawV) * rate : parseMoneyLocal_(rawV) / rate);
    const netAmt = toHome(hasCell(idxNet) ? row[idxNet] : (rec.sub_total ?? rec.subtotal ?? 0));
    const grossAmt = toHome(hasCell(idxGross) ? row[idxGross] : (rec.total ?? 0));
    const amtPaid = toHome(hasCell(idxAmtPaid) ? row[idxAmtPaid] : (rec.amount_paid ?? 0));
    const amtDue =
      hasCell(idxAmtDue) || rec.amount_due !== undefined
        ? toHome(hasCell(idxAmtDue) ? row[idxAmtDue] : (rec.amount_due ?? 0))
        : round2_(grossAmt - amtPaid);
    const status = String((hasCell(idxStatus) ? row[idxStatus] : rec.status) || "").trim();
    const statusUpper = status.toUpperCase();
    if (statusUpper === "VOIDED" || statusUpper === "DELETED") continue;
    const paymentsRaw = hasCell(idxPayments) ? row[idxPayments] : rec.payments || [];
    let payments = parsePaymentArrayLocal_(paymentsRaw).map((p) => ({
      paymentId: String(p?.PaymentID || p?.paymentId || p?.Id || p?.id || "").trim(),
      date: parsePaymentDate_(p.Date || p.date || p.PaymentDate),
      amount: toHome(p.Amount || p.amount),
    })).filter((p) => p.amount > 0.005);

    const paidDate = parsePaymentDate_(hasCell(idxPaidDate) ? row[idxPaidDate] : (rec.fully_paid_date ?? rec.paid_date));
    const dueDate = parsePaymentDate_(hasCell(idxDueDate) ? row[idxDueDate] : rec.due_date);
    const hasPartPaidAmounts = amtDue > 0.01 && amtPaid > 0.01 && status.toUpperCase() !== "PAID";
    if (payments.length === 0 && hasPartPaidAmounts) {
      payments = [{ paymentId: "", date: paidDate || null, amount: amtPaid }];
    }

    const isPartPaid = payments.length > 0 && hasPartPaidAmounts;
    const isPaid = status.toUpperCase() === "PAID" || (amtDue <= 0.01 && amtPaid > 0.01);

    const rawLineItems = rec.line_items ?? [];
    let parsedLineItems = [];
    if (Array.isArray(rawLineItems)) {
      parsedLineItems = rawLineItems;
    } else if (typeof rawLineItems === "string" && rawLineItems.trim().startsWith("[")) {
      try {
        const tmp = JSON.parse(rawLineItems);
        if (Array.isArray(tmp)) parsedLineItems = tmp;
      } catch { }
    }
    const normalizedLineItems = parsedLineItems
      .map((li) => ({
        lineId: String(li?.LineItemID || li?.lineItemId || li?.lineId || li?.Id || li?.id || "").trim(),
        netHome:
          li?.amountGbp !== undefined && li?.a === undefined
            ? round2_(parseMoneyLocal_(li.amountGbp))
            : toHome(li?.a ?? li?.netAmount ?? li?.LineAmount ?? li?.Amount ?? li?.amount ?? 0),
      }))
      .filter((li) => li.lineId);

    if (!grouped[normKey]) {
      grouped[normKey] = {
        normKey,
        formattedRef,
        isPartPaid,
        isPaid,
        netTotal: netAmt,
        grossTotal: grossAmt,
        amtPaid,
        amtDue,
        payments,
        paidDate,
        dueDate,
        lineItems: normalizedLineItems,
      };
    }
  }
  return grouped;
}

function processPartPaidInvoicesOnRepo_(repo, { keyInfoGrid = [], nowDate = new Date() } = {}) {
  const logs = [];
  let updateCount = 0;
  const invMap = buildAccountingInvoicePaymentSummary_(repo);
  const f1Rule = String(
    repo.tenantKeyInfo?.automation_config?.invoiceNumberFormatting ||
      repo.masterBundle?.config?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
      "Full"
  ).trim();

  // Group Confirmed invoices by normalized invoice_ref (index both raw & formatted variants without double-stripping)
  const locsByNormRef = new Map();
  for (const job of repo.confirmedJobs) {
    const invs = repo.getInvoicesForJob(job.id);
    for (const inv of invs) {
      const refRaw = String(inv.invoice_ref || "").trim();
      if (!refRaw || isPlaceholderInvoice_(refRaw)) continue;
      const directKey = normalizeInvoiceRef(refRaw);
      const formatted = formatInvoiceNoByRule_(refRaw, f1Rule) || refRaw;
      const fmtKey = normalizeInvoiceRef(formatted);
      const keys = new Set([directKey, fmtKey].filter(Boolean));
      const sufM = /^(.+)-([1-9]\d?)$/.exec(refRaw);
      if (sufM && !invMap[directKey]) {
        const baseRaw = sufM[1];
        const baseNorm = normalizeInvoiceRef(baseRaw);
        const baseFmtNorm = normalizeInvoiceRef(formatInvoiceNoByRule_(baseRaw, f1Rule) || baseRaw);
        if (baseNorm) keys.add(baseNorm);
        if (baseFmtNorm) keys.add(baseFmtNorm);
      }
      for (const nKey of keys) {
        if (!locsByNormRef.has(nKey)) locsByNormRef.set(nKey, []);
        locsByNormRef.get(nKey).push({ job, inv });
      }
    }
  }

  for (const [normKey, summary] of Object.entries(invMap)) {
    const locs = locsByNormRef.get(normKey) || [];
    if (locs.length === 0) continue;

    if (summary.isPartPaid && summary.payments.length > 0) {
      const locsByJob = new Map();
      for (const l of locs) {
        if (!locsByJob.has(l.job.id)) locsByJob.set(l.job.id, []);
        locsByJob.get(l.job.id).push(l);
      }
      const distinctJobIds = [...locsByJob.keys()];
      const isMultipleJobs = distinctJobIds.length > 1;

      const gross = summary.grossTotal > 0.01 ? summary.grossTotal : summary.netTotal;
      const vatRatio = gross > 0.01 ? summary.netTotal / gross : 1;
      const sortedPaysAll = [...summary.payments].sort((a, b) => (a.date?.getTime() || 0) - (b.date?.getTime() || 0));

      const jobShareById = new Map();
      if (isMultipleJobs) {
        const jobBaseSumById = new Map();
        let totalJobAmt = 0;
        for (const [jId, jLocs] of locsByJob.entries()) {
          const jBase = jLocs
            .filter((l) => !String(l.inv.status || "").toLowerCase().includes("balance"))
            .reduce((s, l) => s + Math.max(0, parseMoneyLocal_(l.inv.amount)), 0);
          jobBaseSumById.set(jId, jBase);
          totalJobAmt += jBase;
        }
        for (const jId of distinctJobIds) {
          const share = totalJobAmt > 0.01 ? (jobBaseSumById.get(jId) || 0) / totalJobAmt : 1 / distinctJobIds.length;
          jobShareById.set(jId, share);
        }
      } else {
        jobShareById.set(distinctJobIds[0], 1);
      }

      for (const [jId, jobLocsAll] of locsByJob.entries()) {
        // Group distinct non-empty accounting_line_ids signatures separately so multi-slice jobs never overwrite each other
        const sigGroups = new Map();
        for (const l of jobLocsAll) {
          const stLow = String(l.inv.status || "").toLowerCase();
          if (stLow.includes("balance")) continue;
          const sig = extractJobInvoiceLineIds(l.inv).slice().sort().join(",");
          if (!sigGroups.has(sig)) sigGroups.set(sig, []);
          sigGroups.get(sig).push(l);
        }
        const allSigs = [...sigGroups.keys()];
        const groupsToProcess =
          allSigs.length > 1
            ? allSigs.map((sig) => [
                ...sigGroups.get(sig),
                ...jobLocsAll.filter((l) => String(l.inv.status || "").toLowerCase().includes("balance") && extractJobInvoiceLineIds(l.inv).slice().sort().join(",") === sig),
              ])
            : [jobLocsAll];

        for (const jobLocs of groupsToProcess) {
        const targetJob = jobLocs[0].job;
        const jobShare = jobShareById.get(jId) ?? 1;
        const targetNetTotal = isMultipleJobs ? round2_(summary.netTotal * jobShare) : summary.netTotal;
        const baseInv = jobLocs.find((l) => !String(l.inv.status || "").toLowerCase().includes("balance"))?.inv || jobLocs[0].inv;
        const groupNonBalSum = round2_(
          jobLocs
            .filter((l) => !String(l.inv.status || "").toLowerCase().includes("balance"))
            .reduce((acc, l) => acc + Math.max(0, parseMoneyLocal_(l.inv.amount)), 0)
        );
        const allJobNonBalSum = round2_(
          jobLocsAll
            .filter((l) => !String(l.inv.status || "").toLowerCase().includes("balance"))
            .reduce((acc, l) => acc + Math.max(0, parseMoneyLocal_(l.inv.amount)), 0)
        );
        // Preserve distinct line-allocated slots on the same job when computing part-paid tranches
        const ownedLineIds = extractJobInvoiceLineIds(baseInv);
        const ownedLineIdSet = new Set(ownedLineIds);
        const matchedLineSum =
          ownedLineIds.length > 0 && Array.isArray(summary.lineItems) && summary.lineItems.length > 0
            ? round2_(
                summary.lineItems
                  .filter((li) => ownedLineIdSet.has(String(li?.lineId || li?.LineItemID || li?.lineItemId || li?.Id || li?.id || "").trim()))
                  .reduce((acc, li) => acc + (Number(li?.netHome ?? parseMoneyLocal_(li?.LineAmount ?? li?.netAmount ?? li?.amount)) || 0), 0)
              )
            : 0;
        const effectiveTargetNetTotal =
          matchedLineSum > 0.01
            ? matchedLineSum
            : allSigs.length > 1 && allJobNonBalSum > 0.01 && groupNonBalSum > 0.01
              ? round2_(targetNetTotal * (groupNonBalSum / allJobNonBalSum))
              : targetNetTotal;
        const effectiveShare =
          summary.netTotal > 0.01 && effectiveTargetNetTotal > 0.01
            ? Math.min(1, effectiveTargetNetTotal / summary.netTotal)
            : jobShare;
        const sendDate = parseDateAny_(baseInv.send_date) || nowDate;
        const origRech = parseMoneyLocal_(baseInv.of_which_recharged);
        const origRechRatio = effectiveTargetNetTotal > 0.01 && origRech > 0 ? Math.min(1, origRech / effectiveTargetNetTotal) : 0;

        const rawBaseDays = parseInt(baseInv.days_to_pay, 10);
        const fallbackBaseDays = !Number.isNaN(rawBaseDays) && rawBaseDays >= 0 ? rawBaseDays : 30;

        const targetChunks = [];
        let allocatedNet = 0;
        let allocatedRech = 0;
        for (let pi = 0; pi < sortedPaysAll.length; pi++) {
          const pay = sortedPaysAll[pi];
          const netChunk = round2_(pay.amount * vatRatio * effectiveShare);
          allocatedNet += netChunk;
          const rechChunk = origRech > 0 ? round2_(netChunk * origRechRatio) : 0;
          allocatedRech += rechChunk;
          const dDays = pay.date ? Math.max(0, Number(calculateDaysBetween_(sendDate, pay.date)) || 0) : fallbackBaseDays;
          targetChunks.push({
            amount: netChunk,
            of_which_recharged: rechChunk,
            status: "Part-paid (received)",
            days_to_pay: dDays,
          });
        }
        const vatRatioForDue =
          summary.grossTotal > 0.01 && summary.netTotal > 0.01
            ? summary.netTotal / summary.grossTotal
            : 1;
        const creditAdjustedMaxRem =
          summary.amtDue > 0.005 && summary.grossTotal > 0.01
            ? round2_(summary.amtDue * vatRatioForDue)
            : null;
        const rawCalcRemNet = Math.max(0, round2_(effectiveTargetNetTotal - allocatedNet));
        const remNet =
          creditAdjustedMaxRem !== null && creditAdjustedMaxRem < rawCalcRemNet - 0.01
            ? Math.max(0, creditAdjustedMaxRem)
            : rawCalcRemNet;
        if (remNet > 0.01) {
          const existingBalInv = jobLocs.find((l) => String(l.inv.status || "").toLowerCase().includes("balance"))?.inv;
          const prevBalMeta = extractJobInvoiceTimingMeta(existingBalInv || baseInv);
          const sendYmdStr = normalizePaymentDateYmd(sendDate);
          const nowYmdStr = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
          const resolvedBal = resolveInvoicePaymentDates({
            status: "Part-paid (balance)",
            isCreditNote: false,
            sendDateYmd: sendYmdStr,
            termsDueDateYmd: prevBalMeta.termsDueDate,
            termsDays: prevBalMeta.termsDaysToPay,
            acctDueDateYmd: summary.dueDate ? normalizePaymentDateYmd(summary.dueDate) : "",
            defaultDaysToPay: fallbackBaseDays,
            expectedPaymentDateMode: resolveExpectedPaymentDateMode(repo?.tenantKeyInfo || repo?.keyInfoExtra || {}),
            customerStat: repo?.customerPaymentStats ? lookupCustomerPaymentStat(repo.customerPaymentStats, targetJob.customer_name) : null,
            overridePaymentDateYmd: prevBalMeta.overridePaymentDate,
            overrideNote: prevBalMeta.overrideNote,
            overrideStatus: prevBalMeta.overrideStatus,
            todayYmd: nowYmdStr,
            stalePushDays: DEFAULT_STALE_PUSH_DAYS,
            rollPastDueToFuture: true,
            existingDaysToPay: existingBalInv?.days_to_pay ?? null,
          });
          const rawBalDays = existingBalInv ? parseInt(existingBalInv.days_to_pay, 10) : NaN;
          const balDays =
            prevBalMeta.overridePaymentDate || summary.dueDate || prevBalMeta.termsDueDate
              ? resolvedBal.effectiveDaysToPay
              : !Number.isNaN(rawBalDays) && rawBalDays >= 0
                ? rawBalDays
                : resolvedBal.effectiveDaysToPay;
          targetChunks.push({
            amount: remNet,
            of_which_recharged: origRech > 0 ? Math.max(0, round2_(origRech - allocatedRech)) : 0,
            status: "Part-paid (balance)",
            days_to_pay: balDays,
            timingMeta: resolvedBal,
            overrideSetBy: prevBalMeta.overrideSetBy || "",
            overrideSetAt: prevBalMeta.overrideSetAt || null,
          });
        }

        // When Migration 0074 (`pulse_payment_tranches`) is live, consolidate onto ONE
        // canonical parent invoice row and persist each payment/balance as a tranche.
        if (repo.paymentTranchesReady) {
          const curSorted = jobLocs
            .map((l) => l.inv)
            .sort((a, b) => (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0));
          const primaryInv = curSorted[0];
          const existingBalInv = jobLocs.find((l) => String(l.inv.status || "").toLowerCase().includes("balance"))?.inv || primaryInv;
          const prevBalMeta = extractJobInvoiceTimingMeta(existingBalInv);
          const sendYmdStr = normalizePaymentDateYmd(sendDate);
          const nowYmdStr = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
          const resolvedBal = resolveInvoicePaymentDates({
            status: "Part-paid",
            isCreditNote: false,
            sendDateYmd: sendYmdStr,
            termsDueDateYmd: prevBalMeta.termsDueDate,
            termsDays: prevBalMeta.termsDaysToPay,
            acctDueDateYmd: summary.dueDate ? normalizePaymentDateYmd(summary.dueDate) : "",
            defaultDaysToPay: fallbackBaseDays,
            expectedPaymentDateMode: resolveExpectedPaymentDateMode(repo?.tenantKeyInfo || repo?.keyInfoExtra || {}),
            customerStat: repo?.customerPaymentStats ? lookupCustomerPaymentStat(repo.customerPaymentStats, targetJob.customer_name) : null,
            overridePaymentDateYmd: prevBalMeta.overridePaymentDate,
            overrideNote: prevBalMeta.overrideNote,
            overrideStatus: prevBalMeta.overrideStatus,
            todayYmd: nowYmdStr,
            stalePushDays: DEFAULT_STALE_PUSH_DAYS,
            rollPastDueToFuture: true,
            existingDaysToPay: existingBalInv?.days_to_pay ?? null,
          });
          const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
          const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
          const jobVatYes = /^yes|true|1|y$/i.test(String(targetJob?.vat_applicable ?? ""));
          const invVatYes =
            primaryInv.vat_applicable !== undefined && primaryInv.vat_applicable !== null && String(primaryInv.vat_applicable).trim() !== ""
              ? /^yes|true|1|y$/i.test(String(primaryInv.vat_applicable))
              : jobVatYes;
          const existingTranches = repo.getTranchesForParent("ar_invoice", primaryInv.id);
          const scaledPays = sortedPaysAll.map((p) => ({
            externalPaymentId: p.paymentId || "",
            date: p.date ? normalizePaymentDateYmd(p.date) : "",
            amount: round2_(p.amount * effectiveShare),
          }));
          const compiled = compileAccountingPaymentsToTranches({
            parentNetAmount: round2_(effectiveTargetNetTotal),
            parentGrossAmount: round2_(gross * effectiveShare),
            parentRecharged: origRech,
            vatRate: effVatRate,
            vatApplicable: invVatYes,
            payments: scaledPays,
            amountPaidGross: round2_(summary.amtPaid * effectiveShare),
            amountDueGross: round2_(summary.amtDue * effectiveShare),
            fallbackPaidDateYmd: summary.paidDate ? normalizePaymentDateYmd(summary.paidDate) : "",
            remainingDueDateYmd: resolvedBal.effectivePaymentDateYmd || "",
            existingOpenTranches: existingTranches,
            todayYmd: nowYmdStr,
          });
          const dbTranches = compiled.tranches.map((t, idx) => ({
            domain: "ar_invoice",
            job_invoice_id: primaryInv.id,
            accounting_invoice_id: primaryInv.accounting_invoice_id || null,
            external_payment_id: t.externalPaymentId || "",
            tranche_index: idx,
            tranche_kind: t.trancheKind,
            amount_net: t.amountNet,
            amount_vat: t.amountVat,
            amount_gross: t.amountGross,
            of_which_recharged: t.ofWhichRecharged,
            expected_or_paid_date: t.expectedOrPaidDate || "",
            override_payment_date: t.overridePaymentDate || "",
            status: t.status,
            notes: t.notes || "",
          }));

          const targetFullNet = round2_(effectiveTargetNetTotal);
          const balDays = resolvedBal.effectiveDaysToPay ?? fallbackBaseDays;
          let parentDirty = false;
          if (Math.abs(parseMoneyLocal_(primaryInv.amount) - targetFullNet) > 0.02) {
            primaryInv.amount = targetFullNet;
            clearInvoiceAmountFormulas_(primaryInv);
            parentDirty = true;
          }
          if (origRech > 0 && Math.abs(parseMoneyLocal_(primaryInv.of_which_recharged) - origRech) > 0.02) {
            primaryInv.of_which_recharged = origRech;
            parentDirty = true;
          }
          if (String(primaryInv.status || "") !== "Part-paid") {
            primaryInv.status = "Part-paid";
            parentDirty = true;
          }
          if (parseInt(primaryInv.days_to_pay, 10) !== balDays) {
            primaryInv.days_to_pay = balDays;
            clearInvoiceDaysToPayFormulas_(primaryInv);
            parentDirty = true;
          }
          if (
            !Array.isArray(primaryInv.raw_cells) ||
            Math.abs(parseMoneyLocal_(primaryInv.raw_cells[0]) - targetFullNet) > 0.02 ||
            String(primaryInv.raw_cells[4] || "") !== "Part-paid"
          ) {
            parentDirty = true;
          }
          const removedSibs = curSorted.slice(1);
          const affectedOffs = new Set();
          for (const sib of removedSibs) {
            affectedOffs.add(Number(sib.row_offset) || 0);
            repo.removeInvoice(targetJob.id, sib.id);
            parentDirty = true;
          }
          if (affectedOffs.size > 0) {
            compactJobRowInvoiceSlotsOnRepo_(repo, targetJob.id, affectedOffs);
          }
          const prevTrSig = JSON.stringify(existingTranches.map((t) => [t.amount_net, t.expected_or_paid_date, t.override_payment_date, t.status]));
          const nextTrSig = JSON.stringify(dbTranches.map((t) => [t.amount_net, t.expected_or_paid_date, t.override_payment_date, t.status]));
          if (parentDirty || prevTrSig !== nextTrSig) {
            if (parentDirty) {
              repo.syncInvoiceRawCells(primaryInv);
              repo.upsertInvoice(primaryInv);
            }
            repo.setTranchesForParent("ar_invoice", primaryInv.id, dbTranches, {
              accountingInvoiceId: primaryInv.accounting_invoice_id || null,
            });
            repo.markJobTabDirty("Confirmed");
            updateCount++;
            logs.push(`[Confirmed] Consolidated Part-Paid Invoice ${summary.formattedRef} on ${targetJob.customer_name} | ${targetJob.job_name} into ${dbTranches.length} tranche(s).`);
          }
          continue;
        }

        // Check if existing jobLocs already match targetChunks (pre-0074 legacy 2-slot fallback)
        const curSorted = jobLocs
          .map((l) => l.inv)
          .sort((a, b) => (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0));
        const sameLen = curSorted.length === targetChunks.length;
        const sameVals =
          sameLen &&
          curSorted.every((inv, idx) => {
            const t = targetChunks[idx];
            return (
              Math.abs(parseMoneyLocal_(inv.amount) - t.amount) <= 0.02 &&
              String(inv.status || "") === t.status &&
              Number(inv.days_to_pay) === t.days_to_pay
            );
          });
        if (sameVals) continue;

        const baseSlotOrder = Number(baseInv.slot_order) || 0;
        const firstInv = curSorted[0];
        const inheritedLineIds = extractJobInvoiceLineIds(firstInv);
        for (let idx = 0; idx < targetChunks.length; idx++) {
          const chunk = targetChunks[idx];
          const targetInv =
            curSorted[idx] ||
            {
              ...firstInv,
              id: repo.newUuid(),
              row_offset: null,
              slot_index: null,
              slot_order: baseSlotOrder + idx,
              accounting_invoice_id: firstInv.accounting_invoice_id || null,
              accounting_line_ids: inheritedLineIds,
              field_notes: {},
              cell_notes: {},
            };
          if (inheritedLineIds.length > 0 && extractJobInvoiceLineIds(targetInv).length === 0) {
            applyJobInvoiceLineIdsToMemory(targetInv, inheritedLineIds);
          }
          targetInv.amount = chunk.amount;
          clearInvoiceAmountFormulas_(targetInv);
          targetInv.status = chunk.status;
          targetInv.days_to_pay = chunk.days_to_pay;
          clearInvoiceDaysToPayFormulas_(targetInv);
          if (chunk.timingMeta) {
            const tm = chunk.timingMeta;
            targetInv.terms_due_date = tm.termsDueDateYmd;
            targetInv.terms_days_to_pay = tm.termsDaysToPay;
            targetInv.predicted_payment_date = tm.predictedPaymentDateYmd;
            targetInv.predicted_days_to_pay = tm.predictedDaysToPay;
            targetInv.override_payment_date = tm.overridePaymentDateYmd;
            targetInv.override_note = tm.overrideNote;
            targetInv.override_status = tm.overrideStatus;
            targetInv.payment_date_source = tm.paymentDateSource;
            if (!targetInv.field_notes || typeof targetInv.field_notes !== "object") targetInv.field_notes = {};
            targetInv.field_notes._paymentTiming = {
              termsDueDate: tm.termsDueDateYmd,
              termsDaysToPay: tm.termsDaysToPay,
              predictedPaymentDate: tm.predictedPaymentDateYmd,
              predictedDaysToPay: tm.predictedDaysToPay,
              overridePaymentDate: tm.overridePaymentDateYmd,
              overrideNote: tm.overrideNote,
              overrideStatus: tm.overrideStatus,
              overrideSetBy: chunk.overrideSetBy || "",
              overrideSetAt: chunk.overrideSetAt || null,
              paymentDateSource: tm.paymentDateSource,
            };
          }
          if (origRech > 0) targetInv.of_which_recharged = chunk.of_which_recharged;
          else if (idx > 0) targetInv.of_which_recharged = 0;
          repo.syncInvoiceRawCells(targetInv);
          repo.upsertInvoice(targetInv);
        }
        for (let idx = targetChunks.length; idx < curSorted.length; idx++) {
          repo.removeInvoice(targetJob.id, curSorted[idx].id);
        }
        const preNormList = [...repo.getInvoicesForJob(targetJob.id)];
        const norm = normalizeJobItemsOrder({
          tabName: "Confirmed",
          job: targetJob,
          retainerPeriods: repo.getPeriodsForJob(targetJob.id),
          seriesRecord: (targetJob.retainer_series_id || targetJob.series_id) ? repo.seriesById.get(targetJob.retainer_series_id || targetJob.series_id) : null,
          invoices: preNormList,
          expenses: repo.getExpensesForJob(targetJob.id),
          kinds: ["invoice"],
        });
        const keptNormIds = new Set(norm.invoices.map((ni) => ni.id));
        for (const oldInv of preNormList) {
          if (!keptNormIds.has(oldInv.id)) {
            repo.removeInvoice(targetJob.id, oldInv.id);
          }
        }
        const maxOff = norm.invoices.reduce((mx, i) => Math.max(mx, Number(i.row_offset) || 0), 0);
        for (const ni of norm.invoices) {
          repo.syncInvoiceRawCells(ni);
          repo.upsertInvoice(ni);
        }
        if (maxOff > (Number(targetJob.sheet_child_row_count) || 0)) {
          if (!isFixedRetainerJob_(repo, targetJob)) {
            syncProjectChildRowExtraFields(targetJob, maxOff);
          } else {
            targetJob.sheet_child_row_count = maxOff;
          }
          repo.upsertJob("Confirmed", targetJob);
        }
        repo.markJobTabDirty("Confirmed");
        updateCount++;
        logs.push(`[Confirmed] Split Part-Paid Invoice ${summary.formattedRef} on ${targetJob.customer_name} | ${targetJob.job_name} into ${targetChunks.length} tranche(s).`);
        }
      }
    } else if (summary.isPaid) {
      if (repo.paymentTranchesReady) {
        const locsByJob = new Map();
        for (const l of locs) {
          if (!locsByJob.has(l.job.id)) locsByJob.set(l.job.id, []);
          locsByJob.get(l.job.id).push(l);
        }
        let updatedAnyModern = false;
        for (const [, jobLocs] of locsByJob.entries()) {
          const sortedLocs = [...jobLocs].sort(
            (a, b) =>
              (Number(a.inv.row_offset) || 0) - (Number(b.inv.row_offset) || 0) ||
              (Number(a.inv.slot_index) || 0) - (Number(b.inv.slot_index) || 0)
          );
          const primaryInv = sortedLocs[0].inv;
          const existingTr = repo.getTranchesForParent("ar_invoice", primaryInv.id);
          const hasLegacyPartPaid =
            sortedLocs.some((l) => String(l.inv.status || "").toLowerCase().includes("part-paid")) ||
            existingTr.length > 0;
          if (!hasLegacyPartPaid) continue;

          const existingTrSum = round2_(existingTr.reduce((s, t) => s + (Number(t?.amount_net) || 0), 0));
          const rawTotalAmt =
            sortedLocs.length > 1
              ? round2_(sortedLocs.reduce((s, l) => s + parseMoneyLocal_(l.inv.amount), 0))
              : parseMoneyLocal_(primaryInv.amount);
          const clearedOrReducedByCredit =
            locsByJob.size === 1 &&
            Number.isFinite(Number(summary.netTotal)) &&
            Number(summary.netTotal) >= 0 &&
            rawTotalAmt > Number(summary.netTotal) + 0.05;
          const totalAmt = clearedOrReducedByCredit ? round2_(summary.netTotal) : rawTotalAmt;
          const singleProviderPayment = Array.isArray(summary.payments) && summary.payments.length === 1;
          const multiProviderPayments = Array.isArray(summary.payments) && summary.payments.length >= 2;
          const existingTrMatchesTotal = Math.abs(existingTrSum - totalAmt) <= 0.05;
          const existingTrAllPaid =
            existingTr.length >= 2 &&
            existingTr.every(
              (t) => String(t?.status || "").toLowerCase() === "paid" && t?.tranche_kind === "actual_settled"
            );
          if (
            String(primaryInv.status || "") === "Paid" &&
            sortedLocs.length === 1 &&
            Math.abs(parseMoneyLocal_(primaryInv.amount) - totalAmt) <= 0.02 &&
            existingTrAllPaid &&
            existingTrMatchesTotal &&
            !singleProviderPayment &&
            !multiProviderPayments
          ) {
            continue;
          }
          const totalRech =
            sortedLocs.length > 1
              ? round2_(sortedLocs.reduce((s, l) => s + parseMoneyLocal_(l.inv.of_which_recharged), 0))
              : parseMoneyLocal_(primaryInv.of_which_recharged);
          if (sortedLocs.length > 1 || clearedOrReducedByCredit) {
            primaryInv.amount = totalAmt;
            if (totalRech > 0) primaryInv.of_which_recharged = Math.min(totalAmt, totalRech);
            clearInvoiceAmountFormulas_(primaryInv);
            if (sortedLocs.length > 1) {
              const affectedOffs = new Set();
              for (const sib of sortedLocs.slice(1)) {
                affectedOffs.add(Number(sib.inv.row_offset) || 0);
                repo.removeInvoice(sib.job.id, sib.inv.id);
              }
              if (affectedOffs.size > 0) {
                compactJobRowInvoiceSlotsOnRepo_(repo, sortedLocs[0].job.id, affectedOffs);
              }
            }
          }
          primaryInv.status = "Paid";
          const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
          const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
          const jobVatYes = /^yes|true|1|y$/i.test(String(sortedLocs[0].job?.vat_applicable ?? ""));
          const invVatYes =
            primaryInv.vat_applicable !== undefined && primaryInv.vat_applicable !== null && String(primaryInv.vat_applicable).trim() !== ""
              ? /^yes|true|1|y$/i.test(String(primaryInv.vat_applicable))
              : jobVatYes;
          const rawInvGross = Number(summary.grossTotal) || totalAmt;
          const estFullNet = invVatYes ? rawInvGross / (1 + effVatRate) : rawInvGross;
          const shareRatio =
            sortedLocs.length === 1 && estFullNet > 0.01 && Math.abs(totalAmt - estFullNet) > 0.05 && totalAmt < estFullNet
              ? totalAmt / estFullNet
              : 1;
          const scaledGross = shareRatio !== 1 ? Math.round(rawInvGross * shareRatio * 100) / 100 : rawInvGross;
          const fallbackPaidDateYmd = summary.paidDate ? normalizePaymentDateYmd(summary.paidDate) : "";
          const scaledCashPayments = (summary.payments || [])
            .map((p) => ({
              externalPaymentId: p.paymentId || "",
              date: p.date ? normalizePaymentDateYmd(p.date) : "",
              amount: shareRatio !== 1 ? Math.round((Number(p.amount) || 0) * shareRatio * 100) / 100 : round2_(Number(p.amount) || 0),
            }))
            .filter((p) => p.amount > 0.005);
          const cashPaidSumGross = round2_(scaledCashPayments.reduce((s, p) => s + p.amount, 0));
          const unreducedCreditOffsetGross =
            !clearedOrReducedByCredit &&
            scaledCashPayments.length > 0 &&
            scaledGross - cashPaidSumGross > 0.05
              ? round2_(scaledGross - cashPaidSumGross)
              : 0;
          const singleCashYm = scaledCashPayments.length === 1 ? scaledCashPayments[0]?.date?.slice(0, 7) || "" : "";
          const creditYm = fallbackPaidDateYmd ? fallbackPaidDateYmd.slice(0, 7) : "";
          const splitSingleCashAndCreditAcrossMonths =
            scaledCashPayments.length === 1 &&
            unreducedCreditOffsetGross > 0.05 &&
            Boolean(singleCashYm && creditYm && singleCashYm !== creditYm);
          const effectivePaidDate =
            !splitSingleCashAndCreditAcrossMonths &&
            singleProviderPayment &&
            summary.payments[0]?.date
              ? summary.payments[0].date
              : summary.paidDate;
          const sendD = parseDateAny_(primaryInv.send_date);
          if (effectivePaidDate && sendD) {
            const finalDays = Math.max(0, Number(calculateDaysBetween_(sendD, effectivePaidDate)) || 0);
            primaryInv.days_to_pay = finalDays;
            clearInvoiceDaysToPayFormulas_(primaryInv);
          }
          repo.syncInvoiceRawCells(primaryInv);
          repo.upsertInvoice(primaryInv);

          // Retain >= 2 settled payment tranches so multi-month cashflow history stays exact
          // (including standalone AR credit-note offsets across months); clear redundant single-tranche
          // or same-month credit-cleared rows when paid in a single lump sum.
          if (multiProviderPayments || splitSingleCashAndCreditAcrossMonths) {
            const paymentsForCompile = unreducedCreditOffsetGross > 0.05
              ? [
                  ...scaledCashPayments,
                  {
                    externalPaymentId: "credit_note_offset",
                    date: fallbackPaidDateYmd || scaledCashPayments[scaledCashPayments.length - 1]?.date || "",
                    amount: unreducedCreditOffsetGross,
                    notes: "Credit note offset",
                  },
                ]
              : scaledCashPayments;
            const compiledPaid = compileAccountingPaymentsToTranches({
              parentNetAmount: totalAmt,
              parentGrossAmount: scaledGross,
              parentRecharged: totalRech,
              vatRate: effVatRate,
              vatApplicable: invVatYes,
              payments: paymentsForCompile,
              amountPaidGross: scaledGross,
              amountDueGross: 0,
              fallbackPaidDateYmd,
            });
            repo.setTranchesForParent(
              "ar_invoice",
              primaryInv.id,
              compiledPaid.tranches.map((t, idx) => ({
                domain: "ar_invoice",
                job_invoice_id: primaryInv.id,
                accounting_invoice_id: primaryInv.accounting_invoice_id || null,
                external_payment_id: t.externalPaymentId || "",
                tranche_index: idx,
                tranche_kind: "actual_settled",
                amount_net: t.amountNet,
                amount_vat: t.amountVat,
                amount_gross: t.amountGross,
                of_which_recharged: t.ofWhichRecharged,
                expected_or_paid_date: t.expectedOrPaidDate || "",
                override_payment_date: "",
                status: "paid",
                notes: t.notes || "",
              }))
            );
          } else if (existingTr.length >= 2 && !singleProviderPayment && existingTrMatchesTotal) {
            const fallbackPayYmd = fallbackPaidDateYmd || null;
            repo.setTranchesForParent(
              "ar_invoice",
              primaryInv.id,
              existingTr.map((t, idx) => ({
                ...t,
                tranche_index: idx,
                tranche_kind: "actual_settled",
                status: "paid",
                expected_or_paid_date: String(t.status || "").toLowerCase() === "paid" ? (t.expected_or_paid_date || fallbackPayYmd || "") : (fallbackPayYmd || ""),
                override_payment_date: "",
              }))
            );
          } else if (sortedLocs.length >= 2 && !singleProviderPayment && !clearedOrReducedByCredit) {
            const fallbackPayYmd = fallbackPaidDateYmd || null;
            repo.setTranchesForParent(
              "ar_invoice",
              primaryInv.id,
              sortedLocs.map((loc, idx) => {
                const isBal = String(loc.inv.status || "").toLowerCase().includes("balance");
                const mSend = parseDateAny_(loc.inv.send_date || primaryInv.send_date);
                const mDtp = Number.isFinite(Number(loc.inv.days_to_pay)) ? Math.max(0, Number(loc.inv.days_to_pay)) : 0;
                const legDate = isBal && fallbackPayYmd
                  ? fallbackPayYmd
                  : mSend
                    ? normalizePaymentDateYmd(new Date(mSend.getTime() + mDtp * 86400000))
                    : fallbackPayYmd;
                const net = round2_(parseMoneyLocal_(loc.inv.amount));
                const vat = invVatYes ? round2_(net * effVatRate) : 0;
                return {
                  domain: "ar_invoice",
                  job_invoice_id: primaryInv.id,
                  accounting_invoice_id: primaryInv.accounting_invoice_id || null,
                  external_payment_id: "",
                  tranche_index: idx,
                  tranche_kind: "actual_settled",
                  amount_net: net,
                  amount_vat: vat,
                  amount_gross: round2_(net + vat),
                  of_which_recharged: round2_(parseMoneyLocal_(loc.inv.of_which_recharged)),
                  expected_or_paid_date: legDate || "",
                  override_payment_date: "",
                  status: "paid",
                  notes: isBal ? "Final balance paid" : `Part payment ${idx + 1}`,
                };
              })
            );
          } else if (existingTr.length > 0) {
            repo.setTranchesForParent("ar_invoice", primaryInv.id, []);
          }
          repo.markJobTabDirty("Confirmed");
          updatedAnyModern = true;
        }
        if (updatedAnyModern) {
          updateCount++;
          logs.push(`[Confirmed] Resolved fully-paid Invoice ${summary.formattedRef} to Paid.`);
        }
        continue;
      }

      const balanceLocs = locs.filter((l) => String(l.inv.status || "").toLowerCase().includes("balance"));
      const anyPartPaid = locs.some((l) => String(l.inv.status || "").toLowerCase().includes("part-paid"));
      if (balanceLocs.length === 0 && !anyPartPaid) continue;

      let updatedAny = false;
      for (const bLoc of balanceLocs) {
        const isFixedRet = isFixedRetainerJob_(repo, bLoc.job);
        if (isFixedRet && (Number(bLoc.inv.row_offset) || 0) === 0) {
          repo.removeInvoice(bLoc.job.id, bLoc.inv.id);
          repo.markJobTabDirty("Confirmed");
          updatedAny = true;
          logs.push(`[Confirmed] Cleaned misplaced balance slot on Fixed Retainer Parent for ${summary.formattedRef}`);
          continue;
        }
        let bDirty = false;
        if (String(bLoc.inv.status || "") !== "Paid") {
          bLoc.inv.status = "Paid";
          bDirty = true;
        }
        const sendD = parseDateAny_(bLoc.inv.send_date || locs[0]?.inv?.send_date);
        if (summary.paidDate && sendD) {
          const finalDays = Math.max(0, Number(calculateDaysBetween_(sendD, summary.paidDate)) || 0);
          if (parseInt(bLoc.inv.days_to_pay, 10) !== finalDays) {
            bLoc.inv.days_to_pay = finalDays;
            clearInvoiceDaysToPayFormulas_(bLoc.inv);
            bDirty = true;
          }
        }
        if (bDirty) {
          repo.syncInvoiceRawCells(bLoc.inv);
          repo.upsertInvoice(bLoc.inv);
          repo.markJobTabDirty("Confirmed");
          updatedAny = true;
        }
      }

      const nonBalLocs = locs.filter((l) => !String(l.inv.status || "").toLowerCase().includes("balance"));
      const latestLoc =
        nonBalLocs.length > 0
          ? [...nonBalLocs].sort(
              (a, b) =>
                (Number(b.inv.row_offset) || 0) - (Number(a.inv.row_offset) || 0) ||
                (Number(b.inv.slot_index) || 0) - (Number(a.inv.slot_index) || 0) ||
                (Number(b.inv.slot_order) || 0) - (Number(a.inv.slot_order) || 0)
            )[0]
          : null;

      for (const nLoc of nonBalLocs) {
        let nDirty = false;
        if (String(nLoc.inv.status || "") !== "Paid") {
          nLoc.inv.status = "Paid";
          nDirty = true;
        }
        if (balanceLocs.length === 0 && summary.paidDate && latestLoc && nLoc.inv.id === latestLoc.inv.id) {
          const sendD = parseDateAny_(nLoc.inv.send_date);
          if (sendD) {
            const finalDays = Math.max(0, Number(calculateDaysBetween_(sendD, summary.paidDate)) || 0);
            if (parseInt(nLoc.inv.days_to_pay, 10) !== finalDays) {
              nLoc.inv.days_to_pay = finalDays;
              clearInvoiceDaysToPayFormulas_(nLoc.inv);
              nDirty = true;
            }
          }
        }
        if (nDirty) {
          repo.syncInvoiceRawCells(nLoc.inv);
          repo.upsertInvoice(nLoc.inv);
          repo.markJobTabDirty("Confirmed");
          updatedAny = true;
        }
      }

      if (updatedAny) {
        updateCount++;
        logs.push(`[Confirmed] Resolved fully-paid Invoice ${summary.formattedRef} to Paid.`);
      }
    }
  }

  return { count: updateCount, logs };
}

export function maybeRenameJobClientOnRepo_(repo, job, srcClient, invClientByRef, changeDetails = null) {
  if (!repo || !job || !srcClient || job.customer_name === srcClient) return false;
  const jobInvs = repo.getInvoicesForJob(job.id);
  const distinctInvClients = new Set();
  for (const ji of jobInvs) {
    const rNorm = normalizeInvoiceRef(ji.invoice_ref);
    if (rNorm && !isPlaceholderInvoice_(rNorm) && invClientByRef.has(rNorm)) {
      distinctInvClients.add(normalizeClientMatchText_(invClientByRef.get(rNorm)));
    }
  }
  if (distinctInvClients.size > 1) return false;

  const oldClient = job.customer_name;
  job.customer_name = srcClient;
  repo.syncJobRawScalars(job, { customer_name: srcClient });
  const childCount = Number(job.sheet_child_row_count) || 0;
  if (childCount > 0) {
    syncProjectChildRowExtraFields(job, childCount, { syncClientFromPrev: oldClient });
  }
  const jobPeriods = repo.getPeriodsForJob(job.id) || [];
  for (const p of jobPeriods) {
    if (!p.metadata) p.metadata = {};
    if (!p.metadata.childCols) p.metadata.childCols = {};
    p.customer_name = srcClient;
    p.metadata.childCols["0"] = srcClient;
    repo.upsertPeriod(p);
  }
  if (job.retainer_series_id && repo.seriesById instanceof Map) {
    const ser = repo.seriesById.get(job.retainer_series_id);
    if (ser && String(ser.series_type || "").trim().toLowerCase() === "fixed") {
      ser.customer_name = srcClient;
      repo.upsertSeries(ser);
    }
  }
  repo.upsertJob("Confirmed", job);

  const confJobs = repo.getJobs("Confirmed");
  const pIdx = confJobs.findIndex((j) => j.id === job.id);
  if (pIdx >= 0) {
    for (let sIdx = pIdx + 1; sIdx < confJobs.length; sIdx++) {
      const sib = confJobs[sIdx];
      if (!isLegacyUnmergedSiblingJob_(job, sib, { isConfTab: true, prevClientOverride: oldClient })) {
        break;
      }
      sib.customer_name = srcClient;
      repo.syncJobRawScalars(sib, { customer_name: srcClient });
      repo.upsertJob("Confirmed", sib);
    }
  }

  repo.markJobTabDirty("Confirmed");
  if (Array.isArray(changeDetails)) changeDetails.push(`Client: '${oldClient}' -> '${srcClient}'`);
  return true;
}

// ============================================================================
// 5. PUSH INV DETAILS & INVCOMP B33 SUMMARY ON REPO
// ============================================================================

function computeInvCompEvaluation_(repo, { alertGrid = undefined, keyInfoGrid = undefined, lookbackVal = undefined, autoTick = false, missingOnly = false, useExistingManualPushTicks = false } = {}) {
  const seedTabs = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const invCompSeed = (seedTabs.InvComp || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (invCompSeed.length <= 4) invCompSeed.push([]);
  while (invCompSeed[1].length <= 4) invCompSeed[1].push("");
  if (lookbackVal !== undefined && lookbackVal !== null && String(lookbackVal).trim() !== "") {
    invCompSeed[1][0] = lookbackVal;
  }
  invCompSeed[1][4] = true;

  const domainRes = evaluateRelationalInvDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    keyInfoGrid,
    invAppListSeed: seedTabs.InvAppList || [],
    invDashListSeed: seedTabs.InvDashList || [],
    invCompSeed,
    entityInputs: repo.buildComparisonEntityInputs(),
  });

  // Left section header map (up to and after first Currency column)
  const rawHeaders = invCompSeed[4] || [];
  const normHeaders = rawHeaders.map((h) => String(h ?? "").trim().replace(/\s+/g, " "));
  const firstCurrencyIdx = normHeaders.indexOf("Currency");
  const idxMap = Object.create(null);
  for (let c = 0; c < rawHeaders.length; c++) {
    const h = normHeaders[c];
    if (!h) continue;
    if (c <= firstCurrencyIdx || firstCurrencyIdx === -1) {
      if (idxMap[h] === undefined) idxMap[h] = c;
    } else if (c < 31) {
      if (idxMap[h] === undefined) idxMap[h] = c;
    }
  }

  const pushColIdx = idxMap["Push?"] !== undefined ? idxMap["Push?"] : 27;
  const rows = [];
  const dca = makeMatrixAccessor_(alertGrid);
  const settings = readDiscrepancySettingsFromAlertGrid_(alertGrid);
  const missingAct = String(dca.getCell("B39") || "").trim().toLowerCase();
  if (missingAct === "include") settings.include.push("Missing invoice?");
  else if (missingAct === "exclude") settings.exclude.push("Missing invoice?");
  const allowDupOverride = String(dca.getCell("B46") || "").trim() === "Yes";

  const flagHeaderToCompareIdx = {
    "Missing invoice?": 6,          // S
    "Client mismatch": 7,           // T
    "Inv amt mismatch?": 8,         // U
    "Sent date mismatch?": 9,       // V
    "Duplicate inv no ?": 10,       // W
    "Fully paid on mismatch?": 11,  // X
    "Status mismatch?": 12,         // Y
  };

  let dashDisc = 0;
  let appDisc = 0;

  for (let i = 0; i < (domainRes.leftBaseRows || []).length; i++) {
    const base = domainRes.leftBaseRows[i] || [];
    const cmp = domainRes.leftEvalRows?.[i]?.compareCells || [];
    // S, T, U, W -> dashDisc; V, X, Y -> appDisc
    if (cmp[6] === 1 || cmp[7] === 1 || cmp[8] === 1 || cmp[10] === 1) dashDisc++;
    if (cmp[9] === 1 || cmp[11] === 1 || cmp[12] === 1) appDisc++;

    const flags = {
      "Missing invoice?": cmp[6] === 1,
      "Client mismatch": cmp[7] === 1,
      "Inv amt mismatch?": cmp[8] === 1,
      "Sent date mismatch?": cmp[9] === 1,
      "Duplicate inv no ?": cmp[10] === 1,
      "Fully paid on mismatch?": cmp[11] === 1,
      "Status mismatch?": cmp[12] === 1,
    };

    const rawManualTick = invCompSeed[5 + i]?.[pushColIdx];
    let pushTicked = useExistingManualPushTicks
      ? rawManualTick === true || String(rawManualTick ?? "").trim().toUpperCase() === "TRUE"
      : false;
    if (autoTick) {
      let isExcluded = false;
      for (const excHeader of settings.exclude) {
        if (flags[excHeader]) {
          if (allowDupOverride && excHeader === "Inv amt mismatch?" && flags["Duplicate inv no ?"]) {
            continue;
          }
          isExcluded = true;
          break;
        }
      }
      if (!isExcluded) {
        if (missingOnly) {
          pushTicked = settings.include.includes("Missing invoice?") && flags["Missing invoice?"];
        } else {
          let shouldUpdate = settings.include.some((incHeader) => Boolean(flags[incHeader]));
          if (settings.include.includes("Inv amt mismatch?") && flags["Inv amt mismatch?"]) {
            const otherIncluded = settings.include.some((incHeader) => incHeader !== "Inv amt mismatch?" && flags[incHeader]);
            const pulseGross = parseMoneyLocal_(cmp[2]); // O: Pulse Gross
            const appGross = parseMoneyLocal_(base[2]);  // C: App Gross / Net?
            if (Math.abs(pulseGross - appGross) >= 0.05 && !otherIncluded) {
              shouldUpdate = false;
            }
          }
          pushTicked = shouldUpdate;
        }
      }
    }

    rows.push({
      rowIndex0: i,
      base,
      cmp,
      flags,
      pushTicked,
      isMissing: flags["Missing invoice?"],
      isDuplicate: flags["Duplicate inv no ?"],
      isExcluded: (() => {
        for (const excHeader of settings.exclude) {
          if (flags[excHeader]) {
            if (allowDupOverride && excHeader === "Inv amt mismatch?" && flags["Duplicate inv no ?"]) continue;
            return true;
          }
        }
        return false;
      })(),
    });
  }

  return { domainRes, invCompSeed, pushColIdx, rows, dashDisc, appDisc, settings, missingAct, allowDupOverride, flagHeaderToCompareIdx };
}

function pushMatchedInvoicesOnRepo_(repo, { alertGrid = undefined, keyInfoGrid = undefined, nowDate = new Date(), autoTick = true, missingOnly = false, useExistingManualPushTicks = false } = {}) {
  const logs = [];
  const processedInvoices = new Set();
  const processedNormKeys = new Set();
  const creditAdjustedAlerts = [];
  const creditAdjustedCarveOuts = [];
  let updatedInvoiceCount = 0;

  const dca = makeMatrixAccessor_(alertGrid);
  const ki = makeMatrixAccessor_(keyInfoGrid);
  const lookbackB32 = dca.getCell("B32");
  const missingHandlingMethod = String(dca.getCell("D39") || "None").trim();
  const rawTolerance = parseInt(dca.getCell("F39"), 10);
  const monthTolerance = !Number.isNaN(rawTolerance) && rawTolerance >= 0 ? rawTolerance : 0;
  const allowSplitMatch = String(dca.getCell("H39") || "").trim();
  const rawDefDays = parseInt(dca.getCell("B52"), 10);
  const defaultDays = !Number.isNaN(rawDefDays) && rawDefDays >= 0 ? rawDefDays : 30;
  // "Lines" ingestion mode is retired: always match whole canonical documents.
  const invoiceMethod = "Whole";
  const autoMatchDrafts = parseAutoMatchDrafts(
    repo.tenantKeyInfo?.automation_config?.invoices?.autoMatchDrafts,
    DEFAULT_AUTO_MATCH_DRAFTS
  );
  const f1Rule = String(
    repo.masterBundle?.config?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
      repo.tenantKeyInfo?.automation_config?.invoiceNumberFormatting ||
      "Full"
  ).trim();
  const displayFmtRule = String(
    repo.tenantKeyInfo?.automation_config?.invoiceNumberFormatting || ""
  ).trim();
  const invoiceMetaLookup = buildInvoiceMetaLookupFromMasterBundle_(repo.masterBundle, f1Rule, invoiceMethod);

  // Build normalized invClientByRef map (guard against overwriting client name on consolidated multi-client jobs)
  const invClientByRef = new Map();
  const acctRecByNormRef = new Map();
  for (const rec of repo.masterBundle?.accountingInvoices || []) {
    if ((rec.record_kind || "invoice") !== "invoice") continue;
    const rawNum = String(rec.invoice_number || "").replace(/^'/, "").trim();
    const refFormatted = formatInvoiceNoByRule_(rawNum, f1Rule, rec.invoice_type || "") || rawNum;
    const normRaw = normalizeInvoiceRef(rawNum);
    const normRef = normalizeInvoiceRef(refFormatted);
    const contact = String(rec.contact_name || rec.raw_row?.[1] || rec.raw_row?.[0] || "").trim();
    if (normRef && contact && !invClientByRef.has(normRef)) invClientByRef.set(normRef, contact);
    if (normRaw && contact && !invClientByRef.has(normRaw)) invClientByRef.set(normRaw, contact);
    if (normRef && !acctRecByNormRef.has(normRef)) acctRecByNormRef.set(normRef, rec);
    if (normRaw && !acctRecByNormRef.has(normRaw)) acctRecByNormRef.set(normRaw, rec);
  }

  // Heal user-entered or legacy `-1`..`-99` suffixed slots before InvComp evaluation
  // so they canonicalize in place without duplicating into open PLACE-INV placeholders.
  const allAcctInvsForHeal = repo.masterBundle?.accountingInvoices || [];
  if (allAcctInvsForHeal.length > 0) {
    for (const job of repo.confirmedJobs) {
      for (const inv of repo.getInvoicesForJob(job.id)) {
        const rawRef = String(inv.invoice_ref || "").replace(/^['#]+/, "").trim();
        if (!rawRef || isPlaceholderInvoice_(rawRef)) continue;
        const sufM = /^(.+)-([1-9]\d?)$/.exec(rawRef);
        if (!sufM) continue;
        const fullNorm = normalizeInvoiceRef(rawRef);
        if (acctRecByNormRef.has(fullNorm)) continue;
        let matchedRec = acctRecByNormRef.get(normalizeInvoiceRef(sufM[1])) || null;
        if (!matchedRec && displayFmtRule && displayFmtRule.toLowerCase() !== "full") {
          matchedRec =
            resolveCanonicalInvoiceMatch(rawRef, allAcctInvsForHeal, {
              displayRule: displayFmtRule,
              hintClient: job.customer_name || "",
              hintAmount: inv.amount,
              hintSendDate: inv.send_date,
            })?.record || null;
        }
        if (!matchedRec) continue;
        const canonNo = String(matchedRec.invoice_number || "").replace(/^'/, "").trim();
        if (!canonNo) continue;
        const ord = parseInt(sufM[2], 10);
        let healDirty = false;
        if (inv.invoice_ref !== canonNo) {
          inv.invoice_ref = canonNo;
          healDirty = true;
        }
        if (matchedRec.id && inv.accounting_invoice_id !== matchedRec.id) {
          inv.accounting_invoice_id = matchedRec.id;
          healDirty = true;
        }
        if (extractJobInvoiceLineIds(inv).length === 0) {
          let rawItems = matchedRec.line_items;
          if (typeof rawItems === "string" && rawItems.trim()) {
            try { rawItems = JSON.parse(rawItems); } catch { rawItems = []; }
          }
          const nzLines = getNonZeroLineItems_(Array.isArray(rawItems) ? rawItems : []);
          if (ord >= 1 && ord <= nzLines.length && nzLines[ord - 1]?.lineId) {
            applyJobInvoiceLineIdsToMemory(inv, [nzLines[ord - 1].lineId]);
            healDirty = true;
          }
        }
        if (healDirty) {
          repo.syncInvoiceRawCells(inv);
          repo.upsertInvoice(inv);
          repo.markJobTabDirty("Confirmed");
        }
      }
    }
  }

  const invEval = computeInvCompEvaluation_(repo, {
    alertGrid,
    keyInfoGrid,
    lookbackVal: lookbackB32,
    autoTick,
    missingOnly,
    useExistingManualPushTicks,
  });

  // Build Confirmed projection & location index (normalized InvRef + accounting_invoice_id + display fallback)
  const buildLocMaps = () => {
    const map = new Map();
    const byAcctId = new Map();
    for (const job of repo.confirmedJobs) {
      for (const inv of repo.getInvoicesForJob(job.id)) {
        const norm = normalizeInvoiceRef(inv.invoice_ref);
        if (!norm || isPlaceholderInvoice_(norm)) continue;
        if (!map.has(norm)) map.set(norm, []);
        map.get(norm).push({ job, inv });
        const locSufM = /^(.+)-([1-9]\d?)$/.exec(String(inv.invoice_ref || "").replace(/^['#]+/, "").trim());
        if (locSufM && !acctRecByNormRef.has(norm)) {
          const baseNorm = normalizeInvoiceRef(locSufM[1]);
          if (baseNorm) {
            if (!map.has(baseNorm)) map.set(baseNorm, []);
            map.get(baseNorm).push({ job, inv });
          }
        }
        if (inv.accounting_invoice_id) {
          if (!byAcctId.has(inv.accounting_invoice_id)) byAcctId.set(inv.accounting_invoice_id, []);
          byAcctId.get(inv.accounting_invoice_id).push({ job, inv });
        }
      }
    }
    return { map, byAcctId };
  };
  let { map: locMap, byAcctId: locByAcctId } = buildLocMaps();

  const buildCandidateJobsForSplit_ = () => {
    const cands = [];
    for (const job of repo.confirmedJobs) {
      const syntheticParentRow = 2 + cands.length * 1000;
      const invs = repo.getInvoicesForJob(job.id);
      const isRet = isFixedRetainerJob_(repo, job);
      const isVarRet = Boolean(getVarRetainerTagFromJob_(job).meta);
      const feeRev = round2_(parseMoneyLocal_(job.revenue));
      const rechExp = round2_(parseMoneyLocal_(job.recharged_expenses));
      const totalBillable = round2_(feeRev + rechExp);
      let realInvoiced = 0;
      const nonRealSlots = [];
      let maxOff = Math.max(0, Number(job.sheet_child_row_count) || 0);
      const occupiedKeys = new Set();

      for (const inv of invs) {
        const off = Math.max(0, Number(inv.row_offset) || 0);
        const sIdx = Math.max(0, Math.min(2, Number(inv.slot_index) || 0));
        if (off > maxOff) maxOff = off;
        const ref = String(inv.invoice_ref || "").trim();
        const amt = round2_(parseMoneyLocal_(inv.amount));
        const isPh = !ref || isPlaceholderInvoice_(ref);
        if (isPh) {
          if (amt > 0 || ref) {
            nonRealSlots.push({
              sheetRow: syntheticParentRow + off,
              rowOffset: off,
              slotNum: sIdx + 1,
              amt,
              amount: amt,
              ofWhichRechgd: round2_(parseMoneyLocal_(inv.of_which_recharged)),
              isManualPlaceholder: !ref || /manual-inv/i.test(ref),
            });
          }
          occupiedKeys.add(`${off}:${sIdx}`);
        } else {
          realInvoiced = round2_(realInvoiced + amt);
          occupiedKeys.add(`${off}:${sIdx}`);
        }
      }

      // First completely free slot (or overflow next offset slot 0)
      // Fixed schedule retainers store billing periods on child rows (`row_offset >= 1`)
      const startOff = isRet && !isVarRet && maxOff >= 1 ? 1 : 0;
      let firstAvailSlot = null;
      for (let off = startOff; off <= maxOff + 1 && !firstAvailSlot; off++) {
        for (let sIdx = 0; sIdx < 3; sIdx++) {
          if (!occupiedKeys.has(`${off}:${sIdx}`)) {
            firstAvailSlot = {
              sheetRow: syntheticParentRow + off,
              rowOffset: off,
              slotNum: sIdx + 1,
              amt: 0,
              amount: 0,
              ofWhichRechgd: 0,
              isManualPlaceholder: false,
            };
            break;
          }
        }
      }

      cands.push({
        parentRowNum: syntheticParentRow,
        jobUuid: job.id,
        jobRef: job,
        client: String(job.customer_name || "").trim(),
        jobName: String(job.job_name || "").trim(),
        projectCode: String(job.project_code || "").trim(),
        revenueNum: totalBillable,
        feeRevenueNum: feeRev,
        uninvoicedRevenue: Math.max(0, round2_(totalBillable - realInvoiced)),
        isRetainer: isRet || isVarRet,
        isVariableRetainer: isVarRet,
        nonRealSlots,
        firstAvailSlot,
      });
    }
    return cands;
  };

  const homeCurrency = String(repo.tenantKeyInfo?.primary_currency || ki.getCell("B17") || "GBP")
    .trim()
    .toUpperCase();

  let hadClearedManualTicks = false;
  for (const item of invEval.rows) {
    if (!item.pushTicked) continue;
    if (
      useExistingManualPushTicks &&
      Array.isArray(invEval.invCompSeed?.[5 + item.rowIndex0]) &&
      invEval.pushColIdx >= 0
    ) {
      invEval.invCompSeed[5 + item.rowIndex0][invEval.pushColIdx] = false;
      hadClearedManualTicks = true;
    }
    const base = item.base;
    const srcClient = String(base[0] ?? "").trim();
    const srcJob = String(base[1] ?? "").trim();
    const srcNet = parseMoneyLocal_(base[3]);
    const srcVat = parseMoneyLocal_(base[4]);
    const srcInvNo = String(base[5] ?? "").trim();
    const srcSentDate = parseDateAny_(base[6]);
    const srcPaidDate = parseDateAny_(base[8]);
    const srcStatus = String(base[9] ?? "").trim();
    const srcCurrency = String(base[10] ?? homeCurrency).trim().toUpperCase();
    const isForeign = Boolean(srcCurrency && homeCurrency && srcCurrency !== homeCurrency);
    const normInvNo = normalizeInvoiceRef(srcInvNo);
    if (!normInvNo || processedNormKeys.has(normInvNo)) continue;

    // Resolve lineItems metadata if present in lookup
    const metaEntry =
      invoiceMetaLookup?.find?.(srcInvNo, {
        sentDate: srcSentDate,
        subTotal: srcNet,
        client: srcClient,
      }) || null;
    const invoiceData = {
      client: srcClient,
      job: srcJob,
      totalExclVat: srcNet,
      vatIncluded: srcVat,
      amount: srcNet,
      netAmount: srcNet,
      vatAmount: srcVat,
      invoiceNo: srcInvNo,
      sentDate: srcSentDate,
      fullyPaidOn: srcPaidDate,
      paidDate: srcPaidDate,
      status: srcStatus,
      currency: srcCurrency,
      isForeign,
      lineItems: metaEntry?.lineItems || [],
      rechargedAmount: metaEntry?.rechargedAmount || 0,
      rawStatus: metaEntry?.rawStatus || "",
    };

    const matchedAcctRec =
      acctRecByNormRef.get(normInvNo) ||
      (metaEntry?.externalId
        ? (repo?.masterBundle?.accountingInvoices || []).find(
            (r) => r && String(r.external_id || "").trim() === String(metaEntry.externalId).trim()
          ) || null
        : null);
    const canonicalRef = String(matchedAcctRec?.invoice_number || metaEntry?.invoiceNumber || srcInvNo)
      .replace(/^'/, "")
      .trim();

    let existingLocs =
      (matchedAcctRec?.id && locByAcctId.get(matchedAcctRec.id)) ||
      locMap.get(normInvNo) ||
      locMap.get(normalizeInvoiceRef(canonicalRef)) ||
      [];
    if (existingLocs.length === 0 && displayFmtRule && displayFmtRule.toLowerCase() !== "full") {
      const altNorm = normalizeInvoiceRef(formatInvoiceNoByRule_(canonicalRef, displayFmtRule, metaEntry?.invoiceType || ""));
      if (altNorm && locMap.has(altNorm)) {
        existingLocs = locMap.get(altNorm);
      }
    }
    const isCreditNoteItem = Boolean(
      srcNet < -0.005 ||
      metaEntry?.isCreditNote ||
      /^(?:ACCRECCREDIT|CREDITMEMO)$/i.test(String(metaEntry?.invoiceType || "")) ||
      /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(canonicalRef)
    );

    if (item.isMissing || existingLocs.length === 0) {
      // Credit notes require explicit user choice (reduce job revenue vs credit & re-invoice); never auto-create negative-revenue jobs.
      if (isCreditNoteItem) {
        logs.push(`[Confirmed] Skipped auto-placing credit note ${canonicalRef} (${srcNet}): requires manual review.`);
        continue;
      }
      // Missing invoice handling (Look for slot / Create new job / Look then create)
      if (missingHandlingMethod === "None") continue;
      if (existingLocs.length > 0) continue; // Already matched in an earlier pass of this run

      let matched = null;
      let multiJobGuardBlocked = false;
      const nonZeroLines = getNonZeroLineItems_(invoiceData.lineItems);
      const sentStrForMatch = srcSentDate ? formatShortDateLocal_(srcSentDate) : "";
      const matchTodayYmd = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
      const fallbackAcctOv = matchedAcctRec
        ? extractAccountingInvoiceOverrideMeta(matchedAcctRec, getFallbackAccountingOverridesMap(repo?.tenantKeyInfo))
        : null;
      const applyResolvedTimingToSlot_ = (inv, paidDaysVal) => {
        const prevMeta = extractJobInvoiceTimingMeta(inv);
        const effOvDate = prevMeta.overridePaymentDate || fallbackAcctOv?.overridePaymentDate || "";
        const effOvNote = prevMeta.overrideNote || fallbackAcctOv?.overrideNote || "";
        const effOvStatus = prevMeta.overrideStatus || fallbackAcctOv?.overrideStatus || "";
        const resolvedMatch = resolveInvoicePaymentDates({
          status: srcStatus,
          isCreditNote: false,
          sendDateYmd: normalizePaymentDateYmd(srcSentDate || matchedAcctRec?.issue_date),
          termsDueDateYmd: prevMeta.termsDueDate,
          termsDays: prevMeta.termsDaysToPay,
          acctDueDateYmd: matchedAcctRec?.due_date || "",
          acctPaidDateYmd: srcPaidDate ? normalizePaymentDateYmd(srcPaidDate) : "",
          defaultDaysToPay: defaultDays,
          expectedPaymentDateMode: resolveExpectedPaymentDateMode(repo?.tenantKeyInfo || repo?.keyInfoExtra || {}),
          customerStat: repo?.customerPaymentStats ? lookupCustomerPaymentStat(repo.customerPaymentStats, srcClient || "") : null,
          overridePaymentDateYmd: effOvDate,
          overrideNote: effOvNote,
          overrideStatus: effOvStatus,
          todayYmd: matchTodayYmd,
          stalePushDays: DEFAULT_STALE_PUSH_DAYS,
          rollPastDueToFuture: true,
          existingDaysToPay: inv.days_to_pay,
        });
        if (paidDaysVal !== null) {
          inv.days_to_pay = paidDaysVal;
          clearInvoiceDaysToPayFormulas_(inv);
        } else {
          inv.days_to_pay = resolvedMatch.effectiveDaysToPay;
          clearInvoiceDaysToPayFormulas_(inv);
        }
        inv.terms_due_date = resolvedMatch.termsDueDateYmd;
        inv.terms_days_to_pay = resolvedMatch.termsDaysToPay;
        inv.predicted_payment_date = resolvedMatch.predictedPaymentDateYmd;
        inv.predicted_days_to_pay = resolvedMatch.predictedDaysToPay;
        inv.override_payment_date = resolvedMatch.overridePaymentDateYmd;
        inv.override_note = resolvedMatch.overrideNote;
        inv.override_status = resolvedMatch.overrideStatus;
        inv.payment_date_source = paidDaysVal !== null ? "actual" : resolvedMatch.paymentDateSource;
        if (!inv.field_notes || typeof inv.field_notes !== "object") inv.field_notes = {};
        inv.field_notes._paymentTiming = {
          termsDueDate: inv.terms_due_date,
          termsDaysToPay: inv.terms_days_to_pay,
          predictedPaymentDate: inv.predicted_payment_date,
          predictedDaysToPay: inv.predicted_days_to_pay,
          overridePaymentDate: inv.override_payment_date,
          overrideNote: inv.override_note,
          overrideStatus: inv.override_status,
          overrideSetBy: prevMeta.overrideSetBy || fallbackAcctOv?.overrideSetBy || "",
          overrideSetAt: prevMeta.overrideSetAt || fallbackAcctOv?.overrideSetAt || null,
          paymentDateSource: inv.payment_date_source,
        };
      };

      if (missingHandlingMethod === "Look for slot" || missingHandlingMethod === "Look then create") {
        const proj = buildConfirmedSlotProjection_(repo);
        const knownCodesMap = collectKnownProjectCodes_(proj.data, proj.headerMap);
        const consolidatedClientsMap = buildConsolidatedClientsMap_(
          proj.data,
          proj.headerMap,
          normalizeClientMatchText_,
          isPlaceholderInvoice_,
          normalizeInvoiceRef
        );
        let invLevelGuardBlocked = false;
        if (nonZeroLines.length >= 2) {
          const mg = evaluateMultiJobLineGuard_({
            invoiceData,
            confirmedData: proj.data,
            headerMap: proj.headerMap,
            knownCodesMap,
            invoiceMethod,
            sourceAmountPence: Math.round(srcNet * 100),
            scoreClientMatchFn: scoreClientMatch_,
            normalizeTextFn: normalizeClientMatchText_,
          });
          if (mg?.blocked) {
            invLevelGuardBlocked = true;
            multiJobGuardBlocked = true;
          }
        }
        const slotDiag = { candidateGuardReasons: [] };
        const slotRes = findSlotWithTolerance_(
          invoiceData,
          proj.data,
          proj.headerMap,
          monthTolerance,
          allowSplitMatch,
          homeCurrency,
          proj.confirmedTabAdapter,
          {
            invoiceMethod,
            autoMatchDrafts,
            knownCodesMap,
            consolidatedClientsMap,
            diagnostics: slotDiag,
          }
        );
        if (!slotRes && (slotDiag.invoiceGuardBlocked || slotDiag.candidateGuardBlocked)) {
          multiJobGuardBlocked = true;
        }
        if (slotRes && slotRes.row > 1) {
          const m = proj.rowMeta[slotRes.row - 1];
          if (m?.job) {
            matched = {
              job: m.job,
              rowOffset: m.rowOffset,
              slotIdx: (slotRes.invSection || 1) - 1,
              matchType: slotRes.matchType || "Full",
              updateRevenueTo: slotRes.updateRevenueTo,
              creditAdjustedMeta: slotRes.creditAdjustedMeta || null,
              matchedExclRecharged: Boolean(slotRes.matchedExclRecharged),
            };
          }
        }

        // Unattended high-confidence multi-job auto-split in Whole mode
        if (!matched && nonZeroLines.length >= 2) {
          const candidateJobs = buildCandidateJobsForSplit_();
          const candById = new Map(candidateJobs.map((c) => [c.jobUuid, c]));
          const splitRec = buildTriageSplitInvoiceRecommendation_({
            invoiceRef: canonicalRef,
            invoiceClient: srcClient,
            invoiceAmount: srcNet,
            sentDate: sentStrForMatch,
            daysToPay: defaultDays,
            invoiceStatus: srcStatus,
            lineItems: invoiceData.lineItems,
            candidateJobs,
            pipelineJobs: [],
            invoiceMethod: "Whole",
            scoreClientMatchFn: scoreClientMatch_,
            normalizeTextFn: normalizeClientMatchText_,
          });
          const isDraftDoc =
            srcStatus.toLowerCase() === "draft" ||
            String(invoiceData.rawStatus || "").trim().toUpperCase() === "DRAFT";
          const draftAllowed = !isDraftDoc || autoMatchDrafts !== "No";
          const strongDraftMatch =
            !isDraftDoc ||
            autoMatchDrafts === "Yes" ||
            (splitRec?.splitAllocations || []).every(
              (a) =>
                scoreClientMatch_(srcClient, a.clientName).score >= 85 &&
                (a.matchedBy === "project_code" || a.matchedBy === "job_name_and_slot")
            );
          const strongAllocations = (splitRec?.splitAllocations || []).filter(
            (a) => a.matchedBy === "project_code" || a.matchedBy === "job_name_and_slot" || a.matchedBy === "job_name"
          );
          const slotOnlyCount = (splitRec?.splitAllocations || []).filter((a) => a.matchedBy === "slot_amount").length;
          const corroborated =
            Boolean(splitRec) &&
            (slotOnlyCount === 0 || (slotOnlyCount === 1 && strongAllocations.length >= 1));

          const eligibleForAutoSplit =
            Boolean(splitRec) &&
            splitRec.isFullSplit &&
            splitRec.unmatchedLines.length === 0 &&
            splitRec.splitAllocations.length >= 2 &&
            Math.abs(splitRec.allocatedTotal - srcNet) <= 0.05 &&
            draftAllowed &&
            strongDraftMatch &&
            corroborated;

          if (eligibleForAutoSplit) {
            const paidDays =
              srcStatus.toLowerCase() === "paid" && srcSentDate && srcPaidDate
                ? Math.max(0, Number(calculateDaysBetween_(srcSentDate, srcPaidDate)) || 0)
                : null;
            for (const alloc of splitRec.splitAllocations) {
              const cand = candById.get(alloc.jobUuid);
              if (!cand?.jobRef) continue;
              const targetJob = cand.jobRef;
              const allocOff = Math.max(0, (Number(alloc.targetRowNum) || cand.parentRowNum) - cand.parentRowNum);
              const allocSlotIdx = Math.max(0, Math.min(2, (Number(alloc.slotNum) || 1) - 1));
              maybeRenameJobClientOnRepo_(repo, targetJob, srcClient, invClientByRef);
              upsertSlotInvoiceOnJob_(repo, targetJob, allocOff, allocSlotIdx, (inv) => {
                const targetAmt = round2_(alloc.amount);
                if (Math.abs(parseMoneyLocal_(inv.amount) - targetAmt) > 0.005) {
                  inv.amount = targetAmt;
                  clearInvoiceAmountFormulas_(inv);
                }
                inv.invoice_ref = canonicalRef;
                inv.send_date = sentStrForMatch;
                clearInvoiceSendDateFormulas_(inv);
                if (Math.abs(Number(alloc.ofWhichRechgd) || 0) > 0.005) {
                  inv.of_which_recharged = round2_(alloc.ofWhichRechgd);
                }
                if (matchedAcctRec?.id) inv.accounting_invoice_id = matchedAcctRec.id;
                applyJobInvoiceLineIdsToMemory(inv, Array.isArray(alloc.lineIds) ? alloc.lineIds : []);
                applyResolvedTimingToSlot_(inv, paidDays);
                inv.status = srcStatus;
              });
            }
            ({ map: locMap, byAcctId: locByAcctId } = buildLocMaps());
            updatedInvoiceCount++;
            processedNormKeys.add(normInvNo);
            processedNormKeys.add(normalizeInvoiceRef(canonicalRef));
            processedInvoices.add(canonicalRef);
            logs.push(
              `[Confirmed] Auto-split invoice ${canonicalRef} across ${splitRec.splitAllocations.length} jobs: ${splitRec.splitAllocations.map((a) => `${a.jobName} (£${round2_(a.amount).toFixed(2)})`).join(", ")}`
            );
            continue;
          }
          if (multiJobGuardBlocked) {
            const reasonSuffix =
              !invLevelGuardBlocked && slotDiag.candidateGuardReasons.length > 0
                ? ` (${slotDiag.candidateGuardReasons.join(", ")})`
                : "";
            logs.push(
              `[Confirmed] Held multi-job invoice ${canonicalRef} (£${srcNet.toFixed(2)}) in Triage: incomplete or ambiguous line split${reasonSuffix}.`
            );
            continue;
          }
        }
      }

      if (matched) {
        const { job, rowOffset, slotIdx, matchType, updateRevenueTo, creditAdjustedMeta, matchedExclRecharged } = matched;
        const sentStr = srcSentDate ? formatShortDateLocal_(srcSentDate) : "";
        const paidDays =
          srcStatus.toLowerCase() === "paid" && srcSentDate && srcPaidDate
            ? Math.max(0, Number(calculateDaysBetween_(srcSentDate, srcPaidDate)) || 0)
            : null;
        const allLineIds = nonZeroLines.map((l) => l.lineId).filter(Boolean);

        maybeRenameJobClientOnRepo_(repo, job, srcClient, invClientByRef);

        const placedInv = upsertSlotInvoiceOnJob_(repo, job, rowOffset, slotIdx, (inv) => {
          const wasPlaceholder = !inv.invoice_ref || isPlaceholderInvoice_(inv.invoice_ref);
          const targetAmt = round2_(srcNet);
          if (Math.abs(parseMoneyLocal_(inv.amount) - targetAmt) > 0.005) {
            inv.amount = targetAmt;
            clearInvoiceAmountFormulas_(inv);
          }
          inv.invoice_ref = canonicalRef;
          inv.send_date = sentStr;
          clearInvoiceSendDateFormulas_(inv);
          if ((wasPlaceholder || matchedExclRecharged) && (Number(invoiceData.rechargedAmount) || 0) > 0.005) {
            inv.of_which_recharged = round2_(invoiceData.rechargedAmount);
            if (inv.field_formulas && typeof inv.field_formulas === "object") {
              delete inv.field_formulas.of_which_recharged;
            }
            if (inv.custom_formulas && typeof inv.custom_formulas === "object") {
              delete inv.custom_formulas["5"];
            }
          }
          if (matchedAcctRec?.id) inv.accounting_invoice_id = matchedAcctRec.id;
          if (allLineIds.length > 0) applyJobInvoiceLineIdsToMemory(inv, allLineIds);
          applyResolvedTimingToSlot_(inv, paidDays);
          inv.status = srcStatus;
        });

        const rechargedLogSuffix = applyRechargedExpensesUpdateOnRepo_(repo, {
          job, canonicalRef, invoiceData, matchedExclRecharged, matchType, parseMoneyLocal_, round2_, logs,
        });

        if (matchType === "RetainerCreditAdjusted") {
          const caRes = applyCreditAdjustedRetainerMatchOnRepo_(repo, { job, rowOffset, inv: placedInv, creditAdjustedMeta, canonicalRef, sentStr, srcStatus, nowDate });
          if (caRes.alertItem) creditAdjustedAlerts.push(caRes.alertItem);
          if (caRes.postCommitCarveOut) creditAdjustedCarveOuts.push(caRes.postCommitCarveOut);
          if (caRes.logLine) logs.push(caRes.logLine);
        } else if (matchType === "VariableRetainerAuto" && Number.isFinite(updateRevenueTo) && updateRevenueTo > 0) {
          const hasRevFormula = Boolean(String(job.field_formulas?.revenue || job.custom_formulas?.["32"] || "").trim());
          if (!hasRevFormula) {
            job.revenue = round2_(updateRevenueTo);
            repo.syncJobRawScalars(job, { revenue: job.revenue });
            repo.upsertJob("Confirmed", job);
          } else {
            logs.push(`[Confirmed] Variable Retainer Invoice ${canonicalRef}: Skipped updating Revenue because formula is present.`);
          }
        }

        ({ map: locMap, byAcctId: locByAcctId } = buildLocMaps());
        updatedInvoiceCount++;
        processedNormKeys.add(normInvNo);
        processedNormKeys.add(normalizeInvoiceRef(canonicalRef));
        processedInvoices.add(canonicalRef);
        logs.push(
          `[Confirmed] Matched Missing Invoice ${canonicalRef} (${matchType}): ${job.customer_name} | ${job.job_name}, RowOffset ${rowOffset}, Slot ${slotIdx + 1}${rechargedLogSuffix}`
        );
      } else if (missingHandlingMethod === "Create new job" || missingHandlingMethod === "Look then create") {
        // Create new Confirmed job for unmatched accounting invoice
        const sentStr = srcSentDate ? formatShortDateLocal_(srcSentDate) : formatShortDateLocal_(nowDate);
        const anchorDate = srcSentDate || nowDate;
        const startStr = formatShortDateLocal_(new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1));
        const endStr = formatShortDateLocal_(new Date(anchorDate.getFullYear(), anchorDate.getMonth() + 1, 0));
        const rechAmt = round2_(Number(invoiceData.rechargedAmount) || 0);
        const jobNetRev = rechAmt > 0.005 ? round2_(srcNet - rechAmt) : round2_(srcNet);
        const newJobId = repo.newUuid();
        const newJob = {
          id: newJobId,
          client_id: repo.clientId,
          client_name: repo.clientName,
          tab_type: "confirmed",
          retainer_series_id: null,
          retainer_period_ym: "",
          sort_order: repo.confirmedJobs.length,
          sheet_row_num: null,
          sheet_child_row_count: 0,
          customer_name: srcClient,
          job_name: srcJob || `Invoice ${srcInvNo}`,
          project_code: "",
          lead_owner: "",
          date_confirmed: sentStr,
          lead_source: "",
          job_type: "Project",
          product_line: "",
          vat_applicable: Math.abs(srcVat) > 0.01 ? "Yes" : "No",
          revenue: jobNetRev,
          direct_costs: 0,
          recharged_expenses: rechAmt > 0.005 ? rechAmt : 0,
          start_date: startStr,
          end_date: endStr,
          no_end_date: false,
          likelihood_pct: null,
          copied_to_confirmed: "",
          is_job_costing: false,
          uneven_split: "",
          raw_scalars: {},
          extra_fields: {},
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
          semantic_formulas: {},
        };
        repo.syncJobRawScalars(newJob, {
          customer_name: newJob.customer_name,
          job_name: newJob.job_name,
          revenue: newJob.revenue,
          date_confirmed: sentStr,
          start_date: startStr,
          end_date: endStr,
          vat_applicable: newJob.vat_applicable,
        });
        repo.upsertJob("Confirmed", newJob);

        let daysVal = null;
        if (srcStatus.toLowerCase() === "paid" && srcSentDate && srcPaidDate) {
          daysVal = Math.max(0, Number(calculateDaysBetween_(srcSentDate, srcPaidDate)) || 0);
        }
        upsertSlotInvoiceOnJob_(repo, newJob, 0, 0, (inv) => {
          inv.amount = round2_(srcNet);
          inv.invoice_ref = canonicalRef;
          inv.send_date = sentStr;
          inv.of_which_recharged = rechAmt > 0.005 ? rechAmt : 0;
          inv.status = srcStatus;
          if (matchedAcctRec?.id) inv.accounting_invoice_id = matchedAcctRec.id;
          const allLineIds = getNonZeroLineItems_(invoiceData.lineItems).map((l) => l.lineId).filter(Boolean);
          if (allLineIds.length > 0) applyJobInvoiceLineIdsToMemory(inv, allLineIds);
          applyResolvedTimingToSlot_(inv, daysVal);
        });

        ({ map: locMap, byAcctId: locByAcctId } = buildLocMaps());
        updatedInvoiceCount++;
        processedNormKeys.add(normInvNo);
        processedNormKeys.add(normalizeInvoiceRef(canonicalRef));
        processedInvoices.add(canonicalRef);
        logs.push(`[Confirmed] Created New Job for Unmatched Invoice ${canonicalRef}: ${newJob.customer_name} | ${newJob.job_name}`);
      }
      continue;
    }

    // Existing invoice(s) update
    const invIgnoredSet = new Set((invEval.settings?.ignore || []).map((h) => String(h || "").trim().toLowerCase()));
    const isInvIgnored = (hdr) => Boolean(autoTick && invIgnoredSet.has(String(hdr || "").trim().toLowerCase()));

    const isSplitOrPartPaid =
      existingLocs.length > 1 ||
      existingLocs.some((l) => String(l.inv.status || "").toLowerCase().includes("part-paid"));
    const primaryLoc = isSplitOrPartPaid ? existingLocs[0] : existingLocs[existingLocs.length - 1];
    let anyChanged = false;
    const changeDetails = [];

    if (item.flags["Client mismatch"] && !isInvIgnored("Client mismatch")) {
      if (maybeRenameJobClientOnRepo_(repo, primaryLoc.job, srcClient, invClientByRef, changeDetails)) {
        anyChanged = true;
      }
    }

    // Line-owned deterministic amount sync for disjoint multi-job split invoices
    const lineOwnedTotalsByInvId = new Map();
    if (
      isSplitOrPartPaid &&
      existingLocs.length > 1 &&
      item.flags["Inv amt mismatch?"] &&
      !isInvIgnored("Inv amt mismatch?") &&
      existingLocs.every((l) => !String(l.inv.status || "").toLowerCase().includes("part-paid"))
    ) {
      const nonZeroAcctLines = getNonZeroLineItems_(invoiceData.lineItems);
      const acctLineById = new Map();
      for (const li of nonZeroAcctLines) {
        if (li.lineId) acctLineById.set(li.lineId, li);
      }
      const seenOwnedIds = new Set();
      let allDisjointAndCovered = nonZeroAcctLines.length > 0 && acctLineById.size === nonZeroAcctLines.length;
      if (allDisjointAndCovered) {
        for (const l of existingLocs) {
          const ids = extractJobInvoiceLineIds(l.inv);
          if (ids.length === 0) {
            allDisjointAndCovered = false;
            break;
          }
          for (const id of ids) {
            if (seenOwnedIds.has(id) || !acctLineById.has(id)) {
              allDisjointAndCovered = false;
              break;
            }
            seenOwnedIds.add(id);
          }
          if (!allDisjointAndCovered) break;
        }
      }
      if (allDisjointAndCovered && seenOwnedIds.size === acctLineById.size) {
        const rawLineSum = nonZeroAcctLines.reduce((s, li) => s + li.amount, 0);
        const fxScale = Math.abs(rawLineSum) > 0.005 ? srcNet / rawLineSum : 1;
        for (const l of existingLocs) {
          const ids = extractJobInvoiceLineIds(l.inv);
          let slotNet = 0;
          let slotRech = 0;
          for (const id of ids) {
            const li = acctLineById.get(id);
            slotNet += li.amount * fxScale;
            if (li.isRecharged) slotRech += li.amount * fxScale;
          }
          lineOwnedTotalsByInvId.set(l.inv.id, {
            amount: round2_(slotNet),
            ofWhichRechgd: round2_(slotRech),
          });
        }
      }
    }

    const targets = isSplitOrPartPaid ? existingLocs : [primaryLoc];
    for (const loc of targets) {
      const inv = loc.inv;
      let slotDirty = false;
      const isPartPaidSlot = String(inv.status || "").toLowerCase().includes("part-paid");

      // Backfill canonical ref & accounting_invoice_id when updating matched slots
      if (canonicalRef && inv.invoice_ref !== canonicalRef) {
        inv.invoice_ref = canonicalRef;
        slotDirty = true;
      }
      if (matchedAcctRec?.id && inv.accounting_invoice_id !== matchedAcctRec.id) {
        inv.accounting_invoice_id = matchedAcctRec.id;
        slotDirty = true;
      }

      // Deterministic line-owned amount update on disjoint split invoices
      const ownedTarget = lineOwnedTotalsByInvId.get(inv.id);
      if (ownedTarget) {
        const curAmt = parseMoneyLocal_(inv.amount);
        if (Math.abs(curAmt - ownedTarget.amount) > 0.01) {
          inv.amount = ownedTarget.amount;
          clearInvoiceAmountFormulas_(inv);
          slotDirty = true;
          changeDetails.push(`Line-owned Amount (${loc.job.job_name}): ${curAmt} -> ${ownedTarget.amount}`);
        }
        const curRech = parseMoneyLocal_(inv.of_which_recharged);
        if (Math.abs(curRech - ownedTarget.ofWhichRechgd) > 0.01 && (curRech > 0 || ownedTarget.ofWhichRechgd > 0)) {
          inv.of_which_recharged = ownedTarget.ofWhichRechgd;
          slotDirty = true;
        }
      } else if (!isSplitOrPartPaid && !isPartPaidSlot && !item.isDuplicate && item.flags["Inv amt mismatch?"] && !isInvIgnored("Inv amt mismatch?")) {
        const curAmt = parseMoneyLocal_(inv.amount);
        const targetAmt = round2_(srcNet);
        const amtDelta = Math.abs(curAmt - targetAmt);
        if (amtDelta > 0.01) {
          const isFixedRetainerChild = Number(inv.row_offset) > 0 && isFixedRetainerJob_(repo, loc.job);
          const feeBudget = isFixedRetainerChild ? round2_(parseMoneyLocal_(loc.job.revenue)) : 0;
          const nonZeroAcctLines = getNonZeroLineItems_(invoiceData.lineItems);
          const ownedLineIds = extractJobInvoiceLineIds(inv);
          const hasNewlyAddedAcctLine =
            ownedLineIds.length > 0 &&
            nonZeroAcctLines.some((li) => li.lineId && !ownedLineIds.includes(li.lineId));
          const mixedAnalysis =
            isFixedRetainerChild && feeBudget > 0 && targetAmt > feeBudget + 1.0
              ? analyzeRetainerInvoiceMixedLines_(invoiceData.lineItems, feeBudget)
              : null;

          if (autoTick && hasNewlyAddedAcctLine) {
            logs.push(
              `[Confirmed] Held expanded invoice ${canonicalRef} on ${loc.job.customer_name} | ${loc.job.job_name}: new accounting line(s) added (£${curAmt.toFixed(2)} -> £${targetAmt.toFixed(2)}); split in Triage.`
            );
          } else if (autoTick && mixedAnalysis?.isMixedRetainerInvoice) {
            logs.push(
              `[Confirmed] Held mixed retainer invoice ${canonicalRef} on ${loc.job.customer_name} | ${loc.job.job_name}: £${targetAmt.toFixed(2)} splits into £${mixedAnalysis.retainerTotal.toFixed(2)} retainer + £${mixedAnalysis.extraTotal.toFixed(2)} extra; split in Triage.`
            );
          } else if (autoTick && amtDelta >= 0.05) {
            // Do not piggyback a >= £0.05 amount overwrite onto another flag update during automated sync
          } else {
            inv.amount = targetAmt;
            clearInvoiceAmountFormulas_(inv);
            slotDirty = true;
            changeDetails.push(`Amount: ${curAmt} -> ${targetAmt}`);
          }
        }
      }

      if (item.flags["Sent date mismatch?"] && !isInvIgnored("Sent date mismatch?") && srcSentDate) {
        const nextSent = formatShortDateLocal_(srcSentDate);
        if (inv.send_date !== nextSent) {
          const oldSent = inv.send_date;
          const oldSentDate = parseDateAny_(oldSent);
          const isFixedRetainerChild =
            Number(inv.row_offset) > 0 &&
            String(loc.job?.job_type || "").toLowerCase().includes("retainer") &&
            !/\bvariable\b/i.test(String(loc.job?.job_type || ""));
          const shiftDays = oldSentDate ? Number(calculateDaysBetween_(oldSentDate, srcSentDate)) || 0 : 0;
          inv.send_date = nextSent;
          clearInvoiceSendDateFormulas_(inv);
          slotDirty = true;
          changeDetails.push(`SendDate: ${oldSent} -> ${nextSent}`);
          if (isFixedRetainerChild && oldSentDate && Math.abs(shiftDays) >= 25) {
            const pCode = loc.job?.project_code ? ` [${loc.job.project_code}]` : "";
            logs.push(
              `[Retainer Date Shift] Invoice ${srcInvNo} on ${loc.job.customer_name} | ${loc.job.job_name}${pCode} (RowOffset ${inv.row_offset}): send date shifted by ${shiftDays} days (${oldSent} -> ${nextSent}) to match accounting.`
            );
          }
        }
      }

      if (item.flags["Status mismatch?"] && !isInvIgnored("Status mismatch?") && srcStatus) {
        const curStat = String(inv.status || "").trim();
        const isPartPaidKeepingSent = isPartPaidSlot && srcStatus.toLowerCase() === "sent";
        if (!isPartPaidKeepingSent && curStat !== srcStatus) {
          inv.status = srcStatus;
          slotDirty = true;
          changeDetails.push(`Status: '${curStat}' -> '${srcStatus}'`);
        }
      }

      if (!isInvIgnored("Fully paid on mismatch?") && (item.flags["Fully paid on mismatch?"] || srcStatus.toLowerCase() === "paid") && srcPaidDate) {
        const curStat = String(inv.status || "").toLowerCase();
        if (curStat === "paid" || srcStatus.toLowerCase() === "paid") {
          const effSend = parseDateAny_(inv.send_date) || srcSentDate;
          if (effSend) {
            const nextDays = Math.max(0, Number(calculateDaysBetween_(effSend, srcPaidDate)) || 0);
            if (parseInt(inv.days_to_pay, 10) !== nextDays && !(isSplitOrPartPaid && curStat.includes("part-paid"))) {
              const oldDays = inv.days_to_pay;
              inv.days_to_pay = nextDays;
              clearInvoiceDaysToPayFormulas_(inv);
              slotDirty = true;
              changeDetails.push(`DaysToPay: ${oldDays} -> ${nextDays}`);
            }
          }
        }
      }

      if (slotDirty) {
        repo.syncInvoiceRawCells(inv);
        repo.upsertInvoice(inv);
        repo.markJobTabDirty("Confirmed");
        anyChanged = true;
      }
    }

    if (anyChanged) {
      updatedInvoiceCount++;
      processedNormKeys.add(normInvNo);
      processedInvoices.add(srcInvNo);
      logs.push(
        `[Confirmed] Updated Invoice ${srcInvNo}: ${primaryLoc.job.customer_name} | ${primaryLoc.job.job_name}${changeDetails.length ? " - " + changeDetails.join(", ") : ""}`
      );
    }
  }

  return {
    count: updatedInvoiceCount,
    processedInvoices: Array.from(processedInvoices),
    logs,
    dashDisc: invEval.dashDisc,
    appDisc: invEval.appDisc,
    invCompSeed: invEval.invCompSeed,
    hadClearedManualTicks,
    creditAdjustedAlerts,
    creditAdjustedCarveOuts,
  };
}

// ============================================================================
// 6. EXPORTED STAGE 3B PURE-ENTITY DIRECT ENTRYPOINTS
// ============================================================================

async function resolveContextAndGrids_(ctx) {
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: false,
    includeMasterTables: ["invoices"],
  });
  if (repo?.clientId) {
    repo.keyInfoExtra = repo.tenantKeyInfo?.key_info_extra || {};
    try {
      const sb = getSupabaseAdmin();
      if (sb) {
        repo.customerPaymentStats = await loadClientCustomerPaymentStats(sb, { clientId: repo.clientId });
      }
    } catch {
      repo.customerPaymentStats = null;
    }
  }
  return resolvePureAutomatorConfig(repo, { domain: "invoices" });
}

async function reconcileCommissionsAfterInvoiceRun_(
  ctx,
  { dryRun = false, evalOnly = false, forceRecalcIfNoRepoDiff = false } = {}
) {
  if (evalOnly || !ctx?.clientId) {
    return { transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }
  try {
    const commRes = await reconcileClientInvoiceCommissionTriggers({
      clientId: ctx.clientId,
      clientName: ctx.clientName || "",
      dryRun,
    });
    if (!dryRun && (commRes.dirtyDomains?.length > 0 || (forceRecalcIfNoRepoDiff && commRes.transitionedCount > 0))) {
      await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
      await recalculateClientPureRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName || "",
        persist: true,
      }).catch((e) => {
        console.warn(`[Pure 3B] Post-commission recalc warning (${ctx.clientName}):`, e?.message || e);
      });
      const effectiveBridgeOff =
        String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off" ||
        Boolean(ctx?._suppressBridgeOutbound);
      if (!effectiveBridgeOff && commRes.dirtyDomains?.length > 0) {
        const bridgeTabs = [];
        if (commRes.dirtyDomains.includes("salaries")) bridgeTabs.push("Salaries");
        if (commRes.dirtyDomains.includes("outgoings")) bridgeTabs.push("Outgoings", "OutgNotes");
        if (commRes.dirtyDomains.includes("cash")) bridgeTabs.push("Cash");
        if (bridgeTabs.length > 0) {
          scheduleOutboundSheetBridgeSync(ctx.clientName, bridgeTabs);
        }
      }
    }
    return commRes;
  } catch (err) {
    console.warn(`[Pure 3B] Non-fatal commission trigger reconciliation warning (${ctx?.clientName || ""}):`, err?.message || err);
    return { transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }
}

export async function runPurePushInvDetailsDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, alertGrid } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "invoices" })
    : await resolveContextAndGrids_(ctx);

  const res = pushMatchedInvoicesOnRepo_(repo, {
    alertGrid,
    keyInfoGrid,
    nowDate,
    autoTick: false,
    useExistingManualPushTicks: true,
  });
  if (!repoOverride) {
    await repo.commit({
      comparisonDomains: ["inv", "dir", "crm"],
      masterConfigGridPatches:
        !dryRun && res.hadClearedManualTicks && res.invCompSeed ? { InvComp: res.invCompSeed } : null,
      dryRun,
    });
    await finalizeCreditAdjustedRetainerMatchesPostCommit_({ ctx, creditAdjustedAlerts: res.creditAdjustedAlerts, creditAdjustedCarveOuts: res.creditAdjustedCarveOuts, dryRun });
    const commRes = await reconcileCommissionsAfterInvoiceRun_(ctx, { dryRun });
    if (commRes.logs?.length > 0) res.logs.push(...commRes.logs);
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "invoices", "retainers", "salaries", "outgoings", "cash", "views"]).catch(() => {});
    }
  }
  return { count: res.count, processedInvoices: res.processedInvoices, logs: res.logs };
}

export async function runPureUpdatePartPaidInvoicesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "invoices" })
    : await resolveContextAndGrids_(ctx);

  const res = processPartPaidInvoicesOnRepo_(repo, { keyInfoGrid, nowDate });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["inv", "dir", "crm"], dryRun });
    const commRes = await reconcileCommissionsAfterInvoiceRun_(ctx, { dryRun });
    if (commRes.logs?.length > 0) res.logs.push(...commRes.logs);
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "invoices", "retainers", "salaries", "outgoings", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureRollForwardUnsentStaleInvoicesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, stalePushDays } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "invoices" })
    : await resolveContextAndGrids_(ctx);

  const res = updateStaleUnsentInvoicesOnRepo_(repo, { keyInfoGrid, nowDate, pushDays: stalePushDays });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["inv", "dir", "crm"], dryRun });
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "invoices", "retainers", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureRollForwardOverdueInvoicesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, alertGrid, stalePushDays } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "invoices" })
    : await resolveContextAndGrids_(ctx);

  const res = updateOverdueInvoicesOnRepo_(repo, { alertGrid, keyInfoGrid, nowDate, pushDays: stalePushDays, enforceGate: false });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["inv", "dir", "crm"], dryRun });
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "invoices", "retainers", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export function detectCollapsedRepoInvoiceInputs_(
  repo,
  { checkConfirmed = true, checkPipeline = false, clientName = "" } = {}
) {
  const reportCollapse = (tabName, reason) => {
    import("../systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: clientName || repo?.clientName || "",
          subsystem: "invoice_inputs",
          tabName,
          reason,
        })
      )
      .catch(() => {});
    return { collapsed: true, reason };
  };

  const checkLists = [];
  if (checkConfirmed) checkLists.push([repo?.confirmedJobs || [], "Confirmed"]);
  if (checkPipeline) checkLists.push([repo?.pipelineJobs || [], "Pipeline"]);

  for (const [jobs, tabName] of checkLists) {
    const collapsedRefs = [];
    for (const job of jobs) {
      const hasIdentity =
        String(job?.customer_name ?? "").trim() !== "" ||
        String(job?.job_name ?? "").trim() !== "";
      if (!hasIdentity) continue;

      const agRaw = job?.revenue ?? job?.total_value ?? job?.raw_scalars?.["32"];
      const agForm = String(
        job?.field_formulas?.revenue || job?.field_formulas?.total_value || job?.custom_formulas?.["32"] || ""
      ).trim();
      const ifZeroMatch = /^=\s*IF\s*\(\s*\$?I\$?(\d+)\s*=\s*(?:0|""|'')\s*,\s*""\s*,/i.exec(agForm);
      const directIMatch = /^=\s*\$?I\$?(\d+)\s*$/i.exec(agForm);
      const refRow = ifZeroMatch ? Number(ifZeroMatch[1]) : directIMatch ? Number(directIMatch[1]) : 0;
      const colINum = Number(job?.raw_scalars?.["8"] ?? 0);
      const isExpectedBlankAg =
        agForm.startsWith("=") &&
        !isSheetErrorToken_(agRaw) &&
        refRow > 0 &&
        (!job?.sheet_row_num || Number(job.sheet_row_num) === refRow) &&
        Number.isFinite(colINum) &&
        Math.abs(colINum) <= 0.01;

      if (
        isSheetErrorToken_(job?.revenue) ||
        isSheetErrorToken_(job?.total_value) ||
        isSheetErrorToken_(job?.raw_scalars?.["32"]) ||
        (agForm.startsWith("=") &&
          (agRaw === "" || agRaw === null || agRaw === undefined) &&
          !isExpectedBlankAg)
      ) {
        collapsedRefs.push(job?.sheet_row_num || job?.project_code || job?.job_code || job?.job_name || "job");
        continue;
      }

      const agNum = Number(agRaw);
      if (!Number.isFinite(agNum) || agNum <= 0.05) continue;

      const invs =
        typeof repo?.getInvoicesForJob === "function"
          ? repo.getInvoicesForJob(job.id)
          : repo?.invoicesByJobId?.get(job.id) || [];
      const jobPeriods =
        typeof repo?.getPeriodsForJob === "function"
          ? repo.getPeriodsForJob(job.id)
          : repo?.retainerPeriodsByJobId?.get(job.id) || [];
      const periodById = new Map();
      const periodByOffset = new Map();
      for (const p of jobPeriods || []) {
        if (p?.id) periodById.set(p.id, p);
        const pOff = Number(p?.metadata?.sourceRowOffset);
        if (Number.isInteger(pOff) && pOff >= 1) periodByOffset.set(pOff, p);
      }
      for (const inv of invs) {
        const slotForm = String(
          inv?.field_formulas?.amount || inv?.custom_formulas?.["0"] || inv?.custom_formulas?.amount || ""
        ).trim();
        if (!slotForm.startsWith("=") || slotForm.includes("!") || !/\$?AG\$?\d+/i.test(slotForm)) continue;
        const amtRaw = inv?.amount;
        const amtNum = Number(amtRaw);
        if (
          amtRaw === "" ||
          amtRaw === null ||
          amtRaw === undefined ||
          isSheetErrorToken_(amtRaw) ||
          !Number.isFinite(amtNum) ||
          Math.abs(amtNum) <= 0.01
        ) {
          const linkedP =
            (inv?.retainer_period_id && periodById.get(inv.retainer_period_id)) ||
            periodByOffset.get(Number(inv?.row_offset) || 0) ||
            null;
          const isIntentionalZeroPeriod = Boolean(
            linkedP &&
              !isSheetErrorToken_(amtRaw) &&
              (String(linkedP.period_status || linkedP.metadata?._lifecycle?.periodStatus || "").toLowerCase() === "paused" ||
                ((linkedP.metadata?.unifiedPeriodAnchor === true || linkedP.metadata?.revenueOverridden === true) &&
                  Math.abs(Number(linkedP.revenue) || 0) <= 0.01))
          );
          if (isIntentionalZeroPeriod) continue;
          collapsedRefs.push(job?.sheet_row_num || job?.project_code || job?.job_code || job?.job_name || "job");
          break;
        }
      }
    }
    if (collapsedRefs.length > 0) {
      return reportCollapse(
        tabName,
        `Error: ${tabName} invoice formula/AG cell(s) collapsed to blank/0/error (jobs/rows: ${collapsedRefs.slice(0, 15).join(", ")}).`
      );
    }
  }
  return { collapsed: false, reason: "" };
}

export async function runPureRetainerAuditDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, alertGrid } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "invoices" })
    : await resolveContextAndGrids_(ctx);

  const preRetGuard = detectCollapsedRepoInvoiceInputs_(repo, {
    checkConfirmed: true,
    checkPipeline: false,
    clientName: ctx?.clientName || "",
  });
  if (preRetGuard.collapsed) {
    return {
      count: 0,
      logs: [preRetGuard.reason],
      flagAlertSheet: false,
      hasError: true,
      error: preRetGuard.reason,
    };
  }

  const res = auditRetainerInvoicesOnRepo_(repo, { alertGrid, keyInfoGrid, nowDate });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["inv", "dir", "crm"], dryRun });
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "invoices", "retainers", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureAuditInvoiceGapsDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, alertGrid, stalePushDays } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "invoices" })
    : await resolveContextAndGrids_(ctx);

  const preGapGuard = detectCollapsedRepoInvoiceInputs_(repo, {
    checkConfirmed: true,
    checkPipeline: true,
    clientName: ctx?.clientName || "",
  });
  if (preGapGuard.collapsed) {
    return {
      count: 0,
      logs: [preGapGuard.reason],
      hasError: true,
      error: preGapGuard.reason,
    };
  }

  const res = auditInvoiceGapsOnRepo(repo, { alertGrid, keyInfoGrid, nowDate, pushDays: stalePushDays });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["inv", "dir", "crm"], dryRun });
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "invoices", "retainers", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureInvoiceSequenceDirect(
  ctx,
  {
    sheets = null,
    dryRun = false,
    userEmail = "System",
    onProgress = null,
    nowDate = new Date(),
    repoOverride = null,
    skipPull = false,
    evalOnly = false,
    forceUnlock = false,
  } = {}
) {
  const progress = async (msg) => {
    if (typeof onProgress === "function") {
      await Promise.resolve(onProgress({ phase: "invoice", message: msg })).catch(() => {});
    }
  };

  const effectiveDryRun = Boolean(dryRun || evalOnly);
  let invLockHeld = false;
  let invLockToken = "";
  if (!effectiveDryRun && ctx?.clientId) {
    let lockErrMsg = "";
    let lockRes = null;
    try {
      lockRes = await acquireSequenceLock(ctx, "invoice", nowDate, { force: Boolean(forceUnlock) });
    } catch (lockErr) {
      lockErrMsg = lockErr?.message || String(lockErr);
    }
    if (!lockRes || lockRes.ok === false) {
      const reason = lockRes?.alreadyLocked
        ? "The invoice automation sequence is already running for this client."
        : `Unable to acquire invoice sequence lock${lockErrMsg ? `: ${lockErrMsg}` : lockRes?.reason ? `: ${lockRes.reason}` : "."}`;
      return { handled: true, success: false, skippedLocked: true, alreadyLocked: Boolean(lockRes?.alreadyLocked), message: reason, logs: [`Skipped: ${reason}`] };
    }
    invLockHeld = true;
    invLockToken = lockRes.lockToken || "";
  }
  let invPullResult = skipPull || repoOverride ? null : { newInvoices: [], updatedInvoices: [], unchangedCount: 0, totalFetched: 0 };
  let pullConnErr = "";
  if (!skipPull && !repoOverride) {
    await progress("Pulling latest accounting invoices...");
    try {
      const pullRes = await pullNativeAccountingInvoices(ctx, {
        persistToDb: !effectiveDryRun,
        skipComparisonRecompute: true,
      });
      if (pullRes?.success) {
        const totalFetched = Number(pullRes.rowsCount) || 0;
        const unchangedCount = Math.max(0, totalFetched - (pullRes.newInvoices?.length || 0) - (pullRes.updatedInvoices?.length || 0));
        invPullResult = { newInvoices: pullRes.newInvoices || [], updatedInvoices: pullRes.updatedInvoices || [], unchangedCount, totalFetched };
      } else {
        pullConnErr = pullRes?.lastError || "Invoice pull returned unsuccessful status.";
        console.warn(`[Pure 3B] pullNativeAccountingInvoices failed for ${ctx.clientName}:`, pullConnErr);
      }
    } catch (pullErr) {
      pullConnErr = pullErr?.message || String(pullErr);
      console.warn(`[Pure 3B] pullNativeAccountingInvoices warning for ${ctx.clientName}:`, pullConnErr);
    }
  }
  let repo;
  try {
    repo = repoOverride || (await loadPureAutomatorRepo(ctx, { includeConfirmed: true, includePipeline: true, includeOutgoings: false, includeMasterTables: ["invoices"] }));
  } catch (loadErr) {
    if (invLockHeld) await releaseSequenceLock(ctx, "invoice", nowDate, { lockToken: invLockToken }).catch(() => {});
    throw loadErr;
  }
  const { keyInfoGrid, alertGrid, stalePushDays: staleInvoicePushDays } = resolvePureAutomatorConfig(repo, { domain: "invoices" });
  const dca = makeMatrixAccessor_(alertGrid);
  dca.setCell("B4", "YES");
  dca.setCell("C4", nowDate);

  const logs = [];
  let updateCount = 0;
  let hasInvErrors = false;
  let firstError = "";
  let msg = "Run OK";
  const processedAll = new Set();
  const invStats = { updated: 0, dashDisc: 0, appDisc: 0, logs: [], processedInvoices: [] };
  let b33InvCompSeed = null;
  let seqCreditAdjustedAlerts = [];
  let seqCreditAdjustedCarveOuts = [];

  try {
    const seqGuard = detectCollapsedRepoInvoiceInputs_(repo, {
      checkConfirmed: true,
      checkPipeline: true,
      clientName: ctx?.clientName || "",
    });
    if (seqGuard.collapsed) {
      throw new Error(seqGuard.reason);
    }

    // Step 2: Retainer Audit
    if (String(dca.getCell("B48")).trim() === "Yes") {
      await progress("Auditing retainer schedules...");
      const retRes = auditRetainerInvoicesOnRepo_(repo, { alertGrid, keyInfoGrid, nowDate });
      const rCount = retRes.count || 0;
      updateCount += rCount;
      dca.setCell("AQ2", rCount > 0 ? "Yes" : "No");
      if (rCount > 0) {
        msg += ` | Ret: ${rCount}`;
        if (retRes.logs.length > 0) logs.push(`[Retainers] Action taken on ${rCount} retainer job(s):\n` + retRes.logs.join("\n"));
      }
    } else {
      dca.setCell("AQ2", "No");
    }

    // Step 3: Invoice Gap Audit
    await progress("Auditing invoice gaps across pipeline and confirmed jobs...");
    const gapRes = auditInvoiceGapsOnRepo(repo, {
      alertGrid,
      keyInfoGrid,
      nowDate,
      pushDays: staleInvoicePushDays,
    });
    updateCount += gapRes.count;
    if (gapRes.count > 0) {
      msg += ` | Gaps: ${gapRes.count}`;
      logs.push(`Created/Adjusted ${gapRes.count} Invoice Gaps:\n` + gapRes.logs.join("\n"));
    }

    // Step 3b: Pre-match Part-Paid Invoices
    const prePartPaidRes = processPartPaidInvoicesOnRepo_(repo, { keyInfoGrid, nowDate });
    if (prePartPaidRes.count > 0) {
      updateCount += prePartPaidRes.count;
      msg += ` | Part-paid: ${prePartPaidRes.count}`;
      logs.push(`Updated ${prePartPaidRes.count} Part-Paid Invoices:\n` + prePartPaidRes.logs.join("\n"));
    }

    // Step 4: Invoice Matching
    await progress("Matching and reconciling invoices against Confirmed jobs...");
    const matchRes = pushMatchedInvoicesOnRepo_(repo, {
      alertGrid,
      keyInfoGrid,
      nowDate,
      autoTick: true,
      missingOnly: false,
    });
    invStats.updated = matchRes.count || 0;
    seqCreditAdjustedAlerts = matchRes.creditAdjustedAlerts || [];
    seqCreditAdjustedCarveOuts = matchRes.creditAdjustedCarveOuts || [];
    invStats.processedInvoices = matchRes.processedInvoices || [];
    for (const p of invStats.processedInvoices) processedAll.add(p);
    updateCount += invStats.updated;
    if (invStats.updated > 0) {
      logs.push(`Matched/Updated ${invStats.updated} Invoices from Xero:\n` + matchRes.logs.join("\n"));
    } else if (matchRes.logs?.length > 0) {
      const heldLogs = matchRes.logs.filter((l) => l.includes("Held multi-job invoice"));
      if (heldLogs.length > 0) {
        logs.push(heldLogs.join("\n"));
      }
    }

    // Step 5: Stale Unsent (ungated)
    await progress("Sweeping stale unsent and overdue invoices...");
    const staleRes = updateStaleUnsentInvoicesOnRepo_(repo, { keyInfoGrid, nowDate, pushDays: staleInvoicePushDays });
    dca.setCell("BG2", staleRes.count);
    updateCount += staleRes.count;
    if (staleRes.count > 0) {
      msg += ` | Stale: ${staleRes.count}`;
      logs.push(`Updated ${staleRes.count} Stale Invoices:\n` + staleRes.logs.join("\n"));
    }

    // Step 6: Overdue (B47 gated)
    const overdueRes = updateOverdueInvoicesOnRepo_(repo, {
      alertGrid,
      keyInfoGrid,
      nowDate,
      pushDays: staleInvoicePushDays,
      enforceGate: true,
    });
    updateCount += overdueRes.count;
    if (overdueRes.count > 0) {
      logs.push(`Updated ${overdueRes.count} Overdue Invoices:\n` + overdueRes.logs.join("\n"));
    }

    // Step 7: Post-match Part-Paid Invoices
    await progress("Processing part-paid invoices in Confirmed...");
    const postPartPaidRes = processPartPaidInvoicesOnRepo_(repo, { keyInfoGrid, nowDate });
    if (postPartPaidRes.count > 0) {
      updateCount += postPartPaidRes.count;
      msg += ` | Part-paid: ${postPartPaidRes.count}`;
      logs.push(`Updated ${postPartPaidRes.count} Part-Paid Invoices:\n` + postPartPaidRes.logs.join("\n"));
    }

    // Step 7b: Post-Match Invoice Gap Re-Audit
    let postGapConfirmedOverflow = 0;
    if (invStats.updated > 0 || prePartPaidRes.count > 0 || postPartPaidRes.count > 0) {
      await progress("Re-auditing invoice gaps to balance placeholders...");
      const postGapRes = auditInvoiceGapsOnRepo(repo, {
        alertGrid,
        keyInfoGrid,
        nowDate,
        pushDays: staleInvoicePushDays,
      });
      postGapConfirmedOverflow = postGapRes.confirmedOverflowRowsCreated || 0;
      if (postGapRes.count > 0) {
        updateCount += postGapRes.count;
        msg += ` | Re-gap: ${postGapRes.count}`;
        logs.push(`Post-Match Re-Audited ${postGapRes.count} Invoice Gaps:\n` + postGapRes.logs.join("\n"));
      }
    }

    // Step 7c: Overflow Rematch Loop (up to 3 passes when Confirmed gained overflow slots)
    if (
      postGapConfirmedOverflow > 0 &&
      String(dca.getCell("B39")).trim().toLowerCase() === "include" &&
      String(dca.getCell("D39")).trim() === "Look for slot"
    ) {
      await progress("Re-matching remaining invoices into new overflow slots...");
      for (let pass = 1; pass <= 3; pass++) {
        const overMatch = pushMatchedInvoicesOnRepo_(repo, {
          alertGrid,
          keyInfoGrid,
          nowDate,
          autoTick: true,
          missingOnly: true,
        });
        if (overMatch.count === 0) break;
        invStats.updated += overMatch.count;
        updateCount += overMatch.count;
        for (const p of overMatch.processedInvoices) processedAll.add(p);
        logs.push(`[Overflow Pass ${pass}] Matched ${overMatch.count} Invoice(s):\n` + overMatch.logs.join("\n"));

        const stO = updateStaleUnsentInvoicesOnRepo_(repo, { keyInfoGrid, nowDate, pushDays: staleInvoicePushDays });
        updateCount += stO.count;
        const ovO = updateOverdueInvoicesOnRepo_(repo, { alertGrid, keyInfoGrid, nowDate, pushDays: staleInvoicePushDays, enforceGate: true });
        updateCount += ovO.count;
        const ppO = processPartPaidInvoicesOnRepo_(repo, { keyInfoGrid, nowDate });
        updateCount += ppO.count;
        const gapO = auditInvoiceGapsOnRepo(repo, { alertGrid, keyInfoGrid, nowDate, pushDays: staleInvoicePushDays });
        updateCount += gapO.count;
        if ((gapO.confirmedOverflowRowsCreated || 0) === 0) break;
      }
    }

    // Recompute B33 summary (AF2 / AG2) directly against live repo entityInputs
    const b33Summary = computeInvCompEvaluation_(repo, {
      alertGrid,
      keyInfoGrid,
      lookbackVal: dca.getCell("B33"),
      autoTick: false,
    });
    b33InvCompSeed = b33Summary.invCompSeed;
    invStats.dashDisc = b33Summary.dashDisc;
    invStats.appDisc = b33Summary.appDisc;
    dca.setCell("AF2", invStats.dashDisc);
    dca.setCell("AG2", invStats.appDisc);
    dca.setCell("AR2", true);
  } catch (seqErr) {
    hasInvErrors = true;
    firstError = seqErr?.message || String(seqErr);
    logs.push(`Error: Pure Invoice Sequence - ${firstError}`);
  }

  // Step 8: Accounting Download log prepend (verbatim GAS / e095ef97 parity)
  if (pullConnErr) {
    logs.unshift(`Error: Accounting Download - ${pullConnErr}`);
    hasInvErrors = true;
    if (!firstError) firstError = `Error: Accounting Download - ${pullConnErr}`;
  } else if (invPullResult) {
    const pullSection = [];
    const newInvs = invPullResult.newInvoices || [];
    const updatedInvs = invPullResult.updatedInvoices || [];
    if (newInvs.length > 0) {
      let text = `• New Invoices (${newInvs.length}):\n` + newInvs.slice(0, 20).map((s) => `  - ${s}`).join("\n");
      if (newInvs.length > 20) text += `\n  ...and ${newInvs.length - 20} more`;
      pullSection.push(text);
    }
    if (updatedInvs.length > 0) {
      let text = `• Updated Invoices (${updatedInvs.length}):\n` + updatedInvs.slice(0, 20).map((s) => `  - ${s}`).join("\n");
      if (updatedInvs.length > 20) text += `\n  ...and ${updatedInvs.length - 20} more`;
      pullSection.push(text);
    }
    logs.unshift(
      pullSection.length > 0
        ? `[Accounting Download]\n` + pullSection.join("\n\n")
        : `[Accounting Download]\n• No new or updated invoices.`
    );
  }

  const hadPulledInvoiceUpdates = Boolean(
    invPullResult && ((invPullResult.newInvoices?.length || 0) > 0 || (invPullResult.updatedInvoices?.length || 0) > 0)
  );
  const rawHistory = dca.getCell("BM2");
  const isSuccess = !hasInvErrors;

  let summaryText = hasInvErrors ? (firstError || "Error during run") : "No changes required.";
  let rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg, nowDate.getTime());
  dca.setCell("BM2", rolling.historyJson);
  dca.setCell("AC2", rolling.summary);
  dca.setCell("AB2", nowDate);
  dca.setCell("B4", "NO");

  if (!evalOnly) {
    let commitSummary = null;
    try {
      commitSummary = await repo.commit({
        comparisonDomains: ["inv", "dir", "crm"],
        masterConfigGridPatches: dryRun
          ? null
          : {
              ...(b33InvCompSeed ? { InvComp: b33InvCompSeed } : {}),
            },
        automationLogs: [],
        dryRun,
      });

      await finalizeCreditAdjustedRetainerMatchesPostCommit_({ ctx, creditAdjustedAlerts: seqCreditAdjustedAlerts, creditAdjustedCarveOuts: seqCreditAdjustedCarveOuts, dryRun });
      const commRes = await reconcileCommissionsAfterInvoiceRun_(ctx, {
        dryRun,
        evalOnly,
        forceRecalcIfNoRepoDiff: Boolean(!commitSummary?.hasEntityMutations && hadPulledInvoiceUpdates),
      });
      if (commRes.logs?.length > 0) {
        logs.push(...commRes.logs);
      }
      if ((commRes.transitionedCount || 0) > 0) {
        updateCount += commRes.transitionedCount;
        msg = msg === "Run OK" ? `Run OK | Comm: ${commRes.transitionedCount}` : `${msg} | Comm: ${commRes.transitionedCount}`;
      }
    } finally {
      const hasRealAdjustments = updateCount > 0 || hadPulledInvoiceUpdates;
      if (hasInvErrors) {
        msg = firstError || "Error during run";
        summaryText = hasRealAdjustments ? "Adjustments made with errors." : firstError || "Error during run";
      } else if (!hasRealAdjustments) {
        summaryText = "No changes required.";
        if (logs.length === 0) logs.push("No invoices matched, no gaps found, no dates updated.");
      } else {
        summaryText = "Adjustments made to Invoices.";
      }
      rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg, nowDate.getTime());
      dca.setCell("BM2", rolling.historyJson);
      dca.setCell("AC2", rolling.summary);

      if (!dryRun && ctx?.clientId) {
        await insertAutomationLogEntries(
          ctx,
          [
            {
              timestamp: nowDate.toISOString(),
              category: "INVOICES",
              summary: summaryText,
              details: logs.join("\n\n"),
            },
          ],
          { source: "automator" }
        ).catch(() => {});
        await persistRollingExecHistory(ctx, "invoice", rolling.historyJson, { nowDate }).catch(() => {});
        if (invLockHeld) {
          await releaseSequenceLock(ctx, "invoice", nowDate, { lockToken: invLockToken }).catch(() => { });
        }
      }
    }

    if (!dryRun) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "invoices", "retainers", "salaries", "outgoings", "cash", "views"]).catch(() => {});
      const processedArr = Array.from(processedAll);
      if (processedArr.length > 0) {
        await resolveAssignedAlertsInMemoryAndCache(null, {
          clientName: ctx.clientName,
          invoiceNos: processedArr,
          resolvedStatus: "auto_resolved",
        }).catch(() => {});
      }
      try {
        const relDisc = await loadRelationalDiscrepancies(ctx, {
          domain: "inv",
          side: "app_vs_pulse",
          onlyFlagged: true,
        }).catch(() => null);
        if (Array.isArray(relDisc?.rows)) {
          const activeInvoiceDiscrNos = new Set();
          for (const dRow of relDisc.rows) {
            const flags = dRow.discrepancy_flags || {};
            if (!Object.values(flags).some(Boolean)) continue;
            const invNo = String(dRow.app_snapshot?.invNo || dRow.app_snapshot?.invoiceNo || "").trim().replace(/^#/, "").toLowerCase();
            if (invNo) activeInvoiceDiscrNos.add(invNo);
          }
          await reconcileResolvedDiscrepancyAlertsInMemoryAndCache(null, {
            clientName: ctx.clientName,
            activeInvoiceDiscrNos,
          }).catch(() => {});
        }
      } catch (_) {}
      await invalidateClientActivityCache(ctx.clientName).catch(() => {});
    }
  }

  return {
    success: isSuccess,
    clientName: ctx.clientName,
    userEmail,
    updateCount,
    invoicesPulled: invPullResult?.totalFetched || (repo.masterBundle?.accountingInvoices || []).length,
    summary: summaryText,
    logs,
    dashDisc: invStats.dashDisc,
    appDisc: invStats.appDisc,
    hadError: hasInvErrors,
    error: firstError || "",
    dcaGrid: alertGrid,
    keyInfoGrid,
    tki: repo.tenantKeyInfo || null,
  };
}
