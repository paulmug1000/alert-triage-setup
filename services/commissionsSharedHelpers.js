// Split module from services/commissionsService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { readEntityMetaField } from "./phase12SchemaStatus.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo } from "./tenantKeyInfoService.js";
import { isEmployeeActiveInMonth } from "./calcEngine/salariesCalc.js";
import { applyNormalizedCellWrite_, tryAllocateTemplateSheetRow } from "./relationalWorkspaceCore.js";
import { sanitizeFormulaInput } from "../utils/helpers.js";
import { formatGasDate } from "./utils/sheetValueUtils.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { isEmployeeCommissionExpenseLabel } from "../utils/outgoingFyVisibilityHelpers.js";
import { addMonthsToYm, isPrototypeSafeKey, normalizeClientCommissionsConfig, normalizePayeeAliasKey, round2, sanitizeCommissionNoteSegment, toIsoYmdFromAny, toNum } from "./commissionsScheduleEngine.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/commissionsSharedHelpers.js must never run in browser code.");
}

async function runChunkedParallel_(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  const step = Math.max(1, Number(concurrency) || 10);
  for (let i = 0; i < list.length; i += step) {
    await Promise.all(list.slice(i, i + step).map(fn));
  }
}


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
    const { data, error } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    );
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

export { AUTO_COMM_CASH_NOTE_RE, AUTO_COMM_CASH_NOTE_STRIP_RE, COMMISSION_NOTE_MARKER, ISO_YM_RE, SALARIES_SUBCOL_KEYS, SYSTEM_COMM_PHASING_DELIVERY_NAME, SYSTEM_COMM_PHASING_NONDELIVERY_NAME, SYSTEM_COMM_ROW_DELIVERY_NAME, SYSTEM_COMM_ROW_NONDELIVERY_NAME, SYSTEM_EMP_COMM_EXPENSE_DELIVERY_NAME, SYSTEM_EMP_COMM_EXPENSE_NONDELIVERY_NAME, UUID_RE, allocateFreeRowNumForSupabase_, appendAutoCommissionSalaryNote, buildClosedActualMonthsSet, buildCommissionOutgNotesBlock, buildPlaceCommAppId, buildPlaceCommBaseAppId, ensureCommissionExpenseRow_, findClaimableBlankExpenseRow_, formatShortDdMmmYy, getSystemCommissionBucket, isAnySystemCommissionExpenseRow_, isEmployeeForecastOverrideMap, isSystemCommissionEmployeeRow, normText, parseOutgoingsFyInfo, readCommissionActualByYmMap, readCommissionForecastByYmMap, readCommissionProjectedByYmMap, readPayrollSplitByYmMap, registerExternalPayeeInConfig_, resolveEmployeeMonthlyBaseSalaryForecast, resolveFirstOpenForecastYm, runChunkedParallel_, sanitizeJsonStringField, stripAutoCommissionSalaryNote };
