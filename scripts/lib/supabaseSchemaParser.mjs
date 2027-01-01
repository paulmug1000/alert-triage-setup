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
  "pulse_retainer_rate_tiers",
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
  "pulse_bank_recon_rules",
  "pulse_bank_recon_item_splits",
  "pulse_matching_affinities",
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
  "pulse_contractor_commitments",
  "pulse_direct_cost_allocations",
  "pulse_payment_tranches",
  "pulse_job_recognition_schedules",
  "pulse_employee_terms",
  "pulse_director_dividend_schedules",
  "pulse_director_dividend_items",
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

function serializeSchemaForCache(fingerprint, schema) {
  /** @type {Record<string, string[]>} */
  const tablesObj = {};
  for (const [tbl, cols] of schema.tables.entries()) {
    tablesObj[tbl] = [...cols];
  }
  /** @type {Record<string, Record<string, { sqlType: string, nullable: boolean, hasDefault: boolean }>>} */
  const columnTypesObj = {};
  for (const [tbl, colsMap] of schema.columnTypes.entries()) {
    /** @type {Record<string, { sqlType: string, nullable: boolean, hasDefault: boolean }>} */
    const inner = {};
    for (const [col, meta] of colsMap.entries()) {
      inner[col] = meta;
    }
    columnTypesObj[tbl] = inner;
  }
  /** @type {Record<string, { params: string[], hasVariadic: boolean, fileName: string, bodySql: string }>} */
  const functionsObj = {};
  if (schema.functions instanceof Map) {
    for (const [fnName, meta] of schema.functions.entries()) {
      functionsObj[fnName] = {
        params: Array.isArray(meta.params) ? [...meta.params] : [],
        hasVariadic: Boolean(meta.hasVariadic),
        fileName: String(meta.fileName || ""),
        bodySql: String(meta.bodySql || ""),
      };
    }
  }
  /** @type {Record<string, Record<string, string[]>>} */
  const enumChecksObj = {};
  if (schema.enumChecks instanceof Map) {
    for (const [tbl, colMap] of schema.enumChecks.entries()) {
      /** @type {Record<string, string[]>} */
      const inner = {};
      for (const [col, valsSet] of colMap.entries()) {
        inner[col] = [...valsSet];
      }
      enumChecksObj[tbl] = inner;
    }
  }
  /** @type {Record<string, string[]>} */
  const partialUniqueObj = {};
  if (schema.partialUniqueIndexes instanceof Map) {
    for (const [tbl, tuplesSet] of schema.partialUniqueIndexes.entries()) {
      partialUniqueObj[tbl] = [...tuplesSet];
    }
  }
  /** @type {Record<string, string[]>} */
  const fullUniqueObj = {};
  if (schema.fullUniqueTuples instanceof Map) {
    for (const [tbl, tuplesSet] of schema.fullUniqueTuples.entries()) {
      fullUniqueObj[tbl] = [...tuplesSet];
    }
  }
  return JSON.stringify({
    v: 4,
    fingerprint,
    migrationCount: schema.migrationCount,
    tables: tablesObj,
    columnTypes: columnTypesObj,
    views: [...schema.views],
    functions: functionsObj,
    strippedMigrations: schema.strippedMigrations,
    enumChecks: enumChecksObj,
    partialUniqueIndexes: partialUniqueObj,
    fullUniqueTuples: fullUniqueObj,
    rpcInsertColumnsRegressions: Array.isArray(schema.rpcInsertColumnsRegressions)
      ? schema.rpcInsertColumnsRegressions
      : [],
  });
}

function deserializeSchemaFromCache(rawJson, resolvedDir, expectedFingerprint) {
  const parsed = JSON.parse(rawJson);
  if (!parsed || parsed.v !== 4 || parsed.fingerprint !== expectedFingerprint) return null;
  if (
    !parsed.tables ||
    !parsed.columnTypes ||
    !Array.isArray(parsed.views) ||
    !parsed.functions ||
    typeof parsed.functions !== "object" ||
    !Array.isArray(parsed.strippedMigrations)
  ) {
    return null;
  }
  /** @type {Map<string, Set<string>>} */
  const tables = new Map();
  for (const [tbl, cols] of Object.entries(parsed.tables)) {
    tables.set(tbl, new Set(Array.isArray(cols) ? cols : []));
  }
  /** @type {Map<string, Map<string, { sqlType: string, nullable: boolean, hasDefault: boolean }>>} */
  const columnTypes = new Map();
  for (const [tbl, colsObj] of Object.entries(parsed.columnTypes)) {
    /** @type {Map<string, { sqlType: string, nullable: boolean, hasDefault: boolean }>} */
    const inner = new Map();
    if (colsObj && typeof colsObj === "object") {
      for (const [col, meta] of Object.entries(colsObj)) {
        inner.set(col, {
          sqlType: meta?.sqlType || "TEXT",
          nullable: meta?.nullable !== false,
          hasDefault: Boolean(meta?.hasDefault),
        });
      }
    }
    columnTypes.set(tbl, inner);
  }
  /** @type {Map<string, { params: string[], hasVariadic: boolean, fileName: string, bodySql: string }>} */
  const functions = new Map();
  for (const [fnName, meta] of Object.entries(parsed.functions)) {
    if (meta && typeof meta === "object") {
      functions.set(fnName, {
        params: Array.isArray(meta.params) ? meta.params : [],
        hasVariadic: Boolean(meta.hasVariadic),
        fileName: String(meta.fileName || ""),
        bodySql: String(meta.bodySql || ""),
      });
    }
  }
  /** @type {Map<string, Map<string, Set<string>>>} */
  const enumChecks = new Map();
  if (parsed.enumChecks && typeof parsed.enumChecks === "object") {
    for (const [tbl, colsObj] of Object.entries(parsed.enumChecks)) {
      const inner = new Map();
      if (colsObj && typeof colsObj === "object") {
        for (const [col, arr] of Object.entries(colsObj)) {
          if (Array.isArray(arr)) inner.set(col, new Set(arr));
        }
      }
      enumChecks.set(tbl, inner);
    }
  }
  /** @type {Map<string, Set<string>>} */
  const partialUniqueIndexes = new Map();
  if (parsed.partialUniqueIndexes && typeof parsed.partialUniqueIndexes === "object") {
    for (const [tbl, arr] of Object.entries(parsed.partialUniqueIndexes)) {
      if (Array.isArray(arr)) partialUniqueIndexes.set(tbl, new Set(arr));
    }
  }
  /** @type {Map<string, Set<string>>} */
  const fullUniqueTuples = new Map();
  if (parsed.fullUniqueTuples && typeof parsed.fullUniqueTuples === "object") {
    for (const [tbl, arr] of Object.entries(parsed.fullUniqueTuples)) {
      if (Array.isArray(arr)) fullUniqueTuples.set(tbl, new Set(arr));
    }
  }
  return {
    migrationsDir: resolvedDir,
    migrationCount: Number(parsed.migrationCount) || parsed.strippedMigrations.length,
    tables,
    columnTypes,
    views: new Set(parsed.views),
    functions,
    strippedMigrations: parsed.strippedMigrations,
    enumChecks,
    partialUniqueIndexes,
    fullUniqueTuples,
    rpcInsertColumnsRegressions: Array.isArray(parsed.rpcInsertColumnsRegressions)
      ? parsed.rpcInsertColumnsRegressions
      : [],
  };
}

function isPublicOrUnqualifiedSchema(rawName) {
  const parts = String(rawName || "")
    .trim()
    .split(".")
    .map((p) => normalizeIdentifier(p))
    .filter(Boolean);
  if (parts.length <= 1) return true;
  return parts[0] === "public";
}

function readFunctionBodyAfterParams(sql, startIdx) {
  let i = startIdx;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        i += 2;
        continue;
      }
      inSingle = !inSingle;
      i++;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i++;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === ";" && depth === 0) {
        return "";
      } else if (ch === "$") {
        const tagMatch = sql.slice(i).match(/^(\$[A-Za-z0-9_]*\$)/);
        if (tagMatch) {
          const tag = tagMatch[1];
          const bodyStart = i + tag.length;
          const closeIdx = sql.indexOf(tag, bodyStart);
          if (closeIdx !== -1) {
            return sql.slice(bodyStart, closeIdx);
          }
          return "";
        }
      }
    }
    i++;
  }
  return "";
}

function parseSqlFunctionParams(paramsInner) {
  const params = [];
  let hasVariadic = false;
  for (const rawItem of splitTopLevelCommas(paramsInner)) {
    let item = rawItem.trim();
    if (!item) continue;
    // Skip PostgreSQL OUT-only parameters (return columns, not callable RPC input args).
    if (/^OUT\s+/i.test(item)) continue;
    if (/^VARIADIC\s+/i.test(item)) {
      hasVariadic = true;
      item = item.replace(/^VARIADIC\s+/i, "");
    } else {
      item = item.replace(/^(?:IN|INOUT)\s+/i, "");
    }
    const pm = item.match(/^("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+(.+)$/s);
    if (pm) {
      params.push(normalizeIdentifier(pm[1]));
    }
  }
  return { params, hasVariadic };
}

/**
 * Compares `INSERT INTO public.<table> (<colList>)` statements between a previous
 * SQL function body and its replacement body, returning any `NOT NULL` or
 * `original_send_date` / `original_received_date` columns that disappeared.
 * @param {string} prevBodySql
 * @param {string} nextBodySql
 * @param {Map<string, Map<string, { sqlType: string, nullable: boolean, hasDefault?: boolean }>>} [columnTypes]
 * @returns {Array<{ table: string, droppedColumn: string }>}
 */
export function detectRpcDroppedInsertColumns(prevBodySql, nextBodySql, columnTypes = null) {
  const parseInserts = (body) => {
    /** @type {Map<string, Set<string>>} */
    const map = new Map();
    const clean = stripSqlComments(String(body || ""));
    const re = /\bINSERT\s+INTO\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?\s*\(([^)]+)\)/gi;
    let m;
    while ((m = re.exec(clean)) !== null) {
      const tbl = m[1].toLowerCase();
      if (!map.has(tbl)) map.set(tbl, new Set());
      const colsSet = map.get(tbl);
      for (const rawCol of m[2].split(",")) {
        const col = normalizeIdentifier(rawCol);
        if (col) colsSet.add(col);
      }
    }
    return map;
  };
  const prevMap = parseInserts(prevBodySql);
  const nextMap = parseInserts(nextBodySql);
  const dropped = [];
  for (const [tbl, prevCols] of prevMap.entries()) {
    const nextCols = nextMap.get(tbl);
    if (!nextCols) continue;
    const tCols = columnTypes?.get(tbl) || null;
    for (const col of prevCols) {
      if (nextCols.has(col)) continue;
      if (tCols && !tCols.has(col)) continue;
      const isWatchCol =
        col === "original_send_date" ||
        col === "original_received_date" ||
        col === "field_notes" ||
        col === "cost_category" ||
        col.endsWith("_id");
      const isNotNull = tCols?.get(col)?.nullable === false;
      const isLiveBusinessCol = Boolean(tCols?.has(col) && col !== "created_at" && col !== "updated_at");
      if (isWatchCol || isNotNull || isLiveBusinessCol) {
        dropped.push({ table: tbl, droppedColumn: col });
      }
    }
  }
  return dropped;
}

function parseSimpleEnumCheck_(text) {
  const m = String(text || "").match(
    /\bCHECK\s*\(\s*"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s+IN\s*\(([^)]+)\)\s*\)/i
  );
  if (!m) return null;
  const col = normalizeIdentifier(m[1]);
  const rawItems = splitTopLevelCommas(m[2]);
  if (rawItems.length === 0) return null;
  const values = [];
  for (const it of rawItems) {
    const lit = it.trim().match(/^'([^']*)'$/);
    if (!lit) return null;
    values.push(lit[1]);
  }
  return { col, values };
}

function normalizeIndexColsTuple_(rawColsInner) {
  return splitTopLevelCommas(rawColsInner)
    .map((part) => normalizeIdentifier(part.trim().split(/\s+/)[0]))
    .filter(Boolean)
    .join(",");
}

function normalizeSortedUniqueTuple_(tuple) {
  return String(tuple || "")
    .split(",")
    .map((c) => normalizeIdentifier(c))
    .filter(Boolean)
    .sort()
    .join(",");
}

function collectSqlFunctionsFromMigration(sql, fileName, functionsMap, columnTypes = null, regressionsOut = null) {
  /** @type {Array<{ kind: "drop" | "create", index: number, rawName: string, openParenIdx?: number }>} */
  const events = [];
  const dropFnRe = /\bDROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/gi;
  let m;
  while ((m = dropFnRe.exec(sql)) !== null) {
    events.push({ kind: "drop", index: m.index, rawName: m[1] });
  }
  const createFnRe = /\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-zA-Z0-9_."]+)\s*\(/gi;
  while ((m = createFnRe.exec(sql)) !== null) {
    events.push({
      kind: "create",
      index: m.index,
      rawName: m[1],
      openParenIdx: m.index + m[0].length - 1,
    });
  }
  events.sort((a, b) => a.index - b.index);
  const migNumMatch = String(fileName || "").match(/^(\d+)/);
  const migNum = migNumMatch ? Number(migNumMatch[1]) : 0;
  for (const ev of events) {
    if (!isPublicOrUnqualifiedSchema(ev.rawName)) continue;
    const fnName = normalizeTableName(ev.rawName);
    if (!fnName) continue;
    if (ev.kind === "drop") {
      functionsMap.delete(fnName);
    } else if (typeof ev.openParenIdx === "number") {
      const paramsBlock = readBalancedParens(sql, ev.openParenIdx);
      if (!paramsBlock) continue;
      const { params, hasVariadic } = parseSqlFunctionParams(paramsBlock.inner);
      const bodySql = readFunctionBodyAfterParams(sql, paramsBlock.endIdx + 1);
      const prevMeta = functionsMap.get(fnName);
      if (prevMeta && regressionsOut && migNum >= 97) {
        const dropped = detectRpcDroppedInsertColumns(prevMeta.bodySql, bodySql, columnTypes);
        for (const d of dropped) {
          regressionsOut.push({ fnName, fileName, prevFileName: prevMeta.fileName, table: d.table, droppedColumn: d.droppedColumn });
        }
      }
      functionsMap.set(fnName, { params, hasVariadic, fileName, bodySql });
    }
  }
}

export function parseSupabaseMigrationsSchema(migrationsDir = null, { useCache = true } = {}) {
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

  const isRepoMigrationsDir = fs.existsSync(path.resolve(resolvedDir, "../../package.json"));
  const canUseDiskCache = useCache !== false && isRepoMigrationsDir;
  const cachePath = path.resolve(resolvedDir, "../../.next/cache/parsed-migrations-schema.json");
  let fingerprint = "";
  if (canUseDiskCache) {
    try {
      fingerprint = files
        .map((f) => {
          const st = fs.statSync(path.join(resolvedDir, f));
          return `${f}:${st.size}:${Math.trunc(st.mtimeMs)}`;
        })
        .join("|");
      if (fs.existsSync(cachePath)) {
        const cached = deserializeSchemaFromCache(
          fs.readFileSync(cachePath, "utf8"),
          resolvedDir,
          fingerprint
        );
        if (cached) return cached;
      }
    } catch {
      // Cache read/parse failure falls through cleanly to cold parse.
    }
  }

  /** @type {Map<string, Set<string>>} */
  const tables = new Map();
  /** @type {Map<string, Map<string, { sqlType: string, nullable: boolean, hasDefault?: boolean }>>} */
  const columnTypes = new Map();
  const views = new Set();
  /** @type {Map<string, { params: string[], hasVariadic: boolean, fileName: string, bodySql: string }>} */
  const functions = new Map();
  /** @type {Array<{ fileName: string, sql: string }>} */
  const strippedMigrations = [];
  /** @type {Map<string, Map<string, { col: string, values: string[] }>>} */
  const namedEnumChecks = new Map();
  /** @type {Map<string, Set<string>>} */
  const fullUniqueTuples = new Map();
  /** @type {Map<string, { table: string, tuple: string }>} */
  const partialUniqueByIdx = new Map();
  /** @type {Map<string, { table: string, tuple: string }>} */
  const fullUniqueByIdx = new Map();
  /** @type {Array<{ fnName: string, fileName: string, prevFileName: string, table: string, droppedColumn: string }>} */
  const rpcInsertColumnsRegressions = [];
  const addFullUnique = (tbl, tuple) => {
    if (!tbl || !tuple) return;
    if (!fullUniqueTuples.has(tbl)) fullUniqueTuples.set(tbl, new Set());
    fullUniqueTuples.get(tbl).add(normalizeSortedUniqueTuple_(tuple));
  };
  const recordEnumCheck = (tbl, constraintName, col, values) => {
    if (!tbl || !col || !values?.length) return;
    if (!namedEnumChecks.has(tbl)) namedEnumChecks.set(tbl, new Map());
    namedEnumChecks.get(tbl).set(String(constraintName || `anon_${tbl}_${col}`).toLowerCase(), { col, values });
  };

  const extractColDefMeta = (clauseText) => {
    const trimmed = String(clauseText || "").trim();
    const m = trimmed.match(/^("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+(.+)$/s);
    if (!m) return null;
    const colName = normalizeIdentifier(m[1]);
    const rest = m[2].trim();
    const typeMatch = rest.match(
      /^([a-zA-Z][a-zA-Z0-9_]*(?:\s+precision|\s+with(?:out)?\s+time\s+zone|\s+varying)?(?:\s*\([^)]*\))?(?:\s*\[\s*\])*)/i
    );
    const sqlType = typeMatch ? typeMatch[1].replace(/\s+/g, " ").trim() : "TEXT";
    const nullable = !/\b(?:NOT\s+NULL|PRIMARY\s+KEY)\b/i.test(rest);
    const hasDefault = /\b(?:DEFAULT|GENERATED\s+|SERIAL|BIGSERIAL|SMALLSERIAL)\b/i.test(rest);
    return { colName, sqlType, nullable, hasDefault };
  };

  for (const fileName of files) {
    const rawSql = fs.readFileSync(path.join(resolvedDir, fileName), "utf8");
    const sql = stripSqlComments(rawSql);
    strippedMigrations.push({ fileName, sql });

    // 1. CREATE TABLE [IF NOT EXISTS] [schema.]name ( ... )
    const createRe = /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)\s*\(/gi;
    let m;
    while ((m = createRe.exec(sql)) !== null) {
      const tableName = normalizeTableName(m[1]);
      const openParenIdx = m.index + m[0].length - 1;
      const block = readBalancedParens(sql, openParenIdx);
      if (!block || !tableName) continue;
      if (!tables.has(tableName)) tables.set(tableName, new Set());
      if (!columnTypes.has(tableName)) columnTypes.set(tableName, new Map());
      const cols = tables.get(tableName);
      const typesMap = columnTypes.get(tableName);
      for (const item of splitTopLevelCommas(block.inner)) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (TABLE_CONSTRAINT_PREFIX_RE.test(trimmed)) {
          const pkM = trimmed.match(/\bPRIMARY\s+KEY\s*\(([^)]+)\)/i);
          if (pkM) addFullUnique(tableName, normalizeIndexColsTuple_(pkM[1]));
          const uqM = trimmed.match(/\bUNIQUE\s*\(([^)]+)\)/i);
          if (uqM) addFullUnique(tableName, normalizeIndexColsTuple_(uqM[1]));
          const ec = parseSimpleEnumCheck_(trimmed);
          if (ec) {
            const cnM = trimmed.match(/^CONSTRAINT\s+"?([a-zA-Z0-9_]+)"?/i);
            recordEnumCheck(tableName, cnM ? cnM[1] : `${tableName}_${ec.col}_check`, ec.col, ec.values);
          }
          continue;
        }
        const meta = extractColDefMeta(trimmed);
        if (meta) {
          cols.add(meta.colName);
          typesMap.set(meta.colName, { sqlType: meta.sqlType, nullable: meta.nullable, hasDefault: meta.hasDefault });
          if (/\b(?:PRIMARY\s+KEY|UNIQUE)\b/i.test(trimmed)) addFullUnique(tableName, meta.colName);
          const ec = parseSimpleEnumCheck_(trimmed);
          if (ec) recordEnumCheck(tableName, `${tableName}_${meta.colName}_check`, meta.colName, ec.values);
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
      if (tableName) {
        tables.delete(tableName);
        columnTypes.delete(tableName);
      }
    }

    // 4. ALTER TABLE [IF EXISTS] [ONLY] [schema.]name ...;
    const alterRe = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([a-zA-Z0-9_."]+)\s+/gi;
    while ((m = alterRe.exec(sql)) !== null) {
      const tableName = normalizeTableName(m[1]);
      const stmt = readUntilSemicolon(sql, m.index + m[0].length);
      if (!tableName) continue;
      if (!tables.has(tableName)) tables.set(tableName, new Set());
      if (!columnTypes.has(tableName)) columnTypes.set(tableName, new Map());
      const cols = tables.get(tableName);
      const typesMap = columnTypes.get(tableName);

      for (const clauseRaw of splitTopLevelCommas(stmt.text)) {
        const clause = clauseRaw.trim();
        if (!clause) continue;

        const addColM = clause.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|FOREIGN\b|CHECK\b|EXCLUDE\b)(.+)$/is);
        if (addColM) {
          const meta = extractColDefMeta(addColM[1]);
          if (meta) {
            cols.add(meta.colName);
            typesMap.set(meta.colName, { sqlType: meta.sqlType, nullable: meta.nullable, hasDefault: meta.hasDefault });
          }
          continue;
        }

        const dropColM = clause.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?!CONSTRAINT\b)("?[a-zA-Z_][a-zA-Z0-9_]*"?)(?:\s|$)/i);
        if (dropColM) {
          const colName = normalizeIdentifier(dropColM[1]);
          cols.delete(colName);
          typesMap.delete(colName);
          continue;
        }

        const renameColM = clause.match(/^RENAME\s+(?:COLUMN\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+TO\s+("?[a-zA-Z_][a-zA-Z0-9_]*"?)/i);
        if (renameColM) {
          const oldName = normalizeIdentifier(renameColM[1]);
          const newName = normalizeIdentifier(renameColM[2]);
          cols.delete(oldName);
          cols.add(newName);
          const prevMeta = typesMap.get(oldName);
          typesMap.delete(oldName);
          if (prevMeta) typesMap.set(newName, prevMeta);
          continue;
        }

        const alterTypeM = clause.match(
          /^ALTER\s+(?:COLUMN\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+(?:SET\s+DATA\s+)?TYPE\s+([a-zA-Z][a-zA-Z0-9_]*(?:\s+precision|\s+with(?:out)?\s+time\s+zone|\s+varying)?(?:\s*\([^)]*\))?(?:\s*\[\s*\])*)/i
        );
        if (alterTypeM) {
          const colName = normalizeIdentifier(alterTypeM[1]);
          const nextType = alterTypeM[2].replace(/\s+/g, " ").trim();
          const prev = typesMap.get(colName) || { sqlType: nextType, nullable: true, hasDefault: false };
          typesMap.set(colName, { sqlType: nextType, nullable: prev.nullable, hasDefault: prev.hasDefault });
          continue;
        }

        const setDefaultM = clause.match(/^ALTER\s+(?:COLUMN\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+SET\s+DEFAULT\b/i);
        if (setDefaultM) {
          const colName = normalizeIdentifier(setDefaultM[1]);
          const prev = typesMap.get(colName);
          if (prev) typesMap.set(colName, { sqlType: prev.sqlType, nullable: prev.nullable, hasDefault: true });
          continue;
        }

        const dropDefaultM = clause.match(/^ALTER\s+(?:COLUMN\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+DROP\s+DEFAULT\b/i);
        if (dropDefaultM) {
          const colName = normalizeIdentifier(dropDefaultM[1]);
          const prev = typesMap.get(colName);
          if (prev) typesMap.set(colName, { sqlType: prev.sqlType, nullable: prev.nullable, hasDefault: false });
          continue;
        }

        const setNotNullM = clause.match(/^ALTER\s+(?:COLUMN\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+SET\s+NOT\s+NULL\b/i);
        if (setNotNullM) {
          const colName = normalizeIdentifier(setNotNullM[1]);
          const prev = typesMap.get(colName);
          if (prev) typesMap.set(colName, { sqlType: prev.sqlType, nullable: false, hasDefault: prev.hasDefault });
          continue;
        }

        const dropNotNullM = clause.match(/^ALTER\s+(?:COLUMN\s+)?("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+DROP\s+NOT\s+NULL\b/i);
        if (dropNotNullM) {
          const colName = normalizeIdentifier(dropNotNullM[1]);
          const prev = typesMap.get(colName);
          if (prev) typesMap.set(colName, { sqlType: prev.sqlType, nullable: true, hasDefault: prev.hasDefault });
          continue;
        }

        const dropConstM = clause.match(/^DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?("?[a-zA-Z0-9_]+"?)/i);
        if (dropConstM) {
          namedEnumChecks.get(tableName)?.delete(normalizeIdentifier(dropConstM[1]));
          continue;
        }

        const addConstCheckM = clause.match(/^ADD\s+(?:CONSTRAINT\s+"?([a-zA-Z0-9_]+)"?\s+)?CHECK\b/i);
        if (addConstCheckM) {
          const ec = parseSimpleEnumCheck_(clause);
          if (ec) recordEnumCheck(tableName, addConstCheckM[1] || `${tableName}_${ec.col}_check`, ec.col, ec.values);
          continue;
        }

        const addConstUqM = clause.match(/^ADD\s+(?:CONSTRAINT\s+"?[a-zA-Z0-9_]+"?\s+)?UNIQUE\s*\(([^)]+)\)/i);
        if (addConstUqM) addFullUnique(tableName, normalizeIndexColsTuple_(addConstUqM[1]));
      }
    }

    // 4b. DROP INDEX / CREATE UNIQUE INDEX (partial vs full)
    const dropIdxRe = /\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?:public\.)?"?([a-zA-Z0-9_]+)"?/gi;
    while ((m = dropIdxRe.exec(sql)) !== null) {
      const idxName = normalizeIdentifier(m[1]);
      partialUniqueByIdx.delete(idxName);
      fullUniqueByIdx.delete(idxName);
    }
    const createUqIdxRe = /\bCREATE\s+UNIQUE\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("?[a-zA-Z0-9_]+"?)\s+ON\s+(?:ONLY\s+)?([a-zA-Z0-9_."]+)\s*(?:USING\s+[a-zA-Z0-9_]+\s*)?\(/gi;
    while ((m = createUqIdxRe.exec(sql)) !== null) {
      const idxName = normalizeIdentifier(m[1]);
      const tbl = normalizeTableName(m[2]);
      const openIdx = m.index + m[0].length - 1;
      const parenBlock = readBalancedParens(sql, openIdx);
      if (!parenBlock) continue;
      const tuple = normalizeIndexColsTuple_(parenBlock.inner);
      if (!tbl || !tuple) continue;
      const tailStmt = readUntilSemicolon(sql, parenBlock.endIdx + 1);
      if (/\bWHERE\b/i.test(tailStmt.text)) {
        partialUniqueByIdx.set(idxName, { table: tbl, tuple });
      } else {
        fullUniqueByIdx.set(idxName, { table: tbl, tuple });
      }
    }

    // 5. DROP FUNCTION / CREATE [OR REPLACE] FUNCTION (in source-offset order)
    collectSqlFunctionsFromMigration(sql, fileName, functions, columnTypes, rpcInsertColumnsRegressions);
  }

  for (const { table, tuple } of fullUniqueByIdx.values()) addFullUnique(table, tuple);
  /** @type {Map<string, Set<string>>} */
  const partialUniqueIndexes = new Map();
  for (const { table, tuple } of partialUniqueByIdx.values()) {
    if (fullUniqueTuples.get(table)?.has(normalizeSortedUniqueTuple_(tuple))) continue;
    if (!partialUniqueIndexes.has(table)) partialUniqueIndexes.set(table, new Set());
    partialUniqueIndexes.get(table).add(tuple);
  }
  /** @type {Map<string, Map<string, Set<string>>>} */
  const enumChecks = new Map();
  for (const [tbl, cMap] of namedEnumChecks.entries()) {
    for (const { col, values } of cMap.values()) {
      if (!enumChecks.has(tbl)) enumChecks.set(tbl, new Map());
      const tblChecks = enumChecks.get(tbl);
      if (!tblChecks.has(col)) {
        tblChecks.set(col, new Set(values));
      } else {
        const nextAllowed = new Set(values);
        const existing = tblChecks.get(col);
        for (const v of existing) {
          if (!nextAllowed.has(v)) existing.delete(v);
        }
      }
    }
  }

  const schema = {
    migrationsDir: resolvedDir,
    migrationCount: files.length,
    tables,
    columnTypes,
    views,
    functions,
    strippedMigrations,
    enumChecks,
    partialUniqueIndexes,
    fullUniqueTuples,
    rpcInsertColumnsRegressions,
  };

  if (canUseDiskCache && fingerprint) {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const tmpPath = `${cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, serializeSchemaForCache(fingerprint, schema), "utf8");
      try {
        fs.renameSync(tmpPath, cachePath);
      } catch {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
    } catch {
      // Read-only filesystems skip disk cache silently.
    }
  }

  return schema;
}
