/**
 * ============================================================================
 * PULSE SUPABASE BACKUP & SNAPSHOT ENGINE (services/supabaseBackupService.js)
 * Version: 1.00 — Cloud GZIP snapshots in Supabase Storage, local export/import,
 *                 granular per-client / per-workbook / per-tab restore, and
 *                 automated daily rolling backup sweeps with retention pruning
 * ============================================================================
 * Why Supabase Storage + GZIP:
 *   - Each client's full Master + Recon + Client workbook (~64–82 tabs, ~10.8 MB raw JSON)
 *     compresses by ~93% down to ~700 KB using GZIP.
 *   - Storing compressed snapshots in the private `pulse-backups` Supabase Storage bucket
 *     consumes 0 MB of the 500 MB Free-tier PostgreSQL database limit while using < 1%
 *     of the separate 1 GB Supabase Storage quota per client snapshot.
 */

import zlib from "zlib";
import { Readable } from "stream";
import { promisify } from "util";
import { createHash, randomUUID } from "crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { invalidateMasterEngineCache, yieldIfInteractiveTrafficActive_ } from "./masterEngineService.js";
import { getDriveClient, getServiceAccountPoolEmails } from "./sheetsClient.js";
import { escapeIlikeExact } from "../utils/helpers.js";
import { mutateSystemConfigJsonbWithLock } from "./systemConfigAtomicService.js";

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const MAX_ZLIB_OUTPUT_BYTES = 50 * 1024 * 1024;
const AUTO_SNAPSHOT_MAX_LOG_ROWS = 250;
const CONTROL_PLANE_CLIENT_NAME = "__CONTROL_PLANE__";
const PRUNABLE_AUTO_TRIGGER_TYPES = new Set([
  "daily_auto",
  "pre_restore",
  "auto_pre_write",
  "control_plane_auto",
]);
const DRIVE_FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,120}$/;

/**
 * Extracts and validates a Google Drive folder ID from either a full Drive folder URL
 * or a raw folder ID string. Empty string clears the setting.
 */
export function extractDriveFolderId(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return "";
  const urlMatch = raw.match(/\/folders\/([A-Za-z0-9_-]{10,120})/);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1];
  }
  const idParamMatch = raw.match(/[?&]id=([A-Za-z0-9_-]{10,120})/);
  if (idParamMatch && idParamMatch[1]) {
    return idParamMatch[1];
  }
  if (DRIVE_FOLDER_ID_RE.test(raw)) {
    return raw;
  }
  throw new Error("Invalid Google Drive folder URL or ID.");
}

function resolveEffectiveDriveVaultFolderId_(policy = null) {
  const candidate = String(policy?.driveVaultFolderId || process.env.BACKUP_DRIVE_VAULT_FOLDER_ID || "").trim();
  if (!candidate) return "";
  try {
    return extractDriveFolderId(candidate);
  } catch {
    return "";
  }
}

async function mirrorSnapshotToDriveVault_({ folderId, fileName, compressedBuffer, description = "" }) {
  if (!folderId || !compressedBuffer) return null;
  try {
    const drive = await getDriveClient({ pool: "background" }).catch(() => getDriveClient());
    if (!drive?.files?.create) {
      return { driveMirrorError: "Google Drive client unavailable." };
    }
    const res = await drive.files.create({
      supportsAllDrives: true,
      requestBody: {
        name: fileName,
        parents: [folderId],
        mimeType: "application/gzip",
        description: String(description || "").slice(0, 300),
      },
      media: {
        mimeType: "application/gzip",
        body: Readable.from(compressedBuffer),
      },
      fields: "id, name",
    });
    const driveFileId = String(res?.data?.id || "").trim();
    if (!driveFileId) {
      return { driveMirrorError: "Drive upload returned no file ID." };
    }
    return {
      driveFileId,
      driveMirroredAt: new Date().toISOString(),
    };
  } catch (err) {
    const msg = String(err?.message || err || "Unknown Drive mirror error").slice(0, 180);
    console.warn(`[supabaseBackupService] Off-site Drive mirror warning (${fileName}):`, msg);
    return { driveMirrorError: msg };
  }
}

async function deleteMirroredDriveSnapshot_(driveFileId) {
  const cleanId = String(driveFileId || "").trim();
  if (!cleanId) return;
  try {
    const drive = await getDriveClient({ pool: "background" }).catch(() => getDriveClient());
    if (typeof drive?.files?.update === "function") {
      try {
        await drive.files.update({
          fileId: cleanId,
          supportsAllDrives: true,
          requestBody: { trashed: true },
          fields: "id, trashed",
        });
        return;
      } catch (trashErr) {
        const trashStatus = trashErr?.code || trashErr?.status || trashErr?.response?.status;
        if (Number(trashStatus) === 404) return;
        if (typeof drive?.files?.delete !== "function") throw trashErr;
      }
    }
    if (!drive?.files?.delete) return;
    await drive.files.delete({
      fileId: cleanId,
      supportsAllDrives: true,
    });
  } catch (err) {
    const status = err?.code || err?.status || err?.response?.status;
    if (Number(status) === 404) return;
    console.warn(`[supabaseBackupService] Off-site Drive delete warning (${cleanId}):`, err?.message || err);
  }
}
const BACKUP_INDEX_LOCK_KEY = "pulse:lock:backup_index";
const RELEASE_BACKUP_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
let _backupIndexLocalQueue = Promise.resolve();

const ALLOWED_TENANT_KEY_INFO_FIELDS = [
  "fy_start_date",
  "revenue_or_income_mode",
  "direct_costs_mode",
  "accounting_tool",
  "crm_tool",
  "crm_drives",
  "primary_currency",
  "currency_symbol",
  "invoice_method",
  "contractor_categories",
  "passthrough_categories",
  "tracked_bank_accounts",
  "tracked_non_cash_accounts",
  "overhead_mappings",
  "product_lines",
  "lead_sources",
  "crm_field_mappings",
  "kpi_colour_rules",
  "tolerance_rules",
  "portal_feature_flags",
  "client_importrange_backup",
  "client_materialized_at",
  "corp_tax_deadline",
  "vat_quarters",
  "vat_payment_months",
  "vat_payment_scheme",
  "vat_rate",
  "tax_payment_method",
  "paye_cycle",
  "paye_quarterly_months",
  "use_gross_profit_method",
  "employment_allowance_eligible",
  "employment_allowance_amount",
  "cashflow_contractors_method",
  "personal_income_tax_managed",
  "hours_per_workday",
  "thousands_separator",
  "job_costing_style",
  "standard_charge_out_rate",
  "contractor_day_rate",
  "revenue_spread_method",
  "uneven_split",
  "no_end_date_retainer_months",
  "recharged_expenses_delivery_pct",
  "profit_share_pct",
  "profit_share_accrual",
  "profit_share_payment",
  "external_sheet_linking",
  "time_tool",
  "making_up_cos_pct",
  "start_month_pattern",
  "date_adjustment_rules",
  "payroll_tax_tables",
  "bank_account_details",
  "accounting_category_mappings",
  "chart_of_accounts",
  "pl_categories",
  "product_line_mappings",
  "standard_lead_sources",
  "lead_source_mappings",
  "crm_status_mappings",
  "crm_connection_config",
  "automation_config",
  "key_info_extra",
  "accounting_coa_categories",
  "connector_state",
  "sheet_fy_start_date",
  "fy_count",
  "extended_fy_meta",
  "expected_payment_date_mode",
  "ap_payment_run_config", "use_direct_contractor_costs", "use_direct_passthrough_costs", "job_costing_pct",
];

// Strict parent-before-child topological order so FK constraints always succeed
// on forward insert and reverse delete during Format v2 snapshot restore.
export const RELATIONAL_BACKUP_TABLES = Object.freeze([
  // Master domain (non-cross-domain-FK tables)
  { table: "sync_schedules", domain: "master" },
  { table: "client_setup_state", domain: "master" },
  { table: "accounting_invoices", domain: "master" },
  { table: "accounting_direct_costs", domain: "master" },
  { table: "accounting_pl_lines", domain: "master" },
  { table: "accounting_balance_sheet_snapshots", domain: "master", optionalTable: true },
  { table: "pulse_external_crm_rows", domain: "master", optionalTable: true },
  { table: "pulse_automation_logs", domain: "master" },
  { table: "pulse_execution_logs", domain: "master" },
  // Recon domain
  { table: "bank_recon_periods", domain: "recon" },
  { table: "bank_recon_items", domain: "recon" },
  { table: "pulse_bank_recon_rules", domain: "recon", optionalTable: true },
  { table: "pulse_bank_recon_item_splits", domain: "recon", optionalTable: true },
  { table: "pulse_bank_recon_breakdowns", domain: "recon", optionalTable: true },
  { table: "pulse_pl_adjustments", domain: "recon", optionalTable: true },
  { table: "bank_recon_learning_map", domain: "recon" },
  // Client domain (parent entities before child & cross-domain FK tables)
  { table: "pulse_retainer_series", domain: "client" },
  { table: "pulse_retainer_rate_tiers", domain: "client", optionalTable: true },
  { table: "pulse_jobs", domain: "client" },
  { table: "pulse_booking_adjustments", domain: "client", optionalTable: true },
  { table: "pulse_job_recognition_schedules", domain: "client", optionalTable: true },
  { table: "pulse_retainer_periods", domain: "client", optionalTable: true },
  { table: "pulse_job_invoices", domain: "client" },
  { table: "pulse_job_expenses", domain: "client" },
  { table: "pulse_job_period_recognitions", domain: "client", optionalTable: true },
  { table: "pulse_employees", domain: "client" },
  { table: "pulse_employee_terms", domain: "client", optionalTable: true },
  { table: "pulse_director_dividend_schedules", domain: "client", optionalTable: true },
  { table: "pulse_director_dividend_items", domain: "client", optionalTable: true },
  { table: "pulse_employee_bonuses", domain: "client", optionalTable: true },
  { table: "pulse_outgoing_items", domain: "client" },
  { table: "pulse_contractor_commitments", domain: "client", optionalTable: true },
  { table: "pulse_job_commissions", domain: "client", optionalTable: true },
  { table: "pulse_job_commission_instalments", domain: "client", optionalTable: true },
  { table: "pulse_commission_payee_aliases", domain: "client", optionalTable: true },
  { table: "pulse_contractor_entries", domain: "client" },
  { table: "pulse_direct_cost_allocations", domain: "client", optionalTable: true },
  { table: "pulse_payment_tranches", domain: "client", optionalTable: true },
  { table: "pulse_sheet_bridge_layout_map", domain: "client", optionalTable: true },
  { table: "pulse_sheet_bridge_baselines", domain: "client", optionalTable: true },
  // Master tables with nullable FKs into pulse_jobs / pulse_employees (must insert AFTER parents & delete BEFORE parents)
  { table: "crm_deals_raw", domain: "master" },
  { table: "time_entries_raw", domain: "master" },
  { table: "pulse_discrepancies", domain: "master", optionalTable: true },
  { table: "pulse_crm_overrides", domain: "master", optionalTable: true },
  { table: "pulse_nb_to_find", domain: "client" },
  { table: "pulse_vat_period_actuals", domain: "client", optionalTable: true },
  { table: "pulse_outgoing_period_transactions", domain: "client", optionalTable: true },
  { table: "pulse_budget_items", domain: "client" },
  { table: "pulse_employee_adjustments", domain: "client", optionalTable: true },
  { table: "pulse_tax_bills", domain: "client", optionalTable: true },
  { table: "pulse_tax_transfers", domain: "client", optionalTable: true },
  { table: "pulse_cash_adjustment_schedules", domain: "client", optionalTable: true },
  { table: "pulse_cash_adjustment_items", domain: "client", optionalTable: true },
  { table: "pulse_cashflow_snapshots", domain: "client", optionalTable: true },
  { table: "pulse_cash_adjustments", domain: "client" },
  { table: "pulse_cash_bank_balances", domain: "client" },
  { table: "pulse_job_monthly_rollups", domain: "client" },
  { table: "pulse_year0_lines", domain: "client" },
  { table: "pulse_financial_statements", domain: "client" },
  { table: "pulse_vat_schedules", domain: "client" },
  { table: "pulse_cashflow_lines", domain: "client" },
  { table: "pulse_metric_series", domain: "client", optionalTable: true },
  { table: "pulse_calc_dag_states", domain: "client", optionalTable: true },
  { table: "pulse_scenarios", domain: "client", optionalTable: true },
  { table: "pulse_cross_check_signoffs", domain: "client", optionalTable: true },
  { table: "pulse_ye_journal_treatments", domain: "client", optionalTable: true },
  { table: "pulse_alerts", domain: "client", optionalTable: true },
  { table: "pulse_ignored_accounting_items", domain: "client", optionalTable: true },
  { table: "pulse_matching_affinities", domain: "client", optionalTable: true },
  { table: "pulse_pipeline_snapshots", domain: "client", optionalTable: true },
  { table: "pulse_pipeline_snapshot_items", domain: "client", optionalTable: true },
  { table: "pulse_notes", domain: "client" },
  { table: "pulse_note_replies", domain: "client", keyedBy: "note_id" },
  { table: "eom_cycles_and_tasks", domain: "client", keyedBy: "client_name" },
  { table: "alert_memory", domain: "client", keyedBy: "client_name" },
  { table: "pma_tasks", domain: "client", keyedBy: "client_name" },
]);

const CONFIG_CLIENT_PK_TABLES = new Set([
  "pulse_sheet_bridge_baselines",
]);

function isMissingBackupTableErr_(err) {
  const msg = String(err?.message || err || "");
  const code = String(err?.code || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the table/i.test(msg)
  );
}

const CLIENT_NAME_BACKUP_TABLES = ["eom_cycles_and_tasks", "alert_memory", "pma_tasks"];

function sortChronologicalLogs_(table, rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return rows;
  const tsField = table === "pulse_automation_logs" ? "logged_at" : "executed_at";
  return [...rows].sort((a, b) => {
    const ta = a?.[tsField] ? Date.parse(a[tsField]) : 0;
    const tb = b?.[tsField] ? Date.parse(b[tsField]) : 0;
    if (ta !== tb) return ta - tb;
    const sa = Number(a?.sort_seq ?? 0);
    const sb = Number(b?.sort_seq ?? 0);
    if (sa !== sb) return sa - sb;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

async function fetchPaginatedEq_(sb, table, col, val, orderCol = "id", selectCols = "*") {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from(table)
      .select(selectCols)
      .eq(col, val)
      .order(orderCol, { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Snapshot read failed on ${table}: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

const CLIENT_DOMAIN_EQUIVALENT_TAB_COUNT = 12;

function computeRelationalClientTabCount_(tableCounts = {}) {
  const hasRelationalClientData = RELATIONAL_BACKUP_TABLES.some(
    (entry) => entry.domain === "client" && !entry.skipOnExport && Number(tableCounts?.[entry.table] || 0) > 0
  );
  if (hasRelationalClientData) return CLIENT_DOMAIN_EQUIVALENT_TAB_COUNT;
  const bpCount = Number(tableCounts?.pulse_client_tab_blueprints || 0);
  return bpCount > 0 ? bpCount : 0;
}

export async function collectClientRelationalSnapshotData(sb, clientRow, { maxLogRows = null } = {}) {
  const clientId = clientRow?.id;
  const clientName = String(clientRow?.client_name || "").trim();
  if (!sb || !clientId) {
    throw new Error("Client ID is required to collect relational snapshot data.");
  }

  const tables = Object.create(null);
  const tableCounts = Object.create(null);
  let totalRelationalRows = 0;

  const clientIdTables = RELATIONAL_BACKUP_TABLES.filter((t) => !t.keyedBy || t.keyedBy === "client_id");
  // Fetch 5 tables at a time with deterministic pagination (handles >1000 rows cleanly without timeouts)
  for (let i = 0; i < clientIdTables.length; i += 5) {
    const batch = clientIdTables.slice(i, i + 5);
    const results = await Promise.all(
      batch.map(async ({ table, optionalTable, skipOnExport }) => {
        if (skipOnExport) {
          return { table, rows: [], skippedOptional: true };
        }
        const orderCol = CONFIG_CLIENT_PK_TABLES.has(table) ? "client_id" : "id";
        try {
          let rows = await fetchPaginatedEq_(sb, table, "client_id", clientId, orderCol);
          if (table === "pulse_automation_logs" || table === "pulse_execution_logs") {
            rows = sortChronologicalLogs_(table, rows);
            if (Number.isInteger(maxLogRows) && maxLogRows > 0 && rows.length > maxLogRows) {
              rows = rows.slice(rows.length - maxLogRows);
            }
          }
          return { table, rows };
        } catch (readErr) {
          if (optionalTable && isMissingBackupTableErr_(readErr)) {
            return { table, rows: [], skippedOptional: true };
          }
          throw readErr;
        }
      })
    );
    for (const { table, rows } of results) {
      tables[table] = rows;
      tableCounts[table] = rows.length;
      totalRelationalRows += rows.length;
    }
  }

  // Child table: pulse_note_replies (keyed by note_id)
  const noteIds = (tables.pulse_notes || []).map((n) => n?.id).filter(Boolean);
  const replyRows = [];
  for (let i = 0; i < noteIds.length; i += 200) {
    const chunk = noteIds.slice(i, i + 200);
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from("pulse_note_replies")
        .select("*")
        .in("note_id", chunk)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`Snapshot read failed on pulse_note_replies: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      replyRows.push(...data);
      if (data.length < 1000) break;
    }
  }
  tables.pulse_note_replies = replyRows;
  tables.pulse_client_tab_blueprints = [];
  tableCounts.pulse_client_tab_blueprints = 0;
  tableCounts.pulse_note_replies = replyRows.length;
  totalRelationalRows += replyRows.length;

  // Client-name keyed workflow tables (eom_cycles_and_tasks, alert_memory, pma_tasks)
  for (const tbl of CLIENT_NAME_BACKUP_TABLES) {
    tables[tbl] = [];
    tableCounts[tbl] = 0;
  }
  if (clientName) {
    const extraResults = await Promise.all(
      CLIENT_NAME_BACKUP_TABLES.map(async (tbl) => ({
        table: tbl,
        rows: await fetchPaginatedEq_(sb, tbl, "client_name", clientName, "id"),
      }))
    );
    for (const { table, rows } of extraResults) {
      tables[table] = rows;
      tableCounts[table] = rows.length;
      totalRelationalRows += rows.length;
    }
  }

  return { tables, tableCounts, totalRelationalRows };
}

function normalizeClientKey_(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
}

async function withBackupIndexLock_(fn) {
  const runLocked = async () => {
    await ensureRedisConnected(1000).catch(() => { });
    const lockToken = randomUUID();
    let lockAcquired = false;
    if (redisClient?.isOpen) {
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          const res = await redisClient.set(BACKUP_INDEX_LOCK_KEY, lockToken, { NX: true, EX: 30 });
          if (res === "OK") {
            lockAcquired = true;
            break;
          }
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 75 + Math.floor(Math.random() * 50)));
      }
      if (!lockAcquired) {
        throw new Error("Backup index lock contention; please retry.");
      }
    }
    try {
      return await fn();
    } finally {
      if (lockAcquired && redisClient?.isOpen) {
        try {
          await redisClient.eval(RELEASE_BACKUP_LOCK_LUA, {
            keys: [BACKUP_INDEX_LOCK_KEY],
            arguments: [lockToken],
          });
        } catch {
          // TTL expiry covers cleanup if eval fails
        }
      }
    }
  };

  const next = _backupIndexLocalQueue.then(runLocked, runLocked);
  _backupIndexLocalQueue = next.catch(() => { });
  return next;
}

const BACKUP_BUCKET = "pulse-backups";
const BACKUP_INDEX_CONFIG_KEY = "supabase_client_backups_index";
const BACKUP_POLICY_CONFIG_KEY = "supabase_backup_policy";

const DEFAULT_BACKUP_POLICY = {
  autoDailyEnabled: true,
  retentionDays: 14,
  driveVaultFolderId: "",
  lastDailyBackupDate: null,
  lastDailyBackupAt: null,
  lastDailyBackupCount: 0,
};

let _bucketEnsured = false;

function sanitizeClientSlug_(clientName) {
  return (
    String(clientName || "client")
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "client"
  );
}

function getTodayUkDateStr_() {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch (_) {
    return new Date().toISOString().slice(0, 10);
  }
}

async function ensureBackupBucket_(sb) {
  if (_bucketEnsured) return;
  try {
    const { data: buckets } = await sb.storage.listBuckets();
    const exists = Array.isArray(buckets) && buckets.some((b) => b.name === BACKUP_BUCKET);
    if (!exists) {
      await sb.storage.createBucket(BACKUP_BUCKET, { public: false });
    }
    _bucketEnsured = true;
  } catch (err) {
    console.warn("[supabaseBackupService] ensureBackupBucket_ warning:", err.message);
  }
}

async function readBackupIndex_(sb) {
  const { data, error } = await sb
    .from("system_config")
    .select("value")
    .eq("key", BACKUP_INDEX_CONFIG_KEY)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed reading backup index: ${error.message}`);
  }
  const list = data?.value?.snapshots;
  return Array.isArray(list) ? list : [];
}

async function writeBackupIndex_(sb, snapshots, updatedBy = "System") {
  const { error } = await sb.from("system_config").upsert({
    key: BACKUP_INDEX_CONFIG_KEY,
    value: {
      snapshots,
      updatedAt: new Date().toISOString(),
    },
    description: "Catalogue of compressed client workbook snapshots stored in the pulse-backups bucket",
    updated_by: updatedBy,
  });
  if (error) {
    throw new Error(`Failed updating backup index: ${error.message}`);
  }
}

export async function getBackupPolicy(sbOverride = null) {
  const sb = sbOverride || getSupabaseAdmin();
  if (!sb) return { ...DEFAULT_BACKUP_POLICY };
  const { data, error } = await sb
    .from("system_config")
    .select("value")
    .eq("key", BACKUP_POLICY_CONFIG_KEY)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed reading backup policy: ${error.message}`);
  }
  return {
    ...DEFAULT_BACKUP_POLICY,
    ...(data?.value || {}),
  };
}

export async function updateBackupPolicy(patch = {}, updatedBy = "Admin") {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");
  const current = await getBackupPolicy(sb);
  const res = await mutateSystemConfigJsonbWithLock({
    supabase: sb,
    key: BACKUP_POLICY_CONFIG_KEY,
    description: "Automated daily Supabase client workbook snapshot policy and retention settings",
    updatedBy,
    mutatorFn: (prev) => {
      const base = prev && typeof prev === "object" ? { ...current, ...prev } : { ...current };
      return {
        ...base,
        ...(patch.autoDailyEnabled !== undefined ? { autoDailyEnabled: Boolean(patch.autoDailyEnabled) } : {}),
        ...(patch.retentionDays !== undefined
          ? { retentionDays: Math.max(1, Math.min(90, Number(patch.retentionDays) || 14)) }
          : {}),
        ...(patch.driveVaultFolderId !== undefined
          ? { driveVaultFolderId: extractDriveFolderId(patch.driveVaultFolderId) }
          : {}),
        ...(patch.lastDailyBackupDate !== undefined ? { lastDailyBackupDate: patch.lastDailyBackupDate } : {}),
        ...(patch.lastDailyBackupAt !== undefined ? { lastDailyBackupAt: patch.lastDailyBackupAt } : {}),
        ...(patch.lastDailyBackupCount !== undefined ? { lastDailyBackupCount: patch.lastDailyBackupCount } : {}),
      };
    },
  });
  if (!res?.ok) {
    throw new Error(`Failed updating backup policy: ${res?.error?.message || "unknown error"}`);
  }
  return res.value;
}

/**
 * Lists snapshots (optionally filtered to a single client) plus global storage usage and policy.
 */
export async function listClientSnapshots({ clientName = null } = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  const [allSnapshots, policy] = await Promise.all([readBackupIndex_(sb), getBackupPolicy(sb)]);

  const sorted = [...allSnapshots].sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  );

  const cleanTarget = clientName ? String(clientName).trim().toUpperCase() : null;
  const filtered = cleanTarget
    ? sorted.filter((s) => String(s.clientName || "").trim().toUpperCase() === cleanTarget)
    : sorted;

  const totalCompressedBytes = sorted.reduce((acc, s) => acc + (Number(s.compressedBytes) || 0), 0);
  const totalRawBytes = sorted.reduce((acc, s) => acc + (Number(s.rawBytes) || 0), 0);
  const poolEmails = getServiceAccountPoolEmails?.() || [];
  const serviceAccountEmail =
    poolEmails[0] || String(process.env.SERVICE_ACCOUNT_EMAIL || "").trim();

  return {
    snapshots: filtered,
    allSnapshotsCount: sorted.length,
    clientSnapshotsCount: filtered.length,
    totalCompressedBytes,
    totalRawBytes,
    policy,
    serviceAccountEmail,
    driveVaultConfigured: Boolean(resolveEffectiveDriveVaultFolderId_(policy)),
  };
}

/**
 * Captures a full snapshot of a client's Supabase workbooks (`master`, `recon`, `client`)
 * and `client_master_config`, compresses it with GZIP, and stores it in `pulse-backups`.
 * @param {{ clientName?: string, triggerType?: string, label?: string, createdBy?: string }} [opts]
 */
export async function createClientSnapshot({
  clientName = undefined,
  triggerType = "manual",
  label = "",
  createdBy = "Admin",
} = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  const cleanClient = String(clientName || "").trim();
  if (!cleanClient) throw new Error("clientName is required to create a snapshot.");

  await ensureBackupBucket_(sb);

  const clientResp = await sb
    .from("clients")
    .select("id, client_name, normalized_key, status, metadata")
    .ilike("client_name", escapeIlikeExact(cleanClient))
    .maybeSingle();
  const [{ data: clientRow }, { data: keyInfoRow }] = [
    clientResp,
    await sb
      .from("tenant_key_info")
      .select("*")
      .ilike("client_name", escapeIlikeExact(cleanClient))
      .maybeSingle(),
  ];

  const canonicalName = clientRow?.client_name || keyInfoRow?.client_name || cleanClient;
  const isNativeClient = Boolean(clientRow?.id);

  const nowIso = new Date().toISOString();
  const snapshotId = `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const slug = sanitizeClientSlug_(canonicalName);
  const safeTs = nowIso.replace(/[:.]/g, "-");
  const storagePath = `snapshots/${slug}/${safeTs}_${snapshotId}.json.gz`;

  if (!clientRow?.id) {
    throw new Error(`Client "${canonicalName}" not found in clients registry.`);
  }

  const isAutoLeanSnapshot = triggerType === "daily_auto" || triggerType === "auto_pre_write";
  const relData = await collectClientRelationalSnapshotData(sb, clientRow, {
    maxLogRows: isAutoLeanSnapshot ? AUTO_SNAPSHOT_MAX_LOG_ROWS : null,
  });
  const snapshotPayload = {
    formatVersion: 2,
    snapshotId,
    clientName: canonicalName,
    clientId: clientRow.id,
    createdAt: nowIso,
    createdBy,
    triggerType,
    label: String(label || "").trim(),
    config: keyInfoRow || null,
    tables: relData.tables,
    tableCounts: relData.tableCounts,
    totalRelationalRows: relData.totalRelationalRows,
    tabs: [],
  };
  const metaExtras = {
    formatVersion: 2,
    totalRelationalRows: relData.totalRelationalRows,
    tableCounts: relData.tableCounts,
    masterTabCount: 0,
    reconTabCount: relData.tableCounts.bank_recon_periods || 0,
    clientTabCount: computeRelationalClientTabCount_(relData.tableCounts),
    tabsByRole: { master: [], recon: [], client: [] },
  };

  const rawBuffer = Buffer.from(JSON.stringify(snapshotPayload), "utf8");
  const compressedBuffer = await gzipAsync(rawBuffer, { level: zlib.constants.Z_BEST_SPEED });

  const { error: uploadErr } = await sb.storage
    .from(BACKUP_BUCKET)
    .upload(storagePath, compressedBuffer, {
      contentType: "application/gzip",
      upsert: true,
    });

  if (uploadErr) {
    throw new Error(`Could not upload snapshot to Supabase Storage: ${uploadErr.message}`);
  }

  let driveMirrorMeta = null;
  const policy = await getBackupPolicy(sb).catch(() => DEFAULT_BACKUP_POLICY);
  const vaultFolderId = resolveEffectiveDriveVaultFolderId_(policy);
  if (vaultFolderId && (triggerType === "daily_auto" || triggerType === "manual")) {
    driveMirrorMeta = await mirrorSnapshotToDriveVault_({
      folderId: vaultFolderId,
      fileName: `${slug}__${safeTs}_${snapshotId}.json.gz`,
      compressedBuffer,
      description: `Pulse client backup (${canonicalName}, ${triggerType})`,
    });
  }

  const entry = {
    id: snapshotId,
    clientName: canonicalName,
    storagePath,
    createdAt: nowIso,
    createdBy,
    triggerType,
    label: String(label || "").trim(),
    ...metaExtras,
    rawBytes: rawBuffer.length,
    compressedBytes: compressedBuffer.length,
    ...(driveMirrorMeta || {}),
  };

  await withBackupIndexLock_(async () => {
    const currentIndex = await readBackupIndex_(sb);
    const nextIndex = [entry, ...currentIndex.filter((s) => s.id !== snapshotId)];
    await writeBackupIndex_(sb, nextIndex, createdBy);
  });

  return entry;
}

/**
 * Downloads the raw GZIP buffer (as base64) for a stored snapshot so it can be
 * transferred over Vercel serverless functions (<1 MB) without hitting the 4.5 MB limit.
 */
const SAFE_BACKUP_STORAGE_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{2,240}\.json\.gz$/;

function assertSafeBackupStoragePath_(storagePath) {
  const s = String(storagePath || "").trim();
  if (!s || s.includes("..") || s.startsWith("/") || !SAFE_BACKUP_STORAGE_PATH_RE.test(s)) {
    throw new Error("Invalid snapshot storage path.");
  }
  return s;
}

export async function getSnapshotCompressedBase64ById(snapshotId) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  const index = await readBackupIndex_(sb);
  const entry = index.find((s) => s.id === snapshotId);
  if (!entry) {
    throw new Error(`Snapshot "${snapshotId}" not found in backup catalogue.`);
  }

  const safePath = assertSafeBackupStoragePath_(entry.storagePath);
  const { data: blob, error: dlErr } = await sb.storage.from(BACKUP_BUCKET).download(safePath);
  if (dlErr || !blob) {
    throw new Error(`Could not download snapshot file (${entry.storagePath}): ${dlErr?.message || "Missing file"}`);
  }

  const compressedBuf = Buffer.from(await blob.arrayBuffer());
  return {
    entry,
    compressedBase64: compressedBuf.toString("base64"),
  };
}

/**
 * Downloads and decompresses a stored snapshot payload from `pulse-backups`.
 */
export async function getSnapshotPayloadById(snapshotId) {
  const { entry, compressedBase64 } = await getSnapshotCompressedBase64ById(snapshotId);
  const compressedBuf = Buffer.from(compressedBase64, "base64");
  const rawBuf = await gunzipAsync(compressedBuf, { maxOutputLength: MAX_ZLIB_OUTPUT_BYTES });
  const rawJson = rawBuf.toString("utf8");
  const payload = JSON.parse(rawJson);

  return { entry, payload };
}

/**
 * Captures a global control-plane snapshot (`clients`, `users`, encrypted `tenant_integrations`,
 * and `system_config` excluding the backup catalogue itself) for disaster recovery.
 */
export async function createControlPlaneSnapshot({
  triggerType = "control_plane_auto",
  label = "",
  createdBy = "System",
} = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  await ensureBackupBucket_(sb);

  const fetchAllOrdered = async (table, orderCol = "id") => {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from(table)
        .select("*")
        .order(orderCol, { ascending: true })
        .range(from, from + 999);
      if (error) throw new Error(`Control-plane snapshot read failed on ${table}: ${error.message}`);
      if (!Array.isArray(data) || data.length === 0) break;
      rows.push(...data);
      if (data.length < 1000) break;
    }
    return rows;
  };

  const [clientsRows, usersRows, integrationsRows, sysConfigRows] = await Promise.all([
    fetchAllOrdered("clients", "id"),
    fetchAllOrdered("users", "id"),
    fetchAllOrdered("tenant_integrations", "id"),
    fetchAllOrdered("system_config", "key"),
  ]);

  const filteredSysConfig = sysConfigRows.filter((r) => r?.key !== BACKUP_INDEX_CONFIG_KEY);
  const nowIso = new Date().toISOString();
  const snapshotId = `cp_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const safeTs = nowIso.replace(/[:.]/g, "-");
  const storagePath = `snapshots/__control_plane__/${safeTs}_${snapshotId}.json.gz`;

  const tableCounts = {
    clients: clientsRows.length,
    users: usersRows.length,
    tenant_integrations: integrationsRows.length,
    system_config: filteredSysConfig.length,
  };
  const totalRelationalRows = Object.values(tableCounts).reduce((a, b) => a + b, 0);

  const snapshotPayload = {
    formatVersion: 2,
    snapshotKind: "control_plane",
    snapshotId,
    clientName: CONTROL_PLANE_CLIENT_NAME,
    createdAt: nowIso,
    createdBy,
    triggerType,
    label: String(label || `Global control-plane backup (${getTodayUkDateStr_()})`).trim(),
    controlPlaneTables: {
      clients: clientsRows,
      users: usersRows,
      tenant_integrations: integrationsRows,
      system_config: filteredSysConfig,
    },
    tableCounts,
    totalRelationalRows,
    tabs: [],
  };

  const rawBuffer = Buffer.from(JSON.stringify(snapshotPayload), "utf8");
  const compressedBuffer = await gzipAsync(rawBuffer, { level: zlib.constants.Z_BEST_SPEED });

  const { error: uploadErr } = await sb.storage
    .from(BACKUP_BUCKET)
    .upload(storagePath, compressedBuffer, {
      contentType: "application/gzip",
      upsert: true,
    });
  if (uploadErr) {
    throw new Error(`Could not upload control-plane snapshot: ${uploadErr.message}`);
  }

  let driveMirrorMeta = null;
  const policy = await getBackupPolicy(sb).catch(() => DEFAULT_BACKUP_POLICY);
  const vaultFolderId = resolveEffectiveDriveVaultFolderId_(policy);
  if (vaultFolderId) {
    driveMirrorMeta = await mirrorSnapshotToDriveVault_({
      folderId: vaultFolderId,
      fileName: `control-plane__${safeTs}_${snapshotId}.json.gz`,
      compressedBuffer,
      description: `Pulse global control-plane backup (${triggerType})`,
    });
  }

  const entry = {
    id: snapshotId,
    clientName: CONTROL_PLANE_CLIENT_NAME,
    snapshotKind: "control_plane",
    storagePath,
    createdAt: nowIso,
    createdBy,
    triggerType,
    label: snapshotPayload.label,
    formatVersion: 2,
    totalRelationalRows,
    tableCounts,
    masterTabCount: 0,
    reconTabCount: 0,
    clientTabCount: 0,
    tabsByRole: { master: [], recon: [], client: [] },
    rawBytes: rawBuffer.length,
    compressedBytes: compressedBuffer.length,
    ...(driveMirrorMeta || {}),
  };

  await withBackupIndexLock_(async () => {
    const currentIndex = await readBackupIndex_(sb);
    const nextIndex = [entry, ...currentIndex.filter((s) => s.id !== snapshotId)];
    await writeBackupIndex_(sb, nextIndex, createdBy);
  });

  return entry;
}

/**
 * Imports a locally exported snapshot (sent as GZIP base64 or JSON object) into the
 * `pulse-backups` cloud bucket so it appears in the client's snapshot list.
 */
export async function importLocalSnapshotToCloud({
  uploadedCompressedBase64 = null,
  uploadedPayload = null,
  clientNameOverride = null,
  labelOverride = "",
  importedBy = "Admin",
} = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");
  await ensureBackupBucket_(sb);

  let payload = uploadedPayload;
  if (!payload && uploadedCompressedBase64) {
    const buf = Buffer.from(uploadedCompressedBase64, "base64");
    const rawStr =
      buf[0] === 0x1f && buf[1] === 0x8b
        ? (await gunzipAsync(buf, { maxOutputLength: MAX_ZLIB_OUTPUT_BYTES })).toString("utf8")
        : buf.toString("utf8");
    payload = JSON.parse(rawStr);
  }

  if (!payload || (payload.formatVersion !== 2 && !Array.isArray(payload.tabs))) {
    throw new Error("Invalid snapshot file: missing tabs array or formatVersion 2 tables.");
  }

  const canonicalName = String(clientNameOverride || payload.clientName || "").trim();
  if (!canonicalName) {
    throw new Error("Snapshot file does not contain a clientName.");
  }

  const nowIso = new Date().toISOString();
  const snapshotId = `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const slug = sanitizeClientSlug_(canonicalName);
  const safeTs = nowIso.replace(/[:.]/g, "-");
  const storagePath = `snapshots/${slug}/${safeTs}_${snapshotId}.json.gz`;

  const DISALLOWED_TAB_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const tabsByRole = { master: [], recon: [], client: [] };
  let normalizedPayload = null;
  let extraMeta = {};

  if (payload.formatVersion === 2 && payload.tables && typeof payload.tables === "object") {
    const MAX_FORMAT_V2_ROWS = 150000;
    const safeTables = Object.create(null);
    const safeCounts = Object.create(null);
    let totalRows = 0;
    for (const { table } of RELATIONAL_BACKUP_TABLES) {
      if (DISALLOWED_TAB_KEYS.has(table)) continue;
      const arr = Array.isArray(payload.tables[table]) ? payload.tables[table] : [];
      safeTables[table] = arr;
      safeCounts[table] = arr.length;
      totalRows += arr.length;
    }
    for (const legacyTbl of ["pulse_master_sync_configs", "pulse_financial_configs", "pulse_recon_configs"]) {
      const legacyArr = payload.tables[legacyTbl];
      if (Array.isArray(legacyArr) && legacyArr.length > 0) {
        safeTables[legacyTbl] = legacyArr;
        safeCounts[legacyTbl] = legacyArr.length;
        totalRows += legacyArr.length;
      }
    }
    if (totalRows > MAX_FORMAT_V2_ROWS) {
      throw new Error(`Invalid snapshot file: total rows (${totalRows}) exceed maximum limit (${MAX_FORMAT_V2_ROWS}).`);
    }
    normalizedPayload = {
      ...payload,
      formatVersion: 2,
      snapshotId,
      clientName: canonicalName,
      tables: safeTables,
      tableCounts: safeCounts,
      totalRelationalRows: totalRows,
      tabs: [],
      importedAt: nowIso,
      importedBy,
    };
    extraMeta = {
      formatVersion: 2,
      totalRelationalRows: totalRows,
      tableCounts: safeCounts,
      masterTabCount: 0,
      reconTabCount: safeCounts.bank_recon_periods || 0,
      clientTabCount: computeRelationalClientTabCount_(safeCounts),
    };
  } else {
    const MAX_SNAPSHOT_ROWS = 50000;
    const MAX_SNAPSHOT_COLS = 600;
    for (const t of payload.tabs) {
      if (!t || typeof t !== "object") {
        throw new Error("Invalid snapshot file: each tab entry must be an object.");
      }
      const tabName = t.tab_name;
      if (
        typeof tabName !== "string" ||
        tabName.length < 1 ||
        tabName.length > 100 ||
        DISALLOWED_TAB_KEYS.has(tabName) ||
        /[\x00-\x1f\x7f]/.test(tabName)
      ) {
        throw new Error("Invalid snapshot file: invalid tab_name.");
      }
      const valuesGrid = Array.isArray(t.values_grid) ? t.values_grid : [];
      if (valuesGrid.length > MAX_SNAPSHOT_ROWS) {
        throw new Error(`Invalid snapshot file: tab "${tabName}" exceeds ${MAX_SNAPSHOT_ROWS} rows.`);
      }
      for (const row of valuesGrid) {
        if (Array.isArray(row) && row.length > MAX_SNAPSHOT_COLS) {
          throw new Error(`Invalid snapshot file: tab "${tabName}" exceeds ${MAX_SNAPSHOT_COLS} columns.`);
        }
      }
      if (tabsByRole[t.sheet_role]) {
        tabsByRole[t.sheet_role].push(tabName);
      }
    }

    normalizedPayload = {
      ...payload,
      formatVersion: 1,
      snapshotId,
      clientName: canonicalName,
      importedAt: nowIso,
      importedBy,
    };
    extraMeta = {
      formatVersion: 1,
      masterTabCount: tabsByRole.master.length,
      reconTabCount: tabsByRole.recon.length,
      clientTabCount: tabsByRole.client.length,
    };
  }

  const rawBuffer = Buffer.from(JSON.stringify(normalizedPayload), "utf8");
  const compressedBuffer = await gzipAsync(rawBuffer, { level: zlib.constants.Z_BEST_SPEED });

  const { error: uploadErr } = await sb.storage
    .from(BACKUP_BUCKET)
    .upload(storagePath, compressedBuffer, {
      contentType: "application/gzip",
      upsert: true,
    });

  if (uploadErr) {
    throw new Error(`Could not upload imported snapshot to Supabase Storage: ${uploadErr.message}`);
  }

  const origDate = payload.createdAt ? new Date(payload.createdAt).toLocaleString("en-GB") : "local file";
  const entry = {
    id: snapshotId,
    clientName: canonicalName,
    storagePath,
    createdAt: nowIso,
    createdBy: importedBy,
    triggerType: "uploaded",
    label: String(labelOverride || payload.label || `Imported from ${origDate}`).trim(),
    ...extraMeta,
    tabsByRole,
    rawBytes: rawBuffer.length,
    compressedBytes: compressedBuffer.length,
  };

  await withBackupIndexLock_(async () => {
    const currentIndex = await readBackupIndex_(sb);
    const nextIndex = [entry, ...currentIndex.filter((s) => s.id !== snapshotId)];
    await writeBackupIndex_(sb, nextIndex, importedBy);
  });

  return entry;
}

/**
 * Restores a snapshot payload (either from a cloud `snapshotId` or an uploaded `payload` object)
 * back into `master_sheet_grids` for the client.
 *
 * Supports granular scope:
 *   - `scope = "all"`         -> Restores all tabs (`master`, `recon`, and `client`)
 *   - `scope = "client"`      -> Restores only Client Portal (`sheet_role === "client"`) tabs
 *   - `scope = "master_recon"`-> Restores only Master & Recon (`sheet_role === "master" | "recon"`) tabs
 *   - `scope = "single_tab"`  -> Restores only `targetRole` + `targetTabName` (e.g. `client` + `Confirmed`)
 */
export async function restoreClientSnapshot({
  snapshotId = null,
  uploadedPayload = null,
  clientNameOverride = null,
  scope = "all",
  targetRole = null,
  targetTabName = null,
  createPreRestoreBackup = true,
  restoredBy = "Admin",
  skipSheetBridgeSync = false,
} = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  let payload = uploadedPayload;
  let sourceEntry = null;

  if (!payload) {
    if (!snapshotId) throw new Error("Either snapshotId or uploadedPayload is required to restore.");
    const loaded = await getSnapshotPayloadById(snapshotId);
    sourceEntry = loaded.entry;
    payload = loaded.payload;
  }

  if (!payload || (payload.formatVersion !== 2 && !Array.isArray(payload.tabs))) {
    throw new Error("Invalid snapshot format: missing tabs array or formatVersion 2 tables.");
  }
  if (payload.snapshotKind === "control_plane" || sourceEntry?.snapshotKind === "control_plane") {
    throw new Error(
      "Control-plane snapshots contain global registry/user/integration tables and must be exported/restored manually rather than via per-client workbook restore."
    );
  }

  const targetClientName = String(clientNameOverride || payload.clientName || "").trim();
  if (!targetClientName) {
    throw new Error("Snapshot does not specify a target clientName.");
  }

  const { data: cfgRow } = await sb
    .from("clients")
    .select("id, client_name, client_sheet_id, master_sheet_id, metadata")
    .ilike("client_name", escapeIlikeExact(targetClientName))
    .maybeSingle();

  const canonicalClient = cfgRow?.client_name || targetClientName;
  const clientId = cfgRow?.id || payload.clientId || null;

  if (payload.formatVersion !== 2 || !payload.tables || typeof payload.tables !== "object") {
    throw new Error(
      `Cannot restore legacy Format v1 grid snapshot onto "${canonicalClient}" because grid storage is retired. Restore a Format v2 relational snapshot instead.`
    );
  }
    if (!clientId) {
      throw new Error(`Cannot restore Format v2 snapshot for "${canonicalClient}" without a valid client_id.`);
    }
    if (scope === "single_tab") {
      throw new Error("Single-tab restore is only supported for legacy grid snapshots; use 'all', 'client', or 'master_recon' for Format v2 relational snapshots.");
    }

    const allowedDomains =
      scope === "client"
        ? new Set(["client"])
        : scope === "master_recon"
          ? new Set(["master", "recon"])
          : new Set(["master", "recon", "client"]);

    const isSameClientTarget = Boolean(
      payload.clientName && normalizeClientKey_(payload.clientName) === normalizeClientKey_(canonicalClient)
    );
    const hasMatchingClientId = Boolean(payload.clientId && payload.clientId === clientId);
    const shouldRemapUuids = !(isSameClientTarget && hasMatchingClientId);
    const hasNotesInSnapshot = Array.isArray(payload.tables.pulse_notes);
    const targetTables = RELATIONAL_BACKUP_TABLES.filter(
      (t) => (!t.keyedBy || t.keyedBy === "client_id") && allowedDomains.has(t.domain)
    );

    let preRestoreSnapshot = null;
    if (createPreRestoreBackup) {
      try {
        preRestoreSnapshot = await createClientSnapshot({
          clientName: canonicalClient,
          triggerType: "pre_restore",
          label: `Auto-saved before restoring ${scope} (v2) from ${(payload.createdAt || "").slice(0, 16).replace("T", " ")}`,
          createdBy: restoredBy,
        });
      } catch (preErr) {
        throw new Error(
          `Restore aborted: could not create pre-restore safety snapshot for ${canonicalClient}: ${preErr?.message || preErr}`
        );
      }
      if (!preRestoreSnapshot?.id) {
        throw new Error(`Restore aborted: pre-restore safety snapshot returned no ID for ${canonicalClient}.`);
      }
    }

    // Pre-v2.350 compatibility: snapshot live pulse_notes FKs before parent deletes if snapshot lacks pulse_notes
    let preservedNotesFks = [];
    if (allowedDomains.has("client") && !hasNotesInSnapshot) {
      preservedNotesFks = await fetchPaginatedEq_(sb, "pulse_notes", "client_id", clientId, "id").catch(() => []);
    }

    // Partial-scope restores (`scope = "client"` or `"master_recon"`): snapshot cross-domain FKs held on the surviving side before parent DELETE sets them NULL via ON DELETE SET NULL
    let preservedCrmDealsJobFks = [];
    let preservedCrmOverridesJobFks = [];
    let preservedTimeEntriesEmpFks = [];
    let preservedDiscrepanciesClientFks = [];
    let preservedJobInvAccFks = [];
    let preservedJobExpDcFks = [];
    let preservedContractorDcFks = [];
    if (allowedDomains.has("client") && !allowedDomains.has("master")) {
      const [crmSnap, crmOvrSnap, timeSnap, discSnap] = await Promise.all([
        fetchPaginatedEq_(sb, "crm_deals_raw", "client_id", clientId, "id", "id, matched_job_id").catch(() => []),
        fetchPaginatedEq_(sb, "pulse_crm_overrides", "client_id", clientId, "id", "id, job_id").catch(() => []),
        fetchPaginatedEq_(sb, "time_entries_raw", "client_id", clientId, "id", "id, employee_id").catch(() => []),
        fetchPaginatedEq_(
          sb,
          "pulse_discrepancies",
          "client_id",
          clientId,
          "id",
          "id, job_id, job_invoice_id, job_expense_id, outgoing_item_id, contractor_entry_id, retainer_period_id"
        ).catch(() => []),
      ]);
      preservedCrmDealsJobFks = crmSnap.filter((r) => Boolean(r.matched_job_id));
      preservedCrmOverridesJobFks = crmOvrSnap.filter((r) => Boolean(r.job_id));
      preservedTimeEntriesEmpFks = timeSnap.filter((r) => Boolean(r.employee_id));
      preservedDiscrepanciesClientFks = discSnap.filter(
        (r) =>
          Boolean(
            r.job_id ||
              r.job_invoice_id ||
              r.job_expense_id ||
              r.outgoing_item_id ||
              r.contractor_entry_id ||
              r.retainer_period_id
          )
      );
    }
    let preservedDirectCostAllocs = [];
    if (allowedDomains.has("master") && !allowedDomains.has("client")) {
      const [jiSnap, jeSnap, ceSnap, allocSnap] = await Promise.all([
        fetchPaginatedEq_(sb, "pulse_job_invoices", "client_id", clientId, "id", "id, accounting_invoice_id").catch(() => []),
        fetchPaginatedEq_(sb, "pulse_job_expenses", "client_id", clientId, "id", "id, accounting_direct_cost_id").catch(() => []),
        fetchPaginatedEq_(sb, "pulse_contractor_entries", "client_id", clientId, "id", "id, accounting_direct_cost_id").catch(() => []),
        fetchPaginatedEq_(sb, "pulse_direct_cost_allocations", "client_id", clientId, "id", "*").catch(() => []),
      ]);
      preservedJobInvAccFks = jiSnap.filter((r) => Boolean(r.accounting_invoice_id));
      preservedJobExpDcFks = jeSnap.filter((r) => Boolean(r.accounting_direct_cost_id));
      preservedContractorDcFks = ceSnap.filter((r) => Boolean(r.accounting_direct_cost_id));
      preservedDirectCostAllocs = Array.isArray(allocSnap) ? allocSnap : [];
    }

    // 1. Delete existing rows in reverse topological order (wrapped with automatic pre-restore rollback)
    let restoredRowsCount = 0;
    try {
    if (allowedDomains.has("client")) {
      if (hasNotesInSnapshot) {
        const existingNotes = await fetchPaginatedEq_(sb, "pulse_notes", "client_id", clientId, "id").catch(() => []);
        const oldNoteIds = existingNotes.map((n) => n?.id).filter(Boolean);
        for (let i = 0; i < oldNoteIds.length; i += 200) {
          const { error: repDelErr } = await sb
            .from("pulse_note_replies")
            .delete()
            .in("note_id", oldNoteIds.slice(i, i + 200));
          if (repDelErr) throw new Error(`Format v2 restore delete failed on pulse_note_replies: ${repDelErr.message}`);
        }
      }
      for (const tbl of CLIENT_NAME_BACKUP_TABLES) {
        if (!Array.isArray(payload.tables[tbl])) continue;
        const { error: cnDelErr } = await sb.from(tbl).delete().eq("client_name", canonicalClient);
        if (cnDelErr) throw new Error(`Format v2 restore delete failed on ${tbl}: ${cnDelErr.message}`);
      }
    }

    for (const { table, optionalTable } of [...targetTables].reverse()) {
      if (table === "pulse_notes" && !hasNotesInSnapshot) continue;
      const { error: delErr } = await sb.from(table).delete().eq("client_id", clientId);
      if (delErr) {
        if (optionalTable && isMissingBackupTableErr_(delErr)) continue;
        throw new Error(`Format v2 restore delete failed on ${table}: ${delErr.message}`);
      }
    }

    // Cross-client UUID remap table so importing Client A onto Client B never collides on PKs
    const uuidRemap = new Map();
    const fkCols = [
      "parent_job_id",
      "retainer_series_id",
      "retainer_period_id",
      "job_id",
      "secondary_job_id",
      "matched_job_id",
      "job_invoice_id",
      "job_expense_id",
      "employee_id",
      "outgoing_item_id",
      "budget_item_id",
      "contractor_entry_id",
      "commitment_id",
      "rate_tier_id",
      "schedule_id",
      "bank_recon_item_id",
      "commission_id",
      "commission_instalment_id",
      "snapshot_id",
      "alert_id",
      "note_id",
      "period_id",
      "accounting_invoice_id",
      "accounting_direct_cost_id",
      "crm_deal_id",
      "parent_entity_id",
      "matched_entity_id",
      "target_job_id",
      "target_retainer_series_id",
      "target_outgoing_item_id",
    ];
    if (shouldRemapUuids) {
      for (const { table } of targetTables) {
        for (const row of Array.isArray(payload.tables[table]) ? payload.tables[table] : []) {
          if (row?.id) uuidRemap.set(row.id, randomUUID());
        }
      }
      for (const tbl of ["pulse_note_replies", ...CLIENT_NAME_BACKUP_TABLES]) {
        for (const row of Array.isArray(payload.tables[tbl]) ? payload.tables[tbl] : []) {
          if (row?.id) uuidRemap.set(row.id, randomUUID());
        }
      }
    }

    // For partial-scope restores (e.g. scope = "client" or "master_recon"), validate cross-domain nullable FKs against live surviving parent IDs
    const liveCrossDomainIds = {
      pulse_jobs: null,
      pulse_employees: null,
      accounting_invoices: null,
      accounting_direct_costs: null,
    };
    if (!allowedDomains.has("client")) {
      const [jobsLive, empLive] = await Promise.all([
        fetchPaginatedEq_(sb, "pulse_jobs", "client_id", clientId, "id").catch(() => []),
        fetchPaginatedEq_(sb, "pulse_employees", "client_id", clientId, "id").catch(() => []),
      ]);
      liveCrossDomainIds.pulse_jobs = new Set(jobsLive.map((r) => r.id).filter(Boolean));
      liveCrossDomainIds.pulse_employees = new Set(empLive.map((r) => r.id).filter(Boolean));
    }
    if (!allowedDomains.has("master")) {
      const [invLive, dcLive] = await Promise.all([
        fetchPaginatedEq_(sb, "accounting_invoices", "client_id", clientId, "id").catch(() => []),
        fetchPaginatedEq_(sb, "accounting_direct_costs", "client_id", clientId, "id").catch(() => []),
      ]);
      liveCrossDomainIds.accounting_invoices = new Set(invLive.map((r) => r.id).filter(Boolean));
      liveCrossDomainIds.accounting_direct_costs = new Set(dcLive.map((r) => r.id).filter(Boolean));
    }

    const canonicalNormKey = normalizeClientKey_(canonicalClient);
    const sanitizeAndStampRow_ = (row, tableName, rowIdx = 0) => {
      const clean = Object.create(null);
      for (const [k, v] of Object.entries(row || {})) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        clean[k] = v;
      }
      if (shouldRemapUuids && clean.id) {
        clean.id = uuidRemap.get(clean.id) || randomUUID();
      }
      if (shouldRemapUuids && tableName === "pulse_sheet_bridge_layout_map" && clean.entity_id && uuidRemap.has(clean.entity_id)) {
        clean.entity_id = uuidRemap.get(clean.entity_id);
      }
      if (shouldRemapUuids) {
        for (const fkCol of fkCols) {
          if (clean[fkCol]) {
            clean[fkCol] = uuidRemap.has(clean[fkCol]) ? uuidRemap.get(clean[fkCol]) : null;
          }
        }
        if (clean.accounting_id && uuidRemap.has(String(clean.accounting_id))) {
          clean.accounting_id = uuidRemap.get(String(clean.accounting_id));
        }
        if (clean.scenario_id && uuidRemap.has(String(clean.scenario_id))) {
          clean.scenario_id = uuidRemap.get(String(clean.scenario_id));
        }
        if (Array.isArray(clean.managed_tax_bill_ids)) {
          clean.managed_tax_bill_ids = clean.managed_tax_bill_ids.map((idVal) =>
            uuidRemap.has(String(idVal)) ? uuidRemap.get(String(idVal)) : idVal
          );
        }
        if (tableName === "pulse_matching_affinities" && typeof clean.target_key === "string") {
          for (const pfx of ["job:", "retainer_series:", "contractor:"]) {
            if (clean.target_key.startsWith(pfx)) {
              const oldId = clean.target_key.slice(pfx.length);
              if (uuidRemap.has(oldId)) clean.target_key = `${pfx}${uuidRemap.get(oldId)}`;
              break;
            }
          }
        }
        if ("normalized_key" in clean) {
          clean.normalized_key = canonicalNormKey;
        }
      }
      if (!isSameClientTarget && (tableName === "alert_memory" || tableName === "pma_tasks") && clean.fingerprint_hash) {
        clean.fingerprint_hash = createHash("sha256")
          .update(`${canonicalClient}::${clean.fingerprint_hash}`)
          .digest("hex")
          .slice(0, 16);
        if (tableName === "pma_tasks" && clean.task_key) {
          clean.task_key = `${canonicalNormKey}::${clean.fingerprint_hash}`;
        }
      }
      if (
        (tableName === "accounting_invoices" ||
          tableName === "accounting_direct_costs" ||
          tableName === "crm_deals_raw") &&
        (clean.sheet_row_num === null || clean.sheet_row_num === undefined)
      ) {
        clean.sheet_row_num = rowIdx + 2;
      }
      if (!allowedDomains.has("client")) {
        if (clean.matched_job_id && !liveCrossDomainIds.pulse_jobs?.has(clean.matched_job_id)) {
          clean.matched_job_id = null;
        }
        if (clean.job_id && !liveCrossDomainIds.pulse_jobs?.has(clean.job_id)) {
          clean.job_id = null;
        }
        if (clean.employee_id && !liveCrossDomainIds.pulse_employees?.has(clean.employee_id)) {
          clean.employee_id = null;
        }
        if (tableName === "pulse_discrepancies") {
          if ("job_invoice_id" in clean) clean.job_invoice_id = null;
          if ("job_expense_id" in clean) clean.job_expense_id = null;
          if ("outgoing_item_id" in clean) clean.outgoing_item_id = null;
          if ("contractor_entry_id" in clean) clean.contractor_entry_id = null;
          if ("retainer_period_id" in clean) clean.retainer_period_id = null;
        }
      }
      if (!allowedDomains.has("master")) {
        if (clean.accounting_invoice_id && !liveCrossDomainIds.accounting_invoices?.has(clean.accounting_invoice_id)) {
          clean.accounting_invoice_id = null;
        }
        if (clean.accounting_direct_cost_id && !liveCrossDomainIds.accounting_direct_costs?.has(clean.accounting_direct_cost_id)) {
          clean.accounting_direct_cost_id = null;
        }
      }
      if ("client_id" in clean || tableName !== "pulse_note_replies") {
        clean.client_id = clientId;
      }
      if (tableName === "pulse_note_replies") {
        delete clean.client_id;
      }
      if (tableName !== "pulse_note_replies") {
        clean.client_name = canonicalClient;
      } else {
        delete clean.client_name;
      }
      if (tableName === "pulse_automation_logs" || tableName === "pulse_execution_logs") {
        delete clean.sort_seq;
      }
      return clean;
    };

    // 2. Insert restored rows in forward topological order (parents before children)
    const nowIsoV2 = new Date().toISOString();
    const restoredParentIds = {
      bank_recon_items: new Set(),
      pulse_jobs: new Set(),
      pulse_retainer_series: new Set(),
      pulse_retainer_rate_tiers: new Set(),
      pulse_retainer_periods: new Set(),
      pulse_job_invoices: new Set(),
      pulse_job_expenses: new Set(),
      pulse_job_commissions: new Set(),
      pulse_job_commission_instalments: new Set(),
      pulse_pipeline_snapshots: new Set(),
      pulse_cash_adjustment_schedules: new Set(),
      pulse_employees: new Set(),
      pulse_director_dividend_schedules: new Set(),
      pulse_outgoing_items: new Set(),
      pulse_contractor_commitments: new Set(),
      pulse_contractor_entries: new Set(),
      triage_alerts: new Set(),
      accounting_invoices: new Set(),
      accounting_direct_costs: new Set(),
    };

    const [{ checkPhase8efSchemaStatus }, { assignSourceRecordKeys_, buildMasterRowSourceKeyFns }] = await Promise.all([
      import("./phase8BridgeLayoutService.js"),
      import("./relationalMasterService.js"),
    ]);
    const schema8ef = await checkPhase8efSchemaStatus();

    const MAX_FORMAT_V2_RESTORE_ROWS = 150000;
    let totalV2SourceRows = 0;
    for (const { table } of targetTables) {
      const arr = payload.tables[table];
      if (Array.isArray(arr)) totalV2SourceRows += arr.length;
    }
    if (Array.isArray(payload.tables.pulse_note_replies)) {
      totalV2SourceRows += payload.tables.pulse_note_replies.length;
    }
    if (totalV2SourceRows > MAX_FORMAT_V2_RESTORE_ROWS) {
      throw new Error(`Snapshot exceeds maximum supported restore row count (${MAX_FORMAT_V2_RESTORE_ROWS}).`);
    }

    for (const { table, optionalTable } of targetTables) {
      if (table === "pulse_notes" && !hasNotesInSnapshot) continue;
      if (table === "pulse_sheet_bridge_baselines" && !isSameClientTarget) continue;
      let srcRows = Array.isArray(payload.tables[table]) ? payload.tables[table] : [];
      if (table === "pulse_financial_statements") {
        srcRows = srcRows.filter((r) => String(r?.statement_type || "").trim().toLowerCase() !== "gp_by_pl");
      } else if (table === "pulse_metric_series") {
        srcRows = srcRows.filter((r) => String(r?.statement_scope || "").trim().toLowerCase() !== "gp_by_pl");
      }
      if (srcRows.length === 0) continue;
      if (table === "pulse_automation_logs" || table === "pulse_execution_logs") {
        srcRows = sortChronologicalLogs_(table, srcRows);
      }
      let stamped = srcRows.map((row, idx) => {
        const clean = sanitizeAndStampRow_(row, table, idx);
        if (table === "pulse_retainer_periods" && clean.rate_tier_id && !restoredParentIds.pulse_retainer_rate_tiers.has(clean.rate_tier_id)) {
          clean.rate_tier_id = null;
        }
        if (table === "pulse_employee_terms" && (!clean.employee_id || !restoredParentIds.pulse_employees.has(clean.employee_id))) {
          return null;
        }
        if (table === "pulse_director_dividend_schedules" && clean.employee_id && !restoredParentIds.pulse_employees.has(clean.employee_id)) {
          clean.employee_id = null;
        }
        if (table === "pulse_director_dividend_items" && (!clean.schedule_id || !restoredParentIds.pulse_director_dividend_schedules.has(clean.schedule_id))) {
          return null;
        }
        if (table === "pulse_direct_cost_allocations") {
          if (!clean.accounting_direct_cost_id) return null;
          if (!allowedDomains.has("master") && !liveCrossDomainIds.accounting_direct_costs?.has(clean.accounting_direct_cost_id)) {
            return null;
          }
          if (allowedDomains.has("master") && !restoredParentIds.accounting_direct_costs.has(clean.accounting_direct_cost_id)) {
            return null;
          }
        }
        if (table === "pulse_bank_recon_item_splits" && (!clean.bank_recon_item_id || !restoredParentIds.bank_recon_items.has(clean.bank_recon_item_id))) {
          return null;
        }
        if (table === "pulse_contractor_entries" && clean.commitment_id && !restoredParentIds.pulse_contractor_commitments.has(clean.commitment_id)) {
          clean.commitment_id = null;
        }
        if (allowedDomains.has("client")) {
          if (
            (table === "pulse_booking_adjustments" ||
              table === "pulse_crm_overrides" ||
              table === "pulse_discrepancies" ||
              table === "pulse_alerts") &&
            clean.job_id &&
            !restoredParentIds.pulse_jobs.has(clean.job_id)
          ) {
            clean.job_id = null;
          }
          if (table === "pulse_matching_affinities") {
            if (clean.target_job_id && !restoredParentIds.pulse_jobs.has(clean.target_job_id)) clean.target_job_id = null;
            if (clean.target_retainer_series_id && !restoredParentIds.pulse_retainer_series.has(clean.target_retainer_series_id)) clean.target_retainer_series_id = null;
            if (clean.target_outgoing_item_id && !restoredParentIds.pulse_outgoing_items.has(clean.target_outgoing_item_id)) clean.target_outgoing_item_id = null;
          }
          if (
            (table === "pulse_alerts" || table === "crm_deals_raw") &&
            clean.matched_job_id &&
            !restoredParentIds.pulse_jobs.has(clean.matched_job_id)
          ) {
            clean.matched_job_id = null;
          }
          if (
            table === "pulse_alerts" &&
            clean.secondary_job_id &&
            !restoredParentIds.pulse_jobs.has(clean.secondary_job_id)
          ) {
            clean.secondary_job_id = null;
          }
          if (
            table === "pulse_job_commissions" &&
            clean.job_id &&
            !restoredParentIds.pulse_jobs.has(clean.job_id)
          ) {
            return null;
          }
        }
        if (restoredParentIds[table] && clean.id) restoredParentIds[table].add(clean.id);
        return clean;
      }).filter(Boolean);
      const masterKeyFns = buildMasterRowSourceKeyFns(table);
      if (masterKeyFns) {
        if (schema8ef?.masterReady) {
          if (stamped.some((r) => !String(r.source_record_key || "").trim())) {
            stamped = assignSourceRecordKeys_(stamped, masterKeyFns.baseKeyFn, masterKeyFns.partitionFn);
          } else {
            stamped = stamped.map((r, idx) => ({
              ...r,
              sort_order: Number.isFinite(Number(r.sort_order)) ? Number(r.sort_order) : (Number(r.sheet_row_num) || idx + 2),
            }));
          }
        } else {
          stamped = stamped.map(({ source_record_key: _srk, sort_order: _so, ...rest }) => rest);
        }
      } else if (table === "pulse_cash_adjustments") {
        if (schema8ef?.cashReady) {
          const seenCashKeys = new Map();
          stamped = stamped.map((r, idx) => {
            const rn = Number(r.sheet_row_num || 0);
            const sec = r.section_key === "secondary" || rn > 44 ? "secondary" : "primary";
            const ym = String(r.period_ym || "").trim() || `col_${r.sheet_col_idx ?? idx}`;
            const baseLine = String(r.semantic_line_key || r.line_key || "").trim() || `row_${rn || idx + 1}`;
            const ck = `${sec}\u0000${ym}\u0000${baseLine}`;
            const n = (seenCashKeys.get(ck) || 0) + 1;
            seenCashKeys.set(ck, n);
            return {
              ...r,
              section_key: sec,
              period_ym: ym,
              semantic_line_key: n === 1 ? baseLine : `${baseLine}#${n}`,
            };
          });
        } else {
          stamped = stamped.map(({ section_key: _sk, semantic_line_key: _slk, ...rest }) => rest);
        }
      }
      for (let i = 0; i < stamped.length; i += 200) {
        const chunk = stamped.slice(i, i + 200);
        let { error: insErr } = await sb.from(table).insert(chunk, { defaultToNull: false });
        if (insErr && i === 0 && /duplicate key/i.test(String(insErr.message || ""))) {
          const { error: retryDelErr } = await sb.from(table).delete().eq("client_id", clientId);
          if (retryDelErr) throw new Error(`Format v2 restore duplicate-key cleanup failed on ${table}: ${retryDelErr.message}`);
          const retryInsRes = await sb.from(table).insert(chunk, { defaultToNull: false });
          insErr = retryInsRes.error;
        }
        if (insErr) {
          if (optionalTable && isMissingBackupTableErr_(insErr)) break;
          throw new Error(`Format v2 restore insert failed on ${table}: ${insErr.message}`);
        }
      }
      restoredRowsCount += stamped.length;
    }

    if (allowedDomains.has("master") && !allowedDomains.has("client") && preservedDirectCostAllocs.length > 0) {
      const restoredCosts = await fetchPaginatedEq_(sb, "accounting_direct_costs", "client_id", clientId, "id", "id, external_id").catch(() => []);
      const costIdByExt = new Map();
      for (const rc of restoredCosts || []) {
        const ext = String(rc?.external_id || "").trim().toLowerCase();
        if (ext && rc?.id && !costIdByExt.has(ext)) costIdByExt.set(ext, rc.id);
      }
      const rebindAllocs = preservedDirectCostAllocs
        .map((a) => {
          const ext = String(a?.external_app_id || "").trim().toLowerCase();
          const nextCostId = costIdByExt.get(ext);
          if (!nextCostId) return null;
          return { ...a, accounting_direct_cost_id: nextCostId, client_id: clientId, client_name: canonicalClient };
        })
        .filter(Boolean);
      for (let i = 0; i < rebindAllocs.length; i += 200) {
        const { error: aErr } = await sb
          .from("pulse_direct_cost_allocations")
          .upsert(rebindAllocs.slice(i, i + 200), { onConflict: "id" });
        if (aErr && !isMissingBackupTableErr_(aErr)) {
          console.warn(`[supabaseBackupService] Rebind pulse_direct_cost_allocations warning: ${aErr.message}`);
        }
      }
    }

    if (allowedDomains.has("client")) {
      if (hasNotesInSnapshot && Array.isArray(payload.tables.pulse_note_replies) && payload.tables.pulse_note_replies.length > 0) {
        const ownedNotes = await fetchPaginatedEq_(sb, "pulse_notes", "client_id", clientId, "id").catch(() => []);
        const ownedNoteIdSet = new Set((ownedNotes || []).map((n) => String(n?.id || "")).filter(Boolean));
        const stampedReplies = payload.tables.pulse_note_replies
          .map((r) => sanitizeAndStampRow_(r, "pulse_note_replies"))
          .filter((r) => r?.note_id && ownedNoteIdSet.has(String(r.note_id)));
        for (let i = 0; i < stampedReplies.length; i += 200) {
          const { error: repInsErr } = await sb.from("pulse_note_replies").insert(stampedReplies.slice(i, i + 200), { defaultToNull: false });
          if (repInsErr) throw new Error(`Format v2 restore insert failed on pulse_note_replies: ${repInsErr.message}`);
        }
        restoredRowsCount += stampedReplies.length;
      }

      for (const tbl of CLIENT_NAME_BACKUP_TABLES) {
        const extraRows = Array.isArray(payload.tables[tbl]) ? payload.tables[tbl] : [];
        if (extraRows.length === 0) continue;
        const stampedExtra = extraRows.map((row) => {
          const clean = sanitizeAndStampRow_(row, tbl);
          delete clean.client_id;
          clean.client_name = canonicalClient;
          return clean;
        });
        for (let i = 0; i < stampedExtra.length; i += 200) {
          const { error: exInsErr } = await sb.from(tbl).insert(stampedExtra.slice(i, i + 200), { defaultToNull: false });
          if (exInsErr) throw new Error(`Format v2 restore insert failed on ${tbl}: ${exInsErr.message}`);
        }
        restoredRowsCount += stampedExtra.length;
      }

      // Restore surviving FK links on pre-v2.350 live notes after parent deletes/inserts
      if (!hasNotesInSnapshot && preservedNotesFks.length > 0) {
        const noteRelinks = [];
        for (const note of preservedNotesFks) {
          const nextJobId = note.job_id && restoredParentIds.pulse_jobs.has(note.job_id) ? note.job_id : null;
          const nextEmpId = note.employee_id && restoredParentIds.pulse_employees.has(note.employee_id) ? note.employee_id : null;
          const nextOutId = note.outgoing_item_id && restoredParentIds.pulse_outgoing_items.has(note.outgoing_item_id) ? note.outgoing_item_id : null;
          const nextConId = note.contractor_entry_id && restoredParentIds.pulse_contractor_entries.has(note.contractor_entry_id) ? note.contractor_entry_id : null;
          if (
            nextJobId !== note.job_id ||
            nextEmpId !== note.employee_id ||
            nextOutId !== note.outgoing_item_id ||
            nextConId !== note.contractor_entry_id ||
            nextJobId || nextEmpId || nextOutId || nextConId
          ) {
            noteRelinks.push({
              id: note.id,
              patch: {
                job_id: nextJobId,
                employee_id: nextEmpId,
                outgoing_item_id: nextOutId,
                contractor_entry_id: nextConId,
              },
            });
          }
        }
        for (let i = 0; i < noteRelinks.length; i += 25) {
          await Promise.all(
            noteRelinks.slice(i, i + 25).map(async (item) => {
              const { error: noteFkErr } = await sb.from("pulse_notes").update(item.patch).eq("id", item.id);
              if (noteFkErr) throw new Error(`Format v2 restore failed relinking pulse_notes (${item.id}): ${noteFkErr.message}`);
            })
          );
        }
      }
    }

    // Re-link surviving cross-domain child FKs after partial-scope restore when restored parent IDs match
    const runChunkedFkUpdates_ = async (table, updates) => {
      for (let i = 0; i < updates.length; i += 25) {
        await Promise.all(
          updates.slice(i, i + 25).map(async (item) => {
            const { error: fkErr } = await sb.from(table).update(item.patch).eq("id", item.id);
            if (fkErr) throw new Error(`Format v2 restore failed relinking ${table} (${item.id}): ${fkErr.message}`);
          })
        );
      }
    };
    if (allowedDomains.has("client") && !allowedDomains.has("master")) {
      const crmDealRelinks = preservedCrmDealsJobFks
        .filter((row) => restoredParentIds.pulse_jobs.has(row.matched_job_id))
        .map((row) => ({ id: row.id, patch: { matched_job_id: row.matched_job_id } }));
      const crmOvRelinks = preservedCrmOverridesJobFks
        .filter((row) => restoredParentIds.pulse_jobs.has(row.job_id))
        .map((row) => ({ id: row.id, patch: { job_id: row.job_id } }));
      const timeEmpRelinks = preservedTimeEntriesEmpFks
        .filter((row) => restoredParentIds.pulse_employees.has(row.employee_id))
        .map((row) => ({ id: row.id, patch: { employee_id: row.employee_id } }));
      const discRelinks = [];
      for (const row of preservedDiscrepanciesClientFks) {
        const patch = {};
        if (row.job_id && restoredParentIds.pulse_jobs.has(row.job_id)) patch.job_id = row.job_id;
        if (row.retainer_period_id && restoredParentIds.pulse_retainer_periods.has(row.retainer_period_id)) patch.retainer_period_id = row.retainer_period_id;
        if (row.job_invoice_id && restoredParentIds.pulse_job_invoices.has(row.job_invoice_id)) patch.job_invoice_id = row.job_invoice_id;
        if (row.job_expense_id && restoredParentIds.pulse_job_expenses.has(row.job_expense_id)) patch.job_expense_id = row.job_expense_id;
        if (row.outgoing_item_id && restoredParentIds.pulse_outgoing_items.has(row.outgoing_item_id)) patch.outgoing_item_id = row.outgoing_item_id;
        if (row.contractor_entry_id && restoredParentIds.pulse_contractor_entries.has(row.contractor_entry_id)) patch.contractor_entry_id = row.contractor_entry_id;
        if (Object.keys(patch).length > 0) discRelinks.push({ id: row.id, patch });
      }
      await runChunkedFkUpdates_("crm_deals_raw", crmDealRelinks);
      await runChunkedFkUpdates_("pulse_crm_overrides", crmOvRelinks);
      await runChunkedFkUpdates_("time_entries_raw", timeEmpRelinks);
      await runChunkedFkUpdates_("pulse_discrepancies", discRelinks);
    }
    if (allowedDomains.has("master") && !allowedDomains.has("client")) {
      const invRelinks = preservedJobInvAccFks
        .filter((row) => restoredParentIds.accounting_invoices.has(row.accounting_invoice_id))
        .map((row) => ({ id: row.id, patch: { accounting_invoice_id: row.accounting_invoice_id } }));
      const expRelinks = preservedJobExpDcFks
        .filter((row) => restoredParentIds.accounting_direct_costs.has(row.accounting_direct_cost_id))
        .map((row) => ({ id: row.id, patch: { accounting_direct_cost_id: row.accounting_direct_cost_id } }));
      const conRelinks = preservedContractorDcFks
        .filter((row) => restoredParentIds.accounting_direct_costs.has(row.accounting_direct_cost_id))
        .map((row) => ({ id: row.id, patch: { accounting_direct_cost_id: row.accounting_direct_cost_id } }));
      await runChunkedFkUpdates_("pulse_job_invoices", invRelinks);
      await runChunkedFkUpdates_("pulse_job_expenses", expRelinks);
      await runChunkedFkUpdates_("pulse_contractor_entries", conRelinks);
    }

    const keyInfoPayloadV2 = payload.config?.keyInfo || (payload.config && !payload.config.master_mode ? payload.config : null);
    const legacyMasterSync = Array.isArray(payload.tables.pulse_master_sync_configs) ? payload.tables.pulse_master_sync_configs[0] : null;
    const legacyFinCfg = Array.isArray(payload.tables.pulse_financial_configs) ? payload.tables.pulse_financial_configs[0] : null;
    const legacyReconCfg = Array.isArray(payload.tables.pulse_recon_configs) ? payload.tables.pulse_recon_configs[0] : null;
    const hasLegacyConnectorData = Boolean(
      (allowedDomains.has("master") && legacyMasterSync) ||
      (allowedDomains.has("recon") && legacyReconCfg) ||
      (allowedDomains.has("client") && legacyFinCfg)
    );

    if ((keyInfoPayloadV2 && typeof keyInfoPayloadV2 === "object" && (scope === "all" || scope === "master_recon")) || hasLegacyConnectorData) {
      const {
        checkStage6SchemaStatus,
        hydrateConnectorStateFromLegacyTablesPayload,
        patchTenantConnectorConfig,
      } = await import("./stage6SchemaStatus.js");
      const st6 = await checkStage6SchemaStatus({ supabase: sb }).catch(() => ({ stage6Ready: false }));

      if (keyInfoPayloadV2 && typeof keyInfoPayloadV2 === "object" && (scope === "all" || scope === "master_recon")) {
        const cleanKi = {
          client_id: clientId,
          client_name: canonicalClient,
          normalized_key: normalizeClientKey_(canonicalClient),
          updated_at: nowIsoV2,
        };
        for (const field of ALLOWED_TENANT_KEY_INFO_FIELDS) {
          if ((field === "accounting_coa_categories" || field === "connector_state") && !st6.stage6Ready) continue;
          if (keyInfoPayloadV2[field] !== undefined) {
            cleanKi[field] = keyInfoPayloadV2[field];
          }
        }
        let { error: kiErr } = await sb.from("tenant_key_info").upsert([cleanKi], { onConflict: "client_id" });
        for (const optCol of ["expected_payment_date_mode", "ap_payment_run_config", "use_direct_contractor_costs", "use_direct_passthrough_costs", "job_costing_pct"]) {
          if (
            kiErr &&
            Object.prototype.hasOwnProperty.call(cleanKi, optCol) &&
            (kiErr.code === "PGRST204" || kiErr.code === "42703") &&
            String(kiErr.message || "").includes(optCol)
          ) {
            delete cleanKi[optCol];
            const retryRes = await sb.from("tenant_key_info").upsert([cleanKi], { onConflict: "client_id" });
            kiErr = retryRes.error;
          }
        }
        if (kiErr) {
          console.warn(`[supabaseBackupService] Could not restore tenant_key_info for ${canonicalClient}:`, kiErr.message);
        }
      }

      if (hasLegacyConnectorData) {
        const hydrated = hydrateConnectorStateFromLegacyTablesPayload({
          masterSyncCfg: allowedDomains.has("master") ? legacyMasterSync : null,
          finCfg: allowedDomains.has("client") ? legacyFinCfg : null,
          reconCfg: allowedDomains.has("recon") ? legacyReconCfg : null,
        });
        await patchTenantConnectorConfig(
          clientId,
          {
            ...(allowedDomains.has("master") && hydrated.accounting_coa_categories.length > 0
              ? { accounting_coa_categories: hydrated.accounting_coa_categories }
              : {}),
            ...hydrated.connector_state,
          },
          { supabase: sb, clientName: canonicalClient }
        ).catch((connErr) => {
          console.warn(`[supabaseBackupService] Legacy snapshot connector config translation warning (${canonicalClient}):`, connErr?.message);
        });
      }
    }
    } catch (restoreErr) {
      if (preRestoreSnapshot?.id && createPreRestoreBackup) {
        console.warn(
          `[supabaseBackupService] Restore failed mid-way for ${canonicalClient}; rolling back from ${preRestoreSnapshot.id}: ${restoreErr?.message || restoreErr}`
        );
        await restoreClientSnapshot({
          snapshotId: preRestoreSnapshot.id,
          clientNameOverride: canonicalClient,
          scope,
          createPreRestoreBackup: false,
          restoredBy: `${restoredBy} (auto-rollback)`,
          skipSheetBridgeSync: true,
        }).catch((rbErr) => {
          console.error(
            `[supabaseBackupService] Auto-rollback from ${preRestoreSnapshot.id} failed for ${canonicalClient}: ${rbErr?.message || rbErr}`
          );
        });
      }
      throw restoreErr;
    }

    invalidateMasterEngineCache(canonicalClient, null, null, { invalidateSheetContext: true });
    await Promise.all([
      import("./relationalMasterService.js").then((m) => m.invalidateClientRelationalMasterCache(canonicalClient)).catch(() => { }),
      import("./relationalReconService.js").then((m) => m.invalidateClientRelationalReconCache(canonicalClient)).catch(() => { }),
      import("./relationalWorkspaceInputsService.js").then((m) => m.invalidateClientYmLookupsCache?.(clientId)).catch(() => { }),
      import("./relationalComparisonEngine.js").then((m) => m.invalidateClientRelationalDiscrepanciesCache?.(canonicalClient)).catch(() => { }),
      import("./mgmtRepEngine.js").then((m) => m.invalidateMgmtRepCache?.(canonicalClient)).catch(() => { }),
      import("./metricSeriesService.js").then((m) => {
        m.invalidateClientMetricSeriesCache?.(clientId);
        m.invalidateClientMetricSeriesCache?.(canonicalClient);
      }).catch(() => { }),
      import("./customerPaymentStatsService.js").then((m) => m.invalidateCustomerPaymentStatsCache?.(clientId)).catch(() => { }),
      import("./taxTransfersService.js").then((m) => m.invalidateTaxTransfersAccountingCache?.(clientId)).catch(() => { }),
      import("./bankReconciliationStatusService.js").then((m) => m.invalidateBankReconStatusCache?.(canonicalClient)).catch(() => { }),
      import("./setupService.js").then((m) => m.invalidatePortalLiveGateCache?.(canonicalClient)).catch(() => { }),
      import("./relationalFinancialsService.js").then((m) => m.invalidateClientRelationalFinancialsCache?.(canonicalClient)).catch(() => { }),
      import("./nativeMasterComparisonService.js").then((m) => m.invalidateClientNativeMasterCompCache?.(canonicalClient)).catch(() => { }),
      import("./tenantKeyInfoService.js").then((m) => m.invalidateTenantKeyInfoCache?.(canonicalClient, clientId)).catch(() => { }),
      import("./tasksController.js").then((m) => m.invalidateTasksCache?.()).catch(() => { }),
      import("./alertMemory.js").then((m) => m.flushAllAlertMemoryCaches?.()).catch(() => { }),
      import("./activityService.js").then((m) => m.invalidateClientActivityCache?.(canonicalClient)).catch(() => { }),
      import("./matchingLearningService.js").then((m) => m.invalidateClientMatchingLearningCache?.(clientId)).catch(() => { }),
      import("./cacheService.js").then((m) => {
        m.invalidateSheetIdClientMetaCache?.([clientId, canonicalClient, cfgRow?.client_sheet_id, cfgRow?.master_sheet_id]);
        return (cfgRow?.client_sheet_id || clientId)
          ? m.invalidatePmaClientCache(cfgRow?.client_sheet_id || clientId, cfgRow?.master_sheet_id || null, ["all"])
          : undefined;
      }).catch(() => { }),
    ]);

    const needsPostRestoreRecalc =
      scope === "master_recon" ||
      (
        allowedDomains.has("client") &&
        (
          !(Array.isArray(payload.tables.pulse_metric_series) && payload.tables.pulse_metric_series.length > 0) ||
          !(Array.isArray(payload.tables.pulse_calc_dag_states) && payload.tables.pulse_calc_dag_states.length > 0)
        )
      );
    if (needsPostRestoreRecalc) {
      const { markClientRelationalInputsDirty, markDagStateStale_, recalculateClientPureRelational } = await import(
        "./calcEngine/pureRelationalCalcEngine.js"
      );
      await Promise.all([
        markClientRelationalInputsDirty(clientId).catch(() => { }),
        markDagStateStale_(clientId).catch(() => { }),
      ]);
      await recalculateClientPureRelational({
        clientId,
        clientName: canonicalClient,
        persist: true,
        dirtyDomains: null,
      }).catch((recalcErr) => {
        console.warn(`[supabaseBackupService] Post-restore recalc warning (${canonicalClient}):`, recalcErr?.message || recalcErr);
      });
    }

    const isLiveBridgedTarget =
      !skipSheetBridgeSync &&
      String(cfgRow?.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === "live" &&
      Boolean(cfgRow?.client_sheet_id) &&
      !String(cfgRow.client_sheet_id).startsWith("sb-");
    let sheetBridgeSyncWarning = null;
    if (isLiveBridgedTarget && allowedDomains.has("client")) {
      await import("./clientSheetBridgeService.js")
        .then((m) => m.pushSupabaseClientToSheet(canonicalClient))
        .catch((bridgeErr) => {
          sheetBridgeSyncWarning = bridgeErr.message || "Sheet bridge sync failed";
          console.warn(`[supabaseBackupService] Post-restore Google Sheet bridge sync warning (${canonicalClient}):`, bridgeErr.message);
        });
    }

    return {
      formatVersion: 2,
      clientName: canonicalClient,
      sourceSnapshotId: sourceEntry?.id || payload.snapshotId || "uploaded",
      sourceCreatedAt: payload.createdAt || null,
      scope,
      restoredTablesCount: targetTables.length,
      restoredTabsCount: restoredRowsCount,
      restoredRowsCount,
      restoredMasterCount: 0,
      restoredReconCount: Array.isArray(payload.tables.bank_recon_periods) ? payload.tables.bank_recon_periods.length : 0,
      restoredClientCount: computeRelationalClientTabCount_(
        Object.fromEntries(
          RELATIONAL_BACKUP_TABLES.map(({ table }) => [
            table,
            Array.isArray(payload.tables?.[table]) ? payload.tables[table].length : 0,
          ])
        )
      ),
      preRestoreSnapshotId: preRestoreSnapshot?.id || null,
      ...(sheetBridgeSyncWarning ? { sheetBridgeSyncWarning } : {}),
    };
}

/**
 * Deletes a snapshot from Supabase Storage (`pulse-backups`) and removes it from the index.
 */
export async function deleteClientSnapshot({ snapshotId = undefined, deletedBy = "Admin" } = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");
  if (!snapshotId) throw new Error("snapshotId is required.");

  const { target, remainingCount } = await withBackupIndexLock_(async () => {
    const index = await readBackupIndex_(sb);
    const found = index.find((s) => s.id === snapshotId);
    if (!found) {
      throw new Error(`Snapshot "${snapshotId}" not found.`);
    }
    const nextIndex = index.filter((s) => s.id !== snapshotId);
    await writeBackupIndex_(sb, nextIndex, deletedBy);
    return { target: found, remainingCount: nextIndex.length };
  });

  if (target.storagePath) {
    const safeDelPath = assertSafeBackupStoragePath_(target.storagePath);
    await sb.storage.from(BACKUP_BUCKET).remove([safeDelPath]).catch((err) => {
      console.warn("[supabaseBackupService] Storage remove warning:", err.message);
    });
  }
  if (target.driveFileId) {
    await deleteMirroredDriveSnapshot_(target.driveFileId);
  }

  return { deletedSnapshot: target, remainingCount };
}

/**
 * Runs the automated daily snapshot sweep across all clients that have Supabase workbooks,
 * and prunes automated snapshots older than `policy.retentionDays`.
 */
export async function runDailyAutoBackupSweep({
  force = false,
  triggeredBy = "System (Cron)",
} = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  await ensureRedisConnected(1000).catch(() => { });
  const lockKey = "pulse:lock:daily_backup_sweep";
  const sweepLockToken = randomUUID();
  let lockAcquired = false;
  if (redisClient?.isOpen) {
    try {
      const lockRes = await redisClient.set(lockKey, sweepLockToken, { NX: true, EX: 900 });
      lockAcquired = lockRes === "OK";
      if (!lockAcquired) {
        return { skipped: true, reason: "Daily backup sweep already in progress on another instance." };
      }
    } catch (_) { }
  }

  try {
    const policy = await getBackupPolicy(sb);
    const todayStr = getTodayUkDateStr_();

    if (!force) {
      if (policy.autoDailyEnabled === false) {
        return { skipped: true, reason: "Automated daily backups are disabled." };
      }
      if (policy.lastDailyBackupDate === todayStr) {
        return { skipped: true, reason: `Daily backup already completed for ${todayStr}.` };
      }
    }

    await ensureBackupBucket_(sb);

    // Discover active Supabase-mode clients directly from `clients` (no master_sheet_grids scan)
    const activeSupaNames = [];
    for (let from = 0; ; from += 1000) {
      const { data: cPage, error: cErr } = await sb
        .from("clients")
        .select("id, client_name, status, metadata")
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (cErr || !Array.isArray(cPage) || cPage.length === 0) break;
      for (const c of cPage) {
        const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
        if (st === "archived" || !c.client_name) continue;
        activeSupaNames.push(String(c.client_name).trim());
      }
      if (cPage.length < 1000) break;
    }

    const uniqueClients = Array.from(new Set(activeSupaNames.filter(Boolean))).sort((a, b) => a.localeCompare(b));

    const currentIndex = await readBackupIndex_(sb);
    const createdSnapshots = [];
    const errors = [];

    for (const clientName of uniqueClients) {
      // Unless force=true, skip if this client already has a daily_auto snapshot today
      if (!force) {
        const alreadyToday = currentIndex.some(
          (s) =>
            s.triggerType === "daily_auto" &&
            String(s.clientName || "").trim().toUpperCase() === clientName.toUpperCase() &&
            String(s.createdAt || "").slice(0, 10) === todayStr
        );
        if (alreadyToday) continue;
      }

      try {
        await yieldIfInteractiveTrafficActive_();
        const snap = await createClientSnapshot({
          clientName,
          triggerType: "daily_auto",
          label: `Automated daily snapshot (${todayStr})`,
          createdBy: triggeredBy,
        });
        createdSnapshots.push(snap);
      } catch (err) {
        console.warn(`[supabaseBackupService] Daily backup error for ${clientName}:`, err.message);
        errors.push({ clientName, error: err.message });
      }
    }

    // Capture once-per-day global control-plane snapshot (users, clients, encrypted integrations, system_config)
    const hasControlPlaneToday = currentIndex.some(
      (s) =>
        s.snapshotKind === "control_plane" &&
        String(s.createdAt || "").slice(0, 10) === todayStr
    );
    if (force || !hasControlPlaneToday) {
      try {
        const cpSnap = await createControlPlaneSnapshot({
          triggerType: "control_plane_auto",
          label: `Automated daily control-plane snapshot (${todayStr})`,
          createdBy: triggeredBy,
        });
        createdSnapshots.push(cpSnap);
      } catch (cpErr) {
        console.warn("[supabaseBackupService] Daily control-plane backup error:", cpErr.message);
        errors.push({ clientName: CONTROL_PLANE_CLIENT_NAME, error: cpErr.message });
      }
    }

    // Prune automated snapshots older than retentionDays (never auto-delete manual snapshots)
    const retentionDays = Math.max(1, Number(policy.retentionDays) || 14);
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const expiredAutoSnapshots = await withBackupIndexLock_(async () => {
      const updatedIndex = await readBackupIndex_(sb);
      const expired = updatedIndex.filter(
        (s) =>
          PRUNABLE_AUTO_TRIGGER_TYPES.has(String(s.triggerType || "")) &&
          new Date(s.createdAt || 0).getTime() < cutoffMs
      );
      if (expired.length > 0) {
        const expiredIds = new Set(expired.map((s) => s.id));
        const surviving = updatedIndex.filter((s) => !expiredIds.has(s.id));
        await writeBackupIndex_(sb, surviving, triggeredBy);
      }
      return expired;
    });

    if (expiredAutoSnapshots.length > 0) {
      const pathsToRemove = expiredAutoSnapshots.map((s) => s.storagePath).filter(Boolean);
      if (pathsToRemove.length > 0) {
        await sb.storage.from(BACKUP_BUCKET).remove(pathsToRemove).catch(() => { });
      }
      for (const expSnap of expiredAutoSnapshots) {
        if (expSnap?.driveFileId) {
          await deleteMirroredDriveSnapshot_(expSnap.driveFileId);
        }
      }
    }

    const nextPolicy =
      errors.length === 0
        ? await updateBackupPolicy(
            {
              lastDailyBackupDate: todayStr,
              lastDailyBackupAt: new Date().toISOString(),
              lastDailyBackupCount: createdSnapshots.length,
            },
            triggeredBy
          )
        : policy;

    return {
      skipped: false,
      date: todayStr,
      clientsScanned: uniqueClients.length,
      snapshotsCreated: createdSnapshots.length,
      expiredSnapshotsPruned: expiredAutoSnapshots.length,
      errors,
      policy: nextPolicy,
    };
  } finally {
    if (lockAcquired && redisClient?.isOpen) {
      await redisClient.eval(RELEASE_BACKUP_LOCK_LUA, {
        keys: [lockKey],
        arguments: [sweepLockToken],
      }).catch(() => { });
    }
  }
}
