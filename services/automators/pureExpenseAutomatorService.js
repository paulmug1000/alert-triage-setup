/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 3C: PURE ENTITY EXPENSE AUTOMATOR
 * ============================================================================
 * Pure-relational replacements for all 6 Master Expense Automator entrypoints:
 *   - `pushMatchedDirectCostsDirect`            -> `runPurePushExpDetailsDirect`
 *   - `runManualExpenseGapScanDirect`           -> `runPureAuditAllOutgoingsGapsDirect`
 *   - `processPartPaidExpensesDirect`           -> `runPureUpdatePartPaidExpensesDirect`
 *   - `updateStaleExpensesInConfirmedDirect`    -> `runPureRollForwardStaleConfirmedExpensesDirect`
 *   - `updateOverdueExpensesInOutgoingsDirect`  -> `runPureRollForwardOverdueOutgoingsExpensesDirect`
 *   - `runNativeExpenseSequenceDirect`          -> `runPureExpenseSequenceDirect`
 *
 * Also exports `auditAllOutgoingsGapsOnRepo` so `3D` Pure CRM (`InstantConfirmed`)
 * can execute expense/outgoings gap reconciliation on the same shared `repo` UoW.
 *
 * Architectural boundaries:
 *   - Zero `NativeGridTab`, `relationalAutomatorCore`, `jobCalcsGridSynthesizer`,
 *     or `clientFormulaEngine` imports.
 *   - Operates purely on `repo.confirmedJobs`, `repo.pipelineJobs`,
 *     `repo.expensesByJobId`, `repo.outgoingItems`, `repo.contractorEntries`,
 *     `repo.nbToFindRow`, and `evaluateRelationalDirDomain` (`entityInputs`).
 * ============================================================================
 */

import { loadPureAutomatorRepo, syncProjectChildRowExtraFields } from "./relationalAutomatorRepo.js";
import { compileAccountingPaymentsToTranches } from "../../utils/paymentTranchesEngine.js";
import { isSystemManagedCommissionExpenseLabel } from "../../utils/outgoingFyVisibilityHelpers.js";
import { resolvePureAutomatorConfig } from "./pureAutomatorConfigHelpers.js";
import { acquireSequenceLock, persistRollingExecHistory, releaseSequenceLock } from "./sequenceLockService.js";
import { auditRetainerInvoicesOnRepo_, detectCollapsedRepoInvoiceInputs_ } from "./pureInvoiceAutomatorService.js";
import { buildMasterComparisonSeedGridsFromBundle, synthesizeDirectCostRow } from "../relationalMasterService.js";
import {
  evaluateRelationalDirDomain,
  loadRelationalDiscrepancies,
} from "../relationalComparisonEngine.js";
import {
  extractApPaymentRunConfig,
  extractJobExpenseOriginalReceivedDate,
  extractJobExpenseTimingMeta,
} from "../apTimingAndAllocationsSchemaStatus.js";
import {
  computeScheduledApRunDateYmd,
  hasOverrideDateLapsed,
  normalizePaymentDateYmd,
} from "../../utils/expensePaymentDateEngine.js";
import {
  classifyExpenseEntityTier,
  classifyInvoiceEntityTier,
  generateAutoPlaceholderRef,
  isFixedScheduleRetainerEntity,
  normalizeJobItemsOrder,
} from "../domain/jobItemsDomainService.js";
import { formatGasDate, serialToDate } from "../utils/sheetValueUtils.js";
import { colIdxForMonth36 } from "../calcEngine/outgoingsCalc.js";
import { pullNativeAccountingDirectCosts } from "../nativeAccountingPullService.js";
import { syncExpenseTransactionBreakdownDirect } from "../nativeOutgoingsSyncService.js";
import { invalidatePmaClientCache } from "../cacheService.js";
import { invalidateClientActivityCache } from "../activityService.js";
import { reconcileClientContractorCommissionBills } from "../commissionsService.js";
import { reconcileClientContractorCommitments } from "../contractorCommitmentsService.js";
import { isWave10DirectCostsV2Active } from "../calcEngine/wave10DirectCostsVersion.js";
import {
  computeWave10LockedContractorFromExpenses,
  resolveExpenseAutoCostCategoryForRepo,
} from "../directCostsV2JobReadWriteHelpers.js";
import {
  markClientRelationalInputsDirty,
  recalculateClientPureRelational,
} from "../calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "../clientSheetBridgeService.js";
import { insertAutomationLogEntries } from "../nativeSyncOrchestratorService.js";
import {
  reconcileResolvedDiscrepancyAlertsInMemoryAndCache,
  resolveAssignedAlertsInMemoryAndCache,
} from "../alertState.js";
import {
  parseDateSafe_,
  parseHeaderDate_,
  fmtDate_,
} from "../nativeOutgoingsSyncService.js";
import {
  parseVariableRetainerTag_,
  computeUpdatedRollingLog_,
  safeParseDays_,
  parseSplitDateVal_,
} from "../nativeInvoiceAutomatorService.js";
import {
  calculateEstDates_,
  calculateProjectSplit_,
  checkDateTolerance_,
  checkExpenseStaleNoteDateGrace_,
  getSpecificAppAmount_,
  isFuzzyMatch_,
  isPlaceholderExpenseId_,
  repairCrossMonthPlaceholderNote_,
  sanitizeOutgoingsNoteField_,
} from "../nativeExpenseAutomatorService.js";
import {
  DEFAULT_STALE_PUSH_DAYS,
  DEFAULT_STALE_ROLL_GRACE_DAYS,
  isJobCostingStyle,
  parseStalePushDays,
  resolveDirectCostPlaceholderVat,
  resolveFixedRetainerPeriodTargetDirectCosts,
  inferRetainerDirectCostVatOverride,
} from "../../utils/helpers.js";
import {
  sumRealReceivedJobExpenses,
  computeJobCostingContractorFromBills,
} from "../../utils/jobItemsHelpers.js";
import { evaluateJobSemanticFormulasInMemory } from "../sheetBridge/sheetBridgeFormulaCompiler.js";
import {
  isContractorCategoryHeader,
  isContractorHeaderByLegacySignals,
} from "../../utils/contractorCategoriesHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("services/automators/pureExpenseAutomatorService.js is server-only.");
}

const MONTHS_SHORT_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MONTHLY_COLS = Array.from({ length: 36 }, (_, m) => colIdxForMonth36(m));

function round2_(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function parseMoneyLocal_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function parseDateAnyLocal_(v) {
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
  const ukSlash = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (ukSlash) {
    const dd = Number(ukSlash[1]);
    const mm = Number(ukSlash[2]);
    let yy = Number(ukSlash[3]);
    if (yy < 100) yy += 2000;
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      return new Date(yy, mm - 1, dd);
    }
  }
  const parsed = parseDateSafe_(s);
  if (parsed && !Number.isNaN(parsed.getTime())) return parsed;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatShortDateLocal_(dateObj) {
  if (!(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return "";
  return formatGasDate(dateObj, "Europe/London", "dd-MMM-yy");
}

function formatNoteTsLocal_(nowDate = new Date()) {
  const dt = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  return formatGasDate(dt, "Europe/London", "dd-MMM HH:mm");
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
        for (let c = c1 - 1; c < c1 - 1 + nc; c++) rowOut.push(g[r]?.[c] ?? "");
        out.push(rowOut);
      }
      return out;
    },
  };
}

function readExpDiscrepancySettings_(alertGrid = []) {
  const acc = makeMatrixAccessor_(alertGrid);
  const rows = acc.getRange(111, 1, 8, 2); // A111:B118 (matches getExpenseDiscrepancySettings_)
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

function appendExpFieldNote_(exp, fieldKey, entryText) {
  if (!exp || !entryText) return;
  if (!exp.field_notes || typeof exp.field_notes !== "object") exp.field_notes = {};
  if (!exp.cell_notes || typeof exp.cell_notes !== "object") exp.cell_notes = {};
  const cellKey = fieldKey === "received_date" ? "3" : fieldKey === "days_to_pay" ? "4" : null;
  const existingField = String(exp.field_notes[fieldKey] || "").trim();
  const existingCell = cellKey ? String(exp.cell_notes[cellKey] || "").trim() : "";
  const existing = existingField || existingCell;
  const next = existing ? `${entryText}\n\n${existing}` : entryText;
  exp.field_notes[fieldKey] = next;
  if (cellKey) exp.cell_notes[cellKey] = next;
  if (fieldKey === "received_date") exp._recDateNote = next;
}

function getExpRecDateNote_(exp) {
  if (!exp) return "";
  if (exp._recDateNote) return String(exp._recDateNote);
  if (exp.field_notes && typeof exp.field_notes === "object" && exp.field_notes.received_date) {
    return String(exp.field_notes.received_date);
  }
  if (exp.cell_notes && typeof exp.cell_notes === "object") {
    return String(exp.cell_notes.received_date || exp.cell_notes["3"] || "");
  }
  return "";
}

function clearExpenseAmountFormulas_(exp) {
  if (!exp || typeof exp !== "object") return;
  if (exp.field_formulas && typeof exp.field_formulas === "object") {
    delete exp.field_formulas.amount;
  }
  if (exp.custom_formulas && typeof exp.custom_formulas === "object") {
    delete exp.custom_formulas["1"];
    delete exp.custom_formulas.amount;
  }
  if (exp.semantic_formulas && typeof exp.semantic_formulas === "object") {
    delete exp.semantic_formulas.amount;
    if (exp.semantic_formulas._exact && typeof exp.semantic_formulas._exact === "object") {
      delete exp.semantic_formulas._exact.amount;
    }
  }
}

// ============================================================================
// OUTGOINGS ITEM ACCESS HELPERS ON REPO
// ============================================================================

function getOutgoingsMonthHeaders_(repo) {
  const months = repo.bridgeFyCalendar?.months || [];
  const headerByCol = new Map();
  for (let m = 0; m < 36 && m < months.length; m++) {
    const colIdx = colIdxForMonth36(m);
    const d = serialToDate(months[m].startSerial) || parseDateAnyLocal_(`${months[m].ym}-01`);
    if (d) headerByCol.set(colIdx, d);
  }
  return headerByCol;
}

function readOutgoingNote_(repo, item, colIdx) {
  if (!item) return "";
  const ym = repo.getYmForColIdx(colIdx);
  if (ym && item.field_notes && typeof item.field_notes === "object" && item.field_notes[`ym:${ym}`]) {
    return String(item.field_notes[`ym:${ym}`]);
  }
  if (item.cell_notes && typeof item.cell_notes === "object" && item.cell_notes[String(colIdx)]) {
    return String(item.cell_notes[String(colIdx)]);
  }
  const r0 = (Number(item.sheet_row_num) || 0) - 1;
  if (r0 >= 0) {
    const outR =
      repo.nbToFindRow?.outgoings_rollups && typeof repo.nbToFindRow.outgoings_rollups === "object"
        ? repo.nbToFindRow.outgoings_rollups
        : repo.nbToFindRow?.reconciled_rollups?._outgoingsRollups || {};
    if (outR.notes && typeof outR.notes === "object" && outR.notes[`${r0}:${colIdx}`]) {
      return String(outR.notes[`${r0}:${colIdx}`]);
    }
  }
  return "";
}

function readOutgoingAmount_(repo, item, colIdx) {
  if (!item) return undefined;
  const ym = repo.getYmForColIdx(colIdx);
  const mYm = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
  if (ym && Object.prototype.hasOwnProperty.call(mYm, ym) && mYm[ym] !== "" && mYm[ym] !== null && mYm[ym] !== undefined) {
    return mYm[ym];
  }
  const mCols = item.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : {};
  if (Object.prototype.hasOwnProperty.call(mCols, String(colIdx)) && mCols[String(colIdx)] !== "" && mCols[String(colIdx)] !== null && mCols[String(colIdx)] !== undefined) {
    return mCols[String(colIdx)];
  }
  const r0 = (Number(item.sheet_row_num) || 0) - 1;
  if (r0 === 110) {
    const outR = repo.nbToFindRow?.outgoings_rollups || {};
    const v = outR.rows?.["110"]?.[String(colIdx)];
    if (v !== undefined) return v;
  }
  return undefined;
}

function writeOutgoingCell_(repo, item, colIdx, { nextNote = undefined, nextAmount = undefined } = {}) {
  if (!item) return;
  const ym = repo.getYmForColIdx(colIdx);
  if (!item.field_notes || typeof item.field_notes !== "object") item.field_notes = {};
  if (!item.cell_notes || typeof item.cell_notes !== "object") item.cell_notes = {};
  if (!item.monthly_amounts || typeof item.monthly_amounts !== "object") item.monthly_amounts = {};
  if (!item.monthly_ym_amounts || typeof item.monthly_ym_amounts !== "object") item.monthly_ym_amounts = {};

  if (nextNote !== undefined) {
    if (ym) {
      if (nextNote) item.field_notes[`ym:${ym}`] = nextNote;
      else delete item.field_notes[`ym:${ym}`];
    }
    if (nextNote) item.cell_notes[String(colIdx)] = nextNote;
    else {
      delete item.cell_notes[String(colIdx)];
      const r0 = (Number(item.sheet_row_num) || 0) - 1;
      if (r0 >= 0) {
        const outR =
          repo.nbToFindRow?.outgoings_rollups && typeof repo.nbToFindRow.outgoings_rollups === "object"
            ? repo.nbToFindRow.outgoings_rollups
            : repo.nbToFindRow?.reconciled_rollups?._outgoingsRollups || null;
        if (outR?.notes && Object.prototype.hasOwnProperty.call(outR.notes, `${r0}:${colIdx}`)) {
          delete outR.notes[`${r0}:${colIdx}`];
          if (typeof repo.markNbOutgoingsRollupsDirty === "function") {
            repo.markNbOutgoingsRollupsDirty();
          }
        }
      }
    }
  }
  if (nextAmount !== undefined) {
    item.monthly_amounts[String(colIdx)] = nextAmount;
    if (ym) item.monthly_ym_amounts[ym] = nextAmount;
  }
  repo.upsertOutgoingItem(item);
  repo.markOutgoingItemsDirty();
}

function getAllActiveOutgoingItems_(repo) {
  return [...(repo.outgoingItems || [])]
    .filter((it) => {
      if (!it || it.section === "system" || it.section === "dividend") return false;
      const rowNum = Number(it.sheet_row_num) || 0;
      if (rowNum === 112 || rowNum === 225 || rowNum === 226 || rowNum === 238) return false;
      const markerD = String(it.payment_timing || it.raw_scalars?.["3"] || "").trim().toUpperCase();
      if (markerD === "ZERO? -->") return false;
      const nameL = String(it.name || "").trim().toLowerCase();
      if (nameL === "recharged expenses (forecast)" || nameL === "recharged expenses recovery" || isSystemManagedCommissionExpenseLabel(nameL)) return false;
      return true;
    })
    .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) || (Number(a.sheet_row_num) || 0) - (Number(b.sheet_row_num) || 0));
}

function getContractorItems_(repo) {
  return getAllActiveOutgoingItems_(repo).filter(
    (it) =>
      it.section === "contractor" &&
      !isContractorCategoryHeader(it) &&
      !(!it.row_type && isContractorHeaderByLegacySignals(it))
  );
}

function getColIdxSetForItem_(repo, item, headerByCol) {
  const cols = new Set(headerByCol.keys());
  for (const ck of Object.keys(item.cell_notes || {})) {
    const c = parseInt(ck, 10);
    if (Number.isInteger(c) && headerByCol.has(c)) cols.add(c);
  }
  for (const fk of Object.keys(item.field_notes || {})) {
    if (!fk.startsWith("ym:")) continue;
    const c = repo.getColIdxForYm(fk.slice(3));
    if (c != null && headerByCol.has(c)) cols.add(c);
  }
  return [...cols].sort((a, b) => a - b);
}

// ============================================================================
// 1. AUDIT ALL OUTGOINGS & DIRECT COST GAPS ON REPO (3C + 3D InstantConfirmed)
// ============================================================================

export function auditAllOutgoingsGapsOnRepo(
  repo,
  { alertGrid = [], keyInfoGrid = [], nowDate = new Date(), pushDays = DEFAULT_STALE_PUSH_DAYS } = {}
) {
  let totalFixesCount = 0;
  let strictGapCount = 0;
  const logDetails = [];
  const touchedItemIds = new Set();

  // PART 1: OUTGOINGS ITEMS AUDIT (Contractors, Other expenses, Row 111 Making up CoS)
  {
    const today = new Date(nowDate);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const currentPayDateStr = fmtDate_(new Date(today.getFullYear(), today.getMonth(), 28));
    const adjustEstDates = (estDates) => {
      const payDateCheck = parseDateAnyLocal_(estDates.pay);
      if (payDateCheck && !Number.isNaN(payDateCheck.getTime()) && payDateCheck < currentMonthStart) {
        estDates.pay = currentPayDateStr;
      }
      return estDates;
    };

    const a112Val = parseFloat(repo.getA112Value());
    const makingUpCosDisabled = !Number.isFinite(a112Val) || a112Val === 0;
    const headerByCol = getOutgoingsMonthHeaders_(repo);
    const items = getAllActiveOutgoingItems_(repo);

    for (const item of items) {
      const isContractor = item.section === "contractor";
      if (isContractor && (isContractorCategoryHeader(item) || (!item.row_type && isContractorHeaderByLegacySignals(item)))) {
        continue;
      }
      const isMakingUpCos = item.section === "making_up_cos" || Number(item.sheet_row_num) === 111 || String(item.name || "").trim().toLowerCase().startsWith("making up cos");
      const isContractorZone = isContractor || isMakingUpCos;
      const recTiming = String(item.invoice_timing || "Curr");
      const payTiming = String(item.payment_timing || "Curr");
      const contractor = String(item.name || `Row ${item.sheet_row_num || "?"}`).trim();

      const colsToScan = getColIdxSetForItem_(repo, item, headerByCol);
      for (const c of colsToScan) {
        const headerDate = headerByCol.get(c);
        let note = readOutgoingNote_(repo, item, c);
        if (!note && !isContractorZone) continue;

        const rawCellVal = readOutgoingAmount_(repo, item, c);
        const rawStr = String(rawCellVal ?? "").trim();
        if (makingUpCosDisabled && isMakingUpCos && !note && rawStr === "") continue;

        const cellVal = parseFloat(rawCellVal);
        if (Number.isNaN(cellVal) && rawStr !== "") {
          logDetails.push(`[Outgoings] Skipped error/text cell on ${contractor}, col ${c + 1}`);
          continue;
        }
        const isZero = Number.isNaN(cellVal) || Math.abs(cellVal) < 0.001;
        const monthStr = headerDate instanceof Date ? formatGasDate(headerDate, "Europe/London", "MMM yyyy") : `Col ${c + 1}`;

        // Step 1: Cleanup Zero Values with App ID
        if (isZero && note && note.includes("{App ID:")) {
          const firstDataIdx = note.indexOf("{App ID:");
          const nextNote = firstDataIdx > 0 ? note.substring(0, firstDataIdx).trim() : "";
          writeOutgoingCell_(repo, item, c, { nextNote });
          touchedItemIds.add(item.id);
          totalFixesCount++;
          logDetails.push(`[Outgoings] Cleared Zero Value - ${monthStr}, ${contractor}`);
          continue;
        }

        // Step 1B: Regenerate cross-month copied auto-placeholders / gaps (e.g. Nov-26 note copied into Dec-26)
        if (!isZero && note && note.includes("{App ID:") && headerDate instanceof Date) {
          const crossMonthRes = repairCrossMonthPlaceholderNote_(note, {
            headerDate,
            recTiming,
            payTiming,
            contractorName: contractor,
            adjustEstDates,
          });
          if (crossMonthRes.changed) {
            note = crossMonthRes.note;
            writeOutgoingCell_(repo, item, c, { nextNote: note });
            touchedItemIds.add(item.id);
            totalFixesCount++;
            for (const rep of crossMonthRes.repairedIds) {
              logDetails.push(
                `[Outgoings] Regenerated cross-month copied placeholder - ${monthStr}, ${contractor}: ${rep.oldId} -> ${rep.newId} (Rec: ${rep.rec}, Pay: ${rep.pay})`
              );
            }
          }
        }

        // Step 2: Single Manual Gap Adjuster
        if (
          note &&
          !note.includes("{App ID: UNRECON-GAP") &&
          !note.includes("{App ID: PLACE-GAP") &&
          !note.includes("{App ID: MANUAL-GAP") &&
          !note.includes("{App ID: PLACE-COMM")
        ) {
          const manualMatches = note.match(/\{App ID: (?:PLACE-EXP|PLACE-COMMIT|MANUAL-EXP|MANUAL-ENTRY).*?\}/g);
          const realMatches = note.match(/\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|PLACE-COMMIT|PLACE-COMM|MANUAL-EXP|MANUAL-ENTRY).*?\}/g);
          if (manualMatches && manualMatches.length === 1 && (!realMatches || realMatches.length === 0)) {
            const amtMatch = note.match(/\{Amt:\s*(.*?)\}/);
            if (amtMatch && amtMatch[1]) {
              const manualAmt = parseFloat(amtMatch[1]) || 0;
              if (!isZero && Math.abs(cellVal - manualAmt) > 0.01) {
                const nextNote = note.replace(/\{Amt:\s*(.*?)\}/, `{Amt: ${cellVal.toFixed(2)}}`);
                writeOutgoingCell_(repo, item, c, { nextNote });
                touchedItemIds.add(item.id);
                totalFixesCount++;
                logDetails.push(
                  `[Outgoings] Adjusted Manual Entry - ${monthStr} row ${item.sheet_row_num || "?"}, ${contractor}: £${manualAmt} -> £${cellVal.toFixed(2)}`
                );
                continue;
              }
            }
          }
        }

        // Step 3: Date & Status Refresh
        if (note && note.includes("{App ID:") && headerDate instanceof Date) {
          const estDates = adjustEstDates(calculateEstDates_(headerDate, recTiming, payTiming));
          const blockRegex = /(\{App ID: [^}]+\}.*?)(\{Description:)/g;
          const originalNote = note;
          note = note.replace(blockRegex, (match, content, descTag) => {
            const statusMatch = content.match(/\{Status:\s*(.*?)\}/);
            if (statusMatch) {
              const status = statusMatch[1].trim().toLowerCase();
              if (status === "paid" || status === "complete") return match;
            }
            let newContent = content;
            if (!newContent.includes("{Status:")) newContent = newContent.replace(/(\{Amt:.*?\})/, "$1{Status: }");
            newContent = newContent.replace(/\{Rec date:\s*\}/g, `{Rec date: ${estDates.rec}}`);
            newContent = newContent.replace(/\{Pay date:\s*\}/g, `{Pay date: ${estDates.pay}}`);
            if (!newContent.includes("{Rec date:")) newContent += `{Rec date: ${estDates.rec}}`;
            if (!newContent.includes("{Pay date:")) newContent += `{Pay date: ${estDates.pay}}`;
            return newContent + descTag;
          });
          if (note !== originalNote) {
            writeOutgoingCell_(repo, item, c, { nextNote: note });
            touchedItemIds.add(item.id);
            totalFixesCount++;
            logDetails.push(`[Outgoings] Refreshed Date/Status - ${monthStr}, ${contractor}`);
          }
        }

        // Step 4: Manual Entry Creation (Contractor / Making up CoS)
        if (isContractorZone && !isZero && (!note || !note.includes("{App ID:"))) {
          let dateStr = "UNK";
          let estDates = { rec: "", pay: "" };
          if (headerDate instanceof Date) {
            dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
            estDates = adjustEstDates(calculateEstDates_(headerDate, recTiming, payTiming));
          }
          const shortCode = contractor.slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
          const rand = Math.floor(1000 + Math.random() * 9000);
          const manualID = `PLACE-EXP-${dateStr}-${shortCode}-${rand}`;
          note = `{App ID: ${sanitizeOutgoingsNoteField_(manualID)}}{Amt: ${cellVal.toFixed(2)}}{Status: }{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Placeholder Entry - ${sanitizeOutgoingsNoteField_(contractor)}}`;
          writeOutgoingCell_(repo, item, c, { nextNote: note });
          touchedItemIds.add(item.id);
          totalFixesCount++;
          logDetails.push(`[Outgoings] Created Manual Entry - ${monthStr}, ${contractor}: £${cellVal.toFixed(2)}`);
        }

        // Step 5: Gap Calculation (UNRECON-GAP)
        if (!note || !note.includes("{App ID:")) continue;
        let sumRealApps = 0;
        const amtRegex = /\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|PLACE-COMMIT|PLACE-COMM|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
        let match;
        while ((match = amtRegex.exec(note)) !== null) {
          const val = parseFloat(match[1]);
          if (!Number.isNaN(val)) sumRealApps += val;
        }
        const manRegex = /\{App ID: (?:PLACE-EXP|PLACE-COMMIT|PLACE-COMM|MANUAL-EXP|MANUAL-ENTRY).*?\}.*?\{Amt:\s*(.*?)\}/g;
        while ((match = manRegex.exec(note)) !== null) {
          const val = parseFloat(match[1]);
          if (!Number.isNaN(val)) sumRealApps += val;
        }

        const safeCellVal = Number.isNaN(cellVal) ? 0 : cellVal;
        const neededGap = safeCellVal - sumRealApps;
        const gapIDRegex = /\{App ID: (?:UNRECON-GAP|PLACE-GAP|MANUAL-GAP).*?\}[^\n]*/i;
        const existingGapMatch = note.match(gapIDRegex);
        let existingGapAmt = 0;
        if (existingGapMatch) {
          const m = existingGapMatch[0].match(/\{Amt:\s*(.*?)\}/);
          if (m) existingGapAmt = parseFloat(m[1]) || 0;
        }

        let newNote = note;
        if (Math.abs(neededGap) > 0.01) {
          let gapID = "";
          let estDates = { rec: "", pay: "" };
          if (existingGapMatch) {
            const idMatch = existingGapMatch[0].match(/\{App ID: (.*?)\}/);
            gapID = idMatch ? idMatch[1] : "UNRECON-GAP";
            if (headerDate instanceof Date) estDates = adjustEstDates(calculateEstDates_(headerDate, recTiming, payTiming));
            if (Math.abs(neededGap - existingGapAmt) > 0.01) {
              logDetails.push(
                `[Outgoings] Adjusted Gap - ${monthStr} Row ${item.sheet_row_num || "?"}, ${contractor}: £${existingGapAmt.toFixed(2)} -> £${neededGap.toFixed(2)}`
              );
            }
          } else {
            let dateStr = "UNK";
            if (headerDate instanceof Date) {
              dateStr = `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}`;
              estDates = adjustEstDates(calculateEstDates_(headerDate, recTiming, payTiming));
            }
            const rowCode = contractor.slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
            const rand = Math.floor(1000 + Math.random() * 9000);
            gapID = `UNRECON-GAP-${dateStr}-${rowCode}-${rand}`;
            strictGapCount++;
            logDetails.push(
              `[Outgoings] Created Gap - ${monthStr} Row ${item.sheet_row_num || "?"}, ${contractor}: £${neededGap.toFixed(2)} added`
            );
          }

          const gapBlock = `{App ID: ${sanitizeOutgoingsNoteField_(gapID)}}{Amt: ${neededGap.toFixed(2)}}{Status: }{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Manual/Unaccounted balance (Gap)}`;
          if (existingGapMatch) {
            if (Math.abs(neededGap - existingGapAmt) > 0.01) newNote = newNote.replace(gapIDRegex, gapBlock);
          } else {
            newNote += "\n" + gapBlock;
          }
        } else if (Math.abs(neededGap) < 0.01 && existingGapMatch) {
          newNote = newNote.replace(gapIDRegex, "").trim();
          logDetails.push(`[Outgoings] Removed Gap - ${monthStr}, ${contractor}: Balanced`);
          totalFixesCount++;
        }

        if (newNote !== note) {
          writeOutgoingCell_(repo, item, c, { nextNote: newNote });
          touchedItemIds.add(item.id);
          totalFixesCount++;
        }
      }
    }
  }

  // PART 2 & 3: CONFIRMED & PIPELINE DIRECT COST GAPS ON ENTITIES
  {
    const dca = makeMatrixAccessor_(alertGrid);
    const expenseLogicMode = String(dca.getCell("B105") || "100 at start").trim() || "100 at start";
    const retainerDayVal = parseInt(dca.getCell("B106"), 10) || 28;
    const todayMidnight = new Date(nowDate);
    todayMidnight.setHours(0, 0, 0, 0);
    const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
    const targetSeedDate = new Date(todayMidnight);
    if (effectivePushDays > 0) targetSeedDate.setDate(todayMidnight.getDate() + effectivePushDays);

    for (const tabName of ["Confirmed", "Pipeline"]) {
      const isConfTab = tabName === "Confirmed";
      const jobs = [...repo.getJobs(tabName)];
      const calcMeta = repo.computeJobCalcMeta(tabName, nowDate);

      for (let jIdx = 0; jIdx < jobs.length; jIdx++) {
        const job = jobs[jIdx];
        const isVarRet = Boolean(getVarRetainerTagFromJob_(job).meta);
        const isFixedRet = !isVarRet && isFixedRetainerJob_(repo, job);
        const siblings = [];
        if (!isFixedRet && !isCellEmptyStr_(job.job_name) && parseMoneyLocal_(job.direct_costs) > 0) {
          while (jIdx + 1 + siblings.length < jobs.length) {
            const nx = jobs[jIdx + 1 + siblings.length];
            if (
              (Number(nx.sheet_child_row_count) || 0) === 0 &&
              !nx.retainer_series_id &&
              (String(nx.customer_name || "") === String(job.customer_name || "") ||
                (isCellEmptyStr_(nx.customer_name) && isCellEmptyStr_(nx.project_code))) &&
              String(nx.job_name || "") === String(job.job_name || "") &&
              parseMoneyLocal_(nx.direct_costs) === 0 &&
              isCellEmptyStr_(nx.start_date) &&
              isCellEmptyStr_(nx.project_code)
            ) {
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
          const isZeroLik = !isCellEmptyStr_(likRaw) && Number.isFinite(likNum) && likNum === 0;
          const copiedRaw = String(job.copied_to_confirmed ?? job.raw_scalars?.["107"] ?? "").trim().toLowerCase();
          if (isZeroLik || copiedRaw === "yes") continue;
        }

        const vec = calcMeta.get(job.id);
        const startDate = vec?.eqSerial ? serialToDate(vec.eqSerial) : parseDateAnyLocal_(job.start_date);
        const endDate = vec?.erSerial ? serialToDate(vec.erSerial) : parseDateAnyLocal_(job.end_date);
        const hasDates = Boolean(startDate && !Number.isNaN(startDate.getTime()) && endDate && !Number.isNaN(endDate.getTime()));

        const exps = [];
        for (const gJob of [job, ...siblings]) {
          const gExps = [...repo.getExpensesForJob(gJob.id)].sort(
            (a, b) =>
              (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) ||
              (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0) ||
              (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
          );
          exps.push(...gExps);
        }
        const invs = [...repo.getInvoicesForJob(job.id)].sort(
          (a, b) => (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) || (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0)
        );
        const periods = repo.getPeriodsForJob(job.id);

        if (isFixedRet) {
          // Fixed retainer: audit each period row (multi-row span aware for unified/variable-migrated retainers)
          const rawBudget = parseMoneyLocal_(job.direct_costs);
          const sortedPeriods = [...periods].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
          const hasUnifiedOrMultiRowPeriods =
            sortedPeriods.length > 0 &&
            (sortedPeriods.some((p) => p?.metadata?.unifiedPeriodAnchor === true) ||
              sortedPeriods.some((p, idx) => {
                const srcOff = Number(p?.metadata?.sourceRowOffset);
                const expectedOff = Number.isInteger(Number(p?.period_index)) ? Number(p.period_index) + 1 : idx + 1;
                return Number.isInteger(srcOff) && srcOff > 0 && srcOff !== expectedOff;
              }));

          if (hasUnifiedOrMultiRowPeriods) {
            const parentAutoExps = exps.filter((e) => (Number(e.row_offset) || 0) === 0 && classifyExpenseEntityTier(e).isAuto);
            if (parentAutoExps.length > 0) {
              for (const pe of parentAutoExps) repo.removeExpense(job.id, pe.id);
              repo.markJobTabDirty(tabName);
              totalFixesCount++;
            }
            const maxKnownOffset = Math.max(
              Number(job.sheet_child_row_count) || 0,
              ...exps.map((e) => Number(e.row_offset) || 0),
              ...invs.map((i) => Number(i.row_offset) || 0),
              ...sortedPeriods.map((p, idx) => Number(p?.metadata?.sourceRowOffset) || (Number(p.period_index ?? idx) + 1))
            );
            for (let pIdx = 0; pIdx < sortedPeriods.length; pIdx++) {
              const periodRec = sortedPeriods[pIdx];
              const startOff = Number(periodRec?.metadata?.sourceRowOffset) || (Number(periodRec.period_index ?? pIdx) + 1);
              const nextP = sortedPeriods[pIdx + 1];
              const endOff = nextP
                ? Math.max(startOff, (Number(nextP?.metadata?.sourceRowOffset) || (Number(nextP.period_index ?? (pIdx + 1)) + 1)) - 1)
                : Math.max(startOff, maxKnownOffset);
              const isInPeriod_ = (item) =>
                item?.retainer_period_id === periodRec.id ||
                (!item?.retainer_period_id && (Number(item?.row_offset) || 0) >= startOff && (Number(item?.row_offset) || 0) <= endOff);

              const slotExps = repo.getExpensesForJob(job.id).filter(isInPeriod_);
              let realFilled = 0;
              const manualExps = [];
              for (const ex of slotExps) {
                const cls = classifyExpenseEntityTier(ex);
                if (cls.isAuto) manualExps.push(ex);
                else realFilled += cls.amt;
              }
              const effectiveFilled = Math.max(0, realFilled);
              const periodInvsAll = invs.filter(isInPeriod_);
              let periodPosInv = 0;
              let earliestPosSend = null;
              let earliestAnySend = null;
              for (const invItem of periodInvsAll) {
                if (!invItem) continue;
                const clsInv = classifyInvoiceEntityTier(invItem, isConfTab);
                if (clsInv.isEmpty) continue;
                const netAmt = parseMoneyLocal_(invItem.amount) - parseMoneyLocal_(invItem.of_which_recharged);
                if (netAmt > 0) periodPosInv += netAmt;
                const sd = parseDateAnyLocal_(invItem.send_date);
                if (sd && !Number.isNaN(sd.getTime())) {
                  if (netAmt > 0 && (!earliestPosSend || sd.getTime() < earliestPosSend.getTime())) earliestPosSend = sd;
                  if (!earliestAnySend || sd.getTime() < earliestAnySend.getTime()) earliestAnySend = sd;
                }
              }
              const isPausedPeriod =
                String(periodRec?.period_status || periodRec?.metadata?._lifecycle?.periodStatus || "active").toLowerCase() === "paused";
              const isUnifiedPeriod = periodRec?.metadata?.unifiedPeriodAnchor === true;
              const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
                baseMonthlyDirectCosts: rawBudget,
                rowInterval: 1,
                hasActivePeriodInvoice: isUnifiedPeriod ? !isPausedPeriod : periodPosInv > 0.005,
                period: periodRec,
                jobExtraFields: job?.extra_fields,
                periodIndex: Number(periodRec.period_index ?? pIdx),
                rowOffset: startOff,
                periodYm: periodRec?.period_ym || "",
              });
              const periodTargetCost = isPausedPeriod
                ? 0
                : isUnifiedPeriod
                  ? Math.max(0, parseMoneyLocal_(periodRec?.direct_costs))
                  : periodTarget.targetDirectCosts;
              const gapNeeded = hasDates ? periodTargetCost - effectiveFilled : 0;
              const periodNonAutos = slotExps.filter((e) => !classifyExpenseEntityTier(e).isAuto);
              const inferredVat = inferRetainerDirectCostVatOverride({
                periodExpenses: periodNonAutos,
                allJobExpenses: exps,
              });
              const pStartDt = parseDateAnyLocal_(periodRec?.start_date) || earliestPosSend || earliestAnySend;
              const startYm = hasDates ? startDate.getFullYear() * 12 + startDate.getMonth() : -1;
              const sendYm = pStartDt ? pStartDt.getFullYear() * 12 + pStartDt.getMonth() : -1;
              const invDateSource =
                pStartDt && (startYm === -1 || sendYm >= startYm)
                  ? new Date(pStartDt)
                  : hasDates
                    ? new Date(startDate)
                    : new Date(nowDate);
              invDateSource.setDate(Math.min(retainerDayVal, new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate()));

              if (gapNeeded > 0.05) {
                const rawPlanned = invDateSource;
                let dateToWrite = rawPlanned < todayMidnight ? new Date(targetSeedDate) : new Date(rawPlanned);
                const existingAuto = manualExps[0] || null;
                const exDate = existingAuto ? parseDateAnyLocal_(existingAuto.received_date) : null;
                let dateChanged = false;
                if (exDate) {
                  if (isConfTab && rawPlanned < todayMidnight) {
                    dateToWrite = exDate;
                    dateChanged = false;
                  } else if (!isConfTab && dateToWrite < exDate) {
                    dateToWrite = exDate;
                    dateChanged = false;
                  } else if (Math.abs(dateToWrite.getTime() - exDate.getTime()) > 172800000) {
                    dateChanged = true;
                  }
                } else {
                  dateChanged = true;
                }
                const amt = round2_(gapNeeded);
                let rowUpdated = false;
                const nextManualIds = new Set();
                if (existingAuto) {
                  nextManualIds.add(existingAuto.id);
                  const curDays = safeParseDays_(existingAuto?.days_to_pay);
                  const daysMissing = Number.isNaN(curDays) || curDays === 0;
                  const shouldSyncVat = Boolean(
                    periodNonAutos.length > 0 &&
                    (inferredVat === "No" || inferredVat === "Yes") &&
                    existingAuto.vat_applicable !== inferredVat
                  );
                  if (Math.abs(parseMoneyLocal_(existingAuto.amount) - amt) > 0.01 || dateChanged || daysMissing || shouldSyncVat) {
                    existingAuto.amount = amt;
                    clearExpenseAmountFormulas_(existingAuto);
                    if (dateChanged) existingAuto.received_date = formatShortDateLocal_(dateToWrite);
                    if (daysMissing) existingAuto.days_to_pay = 30;
                    if (shouldSyncVat) existingAuto.vat_applicable = inferredVat;
                    repo.syncExpenseRawCells(existingAuto);
                    repo.upsertExpense(existingAuto);
                    rowUpdated = true;
                  }
                } else {
                  const occupiedKeys = new Set(
                    repo
                      .getExpensesForJob(job.id)
                      .map((e) => `${Number(e.row_offset) || 0}:${Number(e.slot_index) || 0}`)
                  );
                  let targetOff = null;
                  let freeSlot = null;
                  for (let o = startOff; o <= endOff; o++) {
                    for (let s = 0; s < 3; s++) {
                      if (!occupiedKeys.has(`${o}:${s}`)) {
                        targetOff = o;
                        freeSlot = s;
                        break;
                      }
                    }
                    if (targetOff !== null) break;
                  }
                  if (targetOff !== null && freeSlot !== null) {
                    const created = createNewPlaceholderExpenseObj_(repo, job, {
                      amount: amt,
                      receivedDate: formatShortDateLocal_(dateToWrite),
                      desc: "Placeholder - Retainer Direct Cost",
                      rowOffset: targetOff,
                      slotIndex: freeSlot,
                      slotOrder: targetOff * 3 + freeSlot,
                      retainerPeriodId: periodRec.id,
                      vatApplicable: inferredVat || null,
                    });
                    nextManualIds.add(created.id);
                    repo.syncExpenseRawCells(created);
                    repo.upsertExpense(created);
                    rowUpdated = true;
                  }
                }
                for (const mEx of manualExps) {
                  if (!nextManualIds.has(mEx.id)) {
                    repo.removeExpense(job.id, mEx.id);
                    rowUpdated = true;
                  }
                }
                if (rowUpdated) {
                  repo.markJobTabDirty(tabName);
                  totalFixesCount++;
                }
              } else if (manualExps.length > 0) {
                for (const mEx of manualExps) repo.removeExpense(job.id, mEx.id);
                repo.markJobTabDirty(tabName);
                totalFixesCount++;
              }
            }
            continue;
          }

          const periodOffsetsSet = new Set();
          const periodByOffset = new Map();
          periods.forEach((p, idx) => {
            const pIdxNum = Number(p?.period_index);
            const pOff = Number.isInteger(pIdxNum) && pIdxNum >= 0 ? pIdxNum + 1 : idx + 1;
            periodOffsetsSet.add(pOff);
            if (!periodByOffset.has(pOff)) periodByOffset.set(pOff, p);
          });
          for (const inv of invs) {
            if ((Number(inv.row_offset) || 0) >= 1) periodOffsetsSet.add(Number(inv.row_offset));
          }
          if (periodOffsetsSet.size > 0) {
            const parentAutoExps = exps.filter((e) => (Number(e.row_offset) || 0) === 0 && classifyExpenseEntityTier(e).isAuto);
            if (parentAutoExps.length > 0) {
              for (const pe of parentAutoExps) repo.removeExpense(job.id, pe.id);
              repo.markJobTabDirty(tabName);
              totalFixesCount++;
            }
          }
          const targetOffsets = periodOffsetsSet.size > 0 ? [...periodOffsetsSet].sort((a, b) => a - b) : [0];

          for (let tIdx = 0; tIdx < targetOffsets.length; tIdx++) {
            const off = targetOffsets[tIdx];
            let slotExps = repo.getExpensesForJob(job.id).filter((e) => (Number(e.row_offset) || 0) === off);
            if (!(periodOffsetsSet.size > 0 && off === 0)) {
              const cCnt = compactExpenseBucketSlots_(repo, tabName, [job], 1, slotExps, { fixedRowOffset: off });
              if (cCnt > 0) {
                totalFixesCount += cCnt;
                logDetails.push(`[${tabName}] Tidied Expense Slots: ${job.customer_name} | ${job.job_name}`);
                slotExps = repo.getExpensesForJob(job.id).filter((e) => (Number(e.row_offset) || 0) === off);
              }
            }
            let realFilled = 0;
            const manualExps = [];
            for (const ex of slotExps) {
              const cls = classifyExpenseEntityTier(ex);
              if (cls.isAuto) manualExps.push(ex);
              else realFilled += cls.amt;
            }
            const effectiveFilled = Math.max(0, realFilled);
            const periodInvsAll = invs.filter((i) => (Number(i.row_offset) || 0) === off);
            let periodNetInv = 0;
            let periodPosInv = 0;
            let earliestPosSend = null;
            let earliestAnySend = null;
            for (const invItem of periodInvsAll) {
              if (!invItem) continue;
              const clsInv = classifyInvoiceEntityTier(invItem, isConfTab);
              if (clsInv.isEmpty) continue;
              const netAmt = parseMoneyLocal_(invItem.amount) - parseMoneyLocal_(invItem.of_which_recharged);
              periodNetInv += netAmt;
              if (netAmt > 0) periodPosInv += netAmt;
              const sd = parseDateAnyLocal_(invItem.send_date);
              if (sd && !Number.isNaN(sd.getTime())) {
                if (netAmt > 0 && (!earliestPosSend || sd.getTime() < earliestPosSend.getTime())) earliestPosSend = sd;
                if (!earliestAnySend || sd.getTime() < earliestAnySend.getTime()) earliestAnySend = sd;
              }
            }
            const periodInv = periodInvsAll.find((i) => (Number(i.slot_index) || 0) === 0) || periodInvsAll[0] || null;
            const parsedInvSend = earliestPosSend || earliestAnySend;
            let rowInterval = 1;
            if (parsedInvSend && !Number.isNaN(parsedInvSend.getTime())) {
              let nextPosSend = null;
              for (let nIdx = tIdx + 1; nIdx < targetOffsets.length; nIdx++) {
                const nextOff = targetOffsets[nIdx];
                const nextInvsAll = invs.filter((i) => (Number(i.row_offset) || 0) === nextOff);
                for (const nInv of nextInvsAll) {
                  if (!nInv) continue;
                  const clsN = classifyInvoiceEntityTier(nInv, isConfTab);
                  if (clsN.isEmpty) continue;
                  const nNet = parseMoneyLocal_(nInv.amount) - parseMoneyLocal_(nInv.of_which_recharged);
                  const sd2 = parseDateAnyLocal_(nInv.send_date);
                  if (nNet > 0 && sd2 && !Number.isNaN(sd2.getTime())) {
                    if (!nextPosSend || sd2.getTime() < nextPosSend.getTime()) nextPosSend = sd2;
                  }
                }
                if (nextPosSend) break;
              }
              if (nextPosSend && !Number.isNaN(nextPosSend.getTime())) {
                const diffM = (nextPosSend.getFullYear() - parsedInvSend.getFullYear()) * 12 + (nextPosSend.getMonth() - parsedInvSend.getMonth());
                if (diffM > 0) rowInterval = diffM;
              }
            }
            const periodRec = periodByOffset.get(off) || null;
            const hasActivePeriodInv =
              off === 0
                ? true
                : periodPosInv > 0.005;
            const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
              baseMonthlyDirectCosts: rawBudget,
              rowInterval,
              hasActivePeriodInvoice: hasActivePeriodInv,
              period: periodRec,
              jobExtraFields: job?.extra_fields,
              periodIndex: periodRec ? Number(periodRec.period_index) : (off >= 1 ? off - 1 : 0),
              rowOffset: off,
              periodYm: periodRec?.period_ym || "",
            });
            const periodTargetCost = periodTarget.targetDirectCosts;
            const gapNeeded = hasDates ? periodTargetCost - effectiveFilled : 0;
            const periodNonAutos = slotExps.filter((e) => !classifyExpenseEntityTier(e).isAuto);
            const inferredVat = inferRetainerDirectCostVatOverride({
              periodExpenses: periodNonAutos,
              allJobExpenses: exps,
            });
            const startYm = hasDates ? startDate.getFullYear() * 12 + startDate.getMonth() : -1;
            const sendYm = parsedInvSend ? parsedInvSend.getFullYear() * 12 + parsedInvSend.getMonth() : -1;
            let invDateSource =
              parsedInvSend && (startYm === -1 || sendYm >= startYm)
                ? new Date(parsedInvSend)
                : hasDates
                  ? new Date(startDate)
                  : new Date(nowDate);
            invDateSource.setDate(Math.min(retainerDayVal, new Date(invDateSource.getFullYear(), invDateSource.getMonth() + 1, 0).getDate()));

            if (gapNeeded > 0.05) {
              const amountPerMonth = gapNeeded / rowInterval;
              const allocs = [];
              for (let m = 0; m < rowInterval; m++) {
                const ad = new Date(invDateSource);
                ad.setMonth(ad.getMonth() + m);
                allocs.push({ amt: round2_(amountPerMonth), date: ad });
              }
              const occupiedNonAuto = slotExps.filter((e) => !classifyExpenseEntityTier(e).isAuto && !classifyExpenseEntityTier(e).isEmpty).length;
              const steps = Math.min(allocs.length, Math.max(0, 3 - occupiedNonAuto));
              let rowUpdated = false;
              const nextManualIds = new Set();
              for (let k = 0; k < steps; k++) {
                const existingAuto = manualExps[k] || null;
                let amt = allocs[k].amt;
                if (k === steps - 1 && allocs.length > steps) {
                  for (let j = k + 1; j < allocs.length; j++) amt = round2_(amt + allocs[j].amt);
                }
                const rawPlanned = allocs[k].date;
                let dateToWrite = rawPlanned < todayMidnight ? new Date(targetSeedDate) : new Date(rawPlanned);
                const exDate = existingAuto ? parseDateAnyLocal_(existingAuto.received_date) : null;
                let dateChanged = false;
                if (exDate) {
                  if (isConfTab && existingAuto && rawPlanned < todayMidnight) {
                    dateToWrite = exDate;
                    dateChanged = false;
                  } else if (!isConfTab && dateToWrite < exDate) {
                    dateToWrite = exDate;
                    dateChanged = false;
                  } else if (Math.abs(dateToWrite.getTime() - exDate.getTime()) > 172800000) {
                    dateChanged = true;
                  }
                } else {
                  dateChanged = true;
                }
                const curDays = safeParseDays_(existingAuto?.days_to_pay);
                const daysMissing = existingAuto && (Number.isNaN(curDays) || curDays === 0);
                if (existingAuto) {
                  nextManualIds.add(existingAuto.id);
                  const shouldSyncVat = Boolean(
                    periodNonAutos.length > 0 &&
                    (inferredVat === "No" || inferredVat === "Yes") &&
                    existingAuto.vat_applicable !== inferredVat
                  );
                  if (Math.abs(parseMoneyLocal_(existingAuto.amount) - amt) > 0.01 || dateChanged || daysMissing || shouldSyncVat) {
                    existingAuto.amount = amt;
                    clearExpenseAmountFormulas_(existingAuto);
                    if (dateChanged) existingAuto.received_date = formatShortDateLocal_(dateToWrite);
                    if (daysMissing) existingAuto.days_to_pay = 30;
                    if (shouldSyncVat) existingAuto.vat_applicable = inferredVat;
                    repo.syncExpenseRawCells(existingAuto);
                    repo.upsertExpense(existingAuto);
                    rowUpdated = true;
                  }
                } else {
                  const usedSlots = new Set(
                    repo
                      .getExpensesForJob(job.id)
                      .filter((e) => (Number(e.row_offset) || 0) === off)
                      .map((e) => Number(e.slot_index))
                      .filter((s) => Number.isInteger(s) && s >= 0 && s < 3)
                  );
                  let freeSlot = 0;
                  while (freeSlot < 3 && usedSlots.has(freeSlot)) freeSlot++;
                  if (freeSlot >= 3) continue;
                  const created = createNewPlaceholderExpenseObj_(repo, job, {
                    amount: amt,
                    receivedDate: formatShortDateLocal_(dateToWrite),
                    desc: "Placeholder - Retainer Direct Cost",
                    rowOffset: off,
                    slotIndex: freeSlot,
                    slotOrder: off * 3 + freeSlot,
                    retainerPeriodId: periodByOffset.get(off)?.id || null,
                    vatApplicable: inferredVat || null,
                  });
                  nextManualIds.add(created.id);
                  repo.syncExpenseRawCells(created);
                  repo.upsertExpense(created);
                  rowUpdated = true;
                }
              }
              for (const mEx of manualExps) {
                if (!nextManualIds.has(mEx.id)) {
                  repo.removeExpense(job.id, mEx.id);
                  rowUpdated = true;
                }
              }
              if (rowUpdated) {
                repo.markJobTabDirty(tabName);
                totalFixesCount++;
              }
            } else if (manualExps.length > 0) {
              for (const mEx of manualExps) repo.removeExpense(job.id, mEx.id);
              repo.markJobTabDirty(tabName);
              totalFixesCount++;
            }
          }
          continue;
        }

        // Project or Variable Retainer Expense Gaps
        const groupJobs = [job, ...siblings];
        const rawChildCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
        let effectivePrevChildCount = 0;
        if (siblings.length === 0 && rawChildCount > 0) {
          for (let off = 1; off <= rawChildCount; off++) {
            const hasLabels =
              !isCellEmptyStr_(job.extra_fields?.[`${off}:0`]) || !isCellEmptyStr_(job.extra_fields?.[`${off}:1`]);
            const hasInv = invs.some(
              (inv) => (Number(inv.row_offset) || 0) === off && !classifyInvoiceEntityTier(inv, isConfTab).isEmpty
            );
            const hasExp = exps.some(
              (ex) => (Number(ex.row_offset) || 0) === off && !classifyExpenseEntityTier(ex).isEmpty
            );
            if (hasLabels || hasInv || hasExp) effectivePrevChildCount = off;
          }
        }
        const groupRowCount = siblings.length > 0 ? groupJobs.length : 1 + effectivePrevChildCount;
        const tidyCnt = compactExpenseBucketSlots_(repo, tabName, groupJobs, groupRowCount, exps);
        if (tidyCnt > 0) {
          totalFixesCount += tidyCnt;
          logDetails.push(`[${tabName}] Tidied Expense Slots: ${job.customer_name} | ${job.job_name}`);
          exps.length = 0;
          for (const gJob of groupJobs) {
            const gExps = [...repo.getExpensesForJob(gJob.id)].sort(
              (a, b) =>
                (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) ||
                (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0) ||
                (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
            );
            exps.push(...gExps);
          }
        }

        if (isConfTab && !isFixedRet && !isVarRet && applyLockedContractorCostsOnRepoJob_(repo, job)) {
          totalFixesCount++;
          logDetails.push(
            `[${tabName}] Auto-matched Contractor Costs to attached bills: ${job.customer_name} | ${job.job_name} (£${parseMoneyLocal_(job.jc_contractor_costs).toFixed(2)})`
          );
        }

        let parentDirectCost = parseMoneyLocal_(job.direct_costs);
        const nonAutoExps = [];
        const autoExps = [];
        let totalExpensed = 0;
        let latestRealDate = null;

        for (const ex of exps) {
          const cls = classifyExpenseEntityTier(ex);
          if (cls.isEmpty) continue;
          if (cls.isAuto) autoExps.push(ex);
          else {
            nonAutoExps.push(ex);
            totalExpensed += cls.amt;
            const sd = parseDateAnyLocal_(ex.received_date);
            if (sd && (!latestRealDate || sd.getTime() > latestRealDate.getTime())) latestRealDate = sd;
          }
        }
        totalExpensed = Math.max(0, totalExpensed);

        if (isVarRet && isConfTab && totalExpensed > parentDirectCost + 0.01) {
          const hasDcFormula =
            (job.field_formulas?.direct_costs && String(job.field_formulas.direct_costs).startsWith("=")) ||
            Boolean(job.semantic_formulas?._exact?.direct_costs);
          if (!hasDcFormula) {
            const prevDc = parentDirectCost;
            parentDirectCost = round2_(totalExpensed);
            job.direct_costs = parentDirectCost;
            repo.syncJobRawScalars(job, { direct_costs: parentDirectCost });
            repo.upsertJob(tabName, job);
            repo.markJobTabDirty(tabName);
            totalFixesCount++;
            logDetails.push(
              `[${tabName}] Auto-bumped Variable Retainer Direct Costs: ${job.customer_name} | ${job.job_name} (£${prevDc.toFixed(2)} -> £${parentDirectCost.toFixed(2)})`
            );
          }
        }

        const shrinkTrailingEmptyProjectRows_ = () => {
          if (effectivePrevChildCount > 0 && siblings.length === 0) {
            const remExps = repo.getExpensesForJob(job.id);
            const maxUsedInvOff = invs.reduce(
              (mx, inv) => (!classifyInvoiceEntityTier(inv, isConfTab).isEmpty ? Math.max(mx, Number(inv.row_offset) || 0) : mx),
              0
            );
            const maxUsedExpOff = remExps.reduce(
              (mx, ex) => (!classifyExpenseEntityTier(ex).isEmpty ? Math.max(mx, Number(ex.row_offset) || 0) : mx),
              0
            );
            const nextChildCount = Math.max(maxUsedInvOff, maxUsedExpOff);
            if (nextChildCount < effectivePrevChildCount) {
              for (const gEx of remExps) {
                if (classifyExpenseEntityTier(gEx).isEmpty && (Number(gEx.row_offset) || 0) > nextChildCount) {
                  repo.removeExpense(job.id, gEx.id);
                }
              }
              const shrunk = effectivePrevChildCount - nextChildCount;
              syncProjectChildRowExtraFields(job, nextChildCount);
              repo.upsertJob(tabName, job);
              repo.markJobTabDirty(tabName);
              totalFixesCount += shrunk;
              logDetails.push(`[${tabName}] Removed ${shrunk} Empty Project Child Row(s): ${job.customer_name} | ${job.job_name}`);
            }
          } else if (siblings.length > 0) {
            for (let sIdx = siblings.length - 1; sIdx >= 0; sIdx--) {
              const sJob = siblings[sIdx];
              const sHasInv = repo.getInvoicesForJob(sJob.id).some((inv) => !classifyInvoiceEntityTier(inv, isConfTab).isEmpty);
              const sHasExp = repo.getExpensesForJob(sJob.id).some((ex) => !classifyExpenseEntityTier(ex).isEmpty);
              if (!sHasInv && !sHasExp) {
                repo.removeJob(sJob.id);
                repo.markJobTabDirty(tabName);
                totalFixesCount++;
              } else {
                break;
              }
            }
          }
        };

        const isMultiRowGroup = effectivePrevChildCount > 0 || siblings.length > 0;
        const groupGap = hasDates ? parentDirectCost - totalExpensed : 0;
        if (groupGap <= 0.05) {
          if (autoExps.length > 0) {
            for (const a of autoExps) repo.removeExpense(a.job_id || job.id, a.id);
            repo.markJobTabDirty(tabName);
            totalFixesCount += isMultiRowGroup ? autoExps.length : 1;
            logDetails.push(`[${tabName}] Removed balanced Placeholder Gap(s): ${job.customer_name} | ${job.job_name}`);
          }
          shrinkTrailingEmptyProjectRows_();
          continue;
        }

        const allocations = calculateProjectSplit_(
          groupGap,
          expenseLogicMode,
          startDate,
          endDate,
          retainerDayVal,
          nonAutoExps.length,
          latestRealDate
        );

        const existingRowsCap = Math.max(0, groupRowCount * 3 - nonAutoExps.length);
        const upsertOrCreateGroupSlot_ = (flatIdx, allocAmt, allocDate, existingAuto, descText) => {
          const destRPos = Math.floor(flatIdx / 3);
          const destSlot = flatIdx % 3;
          const destJob = siblings.length > 0 ? (groupJobs[destRPos] || job) : job;
          const destRowOffset = siblings.length > 0 ? 0 : destRPos;
          const destSlotOrder = siblings.length > 0 ? destSlot : flatIdx;
          const rawPlanned = allocDate instanceof Date ? new Date(allocDate) : new Date(targetSeedDate);
          rawPlanned.setHours(0, 0, 0, 0);
          let dateToWrite = rawPlanned < todayMidnight ? new Date(targetSeedDate) : new Date(rawPlanned);
          const exDate = existingAuto ? parseDateAnyLocal_(existingAuto.received_date) : null;
          let dateChanged = false;
          if (exDate) {
            if (isConfTab && existingAuto && rawPlanned < todayMidnight) {
              dateToWrite = exDate;
              dateChanged = false;
            } else if (!isConfTab && dateToWrite < exDate) {
              dateToWrite = exDate;
              dateChanged = false;
            } else if (Math.abs(dateToWrite.getTime() - exDate.getTime()) > 172800000) {
              dateChanged = true;
            }
          } else {
            dateChanged = true;
          }

          if (existingAuto) {
            const sameAmt = Math.abs(parseMoneyLocal_(existingAuto.amount) - allocAmt) <= 0.01;
            const sameLoc =
              (existingAuto.job_id || job.id) === destJob.id &&
              (Number(existingAuto.row_offset) || 0) === destRowOffset &&
              (Number(existingAuto.slot_index) || 0) === destSlot;
            if (!sameAmt || dateChanged || !sameLoc) {
              if ((existingAuto.job_id || job.id) !== destJob.id) {
                repo.removeExpense(existingAuto.job_id || job.id, existingAuto.id);
                existingAuto.job_id = destJob.id;
              }
              existingAuto.row_offset = destRowOffset;
              existingAuto.slot_index = destSlot;
              existingAuto.slot_order = destSlotOrder;
              existingAuto.amount = allocAmt;
              clearExpenseAmountFormulas_(existingAuto);
              if (dateChanged) existingAuto.received_date = formatShortDateLocal_(dateToWrite);
              repo.syncExpenseRawCells(existingAuto);
              repo.upsertExpense(existingAuto);
              return { changed: !sameAmt || dateChanged, id: existingAuto.id };
            }
            return { changed: false, id: existingAuto.id };
          }
          const created = createNewPlaceholderExpenseObj_(repo, destJob, {
            amount: allocAmt,
            receivedDate: formatShortDateLocal_(dateToWrite),
            desc: descText,
            rowOffset: destRowOffset,
            slotIndex: destSlot,
            slotOrder: destSlotOrder,
          });
          repo.syncExpenseRawCells(created);
          repo.upsertExpense(created);
          return { changed: true, id: created.id };
        };

        if (isMultiRowGroup) {
          if (existingRowsCap >= allocations.length) {
            let slotUpdates = 0;
            const nextAutoIds = new Set();
            for (let idx = 0; idx < allocations.length; idx++) {
              const alloc = allocations[idx];
              const res = upsertOrCreateGroupSlot_(
                nonAutoExps.length + idx,
                round2_(alloc.amt),
                alloc.date,
                autoExps[idx] || null,
                "Placeholder Entry - Project Direct Cost"
              );
              nextAutoIds.add(res.id);
              if (res.changed) slotUpdates++;
            }
            for (const a of autoExps) {
              if (!nextAutoIds.has(a.id)) {
                repo.removeExpense(a.job_id || job.id, a.id);
                slotUpdates++;
              }
            }
            if (slotUpdates > 0) {
              repo.markJobTabDirty(tabName);
              totalFixesCount += slotUpdates;
              logDetails.push(`[${tabName}] Gap-audited Direct Costs for ${job.customer_name} | ${job.job_name}`);
            }
            shrinkTrailingEmptyProjectRows_();
          } else {
            for (const oldAuto of autoExps) {
              repo.removeExpense(oldAuto.job_id || job.id, oldAuto.id);
            }
            const targetGroupJob = siblings.length > 0 ? groupJobs[groupJobs.length - 1] : job;
            const newChildOff = siblings.length > 0 ? 1 : effectivePrevChildCount + 1;
            const fourthMonthStart = new Date(startDate.getFullYear(), startDate.getMonth() + 3, retainerDayVal);
            const overflowRules = calculateProjectSplit_(
              groupGap,
              expenseLogicMode,
              fourthMonthStart,
              endDate,
              retainerDayVal,
              0,
              latestRealDate
            );
            for (let idx = 0; idx < Math.min(3, overflowRules.length); idx++) {
              const rule = overflowRules[idx];
              const rawPlanned = rule.date instanceof Date ? new Date(rule.date) : new Date(targetSeedDate);
              rawPlanned.setHours(0, 0, 0, 0);
              const safeRuleDate = rawPlanned < todayMidnight ? new Date(targetSeedDate) : new Date(rawPlanned);
              const created = createNewPlaceholderExpenseObj_(repo, targetGroupJob, {
                amount: round2_(rule.amt),
                receivedDate: formatShortDateLocal_(safeRuleDate),
                desc: "Placeholder Entry - Project Direct Cost",
                rowOffset: newChildOff,
                slotIndex: idx,
                slotOrder: newChildOff * 3 + idx,
              });
              repo.syncExpenseRawCells(created);
              repo.upsertExpense(created);
            }
            syncProjectChildRowExtraFields(targetGroupJob, newChildOff);
            repo.upsertJob(tabName, targetGroupJob);
            repo.markJobTabDirty(tabName);
            totalFixesCount += 1;
            logDetails.push(`[${tabName}] Allocated Overflow Project Row Direct Cost for ${job.customer_name} | ${job.job_name}`);
          }
        } else {
          const availableSlotsHere = Math.max(0, 3 - nonAutoExps.length);
          const currentRules = allocations.slice(0, availableSlotsHere);
          const overflowRules = allocations.slice(availableSlotsHere);
          const overflowAmt = overflowRules.reduce((sum, r) => sum + (Number(r.amt) || 0), 0);
          let rowWasUpdated = false;
          const nextAutoIds = new Set();
          for (let idx = 0; idx < currentRules.length; idx++) {
            const alloc = currentRules[idx];
            const res = upsertOrCreateGroupSlot_(
              nonAutoExps.length + idx,
              round2_(alloc.amt),
              alloc.date,
              autoExps[idx] || null,
              "Placeholder Entry - Project Direct Cost"
            );
            nextAutoIds.add(res.id);
            if (res.changed) rowWasUpdated = true;
          }
          for (const a of autoExps) {
            if (!nextAutoIds.has(a.id)) {
              repo.removeExpense(job.id, a.id);
              rowWasUpdated = true;
            }
          }
          if (rowWasUpdated) {
            repo.markJobTabDirty(tabName);
            totalFixesCount += 1;
            logDetails.push(`[${tabName}] Gap-audited Direct Costs for ${job.customer_name} | ${job.job_name}`);
          }
          if (overflowAmt > 0.05) {
            const fourthMonthStart = new Date(startDate.getFullYear(), startDate.getMonth() + 3, retainerDayVal);
            const childRules =
              overflowRules.length > 0
                ? overflowRules
                : calculateProjectSplit_(overflowAmt, expenseLogicMode, fourthMonthStart, endDate, retainerDayVal, 0, latestRealDate);
            for (let idx = 0; idx < Math.min(3, childRules.length); idx++) {
              const rule = childRules[idx];
              const rawPlanned = rule.date instanceof Date ? new Date(rule.date) : new Date(targetSeedDate);
              rawPlanned.setHours(0, 0, 0, 0);
              const safeRuleDate = rawPlanned < todayMidnight ? new Date(targetSeedDate) : new Date(rawPlanned);
              const created = createNewPlaceholderExpenseObj_(repo, job, {
                amount: round2_(rule.amt),
                receivedDate: formatShortDateLocal_(safeRuleDate),
                desc: "Placeholder Entry - Project Direct Cost",
                rowOffset: 1,
                slotIndex: idx,
                slotOrder: 3 + idx,
              });
              repo.syncExpenseRawCells(created);
              repo.upsertExpense(created);
            }
            syncProjectChildRowExtraFields(job, 1);
            repo.upsertJob(tabName, job);
            repo.markJobTabDirty(tabName);
            totalFixesCount += 1;
            logDetails.push(`[${tabName}] Allocated Overflow Project Row Direct Cost for ${job.customer_name} | ${job.job_name}`);
          }
        }
      }
    }
  }

  if (touchedItemIds.size > 0) {
    repo.reconcileContractorEntriesFromItemNotes([...touchedItemIds]);
  }

  return { count: totalFixesCount, strictCount: strictGapCount, logs: logDetails };
}

function compactExpenseBucketSlots_(repo, tabName, groupJobs = [], rowCount = 1, expsInBucket = [], { fixedRowOffset = null } = {}) {
  if (!groupJobs || groupJobs.length === 0 || rowCount <= 0) return 0;
  const entries = Array.from({ length: rowCount * 3 }, (_, idx) => ({
    rPos: Math.floor(idx / 3),
    sIdx: idx % 3,
    origOrder: idx,
    tier: 3,
    isEmpty: true,
    exp: null,
  }));
  const jobRowByJobId = new Map(groupJobs.map((g, idx) => [g.id, idx]));
  const overflowNonEmpty = [];
  const emptyGhosts = [];

  for (const ex of expsInBucket || []) {
    const cls = classifyExpenseEntityTier(ex);
    if (cls.isEmpty) {
      emptyGhosts.push(ex);
      continue;
    }
    const rPos =
      fixedRowOffset !== null
        ? 0
        : groupJobs.length > 1
          ? (jobRowByJobId.get(ex.job_id) ?? 0)
          : Math.min(rowCount - 1, Math.max(0, Number(ex.row_offset) || 0));
    const sIdx = Number(ex.slot_index);
    const flatIdx = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < 3 ? rPos * 3 + sIdx : -1;
    if (flatIdx >= 0 && flatIdx < entries.length && entries[flatIdx].isEmpty) {
      entries[flatIdx] = {
        rPos: Math.floor(flatIdx / 3),
        sIdx: flatIdx % 3,
        origOrder: flatIdx,
        tier: cls.tier,
        isEmpty: false,
        exp: ex,
      };
    } else {
      overflowNonEmpty.push({ tier: cls.tier, exp: ex });
    }
  }

  for (const item of overflowNonEmpty) {
    const freeIdx = entries.findIndex((e) => e.isEmpty);
    if (freeIdx !== -1) {
      entries[freeIdx] = {
        rPos: Math.floor(freeIdx / 3),
        sIdx: freeIdx % 3,
        origOrder: freeIdx,
        tier: item.tier,
        isEmpty: false,
        exp: item.exp,
      };
    }
  }

  const sorted = [...entries].sort((a, b) => a.tier - b.tier || a.origOrder - b.origOrder);
  const hasSlotCoordsMismatch = sorted.some((src, idx) => {
    if (src.isEmpty || !src.exp) return false;
    const dest = entries[idx];
    const targetRowOff = groupJobs.length > 1 ? 0 : fixedRowOffset !== null ? fixedRowOffset : dest.rPos;
    return Number(src.exp.row_offset ?? -1) !== targetRowOff || Number(src.exp.slot_index ?? -1) !== dest.sIdx;
  });
  const needsCompaction =
    overflowNonEmpty.length > 0 ||
    emptyGhosts.length > 0 ||
    hasSlotCoordsMismatch ||
    sorted.some((src, idx) => {
      const dest = entries[idx];
      if (src.rPos === dest.rPos && src.sIdx === dest.sIdx) return false;
      if (src.isEmpty && dest.isEmpty) return false;
      return true;
    });
  if (!needsCompaction) return 0;

  let compactedUpdates = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const dest = entries[idx];
    const src = sorted[idx];
    const targetRowOff = groupJobs.length > 1 ? 0 : fixedRowOffset !== null ? fixedRowOffset : dest.rPos;
    const targetJobId = groupJobs.length > 1 ? groupJobs[dest.rPos].id : src.exp?.job_id;
    const sameCoords =
      src.rPos === dest.rPos &&
      src.sIdx === dest.sIdx &&
      (!src.exp ||
        (Number(src.exp.row_offset ?? -1) === targetRowOff &&
          Number(src.exp.slot_index ?? -1) === dest.sIdx &&
          src.exp.job_id === targetJobId));
    if (sameCoords) continue;
    if (src.isEmpty && dest.isEmpty) continue;
    if (!src.isEmpty && src.exp) {
      const ex = src.exp;
      if (groupJobs.length > 1) {
        if ((ex.job_id || groupJobs[0]?.id) !== groupJobs[dest.rPos].id) {
          repo.removeExpense(ex.job_id || groupJobs[0]?.id, ex.id);
          ex.job_id = groupJobs[dest.rPos].id;
        }
        ex.row_offset = 0;
        ex.slot_index = dest.sIdx;
        ex.slot_order = dest.sIdx;
      } else {
        ex.row_offset = fixedRowOffset !== null ? fixedRowOffset : dest.rPos;
        ex.slot_index = dest.sIdx;
        ex.slot_order = fixedRowOffset !== null ? fixedRowOffset * 3 + dest.sIdx : idx;
      }
      repo.syncExpenseRawCells(ex);
      repo.upsertExpense(ex);
    }
    compactedUpdates++;
  }
  for (const gEx of emptyGhosts) {
    repo.removeExpense(gEx.job_id || groupJobs[0]?.id, gEx.id);
    compactedUpdates++;
  }
  if (compactedUpdates > 0) repo.markJobTabDirty(tabName);
  return compactedUpdates;
}

function isCellEmptyStr_(v) {
  return v === null || v === undefined || String(v).trim() === "";
}

function createNewPlaceholderExpenseObj_(
  repo,
  job,
  { amount, receivedDate, desc, rowOffset = null, slotIndex = null, slotOrder = 0, retainerPeriodId = null, vatApplicable = null }
) {
  const resolvedVat = resolveDirectCostPlaceholderVat({
    directCostVatOverride: vatApplicable,
    defaultDirectCostVat: (repo?.tenantKeyInfo || repo?.tki)?.automation_config?.expenses?.defaultDirectCostVat,
    jobVat: job?.vat_applicable,
  });
  return {
    id: repo.newUuid(),
    client_id: repo.clientId,
    client_name: repo.clientName,
    job_id: job.id,
    retainer_period_id: retainerPeriodId || null,
    accounting_direct_cost_id: null,
    row_offset: rowOffset,
    slot_index: slotIndex !== null ? slotIndex : rowOffset != null ? 0 : null,
    slot_order: slotOrder,
    description: desc || "Placeholder - Direct Cost",
    amount: round2_(amount),
    vat_applicable: resolvedVat,
    received_date: receivedDate || "",
    days_to_pay: 30,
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
}

// ============================================================================
// 2. STALE CONFIRMED & OVERDUE OUTGOINGS SWEEPS ON REPO
// ============================================================================

function updateStaleExpensesInConfirmedOnRepo_(repo, { alertGrid = [], keyInfoGrid = [], nowDate = new Date(), pushDays = DEFAULT_STALE_PUSH_DAYS, graceDays = DEFAULT_STALE_ROLL_GRACE_DAYS } = {}) {
  const effectivePushDays = parseStalePushDays(pushDays, DEFAULT_STALE_PUSH_DAYS);
  if (effectivePushDays <= 0) return { count: 0, logs: [] };
  const effectiveGraceDays = Number.isFinite(Number(graceDays))
    ? Math.max(0, Math.trunc(Number(graceDays)))
    : DEFAULT_STALE_ROLL_GRACE_DAYS;
  const { alertGrid: resolvedAlertGrid } = resolvePureAutomatorConfig(repo, {
    keyInfoGrid,
    alertGrid,
    domain: "expenses",
  });
  const dca = makeMatrixAccessor_(resolvedAlertGrid);
  const updateOverdueDaysEnabled =
    String(
      repo?.tenantKeyInfo?.automation_config?.invoices?.updateDaysToPayNewMonth ??
        dca.getCell("B47") ??
        ""
    )
      .trim()
      .toLowerCase() === "yes";

  const today = new Date(nowDate);
  today.setHours(0, 0, 0, 0);
  const targetDate = new Date(today);
  targetDate.setDate(today.getDate() + effectivePushDays);
  const fmt = (d) => formatGasDate(d, "Europe/London", "dd-MMM-yy");
  const timestamp = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HHmm");

  let updates = 0;
  const logs = [];

  for (const job of repo.confirmedJobs) {
    for (const exp of repo.getExpensesForJob(job.id)) {
      const statusVal = String(exp.status || "").trim();
      const recDate = parseDateAnyLocal_(exp.received_date);
      const daysVal = safeParseDays_(exp.days_to_pay) || 0;
      if (!recDate) continue;
      recDate.setHours(0, 0, 0, 0);

      if (statusVal === "") {
        if (recDate.getTime() < today.getTime()) {
          const recUtcMs = Date.UTC(recDate.getFullYear(), recDate.getMonth(), recDate.getDate());
          const todayUtcMs = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
          const daysOverdue = Math.round((todayUtcMs - recUtcMs) / 86400000);
          if (daysOverdue < effectiveGraceDays) continue;

          const existingOrigRec = extractJobExpenseOriginalReceivedDate(exp);
          const origRecYmd = existingOrigRec || normalizePaymentDateYmd(recDate);
          if (origRecYmd) {
            exp.original_received_date = origRecYmd;
            if (!exp.field_notes || typeof exp.field_notes !== "object") exp.field_notes = {};
            exp.field_notes._receiveTiming = { originalReceivedDate: origRecYmd };
          }

          exp.received_date = formatShortDateLocal_(targetDate);
          appendExpFieldNote_(
            exp,
            "received_date",
            `${timestamp}: Receive date changed from ${fmt(recDate)} to ${fmt(targetDate)}`
          );
          const appId = String(exp.external_app_id || "").trim();
          const isPh = isPlaceholderExpenseId_(appId);
          const numAmt = parseMoneyLocal_(exp.amount);
          const amtStr = numAmt > 0 ? `£${numAmt.toFixed(numAmt % 1 === 0 ? 0 : 2)} - ` : "";
          logs.push(
            isPh
              ? `[Confirmed] Auto-Placeholder Expense (${appId || "Auto"}): ${job.customer_name} | ${job.job_name} - ${amtStr}${fmt(recDate)} -> ${fmt(targetDate)}`
              : `[Confirmed] ${job.customer_name} | ${job.job_name}: ${amtStr}Rec Date updated ${fmt(recDate)} -> ${fmt(targetDate)}`
          );
          repo.syncExpenseRawCells(exp);
          repo.upsertExpense(exp);
          repo.markJobTabDirty("Confirmed");
          updates++;
        }
      } else if (updateOverdueDaysEnabled && (statusVal === "Received" || statusVal.toLowerCase() === "part-paid (balance)")) {
        const payDate = new Date(recDate);
        payDate.setDate(recDate.getDate() + daysVal);
        payDate.setHours(0, 0, 0, 0);
        // Preserve active AP payment-date overrides within their reconciliation grace window
        const timingMeta = extractJobExpenseTimingMeta(exp);
        const todayYmd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
        if (timingMeta.overridePaymentDate && timingMeta.overrideStatus !== "lapsed") {
          const ovLapsed = hasOverrideDateLapsed(timingMeta.overridePaymentDate, todayYmd);
          if (!ovLapsed) {
            continue;
          }
          // Mark lapsed while preserving override date & note as missed-plan signal
          exp.override_status = "lapsed";
          exp.payment_date_source = "lapsed_override_rolled";
          if (!exp.field_notes || typeof exp.field_notes !== "object") exp.field_notes = {};
          if (exp.field_notes._paymentTiming && typeof exp.field_notes._paymentTiming === "object") {
            exp.field_notes._paymentTiming = {
              ...exp.field_notes._paymentTiming,
              overrideStatus: "lapsed",
              paymentDateSource: "lapsed_override_rolled",
            };
          }
        }
        if (payDate.getTime() < today.getTime()) {
          const newDays = Math.max(1, Math.round((targetDate.getTime() - recDate.getTime()) / 86400000));
          if (newDays !== daysVal) {
            exp.days_to_pay = newDays;
            if (timingMeta.overridePaymentDate && exp.override_status === "lapsed") {
              appendExpFieldNote_(
                exp,
                "days_to_pay",
                `${timestamp}: Planned payment date ${normalizePaymentDateYmd(timingMeta.overridePaymentDate)} missed; days to pay rolled to ${newDays}`
              );
            } else {
              appendExpFieldNote_(
                exp,
                "days_to_pay",
                `${timestamp}: Days to pay updated to ${newDays} (Pay date moved from ${fmt(payDate)} to ${fmt(targetDate)})`
              );
            }
            repo.syncExpenseRawCells(exp);
            repo.upsertExpense(exp);
            repo.markJobTabDirty("Confirmed");
            logs.push(`[Confirmed] ${job.customer_name} | ${job.job_name}: Days updated ${daysVal} -> ${newDays}`);
            updates++;
          }
        }
      }
    }
  }

  return { count: updates, logs };
}

function updateOverdueExpensesInOutgoingsOnRepo_(repo, { keyInfoGrid = [], nowDate = new Date() } = {}) {
  const today = new Date(nowDate);
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const currentPayDay = 28;
  const currentPayDateObj =
    today.getDate() > 20
      ? new Date(today.getFullYear(), today.getMonth() + 1, currentPayDay)
      : new Date(today.getFullYear(), today.getMonth(), currentPayDay);
  const currentPayDateStr = fmtDate_(currentPayDateObj);

  const headerByCol = getOutgoingsMonthHeaders_(repo);
  const items = getAllActiveOutgoingItems_(repo);
  const touchedItemIds = new Set();
  let updates = 0;
  const logs = [];

  for (const item of items) {
    const recTiming = String(item.invoice_timing || "Curr");
    const payTiming = String(item.payment_timing || "Curr");
    const contractor = String(item.name || "Unknown").trim();

    for (const c of getColIdxSetForItem_(repo, item, headerByCol)) {
      const headerDate = headerByCol.get(c);
      const note = readOutgoingNote_(repo, item, c);
      if (
        !(headerDate instanceof Date) ||
        !note ||
        (!note.includes("{App ID:") &&
          !note.includes("PLACE-EXP") &&
          !note.includes("PLACE-COMMIT") &&
          !note.includes("PLACE-COMM") &&
          !note.includes("MANUAL-EXP") &&
          !note.includes("MANUAL-ENTRY") &&
          !note.includes("UNRECON-GAP") &&
          !note.includes("PLACE-GAP") &&
          !note.includes("MANUAL-GAP") &&
          !note.includes("Part-paid (balance)"))
      ) {
        continue;
      }

      const firstDataIdx = note.indexOf("{App ID:");
      const topAuditText = firstDataIdx !== -1 ? note.substring(0, firstDataIdx).trim() : "";
      const bottomDataText = firstDataIdx !== -1 ? note.substring(firstDataIdx).trim() : note;
      const rawBlocks = bottomDataText
        .split(/(?=\{App ID:)/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      const rawCellVal = readOutgoingAmount_(repo, item, c);
      const cellVal = parseFloat(rawCellVal);
      if (Number.isNaN(cellVal) && !isCellEmptyStr_(rawCellVal)) continue;

      const isZeroCell = Number.isNaN(cellVal) || Math.abs(cellVal) < 0.001;
      if (isZeroCell) {
        const hasNonPlaceholderOrPaid = rawBlocks.some((blk) => {
          const isPl = isPlaceholderExpenseId_(blk.match(/\{App ID:\s*(.*?)\}/)?.[1] || "");
          if (!isPl) return true;
          const stM = blk.match(/\{Status:\s*(.*?)\}/i);
          const st = stM ? stM[1].trim().toLowerCase() : "";
          return st === "paid" || st === "complete";
        });
        if (!hasNonPlaceholderOrPaid) {
          writeOutgoingCell_(repo, item, c, { nextNote: topAuditText || "" });
          touchedItemIds.add(item.id);
          updates++;
        }
        continue;
      }

      const monthStr = formatGasDate(headerDate, "Europe/London", "MMM yy");
      let cellChanged = false;
      const cellLogs = [];

      for (let b = 0; b < rawBlocks.length; b++) {
        let block = rawBlocks[b];
        if (/\{App ID:\s*PLACE-COMM-/i.test(block)) continue;
        const isPlaceholder =
          block.includes("PLACE-EXP") ||
          block.includes("PLACE-COMMIT") ||
          block.includes("PLACE-COMM") ||
          block.includes("MANUAL-EXP") ||
          block.includes("MANUAL-ENTRY") ||
          block.includes("UNRECON-GAP") ||
          block.includes("PLACE-GAP") ||
          block.includes("MANUAL-GAP");
        const statusMatch = block.match(/\{Status:\s*(.*?)\}/i);
        if (statusMatch) {
          const st = statusMatch[1].trim().toLowerCase();
          if (["paid", "complete", "part-paid (paid)", "void", "deleted", "cancelled"].includes(st)) continue;
        }

        const oldRec = block.match(/\{Rec date:\s*(.*?)\}/i)?.[1]?.trim() || "UNK";
        const oldPay = block.match(/\{Pay date:\s*(.*?)\}/i)?.[1]?.trim() || "UNK";
        const amtMatch = block.match(/\{Amt:\s*(.*?)\}/i);
        const blockAmt = amtMatch?.[1] ? parseFloat(amtMatch[1].replace(/[^0-9.-]+/g, "")) || 0 : cellVal || 0;

        const est = calculateEstDates_(headerDate, recTiming, payTiming);
        const existingPayDate = parseDateAnyLocal_(oldPay);
        if (existingPayDate && !Number.isNaN(existingPayDate.getTime()) && existingPayDate < currentMonthStart) {
          est.pay = currentPayDateStr;
        } else if (oldPay !== "UNK" && oldPay !== "") {
          est.pay = oldPay;
        }

        if (!isPlaceholder) {
          if (oldRec !== "UNK" && oldRec !== "") est.rec = oldRec;
        } else {
          const existingRecDate = parseDateAnyLocal_(oldRec);
          if (existingRecDate && !Number.isNaN(existingRecDate.getTime()) && existingRecDate >= currentMonthStart) {
            est.rec = oldRec;
          }
        }

        let blockModified = false;
        const changes = [];
        if (est.rec && est.rec !== oldRec) {
          if (oldRec !== "UNK" && oldRec !== "") changes.push(`Rec: ${oldRec}->${est.rec}`);
          block = block.replace(/\{Rec date:.*?\}/i, `{Rec date: ${est.rec}}`);
          blockModified = true;
        }
        if (est.pay && est.pay !== oldPay) {
          if (oldPay !== "UNK" && oldPay !== "") changes.push(`Pay: ${oldPay}->${est.pay}`);
          block = block.replace(/\{Pay date:.*?\}/i, `{Pay date: ${est.pay}}`);
          blockModified = true;
        }
        if (blockModified) {
          rawBlocks[b] = block;
          cellChanged = true;
          if (changes.length > 0) {
            const amtStr = blockAmt > 0 ? `£${blockAmt.toFixed(blockAmt % 1 === 0 ? 0 : 2)} - ` : "";
            cellLogs.push(`[Outgoings] ${monthStr} - ${contractor}: ${amtStr}Updated stale placeholder date - ${changes.join(", ")}`);
          }
        }
      }

      if (cellChanged) {
        const newBottomText = rawBlocks.join("\n\n");
        const finalNote = topAuditText && newBottomText ? `${topAuditText}\n\n${newBottomText}` : topAuditText || newBottomText;
        writeOutgoingCell_(repo, item, c, { nextNote: finalNote });
        touchedItemIds.add(item.id);
        updates++;
        logs.push(...cellLogs);
      }
    }
  }

  if (touchedItemIds.size > 0) repo.reconcileContractorEntriesFromItemNotes([...touchedItemIds]);
  return { count: updates, logs };
}

// ============================================================================
// 3. PART-PAID & CREDIT-NOTE RESOLUTION ON REPO (OUTGOINGS + CONFIRMED)
// ============================================================================

function buildJnlLookupMaps_(repo) {
  const masterCfg = repo.masterBundle?.config || {};
  const headers = (masterCfg.jnl_headers || []).map((h) => String(h || "").trim().toLowerCase().replace(/[\s_]+/g, ""));
  const idxId = headers.findIndex((h) => h.includes("transactionid") || h.includes("sourceid") || h === "id");
  const idxDue = headers.findIndex((h) => h.includes("amountdue") || h.includes("due"));
  const idxPaid = headers.findIndex((h) => h.includes("amountpaid") || h.includes("paidamt"));
  const idxGross = headers.findIndex((h) => h.includes("gross"));
  const idxNet = headers.findIndex((h) => h.includes("net") || h === "amount");
  const idxDate = headers.findIndex((h) => h === "date" || h.includes("recdate"));
  const idxPayDate = headers.findIndex((h) => h.includes("datepaid") || h.includes("paiddate"));
  const idxDueDate = headers.findIndex((h) => h.includes("duedate"));
  const idxDesc = headers.findIndex((h) => h.includes("description") || h.includes("desc"));
  const idxStatus = headers.findIndex((h) => h === "status");
  const idxRef = headers.findIndex((h) => h === "reference" || h.includes("ref"));
  const idxRate = headers.findIndex((h) => h.includes("rate") || h.includes("exchangerate"));
  const isQbTool = /quickbooks/i.test(String(repo.tenantKeyInfo?.accounting_tool || ""));

  const partPaidMap = new Map();
  const fullyPaidMap = new Map();

  const jnlHeaders = masterCfg.jnl_headers || [];
  for (const rec of repo.masterBundle?.accountingDirectCosts || []) {
    const row =
      Array.isArray(rec.raw_row) && rec.raw_row.length > 0
        ? rec.raw_row
        : synthesizeDirectCostRow(rec, jnlHeaders);
    const hasCell = (idx) => idx >= 0 && row[idx] !== "" && row[idx] !== undefined && row[idx] !== null;
    const txnId = String((hasCell(idxId) ? row[idxId] : null) ?? rec.external_id ?? rec.transaction_id ?? "").trim();
    if (!txnId) continue;

    const rawRateVal = hasCell(idxRate)
      ? parseMoneyLocal_(row[idxRate])
      : parseMoneyLocal_(rec.currency_rate ?? rec.exchange_rate);
    const rate = rawRateVal > 0 ? rawRateVal : 1;
    const toHome = (v) => round2_(isQbTool && rate !== 1 ? parseMoneyLocal_(v) * rate : parseMoneyLocal_(v));

    const rawDue = toHome(hasCell(idxDue) ? row[idxDue] : rec.amount_due);
    const rawPaid = toHome(hasCell(idxPaid) ? row[idxPaid] : rec.amount_paid);
    const rawNet = toHome(hasCell(idxNet) ? row[idxNet] : (rec.net_amount ?? rec.amount));
    const rawGross =
      toHome(hasCell(idxGross) ? row[idxGross] : (rec.gross_amount ?? rec.gross)) || rawNet;
    const status = String((hasCell(idxStatus) ? row[idxStatus] : rec.status) || "").trim().toUpperCase();
    const recDate = hasCell(idxDate) ? row[idxDate] : (rec.txn_date ?? rec.tx_date);
    const payDate = hasCell(idxPayDate) ? row[idxPayDate] : rec.paid_date;
    const dueDate = hasCell(idxDueDate) ? row[idxDueDate] : rec.due_date;
    const desc = String((hasCell(idxDesc) ? row[idxDesc] : rec.description) || "").trim();
    const ref = String((hasCell(idxRef) ? row[idxRef] : rec.reference) || "").trim();

    const ratio = rawGross > 0 ? rawNet / rawGross : 1;
    const paidNet = round2_(rawPaid * ratio);
    const dueNet = round2_(rawNet - paidNet);

    const rawPayments = Array.isArray(rec.payments)
      ? rec.payments
      : Array.isArray(rec.bill_details?.payments)
        ? rec.bill_details.payments
        : [];
    const paymentToHome = (p) => {
      if (p?.amountHome !== undefined || p?.amountGbp !== undefined) {
        return round2_(parseMoneyLocal_(p.amountHome ?? p.amountGbp));
      }
      const pAmt = parseMoneyLocal_(p?.amount ?? p?.Amount ?? 0);
      const pRateRaw = parseMoneyLocal_(p?.currencyRate ?? p?.exchangeRate);
      const pRate = pRateRaw > 0 ? pRateRaw : rate;
      if (isQbTool) return round2_(pRate !== 1 ? pAmt * pRate : pAmt);
      return round2_(pRate !== 1 ? pAmt / pRate : pAmt);
    };
    const payments = rawPayments
      .map((p) => ({
        externalPaymentId: String(p?.paymentId || p?.PaymentID || p?.id || "").trim(),
        date: normalizePaymentDateYmd(p?.date || p?.Date || p?.PaymentDate || ""),
        amount: paymentToHome(p),
      }))
      .filter((p) => Math.abs(p.amount) > 0.005);

    // Scale parent-level payments down to this expense line's share on multi-line AP bills
    if (payments.length > 0 && rawGross > 0.01) {
      const bdParentGrossRaw = rec?.bill_details?.parentTotals?.total;
      const bdParentRateRaw = parseMoneyLocal_(rec?.bill_details?.parentTotals?.currencyRate);
      const bdParentRate = bdParentRateRaw > 0 ? bdParentRateRaw : rate;
      const bdParentGrossHome =
        bdParentGrossRaw !== undefined && bdParentGrossRaw !== null && bdParentGrossRaw !== ""
          ? (isQbTool
              ? round2_(parseMoneyLocal_(bdParentGrossRaw) * (bdParentRate !== 1 ? bdParentRate : 1))
              : round2_(parseMoneyLocal_(bdParentGrossRaw) / (bdParentRate !== 1 ? bdParentRate : 1)))
          : 0;
      const paySumHome = round2_(payments.reduce((s, p) => s + p.amount, 0));
      const scaleDenom =
        bdParentGrossHome > rawGross + 0.05
          ? bdParentGrossHome
          : status === "PAID" && rawDue <= 0.01 && paySumHome > rawGross + 0.05
            ? paySumHome
            : 0;
      if (scaleDenom > rawGross + 0.05) {
        const lineShare = rawGross / scaleDenom;
        let scaledSum = 0;
        for (let pi = 0; pi < payments.length; pi++) {
          if (pi === payments.length - 1 && status === "PAID" && rawDue <= 0.01 && bdParentGrossHome <= 0.01) {
            payments[pi].amount = round2_(rawGross - scaledSum);
          } else {
            payments[pi].amount = round2_(payments[pi].amount * lineShare);
            scaledSum = round2_(scaledSum + payments[pi].amount);
          }
        }
      }
    }

    if (rawPaid > 0.005 && rawDue > 0.005) {
      partPaidMap.set(txnId, {
        txnId,
        rawDue,
        rawPaid,
        rawNet,
        rawGross,
        paidNet,
        dueNet,
        recDate,
        payDate,
        dueDate,
        desc,
        ref,
        status,
        payments,
      });
    } else if (rawPaid > 0.005 && rawDue <= 0.005 && (status === "PAID" || status === "Paid")) {
      fullyPaidMap.set(txnId, { txnId, rawNet, rawGross, recDate, payDate, desc, ref, status, payments });
    }
  }
  return { partPaidMap, fullyPaidMap };
}

function processPartPaidExpensesOnRepo_(repo, { keyInfoGrid = [], nowDate = new Date() } = {}) {
  const { partPaidMap, fullyPaidMap } = buildJnlLookupMaps_(repo);
  if (partPaidMap.size === 0 && fullyPaidMap.size === 0) {
    return { count: 0, logs: ["No part-paid or newly resolved expenses found in JnlsFromApp."] };
  }

  let totalUpdated = 0;
  const logDetails = [];
  const touchedItemIds = new Set();

  // PART 1: OUTGOINGS ITEMS
  {
    const today = new Date(nowDate);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const currentPayDateStr = fmtDate_(
      today.getDate() > 20 ? new Date(today.getFullYear(), today.getMonth() + 1, 28) : new Date(today.getFullYear(), today.getMonth(), 28)
    );
    const headerByCol = getOutgoingsMonthHeaders_(repo);
    const items = getAllActiveOutgoingItems_(repo);
    const sumTxnAmtInBlocks_ = (blocks, txnId) => {
      let sum = 0;
      for (const b of blocks) {
        if (!b.includes(`{App ID: ${txnId}}`) && !b.includes(`{App ID: ${txnId}-P1}`) && !b.includes(`{App ID: ${txnId}-bal}`)) continue;
        const m = b.match(/\{Amt:\s*(-?[\d.,]+)\}/i);
        if (m) sum += parseFloat(m[1].replace(/,/g, "")) || 0;
      }
      return round2_(sum);
    };
    const scaleBillForCellShare_ = (bill, share) => {
      if (!(share > 0 && share < 1 - 1e-6)) return bill;
      const rawNet = round2_(bill.rawNet * share);
      const rawGross = round2_((bill.rawGross || 0) * share);
      const rawPaid = bill.rawPaid != null ? round2_(bill.rawPaid * share) : undefined;
      const rawDue = bill.rawDue != null ? round2_(bill.rawDue * share) : undefined;
      const paidNet = bill.paidNet != null ? round2_(bill.paidNet * share) : undefined;
      const dueNet = bill.dueNet != null ? round2_(bill.dueNet * share) : undefined;
      const payments = Array.isArray(bill.payments)
        ? bill.payments.map((p) => ({ ...p, amount: round2_((Number(p?.amount) || 0) * share) }))
        : [];
      return { ...bill, rawNet, rawGross, rawPaid, rawDue, paidNet, dueNet, payments };
    };
    const confirmedTxnIds = new Set();
    for (const job of repo.confirmedJobs || []) {
      for (const ex of repo.getExpensesForJob(job.id) || []) {
        const eid = String(ex?.external_app_id || "").trim();
        if (eid) confirmedTxnIds.add(eid);
      }
    }
    const resolveCellShare_ = (cellAmt, fullRawNet, cellCount, txnId) => {
      const absFull = Math.abs(fullRawNet || 0);
      if (absFull <= 0.01 || cellAmt <= 0.01) return 1;
      const isPartial = cellAmt < absFull - 0.05;
      if (isPartial && (cellCount > 1 || confirmedTxnIds.has(txnId) || Math.abs(cellAmt - absFull) > 0.05)) {
        return Math.max(0, Math.min(1, cellAmt / absFull));
      }
      return 1;
    };

    for (const [txnId, rawExp] of partPaidMap.entries()) {
      const matchingCells = [];
      for (const item of items) {
        for (const c of getColIdxSetForItem_(repo, item, headerByCol)) {
          const note = readOutgoingNote_(repo, item, c);
          if (!note || (!note.includes(`{App ID: ${txnId}}`) && !note.includes(`{App ID: ${txnId}-P1}`) && !note.includes(`{App ID: ${txnId}-bal}`))) {
            continue;
          }
          matchingCells.push({ item, c, note });
        }
      }
      for (const { item, c, note } of matchingCells) {
          const headerDate = headerByCol.get(c);
          const firstDataIdx = note.indexOf("{App ID:");
          const topAuditText = firstDataIdx !== -1 ? note.substring(0, firstDataIdx).trim() : "";
          const bottomDataText = firstDataIdx !== -1 ? note.substring(firstDataIdx).trim() : note;
          const rawBlocksPre = bottomDataText.split(/(?=\{App ID:)/).map((s) => s.trim()).filter(Boolean);
          const cellShare = resolveCellShare_(sumTxnAmtInBlocks_(rawBlocksPre, txnId), rawExp.rawNet, matchingCells.length, txnId);
          const exp = scaleBillForCellShare_(rawExp, cellShare);
          const recStr = fmtDate_(exp.recDate) || fmtDate_(headerDate);
          const payStr = fmtDate_(exp.payDate) || recStr;

          let duePayStr = "";
          const existingBalBlock = rawBlocksPre.find(
            (b) => (b.includes(`{App ID: ${txnId}}`) || b.includes(`{App ID: ${txnId}-bal}`)) && b.includes("Part-paid (balance)")
          );
          if (existingBalBlock) {
            const pm = existingBalBlock.match(/\{Pay date:\s*([^}]+)\}/);
            if (pm) {
              const pd = parseDateAnyLocal_(pm[1].trim());
              if (pd && pd >= currentMonthStart) duePayStr = pm[1].trim();
            }
          }
          if (!duePayStr && exp.dueDate) {
            const pdDue = parseDateAnyLocal_(exp.dueDate);
            const pdRec = parseDateAnyLocal_(exp.recDate);
            if (pdDue && pdRec && pdDue.getTime() > pdRec.getTime() && pdDue >= currentMonthStart) duePayStr = fmtDate_(pdDue);
          }
          if (!duePayStr) {
            const est = calculateEstDates_(parseDateAnyLocal_(exp.recDate) || headerDate, item.invoice_timing || "Curr", item.payment_timing || "Next");
            const pdEst = parseDateAnyLocal_(est.pay);
            duePayStr = pdEst && pdEst >= currentMonthStart ? est.pay : currentPayDateStr;
          }
          const parsedFinalDue = parseDateAnyLocal_(duePayStr);
          if (!parsedFinalDue || parsedFinalDue < currentMonthStart) duePayStr = currentPayDateStr;

          const isAlreadySplit =
            (note.includes(`{App ID: ${txnId}}`) || note.includes(`{App ID: ${txnId}-bal}`)) &&
            note.includes("Part-paid (paid)") &&
            note.includes("Part-paid (balance)");
          if (isAlreadySplit) {
            const curPaidBlk = rawBlocksPre.find((b) => (b.includes(`{App ID: ${txnId}}`) || b.includes(`{App ID: ${txnId}-P1}`)) && b.includes("Part-paid (paid)"));
            const curDueBlk = rawBlocksPre.find((b) => (b.includes(`{App ID: ${txnId}}`) || b.includes(`{App ID: ${txnId}-bal}`)) && b.includes("Part-paid (balance)"));
            const curPaid = curPaidBlk ? parseFloat(curPaidBlk.match(/\{Amt:\s*([\d.]+)\}/)?.[1] || "0") : 0;
            const curDue = curDueBlk ? parseFloat(curDueBlk.match(/\{Amt:\s*([\d.]+)\}/)?.[1] || "0") : 0;
            const curPaidDate = curPaidBlk ? (curPaidBlk.match(/\{Pay date:\s*([^}]+)\}/)?.[1] || "").trim() : "";
            const curDueDate = curDueBlk ? (curDueBlk.match(/\{Pay date:\s*([^}]+)\}/)?.[1] || "").trim() : "";
            const hasLegacyBalId = curDueBlk && curDueBlk.includes(`{App ID: ${txnId}-bal}`);
            const hasLegacyDesc = (curPaidBlk && curPaidBlk.includes("(Part payment)")) || (curDueBlk && curDueBlk.includes("(Balance)"));
            if (
              !hasLegacyBalId &&
              !hasLegacyDesc &&
              Math.abs(curPaid - exp.paidNet) < 0.05 &&
              Math.abs(curDue - exp.dueNet) < 0.05 &&
              curPaidDate === payStr &&
              curDueDate === duePayStr
            ) {
              continue;
            }
          }

          const otherBlocks = rawBlocksPre.filter(
            (b) => !b.includes(`{App ID: ${txnId}}`) && !b.includes(`{App ID: ${txnId}-P1}`) && !b.includes(`{App ID: ${txnId}-bal}`)
          );
          const cleanDesc = exp.desc.replace(/\s*\((?:Part payment|Balance|Part \d+)\)/gi, "").trim();
          const paidBlock = `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}{Amt: ${exp.paidNet.toFixed(2)}}{Status: Part-paid (paid)}{Rec date: ${sanitizeOutgoingsNoteField_(recStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payStr)}}{Description: ${sanitizeOutgoingsNoteField_(cleanDesc)}}`;
          const balBlock = `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}{Amt: ${exp.dueNet.toFixed(2)}}{Status: Part-paid (balance)}{Rec date: ${sanitizeOutgoingsNoteField_(recStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(duePayStr)}}{Description: ${sanitizeOutgoingsNoteField_(cleanDesc)}}`;
          let finalEntityBlocks = [paidBlock, balBlock];

          if (repo.paymentTranchesReady) {
            const ymForCol = repo.getYmForColIdx(c);
            const matchingCes = (repo.contractorEntries || []).filter(
              (ce) =>
                ce &&
                ce.outgoing_item_id === item.id &&
                (!ymForCol || !ce.period_ym || ce.period_ym === ymForCol) &&
                (String(ce.external_app_id || "").trim() === txnId ||
                  String(ce.external_app_id || "").trim() === `${txnId}-P1` ||
                  String(ce.external_app_id || "").trim() === `${txnId}-bal`)
            );
            const primaryCe = matchingCes[0] || null;
            if (primaryCe) {
              const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
              const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
              const vatYes = /^yes|true|1|y$/i.test(String(item.vat_applicable ?? "Yes"));
              const todayYmd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
              const targetDueYmd = normalizePaymentDateYmd(duePayStr);
              const rawExistingTr = repo.getTranchesForParent("ap_contractor_entry", primaryCe.id) || [];
              const existingOpenTr = rawExistingTr.filter(
                (t) => t && t.status !== "paid" && t.tranche_kind !== "actual_settled"
              );
              const prevOpenDateYmd = String(existingOpenTr[0]?.expected_or_paid_date || "").trim();
              const keepExistingTr =
                existingOpenTr.length === 1 &&
                existingOpenTr[0].tranche_kind === "remaining_balance" &&
                !String(existingOpenTr[0].override_payment_date || "").trim() &&
                prevOpenDateYmd &&
                prevOpenDateYmd < todayYmd &&
                targetDueYmd > prevOpenDateYmd
                  ? rawExistingTr.filter((t) => t !== existingOpenTr[0])
                  : rawExistingTr;
              const compiled = compileAccountingPaymentsToTranches({
                parentNetAmount: exp.rawNet,
                parentGrossAmount: exp.rawGross,
                vatRate: effVatRate,
                vatApplicable: vatYes,
                payments: exp.payments || [],
                amountPaidGross: exp.rawPaid,
                amountDueGross: exp.rawDue,
                fallbackPaidDateYmd: normalizePaymentDateYmd(exp.payDate),
                remainingDueDateYmd: normalizePaymentDateYmd(duePayStr),
                existingOpenTranches: keepExistingTr,
              });
              const dbTr = compiled.tranches.map((t, idx) => ({
                domain: "ap_contractor_entry",
                contractor_entry_id: primaryCe.id,
                accounting_direct_cost_id: primaryCe.accounting_direct_cost_id || null,
                external_payment_id: t.externalPaymentId || "",
                tranche_index: idx,
                tranche_kind: t.trancheKind,
                amount_net: t.amountNet,
                amount_vat: t.amountVat,
                amount_gross: t.amountGross,
                of_which_recharged: 0,
                expected_or_paid_date: t.expectedOrPaidDate || "",
                override_payment_date: t.overridePaymentDate || "",
                status: t.status,
                notes: t.notes || "",
              }));
              const openCompiled = compiled.tranches.filter((t) => t.status !== "paid" && t.trancheKind !== "actual_settled");
              const lastOpen = openCompiled[openCompiled.length - 1] || null;
              const syncedDueYmd =
                normalizePaymentDateYmd(lastOpen?.overridePaymentDate || lastOpen?.expectedOrPaidDate || "") ||
                normalizePaymentDateYmd(duePayStr);
              const syncedDueStr = (syncedDueYmd && fmtDate_(parseDateAnyLocal_(syncedDueYmd))) || duePayStr;
              finalEntityBlocks = compiled.tranches.map((t) => {
                const effYmd = normalizePaymentDateYmd(t.overridePaymentDate || t.expectedOrPaidDate || "");
                const effStr = (effYmd && fmtDate_(parseDateAnyLocal_(effYmd))) || (t.status === "paid" ? payStr : syncedDueStr);
                const statusLabel = t.status === "paid" || t.trancheKind === "actual_settled" ? "Part-paid (paid)" : "Part-paid (balance)";
                return `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}{Amt: ${Number(t.amountNet).toFixed(2)}}{Status: ${statusLabel}}{Rec date: ${sanitizeOutgoingsNoteField_(recStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(effStr)}}{Description: ${sanitizeOutgoingsNoteField_(cleanDesc)}}`;
              });
              primaryCe.external_app_id = txnId;
              primaryCe.amount = exp.rawNet;
              primaryCe.status = "Part-paid";
              primaryCe.payment_date = syncedDueYmd || primaryCe.payment_date;
              primaryCe.description = cleanDesc;
              primaryCe.raw_block = `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}{Amt: ${exp.rawNet.toFixed(2)}}{Status: Part-paid}{Rec date: ${sanitizeOutgoingsNoteField_(recStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(syncedDueStr)}}{Description: ${sanitizeOutgoingsNoteField_(primaryCe.description)}}`;
              // Drop sibling clone rows from repo.contractorEntries
              for (const sib of matchingCes.slice(1)) {
                const sIdx = repo.contractorEntries.findIndex((x) => x.id === sib.id);
                if (sIdx >= 0) repo.contractorEntries.splice(sIdx, 1);
              }
              repo.setTranchesForParent("ap_contractor_entry", primaryCe.id, dbTr, {
                accountingDirectCostId: primaryCe.accounting_direct_cost_id || null,
              });
              repo.markOutgoingItemsDirty();
            }
          }
          otherBlocks.push(...finalEntityBlocks);

          const ts = formatNoteTsLocal_(nowDate);
          const auditMsg = `${ts}: Part-payment split applied (Paid £${exp.paidNet.toFixed(2)}, Due £${exp.dueNet.toFixed(2)})`;
          const newTop = topAuditText ? `${auditMsg}\n${topAuditText}` : auditMsg;
          const finalNote = `${newTop}\n\n${otherBlocks.join("\n\n")}`;
          writeOutgoingCell_(repo, item, c, { nextNote: finalNote });
          touchedItemIds.add(item.id);
          totalUpdated++;
          logDetails.push(`[Outgoings] Applied part-payment split for ${item.name} (${exp.ref || txnId})`);
      }
    }

    for (const [txnId, rawFullExp] of fullyPaidMap.entries()) {
      const fpCells = [];
      for (const item of items) {
        for (const c of getColIdxSetForItem_(repo, item, headerByCol)) {
          const note = readOutgoingNote_(repo, item, c);
          if (!note) continue;
          const hasExplicitPartPaid =
            note.includes(`{App ID: ${txnId}-bal}`) ||
            (note.includes(`{App ID: ${txnId}}`) && (note.includes("Part-paid") || note.includes("part-paid")));
          const hasMulti = note.split(`{App ID: ${txnId}}`).length - 1 > 1;
          if (!hasExplicitPartPaid && !hasMulti) continue;
          fpCells.push({ item, c, note });
        }
      }
      for (const { item, c, note } of fpCells) {
          const headerDate = headerByCol.get(c);
          const firstDataIdx = note.indexOf("{App ID:");
          const topAuditText = firstDataIdx !== -1 ? note.substring(0, firstDataIdx).trim() : "";
          const bottomDataText = firstDataIdx !== -1 ? note.substring(firstDataIdx).trim() : note;
          let rawBlocks = bottomDataText.split(/(?=\{App ID:)/).map((s) => s.trim()).filter(Boolean);
          const targetIndices = [];
          rawBlocks.forEach((b, idx) => {
            if (b.includes(`{App ID: ${txnId}}`) || b.includes(`{App ID: ${txnId}-P1}`) || b.includes(`{App ID: ${txnId}-bal}`)) {
              targetIndices.push(idx);
            }
          });
          if (targetIndices.length === 0) continue;

          let sumTargetAmts = 0;
          for (const idx of targetIndices) {
            const m = rawBlocks[idx].match(/\{Amt:\s*(-?[\d.,]+)\}/i);
            if (m) sumTargetAmts += parseFloat(m[1].replace(/,/g, "")) || 0;
          }
          const cellShare = resolveCellShare_(sumTargetAmts, rawFullExp.rawNet, fpCells.length, txnId);
          const fullExp = scaleBillForCellShare_(rawFullExp, cellShare);
          const cleanD = fullExp.desc.replace(/\s*\((?:Part payment|Balance|Part \d+)\)/gi, "").trim();
          const recStr = fmtDate_(fullExp.recDate) || fmtDate_(headerDate);
          const payStr = fmtDate_(fullExp.payDate) || recStr;
          const isClearedByCredit = targetIndices.length > 1 && sumTargetAmts > fullExp.rawNet + 0.05;
          if (isClearedByCredit) {
            const targetIdxSet = new Set(targetIndices);
            const creditDelta = Math.max(0, round2_(sumTargetAmts - fullExp.rawNet));
            const curVal = parseMoneyLocal_(readOutgoingAmount_(repo, item, c));
            const nextAmt = Math.max(0, round2_(curVal - creditDelta));
            const consolidatedBlock = `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}{Amt: ${fullExp.rawNet.toFixed(2)}}{Status: Paid}{Rec date: ${sanitizeOutgoingsNoteField_(recStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payStr)}}{Description: ${sanitizeOutgoingsNoteField_(cleanD)}}`;
            const nextBlocks = [];
            let insertedConsolidated = false;
            for (let bIdx = 0; bIdx < rawBlocks.length; bIdx++) {
              if (targetIdxSet.has(bIdx)) {
                if (!insertedConsolidated) {
                  nextBlocks.push(consolidatedBlock);
                  insertedConsolidated = true;
                }
              } else {
                nextBlocks.push(rawBlocks[bIdx]);
              }
            }
            rawBlocks = nextBlocks;
            if (true) {
              const ts = formatNoteTsLocal_(nowDate);
              const auditMsg = `${ts}: Part-payment balance cleared by credit note (Net £${creditDelta.toFixed(2)}, Paid £${fullExp.rawNet.toFixed(2)} on ${payStr})`;
              const finalNote = `${topAuditText ? `${auditMsg}\n${topAuditText}` : auditMsg}\n\n${rawBlocks.join("\n\n")}`;
              writeOutgoingCell_(repo, item, c, { nextNote: finalNote, nextAmount: nextAmt });
              if (repo.paymentTranchesReady) {
                const ymForCol = repo.getYmForColIdx(c);
                const matchingCes = (repo.contractorEntries || []).filter(
                  (ce) =>
                    ce &&
                    ce.outgoing_item_id === item.id &&
                    (!ymForCol || !ce.period_ym || ce.period_ym === ymForCol) &&
                    (String(ce.external_app_id || "").trim() === txnId ||
                      String(ce.external_app_id || "").trim() === `${txnId}-P1` ||
                      String(ce.external_app_id || "").trim() === `${txnId}-bal`)
                );
                const primaryCe = matchingCes[0] || null;
                if (primaryCe) {
                  const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
                  const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
                  const vatYes = /^yes|true|1|y$/i.test(String(item.vat_applicable ?? "Yes"));
                  primaryCe.external_app_id = txnId;
                  primaryCe.amount = fullExp.rawNet;
                  primaryCe.status = "Paid";
                  primaryCe.payment_date = normalizePaymentDateYmd(fullExp.payDate) || primaryCe.payment_date;
                  if (cleanD) primaryCe.description = cleanD;
                  primaryCe.raw_block = `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}{Amt: ${fullExp.rawNet.toFixed(2)}}{Status: Paid}{Rec date: ${sanitizeOutgoingsNoteField_(recStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payStr)}}{Description: ${sanitizeOutgoingsNoteField_(primaryCe.description || cleanD)}}`;
                  for (const sib of matchingCes.slice(1)) {
                    const sIdx = repo.contractorEntries.findIndex((x) => x.id === sib.id);
                    if (sIdx >= 0) repo.contractorEntries.splice(sIdx, 1);
                  }
                  if (Array.isArray(fullExp.payments) && fullExp.payments.length >= 2) {
                    const compiledPaid = compileAccountingPaymentsToTranches({
                      parentNetAmount: fullExp.rawNet,
                      parentGrossAmount: fullExp.rawGross || fullExp.rawNet,
                      vatRate: effVatRate,
                      vatApplicable: vatYes,
                      payments: fullExp.payments,
                      amountPaidGross: fullExp.rawGross || fullExp.rawNet,
                      amountDueGross: 0,
                      fallbackPaidDateYmd: normalizePaymentDateYmd(fullExp.payDate),
                    });
                    repo.setTranchesForParent(
                      "ap_contractor_entry",
                      primaryCe.id,
                      compiledPaid.tranches.map((t, idx) => ({
                        domain: "ap_contractor_entry",
                        contractor_entry_id: primaryCe.id,
                        accounting_direct_cost_id: primaryCe.accounting_direct_cost_id || null,
                        external_payment_id: t.externalPaymentId || "",
                        tranche_index: idx,
                        tranche_kind: "actual_settled",
                        amount_net: t.amountNet,
                        amount_vat: t.amountVat,
                        amount_gross: t.amountGross,
                        of_which_recharged: 0,
                        expected_or_paid_date: t.expectedOrPaidDate || "",
                        override_payment_date: "",
                        status: "paid",
                        notes: t.notes || "",
                      }))
                    );
                  } else {
                    repo.setTranchesForParent("ap_contractor_entry", primaryCe.id, []);
                  }
                  repo.markOutgoingItemsDirty();
                }
              }
              touchedItemIds.add(item.id);
              totalUpdated++;
              logDetails.push(`[Outgoings] Cleared credit-note balance for ${item.name} (${txnId})`);
              continue;
            }
          }

          let noteModified = false;
          const anyMatchPay = targetIndices.some((idx) => (rawBlocks[idx].match(/\{Pay date:\s*([^}]+)\}/i)?.[1] || "").trim() === payStr);
          const lastTargetIdx = targetIndices.length > 1 ? targetIndices[targetIndices.length - 1] : -1;
          const updatedBlocks = rawBlocks.map((block, idx) => {
            if (!targetIndices.includes(idx)) return block;
            const isBalance = block.includes("Part-paid (balance)") || block.includes(`{App ID: ${txnId}-bal}`);
            const isPartPaid = block.includes("Part-paid");
            const isLatestUnmatched = !isBalance && !isPartPaid && idx === lastTargetIdx && !anyMatchPay;
            if (!isBalance && !isLatestUnmatched && !isPartPaid) return block;
            let b = block.replace(/\{App ID:\s*[^}]+\}/, `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}`).replace(/\{Status:\s*[^}]+\}/, "{Status: Paid}");
            if (isBalance || isLatestUnmatched) {
              b = b.replace(/\{Pay date:\s*[^}]+\}/, `{Pay date: ${sanitizeOutgoingsNoteField_(payStr)}}`);
            }
            if (cleanD) b = b.replace(/\{Description:\s*[^}]+\}/, `{Description: ${sanitizeOutgoingsNoteField_(cleanD)}}`);
            if (b !== block) noteModified = true;
            return b;
          });
          if (noteModified) {
            const ts = formatNoteTsLocal_(nowDate);
            const auditMsg = `${ts}: Part-payment balance resolved to Paid (${payStr})`;
            const finalNote = `${topAuditText ? `${auditMsg}\n${topAuditText}` : auditMsg}\n\n${updatedBlocks.join("\n\n")}`;
            writeOutgoingCell_(repo, item, c, { nextNote: finalNote });
            if (repo.paymentTranchesReady) {
              const ymForCol = repo.getYmForColIdx(c);
              const matchingCes = (repo.contractorEntries || []).filter(
                (ce) =>
                  ce &&
                  ce.outgoing_item_id === item.id &&
                  (!ymForCol || !ce.period_ym || ce.period_ym === ymForCol) &&
                  (String(ce.external_app_id || "").trim() === txnId ||
                    String(ce.external_app_id || "").trim() === `${txnId}-P1` ||
                    String(ce.external_app_id || "").trim() === `${txnId}-bal`)
              );
              const primaryCe = matchingCes[0] || null;
              if (primaryCe) {
                const existingTr = repo.getTranchesForParent("ap_contractor_entry", primaryCe.id);
                const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
                const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
                const vatYes = /^yes|true|1|y$/i.test(String(item.vat_applicable ?? "Yes"));
                const resolvedBlockLegs = targetIndices
                  .map((idx) => updatedBlocks[idx])
                  .map((blk) => ({
                    amt: parseFloat(String(blk).match(/\{Amt:\s*(-?[\d.,]+)\}/i)?.[1]?.replace(/,/g, "") || "0") || 0,
                    payYmd: normalizePaymentDateYmd(String(blk).match(/\{Pay date:\s*([^}]+)\}/i)?.[1]?.trim() || "") || normalizePaymentDateYmd(fullExp.payDate),
                  }))
                  .filter((b) => Math.abs(b.amt) > 0.005);

                primaryCe.external_app_id = txnId;
                primaryCe.amount = fullExp.rawNet;
                primaryCe.status = "Paid";
                primaryCe.payment_date = normalizePaymentDateYmd(fullExp.payDate) || primaryCe.payment_date;
                if (cleanD) primaryCe.description = cleanD;
                primaryCe.raw_block = `{App ID: ${sanitizeOutgoingsNoteField_(txnId)}}{Amt: ${fullExp.rawNet.toFixed(2)}}{Status: Paid}{Rec date: ${sanitizeOutgoingsNoteField_(recStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payStr)}}{Description: ${sanitizeOutgoingsNoteField_(primaryCe.description || cleanD)}}`;
                for (const sib of matchingCes.slice(1)) {
                  const sIdx = repo.contractorEntries.findIndex((x) => x.id === sib.id);
                  if (sIdx >= 0) repo.contractorEntries.splice(sIdx, 1);
                }

                if (Array.isArray(fullExp.payments) && fullExp.payments.length >= 2) {
                  const compiledPaid = compileAccountingPaymentsToTranches({
                    parentNetAmount: fullExp.rawNet,
                    parentGrossAmount: fullExp.rawGross || fullExp.rawNet,
                    vatRate: effVatRate,
                    vatApplicable: vatYes,
                    payments: fullExp.payments,
                    amountPaidGross: fullExp.rawGross || fullExp.rawNet,
                    amountDueGross: 0,
                    fallbackPaidDateYmd: normalizePaymentDateYmd(fullExp.payDate),
                  });
                  repo.setTranchesForParent(
                    "ap_contractor_entry",
                    primaryCe.id,
                    compiledPaid.tranches.map((t, idx) => ({
                      domain: "ap_contractor_entry",
                      contractor_entry_id: primaryCe.id,
                      accounting_direct_cost_id: primaryCe.accounting_direct_cost_id || null,
                      external_payment_id: t.externalPaymentId || "",
                      tranche_index: idx,
                      tranche_kind: "actual_settled",
                      amount_net: t.amountNet,
                      amount_vat: t.amountVat,
                      amount_gross: t.amountGross,
                      of_which_recharged: 0,
                      expected_or_paid_date: t.expectedOrPaidDate || "",
                      override_payment_date: "",
                      status: "paid",
                      notes: t.notes || "",
                    }))
                  );
                } else if (
                  resolvedBlockLegs.length >= 2 &&
                  !(Array.isArray(fullExp.payments) && fullExp.payments.length === 1) &&
                  Math.abs(round2_(resolvedBlockLegs.reduce((s, leg) => s + (Number(leg.amt) || 0), 0)) - fullExp.rawNet) <= 0.05
                ) {
                  repo.setTranchesForParent(
                    "ap_contractor_entry",
                    primaryCe.id,
                    resolvedBlockLegs.map((leg, idx) => {
                      const net = round2_(leg.amt);
                      const vat = vatYes ? round2_(net * effVatRate) : 0;
                      return {
                        domain: "ap_contractor_entry",
                        contractor_entry_id: primaryCe.id,
                        accounting_direct_cost_id: primaryCe.accounting_direct_cost_id || null,
                        external_payment_id: "",
                        tranche_index: idx,
                        tranche_kind: "actual_settled",
                        amount_net: net,
                        amount_vat: vat,
                        amount_gross: round2_(net + vat),
                        of_which_recharged: 0,
                        expected_or_paid_date: leg.payYmd || "",
                        override_payment_date: "",
                        status: "paid",
                        notes: idx === resolvedBlockLegs.length - 1 ? "Final balance paid" : `Part payment ${idx + 1}`,
                      };
                    })
                  );
                } else if (existingTr.length > 0) {
                  repo.setTranchesForParent("ap_contractor_entry", primaryCe.id, []);
                }
                repo.markOutgoingItemsDirty();
              }
            }
            touchedItemIds.add(item.id);
            totalUpdated++;
            logDetails.push(`[Outgoings] Resolved part-payment balance to Paid for ${item.name} (${txnId})`);
          }
      }
    }
  }

  // PART 2: CONFIRMED DIRECT COSTS
  const partPaidLocsByTxn = new Map();
  for (const job of repo.confirmedJobs) {
    const exps = repo.getExpensesForJob(job.id);
    for (const e of exps) {
      const txnId = String(e.external_app_id || "").trim();
      if (!txnId || !partPaidMap.has(txnId)) continue;
      if (!partPaidLocsByTxn.has(txnId)) partPaidLocsByTxn.set(txnId, []);
      partPaidLocsByTxn.get(txnId).push({ job, expRow: e });
    }
  }

  for (const [txnId, locs] of partPaidLocsByTxn.entries()) {
    const exp = partPaidMap.get(txnId);
    if (!exp || locs.length === 0) continue;

    const locsByJob = new Map();
    for (const l of locs) {
      if (!locsByJob.has(l.job.id)) locsByJob.set(l.job.id, []);
      locsByJob.get(l.job.id).push(l.expRow);
    }
    const distinctJobIds = [...locsByJob.keys()];
    const isMultipleJobs = distinctJobIds.length > 1;
    const jobShareById = new Map();
    const hasPartialSingleJobShare = (() => {
      if (isMultipleJobs) return false;
      const singleExps = locsByJob.get(distinctJobIds[0]) || [];
      const nonBalSum = singleExps
        .filter((e) => !String(e.status || "").toLowerCase().includes("balance"))
        .reduce((s, e) => s + Math.max(0, parseMoneyLocal_(e.amount)), 0);
      const hasLineIds = singleExps.some(
        (e) => Array.isArray(e.accounting_line_ids) && e.accounting_line_ids.length > 0
      );
      return (hasLineIds || (nonBalSum > 0.01 && nonBalSum < Math.abs(exp.rawNet) - 0.05)) && Math.abs(exp.rawNet) > 0.01;
    })();
    if (isMultipleJobs) {
      const jobBaseSumById = new Map();
      let totalJobsAmt = 0;
      for (const [jId, jExps] of locsByJob.entries()) {
        const nonBalSum = jExps
          .filter((e) => !String(e.status || "").toLowerCase().includes("balance"))
          .reduce((s, e) => s + Math.max(0, parseMoneyLocal_(e.amount)), 0);
        const totalSum =
          nonBalSum > 0.01
            ? nonBalSum
            : jExps.reduce((s, e) => s + Math.max(0, parseMoneyLocal_(e.amount)), 0);
        jobBaseSumById.set(jId, totalSum);
        totalJobsAmt += totalSum;
      }
      for (const jId of distinctJobIds) {
        const share =
          totalJobsAmt > 0.01
            ? (jobBaseSumById.get(jId) || 0) / totalJobsAmt
            : 1 / distinctJobIds.length;
        jobShareById.set(jId, share);
      }
    } else if (hasPartialSingleJobShare) {
      const singleExps = locsByJob.get(distinctJobIds[0]) || [];
      const nonBalSum = singleExps
        .filter((e) => !String(e.status || "").toLowerCase().includes("balance"))
        .reduce((s, e) => s + Math.max(0, parseMoneyLocal_(e.amount)), 0);
      const share = Math.min(1, Math.max(0, nonBalSum / Math.abs(exp.rawNet)));
      jobShareById.set(distinctJobIds[0], share);
    } else {
      jobShareById.set(distinctJobIds[0], 1);
    }

    for (const [jId, matching] of locsByJob.entries()) {
      const job = locs.find((l) => l.job.id === jId)?.job;
      if (!job) continue;
      const jobShare = jobShareById.get(jId) ?? 1;
      const isPartialAllocated = isMultipleJobs || hasPartialSingleJobShare;
      const targetPaidNet = isPartialAllocated ? round2_(exp.paidNet * jobShare) : round2_(exp.paidNet);
      const targetDueNet = isPartialAllocated ? round2_(exp.dueNet * jobShare) : round2_(exp.dueNet);

      if (repo.paymentTranchesReady) {
        const primary =
          matching.find((e) => !String(e.status || "").toLowerCase().includes("balance")) || matching[0];
        const targetFullNet = isPartialAllocated ? round2_(exp.rawNet * jobShare) : round2_(exp.rawNet);
        const targetFullGross = isPartialAllocated ? round2_(exp.rawGross * jobShare) : round2_(exp.rawGross);
        const recD = parseDateAnyLocal_(exp.recDate || primary.received_date);
        const dueD = parseDateAnyLocal_(exp.dueDate);
        const balDays = recD && dueD ? Math.max(0, Math.round((dueD.getTime() - recD.getTime()) / 86400000)) : Number(primary.days_to_pay) || 0;
        const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
        const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
        const vatYes = /^yes|true|1|y$/i.test(String(primary.vat_applicable ?? "Yes"));
        const existingTr = repo.getTranchesForParent("ap_job_expense", primary.id);
        const compiled = compileAccountingPaymentsToTranches({
          parentNetAmount: targetFullNet,
          parentGrossAmount: targetFullGross,
          vatRate: effVatRate,
          vatApplicable: vatYes,
          payments: (exp.payments || []).map((p) => ({
            externalPaymentId: p.externalPaymentId || "",
            date: p.date || "",
            amount: round2_(p.amount * jobShare),
          })),
          amountPaidGross: round2_(exp.rawPaid * jobShare),
          amountDueGross: round2_(exp.rawDue * jobShare),
          fallbackPaidDateYmd: normalizePaymentDateYmd(exp.payDate),
          remainingDueDateYmd: normalizePaymentDateYmd(exp.dueDate),
          existingOpenTranches: existingTr,
        });
        const dbTr = compiled.tranches.map((t, idx) => ({
          domain: "ap_job_expense",
          job_expense_id: primary.id,
          accounting_direct_cost_id: primary.accounting_direct_cost_id || null,
          external_payment_id: t.externalPaymentId || "",
          tranche_index: idx,
          tranche_kind: t.trancheKind,
          amount_net: t.amountNet,
          amount_vat: t.amountVat,
          amount_gross: t.amountGross,
          of_which_recharged: 0,
          expected_or_paid_date: t.expectedOrPaidDate || "",
          override_payment_date: t.overridePaymentDate || "",
          status: t.status,
          notes: t.notes || "",
        }));
        let pDirty = false;
        if (Math.abs(parseMoneyLocal_(primary.amount) - targetFullNet) > 0.02) {
          primary.amount = targetFullNet;
          clearExpenseAmountFormulas_(primary);
          pDirty = true;
        }
        if (String(primary.status || "") !== "Part-paid") {
          primary.status = "Part-paid";
          pDirty = true;
        }
        if (!Array.isArray(primary.raw_cells) || Math.abs(parseMoneyLocal_(primary.raw_cells[1]) - targetFullNet) > 0.02 || String(primary.raw_cells[5] || "") !== "Part-paid") pDirty = true;
        if (Number(primary.days_to_pay) !== balDays) {
          primary.days_to_pay = balDays;
          pDirty = true;
        }
        for (const sib of matching) {
          if (sib.id !== primary.id) {
            repo.removeExpense(job.id, sib.id);
            pDirty = true;
          }
        }
        const prevSig = JSON.stringify(existingTr.map((t) => [t.amount_net, t.expected_or_paid_date, t.override_payment_date, t.status]));
        const nextSig = JSON.stringify(dbTr.map((t) => [t.amount_net, t.expected_or_paid_date, t.override_payment_date, t.status]));
        if (pDirty || prevSig !== nextSig) {
          if (pDirty) {
            repo.syncExpenseRawCells(primary);
            repo.upsertExpense(primary);
          }
          repo.setTranchesForParent("ap_job_expense", primary.id, dbTr, {
            accountingDirectCostId: primary.accounting_direct_cost_id || null,
          });
          repo.markJobTabDirty("Confirmed");
          totalUpdated++;
          logDetails.push(
            `[Confirmed] Consolidated part-payment for ${job.customer_name} | ${job.job_name} (${exp.ref || txnId}) into ${dbTr.length} tranche(s).`
          );
        }
        continue;
      }

      const primary =
        matching.find((e) => !String(e.status || "").toLowerCase().includes("balance")) || matching[0];
      const existingBal = matching.find(
        (e) => e.id !== primary.id && String(e.status || "").toLowerCase().includes("balance")
      );
      const recD = parseDateAnyLocal_(exp.recDate || primary.received_date);
      const payD = parseDateAnyLocal_(exp.payDate);
      const paidDays =
        recD && payD
          ? Math.max(0, Math.round((payD.getTime() - recD.getTime()) / 86400000))
          : Number(primary.days_to_pay) || 0;
      const dueD = parseDateAnyLocal_(exp.dueDate);
      const apRunCfgExp = extractApPaymentRunConfig(repo?.tenantKeyInfo);
      let balDays =
        recD && dueD ? Math.max(0, Math.round((dueD.getTime() - recD.getTime()) / 86400000)) : 0;
      if (recD && dueD && apRunCfgExp && apRunCfgExp.mode !== "terms") {
        const dueYmd = `${dueD.getUTCFullYear()}-${String(dueD.getUTCMonth() + 1).padStart(2, "0")}-${String(dueD.getUTCDate()).padStart(2, "0")}`;
        const snappedYmd = computeScheduledApRunDateYmd(dueYmd, apRunCfgExp);
        if (snappedYmd && snappedYmd !== dueYmd) {
          const snappedD = parseDateAnyLocal_(snappedYmd);
          if (snappedD) balDays = Math.max(0, Math.round((snappedD.getTime() - recD.getTime()) / 86400000));
        }
      }

      if (
        String(primary.status || "") === "Part-paid (paid)" &&
        Math.abs(parseMoneyLocal_(primary.amount) - targetPaidNet) < 0.05 &&
        existingBal &&
        String(existingBal.status || "") === "Part-paid (balance)" &&
        Math.abs(parseMoneyLocal_(existingBal.amount) - targetDueNet) < 0.05 &&
        Number(existingBal.days_to_pay) === balDays
      ) {
        continue;
      }

      primary.amount = targetPaidNet;
      clearExpenseAmountFormulas_(primary);
      primary.status = "Part-paid (paid)";
      primary.days_to_pay = paidDays;
      repo.syncExpenseRawCells(primary);
      repo.upsertExpense(primary);

      if (existingBal) {
        existingBal.description = exp.desc;
        existingBal.amount = targetDueNet;
        clearExpenseAmountFormulas_(existingBal);
        existingBal.vat_applicable = primary.vat_applicable || "Yes";
        existingBal.received_date = primary.received_date;
        existingBal.days_to_pay = balDays;
        existingBal.status = "Part-paid (balance)";
        repo.syncExpenseRawCells(existingBal);
        repo.upsertExpense(existingBal);
      } else {
        const createdBal = {
          id: repo.newUuid(),
          client_id: repo.clientId,
          client_name: repo.clientName,
          job_id: job.id,
          retainer_period_id: primary.retainer_period_id || null,
          accounting_direct_cost_id: primary.accounting_direct_cost_id || null,
          row_offset: primary.row_offset ?? null,
          slot_index: null,
          slot_order: (Number(primary.slot_order) || 0) + 1,
          description: exp.desc,
          amount: targetDueNet,
          vat_applicable: primary.vat_applicable || "Yes",
          received_date: primary.received_date,
          days_to_pay: balDays,
          status: "Part-paid (balance)",
          external_app_id: txnId,
          is_placeholder: false,
          ...(primary.cost_category !== undefined ? { cost_category: primary.cost_category } : {}),
          raw_cells: [],
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: { ...(primary.field_notes?._costCategory !== undefined ? { _costCategory: primary.field_notes._costCategory } : {}), ...(primary.field_notes?._costCategoryExplicit !== undefined ? { _costCategoryExplicit: primary.field_notes._costCategoryExplicit } : {}) },
          semantic_formulas: {},
        };
        repo.syncExpenseRawCells(createdBal);
        const bm = lookupAccBillMeta_(repo, txnId);
        resolveExpenseAutoCostCategoryForRepo(repo, { accountCode: bm?.accountCode ?? primary.account_code, accountName: bm?.accountName ?? primary.account_name }, createdBal, { jobExpensesReady: Boolean(repo?.directCostsV2Status?.jobExpensesReady) });
        repo.upsertExpense(createdBal);
      }

      const norm = normalizeJobItemsOrder({
        tabName: "Confirmed",
        job,
        retainerPeriods: repo.getPeriodsForJob(job.id),
        seriesRecord:
          job.retainer_series_id || job.series_id
            ? repo.seriesById.get(job.retainer_series_id || job.series_id)
            : null,
        invoices: repo.getInvoicesForJob(job.id),
        expenses: repo.getExpensesForJob(job.id),
        kinds: ["expense"],
      });
      const maxExpOff = norm.expenses.reduce((mx, e) => Math.max(mx, Number(e.row_offset) || 0), 0);
      for (const ne of norm.expenses) {
        repo.syncExpenseRawCells(ne);
        repo.upsertExpense(ne);
      }
      if (!isFixedRetainerJob_(repo, job) && maxExpOff > (Number(job.sheet_child_row_count) || 0)) {
        syncProjectChildRowExtraFields(job, maxExpOff);
        repo.upsertJob("Confirmed", job);
      }
      repo.markJobTabDirty("Confirmed");
      totalUpdated++;
      logDetails.push(
        `[Confirmed] Applied part-payment split for ${job.customer_name} | ${job.job_name} (${exp.ref || txnId})`
      );
    }
  }

  for (const job of repo.confirmedJobs) {
    const exps = repo.getExpensesForJob(job.id);

    for (const [txnId, fullExp] of fullyPaidMap.entries()) {
      const matching = exps.filter((e) => String(e.external_app_id || "").trim() === txnId);
      if (matching.length === 0) continue;
      const sumAmts = round2_(matching.reduce((s, e) => s + parseMoneyLocal_(e.amount), 0));
      const isClearedByCredit = matching.length > 1 && sumAmts > fullExp.rawNet + 0.05;
      if (isClearedByCredit && !repo.paymentTranchesReady) {
        const balItem = matching.find((e) => String(e.status || "").toLowerCase().includes("balance"));
        if (balItem) {
          repo.removeExpense(job.id, balItem.id);
          for (const rem of matching.filter((e) => e.id !== balItem.id)) {
            rem.status = "Paid";
            repo.syncExpenseRawCells(rem);
            repo.upsertExpense(rem);
          }
          repo.markJobTabDirty("Confirmed");
          totalUpdated++;
          logDetails.push(`[Confirmed] Cleared credit-note balance for ${job.customer_name} | ${job.job_name} (${txnId})`);
          continue;
        }
      }

      if (repo.paymentTranchesReady) {
        const primary =
          matching.find((e) => !String(e.status || "").toLowerCase().includes("balance")) || matching[0];
        const existingTr = repo.getTranchesForParent("ap_job_expense", primary.id);
        const hasPartPaid =
          matching.some((e) => String(e.status || "").toLowerCase().includes("part-paid")) ||
          existingTr.length > 0;
        if (!hasPartPaid) continue;
        const existingTrSum = round2_(existingTr.reduce((s, t) => s + (Number(t?.amount_net) || 0), 0));
        const rawFullAmt =
          matching.length > 1
            ? round2_(matching.reduce((s, e) => s + parseMoneyLocal_(e.amount), 0))
            : parseMoneyLocal_(primary.amount);
        const clearedOrReducedByCredit =
          Number.isFinite(Number(fullExp.rawNet)) &&
          Number(fullExp.rawNet) >= 0 &&
          rawFullAmt > Number(fullExp.rawNet) + 0.05;
        const fullAmt = clearedOrReducedByCredit ? round2_(fullExp.rawNet) : rawFullAmt;
        const singleProviderPayment = Array.isArray(fullExp.payments) && fullExp.payments.length === 1;
        const multiProviderPayments = Array.isArray(fullExp.payments) && fullExp.payments.length >= 2;
        const existingTrMatchesTarget = Math.abs(existingTrSum - fullAmt) <= 0.05;
        const existingTrAllPaid =
          existingTr.length >= 2 &&
          existingTr.every(
            (t) => String(t?.status || "").toLowerCase() === "paid" && t?.tranche_kind === "actual_settled"
          );
        if (
          String(primary.status || "") === "Paid" &&
          matching.length === 1 &&
          Math.abs(parseMoneyLocal_(primary.amount) - fullAmt) <= 0.02 &&
          existingTrAllPaid &&
          existingTrMatchesTarget &&
          !singleProviderPayment &&
          !multiProviderPayments
        ) {
          continue;
        }
        if (matching.length > 1 || clearedOrReducedByCredit) {
          primary.amount = fullAmt;
          clearExpenseAmountFormulas_(primary);
          for (const sib of matching) {
            if (sib.id !== primary.id) repo.removeExpense(job.id, sib.id);
          }
        }
        primary.status = "Paid";
        const recD = parseDateAnyLocal_(fullExp.recDate || primary.received_date);
        const payD = parseDateAnyLocal_(fullExp.payDate);
        if (recD && payD) {
          primary.days_to_pay = Math.max(0, Math.round((payD.getTime() - recD.getTime()) / 86400000));
        }
        repo.syncExpenseRawCells(primary);
        repo.upsertExpense(primary);
        if (multiProviderPayments) {
          const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
          const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
          const vatYes = /^yes|true|1|y$/i.test(String(primary.vat_applicable ?? "Yes"));
          const rawBillNet = Number(fullExp.rawNet) || fullAmt;
          const shareRatio =
            matching.length === 1 && rawBillNet > 0.01 && Math.abs(fullAmt - rawBillNet) > 0.05 && fullAmt < rawBillNet
              ? fullAmt / rawBillNet
              : 1;
          const scaledGross = shareRatio !== 1 ? round2_((fullExp.rawGross || fullAmt) * shareRatio) : (fullExp.rawGross || fullAmt);
          const scaledPayments = shareRatio !== 1
            ? fullExp.payments.map((p) => ({ ...p, amount: round2_((Number(p.amount) || 0) * shareRatio) }))
            : fullExp.payments;
          const compiledPaid = compileAccountingPaymentsToTranches({
            parentNetAmount: fullAmt,
            parentGrossAmount: scaledGross,
            vatRate: effVatRate,
            vatApplicable: vatYes,
            payments: scaledPayments,
            amountPaidGross: scaledGross,
            amountDueGross: 0,
            fallbackPaidDateYmd: normalizePaymentDateYmd(fullExp.payDate),
          });
          repo.setTranchesForParent(
            "ap_job_expense",
            primary.id,
            compiledPaid.tranches.map((t, idx) => ({
              domain: "ap_job_expense",
              job_expense_id: primary.id,
              accounting_direct_cost_id: primary.accounting_direct_cost_id || null,
              external_payment_id: t.externalPaymentId || "",
              tranche_index: idx,
              tranche_kind: "actual_settled",
              amount_net: t.amountNet,
              amount_vat: t.amountVat,
              amount_gross: t.amountGross,
              of_which_recharged: 0,
              expected_or_paid_date: t.expectedOrPaidDate || "",
              override_payment_date: "",
              status: "paid",
              notes: t.notes || "",
            }))
          );
        } else if (existingTr.length >= 2 && !singleProviderPayment && existingTrMatchesTarget) {
          const fallbackPayYmd = normalizePaymentDateYmd(fullExp.payDate) || null;
          repo.setTranchesForParent(
            "ap_job_expense",
            primary.id,
            existingTr.map((t, idx) => ({
              ...t,
              tranche_index: idx,
              tranche_kind: "actual_settled",
              status: "paid",
              expected_or_paid_date: String(t.status || "").toLowerCase() === "paid" ? (t.expected_or_paid_date || fallbackPayYmd || "") : (fallbackPayYmd || ""),
              override_payment_date: "",
            }))
          );
        } else if (matching.length >= 2 && !singleProviderPayment && !clearedOrReducedByCredit) {
          const vatRateNum = Number(repo?.tenantKeyInfo?.vat_rate);
          const effVatRate = Number.isFinite(vatRateNum) && vatRateNum > 0 ? vatRateNum : 0.2;
          const vatYes = /^yes|true|1|y$/i.test(String(primary.vat_applicable ?? "Yes"));
          const fallbackPayYmd = normalizePaymentDateYmd(fullExp.payDate) || null;
          repo.setTranchesForParent(
            "ap_job_expense",
            primary.id,
            matching.map((m, idx) => {
              const isBal = String(m.status || "").toLowerCase().includes("balance");
              const mRec = parseDateAnyLocal_(m.received_date || fullExp.recDate);
              const mDtp = Number.isFinite(Number(m.days_to_pay)) ? Math.max(0, Number(m.days_to_pay)) : 0;
              const legDate = isBal && fallbackPayYmd
                ? fallbackPayYmd
                : mRec
                  ? normalizePaymentDateYmd(new Date(mRec.getTime() + mDtp * 86400000))
                  : fallbackPayYmd;
              const net = round2_(parseMoneyLocal_(m.amount));
              const vat = vatYes ? round2_(net * effVatRate) : 0;
              return {
                domain: "ap_job_expense",
                job_expense_id: primary.id,
                accounting_direct_cost_id: primary.accounting_direct_cost_id || null,
                external_payment_id: "",
                tranche_index: idx,
                tranche_kind: "actual_settled",
                amount_net: net,
                amount_vat: vat,
                amount_gross: round2_(net + vat),
                of_which_recharged: 0,
                expected_or_paid_date: legDate || "",
                override_payment_date: "",
                status: "paid",
                notes: isBal ? "Final balance paid" : `Part payment ${idx + 1}`,
              };
            })
          );
        } else if (existingTr.length > 0) {
          repo.setTranchesForParent("ap_job_expense", primary.id, []);
        }
        repo.markJobTabDirty("Confirmed");
        totalUpdated++;
        logDetails.push(
          clearedOrReducedByCredit
            ? `[Confirmed] Cleared credit-note balance for ${job.customer_name} | ${job.job_name} (${txnId})`
            : `[Confirmed] Resolved part-paid balance to Paid for ${job.customer_name} | ${job.job_name} (${txnId})`
        );
        continue;
      }

      const balSlots = matching.filter((e) => String(e.status || "").toLowerCase().includes("balance"));
      const anyPartPaid = matching.some((e) => String(e.status || "").toLowerCase().includes("part-paid"));
      const recD = parseDateAnyLocal_(fullExp.recDate);
      const payD = parseDateAnyLocal_(fullExp.payDate);
      const finalDays = recD && payD ? Math.max(0, Math.round((payD.getTime() - recD.getTime()) / 86400000)) : null;
      const anyDaysMismatch =
        matching.length > 1 &&
        finalDays !== null &&
        !matching.some((m) => parseInt(m.days_to_pay, 10) === finalDays);
      if (balSlots.length === 0 && !anyPartPaid && !anyDaysMismatch) continue;

      let jobUpdated = false;
      const selfHealSlot =
        balSlots.length === 0 && anyDaysMismatch ? matching[matching.length - 1] : null;
      for (const mExp of matching) {
        const isBal = String(mExp.status || "").toLowerCase().includes("balance");
        let expDirty = false;
        if (String(mExp.status || "") !== "Paid") {
          mExp.status = "Paid";
          expDirty = true;
        }
        if ((isBal || mExp === selfHealSlot || (balSlots.length === 0 && anyPartPaid)) && finalDays !== null && parseInt(mExp.days_to_pay, 10) !== finalDays) {
          mExp.days_to_pay = finalDays;
          expDirty = true;
        }
        if (expDirty) {
          repo.syncExpenseRawCells(mExp);
          repo.upsertExpense(mExp);
          jobUpdated = true;
        }
      }
      if (jobUpdated) {
        repo.markJobTabDirty("Confirmed");
        totalUpdated++;
        logDetails.push(`[Confirmed] Resolved part-paid balance to Paid for ${job.customer_name} | ${job.job_name} (${txnId})`);
      }
    }
  }

  if (touchedItemIds.size > 0) repo.reconcileContractorEntriesFromItemNotes([...touchedItemIds]);
  return { count: totalUpdated, logs: logDetails };
}

// ============================================================================
// 4. AUTO-TICK + PUSH EXPENSE DETAILS ON REPO
// ============================================================================

function evaluateDirCompAndAutoTick_(repo, { alertGrid = undefined, keyInfoGrid = undefined, lookbackVal = undefined, autoTick = false, useExistingManualTicks = false } = {}) {
  const seedTabs = buildMasterComparisonSeedGridsFromBundle(repo.masterBundle);
  const dirCompSeed = (seedTabs.DirComp || []).map((r) => (Array.isArray(r) ? [...r] : []));
  while (dirCompSeed.length <= 4) dirCompSeed.push([]);
  while (dirCompSeed[1].length <= 4) dirCompSeed[1].push("");
  if (
    lookbackVal !== undefined &&
    lookbackVal !== null &&
    String(lookbackVal).trim() !== "" &&
    (!useExistingManualTicks || String(dirCompSeed[1][0] ?? "").trim() === "")
  ) {
    dirCompSeed[1][0] = lookbackVal;
  }
  dirCompSeed[1][4] = true;

  const domainRes = evaluateRelationalDirDomain({
    clientId: repo.clientId,
    clientName: repo.clientName,
    masterBundle: repo.masterBundle,
    confCalcsGrid: [],
    outgoingsGrid: [],
    outgNotesGrid: [],
    keyInfoGrid,
    jnlAppListSeed: seedTabs.JnlAppList || [],
    dirDashListSeed: seedTabs.DirDashList || [],
    dirCompSeed,
    entityInputs: repo.buildComparisonEntityInputs(),
  });

  // Left-side flag columns (AO..AV in leftEvalRows[i].flagCells = [0..7])
  const settings = readExpDiscrepancySettings_(alertGrid);
  const rawHeaders = dirCompSeed[4] || [];
  const normHeaders = rawHeaders.map((h) => String(h ?? "").trim().replace(/\s+/g, " "));
  const foundPushCol = normHeaders.findIndex((h) => h.toLowerCase() === "push?");
  const colPush = foundPushCol !== -1 ? foundPushCol : 55;

  let dashCount = 0;
  const rows = [];
  for (let i = 0; i < (domainRes.leftBaseRows || []).length; i++) {
    const base = domainRes.leftBaseRows[i] || [];
    const cmp = domainRes.leftEvalRows?.[i]?.compareCells || [];
    const fl = domainRes.leftEvalRows?.[i]?.flagCells || [];

    const flags = {
      "Missing cost?": fl[0] === 1,
      "Duplicate app ID?": fl[1] === 1,
      "Descr. mismatch?": fl[2] === 1,
      "Descr. Mismatch?": fl[2] === 1,
      "Amount mismatch?": fl[3] === 1,
      "Vat mismatch?": fl[4] === 1,
      "VAT mismatch?": fl[4] === 1,
      "Rec date mismatch?": fl[5] === 1,
      "Pay date mismatch?": fl[6] === 1,
      "Status mismatch?": fl[7] === 1,
    };

    // Final dashboard count: 7 flags (excludes Vat mismatch)
    if (fl[0] === 1 || fl[1] === 1 || fl[2] === 1 || fl[3] === 1 || fl[5] === 1 || fl[6] === 1 || fl[7] === 1) {
      dashCount++;
    }

    const rawTick = dirCompSeed[5 + i]?.[colPush];
    let pushTicked = useExistingManualTicks
      ? rawTick === true || String(rawTick ?? "").trim().toUpperCase() === "TRUE"
      : false;
    if (autoTick) {
      const isExcluded = settings.exclude.some((hdr) => Boolean(flags[hdr]));
      if (!isExcluded && settings.include.some((hdr) => Boolean(flags[hdr]))) {
        pushTicked = true;
      }
    }

    rows.push({
      rowIndex0: i,
      base,
      cmp,
      flags,
      pushTicked,
      isMissing: flags["Missing cost?"],
      isDuplicate: flags["Duplicate app ID?"],
      isDescMismatch: flags["Descr. mismatch?"],
      hasAnyMismatch: fl[2] === 1 || fl[3] === 1 || fl[5] === 1 || fl[6] === 1 || fl[7] === 1,
    });
  }

  return { domainRes, dirCompSeed, colPush, rows, dashCount, appCount: 0, settings };
}

export function updateOutgoingsNoteCellForExpense_(repo, item, colIdx, headerDate, appData, { updateValue = true, skipAmtDesc = false, forceDescUpdate = false, nowDate = new Date(), absorbedCommMatches = null } = {}) {
  const currentVal = parseMoneyLocal_(readOutgoingAmount_(repo, item, colIdx));
  const originalNote = readOutgoingNote_(repo, item, colIdx) || "";
  const timestamp = formatNoteTsLocal_(nowDate);

  const firstDataIdx = originalNote.indexOf("{App ID:");
  let topAuditText = "";
  let bottomDataText = "";
  if (firstDataIdx !== -1) {
    topAuditText = originalNote.substring(0, firstDataIdx).trim();
    bottomDataText = originalNote.substring(firstDataIdx).trim();
  } else if (originalNote.includes("{") && originalNote.includes("}")) {
    bottomDataText = originalNote.trim();
  } else {
    topAuditText = originalNote.trim();
  }

  let rawBlocks = bottomDataText.split(/(?=\{App ID:)/).map((s) => s.trim()).filter(Boolean);
  const existingGapBefore =
    rawBlocks.find((b) => /^(?:UNRECON-GAP|PLACE-GAP|MANUAL-GAP)/i.test(b.match(/\{App ID:\s*(.*?)\}/)?.[1]?.trim() || "")) ||
    null;

  const parsedPlaceholders = [];
  for (let idx = 0; idx < rawBlocks.length; idx++) {
    const blk = rawBlocks[idx];
    const idInBlk = String(blk.match(/\{App ID:\s*(.*?)\}/)?.[1] || "").trim();
    if (!isPlaceholderExpenseId_(idInBlk)) continue;
    const amt = parseFloat(blk.match(/\{Amt:\s*(.*?)\}/)?.[1] || "") || 0;
    parsedPlaceholders.push({
      idx,
      raw: blk,
      appId: idInBlk,
      amt,
      isComm: idInBlk.toUpperCase().startsWith("PLACE-COMM-"),
    });
  }

  const commPlaceholders = parsedPlaceholders.filter((p) => p.isComm);
  const otherPlaceholders = parsedPlaceholders.filter((p) => !p.isComm);
  const incomingAmt = parseFloat(appData.amt) || 0;

  let absorbedSet = new Set();
  const absorbedCommList = [];

  if (appData.id && incomingAmt > 0) {
    if (commPlaceholders.length === 0) {
      for (const p of otherPlaceholders) absorbedSet.add(p.idx);
    } else {
      const descHintsComm = /\bcommission\b/i.test(String(appData.desc || ""));
      const sumComm = commPlaceholders.reduce((s, p) => s + p.amt, 0);
      const bestComm = [...commPlaceholders].sort(
        (a, b) => Math.abs(a.amt - incomingAmt) - Math.abs(b.amt - incomingAmt)
      )[0];
      const bestCommDiff = bestComm ? Math.abs(bestComm.amt - incomingAmt) : Infinity;

      if (otherPlaceholders.length === 0) {
        if (bestComm && bestCommDiff <= 5.0) {
          absorbedSet.add(bestComm.idx);
          absorbedCommList.push(bestComm);
        } else if (Math.abs(sumComm - incomingAmt) <= 5.0 || commPlaceholders.length === 1) {
          for (const p of commPlaceholders) {
            absorbedSet.add(p.idx);
            absorbedCommList.push(p);
          }
        } else if (bestComm) {
          absorbedSet.add(bestComm.idx);
          absorbedCommList.push(bestComm);
        }
      } else {
        const otherSum = otherPlaceholders.reduce((s, p) => s + p.amt, 0);
        const otherDiff = Math.abs(otherSum - incomingAmt);
        const combinedDiff = Math.abs((otherSum + sumComm) - incomingAmt);

        if (bestComm && bestCommDiff <= 5.0 && (descHintsComm || (bestCommDiff < otherDiff && otherDiff > 5.0))) {
          absorbedSet.add(bestComm.idx);
          absorbedCommList.push(bestComm);
        } else if (combinedDiff <= 5.0 && otherDiff > 5.0) {
          for (const p of otherPlaceholders) absorbedSet.add(p.idx);
          for (const p of commPlaceholders) {
            absorbedSet.add(p.idx);
            absorbedCommList.push(p);
          }
        } else {
          for (const p of otherPlaceholders) absorbedSet.add(p.idx);
        }
      }
    }
  }

  let replacingManualAmount = 0;
  for (const p of parsedPlaceholders) {
    if (absorbedSet.has(p.idx)) replacingManualAmount += p.amt;
  }

  const existingRealAmount = appData.id && bottomDataText.includes(`{App ID: ${appData.id}`) ? getSpecificAppAmount_(bottomDataText, appData.id) : 0;
  let targetTotal = currentVal;
  if (updateValue && !skipAmtDesc) {
    const amtDiff = incomingAmt - existingRealAmount;
    if (amtDiff > 0) targetTotal = currentVal + (amtDiff - Math.min(amtDiff, replacingManualAmount));
    else targetTotal = currentVal + amtDiff;
    targetTotal = round2_(targetTotal);
  }

  if (absorbedSet.size > 0) {
    rawBlocks = rawBlocks.filter((_, idx) => !absorbedSet.has(idx));
  }

  if (absorbedCommList.length > 0 && item) {
    const resolvedYm =
      (typeof repo?.getYmForColIdx === "function" ? repo.getYmForColIdx(colIdx) : "") ||
      (headerDate instanceof Date && !Number.isNaN(headerDate.getTime())
        ? `${headerDate.getFullYear()}-${String(headerDate.getMonth() + 1).padStart(2, "0")}`
        : "");
    const absorbedCommAmt = round2_(absorbedCommList.reduce((s, p) => s + (Number(p.amt) || 0), 0));
    if (resolvedYm && item.raw_scalars?._commissionProjectedByYm && typeof item.raw_scalars._commissionProjectedByYm === "object") {
      const nextProj = { ...item.raw_scalars._commissionProjectedByYm };
      if (Object.prototype.hasOwnProperty.call(nextProj, resolvedYm)) {
        const rem = round2_(Math.max(0, (Number(nextProj[resolvedYm]) || 0) - absorbedCommAmt));
        if (rem > 0.005) nextProj[resolvedYm] = rem;
        else delete nextProj[resolvedYm];
        item.raw_scalars = { ...item.raw_scalars };
        if (Object.keys(nextProj).length > 0) item.raw_scalars._commissionProjectedByYm = nextProj;
        else delete item.raw_scalars._commissionProjectedByYm;
        repo?.upsertOutgoingItem?.(item);
        repo?.markOutgoingItemsDirty?.();
      }
    }
    if (Array.isArray(absorbedCommMatches)) {
      for (const cb of absorbedCommList) {
        absorbedCommMatches.push({
          placeCommAppId: cb.appId,
          externalBillId: appData.id,
          billStatus: appData.status,
          billDate: appData.date,
          billPaidDate: appData.datePaid,
          billAmount: appData.amt,
          outgoingItemId: item.id,
          periodYm: resolvedYm,
        });
      }
    }
  }

  const matchingIndices = [];
  rawBlocks.forEach((b, idx) => {
    if (b.includes(`{App ID: ${appData.id}}`) || b.includes(`{App ID: ${appData.id}-P1}`) || b.includes(`{App ID: ${appData.id}-bal}`)) {
      matchingIndices.push(idx);
    }
  });
  const appIdx = matchingIndices.length > 0 ? matchingIndices[0] : -1;
  let descToUse = appData.desc;

  if (appIdx !== -1) {
    const existingBlock = rawBlocks[appIdx];
    const existingStatus = (existingBlock.match(/\{Status:\s*(.*?)\}/i)?.[1] || "").trim().toLowerCase();
    const isPartPaid = existingStatus.includes("part-paid") || matchingIndices.some((i) => /part-paid/i.test(rawBlocks[i]));
    const incomingStatus = String(appData.status || "").toLowerCase();
    if ((isPartPaid || matchingIndices.length > 1) && (incomingStatus === "received" || incomingStatus === "authorised")) {
      return { note: originalNote, updated: false };
    }
    if (!forceDescUpdate) {
      const dm = existingBlock.match(/\{Description: (.*?)\}/s);
      if (dm?.[1]) {
        let ex = dm[1];
        if (ex.endsWith("}")) ex = ex.slice(0, -1);
        descToUse = ex.trim();
      }
    }
  }

  const recTiming = String(item.invoice_timing || "Curr");
  const payTiming = String(item.payment_timing || "Curr");
  let recDateStr = fmtDate_(appData.date);
  let payDateStr = fmtDate_(appData.datePaid);
  if (!recDateStr || !payDateStr) {
    const anchorDate = (appData.date && parseDateAnyLocal_(appData.date)) || headerDate;
    const est = calculateEstDates_(anchorDate, recTiming, payTiming);
    if (!recDateStr) recDateStr = est.rec;
    if (!payDateStr) payDateStr = est.pay;
  }

  if (matchingIndices.length > 1) {
    const anyMatchesPay = matchingIndices.some((idx) => (rawBlocks[idx].match(/\{Pay date:\s*([^}]+)\}/i)?.[1] || "").trim() === payDateStr);
    const balIdx = matchingIndices.find((idx) => /balance|-bal\}/i.test(rawBlocks[idx]));
    const targetPayIdx = anyMatchesPay ? -1 : (balIdx !== undefined ? balIdx : matchingIndices[matchingIndices.length - 1]);
    for (const idx of matchingIndices) {
      let b = rawBlocks[idx].replace(/\{App ID:\s*[^}]+\}/, `{App ID: ${sanitizeOutgoingsNoteField_(appData.id)}}`);
      if (appData.status) b = b.replace(/\{Status:\s*[^}]+\}/, `{Status: ${sanitizeOutgoingsNoteField_(appData.status)}}`);
      if (recDateStr) b = b.replace(/\{Rec date:\s*[^}]+\}/, `{Rec date: ${sanitizeOutgoingsNoteField_(recDateStr)}}`);
      if (idx === targetPayIdx && payDateStr) b = b.replace(/\{Pay date:\s*[^}]+\}/, `{Pay date: ${sanitizeOutgoingsNoteField_(payDateStr)}}`);
      if (forceDescUpdate && descToUse) b = b.replace(/\{Description:\s*[^}]+\}/, `{Description: ${sanitizeOutgoingsNoteField_(descToUse)}}`);
      rawBlocks[idx] = b;
    }
  } else {
    const newBlk = `{App ID: ${sanitizeOutgoingsNoteField_(appData.id)}}{Amt: ${sanitizeOutgoingsNoteField_(appData.amt)}}{Status: ${sanitizeOutgoingsNoteField_(appData.status)}}{Rec date: ${sanitizeOutgoingsNoteField_(recDateStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payDateStr)}}{Description: ${sanitizeOutgoingsNoteField_(descToUse)}}`;
    if (appIdx !== -1) {
      const existingBlock = rawBlocks[appIdx];
      const descEndMatch = existingBlock.match(/\{Description:[\s\S]*?\}/);
      let trailingNote = "";
      if (descEndMatch) {
        trailingNote = existingBlock.slice(descEndMatch.index + descEndMatch[0].length);
      }
      rawBlocks[appIdx] = trailingNote ? `${newBlk}${trailingNote}` : newBlk;
    } else {
      rawBlocks.push(newBlk);
    }
  }

  let sumRealApps = 0;
  for (const blk of rawBlocks) {
    const idInBlk = String(blk.match(/\{App ID:\s*(.*?)\}/)?.[1] || "").trim();
    if (/^(?:UNRECON-GAP|PLACE-GAP|MANUAL-GAP)/i.test(idInBlk)) continue;
    if (isPlaceholderExpenseId_(idInBlk) && commPlaceholders.length === 0) continue;
    const m = blk.match(/\{Amt:\s*(.*?)\}/);
    if (m?.[1]) sumRealApps += parseFloat(m[1]) || 0;
  }
  const gap = targetTotal - sumRealApps;
  if (Math.abs(gap) > 0.05) {
    const today = new Date(nowDate);
    const curMStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const curPayStr = fmtDate_(today.getDate() > 20 ? new Date(today.getFullYear(), today.getMonth() + 1, 28) : new Date(today.getFullYear(), today.getMonth(), 28));
    const estDates = calculateEstDates_(headerDate, recTiming, payTiming);
    let gapID = "";
    let gapStatus = "";
    if (existingGapBefore) {
      gapID = existingGapBefore.match(/\{App ID:\s*(.*?)\}/i)?.[1]?.trim() || "UNRECON-GAP";
      gapStatus = existingGapBefore.match(/\{Status:\s*(.*?)\}/i)?.[1]?.trim() || "";
      const oldRec = existingGapBefore.match(/\{Rec date:\s*(.*?)\}/i)?.[1]?.trim();
      if (oldRec) estDates.rec = oldRec;
      const oldPay = existingGapBefore.match(/\{Pay date:\s*(.*?)\}/i)?.[1]?.trim();
      const oldPayD = oldPay ? parseDateAnyLocal_(oldPay) : null;
      if (oldPayD && oldPayD >= curMStart) estDates.pay = oldPay;
      else if ((parseDateAnyLocal_(estDates.pay) || new Date(0)) < curMStart) estDates.pay = curPayStr;
    } else {
      const dStr = headerDate instanceof Date ? `${MONTHS_SHORT_3[headerDate.getMonth()]}-${String(headerDate.getFullYear()).slice(-2)}` : "UNK";
      const rCode = String(item.name || "Row").slice(0, 5).replace(/[^a-zA-Z0-9]/g, "");
      gapID = `UNRECON-GAP-${dStr}-${rCode}-${Math.floor(1000 + Math.random() * 9000)}`;
      if ((parseDateAnyLocal_(estDates.pay) || new Date(0)) < curMStart) estDates.pay = curPayStr;
    }
    rawBlocks.push(`{App ID: ${sanitizeOutgoingsNoteField_(gapID)}}{Amt: ${gap.toFixed(2)}}{Status: ${sanitizeOutgoingsNoteField_(gapStatus)}}{Rec date: ${sanitizeOutgoingsNoteField_(estDates.rec)}}{Pay date: ${sanitizeOutgoingsNoteField_(estDates.pay)}}{Description: Manual/Unaccounted balance (Gap)}`);
  }

  let newTop = topAuditText;
  const valChanged = updateValue && Math.abs(currentVal - targetTotal) > 0.001;
  if (valChanged) {
    const auditMsg = `${timestamp}: Value updated from ${currentVal} to ${targetTotal}`;
    newTop = newTop ? `${auditMsg}\n${newTop}` : auditMsg;
  }
  const newBottom = rawBlocks.join("\n\n");
  const finalNote = newTop && newBottom ? `${newTop}\n\n${newBottom}` : newTop || newBottom;

  const noteChanged = finalNote !== originalNote;
  if (noteChanged || valChanged) {
    writeOutgoingCell_(repo, item, colIdx, {
      nextNote: noteChanged ? finalNote : undefined,
      nextAmount: valChanged ? targetTotal : undefined,
    });
  }
  return { note: finalNote, updated: noteChanged || valChanged };
}

function createOutgoingsContractorRow_(repo, appData, nowDate = new Date()) {
  const contractors = getContractorItems_(repo);
  const startRowNum = 13;
  const maxContractorRow = 110;
  let lastPopulatedRowNum = startRowNum - 1;
  let maxSortOrder = maxContractorRow;
  for (const it of contractors) {
    const so = Number(it.sort_order) || 0;
    if (so > maxSortOrder) maxSortOrder = so;
    const rn = Number(it.sheet_row_num) || 0;
    if (rn < startRowNum || rn > maxContractorRow) continue;
    const rs = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
    const colA = String(Object.prototype.hasOwnProperty.call(rs, "0") ? rs["0"] : (it.name ?? "")).trim();
    const colB = String(Object.prototype.hasOwnProperty.call(rs, "1") ? rs["1"] : "").trim();
    const colC = String(Object.prototype.hasOwnProperty.call(rs, "2") ? rs["2"] : "").trim();
    const colD = String(Object.prototype.hasOwnProperty.call(rs, "3") ? rs["3"] : "").trim();
    if (colA || colB || colC || colD) {
      if (rn > lastPopulatedRowNum) lastPopulatedRowNum = rn;
    }
  }
  const candidateRow = lastPopulatedRowNum + 1;
  const targetRowNum = candidateRow <= maxContractorRow ? candidateRow : null;

  const existingAtTarget =
    targetRowNum !== null
      ? (repo.outgoingItems || []).find((it) => Number(it?.sheet_row_num) === targetRowNum)
      : null;

  const appDateObj = parseDateAnyLocal_(appData.date) || new Date(nowDate);
  const targetYm = formatGasDate(appDateObj, "Europe/London", "yyyy-MM");
  const targetColIdx = repo.getColIdxForYm(targetYm);
  const headerByCol = getOutgoingsMonthHeaders_(repo);
  const vatStatus = parseFloat(appData.vat) > 0 ? "Yes" : "No";

  const newItem = {
    id: existingAtTarget?.id || repo.newUuid(),
    client_id: repo.clientId,
    client_name: repo.clientName,
    section: "contractor",
    sort_order: existingAtTarget?.sort_order ?? (targetRowNum !== null ? targetRowNum - 1 : maxSortOrder + 1),
    sheet_row_num: targetRowNum,
    name: appData.desc,
    vat_applicable: vatStatus,
    invoice_timing: "Next",
    payment_timing: "Next",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: existingAtTarget?.monthly_amounts ? { ...existingAtTarget.monthly_amounts } : {},
    monthly_ym_amounts: existingAtTarget?.monthly_ym_amounts ? { ...existingAtTarget.monthly_ym_amounts } : {},
    fy_totals: existingAtTarget?.fy_totals ? { ...existingAtTarget.fy_totals } : {},
    raw_scalars: {
      "0": appData.desc,
      "1": vatStatus,
      "2": "Next",
      "3": "Next",
      "4": 1,
      "5": 1,
    },
    custom_formulas: existingAtTarget?.custom_formulas ? { ...existingAtTarget.custom_formulas } : {},
    cell_notes: existingAtTarget?.cell_notes ? { ...existingAtTarget.cell_notes } : {},
    field_notes: existingAtTarget?.field_notes ? { ...existingAtTarget.field_notes } : {},
    field_formulas: existingAtTarget?.field_formulas ? { ...existingAtTarget.field_formulas } : {},
    metadata: existingAtTarget?.metadata ? { ...existingAtTarget.metadata } : {},
  };

  repo.upsertOutgoingItem(newItem);
  repo.markOutgoingItemsDirty();
  repo.stageNewContractorHighlight(newItem, targetRowNum);

  if (targetColIdx != null) {
    const headerDate = headerByCol.get(targetColIdx) || appDateObj;
    updateOutgoingsNoteCellForExpense_(repo, newItem, targetColIdx, headerDate, appData, {
      updateValue: true,
      skipAmtDesc: false,
      forceDescUpdate: false,
      nowDate,
    });
  } else if (/^\d{4}-\d{2}$/.test(targetYm)) {
    const amt = round2_(parseFloat(appData.amt) || 0);
    const estDates = calculateEstDates_(appDateObj, "Next", "Next");
    const recDateStr = fmtDate_(appData.date) || estDates.rec;
    const payDateStr = fmtDate_(appData.datePaid) || estDates.pay;
    const timestamp = formatNoteTsLocal_(nowDate);
    const blk = `{App ID: ${sanitizeOutgoingsNoteField_(appData.id)}}{Amt: ${sanitizeOutgoingsNoteField_(appData.amt)}}{Status: ${sanitizeOutgoingsNoteField_(appData.status)}}{Rec date: ${sanitizeOutgoingsNoteField_(recDateStr)}}{Pay date: ${sanitizeOutgoingsNoteField_(payDateStr)}}{Description: ${sanitizeOutgoingsNoteField_(appData.desc)}}`;
    newItem.monthly_ym_amounts = { ...(newItem.monthly_ym_amounts || {}), [targetYm]: amt };
    newItem.field_notes = {
      ...(newItem.field_notes || {}),
      [`ym:${targetYm}`]: `${timestamp}: Value updated from 0 to ${amt}\n\n${blk}`,
    };
  }
  repo.reconcileContractorEntriesFromItemNotes([newItem.id]);
  return newItem;
}

function findConfirmedMatchOnRepo_(repo, appData, toleranceMonths) {
  const appAmt = Math.round(appData.amt * 100);
  const appDate = parseDateAnyLocal_(appData.date);
  const appDesc = String(appData.desc || "");
  const appIdStr = String(appData.id || "").trim();
  const EXP_TOLERANCE_PENCE = 500;

  const contractors = getContractorItems_(repo);
  const matchesOutgoingsContractor = contractors.some((c) => c.name && isFuzzyMatch_(appDesc, String(c.name).trim().toLowerCase()));
  const bracketHints = (appDesc.match(/\(([^)]+)\)/g) || []).map((b) => b.replace(/[()]/g, "").trim()).filter(Boolean);

  const checkJobWindow = (dTarget, jobStartRaw, jobEndRaw) => {
    if (!dTarget) return false;
    const sDate = parseDateAnyLocal_(jobStartRaw);
    const eDate = parseDateAnyLocal_(jobEndRaw);
    if (!sDate && !eDate) return false;
    const targetM = dTarget.getFullYear() * 12 + dTarget.getMonth();
    const startM = sDate ? sDate.getFullYear() * 12 + sDate.getMonth() - (toleranceMonths || 0) : targetM;
    const endM = eDate ? eDate.getFullYear() * 12 + eDate.getMonth() + (toleranceMonths || 0) : targetM;
    return targetM >= Math.min(startM, endM) && targetM <= Math.max(startM, endM);
  };

  const namedManual = [];
  const bufferOrNameless = [];

  for (const job of repo.confirmedJobs) {
    const exps = repo.getExpensesForJob(job.id);
    for (const exp of exps) {
      const existingId = String(exp.external_app_id || "").trim();
      if (appIdStr && existingId === appIdStr) return { job, exp };

      const sheetAmt = Math.round(parseMoneyLocal_(exp.amount) * 100);
      if (sheetAmt === 0) continue;
      if ((sheetAmt > 0 && appAmt < 0) || (sheetAmt < 0 && appAmt > 0)) continue;
      const amtDiff = Math.abs(sheetAmt - appAmt);
      if (amtDiff > EXP_TOLERANCE_PENCE) continue;

      const isAutoPlaceholder = isPlaceholderExpenseId_(existingId);
      const isManualPlaceholder = existingId === "";
      if (existingId !== "" && !isAutoPlaceholder && existingId !== appIdStr) continue;

      const sheetDesc = String(exp.description || "").trim();
      const sheetDate = parseDateAnyLocal_(exp.received_date) || new Date(NaN);
      const isPlaceholderDesc = !sheetDesc || /^placeholder/i.test(sheetDesc);
      const recNote = getExpRecDateNote_(exp);
      const origRecYmd = extractJobExpenseOriginalReceivedDate(exp);

      if (isManualPlaceholder && !isPlaceholderDesc) {
        if (!appDate || (!checkDateTolerance_(appDate, sheetDate, toleranceMonths) && !checkExpenseStaleNoteDateGrace_(appDate, sheetDate, recNote, toleranceMonths, origRecYmd))) {
          continue;
        }
        if (!isFuzzyMatch_(appDesc, sheetDesc)) continue;
        const hasBracket = bracketHints.some((h) => (job.customer_name && isFuzzyMatch_(h, job.customer_name)) || (job.job_name && isFuzzyMatch_(h, job.job_name)));
        namedManual.push({ job, exp, groupId: job.id, amtDiff, hasBracket });
      } else if (isAutoPlaceholder || (isManualPlaceholder && isPlaceholderDesc)) {
        const dateOk =
          (appDate && checkDateTolerance_(appDate, sheetDate, toleranceMonths)) ||
          (appDate && checkExpenseStaleNoteDateGrace_(appDate, sheetDate, recNote, toleranceMonths, origRecYmd)) ||
          checkJobWindow(appDate, job.start_date, job.end_date);
        if (!dateOk) continue;
        if (matchesOutgoingsContractor) continue;
        const clientOk = job.customer_name && (isFuzzyMatch_(appDesc, job.customer_name) || bracketHints.some((h) => isFuzzyMatch_(h, job.customer_name)));
        if (!clientOk) continue;
        const jobMatchesDesc = Boolean(job.job_name && (isFuzzyMatch_(appDesc, job.job_name) || bracketHints.some((h) => isFuzzyMatch_(h, job.job_name))));
        bufferOrNameless.push({ job, exp, groupId: job.id, amtDiff, isAutoPlaceholder, jobMatchesDesc });
      }
    }
  }

  if (namedManual.length === 1) return { job: namedManual[0].job, exp: namedManual[0].exp };
  if (namedManual.length > 1) {
    const bracketFiltered = namedManual.filter((m) => m.hasBracket);
    if (bracketFiltered.length === 1) return { job: bracketFiltered[0].job, exp: bracketFiltered[0].exp };
    const uniq = new Set(namedManual.map((m) => m.groupId));
    if (uniq.size === 1) {
      namedManual.sort((a, b) => a.amtDiff - b.amtDiff || (a.exp.slot_order || 0) - (b.exp.slot_order || 0));
      return { job: namedManual[0].job, exp: namedManual[0].exp };
    }
    return null;
  }

  if (bufferOrNameless.length > 0) {
    const uniq = new Set(bufferOrNameless.map((m) => m.groupId));
    let pool = bufferOrNameless;
    if (uniq.size > 1) {
      const jf = bufferOrNameless.filter((m) => m.jobMatchesDesc);
      if (new Set(jf.map((m) => m.groupId)).size === 1) pool = jf;
      else return null;
    }
    pool.sort((a, b) => (a.isAutoPlaceholder !== b.isAutoPlaceholder ? (a.isAutoPlaceholder ? -1 : 1) : a.amtDiff - b.amtDiff || (a.exp.slot_order || 0) - (b.exp.slot_order || 0)));
    return { job: pool[0].job, exp: pool[0].exp };
  }

  return null;
}

function findOutgoingsMatchOnRepo_(repo, appData, toleranceMonths, modeStr) {
  const appAmt = Math.round(appData.amt * 100);
  const appDate = parseDateAnyLocal_(appData.date);
  if (!appDate) return null;
  const contractors = getContractorItems_(repo);
  const headerByCol = getOutgoingsMonthHeaders_(repo);
  const monthCols = [...headerByCol.keys()].sort((a, b) => a - b);
  if (monthCols.length === 0) return null;
  const earliestMonthDate = headerByCol.get(monthCols[0]);

  for (const item of contractors) {
    const rowDesc = String(item.name || "").trim().toLowerCase();
    if (!rowDesc || !isFuzzyMatch_(appData.desc, rowDesc)) continue;
    const recTiming = String(item.invoice_timing || "Curr").toLowerCase();
    const targetOffset = recTiming.includes("next") ? -1 : 0;
    let pDate = new Date(appDate.getFullYear(), appDate.getMonth() + targetOffset, 1);
    if (earliestMonthDate && pDate.getTime() < earliestMonthDate.getTime()) pDate = earliestMonthDate;

    let exactSlot = null;
    let primarySlot = null;
    for (const c of monthCols) {
      const hDate = headerByCol.get(c);
      if (!hDate) continue;
      const isPrimary = hDate.getFullYear() === pDate.getFullYear() && hDate.getMonth() === pDate.getMonth();
      if (isPrimary) primarySlot = { item, colIdx: c, headerDate: hDate };
      if (!checkDateTolerance_(pDate, hDate, toleranceMonths)) continue;

      const note = readOutgoingNote_(repo, item, c);
      if (note.includes(`{App ID: ${appData.id}}`)) continue;

      let candDiff = null;
      const manMatches = note.match(/\{App ID: (?:PLACE-EXP|PLACE-COMMIT|PLACE-COMM|MANUAL-EXP|MANUAL-ENTRY|PLACE-GAP|MANUAL-GAP|UNRECON-GAP).*?\}.*?\{Amt:\s*(.*?)\}/gs);
      if (manMatches) {
        for (const blk of manMatches) {
          const m = blk.match(/\{Amt:\s*(.*?)\}/);
          if (m?.[1]) {
            const diff = Math.abs(Math.round(parseFloat(m[1]) * 100) - appAmt);
            if (diff <= 500 && (candDiff === null || diff < candDiff)) candDiff = diff;
          }
        }
      }
      const rawVal = readOutgoingAmount_(repo, item, c);
      const parsedVal = rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "" ? parseMoneyLocal_(rawVal) : 0;
      const sheetAmtCent = Number.isFinite(parsedVal) ? Math.round(parsedVal * 100) : 0;
      const hasRealApps = /\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|PLACE-COMMIT|PLACE-COMM|MANUAL-EXP|MANUAL-ENTRY).*?\}/.test(note);
      const rawDiff = Math.abs(sheetAmtCent - appAmt);
      if (!hasRealApps && sheetAmtCent !== 0 && rawDiff <= 500 && (candDiff === null || rawDiff < candDiff)) candDiff = rawDiff;

      if (candDiff !== null) {
        const mDiff = Math.abs(hDate.getFullYear() * 12 + hDate.getMonth() - (pDate.getFullYear() * 12 + pDate.getMonth()));
        const score = (isPrimary ? 0 : 100000) + mDiff * 1000 + candDiff;
        if (!exactSlot || score < exactSlot.score) exactSlot = { item, colIdx: c, headerDate: hDate, score };
      }
    }
    if (exactSlot) return exactSlot;
    if (primarySlot && String(modeStr || "").toLowerCase().includes("create")) return primarySlot;
  }
  return null;
}

function applyLockedContractorCostsOnRepoJob_(repo, job) {
  if (!repo || !job || job.tab_type === "pipeline" || job.extra_fields?._matchContractorToBills !== true) {
    return false;
  }
  if (isFixedRetainerJob_(repo, job) || Boolean(getVarRetainerTagFromJob_(job).meta)) return false;
  const v10Active = isWave10DirectCostsV2Active(repo.tenantKeyInfo);
  const isJc = Boolean(
    job.is_job_costing ||
      isJobCostingStyle({ keyInfoD11: repo.tenantKeyInfo?.job_costing_style })
  );
  if (!isJc && !v10Active) return false;

  const exps = repo.getExpensesForJob(job.id) || [];
  let nextContractor;
  let nextDirectCosts;
  if (v10Active) {
    ({ nextContractor, nextDirectCosts } = computeWave10LockedContractorFromExpenses(exps, job, repo.tenantKeyInfo));
  } else {
    const realAttachedBills = sumRealReceivedJobExpenses(exps);
    const extNum = Math.max(0, parseMoneyLocal_(job.jc_external_costs));
    nextContractor = computeJobCostingContractorFromBills({
      realAttachedBills,
      externalCosts: extNum,
      legacyPropSuccFeeAmt: 0,
    });
    nextDirectCosts = round2_(nextContractor + extNum);
  }

  const hasContractorFormula =
    Boolean(job.field_formulas?.jc_contractor_costs && String(job.field_formulas.jc_contractor_costs).trim().startsWith("=")) ||
    Boolean(job.custom_formulas?.["0:10"] && String(job.custom_formulas["0:10"]).trim().startsWith("=")) ||
    Boolean(job.semantic_formulas?.jc_contractor_costs);

  const curContractor = parseMoneyLocal_(job.jc_contractor_costs);
  const curDirectCosts = parseMoneyLocal_(job.direct_costs);

  if (
    !hasContractorFormula &&
    Math.abs(curContractor - nextContractor) <= 0.005 &&
    Math.abs(curDirectCosts - nextDirectCosts) <= 0.005
  ) {
    return false;
  }

  if (job.field_formulas && typeof job.field_formulas === "object") {
    delete job.field_formulas.jc_contractor_costs;
  }
  if (job.custom_formulas && typeof job.custom_formulas === "object") {
    delete job.custom_formulas["0:10"];
    delete job.custom_formulas["fg:0:10"];
  }
  if (job.semantic_formulas && typeof job.semantic_formulas === "object") {
    delete job.semantic_formulas.jc_contractor_costs;
    if (job.semantic_formulas._exact) delete job.semantic_formulas._exact.jc_contractor_costs;
    if (job.semantic_formulas._computed) delete job.semantic_formulas._computed.jc_contractor_costs;
  }

  repo.syncJobRawScalars(job, {
    jc_contractor_costs: nextContractor,
    direct_costs: nextDirectCosts,
  });

  if (job.semantic_formulas && Object.keys(job.semantic_formulas).length > 0) {
    const evalRes = evaluateJobSemanticFormulasInMemory({
      job,
      invoices: repo.getInvoicesForJob(job.id),
      expenses: exps,
      retainerPeriods: repo.getPeriodsForJob(job.id),
      tenantKeyInfo: repo.tenantKeyInfo,
      peerData: typeof repo?.buildSemanticPeerData === "function" ? repo.buildSemanticPeerData() : null,
    });
    if (evalRes?.job) {
      Object.assign(job, evalRes.job);
      repo.syncJobRawScalars(job, {
        jc_contractor_costs: nextContractor,
        direct_costs: round2_(parseMoneyLocal_(job.direct_costs ?? nextDirectCosts)),
      });
    }
  }

  repo.upsertJob("Confirmed", job);
  repo.markJobTabDirty("Confirmed");
  return true;
}

function lookupAccBillMeta_(repo, extId) {
  const key = String(extId || "").trim().toLowerCase();
  const hit = key ? (repo?.masterBundle?.accountingDirectCosts || []).find((rec) => String(rec?.external_id ?? rec?.transaction_id ?? "").trim().toLowerCase() === key) : null;
  return hit ? { accountCode: hit.account_code, accountName: hit.account_name || hit.category } : null;
}
function updateConfirmedExpenseOnRepo_(repo, job, exp, appData, { skipAmountUpdate = false, allowSplitDaysUpdate = false, ignoredFlags = null } = {}) {
  const hasIgnore = (hdr) => Boolean(ignoredFlags && ignoredFlags.has(String(hdr || "").trim().toLowerCase()));
  if (!hasIgnore("Descr. mismatch?") || !String(exp.description || "").trim()) {
    exp.description = appData.desc;
  }
  if (!skipAmountUpdate && !hasIgnore("Amount mismatch?")) {
    exp.amount = round2_(appData.amt);
    clearExpenseAmountFormulas_(exp);
  }
  if (!hasIgnore("Vat mismatch?") && !hasIgnore("VAT mismatch?")) {
    exp.vat_applicable = Number(appData.vat) !== 0 ? "Yes" : "No";
  }

  const parsedRecDate = parseDateAnyLocal_(appData.date);
  if (parsedRecDate && !hasIgnore("Rec date mismatch?")) {
    exp.received_date = formatShortDateLocal_(parsedRecDate);
  }

  const curStatus = String(exp.status || "");
  const isCurPartPaid = curStatus.toLowerCase().includes("part-paid");
  const isGenericAccounting = String(appData.status || "").toLowerCase() === "received" || String(appData.status || "").toLowerCase() === "authorised";
  if (!hasIgnore("Status mismatch?") && curStatus !== appData.status && !(isCurPartPaid && isGenericAccounting)) {
    exp.status = appData.status;
  }

  const billMeta = lookupAccBillMeta_(repo, appData.id);
  resolveExpenseAutoCostCategoryForRepo(repo, { ...appData, accountCode: appData.accountCode ?? billMeta?.accountCode, accountName: appData.accountName ?? billMeta?.accountName }, exp, { jobExpensesReady: Boolean(repo?.directCostsV2Status?.jobExpensesReady) });
  exp.external_app_id = String(appData.id);
  exp.is_placeholder = isPlaceholderExpenseId_(appData.id);
  if (!exp.is_placeholder) {
    exp.original_received_date = "";
    if (exp.field_notes && typeof exp.field_notes === "object" && exp.field_notes._receiveTiming !== undefined) {
      delete exp.field_notes._receiveTiming;
    }
  }

  if (!hasIgnore("Pay date mismatch?") && String(appData.status || "").toUpperCase() === "PAID" && appData.datePaid) {
    const existingDays = parseInt(exp.days_to_pay, 10);
    const hasExistingDays = !Number.isNaN(existingDays) && existingDays > 0;
    const isPrimaryPP = curStatus.toLowerCase().includes("part-paid") && !curStatus.toLowerCase().includes("balance");
    const shouldSkipDays = (isPrimaryPP && hasExistingDays) || (skipAmountUpdate && hasExistingDays && !curStatus.toLowerCase().includes("balance") && !allowSplitDaysUpdate);
    if (!shouldSkipDays) {
      const rec = parseDateAnyLocal_(appData.date || exp.received_date);
      const pay = parseDateAnyLocal_(appData.datePaid);
      if (rec && pay) {
        exp.days_to_pay = Math.max(0, Math.round((pay.getTime() - rec.getTime()) / 86400000));
      }
    }
  }

  repo.syncExpenseRawCells(exp);
  repo.upsertExpense(exp);
  applyLockedContractorCostsOnRepoJob_(repo, job);
  repo.markJobTabDirty("Confirmed");
}

function pushMatchedDirectCostsOnRepo_(repo, { alertGrid = undefined, keyInfoGrid = undefined, nowDate = new Date(), autoTick = true, useExistingManualTicks = false } = {}) {
  const logs = [];
  const { keyInfoGrid: resolvedKi, alertGrid: resolvedAlertGrid } = resolvePureAutomatorConfig(repo, {
    keyInfoGrid,
    alertGrid,
    domain: "expenses",
  });
  const dca = makeMatrixAccessor_(resolvedAlertGrid);
  const missingCostMode = String(dca.getCell("H111") || "None").trim();
  const monthTolerance = parseInt(dca.getCell("J111"), 10) || 0;
  const lookbackVal = dca.getCell("B101");

  const dirEval = evaluateDirCompAndAutoTick_(repo, {
    alertGrid: resolvedAlertGrid,
    keyInfoGrid: resolvedKi,
    lookbackVal,
    autoTick,
    useExistingManualTicks,
  });
  const expIgnoredSet = new Set((dirEval.settings?.ignore || []).map((h) => String(h || "").trim().toLowerCase()));
  const activeExpIgnored = autoTick && expIgnoredSet.size > 0 ? expIgnoredSet : null;

  const queue = dirEval.rows
    .filter((r) => r.pushTicked)
    .map((r) => ({ ...r, absAmt: Math.abs(parseMoneyLocal_(r.base[2])) }))
    .sort((a, b) => b.absAmt - a.absAmt);

  let updateCount = 0;
  let createdCount = 0;
  const processedExpenseIds = new Set();
  const touchedItemIds = new Set();
  const absorbedCommMatches = [];
  const headerByCol = getOutgoingsMonthHeaders_(repo);

  const findAllOutgoingsByAppId = (appId) => {
    const out = [];
    for (const item of getAllActiveOutgoingItems_(repo)) {
      for (const c of getColIdxSetForItem_(repo, item, headerByCol)) {
        const note = readOutgoingNote_(repo, item, c);
        if (note && note.includes(`{App ID: ${appId}}`)) {
          out.push({ item, colIdx: c, headerDate: headerByCol.get(c) });
        }
      }
    }
    return out;
  };

  for (const item of queue) {
    const b = item.base;
    const appId = String(b[6] ?? "").trim();
    const rawAmtCell = b[2];
    const isBlankAmt = rawAmtCell === "" || rawAmtCell === null || rawAmtCell === undefined || String(rawAmtCell).trim() === "";
    const amtVal = parseMoneyLocal_(rawAmtCell);
    if (!appId || isBlankAmt || Number.isNaN(amtVal)) continue;

    const appData = {
      id: appId,
      date: b[0],
      desc: String(b[1] ?? ""),
      amt: amtVal,
      vat: parseMoneyLocal_(b[8]),
      status: String(b[5] ?? ""),
      datePaid: b[7],
    };

    if (!item.isDuplicate && item.isMissing) {
      if (missingCostMode === "None") continue;
      const globalMatches = findAllOutgoingsByAppId(appId);
      if (globalMatches.length > 0) {
        let totalOnSheet = 0;
        for (const gm of globalMatches) totalOnSheet += getSpecificAppAmount_(readOutgoingNote_(repo, gm.item, gm.colIdx), appId);
        const isTotalCorrect = Math.abs(totalOnSheet - appData.amt) < 0.05;
        let didAny = false;
        for (const gm of globalMatches) {
          const exAmt = getSpecificAppAmount_(readOutgoingNote_(repo, gm.item, gm.colIdx), appId);
          const localApp = { ...appData };
          if ((isTotalCorrect || globalMatches.length > 1) && exAmt !== 0) localApp.amt = exAmt;
          const res = updateOutgoingsNoteCellForExpense_(repo, gm.item, gm.colIdx, gm.headerDate, localApp, { updateValue: true, nowDate, absorbedCommMatches });
          if (res.updated) {
            touchedItemIds.add(gm.item.id);
            didAny = true;
          }
        }
        if (didAny) {
          updateCount++;
          processedExpenseIds.add(appId);
          logs.push(`[Outgoings] Updated existing entry for ${appData.desc} (£${appData.amt})`);
        }
        continue;
      }

      let matched = false;
      const confMatch = findConfirmedMatchOnRepo_(repo, appData, monthTolerance);
      if (confMatch) {
        updateConfirmedExpenseOnRepo_(repo, confMatch.job, confMatch.exp, appData);
        matched = true;
        logs.push(`[Confirmed] Matched ${confMatch.job.customer_name} | ${confMatch.job.job_name}: ${appData.desc} (£${appData.amt})`);
      } else {
        const outMatch = findOutgoingsMatchOnRepo_(repo, appData, monthTolerance, missingCostMode);
        if (outMatch) {
          updateOutgoingsNoteCellForExpense_(repo, outMatch.item, outMatch.colIdx, outMatch.headerDate, appData, { updateValue: true, nowDate, absorbedCommMatches });
          touchedItemIds.add(outMatch.item.id);
          matched = true;
          logs.push(`[Outgoings] Matched ${outMatch.item.name}: ${appData.desc} (£${appData.amt})`);
        }
      }

      if (!matched) {
        if (missingCostMode.toLowerCase().includes("create")) {
          const createdRow = createOutgoingsContractorRow_(repo, appData, nowDate);
          if (createdRow) touchedItemIds.add(createdRow.id);
          updateCount++;
          createdCount++;
          processedExpenseIds.add(appId);
          logs.push(`[Outgoings] Created New Row: ${appData.desc} (£${appData.amt})`);
        }
      } else {
        updateCount++;
        processedExpenseIds.add(appId);
      }
    } else {
      let didUpdate = false;
      const confMatches = [];
      for (const job of repo.confirmedJobs) {
        for (const exp of repo.getExpensesForJob(job.id)) {
          if (String(exp.external_app_id || "").trim() === appId) confMatches.push({ job, exp });
        }
      }
      const outMatchesPreCheck = findAllOutgoingsByAppId(appId);
      const hasExplicitLineAlloc = confMatches.some(
        (m) => Array.isArray(m.exp?.accounting_line_ids) && m.exp.accounting_line_ids.length > 0
      );
      const isSplit = confMatches.length + outMatchesPreCheck.length > 1 || hasExplicitLineAlloc;
      const allowSplitDaysSet = new Set();
      if (isSplit && String(appData.status || "").toUpperCase() === "PAID" && appData.datePaid && appData.date) {
        const recD = parseDateAnyLocal_(appData.date);
        const payD = parseDateAnyLocal_(appData.datePaid);
        if (recD && payD) {
          const targetDays = Math.max(0, Math.round((payD.getTime() - recD.getTime()) / 86400000));
          const anyMatch = confMatches.some((m) => parseInt(m.exp.days_to_pay, 10) === targetDays);
          if (!anyMatch) {
            const unpaidOrBal = confMatches.filter((m) => {
              const st = String(m.exp.status || "").trim().toLowerCase();
              return st.includes("balance") || (!st.includes("part-paid") && st !== "paid");
            });
            if (unpaidOrBal.length > 0) {
              for (const m of unpaidOrBal) allowSplitDaysSet.add(m.exp.id);
            } else {
              let best = confMatches[confMatches.length - 1];
              let maxD = -Infinity;
              for (const m of confMatches) {
                const st = String(m.exp.status || "").trim().toLowerCase();
                if (st.includes("part-paid") && !st.includes("balance")) continue;
                const d = parseInt(m.exp.days_to_pay, 10);
                const v = Number.isNaN(d) ? -1 : d;
                if (v >= maxD) {
                  maxD = v;
                  best = m;
                }
              }
              if (best) allowSplitDaysSet.add(best.exp.id);
            }
          }
        }
      }
      for (const m of confMatches) {
        updateConfirmedExpenseOnRepo_(repo, m.job, m.exp, appData, {
          skipAmountUpdate: isSplit,
          allowSplitDaysUpdate: allowSplitDaysSet.has(m.exp.id),
          ignoredFlags: activeExpIgnored,
        });
        didUpdate = true;
        logs.push(`[Confirmed] Updated ${m.job.customer_name} | ${m.job.job_name}: ${appData.desc} (${isSplit ? "Amount Ignored (Split)" : `£${appData.amt}`})`);
      }

      const outMatches = findAllOutgoingsByAppId(appId);
      if (outMatches.length > 0) {
        let totalOnSheet = 0;
        for (const om of outMatches) totalOnSheet += getSpecificAppAmount_(readOutgoingNote_(repo, om.item, om.colIdx), appId);
        const isTotalCorrect = Math.abs(totalOnSheet - appData.amt) < 0.05;
        let outUpdated = false;
        for (const om of outMatches) {
          const exAmt = getSpecificAppAmount_(readOutgoingNote_(repo, om.item, om.colIdx), appId);
          const localApp = { ...appData };
          if ((isTotalCorrect || outMatches.length > 1) && exAmt !== 0) localApp.amt = exAmt;
          const res = updateOutgoingsNoteCellForExpense_(repo, om.item, om.colIdx, om.headerDate, localApp, {
            updateValue: !(activeExpIgnored && activeExpIgnored.has("amount mismatch?")),
            forceDescUpdate: item.isDescMismatch && !(activeExpIgnored && activeExpIgnored.has("descr. mismatch?")),
            nowDate,
            absorbedCommMatches,
          });
          if (res.updated) {
            touchedItemIds.add(om.item.id);
            outUpdated = true;
          }
        }
        if (outUpdated) {
          didUpdate = true;
          logs.push(`[Outgoings] Updated Row: ${appData.desc} (£${appData.amt})`);
        }
      }

      if (didUpdate) {
        updateCount++;
        processedExpenseIds.add(appId);
      }
    }
  }

  let hadClearedManualTicks = false;
  if (useExistingManualTicks && dirEval.dirCompSeed) {
    for (const item of queue) {
      const r0 = 5 + item.rowIndex0;
      if (dirEval.dirCompSeed[r0] && dirEval.colPush !== undefined) {
        dirEval.dirCompSeed[r0][dirEval.colPush] = false;
        hadClearedManualTicks = true;
      }
    }
  }

  if (touchedItemIds.size > 0) repo.reconcileContractorEntriesFromItemNotes([...touchedItemIds]);
  dca.setCell("BC2", createdCount);
  if (Array.isArray(alertGrid)) {
    makeMatrixAccessor_(alertGrid).setCell("BC2", createdCount);
  }

  return {
    count: updateCount,
    createdCount,
    processedExpenseIds: Array.from(processedExpenseIds),
    absorbedCommMatches,
    logs,
    dirCompSeed: dirEval.dirCompSeed,
    hadClearedManualTicks,
  };
}

// ============================================================================
// 5. EXPORTED STAGE 3C PURE-ENTITY DIRECT ENTRYPOINTS
// ============================================================================

async function resolveExpCtxAndGrids_(ctx) {
  const repo = await loadPureAutomatorRepo(ctx, {
    includeConfirmed: true,
    includePipeline: true,
    includeOutgoings: true,
    includeMasterTables: ["directCosts"],
  });
  return resolvePureAutomatorConfig(repo, { domain: "expenses" });
}

async function reconcileCommissionsAfterExpenseRun_(ctx, { absorbedMatches = [], dryRun = false, evalOnly = false } = {}) {
  if (evalOnly || !ctx?.clientId) {
    return { matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }
  try {
    const commRes = await reconcileClientContractorCommissionBills({
      clientId: ctx.clientId,
      clientName: ctx.clientName || "",
      absorbedMatches,
      dryRun,
    });
    const commitRes = await reconcileClientContractorCommitments({
      clientId: ctx.clientId,
      clientName: ctx.clientName || "",
      dryRun,
    }).catch((e) => {
      console.warn(`[Pure 3C] Non-fatal contractor commitments warning (${ctx?.clientName || ""}):`, e?.message || e);
      return { placeholdersCreated: 0, placeholdersUpdated: 0, placeholdersRemoved: 0, logs: [] };
    });
    const commitDeltaCount =
      (commitRes.placeholdersCreated || 0) +
      (commitRes.placeholdersUpdated || 0) +
      (commitRes.placeholdersRemoved || 0);
    const mergedLogs = [...(commRes.logs || []), ...(commitRes.logs || [])];
    const mergedDirtyDomains = [...new Set([
      ...(commRes.dirtyDomains || []),
      ...(commitDeltaCount > 0 ? ["outgoings", "cash"] : []),
    ])];
    if (!dryRun && (mergedDirtyDomains.length > 0 || (commRes.matchedCount || 0) > 0 || (commRes.paidUpgradeCount || 0) > 0 || commitDeltaCount > 0)) {
      await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
      await recalculateClientPureRelational({
        clientId: ctx.clientId,
        clientName: ctx.clientName || "",
        persist: true,
      }).catch((e) => {
        console.warn(`[Pure 3C] Post-commission recalc warning (${ctx.clientName}):`, e?.message || e);
      });
      const effectiveBridgeOff =
        String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off" ||
        Boolean(ctx?._suppressBridgeOutbound);
      if (!effectiveBridgeOff && mergedDirtyDomains.length > 0) {
        const bridgeTabs = [];
        if (mergedDirtyDomains.includes("salaries")) bridgeTabs.push("Salaries");
        if (mergedDirtyDomains.includes("outgoings")) bridgeTabs.push("Outgoings", "OutgNotes");
        if (mergedDirtyDomains.includes("cash")) bridgeTabs.push("Cash");
        if (bridgeTabs.length > 0) {
          scheduleOutboundSheetBridgeSync(ctx.clientName, bridgeTabs);
        }
      }
    }
    return {
      ...commRes,
      matchedCount: (commRes.matchedCount || 0) + commitDeltaCount,
      logs: mergedLogs,
      dirtyDomains: mergedDirtyDomains,
    };
  } catch (err) {
    console.warn(`[Pure 3C] Non-fatal commission bill reconciliation warning (${ctx?.clientName || ""}):`, err?.message || err);
    return { matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }
}

export async function runPurePushExpDetailsDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, alertGrid } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "expenses" })
    : await resolveExpCtxAndGrids_(ctx);

  const res = pushMatchedDirectCostsOnRepo_(repo, { alertGrid, keyInfoGrid, nowDate, autoTick: false, useExistingManualTicks: true });
  if (!repoOverride) {
    await repo.commit({
      comparisonDomains: ["dir"],
      masterConfigGridPatches: !dryRun && res.hadClearedManualTicks && res.dirCompSeed ? { DirComp: res.dirCompSeed } : null,
      dryRun,
    });
    const commRes = await reconcileCommissionsAfterExpenseRun_(ctx, {
      absorbedMatches: res.absorbedCommMatches || [],
      dryRun,
    });
    if (commRes.logs?.length > 0) res.logs.push(...commRes.logs);
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "outgoings", "salaries", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureAuditAllOutgoingsGapsDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, alertGrid, stalePushDays } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "expenses" })
    : await resolveExpCtxAndGrids_(ctx);

  const dca = makeMatrixAccessor_(alertGrid);
  const res = auditAllOutgoingsGapsOnRepo(repo, { alertGrid, keyInfoGrid, nowDate, pushDays: stalePushDays });
  dca.setCell("BD2", res.strictCount || 0);
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["dir"], dryRun });
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "outgoings", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureUpdatePartPaidExpensesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "expenses" })
    : await resolveExpCtxAndGrids_(ctx);

  const res = processPartPaidExpensesOnRepo_(repo, { keyInfoGrid, nowDate });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["dir"], dryRun });
    const commRes = await reconcileCommissionsAfterExpenseRun_(ctx, { dryRun });
    if (commRes.logs?.length > 0) res.logs.push(...commRes.logs);
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "outgoings", "salaries", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureRollForwardStaleConfirmedExpensesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid, alertGrid, stalePushDays } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "expenses" })
    : await resolveExpCtxAndGrids_(ctx);

  const res = updateStaleExpensesInConfirmedOnRepo_(repo, { alertGrid, keyInfoGrid, nowDate, pushDays: stalePushDays });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["dir"], dryRun });
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "outgoings", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureRollForwardOverdueOutgoingsExpensesDirect(ctx, { sheets = null, dryRun = false, nowDate = new Date(), repoOverride = null } = {}) {
  const { repo, keyInfoGrid } = repoOverride
    ? resolvePureAutomatorConfig(repoOverride, { domain: "expenses" })
    : await resolveExpCtxAndGrids_(ctx);

  const res = updateOverdueExpensesInOutgoingsOnRepo_(repo, { keyInfoGrid, nowDate });
  if (!repoOverride) {
    await repo.commit({ comparisonDomains: ["dir"], dryRun });
    if (!dryRun && (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId)) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "outgoings", "cash", "views"]).catch(() => {});
    }
  }
  return res;
}

export async function runPureExpenseSequenceDirect(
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
  const progress = async (m) => {
    if (typeof onProgress === "function") await Promise.resolve(onProgress({ phase: "expense", message: m })).catch(() => {});
  };

  const effectiveDryRun = Boolean(dryRun || evalOnly);
  let expLockHeld = false;
  let expLockToken = "";
  if (!effectiveDryRun && ctx?.clientId) {
    let lockErrMsg = "";
    let lockRes = null;
    try {
      lockRes = await acquireSequenceLock(ctx, "expense", nowDate, { force: Boolean(forceUnlock) });
    } catch (lockErr) {
      lockErrMsg = lockErr?.message || String(lockErr);
    }
    if (!lockRes || lockRes.ok === false) {
      if (lockRes?.alreadyLocked) {
        return {
          handled: true,
          success: false,
          skippedLocked: true,
          alreadyLocked: true,
          message: "The expense automation sequence is already running for this client.",
          logs: ["Skipped: expense sequence lock is currently held by another active run."],
        };
      }
      return {
        handled: true,
        success: false,
        skippedLocked: true,
        message: "Could not acquire the expense automation sequence lock; please retry shortly.",
        logs: [`Skipped: expense sequence lock acquisition failed (${lockErrMsg || lockRes?.reason || "unavailable"}).`],
      };
    }
    expLockHeld = true;
    expLockToken = lockRes.lockToken || "";
  }

  let repo;
  try {
    repo =
      repoOverride ||
      (await loadPureAutomatorRepo(ctx, {
        includeConfirmed: true,
        includePipeline: true,
        includeOutgoings: true,
        includeMasterTables: ["directCosts"],
      }));
  } catch (loadErr) {
    if (expLockHeld) {
      await releaseSequenceLock(ctx, "expense", nowDate, { lockToken: expLockToken }).catch(() => {});
    }
    throw loadErr;
  }

  let {
    keyInfoGrid,
    alertGrid,
    stalePushDays: staleExpensePushDays,
  } = resolvePureAutomatorConfig(repo, { domain: "expenses" });
  let dca = makeMatrixAccessor_(alertGrid);

  dca.setCell("F4", "YES");
  dca.setCell("G4", nowDate);

  let updateCount = 0;
  let isSuccess = true;
  let msg = "Run OK";
  const logs = [];
  let summaryText = "";
  let hasExpErrors = false;
  let firstError = "";
  let expPullResult = skipPull || repoOverride ? null : { newExpenses: [], updatedExpenses: [], totalFetched: 0 };
  let expPullConnErr = "";
  let retFixCount = 0;
  let processedExpenseIds = [];
  let absorbedCommMatches = [];
  let hadPreReloadEntityMutations = false;
  const preReloadDirtyBridgeTabs = new Set();
  let b102DirCompSeed = null;

  try {
    await progress("Starting expense sequence...");

    // Step 1: Retainer Audit Pre-Check (without touching AQ2)
    if (String(dca.getCell("B48") || "").trim() === "Yes") {
      await progress("Auditing retainer schedules prior to expense audit...");
      const colCheck = detectCollapsedRepoInvoiceInputs_(repo, {
        checkConfirmed: true,
        checkPipeline: false,
        clientName: ctx?.clientName || "",
      });
      if (colCheck.collapsed) {
        const retErrMsg = `Error: Retainer Audit - ${colCheck.reason}`;
        logs.push(retErrMsg);
        hasExpErrors = true;
        if (!firstError) firstError = retErrMsg;
      } else {
        const retRes = auditRetainerInvoicesOnRepo_(repo, { alertGrid, keyInfoGrid, nowDate });
        if ((retRes.count || 0) > 0) {
          retFixCount = retRes.count;
          updateCount += retFixCount;
          msg += ` | Ret: ${retFixCount}`;
          logs.push(
            `[Retainers] Built/Updated ${retFixCount} child row(s) prior to Expense Audit:\n` +
              (retRes.logs || []).join("\n")
          );
        }
      }
    }

    // Step 2: Pre-Match Gaps
    await progress("Auditing pre-match expense gaps in Outgoings...");
    const gaps1 = auditAllOutgoingsGapsOnRepo(repo, {
      alertGrid,
      keyInfoGrid,
      nowDate,
      pushDays: staleExpensePushDays,
    });
    if (gaps1.count > 0) {
      logs.push(
        `Pre-Match Expense Gaps: ${gaps1.count} (${gaps1.strictCount || 0} strict).` +
          (gaps1.logs?.length ? `\n${gaps1.logs.join("\n")}` : "")
      );
    }

    // Step 3: Accounting Direct Costs Download + Breakdown (when !skipPull && !repoOverride)
    if (!skipPull && !repoOverride) {
      if (!effectiveDryRun && (repo.confirmedJobs.length > 0 || repo.outgoingItems.length > 0)) {
        const midCommit = await repo.commit({ skipRecompute: true, skipComparisonRecompute: true, dryRun: effectiveDryRun });
        hadPreReloadEntityMutations = Boolean(midCommit?.hasEntityMutations);
        for (const tab of midCommit?.bridgeTabs || []) preReloadDirtyBridgeTabs.add(tab);
        if (
          (midCommit?.outUpserts || 0) > 0 ||
          (midCommit?.outDeletes || 0) > 0 ||
          (midCommit?.ceUpserts || 0) > 0 ||
          (midCommit?.ceDeletes || 0) > 0
        ) {
          preReloadDirtyBridgeTabs.add("Outgoings");
          preReloadDirtyBridgeTabs.add("OutgNotes");
        }
        if (
          (midCommit?.jobUpserts || 0) > 0 ||
          (midCommit?.jobDeletes || 0) > 0 ||
          (midCommit?.expUpserts || 0) > 0 ||
          (midCommit?.expDeletes || 0) > 0
        ) {
          if (preReloadDirtyBridgeTabs.size === 0) preReloadDirtyBridgeTabs.add("Confirmed");
        }
      }
      try {
        const pullRes = await pullNativeAccountingDirectCosts(ctx, {
          persistToDb: !effectiveDryRun,
          skipComparisonRecompute: true,
        });
        if (pullRes?.success) {
          expPullResult = {
            newExpenses: pullRes.newExpenses || [],
            updatedExpenses: pullRes.updatedExpenses || [],
            totalFetched:
              Number(pullRes.rowsCount) ||
              (Array.isArray(pullRes.allExpenseData) ? pullRes.allExpenseData.length : 0),
          };
          if (Array.isArray(pullRes.allExpenseData)) {
            const bdRes = await syncExpenseTransactionBreakdownDirect(ctx, {
              sheets,
              injectedExpenseRows: pullRes.allExpenseData,
              dryRun: effectiveDryRun,
              skipComparisonRecompute: true,
            }).catch((bdErr) => ({ success: false, error: bdErr?.message || String(bdErr) }));
            if (bdRes && bdRes.success === false) {
              const bdErrMsg = `Error: Expense Breakdown - ${bdRes.error || "Failed or aborted"}`;
              logs.push(bdErrMsg);
              hasExpErrors = true;
              if (!firstError) firstError = bdErrMsg;
            }
          }
          if (!effectiveDryRun) {
            repo = await loadPureAutomatorRepo(ctx, {
              includeConfirmed: true,
              includePipeline: true,
              includeOutgoings: true,
              includeMasterTables: ["directCosts"],
              skipBridgeInboundCheck: true,
            });
            ({ keyInfoGrid, alertGrid } = resolvePureAutomatorConfig(repo, { domain: "expenses" }));
            dca = makeMatrixAccessor_(alertGrid);
            dca.setCell("F4", "YES");
            dca.setCell("G4", nowDate);
          }
        } else {
          expPullConnErr = pullRes?.lastError || "Expenses download returned unsuccessful status.";
        }
      } catch (pullErr) {
        expPullConnErr = pullErr?.message || String(pullErr);
      }
    }

    // Step 4: Pre-match Part-Paid Expenses
    const prePartPaid = processPartPaidExpensesOnRepo_(repo, { keyInfoGrid, nowDate });
    if (prePartPaid.count > 0) {
      updateCount += prePartPaid.count;
      msg += ` | Part-paid: ${prePartPaid.count}`;
      logs.push(`Updated ${prePartPaid.count} part-paid expenses:\n` + prePartPaid.logs.join("\n"));
    }

    // Step 5-7: DirComp Match & Push
    await progress("Matching and pushing expenses to Confirmed and Outgoings...");
    const pushRes = pushMatchedDirectCostsOnRepo_(repo, {
      alertGrid,
      keyInfoGrid,
      nowDate,
      autoTick: true,
    });
    const pushCount = pushRes.count || 0;
    processedExpenseIds = pushRes.processedExpenseIds || [];
    absorbedCommMatches = pushRes.absorbedCommMatches || [];
    if (pushCount > 0) {
      updateCount += pushCount;
      logs.push(`Matched/Pushed ${pushCount} expenses:\n` + pushRes.logs.join("\n"));
    }

    await repo.refreshOutgoingsRow111InMemory();

    // Step 8: Post-Match Gaps + BD2
    const gaps2 = auditAllOutgoingsGapsOnRepo(repo, {
      alertGrid,
      keyInfoGrid,
      nowDate,
      pushDays: staleExpensePushDays,
    });
    if (gaps2.count > 0) {
      logs.push(
        `Post-Match Expense Gaps: ${gaps2.count} (${gaps2.strictCount || 0} strict).` +
          (gaps2.logs?.length ? `\n${gaps2.logs.join("\n")}` : "")
      );
    }
    dca.setCell("BD2", (gaps1.strictCount || 0) + (gaps2.strictCount || 0));

    // Step 9: Stale Confirmed & Overdue Outgoings
    const overdueConf = updateStaleExpensesInConfirmedOnRepo_(repo, {
      alertGrid,
      keyInfoGrid,
      nowDate,
      pushDays: staleExpensePushDays,
    });
    if (overdueConf.count > 0) logs.push(`Fixed ${overdueConf.count} overdue expenses in Confirmed:\n` + overdueConf.logs.join("\n"));

    const overdueOut = updateOverdueExpensesInOutgoingsOnRepo_(repo, { keyInfoGrid, nowDate });
    if (overdueOut.count > 0) logs.push(`Fixed ${overdueOut.count} overdue expenses in Outgoings:\n` + overdueOut.logs.join("\n"));

    // Step 10: Post-Match Part-Paid
    const postPartPaid = processPartPaidExpensesOnRepo_(repo, { keyInfoGrid, nowDate });
    if (postPartPaid.count > 0) {
      updateCount += postPartPaid.count;
      logs.push(`Updated ${postPartPaid.count} part-paid expenses:\n` + postPartPaid.logs.join("\n"));
    }

    // Step 11: Final Post-Match Gap Re-Audit if changes occurred
    if (pushCount > 0 || prePartPaid.count > 0 || postPartPaid.count > 0) {
      await repo.refreshOutgoingsRow111InMemory();
      const finalGaps = auditAllOutgoingsGapsOnRepo(repo, {
        alertGrid,
        keyInfoGrid,
        nowDate,
        pushDays: staleExpensePushDays,
      });
      if (finalGaps.count > 0) {
        updateCount += finalGaps.count;
        if (finalGaps.logs?.length) {
          logs.push(`Final Post-Match Expense Gaps: ${finalGaps.count}\n${finalGaps.logs.join("\n")}`);
        }
      }
    }

    // Step 14: Final Report View B102 -> BA2 / BB2
    const finalEval = evaluateDirCompAndAutoTick_(repo, {
      alertGrid,
      keyInfoGrid,
      lookbackVal: dca.getCell("B102"),
      autoTick: false,
    });
    b102DirCompSeed = finalEval.dirCompSeed;
    dca.setCell("BA2", finalEval.dashCount);
    dca.setCell("BB2", finalEval.appCount);

    // Prepend [Expenses Download] section cleanly
    if (expPullConnErr) {
      const pullErrMsg = `Error: Expenses Download - ${expPullConnErr}`;
      logs.unshift(pullErrMsg);
      hasExpErrors = true;
      if (!firstError) firstError = pullErrMsg;
    } else if (expPullResult && !skipPull && !repoOverride) {
      const pullSection = [];
      const newExps = expPullResult.newExpenses || [];
      const updatedExps = expPullResult.updatedExpenses || [];
      if (newExps.length > 0) {
        let text = `• New Expenses (${newExps.length}):\n` + newExps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (newExps.length > 20) text += `\n  ...and ${newExps.length - 20} more`;
        pullSection.push(text);
      }
      if (updatedExps.length > 0) {
        let text = `• Updated Expenses (${updatedExps.length}):\n` + updatedExps.slice(0, 20).map((s) => `  - ${s}`).join("\n");
        if (updatedExps.length > 20) text += `\n  ...and ${updatedExps.length - 20} more`;
        pullSection.push(text);
      }
      logs.unshift(
        pullSection.length > 0
          ? `[Expenses Download]\n` + pullSection.join("\n\n")
          : `[Expenses Download]\n• No new or updated expenses.`
      );
    }

    const hasRealChanges =
      retFixCount > 0 ||
      pushCount > 0 ||
      prePartPaid.count > 0 ||
      postPartPaid.count > 0 ||
      gaps1.count > 0 ||
      gaps2.count > 0 ||
      overdueConf.count > 0 ||
      overdueOut.count > 0 ||
      Boolean(expPullResult && ((expPullResult.newExpenses?.length || 0) > 0 || (expPullResult.updatedExpenses?.length || 0) > 0));

    if (hasExpErrors) {
      isSuccess = false;
      msg = firstError || "Error during run";
      summaryText = hasRealChanges ? "Adjustments made with errors." : firstError || "Error during run";
    } else if (!hasRealChanges) {
      summaryText = "No changes required.";
      logs.push("No new expenses matched or created.");
    } else {
      summaryText = "Adjustments made to expenses.";
    }
  } catch (e) {
    isSuccess = false;
    hasExpErrors = true;
    msg = "Error: Expenses Sequence - " + e.message;
    summaryText = "Error: Expenses Sequence";
    logs.push(msg);
  }

  const rawHistory = dca.getCell("BM4");
  let rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg, nowDate.getTime());
  dca.setCell("BM4", rolling.historyJson);
  dca.setCell("AC4", rolling.summary);
  dca.setCell("AB4", nowDate);
  dca.setCell("F4", "NO");

  if (!evalOnly) {
    try {
      await repo.commit({
        forceRecompute: hadPreReloadEntityMutations,
        dirtyBridgeTabs: [...preReloadDirtyBridgeTabs],
        comparisonDomains: ["dir"],
        masterConfigGridPatches: dryRun
          ? null
          : {
              ...(b102DirCompSeed ? { DirComp: b102DirCompSeed } : {}),
            },
        automationLogs: [],
        dryRun,
      });

      const commRes = await reconcileCommissionsAfterExpenseRun_(ctx, {
        absorbedMatches: absorbedCommMatches,
        dryRun,
        evalOnly,
      });
      if (commRes.logs?.length > 0) {
        logs.push(...commRes.logs);
      }
      const commDeltaCount = (commRes.matchedCount || 0) + (commRes.paidUpgradeCount || 0);
      if (commDeltaCount > 0) {
        updateCount += commDeltaCount;
        if (summaryText === "No changes required.") {
          summaryText = "Adjustments made to expenses.";
        }
      }
    } finally {
      rolling = computeUpdatedRollingLog_(rawHistory, updateCount, isSuccess, msg, nowDate.getTime());
      dca.setCell("BM4", rolling.historyJson);
      dca.setCell("AC4", rolling.summary);

      if (!dryRun && ctx?.clientId) {
        await insertAutomationLogEntries(
          ctx,
          [
            {
              timestamp: nowDate.toISOString(),
              category: "EXPENSES",
              summary: summaryText,
              details: logs.join("\n\n"),
            },
          ],
          { source: "automator" }
        ).catch(() => {});
        await persistRollingExecHistory(ctx, "expense", rolling.historyJson, { nowDate }).catch(() => {});
        if (expLockHeld) {
          await releaseSequenceLock(ctx, "expense", nowDate, { lockToken: expLockToken }).catch(() => { });
        }
      }
    }

    if (!dryRun) {
      await invalidatePmaClientCache(ctx.clientSheetId || ctx.clientId || null, ctx.masterSheetId, ["jobs", "outgoings", "salaries", "cash", "views"]).catch(() => {});
      if (processedExpenseIds.length > 0) {
        await resolveAssignedAlertsInMemoryAndCache(null, {
          clientName: ctx.clientName,
          expenseIds: processedExpenseIds,
          resolvedStatus: "auto_resolved",
        }).catch(() => {});
      }
      try {
        const relDisc = await loadRelationalDiscrepancies(ctx, { domain: "dir", side: "app_vs_pulse", onlyFlagged: true }).catch(() => null);
        if (Array.isArray(relDisc?.rows)) {
          const activeExpenseDiscrIds = new Set();
          for (const dRow of relDisc.rows) {
            const f = dRow.discrepancy_flags || {};
            if (!f.missing && !f.descMismatch && !f.netMismatch && !f.vatMismatch && !f.recDateMismatch && !f.payDateMismatch && !f.statusMismatch) {
              continue;
            }
            const txId = String(dRow.app_snapshot?.txId || "").trim().replace(/^#/, "");
            if (txId) activeExpenseDiscrIds.add(txId);
          }
          await reconcileResolvedDiscrepancyAlertsInMemoryAndCache(null, {
            clientName: ctx.clientName,
            activeExpenseDiscrIds,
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
    directCostsPulled:
      expPullResult?.totalFetched ||
      (Array.isArray(repo?.masterBundle?.accountingDirectCosts) ? repo.masterBundle.accountingDirectCosts.length : 0),
    summary: summaryText,
    logs,
    hadError: hasExpErrors,
    error: firstError || "",
    dcaGrid: alertGrid,
    keyInfoGrid,
    tki: repo.tenantKeyInfo || null,
  };
}
