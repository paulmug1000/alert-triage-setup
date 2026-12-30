/**
 * ============================================================================
 * PHASE 12 STAGE 2 BACKFILL & AUDIT CLI (DRY-RUN DEFAULT)
 * ============================================================================
 * Scans active clients for:
 *   1. `accounting_invoices`: `raw_row[19]` -> `credit_note_meta`
 *   2. `pulse_year0_lines`: `raw_row[55..68]` -> `breakdown_label/months/total`
 *   3. `pulse_employees`, `pulse_outgoing_items`, `pulse_budget_items`:
 *      `_`-prefixed keys in `raw_scalars` -> `metadata`
 *   4. `system_config` (`cash_bank_breakdowns:*`) -> `pulse_cash_bank_balances`
 *
 * Usage:
 *   node scripts/backfill-phase12-stage2.mjs --dry-run
 *   node scripts/backfill-phase12-stage2.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

async function fetchAllPaginated(sb, table, selectCols, applyFilter = null, orderCol = "id") {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(selectCols);
    if (typeof applyFilter === "function") q = applyFilter(q);
    q = q.order(orderCol, { ascending: true }).range(from, from + 999);
    const { data, error } = await q;
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

export async function runPhase12Stage2Backfill({ apply = false, supabase = null } = {}) {
  loadEnvLocalIfNeeded();
  const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
  const {
    checkPhase12Stage2SchemaStatus,
    parseJsonObjectCell_,
    extractUnderscoreMetadataFromRawScalars,
  } = await import("../services/phase12SchemaStatus.js");
  const { CONFIG_KEY_PREFIX, normalizeClientKey, sanitizeBreakdownAccounts, round2 } = await import(
    "../services/cashBankBreakdownService.js"
  );

  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");

  const status = await checkPhase12Stage2SchemaStatus({ supabase: sb, bypassCache: true });
  const clients = await fetchAllPaginated(sb, "clients", "id, client_name");
  const clientByNorm = new Map(clients.map((c) => [normalizeClientKey(c.client_name), c]));

  const report = {
    mode: apply ? "apply" : "dry-run",
    schemaStatus: status,
    clientsScanned: clients.length,
    creditNoteMetaPending: 0,
    creditNoteMetaUpdated: 0,
    year0BreakdownsPending: 0,
    year0BreakdownsUpdated: 0,
    employeesMetadataPending: 0,
    employeesMetadataUpdated: 0,
    outgoingMetadataPending: 0,
    outgoingMetadataUpdated: 0,
    budgetMetadataPending: 0,
    budgetMetadataUpdated: 0,
    cashBreakdownsPending: 0,
    cashBreakdownsUpdated: 0,
  };

  // 1. accounting_invoices.credit_note_meta
  const invCols = status.creditNoteMetaReady ? "id, client_id, credit_note_meta, raw_row" : "id, client_id, raw_row";
  const invoices = await fetchAllPaginated(sb, "accounting_invoices", invCols, (q) => q.eq("record_kind", "invoice"));
  for (const row of invoices) {
    if (status.creditNoteMetaReady && row.credit_note_meta) continue;
    const rawMeta = Array.isArray(row.raw_row) && row.raw_row.length > 19 ? parseJsonObjectCell_(row.raw_row[19]) : null;
    if (!rawMeta) continue;
    report.creditNoteMetaPending += 1;
    if (apply && status.creditNoteMetaReady) {
      const { error } = await sb.from("accounting_invoices").update({ credit_note_meta: rawMeta }).eq("client_id", row.client_id).eq("id", row.id);
      if (error) throw new Error(`credit_note_meta backfill failed (${row.id}): ${error.message}`);
      report.creditNoteMetaUpdated += 1;
    }
  }

  // 2. pulse_year0_lines breakdown_label/months/total
  const y0Cols = status.year0BreakdownReady
    ? "id, client_id, row_index, breakdown_label, breakdown_months, breakdown_total, raw_row"
    : "id, client_id, row_index, raw_row";
  const y0Rows = await fetchAllPaginated(sb, "pulse_year0_lines", y0Cols);
  for (const row of y0Rows) {
    const rawArr = Array.isArray(row.raw_row) ? row.raw_row : [];
    if (rawArr.length <= 55) continue;
    const rawLabel = String(rawArr[55] ?? "").trim();
    const rawMonths = Array.from({ length: 12 }, (_, m) => rawArr[56 + m] ?? "");
    const hasRawMonth = rawMonths.some((v) => v !== "" && v !== null && v !== undefined);
    const rawTotalNum =
      rawArr.length > 68 && rawArr[68] !== "" && rawArr[68] !== null && rawArr[68] !== undefined
        ? Number(String(rawArr[68]).replace(/[£$€,\s]/g, ""))
        : NaN;
    const hasRawTotal = Number.isFinite(rawTotalNum);
    if (!rawLabel && !hasRawMonth && !hasRawTotal) continue;

    const alreadyPopulated =
      status.year0BreakdownReady &&
      (Boolean(row.breakdown_label) ||
        (Array.isArray(row.breakdown_months) && row.breakdown_months.length > 0) ||
        row.breakdown_total !== null);
    if (alreadyPopulated) continue;

    report.year0BreakdownsPending += 1;
    if (apply && status.year0BreakdownReady) {
      const { error } = await sb
        .from("pulse_year0_lines")
        .update({
          breakdown_label: rawLabel,
          breakdown_months: rawMonths,
          breakdown_total: hasRawTotal ? rawTotalNum : null,
        })
        .eq("client_id", row.client_id)
        .eq("id", row.id);
      if (error) throw new Error(`pulse_year0_lines backfill failed (${row.id}): ${error.message}`);
      report.year0BreakdownsUpdated += 1;
    }
  }

  // 3. Entity metadata JSONB backfills
  const backfillMetaTable = async (table, readyFlag, pendingKey, updatedKey) => {
    const cols = readyFlag ? "id, client_id, raw_scalars, metadata" : "id, client_id, raw_scalars";
    const rows = await fetchAllPaginated(sb, table, cols);
    for (const row of rows) {
      const rs = row.raw_scalars && typeof row.raw_scalars === "object" ? row.raw_scalars : {};
      const underscoreKeys = Object.keys(rs).filter((k) => k.startsWith("_"));
      if (underscoreKeys.length === 0) continue;
      const existingMeta = readyFlag && row.metadata && typeof row.metadata === "object" ? row.metadata : {};
      const missingKey = underscoreKeys.some((k) => !Object.prototype.hasOwnProperty.call(existingMeta, k));
      if (!missingKey) continue;
      report[pendingKey] += 1;
      if (apply && readyFlag) {
        const merged = extractUnderscoreMetadataFromRawScalars(rs, existingMeta);
        const { error } = await sb.from(table).update({ metadata: merged }).eq("client_id", row.client_id).eq("id", row.id);
        if (error) throw new Error(`${table} metadata backfill failed (${row.id}): ${error.message}`);
        report[updatedKey] += 1;
      }
    }
  };

  await backfillMetaTable("pulse_employees", status.employeesMetadataReady, "employeesMetadataPending", "employeesMetadataUpdated");
  await backfillMetaTable("pulse_outgoing_items", status.outgoingItemsMetadataReady, "outgoingMetadataPending", "outgoingMetadataUpdated");
  await backfillMetaTable("pulse_budget_items", status.budgetItemsMetadataReady, "budgetMetadataPending", "budgetMetadataUpdated");

  // 4. system_config cash_bank_breakdowns:* -> pulse_cash_bank_balances
  const cfgRows = await fetchAllPaginated(
    sb,
    "system_config",
    "key, value",
    (q) => q.like("key", `${CONFIG_KEY_PREFIX}%`),
    "key"
  );
  const existingBalances = await fetchAllPaginated(sb, "pulse_cash_bank_balances", "id, client_id, period_ym");
  const balanceSet = new Set(existingBalances.map((r) => `${r.client_id}::${r.period_ym}`));
  for (const cfg of cfgRows) {
    const suffix = String(cfg.key || "").slice(CONFIG_KEY_PREFIX.length);
    const client = clientByNorm.get(suffix);
    if (!client?.id) continue;
    const months = cfg.value?.months && typeof cfg.value.months === "object" ? cfg.value.months : {};
    for (const [ym, entry] of Object.entries(months)) {
      if (!/^\d{4}-\d{2}$/.test(ym) || balanceSet.has(`${client.id}::${ym}`)) continue;
      const cleanAccounts = sanitizeBreakdownAccounts(entry?.accounts);
      if (cleanAccounts.length === 0) continue;
      report.cashBreakdownsPending += 1;
      if (apply) {
        const total = Number.isFinite(Number(entry?.total))
          ? round2(entry.total)
          : round2(cleanAccounts.reduce((s, a) => s + a.amount, 0));
        const { error } = await sb.from("pulse_cash_bank_balances").upsert(
          {
            client_id: client.id,
            client_name: client.client_name,
            period_ym: ym,
            source: String(entry?.source || "manual").slice(0, 60),
            basis: String(entry?.basis || "manual").slice(0, 40),
            total_balance: total,
            accounts: cleanAccounts,
            updated_by: String(entry?.updatedBy || "backfill-phase12-stage2").slice(0, 160),
          },
          { onConflict: "client_id,period_ym" }
        );
        if (error) throw new Error(`pulse_cash_bank_balances backfill failed (${client.client_name} ${ym}): ${error.message}`);
        report.cashBreakdownsUpdated += 1;
      }
    }
  }

  return report;
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const apply = process.argv.includes("--apply");
  runPhase12Stage2Backfill({ apply })
    .then((rep) => {
      console.log(JSON.stringify(rep, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error("Backfill error:", err?.message || err);
      process.exit(1);
    });
}
