/**
 * ============================================================================
 * MIGRATION-DERIVED SUPABASE SCHEMA PARSER
 * ============================================================================
 * Parses `supabase/migrations/*.sql` in lexical order to derive the exact live
 * set of tables and columns without network access.
 *
 * Used by:
 *   - `scripts/check-stage-static-guards.mjs` (Layer 1 static SQL guard)
 *   - `tests/reliability/helpers/in-memory-supabase.mjs` (`strictSchema: true`)
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

export const RETIRED_TABLES = new Set([
  "client_tab_records",
  "pulse_client_tab_blueprints",
  "master_sheet_grids",
  "pulse_master_comparisons",
  "client_jobs",
  "client_outgoings",
  "client_salaries",
  "client_budgets_and_targets",
  "client_cash_balances",
  "pulse_master_sync_configs",
  "pulse_recon_configs",
  "pulse_financial_configs",
]);

export const HIGH_VOLUME_TABLES = new Set([
  "pulse_jobs",
  "pulse_job_invoices",
  "pulse_job_expenses",
  "pulse_retainer_periods",
  "pulse_sheet_bridge_layout_map",
  "pulse_outgoing_period_transactions",
  "pulse_external_crm_rows",
  "pulse_bank_recon_breakdowns",
  "pulse_metric_series",
  "pulse_job_period_recognitions",
  "accounting_invoices",
  "accounting_direct_costs",
  "bank_recon_items",
  "alert_memory",
  "pulse_pipeline_snapshot_items",
  "pulse_job_commission_instalments",
  "pulse_job_commissions",
  "pulse_cash_adjustment_items",
  "pulse_alerts",
  "pulse_pl_adjustments",
  "pulse_cash_adjustments",
  "pulse_discrepancies",
  "pulse_contractor_entries",
  "crm_deals_raw",
  "pulse_budget_items",
  "pulse_outgoing_items",
  "accounting_pl_lines",
  "bank_recon_learning_map",
  "time_entries_raw",
  "pulse_cash_bank_balances",
  "pulse_automation_logs",
  "pulse_execution_logs",
  "activity_logs",
  "pulse_notes",
  "pulse_note_replies",
  "pulse_cross_check_signoffs",
]);

export const WIDE_JSONB_TABLES = new Set([
  "pulse_calc_dag_states",
]);

function stripSqlComments(sql) {
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        while (i < sql.length && sql[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
        i += 2;
        out += " ";
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        out += "''";
        i += 2;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }
    out += ch;
    i++;
  }
  return out;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === "," && depth === 0) {
        parts.push(str.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function readBalancedParens(str, openIdx) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          return { inner: str.slice(openIdx + 1, i), endIdx: i };
        }
      }
    }
  }
  return null;
}

function readUntilSemicolon(str, startIdx) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    const next = str[i + 1];
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === ";" && depth === 0) {
        return { text: str.slice(startIdx, i), endIdx: i };
      }
    }
  }
  return { text: str.slice(startIdx), endIdx: str.length - 1 };
}

function normalizeIdentifier(raw) {
  const clean = String(raw || "").trim().replace(/^"+|"+$/g, "");
  return clean.toLowerCase();
}

function normalizeTableName(raw) {
  const parts = String(raw || "")
    .trim()
    .split(".")
    .map((p) => normalizeIdentifier(p))
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

const TABLE_CONSTRAINT_PREFIX_RE = /^(constraint|primary\s+key|unique|foreign\s+key|check|exclude|like)\b/i;

export function parseSupabaseMigrationsSchema(migrationsDir = null) {
  const candidateDirs = migrationsDir
    ? [migrationsDir]
    : [
        path.join(process.cwd(), "supabase", "migrations"),
        path.join(process.cwd(), "pulse-management-system", "supabase", "migrations"),
      ];
  const resolvedDir = candidateDirs.find((d) => fs.existsSync(d));
  if (!resolvedDir) {
    throw new Error(`Could not locate supabase/migrations directory (checked: ${candidateDirs.join(", ")})`);
  }

  const files = fs
    .readdirSync(resolvedDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  /** @type {Map<string, Set<string>>} */
  const tables = new Map();
  const views = new Set();

  for (const fileName of files) {
    const rawSql = fs.readFileSync(path.join(resolvedDir, fileName), "utf8");
    const sql = stripSqlComments(rawSql);

    // 1. CREATE TABLE [IF NOT EXISTS] [schema.]name ( ... )
    const createRe = /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)\s*\(/gi;
    let m;
    while ((m = createRe.exec(sql)) !== null) {
      const tableName = normalizeTableName(m[1]);
      const openParenIdx = m.index + m[0].length - 1;
      const block = readBalancedParens(sql, openParenIdx);
      if (!block || !tableName) continue;
      if (!tables.has(tableName)) tables.set(tableName, new Set());
      const cols = tables.get(tableName);
      for (const item of splitTopLevelCommas(block.inner)) {
        const trimmed = item.trim();
        if (!trimmed || TABLE_CONSTRAINT_PREFIX_RE.test(trimmed)) continue;
        const colMatch = trimmed.match(/^("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+/);
        if (colMatch) {
          cols.add(normalizeIdentifier(colMatch[1]));
        }
      }
    }

    // 2. CREATE [OR REPLACE] [MATERIALIZED] VIEW
    const viewRe = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)\s+AS\b/gi;
    while ((m = viewRe.exec(sql)) !== null) {
      const viewName = normalizeTableName(m[1]);
      if (viewName) views.add(viewName);
    }

    // 3. DROP TABLE [IF EXISTS] [schema.]name
    const dropRe = /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/gi;
    while ((m = dropRe.exec(sql)) !== null) {
      const tableName = normalizeTableName(m[1]);
      if (tableName) tables.delete(tableName);
    }

    // 4. ALTER TABLE [IF EXISTS] [ONLY] [schema.]name ...;
    const alterRe = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([a-zA-Z0-9_."]+)\s+/gi;
    while ((m = alterRe.exec(sql)) !== null) {
      const tableName = normalizeTableName(m[1]);
      const stmt = readUntilSemicolon(sql, m.index + m[0].length);
      if (!tableName) continue;
      if (!tables.has(tableName)) tables.set(tableName, new Set());
      const cols = tables.get(tableName);

      for (const clauseRaw of splitTopLevelCommas(stmt.text)) {
        const clause = clauseRaw.trim();
        if (!clause) continue;

        const addColM = clause.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|FOREIGN\b|CHECK\b|EXCLUDE\b)("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+/i);
        if (addColM) {
          cols.add(normalizeIdentifier(addColM[1]));
          continue;
        }

        const dropColM = clause.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?!CONSTRAINT\b)("?[a-zA-Z_][a-zA-Z0-9_]*"?)(?:\s|$)/i);
        if (dropColM) {
          cols.delete(normalizeIdentifier(dropColM[1]));
          continue;
        }

        const renameColM = clause.match(/^RENAME\s+(?:COLUMN\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+TO\s+("?[a-zA-Z_][a-zA-Z0-9_]*"?)/i);
        if (renameColM) {
          const oldName = normalizeIdentifier(renameColM[1]);
          const newName = normalizeIdentifier(renameColM[2]);
          cols.delete(oldName);
          cols.add(newName);
        }
      }
    }
  }

  return {
    migrationsDir: resolvedDir,
    migrationCount: files.length,
    tables,
    views,
  };
}
