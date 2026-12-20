/**
 * ============================================================================
 * COMMISSIONS PERSISTENCE, PROJECTION & REDACTION SERVICE
 * (`services/commissionsService.js`)
 * ============================================================================
 * Manages:
 *   1. Agreement & instalment CRUD (`pulse_job_commissions`,
 *      `pulse_job_commission_instalments`, `pulse_commission_payee_aliases`).
 *   2. Self-healing Pipeline -> Confirmed promotion (`autoPromoteCopiedPipelineCommissions_`
 *      & `relinkCommissionsForJobTransition`).
 *   3. Idempotent downstream projection into:
 *        - `pulse_employees` (`Salaries` forecast overrides + hover notes,
 *          skipping actual payroll months so payslips never double-count)
 *        - `pulse_outgoing_items` + `pulse_contractor_entries` (`Outgoings`
 *          & `OutgNotes` `PLACE-COMM-...` blocks + single-block cashflow guard)
 *   4. Pre-`0050` safe degradation (`checkCommissionsSchemaStatus`) and cache-safe
 *      `Senior (Restricted)` redaction (`redactCommissionsPayloadForUser`).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15).
 * Zero `sheetsClient` / `googleapis` imports.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { readEntityMetaField } from "./phase12SchemaStatus.js";

async function runChunkedParallel_(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  const step = Math.max(1, Number(concurrency) || 10);
  for (let i = 0; i < list.length; i += step) {
    await Promise.all(list.slice(i, i + step).map(fn));
  }
}
import { checkCommissionsSchemaStatus, isMissingCommissionsSchemaError } from "./commissionsSchemaStatus.js";
import {
  computeDualFyCalendars,
  computeFyCalendar,
  loadTenantKeyInfo,
  monthYmToCashColIdx,
  upsertTenantKeyInfo,
} from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import {
  computePayrollTaxesForMonthlySalary,
  computeSalariesRollups,
  isEmployeeActiveInMonth,
} from "./calcEngine/salariesCalc.js";
import { CASH_ROW_TO_SEMANTIC, compileA1FormulaToSemantic } from "./semanticFormulaService.js";
import { isCanonicalCashBlueprintFormula } from "./calcEngine/statementsCalc.js";
import { evalSafeArithmeticFormula_ } from "./calcEngine/outgoingsCalc.js";
import { loadClientYmLookups_, computeOutgoingFyTotals_ } from "./relationalWorkspaceInputsService.js";
import {
  applyNormalizedCellWrite_,
  parseDeliveryFraction_,
  tryAllocateTemplateSheetRow,
} from "./relationalWorkspaceCore.js";
import {
  convertColMapToYmMap,
  convertSalariesColMapToSemanticMap,
  convertSalariesSemanticMapToColMap,
  convertYmMapToColMap,
} from "./phase8BridgeLayoutService.js";
import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";
import {
  planOutgoingsContractorCategoryLayout_,
  applyContractorCategoryLayoutUpdates_,
} from "./contractorCategoriesService.js";
import { isContractorHeaderByLegacySignals } from "../utils/contractorCategoriesHelpers.js";
import { canViewSalariesAndDividends } from "./userPermissions.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { resolveSupabaseSheetContext } from "./masterEngineCore.js";
import { clearPortalFeatureFlagsMemoryCache } from "./portalDataService.js";
import { isPlaceholderExpense, sanitizeFormulaInput, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { recordNonJobFormulaOverrides_ } from "./formulaOverrideHelper.js";
import { formatGasDate } from "./utils/sheetValueUtils.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { buildMonthMetaFromYm, ukTaxYearCodeForYm } from "../utils/payrollCalcCore.js";
import { evaluateScenarioCommissionsDeltas } from "./scenarioCommissionsHelper.js";
import {
  isEmployeeCommissionExpenseLabel,
  isSystemManagedCommissionExpenseLabel,
} from "../utils/outgoingFyVisibilityHelpers.js";
import {
  VALID_CALC_BASES,
  VALID_PAYEE_TYPES,
  VALID_PAYMENT_TRIGGERS,
  VALID_RETAINER_DURATION_MODES,
  VALID_SPREAD_ANCHORS,
  VALID_TIMING_OVERRIDE_MODES,
  addMonthsToYm,
  allocatePenniesProportionally,
  computeAgreementJobDurationPnlSpread,
  computeCommissionAgreementTotal,
  computeJobFeeAndMarginForCommission,
  extractCrmCommissionPayeeName,
  extractCrmCommissionPayeeNames,
  extractDirectCostSupplierPayees,
  generateCommissionInstalments,
  getMonthEndYmd,
  getTodayLondonYmd,
  isCopiedToConfirmedFlag,
  isPrototypeSafeKey,
  isRetainerJobRow,
  normalizeClientCommissionsConfig,
  normalizeLikelihoodPct,
  normalizePayeeAliasKey,
  normalizePercentRate,
  parseCrmCommissionRateOrAmount,
  parseCrmCommissionTerms,
  round2,
  sanitizeCommissionNoteSegment,
  splitCommissionRateEvenly,
  toIsoYmdFromAny,
  toNum,
} from "./commissionsScheduleEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/commissionsService.js must never run in browser code.");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_YM_RE = /^\d{4}-\d{2}$/;
const SALARIES_SUBCOL_KEYS = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
const COMMISSION_NOTE_MARKER = "[Auto Commission]";
const SYSTEM_COMM_ROW_DELIVERY_NAME = "Employee commissions (delivery)";
const SYSTEM_COMM_ROW_NONDELIVERY_NAME = "Employee commissions (non-delivery)";
const SYSTEM_COMM_PHASING_DELIVERY_NAME = "Commission phasing";
const SYSTEM_COMM_PHASING_NONDELIVERY_NAME = "Commission phasing (non-delivery)";
const SYSTEM_EMP_COMM_EXPENSE_DELIVERY_NAME = "Employee commissions";
const SYSTEM_EMP_COMM_EXPENSE_NONDELIVERY_NAME = "Employee commissions (non-delivery)";
const AUTO_COMM_CASH_NOTE_RE = /\[Auto Commission Cash:\s*([+-]?\d+(?:\.\d+)?)\]/i;
const AUTO_COMM_CASH_NOTE_STRIP_RE = /(?:^|\n)\[Auto Commission Cash:\s*[+-]?\d+(?:\.\d+)?\]/gi;
const COMMISSION_EXPENSE_NAME_RE = /^(?:referral\s*fees?|commissions?|introducer\s*fees?|finder'?s?\s*fees?)(?:\s*\((?:non[-\s]*delivery|delivery)\))?$/i;

export function isSystemCommissionPhasingExpenseRow(item) {
  if (!item || typeof item !== "object") return false;
  if (item?.raw_scalars?._isCommissionPhasingRow) return true;
  const nm = String(item?.name || "").trim().toLowerCase();
  return nm === "commission phasing" || nm === "commission phasing (non-delivery)";
}

export function isSystemEmployeeCommissionExpenseRow(item) {
  if (!item || typeof item !== "object") return false;
  if (item?.raw_scalars?._isEmployeeCommissionExpenseRow) return true;
  return isEmployeeCommissionExpenseLabel(item?.name);
}

function isAnySystemCommissionExpenseRow_(item) {
  return isSystemCommissionPhasingExpenseRow(item) || isSystemEmployeeCommissionExpenseRow(item);
}

function isSystemCommissionEmployeeRow(emp) {
  return Boolean(emp?.raw_scalars?._isSystemCommissionRow);
}

function getSystemCommissionBucket(emp) {
  if (emp?.raw_scalars?._commissionDeliveryBucket === "non_delivery") return "non_delivery";
  if (emp?.raw_scalars?._commissionDeliveryBucket === "delivery") return "delivery";
  return toNum(emp?.delivery_pct, 1) < 0.5 ? "non_delivery" : "delivery";
}

function readCommissionActualByYmMap(entityOrRawScalars) {
  const out = {};
  const src =
    entityOrRawScalars && typeof entityOrRawScalars === "object" && (entityOrRawScalars.metadata || entityOrRawScalars.raw_scalars)
      ? readEntityMetaField(entityOrRawScalars, "_actualCommissionByYm")
      : (entityOrRawScalars && typeof entityOrRawScalars === "object" ? entityOrRawScalars._actualCommissionByYm : null);
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k) && v) {
      out[k] = typeof v === "object" ? { ...v } : true;
    }
  }
  return out;
}

function readPayrollSplitByYmMap(entityOrRawScalars) {
  const out = {};
  const src =
    entityOrRawScalars && typeof entityOrRawScalars === "object" && (entityOrRawScalars.metadata || entityOrRawScalars.raw_scalars)
      ? readEntityMetaField(entityOrRawScalars, "_payrollCommissionSplitByYm")
      : (entityOrRawScalars && typeof entityOrRawScalars === "object" ? entityOrRawScalars._payrollCommissionSplitByYm : null);
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = {
        ...v,
        instalmentIds: Array.isArray(v.instalmentIds) ? [...v.instalmentIds] : [],
        delta7: Array.isArray(v.delta7) ? [...v.delta7] : [0, 0, 0, 0, 0, 0, 0],
      };
    }
  }
  return out;
}

function normText(v) {
  return String(v ?? "").trim().toLowerCase();
}

function parseOutgoingsFyInfo(colIdx) {
  if (colIdx >= 6 && colIdx <= 17) return { fyIndex: 1, monthIndex: colIdx - 6 };
  if (colIdx >= 21 && colIdx <= 32) return { fyIndex: 2, monthIndex: colIdx - 21 };
  if (colIdx >= 36 && colIdx <= 47) return { fyIndex: 3, monthIndex: colIdx - 36 };
  return { fyIndex: 1, monthIndex: 0 };
}

function formatShortDdMmmYy(ymdOrDate, fallback = "") {
  const iso = toIsoYmdFromAny(ymdOrDate);
  if (!iso) return fallback;
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(dt.getTime())) return fallback;
  return formatGasDate(dt, "UTC", "dd-MMM-yy");
}

function buildPlaceCommAppId(instalmentId) {
  const clean = String(instalmentId || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 12)
    .toUpperCase();
  return `PLACE-COMM-${clean || "ITEM"}`;
}

function buildPlaceCommBaseAppId(outgoingItemId, ym) {
  const idPart = String(outgoingItemId || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8)
    .toUpperCase();
  const ymPart = String(ym || "").replace(/[^0-9]/g, "");
  return `PLACE-EXP-COMMBASE-${idPart}-${ymPart}`;
}

function buildCommissionOutgNotesBlock({
  appId,
  amount,
  recDate,
  payDate,
  description,
  status = "",
}) {
  const safeId = sanitizeCommissionNoteSegment(appId);
  const safeAmt = round2(amount).toFixed(2);
  const safeStatus = sanitizeCommissionNoteSegment(status);
  const safeRec = sanitizeCommissionNoteSegment(recDate);
  const safePay = sanitizeCommissionNoteSegment(payDate);
  const safeDesc = sanitizeCommissionNoteSegment(description);
  return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status: ${safeStatus}}{Rec date: ${safeRec}}{Pay date: ${safePay}}{Description: ${safeDesc}}`;
}

function stripAutoCommissionSalaryNote(existingNote) {
  const raw = String(existingNote || "");
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let inCommBlock = false;
  for (const ln of lines) {
    if (ln.includes(COMMISSION_NOTE_MARKER)) {
      inCommBlock = true;
      continue;
    }
    if (inCommBlock) {
      if (/^\s{2,}-\s+/.test(ln)) continue;
      inCommBlock = false;
    }
    kept.push(ln);
  }
  return kept.join("\n").trim();
}

function appendAutoCommissionSalaryNote(existingNote, commBlockText) {
  const cleaned = stripAutoCommissionSalaryNote(existingNote);
  if (!commBlockText) return cleaned;
  const tagText = commBlockText.startsWith(COMMISSION_NOTE_MARKER)
    ? commBlockText
    : `${COMMISSION_NOTE_MARKER} ${commBlockText}`;
  return cleaned ? `${cleaned}\n${tagText}` : tagText;
}

async function allocateFreeRowNumForSupabase_({
  supabase,
  sbCtx,
  clientId,
  tabType,
  tableName,
  minRow,
  maxRow,
  existingRows = null,
  preferBottom = false,
}) {
  let rows = Array.isArray(existingRows) ? existingRows : null;
  if (!rows) {
    const { data } = await supabase
      .from(tableName)
      .select("sheet_row_num")
      .eq("client_id", clientId);
    rows = data || [];
  }
  const used = new Set(
    rows
      .map((r) => Number(r?.sheet_row_num))
      .filter((n) => Number.isInteger(n) && n >= minRow && n <= maxRow)
  );
  if (!preferBottom && isSupabaseConfigured()) {
    try {
      const liveSb = getSupabaseAdmin();
      if (liveSb === supabase) {
        const allocated = await tryAllocateTemplateSheetRow(sbCtx, tabType, minRow, maxRow);
        if (Number.isInteger(allocated) && !used.has(allocated)) {
          return allocated;
        }
      }
    } catch { }
  }
  if (preferBottom) {
    for (let r = maxRow; r >= minRow; r--) {
      if (!used.has(r)) return r;
    }
    return null;
  }
  for (let r = minRow; r <= maxRow; r++) {
    if (!used.has(r)) return r;
  }
  return null;
}

function findClaimableBlankExpenseRow_(items = []) {
  const candidates = [];
  for (const it of items || []) {
    if (!it?.id || it.is_system_row || isAnySystemCommissionExpenseRow_(it)) continue;
    const rowNum = Number(it.sheet_row_num);
    if (!Number.isInteger(rowNum) || rowNum < 126 || rowNum > 223) continue;
    if (it.section && it.section !== "expense") continue;
    if (String(it.name || "").trim() !== "") continue;
    const hasYmAmt = Object.values(it.monthly_ym_amounts || {}).some((v) => Math.abs(toNum(v, 0)) >= 0.005);
    const hasColAmt = Object.values(it.monthly_amounts || {}).some((v) => Math.abs(toNum(v, 0)) >= 0.005);
    if (hasYmAmt || hasColAmt) continue;
    candidates.push(it);
  }
  candidates.sort((a, b) => Number(a.sheet_row_num) - Number(b.sheet_row_num));
  return candidates[0] || null;
}

function buildClosedActualMonthsSet(vatActuals = [], periodTxns = []) {
  const closed = new Set();
  for (const row of vatActuals || []) {
    const ym = String(row?.period_ym || "").trim();
    if (ISO_YM_RE.test(ym) && row?.is_reconciled === true) {
      closed.add(ym);
    }
  }
  for (const row of periodTxns || []) {
    const ym = String(row?.period_ym || "").trim();
    if (ISO_YM_RE.test(ym)) {
      closed.add(ym);
    }
  }
  if (closed.size > 0) {
    const maxClosed = [...closed].sort().pop();
    if (maxClosed) {
      for (let offset = -36; offset <= 0; offset++) {
        const m = addMonthsToYm(maxClosed, offset);
        if (m) closed.add(m);
      }
    }
  }
  return closed;
}

function resolveFirstOpenForecastYm(closedActualYms) {
  if (!(closedActualYms instanceof Set) || closedActualYms.size === 0) return null;
  const sorted = [...closedActualYms].sort();
  const maxClosed = sorted[sorted.length - 1];
  return maxClosed ? addMonthsToYm(maxClosed, 1) : null;
}

async function ensureCommissionExpenseRow_({
  supabase,
  clientId,
  clientName = "",
  costType = "delivery",
  preferredItemId = null,
  clientConfig = null,
  vatFlag = "No",
  existingItems = null,
  dryRun = false,
}) {
  let allItems = Array.isArray(existingItems) ? existingItems : null;
  if (!allItems) {
    const { data, error } = await supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", clientId);
    if (error) throw new Error(`Failed loading expense categories: ${error.message}`);
    allItems = data || [];
  }

  const expenseRows = allItems.filter(
    (it) =>
      it &&
      it.row_type !== "header" &&
      !isAnySystemCommissionExpenseRow_(it) &&
      (it.section === "expense" || (Number(it.sheet_row_num) >= 126 && Number(it.sheet_row_num) <= 223))
  );

  if (preferredItemId && UUID_RE.test(String(preferredItemId))) {
    const pref = expenseRows.find((r) => r.id === preferredItemId);
    if (pref?.id) return pref;
  }

  const isNonDelivery = String(costType || "").trim().toLowerCase() === "non_delivery";
  const cfgId = isNonDelivery ? clientConfig?.nonDeliveryExpenseItemId : clientConfig?.deliveryExpenseItemId;
  if (cfgId && UUID_RE.test(String(cfgId))) {
    const cfgRow = expenseRows.find((r) => r.id === cfgId);
    if (cfgRow?.id) return cfgRow;
  }

  const matchesBucket = (row) => {
    const del = toNum(row?.delivery_pct, 0) >= 0.5;
    return isNonDelivery ? !del : del;
  };
  const defCatName = String(clientConfig?.defaultExpenseCategory || "Referral fees").trim() || "Referral fees";
  const wantExactName = isNonDelivery ? `${defCatName} (non-delivery)`.toLowerCase() : defCatName.toLowerCase();

  const exactMatch =
    expenseRows.find((r) => matchesBucket(r) && normText(r.name) === wantExactName) ||
    (!isNonDelivery ? expenseRows.find((r) => matchesBucket(r) && normText(r.name) === defCatName.toLowerCase()) : null) ||
    expenseRows.find((r) => matchesBucket(r) && COMMISSION_EXPENSE_NAME_RE.test(String(r.name || "").trim()));
  if (exactMatch?.id) return exactMatch;

  const rowName = isNonDelivery ? `${defCatName} (non-delivery)` : defCatName;
  const delPctVal = isNonDelivery ? 0 : 1;
  if (dryRun) {
    return {
      id: null,
      name: rowName,
      section: "expense",
      delivery_pct: delPctVal,
      vat_applicable: String(vatFlag || "No").trim() || "No",
    };
  }
  const sbCtx = { clientId, clientName };
  const newRow = await allocateFreeRowNumForSupabase_({
    supabase,
    sbCtx,
    clientId,
    tabType: "outgoings",
    tableName: "pulse_outgoing_items",
    minRow: 126,
    maxRow: 223,
    existingRows: allItems,
  });
  const claimedBlank = newRow === null ? findClaimableBlankExpenseRow_(allItems) : null;
  const targetRowNum = claimedBlank ? Number(claimedBlank.sheet_row_num) : newRow;
  const pctStr = isNonDelivery ? "0%" : "100%";
  const cleanVat = String(vatFlag || "No").trim() || "No";
  const rawScalars = { _commissionExclusiveRow: true };
  const customFormulas = {};
  const r0 = targetRowNum !== null ? targetRowNum - 1 : 125;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(rowName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(cleanVat));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "Curr");
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "Curr");
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

  if (claimedBlank) {
    const claimPatch = {
      section: "expense",
      row_type: "item",
      name: rowName,
      vat_applicable: cleanVat,
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: delPctVal,
      is_hidden: false,
      raw_scalars: rawScalars,
      custom_formulas: customFormulas,
    };
    const { data: claimedRow, error: claimErr } = await supabase
      .from("pulse_outgoing_items")
      .update(claimPatch)
      .eq("client_id", clientId)
      .eq("id", claimedBlank.id)
      .select("*")
      .single();
    if (claimErr) throw new Error(`Failed claiming commission expense slot: ${claimErr.message}`);
    Object.assign(claimedBlank, claimedRow || claimPatch);
    return claimedBlank;
  }

  const maxSort = expenseRows.reduce((m, r) => Math.max(m, Number(r?.sort_order) || 125), 125);
  const insertPayload = {
    client_id: clientId,
    client_name: clientName || "",
    section: "expense",
    row_type: "item",
    sort_order: targetRowNum !== null ? targetRowNum : maxSort + 1,
    sheet_row_num: targetRowNum,
    name: rowName,
    vat_applicable: cleanVat,
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: delPctVal,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  const { data: inserted, error: insErr } = await supabase
    .from("pulse_outgoing_items")
    .insert(insertPayload)
    .select("*")
    .single();
  if (insErr) throw new Error(`Failed creating commission expense category: ${insErr.message}`);
  if (Array.isArray(existingItems)) existingItems.push(inserted);
  return inserted;
}

async function registerExternalPayeeInConfig_({
  supabase,
  clientId,
  clientName = "",
  payeeName = "",
  vatFlag = "No",
  defaultCostType = "delivery",
  aliasNorm = "",
  deliveryExpenseItemId = null,
  nonDeliveryExpenseItemId = null,
}) {
  const cleanName = sanitizeJsonStringField(payeeName).slice(0, 160);
  const payeeNorm = normalizePayeeAliasKey(cleanName);
  const cleanAliasNorm = normalizePayeeAliasKey(aliasNorm);

  const existingTki = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const rawExtra =
    existingTki?.key_info_extra && typeof existingTki.key_info_extra === "object"
      ? existingTki.key_info_extra
      : {};
  const prevComm = normalizeClientCommissionsConfig(rawExtra.commissions);

  let changed = false;
  const nextPayees = [...(prevComm.externalPayees || [])];
  if (cleanName && payeeNorm) {
    const idx = nextPayees.findIndex((p) => normalizePayeeAliasKey(p.name) === payeeNorm);
    if (idx === -1 && nextPayees.length < 200) {
      nextPayees.push({
        id: `ext_${payeeNorm.replace(/[^a-z0-9]+/g, "_").slice(0, 32)}_${nextPayees.length + 1}`,
        name: cleanName,
        vatApplicable: String(vatFlag || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
        defaultCostType: defaultCostType === "non_delivery" ? "non_delivery" : "delivery",
      });
      changed = true;
    }
  }

  const nextAliasTargets = { ...(prevComm.aliasTargetNames || {}) };
  if (cleanAliasNorm && cleanName && isPrototypeSafeKey(cleanAliasNorm)) {
    if (nextAliasTargets[cleanAliasNorm] !== cleanName) {
      nextAliasTargets[cleanAliasNorm] = cleanName;
      changed = true;
    }
  }

  let nextDelExpId = prevComm.deliveryExpenseItemId;
  if (!nextDelExpId && deliveryExpenseItemId && UUID_RE.test(String(deliveryExpenseItemId))) {
    nextDelExpId = String(deliveryExpenseItemId);
    changed = true;
  }
  let nextNonDelExpId = prevComm.nonDeliveryExpenseItemId;
  if (!nextNonDelExpId && nonDeliveryExpenseItemId && UUID_RE.test(String(nonDeliveryExpenseItemId))) {
    nextNonDelExpId = String(nonDeliveryExpenseItemId);
    changed = true;
  }

  if (!changed) return prevComm;

  const nextComm = normalizeClientCommissionsConfig({
    ...prevComm,
    externalPayees: nextPayees,
    aliasTargetNames: nextAliasTargets,
    deliveryExpenseItemId: nextDelExpId,
    nonDeliveryExpenseItemId: nextNonDelExpId,
  });

  await upsertTenantKeyInfo(
    { clientId, clientName: clientName || existingTki?.client_name || "" },
    {
      key_info_extra: {
        ...rawExtra,
        commissions: nextComm,
      },
    },
    { supabase }
  );
  return nextComm;
}

function resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo) {
  if (!emp || !mInfo || !isEmployeeActiveInMonth(emp, mInfo)) return 0;
  const fteSalary = toNum(emp.fte_salary ?? emp.raw_scalars?.["2"], 0);
  const rawFte = emp.fte ?? emp.raw_scalars?.["3"];
  const fte =
    typeof rawFte === "string" && rawFte.trim().endsWith("%")
      ? toNum(rawFte, 100) / 100
      : toNum(rawFte, 1);
  if (fteSalary <= 0 || fte <= 0) return 0;
  const baseMonthly = (fteSalary * fte) / 12;
  const startSerial = parseDateToExcelSerial(emp.start_date ?? emp.raw_scalars?.["4"]);
  const endSerial = parseDateToExcelSerial(emp.end_date ?? emp.raw_scalars?.["5"]);
  const mStart = mInfo.startSerial;
  const mEnd = mInfo.endSerial;
  const daysInM = mInfo.daysInMonth || (mEnd - mStart + 1);

  if (startSerial === null || startSerial > mEnd) return 0;
  if (startSerial <= mStart && (endSerial === null || endSerial >= mEnd)) return round2(baseMonthly);
  if (startSerial < mStart && endSerial !== null && endSerial < mEnd) {
    return round2(baseMonthly * ((endSerial - mStart + 1) / daysInM));
  }
  if (startSerial > mStart && (endSerial === null || endSerial > mEnd)) {
    return round2(baseMonthly * ((mEnd - startSerial + 1) / daysInM));
  }
  if (endSerial !== null && endSerial >= startSerial) {
    return round2(baseMonthly * ((endSerial - startSerial + 1) / daysInM));
  }
  return round2(baseMonthly);
}

function isEmployeeForecastOverrideMap(entityOrRawScalars) {
  const out = {};
  const src =
    entityOrRawScalars && typeof entityOrRawScalars === "object" && (entityOrRawScalars.metadata || entityOrRawScalars.raw_scalars)
      ? readEntityMetaField(entityOrRawScalars, "_forecastOverrideMonths")
      : (entityOrRawScalars && typeof entityOrRawScalars === "object" ? entityOrRawScalars._forecastOverrideMonths : null);
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = { ...v };
    }
  }
  return out;
}

function readCommissionForecastByYmMap(entityOrRawScalars) {
  const out = {};
  const src =
    entityOrRawScalars && typeof entityOrRawScalars === "object" && (entityOrRawScalars.metadata || entityOrRawScalars.raw_scalars)
      ? readEntityMetaField(entityOrRawScalars, "_commissionForecastByYm")
      : (entityOrRawScalars && typeof entityOrRawScalars === "object" ? entityOrRawScalars._commissionForecastByYm : null);
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = { ...v };
    }
  }
  return out;
}

function readCommissionProjectedByYmMap(entityOrRawScalars) {
  const out = {};
  const src =
    entityOrRawScalars && typeof entityOrRawScalars === "object" && (entityOrRawScalars.metadata || entityOrRawScalars.raw_scalars)
      ? readEntityMetaField(entityOrRawScalars, "_commissionProjectedByYm")
      : (entityOrRawScalars && typeof entityOrRawScalars === "object" ? entityOrRawScalars._commissionProjectedByYm : null);
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isPrototypeSafeKey(k) && ISO_YM_RE.test(k)) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = round2(n);
    }
  }
  return out;
}

function sanitizeJsonStringField(val) {
  return String(sanitizeFormulaInput(String(val ?? "")) || "").trim();
}

// ============================================================================
// SELF-HEALING PIPELINE -> CONFIRMED PROMOTION & RELINKING
// ============================================================================

/**
 * Updates `pulse_job_commissions` and `pulse_job_commission_instalments`
 * when a Pipeline job is promoted (or unconfirmed) into a Confirmed job or
 * Retainer series. Non-blocking when schema `0050` is not yet applied.
 */
export async function relinkCommissionsForJobTransition({
  supabase = null,
  clientId,
  fromJobId = null,
  fromRetainerSeriesId = null,
  toJobId = null,
  toRetainerSeriesId = null,
  toTabType = "confirmed",
  clearRetainerSeriesIfAbsent = false,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { handled: false, updated: 0 };
  }
  const cleanFromJobId = fromJobId && UUID_RE.test(String(fromJobId)) ? String(fromJobId) : null;
  const cleanFromSeriesId =
    fromRetainerSeriesId && UUID_RE.test(String(fromRetainerSeriesId)) ? String(fromRetainerSeriesId) : null;
  if (!cleanFromJobId && !cleanFromSeriesId) {
    return { handled: false, updated: 0 };
  }
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return { handled: false, updated: 0 };

  const status = await checkCommissionsSchemaStatus(sb);
  if (!status.schemaReady) return { handled: false, updated: 0 };

  const byId = new Map();
  if (cleanFromJobId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("id, job_id, retainer_series_id, tab_type")
      .eq("client_id", clientId)
      .eq("job_id", cleanFromJobId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, updated: 0 };
      throw new Error(`Failed loading commissions for job relink: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) byId.set(r.id, r);
    }
  }
  if (cleanFromSeriesId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("id, job_id, retainer_series_id, tab_type")
      .eq("client_id", clientId)
      .eq("retainer_series_id", cleanFromSeriesId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, updated: 0 };
      throw new Error(`Failed loading commissions by retainer series for relink: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) byId.set(r.id, r);
    }
  }

  const matchingAgreements = [...byId.values()];
  if (matchingAgreements.length === 0) {
    return { handled: true, updated: 0 };
  }

  const nextTab = String(toTabType || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  const cleanToJobId = toJobId && UUID_RE.test(String(toJobId)) ? String(toJobId) : null;
  const cleanToSeriesId =
    toRetainerSeriesId && UUID_RE.test(String(toRetainerSeriesId)) ? String(toRetainerSeriesId) : null;
  const agreementIds = matchingAgreements.map((a) => a.id);

  // Respect chk_pulse_job_commissions_anchor (job_id IS NOT NULL OR retainer_series_id IS NOT NULL)
  const canSafelyClearSeries = Boolean(
    cleanToJobId || matchingAgreements.every((a) => Boolean(a.job_id))
  );
  const shouldClearSeries = Boolean(
    !cleanToSeriesId &&
    canSafelyClearSeries &&
    (clearRetainerSeriesIfAbsent || nextTab === "pipeline" || Boolean(cleanFromSeriesId))
  );

  const patch = {
    tab_type: nextTab,
    ...(cleanToJobId ? { job_id: cleanToJobId } : {}),
    ...(cleanToSeriesId
      ? { retainer_series_id: cleanToSeriesId }
      : shouldClearSeries
        ? { retainer_series_id: null }
        : {}),
  };

  const { error: updErr } = await sb
    .from("pulse_job_commissions")
    .update(patch)
    .eq("client_id", clientId)
    .in("id", agreementIds);
  if (updErr) throw new Error(`Failed relinking commission agreements: ${updErr.message}`);

  if (cleanToJobId) {
    const { error: instErr } = await sb
      .from("pulse_job_commission_instalments")
      .update({ job_id: cleanToJobId })
      .eq("client_id", clientId)
      .in("commission_id", agreementIds);
    if (instErr) throw new Error(`Failed relinking commission instalments: ${instErr.message}`);
  }

  return { handled: true, updated: agreementIds.length };
}

/**
 * Propagates percentage-based ongoing or remaining fixed-term commissions onto a
 * newly created split retainer (`changeRetainerMonthlyAmountDirect`) or extra-revenue
 * split retainer row (`applyRetainerSplitInvoiceDirect`). Non-blocking if schema `0050` is not applied.
 */
export async function propagateCommissionsForRetainerSplit({
  supabase = null,
  clientId,
  clientName = "",
  fromJobId = null,
  fromRetainerSeriesId = null,
  toJobId = null,
  toRetainerSeriesId = null,
  preSplitElapsedMonths = 0,
  isSingleExtraMonthSplit = false,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { handled: false, created: 0 };
  }
  const cleanFromJobId = fromJobId && UUID_RE.test(String(fromJobId)) ? String(fromJobId) : null;
  const cleanFromSeriesId =
    fromRetainerSeriesId && UUID_RE.test(String(fromRetainerSeriesId)) ? String(fromRetainerSeriesId) : null;
  const cleanToJobId = toJobId && UUID_RE.test(String(toJobId)) ? String(toJobId) : null;
  const cleanToSeriesId =
    toRetainerSeriesId && UUID_RE.test(String(toRetainerSeriesId)) ? String(toRetainerSeriesId) : null;
  if ((!cleanFromJobId && !cleanFromSeriesId) || (!cleanToJobId && !cleanToSeriesId)) {
    return { handled: false, created: 0 };
  }
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return { handled: false, created: 0 };

  const status = await checkCommissionsSchemaStatus(sb);
  if (!status.schemaReady) return { handled: false, created: 0 };

  const sourceById = new Map();
  if (cleanFromJobId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("*")
      .eq("client_id", clientId)
      .eq("job_id", cleanFromJobId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, created: 0 };
      throw new Error(`Failed loading source commissions for retainer split: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) sourceById.set(r.id, r);
    }
  }
  if (cleanFromSeriesId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("*")
      .eq("client_id", clientId)
      .eq("retainer_series_id", cleanFromSeriesId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, created: 0 };
      throw new Error(`Failed loading series commissions for retainer split: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) sourceById.set(r.id, r);
    }
  }

  const sourceAgreements = [...sourceById.values()].filter(
    (a) => a && normText(a.tab_type) !== "pipeline"
  );
  if (sourceAgreements.length === 0) {
    return { handled: true, created: 0 };
  }

  // Load existing target agreements to keep split propagation idempotent
  const existingTargetKeys = new Set();
  const addTargetSig = (a) => {
    const sig = `${a.payee_type}|${a.employee_id || ""}|${a.outgoing_item_id || ""}|${normText(a.payee_display_name)}|${a.calc_basis}|${a.source || "manual"}`;
    existingTargetKeys.add(sig);
  };
  if (cleanToJobId) {
    const { data } = await sb
      .from("pulse_job_commissions")
      .select("payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, source")
      .eq("client_id", clientId)
      .eq("job_id", cleanToJobId);
    for (const r of data || []) addTargetSig(r);
  }
  if (cleanToSeriesId) {
    const { data } = await sb
      .from("pulse_job_commissions")
      .select("payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, source")
      .eq("client_id", clientId)
      .eq("retainer_series_id", cleanToSeriesId);
    for (const r of data || []) addTargetSig(r);
  }

  const elapsed = Math.max(0, Math.trunc(Number(preSplitElapsedMonths) || 0));
  const inserts = [];
  for (const agr of sourceAgreements) {
    const durMode = String(agr.retainer_duration_mode || "ongoing").trim().toLowerCase();
    if (durMode === "one_off") continue;
    // Clone percentage-based commissions; fixed_amount agreements stay on the parent deal unless explicitly added
    if (agr.calc_basis !== "pct_fee_revenue" && agr.calc_basis !== "pct_gross_margin") continue;

    let nextDurMode = "ongoing";
    let nextDurMonths = null;
    if (durMode === "first_x_months") {
      const cap = Math.max(0, Math.trunc(Number(agr.retainer_duration_months) || 0));
      const remaining = cap - elapsed;
      if (remaining <= 0) continue;
      nextDurMode = "first_x_months";
      nextDurMonths = isSingleExtraMonthSplit ? 1 : remaining;
    } else if (isSingleExtraMonthSplit) {
      nextDurMode = "first_x_months";
      nextDurMonths = 1;
    }

    const sig = `${agr.payee_type}|${agr.employee_id || ""}|${agr.outgoing_item_id || ""}|${normText(agr.payee_display_name)}|${agr.calc_basis}|${agr.source || "manual"}`;
    if (existingTargetKeys.has(sig)) continue;
    existingTargetKeys.add(sig);

    inserts.push({
      client_id: clientId,
      client_name: clientName || agr.client_name || "",
      job_id: cleanToJobId,
      retainer_series_id: cleanToSeriesId,
      tab_type: "confirmed",
      payee_type: agr.payee_type,
      employee_id: agr.employee_id || null,
      outgoing_item_id: agr.outgoing_item_id || null,
      payee_display_name: agr.payee_display_name || "",
      calc_basis: agr.calc_basis,
      rate_pct: agr.rate_pct,
      fixed_amount: agr.fixed_amount || 0,
      payment_trigger: agr.payment_trigger,
      spread_months: agr.spread_months || 1,
      spread_anchor: agr.spread_anchor || "confirmation",
      retainer_duration_mode: nextDurMode,
      retainer_duration_months: nextDurMonths,
      timing_override_mode: agr.timing_override_mode || "inherit",
      timing_cutoff_day: agr.timing_cutoff_day ?? null,
      timing_lag_days: agr.timing_lag_days ?? null,
      custom_schedule: Array.isArray(agr.custom_schedule) ? agr.custom_schedule : [],
      source: agr.source || "manual",
      crm_locked: Boolean(agr.crm_locked),
      crm_raw_payee: agr.crm_raw_payee || "",
      crm_raw_rate: agr.crm_raw_rate || "",
      crm_raw_terms: agr.crm_raw_terms || "",
      notes: agr.notes || "",
      sort_order: agr.sort_order ?? 0,
      created_by: agr.created_by || "",
    });
  }

  if (inserts.length === 0) {
    return { handled: true, created: 0 };
  }

  const { error: insErr } = await sb.from("pulse_job_commissions").insert(inserts);
  if (insErr) throw new Error(`Failed propagating commissions for retainer split: ${insErr.message}`);

  return { handled: true, created: inserts.length };
}

async function autoPromoteCopiedPipelineCommissions_({
  supabase,
  clientId,
  agreements,
  jobs,
  retainerSeries,
}) {
  const jobsById = new Map((jobs || []).map((j) => [j.id, j]));
  const confirmedJobs = (jobs || []).filter((j) => normText(j.tab_type) === "confirmed");
  const confirmedSeries = (retainerSeries || []).filter((s) => normText(s.tab_type) === "confirmed");

  let promotedAny = false;
  for (const agr of agreements || []) {
    if (normText(agr.tab_type) !== "pipeline") continue;
    const srcJob = agr.job_id ? jobsById.get(agr.job_id) : null;
    if (!srcJob || !isCopiedToConfirmedFlag(srcJob.copied_to_confirmed)) continue;

    const codeNorm = normText(srcJob.project_code);
    const custNorm = normText(srcJob.customer_name);
    const nameNorm = normText(srcJob.job_name);

    let matchedJob = null;
    let matchedSeries = null;

    if (codeNorm) {
      matchedSeries = confirmedSeries.find((s) => normText(s.project_code) === codeNorm) || null;
      matchedJob = confirmedJobs.find((j) => normText(j.project_code) === codeNorm) || null;
    }
    if (!matchedSeries && custNorm && nameNorm) {
      matchedSeries =
        confirmedSeries.find((s) => normText(s.customer_name) === custNorm && normText(s.series_name) === nameNorm) ||
        null;
    }
    if (!matchedJob && custNorm && nameNorm) {
      matchedJob =
        confirmedJobs.find((j) => normText(j.customer_name) === custNorm && normText(j.job_name) === nameNorm) || null;
    }

    if (!matchedJob && !matchedSeries) continue;

    const nextPatch = {
      tab_type: "confirmed",
      job_id: matchedJob ? matchedJob.id : agr.job_id,
      retainer_series_id: matchedSeries ? matchedSeries.id : matchedJob?.retainer_series_id || agr.retainer_series_id,
    };

    const { error: updErr } = await supabase
      .from("pulse_job_commissions")
      .update(nextPatch)
      .eq("client_id", clientId)
      .eq("id", agr.id);
    if (!updErr) {
      agr.tab_type = "confirmed";
      agr.job_id = nextPatch.job_id;
      agr.retainer_series_id = nextPatch.retainer_series_id;
      promotedAny = true;
    }
  }
  return promotedAny;
}

// ============================================================================
// DOWNSTREAM PROJECTION: SALARIES SYSTEM ROWS & OUTGOINGS EXPENSES
// ============================================================================

async function projectEmployeeCommissionsToSalaries_({
  supabase,
  clientId,
  clientName = "",
  employees,
  instalments,
  agreements = [],
  agreementsById,
  jobsById,
  seriesById = new Map(),
  periodsBySeriesId = new Map(),
  jobsBySeriesId = new Map(),
  tenantKeyInfo,
  ymLookups,
  clientConfig = null,
  todayYmd = "",
}) {
  const fyCalendar = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const salLookup = ymLookups?.Salaries || { colToKey: new Map(), keyToCol: new Map(), baseYmToCol: new Map() };
  const nowIso = new Date().toISOString();
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();
  let employeesChanged = false;

  const regularEmployees = (employees || []).filter((e) => e?.id && !isSystemCommissionEmployeeRow(e));
  const systemRows = (employees || []).filter((e) => e?.id && isSystemCommissionEmployeeRow(e));

  // Helper: detect if an employee row has imported actuals (non-forecast override) in `ym`
  const hasEmployeeActualPayrollForYm_ = (emp, ym) => {
    const monthlyYmOverrides =
      emp?.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? emp.monthly_ym_overrides : {};
    const colOverrides =
      emp?.monthly_overrides && typeof emp.monthly_overrides === "object" ? emp.monthly_overrides : {};
    const forecastMap = isEmployeeForecastOverrideMap(emp?.raw_scalars);
    const hasAnyYmOverride = SALARIES_SUBCOL_KEYS.some((sub) => {
      const v = monthlyYmOverrides[`${ym}:${sub}`];
      return v !== undefined && v !== null && String(v).trim() !== "";
    });
    const startColIdx = salLookup?.baseYmToCol?.get(ym);
    const hasAnyColOverride =
      Number.isInteger(startColIdx) &&
      SALARIES_SUBCOL_KEYS.some((_, k) => {
        const v = colOverrides[String(startColIdx + k)];
        return v !== undefined && v !== null && String(v).trim() !== "";
      });
    return (hasAnyYmOverride || hasAnyColOverride) && !Boolean(forecastMap[ym]);
  };

  // Step 1: Strip any legacy inline commission forecast overrides/notes from individual employee rows
  // so every individual employee row stays 100% pure base salary.
  for (const emp of regularEmployees) {
    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
    const prevCommMap = readCommissionForecastByYmMap(rawScalars);
    const forecastMap = isEmployeeForecastOverrideMap(rawScalars);
    const fieldNotes = emp.field_notes && typeof emp.field_notes === "object" ? { ...emp.field_notes } : {};
    const cellNotes = emp.cell_notes && typeof emp.cell_notes === "object" ? { ...emp.cell_notes } : {};

    const legacyYms = new Set([...Object.keys(prevCommMap)]);
    for (const [ym, meta] of Object.entries(forecastMap)) {
      if (meta?.managedByCommissions) legacyYms.add(ym);
    }
    for (const fk of Object.keys(fieldNotes)) {
      const m = fk.match(/^ym:(\d{4}-\d{2}):salary$/);
      if (m && String(fieldNotes[fk] || "").includes(COMMISSION_NOTE_MARKER)) {
        legacyYms.add(m[1]);
      }
    }
    if (legacyYms.size === 0) continue;

    const monthlyYmOverrides =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? { ...emp.monthly_ym_overrides } : {};
    const colOverrides =
      emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? { ...emp.monthly_overrides } : {};
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

    let rowChanged = false;
    for (const ym of [...legacyYms].sort()) {
      const startColIdx = salLookup?.baseYmToCol?.get(ym);
      const isActual = hasEmployeeActualPayrollForYm_(emp, ym);
      if (!isActual && forecastMap[ym]?.managedByCommissions) {
        const manualBase =
          forecastMap[ym].manualBaseSalary !== undefined && forecastMap[ym].manualBaseSalary !== null
            ? toNum(forecastMap[ym].manualBaseSalary, null)
            : null;
        if (manualBase !== null) {
          const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
          const taxRes = computePayrollTaxesForMonthlySalary(
            manualBase,
            { hasStudentLoan, hasPension },
            tenantKeyInfo?.payroll_tax_tables || {},
            mInfo?.ukTaxYearCode || ""
          );
          const vals7 = SALARIES_SUBCOL_KEYS.map((k) => round2(taxRes[k] || 0));
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = vals7[k];
            if (Number.isInteger(startColIdx) && startColIdx >= 11) {
              colOverrides[String(startColIdx + k)] = vals7[k];
            }
          }
          forecastMap[ym] = { salary: manualBase, updatedAt: nowIso };
        } else {
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            delete monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`];
            if (Number.isInteger(startColIdx) && startColIdx >= 11) {
              delete colOverrides[String(startColIdx + k)];
            }
          }
          delete forecastMap[ym];
        }
        rowChanged = true;
      }

      if (prevCommMap[ym]) {
        delete prevCommMap[ym];
        rowChanged = true;
      }

      const stripped = stripAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`]);
      if (stripped !== String(fieldNotes[`ym:${ym}:salary`] || "")) {
        if (stripped) fieldNotes[`ym:${ym}:salary`] = stripped;
        else delete fieldNotes[`ym:${ym}:salary`];
        if (Number.isInteger(startColIdx) && startColIdx >= 11) {
          if (stripped) cellNotes[String(startColIdx)] = stripped;
          else delete cellNotes[String(startColIdx)];
        }
        rowChanged = true;
      }
    }

    if (!rowChanged) continue;

    if (Object.keys(forecastMap).length > 0) rawScalars._forecastOverrideMonths = forecastMap;
    else delete rawScalars._forecastOverrideMonths;
    if (Object.keys(prevCommMap).length > 0) rawScalars._commissionForecastByYm = prevCommMap;
    else delete rawScalars._commissionForecastByYm;

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(colOverrides, salLookup);
    const nextMonthlyYmOverrides = { ...mergedSemFromCols, ...monthlyYmOverrides };
    for (const ym of legacyYms) {
      if (!hasEmployeeActualPayrollForYm_(emp, ym) && !forecastMap[ym]) {
        for (const sub of SALARIES_SUBCOL_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(monthlyYmOverrides, `${ym}:${sub}`)) {
            delete nextMonthlyYmOverrides[`${ym}:${sub}`];
          }
        }
      }
    }
    const nextMonthlyOverrides = {
      ...colOverrides,
      ...convertSalariesSemanticMapToColMap(nextMonthlyYmOverrides, salLookup),
    };

    const { error: cleanErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextMonthlyYmOverrides,
        monthly_overrides: nextMonthlyOverrides,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", emp.id);
    if (cleanErr) throw new Error(`Failed restoring pure base salary on employee ${emp.id}: ${cleanErr.message}`);
    emp.monthly_ym_overrides = nextMonthlyYmOverrides;
    emp.monthly_overrides = nextMonthlyOverrides;
    emp.raw_scalars = rawScalars;
    emp.field_notes = fieldNotes;
    emp.cell_notes = cellNotes;
    employeesChanged = true;
  }

  // Step 2: Group active employee commission instalments by (employee_id, ym) for payout_month baseline
  const targetByEmpYm = new Map();
  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (amt <= 0) continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "employee" || !agr.employee_id) continue;
    const ym =
      inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
        ? String(inst.paid_month_ym).trim()
        : String(inst.scheduled_ym || "").trim();
    if (!ISO_YM_RE.test(ym)) continue;

    const empKey = String(agr.employee_id);
    if (!targetByEmpYm.has(empKey)) targetByEmpYm.set(empKey, new Map());
    const ymMap = targetByEmpYm.get(empKey);
    if (!ymMap.has(ym)) ymMap.set(ym, { total: 0, items: [] });
    const bucket = ymMap.get(ym);
    bucket.total = round2(bucket.total + amt);

    const job = inst.job_id ? jobsById.get(inst.job_id) : null;
    const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";
    const pipeTag = inst.status === "pipeline" ? ` (Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%)` : "";
    bucket.items.push(`£${amt.toFixed(2)} ${jobTag}${pipeTag}`);
  }

  // Step 3: Compute per-employee marginal UK tax deltas & aggregate into "delivery" and "non_delivery" buckets
  const regularById = new Map(regularEmployees.map((e) => [String(e.id), e]));
  const addToSalaryBucket_ = (targetBuckets, bucketName, ym, vec7, sliceComm, lineStr) => {
    if (sliceComm <= 0 && !vec7.some((v) => Math.abs(v) >= 0.005)) return;
    const targetMap = targetBuckets[bucketName];
    if (!targetMap.has(ym)) {
      targetMap.set(ym, { vals7: [0, 0, 0, 0, 0, 0, 0], totalCommission: 0, lines: [] });
    }
    const entry = targetMap.get(ym);
    for (let i = 0; i < 7; i++) entry.vals7[i] = round2(entry.vals7[i] + vec7[i]);
    entry.totalCommission = round2(entry.totalCommission + sliceComm);
    if (lineStr) entry.lines.push(lineStr);
  };

  const splitEmployeeVecToBuckets_ = (targetBuckets, emp, ym, vec7, labelDetail) => {
    const commAmt = round2(vec7[0]);
    if (commAmt <= 0 && !vec7.some((v) => Math.abs(v) >= 0.005)) return;
    const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
    if (delFrac >= 0.9999) {
      addToSalaryBucket_(
        targetBuckets,
        "delivery",
        ym,
        vec7,
        commAmt,
        `  - ${emp.employee_name || "Employee"}: £${commAmt.toFixed(2)} ${labelDetail}`
      );
    } else if (delFrac <= 0.0001) {
      addToSalaryBucket_(
        targetBuckets,
        "non_delivery",
        ym,
        vec7,
        commAmt,
        `  - ${emp.employee_name || "Employee"}: £${commAmt.toFixed(2)} ${labelDetail}`
      );
    } else {
      const delVec7 = vec7.map((v) => round2(v * delFrac));
      const nonDelVec7 = vec7.map((v, idx) => round2(v - delVec7[idx]));
      addToSalaryBucket_(
        targetBuckets,
        "delivery",
        ym,
        delVec7,
        delVec7[0],
        `  - ${emp.employee_name || "Employee"} (${Math.round(delFrac * 100)}% delivery): £${delVec7[0].toFixed(2)} ${labelDetail}`
      );
      addToSalaryBucket_(
        targetBuckets,
        "non_delivery",
        ym,
        nonDelVec7,
        nonDelVec7[0],
        `  - ${emp.employee_name || "Employee"} (${Math.round((1 - delFrac) * 100)}% non-delivery): £${nonDelVec7[0].toFixed(2)} ${labelDetail}`
      );
    }
  };

  const payoutBucketTotals = {
    delivery: new Map(), // ym -> { vals7: [...], totalCommission, lines: [] }
    non_delivery: new Map(),
  };

  for (const [empKey, ymMap] of targetByEmpYm.entries()) {
    const emp = regularById.get(empKey);
    if (!emp) continue;
    const forecastMap = isEmployeeForecastOverrideMap(emp.raw_scalars);
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

    for (const [ym, empBucket] of ymMap.entries()) {
      const commAmt = round2(empBucket.total);
      if (commAmt <= 0) continue;

      // Skip if actual payroll has already been imported for this employee in `ym` (never double-count payslips)
      if (hasEmployeeActualPayrollForYm_(emp, ym)) continue;

      const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
      const ukTaxYearCode = mInfo?.ukTaxYearCode || "";
      const baseSalary =
        forecastMap[ym]?.salary !== undefined && forecastMap[ym]?.salary !== null
          ? round2(toNum(forecastMap[ym].salary, 0))
          : mInfo
            ? resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo)
            : 0;

      const baseTax = computePayrollTaxesForMonthlySalary(
        baseSalary,
        { hasStudentLoan, hasPension },
        tenantKeyInfo?.payroll_tax_tables || {},
        ukTaxYearCode
      );
      const combTax = computePayrollTaxesForMonthlySalary(
        round2(baseSalary + commAmt),
        { hasStudentLoan, hasPension },
        tenantKeyInfo?.payroll_tax_tables || {},
        ukTaxYearCode
      );
      const delta7 = SALARIES_SUBCOL_KEYS.map((k, idx) =>
        idx === 0 ? commAmt : round2(Math.max(0, round2(combTax[k] || 0) - round2(baseTax[k] || 0)))
      );

      splitEmployeeVecToBuckets_(
        payoutBucketTotals,
        emp,
        ym,
        delta7,
        `on £${baseSalary.toFixed(2)} base (${empBucket.items.join("; ")})`
      );
    }
  }

  // Reconstruct actual settled split totals per bucket & month from regular employees' `_payrollCommissionSplitByYm`
  const actualSplitByBucketYm = { delivery: new Map(), non_delivery: new Map() };
  const settledInstVec7ById = new Map();
  const instByIdAll = new Map((instalments || []).filter((i) => i?.id).map((i) => [String(i.id), i]));

  for (const emp of regularEmployees) {
    const splitMap = readPayrollSplitByYmMap(emp.raw_scalars);
    const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
    for (const [splitYm, rec] of Object.entries(splitMap)) {
      const d7 = Array.isArray(rec?.delta7) ? rec.delta7.map((v) => round2(toNum(v, 0))) : [0, 0, 0, 0, 0, 0, 0];
      while (d7.length < 7) d7.push(0);
      if (d7[0] <= 0 && !d7.some((v) => Math.abs(v) >= 0.005)) continue;

      // Aggregate settled splits per (bucket, splitYm)
      if (delFrac >= 0.9999) {
        const cur = actualSplitByBucketYm.delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.delivery.set(splitYm, cur.map((v, k) => round2(v + d7[k])));
      } else if (delFrac <= 0.0001) {
        const cur = actualSplitByBucketYm.non_delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.non_delivery.set(splitYm, cur.map((v, k) => round2(v + d7[k])));
      } else {
        const del7 = d7.map((v) => round2(v * delFrac));
        const nonDel7 = d7.map((v, k) => round2(v - del7[k]));
        const curD = actualSplitByBucketYm.delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.delivery.set(splitYm, curD.map((v, k) => round2(v + del7[k])));
        const curN = actualSplitByBucketYm.non_delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.non_delivery.set(splitYm, curN.map((v, k) => round2(v + nonDel7[k])));
      }

      // Attribute settled `delta7` back to individual instalments for tax true-up across job duration
      const splitInsts = (rec.instalmentIds || [])
        .map((iid) => instByIdAll.get(String(iid)))
        .filter((i) => i && i.status !== "cancelled" && round2(toNum(i.effective_amount, 0)) > 0);
      if (splitInsts.length > 0) {
        const weights = splitInsts.map((i) => round2(toNum(i.effective_amount, 0)));
        const colAllocs = [];
        for (let k = 0; k < 7; k++) {
          colAllocs.push(allocatePenniesProportionally(d7[k], weights));
        }
        splitInsts.forEach((sInst, idx) => {
          settledInstVec7ById.set(
            String(sInst.id),
            [0, 1, 2, 3, 4, 5, 6].map((k) => colAllocs[k][idx] || 0)
          );
        });
      }
    }
  }

  let bucketTotals = payoutBucketTotals;
  if (isJobDurationMode) {
    bucketTotals = { delivery: new Map(), non_delivery: new Map() };
    const unsettledByEmpYm = new Map();
    const instByCommId = new Map();
    for (const inst of instalments || []) {
      if (!inst || inst.status === "cancelled") continue;
      if (!instByCommId.has(inst.commission_id)) instByCommId.set(inst.commission_id, []);
      instByCommId.get(inst.commission_id).push(inst);
    }

    const empAgreements = (agreements && agreements.length > 0 ? agreements : [...agreementsById.values()]).filter(
      (a) => a && a.payee_type === "employee" && a.employee_id
    );

    for (const agr of empAgreements) {
      const emp = regularById.get(String(agr.employee_id));
      if (!emp) continue;
      const agrInsts = (instByCommId.get(agr.id) || []).filter((i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005);
      if (agrInsts.length === 0) continue;

      const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
      const series = agr.retainer_series_id
        ? seriesById.get(agr.retainer_series_id) || null
        : job?.retainer_series_id
          ? seriesById.get(job.retainer_series_id) || null
          : null;
      const retainerPeriods = series ? periodsBySeriesId.get(series.id) || [] : [];
      const seriesJobs = series ? jobsBySeriesId.get(series.id) || [] : [];

      const spreadRes = computeAgreementJobDurationPnlSpread({
        agreement: agr,
        instalments: agrInsts,
        job,
        retainerSeries: series,
        retainerPeriods,
        seriesJobs,
        tenantKeyInfo,
        todayYmd: resolvedTodayYmd,
      });
      if (spreadRes.byYm.size === 0) continue;

      const spreadYms = [...spreadRes.byYm.keys()].sort();
      const spreadWeights = spreadYms.map((ym) => Math.max(0, round2(spreadRes.byYm.get(ym) || 0)));
      const weightSum = spreadWeights.reduce((s, w) => s + w, 0);
      if (weightSum <= 0) continue;

      const settledSum7 = [0, 0, 0, 0, 0, 0, 0];
      let unsettledGross = 0;
      for (const inst of agrInsts) {
        const sVec = settledInstVec7ById.get(String(inst.id)) || null;
        if (sVec) {
          for (let k = 0; k < 7; k++) settledSum7[k] = round2(settledSum7[k] + sVec[k]);
        } else {
          // Never double-count commission instalments whose payout month already has actual
          // imported payroll on this employee (payslip already reflects the commission payout).
          const instPayoutYm =
            inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
              ? String(inst.paid_month_ym).trim()
              : String(inst.scheduled_ym || "").trim();
          if (ISO_YM_RE.test(instPayoutYm) && hasEmployeeActualPayrollForYm_(emp, instPayoutYm)) {
            continue;
          }
          unsettledGross = round2(unsettledGross + round2(toNum(inst.effective_amount, 0)));
        }
      }

      const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";

      // Settled portion: spread exact settled payroll 7-col vector across job duration (true-up)
      if (settledSum7[0] > 0 || settledSum7.some((v) => Math.abs(v) >= 0.005)) {
        const settledColAllocs = [0, 1, 2, 3, 4, 5, 6].map((k) =>
          allocatePenniesProportionally(settledSum7[k], spreadWeights)
        );
        spreadYms.forEach((ym, idx) => {
          const slice7 = [0, 1, 2, 3, 4, 5, 6].map((k) => settledColAllocs[k][idx] || 0);
          splitEmployeeVecToBuckets_(
            bucketTotals,
            emp,
            ym,
            slice7,
            `(${jobTag}, job-duration spread, payroll true-up)`
          );
        });
      }

      // Unsettled portion: allocate gross proportionally across job duration & compute marginal tax per month
      if (unsettledGross > 0) {
        const empKey = String(emp.id);
        if (!unsettledByEmpYm.has(empKey)) unsettledByEmpYm.set(empKey, new Map());
        const empUnsettledMap = unsettledByEmpYm.get(empKey);
        const grossAllocs = allocatePenniesProportionally(unsettledGross, spreadWeights);
        spreadYms.forEach((ym, idx) => {
          const sliceAmt = round2(grossAllocs[idx] || 0);
          if (sliceAmt <= 0) return;
          if (!empUnsettledMap.has(ym)) empUnsettledMap.set(ym, { total: 0, items: [] });
          const rec = empUnsettledMap.get(ym);
          rec.total = round2(rec.total + sliceAmt);
          rec.items.push(`£${sliceAmt.toFixed(2)} ${jobTag} (job-duration spread)`);
        });
      }
    }

    for (const [empKey, ymMap] of unsettledByEmpYm.entries()) {
      const emp = regularById.get(empKey);
      if (!emp) continue;
      const forecastMap = isEmployeeForecastOverrideMap(emp.raw_scalars);
      const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
      const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

      for (const [ym, empBucket] of ymMap.entries()) {
        const commAmt = round2(empBucket.total);
        if (commAmt <= 0) continue;
        const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
        const ukTaxYearCode = mInfo?.ukTaxYearCode || "";
        const baseSalary =
          forecastMap[ym]?.salary !== undefined && forecastMap[ym]?.salary !== null
            ? round2(toNum(forecastMap[ym].salary, 0))
            : mInfo
              ? resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo)
              : 0;
        const baseTax = computePayrollTaxesForMonthlySalary(
          baseSalary,
          { hasStudentLoan, hasPension },
          tenantKeyInfo?.payroll_tax_tables || {},
          ukTaxYearCode
        );
        const combTax = computePayrollTaxesForMonthlySalary(
          round2(baseSalary + commAmt),
          { hasStudentLoan, hasPension },
          tenantKeyInfo?.payroll_tax_tables || {},
          ukTaxYearCode
        );
        const delta7 = SALARIES_SUBCOL_KEYS.map((k, idx) =>
          idx === 0 ? commAmt : round2(Math.max(0, round2(combTax[k] || 0) - round2(baseTax[k] || 0)))
        );
        splitEmployeeVecToBuckets_(
          bucketTotals,
          emp,
          ym,
          delta7,
          `on £${baseSalary.toFixed(2)} base (${empBucket.items.join("; ")})`
        );
      }
    }
  }

  // Step 4: Upsert / update / clean up dedicated system commission rows in `pulse_employees`
  const sysRowByBucket = { delivery: null, non_delivery: null };
  for (const sr of systemRows) {
    const b = getSystemCommissionBucket(sr);
    if (!sysRowByBucket[b]) sysRowByBucket[b] = sr;
  }

  for (const bucketKey of ["delivery", "non_delivery"]) {
    const desiredByYm = bucketTotals[bucketKey];
    let sysRow = sysRowByBucket[bucketKey];
    const actualByYm = readCommissionActualByYmMap(sysRow?.raw_scalars);
    const hasDesired = desiredByYm.size > 0;
    const hasActuals = Object.keys(actualByYm).length > 0;

    if (!sysRow && !hasDesired) continue;

    if (sysRow && !hasDesired && !hasActuals) {
      const { error: delSysErr } = await supabase
        .from("pulse_employees")
        .delete()
        .eq("client_id", clientId)
        .eq("id", sysRow.id);
      if (delSysErr) throw new Error(`Failed removing unused commission row: ${delSysErr.message}`);
      const sysIdx = Array.isArray(employees) ? employees.findIndex((e) => e?.id === sysRow.id) : -1;
      if (sysIdx !== -1) employees.splice(sysIdx, 1);
      sysRowByBucket[bucketKey] = null;
      employeesChanged = true;
      continue;
    }

    if (!sysRow) {
      const sbCtx = { clientId, clientName };
      const allocatedRow = await allocateFreeRowNumForSupabase_({
        supabase,
        sbCtx,
        clientId,
        tabType: "salaries",
        tableName: "pulse_employees",
        minRow: 4,
        maxRow: 53,
        existingRows: employees,
      });
      const rowName = bucketKey === "delivery" ? SYSTEM_COMM_ROW_DELIVERY_NAME : SYSTEM_COMM_ROW_NONDELIVERY_NAME;
      const delPctVal = bucketKey === "delivery" ? 1 : 0;
      const fyStart = tenantKeyInfo?.fy_start_date ? String(tenantKeyInfo.fy_start_date).trim() : "";
      const initRawScalars = {
        "0": rowName,
        "1": "Auto-calculated commissions",
        "2": 0,
        "3": 0,
        "4": fyStart,
        "6": bucketKey === "delivery" ? "100%" : "0%",
        "7": "No",
        "8": "No",
        _isSystemCommissionRow: true,
        _commissionDeliveryBucket: bucketKey,
      };
      const maxSort = (employees || []).reduce((m, e) => Math.max(m, Number(e?.sort_order) || 0), 0);
      const { data: insertedSys, error: insSysErr } = await supabase
        .from("pulse_employees")
        .insert({
          client_id: clientId,
          client_name: clientName || tenantKeyInfo?.client_name || "",
          sort_order: allocatedRow !== null ? Math.max(0, allocatedRow - 4) : maxSort + 1,
          sheet_row_num: allocatedRow,
          employee_name: rowName,
          role_title: "Auto-calculated commissions",
          fte_salary: 0,
          fte: 0,
          start_date: fyStart,
          end_date: "",
          delivery_pct: delPctVal,
          student_loan_plan: "No",
          pension_pct: "No",
          monthly_overrides: {},
          monthly_forecasts: {},
          monthly_effective: {},
          monthly_ym_overrides: {},
          monthly_ym_forecasts: {},
          monthly_ym_effective: {},
          raw_scalars: initRawScalars,
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        })
        .select("*")
        .single();
      if (insSysErr) throw new Error(`Failed creating dedicated employee commissions row: ${insSysErr.message}`);
      sysRow = insertedSys;
      if (Array.isArray(employees)) employees.push(sysRow);
      employeesChanged = true;
    }

    const rawScalars = sysRow.raw_scalars && typeof sysRow.raw_scalars === "object" ? { ...sysRow.raw_scalars } : {};
    rawScalars._isSystemCommissionRow = true;
    rawScalars._commissionDeliveryBucket = bucketKey;
    const prevCommMap = readCommissionForecastByYmMap(rawScalars);
    const forecastMap = isEmployeeForecastOverrideMap(rawScalars);
    const monthlyYmOverrides =
      sysRow.monthly_ym_overrides && typeof sysRow.monthly_ym_overrides === "object"
        ? { ...sysRow.monthly_ym_overrides }
        : {};
    const colOverrides =
      sysRow.monthly_overrides && typeof sysRow.monthly_overrides === "object" ? { ...sysRow.monthly_overrides } : {};
    const fieldNotes = sysRow.field_notes && typeof sysRow.field_notes === "object" ? { ...sysRow.field_notes } : {};
    const cellNotes = sysRow.cell_notes && typeof sysRow.cell_notes === "object" ? { ...sysRow.cell_notes } : {};

    const touchedYms = new Set([
      ...desiredByYm.keys(),
      ...Object.keys(prevCommMap),
      ...Object.keys(forecastMap),
      ...Object.keys(actualByYm),
    ]);
    let sysChanged = false;

    // Preserve pre-phasing settled vals7 in `_actualCommissionByYm` so toggling back to payout_month is lossless
    if (!rawScalars._commissionPhasingActive) {
      for (const [actYm, actRec] of Object.entries(actualByYm)) {
        if (actRec && typeof actRec === "object" && !Array.isArray(actRec.vals7)) {
          const fromSplit = actualSplitByBucketYm[bucketKey].get(actYm) || null;
          const fromRow = SALARIES_SUBCOL_KEYS.map((sub) => round2(toNum(monthlyYmOverrides[`${actYm}:${sub}`], 0)));
          const vals7 = fromSplit || fromRow;
          actualByYm[actYm] = { ...actRec, vals7 };
          if (isJobDurationMode) sysChanged = true;
        }
      }
    }
    if (isJobDurationMode) {
      if (!rawScalars._commissionPhasingActive) sysChanged = true;
      rawScalars._commissionPhasingActive = true;
    } else if (rawScalars._commissionPhasingActive) {
      delete rawScalars._commissionPhasingActive;
      sysChanged = true;
    }

    for (const ym of [...touchedYms].sort()) {
      // In payout_month mode, never overwrite actual commission values settled by Payroll Import
      // (and restore them cleanly if switching back from job_duration phasing mode).
      if (!isJobDurationMode && actualByYm[ym]) {
        const settledVals7 =
          actualSplitByBucketYm[bucketKey].get(ym) ||
          (Array.isArray(actualByYm[ym]?.vals7) ? actualByYm[ym].vals7 : null);
        const startColIdx = salLookup?.baseYmToCol?.get(ym);
        if (settledVals7) {
          let needsRestore = false;
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            const subKey = SALARIES_SUBCOL_KEYS[k];
            if (round2(toNum(monthlyYmOverrides[`${ym}:${subKey}`], NaN)) !== round2(settledVals7[k])) {
              monthlyYmOverrides[`${ym}:${subKey}`] = round2(settledVals7[k]);
              if (Number.isInteger(startColIdx) && startColIdx >= 11) {
                colOverrides[String(startColIdx + k)] = round2(settledVals7[k]);
              }
              needsRestore = true;
            }
          }
          if (needsRestore) sysChanged = true;
        }
        if (prevCommMap[ym]) {
          delete prevCommMap[ym];
          sysChanged = true;
        }
        if (forecastMap[ym]) {
          delete forecastMap[ym];
          sysChanged = true;
        }
        continue;
      }

      const startColIdx = salLookup?.baseYmToCol?.get(ym);
      const target = desiredByYm.get(ym) || null;
      const prevRec = prevCommMap[ym] || null;

      if (target && target.totalCommission > 0) {
        const noteText = `${COMMISSION_NOTE_MARKER} Employee commissions £${target.totalCommission.toFixed(2)}:\n${target.lines.join("\n")}`.slice(0, 3500);
        const nextNote = appendAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`], noteText);
        const curSal = toNum(monthlyYmOverrides[`${ym}:salary`], NaN);
        const curErNic = toNum(monthlyYmOverrides[`${ym}:er_nic`], NaN);

        if (
          prevRec &&
          round2(prevRec.commissionAmount) === round2(target.totalCommission) &&
          Number.isFinite(curSal) &&
          round2(curSal) === round2(target.vals7[0]) &&
          Number.isFinite(curErNic) &&
          round2(curErNic) === round2(target.vals7[2]) &&
          String(fieldNotes[`ym:${ym}:salary`] || "") === nextNote
        ) {
          continue;
        }

        for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
          const subKey = SALARIES_SUBCOL_KEYS[k];
          monthlyYmOverrides[`${ym}:${subKey}`] = target.vals7[k];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) {
            colOverrides[String(startColIdx + k)] = target.vals7[k];
          }
        }
        fieldNotes[`ym:${ym}:salary`] = nextNote;
        if (Number.isInteger(startColIdx) && startColIdx >= 11) {
          cellNotes[String(startColIdx)] = nextNote;
        }
        forecastMap[ym] = {
          salary: target.vals7[0],
          commissionAmount: target.totalCommission,
          managedByCommissions: true,
          updatedAt: nowIso,
        };
        prevCommMap[ym] = {
          commissionAmount: target.totalCommission,
          totalCommission: target.totalCommission,
          baseSalary: 0,
          items: target.lines.map((ln) => ln.trim()),
        };
        sysChanged = true;
      } else if (
        prevRec ||
        forecastMap[ym] ||
        (isJobDurationMode &&
          actualByYm[ym] &&
          SALARIES_SUBCOL_KEYS.some((sub) => Math.abs(toNum(monthlyYmOverrides[`${ym}:${sub}`], 0)) >= 0.005))
      ) {
        for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
          delete monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) {
            delete colOverrides[String(startColIdx + k)];
          }
        }
        delete forecastMap[ym];
        delete prevCommMap[ym];
        const restoredNote = stripAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`]);
        if (restoredNote) {
          fieldNotes[`ym:${ym}:salary`] = restoredNote;
          if (Number.isInteger(startColIdx) && startColIdx >= 11) cellNotes[String(startColIdx)] = restoredNote;
        } else {
          delete fieldNotes[`ym:${ym}:salary`];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) delete cellNotes[String(startColIdx)];
        }
        sysChanged = true;
      }
    }

    if (!sysChanged) continue;

    if (Object.keys(forecastMap).length > 0) rawScalars._forecastOverrideMonths = forecastMap;
    else delete rawScalars._forecastOverrideMonths;
    if (Object.keys(prevCommMap).length > 0) rawScalars._commissionForecastByYm = prevCommMap;
    else delete rawScalars._commissionForecastByYm;
    if (Object.keys(actualByYm).length > 0) rawScalars._actualCommissionByYm = actualByYm;
    else delete rawScalars._actualCommissionByYm;

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(colOverrides, salLookup);
    const nextMonthlyYmOverrides = { ...mergedSemFromCols, ...monthlyYmOverrides };
    for (const ym of touchedYms) {
      if (!desiredByYm.has(ym) && (!actualByYm[ym] || isJobDurationMode) && !forecastMap[ym]) {
        for (const sub of SALARIES_SUBCOL_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(monthlyYmOverrides, `${ym}:${sub}`)) {
            delete nextMonthlyYmOverrides[`${ym}:${sub}`];
          }
        }
      }
    }
    const nextMonthlyOverrides = {
      ...colOverrides,
      ...convertSalariesSemanticMapToColMap(nextMonthlyYmOverrides, salLookup),
    };

    const { error: sysUpdErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextMonthlyYmOverrides,
        monthly_overrides: nextMonthlyOverrides,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", sysRow.id);
    if (sysUpdErr) throw new Error(`Failed updating dedicated employee commissions row: ${sysUpdErr.message}`);
    sysRow.monthly_ym_overrides = nextMonthlyYmOverrides;
    sysRow.monthly_overrides = nextMonthlyOverrides;
    sysRow.raw_scalars = rawScalars;
    sysRow.field_notes = fieldNotes;
    sysRow.cell_notes = cellNotes;
    sysRowByBucket[bucketKey] = sysRow;
    employeesChanged = true;
  }

  // Build simulated system rows for both `job_duration` and `payout_month` so `syncCommissionCashAdjustments_`
  // can compute exact Salary Cash Row 9 offsets (Net Pay, HMRC M+1, Pension, EA) via `computeSalariesRollups`.
  const buildSimulatedSysRow_ = (bucketKey, sourceBucketMap, actualMapForBucket) => {
    const baseRow = sysRowByBucket[bucketKey];
    const ymOv = {};
    const allSimYms = new Set([...sourceBucketMap.keys(), ...actualMapForBucket.keys()]);
    for (const ym of allSimYms) {
      const vals7 = actualMapForBucket.get(ym) || sourceBucketMap.get(ym)?.vals7 || null;
      if (!vals7) continue;
      for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
        ymOv[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = round2(toNum(vals7[k], 0));
      }
    }
    if (Object.keys(ymOv).length === 0 && !baseRow) return null;
    const colOv = convertSalariesSemanticMapToColMap(ymOv, salLookup);
    return {
      id: baseRow?.id || `sim-comm-${bucketKey}`,
      sheet_row_num: baseRow?.sheet_row_num ?? null,
      employee_name: baseRow?.employee_name || (bucketKey === "delivery" ? SYSTEM_COMM_ROW_DELIVERY_NAME : SYSTEM_COMM_ROW_NONDELIVERY_NAME),
      role_title: "Auto-calculated commissions",
      fte_salary: 0,
      fte: 0,
      start_date: baseRow?.start_date || (tenantKeyInfo?.fy_start_date ? String(tenantKeyInfo.fy_start_date).trim() : ""),
      end_date: "",
      delivery_pct: bucketKey === "delivery" ? 1 : 0,
      student_loan_plan: "No",
      pension_pct: "No",
      monthly_ym_overrides: ymOv,
      monthly_overrides: colOv,
      raw_scalars: { _isSystemCommissionRow: true, _commissionDeliveryBucket: bucketKey },
    };
  };

  const payoutActualMaps = {
    delivery: new Map(actualSplitByBucketYm.delivery),
    non_delivery: new Map(actualSplitByBucketYm.non_delivery),
  };
  for (const bucketKey of ["delivery", "non_delivery"]) {
    const actMeta = readCommissionActualByYmMap(sysRowByBucket[bucketKey]?.raw_scalars);
    for (const [ym, rec] of Object.entries(actMeta)) {
      if (!payoutActualMaps[bucketKey].has(ym) && Array.isArray(rec?.vals7)) {
        payoutActualMaps[bucketKey].set(ym, rec.vals7);
      }
    }
  }

  const phasedSysRowsByBucket = {
    delivery: isJobDurationMode ? buildSimulatedSysRow_("delivery", bucketTotals.delivery, new Map()) : null,
    non_delivery: isJobDurationMode ? buildSimulatedSysRow_("non_delivery", bucketTotals.non_delivery, new Map()) : null,
  };
  const payoutSysRowsByBucket = {
    delivery: isJobDurationMode
      ? buildSimulatedSysRow_("delivery", payoutBucketTotals.delivery, payoutActualMaps.delivery)
      : sysRowByBucket.delivery,
    non_delivery: isJobDurationMode
      ? buildSimulatedSysRow_("non_delivery", payoutBucketTotals.non_delivery, payoutActualMaps.non_delivery)
      : sysRowByBucket.non_delivery,
  };

  return { employeesChanged, phasedSysRowsByBucket, payoutSysRowsByBucket };
}

async function projectExternalCommissionsToExpenses_({
  supabase,
  clientId,
  clientName,
  outgoingItems,
  contractorEntries,
  instalments,
  agreementsById,
  jobsById,
  ymLookups,
  closedActualYms = new Set(),
}) {
  const outLookup = ymLookups?.Outgoings || { ymToCol: new Map(), colToYm: new Map() };
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();
  const outById = new Map((outgoingItems || []).map((it) => [String(it.id), it]));
  const firstOpenForecastYm = resolveFirstOpenForecastYm(closedActualYms);

  // Group active external commission instalments by (outgoing_item_id, projectedYm)
  const targetByItemYm = new Map();
  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (amt <= 0) continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "contractor" || !agr.outgoing_item_id) continue;
    const item = outById.get(String(agr.outgoing_item_id)) || null;
    if (!item) continue;

    const isExpenseRow =
      item.section === "expense" ||
      (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);

    // For legacy contractor rows (`section === 'contractor'`), skip bills already synced via accounting_direct_costs
    if (!isExpenseRow && inst.accounting_direct_cost_id) continue;

    const scheduledYm = String(inst.scheduled_ym || "").trim();
    if (!ISO_YM_RE.test(scheduledYm)) continue;

    let projectedYm = scheduledYm;
    let isCarryForward = false;

    if (isExpenseRow && closedActualYms.has(scheduledYm)) {
      // Closed actuals month: never double-count invoiced/paid bills, and roll unbilled payables into first open forecast month
      if (inst.status === "invoiced" || inst.status === "paid") continue;
      if (!firstOpenForecastYm) continue;
      projectedYm = firstOpenForecastYm;
      isCarryForward = true;
    }

    const itemKey = String(agr.outgoing_item_id);
    if (!targetByItemYm.has(itemKey)) targetByItemYm.set(itemKey, new Map());
    const ymMap = targetByItemYm.get(itemKey);
    if (!ymMap.has(projectedYm)) ymMap.set(projectedYm, []);
    ymMap.get(projectedYm).push({ inst, agr, isCarryForward, origYm: scheduledYm });
  }

  // Group existing contractor entries by (outgoing_item_id, ym) so legacy blocks can be cleaned/maintained cleanly
  const entriesByItemYm = new Map();
  const orphanManagedEntryIds = [];
  for (const e of contractorEntries || []) {
    if (!e?.outgoing_item_id) continue;
    const targetItem = outById.get(String(e.outgoing_item_id)) || null;
    const isExp =
      targetItem &&
      (targetItem.section === "expense" ||
        (Number(targetItem.sheet_row_num) >= 126 && Number(targetItem.sheet_row_num) <= 223));
    if (isExp && (e.managed_by_commissions || String(e.external_app_id || "").startsWith("PLACE-COMM-"))) {
      if (e.id) orphanManagedEntryIds.push(e.id);
      continue;
    }
    let ym = String(e.period_ym || "").trim();
    if (!ISO_YM_RE.test(ym) && Number.isInteger(Number(e.sheet_col_idx)) && outLookup?.colToYm instanceof Map) {
      ym = outLookup.colToYm.get(Number(e.sheet_col_idx)) || "";
    }
    if (!ISO_YM_RE.test(ym)) continue;
    const key = `${e.outgoing_item_id}\0${ym}`;
    if (!entriesByItemYm.has(key)) entriesByItemYm.set(key, []);
    entriesByItemYm.get(key).push(e);
  }

  let outgoingsChanged = false;
  if (orphanManagedEntryIds.length > 0) {
    for (let i = 0; i < orphanManagedEntryIds.length; i += 200) {
      await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .in("id", orphanManagedEntryIds.slice(i, i + 200));
    }
    outgoingsChanged = true;
  }

  const openProjectedByItemId = new Map();
  for (const [itemKey, ymMap] of targetByItemYm.entries()) {
    const outMap = new Map();
    for (const [ym, wraps] of ymMap.entries()) {
      const s = round2(wraps.reduce((acc, w) => acc + toNum(w.inst.effective_amount, 0), 0));
      if (s > 0) outMap.set(ym, s);
    }
    if (outMap.size > 0) openProjectedByItemId.set(itemKey, outMap);
  }

  const candidateItems = (outgoingItems || []).filter(
    (it) =>
      it &&
      !isAnySystemCommissionExpenseRow_(it) &&
      (it.section === "expense" ||
        it.section === "contractor" ||
        (Number(it.sheet_row_num) >= 13 && Number(it.sheet_row_num) <= 223))
  );

  for (const item of candidateItems) {
    if (!item?.id) continue;
    const itemTargetMap = targetByItemYm.get(String(item.id)) || new Map();
    const rawScalars = item.raw_scalars && typeof item.raw_scalars === "object" ? { ...item.raw_scalars } : {};
    const prevProjectedMap = readCommissionProjectedByYmMap(rawScalars);

    const touchedYms = new Set([...itemTargetMap.keys(), ...Object.keys(prevProjectedMap)]);
    if (touchedYms.size === 0) continue;

    const isExpenseRow =
      item.section === "expense" ||
      (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);

    const monthlyYmAmounts =
      item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? { ...item.monthly_ym_amounts } : {};
    const colMap = convertYmMapToColMap(monthlyYmAmounts, ymToCol);
    const monthlyAmounts = {
      ...(item.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : {}),
      ...colMap,
    };
    const fieldNotes = item.field_notes && typeof item.field_notes === "object" ? { ...item.field_notes } : {};
    const cellNotes = item.cell_notes && typeof item.cell_notes === "object" ? { ...item.cell_notes } : {};
    const customFormulas =
      item.custom_formulas && typeof item.custom_formulas === "object" && !Array.isArray(item.custom_formulas)
        ? { ...item.custom_formulas }
        : {};
    const fieldFormulas =
      item.field_formulas && typeof item.field_formulas === "object" && !Array.isArray(item.field_formulas)
        ? { ...item.field_formulas }
        : {};
    const formulaOverridesToRecord = {};
    const sheetRowNum = Number(item.sheet_row_num);
    const nowIso = new Date().toISOString();

    const clearOpenMonthFormula_ = (ymKey, colIdxVal) => {
      let cleared = false;
      const colKeyStr = Number.isInteger(colIdxVal) ? String(colIdxVal) : "";
      const candidates = [
        fieldFormulas[`ym:${ymKey}`],
        fieldFormulas[ymKey],
        colKeyStr ? customFormulas[colKeyStr] : undefined,
      ];
      const existingFormula = candidates.find((v) => typeof v === "string" && v.trim() !== "");
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, `ym:${ymKey}`)) {
        delete fieldFormulas[`ym:${ymKey}`];
        cleared = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, ymKey)) {
        delete fieldFormulas[ymKey];
        cleared = true;
      }
      if (colKeyStr && Object.prototype.hasOwnProperty.call(customFormulas, colKeyStr)) {
        delete customFormulas[colKeyStr];
        cleared = true;
      }
      if (
        cleared &&
        existingFormula &&
        Number.isInteger(sheetRowNum) &&
        sheetRowNum >= 2 &&
        Number.isInteger(colIdxVal) &&
        colIdxVal >= 0
      ) {
        formulaOverridesToRecord[`${sheetRowNum - 1}:${colIdxVal}`] = {
          formula: existingFormula.trim(),
          overriddenAt: nowIso,
        };
      }
      return cleared;
    };

    let itemChanged = false;
    const entryIdsToDelete = [];
    const entryRowsToInsert = [];

    if (isExpenseRow && rawScalars._commissionExclusiveRow) {
      const colToYm = outLookup?.colToYm instanceof Map ? outLookup.colToYm : new Map();
      const extraFormulaYms = new Set();
      for (const k of Object.keys(fieldFormulas)) {
        const cleanYm = k.startsWith("ym:") ? k.slice(3) : k;
        if (ISO_YM_RE.test(cleanYm) && !closedActualYms.has(cleanYm)) {
          extraFormulaYms.add(cleanYm);
        }
      }
      for (const cKey of Object.keys(customFormulas)) {
        const cNum = Number(cKey);
        const mappedYm = Number.isInteger(cNum) ? colToYm.get(cNum) || "" : "";
        if (ISO_YM_RE.test(mappedYm) && !closedActualYms.has(mappedYm)) {
          extraFormulaYms.add(mappedYm);
        }
      }
      for (const fYm of extraFormulaYms) {
        const fCol = ymToCol.get(fYm);
        if (clearOpenMonthFormula_(fYm, fCol)) {
          itemChanged = true;
        }
      }
    }

    for (const ym of [...touchedYms].sort()) {
      const targetWraps = (itemTargetMap.get(ym) || []).sort(
        (a, b) => (Number(a.inst.instalment_index) || 0) - (Number(b.inst.instalment_index) || 0)
      );
      const colIdx = ymToCol.get(ym);

      if (isExpenseRow) {
        // Closed actuals months MUST NEVER be overwritten on Outgoings -> Expenses rows!
        if (closedActualYms.has(ym)) {
          if (Object.prototype.hasOwnProperty.call(prevProjectedMap, ym)) {
            delete prevProjectedMap[ym];
            const prevNote = String(
              fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
            );
            const strippedNote = stripAutoCommissionSalaryNote(prevNote);
            if (strippedNote !== prevNote.trim()) {
              if (strippedNote) {
                fieldNotes[`ym:${ym}`] = strippedNote;
                if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = strippedNote;
              } else {
                delete fieldNotes[`ym:${ym}`];
                if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
              }
            }
            itemChanged = true;
          }
          continue;
        }

        const newCommSum = round2(targetWraps.reduce((acc, w) => acc + toNum(w.inst.effective_amount, 0), 0));
        const prevCommSum = round2(prevProjectedMap[ym] || 0);
        const clearedCellFormula =
          rawScalars._commissionExclusiveRow || newCommSum > 0 || prevCommSum > 0
            ? clearOpenMonthFormula_(ym, colIdx)
            : false;
        const existingRawCell =
          Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
            ? monthlyYmAmounts[ym]
            : Number.isInteger(colIdx)
              ? monthlyAmounts[String(colIdx)]
              : undefined;
        const curTotal = toNum(existingRawCell, 0);
        const nonCommBase = rawScalars._commissionExclusiveRow
          ? 0
          : round2(Math.max(0, curTotal - prevCommSum));
        const nextTotal = round2(nonCommBase + newCommSum);

        let nextNote = stripAutoCommissionSalaryNote(
          fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
        );
        if (newCommSum > 0) {
          const detailLines = targetWraps.map((w) => {
            const { inst, agr, isCarryForward, origYm } = w;
            const job = inst.job_id ? jobsById.get(inst.job_id) : null;
            const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" · ") : (inst.description || "Commission");
            const payee = agr.payee_display_name || "External payee";
            const stTag =
              inst.status === "paid"
                ? ` [Paid${inst.external_bill_id ? ` ${inst.external_bill_id}` : ""}]`
                : inst.status === "invoiced"
                  ? ` [Bill ${inst.external_bill_id || "received"}]`
                  : inst.status === "payable"
                    ? " [Payable]"
                    : inst.status === "pipeline"
                      ? ` [Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%]`
                      : "";
            const cfTag = isCarryForward ? ` (unbilled carry-forward from ${origYm})` : "";
            return `  - ${payee} — ${jobTag}${cfTag}: £${round2(inst.effective_amount).toFixed(2)}${stTag}`;
          });
          const commNoteBlock = `${COMMISSION_NOTE_MARKER} £${newCommSum.toFixed(2)} total:\n${detailLines.join("\n")}`.slice(0, 3500);
          nextNote = nextNote ? `${nextNote}\n${commNoteBlock}` : commNoteBlock;
        }

        const prevNoteStr = String(
          fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
        ).trim();
        const amtChanged =
          round2(curTotal) !== nextTotal || round2(prevCommSum) !== newCommSum || (newCommSum === 0 && prevCommSum > 0);
        const noteChanged = prevNoteStr !== nextNote.trim();

        if (!amtChanged && !noteChanged && !clearedCellFormula) continue;

        if (nextTotal > 0 || nonCommBase > 0) {
          monthlyYmAmounts[ym] = nextTotal;
          if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nextTotal;
        } else {
          delete monthlyYmAmounts[ym];
          if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
        }

        if (newCommSum > 0) prevProjectedMap[ym] = newCommSum;
        else delete prevProjectedMap[ym];

        if (nextNote) {
          fieldNotes[`ym:${ym}`] = nextNote;
          if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = nextNote;
        } else {
          delete fieldNotes[`ym:${ym}`];
          if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
        }
        itemChanged = true;
        continue;
      }

      // Legacy contractor-section path (kept backwards-compatible for existing contractor rows & cleanups)
      const targetInsts = targetWraps.map((w) => w.inst);
      const newCommSum = round2(targetInsts.reduce((acc, i) => acc + toNum(i.effective_amount, 0), 0));
      const prevCommSum = round2(prevProjectedMap[ym] || 0);

      const existingRawCell =
        Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
          ? monthlyYmAmounts[ym]
          : Number.isInteger(colIdx)
            ? monthlyAmounts[String(colIdx)]
            : undefined;
      const cellEntries = entriesByItemYm.get(`${item.id}\0${ym}`) || [];
      const nonCommEntries = cellEntries.filter(
        (e) =>
          !e.managed_by_commissions &&
          !String(e.external_app_id || "").startsWith("PLACE-COMM-") &&
          !String(e.external_app_id || "").startsWith("PLACE-EXP-COMMBASE-")
      );
      const realSyncedSum = round2(
        nonCommEntries
          .filter((e) => e?.external_app_id && !isPlaceholderExpense(e.external_app_id))
          .reduce((s, e) => s + Math.max(0, toNum(e.amount, 0)), 0)
      );
      const curTotal = toNum(existingRawCell, 0);
      const nonCommBase = round2(Math.max(realSyncedSum, curTotal - prevCommSum));
      const nextTotal = round2(nonCommBase + newCommSum);
      const existingManagedEntries = cellEntries.filter(
        (e) =>
          e.managed_by_commissions ||
          String(e.external_app_id || "").startsWith("PLACE-COMM-") ||
          String(e.external_app_id || "").startsWith("PLACE-EXP-COMMBASE-")
      );

      const desiredManagedBlocks = [];
      const hasNonCommStructured = nonCommEntries.some(
        (e) => String(e.external_app_id || "").trim() !== "" || String(e.raw_block || "").includes("{App ID:")
      );

      if (newCommSum > 0 && nonCommBase > 0.005 && !hasNonCommStructured) {
        const baseRec = getMonthEndYmd(ym);
        const payYmResolved =
          String(item.payment_timing || "").trim().toLowerCase() === "next"
            ? getMonthEndYmd(addMonthsToYm(ym, 1))
            : baseRec;
        const baseRecFmt = formatShortDdMmmYy(baseRec, ym);
        const basePayFmt = formatShortDdMmmYy(payYmResolved, ym);
        const baseAppId = buildPlaceCommBaseAppId(item.id, ym);
        const baseDesc = `Regular contractor forecast - ${item.name || "Contractor"}`;
        desiredManagedBlocks.push({
          commission_instalment_id: null,
          external_app_id: baseAppId,
          amount: nonCommBase,
          received_date: baseRecFmt,
          payment_date: basePayFmt,
          description: baseDesc,
          raw_block: buildCommissionOutgNotesBlock({
            appId: baseAppId,
            amount: nonCommBase,
            recDate: baseRecFmt,
            payDate: basePayFmt,
            description: baseDesc,
          }),
        });
      }

      for (const inst of targetInsts) {
        const job = inst.job_id ? jobsById.get(inst.job_id) : null;
        const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";
        const pipeTag =
          inst.status === "pipeline" ? ` [Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%]` : "";
        const appId = buildPlaceCommAppId(inst.id);
        const recFmt = formatShortDdMmmYy(inst.trigger_date || `${ym}-01`, ym);
        const payFmt = formatShortDdMmmYy(inst.payment_date || getMonthEndYmd(ym), ym);
        const desc = `[Commission] ${jobTag}${pipeTag}`.slice(0, 220);
        const amt = round2(inst.effective_amount);
        desiredManagedBlocks.push({
          commission_instalment_id: inst.id,
          external_app_id: appId,
          amount: amt,
          received_date: recFmt,
          payment_date: payFmt,
          description: desc,
          raw_block: buildCommissionOutgNotesBlock({
            appId,
            amount: amt,
            recDate: recFmt,
            payDate: payFmt,
            description: desc,
            status: inst.status === "payable" ? "Payable" : "",
          }),
        });
      }

      const prevManagedSig = existingManagedEntries
        .sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0))
        .map((e) => `${e.commission_instalment_id || ""}|${e.raw_block || ""}`)
        .join("\n");
      const nextManagedSig = desiredManagedBlocks
        .map((b) => `${b.commission_instalment_id || ""}|${b.raw_block || ""}`)
        .join("\n");

      const amountChanged =
        round2(curTotal) !== nextTotal || round2(prevCommSum) !== newCommSum || (newCommSum === 0 && prevCommSum > 0);
      const entriesChanged = prevManagedSig !== nextManagedSig;

      if (!amountChanged && !entriesChanged) continue;

      if (nextTotal > 0) {
        monthlyYmAmounts[ym] = nextTotal;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nextTotal;
      } else if (nonCommBase === 0 && newCommSum === 0) {
        delete monthlyYmAmounts[ym];
        if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
      } else {
        monthlyYmAmounts[ym] = nonCommBase;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nonCommBase;
      }

      if (newCommSum > 0) prevProjectedMap[ym] = newCommSum;
      else delete prevProjectedMap[ym];

      for (const oldEnt of existingManagedEntries) {
        if (oldEnt?.id) entryIdsToDelete.push(oldEnt.id);
      }

      const sortedNonComm = [...nonCommEntries].sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0));
      let nextOrder = sortedNonComm.length > 0 ? Math.max(...sortedNonComm.map((e) => Number(e.block_order) || 0)) + 1 : 0;
      const effCol = Number.isInteger(colIdx) ? colIdx : -1;
      const { fyIndex, monthIndex } = Number.isInteger(colIdx) ? parseOutgoingsFyInfo(colIdx) : { fyIndex: 1, monthIndex: 0 };

      for (const blk of desiredManagedBlocks) {
        entryRowsToInsert.push({
          client_id: clientId,
          client_name: clientName || item.client_name || "",
          outgoing_item_id: item.id,
          accounting_direct_cost_id: null,
          entry_type: "placeholder",
          sheet_row_num: item.sheet_row_num != null ? Number(item.sheet_row_num) : 0,
          sheet_col_idx: effCol,
          fy_index: fyIndex,
          month_index: monthIndex,
          period_ym: ym,
          block_order: nextOrder++,
          external_app_id: blk.external_app_id,
          amount: blk.amount,
          status: "",
          received_date: blk.received_date,
          payment_date: blk.payment_date,
          description: blk.description,
          is_placeholder: true,
          raw_block: blk.raw_block,
          custom_formula: "",
          managed_by_commissions: true,
          commission_instalment_id: blk.commission_instalment_id,
        });
      }

      const combinedNoteBlocks = [
        ...sortedNonComm.map((e) => String(e.raw_block || "").trim()).filter(Boolean),
        ...desiredManagedBlocks.map((b) => String(b.raw_block || "").trim()).filter(Boolean),
      ].join("");

      if (combinedNoteBlocks) {
        fieldNotes[`ym:${ym}`] = combinedNoteBlocks;
        if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = combinedNoteBlocks;
      } else {
        delete fieldNotes[`ym:${ym}`];
        if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
      }

      itemChanged = true;
    }

    if (!itemChanged) continue;

    if (entryIdsToDelete.length > 0) {
      for (let i = 0; i < entryIdsToDelete.length; i += 200) {
        const chunk = entryIdsToDelete.slice(i, i + 200);
        const { error: delErr } = await supabase
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", clientId)
          .in("id", chunk);
        if (delErr) throw new Error(`Failed clearing obsolete commission entries: ${delErr.message}`);
      }
    }

    if (entryRowsToInsert.length > 0) {
      for (let i = 0; i < entryRowsToInsert.length; i += 200) {
        const chunk = entryRowsToInsert.slice(i, i + 200);
        const { error: insErr } = await supabase.from("pulse_contractor_entries").insert(chunk);
        if (insErr) throw new Error(`Failed inserting commission contractor entries: ${insErr.message}`);
      }
    }

    if (Object.keys(prevProjectedMap).length > 0) rawScalars._commissionProjectedByYm = prevProjectedMap;
    else delete rawScalars._commissionProjectedByYm;

    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, outLookup?.colToYm), ...monthlyYmAmounts };
    for (const ym of touchedYms) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of touchedYms) {
      const c = ymToCol.get(ym);
      if (Number.isInteger(c) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(c)];
      }
    }
    const nextFyTotals = computeOutgoingFyTotals_(nextMonthlyAmounts, item.fy_totals, item.sheet_row_num);

    const { error: itemUpdErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        monthly_ym_amounts: mergedYmAmounts,
        monthly_amounts: nextMonthlyAmounts,
        fy_totals: nextFyTotals,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
        custom_formulas: customFormulas,
        field_formulas: fieldFormulas,
      })
      .eq("client_id", clientId)
      .eq("id", item.id);

    if (itemUpdErr) throw new Error(`Failed updating commission outgoings amounts: ${itemUpdErr.message}`);
    if (Object.keys(formulaOverridesToRecord).length > 0) {
      await recordNonJobFormulaOverrides_(supabase, clientId, "Outgoings", formulaOverridesToRecord).catch(() => {});
    }
    outgoingsChanged = true;
  }

  return { contractorsChanged: outgoingsChanged, openProjectedByItemId };
}

/**
 * Synchronizes system-managed `Commission phasing` and
 * `Commission phasing (non-delivery)` Outgoings rows when
 * `clientConfig.pnlRecognitionMode === "job_duration"`.
 * Writes signed offsets across BOTH closed actual months and open forecast
 * months (`vat_applicable = "No"`, `payment_timing = "Curr"`), and deletes
 * them cleanly when switched back to `"payout_month"`.
 */
async function syncExternalCommissionPhasingRows_({
  supabase,
  clientId,
  clientName = "",
  clientConfig,
  tenantKeyInfo,
  ymLookups,
  agreements = [],
  instalments = [],
  outgoingItems = [],
  jobsById = new Map(),
  seriesById = new Map(),
  periodsBySeriesId = new Map(),
  jobsBySeriesId = new Map(),
  closedActualYms = new Set(),
  openProjectedByItemId = new Map(),
  accCostsById = new Map(),
  todayYmd = "",
}) {
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();
  const outLookup = ymLookups?.Outgoings || { ymToCol: new Map(), colToYm: new Map() };
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();
  const outById = new Map((outgoingItems || []).filter((it) => it?.id).map((it) => [String(it.id), it]));

  const existingPhasingByBucket = { delivery: null, non_delivery: null };
  for (const it of outgoingItems || []) {
    if (!it?.id || !isSystemCommissionPhasingExpenseRow(it)) continue;
    const explicitBucket = it?.raw_scalars?._commissionPhasingBucket;
    const isNonDel =
      explicitBucket === "non_delivery" ||
      toNum(it.delivery_pct, 1) < 0.5 ||
      /non[-\s]*delivery/i.test(String(it.name || ""));
    const bKey = isNonDel ? "non_delivery" : "delivery";
    if (!existingPhasingByBucket[bKey]) existingPhasingByBucket[bKey] = it;
  }

  const externalPhasingByBucketYm = {
    delivery: new Map(),
    non_delivery: new Map(),
  };

  let phasingChanged = false;
  const desiredByBucketYm = {
    delivery: new Map(),
    non_delivery: new Map(),
  };
  const phasingByTargetByBucket = {
    delivery: null,
    non_delivery: null,
  };

  if (isJobDurationMode) {
    const spreadByBucketYm = { delivery: new Map(), non_delivery: new Map() };
    const baselineByBucketYm = { delivery: new Map(), non_delivery: new Map() };
    const spreadByBucketTargetYm = { delivery: new Map(), non_delivery: new Map() };
    const baselineByBucketTargetYm = { delivery: new Map(), non_delivery: new Map() };
    const instByCommId = new Map();
    for (const inst of instalments || []) {
      if (!inst || inst.status === "cancelled") continue;
      if (!instByCommId.has(inst.commission_id)) instByCommId.set(inst.commission_id, []);
      instByCommId.get(inst.commission_id).push(inst);
    }

    const addBucketAmt = (bucketMap, bucketKey, ym, amt) => {
      if (!ISO_YM_RE.test(String(ym || "")) || Math.abs(amt) < 0.005) return;
      const m = bucketMap[bucketKey];
      m.set(ym, round2((m.get(ym) || 0) + amt));
    };

    const addBucketTargetAmt = (bucketTargetMap, bucketKey, targetId, ym, amt) => {
      const tid = String(targetId || "").trim();
      if (!tid || !ISO_YM_RE.test(String(ym || "")) || Math.abs(amt) < 0.005) return;
      const bMap = bucketTargetMap[bucketKey];
      let tMap = bMap.get(tid);
      if (!tMap) {
        tMap = new Map();
        bMap.set(tid, tMap);
      }
      tMap.set(ym, round2((tMap.get(ym) || 0) + amt));
    };

    const splitByItemDelFrac = (bucketMap, bucketTargetMap, targetId, delFrac, ym, amt) => {
      if (Math.abs(amt) < 0.005) return;
      if (delFrac >= 0.9999) {
        addBucketAmt(bucketMap, "delivery", ym, amt);
        if (bucketTargetMap) addBucketTargetAmt(bucketTargetMap, "delivery", targetId, ym, amt);
      } else if (delFrac <= 0.0001) {
        addBucketAmt(bucketMap, "non_delivery", ym, amt);
        if (bucketTargetMap) addBucketTargetAmt(bucketTargetMap, "non_delivery", targetId, ym, amt);
      } else {
        const delPart = round2(amt * delFrac);
        const nonDelPart = round2(amt - delPart);
        addBucketAmt(bucketMap, "delivery", ym, delPart);
        addBucketAmt(bucketMap, "non_delivery", ym, nonDelPart);
        if (bucketTargetMap) {
          addBucketTargetAmt(bucketTargetMap, "delivery", targetId, ym, delPart);
          addBucketTargetAmt(bucketTargetMap, "non_delivery", targetId, ym, nonDelPart);
        }
      }
    };

    for (const agr of agreements || []) {
      if (!agr || agr.payee_type !== "contractor" || !agr.outgoing_item_id) continue;
      const item = outById.get(String(agr.outgoing_item_id)) || null;
      if (!item || isAnySystemCommissionExpenseRow_(item)) continue;
      const agrInsts = (instByCommId.get(agr.id) || []).filter((i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005);
      if (agrInsts.length === 0) continue;

      const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
      const isExpenseRow =
        item.section === "expense" ||
        (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
      const targetKey = isExpenseRow ? String(item.id) : "";
      const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
      const series = agr.retainer_series_id
        ? seriesById.get(agr.retainer_series_id) || null
        : job?.retainer_series_id
          ? seriesById.get(job.retainer_series_id) || null
          : null;
      const retainerPeriods = series ? periodsBySeriesId.get(series.id) || [] : [];
      const seriesJobs = series ? jobsBySeriesId.get(series.id) || [] : [];

      const spreadRes = computeAgreementJobDurationPnlSpread({
        agreement: agr,
        instalments: agrInsts,
        job,
        retainerSeries: series,
        retainerPeriods,
        seriesJobs,
        tenantKeyInfo,
        todayYmd: resolvedTodayYmd,
      });

      for (const [ym, amt] of spreadRes.byYm.entries()) {
        splitByItemDelFrac(spreadByBucketYm, isExpenseRow ? spreadByBucketTargetYm : null, targetKey, delFrac, ym, amt);
      }

      // Include closed-month (and direct-cost-linked contractor) actual bills in baseline so
      // `Commission phasing` offsets actuals cleanly in closed months and avoids spikes on late bills.
      for (const inst of agrInsts) {
        if (inst.status !== "invoiced" && inst.status !== "paid") continue;
        const amt = round2(toNum(inst.effective_amount, 0));
        if (Math.abs(amt) < 0.005) continue;
        const accCost = inst.accounting_direct_cost_id
          ? accCostsById.get(String(inst.accounting_direct_cost_id)) || null
          : null;
        const accTxnYm = accCost?.txn_date ? toIsoYmdFromAny(accCost.txn_date, "").slice(0, 7) : "";
        const billYm = ISO_YM_RE.test(accTxnYm) ? accTxnYm : String(inst.scheduled_ym || "").trim();
        if (!ISO_YM_RE.test(billYm)) continue;

        const belongsToBaselineActual = isExpenseRow
          ? closedActualYms.has(billYm)
          : Boolean(inst.accounting_direct_cost_id);
        if (belongsToBaselineActual) {
          splitByItemDelFrac(baselineByBucketYm, isExpenseRow ? baselineByBucketTargetYm : null, targetKey, delFrac, billYm, amt);
        }
      }
    }

    // Add open-month projected amounts written by `projectExternalCommissionsToExpenses_`
    for (const [itemKey, ymMap] of openProjectedByItemId.entries()) {
      const item = outById.get(itemKey) || null;
      if (!item || isAnySystemCommissionExpenseRow_(item)) continue;
      const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
      const isExpenseRow =
        item.section === "expense" ||
        (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
      const targetKey = isExpenseRow ? String(item.id) : "";
      for (const [ym, openAmt] of ymMap.entries()) {
        splitByItemDelFrac(baselineByBucketYm, isExpenseRow ? baselineByBucketTargetYm : null, targetKey, delFrac, ym, openAmt);
      }
    }

    for (const bucketKey of ["delivery", "non_delivery"]) {
      const targetIds = Array.from(
        new Set([
          ...spreadByBucketTargetYm[bucketKey].keys(),
          ...baselineByBucketTargetYm[bucketKey].keys(),
        ])
      ).sort();
      const targetObj = {};
      for (const tid of targetIds) {
        const spMap = spreadByBucketTargetYm[bucketKey].get(tid);
        const bsMap = baselineByBucketTargetYm[bucketKey].get(tid);
        const tYms = Array.from(
          new Set([
            ...(spMap ? spMap.keys() : []),
            ...(bsMap ? bsMap.keys() : []),
          ])
        ).sort();
        const ymDiffs = {};
        for (const ym of tYms) {
          const spAmt = round2(spMap?.get(ym) || 0);
          const bsAmt = round2(bsMap?.get(ym) || 0);
          const d = round2(spAmt - bsAmt);
          if (Math.abs(d) >= 0.005) {
            ymDiffs[ym] = d;
          }
        }
        if (Object.keys(ymDiffs).length > 0) {
          targetObj[tid] = ymDiffs;
        }
      }
      phasingByTargetByBucket[bucketKey] = Object.keys(targetObj).length > 0 ? targetObj : null;

      const allYms = new Set([
        ...spreadByBucketYm[bucketKey].keys(),
        ...baselineByBucketYm[bucketKey].keys(),
      ]);
      for (const ym of [...allYms].sort()) {
        const spAmt = round2(spreadByBucketYm[bucketKey].get(ym) || 0);
        const baseAmt = round2(baselineByBucketYm[bucketKey].get(ym) || 0);
        const diff = round2(spAmt - baseAmt);
        if (Math.abs(diff) >= 0.005) {
          desiredByBucketYm[bucketKey].set(ym, { diff, spreadAmt: spAmt, baselineAmt: baseAmt });
          externalPhasingByBucketYm[bucketKey].set(ym, diff);
        }
      }
    }
  }

  for (const bucketKey of ["delivery", "non_delivery"]) {
    const desiredMap = desiredByBucketYm[bucketKey];
    const desiredPhasingByTarget = phasingByTargetByBucket[bucketKey] || null;
    let phasingRow = existingPhasingByBucket[bucketKey];

    if (desiredMap.size === 0) {
      if (phasingRow?.id) {
        const { error: delErr } = await supabase
          .from("pulse_outgoing_items")
          .delete()
          .eq("client_id", clientId)
          .eq("id", phasingRow.id);
        if (delErr) throw new Error(`Failed deleting unused commission phasing row: ${delErr.message}`);
        if (Array.isArray(outgoingItems)) {
          const idx = outgoingItems.findIndex((o) => o?.id === phasingRow.id);
          if (idx !== -1) outgoingItems.splice(idx, 1);
        }
        phasingChanged = true;
      }
      continue;
    }

    const rowName = bucketKey === "delivery" ? SYSTEM_COMM_PHASING_DELIVERY_NAME : SYSTEM_COMM_PHASING_NONDELIVERY_NAME;
    const delPctVal = bucketKey === "delivery" ? 1 : 0;
    const pctStr = bucketKey === "delivery" ? "100%" : "0%";

    if (!phasingRow) {
      const sbCtx = { clientId, clientName };
      const newRow = await allocateFreeRowNumForSupabase_({
        supabase,
        sbCtx,
        clientId,
        tabType: "outgoings",
        tableName: "pulse_outgoing_items",
        minRow: 126,
        maxRow: 223,
        existingRows: outgoingItems,
        preferBottom: true,
      });
      const claimedBlank = newRow === null ? findClaimableBlankExpenseRow_(outgoingItems) : null;
      if (claimedBlank) {
        phasingRow = claimedBlank;
      } else {
        const rawScalars = {
          _isCommissionPhasingRow: true,
          _commissionPhasingBucket: bucketKey,
          _commissionExclusiveRow: true,
          ...(desiredPhasingByTarget ? { _commissionPhasingByTarget: desiredPhasingByTarget } : {}),
        };
        const customFormulas = {};
        const r0 = newRow !== null ? newRow - 1 : 125;
        applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(rowName));
        applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, "No");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "Curr");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "Curr");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

        const maxSort = (outgoingItems || [])
          .filter((r) => r?.section === "expense" || (Number(r?.sheet_row_num) >= 126 && Number(r?.sheet_row_num) <= 223))
          .reduce((m, r) => Math.max(m, Number(r?.sort_order) || 125), 125);
        const { data: insertedPh, error: insPhErr } = await supabase
          .from("pulse_outgoing_items")
          .insert({
            client_id: clientId,
            client_name: clientName || tenantKeyInfo?.client_name || "",
            section: "expense",
            row_type: "item",
            sort_order: newRow !== null ? newRow : maxSort + 1,
            sheet_row_num: newRow,
            name: rowName,
            vat_applicable: "No",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: delPctVal,
            is_hidden: false,
            is_system_row: false,
            monthly_amounts: {},
            monthly_ym_amounts: {},
            fy_totals: {},
            raw_scalars: rawScalars,
            custom_formulas: customFormulas,
            cell_notes: {},
            field_formulas: {},
            field_notes: {},
          })
          .select("*")
          .single();
        if (insPhErr) throw new Error(`Failed creating commission phasing row: ${insPhErr.message}`);
        phasingRow = insertedPh;
        if (Array.isArray(outgoingItems)) outgoingItems.push(phasingRow);
        phasingChanged = true;
      }
    }

    const rawScalars = phasingRow.raw_scalars && typeof phasingRow.raw_scalars === "object" ? { ...phasingRow.raw_scalars } : {};
    rawScalars._isCommissionPhasingRow = true;
    rawScalars._commissionPhasingBucket = bucketKey;
    rawScalars._commissionExclusiveRow = true;
    if (desiredPhasingByTarget) {
      rawScalars._commissionPhasingByTarget = desiredPhasingByTarget;
    } else {
      delete rawScalars._commissionPhasingByTarget;
    }
    const prevProjectedMap = readCommissionProjectedByYmMap(rawScalars);
    const monthlyYmAmounts =
      phasingRow.monthly_ym_amounts && typeof phasingRow.monthly_ym_amounts === "object"
        ? { ...phasingRow.monthly_ym_amounts }
        : {};
    const colMap = convertYmMapToColMap(monthlyYmAmounts, ymToCol);
    const monthlyAmounts = {
      ...(phasingRow.monthly_amounts && typeof phasingRow.monthly_amounts === "object" ? phasingRow.monthly_amounts : {}),
      ...colMap,
    };
    const fieldNotes = phasingRow.field_notes && typeof phasingRow.field_notes === "object" ? { ...phasingRow.field_notes } : {};
    const cellNotes = phasingRow.cell_notes && typeof phasingRow.cell_notes === "object" ? { ...phasingRow.cell_notes } : {};
    const customFormulas =
      phasingRow.custom_formulas && typeof phasingRow.custom_formulas === "object" && !Array.isArray(phasingRow.custom_formulas)
        ? { ...phasingRow.custom_formulas }
        : {};
    const fieldFormulas =
      phasingRow.field_formulas && typeof phasingRow.field_formulas === "object" && !Array.isArray(phasingRow.field_formulas)
        ? { ...phasingRow.field_formulas }
        : {};

    let rowChanged = false;
    const r0Ph = Number.isInteger(Number(phasingRow.sheet_row_num)) ? Number(phasingRow.sheet_row_num) - 1 : 125;
    const rawDelScalar = rawScalars["4"];
    const delScalarNeedsWrite =
      typeof rawDelScalar !== "number" ||
      !Number.isFinite(rawDelScalar) ||
      Math.abs(rawDelScalar - delPctVal) > 1e-6;
    const delColNeedsWrite = Math.abs(toNum(phasingRow.delivery_pct, -1) - delPctVal) > 1e-6;
    if (
      String(phasingRow.name || "").trim() !== rowName ||
      rawScalars["0"] !== sanitizeFormulaInput(rowName) ||
      rawScalars["1"] !== "No" ||
      rawScalars["2"] !== "Curr" ||
      rawScalars["3"] !== "Curr" ||
      delScalarNeedsWrite ||
      delColNeedsWrite ||
      !phasingRow.raw_scalars?._isCommissionPhasingRow ||
      phasingRow.raw_scalars?._commissionPhasingBucket !== bucketKey ||
      !phasingRow.raw_scalars?._commissionExclusiveRow ||
      JSON.stringify(phasingRow.raw_scalars?._commissionPhasingByTarget || null) !== JSON.stringify(desiredPhasingByTarget)
    ) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0Ph, 0, sanitizeFormulaInput(rowName));
      applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0Ph, 1, "No");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0Ph, 2, "Curr");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0Ph, 3, "Curr");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0Ph, 4, pctStr);
      rowChanged = true;
    }

    const touchedYms = new Set([
      ...desiredMap.keys(),
      ...Object.keys(prevProjectedMap),
      ...Object.keys(monthlyYmAmounts).filter((k) => ISO_YM_RE.test(k)),
    ]);

    for (const ym of [...touchedYms].sort()) {
      const colIdx = ymToCol.get(ym);
      const target = desiredMap.get(ym) || null;
      const nextDiff = target ? round2(target.diff) : 0;
      const curRaw = Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
        ? monthlyYmAmounts[ym]
        : Number.isInteger(colIdx)
          ? monthlyAmounts[String(colIdx)]
          : undefined;
      const curVal = curRaw !== undefined && curRaw !== null && curRaw !== "" ? round2(toNum(curRaw, 0)) : null;

      let nextNote = "";
      if (target && Math.abs(nextDiff) >= 0.005) {
        const signStr = nextDiff >= 0 ? "+" : "-";
        nextNote = `[Auto Commission Phasing] Recognised £${target.spreadAmt.toFixed(2)} vs billed/forecast £${target.baselineAmt.toFixed(2)} (${signStr}£${Math.abs(nextDiff).toFixed(2)})`;
      }
      const prevNote = String(
        fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
      ).trim();

      if (Number.isInteger(colIdx) && Object.prototype.hasOwnProperty.call(customFormulas, String(colIdx))) {
        delete customFormulas[String(colIdx)];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, `ym:${ym}`)) {
        delete fieldFormulas[`ym:${ym}`];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, ym)) {
        delete fieldFormulas[ym];
        rowChanged = true;
      }

      const expectedVal = Math.abs(nextDiff) >= 0.005 ? nextDiff : null;
      const amtSame =
        expectedVal === null
          ? curVal === null
          : curVal !== null && round2(curVal) === round2(expectedVal);
      const prevMapVal = Object.prototype.hasOwnProperty.call(prevProjectedMap, ym) ? round2(prevProjectedMap[ym]) : null;
      const mapSame =
        expectedVal === null
          ? prevMapVal === null
          : prevMapVal !== null && round2(prevMapVal) === round2(expectedVal);

      if (amtSame && mapSame && prevNote === nextNote.trim()) continue;

      if (expectedVal !== null) {
        monthlyYmAmounts[ym] = expectedVal;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = expectedVal;
        prevProjectedMap[ym] = expectedVal;
      } else {
        delete monthlyYmAmounts[ym];
        if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
        delete prevProjectedMap[ym];
      }

      if (nextNote) {
        fieldNotes[`ym:${ym}`] = nextNote;
        if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = nextNote;
      } else {
        delete fieldNotes[`ym:${ym}`];
        if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
      }
      rowChanged = true;
    }

    if (String(phasingRow.vat_applicable || "").trim() !== "No" || String(phasingRow.payment_timing || "").trim() !== "Curr") {
      rowChanged = true;
    }

    if (!rowChanged) continue;

    if (Object.keys(prevProjectedMap).length > 0) rawScalars._commissionProjectedByYm = prevProjectedMap;
    else delete rawScalars._commissionProjectedByYm;

    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, outLookup?.colToYm), ...monthlyYmAmounts };
    for (const ym of touchedYms) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of touchedYms) {
      const c = ymToCol.get(ym);
      if (Number.isInteger(c) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(c)];
      }
    }
    const nextFyTotals = computeOutgoingFyTotals_(nextMonthlyAmounts, phasingRow.fy_totals, phasingRow.sheet_row_num);

    const phUpdPatch = {
      section: "expense",
      row_type: "item",
      is_hidden: false,
      name: rowName,
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: delPctVal,
      monthly_ym_amounts: mergedYmAmounts,
      monthly_amounts: nextMonthlyAmounts,
      fy_totals: nextFyTotals,
      raw_scalars: rawScalars,
      field_notes: fieldNotes,
      cell_notes: cellNotes,
      custom_formulas: customFormulas,
      field_formulas: fieldFormulas,
    };
    const { error: phUpdErr } = await supabase
      .from("pulse_outgoing_items")
      .update(phUpdPatch)
      .eq("client_id", clientId)
      .eq("id", phasingRow.id);
    if (phUpdErr) throw new Error(`Failed updating commission phasing row: ${phUpdErr.message}`);
    Object.assign(phasingRow, phUpdPatch);
    phasingChanged = true;
  }

  return { phasingChanged, externalPhasingByBucketYm };
}

/**
 * Reclassifies the net employer P&L cost of Employee commissions
 * (`commission + ErNIC + ErPension − pro-rata EA`) out of `Staff costs` and
 * into cash-neutral, VAT-exempt system row(s) under `Outgoings -> Expenses`
 * (`Employee commissions` / `Employee commissions (non-delivery)`), allocated
 * bottom-up (`223 -> 126`).
 *
 * Strictly idempotent: performs zero DB updates when already synchronized.
 * Aggregate-only notes: never writes employee names into `pulse_outgoing_items`.
 */
async function syncEmployeeCommissionExpenseRows_({
  supabase,
  clientId,
  clientName = "",
  tenantKeyInfo = {},
  ymLookups = null,
  employees = [],
  outgoingItems = [],
  nbToFindMeta = null,
  liveEmployeeAdjustments = [],
}) {
  const existingByBucket = { delivery: null, non_delivery: null };
  for (const it of outgoingItems || []) {
    if (!it?.id || !isSystemEmployeeCommissionExpenseRow(it)) continue;
    const explicitBucket = it?.raw_scalars?._employeeCommissionBucket;
    const isNonDel =
      explicitBucket === "non_delivery" ||
      toNum(it.delivery_pct, 1) < 0.5 ||
      /non[-\s]*delivery/i.test(String(it.name || ""));
    const bKey = isNonDel ? "non_delivery" : "delivery";
    if (!existingByBucket[bKey]) existingByBucket[bKey] = it;
  }

  const sysEmpRows = (employees || []).filter((e) => isSystemCommissionEmployeeRow(e));
  let minOverrideYm = "";
  let maxOverrideYm = "";
  let hasAnyNonZeroSysEmp = false;
  for (const e of sysEmpRows) {
    const ymOv = e?.monthly_ym_overrides && typeof e.monthly_ym_overrides === "object" ? e.monthly_ym_overrides : {};
    for (const [k, v] of Object.entries(ymOv)) {
      const m = /^(\d{4}-\d{2}):(salary|er_nic|er_pension)$/.exec(k);
      if (!m) continue;
      if (Math.abs(toNum(v, 0)) >= 0.005) {
        hasAnyNonZeroSysEmp = true;
        if (!minOverrideYm || m[1] < minOverrideYm) minOverrideYm = m[1];
        if (!maxOverrideYm || m[1] > maxOverrideYm) maxOverrideYm = m[1];
      }
    }
  }

  const desiredByBucketYm = {
    delivery: new Map(),
    non_delivery: new Map(),
  };

  if (hasAnyNonZeroSysEmp) {
    const baseFyCount = Math.max(3, Number(tenantKeyInfo?.fy_count) || 3);
    const baseStartDate = tenantKeyInfo?.fy_start_date
      ? String(tenantKeyInfo.fy_start_date).trim()
      : minOverrideYm
        ? `${minOverrideYm}-01`
        : "";
    if (baseStartDate) {
      let resolvedFyCount = baseFyCount;
      for (let guard = 0; guard < 8; guard++) {
        const probeCal = tenantKeyInfo?.fy_start_date
          ? computeDualFyCalendars({ ...tenantKeyInfo, fy_count: resolvedFyCount })?.pulseFyCalendar ||
            computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount })
          : computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount });
        const lastCalYm = probeCal?.months?.[probeCal.months.length - 1]?.ym || "";
        if (!maxOverrideYm || !lastCalYm || maxOverrideYm <= lastCalYm || resolvedFyCount >= 10) {
          break;
        }
        resolvedFyCount += 1;
      }

      const fyCalendar = tenantKeyInfo?.fy_start_date
        ? computeDualFyCalendars({ ...tenantKeyInfo, fy_count: resolvedFyCount })?.pulseFyCalendar ||
          computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount })
        : computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount });

      if (fyCalendar?.months?.length > 0) {
        const salMeta = nbToFindMeta && typeof nbToFindMeta === "object" ? nbToFindMeta : {};
        const eaActualsByYm =
          salMeta?.eaActualsByYm && typeof salMeta.eaActualsByYm === "object" ? salMeta.eaActualsByYm : {};
        const eaOpeningBalance =
          salMeta?.eaOpeningBalance !== undefined && salMeta.eaOpeningBalance !== null
            ? salMeta.eaOpeningBalance
            : null;
        const salaryIncreaseRules = Array.isArray(salMeta?.salaryIncreaseRules) ? salMeta.salaryIncreaseRules : [];
        const statutoryRecoveryActualsByYm =
          salMeta?.statutoryRecoveryActualsByYm && typeof salMeta.statutoryRecoveryActualsByYm === "object"
            ? salMeta.statutoryRecoveryActualsByYm
            : {};

        const salRes = computeSalariesRollups({
          employees: sysEmpRows.length === (employees || []).length ? employees : employees,
          tenantKeyInfo: tenantKeyInfo || {},
          fyCalendar,
          eaActualsByYm,
          eaOpeningBalance,
          salaryIncreaseRules,
          employeeAdjustments: liveEmployeeAdjustments,
          statutoryRecoveryActualsByYm,
        });

        const useGpNo = String(tenantKeyInfo?.use_gross_profit_method || "").trim().toLowerCase() === "no";
        for (const mr of salRes?.monthlyRollups || []) {
          const ym = String(mr?.ym || "").trim();
          if (!ISO_YM_RE.test(ym)) continue;
          const delNet = round2(
            useGpNo ? toNum(mr.empCommDeliveryGrossStaffCost, 0) : toNum(mr.empCommNetDeliveryStaffCost, 0)
          );
          const nonDelNet = round2(
            useGpNo ? toNum(mr.empCommNonDeliveryGrossStaffCost, 0) : toNum(mr.empCommNetNonDeliveryStaffCost, 0)
          );
          const delGross = round2(toNum(mr.empCommDeliveryGrossStaffCost, 0));
          const nonDelGross = round2(toNum(mr.empCommNonDeliveryGrossStaffCost, 0));

          if (Math.abs(delNet) >= 0.005) {
            desiredByBucketYm.delivery.set(ym, {
              amount: delNet,
              grossAmount: delGross,
              eaShare: round2(delGross - delNet),
            });
          }
          if (Math.abs(nonDelNet) >= 0.005) {
            desiredByBucketYm.non_delivery.set(ym, {
              amount: nonDelNet,
              grossAmount: nonDelGross,
              eaShare: round2(nonDelGross - nonDelNet),
            });
          }
        }
      }
    }
  }

  const outLookup = ymLookups?.Outgoings || { ymToCol: new Map(), colToYm: new Map() };
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();
  let empExpenseChanged = false;

  for (const bucketKey of ["delivery", "non_delivery"]) {
    const desiredMap = desiredByBucketYm[bucketKey];
    let expRow = existingByBucket[bucketKey];

    if (desiredMap.size === 0) {
      if (expRow?.id) {
        const { error: delErr } = await supabase
          .from("pulse_outgoing_items")
          .delete()
          .eq("client_id", clientId)
          .eq("id", expRow.id);
        if (delErr) throw new Error(`Failed deleting unused employee commissions expense row: ${delErr.message}`);
        if (Array.isArray(outgoingItems)) {
          const idx = outgoingItems.findIndex((o) => o?.id === expRow.id);
          if (idx !== -1) outgoingItems.splice(idx, 1);
        }
        empExpenseChanged = true;
      }
      continue;
    }

    const rowName =
      bucketKey === "delivery" ? SYSTEM_EMP_COMM_EXPENSE_DELIVERY_NAME : SYSTEM_EMP_COMM_EXPENSE_NONDELIVERY_NAME;
    const delPctVal = bucketKey === "delivery" ? 1 : 0;
    const pctStr = bucketKey === "delivery" ? "100%" : "0%";

    if (!expRow) {
      const sbCtx = { clientId, clientName };
      const newRow = await allocateFreeRowNumForSupabase_({
        supabase,
        sbCtx,
        clientId,
        tabType: "outgoings",
        tableName: "pulse_outgoing_items",
        minRow: 126,
        maxRow: 223,
        existingRows: outgoingItems,
        preferBottom: true,
      });
      const claimedBlank = newRow === null ? findClaimableBlankExpenseRow_(outgoingItems) : null;
      if (claimedBlank) {
        expRow = claimedBlank;
      } else {
        const rawScalars = {
          _isEmployeeCommissionExpenseRow: true,
          _employeeCommissionBucket: bucketKey,
          _commissionExclusiveRow: true,
        };
        const customFormulas = {};
        const r0 = newRow !== null ? newRow - 1 : 125;
        applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(rowName));
        applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, "No");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

        const maxSort = (outgoingItems || [])
          .filter((r) => r?.section === "expense" || (Number(r?.sheet_row_num) >= 126 && Number(r?.sheet_row_num) <= 223))
          .reduce((m, r) => Math.max(m, Number(r?.sort_order) || 125), 125);
        const { data: insertedRow, error: insErr } = await supabase
          .from("pulse_outgoing_items")
          .insert({
            client_id: clientId,
            client_name: clientName || tenantKeyInfo?.client_name || "",
            section: "expense",
            row_type: "item",
            sort_order: newRow !== null ? newRow : maxSort + 1,
            sheet_row_num: newRow,
            name: rowName,
            vat_applicable: "No",
            invoice_timing: "",
            payment_timing: "",
            delivery_pct: delPctVal,
            is_hidden: false,
            is_system_row: false,
            monthly_amounts: {},
            monthly_ym_amounts: {},
            fy_totals: {},
            raw_scalars: rawScalars,
            custom_formulas: customFormulas,
            cell_notes: {},
            field_formulas: {},
            field_notes: {},
          })
          .select("*")
          .single();
        if (insErr) throw new Error(`Failed creating employee commissions expense row: ${insErr.message}`);
        expRow = insertedRow;
        if (Array.isArray(outgoingItems)) outgoingItems.push(expRow);
        empExpenseChanged = true;
      }
    }

    const rawScalars =
      expRow.raw_scalars && typeof expRow.raw_scalars === "object" ? { ...expRow.raw_scalars } : {};
    rawScalars._isEmployeeCommissionExpenseRow = true;
    rawScalars._employeeCommissionBucket = bucketKey;
    rawScalars._commissionExclusiveRow = true;
    const prevProjectedMap = readCommissionProjectedByYmMap(rawScalars);
    const monthlyYmAmounts =
      expRow.monthly_ym_amounts && typeof expRow.monthly_ym_amounts === "object"
        ? { ...expRow.monthly_ym_amounts }
        : {};
    const colMap = convertYmMapToColMap(monthlyYmAmounts, ymToCol);
    const monthlyAmounts = {
      ...(expRow.monthly_amounts && typeof expRow.monthly_amounts === "object" ? expRow.monthly_amounts : {}),
      ...colMap,
    };
    const fieldNotes = expRow.field_notes && typeof expRow.field_notes === "object" ? { ...expRow.field_notes } : {};
    const cellNotes = expRow.cell_notes && typeof expRow.cell_notes === "object" ? { ...expRow.cell_notes } : {};
    const customFormulas =
      expRow.custom_formulas && typeof expRow.custom_formulas === "object" && !Array.isArray(expRow.custom_formulas)
        ? { ...expRow.custom_formulas }
        : {};
    const fieldFormulas =
      expRow.field_formulas && typeof expRow.field_formulas === "object" && !Array.isArray(expRow.field_formulas)
        ? { ...expRow.field_formulas }
        : {};

    let rowChanged = false;
    const r0Exp = Number.isInteger(Number(expRow.sheet_row_num)) ? Number(expRow.sheet_row_num) - 1 : 125;
    const rawDelScalar = rawScalars["4"];
    const delScalarNeedsWrite =
      typeof rawDelScalar !== "number" ||
      !Number.isFinite(rawDelScalar) ||
      Math.abs(rawDelScalar - delPctVal) > 1e-6;
    const delColNeedsWrite = Math.abs(toNum(expRow.delivery_pct, -1) - delPctVal) > 1e-6;
    if (
      String(expRow.name || "").trim() !== rowName ||
      rawScalars["0"] !== sanitizeFormulaInput(rowName) ||
      rawScalars["1"] !== "No" ||
      String(rawScalars["2"] ?? "") !== "" ||
      String(rawScalars["3"] ?? "") !== "" ||
      delScalarNeedsWrite ||
      delColNeedsWrite ||
      !expRow.raw_scalars?._isEmployeeCommissionExpenseRow ||
      expRow.raw_scalars?._employeeCommissionBucket !== bucketKey ||
      !expRow.raw_scalars?._commissionExclusiveRow
    ) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0Exp, 0, sanitizeFormulaInput(rowName));
      applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0Exp, 1, "No");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0Exp, 2, "");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0Exp, 3, "");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0Exp, 4, pctStr);
      rowChanged = true;
    }

    const touchedYms = new Set([
      ...desiredMap.keys(),
      ...Object.keys(prevProjectedMap),
      ...Object.keys(monthlyYmAmounts).filter((k) => ISO_YM_RE.test(k)),
    ]);

    for (const ym of [...touchedYms].sort()) {
      const colIdx = ymToCol.get(ym);
      const target = desiredMap.get(ym) || null;
      const nextAmt = target ? round2(target.amount) : 0;
      const curRaw = Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
        ? monthlyYmAmounts[ym]
        : Number.isInteger(colIdx)
          ? monthlyAmounts[String(colIdx)]
          : undefined;
      const curVal = curRaw !== undefined && curRaw !== null && curRaw !== "" ? round2(toNum(curRaw, 0)) : null;

      let nextNote = "";
      if (target && Math.abs(nextAmt) >= 0.005) {
        nextNote = `[Auto Employee Commissions] Net employer cost £${nextAmt.toFixed(2)} (commissions + employer NIC & pension, net of Employment Allowance)`;
      }
      const prevNote = String(
        fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
      ).trim();

      if (Number.isInteger(colIdx) && Object.prototype.hasOwnProperty.call(customFormulas, String(colIdx))) {
        delete customFormulas[String(colIdx)];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, `ym:${ym}`)) {
        delete fieldFormulas[`ym:${ym}`];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, ym)) {
        delete fieldFormulas[ym];
        rowChanged = true;
      }

      const expectedVal = Math.abs(nextAmt) >= 0.005 ? nextAmt : null;
      const amtSame =
        expectedVal === null
          ? curVal === null
          : curVal !== null && round2(curVal) === round2(expectedVal);
      const prevMapVal = Object.prototype.hasOwnProperty.call(prevProjectedMap, ym) ? round2(prevProjectedMap[ym]) : null;
      const mapSame =
        expectedVal === null
          ? prevMapVal === null
          : prevMapVal !== null && round2(prevMapVal) === round2(expectedVal);

      if (amtSame && mapSame && prevNote === nextNote.trim()) continue;

      if (expectedVal !== null) {
        monthlyYmAmounts[ym] = expectedVal;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = expectedVal;
        prevProjectedMap[ym] = expectedVal;
      } else {
        delete monthlyYmAmounts[ym];
        if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
        delete prevProjectedMap[ym];
      }

      if (nextNote) {
        fieldNotes[`ym:${ym}`] = nextNote;
        if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = nextNote;
      } else {
        delete fieldNotes[`ym:${ym}`];
        if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
      }
      rowChanged = true;
    }

    if (
      String(expRow.vat_applicable || "").trim() !== "No" ||
      String(expRow.invoice_timing || "").trim() !== "" ||
      String(expRow.payment_timing || "").trim() !== ""
    ) {
      rowChanged = true;
    }

    if (!rowChanged) continue;

    if (Object.keys(prevProjectedMap).length > 0) rawScalars._commissionProjectedByYm = prevProjectedMap;
    else delete rawScalars._commissionProjectedByYm;

    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, outLookup?.colToYm), ...monthlyYmAmounts };
    for (const ym of touchedYms) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of touchedYms) {
      const c = ymToCol.get(ym);
      if (Number.isInteger(c) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(c)];
      }
    }
    const nextFyTotals = computeOutgoingFyTotals_(nextMonthlyAmounts, expRow.fy_totals, expRow.sheet_row_num);

    const updPatch = {
      section: "expense",
      row_type: "item",
      is_hidden: false,
      name: rowName,
      vat_applicable: "No",
      invoice_timing: "",
      payment_timing: "",
      delivery_pct: delPctVal,
      monthly_ym_amounts: mergedYmAmounts,
      monthly_amounts: nextMonthlyAmounts,
      fy_totals: nextFyTotals,
      raw_scalars: rawScalars,
      field_notes: fieldNotes,
      cell_notes: cellNotes,
      custom_formulas: customFormulas,
      field_formulas: fieldFormulas,
    };
    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update(updPatch)
      .eq("client_id", clientId)
      .eq("id", expRow.id);
    if (updErr) throw new Error(`Failed updating employee commissions expense row: ${updErr.message}`);
    Object.assign(expRow, updPatch);
    empExpenseChanged = true;
  }

  return { empExpenseChanged };
}

function parseAutoCommissionCashNote_(noteStr) {
  const raw = String(noteStr || "");
  const m = raw.match(AUTO_COMM_CASH_NOTE_RE);
  const prevOffset = m ? round2(toNum(m[1], 0)) : 0;
  const manualNote = raw.replace(AUTO_COMM_CASH_NOTE_STRIP_RE, "").trim();
  return { hasMarker: Boolean(m), prevOffset, manualNote };
}

function stripCommissionFormulaOffset_(formulaStr) {
  const f = String(formulaStr || "").trim();
  if (!f || !f.startsWith("=")) return f;
  const m = f.match(/^=(.+?)([+-])\(([0-9]+(?:\.[0-9]+)?)\)$/);
  if (!m) return f;
  const body = String(m[1] || "").trim();
  if (!body || body === "0") return "";
  return `=${body}`;
}

function formatCommissionFormulaNumber_(offset) {
  const rounded = round2(Math.abs(toNum(offset, 0)));
  return String(Number(rounded.toFixed(2)));
}

function compileCommissionCashSemanticFormula_(formulaStr, { rowNum, colIdx, fyCalendar } = {}) {
  const f = String(formulaStr || "").trim();
  if (!f.startsWith("=") || isCanonicalCashBlueprintFormula(f, rowNum) || !fyCalendar) {
    return "";
  }
  const comp = compileA1FormulaToSemantic(f, {
    contextTab: "Cash",
    fyCalendar,
    rowIndex1: Number.isInteger(rowNum) && rowNum > 0 ? rowNum : null,
    colIndex0: Number.isInteger(colIdx) && colIdx > 0 ? colIdx : null,
  });
  if (
    comp.ok &&
    comp.semanticFormula &&
    comp.semanticFormula.startsWith("=") &&
    comp.kind !== "literal" &&
    comp.kind !== "standard_template" &&
    comp.kind !== "importrange" &&
    Array.isArray(comp.unresolvedRefs) &&
    comp.unresolvedRefs.length === 0
  ) {
    return comp.semanticFormula;
  }
  return "";
}

function composeCommissionCashFormula_(manualFormula, offset) {
  const cleanFormula = String(manualFormula || "").trim();
  if (!cleanFormula) return "";
  const expr = cleanFormula.startsWith("=") ? cleanFormula.slice(1).trim() : cleanFormula;
  if (!expr) return "";
  const signStr = offset >= 0 ? "+" : "-";
  const absStr = formatCommissionFormulaNumber_(offset);
  return `=${expr}${signStr}(${absStr})`;
}

/**
 * Synchronizes idempotent `[Auto Commission Cash: +X.XX]` adjustments onto
 * `pulse_cash_adjustments` Row 9 (`Salaries adjustment`) and Row 17
 * (`Other expenses adjustment`) so cashflow stays anchored strictly to
 * expected/actual payout dates when `pnlRecognitionMode === "job_duration"`,
 * preserving any manual user cash edits cleanly.
 */
async function syncCommissionCashAdjustments_({
  supabase,
  clientId,
  clientName = "",
  clientConfig,
  tenantKeyInfo,
  nbToFindMeta = null,
  employees = [],
  phasedSysRowsByBucket = null,
  payoutSysRowsByBucket = null,
  externalPhasingByBucketYm = { delivery: new Map(), non_delivery: new Map() },
}) {
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";

  let hasSemanticCols = false;
  let hasSemanticFormula = false;
  try {
    const p1 = await supabase
      .from("pulse_cash_adjustments")
      .select("section_key, semantic_line_key")
      .eq("client_id", clientId)
      .limit(1);
    if (!p1.error) hasSemanticCols = true;
    const p2 = await supabase
      .from("pulse_cash_adjustments")
      .select("semantic_formula")
      .eq("client_id", clientId)
      .limit(1);
    if (!p2.error) hasSemanticFormula = true;
  } catch {
    // Optional columns absent on older schemas or stubs
  }

  let existingRows = [];
  try {
    const selectCols = hasSemanticFormula
      ? "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, line_key, raw_value, numeric_value, formula, semantic_formula, cell_note"
      : "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, line_key, raw_value, numeric_value, formula, cell_note";
    const cashRes = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_cash_adjustments")
        .select(selectCols)
        .eq("client_id", clientId)
        .in("sheet_row_num", [8, 9, 16, 17])
    );
    if (cashRes.error) {
      const msg = String(cashRes.error.message || "").toLowerCase();
      if (cashRes.error.code === "42P01" || msg.includes("does not exist")) {
        return { cashChanged: false };
      }
      throw new Error(`Failed loading cash adjustments for commissions: ${cashRes.error.message}`);
    }
    existingRows = cashRes.data || [];
  } catch (err) {
    const msg = String(err?.message || "").toLowerCase();
    if (msg.includes("42p01") || msg.includes("does not exist")) {
      return { cashChanged: false };
    }
    throw err;
  }

  const existingByRowYm = new Map();
  for (const r of existingRows) {
    const rNum = Number(r?.sheet_row_num);
    const ym = String(r?.period_ym || "").trim();
    if (!Number.isInteger(rNum) || !ISO_YM_RE.test(ym)) continue;
    existingByRowYm.set(`${rNum}\0${ym}`, r);
  }

  const fyCount = Math.max(3, Number(tenantKeyInfo?.fy_count) || 3);
  const dualCal = tenantKeyInfo?.fy_start_date ? computeDualFyCalendars(tenantKeyInfo) : null;
  const fyCalendar =
    dualCal?.pulseFyCalendar ||
    (tenantKeyInfo?.fy_start_date ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount }) : null);
  const bridgeFyCalendar = dualCal?.bridgeFyCalendar || fyCalendar;
  const m0Ym = fyCalendar?.months?.[0]?.ym || "";

  const isCoreCashRowFormulaDriven_ = (coreRowNum, ym) => {
    const row = existingByRowYm.get(`${coreRowNum}\0${ym}`) || null;
    if (m0Ym && ym === m0Ym) {
      return Boolean(row?.formula && isCanonicalCashBlueprintFormula(row.formula, coreRowNum));
    }
    if (!row) return true;
    const f = String(row.formula || "").trim();
    if (f) return isCanonicalCashBlueprintFormula(f, coreRowNum);
    return row.raw_value === "" || row.raw_value === null || row.raw_value === undefined;
  };

  const desiredByRowYm = {
    9: new Map(),
    17: new Map(),
  };

  if (isJobDurationMode) {
    // Row 9: Employee Salaries cash delta = +(phasedTotalSalariesCash - payoutTotalSalariesCash)
    if (fyCalendar?.months?.length > 0 && (phasedSysRowsByBucket || payoutSysRowsByBucket)) {
      const regularEmployees = (employees || []).filter((e) => e && !isSystemCommissionEmployeeRow(e));
      const phasedEmployees = [
        ...regularEmployees,
        phasedSysRowsByBucket?.delivery,
        phasedSysRowsByBucket?.non_delivery,
      ].filter(Boolean);
      const payoutEmployees = [
        ...regularEmployees,
        payoutSysRowsByBucket?.delivery,
        payoutSysRowsByBucket?.non_delivery,
      ].filter(Boolean);

      const salMeta = nbToFindMeta && typeof nbToFindMeta === "object" ? nbToFindMeta : {};
      const eaActualsByYm =
        salMeta?.eaActualsByYm && typeof salMeta.eaActualsByYm === "object" ? salMeta.eaActualsByYm : {};
      const eaOpeningBalance =
        salMeta?.eaOpeningBalance !== undefined && salMeta.eaOpeningBalance !== null
          ? salMeta.eaOpeningBalance
          : null;
      const salaryIncreaseRules = Array.isArray(salMeta?.salaryIncreaseRules) ? salMeta.salaryIncreaseRules : [];
      const statutoryRecoveryActualsByYm =
        salMeta?.statutoryRecoveryActualsByYm && typeof salMeta.statutoryRecoveryActualsByYm === "object"
          ? salMeta.statutoryRecoveryActualsByYm
          : {};
      const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
      const liveEmployeeAdjustments = adjStatus.schemaReady
        ? await Promise.resolve(
            supabase
              .from("pulse_employee_adjustments")
              .select("id, client_id, scope, employee_id, sheet_row_num, adjustment_type, label, start_date, end_date, enabled, config")
              .eq("client_id", clientId)
              .eq("scope", "live")
              .eq("enabled", true)
              .limit(500)
          ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => [])
        : [];

      try {
        const phasedRollup = computeSalariesRollups({
          employees: phasedEmployees,
          tenantKeyInfo: tenantKeyInfo || {},
          fyCalendar,
          eaActualsByYm,
          eaOpeningBalance,
          salaryIncreaseRules,
          employeeAdjustments: liveEmployeeAdjustments,
          statutoryRecoveryActualsByYm,
        });
        const payoutRollup = computeSalariesRollups({
          employees: payoutEmployees,
          tenantKeyInfo: tenantKeyInfo || {},
          fyCalendar,
          eaActualsByYm,
          eaOpeningBalance,
          salaryIncreaseRules,
          employeeAdjustments: liveEmployeeAdjustments,
          statutoryRecoveryActualsByYm,
        });

        for (let m = 0; m < fyCalendar.months.length; m++) {
          const ym = fyCalendar.months[m]?.ym;
          if (!ISO_YM_RE.test(ym) || !isCoreCashRowFormulaDriven_(8, ym)) continue;
          const phasedCash = round2(toNum(phasedRollup?.monthlyRollups?.[m]?.totalSalariesCash, 0));
          const payoutCash = round2(toNum(payoutRollup?.monthlyRollups?.[m]?.totalSalariesCash, 0));
          const delta9 = round2(phasedCash - payoutCash);
          if (Math.abs(delta9) >= 0.005) {
            desiredByRowYm[9].set(ym, delta9);
          }
        }
      } catch {
        // Safe fallback if payroll rollup tables incomplete
      }
    }

    // Row 17: External expenses phasing offset = +(Commission phasing total for month `ym`)
    const allExtYms = new Set([
      ...externalPhasingByBucketYm.delivery.keys(),
      ...externalPhasingByBucketYm.non_delivery.keys(),
    ]);
    for (const ym of allExtYms) {
      if (!ISO_YM_RE.test(ym) || !isCoreCashRowFormulaDriven_(16, ym)) continue;
      const totalExtPhasing = round2(
        toNum(externalPhasingByBucketYm.delivery.get(ym), 0) +
          toNum(externalPhasingByBucketYm.non_delivery.get(ym), 0)
      );
      if (Math.abs(totalExtPhasing) >= 0.005) {
        desiredByRowYm[17].set(ym, totalExtPhasing);
      }
    }
  }

  const rowLineDefaults = {
    9: "Salaries adjustment",
    17: "Other expenses adjustment",
  };

  // Composable-first path (Migration 0056+): once a client stores cashflow
  // adjustments in `pulse_cash_adjustment_items`, manage `commission_auto`
  // items directly there and recompile `pulse_cash_adjustments` via
  // `recompileClientCashCells` so formatted bullet notes never cause
  // double-counting on subsequent sync runs.
  try {
    const { checkCashAdjustmentsSchemaStatus } = await import("./cashAdjustmentsSchemaStatus.js");
    const adjSchema = await checkCashAdjustmentsSchemaStatus(supabase);
    if (adjSchema.schemaReady) {
      const { data: probeItems, error: probeErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .select("id")
        .eq("client_id", clientId)
        .neq("created_by", "commission_auto")
        .limit(1);
      const clientHasComposableItems = !probeErr && Array.isArray(probeItems) && probeItems.length > 0;
      if (clientHasComposableItems) {
        const { recompileClientCashCells } = await import("./cashAdjustmentsService.js");
        const { parseLegacyCashAdjustmentRowToVirtualItem } = await import(
          "./cashAdjustmentsCompiler.js"
        );
        const { decomposeAutoCommissionItem } = await import("./cashAdjustmentsDecomposer.js");
        const commSourceKind = adjSchema.itemsMetadataReady ? "commission_auto" : "legacy_backfill";
        const targetPairs = [
          { rNum: 9, targetRowKey: "salaries_adjustment" },
          { rNum: 17, targetRowKey: "other_expenses_adjustment" },
        ];
        const changedPairs = [];

        for (const { rNum, targetRowKey } of targetPairs) {
          const desiredMap = desiredByRowYm[rNum];
          const commSelectCols = adjSchema.itemsMetadataReady
            ? "id, period_ym, amount, source_kind, effect_mode, title, client_note, formula_expr, semantic_formula, is_active, metadata"
            : "id, period_ym, amount, source_kind, effect_mode, title, client_note, formula_expr, semantic_formula, is_active";
          const { data: existingTargetItems, error: exItemsErr } = await supabase
            .from("pulse_cash_adjustment_items")
            .select(commSelectCols)
            .eq("client_id", clientId)
            .eq("target_row_key", targetRowKey)
            .limit(2000);
          if (exItemsErr) {
            throw new Error(`Failed loading composable commission items: ${exItemsErr.message}`);
          }
          const itemsByYm = new Map();
          const commItemByYm = new Map();
          for (const ex of existingTargetItems || []) {
            if (!ex?.period_ym) continue;
            if (!itemsByYm.has(ex.period_ym)) itemsByYm.set(ex.period_ym, []);
            itemsByYm.get(ex.period_ym).push(ex);
            if (
              ex.source_kind === "commission_auto" ||
              /^commission payout timing adjustment$/i.test(String(ex.title || "").trim()) ||
              /\[Auto Commission Cash:/i.test(String(ex.client_note || ""))
            ) {
              commItemByYm.set(ex.period_ym, ex);
            }
          }

          const allYms = new Set([...desiredMap.keys(), ...commItemByYm.keys()]);
          for (const ym of allYms) {
            if (!ISO_YM_RE.test(ym)) continue;
            const amt = desiredMap.has(ym) ? round2(desiredMap.get(ym)) : 0;
            const exComm = commItemByYm.get(ym) || null;
            const rawCell = existingByRowYm.get(`${rNum}\0${ym}`) || null;
            const rawHasMarker = Boolean(rawCell && parseAutoCommissionCashNote_(rawCell.cell_note).hasMarker);
            const allForYm = itemsByYm.get(ym) || [];

            if (Math.abs(amt) < 0.005) {
              if (exComm?.id) {
                if (exComm.source_kind === "commission_auto" || /^commission payout timing adjustment$/i.test(String(exComm.title || "").trim())) {
                  await supabase
                    .from("pulse_cash_adjustment_items")
                    .delete()
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                } else {
                  const decomposed = decomposeAutoCommissionItem({
                    item: exComm,
                    rawFormula: rawCell?.formula || exComm.formula_expr || "",
                    rawSemFormula: rawCell?.semantic_formula || exComm.semantic_formula || "",
                    noteText: exComm.client_note || rawCell?.cell_note || "",
                  });
                  if (decomposed?.action === "replace") {
                    const keepItems = decomposed.items.filter((x) => x.source_kind !== "commission_auto");
                    if (keepItems.length > 0) {
                      await supabase.from("pulse_cash_adjustment_items").insert(keepItems);
                    }
                    await supabase
                      .from("pulse_cash_adjustment_items")
                      .delete()
                      .eq("client_id", clientId)
                      .eq("id", exComm.id);
                    changedPairs.push({ targetRowKey, periodYm: ym });
                  } else if (decomposed?.action === "update_in_place") {
                    await supabase
                      .from("pulse_cash_adjustment_items")
                      .delete()
                      .eq("client_id", clientId)
                      .eq("id", exComm.id);
                    changedPairs.push({ targetRowKey, periodYm: ym });
                  }
                }
              } else if (rawHasMarker) {
                changedPairs.push({ targetRowKey, periodYm: ym });
              }
              continue;
            }

            if (exComm?.id) {
              const isDedicatedComm =
                exComm.source_kind === "commission_auto" ||
                /^commission payout timing adjustment$/i.test(String(exComm.title || "").trim());
              if (isDedicatedComm) {
                const needsUpdate =
                  round2(toNum(exComm.amount, 0)) !== amt ||
                  exComm.source_kind !== commSourceKind ||
                  exComm.is_active === false ||
                  String(exComm.client_note || "") !== "" ||
                  rawHasMarker;
                if (needsUpdate) {
                  await supabase
                    .from("pulse_cash_adjustment_items")
                    .update({
                      amount: amt,
                      source_kind: commSourceKind,
                      title: "Commission payout timing adjustment",
                      client_note: "",
                      is_active: true,
                      updated_by: "commission_auto",
                    })
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                }
              } else {
                const decomposed = decomposeAutoCommissionItem({
                  item: exComm,
                  rawFormula: rawCell?.formula || exComm.formula_expr || "",
                  rawSemFormula: rawCell?.semantic_formula || exComm.semantic_formula || "",
                  noteText: exComm.client_note || rawCell?.cell_note || "",
                });
                if (decomposed?.action === "replace") {
                  const nextRows = decomposed.items.map((x) =>
                    x.source_kind === "commission_auto" ? { ...x, amount: amt, source_kind: commSourceKind } : x
                  );
                  await supabase.from("pulse_cash_adjustment_items").insert(nextRows);
                  await supabase
                    .from("pulse_cash_adjustment_items")
                    .delete()
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                } else {
                  await supabase
                    .from("pulse_cash_adjustment_items")
                    .update({
                      amount: amt,
                      source_kind: commSourceKind,
                      title: "Commission payout timing adjustment",
                      client_note: "",
                      is_active: true,
                      updated_by: "commission_auto",
                    })
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                }
              }
            } else {
              // Preserve any unmigrated legacy base adjustment on `(rNum, ym)` before inserting commission item
              if (allForYm.length === 0 && rawCell && !rawHasMarker) {
                const legacyBase = parseLegacyCashAdjustmentRowToVirtualItem(rawCell, {
                  pipelineScope: "both",
                });
                if (legacyBase) {
                  await supabase.from("pulse_cash_adjustment_items").insert({
                    client_id: clientId,
                    client_name: clientName || tenantKeyInfo?.client_name || "",
                    schedule_id: null,
                    target_row_key: targetRowKey,
                    period_ym: ym,
                    pipeline_scope: "both",
                    effect_mode: legacyBase.effectMode || "delta",
                    source_kind: "legacy_backfill",
                    leg_role: null,
                    amount: round2(legacyBase.amount || 0),
                    formula_expr: legacyBase.formulaExpr || "",
                    semantic_formula: legacyBase.semanticFormula || "",
                    title: legacyBase.title || "Existing forecast adjustment",
                    client_note: legacyBase.clientNote || "",
                    internal_note: "",
                    is_active: true,
                    sort_order: 0,
                    created_by: "commission_auto",
                    updated_by: "commission_auto",
                  });
                }
              }
              await supabase.from("pulse_cash_adjustment_items").insert({
                client_id: clientId,
                client_name: clientName || tenantKeyInfo?.client_name || "",
                schedule_id: null,
                target_row_key: targetRowKey,
                period_ym: ym,
                pipeline_scope: "both",
                effect_mode: "delta",
                source_kind: commSourceKind,
                leg_role: null,
                amount: amt,
                formula_expr: "",
                semantic_formula: "",
                title: "Commission payout timing adjustment",
                client_note: "",
                internal_note: "",
                is_active: true,
                sort_order: 50,
                created_by: "commission_auto",
                updated_by: "commission_auto",
              });
              changedPairs.push({ targetRowKey, periodYm: ym });
            }
          }
        }

        if (changedPairs.length > 0) {
          await recompileClientCashCells({
            supabase,
            sbCtx: { clientId, clientName: clientName || tenantKeyInfo?.client_name || "" },
            pairs: changedPairs,
            commitEngine: false,
          });
          return { cashChanged: true };
        }
        return { cashChanged: false };
      }
    }
  } catch (composableCommErr) {
    console.warn(
      "[syncCommissionCashAdjustments_] Falling back to legacy path:",
      composableCommErr?.message || composableCommErr
    );
  }

  const toInsert = [];
  const toUpdate = [];
  const toDeleteIds = [];

  for (const rNum of [9, 17]) {
    const desiredMap = desiredByRowYm[rNum];
    const touchedYms = new Set([...desiredMap.keys()]);
    for (const r of existingRows) {
      if (Number(r?.sheet_row_num) === rNum && ISO_YM_RE.test(String(r?.period_ym || "").trim())) {
        touchedYms.add(String(r.period_ym).trim());
      }
    }

    for (const ym of [...touchedYms].sort()) {
      const colIdx = bridgeFyCalendar ? monthYmToCashColIdx(ym, bridgeFyCalendar) : -1;
      const ex = existingByRowYm.get(`${rNum}\0${ym}`) || null;
      const desiredOffset = desiredMap.has(ym) ? round2(desiredMap.get(ym)) : 0;
      const { hasMarker, prevOffset, manualNote } = parseAutoCommissionCashNote_(ex?.cell_note);

      if (!ex && Math.abs(desiredOffset) < 0.005) continue;
      if (ex && !hasMarker && Math.abs(desiredOffset) < 0.005) continue;

      if (Math.abs(desiredOffset) >= 0.005 && (!Number.isInteger(colIdx) || colIdx < 0) && !ex) {
        continue;
      }

      const rawFormula = String(ex?.formula || "").trim();
      const baseFormula = hasMarker ? stripCommissionFormulaOffset_(rawFormula) : rawFormula;
      const curNum = toNum(ex?.numeric_value, toNum(ex?.raw_value, 0));
      const baseNumeric = ex
        ? hasMarker
          ? round2(curNum - prevOffset)
          : round2(curNum)
        : 0;

      const effectiveColIdx =
        Number.isInteger(colIdx) && colIdx > 0
          ? colIdx
          : Number.isInteger(Number(ex?.sheet_col_idx)) && Number(ex?.sheet_col_idx) > 0
            ? Number(ex.sheet_col_idx)
            : null;
      const semanticCal = bridgeFyCalendar || fyCalendar || null;

      if (Math.abs(desiredOffset) < 0.005) {
        // Reverting / clearing this cell's auto offset
        if (baseFormula) {
          const restoredNum = evalSafeArithmeticFormula_(baseFormula);
          const nextNum = Number.isFinite(restoredNum) ? round2(restoredNum) : baseNumeric;
          const nextSemFormula = hasSemanticFormula
            ? compileCommissionCashSemanticFormula_(baseFormula, {
                rowNum: rNum,
                colIdx: effectiveColIdx,
                fyCalendar: semanticCal,
              })
            : "";
          toUpdate.push({
            id: ex.id,
            patch: {
              formula: baseFormula,
              raw_value: nextNum,
              numeric_value: nextNum,
              cell_note: manualNote,
              ...(hasSemanticFormula ? { semantic_formula: nextSemFormula } : {}),
            },
          });
        } else if (Math.abs(baseNumeric) >= 0.005 || manualNote !== "") {
          toUpdate.push({
            id: ex.id,
            patch: {
              formula: "",
              raw_value: baseNumeric,
              numeric_value: baseNumeric,
              cell_note: manualNote,
              ...(hasSemanticFormula ? { semantic_formula: "" } : {}),
            },
          });
        } else {
          toDeleteIds.push(ex.id);
        }
        continue;
      }

      const signStr = desiredOffset >= 0 ? "+" : "-";
      const absStr = Math.abs(desiredOffset).toFixed(2);
      const autoTag = `[Auto Commission Cash: ${signStr}${absStr}]`;
      const nextNote = manualNote ? `${manualNote}\n${autoTag}` : autoTag;

      let nextFormula = "";
      let nextSemFormula = "";
      let nextNumVal = round2(baseNumeric + desiredOffset);
      let nextRawVal = nextNumVal;

      if (baseFormula) {
        nextFormula = composeCommissionCashFormula_(baseFormula, desiredOffset);
        const evalRes = evalSafeArithmeticFormula_(nextFormula);
        nextNumVal = Number.isFinite(evalRes) ? round2(evalRes) : round2(baseNumeric + desiredOffset);
        nextRawVal = nextNumVal;
        nextSemFormula = hasSemanticFormula
          ? compileCommissionCashSemanticFormula_(nextFormula, {
              rowNum: rNum,
              colIdx: effectiveColIdx,
              fyCalendar: semanticCal,
            })
          : "";
      }

      if (ex) {
        const exRawIsFormula = typeof ex.raw_value === "string" && ex.raw_value.trim().startsWith("=");
        const exSemMatches = !hasSemanticFormula || String(ex.semantic_formula || "").trim() === nextSemFormula;
        if (
          hasMarker &&
          round2(prevOffset) === round2(desiredOffset) &&
          String(ex.formula || "").trim() === nextFormula &&
          String(ex.cell_note || "").trim() === nextNote &&
          round2(toNum(ex.numeric_value, NaN)) === round2(nextNumVal) &&
          !exRawIsFormula &&
          exSemMatches
        ) {
          continue;
        }
        toUpdate.push({
          id: ex.id,
          patch: {
            formula: nextFormula,
            raw_value: nextRawVal,
            numeric_value: nextNumVal,
            cell_note: nextNote,
            ...(hasSemanticFormula ? { semantic_formula: nextSemFormula } : {}),
          },
        });
      } else {
        const semMeta = CASH_ROW_TO_SEMANTIC[rNum] || { section: "primary", lineKey: rowLineDefaults[rNum] };
        toInsert.push({
          client_id: clientId,
          client_name: clientName || tenantKeyInfo?.client_name || "",
          sheet_row_num: rNum,
          sheet_col_idx: colIdx,
          period_ym: ym,
          line_key: rowLineDefaults[rNum],
          ...(hasSemanticCols
            ? { section_key: semMeta.section, semantic_line_key: semMeta.lineKey }
            : {}),
          formula: nextFormula,
          raw_value: nextRawVal,
          numeric_value: nextNumVal,
          cell_note: nextNote,
          ...(hasSemanticFormula ? { semantic_formula: nextSemFormula } : {}),
        });
      }
    }
  }

  let cashChanged = false;
  if (toDeleteIds.length > 0) {
    for (let i = 0; i < toDeleteIds.length; i += 200) {
      const { error: delErr } = await supabase
        .from("pulse_cash_adjustments")
        .delete()
        .eq("client_id", clientId)
        .in("id", toDeleteIds.slice(i, i + 200));
      if (delErr) throw new Error(`Failed deleting commission cash adjustments: ${delErr.message}`);
    }
    cashChanged = true;
  }
  if (toUpdate.length > 0) {
    await runChunkedParallel_(toUpdate, 10, async (upd) => {
      const { error: updErr } = await supabase
        .from("pulse_cash_adjustments")
        .update(upd.patch)
        .eq("client_id", clientId)
        .eq("id", upd.id);
      if (updErr) throw new Error(`Failed updating commission cash adjustment: ${updErr.message}`);
    });
    cashChanged = true;
  }
  if (toInsert.length > 0) {
    for (let i = 0; i < toInsert.length; i += 200) {
      const { error: insErr } = await supabase
        .from("pulse_cash_adjustments")
        .insert(toInsert.slice(i, i + 200));
      if (insErr) throw new Error(`Failed inserting commission cash adjustments: ${insErr.message}`);
    }
    cashChanged = true;
  }

  // Keep composable `pulse_cash_adjustment_items` in sync when Migration 0056 is active
  if (cashChanged) {
    try {
      const { checkCashAdjustmentsSchemaStatus } = await import("./cashAdjustmentsSchemaStatus.js");
      const adjSchema = await checkCashAdjustmentsSchemaStatus(supabase);
      if (adjSchema.schemaReady) {
        const commSourceKind = adjSchema.itemsMetadataReady ? "commission_auto" : "legacy_backfill";
        const targetPairs = [
          { rNum: 9, targetRowKey: "salaries_adjustment" },
          { rNum: 17, targetRowKey: "other_expenses_adjustment" },
        ];
        for (const { rNum, targetRowKey } of targetPairs) {
          const desiredMap = desiredByRowYm[rNum];
          const { data: existingCommItems } = await supabase
            .from("pulse_cash_adjustment_items")
            .select("id, period_ym, amount, source_kind, title, client_note, is_active")
            .eq("client_id", clientId)
            .eq("target_row_key", targetRowKey)
            .limit(500);
          const byYm = new Map();
          for (const ex of existingCommItems || []) {
            if (
              ex.source_kind === "commission_auto" ||
              /commission payout timing adjustment|\[Auto Commission Cash:/i.test(String(ex.title || ""))
            ) {
              byYm.set(ex.period_ym, ex);
            }
          }
          const allYms = new Set([...desiredMap.keys(), ...byYm.keys()]);
          for (const ym of allYms) {
            if (!ISO_YM_RE.test(ym)) continue;
            const amt = desiredMap.has(ym) ? round2(desiredMap.get(ym)) : 0;
            const ex = byYm.get(ym) || null;
            if (Math.abs(amt) < 0.005) {
              if (ex?.id) {
                await supabase
                  .from("pulse_cash_adjustment_items")
                  .delete()
                  .eq("client_id", clientId)
                  .eq("id", ex.id);
              }
              continue;
            }
            if (ex?.id) {
              await supabase
                .from("pulse_cash_adjustment_items")
                .update({
                  amount: amt,
                  source_kind: commSourceKind,
                  is_active: true,
                  updated_by: "commission_auto",
                })
                .eq("client_id", clientId)
                .eq("id", ex.id);
            } else {
              await supabase.from("pulse_cash_adjustment_items").insert({
                client_id: clientId,
                client_name: clientName || tenantKeyInfo?.client_name || "",
                schedule_id: null,
                target_row_key: targetRowKey,
                period_ym: ym,
                pipeline_scope: "both",
                effect_mode: "delta",
                source_kind: commSourceKind,
                leg_role: null,
                amount: amt,
                formula_expr: "",
                semantic_formula: "",
                title: "Commission payout timing adjustment",
                client_note: "",
                internal_note: "",
                is_active: true,
                sort_order: 50,
                created_by: "commission_auto",
                updated_by: "commission_auto",
              });
            }
          }
        }
      }
    } catch (commSyncErr) {
      console.warn("[syncCommissionCashAdjustments_] Non-fatal composable sync warning:", commSyncErr?.message || commSyncErr);
    }
  }

  return { cashChanged };
}

// ============================================================================
// CORE SYNC ORCHESTRATOR (CALLED BEFORE CALC ENGINE PERSIST OR ON MUTATION)
// ============================================================================

/**
 * Rebuilds commission instalments for a client and projects them into
 * dedicated `pulse_employees` commission rows and `pulse_outgoing_items`
 * (`Other costs - delivery` / `Other costs - non-delivery`).
 * Never runs writes when Migration `0050` is not yet applied.
 */
export async function syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName = "" } = {}) {
  if (!supabase || !clientId) return { ok: true, skipped: true, reason: "missing_args", dirtyDomains: [] };
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready", dirtyDomains: [] };
  }

  // Lightweight fast-path check: skip full load if client has zero agreements and zero prior projections
  const [agrRes, empFastRes, outFastRes] = await Promise.all([
    supabase.from("pulse_job_commissions").select("*").eq("client_id", clientId).order("sort_order", { ascending: true }),
    supabase.from("pulse_employees").select("id, raw_scalars").eq("client_id", clientId),
    supabase.from("pulse_outgoing_items").select("id, name, section, raw_scalars").eq("client_id", clientId),
  ]);
  if (agrRes.error) {
    if (isMissingCommissionsSchemaError(agrRes.error)) {
      return { ok: true, skipped: true, reason: "schema_not_ready", dirtyDomains: [] };
    }
    throw new Error(`Failed loading job commissions: ${agrRes.error.message}`);
  }

  const agreements = agrRes.data || [];
  const hasPrevSalProj = (empFastRes.data || []).some(
    (e) =>
      isSystemCommissionEmployeeRow(e) ||
      (e?.raw_scalars?._commissionForecastByYm && Object.keys(e.raw_scalars._commissionForecastByYm).length > 0)
  );
  const hasPrevOutProj = (outFastRes.data || []).some(
    (o) =>
      isAnySystemCommissionExpenseRow_(o) ||
      (o?.raw_scalars?._commissionProjectedByYm && Object.keys(o.raw_scalars._commissionProjectedByYm).length > 0)
  );

  let hasPrevCashAdj = false;
  if (agreements.length === 0 && !hasPrevSalProj && !hasPrevOutProj) {
    try {
      const cashFastRes = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_cash_adjustments")
          .select("id, sheet_row_num, cell_note")
          .eq("client_id", clientId)
          .in("sheet_row_num", [9, 17])
      );
      hasPrevCashAdj = (cashFastRes.data || []).some((r) => AUTO_COMM_CASH_NOTE_RE.test(String(r?.cell_note || "")));
    } catch {
      hasPrevCashAdj = false;
    }
  }

  if (agreements.length === 0 && !hasPrevSalProj && !hasPrevOutProj && !hasPrevCashAdj) {
    return { ok: true, skipped: true, reason: "no_commissions", dirtyDomains: [] };
  }

  const [
    tenantKeyInfo,
    ymLookups,
    jobsRes,
    invoicesRes,
    seriesRes,
    periodsRes,
    accInvRes,
    accCostsRes,
    instRes,
    empFullRes,
    outgFullRes,
    contrEntriesRes,
    vatActRes,
    outPeriodTxnsRes,
    nbToFindRes,
  ] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    loadClientYmLookups_({ clientId, clientName }, supabase).catch(() => null),
    fetchAllPagedRows(() => supabase.from("pulse_jobs").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() => supabase.from("pulse_job_invoices").select("*").eq("client_id", clientId)),
    supabase.from("pulse_retainer_series").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() => supabase.from("pulse_retainer_periods").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        .select("id, status, total, amount_due, amount_paid, issue_date, due_date, fully_paid_date")
        .eq("client_id", clientId)
    ),
    (async () => {
      try {
        return await fetchAllPagedRows(() =>
          supabase.from("accounting_direct_costs").select("id, txn_date").eq("client_id", clientId)
        );
      } catch {
        return { data: [] };
      }
    })(),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase.from("pulse_contractor_entries").select("*").eq("client_id", clientId)
    ),
    (async () => {
      try {
        return await supabase.from("pulse_vat_period_actuals").select("period_ym, is_reconciled").eq("client_id", clientId);
      } catch {
        return { data: [] };
      }
    })(),
    (async () => {
      try {
        return await fetchAllPagedRows(() =>
          supabase.from("pulse_outgoing_period_transactions").select("period_ym").eq("client_id", clientId)
        );
      } catch {
        return { data: [] };
      }
    })(),
    (async () => {
      try {
        return await supabase.from("pulse_nb_to_find").select("salaries_rollups").eq("client_id", clientId).maybeSingle();
      } catch {
        return { data: null };
      }
    })(),
  ]);

  if (jobsRes.error) throw new Error(`Failed loading jobs for commissions: ${jobsRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments: ${instRes.error.message}`);

  const jobs = jobsRes.data || [];
  const invoices = invoicesRes.data || [];
  const retainerSeries = seriesRes.data || [];
  const retainerPeriods = periodsRes.data || [];
  const accountingInvoices = accInvRes.data || [];
  const existingInstalments = instRes.data || [];
  const employees = empFullRes.data || [];
  const outgoingItems = outgFullRes.data || [];
  const contractorEntries = contrEntriesRes.data || [];
  const closedActualYms = buildClosedActualMonthsSet(vatActRes?.data || [], outPeriodTxnsRes?.data || []);

  await autoPromoteCopiedPipelineCommissions_({
    supabase,
    clientId,
    agreements,
    jobs,
    retainerSeries,
  });

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const seriesById = new Map(retainerSeries.map((s) => [s.id, s]));
  const outgoingById = new Map(outgoingItems.map((o) => [o.id, o]));
  const accInvById = new Map(accountingInvoices.map((ai) => [ai.id, ai]));

  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (!inv?.job_id) continue;
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }

  const periodsBySeriesId = new Map();
  for (const p of retainerPeriods) {
    if (!p?.retainer_series_id) continue;
    if (!periodsBySeriesId.has(p.retainer_series_id)) periodsBySeriesId.set(p.retainer_series_id, []);
    periodsBySeriesId.get(p.retainer_series_id).push(p);
  }

  const jobsBySeriesId = new Map();
  for (const j of jobs) {
    if (!j?.retainer_series_id) continue;
    if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
    jobsBySeriesId.get(j.retainer_series_id).push(j);
  }

  const existingInstByCommId = new Map();
  for (const inst of existingInstalments) {
    if (!existingInstByCommId.has(inst.commission_id)) existingInstByCommId.set(inst.commission_id, []);
    existingInstByCommId.get(inst.commission_id).push(inst);
  }

  const todayYmd = getTodayLondonYmd();
  const nextAllInstalments = [];
  const instIdsToDelete = [];
  const instRowsToUpdate = [];
  const instRowsToInsert = [];

  for (const agr of agreements) {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id
      ? seriesById.get(agr.retainer_series_id) || null
      : job?.retainer_series_id
        ? seriesById.get(job.retainer_series_id) || null
        : null;
    const seriesPeriods = series ? periodsBySeriesId.get(series.id) || [] : [];
    const seriesJobs = series ? jobsBySeriesId.get(series.id) || [] : [];
    const jobInvs = job ? invoicesByJobId.get(job.id) || [] : [];
    const contractorItem = agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null;
    const prevInsts = existingInstByCommId.get(agr.id) || [];

    const computed = generateCommissionInstalments({
      agreement: agr,
      job,
      retainerSeries: series,
      retainerPeriods: seriesPeriods,
      seriesJobs,
      invoices: jobInvs,
      invoicesByJobId,
      accountingInvoicesById: accInvById,
      existingInstalments: prevInsts,
      clientConfig,
      contractorItem,
      tenantKeyInfo: tenantKeyInfo || {},
      todayYmd,
    });

    const prevById = new Map(prevInsts.map((i) => [i.id, i]));
    const keptIds = new Set();

    for (const c of computed) {
      if (c.id && prevById.has(c.id)) {
        keptIds.add(c.id);
        const old = prevById.get(c.id);
        const changed =
          old.job_id !== c.job_id ||
          old.retainer_period_id !== c.retainer_period_id ||
          old.job_invoice_id !== c.job_invoice_id ||
          Number(old.instalment_index) !== Number(c.instalment_index) ||
          old.status !== c.status ||
          old.trigger_date !== c.trigger_date ||
          old.scheduled_ym !== c.scheduled_ym ||
          old.payment_date !== c.payment_date ||
          round2(old.unweighted_amount) !== round2(c.unweighted_amount) ||
          Number(old.likelihood_pct) !== Number(c.likelihood_pct) ||
          round2(old.effective_amount) !== round2(c.effective_amount) ||
          old.description !== c.description;
        if (changed && !c.is_locked) {
          instRowsToUpdate.push({
            id: c.id,
            patch: {
              job_id: c.job_id,
              retainer_period_id: c.retainer_period_id,
              job_invoice_id: c.job_invoice_id,
              instalment_index: c.instalment_index,
              status: c.status,
              trigger_date: c.trigger_date,
              scheduled_ym: c.scheduled_ym,
              payment_date: c.payment_date,
              unweighted_amount: c.unweighted_amount,
              likelihood_pct: c.likelihood_pct,
              effective_amount: c.effective_amount,
              description: c.description,
            },
          });
        }
        nextAllInstalments.push(c);
      } else {
        instRowsToInsert.push({
          client_id: clientId,
          client_name: clientName || agr.client_name || "",
          commission_id: agr.id,
          job_id: c.job_id,
          retainer_period_id: c.retainer_period_id,
          job_invoice_id: c.job_invoice_id,
          accounting_direct_cost_id: c.accounting_direct_cost_id || null,
          instalment_index: c.instalment_index,
          status: c.status,
          trigger_date: c.trigger_date,
          scheduled_ym: c.scheduled_ym,
          payment_date: c.payment_date,
          unweighted_amount: c.unweighted_amount,
          likelihood_pct: c.likelihood_pct,
          effective_amount: c.effective_amount,
          is_manual_override: Boolean(c.is_manual_override),
          override_ym: c.override_ym || "",
          override_payment_date: c.override_payment_date || "",
          override_amount: c.override_amount ?? null,
          paid_month_ym: c.paid_month_ym || "",
          paid_date: c.paid_date || "",
          external_bill_id: c.external_bill_id || "",
          description: c.description || "",
        });
      }
    }

    for (const old of prevInsts) {
      if (!keptIds.has(old.id)) instIdsToDelete.push(old.id);
    }
  }

  // Delete orphan instalments whose commission agreement no longer exists
  const activeCommIds = new Set(agreements.map((a) => a.id));
  for (const old of existingInstalments) {
    if (!activeCommIds.has(old.commission_id)) instIdsToDelete.push(old.id);
  }

  if (instIdsToDelete.length > 0) {
    for (let i = 0; i < instIdsToDelete.length; i += 200) {
      const chunk = instIdsToDelete.slice(i, i + 200);
      await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .in("commission_instalment_id", chunk);
      const { error: delInstErr } = await supabase
        .from("pulse_job_commission_instalments")
        .delete()
        .eq("client_id", clientId)
        .in("id", chunk);
      if (delInstErr) throw new Error(`Failed deleting obsolete commission instalments: ${delInstErr.message}`);
    }
  }

  await runChunkedParallel_(instRowsToUpdate, 10, async (upd) => {
    const { error: updErr } = await supabase
      .from("pulse_job_commission_instalments")
      .update(upd.patch)
      .eq("client_id", clientId)
      .eq("id", upd.id);
    if (updErr) throw new Error(`Failed updating commission instalment ${upd.id}: ${updErr.message}`);
  });

  if (instRowsToInsert.length > 0) {
    for (let i = 0; i < instRowsToInsert.length; i += 200) {
      const chunk = instRowsToInsert.slice(i, i + 200);
      const { data: insertedRows, error: insErr } = await supabase
        .from("pulse_job_commission_instalments")
        .insert(chunk)
        .select("*");
      if (insErr) throw new Error(`Failed inserting commission instalments: ${insErr.message}`);
      if (Array.isArray(insertedRows)) nextAllInstalments.push(...insertedRows);
    }
  }

  const agreementsById = new Map(agreements.map((a) => [a.id, a]));
  const accCostsById = new Map(
    (accCostsRes?.data || []).filter((c) => c?.id).map((c) => [String(c.id), c])
  );
  const resolvedClientName = clientName || tenantKeyInfo?.client_name || "";

  const [salProjRes, extProjRes] = await Promise.all([
    projectEmployeeCommissionsToSalaries_({
      supabase,
      clientId,
      clientName: resolvedClientName,
      employees,
      instalments: nextAllInstalments,
      agreements,
      agreementsById,
      jobsById,
      seriesById,
      periodsBySeriesId,
      jobsBySeriesId,
      tenantKeyInfo,
      ymLookups,
      clientConfig,
      todayYmd,
    }),
    projectExternalCommissionsToExpenses_({
      supabase,
      clientId,
      clientName: resolvedClientName,
      outgoingItems,
      contractorEntries,
      instalments: nextAllInstalments,
      agreementsById,
      jobsById,
      ymLookups,
      closedActualYms,
    }),
  ]);

  const { phasingChanged, externalPhasingByBucketYm } = await syncExternalCommissionPhasingRows_({
    supabase,
    clientId,
    clientName: resolvedClientName,
    clientConfig,
    tenantKeyInfo,
    ymLookups,
    agreements,
    instalments: nextAllInstalments,
    outgoingItems,
    jobsById,
    seriesById,
    periodsBySeriesId,
    jobsBySeriesId,
    closedActualYms,
    openProjectedByItemId: extProjRes.openProjectedByItemId,
    accCostsById,
    todayYmd,
  });

  const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
  const liveEmployeeAdjustments = adjStatus.schemaReady
    ? await Promise.resolve(
        supabase
          .from("pulse_employee_adjustments")
          .select("id, client_id, scope, employee_id, sheet_row_num, adjustment_type, label, start_date, end_date, enabled, config")
          .eq("client_id", clientId)
          .eq("scope", "live")
          .eq("enabled", true)
          .limit(500)
      ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => [])
    : [];

  const { empExpenseChanged } = await syncEmployeeCommissionExpenseRows_({
    supabase,
    clientId,
    clientName: resolvedClientName,
    tenantKeyInfo,
    ymLookups,
    employees,
    outgoingItems,
    nbToFindMeta: nbToFindRes?.data?.salaries_rollups || null,
    liveEmployeeAdjustments,
  });

  const { cashChanged } = await syncCommissionCashAdjustments_({
    supabase,
    clientId,
    clientName: resolvedClientName,
    clientConfig,
    tenantKeyInfo,
    nbToFindMeta: nbToFindRes?.data?.salaries_rollups || null,
    employees,
    phasedSysRowsByBucket: salProjRes.phasedSysRowsByBucket,
    payoutSysRowsByBucket: salProjRes.payoutSysRowsByBucket,
    externalPhasingByBucketYm,
  });

  const dirtyDomains = [];
  if (salProjRes.employeesChanged) dirtyDomains.push("salaries");
  if (extProjRes.contractorsChanged || phasingChanged || empExpenseChanged) dirtyDomains.push("outgoings");
  if (cashChanged) dirtyDomains.push("cash");

  return {
    ok: true,
    skipped: false,
    employeesChanged: salProjRes.employeesChanged,
    contractorsChanged: extProjRes.contractorsChanged,
    phasingChanged,
    empExpenseChanged,
    cashChanged,
    dirtyDomains,
  };
}

// ============================================================================
// READ PAYLOADS & JOB TOTALS
// ============================================================================

function computeJobTotalsByJobId(agreements = [], instalments = []) {
  const byJob = {};
  const agrById = new Map(agreements.map((a) => [a.id, a]));

  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const agr = agrById.get(inst.commission_id);
    const jobId = inst.job_id || agr?.job_id || null;
    if (!jobId) continue;
    if (!byJob[jobId]) {
      byJob[jobId] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    const u = round2(toNum(inst.unweighted_amount, 0));
    const e = round2(toNum(inst.effective_amount, 0));
    byJob[jobId].totalUnweightedCommission = round2(byJob[jobId].totalUnweightedCommission + u);
    byJob[jobId].totalEffectiveCommission = round2(byJob[jobId].totalEffectiveCommission + e);
    if (inst.status === "payable") byJob[jobId].payableCommission = round2(byJob[jobId].payableCommission + e);
    else if (inst.status === "paid" || inst.status === "invoiced") byJob[jobId].paidCommission = round2(byJob[jobId].paidCommission + e);
    else if (inst.status === "pipeline") byJob[jobId].pipelineCommission = round2(byJob[jobId].pipelineCommission + e);
    else byJob[jobId].scheduledCommission = round2(byJob[jobId].scheduledCommission + e);
  }

  for (const agr of agreements || []) {
    if (!agr?.job_id) continue;
    if (!byJob[agr.job_id]) {
      byJob[agr.job_id] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    byJob[agr.job_id].agreementCount += 1;
  }

  return byJob;
}

function computeSeriesTotalsBySeriesId(agreements = [], instalments = []) {
  const bySeries = {};
  const agrById = new Map((agreements || []).map((a) => [a.id, a]));

  const ensureEntry = (sid) => {
    if (!bySeries[sid]) {
      bySeries[sid] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    return bySeries[sid];
  };

  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const agr = agrById.get(inst.commission_id);
    const seriesId = agr?.retainer_series_id || null;
    if (!seriesId) continue;
    const target = ensureEntry(seriesId);
    const u = round2(toNum(inst.unweighted_amount, 0));
    const e = round2(toNum(inst.effective_amount, 0));
    target.totalUnweightedCommission = round2(target.totalUnweightedCommission + u);
    target.totalEffectiveCommission = round2(target.totalEffectiveCommission + e);
    if (inst.status === "payable") target.payableCommission = round2(target.payableCommission + e);
    else if (inst.status === "paid" || inst.status === "invoiced") target.paidCommission = round2(target.paidCommission + e);
    else if (inst.status === "pipeline") target.pipelineCommission = round2(target.pipelineCommission + e);
    else target.scheduledCommission = round2(target.scheduledCommission + e);
  }

  for (const agr of agreements || []) {
    if (!agr?.retainer_series_id) continue;
    ensureEntry(agr.retainer_series_id).agreementCount += 1;
  }

  return bySeries;
}

export async function loadClientJobCommissionTotalsMap({ clientId, supabase: supabaseOverride = null } = {}) {
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!clientId || !supabase) return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };

  const [agrRes, instRes] = await Promise.all([
    supabase.from("pulse_job_commissions").select("id, job_id, retainer_series_id").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("id, commission_id, job_id, status, unweighted_amount, effective_amount")
        .eq("client_id", clientId)
    ),
  ]);
  if (agrRes.error || instRes.error) {
    return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };
  }
  const agrRows = agrRes.data || [];
  const instRows = instRes.data || [];
  return {
    schemaReady: true,
    jobTotalsByJobId: computeJobTotalsByJobId(agrRows, instRows),
    seriesTotalsBySeriesId: computeSeriesTotalsBySeriesId(agrRows, instRows),
  };
}

export async function loadClientCommissionsPayload({ clientId, clientName = "", supabase: supabaseOverride = null } = {}) {
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!clientId || !supabase) {
    return {
      schemaReady: false,
      isJobCosting: false,
      settings: normalizeClientCommissionsConfig({}),
      agreements: [],
      instalments: [],
      aliases: [],
      employees: [],
      contractors: [],
      expenseCategories: [],
      externalPayees: [],
      discoveredCrmPayees: [],
      jobTotalsByJobId: {},
      seriesTotalsBySeriesId: {},
      deals: [],
      summary: { totalPayable: 0, totalScheduled: 0, totalPipelineWeighted: 0, totalPaid: 0, unlinkedCount: 0 },
    };
  }
  const [schema, tenantKeyInfo, empRes, outgRes, syncCfg] = await Promise.all([
    checkCommissionsSchemaStatus(supabase),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    supabase.from("pulse_employees").select("id, employee_name, role_title, delivery_pct, raw_scalars").eq("client_id", clientId),
    supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, row_type, category_name, vat_applicable, delivery_pct, sheet_row_num")
      .eq("client_id", clientId),
    loadTenantConnectorConfig({ clientId, clientName }, { supabase }).catch(() => null),
  ]);

  const availableCrmHeaders = Array.from(
    new Set((Array.isArray(syncCfg?.crm_raw_headers) ? syncCfg.crm_raw_headers : []).map((h) => String(h ?? "").trim()).filter(Boolean))
  );
  const availableLeadSourcesSeed = Array.from(
    new Set(
      [
        ...(Array.isArray(tenantKeyInfo?.lead_sources) ? tenantKeyInfo.lead_sources : []),
        ...(Array.isArray(tenantKeyInfo?.standard_lead_sources) ? tenantKeyInfo.standard_lead_sources : []),
        ...(Array.isArray(tenantKeyInfo?.key_info_extra?.clientLeadSources) ? tenantKeyInfo.key_info_extra.clientLeadSources : []),
      ]
        .map((s) => String(s ?? "").trim())
        .filter(Boolean)
    )
  );

  const settings = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const isClientJobCosting = String(tenantKeyInfo?.job_costing_style || "").trim().toLowerCase() === "jobcosting";
  const employees = (empRes.data || [])
    .filter((e) => !isSystemCommissionEmployeeRow(e) && String(e?.employee_name || "").trim())
    .map((e) => ({
      id: e.id,
      name: String(e.employee_name || "").trim(),
      roleTitle: String(e.role_title || "").trim(),
      deliveryPct: toNum(e.delivery_pct, 0),
    }));
  const allOutgoingClean = (outgRes.data || []).filter(
    (c) =>
      c?.row_type !== "header" &&
      !isAnySystemCommissionExpenseRow_(c) &&
      String(c?.name || "").trim() &&
      normText(c.name) !== "hide"
  );
  const expenseCategories = allOutgoingClean
    .filter((c) => c.section === "expense" || (Number(c.sheet_row_num) >= 126 && Number(c.sheet_row_num) <= 223))
    .map((c) => ({
      id: c.id,
      name: String(c.name || "").trim(),
      vatApplicable: String(c.vat_applicable || "No").trim(),
      deliveryPct: toNum(c.delivery_pct, 0),
      costType: toNum(c.delivery_pct, 0) >= 0.5 ? "delivery" : "non_delivery",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const contractors = allOutgoingClean
    .filter((c) => c.section === "contractor" || (Number(c.sheet_row_num) >= 13 && Number(c.sheet_row_num) <= 110))
    .map((c) => ({
      id: c.id,
      name: String(c.name || "").trim(),
      categoryName: String(c.category_name || "").trim(),
      vatApplicable: String(c.vat_applicable || "No").trim(),
      deliveryPct: toNum(c.delivery_pct, 1),
    }));

  const mergeExternalPayeesList = (agrs = [], directCostPayees = []) => {
    const byNorm = new Map();
    for (const ep of settings.externalPayees || []) {
      const n = normalizePayeeAliasKey(ep?.name);
      if (n && !byNorm.has(n)) byNorm.set(n, { ...ep, source: ep?.source || "saved" });
    }
    for (const a of agrs || []) {
      if (a?.payee_type !== "contractor") continue;
      const nm = String(a?.payee_display_name || "").trim();
      const n = normalizePayeeAliasKey(nm);
      if (!nm || !n || byNorm.has(n)) continue;
      byNorm.set(n, {
        id: `ext_${n.replace(/[^a-z0-9]+/g, "_").slice(0, 32)}_${byNorm.size + 1}`,
        name: nm,
        vatApplicable: "No",
        defaultCostType: "delivery",
        source: "saved",
      });
    }
    for (const dc of directCostPayees || []) {
      const nm = String(dc?.name || "").trim();
      const n = normalizePayeeAliasKey(nm);
      if (!nm || !n || byNorm.has(n)) continue;
      byNorm.set(n, { ...dc, source: "direct_cost" });
    }
    return [...byNorm.values()].sort((a, b) => a.name.localeCompare(b.name));
  };

  if (!schema.schemaReady) {
    return {
      schemaReady: false,
      isJobCosting: isClientJobCosting,
      settings,
      agreements: [],
      instalments: [],
      aliases: [],
      employees,
      contractors,
      expenseCategories,
      externalPayees: mergeExternalPayeesList([], []),
      discoveredCrmPayees: [],
      jobTotalsByJobId: {},
      seriesTotalsBySeriesId: {},
      deals: [],
      availableCrmHeaders,
      availableLeadSources: availableLeadSourcesSeed,
      summary: { totalPayable: 0, totalScheduled: 0, totalPipelineWeighted: 0, totalPaid: 0, unlinkedCount: 0 },
    };
  }

  const mappedPayeeCol = String(settings.crmFieldMappings?.commissionPayee || "").trim();
  const [agrRes, instRes, aliasRes, jobsRes, seriesRes, accDcRes, crmDealsRes] = await Promise.all([
    supabase.from("pulse_job_commissions").select("*").eq("client_id", clientId).order("sort_order", { ascending: true }),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("scheduled_ym", { ascending: true })
    ),
    supabase.from("pulse_commission_payee_aliases").select("*").eq("client_id", clientId).order("alias_normalized", { ascending: true }),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select(
          "id, tab_type, customer_name, job_name, project_code, lead_source, revenue, direct_costs, recharged_expenses, start_date, end_date, no_end_date, likelihood_pct, job_type, uneven_split, retainer_series_id, copied_to_confirmed, is_job_costing, jc_job_revenue, jc_start_date, jc_end_date, jc_contractor_costs, jc_external_costs, jc_prop_succ_fee_pct"
        )
        .eq("client_id", clientId)
    ),
    supabase
      .from("pulse_retainer_series")
      .select(
        "id, tab_type, series_type, customer_name, series_name, project_code, base_revenue, base_direct_costs, start_date, end_date, no_end_date"
      )
      .eq("client_id", clientId),
    (async () => {
      try {
        return await fetchAllPagedRows(() =>
          supabase
            .from("accounting_direct_costs")
            .select("supplier_name, vat_amount, bill_details")
            .eq("client_id", clientId)
        );
      } catch {
        return { data: [] };
      }
    })(),
    mappedPayeeCol
      ? (async () => {
          try {
            return await fetchAllPagedRows(() =>
              supabase
                .from("crm_deals_raw")
                .select("id, raw_payload")
                .eq("client_id", clientId)
            );
          } catch {
            return { data: [] };
          }
        })()
      : Promise.resolve({ data: [] }),
  ]);

  if (agrRes.error) throw new Error(`Failed loading commission agreements: ${agrRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments: ${instRes.error.message}`);
  if (aliasRes.error) throw new Error(`Failed loading commission payee aliases: ${aliasRes.error.message}`);

  const agreements = agrRes.data || [];
  const instalments = instRes.data || [];
  const aliases = aliasRes.data || [];
  const isJobCosting = Boolean(isClientJobCosting || (jobsRes.data || []).some((j) => Boolean(j?.is_job_costing)));
  const jobsById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
  const empById = new Map(employees.map((e) => [e.id, e]));
  const allOutById = new Map(allOutgoingClean.map((c) => [c.id, c]));
  const expCatById = new Map(expenseCategories.map((c) => [c.id, c]));
  const contrById = new Map(contractors.map((c) => [c.id, c]));
  const directCostPayees = extractDirectCostSupplierPayees(accDcRes?.data || []);
  const externalPayees = mergeExternalPayeesList(agreements, directCostPayees);

  const aliasesByNorm = new Map();
  for (const al of aliases) {
    if (al?.alias_normalized) aliasesByNorm.set(al.alias_normalized, al);
  }
  const employeesByNorm = new Map();
  for (const emp of employees) {
    const k = normalizePayeeAliasKey(emp.name);
    if (k && !employeesByNorm.has(k)) employeesByNorm.set(k, emp);
  }
  const savedExtByNorm = new Map();
  for (const ep of externalPayees) {
    if (ep.source === "direct_cost") continue;
    const k = normalizePayeeAliasKey(ep.name);
    if (k && !savedExtByNorm.has(k)) savedExtByNorm.set(k, ep);
  }
  const contractorsByNorm = new Map();
  for (const c of contractors) {
    const k = normalizePayeeAliasKey(c.name);
    if (k && !contractorsByNorm.has(k)) contractorsByNorm.set(k, c);
  }
  const knownSingleKeys = new Set([
    ...aliasesByNorm.keys(),
    ...employeesByNorm.keys(),
    ...savedExtByNorm.keys(),
    ...contractorsByNorm.keys(),
  ]);

  const headerIndexMap = new Map();
  if (Array.isArray(syncCfg?.crm_raw_headers)) {
    syncCfg.crm_raw_headers.forEach((h, idx) => {
      const cleanH = String(h ?? "").trim().toLowerCase();
      if (cleanH && !headerIndexMap.has(cleanH)) headerIndexMap.set(cleanH, idx);
    });
  }

  const discoveredByNorm = new Map();
  if (mappedPayeeCol) {
    for (const cd of crmDealsRes?.data || []) {
      const rawVal = readCrmDealPayloadField_(cd, mappedPayeeCol, headerIndexMap);
      for (const tok of extractCrmCommissionPayeeNames(rawVal, { knownSingleKeys })) {
        const norm = normalizePayeeAliasKey(tok);
        if (!norm) continue;
        const prev = discoveredByNorm.get(norm);
        if (!prev) {
          discoveredByNorm.set(norm, { name: tok, normalized: norm, dealCount: 1 });
        } else {
          prev.dealCount += 1;
        }
      }
    }
  }
  for (const agr of agreements) {
    if (!agr?.crm_raw_payee && agr?.payee_type !== "unlinked") continue;
    for (const tok of extractCrmCommissionPayeeNames(agr.crm_raw_payee || agr.payee_display_name, { knownSingleKeys })) {
      const norm = normalizePayeeAliasKey(tok);
      if (!norm) continue;
      if (!discoveredByNorm.has(norm)) {
        discoveredByNorm.set(norm, { name: tok, normalized: norm, dealCount: 1 });
      }
    }
  }

  const discoveredCrmPayees = [...discoveredByNorm.values()]
    .map((entry) => {
      const al = aliasesByNorm.get(entry.normalized) || null;
      if (al) {
        const resolvedPayeeName =
          al.payee_type === "employee"
            ? empById.get(al.employee_id)?.name || al.alias_raw || ""
            : settings.aliasTargetNames?.[al.alias_normalized] ||
              contrById.get(al.outgoing_item_id)?.name ||
              expCatById.get(al.outgoing_item_id)?.name ||
              al.alias_raw ||
              "";
        return {
          ...entry,
          status: "aliased",
          resolvedPayeeType: al.payee_type,
          resolvedPayeeName,
        };
      }
      if (employeesByNorm.has(entry.normalized)) {
        const emp = employeesByNorm.get(entry.normalized);
        return {
          ...entry,
          status: "matched",
          resolvedPayeeType: "employee",
          resolvedPayeeName: emp.name,
        };
      }
      if (savedExtByNorm.has(entry.normalized)) {
        const ep = savedExtByNorm.get(entry.normalized);
        return {
          ...entry,
          status: "matched",
          resolvedPayeeType: "contractor",
          resolvedPayeeName: ep.name,
        };
      }
      if (contractorsByNorm.has(entry.normalized)) {
        const contr = contractorsByNorm.get(entry.normalized);
        return {
          ...entry,
          status: "matched",
          resolvedPayeeType: "contractor",
          resolvedPayeeName: contr.name,
        };
      }
      return {
        ...entry,
        status: "unmapped",
        resolvedPayeeType: "",
        resolvedPayeeName: "",
      };
    })
    .sort((a, b) => {
      const aUn = a.status === "unmapped" ? 0 : 1;
      const bUn = b.status === "unmapped" ? 0 : 1;
      if (aUn !== bUn) return aUn - bUn;
      if (b.dealCount !== a.dealCount) return b.dealCount - a.dealCount;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 200);

  const instsByAgrId = new Map();
  for (const inst of instalments) {
    if (!instsByAgrId.has(inst.commission_id)) instsByAgrId.set(inst.commission_id, []);
    instsByAgrId.get(inst.commission_id).push(inst);
  }
  const seriesJobsBySeriesId = new Map();
  for (const j of jobsRes.data || []) {
    if (!j?.retainer_series_id) continue;
    if (!seriesJobsBySeriesId.has(j.retainer_series_id)) seriesJobsBySeriesId.set(j.retainer_series_id, []);
    seriesJobsBySeriesId.get(j.retainer_series_id).push(j);
  }
  for (const list of seriesJobsBySeriesId.values()) {
    list.sort((a, b) => String(a?.start_date || "").localeCompare(String(b?.start_date || "")));
  }

  let totalPayable = 0;
  let totalScheduled = 0;
  let totalPipelineWeighted = 0;
  let totalPaid = 0;
  let unlinkedCount = 0;

  for (const agr of agreements) {
    if (agr.payee_type === "unlinked") unlinkedCount += 1;
  }
  for (const inst of instalments) {
    const amt = round2(toNum(inst.effective_amount, 0));
    if (inst.status === "payable") totalPayable = round2(totalPayable + amt);
    else if (inst.status === "scheduled") totalScheduled = round2(totalScheduled + amt);
    else if (inst.status === "pipeline") totalPipelineWeighted = round2(totalPipelineWeighted + amt);
    else if (inst.status === "paid" || inst.status === "invoiced") totalPaid = round2(totalPaid + amt);
  }

  const enrichedAgreements = agreements.map((agr) => {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;
    const emp = agr.employee_id ? empById.get(agr.employee_id) || null : null;
    const outItem = agr.outgoing_item_id ? allOutById.get(agr.outgoing_item_id) || null : null;
    const expCat = agr.outgoing_item_id ? expCatById.get(agr.outgoing_item_id) || null : null;
    const contr = agr.outgoing_item_id ? contrById.get(agr.outgoing_item_id) || null : null;
    const agrInsts = instsByAgrId.get(agr.id) || [];
    const activeAgrInstSum = round2(
      agrInsts
        .filter((i) => i && i.status !== "cancelled")
        .reduce((s, i) => s + toNum(i.unweighted_amount ?? i.effective_amount, 0), 0)
    );
    const seriesJobs = series ? seriesJobsBySeriesId.get(series.id) || [] : [];
    const firstSJob = seriesJobs[0] || null;
    const lastSJob = seriesJobs[seriesJobs.length - 1] || null;
    const feeCtx = computeJobFeeAndMarginForCommission(job);
    const agrIsJobCosting = Boolean(job ? job.is_job_costing : isJobCosting);
    const serExtCosts = agrIsJobCosting && firstSJob ? round2(Math.max(0, toNum(firstSJob.jc_external_costs, 0))) : 0;
    const serDeductibleCosts = agrIsJobCosting ? serExtCosts : toNum(series?.base_direct_costs, 0);
    const calculatedTotal = series
      ? activeAgrInstSum > 0
        ? activeAgrInstSum
        : computeCommissionAgreementTotal({
            agreement: agr,
            feeRevenue: toNum(series.base_revenue, 0),
            grossMargin: round2(toNum(series.base_revenue, 0) - serDeductibleCosts),
          })
      : computeCommissionAgreementTotal({ agreement: agr, feeRevenue: feeCtx.feeRevenue, grossMargin: feeCtx.grossMargin });

    const resolvedPayeeDisplayName =
      agr.payee_type === "employee"
        ? emp?.name || agr.payee_display_name || "Employee"
        : agr.payee_type === "contractor"
          ? expCat
            ? agr.payee_display_name || expCat.name
            : contr?.name || agr.payee_display_name || "External payee"
          : agr.payee_display_name || "Unlinked payee";

    const costType = expCat
      ? expCat.costType
      : outItem
        ? toNum(outItem.delivery_pct, 1) >= 0.5
          ? "delivery"
          : "non_delivery"
        : "delivery";

    const isVarTag = normText(job?.uneven_split).startsWith("[varretainer]");
    const isVariableRetainer = Boolean(series ? normText(series.series_type) === "variable" : isVarTag);
    const isRetainer = Boolean(series || isVarTag || isRetainerJobRow(job));
    const jobRevenue = series
      ? round2(toNum(series.base_revenue, 0))
      : round2(toNum(job?.is_job_costing && job?.jc_job_revenue != null ? job.jc_job_revenue : job?.revenue, 0));
    const jobStartDate = series
      ? String(series.start_date || firstSJob?.start_date || "").trim()
      : String((job?.is_job_costing && job?.jc_start_date ? job.jc_start_date : job?.start_date) || "").trim();
    const rawJobEndDate = series
      ? String(series.end_date || lastSJob?.end_date || "").trim()
      : String((job?.is_job_costing && job?.jc_end_date ? job.jc_end_date : job?.end_date) || "").trim();
    const jobNoEndDate = series ? Boolean(series.no_end_date) : Boolean(job?.no_end_date);
    const jobEndDate = jobNoEndDate ? "No end date" : rawJobEndDate;
    const resolvedJobId = agr.job_id || firstSJob?.id || null;

    return {
      id: agr.id,
      clientId: agr.client_id,
      jobId: resolvedJobId,
      retainerSeriesId: agr.retainer_series_id,
      tabType: agr.tab_type,
      isRetainer,
      isVariableRetainer,
      isJobCosting: agrIsJobCosting,
      externalCosts: series ? serExtCosts : feeCtx.externalCosts || 0,
      jobRevenue,
      jobStartDate,
      jobEndDate,
      jobNoEndDate,
      payeeType: agr.payee_type,
      employeeId: agr.employee_id,
      outgoingItemId: agr.outgoing_item_id,
      expenseItemId: expCat?.id || null,
      expenseCategoryName: expCat?.name || "",
      costType,
      payeeDisplayName: resolvedPayeeDisplayName,
      calcBasis: agr.calc_basis,
      ratePct: toNum(agr.rate_pct, 0),
      fixedAmount: toNum(agr.fixed_amount, 0),
      calculatedTotal,
      paymentTrigger: agr.payment_trigger,
      spreadMonths: Number(agr.spread_months) || 1,
      spreadAnchor: agr.spread_anchor || "confirmation",
      retainerDurationMode: agr.retainer_duration_mode || "ongoing",
      retainerDurationMonths: agr.retainer_duration_months ?? null,
      timingOverrideMode: agr.timing_override_mode || "inherit",
      timingCutoffDay: agr.timing_cutoff_day ?? null,
      timingLagDays: agr.timing_lag_days ?? null,
      customSchedule: Array.isArray(agr.custom_schedule) ? agr.custom_schedule : [],
      source: agr.source || "manual",
      crmLocked: Boolean(agr.crm_locked),
      crmRawPayee: agr.crm_raw_payee || "",
      crmRawRate: agr.crm_raw_rate || "",
      crmRawTerms: agr.crm_raw_terms || "",
      notes: agr.notes || "",
      customerName: job?.customer_name || series?.customer_name || "",
      jobName: job?.job_name || series?.series_name || "",
      projectCode: job?.project_code || series?.project_code || "",
      instalmentCount: agrInsts.length,
      updatedAt: agr.updated_at,
    };
  });

  const agrMap = new Map(enrichedAgreements.map((a) => [a.id, a]));
  const enrichedInstalments = instalments.map((inst) => {
    const agr = agrMap.get(inst.commission_id) || null;
    const job = inst.job_id ? jobsById.get(inst.job_id) || null : null;
    const isVarTag = normText(job?.uneven_split).startsWith("[varretainer]");
    const isVariableRetainer = Boolean(agr?.isVariableRetainer || isVarTag);
    const isRetainer = Boolean(
      agr?.isRetainer || agr?.retainerSeriesId || job?.retainer_series_id || isVarTag || isRetainerJobRow(job)
    );
    const rawInstJobRev = job
      ? round2(toNum(job?.is_job_costing && job?.jc_job_revenue != null ? job.jc_job_revenue : job?.revenue, 0))
      : null;
    const jobRevenue =
      rawInstJobRev !== null && (rawInstJobRev > 0 || agr?.jobRevenue === undefined || agr?.jobRevenue === null)
        ? rawInstJobRev
        : (agr?.jobRevenue ?? null);
    return {
      id: inst.id,
      commissionId: inst.commission_id,
      jobId: inst.job_id || agr?.jobId || null,
      retainerSeriesId: agr?.retainerSeriesId || job?.retainer_series_id || null,
      retainerPeriodId: inst.retainer_period_id,
      isRetainer,
      isVariableRetainer,
      jobRevenue,
      jobInvoiceId: inst.job_invoice_id,
      accountingDirectCostId: inst.accounting_direct_cost_id,
      instalmentIndex: Number(inst.instalment_index) || 0,
      status: inst.status,
      triggerDate: inst.trigger_date || "",
      scheduledYm: inst.scheduled_ym || "",
      paymentDate: inst.payment_date || "",
      unweightedAmount: round2(toNum(inst.unweighted_amount, 0)),
      likelihoodPct: toNum(inst.likelihood_pct, 1),
      effectiveAmount: round2(toNum(inst.effective_amount, 0)),
      isManualOverride: Boolean(inst.is_manual_override),
      overrideYm: inst.override_ym || "",
      overridePaymentDate: inst.override_payment_date || "",
      overrideAmount: inst.override_amount ?? null,
      paidMonthYm: inst.paid_month_ym || "",
      paidDate: inst.paid_date || "",
      externalBillId: inst.external_bill_id || "",
      description: inst.description || "",
      payeeType: agr?.payeeType || "contractor",
      payeeDisplayName: agr?.payeeDisplayName || "",
      expenseCategoryName: agr?.expenseCategoryName || "",
      costType: agr?.costType || "delivery",
      customerName: job?.customer_name || agr?.customerName || "",
      jobName: job?.job_name || agr?.jobName || "",
      projectCode: job?.project_code || agr?.projectCode || "",
      tabType: job?.tab_type || agr?.tabType || "confirmed",
    };
  });

  const deals = [];
  const addedSeriesIds = new Set();
  for (const s of seriesRes.data || []) {
    if (!s?.id) continue;
    addedSeriesIds.add(s.id);
    const serTab = normText(s.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    const feeRev = round2(toNum(s.base_revenue, 0));
    const directCosts = round2(toNum(s.base_direct_costs, 0));
    const seriesJobs = seriesJobsBySeriesId.get(s.id) || [];
    const firstSeriesJob = seriesJobs[0] || null;
    const lastSeriesJob = seriesJobs[seriesJobs.length - 1] || null;
    const serNoEnd = Boolean(s.no_end_date);
    const serStart = String(s.start_date || firstSeriesJob?.start_date || "").trim();
    const serEnd = serNoEnd ? "No end date" : String(s.end_date || lastSeriesJob?.end_date || "").trim();
    const serExtCosts = isJobCosting && firstSeriesJob ? round2(Math.max(0, toNum(firstSeriesJob.jc_external_costs, 0))) : 0;
    deals.push({
      dealKey: `series:${s.id}`,
      jobId: firstSeriesJob?.id || null,
      retainerSeriesId: s.id,
      tabType: serTab,
      isRetainer: true,
      isVariableRetainer: normText(s.series_type) === "variable",
      isJobCosting,
      customerName: String(s.customer_name || "").trim(),
      jobName: String(s.series_name || "").trim(),
      projectCode: String(s.project_code || "").trim(),
      startDate: serStart,
      endDate: serEnd,
      noEndDate: serNoEnd,
      feeRevenue: feeRev,
      rechargedExpenses: 0,
      directCosts,
      externalCosts: serExtCosts,
      grossMargin: round2(feeRev - (isJobCosting ? serExtCosts : directCosts)),
      likelihoodPct: serTab === "pipeline" ? normalizeLikelihoodPct(firstSeriesJob?.likelihood_pct ?? 0.5, "pipeline") : 1,
    });
  }
  for (const j of jobsRes.data || []) {
    if (!j?.id) continue;
    if (j.retainer_series_id && addedSeriesIds.has(j.retainer_series_id)) continue;
    const jTab = normText(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    if (jTab === "pipeline" && isCopiedToConfirmedFlag(j.copied_to_confirmed)) continue;
    const feeCtx = computeJobFeeAndMarginForCommission(j);
    const isVarTag = normText(j.uneven_split).startsWith("[varretainer]");
    const isRet = Boolean(j.retainer_series_id || isVarTag || isRetainerJobRow(j));
    const jNoEnd = Boolean(j.no_end_date);
    const jStart = String((j.is_job_costing && j.jc_start_date ? j.jc_start_date : j.start_date) || "").trim();
    const jEnd = jNoEnd ? "No end date" : String((j.is_job_costing && j.jc_end_date ? j.jc_end_date : j.end_date) || "").trim();
    deals.push({
      dealKey: `job:${j.id}`,
      jobId: j.id,
      retainerSeriesId: j.retainer_series_id || null,
      tabType: jTab,
      isRetainer: isRet,
      isVariableRetainer: isVarTag,
      isJobCosting: Boolean(j.is_job_costing || isJobCosting),
      customerName: String(j.customer_name || "").trim(),
      jobName: String(j.job_name || "").trim(),
      projectCode: String(j.project_code || "").trim(),
      startDate: jStart,
      endDate: jEnd,
      noEndDate: jNoEnd,
      feeRevenue: feeCtx.feeRevenue,
      rechargedExpenses: round2(toNum(j.recharged_expenses, 0)),
      directCosts: feeCtx.directCosts,
      externalCosts: feeCtx.externalCosts || 0,
      grossMargin: feeCtx.grossMargin,
      likelihoodPct: jTab === "pipeline" ? normalizeLikelihoodPct(j.likelihood_pct, "pipeline") : 1,
    });
  }

  const availableLeadSources = Array.from(
    new Set([
      ...availableLeadSourcesSeed,
      ...(jobsRes.data || []).map((j) => String(j?.lead_source || "").trim()).filter(Boolean),
    ])
  ).sort((a, b) => a.localeCompare(b));

  return {
    schemaReady: true,
    clientId,
    clientName: clientName || tenantKeyInfo?.client_name || "",
    isJobCosting,
    settings,
    availableCrmHeaders,
    availableLeadSources,
    agreements: enrichedAgreements,
    instalments: enrichedInstalments,
    aliases: aliases.map((al) => ({
      id: al.id,
      aliasRaw: al.alias_raw,
      aliasNormalized: al.alias_normalized,
      payeeType: al.payee_type,
      employeeId: al.employee_id,
      outgoingItemId: al.outgoing_item_id,
      resolvedPayeeName:
        al.payee_type === "employee"
          ? empById.get(al.employee_id)?.name || ""
          : settings.aliasTargetNames?.[al.alias_normalized] ||
            contrById.get(al.outgoing_item_id)?.name ||
            expCatById.get(al.outgoing_item_id)?.name ||
            al.alias_raw ||
            "",
    })),
    employees,
    contractors,
    expenseCategories,
    externalPayees,
    discoveredCrmPayees,
    deals,
    jobTotalsByJobId: computeJobTotalsByJobId(agreements, instalments),
    seriesTotalsBySeriesId: computeSeriesTotalsBySeriesId(agreements, instalments),
    summary: {
      totalPayable,
      totalScheduled,
      totalPipelineWeighted,
      totalPaid,
      unlinkedCount,
    },
  };
}

// ============================================================================
// MUTATIONS (CRUD, OVERRIDES, INLINE CONTRACTOR CREATION, SETTINGS, ALIASES)
// ============================================================================

async function createInlineCommissionContractor_({
  supabase,
  clientId,
  clientName,
  vendorName,
  vatFlag = "No",
  invTiming = "Curr",
  payTiming = "Curr",
  deliveryPct = 1,
  categoryName = "Commissions",
}) {
  const cleanName = String(vendorName || "").trim();
  if (!cleanName) throw Object.assign(new Error("Contractor name is required."), { statusCode: 400 });

  const [{ schemaReady: catSchemaReady }, { data: contractorsRaw, error: fetchErr }] = await Promise.all([
    checkContractorCategoriesSchemaStatus(supabase),
    supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId),
  ]);
  if (fetchErr) throw new Error(`Failed loading contractors: ${fetchErr.message}`);

  const contractors = (contractorsRaw || []).filter(
    (row) => row?.section === "contractor" || (Number(row?.sheet_row_num) >= 13 && Number(row?.sheet_row_num) <= 110)
  );
  const existingMatch = contractors.find(
    (c) => c?.row_type !== "header" && normText(c?.name) === cleanName.toLowerCase()
  );
  if (existingMatch?.id) return existingMatch;

  const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => ({
    clientId,
    clientName,
  }));

  let newRow = null;
  let sortOrder = 111;
  let resolvedCategoryName = "";

  const hasAnyHeaders = contractors.some(
    (row) => row?.row_type === "header" || (!row?.row_type && isContractorHeaderByLegacySignals(row))
  );
  if (catSchemaReady && (hasAnyHeaders || categoryName)) {
    const plan = planOutgoingsContractorCategoryLayout_({
      existingRows: contractors,
      operation: { type: "add_contractor", categoryName: String(categoryName || "Commissions").trim() },
    });
    newRow = plan.targetRow;
    sortOrder = plan.sortOrder;
    resolvedCategoryName = plan.resolvedCategoryName;
    if (plan.rowMoves.length > 0 || plan.itemUpdates.length > 0 || plan.obsoleteEmptyRowIds.length > 0) {
      await applyContractorCategoryLayoutUpdates_({
        supabase,
        sbCtx,
        rowMoves: plan.rowMoves,
        itemUpdates: plan.itemUpdates,
        obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
        reordered: plan.reordered,
      });
    }
  } else {
    newRow = await tryAllocateTemplateSheetRow(sbCtx, "outgoings", 13, 110);
    if (newRow !== null) {
      sortOrder = newRow;
    } else {
      const maxSort = contractors.reduce((m, c) => Math.max(m, Number(c?.sort_order) || 110), 110);
      sortOrder = maxSort + 1;
    }
  }

  const cleanDelPct = Math.max(0, Math.min(1, toNum(deliveryPct, 1)));
  const pctStr = `${Math.round(cleanDelPct * 10000) / 100}%`;
  const rawScalars = {};
  const customFormulas = {};
  const r0 = newRow !== null ? newRow - 1 : 12;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatFlag || "No")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(String(invTiming || "Curr")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(String(payTiming || "Curr")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

  const insertPayload = {
    client_id: clientId,
    client_name: clientName || sbCtx.clientName || "",
    section: "contractor",
    ...(catSchemaReady ? { row_type: "item", category_name: resolvedCategoryName } : {}),
    sort_order: sortOrder,
    sheet_row_num: newRow,
    name: cleanName,
    vat_applicable: String(vatFlag || "No").trim() || "No",
    invoice_timing: String(invTiming || "Curr").trim() || "Curr",
    payment_timing: String(payTiming || "Curr").trim() || "Curr",
    delivery_pct: parseDeliveryFraction_(pctStr, 1),
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  const { data: inserted, error: insErr } = await supabase
    .from("pulse_outgoing_items")
    .insert(insertPayload)
    .select("*")
    .single();
  if (insErr) throw new Error(`Failed creating inline commission contractor: ${insErr.message}`);
  return inserted;
}

export async function upsertClientJobCommission({
  clientId,
  clientName = "",
  payload = {},
  userEmail = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);

  const commissionId = payload.id && UUID_RE.test(String(payload.id)) ? String(payload.id) : null;
  const jobId = payload.jobId && UUID_RE.test(String(payload.jobId)) ? String(payload.jobId) : null;
  const retainerSeriesId =
    payload.retainerSeriesId && UUID_RE.test(String(payload.retainerSeriesId)) ? String(payload.retainerSeriesId) : null;

  if (!jobId && !retainerSeriesId) {
    throw Object.assign(new Error("Either jobId or retainerSeriesId is required."), { statusCode: 400 });
  }

  // Verify job / retainer series belongs to this clientId
  let resolvedTabType = String(payload.tabType || "confirmed").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  if (jobId) {
    const { data: jobRow, error: jobErr } = await supabase
      .from("pulse_jobs")
      .select("id, tab_type, retainer_series_id")
      .eq("client_id", clientId)
      .eq("id", jobId)
      .maybeSingle();
    if (jobErr || !jobRow) throw Object.assign(new Error("Job not found for this client."), { statusCode: 404 });
    resolvedTabType = normText(jobRow.tab_type) === "pipeline" ? "pipeline" : "confirmed";
  } else if (retainerSeriesId) {
    const { data: serRow, error: serErr } = await supabase
      .from("pulse_retainer_series")
      .select("id, tab_type")
      .eq("client_id", clientId)
      .eq("id", retainerSeriesId)
      .maybeSingle();
    if (serErr || !serRow) throw Object.assign(new Error("Retainer series not found for this client."), { statusCode: 404 });
    resolvedTabType = normText(serRow.tab_type) === "pipeline" ? "pipeline" : "confirmed";
  }

  let payeeType = String(payload.payeeType || "contractor").trim().toLowerCase();
  if (!VALID_PAYEE_TYPES.has(payeeType)) {
    throw Object.assign(new Error("Invalid payeeType."), { statusCode: 400 });
  }

  let employeeId = payload.employeeId && UUID_RE.test(String(payload.employeeId)) ? String(payload.employeeId) : null;
  let outgoingItemId =
    payload.outgoingItemId && UUID_RE.test(String(payload.outgoingItemId)) ? String(payload.outgoingItemId) : null;
  let payeeDisplayName = sanitizeJsonStringField(payload.externalPayeeName || payload.payeeDisplayName || payload.newContractorName || "");

  if (payeeType === "employee") {
    if (!employeeId) throw Object.assign(new Error("employeeId is required for employee commissions."), { statusCode: 400 });
    const { data: empRow, error: empErr } = await supabase
      .from("pulse_employees")
      .select("id, employee_name, raw_scalars")
      .eq("client_id", clientId)
      .eq("id", employeeId)
      .maybeSingle();
    if (empErr || !empRow || isSystemCommissionEmployeeRow(empRow)) {
      throw Object.assign(new Error("Selected employee was not found."), { statusCode: 404 });
    }
    payeeDisplayName = empRow.employee_name || payeeDisplayName;
    outgoingItemId = null;
  } else if (payeeType === "contractor") {
    const requestedDelFrac =
      payload.newContractorDeliveryPct !== undefined && payload.newContractorDeliveryPct !== null
        ? toNum(payload.newContractorDeliveryPct, clientConfig.defaultPayeeDeliveryPct)
        : clientConfig.defaultPayeeDeliveryPct;
    const requestedCostType =
      String(payload.costType || "").trim().toLowerCase() === "non_delivery" || requestedDelFrac < 0.5
        ? "non_delivery"
        : "delivery";
    const requestedVat = String(payload.newContractorVat || "No").trim() || "No";

    if (outgoingItemId) {
      const { data: outRow, error: outErr } = await supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, vat_applicable, delivery_pct")
        .eq("client_id", clientId)
        .eq("id", outgoingItemId)
        .maybeSingle();
      if (outErr || !outRow || (outRow.section !== "expense" && outRow.section !== "contractor")) {
        throw Object.assign(new Error("Selected cost category or payee was not found."), { statusCode: 404 });
      }
      if (outRow.section === "expense") {
        if (!payeeDisplayName) {
          throw Object.assign(new Error("External payee name is required."), { statusCode: 400 });
        }
      } else if (payload.expenseItemId || String(payload.externalPayeeName || "").trim()) {
        payeeDisplayName = payeeDisplayName || outRow.name;
        const resolvedExpRow = await ensureCommissionExpenseRow_({
          supabase,
          clientId,
          clientName,
          costType:
            String(payload.costType || "").trim()
              ? requestedCostType
              : toNum(outRow.delivery_pct, 1) >= 0.5
                ? "delivery"
                : "non_delivery",
          preferredItemId: payload.expenseItemId || null,
          clientConfig,
          vatFlag: outRow.vat_applicable || requestedVat,
        });
        outgoingItemId = resolvedExpRow.id;
      } else {
        // Backwards-compatible legacy contractor row when caller explicitly picked a contractor outgoingItemId
        payeeDisplayName = payeeDisplayName || outRow.name;
      }
    } else {
      if (!payeeDisplayName) {
        throw Object.assign(new Error("External payee name is required."), { statusCode: 400 });
      }
      const resolvedExpRow = await ensureCommissionExpenseRow_({
        supabase,
        clientId,
        clientName,
        costType: requestedCostType,
        preferredItemId: payload.expenseItemId || null,
        clientConfig,
        vatFlag: requestedVat,
      });
      outgoingItemId = resolvedExpRow.id;
    }

    await registerExternalPayeeInConfig_({
      supabase,
      clientId,
      clientName,
      payeeName: payeeDisplayName,
      vatFlag: requestedVat,
      defaultCostType: requestedCostType,
      ...(requestedCostType === "delivery"
        ? { deliveryExpenseItemId: outgoingItemId }
        : { nonDeliveryExpenseItemId: outgoingItemId }),
    }).catch(() => {});
    employeeId = null;
  } else {
    employeeId = null;
    outgoingItemId = null;
  }

  const calcBasis = String(payload.calcBasis || "pct_fee_revenue").trim();
  if (!VALID_CALC_BASES.has(calcBasis)) {
    throw Object.assign(new Error("Invalid calcBasis."), { statusCode: 400 });
  }
  const ratePct = calcBasis === "fixed_amount" ? 0 : Math.max(0, Math.min(1, normalizePercentRate(payload.ratePct)));
  const fixedAmount =
    calcBasis === "fixed_amount" ? round2(Math.max(0, Math.min(10_000_000, toNum(payload.fixedAmount, 0)))) : 0;

  const paymentTrigger = String(payload.paymentTrigger || clientConfig.defaultPaymentTrigger).trim();
  if (!VALID_PAYMENT_TRIGGERS.has(paymentTrigger)) {
    throw Object.assign(new Error("Invalid paymentTrigger."), { statusCode: 400 });
  }
  const spreadMonths = Math.max(
    1,
    Math.min(
      120,
      Math.trunc(
        toNum(
          payload.spreadMonths,
          paymentTrigger === "monthly_spread" ? clientConfig.defaultSpreadMonths : 1
        )
      )
    )
  );
  const spreadAnchor = VALID_SPREAD_ANCHORS.has(String(payload.spreadAnchor || "").trim())
    ? String(payload.spreadAnchor).trim()
    : paymentTrigger === "monthly_spread"
      ? clientConfig.defaultSpreadAnchor || "confirmation"
      : "confirmation";

  const retainerDurationMode = VALID_RETAINER_DURATION_MODES.has(String(payload.retainerDurationMode || "").trim())
    ? String(payload.retainerDurationMode).trim()
    : clientConfig.defaultRetainerDurationMode || "ongoing";
  const retainerDurationMonths =
    retainerDurationMode === "first_x_months"
      ? Math.max(
          1,
          Math.min(
            120,
            Math.trunc(toNum(payload.retainerDurationMonths, clientConfig.defaultRetainerDurationMonths || 12))
          )
        )
      : null;

  const timingOverrideMode = VALID_TIMING_OVERRIDE_MODES.has(String(payload.timingOverrideMode || "").trim())
    ? String(payload.timingOverrideMode).trim()
    : "inherit";
  const timingCutoffDay =
    timingOverrideMode === "cutoff_day" && payload.timingCutoffDay != null
      ? Math.max(1, Math.min(31, Math.trunc(toNum(payload.timingCutoffDay, clientConfig.employeePayrollCutoffDay))))
      : null;
  const timingLagDays =
    timingOverrideMode === "days_after_trigger" && payload.timingLagDays != null
      ? Math.max(0, Math.min(365, Math.trunc(toNum(payload.timingLagDays, 0))))
      : null;

  const customSchedule = Array.isArray(payload.customSchedule)
    ? payload.customSchedule.slice(0, 48).map((m) => ({
        label: sanitizeJsonStringField(m?.label || ""),
        sharePct: m?.sharePct !== undefined && m?.sharePct !== "" ? toNum(m.sharePct, 0) : undefined,
        fixedAmount: m?.fixedAmount !== undefined && m?.fixedAmount !== "" ? round2(toNum(m.fixedAmount, 0)) : undefined,
        targetYm: ISO_YM_RE.test(String(m?.targetYm || "").trim()) ? String(m.targetYm).trim() : "",
        paymentDate: toIsoYmdFromAny(m?.paymentDate, ""),
      }))
    : [];

  const existingAgreement =
    commissionId
      ? (
          await supabase
            .from("pulse_job_commissions")
            .select("id, source, crm_locked")
            .eq("client_id", clientId)
            .eq("id", commissionId)
            .maybeSingle()
        )?.data || null
      : null;

  const resolvedCrmLocked =
    payload.crmLocked !== undefined
      ? Boolean(payload.crmLocked)
      : existingAgreement && existingAgreement.source && existingAgreement.source !== "manual"
        ? true
        : Boolean(existingAgreement?.crm_locked);

  const rowPayload = {
    client_id: clientId,
    client_name: clientName || tenantKeyInfo?.client_name || "",
    job_id: jobId,
    retainer_series_id: retainerSeriesId,
    tab_type: resolvedTabType,
    payee_type: payeeType,
    employee_id: employeeId,
    outgoing_item_id: outgoingItemId,
    payee_display_name: payeeDisplayName,
    calc_basis: calcBasis,
    rate_pct: ratePct,
    fixed_amount: fixedAmount,
    payment_trigger: paymentTrigger,
    spread_months: spreadMonths,
    spread_anchor: spreadAnchor,
    retainer_duration_mode: retainerDurationMode,
    retainer_duration_months: retainerDurationMonths,
    timing_override_mode: timingOverrideMode,
    timing_cutoff_day: timingCutoffDay,
    timing_lag_days: timingLagDays,
    custom_schedule: customSchedule,
    notes: sanitizeJsonStringField(payload.notes || "").slice(0, 500),
    crm_locked: resolvedCrmLocked,
    ...(commissionId ? {} : { source: "manual", created_by: String(userEmail || "").trim() }),
  };

  let savedId = commissionId;
  if (commissionId) {
    const { data: updated, error: updErr } = await supabase
      .from("pulse_job_commissions")
      .update(rowPayload)
      .eq("client_id", clientId)
      .eq("id", commissionId)
      .select("id")
      .maybeSingle();
    if (updErr) throw new Error(`Failed updating commission agreement: ${updErr.message}`);
    if (!updated) throw Object.assign(new Error("Commission agreement not found."), { statusCode: 404 });
  } else {
    const { data: inserted, error: insErr } = await supabase
      .from("pulse_job_commissions")
      .insert(rowPayload)
      .select("id")
      .single();
    if (insErr) throw new Error(`Failed creating commission agreement: ${insErr.message}`);
    savedId = inserted.id;
  }

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return {
    success: true,
    commissionId: savedId,
    syncRes,
  };
}

export async function deleteClientJobCommission({ clientId, clientName = "", commissionId, supabase: supabaseOverride = null } = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !commissionId || !UUID_RE.test(String(commissionId))) {
    throw Object.assign(new Error("Valid clientId and commissionId UUIDs are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const { data: existingInsts } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_commission_instalments")
      .select("id")
      .eq("client_id", clientId)
      .eq("commission_id", commissionId)
  );
  const instIds = (existingInsts || []).map((i) => i.id).filter(Boolean);
  if (instIds.length > 0) {
    await supabase
      .from("pulse_contractor_entries")
      .delete()
      .eq("client_id", clientId)
      .in("commission_instalment_id", instIds);
  }

  const { error: delErr } = await supabase
    .from("pulse_job_commissions")
    .delete()
    .eq("client_id", clientId)
    .eq("id", commissionId);
  if (delErr) throw new Error(`Failed deleting commission agreement: ${delErr.message}`);

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, deletedId: commissionId, syncRes };
}

async function applyPayrollImportCommissionSplitForMonth_({
  supabase,
  clientId,
  clientName = "",
  payrollSplitMonthYm = "",
  markedPaidIds = [],
}) {
  const ym = String(payrollSplitMonthYm || "").trim();
  if (!ISO_YM_RE.test(ym) || !Array.isArray(markedPaidIds) || markedPaidIds.length === 0) {
    return { splitCount: 0, splitEmployees: [] };
  }

  const [tenantKeyInfo, ymLookups, empRes, agrRes, instRes] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    loadClientYmLookups_({ clientId, clientName }, supabase).catch(() => null),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    supabase.from("pulse_job_commissions").select("*").eq("client_id", clientId).eq("payee_type", "employee"),
    supabase
      .from("pulse_job_commission_instalments")
      .select("*")
      .eq("client_id", clientId)
      .in("id", markedPaidIds),
  ]);

  const employees = empRes.data || [];
  const agreementsById = new Map((agrRes.data || []).map((a) => [a.id, a]));
  const paidInsts = instRes.data || [];
  const empById = new Map(employees.filter((e) => !isSystemCommissionEmployeeRow(e)).map((e) => [e.id, e]));
  const fyCalendar = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const salLookup = ymLookups?.Salaries || { colToKey: new Map(), keyToCol: new Map(), baseYmToCol: new Map() };
  const startColIdx = salLookup?.baseYmToCol?.get(ym);
  const ukTaxYearCode = fyCalendar?.monthByYm?.get(ym)?.ukTaxYearCode || "";

  const groupedByEmp = new Map();
  for (const inst of paidInsts) {
    if (!inst || inst.status !== "paid") continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "employee" || !agr.employee_id) continue;
    const targetPaidYm = ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
      ? String(inst.paid_month_ym).trim()
      : String(inst.scheduled_ym || "").trim();
    if (targetPaidYm !== ym) continue;
    if (!groupedByEmp.has(agr.employee_id)) groupedByEmp.set(agr.employee_id, []);
    groupedByEmp.get(agr.employee_id).push(inst);
  }

  if (groupedByEmp.size === 0) return { splitCount: 0, splitEmployees: [] };

  const bucketAdd7 = {
    delivery: [0, 0, 0, 0, 0, 0, 0],
    non_delivery: [0, 0, 0, 0, 0, 0, 0],
  };
  const bucketLines = { delivery: [], non_delivery: [] };
  const splitEmployees = [];
  let splitCount = 0;

  for (const [empId, instList] of groupedByEmp.entries()) {
    const emp = empById.get(empId);
    if (!emp) continue;
    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
    const forecastMap = isEmployeeForecastOverrideMap(rawScalars);
    if (forecastMap[ym]) continue;

    const splitMap = readPayrollSplitByYmMap(rawScalars);
    const prevSplit = splitMap[ym] || { instalmentIds: [], delta7: [0, 0, 0, 0, 0, 0, 0] };
    const alreadySplitSet = new Set(prevSplit.instalmentIds || []);
    const newInsts = instList.filter((i) => !alreadySplitSet.has(i.id));
    if (newInsts.length === 0) continue;

    const splitGrossAmt = round2(newInsts.reduce((s, i) => s + Math.max(0, toNum(i.effective_amount, 0)), 0));
    if (splitGrossAmt <= 0) continue;

    const monthlyYmOverrides =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? { ...emp.monthly_ym_overrides } : {};
    const colOverrides =
      emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? { ...emp.monthly_overrides } : {};

    const curVals7 = SALARIES_SUBCOL_KEYS.map((sub, k) => {
      const ymV = monthlyYmOverrides[`${ym}:${sub}`];
      if (ymV !== undefined && ymV !== null && String(ymV).trim() !== "") return round2(toNum(ymV, 0));
      if (Number.isInteger(startColIdx)) return round2(toNum(colOverrides[String(startColIdx + k)], 0));
      return 0;
    });
    const actualSalary = curVals7[0];
    if (actualSalary < splitGrossAmt - 0.01) continue;

    const effSplitGross = round2(Math.min(actualSalary, splitGrossAmt));
    const baseSalaryAfterSplit = round2(Math.max(0, actualSalary - effSplitGross));
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

    const fullTax = computePayrollTaxesForMonthlySalary(
      actualSalary,
      { hasStudentLoan, hasPension },
      tenantKeyInfo?.payroll_tax_tables || {},
      ukTaxYearCode
    );
    const baseTax = computePayrollTaxesForMonthlySalary(
      baseSalaryAfterSplit,
      { hasStudentLoan, hasPension },
      tenantKeyInfo?.payroll_tax_tables || {},
      ukTaxYearCode
    );

    const delta7 = SALARIES_SUBCOL_KEYS.map((sub, k) => {
      if (k === 0) return effSplitGross;
      const marg = round2(Math.max(0, round2(fullTax[sub] || 0) - round2(baseTax[sub] || 0)));
      return round2(Math.min(curVals7[k], marg));
    });

    for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
      const nextV = round2(Math.max(0, curVals7[k] - delta7[k]));
      monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = nextV;
      if (Number.isInteger(startColIdx) && startColIdx >= 11) {
        colOverrides[String(startColIdx + k)] = nextV;
      }
    }

    const mergedSplitIds = [...new Set([...(prevSplit.instalmentIds || []), ...newInsts.map((i) => i.id)])];
    const nextSplitDelta7 = delta7.map((d, idx) => round2((prevSplit.delta7?.[idx] || 0) + d));
    splitMap[ym] = {
      instalmentIds: mergedSplitIds,
      delta7: nextSplitDelta7,
      updatedAt: new Date().toISOString(),
    };
    rawScalars._payrollCommissionSplitByYm = splitMap;

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(colOverrides, salLookup);
    const nextMonthlyYmOverrides = { ...mergedSemFromCols, ...monthlyYmOverrides };
    const nextMonthlyOverrides = {
      ...colOverrides,
      ...convertSalariesSemanticMapToColMap(nextMonthlyYmOverrides, salLookup),
    };

    const { error: empUpdErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextMonthlyYmOverrides,
        monthly_overrides: nextMonthlyOverrides,
        raw_scalars: rawScalars,
      })
      .eq("client_id", clientId)
      .eq("id", emp.id);
    if (empUpdErr) throw new Error(`Failed splitting paid commission from ${emp.employee_name}: ${empUpdErr.message}`);

    const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
    if (delFrac >= 0.9999) {
      for (let i = 0; i < 7; i++) bucketAdd7.delivery[i] = round2(bucketAdd7.delivery[i] + delta7[i]);
      bucketLines.delivery.push(`  - ${emp.employee_name}: £${delta7[0].toFixed(2)} (split from payroll)`);
    } else if (delFrac <= 0.0001) {
      for (let i = 0; i < 7; i++) bucketAdd7.non_delivery[i] = round2(bucketAdd7.non_delivery[i] + delta7[i]);
      bucketLines.non_delivery.push(`  - ${emp.employee_name}: £${delta7[0].toFixed(2)} (split from payroll)`);
    } else {
      const del7 = delta7.map((v) => round2(v * delFrac));
      const nonDel7 = delta7.map((v, idx) => round2(v - del7[idx]));
      for (let i = 0; i < 7; i++) {
        bucketAdd7.delivery[i] = round2(bucketAdd7.delivery[i] + del7[i]);
        bucketAdd7.non_delivery[i] = round2(bucketAdd7.non_delivery[i] + nonDel7[i]);
      }
      bucketLines.delivery.push(`  - ${emp.employee_name} (${Math.round(delFrac * 100)}% delivery): £${del7[0].toFixed(2)}`);
      bucketLines.non_delivery.push(`  - ${emp.employee_name} (${Math.round((1 - delFrac) * 100)}% non-delivery): £${nonDel7[0].toFixed(2)}`);
    }

    splitCount += newInsts.length;
    splitEmployees.push({ employeeId: emp.id, employeeName: emp.employee_name, splitGross: effSplitGross });
  }

  if (splitCount === 0) return { splitCount: 0, splitEmployees: [] };

  const systemRows = employees.filter((e) => e?.id && isSystemCommissionEmployeeRow(e));
  for (const bucketKey of ["delivery", "non_delivery"]) {
    const addVec = bucketAdd7[bucketKey];
    if (addVec[0] <= 0) continue;

    let sysRow = systemRows.find((sr) => getSystemCommissionBucket(sr) === bucketKey) || null;
    if (!sysRow) {
      const sbCtx = { clientId, clientName };
      const allocatedRow = await allocateFreeRowNumForSupabase_({
        supabase,
        sbCtx,
        clientId,
        tabType: "salaries",
        tableName: "pulse_employees",
        minRow: 4,
        maxRow: 53,
        existingRows: employees,
      });
      const rowName = bucketKey === "delivery" ? SYSTEM_COMM_ROW_DELIVERY_NAME : SYSTEM_COMM_ROW_NONDELIVERY_NAME;
      const fyStart = tenantKeyInfo?.fy_start_date ? String(tenantKeyInfo.fy_start_date).trim() : "";
      const maxSort = employees.reduce((m, e) => Math.max(m, Number(e?.sort_order) || 0), 0);
      const { data: insertedSys, error: insSysErr } = await supabase
        .from("pulse_employees")
        .insert({
          client_id: clientId,
          client_name: clientName || tenantKeyInfo?.client_name || "",
          sort_order: allocatedRow !== null ? Math.max(0, allocatedRow - 4) : maxSort + 1,
          sheet_row_num: allocatedRow,
          employee_name: rowName,
          role_title: "Auto-calculated commissions",
          fte_salary: 0,
          fte: 0,
          start_date: fyStart,
          end_date: "",
          delivery_pct: bucketKey === "delivery" ? 1 : 0,
          student_loan_plan: "No",
          pension_pct: "No",
          monthly_overrides: {},
          monthly_forecasts: {},
          monthly_effective: {},
          monthly_ym_overrides: {},
          monthly_ym_forecasts: {},
          monthly_ym_effective: {},
          raw_scalars: {
            "0": rowName,
            "1": "Auto-calculated commissions",
            "2": 0,
            "3": 0,
            "4": fyStart,
            "6": bucketKey === "delivery" ? "100%" : "0%",
            "7": "No",
            "8": "No",
            _isSystemCommissionRow: true,
            _commissionDeliveryBucket: bucketKey,
          },
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        })
        .select("*")
        .single();
      if (insSysErr) throw new Error(`Failed creating commission row for payroll split: ${insSysErr.message}`);
      sysRow = insertedSys;
      employees.push(sysRow);
    }

    const sysRaw = sysRow.raw_scalars && typeof sysRow.raw_scalars === "object" ? { ...sysRow.raw_scalars } : {};
    const sysActualMap = readCommissionActualByYmMap(sysRaw);
    const sysForecastMap = isEmployeeForecastOverrideMap(sysRaw);
    const sysYmOverrides =
      sysRow.monthly_ym_overrides && typeof sysRow.monthly_ym_overrides === "object"
        ? { ...sysRow.monthly_ym_overrides }
        : {};
    const sysColOverrides =
      sysRow.monthly_overrides && typeof sysRow.monthly_overrides === "object" ? { ...sysRow.monthly_overrides } : {};
    const sysFieldNotes = sysRow.field_notes && typeof sysRow.field_notes === "object" ? { ...sysRow.field_notes } : {};
    const sysCellNotes = sysRow.cell_notes && typeof sysRow.cell_notes === "object" ? { ...sysRow.cell_notes } : {};

    const prevWasActual = Boolean(sysActualMap[ym]);
    for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
      const subKey = SALARIES_SUBCOL_KEYS[k];
      const existingActual = prevWasActual ? round2(toNum(sysYmOverrides[`${ym}:${subKey}`], 0)) : 0;
      const nextVal = round2(existingActual + addVec[k]);
      sysYmOverrides[`${ym}:${subKey}`] = nextVal;
      if (Number.isInteger(startColIdx) && startColIdx >= 11) {
        sysColOverrides[String(startColIdx + k)] = nextVal;
      }
    }

    delete sysForecastMap[ym];
    if (Object.keys(sysForecastMap).length > 0) sysRaw._forecastOverrideMonths = sysForecastMap;
    else delete sysRaw._forecastOverrideMonths;

    sysActualMap[ym] = { settledAt: new Date().toISOString(), amount: round2(sysYmOverrides[`${ym}:salary`]) };
    sysRaw._actualCommissionByYm = sysActualMap;

    const noteText = `${COMMISSION_NOTE_MARKER} Actual paid commissions (£${round2(sysYmOverrides[`${ym}:salary`]).toFixed(2)}):\n${bucketLines[bucketKey].join("\n")}`.slice(0, 3500);
    const nextNote = appendAutoCommissionSalaryNote(sysFieldNotes[`ym:${ym}:salary`], noteText);
    sysFieldNotes[`ym:${ym}:salary`] = nextNote;
    if (Number.isInteger(startColIdx) && startColIdx >= 11) {
      sysCellNotes[String(startColIdx)] = nextNote;
    }

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(sysColOverrides, salLookup);
    const nextSysYmOverrides = { ...mergedSemFromCols, ...sysYmOverrides };
    const nextSysColOverrides = {
      ...sysColOverrides,
      ...convertSalariesSemanticMapToColMap(nextSysYmOverrides, salLookup),
    };

    const { error: sysUpdErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextSysYmOverrides,
        monthly_overrides: nextSysColOverrides,
        raw_scalars: sysRaw,
        field_notes: sysFieldNotes,
        cell_notes: sysCellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", sysRow.id);
    if (sysUpdErr) throw new Error(`Failed saving split commissions onto system row: ${sysUpdErr.message}`);
  }

  return { splitCount, splitEmployees };
}

export async function overrideClientCommissionInstalments({
  clientId,
  clientName = "",
  overrides = [],
  payrollSplitMonthYm = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  if (!Array.isArray(overrides) || overrides.length === 0 || overrides.length > 100) {
    throw Object.assign(new Error("Between 1 and 100 instalment updates are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const VALID_STATUSES = new Set(["pipeline", "scheduled", "payable", "invoiced", "paid", "cancelled"]);
  const markedPaidIds = [];

  for (const ov of overrides) {
    const instId = ov?.id && UUID_RE.test(String(ov.id)) ? String(ov.id) : null;
    if (!instId) throw Object.assign(new Error("Valid instalment id UUID is required."), { statusCode: 400 });

    const patch = {};
    if (ov.resetOverride === true) {
      patch.is_manual_override = false;
      patch.override_ym = "";
      patch.override_payment_date = "";
      patch.override_amount = null;
    } else {
      if (ov.overrideYm !== undefined) {
        const cleanYm = String(ov.overrideYm || "").trim();
        if (cleanYm && !ISO_YM_RE.test(cleanYm)) {
          throw Object.assign(new Error("overrideYm must be YYYY-MM."), { statusCode: 400 });
        }
        patch.override_ym = cleanYm;
        if (cleanYm) {
          patch.scheduled_ym = cleanYm;
          patch.payment_date = getMonthEndYmd(cleanYm);
        }
        patch.is_manual_override = true;
      }
      if (ov.overridePaymentDate !== undefined) {
        const cleanDate = toIsoYmdFromAny(ov.overridePaymentDate, "");
        patch.override_payment_date = cleanDate;
        if (cleanDate) patch.payment_date = cleanDate;
        patch.is_manual_override = true;
      }
      if (ov.overrideAmount !== undefined) {
        patch.override_amount =
          ov.overrideAmount === null || ov.overrideAmount === ""
            ? null
            : round2(Math.max(0, toNum(ov.overrideAmount, 0)));
        patch.is_manual_override = true;
      }
      if (ov.status !== undefined) {
        const st = String(ov.status || "").trim().toLowerCase();
        if (!VALID_STATUSES.has(st)) {
          throw Object.assign(new Error(`Invalid instalment status: ${st}`), { statusCode: 400 });
        }
        patch.status = st;
        if (st === "paid") {
          patch.paid_date = toIsoYmdFromAny(ov.paidDate, getTodayLondonYmd());
          patch.paid_month_ym = ISO_YM_RE.test(String(ov.paidMonthYm || "")) ? ov.paidMonthYm : patch.paid_date.slice(0, 7);
          markedPaidIds.push(instId);
        }
      }
    }

    if (Object.keys(patch).length > 0) {
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(patch)
        .eq("client_id", clientId)
        .eq("id", instId);
      if (updErr) throw new Error(`Failed updating commission instalment: ${updErr.message}`);
    }
  }

  let payrollSplit = null;
  if (ISO_YM_RE.test(String(payrollSplitMonthYm || "").trim()) && markedPaidIds.length > 0) {
    payrollSplit = await applyPayrollImportCommissionSplitForMonth_({
      supabase,
      clientId,
      clientName,
      payrollSplitMonthYm: String(payrollSplitMonthYm).trim(),
      markedPaidIds,
    });
  }

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, updatedCount: overrides.length, payrollSplit, syncRes };
}

export async function saveClientCommissionsSettings({
  clientId,
  clientName = "",
  settings = {},
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const existingTki = await loadTenantKeyInfo(clientId, { supabase });
  if (!existingTki) throw Object.assign(new Error("Tenant settings not found."), { statusCode: 404 });

  const existingCommSettings =
    existingTki.key_info_extra?.commissions && typeof existingTki.key_info_extra.commissions === "object"
      ? existingTki.key_info_extra.commissions
      : {};
  const normalized = normalizeClientCommissionsConfig({
    ...existingCommSettings,
    ...(settings && typeof settings === "object" ? settings : {}),
  });
  const nextExtra = {
    ...(existingTki.key_info_extra && typeof existingTki.key_info_extra === "object" ? existingTki.key_info_extra : {}),
    commissions: normalized,
  };
  const nextPortalFlags = {
    ...(existingTki.portal_feature_flags && typeof existingTki.portal_feature_flags === "object"
      ? existingTki.portal_feature_flags
      : {}),
    commissions:
      normalized.portalMenuVisible === "yes" || normalized.portalMenuVisible === "true"
        ? "Yes"
        : normalized.portalMenuVisible === "no" || normalized.portalMenuVisible === "false"
          ? "No"
          : "Auto",
  };

  await upsertTenantKeyInfo(
    {
      clientId,
      clientName: clientName || existingTki.client_name || "",
    },
    {
      key_info_extra: nextExtra,
      portal_feature_flags: nextPortalFlags,
    },
    { supabase }
  );

  const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => null);
  clearPortalFeatureFlagsMemoryCache(clientId);
  if (sbCtx?.clientSheetId) clearPortalFeatureFlagsMemoryCache(sbCtx.clientSheetId);

  await reconcileClientCrmCommissions({
    clientId,
    clientName: clientName || existingTki.client_name || "",
    supabase,
  }).catch(() => null);
  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, settings: normalized, syncRes };
}

export async function upsertClientCommissionPayeeAlias({
  clientId,
  clientName = "",
  aliasRaw,
  payeeType,
  employeeId = null,
  outgoingItemId = null,
  expenseItemId = null,
  externalPayeeName = "",
  costType = "",
  newContractorName = "",
  newContractorVat = "No",
  newContractorDeliveryPct = null,
  newContractorCategory = "",
  userEmail = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const cleanRaw = sanitizeJsonStringField(aliasRaw || "").slice(0, 160);
  const aliasNorm = normalizePayeeAliasKey(cleanRaw);
  if (!aliasNorm) throw Object.assign(new Error("Alias name is required."), { statusCode: 400 });

  const cleanType = String(payeeType || "").trim().toLowerCase();
  if (cleanType !== "employee" && cleanType !== "contractor") {
    throw Object.assign(new Error("payeeType must be employee or contractor."), { statusCode: 400 });
  }
  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);

  let empId = cleanType === "employee" && UUID_RE.test(String(employeeId || "")) ? String(employeeId) : null;
  let outId = cleanType === "contractor" && UUID_RE.test(String(outgoingItemId || "")) ? String(outgoingItemId) : null;
  const prefExpId = cleanType === "contractor" && UUID_RE.test(String(expenseItemId || "")) ? String(expenseItemId) : null;
  let resolvedDisplayName = sanitizeJsonStringField(externalPayeeName || newContractorName || cleanRaw).slice(0, 160);

  if (cleanType === "employee") {
    if (!empId) {
      throw Object.assign(new Error("Valid target employeeId is required."), { statusCode: 400 });
    }
    const { data: empRow, error: empErr } = await supabase
      .from("pulse_employees")
      .select("id, employee_name, raw_scalars")
      .eq("client_id", clientId)
      .eq("id", empId)
      .maybeSingle();
    if (empErr || !empRow || isSystemCommissionEmployeeRow(empRow)) {
      throw Object.assign(new Error("Selected employee was not found."), { statusCode: 404 });
    }
    resolvedDisplayName = String(empRow.employee_name || cleanRaw).trim();
  } else {
    const requestedDelFrac =
      newContractorDeliveryPct !== null && newContractorDeliveryPct !== undefined
        ? toNum(newContractorDeliveryPct, clientConfig.defaultPayeeDeliveryPct)
        : clientConfig.defaultPayeeDeliveryPct;
    const resolvedCostType =
      String(costType || "").trim().toLowerCase() === "non_delivery" || requestedDelFrac < 0.5
        ? "non_delivery"
        : "delivery";
    const resolvedVat = String(newContractorVat || "No").trim() || "No";

    if (outId) {
      const { data: outRow, error: outErr } = await supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, vat_applicable, delivery_pct")
        .eq("client_id", clientId)
        .eq("id", outId)
        .maybeSingle();
      if (outErr || !outRow || (outRow.section !== "expense" && outRow.section !== "contractor")) {
        throw Object.assign(new Error("Selected cost category or payee was not found."), { statusCode: 404 });
      }
      if (outRow.section === "expense") {
        resolvedDisplayName = sanitizeJsonStringField(externalPayeeName || newContractorName || cleanRaw).slice(0, 160);
      } else {
        resolvedDisplayName = sanitizeJsonStringField(externalPayeeName || newContractorName || outRow.name || cleanRaw).slice(0, 160);
        const targetExp = await ensureCommissionExpenseRow_({
          supabase,
          clientId,
          clientName,
          costType: toNum(outRow.delivery_pct, 1) >= 0.5 ? "delivery" : "non_delivery",
          preferredItemId: prefExpId,
          clientConfig,
          vatFlag: outRow.vat_applicable || resolvedVat,
        });
        outId = targetExp.id;
      }
    } else if (resolvedDisplayName) {
      const targetExp = await ensureCommissionExpenseRow_({
        supabase,
        clientId,
        clientName,
        costType: resolvedCostType,
        preferredItemId: prefExpId,
        clientConfig: newContractorCategory ? { ...clientConfig, defaultExpenseCategory: newContractorCategory } : clientConfig,
        vatFlag: resolvedVat,
      });
      outId = targetExp.id;
    } else {
      throw Object.assign(new Error("Valid target external payee name or cost category is required."), { statusCode: 400 });
    }

    await registerExternalPayeeInConfig_({
      supabase,
      clientId,
      clientName,
      payeeName: resolvedDisplayName,
      vatFlag: resolvedVat,
      defaultCostType: resolvedCostType,
      aliasNorm,
      ...(resolvedCostType === "delivery"
        ? { deliveryExpenseItemId: outId }
        : { nonDeliveryExpenseItemId: outId }),
    }).catch(() => {});
  }

  const { data: saved, error: upErr } = await supabase
    .from("pulse_commission_payee_aliases")
    .upsert(
      {
        client_id: clientId,
        client_name: clientName || "",
        alias_normalized: aliasNorm,
        alias_raw: cleanRaw,
        payee_type: cleanType,
        employee_id: empId,
        outgoing_item_id: outId,
        created_by: String(userEmail || "").trim(),
      },
      { onConflict: "client_id,alias_normalized" }
    )
    .select("*")
    .single();
  if (upErr) throw new Error(`Failed saving payee alias: ${upErr.message}`);

  // Backfill any unlinked commission agreements matching this alias
  const { data: unlinkedRows } = await supabase
    .from("pulse_job_commissions")
    .select("id, payee_display_name, crm_raw_payee")
    .eq("client_id", clientId)
    .eq("payee_type", "unlinked");

  const matchedIds = (unlinkedRows || [])
    .filter((row) => {
      const cand1 = normalizePayeeAliasKey(row.crm_raw_payee || row.payee_display_name);
      const cand2 = normalizePayeeAliasKey(extractCrmCommissionPayeeName(row.crm_raw_payee || row.payee_display_name));
      return cand1 === aliasNorm || (cand2 && cand2 === aliasNorm);
    })
    .map((row) => row.id)
    .filter(Boolean);

  let syncRes = null;
  if (matchedIds.length > 0) {
    const { error: relinkErr } = await supabase
      .from("pulse_job_commissions")
      .update({
        payee_type: cleanType,
        employee_id: empId,
        outgoing_item_id: outId,
        payee_display_name: resolvedDisplayName,
      })
      .eq("client_id", clientId)
      .in("id", matchedIds);
    if (relinkErr) throw new Error(`Failed re-linking unlinked commission agreements: ${relinkErr.message}`);
    syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  }
  if (
    clientConfig.enabled &&
    (clientConfig.crmFieldMappings?.commissionPayee || clientConfig.crmFieldMappings?.commissionRateOrAmount)
  ) {
    const recRes = await reconcileClientCrmCommissions({ clientId, clientName, supabase }).catch(() => null);
    if (!syncRes && recRes && (recRes.createdCount > 0 || recRes.updatedCount > 0 || recRes.linkedCount > 0)) {
      syncRes = recRes;
    }
  }

  return {
    success: true,
    alias: saved,
    aliasNormalized: aliasNorm,
    relinkedAgreementCount: matchedIds.length,
    resolvedPayeeName: resolvedDisplayName,
    outgoingItemId: outId,
    syncRes,
  };
}

export async function deleteClientCommissionPayeeAlias({ clientId, aliasId, supabase: supabaseOverride = null } = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !aliasId || !UUID_RE.test(String(aliasId))) {
    throw Object.assign(new Error("Valid clientId and aliasId UUIDs are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }
  const { error: delErr } = await supabase
    .from("pulse_commission_payee_aliases")
    .delete()
    .eq("client_id", clientId)
    .eq("id", aliasId);
  if (delErr) throw new Error(`Failed deleting payee alias: ${delErr.message}`);
  return { success: true, deletedId: aliasId };
}

// ============================================================================
// CACHE-SAFE REDACTION (RULE 13 & RULE 15)
// ============================================================================

/**
 * Clones `payload` before applying role-based redaction:
 *   - `Senior (Restricted)`: strips all agreements, instalments, payees, rates,
 *     and aliases; preserves ONLY aggregate `jobTotalsByJobId` (`totalUnweightedCommission`,
 *     `totalEffectiveCommission`).
 *   - Non-admin users: passes text fields through `sanitizeSpreadsheetTerms()`.
 */
export function redactCommissionsPayloadForUser(payload, sessionUser) {
  if (!payload || typeof payload !== "object") return payload;
  const cloned = structuredClone(payload);
  const isAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canViewDetails = canViewSalariesAndDividends(sessionUser);

  if (!canViewDetails) {
    const pickTotals = (mapObj) => {
      const clean = {};
      for (const [k, tot] of Object.entries(mapObj || {})) {
        if (!isPrototypeSafeKey(k) || !tot) continue;
        clean[k] = {
          totalUnweightedCommission: round2(toNum(tot.totalUnweightedCommission, 0)),
          totalEffectiveCommission: round2(toNum(tot.totalEffectiveCommission, 0)),
        };
      }
      return clean;
    };
    return {
      schemaReady: Boolean(cloned.schemaReady),
      restricted: true,
      jobTotalsByJobId: pickTotals(cloned.jobTotalsByJobId),
      seriesTotalsBySeriesId: pickTotals(cloned.seriesTotalsBySeriesId),
    };
  }

  if (isAdmin) return cloned;

  if (cloned.settings && typeof cloned.settings === "object") {
    if (cloned.settings.defaultContractorCategory) {
      cloned.settings.defaultContractorCategory = sanitizeSpreadsheetTerms(cloned.settings.defaultContractorCategory);
    }
    if (cloned.settings.defaultExpenseCategory) {
      cloned.settings.defaultExpenseCategory = sanitizeSpreadsheetTerms(cloned.settings.defaultExpenseCategory);
    }
    if (Array.isArray(cloned.settings.externalPayees)) {
      cloned.settings.externalPayees = cloned.settings.externalPayees.map((ep) => ({
        ...ep,
        name: sanitizeSpreadsheetTerms(ep.name || ""),
      }));
    }
    if (Array.isArray(cloned.settings.leadSourceRules)) {
      cloned.settings.leadSourceRules = cloned.settings.leadSourceRules.map((r) => ({
        ...r,
        leadSource: sanitizeSpreadsheetTerms(r.leadSource || ""),
        payeeDisplayName: sanitizeSpreadsheetTerms(r.payeeDisplayName || ""),
      }));
    }
  }
  if (Array.isArray(cloned.expenseCategories)) {
    cloned.expenseCategories = cloned.expenseCategories.map((c) => ({
      ...c,
      name: sanitizeSpreadsheetTerms(c.name || ""),
    }));
  }
  if (Array.isArray(cloned.externalPayees)) {
    cloned.externalPayees = cloned.externalPayees.map((ep) => ({
      ...ep,
      name: sanitizeSpreadsheetTerms(ep.name || ""),
    }));
  }
  if (Array.isArray(cloned.discoveredCrmPayees)) {
    cloned.discoveredCrmPayees = cloned.discoveredCrmPayees.map((p) => ({
      ...p,
      name: sanitizeSpreadsheetTerms(p.name || ""),
      resolvedPayeeName: sanitizeSpreadsheetTerms(p.resolvedPayeeName || ""),
    }));
  }
  if (Array.isArray(cloned.availableLeadSources)) {
    cloned.availableLeadSources = cloned.availableLeadSources.map((s) => sanitizeSpreadsheetTerms(s || ""));
  }
  if (Array.isArray(cloned.deals)) {
    cloned.deals = cloned.deals.map((d) => ({
      ...d,
      customerName: sanitizeSpreadsheetTerms(d.customerName || ""),
      jobName: sanitizeSpreadsheetTerms(d.jobName || ""),
    }));
  }
  if (Array.isArray(cloned.agreements)) {
    cloned.agreements = cloned.agreements.map((a) => ({
      ...a,
      payeeDisplayName: sanitizeSpreadsheetTerms(a.payeeDisplayName || ""),
      expenseCategoryName: sanitizeSpreadsheetTerms(a.expenseCategoryName || ""),
      crmRawPayee: sanitizeSpreadsheetTerms(a.crmRawPayee || ""),
      crmRawTerms: sanitizeSpreadsheetTerms(a.crmRawTerms || ""),
      notes: sanitizeSpreadsheetTerms(a.notes || ""),
    }));
  }
  if (Array.isArray(cloned.instalments)) {
    cloned.instalments = cloned.instalments.map((inst) => ({
      ...inst,
      payeeDisplayName: sanitizeSpreadsheetTerms(inst.payeeDisplayName || ""),
      expenseCategoryName: sanitizeSpreadsheetTerms(inst.expenseCategoryName || ""),
      description: sanitizeSpreadsheetTerms(inst.description || ""),
    }));
  }
  return cloned;
}


// ============================================================================
// STAGE 3 AUTOMATOR & EOM RECONCILIATION ENTRYPOINTS
// ============================================================================

const STAGE3_MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatYmShortLabel(ym) {
  if (!ISO_YM_RE.test(String(ym || "").trim())) return String(ym || "");
  const [y, m] = String(ym).trim().split("-").map(Number);
  return `${STAGE3_MONTH_SHORT[(m - 1) % 12] || m} ${y}`;
}

function formatGbpSimple(amount) {
  const n = round2(toNum(amount, 0));
  return `£${n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Reconciles invoice payment / issuance triggers across all commissions for a client.
 * Called automatically at the end of `pureInvoiceAutomatorService` runs (`dryRun` safe).
 * Detects `scheduled`/`pipeline` -> `payable` transitions (and payout month shifts due to
 * updated invoice / payment dates + cutoff/lag rules) and persists updated instalments &
 * downstream Salaries / Outgoings projections when `!dryRun`.
 */
export async function reconcileClientInvoiceCommissionTriggers({
  clientId,
  clientName = "",
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { ok: true, skipped: true, reason: "invalid_client", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) {
    return { ok: true, skipped: true, reason: "supabase_unavailable", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("*")
    .eq("client_id", clientId)
    .order("sort_order", { ascending: true });
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) {
      return { ok: true, skipped: true, reason: "schema_not_ready", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
    }
    throw new Error(`Failed loading commission agreements for invoice trigger check: ${agrErr.message}`);
  }
  const agreements = agrRows || [];
  if (agreements.length === 0) {
    return { ok: true, skipped: true, reason: "no_commissions", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const [
    tenantKeyInfo,
    jobsRes,
    invoicesRes,
    seriesRes,
    periodsRes,
    accInvRes,
    instRes,
    empRes,
    outgRes,
  ] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    fetchAllPagedRows(() => supabase.from("pulse_jobs").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() => supabase.from("pulse_job_invoices").select("*").eq("client_id", clientId)),
    supabase.from("pulse_retainer_series").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() => supabase.from("pulse_retainer_periods").select("*").eq("client_id", clientId)),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        .select("id, status, total, amount_due, amount_paid, issue_date, due_date, fully_paid_date")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    supabase.from("pulse_employees").select("id, employee_name").eq("client_id", clientId),
    supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId),
  ]);

  if (jobsRes.error) throw new Error(`Failed loading jobs for invoice commission triggers: ${jobsRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments for invoice triggers: ${instRes.error.message}`);

  const jobs = jobsRes.data || [];
  const invoices = invoicesRes.data || [];
  const retainerSeries = seriesRes.data || [];
  const retainerPeriods = periodsRes.data || [];
  const accountingInvoices = accInvRes.data || [];
  const existingInstalments = instRes.data || [];
  const employees = empRes.data || [];
  const outgoingItems = outgRes.data || [];

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const seriesById = new Map(retainerSeries.map((s) => [s.id, s]));
  const empById = new Map(employees.map((e) => [e.id, e]));
  const outgoingById = new Map(outgoingItems.map((o) => [o.id, o]));
  const accInvById = new Map(accountingInvoices.map((ai) => [ai.id, ai]));

  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (!inv?.job_id) continue;
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }
  const periodsBySeriesId = new Map();
  for (const p of retainerPeriods) {
    if (!p?.retainer_series_id) continue;
    if (!periodsBySeriesId.has(p.retainer_series_id)) periodsBySeriesId.set(p.retainer_series_id, []);
    periodsBySeriesId.get(p.retainer_series_id).push(p);
  }
  const jobsBySeriesId = new Map();
  for (const j of jobs) {
    if (!j?.retainer_series_id) continue;
    if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
    jobsBySeriesId.get(j.retainer_series_id).push(j);
  }
  const existingInstByCommId = new Map();
  for (const inst of existingInstalments) {
    if (!existingInstByCommId.has(inst.commission_id)) existingInstByCommId.set(inst.commission_id, []);
    existingInstByCommId.get(inst.commission_id).push(inst);
  }

  const todayYmd = getTodayLondonYmd();
  const transitions = [];
  const logs = [];

  for (const agr of agreements) {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id
      ? seriesById.get(agr.retainer_series_id) || null
      : job?.retainer_series_id
        ? seriesById.get(job.retainer_series_id) || null
        : null;
    const prevInsts = existingInstByCommId.get(agr.id) || [];
    const prevById = new Map(prevInsts.filter((p) => p?.id).map((p) => [p.id, p]));
    const prevByIdx = new Map(prevInsts.map((p) => [Number(p?.instalment_index) || 0, p]));

    const computed = generateCommissionInstalments({
      agreement: agr,
      job,
      retainerSeries: series,
      retainerPeriods: series ? periodsBySeriesId.get(series.id) || [] : [],
      seriesJobs: series ? jobsBySeriesId.get(series.id) || [] : [],
      invoices: job ? invoicesByJobId.get(job.id) || [] : [],
      invoicesByJobId,
      accountingInvoicesById: accInvById,
      existingInstalments: prevInsts,
      clientConfig,
      contractorItem: agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null,
      tenantKeyInfo: tenantKeyInfo || {},
      todayYmd,
    });

    const outRow = agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null;
    const payeeName =
      (agr.employee_id ? empById.get(agr.employee_id)?.employee_name : "") ||
      (outRow && outRow.section !== "expense" ? outRow.name : "") ||
      agr.payee_display_name ||
      outRow?.name ||
      "Payee";
    const customerName = job?.customer_name || series?.customer_name || "";
    const jobName = job?.job_name || series?.series_name || "Job";
    const dealLabel = [customerName, jobName].filter(Boolean).join(" | ");

    for (const c of computed) {
      if (c.is_locked) continue;
      const old =
        (c.id && prevById.get(c.id)) ||
        (c.job_invoice_id
          ? prevInsts.find((p) => p.job_invoice_id === c.job_invoice_id && (p.status === "scheduled" || p.status === "pipeline"))
          : null) ||
        prevByIdx.get(Number(c.instalment_index) || 0) ||
        null;

      const prevStatus = old ? String(old.status || "").toLowerCase() : "";
      const nextStatus = String(c.status || "").toLowerCase();
      const prevYm = old ? String(old.scheduled_ym || "").trim() : "";
      const nextYm = String(c.scheduled_ym || "").trim();

      const becamePayable =
        nextStatus === "payable" &&
        (prevStatus === "scheduled" || prevStatus === "pipeline" || !old);
      const payoutMonthShifted =
        Boolean(old) &&
        prevYm !== "" &&
        nextYm !== "" &&
        prevYm !== nextYm &&
        (nextStatus === "payable" || nextStatus === "scheduled");

      if (becamePayable) {
        const entry = {
          commissionId: agr.id,
          payeeDisplayName: payeeName,
          payeeType: agr.payee_type,
          customerName,
          jobName,
          prevStatus: prevStatus || "new",
          nextStatus,
          prevYm,
          nextYm,
          amount: round2(c.effective_amount),
          description: c.description || "",
        };
        transitions.push(entry);
        const fromLabel = prevStatus === "pipeline" ? "Pipeline" : prevStatus === "scheduled" ? "Scheduled" : "New";
        logs.push(
          `[Commissions] Payable triggered: ${payeeName} — ${formatGbpSimple(entry.amount)} for ${dealLabel} (${fromLabel} -> Payable, payout ${formatYmShortLabel(nextYm)})`
        );
      } else if (payoutMonthShifted) {
        const entry = {
          commissionId: agr.id,
          payeeDisplayName: payeeName,
          payeeType: agr.payee_type,
          customerName,
          jobName,
          prevStatus,
          nextStatus,
          prevYm,
          nextYm,
          amount: round2(c.effective_amount),
          description: c.description || "",
        };
        transitions.push(entry);
        logs.push(
          `[Commissions] Payout month updated: ${payeeName} — ${formatGbpSimple(entry.amount)} for ${dealLabel} (${formatYmShortLabel(prevYm)} -> ${formatYmShortLabel(nextYm)})`
        );
      }
    }
  }

  let dirtyDomains = [];
  if (!dryRun) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes?.dirtyDomains || [];
  }

  return {
    ok: true,
    skipped: false,
    transitionedCount: transitions.length,
    transitions,
    logs,
    dirtyDomains,
  };
}

function stripAccountCodePrefix_(raw) {
  return String(raw || "")
    .replace(/^\d+\s*[-–—]\s*/, "")
    .trim()
    .toLowerCase();
}

function normalizeBillMatchText_(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/&/g, " and ")
    .replace(/\b(?:limited|ltd|llp|plc|inc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function payeeMatchesBillText_(payeeTokens, billTextNorm) {
  if (!billTextNorm) return false;
  for (const tok of payeeTokens || []) {
    if (!tok) continue;
    if (tok.length <= 3) {
      const words = billTextNorm.split(/\s+/);
      if (words.includes(tok)) return true;
      continue;
    }
    if (billTextNorm.includes(tok)) return true;
    const compactBill = billTextNorm.replace(/\s+/g, "");
    const compactTok = tok.replace(/\s+/g, "");
    if (compactTok.length >= 4 && compactBill.includes(compactTok)) return true;
  }
  return false;
}

function findMultiDealSubsetMatch_(candidates, targetAmount) {
  const maxN = Math.min(candidates.length, 8);
  const items = candidates.slice(0, maxN);
  if (items.length < 2) return null;
  let best = null;
  const totalMasks = 1 << items.length;
  for (let mask = 3; mask < totalMasks; mask++) {
    let count = 0;
    let sum = 0;
    for (let i = 0; i < items.length; i++) {
      if (mask & (1 << i)) {
        count++;
        sum += items[i].amt;
      }
    }
    if (count < 2) continue;
    const diff = Math.abs(round2(sum) - round2(targetAmount));
    if (diff <= 2.0) {
      if (!best || diff < best.diff || (diff === best.diff && count > best.count)) {
        const chosen = [];
        for (let i = 0; i < items.length; i++) {
          if (mask & (1 << i)) chosen.push(items[i].inst);
        }
        best = { diff, count, chosen };
      }
    }
  }
  return best;
}

/**
 * Reconciles external payee commission instalments against matched/imported Xero or QuickBooks bills:
 *   - Links absorbed `PLACE-COMM-*` blocks (from `pureExpenseAutomatorService`) and matching
 *     unlinked real contractor bills on the same payee row within +-1 month (+-5.00 GBP tolerance)
 *     OR matching Xero/QB expense category bills (including multi-deal combined bills on `INV-...`)
 *     on `section = 'expense'` categories (`Other costs - delivery` / `Other costs - non-delivery`).
 *   - Upgrades existing `status = 'invoiced'` instalments to `status = 'paid'` once the linked
 *     bill becomes `PAID` in `accounting_direct_costs`, `pulse_contractor_entries`,
 *     `pulse_outgoing_period_transactions`, or `liveExpenseTransactions`.
 */
export async function reconcileClientContractorCommissionBills({
  clientId,
  clientName = "",
  absorbedMatches = [],
  liveExpenseTransactions = null,
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("id, client_id, payee_type, outgoing_item_id, payee_display_name, crm_raw_payee, job_id, retainer_series_id")
    .eq("client_id", clientId)
    .eq("payee_type", "contractor");
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) {
      return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
    }
    throw new Error(`Failed loading contractor commissions: ${agrErr.message}`);
  }
  const agreements = agrRows || [];
  if (agreements.length === 0) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const [instRes, outgRes, entriesRes, accCostRes, periodTxnRes, aliasRes, tenantKeyInfo] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    supabase.from("pulse_outgoing_items").select("id, name, section, sheet_row_num").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_contractor_entries")
        .select("id, outgoing_item_id, period_ym, external_app_id, amount, status, received_date, payment_date, managed_by_commissions, commission_instalment_id")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_direct_costs")
        .select("id, external_id, status, net_amount, txn_date, paid_date, supplier_name, description")
        .eq("client_id", clientId)
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_outgoing_period_transactions")
        .select("id, period_ym, txn_date, category, supplier_desc, reference, net_amount, paid_date")
        .eq("client_id", clientId)
    ),
    supabase
      .from("pulse_commission_payee_aliases")
      .select("alias_normalized, alias_raw, payee_type, outgoing_item_id")
      .eq("client_id", clientId),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
  ]);

  if (instRes.error) throw new Error(`Failed loading contractor commission instalments: ${instRes.error.message}`);

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const agrById = new Map(agreements.map((a) => [a.id, a]));
  const outById = new Map((outgRes.data || []).map((o) => [o.id, o]));
  const instalments = (instRes.data || []).filter((i) => agrById.has(i.commission_id));
  const contractorEntries = entriesRes.data || [];
  const accCosts = accCostRes.data || [];
  const periodTxns = periodTxnRes.data || [];
  const payeeAliases = aliasRes.data || [];

  const getAgrDisplayName = (agr) => {
    const outRow = agr?.outgoing_item_id ? outById.get(agr.outgoing_item_id) || null : null;
    if (outRow && outRow.section !== "expense") {
      return outRow.name || agr?.payee_display_name || "External payee";
    }
    return agr?.payee_display_name || outRow?.name || "External payee";
  };

  // Collect fuzzy search tokens per external payee display name (canonical + aliases + Xero/CRM variants)
  const payeeTokensByNorm = new Map();
  const addTokenForDisplay = (displayName, tokenRaw) => {
    const dispKey = normalizePayeeAliasKey(displayName);
    const tok = normalizeBillMatchText_(tokenRaw);
    if (!dispKey || !tok) return;
    if (!payeeTokensByNorm.has(dispKey)) payeeTokensByNorm.set(dispKey, new Set());
    payeeTokensByNorm.get(dispKey).add(tok);
    const compact = tok.replace(/\s+/g, "");
    if (compact.length >= 4) payeeTokensByNorm.get(dispKey).add(compact);
  };
  for (const agr of agreements) {
    const disp = getAgrDisplayName(agr);
    addTokenForDisplay(disp, disp);
    if (agr.payee_display_name) addTokenForDisplay(disp, agr.payee_display_name);
    if (agr.crm_raw_payee) addTokenForDisplay(disp, agr.crm_raw_payee);
  }
  for (const al of payeeAliases) {
    if (al?.payee_type !== "contractor") continue;
    const targetName =
      (al.alias_normalized && clientConfig.aliasTargetNames?.[al.alias_normalized]) || "";
    if (targetName) {
      if (al.alias_raw) addTokenForDisplay(targetName, al.alias_raw);
      if (al.alias_normalized) addTokenForDisplay(targetName, al.alias_normalized);
    }
  }

  const accById = new Map(accCosts.map((c) => [c.id, c]));
  const accByExtId = new Map();
  for (const c of accCosts) {
    const ext = String(c?.external_id || "").trim();
    if (ext && !accByExtId.has(ext)) accByExtId.set(ext, c);
  }

  const entriesByItemId = new Map();
  const entryByExtId = new Map();
  for (const e of contractorEntries) {
    if (e?.outgoing_item_id) {
      if (!entriesByItemId.has(e.outgoing_item_id)) entriesByItemId.set(e.outgoing_item_id, []);
      entriesByItemId.get(e.outgoing_item_id).push(e);
    }
    const ext = String(e?.external_app_id || "").trim();
    if (ext && !isPlaceholderExpense(ext) && !entryByExtId.has(ext)) {
      entryByExtId.set(ext, e);
    }
  }

  const instByPlaceCommId = new Map();
  const alreadyLinkedBillIds = new Set();
  for (const inst of instalments) {
    instByPlaceCommId.set(buildPlaceCommAppId(inst.id), inst);
    if (inst.external_bill_id) alreadyLinkedBillIds.add(String(inst.external_bill_id).trim());
    if (inst.accounting_direct_cost_id) {
      const ac = accById.get(inst.accounting_direct_cost_id);
      if (ac?.external_id) alreadyLinkedBillIds.add(String(ac.external_id).trim());
    }
  }

  const isPaidBillStatus = (rawSt) => {
    const s = String(rawSt || "").trim().toLowerCase();
    return s === "paid" || s === "complete" || s.includes("part-paid (paid)");
  };

  // Build normalized expense bill candidates from liveExpenseTransactions + pulse_outgoing_period_transactions
  const rawExpenseLines = [];
  const seenExpenseLineKeys = new Set();
  if (Array.isArray(liveExpenseTransactions)) {
    for (const row of liveExpenseTransactions) {
      if (!Array.isArray(row)) continue;
      const txnDate = toIsoYmdFromAny(row[0]) || "";
      const ym = txnDate ? txnDate.slice(0, 7) : "";
      const desc = String(row[1] || "").trim();
      const netAmt = round2(toNum(row[2], 0));
      const invRef = String(row[5] || "").trim();
      const category = stripAccountCodePrefix_(row[6] || "");
      const status = String(row[7] || "").trim();
      const lineId = String(row[8] || "").trim();
      const paidDate = toIsoYmdFromAny(row[9]) || "";
      if (!category || netAmt <= 0) continue;
      const dedupeKey = `${invRef || lineId}\0${ym}\0${category}\0${netAmt.toFixed(2)}\0${desc}`;
      if (seenExpenseLineKeys.has(dedupeKey)) continue;
      seenExpenseLineKeys.add(dedupeKey);
      rawExpenseLines.push({
        externalBillId: invRef || lineId,
        invRef,
        lineId,
        ym,
        txnDate,
        paidDate,
        category,
        supplierDesc: desc,
        supplierDescNorm: normalizeBillMatchText_(desc),
        netAmount: netAmt,
        status: status || (paidDate ? "Paid" : "Authorised"),
      });
    }
  }
  for (const pt of periodTxns) {
    const txnDate = toIsoYmdFromAny(pt?.txn_date) || (ISO_YM_RE.test(String(pt?.period_ym || "")) ? `${pt.period_ym}-15` : "");
    const ym = ISO_YM_RE.test(String(pt?.period_ym || "").trim())
      ? String(pt.period_ym).trim()
      : txnDate
        ? txnDate.slice(0, 7)
        : "";
    const desc = String(pt?.supplier_desc || "").trim();
    const netAmt = round2(toNum(pt?.net_amount, 0));
    const invRef = String(pt?.reference || "").trim();
    const category = stripAccountCodePrefix_(pt?.category || "");
    const paidDate = toIsoYmdFromAny(pt?.paid_date) || "";
    if (!category || netAmt <= 0) continue;
    const dedupeKey = `${invRef || pt.id}\0${ym}\0${category}\0${netAmt.toFixed(2)}\0${desc}`;
    if (seenExpenseLineKeys.has(dedupeKey)) continue;
    seenExpenseLineKeys.add(dedupeKey);
    rawExpenseLines.push({
      externalBillId: invRef || String(pt.id || ""),
      invRef,
      ym,
      txnDate,
      paidDate,
      category,
      supplierDesc: desc,
      supplierDescNorm: normalizeBillMatchText_(desc),
      netAmount: netAmt,
      status: paidDate ? "Paid" : "Authorised",
    });
  }

  // Group multi-line bills sharing invRef + ym + category so combined bills (e.g. INV-2201) match cleanly
  const singleExpenseCandidates = [];
  const multiDealCandidates = [];
  const billTotalByExtId = new Map();
  const billGroups = new Map();
  let expCandSeq = 0;

  for (const ln of rawExpenseLines) {
    ln.candKey = `line:${expCandSeq++}`;
    const ext = String(ln.externalBillId || "").trim();
    if (ext) {
      billTotalByExtId.set(ext, round2((billTotalByExtId.get(ext) || 0) + ln.netAmount));
    }
    if (!ln.invRef) {
      singleExpenseCandidates.push(ln);
      multiDealCandidates.push(ln);
      continue;
    }
    const gk = `${ln.invRef}\0${ln.ym}\0${ln.category}`;
    if (!billGroups.has(gk)) billGroups.set(gk, []);
    billGroups.get(gk).push(ln);
  }
  for (const lines of billGroups.values()) {
    if (lines.length === 1) {
      singleExpenseCandidates.push(lines[0]);
      multiDealCandidates.push(lines[0]);
      continue;
    }
    const combinedAmt = round2(lines.reduce((s, l) => s + l.netAmount, 0));
    const combinedDesc = lines.map((l) => l.supplierDesc).filter(Boolean).join(" | ");
    const paidLine = lines.find((l) => l.paidDate || isPaidBillStatus(l.status));
    const groupCand = {
      candKey: `group:${expCandSeq++}`,
      childCandKeys: lines.map((l) => l.candKey),
      childLineIds: lines.map((l) => l.lineId).filter(Boolean),
      externalBillId: lines[0].invRef,
      invRef: lines[0].invRef,
      ym: lines[0].ym,
      txnDate: lines[0].txnDate,
      paidDate: paidLine?.paidDate || "",
      category: lines[0].category,
      supplierDesc: combinedDesc,
      supplierDescNorm: normalizeBillMatchText_(combinedDesc),
      netAmount: combinedAmt,
      status: paidLine ? (paidLine.status || "Paid") : lines[0].status,
      isCombinedGroup: true,
    };
    multiDealCandidates.push(groupCand);
    for (const ln of lines) {
      ln.parentGroupKey = groupCand.candKey;
      singleExpenseCandidates.push(ln);
    }
  }

  const allExpenseCandidates = [...singleExpenseCandidates, ...multiDealCandidates];
  const expenseBillByExtId = new Map();
  for (const cand of allExpenseCandidates) {
    const ext = String(cand.externalBillId || "").trim();
    if (!ext) continue;
    const prev = expenseBillByExtId.get(ext);
    if (!prev || (!isPaidBillStatus(prev.status) && (isPaidBillStatus(cand.status) || cand.paidDate))) {
      expenseBillByExtId.set(ext, cand);
    }
  }

  const linkedAmtByExtId = new Map();
  for (const inst of instalments) {
    const ext = String(inst?.external_bill_id || "").trim();
    if (ext) {
      linkedAmtByExtId.set(ext, round2((linkedAmtByExtId.get(ext) || 0) + toNum(inst.effective_amount, 0)));
    }
  }
  const consumedExpCandKeys = new Set();
  const canUseExpenseCand = (cand) => {
    if (!cand?.externalBillId || consumedExpCandKeys.has(cand.candKey)) return false;
    if (cand.lineId && alreadyLinkedBillIds.has(cand.lineId)) return false;
    if (Array.isArray(cand.childLineIds) && cand.childLineIds.some((id) => alreadyLinkedBillIds.has(id))) {
      return false;
    }
    const ext = String(cand.externalBillId).trim();
    const alreadyLinkedAmt = linkedAmtByExtId.get(ext) || 0;
    const totalBillAmt = billTotalByExtId.get(ext) ?? cand.netAmount;
    if (cand.isCombinedGroup) {
      return alreadyLinkedAmt < 0.01 && !(cand.childCandKeys || []).some((k) => consumedExpCandKeys.has(k));
    }
    if (!alreadyLinkedBillIds.has(ext)) return true;
    return alreadyLinkedAmt + cand.netAmount <= totalBillAmt + 2.0;
  };

  const todayYmd = getTodayLondonYmd();
  const matchedInstIds = new Set();
  const logs = [];
  let matchedCount = 0;
  let paidUpgradeCount = 0;

  const linkInstalmentToBill = async (inst, { externalBillId, accCost = null, billStatus = "", billPaidDate = "", billDate = "" }) => {
    const agr = agrById.get(inst.commission_id);
    const outRow = agr?.outgoing_item_id ? outById.get(agr.outgoing_item_id) || null : null;
    const isExpRow =
      outRow &&
      (outRow.section === "expense" || (Number(outRow.sheet_row_num) >= 126 && Number(outRow.sheet_row_num) <= 223));
    const payeeName = getAgrDisplayName(agr);
    const resolvedStatusStr = billStatus || accCost?.status || (billPaidDate ? "Paid" : "");
    const isPaid = isPaidBillStatus(resolvedStatusStr) || Boolean(billPaidDate);
    const nextStatus = isPaid ? "paid" : "invoiced";
    const paidYmd = isPaid
      ? toIsoYmdFromAny(billPaidDate || accCost?.paid_date || billDate || accCost?.txn_date) || todayYmd
      : "";
    const paidYm = paidYmd ? paidYmd.slice(0, 7) : "";
    const billYmd = toIsoYmdFromAny(billDate || accCost?.txn_date) || "";
    const billYm = billYmd ? billYmd.slice(0, 7) : "";
    const shouldAlignToBillMonth =
      Boolean(isExpRow) &&
      ISO_YM_RE.test(billYm) &&
      billYm !== String(inst.scheduled_ym || "");

    if (!dryRun) {
      const patch = {
        status: nextStatus,
        external_bill_id: String(externalBillId || "").trim().slice(0, 120),
        accounting_direct_cost_id: accCost?.id || null,
        ...(isPaid ? { paid_date: paidYmd, paid_month_ym: paidYm } : {}),
        ...(shouldAlignToBillMonth ? { scheduled_ym: billYm, override_ym: billYm, is_manual_override: true } : {}),
      };
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(patch)
        .eq("client_id", clientId)
        .eq("id", inst.id);
      if (updErr) throw new Error(`Failed linking external commission bill: ${updErr.message}`);

      await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .eq("commission_instalment_id", inst.id);
    }

    inst.status = nextStatus;
    inst.external_bill_id = String(externalBillId || "").trim().slice(0, 120);
    if (shouldAlignToBillMonth) {
      inst.scheduled_ym = billYm;
      inst.override_ym = billYm;
      inst.is_manual_override = true;
    }
    if (isPaid) {
      inst.paid_date = paidYmd;
      inst.paid_month_ym = paidYm;
    }
    matchedInstIds.add(inst.id);
    if (externalBillId) {
      const extKey = String(externalBillId).trim();
      alreadyLinkedBillIds.add(extKey);
      linkedAmtByExtId.set(extKey, round2((linkedAmtByExtId.get(extKey) || 0) + toNum(inst.effective_amount, 0)));
    }
    matchedCount++;
    logs.push(
      `[Commissions] Matched bill ${externalBillId || accCost?.id || ""} to ${payeeName} — ${formatGbpSimple(inst.effective_amount)} (${nextStatus === "paid" ? "Paid" : "Bill received"})`
    );
  };

  // Pass A1: Explicit PLACE-COMM-* absorptions reported by pureExpenseAutomatorService
  for (const m of absorbedMatches || []) {
    const placeId = String(m?.placeCommAppId || "").trim().toUpperCase();
    const extId = String(m?.externalBillId || "").trim();
    if (!placeId || !extId) continue;
    const inst = instByPlaceCommId.get(placeId);
    if (!inst || matchedInstIds.has(inst.id)) continue;
    if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
    const accCost = accByExtId.get(extId) || null;
    await linkInstalmentToBill(inst, {
      externalBillId: extId,
      accCost,
      billStatus: m.billStatus || accCost?.status || "",
      billPaidDate: m.billPaidDate || accCost?.paid_date || "",
      billDate: m.billDate || accCost?.txn_date || "",
    });
  }

  // Pass A2: Auto-match remaining unlinked open contractor instalments against unlinked real bills on legacy contractor row
  for (const inst of instalments) {
    if (matchedInstIds.has(inst.id)) continue;
    if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
    if (inst.status !== "payable" && inst.status !== "scheduled") continue;
    const agr = agrById.get(inst.commission_id);
    if (!agr?.outgoing_item_id) continue;
    const outRow = outById.get(agr.outgoing_item_id) || null;
    if (outRow && (outRow.section === "expense" || (Number(outRow.sheet_row_num) >= 126 && Number(outRow.sheet_row_num) <= 223))) {
      continue;
    }

    const instAmt = round2(toNum(inst.effective_amount, 0));
    if (instAmt <= 0) continue;

    const validYms = new Set(
      [addMonthsToYm(inst.scheduled_ym, -1), inst.scheduled_ym, addMonthsToYm(inst.scheduled_ym, 1)].filter(Boolean)
    );
    const rowEntries = entriesByItemId.get(agr.outgoing_item_id) || [];
    let bestCand = null;
    let bestScore = Infinity;

    for (const ent of rowEntries) {
      const extId = String(ent?.external_app_id || "").trim();
      if (!extId || isPlaceholderExpense(extId) || alreadyLinkedBillIds.has(extId)) continue;
      const entYm = String(ent?.period_ym || "").trim();
      if (inst.scheduled_ym && entYm && !validYms.has(entYm)) continue;
      const diff = Math.abs(toNum(ent.amount, 0) - instAmt);
      if (diff > 5.0) continue;
      const monthDist = entYm === inst.scheduled_ym ? 0 : 10;
      const score = monthDist + diff;
      if (score < bestScore) {
        bestScore = score;
        bestCand = { ent, extId };
      }
    }

    if (bestCand) {
      const accCost = accByExtId.get(bestCand.extId) || null;
      await linkInstalmentToBill(inst, {
        externalBillId: bestCand.extId,
        accCost,
        billStatus: bestCand.ent.status || accCost?.status || "",
        billPaidDate: bestCand.ent.payment_date || accCost?.paid_date || "",
        billDate: bestCand.ent.received_date || accCost?.txn_date || "",
      });
    }
  }

  // Pass A3: Match open external-payee instalments pointing to `section = 'expense'` categories
  // against `liveExpenseTransactions` & `pulse_outgoing_period_transactions` (single + multi-deal combined bills)
  if (allExpenseCandidates.length > 0) {
    const expenseOpenByGroup = new Map();
    // Prioritize `payable` instalments (earlier `scheduled_ym` first) ahead of future `scheduled` instalments
    // so open-month bills covering prior-month triggers (e.g. a Dec bill for a Nov trigger) never attach to Jan.
    const sortedForExpensePass = [...instalments].sort((a, b) => {
      const pa = a.status === "payable" ? 0 : 1;
      const pb = b.status === "payable" ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const ya = String(a.scheduled_ym || "");
      const yb = String(b.scheduled_ym || "");
      if (ya !== yb) return ya.localeCompare(yb);
      return (Number(a.instalment_index) || 0) - (Number(b.instalment_index) || 0);
    });
    for (const inst of sortedForExpensePass) {
      if (matchedInstIds.has(inst.id)) continue;
      if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
      if (inst.status !== "payable" && inst.status !== "scheduled") continue;
      const agr = agrById.get(inst.commission_id);
      if (!agr?.outgoing_item_id) continue;
      const outRow = outById.get(agr.outgoing_item_id) || null;
      const isExpRow =
        outRow &&
        (outRow.section === "expense" || (Number(outRow.sheet_row_num) >= 126 && Number(outRow.sheet_row_num) <= 223));
      if (!isExpRow) continue;

      const instAmt = round2(toNum(inst.effective_amount, 0));
      if (instAmt <= 0) continue;

      const dispName = getAgrDisplayName(agr);
      const dispNorm = normalizePayeeAliasKey(dispName);
      const tokens = payeeTokensByNorm.get(dispNorm) || new Set([normalizeBillMatchText_(dispName)].filter(Boolean));
      const catNorm = stripAccountCodePrefix_(outRow.name);
      const validYms = new Set(
        [addMonthsToYm(inst.scheduled_ym, -1), inst.scheduled_ym, addMonthsToYm(inst.scheduled_ym, 1)].filter(Boolean)
      );

      let bestSingle = null;
      let bestScore = Infinity;
      for (const cand of singleExpenseCandidates) {
        if (!canUseExpenseCand(cand)) continue;
        if (cand.category !== catNorm) continue;
        if (inst.scheduled_ym && cand.ym && !validYms.has(cand.ym)) continue;
        if (!payeeMatchesBillText_(tokens, cand.supplierDescNorm)) continue;
        const diff = Math.abs(cand.netAmount - instAmt);
        if (diff > 5.0) continue;
        const monthDist = cand.ym === inst.scheduled_ym ? 0 : cand.ym > inst.scheduled_ym ? 8 : 12;
        const score = monthDist + diff;
        if (score < bestScore) {
          bestScore = score;
          bestSingle = cand;
        }
      }

      if (bestSingle) {
        consumedExpCandKeys.add(bestSingle.candKey);
        if (bestSingle.parentGroupKey) consumedExpCandKeys.add(bestSingle.parentGroupKey);
        await linkInstalmentToBill(inst, {
          externalBillId: bestSingle.externalBillId,
          accCost: accByExtId.get(bestSingle.externalBillId) || null,
          billStatus: bestSingle.status,
          billPaidDate: bestSingle.paidDate,
          billDate: bestSingle.txnDate,
        });
        continue;
      }

      const gk = `${agr.outgoing_item_id}\0${dispNorm}`;
      if (!expenseOpenByGroup.has(gk)) {
        expenseOpenByGroup.set(gk, { catNorm, tokens, items: [] });
      }
      expenseOpenByGroup.get(gk).items.push({ inst, amt: instAmt });
    }

    // Multi-deal combined bill pass (e.g. a single Xero bill covering multiple retainers in the same month)
    for (const grp of expenseOpenByGroup.values()) {
      const remaining = grp.items.filter((it) => !matchedInstIds.has(it.inst.id));
      if (remaining.length < 2) continue;

      const matchedGroupBills = multiDealCandidates.filter(
        (cand) =>
          canUseExpenseCand(cand) &&
          cand.category === grp.catNorm &&
          payeeMatchesBillText_(grp.tokens, cand.supplierDescNorm)
      );

      for (const cand of matchedGroupBills) {
        if (!canUseExpenseCand(cand)) continue;
        const validYms = cand.ym
          ? new Set([addMonthsToYm(cand.ym, -1), cand.ym, addMonthsToYm(cand.ym, 1)].filter(Boolean))
          : null;
        const elig = remaining
          .filter((it) => !matchedInstIds.has(it.inst.id) && (!validYms || !it.inst.scheduled_ym || validYms.has(it.inst.scheduled_ym)))
          .sort((a, b) => {
            const aExact = a.inst.scheduled_ym === cand.ym ? 0 : 1;
            const bExact = b.inst.scheduled_ym === cand.ym ? 0 : 1;
            return aExact - bExact;
          });
        if (elig.length < 2) continue;

        const match = findMultiDealSubsetMatch_(elig, cand.netAmount);
        if (!match) continue;

        consumedExpCandKeys.add(cand.candKey);
        for (const ck of cand.childCandKeys || []) consumedExpCandKeys.add(ck);
        const accCost = accByExtId.get(cand.externalBillId) || null;
        for (const chosenInst of match.chosen) {
          await linkInstalmentToBill(chosenInst, {
            externalBillId: cand.externalBillId,
            accCost,
            billStatus: cand.status,
            billPaidDate: cand.paidDate,
            billDate: cand.txnDate,
          });
        }
      }
    }
  }

  // Pass B: Upgrade existing `invoiced` instalments -> `paid` once the accounting bill is settled
  const paidUpgradeQueue = [];
  for (const inst of instalments) {
    if (inst.status !== "invoiced") continue;
    const extId = String(inst.external_bill_id || "").trim();
    const accCost =
      (inst.accounting_direct_cost_id ? accById.get(inst.accounting_direct_cost_id) : null) ||
      (extId ? accByExtId.get(extId) : null) ||
      null;
    const matchedEntry = extId ? entryByExtId.get(extId) || null : null;
    const matchedExpBill = extId ? expenseBillByExtId.get(extId) || null : null;
    const currentStatus =
      accCost?.status || matchedEntry?.status || matchedExpBill?.status || (matchedExpBill?.paidDate ? "Paid" : "");
    if (!isPaidBillStatus(currentStatus) && !matchedExpBill?.paidDate) continue;

    const paidYmd =
      toIsoYmdFromAny(
        accCost?.paid_date || matchedEntry?.payment_date || matchedExpBill?.paidDate || accCost?.txn_date || matchedExpBill?.txnDate
      ) || todayYmd;
    const paidYm = paidYmd ? paidYmd.slice(0, 7) : "";

    paidUpgradeQueue.push({
      id: inst.id,
      patch: {
        status: "paid",
        paid_date: paidYmd,
        paid_month_ym: paidYm,
        ...(accCost?.id && !inst.accounting_direct_cost_id ? { accounting_direct_cost_id: accCost.id } : {}),
      },
    });

    const agr = agrById.get(inst.commission_id);
    const payeeName = getAgrDisplayName(agr);
    paidUpgradeCount++;
    logs.push(
      `[Commissions] Commission bill paid: ${payeeName} — ${formatGbpSimple(inst.effective_amount)} (${extId || accCost?.id || ""})`
    );
  }
  if (!dryRun && paidUpgradeQueue.length > 0) {
    await runChunkedParallel_(paidUpgradeQueue, 10, async (item) => {
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(item.patch)
        .eq("client_id", clientId)
        .eq("id", item.id);
      if (updErr) throw new Error(`Failed upgrading external commission status to paid: ${updErr.message}`);
    });
  }

  let dirtyDomains = [];
  if (!dryRun && (matchedCount > 0 || paidUpgradeCount > 0)) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes?.dirtyDomains || [];
  }

  return {
    ok: true,
    skipped: false,
    matchedCount,
    paidUpgradeCount,
    logs,
    dirtyDomains,
  };
}

/**
 * Loads employee commissions due / paid in a payroll import target month (plus prior-month
 * carry-forward `payable` instalments) so Payroll Import can prompt the user to mark them
 * paid or defer them before double-counting or missing payouts.
 * Returns `null` when schema `0050` is unavailable or no employee commissions match.
 */
export async function loadClientPayrollCommissionsPromptForMonth({
  clientId,
  clientName = "",
  monthKey,
  monthLabel = "",
  importedEmployees = [],
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !ISO_YM_RE.test(String(monthKey || "").trim())) {
    return null;
  }
  const cleanYm = String(monthKey).trim();
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return null;

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return null;

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("*")
    .eq("client_id", clientId)
    .eq("payee_type", "employee");
  if (agrErr || !agrRows || agrRows.length === 0) return null;

  const [instRes, empRes, jobsRes, seriesRes, tenantKeyInfo] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("scheduled_ym", { ascending: true })
    ),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase.from("pulse_jobs").select("id, customer_name, job_name, retainer_series_id").eq("client_id", clientId)
    ),
    supabase.from("pulse_retainer_series").select("id, customer_name, series_name").eq("client_id", clientId),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
  ]);
  if (instRes.error) return null;

  const agrById = new Map(agrRows.map((a) => [a.id, a]));
  const empById = new Map((empRes.data || []).map((e) => [e.id, e]));
  const jobsById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));

  const relevantInsts = (instRes.data || []).filter((inst) => {
    if (!inst || !agrById.has(inst.commission_id)) return false;
    const st = String(inst.status || "").toLowerCase();
    if (st === "cancelled" || st === "pipeline") return false;
    const schYm = String(inst.scheduled_ym || "").trim();
    const paidYm = String(inst.paid_month_ym || "").trim();
    if (st === "paid") {
      return paidYm ? paidYm === cleanYm : schYm === cleanYm;
    }
    if (schYm === cleanYm && (st === "payable" || st === "scheduled")) return true;
    if (st === "payable" && schYm !== "" && schYm < cleanYm) return true;
    return false;
  });

  if (relevantInsts.length === 0) return null;

  const importedByNormName = new Map();
  for (const imp of importedEmployees || []) {
    const nm = normText(imp?.name || imp?.mappedName);
    if (nm && !importedByNormName.has(nm)) importedByNormName.set(nm, imp);
  }

  const fyCal = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const mInfo = fyCal?.monthByYm?.get(cleanYm) || null;

  const groupedByEmp = new Map();
  for (const inst of relevantInsts) {
    const agr = agrById.get(inst.commission_id);
    if (!agr?.employee_id) continue;
    const empId = String(agr.employee_id);
    const empRow = empById.get(empId) || null;
    const empName = String(empRow?.employee_name || agr.payee_display_name || "Employee").trim();
    if (!groupedByEmp.has(empId)) {
      const imp = importedByNormName.get(normText(empName)) || null;
      const baseForecast = empRow && mInfo ? resolveEmployeeMonthlyBaseSalaryForecast(empRow, mInfo) : 0;
      groupedByEmp.set(empId, {
        employeeId: empId,
        employeeName: empName,
        baseSalaryForecast: round2(baseForecast),
        importedGrossPay: imp ? round2(toNum(imp.salary ?? imp.grossPay, 0)) : null,
        unsettledTotal: 0,
        paidTotal: 0,
        expectedCombinedGross: round2(baseForecast),
        instalments: [],
      });
    }

    const bucket = groupedByEmp.get(empId);
    const amt = round2(toNum(inst.effective_amount, 0));
    const st = String(inst.status || "").toLowerCase();
    const job = inst.job_id ? jobsById.get(inst.job_id) || null : null;
    const ser = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;

    if (st === "paid") bucket.paidTotal = round2(bucket.paidTotal + amt);
    else bucket.unsettledTotal = round2(bucket.unsettledTotal + amt);

    bucket.expectedCombinedGross = round2(bucket.baseSalaryForecast + bucket.unsettledTotal + bucket.paidTotal);
    bucket.instalments.push({
      id: inst.id,
      commissionId: inst.commission_id,
      customerName: job?.customer_name || ser?.customer_name || "",
      jobName: job?.job_name || ser?.series_name || "",
      description: inst.description || "",
      scheduledYm: inst.scheduled_ym || "",
      scheduledLabel: formatYmShortLabel(inst.scheduled_ym || ""),
      amount: amt,
      status: st,
      isCarryForward: Boolean(st !== "paid" && inst.scheduled_ym && inst.scheduled_ym < cleanYm),
    });
  }

  const employeesList = [...groupedByEmp.values()].filter((e) => e.instalments.length > 0);
  if (employeesList.length === 0) return null;

  let totalPayableAmount = 0;
  let totalPaidAmount = 0;
  let unsettledCount = 0;
  for (const e of employeesList) {
    totalPayableAmount = round2(totalPayableAmount + e.unsettledTotal);
    totalPaidAmount = round2(totalPaidAmount + e.paidTotal);
    unsettledCount += e.instalments.filter((i) => i.status !== "paid").length;
  }

  const nextMonthYm = addMonthsToYm(cleanYm, 1);
  return {
    clientId,
    clientName: clientName || "",
    monthKey: cleanYm,
    monthLabel: monthLabel || formatYmShortLabel(cleanYm),
    nextMonthYm,
    nextMonthLabel: formatYmShortLabel(nextMonthYm),
    totalPayableAmount,
    totalPaidAmount,
    unsettledCount,
    allSettled: unsettledCount === 0,
    employees: employeesList,
  };
}

/**
 * Loads summary counts/totals of unsettled employee commissions up to `monthKey`
 * grouped by `client_name`, for EoM Overview task pills.
 */
export async function loadEomPayableCommissionsSummaryByClient({
  monthKey,
  supabase: supabaseOverride = null,
} = {}) {
  if (!ISO_YM_RE.test(String(monthKey || "").trim())) return {};
  const cleanYm = String(monthKey).trim();
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return {};

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return {};

  const { data: agrRows, error: agrErr } = await supabase
    .from("pulse_job_commissions")
    .select("id, client_id, client_name")
    .eq("payee_type", "employee");
  if (agrErr || !agrRows || agrRows.length === 0) return {};

  const instRes = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_commission_instalments")
      .select("id, commission_id, status, scheduled_ym, effective_amount")
      .in("status", ["payable", "scheduled"])
      .lte("scheduled_ym", cleanYm)
  );
  if (instRes.error || !instRes.data) return {};

  const agrById = new Map(agrRows.map((a) => [a.id, a]));
  const out = {};

  for (const inst of instRes.data) {
    const agr = agrById.get(inst?.commission_id);
    if (!agr?.client_name) continue;
    const cName = String(agr.client_name).trim();
    if (!cName || !isPrototypeSafeKey(cName)) continue;
    const schYm = String(inst.scheduled_ym || "").trim();
    const st = String(inst.status || "").toLowerCase();
    // Scheduled (not yet payable) is only included for the current target month; prior-month only if `payable`
    if (st === "scheduled" && schYm < cleanYm) continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (amt <= 0) continue;

    if (!out[cName]) {
      out[cName] = {
        count: 0,
        payableCount: 0,
        totalAmount: 0,
        targetMonthKey: cleanYm,
      };
    }
    out[cName].count += 1;
    if (st === "payable") out[cName].payableCount += 1;
    out[cName].totalAmount = round2(out[cName].totalAmount + amt);
  }

  return out;
}

// ============================================================================
// STAGE 4 AUTOMATED CRM COMMISSION & LEAD-SOURCE RULE RECONCILER
// ============================================================================

function normalizeCrmDealMatchKey_(customerName, jobName) {
  const c = String(customerName || "").trim().toLowerCase().replace(/\s+/g, " ");
  const j = String(jobName || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!c && !j) return "";
  return `${c}:::${j}`;
}

function readCrmDealPayloadField_(crmDeal, columnName, headerIndexMap = null) {
  const col = String(columnName || "").trim();
  if (!col || !crmDeal) return "";
  const payload = crmDeal.raw_payload && typeof crmDeal.raw_payload === "object" ? crmDeal.raw_payload : null;
  if (payload && isPrototypeSafeKey(col)) {
    if (Object.hasOwn(payload, col) && payload[col] !== undefined && payload[col] !== null) {
      return String(payload[col]).trim();
    }
    const lowerTarget = col.toLowerCase();
    for (const [k, v] of Object.entries(payload)) {
      if (!isPrototypeSafeKey(k)) continue;
      if (String(k).trim().toLowerCase() === lowerTarget && v !== undefined && v !== null) {
        return String(v).trim();
      }
    }
    if (headerIndexMap instanceof Map && headerIndexMap.has(lowerTarget)) {
      const idx = headerIndexMap.get(lowerTarget);
      const colKey = `Col_${idx + 1}`;
      if (Object.hasOwn(payload, colKey) && payload[colKey] !== undefined && payload[colKey] !== null) {
        return String(payload[colKey]).trim();
      }
    }
  }
  return "";
}

function crmAgreementFieldsDiffer_(existing, desired) {
  if (!existing) return true;
  if (String(existing.source || "manual") !== String(desired.source)) return true;
  if (String(existing.tab_type || "confirmed") !== String(desired.tab_type)) return true;
  if (String(existing.payee_type || "") !== String(desired.payee_type)) return true;
  if ((existing.employee_id || null) !== (desired.employee_id || null)) return true;
  if ((existing.outgoing_item_id || null) !== (desired.outgoing_item_id || null)) return true;
  if (String(existing.payee_display_name || "") !== String(desired.payee_display_name || "")) return true;
  if (String(existing.calc_basis || "") !== String(desired.calc_basis)) return true;
  if (Math.abs(toNum(existing.rate_pct, 0) - toNum(desired.rate_pct, 0)) > 0.000001) return true;
  if (Math.abs(round2(toNum(existing.fixed_amount, 0)) - round2(toNum(desired.fixed_amount, 0))) > 0.005) return true;
  if (String(existing.payment_trigger || "") !== String(desired.payment_trigger)) return true;
  if (Number(existing.spread_months || 1) !== Number(desired.spread_months || 1)) return true;
  if (String(existing.spread_anchor || "confirmation") !== String(desired.spread_anchor || "confirmation")) return true;
  if (String(existing.retainer_duration_mode || "ongoing") !== String(desired.retainer_duration_mode || "ongoing")) return true;
  if ((existing.retainer_duration_months ?? null) !== (desired.retainer_duration_months ?? null)) return true;
  if (String(existing.crm_raw_payee || "") !== String(desired.crm_raw_payee || "")) return true;
  if (String(existing.crm_raw_rate || "") !== String(desired.crm_raw_rate || "")) return true;
  if (String(existing.crm_raw_terms || "") !== String(desired.crm_raw_terms || "")) return true;
  return false;
}

/**
 * Reconciles explicit CRM commission columns (`crm_deals_raw.raw_payload`) and
 * client `leadSourceRules` into `pulse_job_commissions`, resolving payees via
 * `pulse_commission_payee_aliases` / employee / contractor names (or `'unlinked'`),
 * while preserving all `source = 'manual'` and `crm_locked = true` agreements.
 */
export async function reconcileClientCrmCommissions({
  clientId,
  clientName = "",
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  const empty = {
    createdCount: 0,
    updatedCount: 0,
    linkedCount: 0,
    unlinkedCount: 0,
    logs: [],
    dirtyDomains: [],
  };
  if (!clientId || !UUID_RE.test(String(clientId))) return empty;
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return empty;

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return empty;

  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  if (!clientConfig.enabled) return empty;

  const cfm = clientConfig.crmFieldMappings || {};
  const hasCrmMappings = Boolean(cfm.commissionPayee || cfm.commissionRateOrAmount);
  const activeLeadRules = (clientConfig.leadSourceRules || []).filter((r) => r.enabled && r.leadSource);

  const { data: existingCommData, error: existingErr } = await supabase
    .from("pulse_job_commissions")
    .select(
      "id, client_id, client_name, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, spread_months, spread_anchor, retainer_duration_mode, retainer_duration_months, source, crm_locked, crm_raw_payee, crm_raw_rate, crm_raw_terms"
    )
    .eq("client_id", clientId);
  if (existingErr) throw new Error(`Failed loading commissions for CRM reconcile: ${existingErr.message}`);
  const existingAgreements = existingCommData || [];

  const hasUnlinkedExisting = existingAgreements.some((a) => a.payee_type === "unlinked");
  if (!hasCrmMappings && activeLeadRules.length === 0 && !hasUnlinkedExisting) {
    return empty;
  }

  let syncCfg = null;
  if (hasCrmMappings) {
    try {
      syncCfg = await loadTenantConnectorConfig({ clientId, clientName }, { supabase });
    } catch {
      syncCfg = null;
    }
  }

  const [jobsRes, seriesRes, aliasRes, empRes, outgRes, crmDealsRes, lockedInstRes] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select(
          "id, tab_type, customer_name, job_name, project_code, lead_source, job_type, uneven_split, retainer_series_id, copied_to_confirmed, likelihood_pct, is_job_costing, jc_prop_succ_fee_pct, extra_fields"
        )
        .eq("client_id", clientId)
    ),
    supabase
      .from("pulse_retainer_series")
      .select("id, tab_type, customer_name, series_name, project_code")
      .eq("client_id", clientId),
    supabase
      .from("pulse_commission_payee_aliases")
      .select("id, alias_normalized, alias_raw, payee_type, employee_id, outgoing_item_id")
      .eq("client_id", clientId),
    supabase.from("pulse_employees").select("id, employee_name, end_date, raw_scalars").eq("client_id", clientId),
    supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, row_type, sheet_row_num, vat_applicable, delivery_pct")
      .eq("client_id", clientId),
    hasCrmMappings
      ? fetchAllPagedRows(() =>
          supabase
            .from("crm_deals_raw")
            .select("id, external_id, deal_name, company_name, project_code, lead_source, matched_job_id, raw_payload")
            .eq("client_id", clientId)
        )
      : Promise.resolve({ data: [] }),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("commission_id, status")
        .eq("client_id", clientId)
        .in("status", ["paid", "invoiced"])
    ),
  ]);

  const jobs = jobsRes.data || [];
  const seriesList = seriesRes.data || [];
  const aliases = aliasRes.data || [];
  const empRows = (empRes.data || []).filter((e) => !isSystemCommissionEmployeeRow(e));
  const allOutItems = (outgRes.data || []).filter(
    (c) => c?.row_type !== "header" && !isAnySystemCommissionExpenseRow_(c) && String(c?.name || "").trim()
  );
  const crmDeals = crmDealsRes.data || [];
  const lockedCommissionIds = new Set(
    (lockedInstRes?.data || []).map((inst) => inst?.commission_id).filter(Boolean)
  );

  const empById = new Map();
  const employeesByNorm = new Map();
  for (const e of empRows) {
    if (!e?.id) continue;
    empById.set(e.id, e);
    const k = normalizePayeeAliasKey(e.employee_name);
    if (!k) continue;
    const prev = employeesByNorm.get(k);
    if (!prev || (!e.end_date && prev.end_date)) {
      employeesByNorm.set(k, e);
    }
  }

  const expById = new Map();
  const contrById = new Map();
  const contractorsByNorm = new Map();
  for (const c of allOutItems) {
    if (!c?.id) continue;
    const isExp =
      c.section === "expense" || (Number(c.sheet_row_num) >= 126 && Number(c.sheet_row_num) <= 223);
    if (isExp) {
      expById.set(c.id, c);
    } else if (c.section === "contractor") {
      contrById.set(c.id, c);
      const k = normalizePayeeAliasKey(c.name);
      if (k && !contractorsByNorm.has(k)) contractorsByNorm.set(k, c);
    }
  }

  const externalPayeesByNorm = new Map();
  for (const ep of clientConfig.externalPayees || []) {
    const k = normalizePayeeAliasKey(ep?.name);
    if (k && !externalPayeesByNorm.has(k)) externalPayeesByNorm.set(k, ep);
  }

  const aliasesByNorm = new Map();
  for (const al of aliases) {
    if (al?.alias_normalized) aliasesByNorm.set(al.alias_normalized, al);
  }
  const knownSingleKeys = new Set([
    ...aliasesByNorm.keys(),
    ...employeesByNorm.keys(),
    ...externalPayeesByNorm.keys(),
    ...contractorsByNorm.keys(),
  ]);

  const resolveExpenseRowForPayee = async ({
    preferredItemId = null,
    costType = "delivery",
    vatFlag = "No",
  } = {}) => {
    if (preferredItemId && expById.has(preferredItemId)) {
      return expById.get(preferredItemId);
    }
    return ensureCommissionExpenseRow_({
      supabase,
      clientId,
      clientName: clientName || tenantKeyInfo?.client_name || "",
      costType,
      preferredItemId,
      clientConfig,
      vatFlag,
      existingItems: allOutItems,
      dryRun,
    });
  };

  const resolvePayee = async (rawName) => {
    const extracted = extractCrmCommissionPayeeName(rawName);
    const clean = sanitizeJsonStringField(extracted || rawName || "").slice(0, 160);
    const norm = normalizePayeeAliasKey(clean);
    if (!norm) {
      return {
        payeeType: "unlinked",
        employeeId: null,
        outgoingItemId: null,
        payeeDisplayName: "Unassigned CRM payee",
      };
    }
    const alias = aliasesByNorm.get(norm);
    if (alias) {
      if (alias.payee_type === "employee" && alias.employee_id && empById.has(alias.employee_id)) {
        const emp = empById.get(alias.employee_id);
        return {
          payeeType: "employee",
          employeeId: emp.id,
          outgoingItemId: null,
          payeeDisplayName: String(emp.employee_name || clean).trim(),
        };
      }
      if (alias.payee_type === "contractor") {
        const aliasTargetName =
          (isPrototypeSafeKey(norm) && clientConfig.aliasTargetNames?.[norm]) || "";
        const contr = alias.outgoing_item_id ? contrById.get(alias.outgoing_item_id) || null : null;
        const expRow = await resolveExpenseRowForPayee({
          preferredItemId: alias.outgoing_item_id && expById.has(alias.outgoing_item_id) ? alias.outgoing_item_id : null,
          costType: "delivery",
        });
        const displayName = String(
          aliasTargetName ||
            externalPayeesByNorm.get(norm)?.name ||
            contr?.name ||
            clean
        ).trim();
        return {
          payeeType: "contractor",
          employeeId: null,
          outgoingItemId: expRow?.id || alias.outgoing_item_id || null,
          payeeDisplayName: displayName,
        };
      }
    }
    if (employeesByNorm.has(norm)) {
      const emp = employeesByNorm.get(norm);
      return {
        payeeType: "employee",
        employeeId: emp.id,
        outgoingItemId: null,
        payeeDisplayName: String(emp.employee_name || clean).trim(),
      };
    }
    if (externalPayeesByNorm.has(norm)) {
      const ep = externalPayeesByNorm.get(norm);
      const expRow = await resolveExpenseRowForPayee({
        costType: ep.defaultCostType || "delivery",
        vatFlag: ep.vatApplicable || "No",
      });
      return {
        payeeType: "contractor",
        employeeId: null,
        outgoingItemId: expRow?.id || null,
        payeeDisplayName: String(ep.name || clean).trim(),
      };
    }
    if (contractorsByNorm.has(norm)) {
      const contr = contractorsByNorm.get(norm);
      const expRow = await resolveExpenseRowForPayee({ costType: "delivery" });
      return {
        payeeType: "contractor",
        employeeId: null,
        outgoingItemId: expRow?.id || contr.id,
        payeeDisplayName: String(contr.name || clean).trim(),
      };
    }
    return {
      payeeType: "unlinked",
      employeeId: null,
      outgoingItemId: null,
      payeeDisplayName: clean,
    };
  };

  let createdCount = 0;
  let updatedCount = 0;
  let linkedCount = 0;
  const logs = [];

  // Pass 1: Self-heal any previously unlinked agreements if a matching employee/external payee/alias now exists
  const unlinkedUpdQueue = [];
  for (const agr of existingAgreements) {
    if (agr.payee_type !== "unlinked") continue;
    const rawCandidate = agr.crm_raw_payee || agr.payee_display_name || "";
    const resolved = await resolvePayee(rawCandidate);
    if (resolved.payeeType === "employee" || resolved.payeeType === "contractor") {
      unlinkedUpdQueue.push({
        id: agr.id,
        patch: {
          payee_type: resolved.payeeType,
          employee_id: resolved.employeeId,
          outgoing_item_id: resolved.outgoingItemId,
          payee_display_name: resolved.payeeDisplayName,
        },
      });
      agr.payee_type = resolved.payeeType;
      agr.employee_id = resolved.employeeId;
      agr.outgoing_item_id = resolved.outgoingItemId;
      agr.payee_display_name = resolved.payeeDisplayName;
      linkedCount++;
      logs.push(`[Commissions] Linked payee '${rawCandidate}' -> ${resolved.payeeDisplayName} (${resolved.payeeType}).`);
    }
  }
  if (!dryRun && unlinkedUpdQueue.length > 0) {
    await runChunkedParallel_(unlinkedUpdQueue, 10, async (item) => {
      const { error: updErr } = await supabase
        .from("pulse_job_commissions")
        .update(item.patch)
        .eq("client_id", clientId)
        .eq("id", item.id);
      if (updErr) throw new Error(`Failed self-healing unlinked commission payee: ${updErr.message}`);
    });
  }

  if (!hasCrmMappings && activeLeadRules.length === 0) {
    if (linkedCount > 0 && !dryRun) {
      const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
      return {
        createdCount: 0,
        updatedCount: 0,
        linkedCount,
        unlinkedCount: existingAgreements.filter((a) => a.payee_type === "unlinked").length,
        logs,
        dirtyDomains: syncRes.dirtyDomains || ["salaries", "outgoings"],
      };
    }
    return {
      ...empty,
      linkedCount,
      unlinkedCount: existingAgreements.filter((a) => a.payee_type === "unlinked").length,
      logs,
    };
  }

  // Index CRM deals
  const headerIndexMap = new Map();
  if (Array.isArray(syncCfg?.crm_raw_headers)) {
    syncCfg.crm_raw_headers.forEach((h, idx) => {
      const cleanH = String(h ?? "").trim().toLowerCase();
      if (cleanH && !headerIndexMap.has(cleanH)) headerIndexMap.set(cleanH, idx);
    });
  }

  const crmByMatchedJobId = new Map();
  const crmByProjectCode = new Map();
  const crmByNamePair = new Map();
  for (const cd of crmDeals) {
    if (cd?.matched_job_id) crmByMatchedJobId.set(cd.matched_job_id, cd);
    const codeKey = normText(cd?.project_code);
    if (codeKey && !crmByProjectCode.has(codeKey)) crmByProjectCode.set(codeKey, cd);
    const pairKey = normalizeCrmDealMatchKey_(cd?.company_name, cd?.deal_name);
    if (pairKey && !crmByNamePair.has(pairKey)) crmByNamePair.set(pairKey, cd);
  }

  // Group jobs by retainer series and index Confirmed project codes to skip archived/superseded Pipeline rows
  const jobsBySeriesId = new Map();
  const confirmedProjectCodes = new Set();
  for (const s of seriesList) {
    if (normText(s?.tab_type) !== "pipeline" && normText(s?.project_code)) {
      confirmedProjectCodes.add(normText(s.project_code));
    }
  }
  for (const j of jobs) {
    if (normText(j?.tab_type) !== "pipeline" && normText(j?.project_code)) {
      confirmedProjectCodes.add(normText(j.project_code));
    }
    if (j?.retainer_series_id) {
      if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
      jobsBySeriesId.get(j.retainer_series_id).push(j);
    }
  }

  // Canonical deal targets (excluding lost 0% or copied-to-Confirmed pipeline deals)
  const dealTargets = [];
  const handledSeriesIds = new Set();
  for (const s of seriesList) {
    if (!s?.id) continue;
    handledSeriesIds.add(s.id);
    const sTab = normText(s.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    const serJobs = jobsBySeriesId.get(s.id) || [];
    if (sTab === "pipeline") {
      if (normText(s.project_code) && confirmedProjectCodes.has(normText(s.project_code))) continue;
      if (
        serJobs.length > 0 &&
        serJobs.every((j) => isCopiedToConfirmedFlag(j.copied_to_confirmed) || normalizeLikelihoodPct(j.likelihood_pct, "pipeline") <= 0)
      ) {
        continue;
      }
    }
    const leadSource = serJobs.find((j) => String(j?.lead_source || "").trim())?.lead_source || "";
    dealTargets.push({
      jobId: null,
      retainerSeriesId: s.id,
      tabType: sTab,
      customerName: String(s.customer_name || "").trim(),
      jobName: String(s.series_name || "").trim(),
      projectCode: String(s.project_code || "").trim(),
      leadSource: String(leadSource || "").trim(),
      isRetainer: true,
      hasLegacyProposalFee: serJobs.some((j) => toNum(j?.jc_prop_succ_fee_pct, 0) > 0 || Boolean(j?.extra_fields?._commissionCrmSkip)),
      memberJobIds: serJobs.map((j) => j.id).filter(Boolean),
    });
  }
  for (const j of jobs) {
    if (!j?.id) continue;
    if (j.retainer_series_id && handledSeriesIds.has(j.retainer_series_id)) continue;
    const jTab = normText(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    if (jTab === "pipeline") {
      if (isCopiedToConfirmedFlag(j.copied_to_confirmed)) continue;
      if (normalizeLikelihoodPct(j.likelihood_pct, "pipeline") <= 0) continue;
      if (normText(j.project_code) && confirmedProjectCodes.has(normText(j.project_code))) continue;
    }
    dealTargets.push({
      jobId: j.id,
      retainerSeriesId: null,
      tabType: jTab,
      customerName: String(j.customer_name || "").trim(),
      jobName: String(j.job_name || "").trim(),
      projectCode: String(j.project_code || "").trim(),
      leadSource: String(j.lead_source || "").trim(),
      isRetainer: Boolean(isRetainerJobRow(j)),
      hasLegacyProposalFee: toNum(j?.jc_prop_succ_fee_pct, 0) > 0 || Boolean(j?.extra_fields?._commissionCrmSkip),
      memberJobIds: [j.id],
    });
  }

  const agreementsByDealKey = new Map();
  for (const agr of existingAgreements) {
    const dk = agr.retainer_series_id ? `series:${agr.retainer_series_id}` : `job:${agr.job_id || ""}`;
    if (!agreementsByDealKey.has(dk)) agreementsByDealKey.set(dk, []);
    agreementsByDealKey.get(dk).push(agr);
  }

  for (const deal of dealTargets) {
    if (deal.hasLegacyProposalFee) continue;
    const dk = deal.retainerSeriesId ? `series:${deal.retainerSeriesId}` : `job:${deal.jobId}`;
    const existingForDeal = agreementsByDealKey.get(dk) || [];

    // Find matching crm_deals_raw row
    let matchedCrm = null;
    for (const jid of deal.memberJobIds) {
      if (crmByMatchedJobId.has(jid)) {
        matchedCrm = crmByMatchedJobId.get(jid);
        break;
      }
    }
    if (!matchedCrm && deal.projectCode) {
      matchedCrm = crmByProjectCode.get(normText(deal.projectCode)) || null;
    }
    if (!matchedCrm) {
      const pk = normalizeCrmDealMatchKey_(deal.customerName, deal.jobName);
      if (pk) matchedCrm = crmByNamePair.get(pk) || null;
    }

    const effectiveLeadSource = String(deal.leadSource || matchedCrm?.lead_source || "").trim();
    const matchingLeadRules = effectiveLeadSource
      ? activeLeadRules.filter((r) => normalizePayeeAliasKey(r.leadSource) === normalizePayeeAliasKey(effectiveLeadSource))
      : [];

    const rawPayeeRaw = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionPayee, headerIndexMap) : "";
    const crmPayeeTokens =
      matchedCrm && cfm.commissionPayee ? extractCrmCommissionPayeeNames(rawPayeeRaw, { knownSingleKeys }) : [];
    const isExplicitBlankOrPlaceholderPayee =
      Boolean(cfm.commissionPayee && String(rawPayeeRaw || "").trim()) && crmPayeeTokens.length === 0;
    const rawRate = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionRateOrAmount, headerIndexMap) : "";
    const rawTerms = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionTerms, headerIndexMap) : "";

    let parsedRate =
      hasCrmMappings && matchedCrm
        ? parseCrmCommissionRateOrAmount(rawRate, {
            headerHint: cfm.commissionRateOrAmount,
            rawTerms,
          })
        : null;
    if (
      !parsedRate &&
      matchedCrm &&
      !cfm.commissionRateOrAmount &&
      crmPayeeTokens.length > 0 &&
      /[%£$€]|\b(?:fixed|flat|gbp|usd|eur)\b/i.test(rawPayeeRaw)
    ) {
      parsedRate = parseCrmCommissionRateOrAmount(rawPayeeRaw, { rawTerms });
    }
    if (
      !parsedRate &&
      matchedCrm &&
      crmPayeeTokens.length > 0 &&
      clientConfig.defaultCalcBasis &&
      clientConfig.defaultCalcBasis !== "none"
    ) {
      if (clientConfig.defaultCalcBasis === "fixed_amount" && clientConfig.defaultFixedAmount > 0) {
        parsedRate = {
          calcBasis: "fixed_amount",
          ratePct: 0,
          fixedAmount: clientConfig.defaultFixedAmount,
        };
      } else if (
        (clientConfig.defaultCalcBasis === "pct_fee_revenue" ||
          clientConfig.defaultCalcBasis === "pct_gross_margin") &&
        clientConfig.defaultRatePct > 0
      ) {
        parsedRate = {
          calcBasis: clientConfig.defaultCalcBasis,
          ratePct: clientConfig.defaultRatePct,
          fixedAmount: 0,
        };
      }
    }
    if (isExplicitBlankOrPlaceholderPayee && !rawRate) {
      parsedRate = null;
    }

    const desiredSpecs = [];

    if (parsedRate && !isExplicitBlankOrPlaceholderPayee) {
      const parsedTerms = parseCrmCommissionTerms(rawTerms, clientConfig);
      const dealIsRetainer = Boolean(deal.retainerSeriesId || deal.isRetainer);
      const clientFallbackName = clientName || tenantKeyInfo?.client_name || "";
      if (crmPayeeTokens.length > 0) {
        const splitRates = splitCommissionRateEvenly(parsedRate, crmPayeeTokens.length);
        for (let idx = 0; idx < crmPayeeTokens.length; idx++) {
          const token = crmPayeeTokens[idx];
          const resolvedPayee = await resolvePayee(token);
          const rateSlice = splitRates[idx] || parsedRate;
          desiredSpecs.push({
            client_id: clientId,
            client_name: clientFallbackName,
            job_id: deal.jobId,
            retainer_series_id: deal.retainerSeriesId,
            tab_type: deal.tabType,
            payee_type: resolvedPayee.payeeType,
            employee_id: resolvedPayee.employeeId,
            outgoing_item_id: resolvedPayee.outgoingItemId,
            payee_display_name: resolvedPayee.payeeDisplayName,
            calc_basis: rateSlice.calcBasis,
            rate_pct: rateSlice.ratePct,
            fixed_amount: rateSlice.fixedAmount,
            payment_trigger: parsedTerms.paymentTrigger,
            spread_months: parsedTerms.spreadMonths,
            spread_anchor: parsedTerms.spreadAnchor,
            retainer_duration_mode: dealIsRetainer ? parsedTerms.retainerDurationMode : "ongoing",
            retainer_duration_months: dealIsRetainer ? parsedTerms.retainerDurationMonths : null,
            timing_override_mode: "inherit",
            source: "crm",
            crm_locked: false,
            crm_raw_payee: sanitizeJsonStringField(token).slice(0, 160),
            crm_raw_rate: sanitizeJsonStringField(rawRate).slice(0, 160),
            crm_raw_terms: sanitizeJsonStringField(rawTerms).slice(0, 240),
            notes: "",
          });
        }
      } else {
        let resolvedPayee;
        if (matchingLeadRules.length > 0) {
          const r = matchingLeadRules[0];
          if (r.payeeType === "employee" && r.employeeId && empById.has(r.employeeId)) {
            const emp = empById.get(r.employeeId);
            resolvedPayee = {
              payeeType: "employee",
              employeeId: emp.id,
              outgoingItemId: null,
              payeeDisplayName: String(emp.employee_name || r.payeeDisplayName || "").trim(),
            };
          } else if (r.payeeType === "contractor") {
            const expRow = await resolveExpenseRowForPayee({
              preferredItemId: r.outgoingItemId && expById.has(r.outgoingItemId) ? r.outgoingItemId : null,
              costType: "delivery",
            });
            const contr = r.outgoingItemId ? contrById.get(r.outgoingItemId) : null;
            resolvedPayee = {
              payeeType: "contractor",
              employeeId: null,
              outgoingItemId: expRow?.id || r.outgoingItemId || null,
              payeeDisplayName: String(r.payeeDisplayName || contr?.name || "").trim(),
            };
          } else {
            resolvedPayee = await resolvePayee(r.payeeDisplayName);
          }
        } else {
          resolvedPayee = await resolvePayee("");
        }

        desiredSpecs.push({
          client_id: clientId,
          client_name: clientFallbackName,
          job_id: deal.jobId,
          retainer_series_id: deal.retainerSeriesId,
          tab_type: deal.tabType,
          payee_type: resolvedPayee.payeeType,
          employee_id: resolvedPayee.employeeId,
          outgoing_item_id: resolvedPayee.outgoingItemId,
          payee_display_name: resolvedPayee.payeeDisplayName,
          calc_basis: parsedRate.calcBasis,
          rate_pct: parsedRate.ratePct,
          fixed_amount: parsedRate.fixedAmount,
          payment_trigger: parsedTerms.paymentTrigger,
          spread_months: parsedTerms.spreadMonths,
          spread_anchor: parsedTerms.spreadAnchor,
          retainer_duration_mode: dealIsRetainer ? parsedTerms.retainerDurationMode : "ongoing",
          retainer_duration_months: dealIsRetainer ? parsedTerms.retainerDurationMonths : null,
          timing_override_mode: "inherit",
          source: "crm",
          crm_locked: false,
          crm_raw_payee: sanitizeJsonStringField(rawPayeeRaw).slice(0, 160),
          crm_raw_rate: sanitizeJsonStringField(rawRate).slice(0, 160),
          crm_raw_terms: sanitizeJsonStringField(rawTerms).slice(0, 240),
          notes: "",
        });
      }
    } else if (matchingLeadRules.length > 0 && !isExplicitBlankOrPlaceholderPayee) {
      // Only apply lead-source rules if no manual or explicit CRM agreement exists on the deal
      const hasHigherPriorityAgr = existingForDeal.some(
        (a) => a.source === "manual" || a.source === "crm" || Boolean(a.crm_locked)
      );
      if (!hasHigherPriorityAgr) {
        for (const r of matchingLeadRules) {
          const hasRate = r.calcBasis === "fixed_amount" ? r.fixedAmount > 0 : r.ratePct > 0;
          if (!hasRate) continue;
          let resolvedPayee = null;
          if (r.payeeType === "employee" && r.employeeId && empById.has(r.employeeId)) {
            const emp = empById.get(r.employeeId);
            resolvedPayee = {
              payeeType: "employee",
              employeeId: emp.id,
              outgoingItemId: null,
              payeeDisplayName: String(emp.employee_name || r.payeeDisplayName || "").trim(),
            };
          } else if (r.payeeType === "contractor") {
            const expRow = await resolveExpenseRowForPayee({
              preferredItemId: r.outgoingItemId && expById.has(r.outgoingItemId) ? r.outgoingItemId : null,
              costType: "delivery",
            });
            const contr = r.outgoingItemId ? contrById.get(r.outgoingItemId) : null;
            resolvedPayee = {
              payeeType: "contractor",
              employeeId: null,
              outgoingItemId: expRow?.id || r.outgoingItemId || null,
              payeeDisplayName: String(r.payeeDisplayName || contr?.name || "").trim(),
            };
          } else {
            resolvedPayee = await resolvePayee(r.payeeDisplayName);
          }

          desiredSpecs.push({
            client_id: clientId,
            client_name: clientName || tenantKeyInfo?.client_name || "",
            job_id: deal.jobId,
            retainer_series_id: deal.retainerSeriesId,
            tab_type: deal.tabType,
            payee_type: resolvedPayee.payeeType,
            employee_id: resolvedPayee.employeeId,
            outgoing_item_id: resolvedPayee.outgoingItemId,
            payee_display_name: resolvedPayee.payeeDisplayName,
            calc_basis: r.calcBasis,
            rate_pct: r.ratePct,
            fixed_amount: r.fixedAmount,
            payment_trigger: r.paymentTrigger,
            spread_months: r.spreadMonths,
            spread_anchor: r.spreadAnchor,
            retainer_duration_mode: deal.retainerSeriesId ? r.retainerDurationMode : "ongoing",
            retainer_duration_months: deal.retainerSeriesId ? r.retainerDurationMonths : null,
            timing_override_mode: "inherit",
            source: "lead_source_rule",
            crm_locked: false,
            crm_raw_payee: sanitizeJsonStringField(resolvedPayee.payeeDisplayName).slice(0, 160),
            crm_raw_rate: "",
            crm_raw_terms: sanitizeJsonStringField(`Lead source: ${r.leadSource}`).slice(0, 240),
            notes: "",
          });
        }
      }
    }

    const crmDesiredList = desiredSpecs.filter((d) => d.source === "crm");
    if (crmDesiredList.length > 0 && existingForDeal.some((a) => Boolean(a.crm_locked))) {
      continue;
    }

    const matchedExistingAutoIds = new Set();
    const singleCrmDesired = crmDesiredList.length === 1;
    const existingAutoList = existingForDeal.filter((a) => a.source === "crm" || a.source === "lead_source_rule");
    const singleExistingAuto = existingAutoList.length === 1;

    for (const desired of desiredSpecs) {
      if (desired.source === "crm") {
        const duplicateManual = existingForDeal.find(
          (a) =>
            a.source === "manual" &&
            ((desired.employee_id && a.employee_id === desired.employee_id) ||
              (desired.outgoing_item_id &&
                a.outgoing_item_id === desired.outgoing_item_id &&
                normalizePayeeAliasKey(a.payee_display_name) === normalizePayeeAliasKey(desired.payee_display_name)))
        );
        if (duplicateManual) continue;

        const desiredRawNorm = normalizePayeeAliasKey(desired.crm_raw_payee);
        const desiredDispNorm = normalizePayeeAliasKey(desired.payee_display_name);
        const existingAuto =
          existingForDeal.find(
            (a) =>
              (a.source === "crm" || a.source === "lead_source_rule") &&
              !a.crm_locked &&
              !matchedExistingAutoIds.has(a.id) &&
              ((desired.employee_id && a.employee_id === desired.employee_id) ||
                (desiredRawNorm && normalizePayeeAliasKey(a.crm_raw_payee) === desiredRawNorm) ||
                (desired.payee_type !== "unlinked" &&
                  desiredDispNorm &&
                  normalizePayeeAliasKey(a.payee_display_name) === desiredDispNorm))
          ) ||
          (singleCrmDesired && singleExistingAuto && !existingAutoList[0].crm_locked && !matchedExistingAutoIds.has(existingAutoList[0].id)
            ? existingAutoList[0]
            : null);

        if (existingAuto) {
          matchedExistingAutoIds.add(existingAuto.id);
          if (!crmAgreementFieldsDiffer_(existingAuto, desired)) continue;
          if (!dryRun) {
            const { error: updErr } = await supabase
              .from("pulse_job_commissions")
              .update(desired)
              .eq("client_id", clientId)
              .eq("id", existingAuto.id);
            if (updErr) throw new Error(`Failed updating CRM commission agreement: ${updErr.message}`);
          }
          Object.assign(existingAuto, desired);
          updatedCount++;
          logs.push(
            `[Commissions] Updated CRM commission on ${deal.customerName || "Client"} — ${deal.jobName || "Job"} (${desired.payee_display_name}).`
          );
          continue;
        }
      } else if (desired.source === "lead_source_rule") {
        const existingRule = existingForDeal.find(
          (a) =>
            a.source === "lead_source_rule" &&
            !matchedExistingAutoIds.has(a.id) &&
            ((desired.employee_id && a.employee_id === desired.employee_id) ||
              (desired.outgoing_item_id && a.outgoing_item_id === desired.outgoing_item_id) ||
              normalizePayeeAliasKey(a.payee_display_name) === normalizePayeeAliasKey(desired.payee_display_name))
        );
        if (existingRule) {
          matchedExistingAutoIds.add(existingRule.id);
          if (existingRule.crm_locked) continue;
          if (!crmAgreementFieldsDiffer_(existingRule, desired)) continue;
          if (!dryRun) {
            const { error: updErr } = await supabase
              .from("pulse_job_commissions")
              .update(desired)
              .eq("client_id", clientId)
              .eq("id", existingRule.id);
            if (updErr) throw new Error(`Failed updating lead-source commission: ${updErr.message}`);
          }
          Object.assign(existingRule, desired);
          updatedCount++;
          logs.push(
            `[Commissions] Updated lead-source rule commission on ${deal.customerName || "Client"} — ${deal.jobName || "Job"} (${desired.payee_display_name}).`
          );
          continue;
        }
      }

      if (!dryRun) {
        const { data: inserted, error: insErr } = await supabase
          .from("pulse_job_commissions")
          .insert(desired)
          .select("id")
          .single();
        if (insErr) throw new Error(`Failed creating CRM commission agreement: ${insErr.message}`);
        const newRow = { ...desired, id: inserted?.id };
        existingForDeal.push(newRow);
        existingAgreements.push(newRow);
        if (inserted?.id) matchedExistingAutoIds.add(inserted.id);
      }
      createdCount++;
      logs.push(
        `[Commissions] Attached ${desired.source === "crm" ? "CRM" : "lead-source"} commission on ${deal.customerName || "Client"} — ${deal.jobName || "Job"} (${desired.payee_display_name}${desired.payee_type === "unlinked" ? " — unlinked" : ""}).`
      );
    }

    // Remove obsolete unlocked CRM split rows when a multi-payee CRM cell drops co-payees
    if (crmDesiredList.length > 0) {
      const staleAutoRows = existingForDeal.filter(
        (a) =>
          (a.source === "crm" || a.source === "lead_source_rule") &&
          !a.crm_locked &&
          a.id &&
          !matchedExistingAutoIds.has(a.id) &&
          !lockedCommissionIds.has(a.id)
      );
      if (!dryRun && staleAutoRows.length > 0) {
        const staleIds = staleAutoRows.map((s) => s.id);
        const { data: staleInsts } = await fetchAllPagedRows(() =>
          supabase
            .from("pulse_job_commission_instalments")
            .select("id")
            .eq("client_id", clientId)
            .in("commission_id", staleIds)
        );
        const staleInstIds = (staleInsts || []).map((i) => i?.id).filter(Boolean);
        for (let i = 0; i < staleInstIds.length; i += 200) {
          await supabase
            .from("pulse_contractor_entries")
            .delete()
            .eq("client_id", clientId)
            .in("commission_instalment_id", staleInstIds.slice(i, i + 200));
        }
        for (let i = 0; i < staleIds.length; i += 200) {
          const chunkIds = staleIds.slice(i, i + 200);
          await supabase
            .from("pulse_job_commission_instalments")
            .delete()
            .eq("client_id", clientId)
            .in("commission_id", chunkIds);
          const { error: delAgrErr } = await supabase
            .from("pulse_job_commissions")
            .delete()
            .eq("client_id", clientId)
            .in("id", chunkIds);
          if (delAgrErr) throw new Error(`Failed removing stale CRM split commission: ${delAgrErr.message}`);
        }
      }
      for (const stale of staleAutoRows) {
        const idxInDeal = existingForDeal.indexOf(stale);
        if (idxInDeal >= 0) existingForDeal.splice(idxInDeal, 1);
        const idxInAll = existingAgreements.indexOf(stale);
        if (idxInAll >= 0) existingAgreements.splice(idxInAll, 1);
        updatedCount++;
        logs.push(
          `[Commissions] Removed stale CRM split commission on ${deal.customerName || "Client"} — ${deal.jobName || "Job"} (${stale.payee_display_name || "Unlinked"}).`
        );
      }
    }
  }

  let dirtyDomains = [];
  if (!dryRun && (createdCount > 0 || updatedCount > 0 || linkedCount > 0)) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes.dirtyDomains || ["salaries", "outgoings"];
  }

  const unlinkedCount = existingAgreements.filter((a) => a.payee_type === "unlinked").length;
  return {
    createdCount,
    updatedCount,
    linkedCount,
    unlinkedCount,
    logs,
    dirtyDomains,
  };
}

// ============================================================================
// SCENARIO PLANNING COMMISSION MODEL BUILDER (`key-data.js`)
// ============================================================================

function splitAmountByDeliveryPct_(amt, delFrac) {
  const clean = round2(amt);
  if (Math.abs(clean) < 0.005) return { del: 0, nonDel: 0 };
  const f = Math.max(0, Math.min(1, toNum(delFrac, 1)));
  if (f >= 0.9999) return { del: clean, nonDel: 0 };
  if (f <= 0.0001) return { del: 0, nonDel: clean };
  const del = round2(clean * f);
  return { del, nonDel: round2(clean - del) };
}

function addToYmBucket_(obj, ym, delta) {
  if (!ISO_YM_RE.test(String(ym || "")) || !isPrototypeSafeKey(ym)) return;
  const d = round2(delta);
  if (Math.abs(d) < 0.005) return;
  const next = round2((Number(obj[ym]) || 0) + d);
  if (Math.abs(next) < 0.005) delete obj[ym];
  else obj[ym] = next;
}

function addToNestedYmBucket_(obj, ym, nameKey, delta) {
  if (!ISO_YM_RE.test(String(ym || "")) || !isPrototypeSafeKey(ym)) return;
  const cleanName = String(nameKey || "").trim();
  if (!cleanName || !isPrototypeSafeKey(cleanName)) return;
  const d = round2(delta);
  if (Math.abs(d) < 0.005) return;
  if (!obj[ym]) obj[ym] = {};
  const next = round2((Number(obj[ym][cleanName]) || 0) + d);
  if (Math.abs(next) < 0.005) {
    delete obj[ym][cleanName];
    if (Object.keys(obj[ym]).length === 0) delete obj[ym];
  } else {
    obj[ym][cleanName] = next;
  }
}

/**
 * Builds the Scenario Planning commission model for `/api/portal/key-data` so
 * toggling pipeline deals ("Assume confirmed" / "Include") dynamically updates
 * P&L, marginal UK NIC/Pension, Cash Runway, VAT, popovers, and expansions.
 */
export async function buildPortalScenarioCommissionsModel({
  supabase = null,
  clientId,
  clientName = "",
  portalPipelineJobs = [],
  tenantKeyInfo = null,
  relBundle = null,
  relInputsBundle = null,
  series = null,
  vatRate = 0.2,
  todayYmd = "",
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) return null;
  if (!Array.isArray(portalPipelineJobs) || portalPipelineJobs.length === 0) return null;

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return null;

  const schema = await checkCommissionsSchemaStatus(sb);
  if (!schema.schemaReady) return null;

  const activePortalPipeJobs = portalPipelineJobs.filter((j) => {
    if (!j || typeof j !== "object") return false;
    if (isCopiedToConfirmedFlag(j.copiedToConfirmed || j.copiedToConf)) return false;
    const rawL = String(j.likelihood ?? "").trim();
    if (rawL === "") return true;
    const n = parseFloat(rawL.replace("%", ""));
    return Number.isNaN(n) || n > 0;
  });
  if (activePortalPipeJobs.length === 0) return null;

  const portalJobByUuid = new Map();
  const portalJobBySeriesId = new Map();
  for (const pj of activePortalPipeJobs) {
    if (pj.jobUuid) portalJobByUuid.set(String(pj.jobUuid), pj);
    if (pj.retainerSeriesId) portalJobBySeriesId.set(String(pj.retainerSeriesId), pj);
  }

  const { data: agrRows, error: agrErr } = await sb
    .from("pulse_job_commissions")
    .select(
      "id, client_id, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, spread_months, spread_anchor, retainer_duration_mode, retainer_duration_months, timing_override_mode, timing_cutoff_day, timing_lag_days, sort_order"
    )
    .eq("client_id", clientId)
    .order("sort_order", { ascending: true });
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) return null;
    throw new Error(`Failed loading commissions for scenario model: ${agrErr.message}`);
  }
  const allAgreements = agrRows || [];
  if (allAgreements.length === 0) return null;

  const preloadedDbJobs = relBundle
    ? [...(relBundle.jobsByTab?.Confirmed || []), ...(relBundle.jobsByTab?.Pipeline || [])]
    : null;
  const dbJobs =
    preloadedDbJobs ||
    (
      await fetchAllPagedRows(() =>
        sb
          .from("pulse_jobs")
          .select(
            "id, tab_type, job_type, customer_name, job_name, retainer_series_id, start_date, end_date, likelihood_pct, copied_to_confirmed, uneven_split"
          )
          .eq("client_id", clientId)
      )
    ).data ||
    [];

  const dbJobsById = new Map(dbJobs.filter((j) => j?.id).map((j) => [String(j.id), j]));
  const matchAgreementToPortalJob = (agr) => {
    if (!agr) return null;
    if (agr.job_id && portalJobByUuid.has(String(agr.job_id))) {
      return portalJobByUuid.get(String(agr.job_id));
    }
    if (agr.retainer_series_id && portalJobBySeriesId.has(String(agr.retainer_series_id))) {
      return portalJobBySeriesId.get(String(agr.retainer_series_id));
    }
    if (agr.job_id) {
      const dbJ = dbJobsById.get(String(agr.job_id));
      if (dbJ?.retainer_series_id && portalJobBySeriesId.has(String(dbJ.retainer_series_id))) {
        return portalJobBySeriesId.get(String(dbJ.retainer_series_id));
      }
    }
    return null;
  };

  const agreementsByPortalJobId = new Map();
  let matchedCount = 0;
  for (const agr of allAgreements) {
    const pj = matchAgreementToPortalJob(agr);
    if (!pj) continue;
    const pjKey = String(pj.id);
    if (!agreementsByPortalJobId.has(pjKey)) agreementsByPortalJobId.set(pjKey, []);
    agreementsByPortalJobId.get(pjKey).push(agr);
    matchedCount++;
  }
  if (matchedCount === 0) return null;

  const hasFullEmployees_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "fte_salary") &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct") &&
    Object.prototype.hasOwnProperty.call(arr[0], "raw_scalars");
  const hasFullOutgoingItems_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "vat_applicable") &&
    Object.prototype.hasOwnProperty.call(arr[0], "payment_timing") &&
    Object.prototype.hasOwnProperty.call(arr[0], "invoice_timing") &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct");

  const preloadedEmployees = hasFullEmployees_(relInputsBundle?.employees)
    ? relInputsBundle.employees
    : hasFullEmployees_(series?.inputs?.employees)
      ? series.inputs.employees
      : null;
  const preloadedOutgoingItems = hasFullOutgoingItems_(relInputsBundle?.outgoingItems)
    ? relInputsBundle.outgoingItems
    : hasFullOutgoingItems_(series?.inputs?.outgoingItems)
      ? series.inputs.outgoingItems
      : null;

  const [
    instRes,
    loadedTki,
    ymLookups,
    empData,
    outData,
    vatActData,
    outTxnData,
    seriesData,
    periodsData,
  ] = await Promise.all([
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_commission_instalments")
        .select(
          "id, commission_id, job_id, retainer_period_id, job_invoice_id, accounting_direct_cost_id, instalment_index, status, trigger_date, scheduled_ym, payment_date, unweighted_amount, likelihood_pct, effective_amount, paid_month_ym, description"
        )
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo
      ? Promise.resolve(tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo)
      : loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null),
    loadClientYmLookups_({ clientId, clientName }, sb).catch(() => null),
    preloadedEmployees
      ? Promise.resolve(preloadedEmployees)
      : sb
          .from("pulse_employees")
          .select(
            "id, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_ym_overrides, monthly_overrides, raw_scalars"
          )
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    preloadedOutgoingItems
      ? Promise.resolve(preloadedOutgoingItems)
      : sb
          .from("pulse_outgoing_items")
          .select(
            "id, sheet_row_num, section, row_type, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, raw_scalars"
          )
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals
      ? Promise.resolve(series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals)
      : sb
          .from("pulse_vat_period_actuals")
          .select("period_ym, is_reconciled")
          .eq("client_id", clientId)
          .then((r) => r.data || [], () => []),
    series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions
      ? Promise.resolve(series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions)
      : fetchAllPagedRows(() =>
          sb.from("pulse_outgoing_period_transactions").select("period_ym").eq("client_id", clientId)
        ).then((r) => r.data || [], () => []),
    relBundle?.relLookup?.seriesById instanceof Map
      ? Promise.resolve([...relBundle.relLookup.seriesById.values()])
      : sb
          .from("pulse_retainer_series")
          .select("id, tab_type, series_type, customer_name, series_name, metadata")
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    relBundle?.retainerPeriodsByJobId instanceof Map
      ? Promise.resolve(
          [...relBundle.retainerPeriodsByJobId.values()].flat().filter((p, idx, arr) =>
            p?.id ? arr.findIndex((x) => x?.id === p.id) === idx : true
          )
        )
      : fetchAllPagedRows(() =>
          sb
            .from("pulse_retainer_periods")
            .select("id, retainer_series_id, job_id, period_index, period_ym, start_date")
            .eq("client_id", clientId)
        ).then((r) => r.data || []),
  ]);

  if (instRes.error) {
    if (isMissingCommissionsSchemaError(instRes.error)) return null;
    throw new Error(`Failed loading commission instalments for scenarios: ${instRes.error.message}`);
  }

  const instalments = instRes.data || [];
  const tki = loadedTki || {};
  const employees = empData || [];
  const outgoingItems = outData || [];
  const clientConfig = normalizeClientCommissionsConfig(tki?.key_info_extra?.commissions);
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();
  const closedActualYms = buildClosedActualMonthsSet(vatActData || [], outTxnData || []);
  const firstOpenForecastYm = resolveFirstOpenForecastYm(closedActualYms);

  const effVatRate = Number.isFinite(Number(vatRate)) && Number(vatRate) >= 0 ? Number(vatRate) : 0.2;
  const isAccrualVat =
    String(tki?.vat_payment_scheme || tki?.vat_scheme || "Accrual").trim().toLowerCase() !== "cash";
  const isNotesMode = String(
    tki?.cashflow_contractors_method ?? tki?.contractors_method ?? "Notes metadata"
  )
    .trim()
    .toLowerCase()
    .includes("notes");
  const payeCycle = String(tki?.paye_cycle || "Monthly").trim();

  const outById = new Map(outgoingItems.filter((o) => o?.id).map((o) => [String(o.id), o]));
  const empById = new Map(
    employees.filter((e) => e?.id && !isSystemCommissionEmployeeRow(e)).map((e) => [String(e.id), e])
  );
  const seriesById = new Map((seriesData || []).filter((s) => s?.id).map((s) => [String(s.id), s]));

  const periodsBySeriesId = new Map();
  for (const p of periodsData || []) {
    if (!p?.retainer_series_id) continue;
    const sid = String(p.retainer_series_id);
    if (!periodsBySeriesId.has(sid)) periodsBySeriesId.set(sid, []);
    periodsBySeriesId.get(sid).push(p);
  }

  const jobsBySeriesId = new Map();
  for (const j of dbJobs) {
    if (!j?.retainer_series_id) continue;
    const sid = String(j.retainer_series_id);
    if (!jobsBySeriesId.has(sid)) jobsBySeriesId.set(sid, []);
    jobsBySeriesId.get(sid).push(j);
  }

  const instByCommId = new Map();
  for (const inst of instalments) {
    if (!inst || inst.status === "cancelled") continue;
    if (!instByCommId.has(inst.commission_id)) instByCommId.set(inst.commission_id, []);
    instByCommId.get(inst.commission_id).push(inst);
  }

  const salLookup = ymLookups?.Salaries || { colToKey: new Map(), keyToCol: new Map(), baseYmToCol: new Map() };
  const hasEmployeeActualPayrollForYm_ = (emp, ym) => {
    const monthlyYmOverrides =
      emp?.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? emp.monthly_ym_overrides : {};
    const colOverrides =
      emp?.monthly_overrides && typeof emp.monthly_overrides === "object" ? emp.monthly_overrides : {};
    const forecastMap = isEmployeeForecastOverrideMap(emp?.raw_scalars);
    const hasAnyYmOverride = SALARIES_SUBCOL_KEYS.some((sub) => {
      const v = monthlyYmOverrides[`${ym}:${sub}`];
      return v !== undefined && v !== null && String(v).trim() !== "";
    });
    const startColIdx = salLookup?.baseYmToCol?.get(ym);
    const hasAnyColOverride =
      Number.isInteger(startColIdx) &&
      SALARIES_SUBCOL_KEYS.some((_, k) => {
        const v = colOverrides[String(startColIdx + k)];
        return v !== undefined && v !== null && String(v).trim() !== "";
      });
    return (hasAnyYmOverride || hasAnyColOverride) && !Boolean(forecastMap[ym]);
  };

  const fyCount = Math.max(3, Number(tki?.fy_count) || 3, Number(series?.fyCount) || 3);
  const fyCalendar = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount }) : null;

  const byJob = {};
  const aliases = {};
  const employeePipelineMap = new Map(); // empId -> { emp, agreements: [{ portalJob, agr, insts }] }

  for (const pj of activePortalPipeJobs) {
    const pjKey = String(pj.id);
    const jobAgrs = agreementsByPortalJobId.get(pjKey) || [];
    if (jobAgrs.length === 0) continue;

    let totalUnweightedCommission = 0;
    let totalEffectiveCommission = 0;

    const createEmptyExtMode = () => ({
      pnlDelExp: {},
      pnlNonDelExp: {},
      pnlDelStaff: {},
      pnlNonDelStaff: {},
      expByCategoryDel: {},
      expByCategoryNonDel: {},
      contractorByNameDel: {},
      contractorByNameNonDel: {},
      cashExpNet: {},
      cashExpVat: {},
      inputVat: {},
    });
    const extModel = {
      weighted: createEmptyExtMode(),
      confirmed: createEmptyExtMode(),
    };
    let hasExternal = false;
    let hasEmployee = false;

    for (const agr of jobAgrs) {
      const agrInsts = instByCommId.get(agr.id) || [];
      for (const inst of agrInsts) {
        totalUnweightedCommission = round2(totalUnweightedCommission + toNum(inst.unweighted_amount, 0));
        totalEffectiveCommission = round2(totalEffectiveCommission + toNum(inst.effective_amount, 0));
      }

      if (agr.payee_type === "employee" && agr.employee_id && empById.has(String(agr.employee_id))) {
        const empId = String(agr.employee_id);
        if (!employeePipelineMap.has(empId)) {
          employeePipelineMap.set(empId, { emp: empById.get(empId), items: [] });
        }
        employeePipelineMap.get(empId).items.push({ portalJob: pj, agr, insts: agrInsts });
        hasEmployee = true;
        continue;
      }

      if (agr.payee_type === "contractor" && agr.outgoing_item_id && outById.has(String(agr.outgoing_item_id))) {
        const item = outById.get(String(agr.outgoing_item_id));
        if (isAnySystemCommissionExpenseRow_(item)) continue;
        hasExternal = true;

        const isExpenseRow =
          item.section === "expense" ||
          (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
        const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
        const catName = sanitizeSpreadsheetTerms(String(item.name || "Referral fees").trim() || "Referral fees");
        const isVatApplicable = String(item.vat_applicable || "No").trim().toLowerCase() === "yes";
        const isPayNextMonth = String(item.payment_timing || "").trim().toLowerCase() === "next";
        const isInvNextMonth = String(item.invoice_timing || "").trim().toLowerCase() === "next";

        const dbJob = agr.job_id ? dbJobsById.get(String(agr.job_id)) || null : null;
        const seriesObj = agr.retainer_series_id
          ? seriesById.get(String(agr.retainer_series_id)) || null
          : dbJob?.retainer_series_id
            ? seriesById.get(String(dbJob.retainer_series_id)) || null
            : null;
        const seriesPeriods = seriesObj ? periodsBySeriesId.get(String(seriesObj.id)) || [] : [];
        const seriesJobs = seriesObj ? jobsBySeriesId.get(String(seriesObj.id)) || [] : [];

        for (const modeKey of ["weighted", "confirmed"]) {
          const target = extModel[modeKey];
          const baselineByYm = {};
          const modeInsts = [];

          for (const inst of agrInsts) {
            if (!isExpenseRow && inst.accounting_direct_cost_id) continue;
            const amt = round2(
              toNum(modeKey === "confirmed" ? inst.unweighted_amount : inst.effective_amount, 0)
            );
            if (amt <= 0) continue;

            const scheduledYm = String(inst.scheduled_ym || "").trim();
            if (!ISO_YM_RE.test(scheduledYm)) continue;

            let projectedYm = scheduledYm;
            if (isExpenseRow && closedActualYms.has(scheduledYm)) {
              if (inst.status === "invoiced" || inst.status === "paid") continue;
              if (!firstOpenForecastYm) continue;
              projectedYm = firstOpenForecastYm;
            }

            modeInsts.push({ ...inst, effective_amount: amt });
            addToYmBucket_(baselineByYm, projectedYm, amt);

            const { del, nonDel } = splitAmountByDeliveryPct_(amt, delFrac);
            if (isExpenseRow) {
              addToYmBucket_(target.pnlDelExp, projectedYm, del);
              addToYmBucket_(target.pnlNonDelExp, projectedYm, nonDel);
              addToNestedYmBucket_(target.expByCategoryDel, projectedYm, catName, del);
              addToNestedYmBucket_(target.expByCategoryNonDel, projectedYm, catName, nonDel);
            } else {
              addToYmBucket_(target.pnlDelStaff, projectedYm, del);
              addToYmBucket_(target.pnlNonDelStaff, projectedYm, nonDel);
              addToNestedYmBucket_(target.contractorByNameDel, projectedYm, catName, del);
              addToNestedYmBucket_(target.contractorByNameNonDel, projectedYm, catName, nonDel);
            }

            let cashPayYm = isPayNextMonth ? addMonthsToYm(projectedYm, 1) : projectedYm;
            if (!isExpenseRow && isNotesMode) {
              const directPayYm = toIsoYmdFromAny(inst.payment_date, "").slice(0, 7);
              if (ISO_YM_RE.test(directPayYm)) cashPayYm = directPayYm;
            }
            addToYmBucket_(target.cashExpNet, cashPayYm, amt);
            if (isVatApplicable) {
              const vatAmt = round2(amt * effVatRate);
              addToYmBucket_(target.cashExpVat, cashPayYm, vatAmt);
              const invYm = isInvNextMonth ? addMonthsToYm(projectedYm, 1) : projectedYm;
              const vatYm = isAccrualVat ? invYm : cashPayYm;
              addToYmBucket_(target.inputVat, vatYm, vatAmt);
            }
          }

          if (isJobDurationMode && modeInsts.length > 0) {
            const spreadRes = computeAgreementJobDurationPnlSpread({
              agreement: agr,
              instalments: modeInsts,
              job: dbJob,
              retainerSeries: seriesObj,
              retainerPeriods: seriesPeriods,
              seriesJobs,
              tenantKeyInfo: tki,
              todayYmd: resolvedTodayYmd,
            });
            const allYms = new Set([...spreadRes.byYm.keys(), ...Object.keys(baselineByYm)]);
            for (const ym of allYms) {
              const spAmt = round2(spreadRes.byYm.get(ym) || 0);
              const baseAmt = round2(baselineByYm[ym] || 0);
              const diff = round2(spAmt - baseAmt);
              if (Math.abs(diff) < 0.005) continue;
              const { del, nonDel } = splitAmountByDeliveryPct_(diff, delFrac);
              addToYmBucket_(target.pnlDelExp, ym, del);
              addToYmBucket_(target.pnlNonDelExp, ym, nonDel);
              addToNestedYmBucket_(target.expByCategoryDel, ym, SYSTEM_COMM_PHASING_DELIVERY_NAME, del);
              addToNestedYmBucket_(target.expByCategoryNonDel, ym, SYSTEM_COMM_PHASING_NONDELIVERY_NAME, nonDel);
            }
          }
        }
      }
    }

    if (jobAgrs.length > 0) {
      byJob[pjKey] = {
        portalJobId: pjKey,
        summary: {
          totalUnweightedCommission,
          totalEffectiveCommission,
          agreementCount: jobAgrs.length,
        },
        ...(hasExternal ? { external: extModel } : {}),
        hasEmployee,
      };
      if (pj.jobUuid) aliases[String(pj.jobUuid)] = pjKey;
      if (pj.retainerSeriesId) aliases[String(pj.retainerSeriesId)] = pjKey;
    }
  }

  // Build opaque employeePools for multi-job NIC/pension calculation
  const employeePools = {};
  if (employeePipelineMap.size > 0) {
    // Pre-aggregate confirmed unsettled employee commissions by employeeId -> ym
    const confirmedEmpPnlByEmpYm = new Map();
    const confirmedEmpCashByEmpYm = new Map();
    const empPipelineIds = new Set(employeePipelineMap.keys());

    for (const agr of allAgreements) {
      if (agr.payee_type !== "employee" || !agr.employee_id) continue;
      const empId = String(agr.employee_id);
      if (!empPipelineIds.has(empId)) continue;
      if (matchAgreementToPortalJob(agr)) continue;

      const emp = empById.get(empId);
      if (!emp) continue;
      const agrInsts = (instByCommId.get(agr.id) || []).filter(
        (i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005
      );
      if (agrInsts.length === 0) continue;

      // Cash months (always payout_month aligned unless actual payroll exists in payoutYm)
      if (!confirmedEmpCashByEmpYm.has(empId)) confirmedEmpCashByEmpYm.set(empId, {});
      const cMap = confirmedEmpCashByEmpYm.get(empId);
      for (const inst of agrInsts) {
        const payoutYm =
          inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
            ? String(inst.paid_month_ym).trim()
            : String(inst.scheduled_ym || "").trim();
        if (!ISO_YM_RE.test(payoutYm) || hasEmployeeActualPayrollForYm_(emp, payoutYm)) continue;
        addToYmBucket_(cMap, payoutYm, round2(toNum(inst.effective_amount, 0)));
      }

      // P&L months
      if (!confirmedEmpPnlByEmpYm.has(empId)) confirmedEmpPnlByEmpYm.set(empId, {});
      const pMap = confirmedEmpPnlByEmpYm.get(empId);
      if (isJobDurationMode) {
        const unsettledInsts = agrInsts.filter((inst) => {
          const instPayoutYm =
            inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
              ? String(inst.paid_month_ym).trim()
              : String(inst.scheduled_ym || "").trim();
          return !(ISO_YM_RE.test(instPayoutYm) && hasEmployeeActualPayrollForYm_(emp, instPayoutYm));
        });
        if (unsettledInsts.length > 0) {
          const dbJob = agr.job_id ? dbJobsById.get(String(agr.job_id)) || null : null;
          const seriesObj = agr.retainer_series_id
            ? seriesById.get(String(agr.retainer_series_id)) || null
            : dbJob?.retainer_series_id
              ? seriesById.get(String(dbJob.retainer_series_id)) || null
              : null;
          const seriesPeriods = seriesObj ? periodsBySeriesId.get(String(seriesObj.id)) || [] : [];
          const seriesJobs = seriesObj ? jobsBySeriesId.get(String(seriesObj.id)) || [] : [];
          const spreadRes = computeAgreementJobDurationPnlSpread({
            agreement: agr,
            instalments: unsettledInsts,
            job: dbJob,
            retainerSeries: seriesObj,
            retainerPeriods: seriesPeriods,
            seriesJobs,
            tenantKeyInfo: tki,
            todayYmd: resolvedTodayYmd,
          });
          for (const [ym, amt] of spreadRes.byYm.entries()) {
            addToYmBucket_(pMap, ym, amt);
          }
        }
      } else {
        for (const inst of agrInsts) {
          const ym =
            inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
              ? String(inst.paid_month_ym).trim()
              : String(inst.scheduled_ym || "").trim();
          if (!ISO_YM_RE.test(ym) || hasEmployeeActualPayrollForYm_(emp, ym)) continue;
          addToYmBucket_(pMap, ym, round2(toNum(inst.effective_amount, 0)));
        }
      }
    }

    let poolIdx = 0;
    for (const [empId, { emp, items }] of employeePipelineMap.entries()) {
      const forecastMap = isEmployeeForecastOverrideMap(emp.raw_scalars);
      const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
      const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
      const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

      const resolveBaseAndTaxYear = (ym) => {
        const mInfo = fyCalendar?.monthByYm?.get(ym) || buildMonthMetaFromYm(ym);
        const baseSalary =
          forecastMap[ym]?.salary !== undefined && forecastMap[ym]?.salary !== null
            ? round2(toNum(forecastMap[ym].salary, 0))
            : mInfo
              ? resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo)
              : 0;
        const ukTaxYearCode = mInfo?.ukTaxYearCode || ukTaxYearCodeForYm(ym);
        return { baseSalary, ukTaxYearCode };
      };

      const pnlMonths = {};
      const cashMonths = {};
      const confPnlMap = confirmedEmpPnlByEmpYm.get(empId) || {};
      const confCashMap = confirmedEmpCashByEmpYm.get(empId) || {};

      for (const { portalJob, agr, insts } of items) {
        const pjKey = String(portalJob.id);

        // Cash months by payoutYm
        for (const inst of insts) {
          const payoutYm = String(inst.scheduled_ym || "").trim();
          if (!ISO_YM_RE.test(payoutYm) || hasEmployeeActualPayrollForYm_(emp, payoutYm)) continue;
          const wAmt = round2(toNum(inst.effective_amount, 0));
          const cAmt = round2(toNum(inst.unweighted_amount, 0));
          if (wAmt <= 0 && cAmt <= 0) continue;
          if (!cashMonths[payoutYm]) {
            const { baseSalary, ukTaxYearCode } = resolveBaseAndTaxYear(payoutYm);
            cashMonths[payoutYm] = {
              baseSalary,
              ukTaxYearCode,
              confirmedComm: round2(confCashMap[payoutYm] || 0),
              jobs: {},
            };
          }
          if (!cashMonths[payoutYm].jobs[pjKey]) {
            cashMonths[payoutYm].jobs[pjKey] = { weighted: 0, confirmed: 0 };
          }
          cashMonths[payoutYm].jobs[pjKey].weighted = round2(cashMonths[payoutYm].jobs[pjKey].weighted + wAmt);
          cashMonths[payoutYm].jobs[pjKey].confirmed = round2(cashMonths[payoutYm].jobs[pjKey].confirmed + cAmt);
        }

        // P&L months
        const activeInsts = insts.filter((inst) => {
          const pYm = String(inst.scheduled_ym || "").trim();
          return ISO_YM_RE.test(pYm) && !hasEmployeeActualPayrollForYm_(emp, pYm);
        });
        if (activeInsts.length === 0) continue;

        if (isJobDurationMode) {
          const dbJob = agr.job_id ? dbJobsById.get(String(agr.job_id)) || null : null;
          const seriesObj = agr.retainer_series_id
            ? seriesById.get(String(agr.retainer_series_id)) || null
            : dbJob?.retainer_series_id
              ? seriesById.get(String(dbJob.retainer_series_id)) || null
              : null;
          const seriesPeriods = seriesObj ? periodsBySeriesId.get(String(seriesObj.id)) || [] : [];
          const seriesJobs = seriesObj ? jobsBySeriesId.get(String(seriesObj.id)) || [] : [];

          const wSpread = computeAgreementJobDurationPnlSpread({
            agreement: agr,
            instalments: activeInsts,
            job: dbJob,
            retainerSeries: seriesObj,
            retainerPeriods: seriesPeriods,
            seriesJobs,
            tenantKeyInfo: tki,
            todayYmd: resolvedTodayYmd,
          });
          const cSpread = computeAgreementJobDurationPnlSpread({
            agreement: agr,
            instalments: activeInsts.map((i) => ({ ...i, effective_amount: toNum(i.unweighted_amount, 0) })),
            job: dbJob,
            retainerSeries: seriesObj,
            retainerPeriods: seriesPeriods,
            seriesJobs,
            tenantKeyInfo: tki,
            todayYmd: resolvedTodayYmd,
          });
          const yms = new Set([...wSpread.byYm.keys(), ...cSpread.byYm.keys()]);
          for (const ym of yms) {
            const wAmt = round2(wSpread.byYm.get(ym) || 0);
            const cAmt = round2(cSpread.byYm.get(ym) || 0);
            if (wAmt <= 0 && cAmt <= 0) continue;
            if (!pnlMonths[ym]) {
              const { baseSalary, ukTaxYearCode } = resolveBaseAndTaxYear(ym);
              pnlMonths[ym] = {
                baseSalary,
                ukTaxYearCode,
                confirmedComm: round2(confPnlMap[ym] || 0),
                jobs: {},
              };
            }
            if (!pnlMonths[ym].jobs[pjKey]) {
              pnlMonths[ym].jobs[pjKey] = { weighted: 0, confirmed: 0 };
            }
            pnlMonths[ym].jobs[pjKey].weighted = round2(pnlMonths[ym].jobs[pjKey].weighted + wAmt);
            pnlMonths[ym].jobs[pjKey].confirmed = round2(pnlMonths[ym].jobs[pjKey].confirmed + cAmt);
          }
        } else {
          for (const inst of activeInsts) {
            const ym = String(inst.scheduled_ym || "").trim();
            const wAmt = round2(toNum(inst.effective_amount, 0));
            const cAmt = round2(toNum(inst.unweighted_amount, 0));
            if (wAmt <= 0 && cAmt <= 0) continue;
            if (!pnlMonths[ym]) {
              const { baseSalary, ukTaxYearCode } = resolveBaseAndTaxYear(ym);
              pnlMonths[ym] = {
                baseSalary,
                ukTaxYearCode,
                confirmedComm: round2(confPnlMap[ym] || 0),
                jobs: {},
              };
            }
            if (!pnlMonths[ym].jobs[pjKey]) {
              pnlMonths[ym].jobs[pjKey] = { weighted: 0, confirmed: 0 };
            }
            pnlMonths[ym].jobs[pjKey].weighted = round2(pnlMonths[ym].jobs[pjKey].weighted + wAmt);
            pnlMonths[ym].jobs[pjKey].confirmed = round2(pnlMonths[ym].jobs[pjKey].confirmed + cAmt);
          }
        }
      }

      if (Object.keys(pnlMonths).length > 0 || Object.keys(cashMonths).length > 0) {
        employeePools[`e${poolIdx++}`] = {
          delFrac,
          hasStudentLoan,
          hasPension,
          pnlMonths,
          cashMonths,
        };
      }
    }
  }

  const eaEligibleCfg =
    tki?.employment_allowance_eligible === true ||
    String(tki?.employment_allowance_eligible || "").trim().toLowerCase() === "yes";
  let eaHeadroomByYm = null;
  if (Array.isArray(series?.salariesResult?.monthlyRollups)) {
    eaHeadroomByYm = {};
    for (const r of series.salariesResult.monthlyRollups) {
      if (!r?.ym) continue;
      eaHeadroomByYm[r.ym] = {
        hasRollupChain: true,
        month1: Number(r.month1) || 0,
        eaAnnualReset: round2(toNum(r.eaAnnualReset, 0)),
        eaEligible: eaEligibleCfg,
        eaAvailable: round2(toNum(r.eaAvailable, 0)),
        eaClaimed: round2(toNum(r.eaClaimed, 0)),
        eaClaimedIsActual: Boolean(r.eaClaimedIsActual),
        baseErNic: round2(toNum(r.totals?.er_nic, 0)),
        baseGrossStaffCost: round2(toNum(r.grossStaffCost, 0)),
        baseDeliveryGrossStaffCost: round2(toNum(r.deliveryGrossStaffCost, 0)),
        baseNonDeliveryGrossStaffCost: round2(toNum(r.nonDeliveryGrossStaffCost, 0)),
        baseEmpCommDelGross: round2(toNum(r.empCommDeliveryGrossStaffCost, 0)),
        baseEmpCommNonDelGross: round2(toNum(r.empCommNonDeliveryGrossStaffCost, 0)),
      };
    }
  }

  const scenarioModel = {
    pnlRecognitionMode: clientConfig.pnlRecognitionMode,
    payeCycle,
    payrollTaxTables: tki?.payroll_tax_tables || null,
    eaHeadroomByYm,
    byJob,
    aliases,
    employeePools,
  };

  // Pre-compile per-job employee deltas so `Senior (Restricted)` gets exact aggregate deltas after `employeePools` is stripped
  for (const [pjKey, entry] of Object.entries(byJob)) {
    if (!entry.hasEmployee) continue;
    const targetJob = activePortalPipeJobs.find((j) => String(j.id) === pjKey);
    if (!targetJob) continue;

    const empOnlyScenarioModel = {
      ...scenarioModel,
      byJob: { [pjKey]: { portalJobId: pjKey } },
    };
    const confEval = evaluateScenarioCommissionsDeltas({
      jobs: [targetJob],
      confirmedJobs: new Set([pjKey]),
      disabledJobs: new Set(),
      scenarioCommissions: empOnlyScenarioModel,
    });
    const disEval = evaluateScenarioCommissionsDeltas({
      jobs: [targetJob],
      confirmedJobs: new Set(),
      disabledJobs: new Set([pjKey]),
      scenarioCommissions: empOnlyScenarioModel,
    });
    entry.precompiledEmployeeDelta = {
      confirmed: {
        pnlDelExp: { ...confEval.pnlDelExpByYm },
        pnlNonDelExp: { ...confEval.pnlNonDelExpByYm },
        expByCategoryDel: { ...confEval.expByCategoryDelByYm },
        expByCategoryNonDel: { ...confEval.expByCategoryNonDelByYm },
        pnlDelStaff: { ...confEval.pnlDelStaffByYm },
        pnlNonDelStaff: { ...confEval.pnlNonDelStaffByYm },
        empEaDel: { ...confEval.empEaDelByYm },
        empEaNonDel: { ...confEval.empEaNonDelByYm },
        cashStaff: { ...confEval.cashStaffByYm },
      },
      disabled: {
        pnlDelExp: { ...disEval.pnlDelExpByYm },
        pnlNonDelExp: { ...disEval.pnlNonDelExpByYm },
        expByCategoryDel: { ...disEval.expByCategoryDelByYm },
        expByCategoryNonDel: { ...disEval.expByCategoryNonDelByYm },
        pnlDelStaff: { ...disEval.pnlDelStaffByYm },
        pnlNonDelStaff: { ...disEval.pnlNonDelStaffByYm },
        empEaDel: { ...disEval.empEaDelByYm },
        empEaNonDel: { ...disEval.empEaNonDelByYm },
        cashStaff: { ...disEval.cashStaffByYm },
      },
    };
    delete entry.hasEmployee;
  }
  for (const entry of Object.values(byJob)) {
    if (Object.prototype.hasOwnProperty.call(entry, "hasEmployee")) {
      delete entry.hasEmployee;
    }
  }

  return scenarioModel;
}

const COMM_SHORT_MONTHS_ = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatCommissionYmShort_(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(ym || "");
  const mi = Number(m[2]) - 1;
  if (mi < 0 || mi > 11) return String(ym || "");
  return `${COMM_SHORT_MONTHS_[mi]} ${m[1].slice(2)}`;
}

function formatCommissionSpanLabel_(isRetainer, startDate, endDate, noEndDate) {
  if (isRetainer) return "Retainer";
  const sIso = toIsoYmdFromAny(startDate, "");
  const eIso = toIsoYmdFromAny(endDate, "");
  const sYm = ISO_YM_RE.test(sIso.slice(0, 7)) ? sIso.slice(0, 7) : "";
  const eYm = ISO_YM_RE.test(eIso.slice(0, 7)) ? eIso.slice(0, 7) : "";
  if (noEndDate) {
    return sYm ? `${formatCommissionYmShort_(sYm)} – Ongoing` : "Ongoing";
  }
  if (!sYm && !eYm) return "";
  if (sYm && (!eYm || sYm === eYm)) return formatCommissionYmShort_(sYm);
  if (!sYm && eYm) return formatCommissionYmShort_(eYm);
  return `${formatCommissionYmShort_(sYm)} – ${formatCommissionYmShort_(eYm)}`;
}

function stripInstalmentDescSuffix_(raw) {
  return String(raw || "")
    .replace(/\s*\((?:Inv|On confirmation|Pipeline|Retainer|\d{4}-\d{2})[^)]*\)\s*$/i, "")
    .replace(/\s*\(\d{4}-\d{2}\)\s*$/i, "")
    .trim();
}

/**
 * Builds read-only per-payee, per-job commission payout, phasing, and recognised P&L
 * breakdown metadata for Portal Performance & Expenses drill-downs.
 */
export async function buildPortalCommissionExpenseBreakdown({
  supabase = null,
  clientId,
  clientName = "",
  tenantKeyInfo = null,
  relBundle = null,
  relInputsBundle = null,
  series = null,
  todayYmd = "",
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) return null;

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return null;

  const schema = await checkCommissionsSchemaStatus(sb);
  if (!schema.schemaReady) return null;

  const { data: agrRows, error: agrErr } = await sb
    .from("pulse_job_commissions")
    .select(
      "id, client_id, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, spread_months, spread_anchor, retainer_duration_mode, retainer_duration_months, timing_override_mode, timing_cutoff_day, timing_lag_days, sort_order"
    )
    .eq("client_id", clientId)
    .order("sort_order", { ascending: true });
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) return null;
    throw new Error(`Failed loading commissions for expense breakdown: ${agrErr.message}`);
  }
  const allAgreements = Array.isArray(agrRows) ? agrRows : [];
  if (allAgreements.length === 0) return null;

  const hasJobFields_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "start_date") &&
    Object.prototype.hasOwnProperty.call(arr[0], "end_date");
  const hasFullOut_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct") &&
    Object.prototype.hasOwnProperty.call(arr[0], "section");
  const hasFullEmp_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "employee_name") &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct");

  const preloadedDbJobs = relBundle?.jobsByTab
    ? [...(relBundle.jobsByTab.Confirmed || []), ...(relBundle.jobsByTab.Pipeline || [])]
    : null;
  const preloadedOut = hasFullOut_(relInputsBundle?.outgoingItems)
    ? relInputsBundle.outgoingItems
    : hasFullOut_(series?.inputs?.outgoingItems)
      ? series.inputs.outgoingItems
      : null;
  const preloadedEmp = hasFullEmp_(relInputsBundle?.employees)
    ? relInputsBundle.employees
    : hasFullEmp_(series?.inputs?.employees)
      ? series.inputs.employees
      : null;

  const [
    instRes,
    loadedTki,
    dbJobsData,
    seriesData,
    periodsData,
    outData,
    empData,
    vatActData,
    outTxnData,
    accCostsRes,
  ] = await Promise.all([
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_commission_instalments")
        .select(
          "id, commission_id, job_id, retainer_period_id, job_invoice_id, accounting_direct_cost_id, instalment_index, status, trigger_date, scheduled_ym, payment_date, unweighted_amount, likelihood_pct, effective_amount, paid_month_ym, external_bill_id, description"
        )
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
    ),
    tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo
      ? Promise.resolve(tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo)
      : loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null),
    hasJobFields_(preloadedDbJobs)
      ? Promise.resolve(preloadedDbJobs)
      : fetchAllPagedRows(() =>
          sb
            .from("pulse_jobs")
            .select(
              "id, tab_type, job_type, customer_name, job_name, project_code, retainer_series_id, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed, uneven_split"
            )
            .eq("client_id", clientId)
        ).then((r) => r.data || []),
    relBundle?.relLookup?.seriesById instanceof Map
      ? Promise.resolve([...relBundle.relLookup.seriesById.values()])
      : sb
          .from("pulse_retainer_series")
          .select("id, tab_type, series_type, customer_name, series_name, project_code, start_date, end_date, no_end_date, metadata")
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    relBundle?.retainerPeriodsByJobId instanceof Map
      ? Promise.resolve(
          [...relBundle.retainerPeriodsByJobId.values()].flat().filter((p, idx, arr) =>
            p?.id ? arr.findIndex((x) => x?.id === p.id) === idx : true
          )
        )
      : fetchAllPagedRows(() =>
          sb
            .from("pulse_retainer_periods")
            .select("id, retainer_series_id, job_id, period_index, period_ym, start_date")
            .eq("client_id", clientId)
        ).then((r) => r.data || []),
    preloadedOut
      ? Promise.resolve(preloadedOut)
      : sb
          .from("pulse_outgoing_items")
          .select(
            "id, sheet_row_num, section, row_type, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, raw_scalars"
          )
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    preloadedEmp
      ? Promise.resolve(preloadedEmp)
      : sb
          .from("pulse_employees")
          .select("id, employee_name, delivery_pct")
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals
      ? Promise.resolve(series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals)
      : sb
          .from("pulse_vat_period_actuals")
          .select("period_ym, is_reconciled")
          .eq("client_id", clientId)
          .then((r) => r.data || [], () => []),
    series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions
      ? Promise.resolve(series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions)
      : fetchAllPagedRows(() =>
          sb.from("pulse_outgoing_period_transactions").select("period_ym").eq("client_id", clientId)
        ).then((r) => r.data || [], () => []),
    (async () => {
      try {
        return await fetchAllPagedRows(() =>
          sb.from("accounting_direct_costs").select("id, txn_date").eq("client_id", clientId)
        );
      } catch {
        return { data: [] };
      }
    })(),
  ]);

  if (instRes.error) {
    if (isMissingCommissionsSchemaError(instRes.error)) return null;
    throw new Error(`Failed loading commission instalments for expense breakdown: ${instRes.error.message}`);
  }

  const instalments = Array.isArray(instRes.data) ? instRes.data : [];
  const tki = loadedTki || {};
  const clientConfig = normalizeClientCommissionsConfig(tki?.key_info_extra?.commissions);
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();

  const closedActualYms = buildClosedActualMonthsSet(vatActData || [], outTxnData || []);
  const firstOpenForecastYm = resolveFirstOpenForecastYm(closedActualYms);

  const jobsById = new Map((dbJobsData || []).filter((j) => j?.id).map((j) => [String(j.id), j]));
  const seriesById = new Map((seriesData || []).filter((s) => s?.id).map((s) => [String(s.id), s]));
  const outById = new Map((outData || []).filter((o) => o?.id).map((o) => [String(o.id), o]));
  const empById = new Map((empData || []).filter((e) => e?.id).map((e) => [String(e.id), e]));
  const accCostsById = new Map((accCostsRes?.data || []).filter((c) => c?.id).map((c) => [String(c.id), c]));

  const periodsBySeriesId = new Map();
  for (const p of periodsData || []) {
    if (!p?.retainer_series_id) continue;
    const sid = String(p.retainer_series_id);
    if (!periodsBySeriesId.has(sid)) periodsBySeriesId.set(sid, []);
    periodsBySeriesId.get(sid).push(p);
  }
  const jobsBySeriesId = new Map();
  for (const j of dbJobsData || []) {
    if (!j?.retainer_series_id) continue;
    const sid = String(j.retainer_series_id);
    if (!jobsBySeriesId.has(sid)) jobsBySeriesId.set(sid, []);
    jobsBySeriesId.get(sid).push(j);
  }

  const instByCommId = new Map();
  for (const inst of instalments) {
    if (!inst || inst.status === "cancelled") continue;
    const cid = String(inst.commission_id || "");
    if (!cid) continue;
    if (!instByCommId.has(cid)) instByCommId.set(cid, []);
    instByCommId.get(cid).push(inst);
  }

  const addToObjMap = (obj, ym, amt) => {
    if (!ISO_YM_RE.test(String(ym || "")) || Math.abs(amt) < 0.005) return;
    obj[ym] = round2((Number(obj[ym]) || 0) + amt);
  };

  const resolveAgreementMeta_ = (agr, agrInsts) => {
    const job = agr.job_id ? jobsById.get(String(agr.job_id)) || null : null;
    const retainerSeries = agr.retainer_series_id
      ? seriesById.get(String(agr.retainer_series_id)) || null
      : job?.retainer_series_id
        ? seriesById.get(String(job.retainer_series_id)) || null
        : null;
    const customerName = String(job?.customer_name || retainerSeries?.customer_name || "").trim();
    const jobName = String(retainerSeries?.series_name || job?.job_name || "").trim();
    const fallbackDesc = stripInstalmentDescSuffix_(agrInsts?.[0]?.description || "");
    const jobLabel =
      [customerName, jobName].filter(Boolean).join(" · ") ||
      fallbackDesc ||
      "Commission";
    const isRetainer = Boolean(
      agr.retainer_series_id ||
        retainerSeries ||
        /retainer/i.test(String(job?.job_type || ""))
    );
    const spanLabel = formatCommissionSpanLabel_(
      isRetainer,
      job?.start_date || retainerSeries?.start_date || "",
      job?.end_date || retainerSeries?.end_date || "",
      Boolean(job?.no_end_date || retainerSeries?.no_end_date)
    );
    const resolvedSeriesId = retainerSeries?.id || job?.retainer_series_id || null;
    const jobTarget =
      job?.id || resolvedSeriesId || customerName || jobName
        ? {
            jobId: job?.id ? String(job.id) : null,
            retainerSeriesId: resolvedSeriesId ? String(resolvedSeriesId) : null,
            projectCode: String(job?.project_code || retainerSeries?.project_code || ""),
            customerName,
            jobName,
            rawJobName: String(job?.job_name || jobName),
            stage: String(job?.tab_type || retainerSeries?.tab_type || agr.tab_type || "confirmed")
              .toLowerCase()
              .includes("pipe")
              ? "pipeline"
              : "confirmed",
            isVariableRetainer: retainerSeries?.series_type === "variable",
            isZeroPercent: false,
          }
        : null;
    return { job, retainerSeries, customerName, jobName, jobLabel, isRetainer, spanLabel, jobTarget };
  };

  const targetItemMeta = {};
  const openPayoutsByTargetYm = {};
  const ledgerMap = new Map();
  const empEntryMap = new Map();

  for (const agr of allAgreements) {
    if (!agr) continue;
    const agrInsts = (instByCommId.get(String(agr.id)) || []).filter(
      (i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005
    );
    if (agrInsts.length === 0) continue;

    const meta = resolveAgreementMeta_(agr, agrInsts);
    const retainerPeriods = meta.retainerSeries ? periodsBySeriesId.get(String(meta.retainerSeries.id)) || [] : [];
    const seriesJobs = meta.retainerSeries ? jobsBySeriesId.get(String(meta.retainerSeries.id)) || [] : [];

    if (agr.payee_type === "contractor" && agr.outgoing_item_id) {
      const targetItemId = String(agr.outgoing_item_id);
      const item = outById.get(targetItemId) || null;
      if (!item || isAnySystemCommissionExpenseRow_(item)) continue;

      const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
      const isExpenseRow =
        item.section === "expense" ||
        (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
      const payee = String(agr.payee_display_name || "External payee").trim() || "External payee";

      if (!Object.prototype.hasOwnProperty.call(targetItemMeta, targetItemId)) {
        targetItemMeta[targetItemId] = {
          name: String(item.name || "").trim(),
          delFrac,
          isExpenseRow,
        };
      }

      const groupKey = `${targetItemId}|${payee.toLowerCase()}|${meta.job?.id || meta.retainerSeries?.id || agr.id}`;
      let ledgerEntry = ledgerMap.get(groupKey);
      if (!ledgerEntry) {
        ledgerEntry = {
          key: groupKey,
          targetItemId,
          targetCategoryName: String(item.name || "").trim(),
          isExpenseRow,
          delFrac,
          payee,
          jobLabel: meta.jobLabel,
          spanLabel: meta.spanLabel,
          ...(meta.jobTarget ? { jobTarget: meta.jobTarget } : {}),
          recognisedByYm: {},
          baselineByYm: {},
          phasingByYm: {},
        };
        ledgerMap.set(groupKey, ledgerEntry);
      }

      // 1. Open projected payouts (exact verbatim mirror of projectExternalCommissionsToExpenses_)
      const openByYmForAgr = {};
      for (const inst of agrInsts) {
        const amt = round2(toNum(inst.effective_amount, 0));
        if (amt <= 0) continue;
        if (!isExpenseRow && inst.accounting_direct_cost_id) continue;
        const scheduledYm = String(inst.scheduled_ym || "").trim();
        if (!ISO_YM_RE.test(scheduledYm)) continue;

        let projectedYm = scheduledYm;
        let isCarryForward = false;
        if (isExpenseRow && closedActualYms.has(scheduledYm)) {
          if (inst.status === "invoiced" || inst.status === "paid") continue;
          if (!firstOpenForecastYm) continue;
          projectedYm = firstOpenForecastYm;
          isCarryForward = true;
        }
        if (isExpenseRow && closedActualYms.has(projectedYm)) continue;

        const billRef = String(inst.external_bill_id || "").trim();
        const stRaw = String(inst.status || "scheduled").trim().toLowerCase();
        const likPct = Math.round(toNum(inst.likelihood_pct, 1) * 100);
        const cfSuffix = isCarryForward ? ` · carry-forward from ${formatCommissionYmShort_(scheduledYm)}` : "";
        let statusLabel = "";
        if (stRaw === "paid") {
          statusLabel = billRef ? `Paid · ${billRef}` : "Paid";
        } else if (stRaw === "invoiced") {
          statusLabel = billRef ? `Bill ${billRef}` : "Billed";
        } else if (stRaw === "payable") {
          statusLabel = `Payable${cfSuffix}`;
        } else if (stRaw === "pipeline") {
          statusLabel = `Pipeline ${likPct}%${cfSuffix}`;
        } else {
          statusLabel = `Scheduled${cfSuffix}`;
        }

        if (!openPayoutsByTargetYm[targetItemId]) openPayoutsByTargetYm[targetItemId] = {};
        if (!openPayoutsByTargetYm[targetItemId][projectedYm]) openPayoutsByTargetYm[targetItemId][projectedYm] = [];
        openPayoutsByTargetYm[targetItemId][projectedYm].push({
          instalmentId: String(inst.id || ""),
          agreementId: String(agr.id),
          payee,
          jobLabel: meta.jobLabel,
          amount: amt,
          status: stRaw,
          statusLabel,
          isCarryForward,
          origYm: isCarryForward ? scheduledYm : "",
          spanLabel: meta.spanLabel,
          ...(meta.jobTarget ? { jobTarget: meta.jobTarget } : {}),
        });

        addToObjMap(openByYmForAgr, projectedYm, amt);
        addToObjMap(ledgerEntry.baselineByYm, projectedYm, amt);
      }

      // 2. Closed actual bills in baseline (exact verbatim mirror of syncExternalCommissionPhasingRows_)
      for (const inst of agrInsts) {
        if (inst.status !== "invoiced" && inst.status !== "paid") continue;
        const amt = round2(toNum(inst.effective_amount, 0));
        if (Math.abs(amt) < 0.005) continue;
        const accCost = inst.accounting_direct_cost_id
          ? accCostsById.get(String(inst.accounting_direct_cost_id)) || null
          : null;
        const accTxnYm = accCost?.txn_date ? toIsoYmdFromAny(accCost.txn_date, "").slice(0, 7) : "";
        const billYm = ISO_YM_RE.test(accTxnYm) ? accTxnYm : String(inst.scheduled_ym || "").trim();
        if (!ISO_YM_RE.test(billYm)) continue;

        const belongsToBaselineActual = isExpenseRow
          ? closedActualYms.has(billYm)
          : Boolean(inst.accounting_direct_cost_id);
        if (belongsToBaselineActual) {
          addToObjMap(ledgerEntry.baselineByYm, billYm, amt);
        }
      }

      // 3. Recognised P&L spread by month
      if (isJobDurationMode) {
        const spreadRes = computeAgreementJobDurationPnlSpread({
          agreement: agr,
          instalments: agrInsts,
          job: meta.job,
          retainerSeries: meta.retainerSeries,
          retainerPeriods,
          seriesJobs,
          tenantKeyInfo: tki,
          todayYmd: resolvedTodayYmd,
        });
        for (const [ym, amt] of spreadRes.byYm.entries()) {
          addToObjMap(ledgerEntry.recognisedByYm, ym, amt);
        }
      } else {
        for (const [ym, amt] of Object.entries(openByYmForAgr)) {
          addToObjMap(ledgerEntry.recognisedByYm, ym, amt);
        }
        for (const inst of agrInsts) {
          if (inst.status !== "invoiced" && inst.status !== "paid") continue;
          const amt = round2(toNum(inst.effective_amount, 0));
          if (Math.abs(amt) < 0.005) continue;
          const accCost = inst.accounting_direct_cost_id
            ? accCostsById.get(String(inst.accounting_direct_cost_id)) || null
            : null;
          const accTxnYm = accCost?.txn_date ? toIsoYmdFromAny(accCost.txn_date, "").slice(0, 7) : "";
          const billYm = ISO_YM_RE.test(accTxnYm) ? accTxnYm : String(inst.scheduled_ym || "").trim();
          const belongsToBaselineActual = isExpenseRow
            ? closedActualYms.has(billYm)
            : Boolean(inst.accounting_direct_cost_id);
          if (belongsToBaselineActual) {
            addToObjMap(ledgerEntry.recognisedByYm, billYm, amt);
          }
        }
      }
      continue;
    }

    if (agr.payee_type === "employee" && agr.employee_id) {
      const emp = empById.get(String(agr.employee_id)) || null;
      const empName = String(emp?.employee_name || agr.payee_display_name || "Employee").trim() || "Employee";
      const delFrac = Math.max(0, Math.min(1, toNum(emp?.delivery_pct, 1)));
      const empKey = `emp|${agr.employee_id}|${meta.job?.id || meta.retainerSeries?.id || agr.id}`;
      let empEntry = empEntryMap.get(empKey);
      if (!empEntry) {
        empEntry = {
          key: empKey,
          payee: empName,
          jobLabel: meta.jobLabel,
          spanLabel: meta.spanLabel,
          delFrac,
          isEmployee: true,
          ...(meta.jobTarget ? { jobTarget: meta.jobTarget } : {}),
          baseRecognisedByYm: {},
        };
        empEntryMap.set(empKey, empEntry);
      }
      if (isJobDurationMode) {
        const spreadRes = computeAgreementJobDurationPnlSpread({
          agreement: agr,
          instalments: agrInsts,
          job: meta.job,
          retainerSeries: meta.retainerSeries,
          retainerPeriods,
          seriesJobs,
          tenantKeyInfo: tki,
          todayYmd: resolvedTodayYmd,
        });
        for (const [ym, amt] of spreadRes.byYm.entries()) {
          addToObjMap(empEntry.baseRecognisedByYm, ym, amt);
        }
      } else {
        for (const inst of agrInsts) {
          const ym = String(inst.scheduled_ym || "").trim();
          const amt = round2(toNum(inst.effective_amount, 0));
          addToObjMap(empEntry.baseRecognisedByYm, ym, amt);
        }
      }
    }
  }

  const jobLedger = [];
  for (const entry of ledgerMap.values()) {
    const allYms = new Set([
      ...Object.keys(entry.recognisedByYm),
      ...Object.keys(entry.baselineByYm),
    ]);
    for (const ym of [...allYms].sort()) {
      const rec = round2(Number(entry.recognisedByYm[ym]) || 0);
      const base = round2(Number(entry.baselineByYm[ym]) || 0);
      const diff = round2(rec - base);
      if (Math.abs(diff) >= 0.005) {
        entry.phasingByYm[ym] = diff;
      }
    }
    if (
      Object.keys(entry.recognisedByYm).length > 0 ||
      Object.keys(entry.baselineByYm).length > 0 ||
      Object.keys(entry.phasingByYm).length > 0
    ) {
      jobLedger.push(entry);
    }
  }

  const employeeJobEntries = Array.from(empEntryMap.values()).filter(
    (e) => Object.keys(e.baseRecognisedByYm).length > 0
  );

  if (
    Object.keys(openPayoutsByTargetYm).length === 0 &&
    jobLedger.length === 0 &&
    employeeJobEntries.length === 0
  ) {
    return null;
  }

  return {
    pnlRecognitionMode: isJobDurationMode ? "job_duration" : "payout_month",
    closedActualYms: [...closedActualYms].sort(),
    firstOpenForecastYm: firstOpenForecastYm || "",
    targetItemMeta,
    openPayoutsByTargetYm,
    jobLedger,
    employeeJobEntries,
  };
}
