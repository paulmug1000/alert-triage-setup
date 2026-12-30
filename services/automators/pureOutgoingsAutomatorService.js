/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 3A: PURE ENTITY OUTGOINGS AUTOMATOR
 * ============================================================================
 * Pure-relational replacements for:
 *   - `pushOutgoingsToClientSheetDirect` (`pushOutgoingsPureEntity`)
 *   - `pullOutgoingsNotesDirect` (`pullOutgoingsNotesPureEntity`)
 *   - `syncExpenseTransactionBreakdownDirect` (`syncExpenseTransactionBreakdownPureEntity`)
 *
 * Operates strictly on `repo.outgoingItems`, `repo.contractorEntries`,
 * `repo.nbToFindRow.outgoings_rollups`, `bank_recon_periods`,
 * `bank_recon_items`, `accounting_pl_lines`, `accounting_direct_costs`,
 * and `evaluateRelationalPLCompDirect` — zero 2D `Outgoings` / `Recon`
 * grid loading, zero `reconstructRelationalTabFromBundle`, zero
 * `reconstructRelationalReconTabFromBundle`, zero blueprint reads.
 * ============================================================================
 */

import { loadPureAutomatorRepo } from "./relationalAutomatorRepo.js";
import { toPositiveRowNum } from "../../utils/rowNumHelpers.js";
import { resolvePureAutomatorConfig } from "./pureAutomatorConfigHelpers.js";
import { acquireSequenceLock, releaseSequenceLock } from "./sequenceLockService.js";
import { getSupabaseAdmin } from "../supabaseClient.js";
import { loadTenantKeyInfo } from "../tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "../stage6SchemaStatus.js";
import { evaluateRelationalPLCompDirect } from "../relationalMasterPlTimeService.js";
import { buildBaseRawMasterTabsFromBundle } from "../relationalMasterService.js";
import {
  preloadClientRelationalReconBundle,
  invalidateClientRelationalReconCache,
  rebuildReconPlAddsGridFromPeriods,
  buildPlAddsGridFromAdjustments,
} from "../relationalReconService.js";
import { autoReconcileClientBankTransactions } from "../bankTransactionsService.js";
import {
  loadConnectorContextState,
  persistConnectorScriptProperties,
  saveConnectorConfigPatch,
} from "../nativeConnectorUtils.js";
import {
  fetchNativeAllCostTransactions,
  fetchNativeSingleMonthPLReport,
  refreshNativeChartOfAccountsDirect,
  updateNativeSingleMonthPL,
} from "../nativeAccountingPullService.js";
import { computeAndPersistNativeMasterComparisons, invalidateClientNativeMasterCompCache } from "../nativeMasterComparisonService.js";
import { invalidateClientActivityCache } from "../activityService.js";
import { reconcileClientContractorCommissionBills } from "../commissionsService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "../calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "../clientSheetBridgeService.js";
import { colIdxForMonth36 } from "../calcEngine/outgoingsCalc.js";
import { parseOutgoingPeriodTransactionsJson, serializeOutgoingPeriodTransactionsJson } from "../stage3SchemaStatus.js";
import { dateToSerial, formatGasDate } from "../utils/sheetValueUtils.js";
import { pickTypedOverRawValue } from "../utils/sheetPrimitives.js";
import {
  computeExpenseTransactionBreakdownEdits_,
  computePullOutgoingsNotesGrid_,
  computePushOutgoingsGridEdits_,
} from "../nativeOutgoingsSyncService.js";
import {
  acknowledgeReleasedQuarantineCategories,
  extractQuarantinedPLCategoriesWithAmounts,
  mergePlUpdatesIntoPlFromAppGrid,
  peekReleasedQuarantineCategories,
  withClientPlClassifyWriteLock,
} from "../plQuarantineService.js";
import {
  buildKnownPlAccountNamesSet,
  loadClientYeJournalTreatments,
  reconcileBoundaryJournalsDuringOutgoingsSync,
} from "../yeJournalTreatmentsService.js";
import {
  normalizeDepreciationTreatmentConfig,
  parseFyStartMonth1,
} from "../../utils/depreciationTreatmentHelpers.js";
import {
  computeEffectiveYeJournalDeltasByYm,
  normalizeYeAccountKey,
} from "../../utils/yeJournalHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("services/automators/pureOutgoingsAutomatorService.js is server-only.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MONTHLY_COLS = new Set(Array.from({ length: 36 }, (_, m) => colIdxForMonth36(m)));
const MANAGED_MONTHLY_AND_META_COLS = new Set([0, 1, 2, 3, 4, 5, ...MONTHLY_COLS]);

function isSystemManagedCommissionOutgoingItem_(item, fallbackName = "") {
  if (item?.raw_scalars?._isCommissionPhasingRow || item?.raw_scalars?._isEmployeeCommissionExpenseRow) return true;
  const nm = String(item?.name || fallbackName || "").trim().toLowerCase();
  return (
    nm === "commission phasing" ||
    nm === "commission phasing (non-delivery)" ||
    nm.startsWith("commission phasing") ||
    /^employee commissions(?:\s*\((?:non-delivery|delivery)\))?$/i.test(nm)
  );
}

export function buildOutgoingsMatricesFromRepo_(repo) {
  const outR =
    repo.nbToFindRow?.outgoings_rollups && typeof repo.nbToFindRow.outgoings_rollups === "object"
      ? repo.nbToFindRow.outgoings_rollups
      : repo.nbToFindRow?.reconciled_rollups?._outgoingsRollups &&
          typeof repo.nbToFindRow.reconciled_rollups._outgoingsRollups === "object"
        ? repo.nbToFindRow.reconciled_rollups._outgoingsRollups
        : {};

  const rowCount = Math.max(310, Number(outR.rowCount) || 310);
  const values = Array.from({ length: rowCount }, () => []);
  const formulas = Array.from({ length: rowCount }, () => []);

  // 1. Apply sparse section anchors & rollup rows (headers, totals, Non-Op, Row 300/304/305)
  const sparseRows = outR.rows && typeof outR.rows === "object" ? outR.rows : {};
  for (const [rk, rowObj] of Object.entries(sparseRows)) {
    const r0 = parseInt(rk, 10);
    if (!Number.isInteger(r0) || r0 < 0 || !rowObj || typeof rowObj !== "object") continue;
    while (values.length <= r0) {
      values.push([]);
      formulas.push([]);
    }
    for (const [ck, cv] of Object.entries(rowObj)) {
      if (PROTOTYPE_KEYS.has(ck) || ck.startsWith("__")) continue;
      const c0 = parseInt(ck, 10);
      if (!Number.isInteger(c0) || c0 < 0) continue;
      values[r0][c0] = cv;
      formulas[r0][c0] = cv;
    }
  }

  // Ensure standard anchor labels exist if nb_to_find lacked them
  const findAnchor = (txt) =>
    values.some((r) => String(r?.[0] ?? "").trim().toLowerCase() === txt.toLowerCase());
  if (!findAnchor("Other expenses")) values[123][0] = "Other expenses";
  if (!findAnchor("Total other expenses") && !findAnchor("Total other expenses - delivery")) {
    values[226][0] = "Total other expenses";
  }
  if (!findAnchor("Non-operating income")) values[259][0] = "Non-operating income";
  if (!findAnchor("Total non-operating income")) values[272][0] = "Total non-operating income";
  if (!findAnchor("Non-operating expenses")) values[279][0] = "Non-operating expenses";
  if (!findAnchor("Total non-operating expenses")) values[292][0] = "Total non-operating expenses";

  // Ensure Row 0 monthly headers align with bridgeFyCalendar
  const months = repo.bridgeFyCalendar?.months || [];
  for (let m = 0; m < 36 && m < months.length; m++) {
    const c = colIdxForMonth36(m);
    if (values[0][c] === undefined || values[0][c] === "") {
      values[0][c] = months[m].startSerial;
      formulas[0][c] = months[m].startSerial;
    }
  }

  // 1b. Overlay normalized Row 300/304/305 (`pulse_outgoing_period_transactions` & `pulse_vat_period_actuals`) when loaded
  if (typeof repo.getColIdxForYm === "function") {
    const txnsByYm = new Map();
    for (const t of repo.outgoingPeriodTransactions || []) {
      const ym = String(t?.period_ym || "").trim();
      if (!ym) continue;
      if (!txnsByYm.has(ym)) txnsByYm.set(ym, []);
      txnsByYm.get(ym).push(t);
    }
    const ensureRow = (r0) => {
      while (values.length <= r0) {
        values.push([]);
        formulas.push([]);
      }
    };
    const reconciledYms = new Set();
    for (const vr of repo.vatPeriodActuals || []) {
      const ym = String(vr?.period_ym || "").trim();
      if (!ym) continue;
      if (vr.is_reconciled) reconciledYms.add(ym);
      const c0 = repo.getColIdxForYm(ym);
      if (c0 == null || c0 < 0) continue;
      if (vr.cash_vat_actual !== null && vr.cash_vat_actual !== undefined && vr.cash_vat_actual !== "") {
        ensureRow(303);
        values[303][c0] = Number(vr.cash_vat_actual);
        formulas[303][c0] = Number(vr.cash_vat_actual);
      } else if (vr.is_reconciled) {
        ensureRow(303);
        values[303][c0] = "";
        formulas[303][c0] = "";
      }
      if (vr.accrual_vat_actual !== null && vr.accrual_vat_actual !== undefined && vr.accrual_vat_actual !== "") {
        ensureRow(304);
        values[304][c0] = Number(vr.accrual_vat_actual);
        formulas[304][c0] = Number(vr.accrual_vat_actual);
      } else if (vr.is_reconciled) {
        ensureRow(304);
        values[304][c0] = "";
        formulas[304][c0] = "";
      }
    }
    for (const [ym, txns] of txnsByYm.entries()) {
      const c0 = repo.getColIdxForYm(ym);
      if (c0 == null || c0 < 0) continue;
      ensureRow(299);
      const jsonStr = serializeOutgoingPeriodTransactionsJson(txns);
      values[299][c0] = jsonStr;
      formulas[299][c0] = jsonStr;
    }
    for (const ym of reconciledYms) {
      if (txnsByYm.has(ym)) continue;
      const c0 = repo.getColIdxForYm(ym);
      if (c0 == null || c0 < 0) continue;
      ensureRow(299);
      values[299][c0] = "[]";
      formulas[299][c0] = "[]";
    }
  }

  // 2. Overlay repo.outgoingItems onto rows 13..299 (assigning virtual slots to unpinned sheet_row_num=null items)
  const itemsByRowNum = new Map();
  const slotByItemId = new Map();
  const unpinnedItemIds = new Set();
  const placeItemAtRow_ = (it, rowNum) => {
    itemsByRowNum.set(rowNum, it);
    if (it?.id) slotByItemId.set(it.id, rowNum);
    const r0 = rowNum - 1;
    while (values.length <= r0) {
      values.push([]);
      formulas.push([]);
    }
    const rs = it.raw_scalars && typeof it.raw_scalars === "object" ? it.raw_scalars : {};
    const fallbacks = {
      0: it.name || "",
      1: it.vat_applicable || "",
      2: it.invoice_timing || "",
      3: it.payment_timing || "",
      4: it.delivery_pct ?? "",
    };
    for (let c = 0; c <= 5; c++) {
      const k = String(c);
      const hasRawKey = Object.prototype.hasOwnProperty.call(rs, k);
      const val = c <= 4
        ? pickTypedOverRawValue({
            typedVal: fallbacks[c],
            rawVal: hasRawKey ? rs[k] : undefined,
            hasRaw: hasRawKey,
            suppressZeroWithoutRaw: c === 4,
          })
        : (hasRawKey ? rs[k] : "");
      if (val !== "" && val !== undefined && val !== null) {
        values[r0][c] = val;
        formulas[r0][c] = val;
      }
    }
    const monthlyCols = it.monthly_amounts && typeof it.monthly_amounts === "object" ? it.monthly_amounts : {};
    const monthlyYm = it.monthly_ym_amounts && typeof it.monthly_ym_amounts === "object" ? it.monthly_ym_amounts : {};
    for (const c of MONTHLY_COLS) {
      const ym = repo.getYmForColIdx(c);
      const hasYm = ym && Object.prototype.hasOwnProperty.call(monthlyYm, ym);
      const hasCol = Object.prototype.hasOwnProperty.call(monthlyCols, String(c));
      const v = hasYm ? monthlyYm[ym] : hasCol ? monthlyCols[String(c)] : undefined;
      if (v !== "" && v !== undefined && v !== null) {
        values[r0][c] = v;
        formulas[r0][c] = v;
      }
    }
    const customF = it.custom_formulas && typeof it.custom_formulas === "object" ? it.custom_formulas : {};
    for (const [ck, fv] of Object.entries(customF)) {
      if (PROTOTYPE_KEYS.has(ck) || typeof fv !== "string" || !fv.startsWith("=")) continue;
      const cIdx = parseInt(ck, 10);
      if (Number.isInteger(cIdx) && cIdx >= 0) formulas[r0][cIdx] = fv;
    }
    const fieldF = it.field_formulas && typeof it.field_formulas === "object" ? it.field_formulas : {};
    if (typeof repo.getColIdxForYm === "function") {
      for (const [fk, fv] of Object.entries(fieldF)) {
        if (PROTOTYPE_KEYS.has(fk) || !fk.startsWith("ym:") || typeof fv !== "string" || !fv.startsWith("=")) continue;
        const cIdx = repo.getColIdxForYm(fk.slice(3));
        if (Number.isInteger(cIdx) && cIdx >= 0) formulas[r0][cIdx] = fv;
      }
    }
  };

  const unpinnedItems = [];
  for (const it of repo.outgoingItems || []) {
    const rowNum = Number(it?.sheet_row_num);
    if (Number.isInteger(rowNum) && rowNum >= 13 && rowNum <= 305) {
      placeItemAtRow_(it, rowNum);
    } else if (it?.sheet_row_num == null) {
      unpinnedItems.push(it);
    }
  }
  const sectionRanges = {
    contractor: [13, 110],
    making_up_cos: [111, 111],
    dividend: [118, 119],
    expense: [126, 223],
    non_op_income: [262, 271],
    non_op_expense: [282, 291],
  };
  const virtualOverflowSectionByRow = new Map();
  let nextVirtualOverflowRow = 320;
  for (const it of unpinnedItems) {
    const sec = String(it?.section || "expense").trim().toLowerCase();
    const isDepExp = sec === "expense" && /^depreciation\s+expense$/i.test(String(it?.name || "").trim());
    let freeRow = -1;
    if (isDepExp && !itemsByRowNum.has(224)) {
      freeRow = 224;
    } else {
      const [rMin, rMax] = sectionRanges[sec] || [126, 223];
      for (let cand = rMin; cand <= rMax; cand++) {
        if (!itemsByRowNum.has(cand)) {
          freeRow = cand;
          break;
        }
      }
      if (freeRow === -1 && sec === "expense" && !itemsByRowNum.has(224)) {
        freeRow = 224;
      }
    }
    if (freeRow === -1) {
      freeRow = nextVirtualOverflowRow++;
      virtualOverflowSectionByRow.set(freeRow, sec);
    }
    if (it?.id) unpinnedItemIds.add(it.id);
    placeItemAtRow_(it, freeRow);
  }

  return { values, formulas, itemsByRowNum, slotByItemId, unpinnedItemIds, virtualOverflowSectionByRow, outR };
}

function buildNotesObjFromRepo_(repo, { slotByItemId = null } = {}) {
  const notesObj = {};
  const outR =
    repo.nbToFindRow?.outgoings_rollups && typeof repo.nbToFindRow.outgoings_rollups === "object"
      ? repo.nbToFindRow.outgoings_rollups
      : repo.nbToFindRow?.reconciled_rollups?._outgoingsRollups || {};
  if (outR.notes && typeof outR.notes === "object") {
    for (const [k, v] of Object.entries(outR.notes)) {
      if (!PROTOTYPE_KEYS.has(k) && v) notesObj[k] = v;
    }
  }
  for (const it of repo.outgoingItems || []) {
    const rawSlot =
      slotByItemId && it?.id && slotByItemId.has(it.id)
        ? slotByItemId.get(it.id)
        : toPositiveRowNum(it?.sheet_row_num);
    const r0 = rawSlot !== null ? Number(rawSlot) - 1 : -1;
    const sec = String(it?.section || "").trim().toLowerCase();
    const isContractorOrCosRow =
      (r0 >= 0 && r0 < 111) ||
      (r0 >= 319 && (sec === "contractor" || sec === "making_up_cos"));
    if (!Number.isInteger(r0) || !isContractorOrCosRow) continue;
    const fNotes = it.field_notes && typeof it.field_notes === "object" ? it.field_notes : {};
    for (const [fk, nv] of Object.entries(fNotes)) {
      if (!fk.startsWith("ym:") || !nv) continue;
      const c = repo.getColIdxForYm(fk.slice(3));
      if (c != null) notesObj[`${r0}:${c}`] = nv;
    }
    const cNotes = it.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};
    for (const [ck, nv] of Object.entries(cNotes)) {
      const c = parseInt(ck, 10);
      if (Number.isInteger(c) && c >= 0 && nv && !notesObj[`${r0}:${c}`]) {
        notesObj[`${r0}:${c}`] = nv;
      }
    }
  }
  return notesObj;
}

function applyOutgoingsMatrixDiffsToRepo_(repo, { nextValues, nextFormulas, itemsByRowNum, unpinnedItemIds = null, virtualOverflowSectionByRow = null, touchedRows1 = null, clearedRows1 = [], upsertNonOpRollupRows = [] }) {
  // 1. Delete cleared invalid rows from repo.outgoingItems (e.g., row 125 or error categories)
  for (const rNum of clearedRows1 || []) {
    const existing = itemsByRowNum.get(rNum);
    if (isSystemManagedCommissionOutgoingItem_(existing)) continue;
    if (existing?.id) {
      repo.removeOutgoingItem(existing.id);
      itemsByRowNum.delete(rNum);
    }
    const r0 = rNum - 1;
    const patchObj = (holder) => {
      if (!holder?.rows) return;
      if (holder.rows[String(r0)]) {
        delete holder.rows[String(r0)];
        repo.markNbOutgoingsRollupsDirty();
      }
    };
    patchObj(repo.nbToFindRow?.outgoings_rollups);
    if (repo.nbToFindRow?.reconciled_rollups?._outgoingsRollups) {
      delete repo.nbToFindRow.reconciled_rollups._outgoingsRollups;
      repo.markNbOutgoingsRollupsDirty();
    }
  }

  // 2. Apply updated / new expense items in rows 126..224 (plus dividends 118..119 & non-op 262..271 / 282..291 when 0040 ready)
  const nonOpReady = Boolean(repo.stage3SchemaStatus?.nonOpSectionsReady);
  const targetRows = new Set(touchedRows1 || []);
  if (!touchedRows1) {
    for (let rNum = 126; rNum <= 224; rNum++) targetRows.add(rNum);
    if (nonOpReady) {
      for (let rNum = 262; rNum <= 271; rNum++) targetRows.add(rNum);
      for (let rNum = 282; rNum <= 291; rNum++) targetRows.add(rNum);
    }
    for (const rNum of itemsByRowNum.keys()) {
      if (
        (rNum >= 118 && rNum <= 224) ||
        (virtualOverflowSectionByRow && virtualOverflowSectionByRow.has(rNum)) ||
        (nonOpReady && ((rNum >= 262 && rNum <= 271) || (rNum >= 282 && rNum <= 291)))
      ) {
        targetRows.add(rNum);
      }
    }
  }

  const remainingNonOpRollupRows = [];
  for (const r0 of upsertNonOpRollupRows || []) {
    const rowNum = r0 + 1;
    const isNonOpRow = (rowNum >= 262 && rowNum <= 271) || (rowNum >= 282 && rowNum <= 291);
    if (nonOpReady && isNonOpRow) {
      targetRows.add(rowNum);
    } else {
      remainingNonOpRollupRows.push(r0);
    }
  }

  for (const rowNum of targetRows) {
    if (rowNum === 225 || rowNum === 226 || rowNum === 238) continue;
    const r0 = rowNum - 1;
    const vRow = nextValues[r0] || [];
    const fRow = nextFormulas[r0] || [];
    const existing = itemsByRowNum.get(rowNum) || null;
    const nameStr = String(vRow[0] ?? "").trim();
    if (isSystemManagedCommissionOutgoingItem_(existing, nameStr)) continue;

    let hasMonthly = false;
    for (const c of MONTHLY_COLS) {
      const v = vRow[c];
      const f = fRow[c];
      if ((v !== "" && v !== undefined && v !== null) || (typeof f === "string" && f.startsWith("="))) {
        hasMonthly = true;
        break;
      }
    }
    const hasMeta = [0, 1, 2, 3, 5].some((c) => {
      const v = vRow[c];
      return v !== "" && v !== undefined && v !== null;
    });
    if (!existing && !hasMeta && !hasMonthly) continue;
    if (!existing && !nameStr && !hasMonthly) continue;
    const existingNameStr = String(existing?.name ?? "").trim();
    if (!nameStr && !hasMonthly && (!existing || !existingNameStr)) continue;

    const isVirtualOverflow = Boolean(virtualOverflowSectionByRow?.has(rowNum));
    const derivedSection =
      (isVirtualOverflow ? virtualOverflowSectionByRow.get(rowNum) : null) ||
      (rowNum === 118 || rowNum === 119
        ? "dividend"
        : rowNum >= 262 && rowNum <= 271
          ? "non_op_income"
          : rowNum >= 282 && rowNum <= 291
            ? "non_op_expense"
            : "expense");
    const isUnpinned = Boolean(
      isVirtualOverflow ||
      (existing?.id && unpinnedItemIds?.has(existing.id)) ||
      (!existing && repo.sheetBridgeMode === "off")
    );
    const item = existing || {
      id: repo.newUuid(),
      client_id: repo.clientId,
      client_name: repo.clientName,
      section: derivedSection,
      sort_order: rowNum,
      sheet_row_num: isUnpinned ? null : rowNum,
      name: nameStr,
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    };

    item.name = String(vRow[0] ?? "");
    item.vat_applicable = String(vRow[1] ?? item.vat_applicable ?? "Yes");
    item.invoice_timing = String(vRow[2] ?? item.invoice_timing ?? "Curr");
    item.payment_timing = String(vRow[3] ?? item.payment_timing ?? "Curr");
    const rawDel = vRow[4];
    if (typeof rawDel === "string" && rawDel.includes("%")) {
      item.delivery_pct = (parseFloat(rawDel) || 0) / 100;
    } else if (rawDel !== "" && rawDel !== undefined && rawDel !== null) {
      item.delivery_pct = Number(rawDel) || 0;
    }

    const nextScalars = { ...(item.raw_scalars || {}) };
    for (let c = 0; c <= 5; c++) {
      const v = vRow[c];
      if (v !== "" && v !== undefined && v !== null) nextScalars[String(c)] = v;
      else delete nextScalars[String(c)];
    }
    item.raw_scalars = nextScalars;

    const nextMonthlyCols = { ...(item.monthly_amounts || {}) };
    const nextMonthlyYm = { ...(item.monthly_ym_amounts || {}) };
    const nextCustomF = { ...(item.custom_formulas || {}) };
    const nextFieldF = { ...(item.field_formulas || {}) };

    for (const c of MONTHLY_COLS) {
      const ck = String(c);
      const ym = repo.getYmForColIdx(c);
      const val = vRow[c];
      const f = fRow[c];
      const isF = typeof f === "string" && f.startsWith("=");
      if (isF) {
        nextCustomF[ck] = f;
        if (ym) nextFieldF[`ym:${ym}`] = f;
      } else {
        delete nextCustomF[ck];
        if (ym) delete nextFieldF[`ym:${ym}`];
      }
      if (val !== "" && val !== undefined && val !== null) {
        nextMonthlyCols[ck] = val;
        if (ym) nextMonthlyYm[ym] = val;
      } else {
        delete nextMonthlyCols[ck];
        if (ym) delete nextMonthlyYm[ym];
      }
    }
    item.monthly_amounts = nextMonthlyCols;
    item.monthly_ym_amounts = nextMonthlyYm;
    item.custom_formulas = nextCustomF;
    item.field_formulas = nextFieldF;
    repo.upsertOutgoingItem(item);
    itemsByRowNum.set(rowNum, item);
  }

  // 3. Persist remaining legacy Non-Op rows (pre-0040 fallback) & Row 300/304/305 into nbToFind.outgoings_rollups + normalized Stage 3 tables
  if (remainingNonOpRollupRows.length > 0) {
    if (!repo.nbToFindRow) {
      repo.ensureNbToFindRow();
    }
    const ensureRowsObj = (holder) => {
      if (!holder.rows || typeof holder.rows !== "object") holder.rows = {};
      return holder.rows;
    };
    if (!repo.nbToFindRow.outgoings_rollups) repo.nbToFindRow.outgoings_rollups = { rows: {} };
    if (repo.nbToFindRow.reconciled_rollups?._outgoingsRollups) {
      delete repo.nbToFindRow.reconciled_rollups._outgoingsRollups;
    }
    const rA = ensureRowsObj(repo.nbToFindRow.outgoings_rollups);
    for (const r0 of remainingNonOpRollupRows) {
      const vRow = nextValues[r0] || [];
      const fRow = nextFormulas[r0] || [];
      const rowMap = {};
      const limitC = Math.max(vRow.length, fRow.length);
      for (let c = 0; c < limitC; c++) {
        const val = typeof fRow[c] === "string" && fRow[c].startsWith("=") ? fRow[c] : vRow[c];
        if (val !== "" && val !== undefined && val !== null) rowMap[String(c)] = val;
      }
      if (Object.keys(rowMap).length > 0) {
        rA[String(r0)] = { ...rowMap };
      } else {
        delete rA[String(r0)];
      }
      if (repo.stage3SchemaStatus?.periodActualsReady && (r0 === 299 || r0 === 303 || r0 === 304) && typeof repo.stagePeriodActualRowFromMatrix === "function") {
        repo.stagePeriodActualRowFromMatrix(r0, rowMap, { parseOutgoingPeriodTransactionsJson });
      }
    }
    repo.markNbOutgoingsRollupsDirty();
  }
}

function buildReconTabsMapDirectlyFromBundle_(reconBundle, tenantKeyInfo = null) {
  const reconTabsMap = {};
  if (!(reconBundle?.periodByMonth instanceof Map)) return reconTabsMap;
  for (const [mTab, period] of reconBundle.periodByMonth.entries()) {
    if (!/^\d{4}$/.test(String(mTab || "").trim()) || !period) continue;
    const frame = period.period_frame && typeof period.period_frame === "object" ? period.period_frame : {};
    const headerRows =
      Array.isArray(frame.headerRows) && frame.headerRows.length > 0
        ? frame.headerRows
        : Array.isArray(period.header_meta?.headerRows)
          ? period.header_meta.headerRows
          : [];
    const sparseCells = Array.isArray(frame.sparseCells) ? frame.sparseCells : [];
    const items = reconBundle.itemsByMonth?.get(mTab) || [];
    const grid = [];
    for (let r = 0; r < headerRows.length; r++) {
      grid[r] = Array.isArray(headerRows[r]) ? [...headerRows[r]] : [];
    }
    for (const entry of sparseCells) {
      if (!Array.isArray(entry) || entry.length < 3) continue;
      const [r, c, v] = entry;
      while (grid.length <= r) grid.push([]);
      while (grid[r].length <= c) grid[r].push("");
      grid[r][c] = v;
    }
    while (grid.length <= 1) grid.push([]);
    while (grid[0].length <= 104) grid[0].push("");
    if ((grid[0][104] === undefined || grid[0][104] === "") && period.platform_tag) {
      grid[0][104] = period.platform_tag;
    }
    const platformTagStr = String(grid[0]?.[104] || period.platform_tag || "").trim().toLowerCase();
    const isQbPlatform =
      platformTagStr.includes("quickbooks") || platformTagStr === "qb" || platformTagStr.includes("qbo");
    while (grid[1].length <= 95) grid[1].push("");
    if (grid[1][95] === undefined || grid[1][95] === "") {
      grid[1][95] =
        period.completion_value ??
        (period.raw_cr2 && Object.prototype.hasOwnProperty.call(period.raw_cr2, "value")
          ? period.raw_cr2.value
          : Boolean(period.is_complete));
    }
    let maxUnrecR0 = 3;
    for (const it of items) {
      if (it?.item_type === "unreconciled") {
        const rn = Number(it.row_index) - 1;
        if (rn > maxUnrecR0) maxUnrecR0 = rn;
      }
    }
    const writeUnrecSlice_ = (destR0, typedArr, raw = [], cpVal = undefined) => {
      while (grid.length <= destR0) grid.push([]);
      for (let c = 0; c <= 10; c++) {
        const destC = 81 + c;
        while (grid[destR0].length <= destC) grid[destR0].push("");
        const hasRawCol = raw.length > c;
        grid[destR0][destC] = pickTypedOverRawValue({
          typedVal: typedArr[c],
          rawVal: hasRawCol ? raw[c] : undefined,
          hasRaw: hasRawCol && raw[c] !== "" && raw[c] !== null && raw[c] !== undefined,
          isDateCol: c === 2,
          suppressZeroWithoutRaw: c === 5,
        });
      }
      if (cpVal !== undefined && cpVal !== null && cpVal !== "") {
        while (grid[destR0].length <= 93) grid[destR0].push("");
        grid[destR0][93] = cpVal;
      }
    };
    for (const it of items) {
      if (it?.item_type !== "unreconciled") continue;
      const r0 = Number(it.row_index) - 1;
      if (!Number.isInteger(r0) || r0 < 3) continue;
      const raw = Array.isArray(it.raw_row) && it.raw_row.length > 0 ? [...it.raw_row] : [];
      const splitLegs = Array.isArray(it.splits) && it.splits.length > 0 ? it.splits : null;
      if (splitLegs) {
        const plLegs = splitLegs.filter((leg) => String(leg?.pl_category || "").trim());
        plLegs.forEach((leg, legIdx) => {
          const destR0 = legIdx === 0 ? r0 : ++maxUnrecR0;
          const gross = Number(leg.gross_amount) || 0;
          const signedForPlatform = isQbPlatform ? -gross : gross;
          const legVat = String(leg.vat_applies || "No").trim() || "No";
          const rawSplitVatRate = Number(tenantKeyInfo?.vat_rate);
          const effSplitVatRate = Number.isFinite(rawSplitVatRate) && rawSplitVatRate >= 0 && rawSplitVatRate < 1 ? rawSplitVatRate : 0.2;
          const legCp = Math.round(-(legVat.toLowerCase() === "yes" ? signedForPlatform / (1 + effSplitVatRate) : signedForPlatform) * 100) / 100;
          writeUnrecSlice_(
            destR0,
            [
              it.account_name || "",
              it.is_non_cash || it.metadata?.isNonCash ? "Non-cash" : "",
              it.txn_date || "",
              it.payee || "",
              leg.note ? `${it.particulars || ""} (${leg.note})`.trim() : (it.particulars || ""),
              signedForPlatform,
              "",
              "",
              "",
              String(leg.pl_category || "").trim(),
              legVat,
            ],
            [],
            legCp
          );
        });
        continue;
      }
      const typedArr = [
        it.account_name || "",
        it.is_non_cash || it.metadata?.isNonCash ? "Non-cash" : "",
        it.txn_date || "",
        it.payee || "",
        it.particulars || "",
        isQbPlatform
          ? (Number(it.out_amount) || 0) - (Number(it.in_amount) || 0)
          : (Number(it.in_amount) || 0) - (Number(it.out_amount) || 0),
        "",
        "",
        "",
        it.category || "",
        it.vat_applies || "No",
      ];
      const cpFlag =
        it.cp_flag_value ??
        it.raw_cp?.value ??
        (Array.isArray(it.raw_row) && it.raw_row.length > 12 ? it.raw_row[12] : undefined);
      writeUnrecSlice_(r0, typedArr, raw, cpFlag);
    }
    reconTabsMap[mTab] = grid;
  }
  return reconTabsMap;
}

/**
 * Stage 3A-1: Push Outgoings (or PL Adds) from PLComp directly to `pulse_outgoing_items` + `pulse_nb_to_find`.
 */
export async function pushOutgoingsPureEntity(
  ctx,
  {
    includeUnreconciled = false,
    selectedCheckboxes = null,
    dryRun = false,
    repoOverride = null,
    plCompGridOverride = null,
  } = {}
) {
  let outLockHeld = false;
  let outLockToken = "";
  if (!dryRun && !repoOverride && Boolean(ctx?.clientId)) {
    let lockErrMsg = "";
    let lockRes = null;
    try {
      lockRes = await acquireSequenceLock(ctx, "outgoings");
    } catch (lockErr) {
      lockErrMsg = lockErr?.message || String(lockErr);
    }
    if (!lockRes || lockRes.ok === false) {
      if (lockRes?.alreadyLocked) {
        return {
          success: false,
          skippedLocked: true,
          alreadyLocked: true,
          message: "The outgoings automation sequence is already running for this client.",
          error: "The outgoings automation sequence is already running for this client.",
        };
      }
      return {
        success: false,
        skippedLocked: true,
        message: "Could not acquire the outgoings automation sequence lock; please retry shortly.",
        error: `Outgoings lock unavailable (${lockErrMsg || lockRes?.reason || "unavailable"}).`,
      };
    }
    outLockHeld = true;
    outLockToken = lockRes.lockToken || "";
  }
  try {
  const repo =
    repoOverride ||
    (await loadPureAutomatorRepo(ctx, {
      includeConfirmed: false,
      includePipeline: false,
      includeOutgoings: true,
      includeMasterTables: ["plLines"],
    }));

  let plCompGrid = plCompGridOverride;
  if (!plCompGrid) {
    const plRes = await evaluateRelationalPLCompDirect(ctx, {
      masterBundle: repo.masterBundle,
      tki: repo.tenantKeyInfo,
    });
    plCompGrid = plRes?.grid || [];
  }

  const { values, formulas, itemsByRowNum, unpinnedItemIds, virtualOverflowSectionByRow } = buildOutgoingsMatricesFromRepo_(repo);
  const evalRes = computePushOutgoingsGridEdits_({
    plCompGrid,
    outgoingsValues: values,
    outgoingsFormulas: formulas,
    includeUnreconciled,
    selectedCheckboxes,
  });

  if (!evalRes.success) {
    if (!dryRun) {
      import("../systemHealthWatchdog.js")
        .then(({ recordCircuitBreakerTripTelemetry }) =>
          recordCircuitBreakerTripTelemetry({
            clientName: ctx?.clientName || "",
            subsystem: "outgoings_push",
            tabName: "Outgoings",
            reason: evalRes.error || "Push Outgoings evaluation aborted.",
          })
        )
        .catch(() => {});
    }
    return evalRes;
  }

  const touchedRows = new Set();
  const nonOpRollupRows = new Set();
  for (const sec of evalRes.updatedSectionRanges || []) {
    for (let r1 = sec.startRow1; r1 <= sec.endRow1; r1++) {
      if ((r1 >= 126 && r1 <= 224) || virtualOverflowSectionByRow.has(r1)) touchedRows.add(r1);
      else if (r1 >= 250 && r1 <= 295) nonOpRollupRows.add(r1 - 1);
    }
  }
  for (const nr of evalRes.newRows || []) {
    if ((nr.row >= 126 && nr.row <= 224) || virtualOverflowSectionByRow.has(nr.row)) touchedRows.add(nr.row);
    else if (nr.row >= 250 && nr.row <= 295) nonOpRollupRows.add(nr.row - 1);
  }
  if (evalRes.depreciationInitedRow) touchedRows.add(evalRes.depreciationInitedRow);
  for (const tc of evalRes.touchedDepCells || []) touchedRows.add(tc.row1);

  const hasEdits =
    Boolean(evalRes.depreciationInitedRow) ||
    (evalRes.updatedSectionRanges?.length || 0) > 0 ||
    (evalRes.newRows?.length || 0) > 0 ||
    (evalRes.touchedDepCells?.length || 0) > 0;

  if (hasEdits) {
    applyOutgoingsMatrixDiffsToRepo_(repo, {
      nextValues: evalRes.nextValues,
      nextFormulas: evalRes.nextFormulas,
      itemsByRowNum,
      unpinnedItemIds,
      virtualOverflowSectionByRow,
      touchedRows1: [...touchedRows],
      upsertNonOpRollupRows: [...nonOpRollupRows],
    });
  }

  if (!dryRun && !repoOverride) {
    await repo.commit({
      comparisonDomains: ["dir", "pl"],
      dirtyBridgeTabs: hasEdits ? ["Outgoings"] : [],
      skipRecompute: !hasEdits,
      dryRun: false,
    });
    await invalidateClientActivityCache(ctx.clientName).catch(() => {});
  }

  return {
    success: true,
    message: evalRes.message,
    warnings: evalRes.warnings,
    changedSectionsCount: evalRes.updatedSectionRanges.length,
    newRowsCount: evalRes.newRows.length,
  };
  } finally {
    if (outLockHeld) {
      await releaseSequenceLock(ctx, "outgoings", new Date(), { lockToken: outLockToken }).catch(() => {});
    }
  }
}

/**
 * Stage 3A-2: Pull Outgoings contractor notes directly from `pulse_outgoing_items`
 * into `pulse_contractor_entries` (zero `Outgoings` 2D grid load).
 */
export async function pullOutgoingsNotesPureEntity(
  ctx,
  { dryRun = false, skipComparisonRecompute = false, repoOverride = null } = {}
) {
  let outNotesLockHeld = false;
  let outNotesLockToken = "";
  if (!dryRun && !repoOverride && Boolean(ctx?.clientId)) {
    let lockErrMsg = "";
    let lockRes = null;
    try {
      lockRes = await acquireSequenceLock(ctx, "outgoings");
    } catch (lockErr) {
      lockErrMsg = lockErr?.message || String(lockErr);
    }
    if (!lockRes || lockRes.ok === false) {
      if (lockRes?.alreadyLocked) {
        return {
          success: false,
          skippedLocked: true,
          alreadyLocked: true,
          message: "The outgoings automation sequence is already running for this client.",
          error: "The outgoings automation sequence is already running for this client.",
        };
      }
      return {
        success: false,
        skippedLocked: true,
        message: "Could not acquire the outgoings automation sequence lock; please retry shortly.",
        error: `Outgoings lock unavailable (${lockErrMsg || lockRes?.reason || "unavailable"}).`,
      };
    }
    outNotesLockHeld = true;
    outNotesLockToken = lockRes.lockToken || "";
  }
  try {
  const repo =
    repoOverride ||
    (await loadPureAutomatorRepo(ctx, {
      includeConfirmed: false,
      includePipeline: false,
      includeOutgoings: true,
      forceBridgeInbound: !dryRun,
    }));

  const { slotByItemId } = buildOutgoingsMatricesFromRepo_(repo);
  const notesObj = buildNotesObjFromRepo_(repo, { slotByItemId });
  const { nonEmptyCount } = computePullOutgoingsNotesGrid_({ outgoingsNotesGrid: notesObj });

  repo.reconcileContractorEntriesFromItemNotes();

  if (!dryRun && !repoOverride) {
    await repo.commit({
      skipRecompute: false,
      skipComparisonRecompute,
      comparisonDomains: skipComparisonRecompute ? [] : ["dir", "pl"],
      dirtyBridgeTabs: ["OutgNotes"],
      dryRun: false,
    });
  }

  return { success: true, notesCount: nonEmptyCount };
  } finally {
    if (outNotesLockHeld) {
      await releaseSequenceLock(ctx, "outgoings", new Date(), { lockToken: outNotesLockToken }).catch(() => {});
    }
  }
}

/**
 * Stage 3A-3: Sync monthly P&L + Recon unreconciled breakdown directly into
 * `pulse_outgoing_items` + `pulse_nb_to_find` (`outgoings_rollups` Rows 300/304/305).
 */
export async function syncExpenseTransactionBreakdownPureEntity(
  ctx,
  {
    injectedExpenseRows = null,
    skipBankAutoRecon = false,
    dryRun = false,
    skipComparisonRecompute = false,
    repoOverride = null,
    plCompGridOverride = null,
    reconBundleOverride = null,
    connStateOverride = null,
    fetchSingleMonthPlFnOverride = null,
    releasedQuarantineCategoriesOverride = null,
    yeTreatmentsOverride = null,
    depreciationTreatmentOverride = null,
    nowDate = new Date(),
    targetMonthKey = "",
    suppressOutgoingsUpdateAutoLog = false,
  } = {}
) {
  let shouldLock = false;
  let breakdownLockToken = "";
  if (!dryRun && !repoOverride && Boolean(ctx?.clientId)) {
    let lockErrMsg = "";
    let lockRes = null;
    try {
      lockRes = await acquireSequenceLock(ctx, "outgoings", nowDate);
    } catch (lockErr) {
      lockErrMsg = lockErr?.message || String(lockErr);
    }
    if (!lockRes || lockRes.ok === false) {
      if (lockRes?.alreadyLocked) {
        return {
          success: false,
          skippedLocked: true,
          alreadyLocked: true,
          updated: 0,
          error: "The outgoings automation sequence is already running for this client.",
        };
      }
      return {
        success: false,
        skippedLocked: true,
        updated: 0,
        error: `Outgoings lock unavailable (${lockErrMsg || lockRes?.reason || "unavailable"}).`,
      };
    }
    shouldLock = true;
    breakdownLockToken = lockRes.lockToken || "";
  }
  try {
  const repo =
    repoOverride ||
    (await loadPureAutomatorRepo(ctx, {
      includeConfirmed: false,
      includePipeline: false,
      includeOutgoings: true,
      includeMasterTables: ["plLines", "directCosts"],
    }));

  const connState = connStateOverride ? connStateOverride : await loadConnectorContextState(ctx);
  const rawKeyInfoOverride =
    Array.isArray(connState?.keyInfoGrid) && connState.keyInfoGrid.length > 0 ? connState.keyInfoGrid : null;
  const { keyInfoGrid } = resolvePureAutomatorConfig(repo, {
    keyInfoGrid: connState?.keyInfoGrid || null,
    domain: "expenses",
  });
  const rawBaseTabs = buildBaseRawMasterTabsFromBundle(repo.masterBundle);
  const plFromAppGrid = rawBaseTabs?.PLFromApp || [];

  let expenseRows = Array.isArray(injectedExpenseRows) ? injectedExpenseRows : null;
  if (expenseRows === null && !dryRun) {
    const fetchAllRes = await fetchNativeAllCostTransactions(ctx, {
      nowDate,
      ...(rawKeyInfoOverride ? { keyInfoOverride: rawKeyInfoOverride } : {}),
    });
    if (fetchAllRes?.success && Array.isArray(fetchAllRes.rows)) {
      expenseRows = fetchAllRes.rows;
    } else if (fetchAllRes?.success === false) {
      const toolErrMsg = String(fetchAllRes?.error || "Cost transaction pull failed");
      const isNoConnectionCfg = /no active .* connection|not configured|no accounting tool|unsupported accounting tool|missing .* token/i.test(toolErrMsg);
      if (!isNoConnectionCfg) {
        console.warn(`[Stage3A Breakdown] Aborting expense breakdown overwrite for ${ctx.clientName} (preserving existing Row 300/304/305 actuals): ${toolErrMsg}`);
        return {
          success: false,
          skippedOnPullFailure: true,
          error: toolErrMsg,
          reconnectRequired: Boolean(fetchAllRes?.reconnectRequired),
          updatedMonths: 0,
        };
      }
    }
  }
  if (expenseRows === null) {
    expenseRows = (rawBaseTabs?.JnlsFromApp || []).slice(1);
  }

  const rawReconUrl = String(ctx.reconSheetId || "").trim();
  if (rawReconUrl && !skipBankAutoRecon && !dryRun) {
    try {
      await autoReconcileClientBankTransactions({
        clientName: ctx.clientName,
        masterSheetId: ctx.masterSheetId,
        reconSheetId: rawReconUrl,
      });
      invalidateClientRelationalReconCache(ctx.clientName);
    } catch (recErr) {
      console.warn(`[Stage3A Breakdown] Auto-reconcile warning (${ctx.clientName}):`, recErr?.message);
    }
  }

  let reconBundle = null;
  let reconTabsMap = {};
  if (rawReconUrl || reconBundleOverride) {
    try {
      reconBundle =
        reconBundleOverride ||
        (await preloadClientRelationalReconBundle(ctx, { source: "db" }));
      reconTabsMap = buildReconTabsMapDirectlyFromBundle_(reconBundle, repo?.tenantKeyInfo);
    } catch (recErr) {
      const errMsg = `Recon bundle load failed (${recErr?.message || recErr}); aborting to preserve Outgoings Row 300/304/305.`;
      if (!dryRun) {
        import("../systemHealthWatchdog.js")
          .then(({ recordCircuitBreakerTripTelemetry }) =>
            recordCircuitBreakerTripTelemetry({
              clientName: ctx?.clientName || "",
              subsystem: "outgoings_breakdown",
              tabName: "Outgoings",
              reason: errMsg,
            })
          )
          .catch(() => {});
      }
      return { success: false, error: errMsg, updated: 0 };
    }
  }

  let reconPlAddsGrid = null;
  if (reconBundle) {
    const rawPlAdds = Array.isArray(reconBundle?.config?.pl_adds_grid) ? reconBundle.config.pl_adds_grid : [];
    const dataGrid = Array.isArray(reconBundle?.config?.data_grid) ? reconBundle.config.data_grid : [];
    const periods = Array.isArray(reconBundle?.periods) ? reconBundle.periods : [];
    if (Array.isArray(reconBundle?.plAdjustments) && reconBundle.plAdjustments.length > 0) {
      reconPlAddsGrid = buildPlAddsGridFromAdjustments({
        plAdjustments: reconBundle.plAdjustments,
        plAddsGridFallback: rawPlAdds,
        dataGrid,
        periods,
      });
    } else {
      reconPlAddsGrid = rebuildReconPlAddsGridFromPeriods({
        plAddsGrid: rawPlAdds,
        dataGrid,
        periods,
      });
    }
  }

  const plRes = plCompGridOverride
    ? { grid: plCompGridOverride }
    : await evaluateRelationalPLCompDirect(ctx, {
        masterBundle: repo.masterBundle,
        tki: repo.tenantKeyInfo,
        ...(Array.isArray(reconPlAddsGrid) && reconPlAddsGrid.length > 0 ? { reconPlAddsGrid } : {}),
      });
  const plCompGrid = plRes?.grid || [];

  let storedFingerprints = {};
  try {
    const rawFp = connState?.scriptProps?.PL_TXN_FINGERPRINTS;
    if (rawFp) storedFingerprints = JSON.parse(rawFp);
  } catch {}

  const fyStartMonth1 = parseFyStartMonth1(repo.tenantKeyInfo?.fy_start_date || keyInfoGrid?.[1]?.[1]);
  const depConfig = depreciationTreatmentOverride
    ? normalizeDepreciationTreatmentConfig(depreciationTreatmentOverride)
    : normalizeDepreciationTreatmentConfig(connState?.config?.depreciation_treatment, {
        plCompSeedColsAtoE: connState?.config?.pl_comp_meta?.seedColsAtoE || repo.masterBundle?.config?.pl_comp_meta?.seedColsAtoE,
      });
  const isQbBreakdown = /quickbooks/i.test(
    String(repo.tenantKeyInfo?.accounting_tool || keyInfoGrid?.[10]?.[1] || "")
  );
  const { values, formulas, itemsByRowNum, unpinnedItemIds, virtualOverflowSectionByRow } = buildOutgoingsMatricesFromRepo_(repo);
  const knownPlAccountNames = buildKnownPlAccountNamesSet({
    plFromAppGrid,
    outgoingsValues: values,
    tenantKeyInfo: repo.tenantKeyInfo || null,
  });
  const existingYeTreatments = Array.isArray(yeTreatmentsOverride)
    ? yeTreatmentsOverride
    : (ctx?.clientId && !repoOverride
        ? await loadClientYeJournalTreatments(ctx, { connectorConfig: connState?.config || null })
        : []);
  const reconciledYe = await reconcileBoundaryJournalsDuringOutgoingsSync({
    ctx,
    expenseRows,
    existingOutgoingPeriodTxns: Array.isArray(repo.outgoingPeriodTransactions) ? repo.outgoingPeriodTransactions : [],
    existingTreatments: existingYeTreatments,
    tenantKeyInfo: repo.tenantKeyInfo || null,
    knownPlAccountNames,
    storedFingerprints,
    isQbBreakdown,
    dryRun,
  });
  const yeJournalDeltas = computeEffectiveYeJournalDeltasByYm(
    reconciledYe.effectiveTreatments,
    { fyStartMonth1 }
  );

  const pendingReleasedCategories = Array.isArray(releasedQuarantineCategoriesOverride)
    ? releasedQuarantineCategoriesOverride
    : (!dryRun && !repoOverride && ctx?.clientName
      ? await peekReleasedQuarantineCategories(ctx.clientName).catch(() => [])
      : []);
  const plCacheMem = {};
  const evalRes = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues: values,
    outgoingsFormulas: formulas,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid,
    tenantKeyInfo: repo.tenantKeyInfo || null,
    reconTabsMap,
    expenseRows,
    storedFingerprints,
    activeMonthCache: plCacheMem,
    nowDate,
    allowQuarantine: true,
    releasedQuarantineCategories: pendingReleasedCategories,
    yeJournalDeltas,
    depreciationTreatment: depConfig,
    fyStartMonth1,
    fetchSingleMonthPlFn: async (fromDateStr, toDateStr, targetYear, targetMonth, monthKey) => {
      if (typeof fetchSingleMonthPlFnOverride === "function") {
        return fetchSingleMonthPlFnOverride(fromDateStr, toDateStr, targetYear, targetMonth, monthKey);
      }
      if (dryRun) return null;
      const freshPl = await fetchNativeSingleMonthPLReport(
        ctx,
        fromDateStr,
        toDateStr,
        rawKeyInfoOverride ? { keyInfoOverride: rawKeyInfoOverride } : {}
      );
      if (freshPl && !dryRun) {
        await updateNativeSingleMonthPL(ctx, targetYear, targetMonth, freshPl, { persistToDb: true });
      }
      return freshPl;
    },
  });

  if (!evalRes.success) {
    if (!dryRun) {
      import("../systemHealthWatchdog.js")
        .then(({ recordCircuitBreakerTripTelemetry }) =>
          recordCircuitBreakerTripTelemetry({
            clientName: ctx?.clientName || "",
            subsystem: "outgoings_breakdown",
            tabName: "Outgoings",
            reason: evalRes.error || "Expense breakdown evaluation aborted.",
          })
        )
        .catch(() => {});
    }
    return evalRes;
  }

  const nextFormulas = formulas.map((r) => (Array.isArray(r) ? [...r] : []));
  for (const rNum of evalRes.clearedInvalidRows || []) {
    const r0 = rNum - 1;
    while (nextFormulas.length <= r0) nextFormulas.push([]);
    for (let c0 = 0; c0 < evalRes.lastCol; c0++) nextFormulas[r0][c0] = "";
  }
  for (const col1 of evalRes.clearedUnfinalizedCols || []) {
    const c0 = col1 - 1;
    for (const r0 of [299, 303, 304]) {
      if (Array.isArray(nextFormulas[r0]) && c0 < nextFormulas[r0].length) {
        nextFormulas[r0][c0] = "";
      }
    }
  }
  for (const le of evalRes.labelEdits || []) {
    const r0 = le.row1 - 1;
    while (nextFormulas.length <= r0) nextFormulas.push([]);
    nextFormulas[r0][0] = le.value;
  }
  for (const added of evalRes.addedCategoryRows || []) {
    const r0 = added.rowNum - 1;
    while (nextFormulas.length <= r0) nextFormulas.push([]);
    nextFormulas[r0][0] = added.name;
    for (let dIdx = 0; dIdx < (added.defaults || []).length; dIdx++) {
      nextFormulas[r0][1 + dIdx] = added.defaults[dIdx];
    }
  }
  for (const cm of evalRes.changedMonthColumns || []) {
    const c0 = cm.col1 - 1;
    if (cm.categoriesDirty && Array.isArray(cm.categorySlice)) {
      for (let idx = 0; idx < cm.categorySlice.length; idx++) {
        const r0 = cm.categoryRangeStartRow - 1 + idx;
        while (nextFormulas.length <= r0) nextFormulas.push([]);
        while (nextFormulas[r0].length <= c0) nextFormulas[r0].push("");
        nextFormulas[r0][c0] = cm.categorySlice[idx][0];
      }
    }
    if (cm.row300Changed) {
      /** @type {Array<[number, any]>} */
      const vatRows = [
        [299, cm.newJson],
        [303, cm.newCashVat],
        [304, cm.newAccrualVat],
      ];
      for (const [r0, val] of vatRows) {
        while (nextFormulas.length <= r0) nextFormulas.push([]);
        while (nextFormulas[r0].length <= c0) nextFormulas[r0].push("");
        nextFormulas[r0][c0] = val;
      }
    }
  }

  const touchedExpenseRows = new Set([
    ...(evalRes.dirtyCategoryRowNums || []),
    ...((evalRes.addedCategoryRows || []).map((a) => a.rowNum)),
  ]);
  const hasOutgMutBase =
    (evalRes.clearedInvalidRows?.length || 0) > 0 ||
    (evalRes.clearedUnfinalizedCols?.length || 0) > 0 ||
    (evalRes.labelEdits?.length || 0) > 0 ||
    (evalRes.addedCategoryRows?.length || 0) > 0 ||
    (evalRes.changedMonthColumns?.length || 0) > 0;

  if (hasOutgMutBase) {
    const rollupRowsToSync = new Set();
    if ((evalRes.labelEdits?.length || 0) > 0 || (evalRes.clearedUnfinalizedCols?.length || 0) > 0) {
      rollupRowsToSync.add(299);
      rollupRowsToSync.add(303);
      rollupRowsToSync.add(304);
    }
    for (const cm of evalRes.changedMonthColumns || []) {
      if (cm.row300Changed) {
        rollupRowsToSync.add(299);
        rollupRowsToSync.add(303);
        rollupRowsToSync.add(304);
      }
    }
    applyOutgoingsMatrixDiffsToRepo_(repo, {
      nextValues: evalRes.nextOutgoingsValues,
      nextFormulas,
      itemsByRowNum,
      unpinnedItemIds,
      virtualOverflowSectionByRow,
      touchedRows1: [...touchedExpenseRows],
      clearedRows1: evalRes.clearedInvalidRows || [],
      upsertNonOpRollupRows: [...rollupRowsToSync],
    });
  }

  // Reconcile idempotent `_yeSpreadApplied` deltas on non-finalised / pre-recon months
  // (months already overwritten by the P&L-authoritative finalised-month loop above skip this).
  let spreadNonFinalMutated = false;
  const finalisedYmSet = new Set();
  const outHeadersForSpread = evalRes.nextOutgoingsValues?.[0] || [];
  for (const rPeriod of reconBundle?.periods || []) {
    const iso = String(rPeriod?.iso_month || "").slice(0, 7);
    const rawCr2 = rPeriod?.raw_cr2 && typeof rPeriod.raw_cr2 === "object" ? rPeriod.raw_cr2.value : rPeriod?.raw_cr2;
    const isComp = Boolean(
      rPeriod?.is_complete === true ||
      String(rPeriod?.completion_value || "").trim().toUpperCase() === "TRUE" ||
      rawCr2 === true ||
      String(rawCr2 || "").trim().toUpperCase() === "TRUE"
    );
    if (isComp && /^\d{4}-\d{2}$/.test(iso)) finalisedYmSet.add(iso);
  }
  const cutoffSpreadDate = new Date(nowDate.getFullYear(), nowDate.getMonth() - 13, 1);
  const futureSpreadDate = new Date(nowDate.getFullYear(), nowDate.getMonth() + 2, 1);
  const cutoffSpreadYm = `${cutoffSpreadDate.getFullYear()}-${String(cutoffSpreadDate.getMonth() + 1).padStart(2, "0")}`;
  const futureSpreadYm = `${futureSpreadDate.getFullYear()}-${String(futureSpreadDate.getMonth() + 1).padStart(2, "0")}`;
  const isPlAuthoritativeYm = (ym) => finalisedYmSet.has(ym) && ym >= cutoffSpreadYm && ym <= futureSpreadYm;

  for (const item of repo.outgoingItems || []) {
    if (!item || String(item.section || "").toLowerCase() !== "expense") continue;
    if (isSystemManagedCommissionOutgoingItem_(item)) continue;
    const normCat = normalizeYeAccountKey(item.name || "");
    if (!normCat) continue;
    const isDepItem = normCat.includes("depreciation");
    const rs = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
    const prevApplied = rs._yeSpreadApplied && typeof rs._yeSpreadApplied === "object" ? { ...rs._yeSpreadApplied } : {};
    const desiredApplied = Object.create(null);

    if (isDepItem) {
      for (const [ym, amt] of Object.entries(yeJournalDeltas.depreciationSpreadAddByYm || {})) {
        if (!isPlAuthoritativeYm(ym) && Math.abs(Number(amt) || 0) >= 0.005) {
          desiredApplied[ym] = Math.round(Number(amt) * 100) / 100;
        }
      }
    } else {
      for (const [ym, catMap] of Object.entries(yeJournalDeltas.spreadAddByTargetYmAndCat || {})) {
        if (isPlAuthoritativeYm(ym)) continue;
        const amt = Number(catMap?.[normCat]) || 0;
        if (Math.abs(amt) >= 0.005) {
          desiredApplied[ym] = Math.round(amt * 100) / 100;
        }
      }
    }

    const allSpreadYms = new Set([...Object.keys(prevApplied), ...Object.keys(desiredApplied)]);
    let itemChanged = false;
    const nextYmAmounts = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? { ...item.monthly_ym_amounts } : {};
    const nextColAmounts = item.monthly_amounts && typeof item.monthly_amounts === "object" ? { ...item.monthly_amounts } : {};
    const nextApplied = { ...prevApplied };

    for (const ym of allSpreadYms) {
      if (PROTOTYPE_KEYS.has(ym) || !/^\d{4}-\d{2}$/.test(ym)) continue;
      if (isPlAuthoritativeYm(ym)) {
        // Finalised month is owned authoritatively by P&L breakdown loop; drop stale tracker
        if (Object.prototype.hasOwnProperty.call(nextApplied, ym)) {
          delete nextApplied[ym];
          itemChanged = true;
        }
        continue;
      }
      const prevAmt = Math.round((Number(prevApplied[ym]) || 0) * 100) / 100;
      const targetAmt = Math.round((Number(desiredApplied[ym]) || 0) * 100) / 100;
      const delta = Math.round((targetAmt - prevAmt) * 100) / 100;
      if (Math.abs(delta) >= 0.005) {
        const curVal = Number(nextYmAmounts[ym]) || 0;
        const nextVal = Math.round((curVal + delta) * 100) / 100;
        nextYmAmounts[ym] = nextVal;
        const cIdx = typeof repo.getColIdxForYm === "function" ? repo.getColIdxForYm(ym) : null;
        if (cIdx !== null && cIdx >= 0 && cIdx < outHeadersForSpread.length) {
          nextColAmounts[String(cIdx)] = nextVal;
        }
        if (Math.abs(targetAmt) >= 0.005) nextApplied[ym] = targetAmt;
        else delete nextApplied[ym];
        itemChanged = true;
      }
    }

    if (itemChanged) {
      item.monthly_ym_amounts = nextYmAmounts;
      item.monthly_amounts = nextColAmounts;
      item.raw_scalars = { ...rs, _yeSpreadApplied: nextApplied };
      if (typeof repo.markOutgoingItemsDirty === "function") repo.markOutgoingItemsDirty();
      spreadNonFinalMutated = true;
    }
  }
  const hasOutgMut = hasOutgMutBase || spreadNonFinalMutated;

  /** @type {any[][] | null} */
  let persistedFreshSeed = null;
  /** @type {string[] | null} */
  let persistedOverflowQuarantined = null;
  let filteredAutoLogEntries = evalRes.autoLogEntries || [];

  if (!dryRun && !repoOverride) {
    if (evalRes.quarantined.length > 0) {
      await refreshNativeChartOfAccountsDirect(ctx, {
        persistToDb: true,
        ...(rawKeyInfoOverride ? { keyInfoOverride: rawKeyInfoOverride } : {}),
      }).catch(() => {});
      const supabase = getSupabaseAdmin();
      const addedNormsSet = new Set();
      await withClientPlClassifyWriteLock(ctx.clientName, async () => {
        let freshPrevMeta = repo.masterBundle?.config?.pl_comp_meta || {};
        let freshTki = repo.tenantKeyInfo || null;
        let freshOutRows = [];

        if (supabase && ctx.clientId) {
          const [cfgData, tkiRes, outRowsPaged] = await Promise.all([
            loadTenantConnectorConfig(ctx, { supabase }).catch(() => null),
            loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase }).catch(() => null),
            (async () => {
              const allRows = [];
              for (let from = 0; ; from += 1000) {
                const { data, error } = await supabase
                  .from("pulse_outgoing_items")
                  .select("name, sheet_row_num, section")
                  .eq("client_id", ctx.clientId)
                  .order("id", { ascending: true })
                  .range(from, from + 999);
                if (error) {
                  console.warn("[Pure 3A] pulse_outgoing_items paged read warning:", error.message);
                  break;
                }
                if (!Array.isArray(data) || data.length === 0) break;
                allRows.push(...data);
                if (data.length < 1000) break;
              }
              return allRows;
            })(),
          ]);
          if (cfgData?.pl_comp_meta && typeof cfgData.pl_comp_meta === "object") {
            freshPrevMeta = cfgData.pl_comp_meta;
          }
          if (tkiRes) freshTki = tkiRes;
          freshOutRows = outRowsPaged;
        }

        const freshKnownNormSet = new Set();
        const addFreshKnown = (raw) => {
          const s = String(raw || "").trim();
          if (!s) return;
          freshKnownNormSet.add(s.toLowerCase());
          freshKnownNormSet.add(s.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim());
        };
        for (const r of freshOutRows) {
          addFreshKnown(r?.name);
        }
        if (freshTki && typeof freshTki === "object") {
          for (const c of freshTki.contractor_categories || []) addFreshKnown(c);
          for (const p of freshTki.passthrough_categories || []) addFreshKnown(p);
          const accMap = freshTki.accounting_category_mappings;
          if (accMap && typeof accMap === "object") {
            for (const arr of Object.values(accMap)) {
              if (Array.isArray(arr)) {
                for (const item of arr) addFreshKnown(item);
              }
            }
          }
        }

        const nextSeed = Array.isArray(freshPrevMeta.seedColsAtoE)
          ? freshPrevMeta.seedColsAtoE.map((r) => [...(r || [])])
          : [];
        const nextOverflowQuarantined = Array.isArray(freshPrevMeta.quarantinedCategories)
          ? [...freshPrevMeta.quarantinedCategories]
          : [];
        const existingQuarantinedNorms = new Set();
        for (let r0 = 179; r0 <= 228 && r0 < nextSeed.length; r0++) {
          const v = String(nextSeed[r0]?.[1] || "").trim();
          if (v && v.toLowerCase() !== "extra ignore") {
            existingQuarantinedNorms.add(v.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim());
          }
        }
        for (const extraName of nextOverflowQuarantined) {
          const v = String(extraName || "").trim();
          if (v && v.toLowerCase() !== "extra ignore") {
            existingQuarantinedNorms.add(v.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim());
          }
        }

        const genuinelyUnmapped = evalRes.quarantined.filter((qItem) => {
          const n1 = String(qItem.safeTitle || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
          const n2 = String(qItem.rawTitle || "").toLowerCase().trim();
          return (n1 && !freshKnownNormSet.has(n1)) && (!n2 || !freshKnownNormSet.has(n2));
        });

        let seedMutated = false;
        let overflowMutated = false;
        for (const qItem of genuinelyUnmapped) {
          const qNorm = String(qItem.safeTitle || qItem.rawTitle || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
          if (!qNorm || existingQuarantinedNorms.has(qNorm)) continue;

          let freeSlot = -1;
          for (let r0 = 179; r0 <= 228; r0++) {
            const cur = String(nextSeed[r0]?.[1] || "").trim();
            if (!cur) {
              freeSlot = r0;
              break;
            }
          }
          if (freeSlot === -1) {
            // Phase 12 Stage 5: Lift 50-category PLComp!B180:B229 cap via typed overflow list
            nextOverflowQuarantined.push(qItem.safeTitle);
            existingQuarantinedNorms.add(qNorm);
            addedNormsSet.add(qNorm);
            overflowMutated = true;
            continue;
          }
          while (nextSeed.length <= freeSlot) nextSeed.push([]);
          while (nextSeed[freeSlot].length <= 1) nextSeed[freeSlot].push("");
          nextSeed[freeSlot][1] = qItem.safeTitle;
          existingQuarantinedNorms.add(qNorm);
          addedNormsSet.add(qNorm);
          seedMutated = true;
        }

        persistedFreshSeed = nextSeed;
        persistedOverflowQuarantined = nextOverflowQuarantined;
        if (seedMutated || overflowMutated) {
          await saveConnectorConfigPatch(ctx, {
            pl_comp_meta: {
              ...freshPrevMeta,
              seedColsAtoE: nextSeed,
              quarantinedCategories: nextOverflowQuarantined,
            },
          }).catch(() => {});
          invalidateClientNativeMasterCompCache(ctx.clientName);
          await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"], source: "db" }).catch(() => {});
        }
      });

      filteredAutoLogEntries = (evalRes.autoLogEntries || []).filter((entry) => {
        const m = String(entry?.summary || "").match(/New P&L Category Quarantined:\s*"([^"]+)"/i);
        if (!m) return true;
        const norm = m[1].replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        return addedNormsSet.has(norm);
      });
    }

    await persistConnectorScriptProperties(ctx, {
      PL_TXN_FINGERPRINTS: JSON.stringify(evalRes.nextFingerprints),
    }).catch(() => {});

    if (suppressOutgoingsUpdateAutoLog) {
      filteredAutoLogEntries = filteredAutoLogEntries.filter(
        (entry) => !/^p&l outgoings updated:/i.test(String(entry?.summary || "").trim())
      );
    }

    const tsStr = formatGasDate(nowDate, "Europe/London", "dd-MMM-yy HH:mm");
    const nowSerial = dateToSerial(nowDate);
    const automationLogs = filteredAutoLogEntries.map((entry) => ({
      rawTimestampCell: nowSerial,
      timestampDisplay: tsStr,
      category: entry.category || "EXPENSES",
      summary: entry.summary,
      details: entry.details,
    }));

    await repo.commit({
      skipRecompute: !hasOutgMut,
      skipComparisonRecompute,
      comparisonDomains: skipComparisonRecompute ? [] : ["dir", "pl"],
      dirtyBridgeTabs: hasOutgMut ? ["Outgoings"] : [],
      automationLogs,
      dryRun: false,
    });

    if (ctx?.clientId) {
      try {
        const commRes = await reconcileClientContractorCommissionBills({
          clientId: ctx.clientId,
          clientName: ctx.clientName || "",
          liveExpenseTransactions: expenseRows,
          dryRun: false,
        });
        if ((commRes.dirtyDomains?.length > 0 || (commRes.matchedCount || 0) > 0 || (commRes.paidUpgradeCount || 0) > 0)) {
          await markClientRelationalInputsDirty(ctx.clientId).catch(() => {});
          await recalculateClientPureRelational({
            clientId: ctx.clientId,
            clientName: ctx.clientName || "",
            persist: true,
          }).catch((e) => {
            console.warn(`[Pure 3A] Post-expense commission recalc warning (${ctx?.clientName || ""}):`, e?.message || e);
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
      } catch (commErr) {
        console.warn(`[Pure 3A] Non-fatal expense commission bill match warning (${ctx?.clientName || ""}):`, commErr?.message || commErr);
      }
    }

    if (!Array.isArray(releasedQuarantineCategoriesOverride) && pendingReleasedCategories.length > 0 && ctx?.clientName) {
      await acknowledgeReleasedQuarantineCategories(ctx.clientName, pendingReleasedCategories).catch(() => {});
    }
    if (ctx?.clientSheetId || ctx?.clientId || ctx?.masterSheetId) {
      const { invalidatePmaClientCache } = await import("../cacheService.js");
      await invalidatePmaClientCache(
        ctx?.clientSheetId || ctx?.clientId || null,
        ctx?.masterSheetId || null,
        ["jobs", "outgoings", "salaries", "commissions", "cash", "views", "vat"]
      ).catch(() => {});
    }
  }

  const prevMetaForExtract = repo.masterBundle?.config?.pl_comp_meta || {};
  const effectiveSeed = persistedFreshSeed
    ? persistedFreshSeed.map((r) => (Array.isArray(r) ? [...r] : []))
    : Array.isArray(prevMetaForExtract.seedColsAtoE)
      ? prevMetaForExtract.seedColsAtoE.map((r) => (Array.isArray(r) ? [...r] : []))
      : [];
  const effectivePlComp = persistedFreshSeed
    ? null
    : Array.isArray(plCompGrid)
      ? plCompGrid.map((r) => (Array.isArray(r) ? [...r] : []))
      : [];
  if (!persistedFreshSeed) {
    for (const qItem of evalRes.quarantined || []) {
      const r0 = qItem.targetRow1 - 1;
      while (effectiveSeed.length <= r0) effectiveSeed.push([]);
      while (effectiveSeed[r0].length <= 1) effectiveSeed[r0].push("");
      effectiveSeed[r0][1] = qItem.safeTitle;
      if (effectivePlComp && (effectivePlComp.length > 179 || evalRes.quarantined.length > 0)) {
        while (effectivePlComp.length <= r0) effectivePlComp.push([]);
        while (effectivePlComp[r0].length <= 1) effectivePlComp[r0].push("");
        effectivePlComp[r0][1] = qItem.safeTitle;
      }
    }
  }
  const effectivePlFromApp =
    Array.isArray(evalRes.plUpdates) && evalRes.plUpdates.length > 0
      ? mergePlUpdatesIntoPlFromAppGrid(plFromAppGrid, evalRes.plUpdates)
      : plFromAppGrid;
  const quarantinedCategories = extractQuarantinedPLCategoriesWithAmounts({
    plCompGrid: effectivePlComp,
    plCompSeedColsAtoE: effectiveSeed,
    plCompQuarantinedCategories: persistedOverflowQuarantined
      ? persistedOverflowQuarantined
      : Array.isArray(prevMetaForExtract.quarantinedCategories)
        ? prevMetaForExtract.quarantinedCategories
        : [],
    plFromAppGrid: effectivePlFromApp,
    targetMonthKey,
    clientName: ctx?.clientName || "",
  });

  return {
    success: true,
    updated: evalRes.updatedMonthsCount,
    skipped: evalRes.skippedMonthsCount,
    quarantinedCategories,
    newlyQuarantinedCount: (evalRes.quarantined || []).length,
  };
  } finally {
    if (shouldLock) {
      await releaseSequenceLock(ctx, "outgoings", nowDate, { lockToken: breakdownLockToken }).catch(() => {});
    }
  }
}
