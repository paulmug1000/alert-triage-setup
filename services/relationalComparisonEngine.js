/**
 * ============================================================================
 * PULSE PHASE 7A: RELATIONAL DISCREPANCY ENGINE (InvComp, DirComp, CRMComp)
 * ============================================================================
 * Computes InvComp, DirComp, and CRMComp discrepancy flags, action payloads,
 * and summary counters directly from normalized Postgres tables with 100%
 * verbatim logic parity vs `masterFormulaEngine.js`, eliminating ~17 MB of
 * persisted 2D helper & comparison JSONB grids in `pulse_master_comparisons`.
 *
 * Retained virtual-compatible layers:
 *   - `serializeRelationalComparisonToGrid`: synthesizes any of the 8 replaced
 *     2D tabs dynamically in-memory for Admin modal inspection & parity gates.
 *   - `clients.comparison_exec_mode`: `'grid_virtual' | 'shadow' | 'relational'`
 *     for instant, zero-loss per-tenant rollback.
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { isWave10DirectCostsV2Active } from "./calcEngine/wave10DirectCostsVersion.js";
import { isQuickBooksAccountingTool } from "../utils/accountingProviderRegistry.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";
import { buildPhase8PlacedJobsList_ } from "./relationalJobsService.js";
import { colIdxForMonth36 } from "./calcEngine/outgoingsCalc.js";
import { NO_END_DATE_SERIAL, parseDateToExcelSerial, resolveFullPrecisionAmount_, isYes_ as isYesEntity_ } from "./calcEngine/jobVectors.js";
import { synthesizeAccountingInvoiceRow, synthesizeDirectCostRow, synthesizeCrmDealRow } from "./relationalMasterService.js";
import { todaySerial, serialToYMD, ymdToSerial, edateSerial, eomonthSerial, toSerialOrNull, formatSerialDMMMYY, isBlankCell, gsN, toNumOrNull, toNumOrZero, gsRound, gsEq, gsValEq, gsProper, getCell, matchInRow0, gsSortCompare, buildSafeCommaOrRegex_, getTrackerStartSerial_, classifyExpenseCategory_, getExpenseCategoryConfig_, evaluateOutgoingsMasterTab, isUnpaidPulseInvoiceStatus_, isUnpaidPulseBillStatus_, isRealNonPlaceholderRef_ } from "./utils/sheetPrimitives.js";
import { sanitizeCrmListRow_, buildExistingPulseJobsByCode, parseCrmSanitizerProps, extractCrmSanitizerTenantConfig } from "./crmDataSanitizer.js";
import { isCrmExtraFieldMapped, normalizeOverrideProjectCode, resolveEffectiveCrmRuleList } from "../utils/crmSyncPermissions.js";
import { extractJobInvoiceLineIds } from "./invoiceLineAllocationsSchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error("relationalComparisonEngine is server-only.");
}

/**
 * ============================================================================
 * PULSE PHASE 7A: RELATIONAL DISCREPANCY ENGINE (InvComp, DirComp, CRMComp)
 * ============================================================================
 * Computes InvComp, DirComp, and CRMComp discrepancy flags, action payloads,
 * and summary counters directly from normalized Postgres tables with 100%
 * verbatim logic parity vs `masterFormulaEngine.js`, eliminating ~17 MB of
 * persisted 2D helper & comparison JSONB grids in `pulse_master_comparisons`.
 *
 * Retained virtual-compatible layers:
 *   - `serializeRelationalComparisonToGrid`: synthesizes any of the 8 replaced
 *     2D tabs dynamically in-memory for Admin modal inspection & parity gates.
 *   - `clients.comparison_exec_mode`: `'grid_virtual' | 'shadow' | 'relational'`
 *     for instant, zero-loss per-tenant rollback.
 * ============================================================================
 */



const EPOCH_OFFSET_DAYS = 25569;

export const PHASE7A_REPLACED_COMP_TABS = Object.freeze([
  "InvAppList",
  "InvDashList",
  "InvComp",
  "JnlAppList",
  "DirDashList",
  "DirComp",
  "CRMList",
  "CRMComp",
]);

export const PHASE7A_REPLACED_COMP_TYPES = Object.freeze([
  "inv_app_list",
  "inv_dash_list",
  "inv_comp",
  "jnl_app_list",
  "dir_dash_list",
  "dir_comp",
  "crm_list",
  "crm_comp",
]);

export const VALID_COMPARISON_EXEC_MODES = Object.freeze(["grid_virtual", "shadow", "relational"]);

let _cachedMigration0023Sql = null;
let _phase7aSchemaCache = { value: null, expiresAt: 0 };
const _discrepancyCache = createBoundedMap(150, {
  isExpired: (e) => !e || Date.now() >= e.expiresAt,
});
const DISCREPANCY_CACHE_TTL_MS = 15000;
const _clientDiscrepancyQueues = new Map();

export function readMigration0023Sql() {
  if (_cachedMigration0023Sql !== null) return _cachedMigration0023Sql;
  try {
    const p = path.join(process.cwd(), "supabase", "migrations", "0023_phase7a_relational_discrepancies.sql");
    _cachedMigration0023Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0023Sql = "";
  }
  return _cachedMigration0023Sql;
}

export function invalidateClientRelationalDiscrepanciesCache(clientName) {
  const key = String(clientName || "").trim().toLowerCase();
  if (!key) {
    _discrepancyCache.clear();
    return;
  }
  for (const cacheKey of _discrepancyCache.keys()) {
    if (cacheKey.startsWith(`${key}::`)) {
      _discrepancyCache.delete(cacheKey);
    }
  }
}

export async function checkPhase7aDiscrepanciesSchemaStatus({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && _phase7aSchemaCache.value && now < _phase7aSchemaCache.expiresAt) {
    return _phase7aSchemaCache.value;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { schemaReady: false, modeColReady: false, migrationSql: readMigration0023Sql() };
  }

  const [tblRes] = await Promise.all([
    supabase.from("pulse_discrepancies").select("id", { count: "exact", head: true }),
  ]);

  const status = {
    schemaReady: !tblRes.error,
    tableReady: !tblRes.error,
    modeColReady: true,
    migrationSql: readMigration0023Sql(),
  };
  _phase7aSchemaCache = { value: status, expiresAt: now + 30000 };
  return status;
}

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

async function runSerializedForClient_(clientId, fn) {
  const key = String(clientId || "default");
  const prev = _clientDiscrepancyQueues.get(key) || Promise.resolve();
  let result;
  let caughtErr = null;
  const next = prev
    .catch(() => { })
    .then(async () => {
      try {
        result = await fn();
      } catch (err) {
        caughtErr = err;
      }
    });
  _clientDiscrepancyQueues.set(key, next);
  await next;
  if (_clientDiscrepancyQueues.get(key) === next) {
    _clientDiscrepancyQueues.delete(key);
  }
  if (caughtErr) throw caughtErr;
  return result;
}

// ============================================================================
// 1. TYPED RELATIONAL EVALUATORS (100% VERBATIM FORMULA FIDELITY)
// ============================================================================

function normalizeInvNumberRaw_(rawN) {
  if (typeof rawN !== "number") return rawN;
  if (Number.isInteger(rawN) && rawN >= 36526 && rawN <= 55153) {
    const { year, month1, day } = serialToYMD(rawN);
    if (day === 1 && year >= 2000 && year <= 2050) return `${year}-${month1}`;
  }
  return String(rawN);
}

function isCreditNoteRecordOrNo_(invoiceType, rawN) {
  const t = String(invoiceType ?? "").trim().toUpperCase();
  if (t === "ACCRECCREDIT" || t === "CREDITMEMO") return true;
  const n = String(rawN ?? "").replace(/^'/, "").trim();
  return /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(n);
}

export function formatInvNumber_(rawN, f1Format, invoiceType = "") {
  if (isBlankCell(rawN)) return "";
  const nText = String(rawN).trim();
  if (gsEq(f1Format, "Full") || isBlankCell(f1Format)) return nText;
  const isCn = isCreditNoteRecordOrNo_(invoiceType, nText);
  if (gsEq(f1Format, "StripPre")) {
    const stripped = nText.replace(/^[^-]+-/, "");
    return isCn ? `CN-${stripped}` : stripped;
  }
  if (gsEq(f1Format, "Right4")) {
    const groups = nText.match(/\d+/g);
    const digits = groups ? groups[groups.length - 1].slice(-4) : "";
    return digits ? (isCn ? `CN-${digits}` : digits) : "";
  }
  if (gsEq(f1Format, "Right5")) {
    const tail = nText.slice(-5);
    return isCn && !/^(?:CN|CR)/i.test(tail) ? `CN-${tail}` : tail;
  }
  const groups = nText.match(/\d+/g);
  const digits = groups ? groups[groups.length - 1].slice(-3) : "";
  return digits ? (isCn ? `CN-${digits}` : digits) : "";
}

function parsePaidDateCell_(rawO, accountingSystem) {
  if (isBlankCell(rawO)) return "";
  const isIsoTool =
    gsEq(accountingSystem, "Xero") ||
    gsEq(accountingSystem, "FreeAgent") ||
    gsEq(accountingSystem, "Sage");
  if (!isIsoTool) return rawO;
  if (typeof rawO === "number" && Number.isFinite(rawO)) return rawO;
  const oStr = String(rawO).trim();
  if (oStr.includes("/Date(")) {
    const m = oStr.match(/\/Date\((-?\d+)/);
    const msNum = m ? Number(m[1]) : Number(oStr.slice(6, 16)) * 1000;
    return Number.isFinite(msNum) ? msNum / 86400000 + EPOCH_OFFSET_DAYS : "";
  }
  const ser = toSerialOrNull(oStr);
  if (/^\d{4}-\d{2}-\d{2}/.test(oStr)) {
    return ser !== null ? ser : "";
  }
  return ser !== null ? ser : oStr;
}

function normalizeAppInvoiceStatus_(rawStatus, sentToContact, accountingSystem, invoiceType = "") {
  if (isBlankCell(rawStatus)) return "";
  const pStr = String(rawStatus);
  const invTypeUpper = String(invoiceType ?? "").trim().toUpperCase();
  const isCn = invTypeUpper === "ACCRECCREDIT" || invTypeUpper === "CREDITMEMO";
  const qBool = isCn || sentToContact === true || gsEq(sentToContact, "TRUE");
  const qFalse = !isCn && (sentToContact === false || gsEq(sentToContact, "FALSE"));
  if (gsEq(accountingSystem, "Xero")) {
    if (gsEq(pStr, "Paid")) return "Paid";
    if (
      (gsEq(pStr, "AUTHORISED") || gsEq(pStr, "AWAITING_PAYMENT") || gsEq(pStr, "OVERDUE")) &&
      qBool
    ) {
      return "Sent";
    }
    if (gsEq(pStr, "AUTHORISED")) return "Draft";
    return gsProper(pStr);
  }
  if (
    (gsEq(accountingSystem, "FreeAgent") || gsEq(accountingSystem, "Sage")) &&
    (gsEq(pStr, "DRAFT") || gsEq(pStr, "SUBMITTED"))
  ) {
    return "Draft";
  }
  if (gsEq(pStr, "VOIDED") || gsEq(pStr, "DELETED")) return gsProper(pStr);
  if (gsEq(pStr, "Paid")) return "Paid";
  if (
    (gsEq(pStr, "AWAITING_PAYMENT") || gsEq(pStr, "OVERDUE") || gsEq(pStr, "AUTHORISED")) &&
    qFalse
  ) {
    return qBool ? "Sent" : "Draft";
  }
  return "Sent";
}

function buildExpenseCategoryConfigFromTki_(tki, keyInfoGrid = []) {
  if (
    !tki ||
    (!tki.id &&
      !tki.client_id &&
      !Array.isArray(tki.contractor_categories) &&
      !Array.isArray(tki.passthrough_categories) &&
      !tki.direct_costs_mode &&
      !tki.revenue_or_income_mode)
  ) {
    return getExpenseCategoryConfig_(keyInfoGrid);
  }
  const revFocus = String(tki.revenue_or_income_mode || getCell(keyInfoGrid, 14, 1) || "Revenue").trim();
  const rawDcMode = String(tki.direct_costs_mode || getCell(keyInfoGrid, 7, 3) || "Contractors").trim();
  const directCostsMode = isWave10DirectCostsV2Active(tki)
    ? "Dual"
    : (revFocus.toLowerCase() === "income"
      ? "Pass-through"
      : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"));
  const cleanList = (arr) =>
    (Array.isArray(arr) ? arr : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  return {
    directCostsMode,
    contractorsList: Array.isArray(tki.contractor_categories)
      ? cleanList(tki.contractor_categories)
      : getExpenseCategoryConfig_(keyInfoGrid).contractorsList,
    passThroughList: Array.isArray(tki.passthrough_categories)
      ? cleanList(tki.passthrough_categories)
      : getExpenseCategoryConfig_(keyInfoGrid).passThroughList,
  };
}

/**
 * Evaluates InvAppList and left-side InvComp (`InvComp!A6:K`) directly from
 * relational `accounting_invoices` + `tenant_key_info` metadata.
 */
export function buildInvCompLeftRows({
  masterBundle = undefined,
  keyInfoGrid = [],
  tenantKeyInfo = null,
  invAppListSeed = [],
  invCompSeed = [],
  unpaidPulseInvKeys = null,
} = {}) {
  const tki = tenantKeyInfo || masterBundle?.tenantKeyInfo || null;
  const f1Format = String(getCell(invAppListSeed, 0, 5) || "Full").trim();
  const ca1Excl = String(getCell(invAppListSeed, 0, 78) || "").trim();
  const accountingSystem = String(tki?.accounting_tool || getCell(keyInfoGrid, 3, 16) || "Xero").trim();

  const sortHeader = getCell(invCompSeed, 1, 1) || "Sent date";
  const bu3Headers = (invAppListSeed[2] || []).slice(72, 85);
  const bz2Match0 = matchInRow0(sortHeader, bu3Headers);
  const bz2Col1 = bz2Match0 >= 0 ? bz2Match0 + 1 : 7;

  const today = todaySerial();
  const a2Months = getCell(invCompSeed, 1, 0);
  const monthsOffset = gsEq(a2Months, "All") ? -720 : -toNumOrZero(a2Months);
  const d2Start = Number(edateSerial(today, monthsOffset));
  const tkiTrackerStart = tki?.fy_start_date ? toSerialOrNull(tki.fy_start_date) : null;
  const trackerStart = tkiTrackerStart !== null ? tkiTrackerStart : getTrackerStartSerial_(keyInfoGrid);
  const preStartFloor = trackerStart !== null ? Number(edateSerial(trackerStart, -3)) : null;
  const effectiveStart = typeof preStartFloor === "number" ? Math.max(d2Start, preStartFloor) : d2Start;

  const e2On = getCell(invCompSeed, 1, 4);
  const isOff = e2On === false || gsEq(e2On, "FALSE");

  if (isOff) {
    return {
      f1Format,
      ca1Excl,
      accountingSystem,
      sortHeader,
      bz2Col1,
      today,
      effectiveStart,
      isOff: true,
      invAppLeftRows: [],
      buSourceObjects: [],
      leftBaseObjs: [],
    };
  }

  const rawInvHeaders = masterBundle?.config?.inv_headers || [];
  const invRecords = (masterBundle?.accountingInvoices || [])
    .filter((r) => (r.record_kind || "invoice") === "invoice")
    .sort((a, b) => ((a.sort_order ?? a.sheet_row_num ?? 0) - (b.sort_order ?? b.sheet_row_num ?? 0)));

  const idxA2 = matchInRow0(getCell(invAppListSeed, 1, 0), rawInvHeaders);
  const idxB2 = matchInRow0(getCell(invAppListSeed, 1, 1), rawInvHeaders);
  const idxF2 = matchInRow0(getCell(invAppListSeed, 1, 5), rawInvHeaders);
  const idxG2 = matchInRow0(getCell(invAppListSeed, 1, 6), rawInvHeaders);
  const idxH2 = matchInRow0(getCell(invAppListSeed, 1, 7), rawInvHeaders);
  const idxK2 = matchInRow0(getCell(invAppListSeed, 1, 10), rawInvHeaders);
  const idxL2 = matchInRow0(getCell(invAppListSeed, 1, 11), rawInvHeaders);
  const idxM2 = matchInRow0(getCell(invAppListSeed, 1, 12), rawInvHeaders);
  const idxO2 = matchInRow0(getCell(invAppListSeed, 1, 14), rawInvHeaders);
  const idxP2 = matchInRow0(getCell(invAppListSeed, 1, 15), rawInvHeaders);
  const idxQ2 = matchInRow0(getCell(invAppListSeed, 1, 16), rawInvHeaders);
  const idxR2 = matchInRow0(getCell(invAppListSeed, 1, 17), rawInvHeaders);
  const idxS2 = matchInRow0(getCell(invAppListSeed, 1, 18), rawInvHeaders);
  const idxT2 = matchInRow0(getCell(invAppListSeed, 1, 19), rawInvHeaders);
  const hasInvSeedMap = [
    idxA2, idxB2, idxF2, idxG2, idxH2, idxK2, idxL2,
    idxM2, idxO2, idxP2, idxQ2, idxR2, idxS2, idxT2,
  ].some((i) => i >= 0);

  const invAppLeftRows = [];
  const buSourceObjects = [];
  let invAppRowLimitCount = 0;

  for (const rec of invRecords) {
    const rNum = Number(rec.sort_order ?? rec.sheet_row_num ?? 0) || 0;
    if (rNum > 250000) continue;
    invAppRowLimitCount++;
    if (invAppRowLimitCount > 250000) break;
    const srcRow = synthesizeAccountingInvoiceRow(rec, rawInvHeaders);
    const hasSrcRow = srcRow.length > 0 && !srcRow.every(isBlankCell);
    if (!hasSrcRow && hasInvSeedMap) continue;
    const getVal = (idx) => (idx >= 0 ? (srcRow[idx] ?? "") : "");

    const A = hasInvSeedMap && hasSrcRow ? getVal(idxA2) : (rec.contact_name ?? "");
    const B = hasInvSeedMap && hasSrcRow ? getVal(idxB2) : (rec.reference || rec.description || "");
    const G = hasInvSeedMap && hasSrcRow ? getVal(idxG2) : (rec.issue_date ?? "");
    const H = hasInvSeedMap && hasSrcRow ? getVal(idxH2) : (rec.due_date ?? "");
    const K = hasInvSeedMap && hasSrcRow ? getVal(idxK2) : (rec.invoice_type || "ACCREC");
    const L = hasInvSeedMap && hasSrcRow ? getVal(idxL2) : (rec.currency_code || "GBP");
    const M = hasInvSeedMap && hasSrcRow ? getVal(idxM2) : (rec.currency_rate ?? 1);
    const rawN = hasInvSeedMap && hasSrcRow ? getVal(idxF2) : (rec.invoice_number ?? "");
    if (isBlankCell(A) && isBlankCell(rawN) && isBlankCell(K)) continue;

    const N = normalizeInvNumberRaw_(rawN);
    const O = hasInvSeedMap && hasSrcRow ? getVal(idxO2) : (rec.fully_paid_date ?? "");
    const P = hasInvSeedMap && hasSrcRow ? getVal(idxP2) : (rec.status ?? "");
    const Q = hasInvSeedMap && hasSrcRow ? getVal(idxQ2) : (rec.sent_to_contact ?? "");
    const R = hasInvSeedMap && hasSrcRow ? getVal(idxR2) : (rec.total ?? "");
    const S = hasInvSeedMap && hasSrcRow ? getVal(idxS2) : (rec.sub_total ?? "");
    const T = hasInvSeedMap && hasSrcRow ? getVal(idxT2) : (rec.tax_total ?? "");

    const rate = isBlankCell(M) ? 1 : (toNumOrNull(M) || 1);
    const isQbSystem = isQuickBooksAccountingTool(accountingSystem);
    const convInvHome = (v) => gsRound(isQbSystem ? toNumOrZero(v) * rate : toNumOrZero(v) / rate, 2);
    const C = isBlankCell(R) ? "" : convInvHome(R);
    const D = isBlankCell(S) ? "" : convInvHome(S);
    const E = isBlankCell(T) ? "" : convInvHome(T);
    const F = formatInvNumber_(N, f1Format, rec.invoice_type || B);
    const I = parsePaidDateCell_(O, accountingSystem);
    const J = normalizeAppInvoiceStatus_(P, Q, accountingSystem, rec.invoice_type || B);

    const row20 = [A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, P, Q, R, S, T];
    invAppLeftRows.push(row20);

    const isCnRow = isCreditNoteRecordOrNo_(rec.invoice_type || B, N);
    const isDraftOrZeroCn =
      isCnRow &&
      (gsEq(J, "Draft") ||
        gsEq(J, "Submitted") ||
        (Math.abs(toNumOrZero(C)) < 0.005 && Math.abs(toNumOrZero(D)) < 0.005));
    const keepForBU =
      !isBlankCell(K) &&
      !isDraftOrZeroCn &&
      (!gsEq(ca1Excl, "Yes") || (!gsEq(J, "DELETED") && !gsEq(J, "VOIDED")));
    if (keepForBU) {
      buSourceObjects.push({
        cells: row20.slice(0, 13),
        accountingId: rec.id || null,
        externalId: rec.external_id || null,
        rawInvoiceNo: N,
        isCreditNote: isCnRow,
        invoiceType: String(rec.invoice_type || B || "").trim(),
      });
    }
  }

  const buSortIdx0 = Math.max(0, bz2Col1 - 1);
  buSourceObjects.sort((oA, oB) => {
    const cmp1 = gsSortCompare(oA.cells[buSortIdx0], oB.cells[buSortIdx0], true);
    if (cmp1 !== 0) return cmp1;
    return gsSortCompare(oA.cells[6], oB.cells[6], true);
  });

  const buHeaders = (invAppListSeed[2] || []).slice(72, 84);
  const leftHeaderRow = (invCompSeed[4] || []).slice(0, 11);
  const rawLeftColMap = leftHeaderRow.map((h) => matchInRow0(h, buHeaders));
  const leftColMap = rawLeftColMap.some((i) => i >= 0)
    ? rawLeftColMap
    : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  /** @type {any[]} */
  const leftBaseObjs = [];
  for (let i = 0; i < buSourceObjects.length && i < 5001; i++) {
    const obj = buSourceObjects[i];
    const caDate = toSerialOrNull(obj.cells[6]);
    if (caDate === null) continue;
    const mapped = leftColMap.map((idx) => (idx >= 0 ? (obj.cells[idx] ?? "") : ""));
    if (mapped.every(isBlankCell)) continue;
    const fKey = String(mapped[5] ?? "").trim().toLowerCase();
    const fStripped = fKey.replace(/^#/, "");
    const matchesUnpaidPulse = Boolean(
      unpaidPulseInvKeys &&
      (preStartFloor === null || caDate >= preStartFloor) &&
      fKey &&
      (unpaidPulseInvKeys.has(fKey) || unpaidPulseInvKeys.has(fStripped))
    );
    if (caDate < effectiveStart && !matchesUnpaidPulse) continue;
    leftBaseObjs.push({
      mapped,
      accountingId: obj.accountingId,
      externalId: obj.externalId,
    });
  }

  return {
    f1Format,
    ca1Excl,
    accountingSystem,
    sortHeader,
    bz2Col1,
    today,
    effectiveStart,
    isOff: false,
    invAppLeftRows,
    buSourceObjects,
    leftBaseObjs,
  };
}

function buildEntityPlacedJobsForComp_(entityInputs, tabName) {
  const isPipeline = String(tabName || "").toLowerCase() === "pipeline";
  const jobs = isPipeline
    ? (entityInputs?.pipelineJobs || [])
    : (entityInputs?.confirmedJobs || []);
  return buildPhase8PlacedJobsList_({
    jobs,
    invoicesByJobId: entityInputs?.invoicesByJobId || null,
    expensesByJobId: entityInputs?.expensesByJobId || null,
    retainerPeriodsByJobId: entityInputs?.retainerPeriodsByJobId || null,
    seriesById: entityInputs?.seriesById || null,
    bridgeLayoutByEntityKey: entityInputs?.bridgeLayoutByTab?.[tabName] || null,
    tabName,
  });
}

function getInvSlotAmountFromEntity_(inv = {}) {
  if (inv.amount === null || inv.amount === undefined || inv.amount === "") return null;
  return resolveFullPrecisionAmount_(
    inv.amount,
    inv.field_formulas?.amount,
    inv.raw_cells,
    0,
    0,
    inv.semantic_formulas?._exact?.amount
  );
}

function getExpSlotAmountFromEntity_(exp = {}) {
  if (exp.amount === null || exp.amount === undefined || exp.amount === "") return null;
  return resolveFullPrecisionAmount_(
    exp.amount,
    exp.field_formulas?.amount,
    exp.raw_cells,
    1,
    0,
    exp.semantic_formulas?._exact?.amount
  );
}

function getJobScalarForComp_(job = {}, fieldName, col0, fallback = "") {
  const rs = job?.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : null;
  if (rs && Object.prototype.hasOwnProperty.call(rs, String(col0))) {
    const rawVal = rs[String(col0)];
    if (isBlankCell(rawVal)) return "";
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) return rawVal;
    const formulaStr = job?.field_formulas?.[fieldName];
    const hasFormula = typeof formulaStr === "string" && formulaStr.trim().startsWith("=");
    if (typeof rawVal === "string" && !hasFormula && !job?.semantic_formulas?._exact?.[fieldName]) {
      return rawVal;
    }
    return resolveFullPrecisionAmount_(
      rawVal,
      formulaStr,
      rs,
      col0,
      0,
      job?.semantic_formulas?._exact?.[fieldName]
    );
  }
  const val = job?.[fieldName];
  const formulaStr = job?.field_formulas?.[fieldName];
  const hasFormula = typeof formulaStr === "string" && formulaStr.trim().startsWith("=");
  if ((val === null || val === undefined || val === "") && !hasFormula) return fallback;
  if ((col0 === 17 || col0 === 32 || col0 === 33) && Number(val) === 0 && !hasFormula) return "";
  return resolveFullPrecisionAmount_(
    val,
    formulaStr,
    rs,
    col0,
    0,
    job?.semantic_formulas?._exact?.[fieldName]
  );
}

function getJobParentCellForComp_(job = {}, fieldName, col0, fallback = "") {
  const rs = job?.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : null;
  if (rs && Object.prototype.hasOwnProperty.call(rs, String(col0))) {
    return rs[String(col0)] ?? "";
  }
  const val = job?.[fieldName];
  if (val === null || val === undefined || val === "") return fallback;
  return val;
}

function resolveEntityInvRawAmount_(inv = {}) {
  if (
    Array.isArray(inv.raw_cells) &&
    inv.raw_cells.length > 0 &&
    isBlankCell(inv.raw_cells[0]) &&
    !inv.field_formulas?.amount
  ) {
    return null;
  }
  return getInvSlotAmountFromEntity_(inv);
}

function resolveEntityExpRawAmount_(exp = {}) {
  if (
    Array.isArray(exp.raw_cells) &&
    exp.raw_cells.length > 1 &&
    isBlankCell(exp.raw_cells[1]) &&
    !exp.field_formulas?.amount
  ) {
    return null;
  }
  return getExpSlotAmountFromEntity_(exp);
}

function buildInvSlotsFromEntityInputs_(entityInputs, vatRate) {
  const slot1 = [];
  const slot2 = [];
  const slot3 = [];
  const placed = buildEntityPlacedJobsForComp_(entityInputs, "Confirmed");
  for (const pj of placed) {
    const job = pj.job;
    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const parentA =
      Object.prototype.hasOwnProperty.call(rawScalars, "0") ? (rawScalars["0"] ?? "") : (job.customer_name ?? "");
    const parentB =
      Object.prototype.hasOwnProperty.call(rawScalars, "1") ? (rawScalars["1"] ?? "") : (job.job_name ?? "");
    const extraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const parentVatYes = isYesEntity_(job.vat_applicable);
    const isFixedRet =
      String(job.job_type || "").trim().toLowerCase() === "retainer" &&
      !/^\[varret/i.test(String(job.uneven_split || "").trim());

    const periodById = new Map();
    const periodByOff = new Map();
    for (const p of pj.periods || []) {
      if (p?.id) periodById.set(p.id, p);
      const pIdx = Number(p.period_index);
      const off = Number.isInteger(pIdx) && pj.periodBaseOffByIdx?.has(pIdx)
        ? pj.periodBaseOffByIdx.get(pIdx)
        : (Number.isInteger(Number(p.metadata?.sourceRowOffset)) ? Number(p.metadata.sourceRowOffset) : pIdx + 1);
      if (Number.isInteger(off) && off > 0 && !periodByOff.has(off)) periodByOff.set(off, p);
    }

    const sortedInvMeta = [...(pj.mappedInvMeta || [])].sort(
      (a, b) =>
        (Number(a.rowOffset) || 0) - (Number(b.rowOffset) || 0) ||
        (Number(a.slotIndex) || 0) - (Number(b.slotIndex) || 0)
    );
    for (const m of sortedInvMeta) {
      const inv = m.item;
      const amt = resolveEntityInvRawAmount_(inv);
      if (amt === null) continue;
      const ro = Number(m.rowOffset) || 0;
      let vatYes = parentVatYes;
      let matchedPeriod = null;
      let A = parentA;
      let B = parentB;
      if (ro > 0) {
        if (isFixedRet) {
          matchedPeriod =
            (inv.retainer_period_id && periodById.get(inv.retainer_period_id)) ||
            periodByOff.get(ro) ||
            null;
          if (matchedPeriod) vatYes = isYesEntity_(matchedPeriod.vat_applicable);
        }
        const childA =
          matchedPeriod?.metadata?.childCols?.["0"] ??
          matchedPeriod?.customer_name ??
          extraFields[`${ro}:0`];
        const childB =
          matchedPeriod?.metadata?.childCols?.["1"] ??
          matchedPeriod?.job_name ??
          extraFields[`${ro}:1`];
        if (childA !== undefined || childB !== undefined) {
          A = childA ?? (matchedPeriod ? parentA : "");
          B = childB ?? (matchedPeriod ? parentB : "");
        } else if (!isFixedRet) {
          A = extraFields[`${ro}:0`] ?? "";
          B = extraFields[`${ro}:1`] ?? "";
        }
      }
      const gross = amt * (vatYes ? 1 + vatRate : 1);
      const vatAmt = amt * (vatYes ? vatRate : 0);
      const rawCells = Array.isArray(inv.raw_cells) ? inv.raw_cells : [];
      const rawSd = rawCells.length > 2 ? rawCells[2] : undefined;
      const sendCell =
        rawSd !== undefined
          ? (rawSd ?? "")
          : (parseDateToExcelSerial(inv.send_date) ?? "");
      const rawDays = rawCells.length > 3 ? rawCells[3] : undefined;
      const daysVal =
        rawDays !== undefined && rawDays !== ""
          ? Number(rawDays)
          : inv.days_to_pay !== null && inv.days_to_pay !== undefined && inv.days_to_pay !== ""
            ? Number(inv.days_to_pay)
            : 0;
      const numSend = typeof sendCell === "number" && Number.isFinite(sendCell) ? sendCell : toSerialOrNull(sendCell);
      const paySerial = numSend !== null ? numSend + (Number.isFinite(daysVal) ? daysVal : 0) : "";
      const slotIdx = Number(m.slotIndex) || 0;
      const target = slotIdx === 0 ? slot1 : slotIdx === 1 ? slot2 : slot3;
      target.push({
        cells: [
          A,
          B,
          gross,
          amt,
          vatAmt,
          String(rawCells.length > 1 ? (rawCells[1] ?? "") : (inv.invoice_ref ?? "")),
          sendCell,
          paySerial,
          String(rawCells.length > 4 ? (rawCells[4] ?? "") : (inv.status ?? "")),
          !isBlankCell(A) ? slotIdx + 1 : "",
          "",
          "",
          "",
          "",
        ],
        jobId: job.id || null,
        jobInvoiceId: inv.id || null,
        accountingInvoiceId: inv.accounting_invoice_id || null,
        accountingLineIds: extractJobInvoiceLineIds(inv),
        retainerPeriodId: inv.retainer_period_id || matchedPeriod?.id || null,
        sheetRowNum: pj.baseRow + ro,
        slotIndex: slotIdx,
      });
    }
  }
  return { slot1, slot2, slot3 };
}

function buildDirSlotsFromEntityInputs_(entityInputs, vatRate) {
  const slot1 = [];
  const slot2 = [];
  const slot3 = [];
  const placed = buildEntityPlacedJobsForComp_(entityInputs, "Confirmed");
  for (const pj of placed) {
    const job = pj.job;
    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const parentA =
      Object.prototype.hasOwnProperty.call(rawScalars, "0") ? (rawScalars["0"] ?? "") : (job.customer_name ?? "");
    const parentB =
      Object.prototype.hasOwnProperty.call(rawScalars, "1") ? (rawScalars["1"] ?? "") : (job.job_name ?? "");
    const C =
      Object.prototype.hasOwnProperty.call(rawScalars, "2") ? (rawScalars["2"] ?? "") : (job.project_code ?? "");
    const extraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const periodByOff = new Map();
    for (const p of pj.periods || []) {
      const pIdx = Number(p?.period_index);
      const off = pj.periodBaseOffByIdx?.has(pIdx) ? pj.periodBaseOffByIdx.get(pIdx) : (Number.isInteger(pIdx) ? pIdx + 1 : null);
      if (Number.isInteger(off) && off > 0 && !periodByOff.has(off)) periodByOff.set(off, p);
    }
    const sortedExpMeta = [...(pj.mappedExpMeta || [])].sort(
      (a, b) =>
        (Number(a.rowOffset) || 0) - (Number(b.rowOffset) || 0) ||
        (Number(a.slotIndex) || 0) - (Number(b.slotIndex) || 0)
    );
    for (const m of sortedExpMeta) {
      const exp = m.item;
      const amt = resolveEntityExpRawAmount_(exp);
      if (amt === null) continue;
      const ro = Number(m.rowOffset) || 0;
      const matchedPeriod = ro > 0 ? periodByOff.get(ro) || null : null;
      const A = ro > 0 ? (extraFields[`${ro}:0`] ?? matchedPeriod?.customer_name ?? parentA) : parentA;
      const B = ro > 0 ? (extraFields[`${ro}:1`] ?? matchedPeriod?.job_name ?? parentB) : parentB;
      const rowC = ro > 0 ? (extraFields[`${ro}:2`] ?? C) : C;
      const rawCells = Array.isArray(exp.raw_cells) ? exp.raw_cells : [];
      const vatStr = rawCells.length > 2 ? (rawCells[2] ?? "") : (exp.vat_applicable ?? "");
      const expVatYes = gsEq(vatStr, "Yes");
      const gross = amt * (expVatYes ? 1 + vatRate : 1);
      const vatAmt = gross - amt;
      const rawRec = rawCells.length > 3 ? rawCells[3] : undefined;
      const recCell =
        rawRec !== undefined
          ? (rawRec ?? "")
          : (parseDateToExcelSerial(exp.received_date) ?? "");
      const rawDays = rawCells.length > 4 ? rawCells[4] : undefined;
      const daysVal =
        rawDays !== undefined && rawDays !== ""
          ? Number(rawDays)
          : exp.days_to_pay !== null && exp.days_to_pay !== undefined && exp.days_to_pay !== ""
            ? Number(exp.days_to_pay)
            : 0;
      const numRec = typeof recCell === "number" && Number.isFinite(recCell) ? recCell : toSerialOrNull(recCell);
      const paySerial = numRec !== null ? numRec + (Number.isFinite(daysVal) ? daysVal : 0) : "";
      const desc = String(rawCells.length > 0 ? (rawCells[0] ?? "") : (exp.description ?? ""));
      const slotIdx = Number(m.slotIndex) || 0;
      const tag = isBlankCell(A) && isBlankCell(B) && isBlankCell(desc) ? "" : `Slot${slotIdx + 1}`;
      const target = slotIdx === 0 ? slot1 : slotIdx === 1 ? slot2 : slot3;
      target.push({
        cells: [
          A,
          B,
          desc,
          gross,
          amt,
          vatAmt,
          recCell,
          paySerial,
          String(rawCells.length > 5 ? (rawCells[5] ?? "") : (exp.status ?? "")),
          String(rawCells.length > 6 ? (rawCells[6] ?? "") : (exp.external_app_id ?? "")),
          tag,
          rowC,
          "",
          "",
        ],
        jobId: job.id || null,
        jobExpenseId: exp.id || null,
        sheetRowNum: pj.baseRow + ro,
        slotIndex: slotIdx,
      });
    }
  }
  return { slot1, slot2, slot3 };
}

function buildDirOgRowsFromEntityInputs_(entityInputs) {
  const ogRows = [];
  const rawItems = [...(entityInputs?.outgoingItems || [])]
    .filter((it) => {
      const sec = String(it?.section || "").trim().toLowerCase();
      if (sec === "contractor" || sec === "making_up_cos") return true;
      const rNum = Number(it?.sheet_row_num);
      return Number.isInteger(rNum) && rNum >= 13 && rNum <= 111;
    })
    .sort((a, b) => (Number(a.sheet_row_num) || 999999) - (Number(b.sheet_row_num) || 999999));
  const outR = entityInputs?.outgoingsRollups && typeof entityInputs.outgoingsRollups === "object"
    ? entityInputs.outgoingsRollups
    : null;
  const items = [...rawItems];
  if (!items.some((it) => Number(it?.sheet_row_num) === 111) && outR?.rows?.["110"]) {
    const r110 = outR.rows["110"];
    const monthlyAmounts = {};
    for (let blk = 0; blk < 3; blk++) {
      for (let i = 0; i < 12; i++) {
        const c = colIdxForMonth36(blk * 12 + i);
        if (r110[String(c)] !== undefined && r110[String(c)] !== "") monthlyAmounts[String(c)] = r110[String(c)];
      }
    }
    if (Object.keys(monthlyAmounts).length > 0 || !isBlankCell(r110["0"])) {
      items.push({
        id: null,
        sheet_row_num: 111,
        name: r110["0"] ?? "",
        vat_applicable: r110["1"] ?? "",
        invoice_timing: r110["2"] ?? "",
        payment_timing: r110["3"] ?? "",
        delivery_pct: r110["4"] ?? "",
        raw_scalars: { "0": r110["0"] ?? "", "1": r110["1"] ?? "", "2": r110["2"] ?? "", "3": r110["3"] ?? "", "4": r110["4"] ?? "" },
        monthly_amounts: monthlyAmounts,
        monthly_ym_amounts: {},
      });
    }
  }
  const bridgeMonths = entityInputs?.fyCalendar?.months || [];
  const months = entityInputs?.pulseFyCalendar?.months?.length
    ? entityInputs.pulseFyCalendar.months
    : bridgeMonths;
  if (months.length === 0 || items.length === 0) return ogRows;

  const bridgeIdxByYm = new Map();
  for (let i = 0; i < bridgeMonths.length; i++) {
    if (bridgeMonths[i]?.ym) bridgeIdxByYm.set(bridgeMonths[i].ym, i);
  }

  const hasContractorList = Array.isArray(entityInputs?.contractorEntries);
  const byItemYm = new Map();
  const byRowCol = new Map();
  if (hasContractorList) {
    for (const e of entityInputs.contractorEntries) {
      if (!e) continue;
      if (e.outgoing_item_id && e.period_ym) {
        const k1 = `${e.outgoing_item_id}:${String(e.period_ym).trim()}`;
        if (!byItemYm.has(k1)) byItemYm.set(k1, []);
        byItemYm.get(k1).push(e);
      }
      if (e.sheet_row_num != null && e.sheet_col_idx != null) {
        const k2 = `${Number(e.sheet_row_num)}:${Number(e.sheet_col_idx)}`;
        if (!byRowCol.has(k2)) byRowCol.set(k2, []);
        byRowCol.get(k2).push(e);
      }
    }
  }

  for (const item of items) {
    const rs = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : {};
    const colA = Object.prototype.hasOwnProperty.call(rs, "0") ? rs["0"] : (item.name ?? "");
    const colB = Object.prototype.hasOwnProperty.call(rs, "1") ? rs["1"] : (item.vat_applicable ?? "");
    const colC = Object.prototype.hasOwnProperty.call(rs, "2") ? rs["2"] : (item.invoice_timing ?? "");
    const colD = Object.prototype.hasOwnProperty.call(rs, "3") ? rs["3"] : (item.payment_timing ?? "");
    const colE = Object.prototype.hasOwnProperty.call(rs, "4") ? rs["4"] : (item.delivery_pct ?? "");
    for (let m = 0; m < months.length; m++) {
      const mInfo = months[m];
      const bridgeIdx = bridgeIdxByYm.has(mInfo.ym) ? bridgeIdxByYm.get(mInfo.ym) : (m < 36 && bridgeMonths.length === 0 ? m : -1);
      const colIdx = bridgeIdx >= 0 ? colIdxForMonth36(bridgeIdx) : -1;
      const colStr = colIdx >= 0 ? String(colIdx) : "";
      let val = undefined;
      if (item.monthly_ym_amounts && Object.prototype.hasOwnProperty.call(item.monthly_ym_amounts, mInfo.ym)) {
        val = item.monthly_ym_amounts[mInfo.ym];
      } else if (colStr && item.monthly_amounts && Object.prototype.hasOwnProperty.call(item.monthly_amounts, colStr)) {
        val = item.monthly_amounts[colStr];
      }
      if (isBlankCell(val)) continue;
      /** @type {any} */
      let noteStr = "";
      if (hasContractorList) {
        const list =
          (item.id ? byItemYm.get(`${item.id}:${mInfo.ym}`) : null) ||
          (colIdx >= 0 ? byRowCol.get(`${Number(item.sheet_row_num)}:${colIdx}`) : null) ||
          null;
        if (list && list.length > 0) {
          const sorted = [...list].sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0));
          const combined = sorted.map((b) => String(b.raw_block ?? "")).join("");
          if (String(sorted[0]?.custom_formula || "") === "__number__" && combined !== "" && !Number.isNaN(Number(combined))) {
            noteStr = Number(combined);
          } else {
            noteStr = combined;
          }
        }
      } else {
        const ymNoteKey = `ym:${mInfo.ym}`;
        noteStr =
          (item.field_notes && Object.prototype.hasOwnProperty.call(item.field_notes, ymNoteKey)
            ? item.field_notes[ymNoteKey]
            : undefined) ??
          (colStr && item.cell_notes && Object.prototype.hasOwnProperty.call(item.cell_notes, colStr)
            ? item.cell_notes[colStr]
            : "") ??
          "";
      }
        ogRows.push([
          mInfo.startSerial,
          colA ?? "",
          val,
          colB ?? "",
          colC ?? "",
          colD ?? "",
          colE ?? "",
          noteStr ?? "",
          item.id || null,
          mInfo.ym,
        ]);
    }
  }
  return ogRows;
}

function parseDateCellForComp_(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val)) return val;
  return parseDateToExcelSerial(val) ?? val;
}

function getJobDateCellForComp_(job = {}, fieldName, col0) {
  const rs = job?.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : null;
  if (rs && Object.prototype.hasOwnProperty.call(rs, String(col0))) {
    return rs[String(col0)] ?? "";
  }
  return parseDateCellForComp_(job?.[fieldName]);
}

function getJobFieldByHeaderForCrm_(
  job,
  rawHeader,
  { isConfMode = false, isChild = false, childRowCols = null, isJobCosting = false } = {}
) {
  const h = String(rawHeader || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!h) return "";
  const useExternalCostsForDirect = isJobCosting || Boolean(job?.is_job_costing);
  if (isChild) {
    let col0 = null;
    if (h === "client") col0 = 0;
    else if (h === "job name") col0 = 1;
    else if (h === "project code") col0 = 2;
    else if (h === "date conf" || h === "date confirmed" || h === "date originally added to pipeline" || h === "date added") col0 = 3;
    else if (h === "lead src" || h === "lead source") col0 = 4;
    else if (h === "date job will start") col0 = 5;
    else if (h === "date job will end") col0 = 6;
    else if (h === "job revenue") col0 = 8;
    else if (h === "contractor costs") col0 = 10;
    else if (h === "external costs") col0 = 16;
    else if (h === "recharged expenses") col0 = 17;
    else if (h === "revenue" || h.startsWith("revenue (proj total")) col0 = 32;
    else if (h === "direct costs" || h.startsWith("direct costs (proj total")) col0 = useExternalCostsForDirect ? 16 : 33;
    else if (h === "vat?") col0 = 34;
    else if (h === "project / retainer") col0 = 35;
    else if (h === "prod. line" || h === "product line") col0 = 36;
    else if (h === "start date") col0 = 37;
    else if (h === "end date") col0 = 38;
    else if (h === "% likel." || h === "% likelihood" || h === "likelihood") {
      if (isConfMode) return "";
      const lv = childRowCols?.["39"];
      return lv === null || lv === undefined || lv === "" ? "" : Number(lv);
    } else if (h === "copied to confirmed tab?" || h === "copied to confirmed") {
      if (isConfMode) return "";
      col0 = 107;
    }
    if (col0 === null) return "";
    return childRowCols?.[String(col0)] ?? "";
  }
  if (h === "client") return getJobParentCellForComp_(job, "customer_name", 0, "");
  if (h === "job name") return getJobParentCellForComp_(job, "job_name", 1, "");
  if (h === "project code") return getJobParentCellForComp_(job, "project_code", 2, "");
  if (h === "lead src" || h === "lead source") return getJobParentCellForComp_(job, "lead_source", 4, "");
  if (h === "date conf" || h === "date confirmed" || h === "date originally added to pipeline" || h === "date added") {
    return getJobDateCellForComp_(job, "date_confirmed", 3);
  }
  if (h === "revenue" || h.startsWith("revenue (proj total")) {
    const rev = getJobScalarForComp_(job, "revenue", 32, "");
    if ((rev === "" || Number(rev) === 0) && job?.is_job_costing) {
      const legacyRev = getJobScalarForComp_(job, "jc_job_revenue", 8, "");
      if (legacyRev !== "" && Number(legacyRev) !== 0) return legacyRev;
    }
    return rev;
  }
  if (h === "direct costs" || h.startsWith("direct costs (proj total")) {
    if (useExternalCostsForDirect) {
      return getJobScalarForComp_(job, "jc_external_costs", 16, "");
    }
    return getJobScalarForComp_(job, "direct_costs", 33, "");
  }
  if (h === "vat?") return getJobParentCellForComp_(job, "vat_applicable", 34, "");
  if (h === "project / retainer") return getJobParentCellForComp_(job, "job_type", 35, "");
  if (h === "prod. line" || h === "product line") return getJobParentCellForComp_(job, "product_line", 36, "");
  if (h === "start date") {
    const sd = getJobDateCellForComp_(job, "start_date", 37);
    if (sd === "" && job?.is_job_costing) return getJobDateCellForComp_(job, "jc_start_date", 5);
    return sd;
  }
  if (h === "end date") {
    const rs = job?.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : null;
    if (rs && Object.prototype.hasOwnProperty.call(rs, "38")) {
      const raw38 = rs["38"] ?? "";
      if (raw38 !== "") return raw38;
      if (job.no_end_date && isBlankCell(job.end_date)) return NO_END_DATE_SERIAL;
      return "";
    }
    const rawEnd = parseDateCellForComp_(job?.end_date);
    if (rawEnd !== "") return rawEnd;
    if (job?.is_job_costing) {
      const legacyEnd = parseDateCellForComp_(job?.jc_end_date);
      if (legacyEnd !== "") return legacyEnd;
    }
    if (job?.no_end_date && isBlankCell(job?.end_date)) return NO_END_DATE_SERIAL;
    return "";
  }
  if (h === "% likel." || h === "% likelihood" || h === "likelihood") {
    if (isConfMode) return "";
    const lVal = getJobParentCellForComp_(job, "likelihood_pct", 39, "");
    return lVal === null || lVal === undefined || lVal === "" ? "" : Number(lVal);
  }
  if (h === "copied to confirmed tab?" || h === "copied to confirmed") {
    return isConfMode ? "" : getJobParentCellForComp_(job, "copied_to_confirmed", 107, "");
  }
  if (h === "date job will start") return getJobDateCellForComp_(job, "jc_start_date", 5);
  if (h === "date job will end") return getJobDateCellForComp_(job, "jc_end_date", 6);
  if (h === "job revenue") return getJobScalarForComp_(job, "jc_job_revenue", 8, "");
  if (h === "contractor costs") return getJobScalarForComp_(job, "jc_contractor_costs", 10, "");
  if (h === "external costs") return getJobScalarForComp_(job, "jc_external_costs", 16, "");
  if (h === "recharged expenses") return getJobScalarForComp_(job, "recharged_expenses", 17, "");
  return "";
}

function buildCrmPulseRowsFromEntityInputs_(entityInputs, isConfMode, dmHeaders, efHeaders, c2Start, { isJobCosting = false } = {}) {
  const placed = buildEntityPlacedJobsForComp_(entityInputs, isConfMode ? "Confirmed" : "Pipeline");
  let maxPlacedRow = 0;
  for (const pj of placed) {
    const endRow = (Number(pj.baseRow) || 0) + Math.max(0, Number(pj.maxChild) || 0);
    if (endRow > maxPlacedRow) maxPlacedRow = endRow;
  }
  const dmLimitR = Math.max(isConfMode ? 5001 : 1002, maxPlacedRow + 100);
  const efLimitR = Math.max(isConfMode ? 1001 : 1002, maxPlacedRow + 100);
  const dmObjs = [];
  const efObjs = [];

  for (const pj of placed) {
    const job = pj.job;
    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const extraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const isFixedRet =
      !isConfMode ? false : (String(job.job_type || "").trim().toLowerCase() === "retainer" && !/^\[varret/i.test(String(job.uneven_split || "").trim()));
    const periodByOff = new Map();
    for (const p of pj.periods || []) {
      const pIdx = Number(p.period_index);
      const off = Number.isInteger(pIdx) && pj.periodBaseOffByIdx?.has(pIdx) ? pj.periodBaseOffByIdx.get(pIdx) : pIdx + 1;
      if (Number.isInteger(off) && off > 0 && !periodByOff.has(off)) periodByOff.set(off, p);
    }

    const totalRows = 1 + Math.max(0, Number(pj.maxChild) || 0);
    for (let off = 0; off < totalRows; off++) {
      const sheetRowNum = pj.baseRow + off;
      const r0 = sheetRowNum - 1;
      const isChild = off > 0;
      let childRowCols = null;
      if (isChild) {
        const p = isFixedRet ? periodByOff.get(off) : null;
        const prefix = `${off}:`;
        childRowCols = {};
        for (const [k, v] of Object.entries(extraFields)) {
          if (k.startsWith(prefix)) {
            childRowCols[k.slice(prefix.length)] = v;
          }
        }
        childRowCols["0"] =
          p?.metadata?.childCols?.["0"] ??
          p?.customer_name ??
          childRowCols["0"] ??
          (p ? (rawScalars["0"] ?? job.customer_name ?? "") : "");
        childRowCols["1"] =
          p?.metadata?.childCols?.["1"] ??
          p?.job_name ??
          childRowCols["1"] ??
          (p ? (rawScalars["1"] ?? job.job_name ?? "") : "");
        childRowCols["34"] =
          p?.metadata?.childCols?.["34"] ??
          p?.vat_applicable ??
          childRowCols["34"] ??
          (p ? (job.vat_applicable ?? "") : "");
      }
      const rowA = isChild ? childRowCols["0"] : (Object.prototype.hasOwnProperty.call(rawScalars, "0") ? rawScalars["0"] : job.customer_name);
      const rowB = isChild ? childRowCols["1"] : (Object.prototype.hasOwnProperty.call(rawScalars, "1") ? rawScalars["1"] : job.job_name);
      const hasClientOrJob = !isBlankCell(rowA) || !isBlankCell(rowB);
      const extraFieldsObj = {
        leadSource: getJobFieldByHeaderForCrm_(job, "Lead src", { isConfMode, isChild, childRowCols, isJobCosting }),
        dateAdded: isConfMode ? "" : getJobFieldByHeaderForCrm_(job, "Date originally added to pipeline", { isConfMode, isChild, childRowCols, isJobCosting }),
        productLine: getJobFieldByHeaderForCrm_(job, "Prod. line", { isConfMode, isChild, childRowCols, isJobCosting }),
        projectRetainer: getJobFieldByHeaderForCrm_(job, "Project / retainer", { isConfMode, isChild, childRowCols, isJobCosting }),
      };
      if (hasClientOrJob && r0 < dmLimitR) {
        const mappedDm = dmHeaders.map((h, cIdx) => {
          if (isConfMode && (cIdx === 7 || cIdx === 8)) return "";
          return getJobFieldByHeaderForCrm_(job, h, { isConfMode, isChild, childRowCols, isJobCosting });
        });
        dmObjs.push({ mapped: mappedDm, jobId: job.id || null, sheetRowNum, extraFields: extraFieldsObj });
      }
      if (r0 < efLimitR) {
        const rawAl = isChild
          ? (childRowCols?.["37"] ?? "")
          : getJobParentCellForComp_(job, "start_date", 37, "");
        const alStart = toSerialOrNull(parseDateCellForComp_(rawAl));
        if (alStart !== null && alStart >= c2Start) {
          const mappedEf = efHeaders.map((h, cIdx) => {
            if (isConfMode && cIdx >= 7 && cIdx <= 11) return "";
            return getJobFieldByHeaderForCrm_(job, h, { isConfMode, isChild, childRowCols, isJobCosting });
          });
          efObjs.push({ mapped: mappedEf, jobId: job.id || null, sheetRowNum, extraFields: extraFieldsObj });
        }
      }
    }
  }
  return { dmObjs, efObjs };
}

export function buildExistingPulseJobsByCodeFromEntityInputs_(entityInputs) {
  const confirmedByCode = new Map();
  const pipelineByCode = new Map();
  const scanList = (list, targetMap) => {
    for (const j of list || []) {
      const code = String(j?.project_code ?? "").trim();
      if (!code) continue;
      const key = code.toLowerCase();
      if (targetMap.has(key)) continue;
      const sSerial = parseDateToExcelSerial(j.start_date);
      const eSerial = parseDateToExcelSerial(j.end_date);
      targetMap.set(key, {
        client: String(j.customer_name ?? "").trim(),
        jobName: String(j.job_name ?? "").trim(),
        projectCode: code,
        startSerial: sSerial !== null && Number.isFinite(sSerial) ? sSerial : null,
        endSerial: eSerial !== null && Number.isFinite(eSerial) ? eSerial : null,
      });
    }
  };
  scanList(entityInputs?.confirmedJobs, confirmedByCode);
  scanList(entityInputs?.pipelineJobs, pipelineByCode);
  return { confirmedByCode, pipelineByCode };
}

/**
 * Evaluates InvAppList -> InvDashList -> InvComp directly from typed relational inputs
 * (`accounting_invoices`, `ConfCalcs`, `pulse_master_sync_configs`, `pulse_jobs`).
 */
export function evaluateRelationalInvDomain({
  clientId = null,
  clientName = "",
  masterBundle = undefined,
  confCalcsGrid = [],
  keyInfoGrid = [],
  invAppListSeed = [],
  invDashListSeed = [],
  invCompSeed = [],
  confirmedJobsByRow = new Map(),
  entityInputs = null,
} = {}) {
  const sortHeaderPre = getCell(invCompSeed, 1, 1) || "Sent date";
  const by2Headers = (invDashListSeed[1] || []).slice(76, 90);
  const cd1Match0 = matchInRow0(sortHeaderPre, by2Headers);
  const cd1Col1 = cd1Match0 >= 0 ? cd1Match0 + 1 : 7;

  const tki = entityInputs?.tenantKeyInfo || masterBundle?.tenantKeyInfo || null;
  const todayPre = todaySerial();
  const a2Months = getCell(invCompSeed, 1, 0);
  const monthsOffset = gsEq(a2Months, "All") ? -720 : -toNumOrZero(a2Months);
  const d2Start = Number(edateSerial(todayPre, monthsOffset));
  const tkiTrackerStart = tki?.fy_start_date ? toSerialOrNull(tki.fy_start_date) : null;
  const trackerStart = tkiTrackerStart !== null ? tkiTrackerStart : getTrackerStartSerial_(keyInfoGrid);
  const preStartFloor = trackerStart !== null ? Number(edateSerial(trackerStart, -3)) : null;
  const effectiveStartPre = typeof preStartFloor === "number" ? Math.max(d2Start, preStartFloor) : d2Start;
  const e2On = getCell(invCompSeed, 1, 4);
  const isOffPre = e2On === false || gsEq(e2On, "FALSE");

  // Build ConfCalcs Slots 1..3 and right-hand Pulse rows BEFORE filtering left accounting rows,
  // so still-unpaid Pulse invoices aged past effectiveStart exempt their matching accounting invoice too.
  let slot1 = [];
  let slot2 = [];
  let slot3 = [];
  let invDashSortedObjs = [];
  const rightBaseObjs = [];
  const unpaidPulseInvKeys = new Set();

  if (!isOffPre) {
    if (entityInputs?.confirmedJobs && (!Array.isArray(confCalcsGrid) || confCalcsGrid.length === 0 || entityInputs.preferEntityInputs)) {
      const preVatRate = toNumOrZero(entityInputs?.tenantKeyInfo?.vat_rate ?? getCell(keyInfoGrid, 8, 1));
      const entSlots = buildInvSlotsFromEntityInputs_(entityInputs, preVatRate);
      slot1 = entSlots.slot1;
      slot2 = entSlots.slot2;
      slot3 = entSlots.slot3;
    } else {
      const maxConfRow = Math.min(confCalcsGrid.length, 5001);
      for (let r = 1; r < maxConfRow; r++) {
        const row = confCalcsGrid[r];
        if (!Array.isArray(row)) continue;
        const A = row[0] ?? "";
        const B = row[1] ?? "";
        const jobRec = confirmedJobsByRow.get(r + 1) || null;
        const pushSlot = (target, arr, slotIdx) => {
          target.push({
            cells: arr,
            jobId: jobRec?.id || null,
            sheetRowNum: r + 1,
            slotIndex: slotIdx,
          });
        };

        if (!isBlankCell(row[41])) {
          pushSlot(
            slot1,
            [A, B, row[173] ?? "", row[41], row[186] ?? "", String(row[42] ?? ""), row[43] ?? "", row[174] ?? "", row[45] ?? "", !isBlankCell(A) ? 1 : "", "", "", "", ""],
            0
          );
        }
        if (!isBlankCell(row[48])) {
          pushSlot(
            slot2,
            [A, B, row[177] ?? "", row[48], row[189] ?? "", String(row[49] ?? ""), row[50] ?? "", row[178] ?? "", row[52] ?? "", !isBlankCell(A) ? 2 : "", "", "", "", ""],
            1
          );
        }
        if (!isBlankCell(row[55])) {
          pushSlot(
            slot3,
            [A, B, row[181] ?? "", row[55], row[192] ?? "", String(row[56] ?? ""), row[57] ?? "", row[182] ?? "", row[59] ?? "", !isBlankCell(A) ? 3 : "", "", "", "", ""],
            2
          );
        }
      }
    }

    const combinedDash = [...slot1, ...slot2, ...slot3]
      .filter((item) => !isBlankCell(item.cells[0]) || !isBlankCell(item.cells[1]))
      .map((item) => {
        const r = item.cells;
        return {
          ...item,
          cells: [
            r[0],
            r[1],
            gsRound(r[2], 2),
            gsRound(r[3], 2),
            gsRound(r[4], 2),
            r[5],
            typeof r[6] === "number" ? r[6] : (toSerialOrNull(r[6]) ?? ""),
            typeof r[7] === "number" ? r[7] : (toSerialOrNull(r[7]) ?? ""),
            r[8],
            r[9],
            r[10],
            r[11],
            r[12],
            r[13],
          ],
        };
      });

    const bySortIdx0 = Math.max(0, cd1Col1 - 1);
    invDashSortedObjs = [...combinedDash].sort((a, b) =>
      gsSortCompare(a.cells[bySortIdx0], b.cells[bySortIdx0], false)
    );

    const byHeaders = (invDashListSeed[1] || []).slice(76, 90);
    const rightHeaderRow = (invCompSeed[4] || []).slice(45, 56);
    const rightColMap = rightHeaderRow.map((h) => matchInRow0(h, byHeaders));

    for (let i = 0; i < invDashSortedObjs.length && i < 25000; i++) {
      const obj = invDashSortedObjs[i];
      const ceDate = toSerialOrNull(obj.cells[6]);
      if (ceDate === null) continue;
      const mapped = rightColMap.map((idx) => (idx >= 0 ? (obj.cells[idx] ?? "") : ""));
      if (mapped.every(isBlankCell)) continue;
      const invNoStr = String(mapped[5] ?? "").trim();
      const statusStr = String(mapped[8] ?? "").trim();
      const isUnpaidOpenInv =
        isRealNonPlaceholderRef_(invNoStr) &&
        isUnpaidPulseInvoiceStatus_(statusStr) &&
        (preStartFloor === null || ceDate >= preStartFloor);
      if (ceDate < effectiveStartPre && !isUnpaidOpenInv) continue;
      rightBaseObjs.push({
        mapped,
        jobId: obj.jobId,
        jobInvoiceId: obj.jobInvoiceId || null,
        accountingInvoiceId: obj.accountingInvoiceId || null,
        accountingLineIds: Array.isArray(obj.accountingLineIds) ? obj.accountingLineIds : [],
        retainerPeriodId: obj.retainerPeriodId || null,
        sheetRowNum: obj.sheetRowNum,
        slotIndex: obj.slotIndex,
      });
      if (isUnpaidOpenInv) {
        const lo = invNoStr.toLowerCase();
        unpaidPulseInvKeys.add(lo);
        const stripped = lo.replace(/^#/, "");
        if (stripped) unpaidPulseInvKeys.add(stripped);
      }
    }
  }

  const leftSide = buildInvCompLeftRows({
    masterBundle,
    keyInfoGrid,
    tenantKeyInfo: tki,
    invAppListSeed,
    invCompSeed,
    unpaidPulseInvKeys,
  });
  const {
    f1Format,
    ca1Excl,
    accountingSystem,
    sortHeader,
    bz2Col1,
    today,
    effectiveStart,
    isOff,
    invAppLeftRows,
    buSourceObjects,
    leftBaseObjs,
  } = leftSide;

  const controls = {
    sortHeader,
    bz2Col1,
    cd1Col1,
    d2EffectiveStart: effectiveStart,
    isOff,
    f1Format,
    ca1Excl,
    accountingSystem,
  };

  if (isOff) {
    const meta = {
      client_id: clientId,
      client_name: clientName,
      domain: "inv",
      crm_mode: "",
      side: "meta",
      row_index: 0,
      entity_key: "__meta__",
      job_id: null,
      accounting_id: null,
      crm_deal_id: null,
      is_flagged: false,
      discrepancy_flags: {},
      app_snapshot: {
        isOff: true,
        d2EffectiveStart: effectiveStart,
        staleUnsentCount: 0,
        invDiscrepancyCount: 0,
        rightDiscrepancyCount: 0,
        confirmedInvoicesScanned: 0,
        leftScannedCount: 0,
        rightScannedCount: 0,
      },
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
    };
    return {
      controls,
      invAppLeftRows: [],
      invAppSortedRows: [],
      invDashSlot1: [],
      invDashSlot2: [],
      invDashSlot3: [],
      invDashSorted: [],
      leftBaseRows: [],
      rightBaseRows: [],
      leftEvalRows: [],
      rightEvalRows: [],
      flaggedRows: [],
      meta,
    };
  }

  let c2Count = 0;
  for (const rObj of rightBaseObjs) {
    const rRow = rObj.mapped;
    const az = toSerialOrNull(rRow[6]);
    if (isBlankCell(rRow[5]) && az !== null && az <= today) {
      c2Count++;
    }
  }

  const leftInvNoLowerSet = new Set();
  for (const lObj of leftBaseObjs) {
    const lf = String(lObj.mapped[5] ?? "").trim().toLowerCase();
    if (!lf) continue;
    leftInvNoLowerSet.add(lf);
    leftInvNoLowerSet.add(lf.replace(/^#/, ""));
  }

  const rightByInvNo = new Map();
  const rightAllByInvNo = new Map();
  const rightAllObjsByInvNo = new Map();
  const rightByLegacyBaseNo = new Map();
  const rightAllByAcctId = new Map();
  const rightInvCounts = new Map();
  for (let rIdx = 0; rIdx < rightBaseObjs.length; rIdx++) {
    const rObj = rightBaseObjs[rIdx];
    const dashEntry = { invCompRow: 6 + rIdx, mapped: rObj.mapped };
    if (rObj.accountingInvoiceId) {
      if (!rightAllByAcctId.has(rObj.accountingInvoiceId)) rightAllByAcctId.set(rObj.accountingInvoiceId, []);
      rightAllByAcctId.get(rObj.accountingInvoiceId).push({ rObj, dashEntry });
    }
    const key = String(rObj.mapped[5] ?? "");
    if (!key) continue;
    const lowerKey = key.toLowerCase();
    const strippedKey = lowerKey.replace(/^#/, "");
    if (!rightByInvNo.has(lowerKey)) rightByInvNo.set(lowerKey, rObj);
    if (!rightAllByInvNo.has(lowerKey)) rightAllByInvNo.set(lowerKey, []);
    rightAllByInvNo.get(lowerKey).push(dashEntry);
    if (!rightAllObjsByInvNo.has(lowerKey)) rightAllObjsByInvNo.set(lowerKey, []);
    rightAllObjsByInvNo.get(lowerKey).push({ rObj, dashEntry });
    if (strippedKey !== lowerKey) {
      if (!rightAllByInvNo.has(strippedKey)) rightAllByInvNo.set(strippedKey, []);
      rightAllByInvNo.get(strippedKey).push(dashEntry);
      if (!rightAllObjsByInvNo.has(strippedKey)) rightAllObjsByInvNo.set(strippedKey, []);
      rightAllObjsByInvNo.get(strippedKey).push({ rObj, dashEntry });
    }
    if (!leftInvNoLowerSet.has(strippedKey)) {
      const legM = /^(.+)-([1-9]\d?)$/.exec(strippedKey);
      if (legM && legM[1]) {
        const baseKey = legM[1];
        if (!rightByLegacyBaseNo.has(baseKey)) rightByLegacyBaseNo.set(baseKey, []);
        rightByLegacyBaseNo.get(baseKey).push({ rObj, dashEntry, legacyOrdinal: parseInt(legM[2], 10) });
      }
    }
    rightInvCounts.set(lowerKey, (rightInvCounts.get(lowerKey) || 0) + 1);
  }

  // Build alt display-format lookup when InvAppList!F1 is "Full" so pre-backfill / manual-shorthand
  // right-hand refs still reconcile cleanly against canonical left-hand invoice numbers.
  const displayFmtFallback =
    gsEq(f1Format, "Full") || isBlankCell(f1Format)
      ? String(tki?.automation_config?.invoiceNumberFormatting || "").trim()
      : "";
  const leftAltKeyCounts = new Map();
  if (displayFmtFallback && !gsEq(displayFmtFallback, "Full")) {
    for (const lObj of leftBaseObjs) {
      const fStr = String(lObj.mapped[5] ?? "").trim();
      if (!fStr) continue;
      const altF = formatInvNumber_(fStr, displayFmtFallback, lObj.invoiceType || "").toLowerCase();
      if (altF && altF !== fStr.toLowerCase()) {
        leftAltKeyCounts.set(altF, (leftAltKeyCounts.get(altF) || 0) + 1);
        const altNoZero = /^\d+$/.test(altF) ? altF.replace(/^0+(?=\d)/, "") : "";
        if (altNoZero && altNoZero !== altF && altNoZero !== fStr.toLowerCase()) {
          leftAltKeyCounts.set(altNoZero, (leftAltKeyCounts.get(altNoZero) || 0) + 1);
        }
      }
    }
  }

  const leftEvalRows = [];
  const flaggedRows = [];
  let invDiscrepancyCount = 0;

  for (let i = 0; i < leftBaseObjs.length; i++) {
    const lObj = leftBaseObjs[i];
    const lRow = lObj.mapped;
    const A = lRow[0], B = lRow[1], C = lRow[2], D = lRow[3], E = lRow[4], F = lRow[5];
    const G = lRow[6], H = lRow[7], I = lRow[8], J = lRow[9], K = lRow[10];

    const fKey = String(F ?? "").toLowerCase();
    const strippedFKey = fKey.replace(/^#/, "");
    let matchedPairs = [];
    if (lObj.accountingId && rightAllByAcctId.has(lObj.accountingId)) {
      const byId = rightAllByAcctId.get(lObj.accountingId);
      const byRef =
        (fKey && rightAllObjsByInvNo.get(fKey)) ||
        (strippedFKey && rightAllObjsByInvNo.get(strippedFKey)) ||
        [];
      // Union null-FK legacy slots sharing the exact same fKey
      const nullFkRefMatches = byRef.filter((p) => !p.rObj?.accountingInvoiceId);
      if (nullFkRefMatches.length > 0) {
        const seenR = new Set(byId.map((p) => p.rObj));
        matchedPairs = [...byId, ...nullFkRefMatches.filter((p) => !seenR.has(p.rObj))];
      } else {
        matchedPairs = byId;
      }
    } else if (fKey && rightAllObjsByInvNo.has(fKey)) {
      matchedPairs = rightAllObjsByInvNo.get(fKey);
    } else if (strippedFKey && rightAllObjsByInvNo.has(strippedFKey)) {
      matchedPairs = rightAllObjsByInvNo.get(strippedFKey);
    } else if (fKey && rightByLegacyBaseNo.has(fKey)) {
      matchedPairs = rightByLegacyBaseNo.get(fKey);
    } else if (strippedFKey && rightByLegacyBaseNo.has(strippedFKey)) {
      matchedPairs = rightByLegacyBaseNo.get(strippedFKey);
    } else if (displayFmtFallback && !gsEq(displayFmtFallback, "Full") && fKey) {
      const altF = formatInvNumber_(String(F ?? ""), displayFmtFallback, lObj.invoiceType || "").toLowerCase();
      const altNoZero = /^\d+$/.test(altF) ? altF.replace(/^0+(?=\d)/, "") : "";
      const hitAltKey =
        altF && altF !== fKey && (rightAllObjsByInvNo.has(altF) || rightByLegacyBaseNo.has(altF))
          ? altF
          : altNoZero && altNoZero !== fKey && (rightAllObjsByInvNo.has(altNoZero) || rightByLegacyBaseNo.has(altNoZero))
            ? altNoZero
            : "";
      if (hitAltKey) {
        const altCandidates = rightAllObjsByInvNo.get(hitAltKey) || rightByLegacyBaseNo.get(hitAltKey);
        if ((leftAltKeyCounts.get(hitAltKey) || 0) === 1 || altCandidates.some((p) => gsEq(A, p.rObj.mapped[0]))) {
          matchedPairs = altCandidates;
        }
      }
    }

    const matchedRightObjs = matchedPairs.map((p) => p.rObj);
    const matchedDashEntries = matchedPairs.map((p) => p.dashEntry);
    const matchedRightObj = matchedRightObjs[0] || null;
    const matchedRight = matchedRightObj ? matchedRightObj.mapped : null;

    const M = matchedRight ? matchedRight[5] : "";
    const S = !isBlankCell(F) && isBlankCell(M) ? 1 : "";
    const isMultiMatched = S !== 1 && matchedRightObjs.length > 1;
    let hasDisjointLineAllocations = false;
    if (isMultiMatched) {
      const nonBalSlots = matchedRightObjs.filter(
        (ro) => !String(ro.mapped[8] ?? "").toLowerCase().includes("balance")
      );
      if (nonBalSlots.length > 1 && nonBalSlots.every((ro) => Array.isArray(ro.accountingLineIds) && ro.accountingLineIds.length > 0)) {
        const seenLineIds = new Set();
        let anyOverlap = false;
        for (const ro of nonBalSlots) {
          for (const lid of ro.accountingLineIds) {
            if (seenLineIds.has(lid)) {
              anyOverlap = true;
              break;
            }
            seenLineIds.add(lid);
          }
          if (anyOverlap) break;
        }
        hasDisjointLineAllocations = !anyOverlap;
      } else if (nonBalSlots.length > 1) {
        const seenOrds = new Set();
        let allDistinctOrds = true;
        for (const ro of nonBalSlots) {
          const refS = String(ro.mapped[5] ?? "").trim().replace(/^#/, "");
          const ordM = /^.+-([1-9]\d?)$/.exec(refS);
          if (!ordM || seenOrds.has(ordM[1])) {
            allDistinctOrds = false;
            break;
          }
          seenOrds.add(ordM[1]);
        }
        hasDisjointLineAllocations = allDistinctOrds;
      }
    }
    const W = S === 1 || isBlankCell(M) ? "" : isMultiMatched && !hasDisjointLineAllocations ? 1 : "";

    const N = matchedRight ? matchedRight[0] : "";
    /** @type {any} */
    let O = "";
    if (!isBlankCell(F)) {
      if (!isMultiMatched) {
        O = matchedRight ? matchedRight[2] : "";
      } else {
        let sum = 0;
        for (const rObj of matchedRightObjs) {
          sum += toNumOrZero(rObj.mapped[2]);
        }
        O = sum;
      }
    }

    const P = matchedRight ? matchedRight[6] : "";
    /** @type {any} */
    let Q = "";
    if (!isBlankCell(F)) {
      if (!isMultiMatched) {
        Q = matchedRight ? matchedRight[7] : "";
      } else {
        let maxPaid = 0;
        for (const rObj of matchedRightObjs) {
          const baNum = toNumOrZero(rObj.mapped[7]);
          if (baNum > maxPaid) maxPaid = baNum;
        }
        Q = maxPaid === 0 ? "" : maxPaid;
      }
    }
    const R = matchedRight ? matchedRight[8] : "";

    const T = S === 1 ? "" : !gsEq(A, N) ? 1 : "";
    const U = S === 1 ? "" : Math.abs(toNumOrZero(C) - toNumOrZero(O)) > 0.02 ? 1 : "";
    const V = (() => {
      if (S === 1) return "";
      const gInt = Math.floor(gsN(toSerialOrNull(G) ?? G));
      if (isMultiMatched) {
        const nonBalDates = matchedRightObjs.filter((ro) => !/balance/i.test(String(ro?.mapped?.[8] || "")));
        const pool = nonBalDates.length > 0 ? nonBalDates : matchedRightObjs;
        return pool.every((ro) => Math.floor(gsN(toSerialOrNull(ro?.mapped?.[6]) ?? ro?.mapped?.[6])) === gInt) ? "" : 1;
      }
      return gInt !== Math.floor(gsN(toSerialOrNull(P) ?? P)) ? 1 : "";
    })();

    /** @type {any} */
    let X = "";
    if (S !== 1 && !isBlankCell(F) && !isBlankCell(I)) {
      const iInt = Math.floor(gsN(toSerialOrNull(I) ?? I));
      const hasMatchingArTrancheDate_ = (invId) => {
        if (!invId || !Array.isArray(entityInputs?.paymentTranches)) return false;
        for (const tr of entityInputs.paymentTranches) {
          if (!tr || tr.domain !== "ar_invoice" || tr.job_invoice_id !== invId) continue;
          const trDate = tr.override_payment_date || tr.expected_or_paid_date || "";
          if (trDate && Math.floor(gsN(toSerialOrNull(trDate) ?? 0)) === iInt) {
            return true;
          }
        }
        return false;
      };
      if (isMultiMatched) {
        let foundMatch = false;
        for (const rObj of matchedRightObjs) {
          if (
            Math.floor(gsN(toSerialOrNull(rObj.mapped[7]) ?? rObj.mapped[7])) === iInt ||
            hasMatchingArTrancheDate_(rObj?.jobInvoiceId)
          ) {
            foundMatch = true;
            break;
          }
        }
        X = foundMatch ? "" : 1;
      } else {
        const qInt = Math.floor(gsN(toSerialOrNull(Q) ?? Q));
        const trancheMatched = iInt !== qInt && hasMatchingArTrancheDate_(matchedRightObj?.jobInvoiceId);
        X = iInt !== qInt && !trancheMatched ? 1 : "";
      }
    }

    const rPartPaid = String(R ?? "").toLowerCase().includes("part-paid");
    const nonBalRights = matchedRightObjs.filter(
      (ro) => !String(ro?.mapped?.[8] ?? "").toLowerCase().includes("balance")
    );
    const anySlotStatusMatch =
      isMultiMatched && nonBalRights.length > 0
        ? nonBalRights.some((ro) => {
            const st = String(ro?.mapped?.[8] ?? "");
            return gsEq(J, st) || (gsEq(J, "Sent") && st.toLowerCase().includes("part-paid"));
          })
        : false;
    const Y =
      S === 1
        ? ""
        : !gsEq(J, R) && !(gsEq(J, "Sent") && rPartPaid) && !anySlotStatusMatch
          ? 1
          : "";

    const flagSum = toNumOrZero(S) + toNumOrZero(T) + toNumOrZero(U) + toNumOrZero(V) + toNumOrZero(W) + toNumOrZero(X) + toNumOrZero(Y);
    const AD = flagSum === 0 ? "" : A;
    const AE = flagSum === 0 ? "" : B;
    const AF = flagSum === 0 ? "" : F;
    if (AD || AE || AF) invDiscrepancyCount++;

    leftEvalRows.push({
      compareCells: [M, N, O, P, Q, R, S, T, U, V, W, X, Y],
      summaryCells: [AD, AE, AF],
    });

    if (flagSum > 0) {
      const matchedDashList = matchedDashEntries.length > 0
        ? matchedDashEntries
        : fKey
          ? (rightAllByInvNo.get(fKey) || rightAllByInvNo.get(strippedFKey) || [])
          : [];
      flaggedRows.push({
        client_id: clientId,
        client_name: clientName,
        domain: "inv",
        crm_mode: "",
        side: "app_vs_pulse",
        row_index: i,
        entity_key: String(F ?? ""),
        job_id: matchedRightObj?.jobId || null,
        accounting_id: lObj.accountingId || null,
        crm_deal_id: null,
        is_flagged: true,
        discrepancy_flags: {
          missing: S === 1,
          clientMismatch: T === 1,
          amountMismatch: U === 1,
          sentDateMismatch: V === 1,
          duplicateInvNo: W === 1,
          payDateMismatch: X === 1,
          statusMismatch: Y === 1,
        },
        app_snapshot: {
          client: A,
          job: B,
          gross: C,
          net: D,
          vat: E,
          invNo: F,
          sentDate: G,
          dueDate: H,
          paidDate: I,
          status: J,
          type: K,
          ...(lObj.isCreditNote ? { isCreditNote: true } : {}),
          ...(lObj.invoiceType ? { invoiceType: lObj.invoiceType } : {}),
        },
        pulse_snapshot: {
          invNo: M,
          client: N,
          gross: O,
          sentDate: P,
          paidDate: Q,
          status: R,
          matchedDashRows: matchedDashList.map(({ invCompRow, mapped: mr }) => ({
            invCompRow,
            client: mr[0],
            job: mr[1],
            gross: mr[2],
            net: mr[3],
            vat: mr[4],
            invNo: mr[5],
            sentDate: mr[6],
            paidDate: mr[7],
            status: mr[8],
            invSeq: mr[9] ?? "",
            cellRef: mr[10] ?? "",
          })),
        },
        action_payload: {
          summaryClient: AD,
          summaryJob: AE,
          summaryInvNo: AF,
        },
        ignored: false,
      });
    }
  }

  const leftByInvNo = new Map();
  const leftByAcctId = new Map();
  const leftByAltDisplayNo = new Map();
  for (const lObj of leftBaseObjs) {
    if (lObj.accountingId && !leftByAcctId.has(lObj.accountingId)) {
      leftByAcctId.set(lObj.accountingId, lObj);
    }
    const fStr = String(lObj.mapped[5] ?? "").trim();
    const key = fStr.toLowerCase();
    if (key && !leftByInvNo.has(key)) leftByInvNo.set(key, lObj);
    const strippedLKey = key.replace(/^#/, "");
    if (strippedLKey && !leftByInvNo.has(strippedLKey)) leftByInvNo.set(strippedLKey, lObj);
    if (displayFmtFallback && !gsEq(displayFmtFallback, "Full") && fStr) {
      const altF = formatInvNumber_(fStr, displayFmtFallback, lObj.invoiceType || "").toLowerCase();
      if (altF && altF !== key) {
        if (!leftByAltDisplayNo.has(altF)) leftByAltDisplayNo.set(altF, []);
        leftByAltDisplayNo.get(altF).push(lObj);
        const altNoZero = /^\d+$/.test(altF) ? altF.replace(/^0+(?=\d)/, "") : "";
        if (altNoZero && altNoZero !== altF && altNoZero !== key) {
          if (!leftByAltDisplayNo.has(altNoZero)) leftByAltDisplayNo.set(altNoZero, []);
          leftByAltDisplayNo.get(altNoZero).push(lObj);
        }
      }
    }
  }

  const rightEvalRows = [];
  let rightDiscrepancyCount = 0;

  for (let i = 0; i < rightBaseObjs.length; i++) {
    const rObj = rightBaseObjs[i];
    const rRow = rObj.mapped;
    const AT = rRow[0], AU = rRow[1], AV = rRow[2], AW = rRow[3], AX = rRow[4], AY = rRow[5];
    const AZ = rRow[6], BA = rRow[7], BB = rRow[8], BC = rRow[9], BD = rRow[10];

    const ayKey = String(AY ?? "").trim().toLowerCase();
    const strippedAyKey = ayKey.replace(/^#/, "");
    const ayNoZero = /^\d+$/.test(strippedAyKey) ? strippedAyKey.replace(/^0+(?=\d)/, "") : "";
    let matchedLeftObj =
      (rObj.accountingInvoiceId && leftByAcctId.get(rObj.accountingInvoiceId)) ||
      (ayKey ? leftByInvNo.get(ayKey) : null) ||
      (strippedAyKey ? leftByInvNo.get(strippedAyKey) : null) ||
      null;
    if (!matchedLeftObj && strippedAyKey) {
      const aySufM = /^(.+)-([1-9]\d?)$/.exec(strippedAyKey);
      const ayBaseKey = aySufM ? aySufM[1] : "";
      const ayBaseNoZero = ayBaseKey && /^\d+$/.test(ayBaseKey) ? ayBaseKey.replace(/^0+(?=\d)/, "") : "";
      if (ayBaseKey) {
        matchedLeftObj =
          leftByInvNo.get(ayBaseKey) ||
          (ayBaseNoZero ? leftByInvNo.get(ayBaseNoZero) : null) ||
          null;
      }
      if (!matchedLeftObj && displayFmtFallback && !gsEq(displayFmtFallback, "Full")) {
        const cands =
          leftByAltDisplayNo.get(strippedAyKey) ||
          (ayNoZero ? leftByAltDisplayNo.get(ayNoZero) : null) ||
          (ayBaseKey ? leftByAltDisplayNo.get(ayBaseKey) : null) ||
          (ayBaseNoZero ? leftByAltDisplayNo.get(ayBaseNoZero) : null) ||
          null;
        if (Array.isArray(cands) && cands.length > 0) {
          matchedLeftObj = cands.length === 1 ? cands[0] : (cands.find((c) => gsEq(AT, c.mapped[0])) || null);
        }
      }
    }
    const matchedLeft = matchedLeftObj ? matchedLeftObj.mapped : null;

    const BH = matchedLeft ? matchedLeft[5] : "";
    const BI = matchedLeft ? matchedLeft[2] : "";
    const BJ = matchedLeft ? matchedLeft[3] : "";
    const BK = matchedLeft ? matchedLeft[4] : "";
    const BL = matchedLeft ? matchedLeft[6] : "";
    const BM = matchedLeft ? matchedLeft[8] : "";
    const BN = matchedLeft ? matchedLeft[9] : "";

    const BO = !isBlankCell(AT) && isBlankCell(BH) ? 1 : "";
    const rightSiblingSum = (() => {
      const effAcctId = rObj?.accountingInvoiceId || matchedLeftObj?.accountingId || null;
      const byId = effAcctId ? (rightAllByAcctId.get(effAcctId) || []) : [];
      const byRef =
        (ayKey && rightAllObjsByInvNo.get(ayKey)) ||
        (strippedAyKey && rightAllObjsByInvNo.get(strippedAyKey)) ||
        [];
      let grp = byId.length > 0 ? [...byId] : [...byRef];
      if (byId.length > 0 && byRef.length > 0) {
        const seenR = new Set(grp.map((p) => p.rObj));
        for (const p of byRef) {
          if (!p.rObj?.accountingInvoiceId && !seenR.has(p.rObj)) {
            seenR.add(p.rObj);
            grp.push(p);
          }
        }
      }
      if (grp.length <= 1) return toNumOrZero(AV);
      return grp.reduce((acc, p) => acc + toNumOrZero(p?.rObj?.mapped?.[2]), 0);
    })();
    const BP = BO === 1 ? "" : Math.abs(rightSiblingSum - toNumOrZero(BI)) > 0.02 ? 1 : "";
    const BQ = BO === 1 ? "" : Math.floor(gsN(toSerialOrNull(AZ) ?? AZ)) !== Math.floor(gsN(toSerialOrNull(BL) ?? BL)) ? 1 : "";
    const hasMatchingRightArTrancheDate_ = (invId, targetSerialInt) => {
      if (!invId || !Array.isArray(entityInputs?.paymentTranches)) return false;
      for (const tr of entityInputs.paymentTranches) {
        if (!tr || tr.domain !== "ar_invoice" || tr.job_invoice_id !== invId) continue;
        const trDate = tr.override_payment_date || tr.expected_or_paid_date || "";
        if (trDate && Math.floor(gsN(toSerialOrNull(trDate) ?? 0)) === targetSerialInt) {
          return true;
        }
      }
      return false;
    };
    const BR = (() => {
      if (BO === 1 || !gsEq(BN, "Paid") || gsEq(BN, "Draft")) return "";
      const baInt = Math.floor(gsN(toSerialOrNull(BA) ?? BA));
      const bmInt = Math.floor(gsN(toSerialOrNull(BM) ?? BM));
      if (baInt === bmInt) return "";
      return hasMatchingRightArTrancheDate_(rObj?.jobInvoiceId, bmInt) ? "" : 1;
    })();
    const bbPartPaid = String(BB ?? "").toLowerCase().includes("part-paid");
    const BS = BO === 1 ? "" : !gsEq(BN, BB) && !(gsEq(BN, "Sent") && bbPartPaid) ? 1 : "";

    const rFlagSum = toNumOrZero(BO) + toNumOrZero(BP) + toNumOrZero(BQ) + toNumOrZero(BR) + toNumOrZero(BS);
    const BW = rFlagSum === 0 ? "" : AT;
    const BX = rFlagSum === 0 ? "" : AU;
    const BY = rFlagSum === 0 ? "" : AY;
    if (rFlagSum > 0) rightDiscrepancyCount++;

    rightEvalRows.push({
      compareCells: [BH, BI, BJ, BK, BL, BM, BN, BO, BP, BQ, BR, BS],
      summaryCells: [BW, BX, BY],
    });

    if (rFlagSum > 0) {
      flaggedRows.push({
        client_id: clientId,
        client_name: clientName,
        domain: "inv",
        crm_mode: "",
        side: "pulse_vs_app",
        row_index: i,
        entity_key: String(AY ?? ""),
        job_id: rObj.jobId || null,
        accounting_id: matchedLeftObj?.accountingId || null,
        crm_deal_id: null,
        is_flagged: true,
        discrepancy_flags: {
          missing: BO === 1,
          amountMismatch: BP === 1,
          sentDateMismatch: BQ === 1,
          payDateMismatch: BR === 1,
          statusMismatch: BS === 1,
        },
        app_snapshot: {
          invNo: BH,
          gross: BI,
          net: BJ,
          vat: BK,
          sentDate: BL,
          paidDate: BM,
          status: BN,
        },
        pulse_snapshot: {
          client: AT,
          job: AU,
          gross: AV,
          net: AW,
          vat: AX,
          invNo: AY,
          sentDate: AZ,
          paidDate: BA,
          status: BB,
          invSeq: BC,
          cellRef: BD,
        },
        action_payload: {
          summaryClient: BW,
          summaryJob: BX,
          summaryInvNo: BY,
        },
        ignored: false,
      });
    }
  }

  const meta = {
    client_id: clientId,
    client_name: clientName,
    domain: "inv",
    crm_mode: "",
    side: "meta",
    row_index: 0,
    entity_key: "__meta__",
    job_id: null,
    accounting_id: null,
    crm_deal_id: null,
    is_flagged: false,
    discrepancy_flags: {},
    app_snapshot: {
      isOff: false,
      d2EffectiveStart: effectiveStart,
      staleUnsentCount: c2Count,
      missingInvNumCount: c2Count,
      invDiscrepancyCount,
      rightDiscrepancyCount,
      confirmedInvoicesScanned: invDashSortedObjs.length,
      leftScannedCount: leftBaseObjs.length,
      rightScannedCount: rightBaseObjs.length,
      f1Format,
    },
    pulse_snapshot: {},
    action_payload: {},
    ignored: false,
  };

  return {
    controls,
    invAppLeftRows,
    invAppSortedRows: buSourceObjects.map((o) => o.cells),
    invDashSlot1: slot1.map((o) => o.cells),
    invDashSlot2: slot2.map((o) => o.cells),
    invDashSlot3: slot3.map((o) => o.cells),
    invDashSorted: invDashSortedObjs.map((o) => o.cells),
    leftBaseRows: leftBaseObjs.map((o) => o.mapped),
    rightBaseRows: rightBaseObjs.map((o) => o.mapped),
    leftEvalRows,
    rightEvalRows,
    flaggedRows,
    meta,
  };
}

// ============================================================================
// 1B. DIRECT COSTS EVALUATOR (JnlAppList -> DirDashList -> DirComp)
// ============================================================================

export function evaluateRelationalDirDomain({
  clientId = null,
  clientName = "",
  masterBundle = undefined,
  confCalcsGrid = [],
  outgoingsGrid = [],
  outgNotesGrid = [],
  keyInfoGrid = [],
  jnlAppListSeed = [],
  dirDashListSeed = [],
  dirCompSeed = [],
  confirmedJobsByRow = new Map(),
  entityInputs = null,
} = {}) {
  const useEntityDir =
    Boolean(entityInputs?.confirmedJobs) &&
    (Boolean(entityInputs?.preferEntityInputs) || !Array.isArray(confCalcsGrid) || confCalcsGrid.length === 0);

  // Ensure Master Outgoings Row 1 date header formula evaluation matches evaluateOutgoingsMasterTab
  const outgoingsClone = useEntityDir ? [] : clone2D_(outgoingsGrid);
  if (!useEntityDir) {
    evaluateOutgoingsMasterTab({ Outgoings: outgoingsClone, KeyInfo: keyInfoGrid });
  }

  const tki = entityInputs?.tenantKeyInfo || masterBundle?.tenantKeyInfo || null;
  const today = todaySerial();
  const a2Months = getCell(dirCompSeed, 1, 0);
  const monthsOffset = gsEq(a2Months, "All") ? -720 : -toNumOrZero(a2Months);
  const d2Start = Number(edateSerial(today, monthsOffset));
  const tkiTrackerStart = tki?.fy_start_date ? toSerialOrNull(tki.fy_start_date) : null;
  const trackerStart = tkiTrackerStart !== null ? tkiTrackerStart : getTrackerStartSerial_(keyInfoGrid);
  const expCfg = buildExpenseCategoryConfigFromTki_(tki, keyInfoGrid);
  const ptFloor = trackerStart !== null ? Number(edateSerial(trackerStart, -3)) : null;
  const contractorCutoff = trackerStart !== null ? Math.max(d2Start, trackerStart) : d2Start;
  const passThroughCutoff = typeof ptFloor === "number" ? Math.max(d2Start, ptFloor) : d2Start;

  const e2On = getCell(dirCompSeed, 1, 4);
  const isOff = e2On === false || gsEq(e2On, "FALSE");

  const vatRate = toNumOrZero(entityInputs?.tenantKeyInfo?.vat_rate ?? getCell(keyInfoGrid, 8, 1));
  const ha1SortHeader = String(getCell(dirDashListSeed, 0, 208) || "Rec date").trim();
  const et2Headers = (dirDashListSeed[1] || []).slice(149, 163);
  const hc1Match0 = matchInRow0(ha1SortHeader, et2Headers);
  const hc1Col1 = hc1Match0 >= 0 ? hc1Match0 + 1 : 7;

  const cb2SortHeader = String(getCell(jnlAppListSeed, 1, 79) || "Date").trim();

  // Always compute DirDashList slots/outgoings (matches masterFormulaEngine behavior where DirDashList does not exit on DirComp!E2=FALSE)
  let slot1 = [];
  let slot2 = [];
  let slot3 = [];
  if (useEntityDir) {
    const dirSlots = buildDirSlotsFromEntityInputs_(entityInputs, vatRate);
    slot1 = dirSlots.slot1;
    slot2 = dirSlots.slot2;
    slot3 = dirSlots.slot3;
  } else if (Array.isArray(confCalcsGrid)) {
    for (let r = 1; r < confCalcsGrid.length && r < 25000; r++) {
      const row = confCalcsGrid[r];
      if (!Array.isArray(row)) continue;
      const A = row[0] ?? "";
      const B = row[1] ?? "";
      const C = row[2] ?? "";
      const jobRec = confirmedJobsByRow.get(r + 1) || null;
      const pushSlot = (target, cells) =>
        target.push({ cells, jobId: jobRec?.id || null, sheetRowNum: r + 1 });

      if (!isBlankCell(row[76])) {
        const desc = row[75] ?? "";
        const tag = isBlankCell(A) && isBlankCell(B) && isBlankCell(desc) ? "" : "Slot1";
        pushSlot(slot1, [
          A, B, desc,
          row[196] ?? "", row[76] ?? "", row[197] ?? "", row[78] ?? "", row[200] ?? "", row[80] ?? "", row[81] ?? "",
          tag, C, "", "",
        ]);
      }
      if (!isBlankCell(row[83])) {
        const desc = row[82] ?? "";
        const tag = isBlankCell(A) && isBlankCell(B) && isBlankCell(desc) ? "" : "Slot2";
        pushSlot(slot2, [
          A, B, desc,
          row[203] ?? "", row[83] ?? "", row[204] ?? "", row[85] ?? "", row[207] ?? "", row[87] ?? "", row[88] ?? "",
          tag, C, "", "",
        ]);
      }
      if (!isBlankCell(row[90])) {
        const desc = row[89] ?? "";
        const tag = isBlankCell(A) && isBlankCell(B) && isBlankCell(desc) ? "" : "Slot3";
        pushSlot(slot3, [
          A, B, desc,
          row[210] ?? "", row[90] ?? "", row[211] ?? "", row[92] ?? "", row[214] ?? "", row[94] ?? "", row[95] ?? "",
          tag, C, "", "",
        ]);
      }
    }
  }

  let ogRows = [];
  if (useEntityDir && Array.isArray(entityInputs?.outgoingItems)) {
    ogRows = buildDirOgRowsFromEntityInputs_(entityInputs);
  } else if (Array.isArray(outgoingsClone)) {
    const blocks = [
      { startC: 6, endC: 17 },
      { startC: 21, endC: 32 },
      { startC: 36, endC: 47 },
    ];
    for (const blk of blocks) {
      for (let r = 12; r <= 110 && r < outgoingsClone.length; r++) {
        const row = outgoingsClone[r] || [];
        const notesRow = Array.isArray(outgNotesGrid) && outgNotesGrid[r] ? outgNotesGrid[r] : [];
        for (let c = blk.startC; c <= blk.endC; c++) {
          const val = row[c];
          if (isBlankCell(val)) continue;
          ogRows.push([
            getCell(outgoingsClone, 0, c),
            row[0] ?? "",
            val,
            row[1] ?? "",
            row[2] ?? "",
            row[3] ?? "",
            row[4] ?? "",
            notesRow[c] ?? "",
          ]);
        }
      }
    }
  }

  const cwRows = [];
  const dmRows = [];
  const deRows = [];

  for (const og of ogRows) {
    const [CH, CI, CJ, CK, CL, , , CO] = og;
    const coStr = String(CO ?? "");
    /** @type {any} */
    let CW = "";
    /** @type {any} */
    let CX = "";
    /** @type {any} */
    let CY = "";
    /** @type {any} */
    let CZ = "";
    /** @type {any} */
    let DA = "";
    /** @type {any} */
    let DB = "";
    if (coStr) {
      const appIdMatches = coStr.match(/\{App ID:/gi) || [];
      if (appIdMatches.length > 1) {
        CW = "Multiple";
      } else {
        const mId = coStr.match(/\{App ID:\s*([^}]+)\s*\}/);
        CW = mId ? mId[1] : "";
      }
      const mStat = coStr.match(/\{Status:\s*([^}]+)\s*\}/);
      CX = mStat ? mStat[1] : "";
      const mRec = coStr.match(/\{Rec date:\s*([^}]+)\s*\}/);
      CY = mRec ? mRec[1] : "";
      const mPay = coStr.match(/\{Pay date:\s*([^}]+)\s*\}/);
      CZ = mPay ? mPay[1] : "";
      const mDesc = coStr.match(/\{Description:\s*([^}]+)\s*\}/);
      DA = mDesc ? mDesc[1] : "";
      const mAmt = coStr.match(/\{Amt:\s*([^}]+)\s*\}/);
      if (mAmt) {
        const nAmt = toNumOrNull(mAmt[1]);
        DB = nAmt !== null ? nAmt : "";
      }
      if (appIdMatches.length >= 2) {
        const segments = coStr.split(/(?=\{App ID:)/i).filter((s) => /\{App ID:/i.test(s));
        for (const seg of segments) {
          const sId = (seg.match(/\{App ID:\s*([^}]+)\}/i) || [])[1] ?? "";
          const sStat = (seg.match(/\{Status:\s*([^}]+)\}/i) || [])[1] ?? "";
          const rawRDate = (seg.match(/\{Rec date:\s*([^}]+)\}/i) || [])[1] ?? "";
          const sRDate = rawRDate ? (toSerialOrNull(rawRDate) ?? rawRDate) : "";
          const rawPDate = (seg.match(/\{Pay date:\s*([^}]+)\}/i) || [])[1] ?? "";
          const sPDate = rawPDate ? (toSerialOrNull(rawPDate) ?? rawPDate) : "";
          const sDesc = (seg.match(/\{Description:\s*([^}]+)\}/i) || [])[1] ?? "";
          const rawAmt = (seg.match(/\{Amt:\s*([^}]+)\}/i) || [])[1] ?? "";
          const sAmt = rawAmt ? (toNumOrNull(rawAmt) ?? rawAmt) : "";
          if (sId) deRows.push([sId, sStat, sRDate, sPDate, sDesc, sAmt]);
        }
      }
    }
    cwRows.push([CW, CX, CY, CZ, DA, DB]);

    if (isBlankCell(CJ) || CW === "Multiple") {
      dmRows.push({ cells: ["", "", "", "", "", "", "", "", "", "", "", "", "", ""], jobId: null });
    } else {
      const DO = isBlankCell(DA) ? CI : DA;
      const DQ = isBlankCell(DB) ? toNumOrZero(CJ) : toNumOrZero(DB);
      const DP = isBlankCell(DQ) ? "" : gsEq(CK, "Yes") ? DQ * (1 + vatRate) : DQ;
      const DR = isBlankCell(DQ) ? "" : Number(DP) - DQ;
      /** @type {any} */
      let DS = "";
      if (!isBlankCell(CI) && CW !== "Multiple") {
        if (isBlankCell(CY)) {
          const eom = eomonthSerial(CH, 0);
          DS = eom !== "" ? (gsEq(CL, "Curr") ? eom : Number(eom) + 5) : "";
        } else {
          DS = toSerialOrNull(CY) ?? CY;
        }
      }
      /** @type {any} */
      let DT = "";
      if (!isBlankCell(DS) && String(CZ ?? "").trim() !== "") {
        DT = toSerialOrNull(CZ) ?? CZ;
      }
      const DU = isBlankCell(CX) || CW === "Multiple" ? "" : CX;
      const DV = isBlankCell(CW) || CW === "Multiple" ? "" : CW;
      const DW = isBlankCell(DO) && isBlankCell(DP) ? "" : `OG-${formatSerialDMMMYY(CH)}`;
      dmRows.push({ cells: ["", "", DO, DP, DQ, DR, DS, DT, DU, DV, DW, "", "", ""], jobId: null });
    }
  }

  const ecRows = [];
  for (const de of deRows) {
    const [DE, DF, DG, DH, DI, DJ] = de;
    if (isBlankCell(DE)) continue;
    const EL = DE;
    const EE = DI;
    const EG = toNumOrZero(DJ);
    const matchedOg = ogRows.find((r) => String(r[7] ?? "").toLowerCase().includes(String(EL).toLowerCase()));
    const ckMatch = matchedOg ? matchedOg[3] : "Not Found";
    const chMatch = matchedOg ? matchedOg[0] : "";
    const EF = EG * (gsEq(ckMatch, "Yes") ? 1 + vatRate : 1);
    const EH = EF - EG;
    const EM = chMatch !== "" ? `OG-${formatSerialDMMMYY(chMatch)}` : "OG-Not Found";
    ecRows.push({ cells: ["", "", EE, EF, EG, EH, DG, DH, DF, EL, EM, "", "", ""], jobId: null });
  }

  const etObjs = [...slot1, ...slot2, ...slot3, ...dmRows, ...ecRows]
    .filter((item) => !isBlankCell(item.cells[3]))
    .map((item) => {
      const r = item.cells;
      const c4 = toNumOrNull(r[3]);
      const c5 = toNumOrNull(r[4]);
      const c6 = toNumOrNull(r[5]);
      const c7 = toSerialOrNull(r[6]);
      const c8 = toSerialOrNull(r[7]);
      return {
        ...item,
        cells: [
          String(r[0] ?? ""),
          String(r[1] ?? ""),
          String(r[2] ?? ""),
          c4 !== null ? gsRound(c4, 2) : String(r[3] ?? ""),
          c5 !== null ? gsRound(c5, 2) : String(r[4] ?? ""),
          c6 !== null ? gsRound(c6, 2) : String(r[5] ?? ""),
          c7 !== null ? Math.floor(c7) : String(r[6] ?? ""),
          c8 !== null ? Math.floor(c8) : String(r[7] ?? ""),
          String(r[8] ?? ""),
          String(r[9] ?? ""),
          String(r[10] ?? ""),
          String(r[11] ?? ""),
          String(r[12] ?? ""),
          String(r[13] ?? ""),
        ],
      };
    });

  const gwSortIdx0 = Math.max(0, hc1Col1 - 1);
  const gwObjs = [...etObjs].sort((a, b) => gsSortCompare(a.cells[gwSortIdx0], b.cells[gwSortIdx0], true));

  const controls = {
    hc1Col1,
    d2EffectiveOff: expCfg.directCostsMode === "Dual"
      ? Math.min(passThroughCutoff || Infinity, contractorCutoff || Infinity) === Infinity ? passThroughCutoff : Math.min(passThroughCutoff || Infinity, contractorCutoff || Infinity)
      : (expCfg.directCostsMode === "Pass-through" ? passThroughCutoff : contractorCutoff),
    isOff,
    cb2SortHeader,
    contractorCutoff,
    passThroughCutoff,
  };

  if (isOff) {
    const meta = {
      client_id: clientId,
      client_name: clientName,
      domain: "dir",
      crm_mode: "",
      side: "meta",
      row_index: 0,
      entity_key: "__meta__",
      job_id: null,
      accounting_id: null,
      crm_deal_id: null,
      is_flagged: false,
      discrepancy_flags: {},
      app_snapshot: {
        isOff: true,
        d2EffectiveStart: controls.d2EffectiveOff,
        unreconGapCount: 0,
        manualEntryCount: 0,
        dirDiscrepancyCount: 0,
        rightDiscrepancyCount: 0,
        confirmedDirectCostsScanned: etObjs.length,
        leftScannedCount: 0,
        rightScannedCount: 0,
      },
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
    };
    return {
      controls,
      outgoingsEvaluatedGrid: outgoingsClone,
      jnlAbRows: [],
      jnlAoRows: [],
      jnlSortedRows: [],
      dirDashState: { slot1, slot2, slot3, ogRows, cwRows, deRows, dmRows, ecRows, etObjs, gwObjs },
      leftBaseRows: [],
      rightBaseRows: [],
      leftEvalRows: [],
      rightEvalRows: [],
      flaggedRows: [],
      meta,
    };
  }

  // JnlAppList
  const rawJnlHeaders = masterBundle?.config?.jnl_headers || [];
  const abColMap = [];
  for (let c = 27; c <= 41; c++) {
    const h = getCell(jnlAppListSeed, 1, c);
    abColMap.push(matchInRow0(h, rawJnlHeaders));
  }
  const hasJnlSeedMap = abColMap.some((i) => i >= 0);
  const jnlRecords = [...(masterBundle?.accountingDirectCosts || [])].sort(
    (a, b) => (a.sort_order ?? a.sheet_row_num ?? 0) - (b.sort_order ?? b.sheet_row_num ?? 0)
  );
  const jnlAbRows = [];
  const jnlAoObjs = [];
  let jnlCount = 0;

  for (const rec of jnlRecords) {
    const rNum = Number(rec.sort_order ?? rec.sheet_row_num ?? 0) || 0;
    if (rNum > 100000) continue;
    jnlCount++;
    if (jnlCount > 100000) break;
    const srcRow = synthesizeDirectCostRow(rec, rawJnlHeaders);
    const hasSrcRow = srcRow.length > 0 && !srcRow.every(isBlankCell);
    if (!hasSrcRow && hasJnlSeedMap) continue;
    const abRow = hasJnlSeedMap && hasSrcRow
      ? abColMap.map((idx) => (idx >= 0 ? (srcRow[idx] ?? "") : ""))
      : [
          rec.txn_date ?? "",
          rec.supplier_name || rec.description || "",
          rec.net_amount ?? 0,
          rec.reference ?? "",
          rec.account_name ?? "",
          rec.status ?? "",
          rec.external_id ?? "",
          rec.paid_date ?? "",
          rec.vat_amount ?? 0,
          rec.gross_amount ?? 0,
          rec.currency_code || "GBP",
          rec.currency_rate ?? 1,
          rec.amount_due ?? 0,
          rec.amount_paid ?? 0,
          rec.due_date ?? "",
        ];
    jnlAbRows.push(abRow);

    const [AB, AC, AD, AE, AF, AG, AH, AI, AJ, AK, AL, AM, AN, AO, AP] = abRow;
    if (isBlankCell(AB)) continue;

    const rate = isBlankCell(AM) ? 1 : (toNumOrNull(AM) || 1);
    const dirTool = String(
      entityInputs?.tenantKeyInfo?.accounting_tool ||
        masterBundle?.tenantKeyInfo?.accounting_tool ||
        getCell(keyInfoGrid, 3, 16) ||
        ""
    ).trim();
    const isQbDir = isQuickBooksAccountingTool(dirTool);
    const convDirCost = (v) => gsRound(isQbDir ? toNumOrZero(v) * rate : toNumOrZero(v), 2);
    const C = isBlankCell(AD) ? "" : convDirCost(AD);
    const F = gsEq(AG, "PAID")
      ? "Paid"
      : gsEq(AG, "AUTHORISED") || gsEq(AG, "UNPAID")
        ? "Received"
        : "";

    const I = isBlankCell(AJ) ? "" : convDirCost(AJ);
    const J = isBlankCell(AK) ? "" : convDirCost(AK);
    const N = isBlankCell(AN) ? "" : convDirCost(AN);
    const O = isBlankCell(AO) ? "" : convDirCost(AO);

    jnlAoObjs.push({
      cells: [AB, AC, C, AE, AF, F, String(AH ?? ""), AI, I, J, AL, AM, N, O, AP],
      accountingId: rec.id || null,
      sourceType: String(rec.source_type || rec.bill_details?.entityType || "").trim(),
    });
  }

  const a3Headers = (jnlAppListSeed[2] || []).slice(0, 15);
  const jnlSortCol0 = Math.max(0, matchInRow0(cb2SortHeader, a3Headers));
  const jnlSortedObjs = [...jnlAoObjs].sort((a, b) =>
    gsSortCompare(a.cells[jnlSortCol0], b.cells[jnlSortCol0], true)
  );

  // DirComp right base first
  const gwHeaders = (dirDashListSeed[1] || []).slice(204, 218);
  const rightHeaders = (dirCompSeed[4] || []).slice(110, 121);
  const rawRightColMap = rightHeaders.map((h) => matchInRow0(h, gwHeaders));
  const rightColMap = rawRightColMap.some((i) => i >= 0)
    ? rawRightColMap
    : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  const rightBaseObjs = [];
  const dirTrancheDateSerialsByAppId = new Map();
  if (Array.isArray(entityInputs?.paymentTranches) && entityInputs.paymentTranches.length > 0) {
    const extByExpId = new Map();
    if (entityInputs.expensesByJobId instanceof Map) {
      for (const list of entityInputs.expensesByJobId.values()) {
        for (const e of list || []) {
          const aid = String(e?.external_app_id || "").trim().toLowerCase();
          if (e?.id && aid) extByExpId.set(e.id, aid);
        }
      }
    }
    const extByCeId = new Map();
    for (const ce of entityInputs.contractorEntries || []) {
      const aid = String(ce?.external_app_id || "").trim().toLowerCase();
      if (ce?.id && aid) extByCeId.set(ce.id, aid);
    }
    for (const tr of entityInputs.paymentTranches) {
      if (!tr || tr.domain === "ar_invoice") continue;
      const aid =
        tr.domain === "ap_job_expense"
          ? extByExpId.get(tr.job_expense_id)
          : extByCeId.get(tr.contractor_entry_id);
      if (!aid) continue;
      const d = tr.override_payment_date || tr.expected_or_paid_date || "";
      if (!d) continue;
      const sVal = Math.floor(gsN(toSerialOrNull(d) ?? 0));
      if (!sVal) continue;
      if (!dirTrancheDateSerialsByAppId.has(aid)) dirTrancheDateSerialsByAppId.set(aid, new Set());
      dirTrancheDateSerialsByAppId.get(aid).add(sVal);
    }
  }
  const confirmedSlotAppIds = new Set();
  const unpaidPulseBillAppIds = new Set();
  let hasPreStartConfirmedSlot = false;

  const lineIdsByAppIdQueue = new Map();
  if (entityInputs?.expensesByJobId instanceof Map) {
    for (const list of entityInputs.expensesByJobId.values()) {
      for (const e of list || []) {
        const aid = String(e?.external_app_id || "").trim().toLowerCase();
        const lids = Array.isArray(e?.accounting_line_ids) ? e.accounting_line_ids.map(String).filter(Boolean) : [];
        if (aid && lids.length > 0) {
          if (!lineIdsByAppIdQueue.has(aid)) lineIdsByAppIdQueue.set(aid, []);
          lineIdsByAppIdQueue.get(aid).push(lids);
        }
      }
    }
  }
  for (const ce of entityInputs?.contractorEntries || []) {
    const aid = String(ce?.external_app_id || "").trim().toLowerCase();
    const lids = Array.isArray(ce?.accounting_line_ids) ? ce.accounting_line_ids.map(String).filter(Boolean) : [];
    if (aid && lids.length > 0) {
      if (!lineIdsByAppIdQueue.has(aid)) lineIdsByAppIdQueue.set(aid, []);
      lineIdsByAppIdQueue.get(aid).push(lids);
    }
  }

  for (let i = 0; i < gwObjs.length && i < 25000; i++) {
    const obj = gwObjs[i];
    const row = obj.cells;
    const hcDate = toSerialOrNull(row[6]); // HC = Rec date (col idx 6 in GW..HJ)
    const gzGross = toNumOrNull(row[3]);  // GZ = Gross Amount (col idx 3)
    if (hcDate === null || gzGross === null || gzGross === 0) continue;
    const mapped = rightColMap.map((idx) => (idx >= 0 ? (row[idx] ?? "") : ""));
    if (mapped.every(isBlankCell)) continue;
    const srcStr = String(mapped[10] ?? "").trim().toUpperCase();
    const isOutgoingsRow = srcStr.startsWith("OG-") || (!srcStr && isBlankCell(mapped[0]) && isBlankCell(mapped[1]));
    const rowCutoff = isOutgoingsRow ? contractorCutoff : passThroughCutoff;
    const floorCutoff = isOutgoingsRow ? trackerStart : ptFloor;
    const dpKey = String(mapped[9] ?? "").trim().toLowerCase();
    const isUnpaidOpenBill =
      isRealNonPlaceholderRef_(mapped[9]) &&
      isUnpaidPulseBillStatus_(mapped[8]) &&
      (floorCutoff === null || hcDate >= floorCutoff);
    if (hcDate < rowCutoff && !isUnpaidOpenBill) continue;
    const qLids = dpKey ? lineIdsByAppIdQueue.get(dpKey) : null;
    const accountingLineIds = qLids && qLids.length > 0 ? qLids.shift() : [];
    rightBaseObjs.push({ mapped, jobId: obj.jobId, accountingLineIds });
    if (isUnpaidOpenBill && dpKey) unpaidPulseBillAppIds.add(dpKey);
    if (!isOutgoingsRow) {
      if (dpKey) confirmedSlotAppIds.add(dpKey);
      if (hcDate < contractorCutoff) hasPreStartConfirmedSlot = true;
    }
  }

  // Include cross-domain overhead allocation legs (`outgoing_overhead`) so DirComp reconciles Job + Contractor + Overhead splits to £0.00
  const overheadAllocs = Array.isArray(entityInputs?.directCostOverheadAllocations)
    ? entityInputs.directCostOverheadAllocations
    : Array.isArray(tki?.key_info_extra?.directCostOverheadAllocations)
      ? tki.key_info_extra.directCostOverheadAllocations
      : [];
  const rawLeftBaseCheck_ = new Map();
  for (let i = 0; i < jnlSortedObjs.length && i < 25000; i++) {
    const o = jnlSortedObjs[i];
    const txK = String(o?.cells?.[6] ?? "").trim().toLowerCase();
    if (txK && !rawLeftBaseCheck_.has(txK)) rawLeftBaseCheck_.set(txK, o);
  }
  for (const oh of overheadAllocs) {
    if (!oh || String(oh.target_domain || "outgoing_overhead") !== "outgoing_overhead") continue;
    const ohExtId = String(oh.external_app_id || "").trim();
    const ohNet = toNumOrNull(oh.net_amount);
    if (!ohExtId || ohNet === null || Math.abs(ohNet) < 0.005) continue;
    const ohVat = toNumOrNull(oh.vat_amount) ?? 0;
    const ohGross = toNumOrNull(oh.gross_amount) ?? gsRound(ohNet + ohVat, 2);
    const ohKey = ohExtId.toLowerCase();
    const parentAcct = rawLeftBaseCheck_.get(ohKey)?.cells || null;
    const ohRecDate = toSerialOrNull(oh.received_date || (parentAcct ? parentAcct[0] : "") || (oh.period_ym ? `${oh.period_ym}-01` : ""));
    const ohPayDate = oh.paid_date ? toSerialOrNull(oh.paid_date) : (parentAcct && !isBlankCell(parentAcct[7]) ? toSerialOrNull(parentAcct[7]) : null);
    const ohStatus = oh.status || (parentAcct && String(parentAcct[5] || "").trim() ? String(parentAcct[5]) : "Received");
    const ohDesc = oh.description || (parentAcct && String(parentAcct[1] || "").trim() ? String(parentAcct[1]) : "Overhead allocation");
    confirmedSlotAppIds.add(ohKey);
    rightBaseObjs.push({
      mapped: [
        "",
        oh.outgoing_item_name || "Overhead",
        ohDesc,
        ohGross,
        ohNet,
        ohVat,
        ohRecDate ?? "",
        ohPayDate ?? "",
        ohStatus,
        ohExtId,
        "OH-Alloc",
      ],
      jobId: null,
      isOverheadAllocation: true,
      accountingLineIds: Array.isArray(oh.accounting_line_ids) ? oh.accounting_line_ids.map(String).filter(Boolean) : [],
    });
  }

  const d2Effective =
    expCfg.directCostsMode === "Dual"
      ? Math.min(passThroughCutoff || Infinity, contractorCutoff || Infinity) === Infinity ? passThroughCutoff : Math.min(passThroughCutoff || Infinity, contractorCutoff || Infinity)
      : (expCfg.directCostsMode === "Pass-through" || hasPreStartConfirmedSlot
        ? passThroughCutoff
        : contractorCutoff);
  controls.d2Effective = d2Effective;

  // DirComp left base
  const caHeaders = (jnlAppListSeed[2] || []).slice(78, 92);
  const leftHeaders = (dirCompSeed[4] || []).slice(0, 14);
  const rawLeftColMap = leftHeaders.map((h) => matchInRow0(h, caHeaders));
  const leftColMap = rawLeftColMap.some((i) => i >= 0)
    ? rawLeftColMap
    : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

  const leftBaseObjs = [];
  for (let i = 0; i < jnlSortedObjs.length && i < 25000; i++) {
    const obj = jnlSortedObjs[i];
    const caDate = toSerialOrNull(obj.cells[0]);
    if (caDate === null) continue;
    const mapped = leftColMap.map((idx) => (idx >= 0 ? (obj.cells[idx] ?? "") : ""));
    if (mapped.every(isBlankCell)) continue;
    const isPassThrough = classifyExpenseCategory_(mapped[4], expCfg) === "passthrough";
    const txKey = String(mapped[6] ?? "").trim().toLowerCase();
    const isLinkedConfirmedSlot = Boolean(txKey && confirmedSlotAppIds.has(txKey));
    const rowCutoff = isPassThrough || isLinkedConfirmedSlot ? passThroughCutoff : contractorCutoff;
    const leftFloor = isPassThrough || isLinkedConfirmedSlot ? ptFloor : trackerStart;
    const matchesUnpaidPulse = Boolean(
      txKey &&
      unpaidPulseBillAppIds.has(txKey) &&
      (leftFloor === null || caDate >= leftFloor)
    );
    if (caDate < rowCutoff && !matchesUnpaidPulse) continue;
    leftBaseObjs.push({ mapped, accountingId: obj.accountingId, sourceType: obj.sourceType || "" });
  }

  let b2Count = 0;
  let c2Count = 0;
  for (const rObj of rightBaseObjs) {
    const rRow = rObj.mapped;
    const dpStr = String(rRow[9] ?? "").toUpperCase();
    const dmDate = toSerialOrNull(rRow[6]);
    if (dmDate !== null && dmDate <= today) {
      if (dpStr.includes("UNRECON-GAP")) b2Count++;
      if (dpStr.includes("MANUAL-ENTRY") || dpStr.includes("PLACE-EXP")) c2Count++;
    }
  }

  const rightByAppId = new Map();
  const rightAppIdCounts = new Map();
  const rightLegsByAppId = new Map();
  for (const rObj of rightBaseObjs) {
    const key = String(rObj.mapped[9] ?? "").toLowerCase();
    if (!key) continue;
    if (!rightByAppId.has(key)) rightByAppId.set(key, rObj);
    rightAppIdCounts.set(key, (rightAppIdCounts.get(key) || 0) + 1);
    if (!rightLegsByAppId.has(key)) rightLegsByAppId.set(key, []);
    rightLegsByAppId.get(key).push(rObj);
  }
  const intentionalLineSplitAppIds = new Set();
  for (const [key, legs] of rightLegsByAppId.entries()) {
    if (legs.length <= 1) continue;
    const seenLineIds = new Set();
    let allDisjoint = true;
    for (const lg of legs) {
      const lids = Array.isArray(lg.accountingLineIds) ? lg.accountingLineIds : [];
      if (lids.length === 0) { allDisjoint = false; break; }
      for (const lid of lids) {
        if (seenLineIds.has(lid)) { allDisjoint = false; break; }
        seenLineIds.add(lid);
      }
      if (!allDisjoint) break;
    }
    if (allDisjoint && seenLineIds.size > 0) intentionalLineSplitAppIds.add(key);
  }

  const leftEvalRows = [];
  const flaggedRows = [];
  let dirDiscrepancyCount = 0;

  for (let i = 0; i < leftBaseObjs.length; i++) {
    const lObj = leftBaseObjs[i];
    const lRow = lObj.mapped;
    const A = lRow[0], B = lRow[1], C = lRow[2], D = lRow[3], E = lRow[4], F = lRow[5];
    const G = lRow[6], H = lRow[7], I = lRow[8], J = lRow[9];

    const gKey = String(G ?? "").toLowerCase();
    const matchedRightObj = gKey ? rightByAppId.get(gKey) : null;
    const matchedRight = matchedRightObj ? matchedRightObj.mapped : null;

    const X = matchedRight ? matchedRight[9] : "";
    const AO = !isBlankCell(G) && isBlankCell(X) ? 1 : "";
    const xKey = String(X ?? "").toLowerCase();
    const isMultiLegAppId = AO !== 1 && !isBlankCell(X) && (rightAppIdCounts.get(xKey) || 0) > 1;
    const isIntentionalSplitAppId = isMultiLegAppId && intentionalLineSplitAppIds.has(xKey);
    const AP = isMultiLegAppId && !isIntentionalSplitAppId ? 1 : "";

    const Y = matchedRight ? matchedRight[0] : "";
    const Z = matchedRight ? matchedRight[1] : "";
    const AA = matchedRight ? matchedRight[2] : "";

    /** @type {any} */
    let AB = "";
    /** @type {any} */
    let AC = "";
    /** @type {any} */
    let AD = "";
    if (!isBlankCell(G)) {
      if (!isMultiLegAppId) {
        AB = matchedRight ? matchedRight[3] : "";
        AC = matchedRight ? matchedRight[4] : "";
        AD = matchedRight ? matchedRight[5] : "";
      } else {
        let sumDJ = 0, sumDK = 0, sumDL = 0;
        for (const rObj of rightBaseObjs) {
          if (String(rObj.mapped[9] ?? "").toLowerCase() === xKey) {
            sumDJ += toNumOrZero(rObj.mapped[3]);
            sumDK += toNumOrZero(rObj.mapped[4]);
            sumDL += toNumOrZero(rObj.mapped[5]);
          }
        }
        AB = gsRound(sumDJ, 2);
        AC = gsRound(sumDK, 2);
        AD = gsRound(sumDL, 2);
      }
    }

    const AE = matchedRight ? matchedRight[6] : "";
    /** @type {any} */
    let AF = "";
    if (!isBlankCell(G)) {
      if (!isMultiLegAppId) {
        AF = matchedRight ? matchedRight[7] : "";
      } else {
        let mx = 0;
        for (const rObj of rightBaseObjs) {
          if (String(rObj.mapped[9] ?? "").toLowerCase() === xKey) {
            const dnVal = toNumOrZero(rObj.mapped[7]);
            if (dnVal > mx) mx = dnVal;
          }
        }
        AF = mx === 0 ? "" : mx;
      }
    }
    const AG = matchedRight ? matchedRight[8] : "";
    const AH = matchedRight ? matchedRight[10] : "";

    const AQ = AO === 1 ? "" : !gsEq(B, AA) ? 1 : "";
    const AR = AO === 1 ? "" : toNumOrZero(C) !== toNumOrZero(AC) ? 1 : "";
    const AS = AO === 1 ? "" : Math.abs(toNumOrZero(I) - toNumOrZero(AD)) > 0.05 ? 1 : "";
    const AT = AO === 1 ? "" : Math.floor(gsN(toSerialOrNull(A) ?? A)) !== Math.floor(gsN(toSerialOrNull(AE) ?? AE)) ? 1 : "";

    /** @type {any} */
    let AU = "";
    if (AO !== 1 && !isBlankCell(G) && !isBlankCell(H)) {
      const hInt = Math.floor(gsN(toSerialOrNull(H) ?? H));
      if (isMultiLegAppId) {
        const trSet = gKey ? dirTrancheDateSerialsByAppId.get(gKey) : null;
        let hasMatch = Boolean(trSet && trSet.has(hInt));
        if (!hasMatch) {
          for (const rObj of rightBaseObjs) {
            if (
              String(rObj.mapped[9] ?? "").toLowerCase() === gKey &&
              Math.floor(gsN(toSerialOrNull(rObj.mapped[7]) ?? rObj.mapped[7])) === hInt
            ) {
              hasMatch = true;
              break;
            }
          }
        }
        AU = hasMatch ? "" : 1;
      } else {
        const afInt = Math.floor(gsN(toSerialOrNull(AF) ?? AF));
        const trSet = gKey ? dirTrancheDateSerialsByAppId.get(gKey) : null;
        AU = hInt !== afInt && !(trSet && trSet.has(hInt)) ? 1 : "";
      }
    }

    const agPartPaid = String(AG ?? "").toLowerCase().includes("part-paid");
    const AV = AO === 1 ? "" : !gsEq(F, AG) && !(gsEq(F, "Received") && agPartPaid) ? 1 : "";

    leftEvalRows.push({
      compareCells: [X, Y, Z, AA, AB, AC, AD, AE, AF, AG, AH],
      flagCells: [AO, AP, AQ, AR, AS, AT, AU, AV],
    });

    const anyLeftFlag = [AO, AP, AQ, AR, AS, AT, AU, AV].some((v) => v === 1);
    if (anyLeftFlag) dirDiscrepancyCount++;
    if (anyLeftFlag) {
      flaggedRows.push({
        client_id: clientId,
        client_name: clientName,
        domain: "dir",
        crm_mode: "",
        side: "app_vs_pulse",
        row_index: i,
        entity_key: String(G ?? ""),
        job_id: matchedRightObj?.jobId || null,
        accounting_id: lObj.accountingId || null,
        crm_deal_id: null,
        is_flagged: true,
        discrepancy_flags: {
          missing: AO === 1,
          duplicateAppId: AP === 1,
          descMismatch: AQ === 1,
          netMismatch: AR === 1,
          vatMismatch: AS === 1,
          recDateMismatch: AT === 1,
          payDateMismatch: AU === 1,
          statusMismatch: AV === 1,
        },
        app_snapshot: {
          recDate: A,
          desc: B,
          net: C,
          ref: D,
          account: E,
          status: F,
          txId: G,
          paidDate: H,
          vat: I,
          gross: J,
          contactName: lRow[11] ?? "",
          sourceType: lObj.sourceType || "",
        },
        pulse_snapshot: {
          appId: X,
          client: Y,
          job: Z,
          desc: AA,
          gross: AB,
          net: AC,
          vat: AD,
          recDate: AE,
          paidDate: AF,
          status: AG,
          source: AH,
        },
        action_payload: {},
        ignored: false,
      });
    }
  }

  const leftByTxId = new Map();
  for (const lObj of leftBaseObjs) {
    const key = String(lObj.mapped[6] ?? "").toLowerCase();
    if (key && !leftByTxId.has(key)) leftByTxId.set(key, lObj);
  }

  const rightEvalRows = [];
  let rightDiscrepancyCount = 0;

  for (let i = 0; i < rightBaseObjs.length; i++) {
    const rObj = rightBaseObjs[i];
    const rRow = rObj.mapped;
    const DG = rRow[0], DH = rRow[1], DI = rRow[2], DJ = rRow[3], DK = rRow[4], DL = rRow[5];
    const DM = rRow[6], DN = rRow[7], DO = rRow[8], DP = rRow[9], DQ = rRow[10];

    const dpKey = String(DP ?? "").toLowerCase();
    const matchedLeftObj = dpKey ? leftByTxId.get(dpKey) : null;
    const matchedLeft = matchedLeftObj ? matchedLeftObj.mapped : null;

    const EP = matchedLeft ? matchedLeft[6] : "";
    const EQ = matchedLeft ? matchedLeft[0] : "";
    const ER = matchedLeft ? matchedLeft[1] : "";
    const ES = matchedLeft ? matchedLeft[2] : "";
    const ET = matchedLeft ? matchedLeft[3] : "";
    const EU = matchedLeft ? matchedLeft[4] : "";
    const EV = matchedLeft ? matchedLeft[5] : "";
    const EW = matchedLeft ? matchedLeft[7] : "";
    const EX = matchedLeft ? matchedLeft[8] : "";
    const EY = matchedLeft ? matchedLeft[9] : "";

    const FJ = !isBlankCell(DI) && isBlankCell(EP) ? 1 : "";
    const epKey = String(EP ?? "").toLowerCase();
    const isRightMultiLeg = FJ !== 1 && !isBlankCell(EP) && (rightAppIdCounts.get(epKey) || 0) > 1;
    const isRightIntentionalSplit = isRightMultiLeg && intentionalLineSplitAppIds.has(epKey);
    const FK = isRightMultiLeg && !isRightIntentionalSplit ? 1 : "";
    const FL = FJ === 1 || isRightIntentionalSplit ? "" : !gsEq(DI, ER) ? 1 : "";
    const FM = FJ === 1 || FK === 1 || isRightIntentionalSplit ? "" : toNumOrZero(DK) !== toNumOrZero(ES) ? 1 : "";
    const FN = FJ === 1 || FK === 1 || isRightIntentionalSplit ? "" : toNumOrZero(DK) !== toNumOrZero(ES) ? 1 : "";
    const FO = FJ === 1 ? "" : Math.floor(gsN(toSerialOrNull(DM) ?? DM)) !== Math.floor(gsN(toSerialOrNull(EQ) ?? EQ)) ? 1 : "";
    const dnInt = Math.floor(gsN(toSerialOrNull(DN) ?? DN));
    const ewInt = Math.floor(gsN(toSerialOrNull(EW) ?? EW));
    const fpTrSet = epKey ? dirTrancheDateSerialsByAppId.get(epKey) : null;
    const FP = FJ === 1 || FK === 1 ? "" : dnInt !== ewInt && !(fpTrSet && fpTrSet.has(ewInt)) ? 1 : "";
    const doPartPaid = String(DO ?? "").toLowerCase().includes("part-paid");
    const FQ = FJ === 1 ? "" : !gsEq(DO, EV) && !(gsEq(EV, "Received") && doPartPaid) ? 1 : "";

    rightEvalRows.push({
      compareCells: [EP, EQ, ER, ES, ET, EU, EV, EW, EX, EY],
      flagCells: [FJ, FK, FL, FM, FN, FO, FP, FQ],
    });

    const anyRightFlag = [FJ, FK, FL, FM, FN, FO, FP, FQ].some((v) => v === 1);
    if (anyRightFlag) rightDiscrepancyCount++;
    if (anyRightFlag) {
      flaggedRows.push({
        client_id: clientId,
        client_name: clientName,
        domain: "dir",
        crm_mode: "",
        side: "pulse_vs_app",
        row_index: i,
        entity_key: String(DP ?? ""),
        job_id: rObj.jobId || null,
        accounting_id: matchedLeftObj?.accountingId || null,
        crm_deal_id: null,
        is_flagged: true,
        discrepancy_flags: {
          missing: FJ === 1,
          duplicateAppId: FK === 1,
          descMismatch: FL === 1,
          netMismatch: FM === 1,
          fnDupNetMismatch: FN === 1,
          recDateMismatch: FO === 1,
          payDateMismatch: FP === 1,
          statusMismatch: FQ === 1,
        },
        app_snapshot: {
          txId: EP,
          recDate: EQ,
          desc: ER,
          net: ES,
          ref: ET,
          account: EU,
          status: EV,
          paidDate: EW,
          vat: EX,
          gross: EY,
          sourceType: matchedLeftObj?.sourceType || "",
        },
        pulse_snapshot: {
          client: DG,
          job: DH,
          desc: DI,
          gross: DJ,
          net: DK,
          vat: DL,
          recDate: DM,
          paidDate: DN,
          status: DO,
          appId: DP,
          source: DQ,
        },
        action_payload: {},
        ignored: false,
      });
    }
  }

  const meta = {
    client_id: clientId,
    client_name: clientName,
    domain: "dir",
    crm_mode: "",
    side: "meta",
    row_index: 0,
    entity_key: "__meta__",
    job_id: null,
    accounting_id: null,
    crm_deal_id: null,
    is_flagged: false,
    discrepancy_flags: {},
    app_snapshot: {
      isOff: false,
      d2EffectiveStart: d2Effective,
      unreconGapCount: b2Count,
      manualEntryCount: c2Count,
      dirDiscrepancyCount,
      rightDiscrepancyCount,
      confirmedDirectCostsScanned: etObjs.length,
      leftScannedCount: leftBaseObjs.length,
      rightScannedCount: rightBaseObjs.length,
    },
    pulse_snapshot: {},
    action_payload: {},
    ignored: false,
  };

  return {
    controls,
    outgoingsEvaluatedGrid: outgoingsClone,
    jnlAbRows,
    jnlAoRows: jnlAoObjs.map((o) => o.cells),
    jnlSortedRows: jnlSortedObjs.map((o) => o.cells),
    dirDashState: { slot1, slot2, slot3, ogRows, cwRows, deRows, dmRows, ecRows, etObjs, gwObjs },
    leftBaseRows: leftBaseObjs.map((o) => o.mapped),
    rightBaseRows: rightBaseObjs.map((o) => o.mapped),
    leftEvalRows,
    rightEvalRows,
    flaggedRows,
    meta,
  };
}

// ============================================================================
// 1C. CRM EVALUATOR (CRMList -> CRMComp)
// ============================================================================

function roundCrmMoney2_(val) {
  const rounded = gsRound(val, 2);
  return rounded === 0 ? 0 : rounded;
}

export function evaluateRelationalCrmDomain({
  clientId = null,
  clientName = "",
  masterBundle = undefined,
  confCalcsGrid = [],
  pipeCalcsGrid = [],
  dataChgAlertGrid = [],
  keyInfoGrid = [],
  crmListSeed = [],
  crmCompSeed = [],
  crmMode = null,
  jobsByRow = new Map(),
  closedMonthsMeta = null,
  crmSanitizerContext = null,
  entityInputs = null,
  crmOverridesByCode = null,
} = {}) {
  const b2Mode = String(crmMode || getCell(crmCompSeed, 1, 1) || "Pipeline").trim();
  const isConfMode = gsEq(b2Mode, "Confirmed");
  const normalizedCrmMode = isConfMode ? "Confirmed" : "Pipeline";
  const useEntityCrm =
    Boolean(entityInputs) &&
    (Boolean(entityInputs.preferEntityInputs) ||
      (isConfMode ? (!Array.isArray(confCalcsGrid) || confCalcsGrid.length === 0) : (!Array.isArray(pipeCalcsGrid) || pipeCalcsGrid.length === 0)));

  const today = Number.isFinite(crmSanitizerContext?.todaySerial)
    ? crmSanitizerContext.todaySerial
    : todaySerial();
  const a2Months = getCell(crmCompSeed, 1, 0);
  const monthsOffset = gsEq(a2Months, "All") ? -720 : -toNumOrZero(a2Months);
  const c2Start = Number(edateSerial(today, monthsOffset));

  const currMonthStart = Number(eomonthSerial(today, -1)) + 1;
  let l2Count = 0;
  if (Array.isArray(entityInputs?.pipelineJobs) && useEntityCrm) {
    const pList = [...entityInputs.pipelineJobs].sort((a, b) => {
      const ra = a.sheet_row_num != null ? Number(a.sheet_row_num) : Number.POSITIVE_INFINITY;
      const rb = b.sheet_row_num != null ? Number(b.sheet_row_num) : Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
      return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
    });
    for (let idx = 0; idx < pList.length && idx < 25000; idx++) {
      const j = pList[idx];
      const alStart = parseDateToExcelSerial(j?.start_date);
      const anLike =
        j?.likelihood_pct !== null && j?.likelihood_pct !== undefined && j?.likelihood_pct !== ""
          ? Number(j.likelihood_pct)
          : null;
      const ddCopied = String(j?.copied_to_confirmed ?? "");
      if (alStart !== null && alStart > 0 && alStart < currMonthStart && anLike !== null && anLike > 0 && !gsEq(ddCopied, "Yes")) {
        l2Count++;
      }
    }
  } else if (Array.isArray(pipeCalcsGrid)) {
    for (let r = 1; r < pipeCalcsGrid.length && r < 25000; r++) {
      const row = pipeCalcsGrid[r];
      if (!Array.isArray(row)) continue;
      const alStart = toSerialOrNull(row[37]);
      const anLike = toNumOrNull(row[39]);
      const ddCopied = String(row[107] ?? "");
      if (alStart !== null && alStart > 0 && alStart < currMonthStart && anLike !== null && anLike > 0 && !gsEq(ddCopied, "Yes")) {
        l2Count++;
      }
    }
  }

  // Clone mutable row 4/5 metadata in crmCompSeed slice cleanly for ignore & JobCosting header healing
  const crmCompHeaderRow4 = [...(crmCompSeed[3] || [])];
  const crmCompHeaderRow5 = [...(crmCompSeed[4] || [])];
  const getH5 = (c) => crmCompHeaderRow5[c] ?? "";
  const setH5 = (c, v) => { crmCompHeaderRow5[c] = v; };
  const getH4 = (c) => crmCompHeaderRow4[c] ?? "";
  const setH4 = (c, v) => { crmCompHeaderRow4[c] = v; };

  const tkiEntity = entityInputs?.tenantKeyInfo || null;
  const isJobCosting =
    gsEq(String(tkiEntity?.job_costing_style || getCell(keyInfoGrid, 10, 3) || "").trim(), "JobCosting") ||
    !isBlankCell(getH5(66)) ||
    !isBlankCell(getH5(175));

  const dateHeader5 = isConfMode ? "Date conf" : "Date originally added to pipeline";
  setH5(64, dateHeader5);
  setH5(125, dateHeader5);
  setH5(144, isConfMode ? "Date confirmed" : "Date originally added to pipeline");
  setH5(173, dateHeader5);

  if (isJobCosting) {
    const hadLegacyJcHeaders =
      gsEq(getH5(66), "Date job will start") ||
      gsEq(getH5(67), "Date job will end") ||
      gsEq(getH5(69), "Job revenue") ||
      gsEq(getH5(175), "Date job will start") ||
      gsEq(getH5(176), "Date job will end") ||
      gsEq(getH5(178), "Job revenue");
    for (const c of [66, 67, 69, 175, 176, 178]) {
      setH5(c, "");
    }
    if (hadLegacyJcHeaders) {
      for (const c of [93, 98, 99, 202, 207, 208]) {
        if (gsEq(getH4(c), "Ignore")) setH4(c, "");
      }
    }
    setH4(94, "Ignore");
    setH4(203, "Ignore");
    setH5(77, "External costs");
    setH5(186, "External costs");
    if (isBlankCell(getH5(209)) || String(getH5(209)).trim().startsWith("=")) setH5(209, "% likel.");
    const hc5Val = String(getH5(210) ?? "").trim();
    if (isBlankCell(hc5Val) || hc5Val.startsWith("=") || hc5Val === "Total direct costs check") {
      setH5(210, "Copied to confirmed tab?");
    }
  }

  const ae4RemBlankEnd = String(getH4(30) || "No").trim();
  const ai4RemBlankRev = String(getH4(34) || "No").trim();
  const e2On = getCell(crmCompSeed, 1, 4);
  const isOff = e2On === false || gsEq(e2On, "FALSE");

  // CRMList config
  const dd2ConfDef = String(getCell(crmListSeed, 1, 107) || "").trim();
  const df2StatIncl = String(getCell(crmListSeed, 1, 109) || "").trim();
  const dh2AndOr = String(getCell(crmListSeed, 1, 111) || "Or").trim();
  const dy2PipeDef = gsEq(dd2ConfDef, "Likelihood 100%") ? "Likelihood < 100%" : "";
  const ea2StatExcl = df2StatIncl;
  const ec2AndOr = String(getCell(crmListSeed, 1, 132) || "And").trim();
  const ee2AddExcl = String(getCell(crmListSeed, 1, 134) || "").trim();

  const controls = {
    b2Mode: normalizedCrmMode,
    c2Start,
    l2Count,
    isJobCosting,
    isOff,
    crmCompHeaderRow4,
    crmCompHeaderRow5,
    dd2ConfDef,
    df2StatIncl,
    dh2AndOr,
    dy2PipeDef,
    ea2StatExcl,
  };

  if (isOff) {
    const meta = {
      client_id: clientId,
      client_name: clientName,
      domain: "crm",
      crm_mode: normalizedCrmMode,
      side: "meta",
      row_index: 0,
      entity_key: "__meta__",
      job_id: null,
      accounting_id: null,
      crm_deal_id: null,
      is_flagged: false,
      discrepancy_flags: {},
      app_snapshot: {
        isOff: true,
        c2Start,
        overduePipelineCount: l2Count,
        crmDashDiscrepancyCount: 0,
        crmAppDiscrepancyCount: 0,
        crmDiscrepancyCount: 0,
        crmDealsCount: (masterBundle?.crmDeals || []).length,
        sheetJobsCount: 0,
      },
      pulse_snapshot: {},
      action_payload: {},
      ignored: false,
    };
    return {
      controls,
      crmListState: { abRows: [], aoRows: [], caRows: [], czRows: [], duRows: [] },
      aRows: [],
      xRows: [],
      dmRows: [],
      efRows: [],
      leftEvalRows: [],
      rightEvalRows: [],
      flaggedRows: [],
      meta,
    };
  }

  const a2Mode = String(getCell(crmListSeed, 1, 0) || "Other").trim();
  const d2Mode = String(getCell(crmListSeed, 1, 3) || "Actual").trim();
  const f2Mode = String(getCell(crmListSeed, 1, 5) || "Actual").trim();
  const g2Mode = String(getCell(crmListSeed, 1, 6) || "Actual").trim();
  const h2Mode = String(getCell(crmListSeed, 1, 7) || "Actual").trim();
  const j2Mode = String(getCell(crmListSeed, 1, 9) || "From CRM").trim();
  const k2Mode = String(getCell(crmListSeed, 1, 10) || "Actual").trim();
  const m2Mode = String(getCell(crmListSeed, 1, 12) || "Actual").trim();
  const cb2Sort = String(getCell(crmListSeed, 1, 79) || "Start date").trim();

  const lookupKeyInfo = (needle, startR0, endR0, keyCol0, valCol0) => {
    if (isBlankCell(needle)) return "";
    if (tkiEntity) {
      if (keyCol0 === 4 && Array.isArray(tkiEntity.product_line_mappings)) {
        const hit = tkiEntity.product_line_mappings.find((m) => gsValEq(m?.crmProductLine, needle));
        return hit ? (hit.mappedTo ?? "") : "";
      }
      if (keyCol0 === 8 && Array.isArray(tkiEntity.lead_source_mappings)) {
        const hit = tkiEntity.lead_source_mappings.find((m) => gsValEq(m?.crmSource, needle));
        return hit ? (hit.mappedTo ?? "") : "";
      }
      if (keyCol0 === 11 && Array.isArray(tkiEntity.crm_status_mappings)) {
        const hit = tkiEntity.crm_status_mappings.find((m) => gsValEq(m?.status, needle));
        if (!hit) return "";
        return valCol0 === 13 ? (hit.startDateRule ?? "") : (hit.likelihood ?? "");
      }
    }
    if (!Array.isArray(keyInfoGrid)) return "";
    for (let r = startR0; r <= endR0 && r < keyInfoGrid.length; r++) {
      const k = getCell(keyInfoGrid, r, keyCol0);
      if (gsValEq(k, needle)) return getCell(keyInfoGrid, r, valCol0);
    }
    return "";
  };

  const rawCrmHeaders = masterBundle?.config?.crm_raw_headers || [];
  const abColMap = [];
  for (let c = 27; c <= 41; c++) {
    const h = getCell(crmListSeed, 1, c);
    abColMap.push(matchInRow0(h, rawCrmHeaders));
  }
  const hasCrmSeedMap = abColMap.some((i) => i >= 0);

  const crmRecords = [...(masterBundle?.crmDeals || [])].sort(
    (a, b) => (a.sort_order ?? a.sheet_row_num ?? 0) - (b.sort_order ?? b.sheet_row_num ?? 0)
  );
  const date2050 = ymdToSerial(2050, 12, 31);
  const inclRegex = buildSafeCommaOrRegex_(df2StatIncl);
  const exclRegex = buildSafeCommaOrRegex_(ea2StatExcl);
  const addExclRegex = buildSafeCommaOrRegex_(ee2AddExcl);
  const tenantSanitizerCfg = extractCrmSanitizerTenantConfig({
    tenantKeyInfo: tkiEntity,
    keyInfoGrid,
    dataChgAlertGrid,
    todaySerial: today,
  });
  const effSanitizerCtx = crmSanitizerContext
    ? {
      ...tenantSanitizerCfg,
      ...crmSanitizerContext,
      crmDrives: crmSanitizerContext.crmDrives === undefined ? tenantSanitizerCfg.crmDrives : crmSanitizerContext.crmDrives,
      copyToConfEnabled: crmSanitizerContext.copyToConfEnabled === undefined ? tenantSanitizerCfg.copyToConfEnabled : crmSanitizerContext.copyToConfEnabled,
      confirmedStartIgnored: crmSanitizerContext.confirmedStartIgnored === undefined ? tenantSanitizerCfg.confirmedStartIgnored : crmSanitizerContext.confirmedStartIgnored,
      confirmedEndIgnored: crmSanitizerContext.confirmedEndIgnored === undefined ? tenantSanitizerCfg.confirmedEndIgnored : crmSanitizerContext.confirmedEndIgnored,
      lookbackCutoffSerial: crmSanitizerContext.lookbackCutoffSerial === undefined ? tenantSanitizerCfg.lookbackCutoffSerial : crmSanitizerContext.lookbackCutoffSerial,
    }
    : {
      ...tenantSanitizerCfg,
      scriptProperties: masterBundle?.config?.script_properties || {},
      parsedProps: parseCrmSanitizerProps(masterBundle?.config?.script_properties || {}),
      existingPulseJobsByCode: useEntityCrm
        ? buildExistingPulseJobsByCodeFromEntityInputs_(entityInputs)
        : buildExistingPulseJobsByCode({ confCalcsGrid, pipeCalcsGrid }),
      closedMonthsMeta: closedMonthsMeta || null,
      todaySerial: today,
    };
  const abRows = [];
  const aoObjs = [];
  let crmLimitCount = 0;

  for (const rec of crmRecords) {
    const rNum = Number(rec.sort_order ?? rec.sheet_row_num ?? 0) || 0;
    if (rNum > 100000) continue;
    crmLimitCount++;
    if (crmLimitCount > 100000) break;
    const rawCrmHeaders = masterBundle?.config?.crm_raw_headers || [];
    const srcRow = synthesizeCrmDealRow(rec, rawCrmHeaders);
    const hasSrcRow = srcRow.length > 0 && !srcRow.every(isBlankCell);
    if (!hasSrcRow && hasCrmSeedMap) continue;
    const abRow = hasCrmSeedMap && hasSrcRow
      ? abColMap.map((idx) => (idx >= 0 ? (srcRow[idx] ?? "") : ""))
      : [
          rec.company_name ?? "",
          rec.deal_name ?? "",
          rec.project_code ?? "",
          rec.revenue ?? "",
          rec.direct_costs ?? "",
          rec.start_date ?? "",
          rec.end_date ?? "",
          rec.likelihood ?? "",
          rec.status ?? "",
          rec.deal_type ?? "",
          rec.lead_source ?? "",
          rec.date_added ?? "",
          rec.product_line ?? "",
          rec.external_id ?? "",
          "",
        ];
    abRows.push(abRow);

    const [AB, AC, AD, AE, AF, AG, AH, AI, AJ, AK, AL, AM, AN, AO, AP] = abRow;
    if (isBlankCell(AB) && isBlankCell(AC)) {
      aoObjs.push({
        cells: ["", "", "", "", "", "", "", "", "", "", "", "", "", "", ""],
        crmDealId: rec.id || null,
        matchedJobId: rec.matched_job_id || null,
      });
      continue;
    }

    let A = AB;
    if (!isBlankCell(AB) && gsEq(a2Mode, "String")) {
      const parts = String(AB).split('"');
      A = parts[7] ?? AB;
    }
    const B = AC;
    const C = AD;

    /** @type {any} */
    let D = "";
    if (!isBlankCell(AE)) {
      if (gsEq(d2Mode, "Actual")) {
        const n = toNumOrNull(AE);
        D = n !== null ? roundCrmMoney2_(n) : AE;
      } else {
        const n = toNumOrNull(AE);
        if (n !== null) D = roundCrmMoney2_(n);
        else {
          const m = String(AE).match(/(\d*\.?\d+)/);
          D = m ? roundCrmMoney2_(Number(m[1])) : "";
        }
      }
    }
    const rawENum = isBlankCell(AF) ? null : toNumOrNull(AF);
    const E = isBlankCell(D)
      ? (isJobCosting && !isBlankCell(AF) ? (rawENum !== null ? roundCrmMoney2_(rawENum) : AF) : "")
      : isBlankCell(AF)
        ? 0
        : (rawENum !== null ? roundCrmMoney2_(rawENum) : AF);

    let J = "";
    const akStr = String(AK ?? "");
    const isRet = /retain/i.test(akStr);
    const isProj = /proj/i.test(akStr);
    if (gsEq(j2Mode, "From CRM")) J = AK;
    else if (gsEq(j2Mode, "All project")) J = "Project";
    else if (gsEq(j2Mode, "FromCRMOrAllProject")) J = isBlankCell(AK) ? "Project" : AK;
    else if (gsEq(j2Mode, "FromCRMOrAllRetainer")) J = isBlankCell(AK) ? "Retainer" : AK;
    else if (gsEq(j2Mode, "FromCRMConvertOrAllProject")) J = isBlankCell(AK) ? "Project" : isRet ? "Retainer" : isProj ? "Project" : AK;
    else if (gsEq(j2Mode, "FromCRMConvertOrAllRetainer")) J = isBlankCell(AK) ? "Retainer" : isRet ? "Retainer" : isProj ? "Project" : AK;
    else J = "Retainer";

    /** @type {any} */
    let F = "";
    let startWasDerivedByStatus = false;
    if (!isBlankCell(AG) || gsEq(f2Mode, "Actual OR by Status")) {
      if (gsEq(f2Mode, "Actual")) {
        const s = toSerialOrNull(AG);
        F = s !== null ? Math.floor(s) : "";
      } else if (gsEq(f2Mode, "Convert US")) {
        const parts = String(AG).split(/[\/,]/).map((x) => Number(x.trim()));
        if (parts.length >= 3) F = ymdToSerial(parts[2], parts[0], parts[1]);
      } else if (gsEq(f2Mode, "Actual OR by Status")) {
        if (isBlankCell(AG)) {
          const mOff = toNumOrNull(lookupKeyInfo(AJ, 31, 74, 11, 13));
          if (mOff !== null) {
            const ed = edateSerial(today, mOff);
            const eom = eomonthSerial(ed, -1);
            F = eom !== "" ? eom + 1 : "";
            startWasDerivedByStatus = F !== "";
          }
        } else {
          F = toSerialOrNull(AG) ?? AG;
        }
      } else {
        F = toSerialOrNull(AG) ?? AG;
      }
    }

    /** @type {any} */
    let G = "";
    if (!isBlankCell(F)) {
      const fInt = Math.floor(toSerialOrNull(F) ?? 0);
      const ahSerial = toSerialOrNull(AH);
      const ahInt = ahSerial !== null ? Math.floor(ahSerial) : null;
      const ahBlank = isBlankCell(AH);

      if (gsEq(g2Mode, "Actual")) G = ahBlank ? "" : (ahInt ?? "");
      else if (gsEq(g2Mode, "Months")) G = ahBlank ? "" : Number(edateSerial(fInt, toNumOrZero(AH))) - 1;
      else if (gsEq(g2Mode, "AddRetEnd")) G = ahBlank && gsEq(J, "Retainer") ? date2050 : ahBlank ? "" : (ahInt ?? "");
      else if (gsEq(g2Mode, "2MonthsForAll")) G = Math.floor(Number(edateSerial(fInt, 2)));
      else if (gsEq(g2Mode, "3MonthsForAll")) G = Math.floor(Number(edateSerial(fInt, 3)));
      else if (gsEq(g2Mode, "4MonthsForAll")) G = Math.floor(Number(edateSerial(fInt, 4)));
      else if (gsEq(g2Mode, "ActualOr2MonthsForAll")) G = ahBlank ? Math.floor(Number(edateSerial(fInt, 2))) : (ahInt ?? "");
      else if (gsEq(g2Mode, "ActualOr3MonthsForAll")) G = ahBlank ? Math.floor(Number(edateSerial(fInt, 3))) : (ahInt ?? "");
      else if (gsEq(g2Mode, "ActualOr4MonthsForAll")) G = ahBlank ? Math.floor(Number(edateSerial(fInt, 4))) : (ahInt ?? "");
      else if (gsEq(g2Mode, "MonthsOr2MonthsForAll")) G = ahBlank ? Math.floor(Number(edateSerial(fInt, 2))) : Number(edateSerial(fInt, toNumOrZero(AH))) - 1;
      else if (gsEq(g2Mode, "MonthsOr3MonthsForAll")) G = ahBlank ? Math.floor(Number(edateSerial(fInt, 3))) : Number(edateSerial(fInt, toNumOrZero(AH))) - 1;
      else if (gsEq(g2Mode, "MonthsOr4MonthsForAll")) G = ahBlank ? Math.floor(Number(edateSerial(fInt, 4))) : Number(edateSerial(fInt, toNumOrZero(AH))) - 1;
      else if (gsEq(g2Mode, "ActualOrAddRetEndOr2MonthsProj")) G = ahBlank ? (gsEq(J, "Retainer") ? date2050 : Math.floor(Number(edateSerial(fInt, 2)))) : (ahInt ?? "");
      else if (gsEq(g2Mode, "ActualOrAddRetEndOr3MonthsProj")) G = ahBlank ? (gsEq(J, "Retainer") ? date2050 : Math.floor(Number(edateSerial(fInt, 3)))) : (ahInt ?? "");
      else if (gsEq(g2Mode, "ActualOrAddRetEndOr4MonthsProj")) G = ahBlank ? (gsEq(J, "Retainer") ? date2050 : Math.floor(Number(edateSerial(fInt, 4)))) : (ahInt ?? "");
    }

    /** @type {any} */
    let H = "";
    if (gsEq(h2Mode, "Mapped")) H = lookupKeyInfo(AI, 31, 74, 11, 12);
    else if (gsEq(h2Mode, "Divide by 100")) {
      const n = toNumOrNull(AI);
      H = n !== null ? n / 100 : "";
    } else if (gsEq(h2Mode, "ActualOrMappedByStatus")) {
      H = isBlankCell(AI) ? lookupKeyInfo(AJ, 31, 74, 11, 12) : (toNumOrNull(AI) ?? AI);
    } else {
      H = toNumOrNull(AI) ?? AI;
    }

    const I = AJ;
    const K = gsEq(k2Mode, "Mapped") ? lookupKeyInfo(AL, 31, 74, 8, 9) : AL;
    const L = toSerialOrNull(AM) ?? AM;
    const M = gsEq(m2Mode, "Mapped") ? lookupKeyInfo(AN, 22, 36, 4, 5) : AN;
    const N = AO;

    const unmappedLeadSource = gsEq(k2Mode, "Mapped") && !isBlankCell(AL) && isBlankCell(K) ? String(AL).trim() : "";
    const unmappedProductLine = gsEq(m2Mode, "Mapped") && !isBlankCell(AN) && isBlankCell(M) ? String(AN).trim() : "";
    const unmappedRaw =
      unmappedLeadSource || unmappedProductLine
        ? { leadSource: unmappedLeadSource, productLine: unmappedProductLine }
        : null;

    const sanitized = sanitizeCrmListRow_({
      rowValues: [A, B, C, D, E, F, G, H, I, J, K, L, M, N, AP],
      rawStart: AG,
      rawEnd: AH,
      rawRevenue: AE,
      rawDirectCosts: AF,
      rawLikelihood: AI,
      f2Mode,
      g2Mode,
      h2Mode,
      startWasDerivedByStatus,
      confirmedRule: { dd2ConfDef, inclRegex, dh2AndOr },
      pipelineRule: { dy2PipeDef, exclRegex, ec2AndOr, addExclRegex },
      crmSanitizerContext: effSanitizerCtx,
    });

    aoObjs.push({
      cells: sanitized.cells,
      crmDealId: rec.id || null,
      matchedJobId: rec.matched_job_id || null,
      unmappedRaw,
    });
  }

  const a3Headers = (crmListSeed[2] || []).slice(0, 15);
  const sortCol0 = Math.max(0, matchInRow0(cb2Sort, a3Headers));
  const caObjs = aoObjs
    .filter((o) => !isBlankCell(o.cells[5]) && !isBlankCell(o.cells[6]))
    .sort((a, b) => gsSortCompare(a.cells[sortCol0], b.cells[sortCol0], true));

  const czObjs = caObjs.filter((o) => {
    const r = o.cells;
    const chLike = toNumOrNull(r[7]);
    const ciStat = String(r[8] ?? "");
    const c1 = gsEq(dd2ConfDef, "Likelihood 100%") ? chLike === 1 : true;
    const c2 = inclRegex ? inclRegex.test(ciStat) : true;
    if (gsEq(dh2AndOr, "And")) return c1 && c2;
    return (gsEq(dd2ConfDef, "Likelihood 100%") && chLike === 1) || (inclRegex ? inclRegex.test(ciStat) : false);
  });

  const duObjs = caObjs.filter((o) => {
    const r = o.cells;
    const chLike = toNumOrNull(r[7]);
    const ciStat = String(r[8] ?? "");
    let mainCond = false;
    if (gsEq(ec2AndOr, "And")) {
      const p1 = gsEq(dy2PipeDef, "Likelihood < 100%") ? (chLike !== null && chLike < 1) : true;
      const p2 = exclRegex ? !exclRegex.test(ciStat) : true;
      mainCond = p1 && p2;
    } else {
      const p1 = gsEq(dy2PipeDef, "Likelihood < 100%") && chLike !== null && chLike < 1;
      const p2 = exclRegex ? !exclRegex.test(ciStat) : false;
      mainCond = p1 || p2;
    }
    const addCond = addExclRegex ? !addExclRegex.test(ciStat) : true;
    return mainCond && addCond;
  });

  // 1. A6:M from CA4:CM2003
  const aBaseObjs = [];
  for (let i = 0; i < caObjs.length && i < 25000; i++) {
    const o = caObjs[i];
    const slice = o.cells.slice(0, 13);
    if (slice.every(isBlankCell)) continue;
    const A = slice[0] ?? "";
    const B = slice[1] ?? "";
    const D = slice[3] ?? "";
    const CE = slice[4] ?? "";
    const E = isBlankCell(A) && isBlankCell(B) ? "" : !isBlankCell(D) && isBlankCell(CE) ? 0 : CE;
    aBaseObjs.push({
      cells: [A, B, slice[2] ?? "", D, E, ...slice.slice(5, 13)],
      crmDealId: o.crmDealId,
      matchedJobId: o.matchedJobId,
      unmappedRaw: o.unmappedRaw || null,
    });
  }

  // 2. X6:AL filtered from CZ (Confirmed) or DU (Pipeline)
  const srcListObjs = isConfMode ? czObjs : duObjs;
  const srcStartCol = isConfMode ? 103 : 124;
  const srcHeaders = (crmListSeed[2] || []).slice(srcStartCol, srcStartCol + 15);
  const xHeaders = crmCompHeaderRow5.slice(23, 38);
  const xColMap = xHeaders.map((h) => matchInRow0(h, srcHeaders));

  const xBaseObjs = [];
  for (let i = 0; i < srcListObjs.length && i < 5001; i++) {
    const o = srcListObjs[i];
    const r = o.cells;
    const rev = r[3];
    const startDate = toSerialOrNull(r[5]);
    const endDate = r[6];
    if (startDate === null || startDate < c2Start) continue;
    if (gsEq(ae4RemBlankEnd, "Yes") && isBlankCell(endDate)) continue;
    if (gsEq(ai4RemBlankRev, "Yes") && toNumOrZero(rev) === 0) continue;
    const mapped = xColMap.map((idx) => (idx >= 0 ? (r[idx] ?? "") : ""));
    if (mapped.every(isBlankCell)) continue;
    xBaseObjs.push({
      mapped,
      crmDealId: o.crmDealId,
      matchedJobId: o.matchedJobId,
      unmappedRaw: o.unmappedRaw || null,
    });
  }

  // 3. DM6:DY & 4. EF6:ER from ConfCalcs / PipeCalcs or direct entityInputs
  const dmHeaders = crmCompHeaderRow5.slice(116, 129);
  const efHeaders = crmCompHeaderRow5.slice(135, 148);
  let dmObjs = [];
  let efObjs = [];

  if (useEntityCrm) {
    const built = buildCrmPulseRowsFromEntityInputs_(entityInputs, isConfMode, dmHeaders, efHeaders, c2Start, { isJobCosting });
    dmObjs = built.dmObjs;
    efObjs = built.efObjs;
  } else {
    const dashGrid = isConfMode ? confCalcsGrid : pipeCalcsGrid;
    const dashHeaders = Array.isArray(dashGrid) && dashGrid[0] ? dashGrid[0] : [];
    const matchDashCrmCol_ = (h) => {
      const hNorm = String(h || "").trim().toLowerCase();
      if (isJobCosting && (hNorm === "direct costs" || hNorm.startsWith("direct costs (proj total"))) {
        const extIdx = matchInRow0("External costs", dashHeaders);
        if (extIdx >= 0) return extIdx;
      }
      return matchInRow0(h, dashHeaders);
    };
    const dmColMap = dmHeaders.map(matchDashCrmCol_);
    const leadColIdx = matchInRow0("Lead src", dashHeaders);
    const dateAddedColIdx = matchInRow0("Date originally added to pipeline", dashHeaders);
    const prodLineColIdx = matchInRow0("Prod. line", dashHeaders);
    const projRetColIdx = matchInRow0("Project / retainer", dashHeaders);
    const buildGridExtraFields = (row) => ({
      leadSource: leadColIdx >= 0 ? (row[leadColIdx] ?? "") : "",
      dateAdded: isConfMode || dateAddedColIdx < 0 ? "" : (row[dateAddedColIdx] ?? ""),
      productLine: prodLineColIdx >= 0 ? (row[prodLineColIdx] ?? "") : "",
      projectRetainer: projRetColIdx >= 0 ? (row[projRetColIdx] ?? "") : "",
    });

    if (Array.isArray(dashGrid)) {
      const limitR = isConfMode ? 5001 : 1002;
      for (let r = 1; r < dashGrid.length && r < limitR; r++) {
        const row = dashGrid[r];
        if (!Array.isArray(row) || (isBlankCell(row[0]) && isBlankCell(row[1]))) continue;
        const mapped = dmColMap.map((idx, cIdx) => {
          if (isConfMode && (cIdx === 7 || cIdx === 8)) return "";
          return idx >= 0 ? (row[idx] ?? "") : "";
        });
        const jobKey = `${isConfMode ? "confirmed" : "pipeline"}:${r + 1}`;
        dmObjs.push({ mapped, jobId: jobsByRow.get(jobKey)?.id || null, sheetRowNum: r + 1, extraFields: buildGridExtraFields(row) });
      }
    }

    const efColMap = efHeaders.map((h) => {
      const hNorm = String(h || "").trim().toLowerCase();
      if (isJobCosting && (hNorm === "direct costs" || hNorm.startsWith("direct costs (proj total"))) {
        const extIdx = matchInRow0("External costs", dashHeaders);
        if (extIdx >= 0) return extIdx;
      }
      return matchInRow0(h, dashHeaders);
    });
    if (Array.isArray(dashGrid)) {
      const limitR = isConfMode ? 1001 : 1002;
      for (let r = 1; r < dashGrid.length && r < limitR; r++) {
        const row = dashGrid[r];
        if (!Array.isArray(row)) continue;
        const alStart = toSerialOrNull(row[37]);
        if (alStart === null || alStart < c2Start) continue;
        const mapped = efColMap.map((idx, cIdx) => {
          if (isConfMode && cIdx >= 7 && cIdx <= 11) return "";
          return idx >= 0 ? (row[idx] ?? "") : "";
        });
        const jobKey = `${isConfMode ? "confirmed" : "pipeline"}:${r + 1}`;
        efObjs.push({ mapped, jobId: jobsByRow.get(jobKey)?.id || null, sheetRowNum: r + 1, extraFields: buildGridExtraFields(row) });
      }
    }
  }

  const dmByProjCode = new Map();
  for (const dObj of dmObjs) {
    const key = String(dObj.mapped[2] ?? "").toLowerCase();
    if (key && !dmByProjCode.has(key)) dmByProjCode.set(key, dObj);
  }

  const effectiveCrmDrives = String(tkiEntity?.crm_drives ?? getCell(keyInfoGrid, 8, 16) ?? "").trim();
  const hasExplicitFieldMappings =
    tkiEntity?.crm_field_mappings &&
    typeof tkiEntity.crm_field_mappings === "object" &&
    Object.keys(tkiEntity.crm_field_mappings).length > 0;
  const extraMapped = hasExplicitFieldMappings
    ? {
        productLine: isCrmExtraFieldMapped(tkiEntity.crm_field_mappings, "productLine", {
          productLineMappings: tkiEntity.product_line_mappings,
          leadSourceMappings: tkiEntity.lead_source_mappings,
          crmRawHeaders: rawCrmHeaders,
        }),
        leadSource: isCrmExtraFieldMapped(tkiEntity.crm_field_mappings, "leadSource", {
          productLineMappings: tkiEntity.product_line_mappings,
          leadSourceMappings: tkiEntity.lead_source_mappings,
          crmRawHeaders: rawCrmHeaders,
        }),
        projectRetainer: isCrmExtraFieldMapped(tkiEntity.crm_field_mappings, "projectRetainer", {
          productLineMappings: tkiEntity.product_line_mappings,
          leadSourceMappings: tkiEntity.lead_source_mappings,
          crmRawHeaders: rawCrmHeaders,
        }),
        dateAddedToPipeline: isCrmExtraFieldMapped(tkiEntity.crm_field_mappings, "dateAddedToPipeline", {
          productLineMappings: tkiEntity.product_line_mappings,
          leadSourceMappings: tkiEntity.lead_source_mappings,
          crmRawHeaders: rawCrmHeaders,
        }),
      }
    : {
        productLine: false,
        leadSource: false,
        projectRetainer: false,
        dateAddedToPipeline: false,
      };

  const af2DirectCostHeader = String(getCell(crmListSeed, 1, 31) ?? "").trim();
  const isDirectCostsMapped = hasExplicitFieldMappings
    ? (isCrmExtraFieldMapped(tkiEntity.crm_field_mappings, "directCosts", {
        crmRawHeaders: rawCrmHeaders,
      }) ||
      isCrmExtraFieldMapped(tkiEntity.crm_field_mappings, "directContractorCosts", {
        crmRawHeaders: rawCrmHeaders,
      }) ||
      isCrmExtraFieldMapped(tkiEntity.crm_field_mappings, "directPassthroughCosts", {
        crmRawHeaders: rawCrmHeaders,
      }))
    : (af2DirectCostHeader !== "" && (rawCrmHeaders.length === 0 || abColMap[4] >= 0));

  const tkiCrmRules = tkiEntity?.automation_config?.crm?.rules || null;
  const isAlertIgnore = (r0, c0, fieldRegex = null, sideHint = null) => {
    const isRight = sideHint === "right" || (r0 !== null && r0 >= 71);
    const bucket = isRight ? (c0 === 4 ? "crmConf" : "crmPipe") : (c0 === 4 ? "dashConf" : "dashPipe");
    if (fieldRegex && (tkiCrmRules || r0 === null)) {
      const rawArr = Array.isArray(tkiCrmRules?.[bucket]) ? tkiCrmRules[bucket] : [];
      const effectiveArr = resolveEffectiveCrmRuleList(bucket, rawArr, { crmDrives: effectiveCrmDrives });
      const matchedRule = effectiveArr.find((item) => item && fieldRegex.test(String(item.label || "")));
      if (matchedRule && matchedRule.gasAction !== undefined) {
        return gsEq(String(matchedRule.gasAction || "").trim(), "Ignore");
      }
      if (r0 === null) return false;
    }
    if (tkiCrmRules) {
      const arr = Array.isArray(tkiCrmRules[bucket]) ? tkiCrmRules[bucket] : null;
      if (arr && arr.length > 0 && r0 !== null) {
        if (fieldRegex) {
          const hasAnyLabels = arr.some((item) => item && String(item.label || "").trim() !== "");
          if (hasAnyLabels) return false;
        }
        const ruleIdx = r0 >= 71 ? r0 - 71 : r0 - 58;
        const rule = arr[ruleIdx] || null;
        if (rule && rule.gasAction !== undefined) {
          return gsEq(String(rule.gasAction || "").trim(), "Ignore");
        }
      }
    }
    return r0 !== null ? gsEq(getCell(dataChgAlertGrid, r0, c0), "Ignore") : false;
  };
  const colIgnore4 = (c0) => gsEq(getH4(c0), "Ignore");
  const getActiveCrmOverride = (codeVal) => {
    if (!(crmOverridesByCode instanceof Map) || crmOverridesByCode.size === 0) return null;
    const normCode = normalizeOverrideProjectCode(codeVal);
    return normCode ? crmOverridesByCode.get(normCode) || null : null;
  };

  const aoHeaders = crmCompHeaderRow5.slice(40, 50);
  const aoToDmMap = aoHeaders.map((h) => matchInRow0(h, dmHeaders));
  const copiedDmIdx = matchInRow0("Copied to confirmed tab?", dmHeaders);

  const pipelineNumEq = (pulseVal, crmVal) => {
    if (gsValEq(pulseVal, crmVal)) return true;
    const pNum = isBlankCell(pulseVal) ? 0 : toNumOrNull(pulseVal);
    const cNum = isBlankCell(crmVal) ? 0 : toNumOrNull(crmVal);
    if (pNum !== null && cNum !== null) return Math.abs(pNum - cNum) < 1e-9;
    return false;
  };

  const crmMoneyEq = (pulseVal, crmVal, { blankAsZero = false } = {}) => {
    if (gsValEq(pulseVal, crmVal)) return true;
    if (!blankAsZero && (isBlankCell(pulseVal) || isBlankCell(crmVal))) return false;
    const pNum = blankAsZero && isBlankCell(pulseVal) ? 0 : toNumOrNull(pulseVal);
    const cNum = blankAsZero && isBlankCell(crmVal) ? 0 : toNumOrNull(crmVal);
    if (pNum !== null && cNum !== null) {
      return roundCrmMoney2_(pNum) === roundCrmMoney2_(cNum);
    }
    return false;
  };

  const crmDateEq = (pulseVal, crmVal) => {
    if (gsValEq(pulseVal, crmVal)) return true;
    const pSer = parseDateCellForComp_(pulseVal);
    const cSer = parseDateCellForComp_(crmVal);
    return typeof pSer === "number" && typeof cSer === "number" && Math.floor(pSer + 1e-7) === Math.floor(cSer + 1e-7);
  };

  const crmTextEq = (a, b) => gsEq(String(a ?? "").trim(), String(b ?? "").trim());
  const bothBlank = (a, b) => isBlankCell(a) && isBlankCell(b);

  const leftEvalRows = [];
  const flaggedRows = [];
  let crmDashDiscrepancyCount = 0;

  for (let i = 0; i < xBaseObjs.length; i++) {
    const xObj = xBaseObjs[i];
    const [X, Y, Z, AA, AB, AC, AD, AE, AF, AG, AH, AI, AJ, AK, AL] = xObj.mapped;
    const zKey = String(Z ?? "").toLowerCase();
    const matchedDmObj = zKey ? dmByProjCode.get(zKey) : null;
    const matchedDm = matchedDmObj ? matchedDmObj.mapped : null;

    const aoRow = aoToDmMap.map((idx) => (matchedDm && idx >= 0 ? (matchedDm[idx] ?? "") : ""));
    const [AO, AP, AQ, AR, AS, AT, AU, AV, AW, AX] = aoRow;
    const matchedCopiedToConf = matchedDm && copiedDmIdx >= 0 ? (matchedDm[copiedDmIdx] ?? "") : "";
    const pulseProdLine = matchedDmObj?.extraFields?.productLine ?? "";
    const pulseLeadSrc = matchedDmObj?.extraFields?.leadSource ?? "";
    const pulseProjRet = matchedDmObj?.extraFields?.projectRetainer ?? AW ?? "";
    const pulseDateAdded = isConfMode ? "" : (matchedDmObj?.extraFields?.dateAdded ?? "");

    const ov = getActiveCrmOverride(Z);
    const ovFields = ov?.field_overrides || {};
    const ovStage = ov?.stage_override?.forcedStage || null;
    const hasCostOverrideLeft = Boolean(ovFields.directCosts || (isJobCosting && ovFields.externalCosts));

    let AY = !isBlankCell(Z) && isBlankCell(AO) ? 1 : "";
    const hasAO = !isBlankCell(AO);
    let AZ = hasAO && !gsValEq(AP, X) && !crmTextEq(AP, X) ? 1 : "";
    let BA = String(AO ?? "").trim() !== "" && !gsEq(String(AQ ?? "").trim(), String(Y ?? "").trim()) ? 1 : "";
    let BB = hasAO && !crmMoneyEq(AR, AA, { blankAsZero: !isConfMode }) ? 1 : "";
    let BC = isDirectCostsMapped && hasAO && !crmMoneyEq(AS, AB, { blankAsZero: isJobCosting || !isConfMode }) ? 1 : "";
    let BD = hasAO && !crmDateEq(AT, AC) ? 1 : "";
    let BE = hasAO && !crmDateEq(AU, AD) ? 1 : "";
    let BF = isConfMode ? "" : hasAO && !pipelineNumEq(AV, AE) ? 1 : "";
    let fProdLine = hasAO && extraMapped.productLine && !ovFields.prodLine && !bothBlank(pulseProdLine, AJ) && !crmTextEq(pulseProdLine, AJ) ? 1 : "";
    let fLeadSrc = hasAO && extraMapped.leadSource && !ovFields.leadSrc && !bothBlank(pulseLeadSrc, AH) && !crmTextEq(pulseLeadSrc, AH) ? 1 : "";
    let fProjRet = hasAO && extraMapped.projectRetainer && !ovFields.projectRetainer && !bothBlank(pulseProjRet, AG) && !crmTextEq(pulseProjRet, AG) ? 1 : "";
    let fDateAdded = !isConfMode && hasAO && extraMapped.dateAddedToPipeline && !ovFields.dateConf && !bothBlank(pulseDateAdded, AI) && !crmDateEq(pulseDateAdded, AI) ? 1 : "";

    if (ovFields.client) AZ = "";
    if (ovFields.jobName) BA = "";
    if (ovFields.revenue) BB = "";
    if (hasCostOverrideLeft) BC = "";
    if (ovFields.startDate) BD = "";
    if (ovFields.endDate) BE = "";
    if (ovFields.likelihood) BF = "";
    if (ovFields.prodLine) fProdLine = "";
    if (ovFields.leadSrc) fLeadSrc = "";
    if (ovFields.projectRetainer) fProjRet = "";
    if (ovFields.dateConf) fDateAdded = "";
    if (ovStage === "confirmed") {
      BF = "";
    } else if (ovStage === "pipeline" && isConfMode) {
      AY = "";
    }

    const flagCheck = `${AY}${AZ}${BA}${BB}${BC}${BD}${BE}${BF}${fProdLine}${fLeadSrc}${fProjRet}${fDateAdded}`;
    const alertCol0 = isConfMode ? 4 : 1;

    let actionLeft = null;
    /** @type {any} */
    let actionJC = null;
    let actionRight = null;
    let cxDeleteOnly = false;

    if (flagCheck !== "") {
      const isNewJobCreate = AY === 1;
      const alertIgnoreField = (r0, fieldRegex) => !isNewJobCreate && isAlertIgnore(r0, alertCol0, fieldRegex, "left");

      const BJ = (alertIgnoreField(59, /client/i) || Boolean(ovFields.client)) ? "<IGNORE>" : X;
      const BK = (alertIgnoreField(60, /job\s*name/i) || Boolean(ovFields.jobName)) ? "<IGNORE>" : Y;
      const BL = Z;
      const BM = isConfMode ? "" : (alertIgnoreField(null, /date\s*added/i) || Boolean(ovFields.dateConf)) ? "<IGNORE>" : AI;
      const BN = (alertIgnoreField(null, /lead\s*source/i) || Boolean(ovFields.leadSrc)) ? "<IGNORE>" : AH;

      const CP = (alertIgnoreField(61, /revenue/i) || colIgnore4(93) || Boolean(ovFields.revenue)) ? "<IGNORE>" : AA;
      const CQ = (!isDirectCostsMapped || alertIgnoreField(62, /(?:direct|external)\s*cost/i) || colIgnore4(94) || hasCostOverrideLeft) ? "<IGNORE>" : AB;
      const CR = isBlankCell(CP) ? "" : isBlankCell(AX) ? "Yes" : colIgnore4(95) ? "<IGNORE>" : AX;
      const CS = (isBlankCell(CP) && !fProjRet) ? "" : (alertIgnoreField(null, /project\s*\/?\s*retainer/i) || colIgnore4(96) || Boolean(ovFields.projectRetainer)) ? "<IGNORE>" : AG;
      const CT = (isBlankCell(CQ) && !fProdLine) ? "" : (alertIgnoreField(null, /product\s*line/i) || colIgnore4(97) || Boolean(ovFields.prodLine)) ? "<IGNORE>" : AJ;
      const CU = (alertIgnoreField(63, /start\s*date/i) || colIgnore4(98) || Boolean(ovFields.startDate)) ? "<IGNORE>" : AC;
      const CV = (alertIgnoreField(64, /end\s*date/i) || colIgnore4(99) || Boolean(ovFields.endDate)) ? "<IGNORE>" : AD;
      const CW = isConfMode ? "" : (alertIgnoreField(65, /likel/i) || colIgnore4(100) || Boolean(ovFields.likelihood) || ovStage === "confirmed") ? "<IGNORE>" : AE;
      const CX = isConfMode
        ? (ovStage === "confirmed" || ovStage === "pipeline" ? "" : (BF === 1 ? "DELETE" : ""))
        : (ovStage === "confirmed" ? "Yes" : ovStage === "pipeline" ? "No" : (toNumOrZero(AE) === 1 ? "Yes" : "No"));

      if (isJobCosting) {
        const ignoreExtLeft =
          !isDirectCostsMapped ||
          alertIgnoreField(62, /(?:direct|external)\s*cost/i) ||
          colIgnore4(77) ||
          hasCostOverrideLeft;
        const bzVal = ignoreExtLeft
          ? "<IGNORE>"
          : ((toNumOrNull(AB) ?? 0) === 0 && isBlankCell(AS) ? "" : AB);
        actionJC = { ...(actionJC || {}), BZ: bzVal };
      }

      actionLeft = [BJ, BK, BL, BM, BN];
      actionRight = [CP, CQ, CR, CS, CT, CU, CV, CW, CX];
    } else if (isConfMode && BF === 1 && ovStage !== "confirmed" && ovStage !== "pipeline") {
      cxDeleteOnly = true;
    }

    const isDashTriggerFlagged = [AY, AZ, BA, BB, ...(isJobCosting ? [BC] : []), BD, BE, BF, fProdLine, fLeadSrc, fProjRet, fDateAdded].some((v) => v === 1);
    if (isDashTriggerFlagged) crmDashDiscrepancyCount++;

    leftEvalRows.push({
      aoRow,
      flagCells: [AY, AZ, BA, BB, BC, BD, BE, BF],
      extraFlags: {
        productLineMismatch: fProdLine === 1,
        leadSourceMismatch: fLeadSrc === 1,
        projectRetainerMismatch: fProjRet === 1,
        dateAddedMismatch: fDateAdded === 1,
      },
      actionLeft,
      actionJC,
      actionRight,
      cxDeleteOnly,
    });

    if (flagCheck !== "") {
      flaggedRows.push({
        client_id: clientId,
        client_name: clientName,
        domain: "crm",
        crm_mode: normalizedCrmMode,
        side: "app_vs_pulse",
        row_index: i,
        entity_key: String(Z ?? ""),
        job_id: matchedDmObj?.jobId || xObj.matchedJobId || null,
        accounting_id: null,
        crm_deal_id: xObj.crmDealId || null,
        is_flagged: true,
        discrepancy_flags: {
          missingInDash: AY === 1,
          clientMismatch: AZ === 1,
          jobNameMismatch: BA === 1,
          revenueMismatch: BB === 1,
          directCostsMismatch: BC === 1,
          startDateMismatch: BD === 1,
          endDateMismatch: BE === 1,
          likelihoodMismatch: BF === 1,
          productLineMismatch: fProdLine === 1,
          leadSourceMismatch: fLeadSrc === 1,
          projectRetainerMismatch: fProjRet === 1,
          dateAddedMismatch: fDateAdded === 1,
        },
        app_snapshot: {
          client: X,
          job: Y,
          projectCode: Z,
          revenue: AA,
          directCosts: AB,
          startDate: AC,
          endDate: AD,
          likelihood: AE,
          status: AF,
          projOrRet: AG,
          leadSource: AH,
          dateAdded: AI,
          productLine: AJ,
          extraN: AK,
          extraO: AL,
          ...(xObj.unmappedRaw?.productLine ? { unmappedProductLine: xObj.unmappedRaw.productLine } : {}),
          ...(xObj.unmappedRaw?.leadSource ? { unmappedLeadSource: xObj.unmappedRaw.leadSource } : {}),
        },
        pulse_snapshot: {
          projectCode: AO,
          client: AP,
          job: AQ,
          revenue: AR,
          directCosts: AS,
          startDate: AT,
          endDate: AU,
          likelihood: AV,
          projOrRet: pulseProjRet || AW,
          leadSource: pulseLeadSrc,
          dateAdded: pulseDateAdded,
          productLine: pulseProdLine,
          copiedToConfirmed: isConfMode ? "" : matchedCopiedToConf,
          vat: AX,
        },
        action_payload: {
          BJ: actionLeft?.[0] ?? "",
          BK: actionLeft?.[1] ?? "",
          BL: actionLeft?.[2] ?? "",
          BM: actionLeft?.[3] ?? "",
          BN: actionLeft?.[4] ?? "",
          BO: actionJC?.BO ?? "",
          BP: actionJC?.BP ?? "",
          BR: actionJC?.BR ?? "",
          BZ: actionJC?.BZ ?? "",
          CP: actionRight?.[0] ?? "",
          CQ: actionRight?.[1] ?? "",
          CR: actionRight?.[2] ?? "",
          CS: actionRight?.[3] ?? "",
          CT: actionRight?.[4] ?? "",
          CU: actionRight?.[5] ?? "",
          CV: actionRight?.[6] ?? "",
          CW: actionRight?.[7] ?? "",
          CX: actionRight?.[8] ?? (cxDeleteOnly ? "DELETE" : ""),
        },
        ignored: false,
      });
    }
  }

  // 6. Right compare EU6:FD, FE6:FL, FO6:HC
  const aByProjCode = new Map();
  for (const aObj of aBaseObjs) {
    const key = String(aObj.cells[2] ?? "").toLowerCase();
    if (key && !aByProjCode.has(key)) aByProjCode.set(key, aObj);
  }

  const a5Headers = crmCompHeaderRow5.slice(0, 10);
  const euHeaders = crmCompHeaderRow5.slice(150, 160);
  const euToAMap = euHeaders.map((h) => matchInRow0(h, a5Headers));

  const rawLike = String(dd2ConfDef || "");
  const rawIncl = String(df2StatIncl || "");
  const logicType = String(dh2AndOr || "Or").trim().toLowerCase();
  const opMatch = (rawLike.match(/[<>=]+/) || [])[0] || "=";
  const rawValMatch = (rawLike.match(/[\d.]+/) || [])[0];
  const hasLikeRule = Boolean(rawLike.trim() && rawValMatch);
  const likeTargetVal = rawValMatch ? Number(rawValMatch) / (rawLike.includes("%") ? 100 : 1) : 0;
  const flInclRegex = buildSafeCommaOrRegex_(rawIncl);

  const rightEvalRows = [];
  let crmAppDiscrepancyCount = 0;

  for (let i = 0; i < efObjs.length; i++) {
    const efObj = efObjs[i];
    const [EF, EG, EH, EI, EJ, EK, EL, EM, EN, EO, EP, EQ, ER] = efObj.mapped;
    const ehKey = String(EH ?? "").toLowerCase();
    const matchedAObj = ehKey ? aByProjCode.get(ehKey) : null;
    const matchedA = matchedAObj ? matchedAObj.cells : null;

    const euRow = euToAMap.map((idx) => (matchedA && idx >= 0 ? (matchedA[idx] ?? "") : ""));
    const [EU, EV, EW, EX, EY, EZ, FA, FB, FC, FD] = euRow;
    const crmLeadSrcRight = matchedA ? (matchedA[10] ?? "") : "";
    const crmDateAddedRight = matchedA ? (matchedA[11] ?? "") : "";
    const crmProdLineRight = matchedA ? (matchedA[12] ?? "") : "";
    const pulseLeadSrcRight = efObj.extraFields?.leadSource ?? EP ?? "";
    const pulseDateAddedRight = isConfMode ? "" : (efObj.extraFields?.dateAdded ?? EO ?? "");
    const pulseProdLineRight = efObj.extraFields?.productLine ?? EQ ?? "";
    const pulseProjRetRight = efObj.extraFields?.projectRetainer ?? "";

    const ovRight = getActiveCrmOverride(EH);
    const ovRightFields = ovRight?.field_overrides || {};
    const ovRightStage = ovRight?.stage_override?.forcedStage || null;
    const hasCostOverrideRight = Boolean(ovRightFields.directCosts || (isJobCosting && ovRightFields.externalCosts));

    const FE = !isBlankCell(EG) && isBlankCell(EU) ? 1 : "";
    let FF = FE === 1 ? "" : !gsValEq(EF, EV) && !crmTextEq(EF, EV) ? 1 : "";
    let FG = FE === 1 ? "" : !gsEq(String(EG ?? "").trim(), String(EW ?? "").trim()) ? 1 : "";
    let FH = FE === 1 ? "" : !crmMoneyEq(EI, EX, { blankAsZero: !isConfMode }) ? 1 : "";
    let FI = (FE === 1 || !isDirectCostsMapped) ? "" : !crmMoneyEq(EJ, EY, { blankAsZero: isJobCosting || !isConfMode }) ? 1 : "";
    let FJ = FE === 1 ? "" : !crmDateEq(EK, EZ) ? 1 : "";
    let FK = FE === 1 ? "" : !crmDateEq(EL, FA) ? 1 : "";
    let fProdLineR = FE === 1 ? "" : (extraMapped.productLine && !ovRightFields.prodLine && !bothBlank(pulseProdLineRight, crmProdLineRight) && !crmTextEq(pulseProdLineRight, crmProdLineRight) ? 1 : "");
    let fLeadSrcR = FE === 1 ? "" : (extraMapped.leadSource && !ovRightFields.leadSrc && !bothBlank(pulseLeadSrcRight, crmLeadSrcRight) && !crmTextEq(pulseLeadSrcRight, crmLeadSrcRight) ? 1 : "");
    let fProjRetR = FE === 1 ? "" : (extraMapped.projectRetainer && !ovRightFields.projectRetainer && !bothBlank(pulseProjRetRight, FD) && !crmTextEq(pulseProjRetRight, FD) ? 1 : "");
    let fDateAddedR = (FE === 1 || isConfMode) ? "" : (extraMapped.dateAddedToPipeline && !ovRightFields.dateConf && !bothBlank(pulseDateAddedRight, crmDateAddedRight) && !crmDateEq(pulseDateAddedRight, crmDateAddedRight) ? 1 : "");

    /** @type {any} */
    let FL = "";
    let rowIsConf = false;
    if (!isBlankCell(EU)) {
      const fbNum = gsN(toNumOrNull(FB) ?? FB);
      let likeCond = false;
      if (hasLikeRule) {
        if (opMatch === "<") likeCond = fbNum < likeTargetVal;
        else if (opMatch === "<=") likeCond = fbNum <= likeTargetVal;
        else if (opMatch === ">") likeCond = fbNum > likeTargetVal;
        else if (opMatch === ">=") likeCond = fbNum >= likeTargetVal;
        else if (opMatch === "=") likeCond = fbNum === likeTargetVal;
      } else if (logicType === "and" && flInclRegex) {
        likeCond = true;
      }
      const statCond = flInclRegex
        ? flInclRegex.test(String(FC ?? "").toLowerCase())
        : (logicType === "and" && hasLikeRule);
      rowIsConf = (hasLikeRule || flInclRegex)
        ? (logicType === "or" ? (likeCond || statCond) : (likeCond && statCond))
        : false;

      if (isConfMode) {
        FL = rowIsConf ? "" : 1;
      } else {
        if (FE === 1) FL = "";
        else if (rowIsConf && !gsEq(EN, "Yes")) FL = 1;
        else if (!rowIsConf && !pipelineNumEq(EM, FB)) FL = 1;
      }
    }

    if (ovRightFields.client) FF = "";
    if (ovRightFields.jobName) FG = "";
    if (ovRightFields.revenue) FH = "";
    if (hasCostOverrideRight) FI = "";
    if (ovRightFields.startDate) FJ = "";
    if (ovRightFields.endDate) FK = "";
    if (ovRightFields.likelihood) FL = "";
    if (ovRightFields.prodLine) fProdLineR = "";
    if (ovRightFields.leadSrc) fLeadSrcR = "";
    if (ovRightFields.projectRetainer) fProjRetR = "";
    if (ovRightFields.dateConf) fDateAddedR = "";
    if (ovRightStage === "confirmed") FL = "";
    if (ovRightStage === "pipeline" && !isConfMode) FL = "";

    const rFlagCheck = `${FF}${FG}${FH}${FI}${FJ}${FK}${FL}${fProdLineR}${fLeadSrcR}${fProjRetR}${fDateAddedR}`;
    const alertCol0 = isConfMode ? 4 : 1;

    let actionFO = null;
    /** @type {any} */
    let actionJC = null;
    let actionGU = null;
    let actionHB = null;
    let hasHB = false;
    let actionHC = null;
    let hasHC = false;

    if (rFlagCheck !== "") {
      const FO = (isAlertIgnore(72, alertCol0, /client/i, "right") || Boolean(ovRightFields.client)) ? "<IGNORE>" : EV;
      const FP = (isAlertIgnore(73, alertCol0, /job\s*name/i, "right") || Boolean(ovRightFields.jobName)) ? "<IGNORE>" : EW;
      const FQ = EU;
      const FR = isConfMode ? "" : (isAlertIgnore(null, alertCol0, /date\s*added/i, "right") || Boolean(ovRightFields.dateConf)) ? "<IGNORE>" : (!isBlankCell(crmDateAddedRight) ? crmDateAddedRight : pulseDateAddedRight);
      const FS = (isAlertIgnore(null, alertCol0, /lead\s*source/i, "right") || Boolean(ovRightFields.leadSrc)) ? "<IGNORE>" : (!isBlankCell(crmLeadSrcRight) ? crmLeadSrcRight : pulseLeadSrcRight);

      const GU = (isAlertIgnore(74, alertCol0, /revenue/i, "right") || colIgnore4(202) || Boolean(ovRightFields.revenue)) ? "<IGNORE>" : EX;
      const GV = (!isDirectCostsMapped || isAlertIgnore(75, alertCol0, /(?:direct|external)\s*cost/i, "right") || colIgnore4(203) || hasCostOverrideRight) ? "<IGNORE>" : EY;
      const GW = isBlankCell(GU) ? "" : isBlankCell(ER) ? "Yes" : colIgnore4(204) ? "<IGNORE>" : ER;
      const GX = (isBlankCell(GU) && !fProjRetR) ? "" : (isAlertIgnore(null, alertCol0, /project\s*\/?\s*retainer/i, "right") || colIgnore4(205) || Boolean(ovRightFields.projectRetainer)) ? "<IGNORE>" : (!isBlankCell(FD) ? FD : pulseProjRetRight);
      const GY = (isBlankCell(GU) && !fProdLineR) ? "" : (isAlertIgnore(null, alertCol0, /product\s*line/i, "right") || colIgnore4(206) || Boolean(ovRightFields.prodLine)) ? "<IGNORE>" : (!isBlankCell(crmProdLineRight) ? crmProdLineRight : pulseProdLineRight);
      const GZ = (isAlertIgnore(76, alertCol0, /start\s*date/i, "right") || colIgnore4(207) || Boolean(ovRightFields.startDate)) ? "<IGNORE>" : EZ;
      const HA = (isAlertIgnore(77, alertCol0, /end\s*date/i, "right") || colIgnore4(208) || Boolean(ovRightFields.endDate)) ? "<IGNORE>" : FA;

      if (isJobCosting) {
        const ignoreExtRight =
          !isDirectCostsMapped ||
          isAlertIgnore(75, alertCol0, /(?:direct|external)\s*cost/i, "right") ||
          colIgnore4(186) ||
          hasCostOverrideRight;
        const geVal = ignoreExtRight
          ? "<IGNORE>"
          : ((toNumOrNull(EY) ?? 0) === 0 && isBlankCell(EJ) ? "" : EY);
        actionJC = { ...(actionJC || {}), GE: geVal };
      }

      actionFO = [FO, FP, FQ, FR, FS];
      actionGU = [GU, GV, GW, GX, GY, GZ, HA];
      if (isJobCosting || !isBlankCell(getH5(209))) {
        hasHB = true;
        actionHB = isConfMode ? "" : (isAlertIgnore(78, alertCol0, /likel/i, "right") || colIgnore4(209) || Boolean(ovRightFields.likelihood) || ovRightStage === "confirmed") ? "<IGNORE>" : FB;
      }
      if (isJobCosting || !isBlankCell(getH5(210))) {
        hasHC = true;
        actionHC = isConfMode
          ? (ovRightStage === "confirmed" || ovRightStage === "pipeline" ? "" : (FL === 1 ? "DELETE" : ""))
          : (ovRightStage === "confirmed" ? "Yes" : ovRightStage === "pipeline" ? "No" : (isBlankCell(FB) ? "" : (rowIsConf ? "Yes" : "No")));
      }
    } else if (isConfMode && FL === 1 && ovRightStage !== "confirmed" && ovRightStage !== "pipeline" && (isJobCosting || !isBlankCell(getH5(210)))) {
      hasHC = true;
      actionHC = "DELETE";
    }

    const isAppTriggerFlagged = [FF, FG, FH, ...(isJobCosting ? [FI] : []), FJ, FK, FL, fProdLineR, fLeadSrcR, fProjRetR, fDateAddedR].some((v) => v === 1);
    if (isAppTriggerFlagged) crmAppDiscrepancyCount++;

    rightEvalRows.push({
      euRow,
      flagCells: [FE, FF, FG, FH, FI, FJ, FK, FL],
      extraFlags: {
        productLineMismatch: fProdLineR === 1,
        leadSourceMismatch: fLeadSrcR === 1,
        projectRetainerMismatch: fProjRetR === 1,
        dateAddedMismatch: fDateAddedR === 1,
      },
      actionFO,
      actionJC,
      actionGU,
      hasHB,
      actionHB,
      hasHC,
      actionHC,
    });

    if (rFlagCheck !== "" || FE === 1 || actionHC === "DELETE") {
      flaggedRows.push({
        client_id: clientId,
        client_name: clientName,
        domain: "crm",
        crm_mode: normalizedCrmMode,
        side: "pulse_vs_app",
        row_index: i,
        entity_key: String(EH ?? ""),
        job_id: efObj.jobId || null,
        accounting_id: null,
        crm_deal_id: matchedAObj?.crmDealId || null,
        is_flagged: rFlagCheck !== "" || FE === 1 || actionHC === "DELETE",
        discrepancy_flags: {
          missingInCrm: FE === 1,
          clientMismatch: FF === 1,
          jobNameMismatch: FG === 1,
          revenueMismatch: FH === 1,
          directCostsMismatch: FI === 1,
          startDateMismatch: FJ === 1,
          endDateMismatch: FK === 1,
          statusOrLikelMismatch: FL === 1,
          productLineMismatch: fProdLineR === 1,
          leadSourceMismatch: fLeadSrcR === 1,
          projectRetainerMismatch: fProjRetR === 1,
          dateAddedMismatch: fDateAddedR === 1,
        },
        app_snapshot: {
          projectCode: EU,
          client: EV,
          job: EW,
          revenue: EX,
          directCosts: EY,
          startDate: EZ,
          endDate: FA,
          likelihood: FB,
          status: FC,
          projOrRet: FD,
          leadSource: crmLeadSrcRight,
          dateAdded: crmDateAddedRight,
          productLine: crmProdLineRight,
          ...(matchedAObj?.unmappedRaw?.productLine ? { unmappedProductLine: matchedAObj.unmappedRaw.productLine } : {}),
          ...(matchedAObj?.unmappedRaw?.leadSource ? { unmappedLeadSource: matchedAObj.unmappedRaw.leadSource } : {}),
        },
        pulse_snapshot: {
          client: EF,
          job: EG,
          projectCode: EH,
          revenue: EI,
          directCosts: EJ,
          startDate: EK,
          endDate: EL,
          likelihood: EM,
          copiedToConfirmed: EN,
          dateAdded: pulseDateAddedRight,
          leadSource: pulseLeadSrcRight,
          productLine: pulseProdLineRight,
          projOrRet: pulseProjRetRight,
          vat: ER,
        },
        action_payload: {
          FO: actionFO?.[0] ?? "",
          FP: actionFO?.[1] ?? "",
          FQ: actionFO?.[2] ?? "",
          FR: actionFO?.[3] ?? "",
          FS: actionFO?.[4] ?? "",
          FT: actionJC?.FT ?? "",
          FU: actionJC?.FU ?? "",
          FW: actionJC?.FW ?? "",
          GE: actionJC?.GE ?? "",
          GU: actionGU?.[0] ?? "",
          GV: actionGU?.[1] ?? "",
          GW: actionGU?.[2] ?? "",
          GX: actionGU?.[3] ?? "",
          GY: actionGU?.[4] ?? "",
          GZ: actionGU?.[5] ?? "",
          HA: actionGU?.[6] ?? "",
          HB: hasHB ? actionHB : "",
          HC: hasHC ? actionHC : "",
        },
        ignored: false,
      });
    }
  }

  const meta = {
    client_id: clientId,
    client_name: clientName,
    domain: "crm",
    crm_mode: normalizedCrmMode,
    side: "meta",
    row_index: 0,
    entity_key: "__meta__",
    job_id: null,
    accounting_id: null,
    crm_deal_id: null,
    is_flagged: false,
    discrepancy_flags: {},
    app_snapshot: {
      isOff: false,
      c2Start,
      overduePipelineCount: l2Count,
      crmDashDiscrepancyCount,
      crmAppDiscrepancyCount,
      crmDiscrepancyCount: crmDashDiscrepancyCount + crmAppDiscrepancyCount,
      crmDealsCount: crmRecords.length,
      sheetJobsCount: Math.max(aBaseObjs.length, xBaseObjs.length, dmObjs.length, efObjs.length),
      isJobCosting,
    },
    pulse_snapshot: {},
    action_payload: {},
    ignored: false,
  };

  return {
    controls,
    crmListState: {
      abRows,
      aoObjs,
      aoRows: aoObjs.map((o) => o.cells),
      caRows: caObjs.map((o) => o.cells),
      czRows: czObjs.map((o) => o.cells),
      duRows: duObjs.map((o) => o.cells),
    },
    aRows: aBaseObjs.map((o) => o.cells),
    xRows: xBaseObjs.map((o) => o.mapped),
    dmRows: dmObjs.map((o) => o.mapped),
    efRows: efObjs.map((o) => o.mapped),
    leftEvalRows,
    rightEvalRows,
    flaggedRows,
    meta,
    confirmedDealCodes: new Set(czObjs.map((o) => normalizeOverrideProjectCode(o.cells[2])).filter(Boolean)),
    pipelineDealCodes: new Set(duObjs.map((o) => normalizeOverrideProjectCode(o.cells[2])).filter(Boolean)),
  };
}

export { DISCREPANCY_CACHE_TTL_MS, _discrepancyCache, clone2D_, runSerializedForClient_ };

export {
  _resetAtomicDiscrepancyRpcStateForTest,
  backfillRelationalDiscrepancies,
  computeAndPersistRelationalDiscrepancies,
  evaluateRelationalDomainPayload,
  loadRelationalDiscrepancies,
  pruneLegacyComparisonGridBlobs,
  replaceDomainDiscrepanciesRows_,
  serializeCrmTab_,
  serializeDirTab_,
  serializeInvTab_,
  serializeRelationalComparisonToGrid,
  serializeRelationalComparisonsBatch,
  setClientComparisonExecMode,
  verifyRelationalDiscrepanciesParity,
} from "./relationalComparisonPersistenceService.js";
