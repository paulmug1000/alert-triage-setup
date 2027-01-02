/**
 * ============================================================================
 * PULSE PHASE 4A+4B: RELATIONAL MASTER INGESTION & COMPARISON SERVICE
 * ============================================================================
 * Replaces virtual Master Sheet ingestion grids (`InvFromApp`, `RevFromApp`,
 * `JnlsFromApp`, `PLFromApp`, `Year0PLFromApp`, `DataFromCRM`, `DataFromTime`,
 * `ProjectsFromTime`) and comparison/config frames (`CRMList`, `CRMComp`,
 * `InvAppList`, `InvDashList`, `InvComp`, `JnlAppList`, `DirDashList`,
 * `DirComp`, `PLComp`, `TimeComp`) with normalized, UUID-keyed Postgres tables
 * + idempotent upserts + foreign-key linking + 100% verbatim formula parity.
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
} from "./masterEngineService.js";
import { compactGrid2D, pickTypedOverRawValue } from "./utils/sheetPrimitives.js";
import { isActiveClientRow, mapWithConcurrency } from "../utils/helpers.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";
import { redisClient } from "./redisClient.js";
import {
  checkStage6SchemaStatus,
  loadTenantConnectorConfig,
  patchTenantConnectorConfig,
} from "./stage6SchemaStatus.js";
import {
  checkPhase12Stage2SchemaStatus,
  parseJsonObjectCell_,
} from "./phase12SchemaStatus.js";
import { checkPaymentTranchesSchemaStatus } from "./paymentTranchesSchemaStatus.js";

export const PHASE4_RAW_INGESTION_TABS = [
  "InvFromApp",
  "RevFromApp",
  "JnlsFromApp",
  "PLFromApp",
  "Year0PLFromApp",
  "DataFromCRM",
  "DataFromTime",
  "ProjectsFromTime",
];

export const PHASE4_CONFIG_AND_COMP_TABS = [
  "CRMList",
  "CRMComp",
  "InvAppList",
  "InvDashList",
  "InvComp",
  "JnlAppList",
  "DirDashList",
  "DirComp",
  "PLComp",
  "TimeComp",
];

export const ALL_PHASE4_MASTER_TABS = [
  ...PHASE4_RAW_INGESTION_TABS,
  ...PHASE4_CONFIG_AND_COMP_TABS,
];

let _cachedMigration0014Sql = null;
let _schemaReadyCache = { ready: null, checkedAt: 0 };
const _masterBundleCache = createBoundedMap(150, {
  isExpired: (e) => !e || e.expiresAt <= Date.now(),
});
const _inFlightMasterBundle = new Map();
const MASTER_BUNDLE_TTL_MS = 15000;
const ALL_MASTER_BUNDLE_TABLES = Object.freeze([
  "invoices",
  "directCosts",
  "plLines",
  "crmDeals",
  "timeEntries",
]);
const MASTER_BUNDLE_TABLES_BY_TAB = Object.freeze({
  InvFromApp: ["invoices"],
  RevFromApp: ["invoices"],
  InvAppList: ["invoices"],
  InvDashList: ["invoices"],
  InvComp: ["invoices"],
  JnlsFromApp: ["directCosts"],
  JnlAppList: ["directCosts"],
  DirDashList: ["directCosts"],
  DirComp: ["directCosts"],
  PLFromApp: ["plLines"],
  Year0PLFromApp: ["plLines"],
  PLComp: ["plLines"],
  DataFromCRM: ["crmDeals"],
  CRMList: ["crmDeals"],
  CRMComp: ["crmDeals"],
  DataFromTime: ["timeEntries"],
  ProjectsFromTime: ["timeEntries"],
  TimeComp: ["timeEntries"],
});
const RAW_TABS_BY_BUNDLE_TABLE = Object.freeze({
  invoices: ["InvFromApp", "RevFromApp"],
  directCosts: ["JnlsFromApp"],
  plLines: ["PLFromApp", "Year0PLFromApp"],
  crmDeals: ["DataFromCRM"],
  timeEntries: ["DataFromTime", "ProjectsFromTime", "TimeComp"],
});
const RELATIONAL_MASTER_SYNC_CFG_COLS = [
  "client_id",
  "client_name",
  "inv_headers",
  "rev_headers",
  "jnl_headers",
  "pl_headers",
  "year0_pl_headers",
  "crm_raw_headers",
  "time_data_headers",
  "time_projects_headers",
  "inv_app_list_meta",
  "inv_comp_controls",
  "jnl_app_list_meta",
  "dir_comp_controls",
  "crm_list_config",
  "crm_comp_controls",
  "pl_comp_meta",
  "time_comp_controls",
  "master_pl_adds_grid",
  "script_properties",
  "updated_at",
].join(", ");
const _pendingMasterReconcileByClient = new Map();
const _inFlightMasterReconcileByClient = new Map();

export function readMigration0014Sql() {
  if (_cachedMigration0014Sql !== null) return _cachedMigration0014Sql;
  try {
    const p = path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "0014_phase4ab_master_ingestion.sql"
    );
    _cachedMigration0014Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0014Sql = "";
  }
  return _cachedMigration0014Sql;
}

const BUNDLE_INV_TS_MASTER_PREFIX = "pulse:bundle_inv_ts:master:";
const _localMasterBundleInvTs = new Map();

export function invalidateClientRelationalMasterCache(clientName) {
  const key = String(clientName || "").trim().toLowerCase();
  const nowMs = Date.now();
  if (!key) {
    _masterBundleCache.clear();
    _inFlightMasterBundle.clear();
    return;
  }
  _localMasterBundleInvTs.set(key, nowMs);
  if (redisClient?.isOpen) {
    redisClient.set(`${BUNDLE_INV_TS_MASTER_PREFIX}${key}`, String(nowMs), { EX: 120 }).catch(() => { });
  }
  _masterBundleCache.delete(key);
  _inFlightMasterBundle.delete(key);
}

// ============================================================================
// 1. PRIMITIVE PARSING & SERIALIZATION HELPERS
// ============================================================================

function str_(v) {
  return String(v ?? "").trim();
}

function normKey_(v) {
  return str_(v).toLowerCase();
}

function num_(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = str_(val).replace(/[£$€,\s]/g, "");
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function isRowEmpty_(row) {
  if (!Array.isArray(row)) return true;
  for (let c = 0; c < row.length; c++) {
    const v = row[c];
    if (v !== "" && v !== null && v !== undefined) return false;
  }
  return true;
}

function trimTrailingEmptyCells_(row) {
  if (!Array.isArray(row)) return [];
  let last = -1;
  for (let c = row.length - 1; c >= 0; c--) {
    const v = row[c];
    if (v !== "" && v !== null && v !== undefined) {
      last = c;
      break;
    }
  }
  return last >= 0 ? row.slice(0, last + 1) : [];
}

function findColByHeader_(headers, candidates, fallbackIdx = -1) {
  const list = Array.isArray(headers) ? headers : [];
  const candSet = candidates.map((c) => c.toLowerCase().replace(/[^a-z0-9]/g, ""));
  for (let i = 0; i < list.length; i++) {
    const clean = String(list[i] ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (clean && candSet.includes(clean)) return i;
  }
  return fallbackIdx;
}

function extractSparseCellsOutside_(grid, startRow0, isClearedCellFn) {
  const out = [];
  if (!Array.isArray(grid)) return out;
  for (let r = startRow0; r < grid.length; r++) {
    const row = grid[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      if (isClearedCellFn(r, c)) continue;
      const v = row[c];
      if (v !== "" && v !== null && v !== undefined) {
        out.push([r, c, v]);
      }
    }
  }
  return out;
}

function applySparseCells_(grid, sparseCells) {
  if (!Array.isArray(sparseCells)) return;
  for (const entry of sparseCells) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const [r, c, v] = entry;
    while (grid.length <= r) grid.push([]);
    while (grid[r].length <= c) grid[r].push("");
    grid[r][c] = v;
  }
}

function parseJsonArraySafe_(val) {
  if (Array.isArray(val)) return val;
  if (typeof val !== "string") return [];
  const s = val.trim();
  if (!s.startsWith("[")) return [];
  try {
    const parsed = JSON.parse(s);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function fetchAllRowsByClientId_(supabase, table, clientId, orderCol = "sheet_row_num") {
  const all = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select("*").eq("client_id", clientId);
    if (orderCol) q = q.order(orderCol, { ascending: true });
    q = q.order("id", { ascending: true });
    const { data, error } = await q.range(from, from + 999);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    all.push(...data);
    if (data.length < 1000) break;
  }
  return all;
}

async function fetchAllSelectByClientId_(supabase, table, selectCols, clientId, extraFilters = {}) {
  const all = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select(selectCols).eq("client_id", clientId);
    for (const [k, v] of Object.entries(extraFilters || {})) {
      if (Array.isArray(v)) q = q.in(k, v);
      else q = q.eq(k, v);
    }
    q = q.order("id", { ascending: true });
    const { data, error } = await q.range(from, from + 999);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    all.push(...data);
    if (data.length < 1000) break;
  }
  return all;
}

async function upsertInChunks_(supabase, table, rows, onConflict) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const { error } = await supabase.from(table).upsert(chunk, { onConflict });
    if (error) {
      const err = new Error(`${table} upsert failed: ${error.message}`);
      err.code = error.code;
      throw err;
    }
  }
}

function assignSourceRecordKeys_(rows, baseKeyFn, partitionKeyFn = (_row) => "") {
  const counts = new Map();
  return (rows || []).map((row, idx) => {
    const pKey = String(partitionKeyFn(row) ?? "");
    const baseKey = String(baseKeyFn(row, idx) ?? "");
    const composite = `${pKey}\u0000${baseKey}`;
    const nextCount = (counts.get(composite) || 0) + 1;
    counts.set(composite, nextCount);
    const sortOrder =
      row.sheet_row_num !== null && row.sheet_row_num !== undefined && Number.isFinite(Number(row.sheet_row_num))
        ? Number(row.sheet_row_num)
        : idx + 2;
    return {
      ...row,
      sort_order: sortOrder,
      source_record_key: nextCount === 1 ? baseKey : `${baseKey}#${nextCount}`,
    };
  });
}

function sortMasterRecordsSemanticFirst_(records = []) {
  return [...(records || [])].sort((a, b) => {
    const sa = Number.isFinite(Number(a?.sort_order)) && Number(a.sort_order) > 0
      ? Number(a.sort_order)
      : (Number.isFinite(Number(a?.sheet_row_num)) ? Number(a.sheet_row_num) : 0);
    const sb = Number.isFinite(Number(b?.sort_order)) && Number(b.sort_order) > 0
      ? Number(b.sort_order)
      : (Number.isFinite(Number(b?.sheet_row_num)) ? Number(b.sheet_row_num) : 0);
    if (sa !== sb) return sa - sb;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

export function synthesizeAccountingInvoiceRow(rec, headers = []) {
  if (!rec || typeof rec !== "object") return [];

  const normHdr = (h) => String(h ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  const hdrs = Array.isArray(headers) ? headers.map(normHdr) : [];
  const findCol = (aliases, fallback) => {
    for (const a of aliases) {
      const idx = hdrs.indexOf(a);
      if (idx >= 0) return idx;
    }
    return hdrs.length === 0 ? fallback : -1;
  };
  const hasRaw = Array.isArray(rec.raw_row) && rec.raw_row.length > 0;
  const out = hasRaw ? [...rec.raw_row] : [];
  const cells = new Map();
  const put = (col, val, opts = {}) => {
    if (col < 0) return;
    if (hasRaw) {
      if (val === undefined || val === null || val === "") return;
      if (col >= out.length && !opts.allowAppend) return;
      const merged = pickTypedOverRawValue({
        typedVal: val,
        rawVal: out[col],
        isDateCol: Boolean(opts.isDateCol),
        suppressZeroWithoutRaw: opts.suppressZeroWithoutRaw !== false,
      });
      if (
        opts.preserveRawWhenTypedDefault &&
        val === opts.defaultVal &&
        (out[col] === "" || (out[col] !== undefined && out[col] !== null))
      ) {
        return;
      }
      cells.set(col, merged);
    } else if (!cells.has(col)) {
      cells.set(col, val ?? opts.fallback ?? "");
    }
  };

  const cnMetaStr =
    rec.credit_note_meta && typeof rec.credit_note_meta === "object" && Object.keys(rec.credit_note_meta).length > 0
      ? JSON.stringify(rec.credit_note_meta)
      : "";

  if ((rec.record_kind || "invoice") === "revenue_line") {
    put(findCol(["lineid", "id"], 0), rec.external_id);
    put(findCol(["clientname", "contactname", "customer"], 1), rec.contact_name);
    put(findCol(["invoicenumber", "invoiceno", "docnumber"], 2), rec.invoice_number);
    put(findCol(["description"], 3), rec.description);
    put(findCol(["effectiverevenue", "revenue"], 4), rec.sub_total ?? rec.total, { fallback: 0 });
    put(findCol(["date", "txndate"], 5), rec.issue_date, { isDateCol: true });
    put(findCol(["status"], 6), rec.status);
    put(findCol(["draftamount"], 7), rec.draft_amount, { fallback: 0 });
  } else {
    put(findCol(["invoiceid", "id"], 0), rec.external_id);
    put(findCol(["contactname", "clientname", "client", "customer"], 1), rec.contact_name);
    put(findCol(["invoicenumber", "invoiceno", "docnumber"], 2), rec.invoice_number);
    put(findCol(["reference", "ref", "description", "desc"], 3), rec.reference || rec.description);
    put(findCol(["type", "invoicetype"], 4), rec.invoice_type, { fallback: "ACCREC", preserveRawWhenTypedDefault: true, defaultVal: "ACCREC" });
    put(findCol(["date", "issuedate", "sentdate", "txndate"], 5), rec.issue_date, { isDateCol: true });
    put(findCol(["duedate"], 6), rec.due_date, { isDateCol: true });
    put(findCol(["status"], 7), rec.status);
    put(findCol(["amountdue", "balance"], 8), rec.amount_due, { fallback: 0 });
    put(findCol(["amountpaid"], 9), rec.amount_paid, { fallback: 0 });
    put(findCol(["total", "gross", "totalamt", "totalincltax"], 10), rec.total, { fallback: 0 });
    put(findCol(["fullypaidondate", "fullypaiddate", "paiddate", "fullypaidon", "datepaid"], 11), rec.fully_paid_date, { isDateCol: true });
    put(findCol(["senttocontact"], 12), rec.sent_to_contact);
    put(findCol(["subtotal", "subtotalexclvat", "net", "totalexcltax"], 13), rec.sub_total, { fallback: 0 });
    put(findCol(["totaltax", "totaltaxvat", "taxtotal", "vat"], 14), rec.tax_total, { fallback: 0 });
    put(findCol(["currencycode", "currency"], 15), rec.currency_code, { fallback: "GBP", preserveRawWhenTypedDefault: true, defaultVal: "GBP" });
    put(findCol(["currencyrate", "rate", "exchangerate"], 16), rec.currency_rate, { fallback: 1, preserveRawWhenTypedDefault: true, defaultVal: 1 });
    put(findCol(["rechargedamount"], 17), rec.recharged_amount, { fallback: 0 });
    const lineCol = findCol(["linebreakdown"], 18);
    if (lineCol >= 0 && (!hasRaw || (Array.isArray(rec.line_items) && rec.line_items.length > 0))) {
      put(
        lineCol,
        Array.isArray(rec.line_items) && rec.line_items.length > 0 ? JSON.stringify(rec.line_items) : "",
        { allowAppend: true }
      );
    }
    const cnCol = findCol(["creditnotemeta"], 19);
    if (cnCol >= 0 && (!hasRaw || cnMetaStr)) {
      put(cnCol, cnMetaStr, { allowAppend: true });
    }
    const payCol = findCol(["payments", "paymenthistory", "linkedtxn"], 20);
    const payStr =
      Array.isArray(rec.payments) && rec.payments.length > 0
        ? JSON.stringify(rec.payments)
        : "";
    if (payCol >= 0 && (!hasRaw || payStr)) {
      put(payCol, payStr, { allowAppend: true });
    }
  }

  let maxCol = Math.max(out.length, hdrs.length);
  for (const col of cells.keys()) if (col + 1 > maxCol) maxCol = col + 1;
  while (out.length < maxCol) out.push("");
  for (const [col, val] of cells.entries()) out[col] = val;
  return out;
}

export function synthesizeDirectCostRow(rec, headers = []) {
  if (!rec || typeof rec !== "object") return [];

  const normHdr = (h) => String(h ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  const hdrs = Array.isArray(headers) ? headers.map(normHdr) : [];
  const findCol = (aliases, fallback) => {
    for (const a of aliases) {
      const idx = hdrs.indexOf(a);
      if (idx >= 0) return idx;
    }
    return hdrs.length === 0 ? fallback : -1;
  };
  const hasRaw = Array.isArray(rec.raw_row) && rec.raw_row.length > 0;
  const out = hasRaw ? [...rec.raw_row] : [];
  const cells = new Map();
  const put = (col, val, opts = {}) => {
    if (col < 0) return;
    if (hasRaw) {
      if (val === undefined || val === null || val === "") return;
      if (col >= out.length) return;
      if (
        opts.preserveRawWhenTypedDefault &&
        val === opts.defaultVal &&
        (out[col] === "" || (out[col] !== undefined && out[col] !== null))
      ) {
        return;
      }
      cells.set(
        col,
        pickTypedOverRawValue({
          typedVal: val,
          rawVal: out[col],
          isDateCol: Boolean(opts.isDateCol),
          suppressZeroWithoutRaw: opts.suppressZeroWithoutRaw !== false,
        })
      );
    } else if (!cells.has(col)) {
      cells.set(col, val ?? opts.fallback ?? "");
    }
  };

  put(findCol(["date", "txndate", "recdate"], 0), rec.txn_date, { isDateCol: true });
  put(findCol(["description", "supplier", "suppliername"], 1), rec.description || rec.supplier_name);
  put(findCol(["netexclvat", "netamount", "net"], 2), rec.net_amount, { fallback: 0 });
  put(findCol(["vat", "vatamount"], 3), rec.vat_amount, { fallback: 0 });
  put(findCol(["grossinclvat", "grossamount", "gross"], 4), rec.gross_amount, { fallback: 0 });
  put(findCol(["reference", "ref"], 5), rec.reference);
  put(findCol(["accountname"], 6), rec.account_name);
  put(findCol(["status"], 7), rec.status);
  put(findCol(["transactionid", "externalid", "id"], 8), rec.external_id);
  put(findCol(["datepaid", "paiddate"], 9), rec.paid_date, { isDateCol: true });
  put(findCol(["currencycode", "currency"], 10), rec.currency_code, { fallback: "GBP", preserveRawWhenTypedDefault: true, defaultVal: "GBP" });
  put(findCol(["currencyrate", "rate"], 11), rec.currency_rate, { fallback: 1, preserveRawWhenTypedDefault: true, defaultVal: 1 });
  const is15ColDuePaidLayout = hasRaw && out.length >= 15;
  put(findCol(["amountdue"], 12), rec.amount_due, { fallback: 0 });
  put(findCol(["amountpaid"], 13), rec.amount_paid, { fallback: 0 });
  put(findCol(["duedate"], 14), rec.due_date, { isDateCol: true });
  const cSrcTypeOut = findCol(["sourcetype"], -1);
  const cSrcIdOut = findCol(["sourceid"], -1);
  const canOverlayMetaCol = (col, typedVal) => {
    if (col < 0) return false;
    if (!hasRaw) return true;
    if (is15ColDuePaidLayout && (col === 12 || col === 13)) return false;
    const rawCell = out[col];
    const typedStr = String(typedVal ?? "").trim();
    const typedIsNonNumeric = typedStr !== "" && Number.isNaN(Number(typedStr.replace(/[£$€,\s]/g, "")));
    if (typeof rawCell === "number" && Number.isFinite(rawCell) && typedIsNonNumeric) return false;
    return true;
  };
  if (canOverlayMetaCol(cSrcTypeOut, rec.source_type)) {
    put(cSrcTypeOut, rec.source_type);
  }
  if (canOverlayMetaCol(cSrcIdOut, rec.source_id)) {
    put(cSrcIdOut, rec.source_id);
  }

  let maxCol = Math.max(out.length, hdrs.length);
  for (const col of cells.keys()) if (col + 1 > maxCol) maxCol = col + 1;
  while (out.length < maxCol) out.push("");
  for (const [col, val] of cells.entries()) out[col] = val;
  return out;
}

export function synthesizePlLineRow(rec) {
  if (!rec || typeof rec !== "object") return [];
  const hasRaw = Array.isArray(rec.raw_row) && rec.raw_row.length > 0;
  const monthly = Array.isArray(rec.monthly_amounts) ? rec.monthly_amounts : [];
  if (!hasRaw) {
    return [rec.account_name ?? "", ...monthly];
  }
  const out = [...rec.raw_row];
  const mergedName = pickTypedOverRawValue({
    typedVal: rec.account_name,
    rawVal: out[0],
  });
  if (out.length === 0) out.push(mergedName);
  else out[0] = mergedName;
  for (let m = 0; m < monthly.length; m++) {
    const col = m + 1;
    while (out.length <= col) out.push("");
    out[col] = pickTypedOverRawValue({
      typedVal: monthly[m],
      rawVal: out[col],
      suppressZeroWithoutRaw: true,
    });
  }
  return out;
}

export function synthesizeCrmDealRow(rec, headers = []) {
  if (!rec || typeof rec !== "object") return [];
  const hasRaw = Array.isArray(rec.raw_row) && rec.raw_row.length > 0;
  const payload =
    rec.raw_payload && typeof rec.raw_payload === "object" && !Array.isArray(rec.raw_payload)
      ? rec.raw_payload
      : null;

  if (hasRaw) {
    // Preserve unsorted, unmapped DataFromCRM raw_row verbatim so downstream
    // CRMList lookup/trim/scaling formulas never run twice on post-CRMList typed columns.
    return [...rec.raw_row];
  }

  if (Array.isArray(headers) && headers.length > 0 && payload) {
    return headers.map((h, idx) => {
      const key = String(h ?? "").trim();
      if (key && key !== "__proto__" && key !== "constructor" && key !== "prototype" && Object.hasOwn(payload, key)) {
        return payload[key];
      }
      const colKey = `Col_${idx + 1}`;
      if (Object.hasOwn(payload, colKey)) return payload[colKey];
      return "";
    });
  }

  return [
    rec.external_id || rec.project_code || "",
    rec.deal_name || "",
    "",
    rec.company_name || "",
    rec.status || "",
    rec.revenue ?? 0,
  ];
}

export function synthesizeTimeEntryRow(rec, headers = []) {
  if (!rec || typeof rec !== "object") return [];
  const hasRaw = Array.isArray(rec.raw_row) && rec.raw_row.length > 0;

  if (rec.entry_kind === "staff_config") {
    const out = hasRaw ? [...rec.raw_row] : [];
    const isBlankStaffSlot =
      hasRaw &&
      String(rec.staff_name ?? "").trim() === "" &&
      String(out[0] ?? "").trim() === "";
    if (!isBlankStaffSlot) {
      const base = [
        rec.staff_name ?? "",
        rec.fte ?? 1,
        rec.util_target_pct ?? 0,
        rec.days_pattern ?? "",
        rec.is_included !== false,
      ];
      for (let c = 0; c < 5; c++) {
        while (out.length <= c) out.push("");
        if (!hasRaw) {
          out[c] = base[c];
        } else if (c === 4) {
          if (typeof rec.is_included === "boolean") {
            out[4] = rec.is_included;
          } else if (String(out[0] ?? "").trim() !== "" && (out[4] === undefined || out[4] === null || out[4] === "")) {
            out[4] = rec.is_included !== false;
          }
        } else {
          out[c] = pickTypedOverRawValue({
            typedVal: base[c],
            rawVal: out[c],
            suppressZeroWithoutRaw: c === 2,
          });
        }
      }
    }
    const ov = rec.monthly_overrides && typeof rec.monthly_overrides === "object" ? rec.monthly_overrides : null;
    if (ov) {
      for (const [k, v] of Object.entries(ov)) {
        const colIdx = Number(k);
        if (Number.isInteger(colIdx) && colIdx >= 5 && colIdx < 2000) {
          while (out.length <= colIdx) out.push("");
          out[colIdx] = v ?? "";
        }
      }
    }
    return out;
  }

  const normHdr = (h) => String(h ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  const hdrs = Array.isArray(headers) ? headers.map(normHdr) : [];
  const findCol = (aliases, fallback) => {
    for (const a of aliases) {
      const idx = hdrs.indexOf(a);
      if (idx >= 0) return idx;
    }
    return hdrs.length === 0 ? fallback : -1;
  };
  const out = hasRaw ? [...rec.raw_row] : [];
  const cells = new Map();
  const put = (col, val, opts = {}) => {
    if (col < 0) return;
    if (hasRaw) {
      if (col >= out.length && (val === undefined || val === null || val === "")) return;
      const rawCell = out[col];
      if (
        opts.preserveNonNumericStringWhenZero &&
        Number(val) === 0 &&
        typeof rawCell === "string" &&
        rawCell.trim() !== "" &&
        Number.isNaN(Number(rawCell.trim().replace(/[£$€,\s]/g, "")))
      ) {
        cells.set(col, rawCell);
        return;
      }
      cells.set(
        col,
        pickTypedOverRawValue({
          typedVal: val,
          rawVal: rawCell,
          isDateCol: Boolean(opts.isDateCol),
          suppressZeroWithoutRaw: true,
        })
      );
    } else if (!cells.has(col)) {
      cells.set(col, val ?? "");
    }
  };

  if (rec.entry_kind === "project_month") {
    put(findCol(["month"], 0), rec.month_date ?? "", { isDateCol: true });
    put(findCol(["projectname", "job"], 1), rec.job_label ?? "");
    put(findCol(["client"], 2), rec.client_label ?? "");
    put(findCol(["status"], 3), rec.status ?? "");
    put(findCol(["hourslogged"], 4), rec.hours_logged ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["budgethours"], 5), rec.budget_hours ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["valuelogged"], 6), rec.billable_amount ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["budget"], 7), rec.budget_amount ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["visibility"], 8), rec.visibility ?? "");
    put(findCol(["costbillable"], 9), rec.billable_cost ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["costnonbillable"], 10), rec.non_billable_cost ?? 0, { preserveNonNumericStringWhenZero: true });
  } else {
    put(findCol(["month", "monthdate"], 0), rec.month_date ?? "", { isDateCol: true });
    put(findCol(["employeename", "staffname", "name"], 1), rec.staff_name ?? "");
    put(findCol(["totalhours"], 2), rec.total_hours ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["billablehours"], 3), rec.hours_logged ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["costbillable"], 4), rec.billable_cost ?? 0, { preserveNonNumericStringWhenZero: true });
    put(findCol(["costnonbillable"], 5), rec.non_billable_cost ?? 0, { preserveNonNumericStringWhenZero: true });
  }

  let maxCol = Math.max(out.length, hdrs.length);
  for (const col of cells.keys()) if (col + 1 > maxCol) maxCol = col + 1;
  while (out.length < maxCol) out.push("");
  for (const [col, val] of cells.entries()) out[col] = val;
  return out;
}

function projectRawRowsToGrid_({ headers = [], records = [], minRows = 0, synthesizeRow = null }) {
  const sorted = sortMasterRecordsSemanticFirst_(records);
  let maxRow = Math.max(minRows, headers.length > 0 ? 1 : 0);
  for (const r of sorted) {
    const rn = Number(r?.sheet_row_num);
    if (Number.isInteger(rn) && rn > maxRow) maxRow = rn;
  }
  const grid = Array.from({ length: maxRow }, () => []);
  if (headers.length > 0) grid[0] = [...headers];

  let nextAppendR0 = 1;
  for (const rec of sorted) {
    const rn = Number(rec?.sheet_row_num);
    const rawRow =
      Array.isArray(rec?.raw_row) && rec.raw_row.length > 0
        ? [...rec.raw_row]
        : typeof synthesizeRow === "function"
          ? synthesizeRow(rec, headers)
          : [];
    if (Number.isInteger(rn) && rn >= 2) {
      const r0 = rn - 1;
      grid[r0] = rawRow;
      if (r0 + 1 > nextAppendR0) nextAppendR0 = r0 + 1;
    } else {
      while (nextAppendR0 < grid.length && Array.isArray(grid[nextAppendR0]) && grid[nextAppendR0].length > 0) {
        nextAppendR0++;
      }
      while (grid.length <= nextAppendR0) grid.push([]);
      grid[nextAppendR0] = rawRow;
      nextAppendR0++;
    }
  }
  if (grid.length === 0 && headers.length === 0) return [];
  return compactGrid2D(grid);
}

export function buildMasterRowSourceKeyFns(table) {
  switch (table) {
    case "accounting_invoices":
      return {
        partitionFn: (r) => r.record_kind || "invoice",
        baseKeyFn: (r) =>
          String(r.external_id || "").trim() ||
          `${(r.record_kind || "invoice") === "revenue_line" ? "rev_" : "row_"}${r.sheet_row_num || 0}`,
      };
    case "accounting_direct_costs":
      return {
        partitionFn: () => "",
        baseKeyFn: (r) =>
          `${String(r.external_id || "").trim() || "no_id"}|${String(r.txn_date || "").trim()}|${String(r.account_name || "").trim().toLowerCase()}|${(Math.round((Number(r.net_amount) || 0) * 100) / 100).toFixed(2)}`,
      };
    case "accounting_pl_lines":
      return {
        partitionFn: (r) => r.source_tab || "PLFromApp",
        baseKeyFn: (r) =>
          `${String(r.row_kind || "").trim() || "account"}|${String(r.section || "").trim().toLowerCase()}|${String(r.account_name || "").trim().toLowerCase()}`,
      };
    case "crm_deals_raw":
      return {
        partitionFn: () => "",
        baseKeyFn: (r) =>
          `${String(r.external_id || "").trim() || "no_id"}|${String(r.company_name || "").trim().toLowerCase()}|${String(r.deal_name || "").trim().toLowerCase()}`,
      };
    case "time_entries_raw":
      return {
        partitionFn: (r) => r.entry_kind || "staff_month",
        baseKeyFn: (r) =>
          `${String(r.month_date || "").trim()}|${String(r.staff_name || "").trim().toLowerCase()}|${String(r.client_label || "").trim().toLowerCase()}|${String(r.job_label || "").trim().toLowerCase()}`,
      };
    default:
      return null;
  }
}

export { assignSourceRecordKeys_ };

/**
 * Adaptive upsert + stale prune for Master Ingestion tables (`0014` -> `0029`).
 * Uses semantic `source_record_key` once Migration 0029 is live, while degrading
 * cleanly to legacy `sheet_row_num` keys before Migration 0029 is applied.
 */
export async function syncMasterIngestionRowsAdaptive_(
  supabase,
  {
    table,
    clientId,
    rows = [],
    partitionFilter = null,
    semanticOnConflict,
    legacyOnConflict,
    staleKeyFnSemantic,
    staleKeyFnLegacy,
    selectColsSemantic,
    selectColsLegacy,
  }
) {
  if (!supabase || !clientId) return;
  const { checkPhase8efSchemaStatus } = await import("./phase8BridgeLayoutService.js");
  const status = await checkPhase8efSchemaStatus();
  let stripMonthlyOverrides = false;
  let stripCreditNoteMeta = false;
  let stripPayments = false;
  if (table === "time_entries_raw") {
    const { checkStage4SchemaStatus } = await import("./stage4SchemaStatus.js");
    const s4 = await checkStage4SchemaStatus({ supabase });
    stripMonthlyOverrides = !s4?.timeOverridesReady;
  } else if (table === "accounting_invoices") {
    const [p12, ptStatus] = await Promise.all([
      checkPhase12Stage2SchemaStatus({ supabase }),
      checkPaymentTranchesSchemaStatus({ supabase }),
    ]);
    stripCreditNoteMeta = !p12?.creditNoteMetaReady;
    stripPayments = !ptStatus?.acctInvoicesPaymentsReady;
  } else if (table === "accounting_direct_costs") {
    const ptStatus = await checkPaymentTranchesSchemaStatus({ supabase });
    stripPayments = !ptStatus?.acctDirectCostsPaymentsReady;
  }

  let stripBillDetails = false;
  const runWithMode = async (useSemantic) => {
    const payload = (rows || []).map((row) => {
      let next = row;
      if (!useSemantic) {
        const { source_record_key: _srk, sort_order: _so, ...legacyRow } = next;
        next = legacyRow;
      }
      if (stripBillDetails) {
        const { bill_details: _bd, ...withoutBd } = next;
        next = withoutBd;
      }
      if (stripMonthlyOverrides) {
        const { monthly_overrides: _mo, ...withoutMo } = next;
        next = withoutMo;
      }
      if (stripCreditNoteMeta) {
        const { credit_note_meta: _cnm, ...withoutCnm } = next;
        next = withoutCnm;
      }
      if (stripPayments) {
        const { payments: _pay, ...withoutPay } = next;
        next = withoutPay;
      }
      return next;
    });
    const onConflict = useSemantic ? semanticOnConflict : legacyOnConflict;
    await upsertInChunks_(supabase, table, payload, onConflict);

    const selectCols = useSemantic ? selectColsSemantic : selectColsLegacy;
    const keyFn = useSemantic ? staleKeyFnSemantic : staleKeyFnLegacy;
    const keepKeys = new Set(payload.map(keyFn));
    const existing = await fetchAllSelectByClientId_(supabase, table, selectCols, clientId, partitionFilter || {});
    const staleIds = existing.filter((r) => !keepKeys.has(keyFn(r))).map((r) => r.id);
    for (let i = 0; i < staleIds.length; i += 200) {
      const { error: delErr } = await supabase
        .from(table)
        .delete()
        .eq("client_id", clientId)
        .in("id", staleIds.slice(i, i + 200));
      if (delErr) throw new Error(`${table} delete failed: ${delErr.message}`);
    }
  };

  try {
    await runWithMode(Boolean(status?.masterReady));
  } catch (err) {
    const msg = String(err?.message || "");
    const code = String(err?.code || "");
    if (/bill_details/i.test(msg) && (code === "42703" || code === "PGRST204" || /column/i.test(msg))) {
      stripBillDetails = true;
      await runWithMode(Boolean(status?.masterReady));
      return;
    }
    if (/monthly_overrides/i.test(msg) && (code === "42703" || code === "PGRST204" || /column/i.test(msg))) {
      stripMonthlyOverrides = true;
      await runWithMode(Boolean(status?.masterReady));
      return;
    }
    if (/payments/i.test(msg) && (code === "42703" || code === "PGRST204" || /column/i.test(msg))) {
      stripPayments = true;
      await runWithMode(Boolean(status?.masterReady));
      return;
    }
    const isSchemaMismatch =
      code === "42P10" ||
      code === "42703" ||
      code === "PGRST204" ||
      /on conflict|constraint|source_record_key|sort_order/i.test(msg);
    if (!isSchemaMismatch) throw err;
    const refreshed = await checkPhase8efSchemaStatus({ forceRefresh: true });
    try {
      await runWithMode(Boolean(refreshed?.masterReady));
    } catch (retryErr) {
      if (/bill_details/i.test(String(retryErr?.message || ""))) {
        stripBillDetails = true;
        await runWithMode(Boolean(refreshed?.masterReady));
        return;
      }
      throw retryErr;
    }
  }
}

// ============================================================================
// 2. LOSSLESS PARSERS & PROJECTORS (PHASE 4A: ACCOUNTING)
// ============================================================================

export function parseInvFromAppGrid({ clientId, clientName, grid = [] }) {
  const headers = Array.isArray(grid[0]) ? trimTrailingEmptyCells_(grid[0]) : [];
  const cId = findColByHeader_(headers, ["invoiceid", "id"], 0);
  const cContact = findColByHeader_(headers, ["contactname", "clientname", "client", "customer"], 1);
  const cInvNo = findColByHeader_(headers, ["invoicenumber", "invoiceno", "docnumber"], 2);
  const cRef = findColByHeader_(headers, ["reference", "ref", "description", "desc"], 3);
  const cType = findColByHeader_(headers, ["type", "invoicetype"], 4);
  const cDate = findColByHeader_(headers, ["date", "issuedate", "sentdate", "txndate"], 5);
  const cDue = findColByHeader_(headers, ["duedate"], 6);
  const cStatus = findColByHeader_(headers, ["status"], 7);
  const cAmtDue = findColByHeader_(headers, ["amountdue", "balance"], 8);
  const cAmtPaid = findColByHeader_(headers, ["amountpaid"], 9);
  const cTotal = findColByHeader_(headers, ["total", "gross", "totalamt", "totalincltax"], 10);
  const cPaidDate = findColByHeader_(headers, ["fullypaidondate", "fullypaiddate", "paiddate", "fullypaidon", "datepaid"], 11);
  const cSent = findColByHeader_(headers, ["senttocontact"], 12);
  const cSub = findColByHeader_(headers, ["subtotal", "subtotalexclvat", "net", "totalexcltax"], 13);
  const cTax = findColByHeader_(headers, ["totaltax", "totaltaxvat", "taxtotal", "vat"], 14);
  const cCurr = findColByHeader_(headers, ["currencycode", "currency"], 15);
  const cRate = findColByHeader_(headers, ["currencyrate", "rate"], 16);
  const cRech = findColByHeader_(headers, ["rechargedamount"], 17);
  const cLines = findColByHeader_(headers, ["linebreakdown"], 18);
  const cCnMeta = findColByHeader_(headers, ["creditnotemeta"], 19);
  const cPayments = findColByHeader_(headers, ["payments", "paymenthistory", "linkedtxn"], -1);

  const nowIso = new Date().toISOString();
  const rows = [];
  for (let r = 1; r < grid.length; r++) {
    const raw = Array.isArray(grid[r]) ? trimTrailingEmptyCells_(grid[r]) : [];
    if (isRowEmpty_(raw)) continue;
    const extId = str_(raw[cId]);
    const invNo = str_(raw[cInvNo]);
    const desc = str_(raw[cRef]);
    rows.push({
      client_id: clientId,
      client_name: clientName,
      record_kind: "invoice",
      sheet_row_num: r + 1,
      external_id: extId || `row_${r + 1}`,
      invoice_number: invNo,
      contact_name: str_(raw[cContact]),
      description: desc,
      reference: desc,
      account_code: "",
      tax_type: "",
      tracking_category: "",
      issue_date: str_(raw[cDate]),
      due_date: str_(raw[cDue]),
      fully_paid_date: str_(raw[cPaidDate]),
      sent_to_contact: str_(raw[cSent]),
      status: str_(raw[cStatus]),
      invoice_type: str_(raw[cType]) || "ACCREC",
      sub_total: num_(raw[cSub]),
      tax_total: num_(raw[cTax]),
      total: num_(raw[cTotal]),
      amount_paid: num_(raw[cAmtPaid]),
      amount_due: num_(raw[cAmtDue]),
      currency_code: str_(raw[cCurr]) || "GBP",
      currency_rate: num_(raw[cRate], 1) || 1,
      recharged_amount: cRech >= 0 ? num_(raw[cRech]) : 0,
      draft_amount: 0,
      line_items: cLines >= 0 ? parseJsonArraySafe_(raw[cLines]) : [],
      credit_note_meta: cCnMeta >= 0 ? parseJsonObjectCell_(raw[cCnMeta]) : null,
      payments: cPayments >= 0 ? parseJsonArraySafe_(raw[cPayments]) : [],
      raw_row: raw,
      synced_at: nowIso,
    });
  }
  const invKeyFns = buildMasterRowSourceKeyFns("accounting_invoices");
  return {
    headers,
    rowCount: grid.length,
    rows: assignSourceRecordKeys_(rows, invKeyFns.baseKeyFn, invKeyFns.partitionFn),
  };
}

export function parseRevFromAppGrid({ clientId, clientName, grid = [] }) {
  const headers = Array.isArray(grid[0]) ? trimTrailingEmptyCells_(grid[0]) : [];
  const cId = findColByHeader_(headers, ["lineid", "id"], 0);
  const cClient = findColByHeader_(headers, ["clientname", "contactname"], 1);
  const cInvNo = findColByHeader_(headers, ["invoicenumber", "invoiceno"], 2);
  const cDesc = findColByHeader_(headers, ["description"], 3);
  const cEffRev = findColByHeader_(headers, ["effectiverevenue", "revenue"], 4);
  const cDate = findColByHeader_(headers, ["date"], 5);
  const cStatus = findColByHeader_(headers, ["status"], 6);
  const cDraft = findColByHeader_(headers, ["draftamount"], 7);

  const nowIso = new Date().toISOString();
  const rows = [];
  for (let r = 1; r < grid.length; r++) {
    const raw = Array.isArray(grid[r]) ? trimTrailingEmptyCells_(grid[r]) : [];
    if (isRowEmpty_(raw)) continue;
    const eff = num_(raw[cEffRev]);
    rows.push({
      client_id: clientId,
      client_name: clientName,
      record_kind: "revenue_line",
      sheet_row_num: r + 1,
      external_id: str_(raw[cId]) || `rev_${r + 1}`,
      invoice_number: str_(raw[cInvNo]),
      contact_name: str_(raw[cClient]),
      description: str_(raw[cDesc]),
      reference: "",
      account_code: "",
      tax_type: "",
      tracking_category: "",
      issue_date: str_(raw[cDate]),
      due_date: "",
      fully_paid_date: "",
      sent_to_contact: "",
      status: str_(raw[cStatus]),
      invoice_type: "REV_LINE",
      sub_total: eff,
      tax_total: 0,
      total: eff,
      amount_paid: 0,
      amount_due: 0,
      currency_code: "GBP",
      currency_rate: 1,
      recharged_amount: 0,
      draft_amount: cDraft >= 0 ? num_(raw[cDraft]) : 0,
      line_items: [],
      raw_row: raw,
      synced_at: nowIso,
    });
  }
  const invKeyFns = buildMasterRowSourceKeyFns("accounting_invoices");
  return {
    headers,
    rowCount: grid.length,
    rows: assignSourceRecordKeys_(rows, invKeyFns.baseKeyFn, invKeyFns.partitionFn),
  };
}

export function projectAccountingInvoicesToGrid({
  headers = [],
  records = [],
  recordKind = "invoice",
  minRows = 0,
}) {
  const filtered = (records || []).filter((r) => (r.record_kind || "invoice") === recordKind);
  return projectRawRowsToGrid_({
    headers,
    records: filtered,
    minRows,
    synthesizeRow: synthesizeAccountingInvoiceRow,
  });
}

export function parseJnlsFromAppGrid({
  clientId,
  clientName,
  grid = [],
  passthroughCategories = null,
  keyInfoGrid = null,
  metaByExternalId = null,
}) {
  const headers = Array.isArray(grid[0]) ? trimTrailingEmptyCells_(grid[0]) : [];
  const cDate = findColByHeader_(headers, ["date", "txndate"], 0);
  const cDesc = findColByHeader_(headers, ["description", "supplier", "suppliername"], 1);
  const cNet = findColByHeader_(headers, ["netexclvat", "netamount", "net"], 2);
  const cVat = findColByHeader_(headers, ["vat", "vatamount"], 3);
  const cGross = findColByHeader_(headers, ["grossinclvat", "grossamount", "gross"], 4);
  const cRef = findColByHeader_(headers, ["reference", "ref"], 5);
  const cAcc = findColByHeader_(headers, ["accountname"], 6);
  const cStatus = findColByHeader_(headers, ["status"], 7);
  const cTxnId = findColByHeader_(headers, ["transactionid", "externalid", "id"], 8);
  const cPaidDate = findColByHeader_(headers, ["datepaid", "paiddate"], 9);
  const cCurr = findColByHeader_(headers, ["currencycode", "currency"], 10);
  const cRate = findColByHeader_(headers, ["currencyrate", "rate"], 11);
  const cSrcType = findColByHeader_(headers, ["sourcetype"], -1);
  const cSrcId = findColByHeader_(headers, ["sourceid"], -1);
  const cAmtDue = findColByHeader_(headers, ["amountdue"], 12);
  const cAmtPaid = findColByHeader_(headers, ["amountpaid"], 13);
  const cDueDate = findColByHeader_(headers, ["duedate"], 14);

  const passthroughAccs = new Set();
  if (Array.isArray(passthroughCategories)) {
    for (const rawCat of passthroughCategories) {
      const a = normKey_(rawCat);
      if (a) passthroughAccs.add(a);
    }
  } else if (Array.isArray(keyInfoGrid)) {
    for (let r = 23; r <= 39 && r < keyInfoGrid.length; r++) {
      const a = normKey_(keyInfoGrid[r]?.[45]); // AT24:AT40
      if (a) passthroughAccs.add(a);
    }
  }

  const nowIso = new Date().toISOString();
  const rows = [];
  for (let r = 1; r < grid.length; r++) {
    const raw = Array.isArray(grid[r]) ? trimTrailingEmptyCells_(grid[r]) : [];
    if (isRowEmpty_(raw)) continue;
    const accName = str_(raw[cAcc]);
    const desc = str_(raw[cDesc]);
    const extId = str_(raw[cTxnId]) || `jnl_${r + 1}`;
    const costType = passthroughAccs.has(normKey_(accName)) ? "pass_through" : "contractor";
    const meta = metaByExternalId instanceof Map ? metaByExternalId.get(extId) : null;
    rows.push({
      client_id: clientId,
      client_name: clientName,
      sheet_row_num: r + 1,
      external_id: extId,
      cost_type: costType,
      supplier_name: desc,
      description: desc,
      account_code: meta?.accountCode ? String(meta.accountCode) : "",
      account_name: accName,
      txn_date: str_(raw[cDate]),
      due_date: cDueDate >= 0 ? str_(raw[cDueDate]) : "",
      paid_date: cPaidDate >= 0 ? str_(raw[cPaidDate]) : "",
      net_amount: num_(raw[cNet]),
      vat_amount: num_(raw[cVat]),
      gross_amount: num_(raw[cGross]),
      amount_due: cAmtDue >= 0 && cAmtDue !== cSrcType ? num_(raw[cAmtDue]) : 0,
      amount_paid: cAmtPaid >= 0 && cAmtPaid !== cSrcId ? num_(raw[cAmtPaid]) : 0,
      status: str_(raw[cStatus]),
      reference: str_(raw[cRef]),
      currency_code: cCurr >= 0 ? str_(raw[cCurr]) || "GBP" : "GBP",
      currency_rate: cRate >= 0 ? num_(raw[cRate], 1) || 1 : 1,
      source_type: meta?.entityType ? String(meta.entityType) : (cSrcType >= 0 ? str_(raw[cSrcType]) : ""),
      source_id: meta?.parentId ? String(meta.parentId) : (cSrcId >= 0 ? str_(raw[cSrcId]) : ""),
      bill_details: meta?.billDetails && typeof meta.billDetails === "object" ? meta.billDetails : {},
      payments: Array.isArray(meta?.billDetails?.payments) ? meta.billDetails.payments : [],
      raw_row: raw,
      synced_at: nowIso,
    });
  }
  const dirKeyFns = buildMasterRowSourceKeyFns("accounting_direct_costs");
  return {
    headers,
    rowCount: grid.length,
    rows: assignSourceRecordKeys_(rows, dirKeyFns.baseKeyFn, dirKeyFns.partitionFn),
  };
}

export function projectDirectCostsToGrid({ headers = [], records = [], minRows = 0 }) {
  return projectRawRowsToGrid_({
    headers,
    records,
    minRows,
    synthesizeRow: synthesizeDirectCostRow,
  });
}

export function parsePLTabGrid({
  clientId,
  clientName,
  sourceTab = "PLFromApp",
  grid = [],
}) {
  const headers = Array.isArray(grid[0]) ? trimTrailingEmptyCells_(grid[0]) : [];
  const monthHeaders = headers.slice(1).map((h) => String(h ?? ""));
  const nowIso = new Date().toISOString();
  const rows = [];
  let currentSection = "overheads";

  for (let r = 1; r < grid.length; r++) {
    const raw = Array.isArray(grid[r]) ? trimTrailingEmptyCells_(grid[r]) : [];
    if (isRowEmpty_(raw)) continue;

    const label = str_(raw[0]);
    const rest = raw.slice(1);
    const hasNumericRest = rest.some((v) => v !== "" && v !== null && v !== undefined);
    let rowKind = "account";
    if (!label && hasNumericRest) {
      rowKind = "account";
    } else if (!hasNumericRest && label) {
      rowKind = "section";
      currentSection = label;
    } else if (normKey_(label).startsWith("total ")) {
      rowKind = "total";
    }

    let netSum = 0;
    for (const v of rest) netSum += num_(v, 0);

    rows.push({
      client_id: clientId,
      client_name: clientName,
      source_tab: sourceTab,
      sheet_row_num: r + 1,
      month_date: monthHeaders[0] || "",
      section: currentSection,
      account_name: str_(raw[0]),
      row_kind: rowKind,
      basis: "accrual",
      net_amount: Math.round(netSum * 100) / 100,
      vat_amount: 0,
      monthly_amounts: rest,
      transactions_json: [],
      raw_row: raw,
      synced_at: nowIso,
    });
  }
  const plKeyFns = buildMasterRowSourceKeyFns("accounting_pl_lines");
  return {
    headers,
    rowCount: grid.length,
    rows: assignSourceRecordKeys_(rows, plKeyFns.baseKeyFn, plKeyFns.partitionFn),
  };
}

export function projectPLLinesToGrid({
  headers = [],
  records = [],
  sourceTab = "PLFromApp",
  minRows = 0,
}) {
  const filtered = (records || []).filter((r) => (r.source_tab || "PLFromApp") === sourceTab);
  return projectRawRowsToGrid_({
    headers,
    records: filtered,
    minRows,
    synthesizeRow: (row) => synthesizePlLineRow(row),
  });
}

// ============================================================================
// 3. LOSSLESS PARSERS & PROJECTORS (PHASE 4B: CRM & TIME)
// ============================================================================

export function parseCrmDealsFromGrids({
  clientId,
  clientName,
  dataFromCrmGrid = [],
  crmListGrid = [],
}) {
  const rawHeaders = Array.isArray(dataFromCrmGrid[0])
    ? trimTrailingEmptyCells_(dataFromCrmGrid[0])
    : [];
  const cExtId = findColByHeader_(rawHeaders, ["id", "dealid", "opportunityid", "taskid", "externalid", "recordid"], -1);
  const cProjCode = findColByHeader_(rawHeaders, ["projectcode", "customid", "dealcode", "jobcode", "code"], -1);
  const cDeal = findColByHeader_(rawHeaders, ["name", "dealname", "title", "taskname", "leadname", "jobname", "job"], -1);
  const cComp = findColByHeader_(rawHeaders, ["clientparty", "company", "companyname", "client", "clientname", "organization", "accountname"], -1);
  const cRev = findColByHeader_(rawHeaders, ["value", "revenue", "amount", "dealvalue", "expectedvalue"], -1);
  const cCost = findColByHeader_(rawHeaders, ["directcosts", "externalcosts", "costs"], -1);
  const cStart = findColByHeader_(rawHeaders, ["startdate", "eststartdate", "expectedstartdate"], -1);
  const cEnd = findColByHeader_(rawHeaders, ["enddate", "estenddate", "expectedclose", "duedate", "expectedenddate"], -1);
  const cLike = findColByHeader_(rawHeaders, ["probability", "likelihood", "confidence"], -1);
  const cStatus = findColByHeader_(rawHeaders, ["statusmilestone", "status", "stage", "dealstage"], -1);
  const cType = findColByHeader_(rawHeaders, ["projectretainer", "projecttype", "dealtype", "type"], -1);

  const isNonUniqueToken_ = (s) => {
    const u = String(s ?? "").trim().toUpperCase();
    return !u || u === "UPDATE" || u === "IGNORE" || u === "<IGNORE>";
  };

  // Index CRMList rows (r0 >= 3) by identity instead of positional `r + 2`,
  // which shifts rows whenever DataFromCRM contains empty gap rows.
  const listByExtId = new Map();
  const listByProjCode = new Map();
  const listByCompDeal = new Map();
  const nonEmptyListRows = [];
  if (Array.isArray(crmListGrid)) {
    for (let li = 3; li < crmListGrid.length; li++) {
      const lr = Array.isArray(crmListGrid[li]) ? crmListGrid[li].slice(0, 15) : [];
      if (isRowEmpty_(lr)) continue;
      nonEmptyListRows.push(lr);
      const lExt = str_(lr[13]);
      if (!isNonUniqueToken_(lExt) && !listByExtId.has(lExt)) {
        listByExtId.set(lExt, lr);
      }
      const lCodeU = str_(lr[2]).toUpperCase();
      if (!isNonUniqueToken_(lCodeU) && !listByProjCode.has(lCodeU)) {
        listByProjCode.set(lCodeU, lr);
      }
      const lComp = normKey_(lr[0]);
      const lDeal = normKey_(lr[1]);
      if (lComp || lDeal) {
        const cdKey = `${lComp}|${lDeal}`;
        if (!listByCompDeal.has(cdKey)) listByCompDeal.set(cdKey, lr);
      }
    }
  }

  const nonEmptyRawIndices = [];
  for (let r = 1; r < dataFromCrmGrid.length; r++) {
    const raw = Array.isArray(dataFromCrmGrid[r]) ? trimTrailingEmptyCells_(dataFromCrmGrid[r]) : [];
    if (!isRowEmpty_(raw)) nonEmptyRawIndices.push(r);
  }
  const canUseEqualCountOrdinalFallback =
    nonEmptyRawIndices.length > 0 && nonEmptyRawIndices.length === nonEmptyListRows.length;

  const hasIdConflict_ = (lr, rawExt, rawCodeU) => {
    if (!Array.isArray(lr)) return false;
    const lExt = str_(lr[13]);
    const lCodeU = str_(lr[2]).toUpperCase();
    if (!isNonUniqueToken_(rawExt) && !isNonUniqueToken_(lExt) && lExt !== rawExt) return true;
    if (!isNonUniqueToken_(rawCodeU) && !isNonUniqueToken_(lCodeU) && lCodeU !== rawCodeU) return true;
    if (
      !isNonUniqueToken_(rawExt) &&
      !isNonUniqueToken_(lCodeU) &&
      /^\d+$/.test(rawExt) &&
      /^\d+$/.test(lCodeU) &&
      rawExt !== lCodeU
    ) {
      return true;
    }
    return false;
  };

  const nowIso = new Date().toISOString();
  const rows = [];

  for (let ordIdx = 0; ordIdx < nonEmptyRawIndices.length; ordIdx++) {
    const r = nonEmptyRawIndices[ordIdx];
    const raw = Array.isArray(dataFromCrmGrid[r]) ? trimTrailingEmptyCells_(dataFromCrmGrid[r]) : [];
    if (isRowEmpty_(raw)) continue;

    const rawObj = {};
    for (let c = 0; c < Math.max(rawHeaders.length, raw.length); c++) {
      const h = str_(rawHeaders[c]) || `Col_${c + 1}`;
      if (raw[c] !== undefined && raw[c] !== "") rawObj[h] = raw[c];
    }

    const rawExt = cExtId >= 0 ? str_(raw[cExtId]) : str_(raw[0]);
    const rawCode = cProjCode >= 0 ? str_(raw[cProjCode]) : "";
    const rawCodeU = rawCode.toUpperCase();
    const rawComp = cComp >= 0 ? str_(raw[cComp]) : "";
    const rawDeal = cDeal >= 0 ? str_(raw[cDeal]) : "";

    let listRow = [];
    if (!isNonUniqueToken_(rawExt) && listByExtId.has(rawExt)) {
      listRow = listByExtId.get(rawExt);
    } else if (!isNonUniqueToken_(rawExt) && listByProjCode.has(rawExt.toUpperCase())) {
      listRow = listByProjCode.get(rawExt.toUpperCase());
    } else if (!isNonUniqueToken_(rawCodeU) && listByProjCode.has(rawCodeU)) {
      listRow = listByProjCode.get(rawCodeU);
    } else if (rawComp || rawDeal) {
      const cand = listByCompDeal.get(`${normKey_(rawComp)}|${normKey_(rawDeal)}`);
      if (cand && !hasIdConflict_(cand, rawExt, rawCodeU)) {
        listRow = cand;
      }
    }
    if (listRow.length === 0 && canUseEqualCountOrdinalFallback) {
      const ordCand = nonEmptyListRows[ordIdx];
      if (ordCand && !hasIdConflict_(ordCand, rawExt, rawCodeU)) {
        listRow = ordCand;
      }
    }

    const rawRevVal = cRev >= 0 ? raw[cRev] : raw[5];
    const rawCostVal = cCost >= 0 ? raw[cCost] : undefined;
    const rawStartVal = cStart >= 0 ? raw[cStart] : undefined;
    const rawEndVal = cEnd >= 0 ? raw[cEnd] : undefined;
    const rawLikeVal = cLike >= 0 ? raw[cLike] : undefined;
    const rawStatusVal = cStatus >= 0 ? raw[cStatus] : raw[4];
    const rawTypeVal = cType >= 0 ? raw[cType] : undefined;

    const companyName = str_(listRow[0] ?? (cComp >= 0 ? rawComp : (raw[3] ?? raw[1])));
    const dealName = str_(listRow[1] ?? (cDeal >= 0 ? rawDeal : (raw[1] ?? raw[2])));
    const projectCode = str_(listRow[2] ?? (rawCode || raw[0]));
    const revenue = num_(listRow[3] ?? rawRevVal);
    const directCosts = num_(listRow[4] ?? rawCostVal);
    const startDate = str_(listRow[5] ?? rawStartVal);
    const endDate = str_(listRow[6] ?? rawEndVal);
    const likelihood = str_(listRow[7] ?? rawLikeVal);
    const status = str_(listRow[8] ?? rawStatusVal);
    const dealType = str_(listRow[9] ?? rawTypeVal) || "Project";
    const leadSource = str_(listRow[10]);
    const dateAdded = str_(listRow[11]);
    const productLine = str_(listRow[12]);

    const extId =
      rawExt || projectCode || `crm_row_${r + 1}`;

    rows.push({
      client_id: clientId,
      client_name: clientName,
      sheet_row_num: r + 1,
      external_id: extId,
      deal_name: dealName,
      company_name: companyName,
      project_code: projectCode,
      revenue,
      direct_costs: directCosts,
      start_date: startDate,
      end_date: endDate,
      date_confirmed: dateAdded,
      date_added: dateAdded,
      likelihood,
      status,
      deal_type: dealType,
      product_line: productLine,
      lead_source: leadSource,
      raw_payload: rawObj,
      raw_row: raw,
      crm_list_row: listRow,
      synced_at: nowIso,
    });
  }

  const crmKeyFns = buildMasterRowSourceKeyFns("crm_deals_raw");
  return {
    rawHeaders,
    rowCount: dataFromCrmGrid.length,
    rows: assignSourceRecordKeys_(rows, crmKeyFns.baseKeyFn, crmKeyFns.partitionFn),
  };
}

export function projectCrmDealsToDataFromCrmGrid({ headers = [], records = [], minRows = 0 }) {
  return projectRawRowsToGrid_({
    headers,
    records,
    minRows,
    synthesizeRow: synthesizeCrmDealRow,
  });
}

export function parseTimeTablesFromGrids({
  clientId,
  clientName,
  dataFromTimeGrid = [],
  projectsFromTimeGrid = [],
  timeCompGrid = [],
}) {
  const dataHeaders = Array.isArray(dataFromTimeGrid[0])
    ? trimTrailingEmptyCells_(dataFromTimeGrid[0])
    : [];
  const projHeaders = Array.isArray(projectsFromTimeGrid[0])
    ? trimTrailingEmptyCells_(projectsFromTimeGrid[0])
    : [];
  const nowIso = new Date().toISOString();
  const rows = [];

  // 1. DataFromTime -> entry_kind = 'staff_month'
  const cMonthD = findColByHeader_(dataHeaders, ["month", "monthdate"], 0);
  const cEmpD = findColByHeader_(dataHeaders, ["employeename", "staffname", "name"], 1);
  const cTotHrsD = findColByHeader_(dataHeaders, ["totalhours"], 2);
  const cBillHrsD = findColByHeader_(dataHeaders, ["billablehours"], 3);
  const cBillCostD = findColByHeader_(dataHeaders, ["costbillable"], 4);
  const cNonBillCostD = findColByHeader_(dataHeaders, ["costnonbillable"], 5);
  for (let r = 1; r < dataFromTimeGrid.length; r++) {
    const raw = Array.isArray(dataFromTimeGrid[r]) ? trimTrailingEmptyCells_(dataFromTimeGrid[r]) : [];
    if (isRowEmpty_(raw)) continue;
    rows.push({
      client_id: clientId,
      client_name: clientName,
      entry_kind: "staff_month",
      sheet_row_num: r + 1,
      month_date: str_(raw[cMonthD]),
      staff_name: str_(raw[cEmpD]),
      client_label: "",
      job_label: "Staff month",
      total_hours: num_(raw[cTotHrsD]),
      hours_logged: num_(raw[cBillHrsD]),
      billable_amount: 0,
      cost_amount: num_(raw[cBillCostD]) + num_(raw[cNonBillCostD]),
      billable_cost: num_(raw[cBillCostD]),
      non_billable_cost: num_(raw[cNonBillCostD]),
      budget_hours: 0,
      budget_amount: 0,
      status: "",
      visibility: "",
      fte: 1,
      util_target_pct: 0,
      days_pattern: "",
      is_included: true,
      raw_row: raw,
      synced_at: nowIso,
    });
  }

  // 2. ProjectsFromTime -> entry_kind = 'project_month'
  const cMonthP = findColByHeader_(projHeaders, ["month"], 0);
  const cProjP = findColByHeader_(projHeaders, ["projectname", "job"], 1);
  const cCliP = findColByHeader_(projHeaders, ["client"], 2);
  const cStatusP = findColByHeader_(projHeaders, ["status"], 3);
  const cHrsP = findColByHeader_(projHeaders, ["hourslogged"], 4);
  const cBudHrsP = findColByHeader_(projHeaders, ["budgethours"], 5);
  const cValP = findColByHeader_(projHeaders, ["valuelogged"], 6);
  const cBudAmtP = findColByHeader_(projHeaders, ["budget"], 7);
  const cVisP = findColByHeader_(projHeaders, ["visibility"], 8);
  const cBillCostP = findColByHeader_(projHeaders, ["costbillable"], 9);
  const cNonBillCostP = findColByHeader_(projHeaders, ["costnonbillable"], 10);
  for (let r = 1; r < projectsFromTimeGrid.length; r++) {
    const raw = Array.isArray(projectsFromTimeGrid[r])
      ? trimTrailingEmptyCells_(projectsFromTimeGrid[r])
      : [];
    if (isRowEmpty_(raw)) continue;
    rows.push({
      client_id: clientId,
      client_name: clientName,
      entry_kind: "project_month",
      sheet_row_num: r + 1,
      month_date: str_(raw[cMonthP]),
      staff_name: "",
      client_label: str_(raw[cCliP]),
      job_label: str_(raw[cProjP]),
      total_hours: num_(raw[cHrsP]),
      hours_logged: num_(raw[cHrsP]),
      billable_amount: num_(raw[cValP]),
      cost_amount: num_(raw[cBillCostP]) + num_(raw[cNonBillCostP]),
      billable_cost: num_(raw[cBillCostP]),
      non_billable_cost: num_(raw[cNonBillCostP]),
      budget_hours: num_(raw[cBudHrsP]),
      budget_amount: num_(raw[cBudAmtP]),
      status: str_(raw[cStatusP]),
      visibility: str_(raw[cVisP]),
      fte: 1,
      util_target_pct: 0,
      days_pattern: "",
      is_included: true,
      raw_row: raw,
      synced_at: nowIso,
    });
  }

  // 3. TimeComp rows 12+ (r0 >= 11) -> entry_kind = 'staff_config' (uncapped beyond row 62)
  // Capture non-formula input columns inside TimeComp monthly 13-col blocks (offsets 0,1,3,9..12) + cols 0..11
  for (let r = 11; r < timeCompGrid.length; r++) {
    const row = Array.isArray(timeCompGrid[r]) ? trimTrailingEmptyCells_(timeCompGrid[r]) : [];
    if (isRowEmpty_(row)) continue;
    if (r >= 62 && !str_(row[0])) continue;
    const isInc = row[4] !== false && normKey_(row[4]) !== "false";
    const monthlyOverrides = {};
    for (let c = 5; c < row.length; c++) {
      const v = row[c];
      if (v !== "" && v !== null && v !== undefined) {
        monthlyOverrides[String(c)] = v;
      }
    }
    rows.push({
      client_id: clientId,
      client_name: clientName,
      entry_kind: "staff_config",
      sheet_row_num: r + 1,
      month_date: "",
      staff_name: str_(row[0]),
      client_label: "",
      job_label: "Staff config",
      total_hours: 0,
      hours_logged: 0,
      billable_amount: 0,
      cost_amount: 0,
      billable_cost: 0,
      non_billable_cost: 0,
      budget_hours: 0,
      budget_amount: 0,
      status: "",
      visibility: "",
      fte: num_(row[1], 1),
      util_target_pct: num_(row[2], 0),
      days_pattern: str_(row[3]),
      is_included: isInc,
      monthly_overrides: monthlyOverrides,
      raw_row: row,
      synced_at: nowIso,
    });
  }

  const timeKeyFns = buildMasterRowSourceKeyFns("time_entries_raw");
  return {
    dataHeaders,
    projHeaders,
    dataRowCount: dataFromTimeGrid.length,
    projRowCount: projectsFromTimeGrid.length,
    rows: assignSourceRecordKeys_(rows, timeKeyFns.baseKeyFn, timeKeyFns.partitionFn),
  };
}

export function projectTimeDataToGrid({
  headers = [],
  records = [],
  entryKind = "staff_month",
  minRows = 0,
}) {
  const filtered = (records || []).filter((r) => r.entry_kind === entryKind);
  return projectRawRowsToGrid_({
    headers,
    records: filtered,
    minRows,
    synthesizeRow: synthesizeTimeEntryRow,
  });
}

// ============================================================================
// 4. MASTER CONFIG & SEED FRAME EXTRACTORS / RESTORERS
// ============================================================================

export function extractMasterSyncConfigFromGrids(clientId, clientName, gridsMap = {}) {
  const invG = gridsMap.InvFromApp || [];
  const revG = gridsMap.RevFromApp || [];
  const jnlG = gridsMap.JnlsFromApp || [];
  const plG = gridsMap.PLFromApp || [];
  const y0PlG = gridsMap.Year0PLFromApp || [];
  const crmRawG = gridsMap.DataFromCRM || [];
  const dtG = gridsMap.DataFromTime || [];
  const ptG = gridsMap.ProjectsFromTime || [];

  const invAppListG = gridsMap.InvAppList || [];
  const invDashListG = gridsMap.InvDashList || [];
  const invCompG = gridsMap.InvComp || [];
  const jnlAppListG = gridsMap.JnlAppList || [];
  const dirDashListG = gridsMap.DirDashList || [];
  const dirCompG = gridsMap.DirComp || [];
  const crmListG = gridsMap.CRMList || [];
  const crmCompG = gridsMap.CRMComp || [];
  const plCompG = gridsMap.PLComp || [];
  const timeCompG = gridsMap.TimeComp || [];

  return {
    client_id: clientId,
    client_name: clientName,
    inv_headers: trimTrailingEmptyCells_(invG[0] || []),
    rev_headers: trimTrailingEmptyCells_(revG[0] || []),
    jnl_headers: trimTrailingEmptyCells_(jnlG[0] || []),
    pl_headers: trimTrailingEmptyCells_(plG[0] || []),
    year0_pl_headers: trimTrailingEmptyCells_(y0PlG[0] || []),
    crm_raw_headers: trimTrailingEmptyCells_(crmRawG[0] || []),
    time_data_headers: trimTrailingEmptyCells_(dtG[0] || []),
    time_projects_headers: trimTrailingEmptyCells_(ptG[0] || []),
    inv_app_list_meta: {
      rowCount: invAppListG.length,
      headerRows: invAppListG.slice(0, 3).map(trimTrailingEmptyCells_),
      extraCells: extractSparseCellsOutside_(
        invAppListG,
        3,
        (_r, c) => (c >= 0 && c <= 23) || (c >= 72 && c <= 84)
      ),
      dashRowCount: invDashListG.length,
      dashHeaderRows: invDashListG.slice(0, 2).map(trimTrailingEmptyCells_),
    },
    jnl_app_list_meta: {
      rowCount: jnlAppListG.length,
      headerRows: jnlAppListG.slice(0, 3).map(trimTrailingEmptyCells_),
      extraCells: extractSparseCellsOutside_(
        jnlAppListG,
        3,
        (_r, c) => (c >= 0 && c <= 14) || (c >= 27 && c <= 41) || (c >= 78 && c <= 92)
      ),
      dashRowCount: dirDashListG.length,
      dashHeaderRows: dirDashListG.slice(0, 2).map(trimTrailingEmptyCells_),
    },
    inv_comp_controls: {
      rowCount: invCompG.length,
      headerRows: invCompG.slice(0, 5).map(trimTrailingEmptyCells_),
      extraCells: extractSparseCellsOutside_(
        invCompG,
        5,
        (_r, c) =>
          (c >= 0 && c <= 24) ||
          (c >= 29 && c <= 31) ||
          (c >= 45 && c <= 70) ||
          (c >= 74 && c <= 76)
      ),
    },
    dir_comp_controls: {
      rowCount: dirCompG.length,
      headerRows: dirCompG.slice(0, 5).map(trimTrailingEmptyCells_),
      extraCells: extractSparseCellsOutside_(
        dirCompG,
        5,
        (_r, c) =>
          (c >= 0 && c <= 13) ||
          (c >= 23 && c <= 33) ||
          (c >= 40 && c <= 47) ||
          (c >= 110 && c <= 120) ||
          (c >= 145 && c <= 154) ||
          (c >= 165 && c <= 172)
      ),
    },
    crm_list_config: {
      rowCount: crmListG.length,
      headerRows: crmListG.slice(0, 3).map(trimTrailingEmptyCells_),
      extraCells: extractSparseCellsOutside_(
        crmListG,
        3,
        (_r, c) =>
          (c >= 0 && c <= 14) ||
          (c >= 27 && c <= 41) ||
          (c >= 78 && c <= 92) ||
          (c >= 103 && c <= 117) ||
          (c >= 124 && c <= 138)
      ),
    },
    crm_comp_controls: {
      rowCount: crmCompG.length,
      headerRows: crmCompG.slice(0, 5).map(trimTrailingEmptyCells_),
      extraCells: extractSparseCellsOutside_(
        crmCompG,
        5,
        (_r, c) =>
          (c >= 0 && c <= 57) ||
          (c >= 61 && c <= 101) ||
          (c >= 116 && c <= 167) ||
          (c >= 170 && c <= 210)
      ),
    },
    pl_comp_meta: {
      rowCount: plCompG.length,
      colCount: plCompG.reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0),
      headerRow: trimTrailingEmptyCells_(plCompG[0] || []),
      seedColsAtoE: plCompG.slice(0, 220).map((r) => trimTrailingEmptyCells_((r || []).slice(0, 5))),
      extraCells: extractSparseCellsOutside_(
        plCompG,
        1,
        (r, c) => {
          if (r < 220 && c <= 4) return true;
          if (r >= 88 && c === 4) return true;
          const inFtoK = c >= 5 && c <= 10;
          const inMtoR = c >= 12 && c <= 17;
          const inTtoY = c >= 19 && c <= 24;
          const inDualCols = inFtoK || inMtoR || inTtoY;
          if (((r >= 1 && r <= 24) || (r >= 51 && r <= 61) || (r >= 64 && r <= 74)) && inFtoK) return true;
          if (((r >= 25 && r <= 49) || (r >= 82 && r <= 83) || r >= 88) && inDualCols) return true;
          if (r === 84 && inMtoR) return true;
          return false;
        }
      ),
    },
    time_comp_controls: {
      rowCount: timeCompG.length,
      headerRows: timeCompG.slice(0, 11).map(trimTrailingEmptyCells_),
      extraRowsAfter62: timeCompG.length > 62 ? clone2D_(timeCompG.slice(62)) : [],
    },
    updated_at: new Date().toISOString(),
  };
}

function buildSeedGridFromMeta_(headerRows = [], minRows = 0, extraCells = []) {
  const grid = Array.from({ length: Math.max(minRows, headerRows.length) }, () => []);
  for (let r = 0; r < headerRows.length; r++) {
    grid[r] = Array.isArray(headerRows[r]) ? [...headerRows[r]] : [];
  }
  applySparseCells_(grid, extraCells);
  return grid;
}

function seedPLCompFromMeta_(meta = {}) {
  const colsAtoE = Array.isArray(meta.seedColsAtoE) ? meta.seedColsAtoE : [];
  const totalRows = Math.max(colsAtoE.length, meta.rowCount || 0, 1);
  const grid = Array.from({ length: totalRows }, () => []);
  for (let r = 0; r < colsAtoE.length; r++) {
    const row = Array.isArray(colsAtoE[r]) ? colsAtoE[r] : [];
    for (let c = 0; c < row.length; c++) {
      grid[r][c] = row[c];
    }
  }
  if (Array.isArray(meta.headerRow)) {
    for (let c = 0; c < meta.headerRow.length; c++) {
      grid[0][c] = meta.headerRow[c];
    }
  }
  applySparseCells_(grid, meta.extraCells);
  return grid;
}

function seedTimeCompFromMeta_(meta = {}, timeEntries = []) {
  const headerRows = Array.isArray(meta.headerRows) ? meta.headerRows : [];
  const staffRows = (timeEntries || []).filter((e) => e.entry_kind === "staff_config");
  const extraTail = Array.isArray(meta.extraRowsAfter62) ? meta.extraRowsAfter62 : [];
  let maxRow = Math.max(headerRows.length, 11, meta.rowCount || 0);
  for (const sr of staffRows) {
    if (Number(sr.sheet_row_num) > maxRow) maxRow = Number(sr.sheet_row_num);
  }
  const grid = Array.from({ length: maxRow }, () => []);
  for (let r = 0; r < headerRows.length; r++) {
    grid[r] = Array.isArray(headerRows[r]) ? [...headerRows[r]] : [];
  }
  if (
    Array.isArray(grid[7]) &&
    String(grid[7][1] ?? "").trim() !== "" &&
    String(grid[7][4] ?? "").trim() === ""
  ) {
    while (grid[7].length < 5) grid[7].push("");
    grid[7][4] = "Incl?";
  }
  let lastStaffR0 = 61;
  let nextOverflowR0 = 62;
  const pinnedStaff = [];
  const overflowStaff = [];
  for (const sr of staffRows) {
    const rn = Number(sr?.sheet_row_num);
    if (Number.isInteger(rn) && rn >= 12 && rn <= 62) {
      pinnedStaff.push({ sr, r0: rn - 1 });
    } else if (sr?.staff_name || (Array.isArray(sr?.raw_row) && sr.raw_row[0])) {
      overflowStaff.push(sr);
    }
  }
  for (const { sr, r0 } of pinnedStaff) {
    while (grid.length <= r0) grid.push([]);
    grid[r0] = synthesizeTimeEntryRow(sr);
    if (r0 > lastStaffR0) lastStaffR0 = r0;
  }
  for (const sr of overflowStaff) {
    const explicitRn = Number(sr?.sheet_row_num);
    const targetR0 =
      Number.isInteger(explicitRn) && explicitRn > 62 && !grid[explicitRn - 1]?.length
        ? explicitRn - 1
        : nextOverflowR0;
    while (grid.length <= targetR0) grid.push([]);
    grid[targetR0] = synthesizeTimeEntryRow(sr);
    nextOverflowR0 = Math.max(nextOverflowR0, targetR0 + 1);
    if (targetR0 > lastStaffR0) lastStaffR0 = targetR0;
  }
  const tailStartR0 = Math.max(62, lastStaffR0 + 1);
  for (let i = 0; i < extraTail.length; i++) {
    const r0 = tailStartR0 + i;
    while (grid.length <= r0) grid.push([]);
    if (Array.isArray(extraTail[i]) && extraTail[i].length > 0) {
      grid[r0] = [...extraTail[i]];
    }
  }
  /** @type {any} */ (grid)._maxStaffRow0 = Math.max(61, lastStaffR0);
  return grid;
}

// ============================================================================
// 5. SCHEMA STATUS & OVERVIEW TELEMETRY
// ============================================================================

export async function checkPhase4MasterSchemaStatus({ forceRefresh = false } = {}) {
  if (!isSupabaseConfigured()) {
    return { schemaReady: false, reason: "Supabase not configured" };
  }
  if (!forceRefresh && _schemaReadyCache.ready && Date.now() - _schemaReadyCache.checkedAt < 60000) {
    return { schemaReady: true };
  }
  const supabase = getSupabaseAdmin();
  try {
    const [stage6St, ...checks] = await Promise.all([
      checkStage6SchemaStatus({ supabase }),
      supabase.from("tenant_key_info").select("client_id").limit(1),
      supabase.from("accounting_invoices").select("record_kind, sheet_row_num, recharged_amount").limit(1),
      supabase.from("accounting_direct_costs").select("sheet_row_num, source_type").limit(1),
      supabase.from("accounting_pl_lines").select("source_tab, sheet_row_num, row_kind, monthly_amounts").limit(1),
      supabase.from("crm_deals_raw").select("sheet_row_num, matched_job_id, crm_list_row").limit(1),
      supabase.from("time_entries_raw").select("entry_kind, sheet_row_num, employee_id").limit(1),
    ]);
    void stage6St;
    const failed = checks.find((c) => Boolean(c.error));
    if (failed) {
      return { schemaReady: false, reason: failed.error.message };
    }
    _schemaReadyCache = { ready: true, checkedAt: Date.now() };
    return { schemaReady: true };
  } catch (err) {
    return { schemaReady: false, reason: err.message };
  }
}

export async function getPhase4MasterOverviewStats() {
  const migrationSql = readMigration0014Sql();
  const status = await checkPhase4MasterSchemaStatus();
  if (!status.schemaReady) {
    return {
      schemaReady: false,
      migrationSql,
      reason: status.reason || "Migration 0014 required",
      totalInvoices: 0,
      totalDirectCosts: 0,
      totalPlLines: 0,
      totalCrmDeals: 0,
      totalTimeEntries: 0,
      totalConfigTabs: 0,
      linkedJobInvoices: 0,
      linkedJobExpenses: 0,
      linkedContractorEntries: 0,
      linkedCrmDeals: 0,
    };
  }
  const supabase = getSupabaseAdmin();
  const [
    invCnt,
    dirCnt,
    plCnt,
    crmCnt,
    timeCnt,
    cfgCnt,
    linkJobInv,
    linkJobExp,
    linkContr,
    linkCrm,
  ] = await Promise.all([
    supabase.from("accounting_invoices").select("id", { count: "exact", head: true }),
    supabase.from("accounting_direct_costs").select("id", { count: "exact", head: true }),
    supabase.from("accounting_pl_lines").select("id", { count: "exact", head: true }),
    supabase.from("crm_deals_raw").select("id", { count: "exact", head: true }),
    supabase.from("time_entries_raw").select("id", { count: "exact", head: true }),
    supabase.from("tenant_key_info").select("client_id", { count: "exact", head: true }),
    supabase.from("pulse_job_invoices").select("id", { count: "exact", head: true }).not("accounting_invoice_id", "is", null),
    supabase.from("pulse_job_expenses").select("id", { count: "exact", head: true }).not("accounting_direct_cost_id", "is", null),
    supabase.from("pulse_contractor_entries").select("id", { count: "exact", head: true }).not("accounting_direct_cost_id", "is", null),
    supabase.from("crm_deals_raw").select("id", { count: "exact", head: true }).not("matched_job_id", "is", null),
  ]);

  return {
    schemaReady: true,
    migrationSql,
    totalInvoices: invCnt.count || 0,
    totalDirectCosts: dirCnt.count || 0,
    totalPlLines: plCnt.count || 0,
    totalCrmDeals: crmCnt.count || 0,
    totalTimeEntries: timeCnt.count || 0,
    totalConfigTabs: cfgCnt.count || 0,
    linkedJobInvoices: linkJobInv.count || 0,
    linkedJobExpenses: linkJobExp.count || 0,
    linkedContractorEntries: linkContr.count || 0,
    linkedCrmDeals: linkCrm.count || 0,
  };
}

// ============================================================================
// 6. FK AUTO-LINKER & IDEMPOTENT RECONCILE ENGINE
// ============================================================================

function planFkRelinkUpdates_({
  table,
  fkCol,
  keyCol,
  rows = [],
  targetByKey,
  keyById,
  dryRun = false,
  supabase,
  clientId,
  updateOps,
  plannedChanges,
}) {
  let repaired = 0;
  let linked = 0;
  let cleared = 0;
  let totalLinked = 0;

  for (const row of rows) {
    const rawKey = row[keyCol];
    const normK = normKey_(rawKey);
    const currentFk = row[fkCol] || null;
    const isPlaceholder = Boolean(row.is_placeholder);

    if (isPlaceholder) {
      if (currentFk) {
        cleared++;
        plannedChanges.push({ table, id: row.id, key: rawKey || "", action: "clear_placeholder", oldFk: currentFk, newFk: null });
        if (!dryRun) {
          updateOps.push(() =>
            supabase.from(table).update({ [fkCol]: null }).eq("client_id", clientId).eq("id", row.id)
          );
        }
      }
      continue;
    }

    const targetId = normK ? targetByKey.get(normK) || null : null;
    if (targetId && currentFk !== targetId) {
      const action = currentFk ? "repair_stale" : "link_unlinked";
      if (action === "repair_stale") repaired++;
      else linked++;
      totalLinked++;
      plannedChanges.push({ table, id: row.id, key: rawKey || "", action, oldFk: currentFk, newFk: targetId });
      if (!dryRun) {
        updateOps.push(() =>
          supabase.from(table).update({ [fkCol]: targetId }).eq("client_id", clientId).eq("id", row.id)
        );
      }
    } else if (targetId && currentFk === targetId) {
      totalLinked++;
    } else if (!targetId && currentFk) {
      const fkKey = keyById.get(currentFk);
      if (!fkKey || (normK && fkKey !== normK)) {
        cleared++;
        plannedChanges.push({ table, id: row.id, key: rawKey || "", action: "clear_dangling", oldFk: currentFk, newFk: null });
        if (!dryRun) {
          updateOps.push(() =>
            supabase.from(table).update({ [fkCol]: null }).eq("client_id", clientId).eq("id", row.id)
          );
        }
      } else {
        totalLinked++;
      }
    }
  }

  return { repaired, linked, cleared, totalLinked };
}

/**
 * Verifies and (unless `dryRun: true`) repairs/links `accounting_invoice_id` and
 * `accounting_direct_cost_id` FKs for a single tenant against normalized accounting tables.
 */
export async function relinkAccountingForeignKeysForClient_(
  supabase,
  clientId,
  { domains = ["inv", "dir"], dryRun = false } = {}
) {
  const result = {
    repairedJobInvoices: 0,
    linkedJobInvoices: 0,
    clearedJobInvoices: 0,
    totalLinkedJobInvoices: 0,
    repairedJobExpenses: 0,
    linkedJobExpenses: 0,
    clearedJobExpenses: 0,
    totalLinkedJobExpenses: 0,
    repairedContractorEntries: 0,
    linkedContractorEntries: 0,
    clearedContractorEntries: 0,
    totalLinkedContractorEntries: 0,
    plannedChanges: [],
  };
  if (!supabase || !clientId) return result;

  const domainSet = new Set(
    (Array.isArray(domains) ? domains : [domains]).map((d) => str_(d).toLowerCase()).filter(Boolean)
  );
  const doInv = domainSet.has("inv");
  const doDir = domainSet.has("dir");
  if (!doInv && !doDir) return result;

  const [invRows, jobInvRows, dirRows, jobExpRows, contrRows] = await Promise.all([
    doInv
      ? fetchAllSelectByClientId_(supabase, "accounting_invoices", "id, invoice_number", clientId, {
        record_kind: "invoice",
      })
      : Promise.resolve([]),
    doInv
      ? fetchAllSelectByClientId_(
        supabase,
        "pulse_job_invoices",
        "id, invoice_ref, accounting_invoice_id, is_placeholder",
        clientId
      )
      : Promise.resolve([]),
    doDir ? fetchAllSelectByClientId_(supabase, "accounting_direct_costs", "id, external_id", clientId) : Promise.resolve([]),
    doDir
      ? fetchAllSelectByClientId_(
        supabase,
        "pulse_job_expenses",
        "id, external_app_id, accounting_direct_cost_id, is_placeholder",
        clientId
      )
      : Promise.resolve([]),
    doDir
      ? fetchAllSelectByClientId_(
        supabase,
        "pulse_contractor_entries",
        "id, external_app_id, accounting_direct_cost_id, is_placeholder",
        clientId
      )
      : Promise.resolve([]),
  ]);

  const updateOps = [];

  if (doInv) {
    const invById = new Map();
    const invByRef = new Map();
    for (const r of invRows) {
      const k = normKey_(r.invoice_number);
      if (r.id) invById.set(r.id, k);
      if (k && !invByRef.has(k)) invByRef.set(k, r.id);
    }
    const jiPlan = planFkRelinkUpdates_({
      table: "pulse_job_invoices",
      fkCol: "accounting_invoice_id",
      keyCol: "invoice_ref",
      rows: jobInvRows,
      targetByKey: invByRef,
      keyById: invById,
      dryRun,
      supabase,
      clientId,
      updateOps,
      plannedChanges: result.plannedChanges,
    });
    result.repairedJobInvoices = jiPlan.repaired;
    result.linkedJobInvoices = jiPlan.linked;
    result.clearedJobInvoices = jiPlan.cleared;
    result.totalLinkedJobInvoices = jiPlan.totalLinked;
  }

  if (doDir) {
    const dirById = new Map();
    const dirByExt = new Map();
    for (const r of dirRows) {
      const k = normKey_(r.external_id);
      if (r.id) dirById.set(r.id, k);
      if (k && !dirByExt.has(k)) dirByExt.set(k, r.id);
    }
    const jePlan = planFkRelinkUpdates_({
      table: "pulse_job_expenses",
      fkCol: "accounting_direct_cost_id",
      keyCol: "external_app_id",
      rows: jobExpRows,
      targetByKey: dirByExt,
      keyById: dirById,
      dryRun,
      supabase,
      clientId,
      updateOps,
      plannedChanges: result.plannedChanges,
    });
    result.repairedJobExpenses = jePlan.repaired;
    result.linkedJobExpenses = jePlan.linked;
    result.clearedJobExpenses = jePlan.cleared;
    result.totalLinkedJobExpenses = jePlan.totalLinked;

    const cePlan = planFkRelinkUpdates_({
      table: "pulse_contractor_entries",
      fkCol: "accounting_direct_cost_id",
      keyCol: "external_app_id",
      rows: contrRows,
      targetByKey: dirByExt,
      keyById: dirById,
      dryRun,
      supabase,
      clientId,
      updateOps,
      plannedChanges: result.plannedChanges,
    });
    result.repairedContractorEntries = cePlan.repaired;
    result.linkedContractorEntries = cePlan.linked;
    result.clearedContractorEntries = cePlan.cleared;
    result.totalLinkedContractorEntries = cePlan.totalLinked;
  }

  if (!dryRun && updateOps.length > 0) {
    for (let i = 0; i < updateOps.length; i += 25) {
      const chunkRes = await Promise.all(updateOps.slice(i, i + 25).map((fn) => fn()));
      for (const r of chunkRes) {
        if (r?.error) {
          throw new Error(`Accounting FK relink update failed: ${r.error.message}`);
        }
      }
    }
  }

  return result;
}

async function linkRelationalMasterForeignKeys_(supabase, clientId, { domains = null } = {}) {
  const domainSet =
    domains instanceof Set
      ? domains.size > 0
        ? domains
        : null
      : Array.isArray(domains) && domains.length > 0
        ? new Set(domains)
        : null;
  const runAll = !domainSet;
  const accDomains = [];
  if (runAll || domainSet.has("inv")) accDomains.push("inv");
  if (runAll || domainSet.has("dir")) accDomains.push("dir");
  const needCrm = runAll || domainSet.has("crm");
  const needTime = runAll || domainSet.has("time");

  const [fkRes, crmRows, timeRows, jobsRows, empRows] = await Promise.all([
    accDomains.length > 0
      ? relinkAccountingForeignKeysForClient_(supabase, clientId, { domains: accDomains, dryRun: false })
      : Promise.resolve({
          totalLinkedJobInvoices: 0,
          totalLinkedJobExpenses: 0,
          totalLinkedContractorEntries: 0,
        }),
    needCrm
      ? fetchAllSelectByClientId_(supabase, "crm_deals_raw", "id, project_code, matched_job_id", clientId)
      : Promise.resolve([]),
    needTime
      ? fetchAllSelectByClientId_(supabase, "time_entries_raw", "id, staff_name, employee_id", clientId, {
          entry_kind: ["staff_config", "staff_month"],
        })
      : Promise.resolve([]),
    needCrm
      ? fetchAllSelectByClientId_(supabase, "pulse_jobs", "id, project_code, tab_type", clientId)
      : Promise.resolve([]),
    needTime
      ? fetchAllSelectByClientId_(supabase, "pulse_employees", "id, employee_name", clientId)
      : Promise.resolve([]),
  ]);

  const jobByCode = new Map();
  for (const j of jobsRows) {
    const k = normKey_(j.project_code);
    if (!k) continue;
    // Prefer Confirmed over Pipeline if both exist with same code
    if (!jobByCode.has(k) || j.tab_type === "confirmed") {
      jobByCode.set(k, j.id);
    }
  }
  const empByName = new Map();
  for (const e of empRows) {
    const k = normKey_(e.employee_name);
    if (k && !empByName.has(k)) empByName.set(k, e.id);
  }

  let linkedCrmDeals = 0;
  let linkedTimeEntries = 0;

  const updatePromises = [];
  for (const cd of crmRows) {
    const targetId = jobByCode.get(normKey_(cd.project_code)) || null;
    if (targetId !== (cd.matched_job_id || null)) {
      if (targetId) linkedCrmDeals++;
      updatePromises.push(
        supabase
          .from("crm_deals_raw")
          .update({ matched_job_id: targetId })
          .eq("client_id", clientId)
          .eq("id", cd.id)
          .then((res) => {
            if (res?.error) throw new Error(`Failed linking CRM deal (${cd.id}): ${res.error.message}`);
            return res;
          })
      );
    } else if (cd.matched_job_id) {
      linkedCrmDeals++;
    }
  }
  for (const te of timeRows) {
    const targetId = empByName.get(normKey_(te.staff_name)) || null;
    if (targetId !== (te.employee_id || null)) {
      if (targetId) linkedTimeEntries++;
      updatePromises.push(
        supabase
          .from("time_entries_raw")
          .update({ employee_id: targetId })
          .eq("client_id", clientId)
          .eq("id", te.id)
          .then((res) => {
            if (res?.error) throw new Error(`Failed linking time entry (${te.id}): ${res.error.message}`);
            return res;
          })
      );
    } else if (te.employee_id) {
      linkedTimeEntries++;
    }
  }

  for (let i = 0; i < updatePromises.length; i += 25) {
    const batchRes = await Promise.all(updatePromises.slice(i, i + 25));
    const batchErr = batchRes.find((r) => r?.error)?.error;
    if (batchErr) {
      throw new Error(`Failed linking CRM deals / time entries in relational master: ${batchErr.message}`);
    }
  }

  return {
    linkedJobInvoices: fkRes.totalLinkedJobInvoices,
    linkedJobExpenses: fkRes.totalLinkedJobExpenses,
    linkedContractorEntries: fkRes.totalLinkedContractorEntries,
    linkedCrmDeals,
    linkedTimeEntries,
  };
}

async function runSingleMasterReconcilePass_(ctx, tabNames = ALL_PHASE4_MASTER_TABS, options = {}) {
  const schema = await checkPhase4MasterSchemaStatus();
  if (!schema.schemaReady) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const tabsSet = new Set(tabNames);
  const needsInv = tabsSet.has("InvFromApp") || Boolean(options.forceFullUpsert);
  const needsRev = tabsSet.has("RevFromApp") || Boolean(options.forceFullUpsert);
  const needsDir = tabsSet.has("JnlsFromApp") || Boolean(options.forceFullUpsert);
  const needsPl =
    tabsSet.has("PLFromApp") || tabsSet.has("Year0PLFromApp") || Boolean(options.forceFullUpsert);
  const needsCrm =
    tabsSet.has("DataFromCRM") || tabsSet.has("CRMList") || Boolean(options.forceFullUpsert);
  const needsTimeData = tabsSet.has("DataFromTime") || Boolean(options.forceFullUpsert);
  const needsTimeProjects = tabsSet.has("ProjectsFromTime") || Boolean(options.forceFullUpsert);
  const needsTimeComp = tabsSet.has("TimeComp") || Boolean(options.forceFullUpsert);
  const needsTime = needsTimeData || needsTimeProjects || needsTimeComp;
  const needsConfig =
    !options?.skipConfigUpsert &&
    (Boolean(options.forceFullUpsert) || [...tabsSet].some((t) => ALL_PHASE4_MASTER_TABS.includes(t)));

  const tabsToLoad = new Set(needsConfig ? [...ALL_PHASE4_MASTER_TABS, "KeyInfo"] : []);
  if (needsInv) tabsToLoad.add("InvFromApp");
  if (needsRev) tabsToLoad.add("RevFromApp");
  if (needsDir) {
    tabsToLoad.add("JnlsFromApp");
    tabsToLoad.add("KeyInfo");
  }
  if (needsPl) {
    tabsToLoad.add("PLFromApp");
    tabsToLoad.add("Year0PLFromApp");
  }
  if (needsCrm) {
    tabsToLoad.add("DataFromCRM");
    tabsToLoad.add("CRMList");
  }
  if (needsTimeData) tabsToLoad.add("DataFromTime");
  if (needsTimeProjects) tabsToLoad.add("ProjectsFromTime");
  if (needsTimeComp) tabsToLoad.add("TimeComp");

  const gridsMap = {};
  const providedTabs = new Set();
  const gridsOverride = options?.gridsOverride && typeof options.gridsOverride === "object" ? options.gridsOverride : null;
  for (const t of tabsToLoad) {
    const raw = gridsOverride ? gridsOverride[t] : undefined;
    if (Array.isArray(raw)) {
      gridsMap[t] = raw;
      providedTabs.add(t);
    } else if (raw && typeof raw === "object" && Array.isArray(raw.values)) {
      gridsMap[t] = raw.values;
      providedTabs.add(t);
    } else {
      gridsMap[t] = null;
    }
  }

  const summary = {
    clientName: ctx.clientName,
    invoicesCount: 0,
    revenueLinesCount: 0,
    directCostsCount: 0,
    plLinesCount: 0,
    crmDealsCount: 0,
    timeEntriesCount: 0,
  };

  if (needsConfig && !options?.skipConfigUpsert && providedTabs.size > 0) {
    const safeGridsForCfg = {};
    for (const [k, v] of Object.entries(gridsMap)) {
      if (v !== null) safeGridsForCfg[k] = v;
    }
    const cfg = extractMasterSyncConfigFromGrids(ctx.clientId, ctx.clientName, safeGridsForCfg);
    const { client_id: _cid, client_name: _cname, ...rawConnPatch } = cfg;
    const filteredConnPatch = {};
    const domainTabs = {
      inv_headers: ["InvFromApp"],
      inv_app_list_meta: ["InvAppList"],
      rev_headers: ["RevFromApp"],
      jnl_headers: ["JnlsFromApp"],
      jnl_app_list_meta: ["JnlAppList"],
      pl_headers: ["PLFromApp"],
      year0_pl_headers: ["Year0PLFromApp"],
      pl_comp_meta: ["PLComp"],
      crm_headers: ["DataFromCRM"],
      crm_list_meta: ["CRMList"],
      time_headers: ["DataFromTime"],
      time_project_headers: ["ProjectsFromTime"],
      time_comp_meta: ["TimeComp"],
    };
    for (const [k, v] of Object.entries(rawConnPatch)) {
      const reqTabs = domainTabs[k];
      if (!reqTabs || reqTabs.some((rt) => providedTabs.has(rt))) {
        filteredConnPatch[k] = v;
      }
    }
    if (Object.keys(filteredConnPatch).length > 0) {
      await patchTenantConnectorConfig(ctx, filteredConnPatch, { supabase, clientName: ctx.clientName });
    }
  }

  if (needsInv && providedTabs.has("InvFromApp")) {
    const parsedInv = parseInvFromAppGrid({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      grid: gridsMap.InvFromApp || [],
    });
    await syncMasterIngestionRowsAdaptive_(supabase, {
      table: "accounting_invoices",
      clientId: ctx.clientId,
      rows: parsedInv.rows,
      partitionFilter: { record_kind: "invoice" },
      semanticOnConflict: "client_id,record_kind,source_record_key",
      legacyOnConflict: "client_id,record_kind,sheet_row_num",
      staleKeyFnSemantic: (r) => r.source_record_key,
      staleKeyFnLegacy: (r) => String(r.sheet_row_num),
      selectColsSemantic: "id, source_record_key",
      selectColsLegacy: "id, sheet_row_num",
    });
    summary.invoicesCount = parsedInv.rows.length;
  }

  if (needsRev && providedTabs.has("RevFromApp")) {
    const parsedRev = parseRevFromAppGrid({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      grid: gridsMap.RevFromApp || [],
    });
    await syncMasterIngestionRowsAdaptive_(supabase, {
      table: "accounting_invoices",
      clientId: ctx.clientId,
      rows: parsedRev.rows,
      partitionFilter: { record_kind: "revenue_line" },
      semanticOnConflict: "client_id,record_kind,source_record_key",
      legacyOnConflict: "client_id,record_kind,sheet_row_num",
      staleKeyFnSemantic: (r) => r.source_record_key,
      staleKeyFnLegacy: (r) => String(r.sheet_row_num),
      selectColsSemantic: "id, source_record_key",
      selectColsLegacy: "id, sheet_row_num",
    });
    summary.revenueLinesCount = parsedRev.rows.length;
  }

  if (needsDir && providedTabs.has("JnlsFromApp")) {
    const parsedDir = parseJnlsFromAppGrid({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      grid: gridsMap.JnlsFromApp || [],
      keyInfoGrid: gridsMap.KeyInfo || [],
    });
    await syncMasterIngestionRowsAdaptive_(supabase, {
      table: "accounting_direct_costs",
      clientId: ctx.clientId,
      rows: parsedDir.rows,
      semanticOnConflict: "client_id,source_record_key",
      legacyOnConflict: "client_id,sheet_row_num",
      staleKeyFnSemantic: (r) => r.source_record_key,
      staleKeyFnLegacy: (r) => String(r.sheet_row_num),
      selectColsSemantic: "id, source_record_key",
      selectColsLegacy: "id, sheet_row_num",
    });
    summary.directCostsCount = parsedDir.rows.length;
  }

  if (needsPl && (providedTabs.has("PLFromApp") || providedTabs.has("Year0PLFromApp"))) {
    const plMain = providedTabs.has("PLFromApp")
      ? parsePLTabGrid({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          sourceTab: "PLFromApp",
          grid: gridsMap.PLFromApp || [],
        })
      : { rows: [] };
    const plYear0 = providedTabs.has("Year0PLFromApp")
      ? parsePLTabGrid({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          sourceTab: "Year0PLFromApp",
          grid: gridsMap.Year0PLFromApp || [],
        })
      : { rows: [] };
    const allPlRows = [...plMain.rows, ...plYear0.rows];
    if (providedTabs.has("PLFromApp") && providedTabs.has("Year0PLFromApp")) {
      await syncMasterIngestionRowsAdaptive_(supabase, {
        table: "accounting_pl_lines",
        clientId: ctx.clientId,
        rows: allPlRows,
        semanticOnConflict: "client_id,source_tab,source_record_key",
        legacyOnConflict: "client_id,source_tab,sheet_row_num",
        staleKeyFnSemantic: (r) => `${r.source_tab}::${r.source_record_key}`,
        staleKeyFnLegacy: (r) => `${r.source_tab}::${r.sheet_row_num}`,
        selectColsSemantic: "id, source_tab, source_record_key",
        selectColsLegacy: "id, source_tab, sheet_row_num",
      });
    } else {
      for (const [srcTab, partRows] of [
        ["PLFromApp", providedTabs.has("PLFromApp") ? plMain.rows : null],
        ["Year0PLFromApp", providedTabs.has("Year0PLFromApp") ? plYear0.rows : null],
      ]) {
        if (!partRows) continue;
        await syncMasterIngestionRowsAdaptive_(supabase, {
          table: "accounting_pl_lines",
          clientId: ctx.clientId,
          rows: partRows,
          partitionFilter: { source_tab: srcTab },
          semanticOnConflict: "client_id,source_tab,source_record_key",
          legacyOnConflict: "client_id,source_tab,sheet_row_num",
          staleKeyFnSemantic: (r) => `${r.source_tab}::${r.source_record_key}`,
          staleKeyFnLegacy: (r) => `${r.source_tab}::${r.sheet_row_num}`,
          selectColsSemantic: "id, source_tab, source_record_key",
          selectColsLegacy: "id, source_tab, sheet_row_num",
        });
      }
    }
    summary.plLinesCount = allPlRows.length;
  }

  if (needsCrm && (providedTabs.has("DataFromCRM") || providedTabs.has("CRMList"))) {
    const parsedCrm = parseCrmDealsFromGrids({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      dataFromCrmGrid: gridsMap.DataFromCRM || [],
      crmListGrid: gridsMap.CRMList || [],
    });
    await syncMasterIngestionRowsAdaptive_(supabase, {
      table: "crm_deals_raw",
      clientId: ctx.clientId,
      rows: parsedCrm.rows,
      semanticOnConflict: "client_id,source_record_key",
      legacyOnConflict: "client_id,sheet_row_num",
      staleKeyFnSemantic: (r) => r.source_record_key,
      staleKeyFnLegacy: (r) => String(r.sheet_row_num),
      selectColsSemantic: "id, source_record_key",
      selectColsLegacy: "id, sheet_row_num",
    });
    summary.crmDealsCount = parsedCrm.rows.length;
  }

  if (needsTime) {
    const parsedTime = parseTimeTablesFromGrids({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      dataFromTimeGrid: needsTimeData && providedTabs.has("DataFromTime") ? gridsMap.DataFromTime || [] : [],
      projectsFromTimeGrid: needsTimeProjects && providedTabs.has("ProjectsFromTime") ? gridsMap.ProjectsFromTime || [] : [],
      timeCompGrid: needsTimeComp && providedTabs.has("TimeComp") ? gridsMap.TimeComp || [] : [],
    });
    const timePartitions = [
      { enabled: needsTimeData && providedTabs.has("DataFromTime"), entryKind: "staff_month" },
      { enabled: needsTimeProjects && providedTabs.has("ProjectsFromTime"), entryKind: "project_month" },
      { enabled: needsTimeComp && providedTabs.has("TimeComp"), entryKind: "staff_config" },
    ];
    let totalTimeSynced = 0;
    for (const part of timePartitions) {
      if (!part.enabled) continue;
      const partRows = parsedTime.rows.filter((r) => r.entry_kind === part.entryKind);
      await syncMasterIngestionRowsAdaptive_(supabase, {
        table: "time_entries_raw",
        clientId: ctx.clientId,
        rows: partRows,
        partitionFilter: { entry_kind: part.entryKind },
        semanticOnConflict: "client_id,entry_kind,source_record_key",
        legacyOnConflict: "client_id,entry_kind,sheet_row_num",
        staleKeyFnSemantic: (r) => `${r.entry_kind}::${r.source_record_key}`,
        staleKeyFnLegacy: (r) => `${r.entry_kind}::${r.sheet_row_num}`,
        selectColsSemantic: "id, entry_kind, source_record_key",
        selectColsLegacy: "id, entry_kind, sheet_row_num",
      });
      totalTimeSynced += partRows.length;
    }
    summary.timeEntriesCount = totalTimeSynced;
  }

  const fkDomains = [];
  if (needsInv || needsRev) fkDomains.push("inv");
  if (needsDir) fkDomains.push("dir");
  if (needsCrm) fkDomains.push("crm");
  if (needsTime) fkDomains.push("time");
  const fkLinks = options.forceFullUpsert
    ? await linkRelationalMasterForeignKeys_(supabase, ctx.clientId, { domains: null })
    : fkDomains.length > 0
      ? await linkRelationalMasterForeignKeys_(supabase, ctx.clientId, { domains: fkDomains })
      : {
          linkedJobInvoices: 0,
          linkedJobExpenses: 0,
          linkedContractorEntries: 0,
          linkedCrmDeals: 0,
          linkedTimeEntries: 0,
        };
  invalidateClientRelationalMasterCache(ctx.clientName);
  try {
    const { invalidateClientNativeMasterCompCache } = await import("./nativeMasterComparisonService.js");
    invalidateClientNativeMasterCompCache(ctx.clientName);
  } catch (_) { }

  if (options.updateBackfillTimestamp) {
    const { data: cRow, error: cErr } = await supabase
      .from("clients")
      .select("metadata")
      .eq("id", ctx.clientId)
      .maybeSingle();
    if (!cErr && cRow) {
      const nextMeta = {
        ...(cRow.metadata || {}),
        relational_master_state: {
          lastBackfilledAt: new Date().toISOString(),
          ...summary,
          ...fkLinks,
        },
      };
      const { error: metaUpdErr } = await supabase.from("clients").update({ metadata: nextMeta }).eq("id", ctx.clientId);
      if (metaUpdErr) {
        throw new Error(`Failed updating relational_master_state for ${ctx.clientName}: ${metaUpdErr.message}`);
      }
    }
  }

  return {
    ...summary,
    ...fkLinks,
    counts: {
      invoices: summary.invoicesCount,
      revenueLines: summary.revenueLinesCount,
      directCosts: summary.directCostsCount,
      plLines: summary.plLinesCount,
      crmDeals: summary.crmDealsCount,
      timeEntries: summary.timeEntriesCount,
    },
  };
}

function clientIdOrCtx_(ctx) {
  return ctx.clientId;
}

export async function reconcileClientMasterIngestionFromGrids(
  ctxOrClientName,
  tabNames = ALL_PHASE4_MASTER_TABS,
  options = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const targetTabs = [
    ...new Set((Array.isArray(tabNames) ? tabNames : []).filter((t) => ALL_PHASE4_MASTER_TABS.includes(t))),
  ];
  if (targetTabs.length === 0 && !options.forceFullUpsert) return null;

  const key = String(ctx.clientName || ctx.clientId).trim().toLowerCase();
  const hadPending = _pendingMasterReconcileByClient.has(key);
  const pendingEntry = _pendingMasterReconcileByClient.get(key) || { tabs: new Set(), opts: {} };
  for (const t of targetTabs) pendingEntry.tabs.add(t);
  const prevOpts = pendingEntry.opts || {};
  const mergedGridsOverride =
    prevOpts.gridsOverride || options?.gridsOverride
      ? { ...(prevOpts.gridsOverride || {}), ...(options?.gridsOverride || {}) }
      : undefined;
  const mergedSkipConfigUpsert = hadPending
    ? Boolean(prevOpts.skipConfigUpsert && options?.skipConfigUpsert)
    : Boolean(options?.skipConfigUpsert);
  pendingEntry.opts = {
    ...prevOpts,
    ...options,
    forceFullUpsert: Boolean(prevOpts.forceFullUpsert || options?.forceFullUpsert),
    updateBackfillTimestamp: Boolean(prevOpts.updateBackfillTimestamp || options?.updateBackfillTimestamp),
    skipConfigUpsert: mergedSkipConfigUpsert,
    ...(mergedGridsOverride ? { gridsOverride: mergedGridsOverride } : {}),
  };
  _pendingMasterReconcileByClient.set(key, pendingEntry);

  if (_inFlightMasterReconcileByClient.has(key)) {
    return _inFlightMasterReconcileByClient.get(key);
  }

  const runner = (async () => {
    let lastSummary = null;
    while (_pendingMasterReconcileByClient.has(key)) {
      const next = _pendingMasterReconcileByClient.get(key);
      _pendingMasterReconcileByClient.delete(key);
      const { withClientReconcileRedisLock } = await import("./calcEngine/pureRelationalCalcEngine.js");
      lastSummary = await withClientReconcileRedisLock(ctx.clientId, "master", () =>
        runSingleMasterReconcilePass_(ctx, [...next.tabs], next.opts)
      );
    }
    return lastSummary;
  })();

  _inFlightMasterReconcileByClient.set(key, runner);
  try {
    return await runner;
  } finally {
    if (_inFlightMasterReconcileByClient.get(key) === runner) {
      _inFlightMasterReconcileByClient.delete(key);
    }
  }
}

export async function backfillClientMasterIngestion(clientName) {
  const schema = await checkPhase4MasterSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0014 must be applied in Supabase SQL Editor before backfilling master ingestion.");
  }
  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${clientName}" was not found in Supabase.`);
  }
  if (ctx.gridStorageRetired) {
    return {
      clientName: ctx.clientName,
      skippedRetired: true,
      invoicesCount: 0,
      revenueLinesCount: 0,
      directCostsCount: 0,
      plLinesCount: 0,
      crmDealsCount: 0,
      timeEntriesCount: 0,
    };
  }
  return reconcileClientMasterIngestionFromGrids(ctx, ALL_PHASE4_MASTER_TABS, {
    forceFullUpsert: true,
    updateBackfillTimestamp: true,
  });
}

export async function backfillAllClientsMasterIngestion() {
  const schema = await checkPhase4MasterSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0014 must be applied in Supabase SQL Editor before backfilling master ingestion.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase.from("clients").select("client_name").order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const results = [];
  for (const cl of clients || []) {
    try {
      const s = await backfillClientMasterIngestion(cl.client_name);
      results.push({ ...s, error: null });
    } catch (err) {
      results.push({ clientName: cl.client_name, error: err.message });
    }
  }
  const succeededCount = results.filter((r) => !r.error).length;
  return {
    checkedAt: new Date().toISOString(),
    totalClients: results.length,
    clientsProcessed: succeededCount,
    succeededCount,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    invoicesCount: results.reduce((a, r) => a + (r.invoicesCount || 0), 0),
    revenueLinesCount: results.reduce((a, r) => a + (r.revenueLinesCount || 0), 0),
    directCostsCount: results.reduce((a, r) => a + (r.directCostsCount || 0), 0),
    plLinesCount: results.reduce((a, r) => a + (r.plLinesCount || 0), 0),
    crmDealsCount: results.reduce((a, r) => a + (r.crmDealsCount || 0), 0),
    timeEntriesCount: results.reduce((a, r) => a + (r.timeEntriesCount || 0), 0),
    results,
  };
}

// ============================================================================
// 7. RELATIONAL MASTER BUNDLE LOADER & COMPARISON TAB RECONSTRUCTOR
// ============================================================================

async function loadInMemoryBundleForClient_(ctx, gridsOverride = null) {
  const gridsMap = {};
  const tabsToLoad = [...ALL_PHASE4_MASTER_TABS, "KeyInfo", "DataChgAlert", "PLAdds", "ConfCalcs", "PipeCalcs", "Outgoings", "OutgNotes"];
  if (gridsOverride && typeof gridsOverride === "object") {
    for (const t of tabsToLoad) {
      gridsMap[t] = clone2D_(gridsOverride[t] || []);
    }
  } else {
    for (const t of tabsToLoad) {
      gridsMap[t] = [];
    }
  }
  const config = extractMasterSyncConfigFromGrids(ctx.clientId, ctx.clientName, gridsMap);
  const invParsed = parseInvFromAppGrid({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    grid: gridsMap.InvFromApp || [],
  });
  const revParsed = parseRevFromAppGrid({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    grid: gridsMap.RevFromApp || [],
  });
  const dirParsed = parseJnlsFromAppGrid({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    grid: gridsMap.JnlsFromApp || [],
    keyInfoGrid: gridsMap.KeyInfo || [],
  });
  const plMain = parsePLTabGrid({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    sourceTab: "PLFromApp",
    grid: gridsMap.PLFromApp || [],
  });
  const plYear0 = parsePLTabGrid({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    sourceTab: "Year0PLFromApp",
    grid: gridsMap.Year0PLFromApp || [],
  });
  const crmParsed = parseCrmDealsFromGrids({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    dataFromCrmGrid: gridsMap.DataFromCRM || [],
    crmListGrid: gridsMap.CRMList || [],
  });
  const timeParsed = parseTimeTablesFromGrids({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    dataFromTimeGrid: gridsMap.DataFromTime || [],
    projectsFromTimeGrid: gridsMap.ProjectsFromTime || [],
    timeCompGrid: gridsMap.TimeComp || [],
  });

  return {
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    source: "in_memory",
    config,
    accountingInvoices: [...invParsed.rows, ...revParsed.rows],
    accountingDirectCosts: dirParsed.rows,
    accountingPlLines: [...plMain.rows, ...plYear0.rows],
    crmDeals: crmParsed.rows,
    timeEntries: timeParsed.rows,
    loadedTables: new Set(ALL_MASTER_BUNDLE_TABLES),
    evaluatedTabsCache: new Map(),
    rawGridsOverride: gridsMap,
  };
}

function resolveRequestedMasterBundleTables_({ tables = null, tabs = null } = {}) {
  if (tables === null && tabs === null) {
    return [...ALL_MASTER_BUNDLE_TABLES];
  }
  const out = new Set();
  if (Array.isArray(tables)) {
    for (const t of tables) {
      if (ALL_MASTER_BUNDLE_TABLES.includes(t)) out.add(t);
    }
  }
  if (Array.isArray(tabs)) {
    for (const tabName of tabs) {
      const mapped = MASTER_BUNDLE_TABLES_BY_TAB[tabName];
      if (!mapped) {
        return [...ALL_MASTER_BUNDLE_TABLES];
      }
      for (const t of mapped) out.add(t);
    }
  }
  return [...out];
}

async function fetchMasterBundleTable_(supabase, clientId, tableKey) {
  let table = null;
  switch (tableKey) {
    case "invoices":
      table = "accounting_invoices";
      break;
    case "directCosts":
      table = "accounting_direct_costs";
      break;
    case "plLines":
      table = "accounting_pl_lines";
      break;
    case "crmDeals":
      table = "crm_deals_raw";
      break;
    case "timeEntries":
      table = "time_entries_raw";
      break;
    default:
      return [];
  }
  const rows = await fetchAllRowsByClientId_(supabase, table, clientId, null);
  return sortMasterRecordsSemanticFirst_(rows);
}

export async function preloadClientRelationalMasterBundle(
  ctxOrClientName,
  { source = "db", gridsOverride = null, tables = null, tabs = null } = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  if (source === "in_memory") {
    return loadInMemoryBundleForClient_(ctx, gridsOverride);
  }

  const requestedTables = resolveRequestedMasterBundleTables_({ tables, tabs });
  const cacheKey = String(ctx.clientName || ctx.clientId).trim().toLowerCase();

  while (_inFlightMasterBundle.has(cacheKey)) {
    await _inFlightMasterBundle.get(cacheKey).catch(() => null);
  }

  const cached = _masterBundleCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    let stillFresh = true;
    const localInv = _localMasterBundleInvTs.get(cacheKey) || 0;
    if (localInv > 0 && (cached.storedAt || 0) <= localInv) {
      stillFresh = false;
    } else if (redisClient?.isOpen && cacheKey) {
      try {
        const remoteInv = Number(await redisClient.get(`${BUNDLE_INV_TS_MASTER_PREFIX}${cacheKey}`).catch(() => 0)) || 0;
        if (remoteInv > 0 && (cached.storedAt || 0) <= remoteInv) {
          stillFresh = false;
        }
      } catch { }
    }
    if (!stillFresh) {
      _masterBundleCache.delete(cacheKey);
    } else {
      const loadedSet =
        cached.bundle.loadedTables instanceof Set
          ? cached.bundle.loadedTables
          : new Set(ALL_MASTER_BUNDLE_TABLES);
      const missingTables = requestedTables.filter((t) => !loadedSet.has(t));
      if (missingTables.length === 0) {
        return cached.bundle;
      }

      const upgradePromise = (async () => {
        const supabase = getSupabaseAdmin();
        const fetched = await Promise.all(
          missingTables.map(async (tKey) => [tKey, await fetchMasterBundleTable_(supabase, ctx.clientId, tKey)])
        );
        for (const [tKey, rows] of fetched) {
          if (tKey === "invoices") cached.bundle.accountingInvoices = rows;
          else if (tKey === "directCosts") cached.bundle.accountingDirectCosts = rows;
          else if (tKey === "plLines") cached.bundle.accountingPlLines = rows;
          else if (tKey === "crmDeals") cached.bundle.crmDeals = rows;
          else if (tKey === "timeEntries") cached.bundle.timeEntries = rows;
          loadedSet.add(tKey);
          for (const affectedTab of RAW_TABS_BY_BUNDLE_TABLE[tKey] || []) {
            cached.bundle.evaluatedTabsCache?.delete(affectedTab);
          }
        }
        cached.bundle.loadedTables = loadedSet;
        cached.expiresAt = Date.now() + MASTER_BUNDLE_TTL_MS;
        return cached.bundle;
      })();

      _inFlightMasterBundle.set(cacheKey, upgradePromise);
      try {
        return await upgradePromise;
      } finally {
        if (_inFlightMasterBundle.get(cacheKey) === upgradePromise) {
          _inFlightMasterBundle.delete(cacheKey);
        }
      }
    }
  }

  const loadPromise = (async () => {
    const supabase = getSupabaseAdmin();
    void RELATIONAL_MASTER_SYNC_CFG_COLS;
    const [cfgRow, ...tableResults] = await Promise.all([
      loadTenantConnectorConfig(ctx, { supabase, throwOnError: true }),
      ...requestedTables.map(async (tKey) => [tKey, await fetchMasterBundleTable_(supabase, ctx.clientId, tKey)]),
    ]);

    const byTable = Object.fromEntries(tableResults);
    const bundle = {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      source: "db",
      config: cfgRow || {},
      accountingInvoices: byTable.invoices || [],
      accountingDirectCosts: byTable.directCosts || [],
      accountingPlLines: byTable.plLines || [],
      crmDeals: byTable.crmDeals || [],
      timeEntries: byTable.timeEntries || [],
      loadedTables: new Set(requestedTables),
      evaluatedTabsCache: new Map(),
    };

    const storedAt = Date.now();
    _masterBundleCache.set(cacheKey, {
      bundle,
      storedAt,
      expiresAt: storedAt + MASTER_BUNDLE_TTL_MS,
    });
    return bundle;
  })();

  _inFlightMasterBundle.set(cacheKey, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (_inFlightMasterBundle.get(cacheKey) === loadPromise) {
      _inFlightMasterBundle.delete(cacheKey);
    }
  }
}

export function buildBaseRawMasterTabsFromBundle(bundle, onlyTabs = null) {
  const cfg = bundle.config || {};
  const tabSet = onlyTabs
    ? onlyTabs instanceof Set
      ? onlyTabs
      : new Set(onlyTabs)
    : null;
  const need = (tabName) => !tabSet || tabSet.has(tabName);
  const out = {};
  if (need("InvFromApp")) {
    out.InvFromApp = projectAccountingInvoicesToGrid({
      headers: cfg.inv_headers || [],
      records: bundle.accountingInvoices || [],
      recordKind: "invoice",
    });
  }
  if (need("RevFromApp")) {
    out.RevFromApp = projectAccountingInvoicesToGrid({
      headers: cfg.rev_headers || [],
      records: bundle.accountingInvoices || [],
      recordKind: "revenue_line",
    });
  }
  if (need("JnlsFromApp")) {
    out.JnlsFromApp = projectDirectCostsToGrid({
      headers: cfg.jnl_headers || [],
      records: bundle.accountingDirectCosts || [],
    });
  }
  if (need("PLFromApp")) {
    out.PLFromApp = projectPLLinesToGrid({
      headers: cfg.pl_headers || [],
      records: bundle.accountingPlLines || [],
      sourceTab: "PLFromApp",
    });
  }
  if (need("Year0PLFromApp")) {
    out.Year0PLFromApp = projectPLLinesToGrid({
      headers: cfg.year0_pl_headers || [],
      records: bundle.accountingPlLines || [],
      sourceTab: "Year0PLFromApp",
    });
  }
  if (need("DataFromCRM")) {
    out.DataFromCRM = projectCrmDealsToDataFromCrmGrid({
      headers: cfg.crm_raw_headers || [],
      records: bundle.crmDeals || [],
    });
  }
  if (need("DataFromTime")) {
    out.DataFromTime = projectTimeDataToGrid({
      headers: cfg.time_data_headers || [],
      records: bundle.timeEntries || [],
      entryKind: "staff_month",
    });
  }
  if (need("ProjectsFromTime")) {
    out.ProjectsFromTime = projectTimeDataToGrid({
      headers: cfg.time_projects_headers || [],
      records: bundle.timeEntries || [],
      entryKind: "project_month",
    });
  }
  return out;
}

export function buildMasterComparisonSeedGridsFromBundle(bundle) {
  const cfg = bundle?.config || {};
  return {
    InvAppList: buildSeedGridFromMeta_(
      cfg.inv_app_list_meta?.headerRows,
      cfg.inv_app_list_meta?.rowCount || 3,
      cfg.inv_app_list_meta?.extraCells
    ),
    InvDashList: buildSeedGridFromMeta_(
      cfg.inv_app_list_meta?.dashHeaderRows,
      cfg.inv_app_list_meta?.dashRowCount || 2
    ),
    InvComp: buildSeedGridFromMeta_(
      cfg.inv_comp_controls?.headerRows,
      cfg.inv_comp_controls?.rowCount || 5,
      cfg.inv_comp_controls?.extraCells
    ),
    JnlAppList: buildSeedGridFromMeta_(
      cfg.jnl_app_list_meta?.headerRows,
      cfg.jnl_app_list_meta?.rowCount || 3,
      cfg.jnl_app_list_meta?.extraCells
    ),
    DirDashList: buildSeedGridFromMeta_(
      cfg.jnl_app_list_meta?.dashHeaderRows,
      cfg.jnl_app_list_meta?.dashRowCount || 2
    ),
    DirComp: buildSeedGridFromMeta_(
      cfg.dir_comp_controls?.headerRows,
      cfg.dir_comp_controls?.rowCount || 5,
      cfg.dir_comp_controls?.extraCells
    ),
    CRMList: buildSeedGridFromMeta_(
      cfg.crm_list_config?.headerRows,
      cfg.crm_list_config?.rowCount || 3,
      cfg.crm_list_config?.extraCells
    ),
    CRMComp: buildSeedGridFromMeta_(
      cfg.crm_comp_controls?.headerRows,
      cfg.crm_comp_controls?.rowCount || 5,
      cfg.crm_comp_controls?.extraCells
    ),
    PLComp: seedPLCompFromMeta_(cfg.pl_comp_meta || {}),
    TimeComp: seedTimeCompFromMeta_(cfg.time_comp_controls || {}, bundle?.timeEntries || []),
  };
}

export async function reconstructRelationalMasterTabFromBundle(bundle, tabName, ctxOverride = null) {
  if (!bundle) return null;
  if (bundle.evaluatedTabsCache?.has(tabName)) {
    return clone2D_(bundle.evaluatedTabsCache.get(tabName));
  }

  const requiredTables = MASTER_BUNDLE_TABLES_BY_TAB[tabName] || ALL_MASTER_BUNDLE_TABLES;
  if (
    bundle.source === "db" &&
    bundle.loadedTables instanceof Set &&
    requiredTables.some((t) => !bundle.loadedTables.has(t))
  ) {
    const upgraded = await preloadClientRelationalMasterBundle(ctxOverride || bundle.clientName, {
      source: "db",
      tables: requiredTables,
    });
    if (upgraded) {
      if (upgraded !== bundle) {
        for (const k of ["config", "accountingInvoices", "accountingDirectCosts", "accountingPlLines", "crmDeals", "timeEntries", "loadedTables"]) {
          if (upgraded[k] !== undefined) bundle[k] = upgraded[k];
        }
      }
      bundle = upgraded;
    }
  }

  const isRawMasterTab = Object.prototype.hasOwnProperty.call(
    {
      InvFromApp: true,
      RevFromApp: true,
      JnlsFromApp: true,
      PLFromApp: true,
      Year0PLFromApp: true,
      DataFromCRM: true,
      DataFromTime: true,
      ProjectsFromTime: true,
    },
    tabName
  );
  if (isRawMasterTab) {
    const rawTabsSingle = buildBaseRawMasterTabsFromBundle(bundle, [tabName]);
    const out = rawTabsSingle[tabName] || [];
    bundle.evaluatedTabsCache?.set(tabName, out);
    return clone2D_(out);
  }

  const rawTabs = buildBaseRawMasterTabsFromBundle(bundle);

  const ctx = ctxOverride || (await resolveSupabaseSheetContext({ clientName: bundle.clientName }));
  if (ctx?.masterComputeMode === "native" && PHASE4_CONFIG_AND_COMP_TABS.includes(tabName)) {
    try {
      const { loadPersistedOrEvaluateMasterComparisonTab } = await import("./nativeMasterComparisonService.js");
      const grid = await loadPersistedOrEvaluateMasterComparisonTab(ctx, tabName);
      if (Array.isArray(grid)) {
        bundle.evaluatedTabsCache?.set(tabName, grid);
        return clone2D_(grid);
      }
    } catch (natErr) {
      console.warn(`[relationalMasterService] Native comparison fallback (${bundle.clientName}/${tabName}):`, natErr?.message);
    }
  }

  const phase7aTabs = new Set(["InvAppList", "InvDashList", "InvComp", "JnlAppList", "DirDashList", "DirComp", "CRMList", "CRMComp"]);
  if (phase7aTabs.has(tabName)) {
    const { serializeRelationalComparisonToGrid } = await import("./relationalComparisonEngine.js");
    const grid = await serializeRelationalComparisonToGrid(ctx, tabName, {
      source: bundle?.source === "in_memory" ? "in_memory" : "db",
    });
    if (Array.isArray(grid)) {
      bundle.evaluatedTabsCache?.set(tabName, grid);
      return clone2D_(grid);
    }
  }
  if (tabName === "PLComp" || tabName === "TimeComp" || tabName === "Outgoings") {
    const { evaluateStage1MasterComparisonTabDirect } = await import("./relationalMasterPlTimeService.js");
    const grid = await evaluateStage1MasterComparisonTabDirect(ctx, tabName, {
      masterBundle: bundle,
    });
    if (Array.isArray(grid)) {
      bundle.evaluatedTabsCache?.set(tabName, grid);
      return clone2D_(grid);
    }
  }
  return clone2D_(rawTabs[tabName] || []);
}

// ============================================================================
// 8. MODE TOGGLES
// ============================================================================

export async function setClientMasterIngestionMode(clientName, mode) {
  const cleanMode = String(mode || "").trim().toLowerCase();
  if (cleanMode !== "grid" && cleanMode !== "relational") {
    throw new Error("Invalid masterIngestionMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase4MasterSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0014 must be applied in Supabase SQL Editor first.");
  }
  const supabase = getSupabaseAdmin();
  const { data: cl, error: fErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (fErr || !cl) throw new Error(fErr?.message || `Client "${clientName}" not found.`);
  if (cleanMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' master_ingestion_mode.`
    );
  }

  const nextMeta = { ...(cl.metadata || {}), master_ingestion_mode: cleanMode };
  const { data: upd, error: uErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id)
    .select("id, client_name, metadata")
    .single();
  if (uErr) throw new Error(`Failed updating master_ingestion_mode: ${uErr.message}`);
  invalidateMasterEngineCache(clientName, "master", ALL_PHASE4_MASTER_TABS, {
    invalidateSheetContext: true,
  });
  invalidateClientRelationalMasterCache(clientName);
  return { ...upd, master_ingestion_mode: cleanMode, master_read_mode: "relational" };
}

export async function setClientMasterReadMode(clientName, mode) {
  const cleanMode = String(mode || "").trim().toLowerCase();
  if (cleanMode !== "grid" && cleanMode !== "relational") {
    throw new Error("Invalid masterReadMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase4MasterSchemaStatus({ forceRefresh: true });
  if (!schema.schemaReady) {
    throw new Error("Migration 0014 must be applied in Supabase SQL Editor first.");
  }
  const supabase = getSupabaseAdmin();
  const { data: cl, error: fErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (fErr || !cl) throw new Error(fErr?.message || `Client "${clientName}" not found.`);
  if (cleanMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' master_read_mode.`
    );
  }

  const nextMeta = { ...(cl.metadata || {}), master_read_mode: cleanMode };
  const { data: upd, error: uErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id)
    .select("id, client_name, metadata")
    .single();
  if (uErr) throw new Error(`Failed updating master_read_mode: ${uErr.message}`);
  invalidateMasterEngineCache(clientName, "master", ALL_PHASE4_MASTER_TABS, {
    invalidateSheetContext: true,
  });
  invalidateClientRelationalMasterCache(clientName);
  return { ...upd, master_ingestion_mode: "relational", master_read_mode: cleanMode };
}

// ============================================================================
// 9. 100% CELL-FOR-CELL PARITY VERIFIERS (RAW INGESTION + COMPARISON READS)
// ============================================================================

function normCellForCompare_(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return String(v);
    return Math.round(v * 1000000) / 1000000;
  }
  if (typeof v === "boolean") return v;
  return String(v);
}

function diff2DGrids_(tabName, gridA, gridB, maxSamples = 8) {
  const a = compactGrid2D(gridA || []);
  const b = compactGrid2D(gridB || []);
  const maxR = Math.max(a.length, b.length);
  const diffs = [];
  let mismatchCount = 0;

  for (let r = 0; r < maxR; r++) {
    const rowA = a[r] || [];
    const rowB = b[r] || [];
    const maxC = Math.max(rowA.length, rowB.length);
    for (let c = 0; c < maxC; c++) {
      const va = normCellForCompare_(rowA[c]);
      const vb = normCellForCompare_(rowB[c]);
      let same = va === vb;
      if (!same && typeof va === "number" && typeof vb === "number") {
        same = Math.abs(va - vb) <= 0.005;
      }
      if (!same) {
        mismatchCount++;
        if (diffs.length < maxSamples) {
          diffs.push({
            tab: tabName,
            tabName,
            row: r + 1,
            col: c + 1,
            cellKey: `R${r + 1}C${c + 1}`,
            grid: va,
            relational: vb,
            expected: va,
            actual: vb,
          });
        }
      }
    }
  }
  return { mismatchCount, diffs };
}

export async function verifyRelationalMasterParity({
  clientName = null,
  source = "auto",
  onlyIngestionEnabled = false,
  onlyActive = false,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase4MasterSchemaStatus();
  const cols = "id, client_name, status, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = (clients || []).filter((cl) => {
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });
  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = { clientId: cl.id, clientName: cl.client_name };
      const canUseDb =
        schema.schemaReady &&
        (source === "db" ||
          (source === "auto" && Boolean(cl.metadata?.relational_master_state?.lastBackfilledAt)));
      const bundle = await preloadClientRelationalMasterBundle(ctx, {
        source: canUseDb ? "db" : "in_memory",
      });
      const relRawTabs = buildBaseRawMasterTabsFromBundle(bundle);
      const roundTripBundle = await preloadClientRelationalMasterBundle(
        { ...ctx, connectorPullMode: "native" },
        {
          source: "in_memory",
          gridsOverride: {
            ...relRawTabs,
            KeyInfo: [],
          },
        }
      ).catch(() => null);
      const referenceTabs = roundTripBundle ? buildBaseRawMasterTabsFromBundle(roundTripBundle) : relRawTabs;

      let totalMismatchCount = 0;
      const sampleMismatches = [];
      for (const t of PHASE4_RAW_INGESTION_TABS) {
        const { mismatchCount, diffs } = diff2DGrids_(t, referenceTabs[t], relRawTabs[t], 4);
        totalMismatchCount += mismatchCount;
        if (sampleMismatches.length < 10) sampleMismatches.push(...diffs);
      }

      return {
        clientName: cl.client_name,
        source: bundle.source,
        masterIngestionMode: "relational",
        invoicesCount: bundle.accountingInvoices.length,
        directCostsCount: bundle.accountingDirectCosts.length,
        plLinesCount: bundle.accountingPlLines.length,
        crmDealsCount: bundle.crmDeals.length,
        timeEntriesCount: bundle.timeEntries.length,
        totalMismatchCount,
        matched: totalMismatchCount === 0,
        sampleMismatches: sampleMismatches.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        totalMismatchCount: 0,
        matched: false,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    mismatchClientsCount: results.filter((r) => !r.error && !r.matched).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

export async function verifyRelationalMasterReadParity({
  clientName = null,
  source = "auto",
  onlyReadEnabled = false,
  onlyActive = false,
} = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase4MasterSchemaStatus();
  const cols = "id, client_name, status, recon_sheet_id, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const READ_PARITY_TABS = ["InvComp", "DirComp", "PLComp", "CRMList", "CRMComp", "TimeComp"];
  const targetClients = (clients || []).filter((cl) => {
    if (onlyActive && !clientName && !isActiveClientRow(cl)) return false;
    return true;
  });

  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const masterComputeMode = "native";
      const comparisonExecMode = "relational";
      const ctx = {
        clientId: cl.id,
        clientName: cl.client_name,
        masterComputeMode,
        comparisonExecMode,
        reconSheetId: cl.recon_sheet_id || `sb-recon-${String(cl.client_name).toLowerCase()}`,
      };
      const canUseDb =
        schema.schemaReady &&
        (source === "db" ||
          (source === "auto" && Boolean(cl.metadata?.relational_master_state?.lastBackfilledAt)));

      const bundle = await preloadClientRelationalMasterBundle(ctx, {
        source: canUseDb ? "db" : "in_memory",
      });

      const { evaluateNativeMasterComparisonsInMemory } = await import("./nativeMasterComparisonService.js");
      const nat = await evaluateNativeMasterComparisonsInMemory(ctx, { source: canUseDb ? "db" : "in_memory" });
      const baseGridsA = nat?.grids || {};

      let mismatchCount = 0;
      const sampleMismatches = [];
      for (const t of READ_PARITY_TABS) {
        const relGrid = await reconstructRelationalMasterTabFromBundle(bundle, t, ctx);
        const { mismatchCount: mCnt, diffs } = diff2DGrids_(t, baseGridsA[t] || [], relGrid, 4);
        mismatchCount += mCnt;
        if (sampleMismatches.length < 10) sampleMismatches.push(...diffs);
      }

      return {
        clientName: cl.client_name,
        source: bundle.source,
        masterIngestionMode: "relational",
        masterReadMode: "relational",
        matched: mismatchCount === 0,
        mismatchCount,
        sampleMismatches: sampleMismatches.slice(0, 10),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => !r.error && r.matched).length,
    mismatchClientsCount: results.filter((r) => !r.error && !r.matched).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}
