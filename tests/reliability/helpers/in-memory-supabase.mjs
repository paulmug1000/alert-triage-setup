import crypto from "node:crypto";
import { parseSupabaseMigrationsSchema } from "../../../scripts/lib/supabaseSchemaParser.mjs";

const DEFAULT_MAX_ROWS = 1000;
let _cachedMigrationSchema = null;
function getMigrationSchema() {
  if (!_cachedMigrationSchema) {
    _cachedMigrationSchema = parseSupabaseMigrationsSchema();
  }
  return _cachedMigrationSchema;
}

function validateStrictColumns(cols, allowedSet, tableName, op) {
  for (const rawCol of cols) {
    const clean = String(rawCol || "").split("->")[0].split("!")[0].trim().toLowerCase();
    if (!clean || clean === "*") continue;
    if (!allowedSet.has(clean)) {
      return {
        message: `column ${tableName}.${clean} does not exist (strictSchema ${op})`,
        code: "42703",
      };
    }
  }
  return null;
}

function splitTopLevelSelectItems(selectCols) {
  if (!selectCols || String(selectCols).trim() === "*") return [];
  const raw = String(selectCols);
  const items = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "(") depth++;
    else if (raw[i] === ")" && depth > 0) depth--;
    else if (raw[i] === "," && depth === 0) {
      items.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = raw.slice(start).trim();
  if (last) items.push(last);
  return items.filter(Boolean);
}

function parseStrictSelectCols(selectCols) {
  return splitTopLevelSelectItems(selectCols)
    .filter((it) => it && it !== "*" && !it.includes("("))
    .map((it) => {
      const colPart = it.includes(":") ? it.split(":").pop().trim() : it;
      return colPart.split("::")[0].split("->")[0].split("!")[0].trim();
    })
    .filter((c) => c && c !== "*" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c));
}

function parseEmbeddedRelations(selectCols) {
  const rels = [];
  for (const item of splitTopLevelSelectItems(selectCols)) {
    const openIdx = item.indexOf("(");
    if (openIdx === -1 || !item.endsWith(")")) continue;
    const head = item.slice(0, openIdx).trim();
    const inner = item.slice(openIdx + 1, -1).trim();
    const m = head.match(/^(?:([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*)?([a-zA-Z_][a-zA-Z0-9_]*)(?:!(inner|left))?$/);
    if (!m) continue;
    const [, alias, relTable, qualifier] = m;
    const cols = splitTopLevelSelectItems(inner)
      .filter((c) => c && c !== "*")
      .map((c) => {
        const colPart = c.includes(":") ? c.split(":").pop().trim() : c;
        return colPart.split("::")[0].split("->")[0].split("!")[0].trim();
      })
      .filter((c) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c));
    rels.push({
      propName: alias || relTable,
      tableName: relTable,
      isInner: qualifier === "inner",
      cols,
      rawInner: inner,
    });
  }
  return rels;
}

const EMBEDDED_REL_FK_BY_TABLE = new Map([
  ["pulse_jobs", "job_id"],
  ["pulse_retainer_series", "retainer_series_id"],
  ["pulse_retainer_periods", "retainer_period_id"],
  ["bank_recon_periods", "period_id"],
  ["clients", "client_id"],
  ["accounting_invoices", "accounting_invoice_id"],
  ["accounting_direct_costs", "accounting_direct_cost_id"],
]);

function clone(val) {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    const len = val.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) out[i] = clone(val[i]);
    return out;
  }
  if (val instanceof Date) return new Date(val.getTime());
  const proto = Object.getPrototypeOf(val);
  if (proto === Object.prototype || proto === null) {
    const out = proto === null ? Object.create(null) : {};
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      out[k] = clone(val[k]);
    }
    return out;
  }
  return structuredClone(val);
}

function normalizeConflictCols(onConflict) {
  if (!onConflict) return [];
  return String(onConflict)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOrExpression(expr) {
  const clauses = [];
  let current = "";
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    if (ch === "," && depth === 0) {
      if (current.trim()) clauses.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) clauses.push(current.trim());
  return clauses;
}

function readColumnOrJsonPath(row, colSpec) {
  if (!row || !colSpec) return undefined;
  const s = String(colSpec);
  if (Object.prototype.hasOwnProperty.call(row, s)) return row[s];
  if (s.includes("->>") || s.includes("->")) {
    const isText = s.includes("->>");
    const parts = s
      .split(/->>|->/)
      .map((p) => p.trim())
      .filter(Boolean);
    const [baseCol, ...pathParts] = parts;
    let cur = row?.[baseCol];
    for (const part of pathParts) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[part];
    }
    if (cur === undefined || cur === null) return cur;
    return isText ? String(cur) : cur;
  }
  if (!s.includes("->") && s.includes(".")) {
    const dotIdx = s.indexOf(".");
    const relKey = s.slice(0, dotIdx).trim();
    const relCol = s.slice(dotIdx + 1).trim();
    return row?.[relKey]?.[relCol];
  }
  return row?.[s];
}

function matchSimpleCondition(row, col, op, val) {
  const rowVal = readColumnOrJsonPath(row, col);
  switch (op) {
    case "eq":
      return rowVal === val;
    case "neq":
      return rowVal !== val;
    case "is":
      if (val === null) return rowVal === null || rowVal === undefined;
      return rowVal === val;
    case "in": {
      const list = Array.isArray(val) ? val : [];
      return list.includes(rowVal);
    }
    case "gte":
      return rowVal != null && rowVal >= val;
    case "lte":
      return rowVal != null && rowVal <= val;
    case "gt":
      return rowVal != null && rowVal > val;
    case "lt":
      return rowVal != null && rowVal < val;
    case "like":
    case "ilike": {
      if (rowVal == null) return false;
      const flags = op === "ilike" ? "i" : "";
      const escaped = String(val)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/%/g, ".*")
        .replace(/_/g, ".");
      return new RegExp(`^${escaped}$`, flags).test(String(rowVal));
    }
    default:
      return true;
  }
}

function extractOrExpressionCols(expr) {
  const cols = [];
  for (const rawClause of parseOrExpression(String(expr || ""))) {
    const trimmed = rawClause.trim();
    if (!trimmed) continue;
    if (/^(?:and|or)\s*\(/i.test(trimmed) && trimmed.endsWith(")")) {
      const inner = trimmed.slice(trimmed.indexOf("(") + 1, -1);
      cols.push(...extractOrExpressionCols(inner));
      continue;
    }
    const firstDot = trimmed.indexOf(".");
    if (firstDot === -1) continue;
    const col = trimmed.slice(0, firstDot).trim();
    const rest = trimmed.slice(firstDot + 1);
    const secondDot = rest.indexOf(".");
    if (secondDot === -1) continue;
    const op = rest.slice(0, secondDot).trim().toLowerCase();
    if (/^(?:eq|neq|gt|gte|lt|lte|like|ilike|is|in|not|cs|cd|ov)$/.test(op) && col) {
      cols.push(col);
    }
  }
  return cols;
}

function matchOrClause(row, clause) {
  const trimmed = String(clause || "").trim();
  if (/^and\s*\(/i.test(trimmed) && trimmed.endsWith(")")) {
    const inner = trimmed.slice(trimmed.indexOf("(") + 1, -1);
    const subClauses = parseOrExpression(inner);
    return subClauses.length > 0 && subClauses.every((c) => matchOrClause(row, c));
  }
  if (/^or\s*\(/i.test(trimmed) && trimmed.endsWith(")")) {
    const inner = trimmed.slice(trimmed.indexOf("(") + 1, -1);
    const subClauses = parseOrExpression(inner);
    return subClauses.some((c) => matchOrClause(row, c));
  }
  const firstDot = trimmed.indexOf(".");
  if (firstDot === -1) return false;
  const col = trimmed.slice(0, firstDot).trim();
  const rest = trimmed.slice(firstDot + 1);
  const secondDot = rest.indexOf(".");
  if (secondDot === -1) return false;
  const op = rest.slice(0, secondDot).trim();
  let rawVal = rest.slice(secondDot + 1).trim();
  if (op === "not") {
    const thirdDot = rawVal.indexOf(".");
    if (thirdDot === -1) return false;
    const innerOp = rawVal.slice(0, thirdDot).trim();
    const innerValRaw = rawVal.slice(thirdDot + 1).trim();
    const parsedInner = parsePostgrestScalar(innerValRaw, innerOp);
    return !matchSimpleCondition(row, col, innerOp, parsedInner);
  }
  const parsed = parsePostgrestScalar(rawVal, op);
  return matchSimpleCondition(row, col, op, parsed);
}

function parsePostgrestScalar(rawVal, op) {
  if (op === "in") {
    const inner = rawVal.replace(/^\(/, "").replace(/\)$/, "");
    if (!inner) return [];
    return inner.split(",").map((v) => v.trim().replace(/^"(.*)"$/, "$1"));
  }
  if (rawVal === "null") return null;
  if (rawVal === "true") return true;
  if (rawVal === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(rawVal)) return Number(rawVal);
  return rawVal.replace(/^"(.*)"$/, "$1");
}

const _projectorCache = new Map();

function compileRowProjector(selectCols) {
  const cacheKey = selectCols == null ? "*" : String(selectCols);
  const cached = _projectorCache.get(cacheKey);
  if (cached) return cached;

  let fn;
  const colsText = cacheKey.trim();
  if (!selectCols || colsText === "*") {
    fn = (row) => clone(row);
  } else {
    const topItems = splitTopLevelSelectItems(colsText);
    if (topItems.length === 0 || topItems.includes("*")) {
      fn = (row) => clone(row);
    } else if (colsText.includes("(") || colsText.includes("!")) {
      const embeddedRels = parseEmbeddedRelations(colsText);
      const scalarPairs = [];
      for (let i = 0; i < topItems.length; i++) {
        const part = topItems[i];
        if (part.includes("(")) continue;
        const colonIdx = part.indexOf(":");
        const srcCol = colonIdx !== -1 ? part.slice(colonIdx + 1).trim() : part;
        const dstCol = colonIdx !== -1 ? part.slice(0, colonIdx).trim() : part;
        scalarPairs.push([srcCol, dstCol]);
      }
      fn = (row) => {
        const out = {};
        for (let i = 0; i < embeddedRels.length; i++) {
          const propName = embeddedRels[i].propName;
          if (Object.prototype.hasOwnProperty.call(row, propName)) {
            out[propName] = clone(row[propName]);
          }
        }
        for (let i = 0; i < scalarPairs.length; i++) {
          const srcCol = scalarPairs[i][0];
          const dstCol = scalarPairs[i][1];
          out[dstCol] = Object.prototype.hasOwnProperty.call(row, srcCol) ? clone(row[srcCol]) : null;
        }
        return out;
      };
    } else {
      const parts = topItems.map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0 || parts.includes("*")) {
        fn = (row) => clone(row);
      } else {
        const pairs = parts.map((part) => {
          const colonIdx = part.indexOf(":");
          const srcCol = colonIdx !== -1 ? part.slice(colonIdx + 1).trim() : part;
          const dstCol = colonIdx !== -1 ? part.slice(0, colonIdx).trim() : part;
          return [srcCol, dstCol];
        });
        fn = (row) => {
          const out = {};
          for (let i = 0; i < pairs.length; i++) {
            const srcCol = pairs[i][0];
            const dstCol = pairs[i][1];
            out[dstCol] = Object.prototype.hasOwnProperty.call(row, srcCol) ? clone(row[srcCol]) : null;
          }
          return out;
        };
      }
    }
  }

  if (_projectorCache.size >= 500) _projectorCache.clear();
  _projectorCache.set(cacheKey, fn);
  return fn;
}

function projectRow(row, selectCols) {
  return compileRowProjector(selectCols)(row);
}

function isPlainCol(col) {
  return typeof col === "string" && !col.includes("->") && !col.includes(".");
}

function formatConflictScalar(v) {
  if (v === null) return "\0N";
  if (v === undefined) return "\0U";
  const t = typeof v;
  if (t === "string") return "s:" + v;
  if (t === "number") return "n:" + v;
  if (t === "boolean") return "b:" + v;
  return "j:" + JSON.stringify(v);
}

function buildConflictTupleKey(row, cols) {
  if (cols.length === 1) return formatConflictScalar(row[cols[0]]);
  let key = formatConflictScalar(row[cols[0]]);
  for (let i = 1; i < cols.length; i++) {
    key += "\u001f" + formatConflictScalar(row[cols[i]]);
  }
  return key;
}

export function createInMemorySupabase(seedTables = {}, options = {}) {
  const maxRows = Number.isFinite(options.maxRows) ? options.maxRows : DEFAULT_MAX_ROWS;
  const strictSchema = Boolean(options.strictSchema);
  const strictConstraints = options.strictConstraints !== false;
  const strictSeedSchema = Boolean(options.strictSeedSchema);
  const allowUnmigratedRpc = Boolean(options.allowUnmigratedRpc);
  const schemaObj = strictSchema || strictConstraints || strictSeedSchema ? getMigrationSchema() : null;
  const schemaTables = (strictSchema || strictSeedSchema) && schemaObj ? schemaObj.tables : null;
  const schemaColumnTypes = schemaObj ? schemaObj.columnTypes : null;
  const schemaFunctions = strictSchema && schemaObj ? schemaObj.functions : null;
  const schemaEnumChecks = (strictConstraints || strictSeedSchema) && schemaObj ? schemaObj.enumChecks : null;
  const schemaPartialUnique = strictConstraints && schemaObj ? schemaObj.partialUniqueIndexes : null;
  const schemaFullUnique = strictConstraints && schemaObj ? schemaObj.fullUniqueTuples : null;
  const tables = new Map();
  const conflictIndexes = new Map();
  const scopeBuckets = new Map();
  const buckets = new Map();
  const failureQueue = [];
  const opLog = [];
  const rpcHandlers = new Map(Object.entries(options.rpcHandlers || {}));
  const rpcHandlerOpts = new Map();

  function validateSeedRows(tableName, rows) {
    if (!strictSeedSchema || !Array.isArray(rows) || rows.length === 0) return;
    const tblLower = String(tableName || "").toLowerCase();
    const allowedCols = strictSchema && strictConstraints && schemaTables ? schemaTables.get(tblLower) : null;
    const enumMap = strictConstraints && schemaEnumChecks ? schemaEnumChecks.get(tblLower) : null;
    if (!allowedCols && !enumMap) return;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      if (allowedCols) {
        for (const k of Object.keys(row)) {
          const clean = String(k).trim().toLowerCase();
          if (clean && !allowedCols.has(clean)) {
            throw new Error(`column ${tableName}.${clean} does not exist (strictSchema seed)`);
          }
        }
      }
      if (enumMap) {
        for (const [colLower, allowedVals] of enumMap.entries()) {
          if (Object.prototype.hasOwnProperty.call(row, colLower)) {
            const ev = row[colLower];
            if (ev !== null && ev !== undefined && !allowedVals.has(String(ev))) {
              throw new Error(`new row for relation "${tableName}" violates check constraint on "${colLower}" (23514)`);
            }
          }
        }
      }
    }
  }

  function invalidateTableIndexes(tableName) {
    conflictIndexes.delete(tableName);
    scopeBuckets.delete(tableName);
  }

  for (const [tableName, rows] of Object.entries(seedTables || {})) {
    const arr = Array.isArray(rows) ? rows.map((r) => clone(r)) : [];
    validateSeedRows(tableName, arr);
    tables.set(tableName, arr);
  }

  if (options.storage && typeof options.storage === "object") {
    for (const [bucketName, files] of Object.entries(options.storage)) {
      const bMap = new Map();
      for (const [pathKey, content] of Object.entries(files || {})) {
        bMap.set(pathKey, typeof content === "string" ? content : JSON.stringify(content));
      }
      buckets.set(bucketName, bMap);
    }
  }

  function ensureTable(name) {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name);
  }

  function consumeFailure(table, op) {
    const idx = failureQueue.findIndex(
      (f) => (f.table === table || f.table === "*") && (f.op === op || f.op === "*")
    );
    if (idx === -1) return null;
    const [rule] = failureQueue.splice(idx, 1);
    if (rule.remaining && rule.remaining > 1) {
      failureQueue.splice(idx, 0, { ...rule, remaining: rule.remaining - 1 });
    }
    const errObj =
      rule.error instanceof Error
        ? { message: rule.error.message, code: rule.error.code || "MOCK_ERROR" }
        : typeof rule.error === "string"
          ? { message: rule.error, code: "MOCK_ERROR" }
          : rule.error || { message: `Injected ${op} failure on ${table}`, code: "MOCK_ERROR" };
    return errObj;
  }

  function buildQuery(tableName) {
    const state = {
      table: tableName,
      op: "select",
      selectCols: "*",
      selectOpts: {},
      hasSelectChain: false,
      payload: null,
      insertOpts: {},
      upsertOpts: {},
      filters: [],
      plainEqFilters: [],
      filterCols: [],
      orders: [],
      hasRange: false,
      rangeFrom: 0,
      rangeTo: Infinity,
      limitCount: null,
      mode: "many", // "many" | "single" | "maybeSingle"
    };

    const execute = async () => {
      const err = consumeFailure(state.table, state.op);
      opLog.push({
        table: state.table,
        op: state.op,
        filters: state.filters.length,
        hasRange: state.hasRange,
        rangeFrom: state.rangeFrom,
        rangeTo: state.rangeTo,
        error: err ? err.message : null,
      });
      if (err) {
        return { data: null, error: err, count: null, status: 500 };
      }

      const embeddedRels = state.op === "select" ? parseEmbeddedRelations(state.selectCols) : [];
      if (strictSchema && schemaTables) {
        const tableKey = String(state.table || "").toLowerCase();
        const allowedCols = schemaTables.get(tableKey);
        if (!allowedCols) {
          return {
            data: null,
            error: {
              message: `Could not find the table 'public.${state.table}' in the schema cache`,
              code: "PGRST205",
            },
            count: null,
            status: 404,
          };
        }
        const dottedFilterCols = [];
        const baseFilterCols = [];
        for (const fc of state.filterCols) {
          if (typeof fc === "string" && !fc.includes("->") && fc.includes(".")) {
            dottedFilterCols.push(fc);
          } else {
            baseFilterCols.push(fc);
          }
        }
        for (const rel of embeddedRels) {
          const relAllowedCols = schemaTables.get(String(rel.tableName || "").toLowerCase());
          if (!relAllowedCols) {
            return {
              data: null,
              error: {
                message: `Could not find the table 'public.${rel.tableName}' in the schema cache`,
                code: "PGRST205",
              },
              count: null,
              status: 404,
            };
          }
          const relColErr = validateStrictColumns(rel.cols, relAllowedCols, rel.tableName, state.op);
          if (relColErr) {
            return { data: null, error: relColErr, count: null, status: 400 };
          }
        }
        for (const dfc of dottedFilterCols) {
          const dotIdx = dfc.indexOf(".");
          const relKey = dfc.slice(0, dotIdx).trim();
          const relCol = dfc.slice(dotIdx + 1).trim();
          const matchedRel = embeddedRels.find((r) => r.propName === relKey || r.tableName === relKey);
          const relAllowedCols = matchedRel ? schemaTables.get(String(matchedRel.tableName || "").toLowerCase()) : null;
          if (!matchedRel || !relAllowedCols || !relAllowedCols.has(relCol.toLowerCase())) {
            return {
              data: null,
              error: {
                message: `column ${state.table}.${dfc} does not exist (strictSchema ${state.op})`,
                code: "42703",
              },
              count: null,
              status: 400,
            };
          }
        }
        const checkCols = [
          ...parseStrictSelectCols(state.selectCols),
          ...baseFilterCols,
          ...state.orders.map((o) => o.col),
        ];
        const colErr = validateStrictColumns(checkCols, allowedCols, state.table, state.op);
        if (colErr) {
          return { data: null, error: colErr, count: null, status: 400 };
        }
        if (state.payload && typeof state.payload === "object") {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const seenPayloadKeys = new Set();
          for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (!it || typeof it !== "object") continue;
            for (const k in it) {
              if (!Object.prototype.hasOwnProperty.call(it, k)) continue;
              if (seenPayloadKeys.has(k)) continue;
              seenPayloadKeys.add(k);
              const clean = (k.includes("->") || k.includes("!") ? k.split("->")[0].split("!")[0] : k)
                .trim()
                .toLowerCase();
              if (!clean || clean === "*") continue;
              if (!allowedCols.has(clean)) {
                return {
                  data: null,
                  error: {
                    message: `column ${state.table}.${clean} does not exist (strictSchema ${state.op})`,
                    code: "42703",
                  },
                  count: null,
                  status: 400,
                };
              }
            }
          }
        }
      }

      if (strictConstraints && (state.op === "insert" || state.op === "update" || state.op === "upsert") && state.payload && typeof state.payload === "object") {
        const tblLower = String(state.table || "").toLowerCase();
        const colTypesMap = schemaColumnTypes?.get(tblLower) || null;
        const enumMap = schemaEnumChecks?.get(tblLower) || null;
        const itemsArr = Array.isArray(state.payload) ? state.payload : [state.payload];

        if (state.op === "upsert") {
          const conflictCols = normalizeConflictCols(state.upsertOpts?.onConflict);
          if (conflictCols.length > 0) {
            const rawTuple = conflictCols.map((c) => c.toLowerCase()).join(",");
            const sortedTuple = [...conflictCols].map((c) => c.toLowerCase()).sort().join(",");
            const isPartial = Boolean(schemaPartialUnique?.get(tblLower)?.has(rawTuple));
            const hasFullSet = Boolean(schemaFullUnique && schemaFullUnique.size > 0);
            const tableFullSet = schemaFullUnique?.get(tblLower) || null;
            const isValidFull = !hasFullSet || Boolean(tableFullSet?.has(sortedTuple));
            if (isPartial || !isValidFull) {
              return {
                data: null,
                error: {
                  message: "there is no unique or exclusion constraint matching the ON CONFLICT specification",
                  code: "42P10",
                },
                count: null,
                status: 400,
              };
            }
          }
        }

        // Single-row & multi-row explicit null on NOT NULL columns + CHECK (col IN (...)) enum validation
        for (let i = 0; i < itemsArr.length; i++) {
          const item = itemsArr[i];
          if (!item || typeof item !== "object") continue;
          if (colTypesMap) {
            for (const [k, v] of Object.entries(item)) {
              if (v === null && colTypesMap.get(String(k).toLowerCase())?.nullable === false) {
                return {
                  data: null,
                  error: {
                    message: `null value in column "${k}" of relation "${state.table}" violates not-null constraint`,
                    code: "23502",
                  },
                  count: null,
                  status: 400,
                };
              }
            }
          }
          if (enumMap) {
            for (const [colLower, allowedVals] of enumMap.entries()) {
              if (Object.prototype.hasOwnProperty.call(item, colLower)) {
                const ev = item[colLower];
                if (ev !== null && ev !== undefined && !allowedVals.has(String(ev))) {
                  return {
                    data: null,
                    error: {
                      message: `new row for relation "${state.table}" violates check constraint on "${colLower}"`,
                      code: "23514",
                    },
                    count: null,
                    status: 400,
                  };
                }
              }
            }
          }
        }

        // PostgREST multi-row batch-key union NOT NULL check (defaultToNull !== false)
        if ((state.op === "insert" || state.op === "upsert") && itemsArr.length > 1) {
          const mutOpts = state.op === "upsert" ? state.upsertOpts : state.insertOpts;
          if (mutOpts?.defaultToNull !== false) {
            const unionKeys = new Set();
            for (const item of itemsArr) {
              if (!item || typeof item !== "object") continue;
              for (const k of Object.keys(item)) {
                if (item[k] !== undefined) unionKeys.add(k);
              }
            }
            for (const key of unionKeys) {
              const keyLower = String(key).trim().toLowerCase();
              const isNotNull = keyLower === "id" || (colTypesMap ? colTypesMap.get(keyLower)?.nullable === false : false);
              if (!isNotNull) continue;
              const missing = itemsArr.some(
                (x) => !x || typeof x !== "object" || !Object.prototype.hasOwnProperty.call(x, key) || x[key] === undefined || x[key] === null
              );
              if (missing) {
                return {
                  data: null,
                  error: {
                    message: `null value in column "${key}" of relation "${state.table}" violates not-null constraint`,
                    code: "23502",
                  },
                  count: null,
                  status: 400,
                };
              }
            }
          }
        }
      }

      const rows = ensureTable(state.table);
      const filters = state.filters;
      const filterLen = filters.length;
      const matchesFilters = (row) => {
        for (let fi = 0; fi < filterLen; fi++) {
          if (!filters[fi](row)) return false;
        }
        return true;
      };

      if (state.op === "select") {
        let joinedRows = rows;
        if (embeddedRels.length > 0) {
          const relMeta = embeddedRels.map((rel) => ({
            rel,
            fkCol: EMBEDDED_REL_FK_BY_TABLE.get(rel.tableName) || `${String(rel.tableName).replace(/s$/, "")}_id`,
            targetRows: ensureTable(rel.tableName),
            subProjector: compileRowProjector(rel.rawInner || "*"),
          }));
          joinedRows = [];
          for (let bi = 0; bi < rows.length; bi++) {
            const baseRow = rows[bi];
            const enriched = { ...baseRow };
            let keep = true;
            for (let ri = 0; ri < relMeta.length; ri++) {
              const { rel, fkCol, targetRows, subProjector } = relMeta[ri];
              const fkVal = baseRow?.[fkCol];
              const joined = fkVal != null ? targetRows.find((tr) => tr?.id === fkVal) || null : null;
              if (rel.isInner && !joined) {
                keep = false;
                break;
              }
              enriched[rel.propName] = joined ? subProjector(joined) : null;
            }
            if (keep) joinedRows.push(enriched);
          }
        }
        let sourceRows = joinedRows;
        if (embeddedRels.length === 0 && rows.length >= 250 && state.plainEqFilters.length > 0) {
          let scopeFilter = null;
          for (let fi = 0; fi < state.plainEqFilters.length; fi++) {
            if (state.plainEqFilters[fi].col === "statement_scope") {
              scopeFilter = state.plainEqFilters[fi];
              break;
            }
          }
          if (scopeFilter) {
            let sEntry = scopeBuckets.get(state.table);
            if (!sEntry || sEntry.rowsRef !== rows || sEntry.rowsLen !== rows.length) {
              const byScope = new Map();
              for (let ri = 0; ri < rows.length; ri++) {
                const r = rows[ri];
                const sv = r?.statement_scope;
                let arr = byScope.get(sv);
                if (!arr) {
                  arr = [];
                  byScope.set(sv, arr);
                }
                arr.push(r);
              }
              sEntry = { rowsRef: rows, rowsLen: rows.length, byScope };
              scopeBuckets.set(state.table, sEntry);
            }
            sourceRows = sEntry.byScope.get(scopeFilter.val) || [];
          }
        }

        let matched;
        if (filterLen === 0) {
          matched = sourceRows;
        } else {
          matched = [];
          for (let i = 0; i < sourceRows.length; i++) {
            const row = sourceRows[i];
            let ok = true;
            for (let j = 0; j < filterLen; j++) {
              if (!filters[j](row)) {
                ok = false;
                break;
              }
            }
            if (ok) matched.push(row);
          }
        }
        const totalMatched = matched.length;

        if (state.orders.length > 0) {
          if (matched === sourceRows) matched = [...matched];
          if (state.orders.length === 1) {
            const ord = state.orders[0];
            const col = ord.col;
            const ascending = ord.ascending;
            const nullsFirst = ord.nullsFirst;
            matched.sort((a, b) => {
              const av = a?.[col];
              const bv = b?.[col];
              if (av === bv) return 0;
              if (av == null) return nullsFirst ? -1 : 1;
              if (bv == null) return nullsFirst ? 1 : -1;
              const cmp = av < bv ? -1 : 1;
              return ascending ? cmp : -cmp;
            });
          } else {
            const orders = state.orders;
            matched.sort((a, b) => {
              for (let oi = 0; oi < orders.length; oi++) {
                const ord = orders[oi];
                const av = a?.[ord.col];
                const bv = b?.[ord.col];
                if (av === bv) continue;
                if (av == null) return ord.nullsFirst ? -1 : 1;
                if (bv == null) return ord.nullsFirst ? 1 : -1;
                const cmp = av < bv ? -1 : 1;
                return ord.ascending ? cmp : -cmp;
              }
              return 0;
            });
          }
        }

        if (state.selectOpts?.head === true) {
          return {
            data: null,
            error: null,
            count: state.selectOpts.count === "exact" ? totalMatched : null,
            status: 200,
          };
        }

        let sliced;
        if (state.hasRange) {
          const start = Math.max(0, Number(state.rangeFrom) || 0);
          const requestedEnd = Number(state.rangeTo);
          const cappedEnd = Number.isFinite(requestedEnd)
            ? Math.min(requestedEnd, start + maxRows - 1)
            : start + maxRows - 1;
          sliced = matched.slice(start, cappedEnd + 1);
        } else {
          const cap =
            state.limitCount !== null && Number.isFinite(state.limitCount)
              ? Math.min(Math.max(0, state.limitCount), maxRows)
              : maxRows;
          sliced = matched.slice(0, cap);
        }

        const project = compileRowProjector(state.selectCols);
        const projected = new Array(sliced.length);
        for (let i = 0; i < sliced.length; i++) {
          projected[i] = project(sliced[i]);
        }
        const countVal = state.selectOpts?.count === "exact" ? totalMatched : null;

        if (state.mode === "single") {
          if (projected.length !== 1) {
            return {
              data: null,
              error: {
                message:
                  projected.length === 0
                    ? "JSON object requested, multiple (or no) rows returned"
                    : "JSON object requested, multiple rows returned",
                code: "PGRST116",
              },
              count: countVal,
              status: 406,
            };
          }
          return { data: projected[0], error: null, count: countVal, status: 200 };
        }
        if (state.mode === "maybeSingle") {
          if (projected.length > 1) {
            return {
              data: null,
              error: {
                message: "JSON object requested, multiple rows returned",
                code: "PGRST116",
              },
              count: countVal,
              status: 406,
            };
          }
          return { data: projected[0] ?? null, error: null, count: countVal, status: 200 };
        }
        return { data: projected, error: null, count: countVal, status: 200 };
      }

      if (state.op === "insert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const tblLower = String(state.table || "").toLowerCase();
        const colTypesMap = strictConstraints ? schemaColumnTypes?.get(tblLower) || null : null;
        if (strictConstraints && colTypesMap) {
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (!item || typeof item !== "object") continue;
            for (const [colName, meta] of colTypesMap.entries()) {
              if (colName === "id" || meta.nullable !== false || meta.hasDefault) continue;
              if (!Object.prototype.hasOwnProperty.call(item, colName) || item[colName] === undefined) {
                return {
                  data: null,
                  error: {
                    message: `null value in column "${colName}" of relation "${state.table}" violates not-null constraint`,
                    code: "23502",
                  },
                  count: null,
                  status: 400,
                };
              }
            }
          }
        }
        const unionKeys =
          items.length > 1 && state.insertOpts?.defaultToNull !== false
            ? new Set(items.flatMap((it) => (it && typeof it === "object" ? Object.keys(it).filter((k) => it[k] !== undefined) : [])))
            : null;
        const checkAffinityConstraints = (record, targetRows, ignoreRowIdx = -1) => {
          const tup = `${record.client_id}||${record.affinity_kind}||${record.source_key}||${record.context_key ?? ""}||${record.target_kind}||${record.target_key}`;
          for (let ri = 0; ri < targetRows.length; ri++) {
            if (ri === ignoreRowIdx) continue;
            const r = targetRows[ri];
            if (!r) continue;
            if (`${r.client_id}||${r.affinity_kind}||${r.source_key}||${r.context_key ?? ""}||${r.target_kind}||${r.target_key}` === tup) {
              return { data: null, error: { message: 'duplicate key value violates unique constraint "uq_pulse_matching_affinities_tuple"', code: "23505" }, count: null, status: 409 };
            }
          }
          const fkChecks = [
            ["target_job_id", "pulse_jobs"],
            ["target_retainer_series_id", "pulse_retainer_series"],
            ["target_outgoing_item_id", "pulse_outgoing_items"],
          ];
          for (const [fkCol, fkTbl] of fkChecks) {
            if (record[fkCol]) {
              const refRows = ensureTable(fkTbl);
              if (!refRows.some((rr) => rr.id === record[fkCol])) {
                return { data: null, error: { message: `insert or update on table "pulse_matching_affinities" violates foreign key constraint on "${fkCol}"`, code: "23503" }, count: null, status: 409 };
              }
            }
          }
          return null;
        };

        const staged = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (!item || typeof item !== "object") continue;
          const record = clone(item);
          if (unionKeys) {
            for (const uk of unionKeys) {
              if (record[uk] === undefined) record[uk] = null;
            }
          }
          if (tblLower === "pulse_matching_affinities") {
            const cErr = checkAffinityConstraints(record, rows.concat(staged));
            if (cErr) return cErr;
          }
          if (record.id === undefined) record.id = crypto.randomUUID();
          if (record.created_at === undefined) record.created_at = new Date().toISOString();
          staged.push(record);
        }
        for (let i = 0; i < staged.length; i++) rows.push(staged[i]);
        if (staged.length > 0) invalidateTableIndexes(state.table);
        return formatMutationResult(staged);
      }

      if (state.op === "upsert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const tblLower = String(state.table || "").toLowerCase();
        const colTypesMap = strictConstraints ? schemaColumnTypes?.get(tblLower) || null : null;
        const conflictCols = normalizeConflictCols(state.upsertOpts?.onConflict);
        const effectiveConflictCols = conflictCols.length > 0 ? conflictCols : ["id"];
        const ignoreDuplicates = Boolean(state.upsertOpts?.ignoreDuplicates);
        const checkAffinityConstraints = (record, targetRows, ignoreRowIdx = -1) => {
          const tup = `${record.client_id}||${record.affinity_kind}||${record.source_key}||${record.context_key ?? ""}||${record.target_kind}||${record.target_key}`;
          for (let ri = 0; ri < targetRows.length; ri++) {
            if (ri === ignoreRowIdx) continue;
            const r = targetRows[ri];
            if (!r) continue;
            if (`${r.client_id}||${r.affinity_kind}||${r.source_key}||${r.context_key ?? ""}||${r.target_kind}||${r.target_key}` === tup) {
              return { data: null, error: { message: 'duplicate key value violates unique constraint "uq_pulse_matching_affinities_tuple"', code: "23505" }, count: null, status: 409 };
            }
          }
          for (const [fkCol, fkTbl] of [["target_job_id", "pulse_jobs"], ["target_retainer_series_id", "pulse_retainer_series"], ["target_outgoing_item_id", "pulse_outgoing_items"]]) {
            if (record[fkCol]) {
              const refRows = ensureTable(fkTbl);
              if (!refRows.some((rr) => rr.id === record[fkCol])) {
                return { data: null, error: { message: `insert or update on table "pulse_matching_affinities" violates foreign key constraint on "${fkCol}"`, code: "23503" }, count: null, status: 409 };
              }
            }
          }
          return null;
        };
        if (!ignoreDuplicates) {
          const seenConflictKeys = new Set();
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (!item || typeof item !== "object") continue;
            let hasAllCols = true;
            for (let ci = 0; ci < effectiveConflictCols.length; ci++) {
              const v = item[effectiveConflictCols[ci]];
              if (v === undefined || v === null) {
                hasAllCols = false;
                break;
              }
            }
            if (!hasAllCols) continue;
            const tupleKey = buildConflictTupleKey(item, effectiveConflictCols);
            if (seenConflictKeys.has(tupleKey)) {
              return {
                data: null,
                error: {
                  message: "ON CONFLICT DO UPDATE command cannot affect row a second time",
                  code: "21000",
                },
                count: null,
                status: 500,
              };
            }
            seenConflictKeys.add(tupleKey);
          }
        }
        const upserted = [];
        const specKey = effectiveConflictCols.join("\u001f");
        let tblIdx = conflictIndexes.get(state.table);
        if (!tblIdx || tblIdx.rowsRef !== rows || tblIdx.rowsLen !== rows.length) {
          tblIdx = { rowsRef: rows, rowsLen: rows.length, bySpec: new Map() };
          conflictIndexes.set(state.table, tblIdx);
        }
        const buildSpecIndex = () => {
          const m = new Map();
          for (let ri = 0; ri < rows.length; ri++) {
            const r = rows[ri];
            if (!r) continue;
            let allNonNull = true;
            for (let ci = 0; ci < effectiveConflictCols.length; ci++) {
              const v = r[effectiveConflictCols[ci]];
              if (v === undefined || v === null) {
                allNonNull = false;
                break;
              }
            }
            if (allNonNull) m.set(buildConflictTupleKey(r, effectiveConflictCols), ri);
          }
          tblIdx.bySpec.set(specKey, m);
          return m;
        };
        let indexMap = tblIdx.bySpec.get(specKey) || buildSpecIndex();

        const upsertUnionKeys =
          items.length > 1 && state.upsertOpts?.defaultToNull !== false
            ? new Set(items.flatMap((it) => (it && typeof it === "object" ? Object.keys(it).filter((k) => it[k] !== undefined) : [])))
            : null;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (!item || typeof item !== "object") continue;
          const incoming = clone(item);
          if (upsertUnionKeys) {
            for (const uk of upsertUnionKeys) {
              if (incoming[uk] === undefined) incoming[uk] = null;
            }
          }
          let existingIdx = -1;
          let conflictKey = null;
          let hasConflictLookup = false;
          if (conflictCols.length > 0) {
            hasConflictLookup = true;
            for (let ci = 0; ci < conflictCols.length; ci++) {
              const cv = incoming[conflictCols[ci]];
              if (cv === undefined || cv === null) {
                hasConflictLookup = false;
                break;
              }
            }
          } else if (incoming.id !== undefined && incoming.id !== null) {
            hasConflictLookup = true;
          }

          if (hasConflictLookup) {
            conflictKey = buildConflictTupleKey(incoming, effectiveConflictCols);
            let candIdx = indexMap.get(conflictKey);
            if (candIdx !== undefined) {
              const candRow = rows[candIdx];
              let matches = Boolean(candRow);
              if (matches) {
                for (let ci = 0; ci < effectiveConflictCols.length; ci++) {
                  const c = effectiveConflictCols[ci];
                  if (candRow[c] !== incoming[c]) {
                    matches = false;
                    break;
                  }
                }
              }
              if (!matches) {
                indexMap = buildSpecIndex();
                candIdx = indexMap.get(conflictKey);
              }
            }
            if (candIdx !== undefined) existingIdx = candIdx;
          }

          if (existingIdx !== -1) {
            if (!ignoreDuplicates) {
              const merged = { ...rows[existingIdx], ...incoming };
              if (tblLower === "pulse_matching_affinities") {
                const cErr = checkAffinityConstraints(merged, rows, existingIdx);
                if (cErr) return cErr;
              }
              rows[existingIdx] = merged;
              upserted.push(rows[existingIdx]);
            }
          } else {
            if (strictConstraints && colTypesMap) {
              for (const [colName, meta] of colTypesMap.entries()) {
                if (colName === "id" || meta.nullable !== false || meta.hasDefault) continue;
                if (!Object.prototype.hasOwnProperty.call(incoming, colName) || incoming[colName] === undefined) {
                  return {
                    data: null,
                    error: {
                      message: `null value in column "${colName}" of relation "${state.table}" violates not-null constraint`,
                      code: "23502",
                    },
                    count: null,
                    status: 400,
                  };
                }
              }
            }
            if (tblLower === "pulse_matching_affinities") {
              const cErr = checkAffinityConstraints(incoming, rows, -1);
              if (cErr) return cErr;
            }
            if (incoming.id === undefined) incoming.id = crypto.randomUUID();
            const nextIdx = rows.length;
            rows.push(incoming);
            if (conflictKey !== null) {
              indexMap.set(conflictKey, nextIdx);
            } else if (conflictCols.length === 0 && incoming.id !== undefined && incoming.id !== null) {
              indexMap.set(buildConflictTupleKey(incoming, effectiveConflictCols), nextIdx);
            }
            upserted.push(incoming);
          }
        }
        tblIdx.rowsLen = rows.length;
        if (upserted.length > 0) scopeBuckets.delete(state.table);
        if (tblIdx.bySpec.size > 1) {
          for (const k of tblIdx.bySpec.keys()) {
            if (k !== specKey) tblIdx.bySpec.delete(k);
          }
        }
        return formatMutationResult(upserted);
      }

      if (state.op === "update") {
        const tblLower = String(state.table || "").toLowerCase();
        const planned = [];
        for (let i = 0; i < rows.length; i++) {
          if (matchesFilters(rows[i])) {
            planned.push({ idx: i, nextRow: { ...rows[i], ...clone(state.payload) } });
          }
        }
        if (tblLower === "pulse_matching_affinities" && planned.length > 0) {
          const virtualRows = rows.slice();
          for (const p of planned) virtualRows[p.idx] = p.nextRow;
          for (const p of planned) {
            const tup = `${p.nextRow.client_id}||${p.nextRow.affinity_kind}||${p.nextRow.source_key}||${p.nextRow.context_key ?? ""}||${p.nextRow.target_kind}||${p.nextRow.target_key}`;
            for (let ri = 0; ri < virtualRows.length; ri++) {
              if (ri === p.idx) continue;
              const r = virtualRows[ri];
              if (r && `${r.client_id}||${r.affinity_kind}||${r.source_key}||${r.context_key ?? ""}||${r.target_kind}||${r.target_key}` === tup) {
                return { data: null, error: { message: 'duplicate key value violates unique constraint "uq_pulse_matching_affinities_tuple"', code: "23505" }, count: null, status: 409 };
              }
            }
            for (const [fkCol, fkTbl] of [["target_job_id", "pulse_jobs"], ["target_retainer_series_id", "pulse_retainer_series"], ["target_outgoing_item_id", "pulse_outgoing_items"]]) {
              if (p.nextRow[fkCol] && !ensureTable(fkTbl).some((rr) => rr.id === p.nextRow[fkCol])) {
                return { data: null, error: { message: `insert or update on table "pulse_matching_affinities" violates foreign key constraint on "${fkCol}"`, code: "23503" }, count: null, status: 409 };
              }
            }
          }
        }
        const updated = [];
        for (const p of planned) {
          rows[p.idx] = p.nextRow;
          updated.push(rows[p.idx]);
        }
        if (updated.length > 0) invalidateTableIndexes(state.table);
        return formatMutationResult(updated);
      }

      if (state.op === "delete") {
        const tblLower = String(state.table || "").toLowerCase();
        const kept = [];
        const deleted = [];
        for (const row of rows) {
          if (matchesFilters(row)) deleted.push(row);
          else kept.push(row);
        }
        tables.set(state.table, kept);
        if (deleted.length > 0) {
          invalidateTableIndexes(state.table);
          const fkByParent = {
            pulse_jobs: "target_job_id",
            pulse_retainer_series: "target_retainer_series_id",
            pulse_outgoing_items: "target_outgoing_item_id",
          };
          const fkCol = fkByParent[tblLower];
          if (fkCol && tables.has("pulse_matching_affinities")) {
            const delIds = new Set(deleted.map((r) => r.id).filter(Boolean));
            const affRows = tables.get("pulse_matching_affinities") || [];
            let affChanged = false;
            for (let ai = 0; ai < affRows.length; ai++) {
              if (affRows[ai] && delIds.has(affRows[ai][fkCol])) {
                affRows[ai][fkCol] = null;
                affChanged = true;
              }
            }
            if (affChanged) invalidateTableIndexes("pulse_matching_affinities");
          }
        }
        return formatMutationResult(deleted);
      }

      return { data: null, error: null, count: null, status: 200 };
    };

    function formatMutationResult(affectedRows) {
      if (!state.hasSelectChain) {
        return { data: null, error: null, count: affectedRows.length, status: 200 };
      }
      const project = compileRowProjector(state.selectCols);
      const projected = new Array(affectedRows.length);
      for (let i = 0; i < affectedRows.length; i++) {
        projected[i] = project(affectedRows[i]);
      }
      if (state.mode === "single") {
        if (projected.length !== 1) {
          return {
            data: null,
            error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" },
            status: 406,
          };
        }
        return { data: projected[0], error: null, status: 200 };
      }
      if (state.mode === "maybeSingle") {
        return { data: projected[0] ?? null, error: null, status: 200 };
      }
      return { data: projected, error: null, count: projected.length, status: 200 };
    }

    const builder = {
      select(cols = "*", opts = {}) {
        state.selectCols = cols;
        state.selectOpts = opts || {};
        if (state.op !== "select") {
          state.hasSelectChain = true;
        }
        return builder;
      },
      insert(payload, opts = {}) {
        state.op = "insert";
        state.payload = payload;
        state.insertOpts = opts || {};
        return builder;
      },
      upsert(payload, opts = {}) {
        state.op = "upsert";
        state.payload = payload;
        state.upsertOpts = opts || {};
        return builder;
      },
      update(payload) {
        state.op = "update";
        state.payload = payload;
        return builder;
      },
      delete() {
        state.op = "delete";
        return builder;
      },
      eq(col, val) {
        state.filterCols.push(col);
        if (isPlainCol(col)) {
          state.plainEqFilters.push({ col, val });
          state.filters.push((r) => r?.[col] === val);
        } else {
          state.filters.push((r) => matchSimpleCondition(r, col, "eq", val));
        }
        return builder;
      },
      neq(col, val) {
        state.filterCols.push(col);
        state.filters.push(
          isPlainCol(col)
            ? (r) => r?.[col] !== val
            : (r) => matchSimpleCondition(r, col, "neq", val)
        );
        return builder;
      },
      in(col, vals) {
        state.filterCols.push(col);
        if (isPlainCol(col)) {
          const list = Array.isArray(vals) ? vals : [];
          if (list.length > 4) {
            const set = new Set(list);
            state.filters.push((r) => set.has(r?.[col]));
          } else {
            state.filters.push((r) => list.includes(r?.[col]));
          }
        } else {
          state.filters.push((r) => matchSimpleCondition(r, col, "in", vals));
        }
        return builder;
      },
      is(col, val) {
        state.filterCols.push(col);
        if (isPlainCol(col)) {
          state.filters.push(
            val === null
              ? (r) => r?.[col] === null || r?.[col] === undefined
              : (r) => r?.[col] === val
          );
        } else {
          state.filters.push((r) => matchSimpleCondition(r, col, "is", val));
        }
        return builder;
      },
      not(col, op, val) {
        state.filterCols.push(col);
        state.filters.push((r) => !matchSimpleCondition(r, col, op, val));
        return builder;
      },
      filter(col, op, val) {
        state.filterCols.push(col);
        const opStr = String(op || "").trim();
        if (opStr.startsWith("not.")) {
          const innerOp = opStr.slice(4);
          state.filters.push((r) => !matchSimpleCondition(r, col, innerOp, val));
        } else {
          state.filters.push((r) => matchSimpleCondition(r, col, opStr, val));
        }
        return builder;
      },
      match(queryObj = {}) {
        if (queryObj && typeof queryObj === "object") {
          for (const [col, val] of Object.entries(queryObj)) {
            state.filterCols.push(col);
            state.filters.push((r) => matchSimpleCondition(r, col, "eq", val));
          }
        }
        return builder;
      },
      gte(col, val) {
        state.filterCols.push(col);
        state.filters.push(
          isPlainCol(col)
            ? (r) => {
                const rv = r?.[col];
                return rv != null && rv >= val;
              }
            : (r) => matchSimpleCondition(r, col, "gte", val)
        );
        return builder;
      },
      lte(col, val) {
        state.filterCols.push(col);
        state.filters.push(
          isPlainCol(col)
            ? (r) => {
                const rv = r?.[col];
                return rv != null && rv <= val;
              }
            : (r) => matchSimpleCondition(r, col, "lte", val)
        );
        return builder;
      },
      gt(col, val) {
        state.filterCols.push(col);
        state.filters.push(
          isPlainCol(col)
            ? (r) => {
                const rv = r?.[col];
                return rv != null && rv > val;
              }
            : (r) => matchSimpleCondition(r, col, "gt", val)
        );
        return builder;
      },
      lt(col, val) {
        state.filterCols.push(col);
        state.filters.push(
          isPlainCol(col)
            ? (r) => {
                const rv = r?.[col];
                return rv != null && rv < val;
              }
            : (r) => matchSimpleCondition(r, col, "lt", val)
        );
        return builder;
      },
      like(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "like", val));
        return builder;
      },
      ilike(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "ilike", val));
        return builder;
      },
      or(expr) {
        const exprStr = String(expr || "");
        for (const col of extractOrExpressionCols(exprStr)) {
          state.filterCols.push(col);
        }
        const clauses = parseOrExpression(exprStr);
        state.filters.push((r) => clauses.some((c) => matchOrClause(r, c)));
        return builder;
      },
      order(col, opts = {}) {
        state.orders.push({
          col,
          ascending: opts?.ascending !== false,
          nullsFirst: Boolean(opts?.nullsFirst),
        });
        return builder;
      },
      range(from, to) {
        state.hasRange = true;
        state.rangeFrom = Number(from);
        state.rangeTo = Number(to);
        return builder;
      },
      limit(n) {
        state.limitCount = Number(n);
        return builder;
      },
      single() {
        state.mode = "single";
        return builder;
      },
      maybeSingle() {
        state.mode = "maybeSingle";
        return builder;
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      },
    };

    return builder;
  }

  const client = {
    from(tableName) {
      return buildQuery(tableName);
    },
    async rpc(fnName, args = {}) {
      const err = consumeFailure(fnName, "rpc");
      opLog.push({ table: fnName, op: "rpc", args, error: err ? err.message : null });
      if (err) return { data: null, error: err };
      if (strictSchema && schemaFunctions) {
        const cleanFn = String(fnName || "").trim().replace(/^public\./i, "").toLowerCase();
        const fnMeta = schemaFunctions.get(cleanFn);
        const handlerMeta = rpcHandlerOpts.get(fnName);
        const isAllowedUnmigrated = allowUnmigratedRpc || Boolean(handlerMeta?.allowUnmigratedRpc);
        if (!fnMeta && !isAllowedUnmigrated) {
          return {
            data: null,
            error: {
              message: `Could not find the function public.${fnName} in the schema cache (strictSchema rpc)`,
              code: "PGRST202",
            },
          };
        }
        if (fnMeta && args && typeof args === "object" && !Array.isArray(args)) {
          const allowedParams = new Set(fnMeta.params.map((p) => String(p).toLowerCase()));
          for (const k of Object.keys(args)) {
            if (!allowedParams.has(k.toLowerCase())) {
              return {
                data: null,
                error: {
                  message: `Could not find the function public.${fnName}(${Object.keys(args).join(", ")}) — unknown parameter "${k}" (strictSchema rpc)`,
                  code: "PGRST202",
                },
              };
            }
          }
        }
      }
      if (strictConstraints && String(fnName || "").trim().replace(/^public\./i, "").toLowerCase() === "commit_recalc_core_outputs_tx" && args && typeof args === "object" && !Array.isArray(args)) {
        const totalRows = Object.values(args).reduce((acc, v) => acc + (Array.isArray(v) ? v.length : 0), 0);
        if (totalRows > 8000) {
          return {
            data: null,
            error: {
              message: `canceling statement due to statement timeout (RPC batch ${totalRows} rows exceeds 8000 cap)`,
              code: "57014",
            },
          };
        }
      }
      if (rpcHandlers.has(fnName)) {
        return await rpcHandlers.get(fnName)(args, client);
      }
      if (String(fnName || "").trim().replace(/^public\./i, "").toLowerCase() === "allocate_supplier_bill_tx") {
        const p = args && typeof args === "object" ? args : {};
        const clientId = p.p_client_id;
        const billId = p.p_accounting_direct_cost_id;
        if (!clientId || !billId) {
          return { data: null, error: { message: "p_client_id and p_accounting_direct_cost_id are required", code: "P0001" } };
        }
        const billExists = ensureTable("accounting_direct_costs").some((r) => r.id === billId && r.client_id === clientId);
        if (!billExists) {
          return { data: null, error: { message: `Supplier bill ${billId} not found for client ${clientId}`, code: "P0001" } };
        }
        const parseNullableUuid = (v, label) => {
          const s = v === null || v === undefined ? "" : String(v).trim();
          if (!s) return null;
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
            throw Object.assign(new Error(`invalid input syntax for type uuid: "${s}" (${label})`), { code: "22P02" });
          }
          return s;
        };
        const parseNullableNum = (v, label) => {
          const s = v === null || v === undefined ? "" : String(v).trim();
          if (!s) return null;
          const n = Number(s);
          if (!Number.isFinite(n)) {
            throw Object.assign(new Error(`invalid input syntax for type numeric: "${s}" (${label})`), { code: "22P02" });
          }
          return n;
        };
        try {
          const jobExpRows = ensureTable("pulse_job_expenses");
          const contrRows = ensureTable("pulse_contractor_entries");
          const allocRows = ensureTable("pulse_direct_cost_allocations");
          const jobsRows = ensureTable("pulse_jobs");
          const outgRows = ensureTable("pulse_outgoing_items");
          const retPeriodsRows = ensureTable("pulse_retainer_periods");
          // Mirror all 6 cross-tenant FK ownership checks from Migration 0098/0100
          for (const elem of Array.isArray(p.p_job_expenses) ? p.p_job_expenses : []) {
            const jId = parseNullableUuid(elem?.job_id, "p_job_expenses.job_id");
            if (jId && !jobsRows.some((j) => j.id === jId && j.client_id === clientId)) {
              return { data: null, error: { message: `Cross-tenant or missing job_id in p_job_expenses for client ${clientId}`, code: "P0001" } };
            }
            const rpId = parseNullableUuid(elem?.retainer_period_id, "p_job_expenses.retainer_period_id");
            if (rpId && !retPeriodsRows.some((rp) => rp.id === rpId && rp.client_id === clientId)) {
              return { data: null, error: { message: `Cross-tenant or missing retainer_period_id in p_job_expenses for client ${clientId}`, code: "P0001" } };
            }
          }
          for (const elem of Array.isArray(p.p_contractor_entries) ? p.p_contractor_entries : []) {
            const oiId = parseNullableUuid(elem?.outgoing_item_id, "p_contractor_entries.outgoing_item_id");
            if (oiId && !outgRows.some((oi) => oi.id === oiId && oi.client_id === clientId)) {
              return { data: null, error: { message: `Cross-tenant or missing outgoing_item_id in p_contractor_entries for client ${clientId}`, code: "P0001" } };
            }
          }
          for (const elem of Array.isArray(p.p_allocations) ? p.p_allocations : []) {
            const oiId = parseNullableUuid(elem?.outgoing_item_id, "p_allocations.outgoing_item_id");
            if (oiId && !outgRows.some((oi) => oi.id === oiId && oi.client_id === clientId)) {
              return { data: null, error: { message: `Cross-tenant or missing outgoing_item_id in p_allocations for client ${clientId}`, code: "P0001" } };
            }
            const jeId = parseNullableUuid(elem?.job_expense_id, "p_allocations.job_expense_id");
            if (jeId && jobExpRows.some((je) => je.id === jeId && je.client_id !== clientId)) {
              return { data: null, error: { message: `Cross-tenant job_expense_id in p_allocations for client ${clientId}`, code: "P0001" } };
            }
            const ceId = parseNullableUuid(elem?.contractor_entry_id, "p_allocations.contractor_entry_id");
            if (ceId && contrRows.some((ce) => ce.id === ceId && ce.client_id !== clientId)) {
              return { data: null, error: { message: `Cross-tenant contractor_entry_id in p_allocations for client ${clientId}`, code: "P0001" } };
            }
          }
          const delExpIds = new Set(Array.isArray(p.p_del_job_exp_ids) ? p.p_del_job_exp_ids : []);
          const delContrIds = new Set(Array.isArray(p.p_del_contr_ids) ? p.p_del_contr_ids : []);
          if (delExpIds.size > 0) {
            tables.set("pulse_job_expenses", jobExpRows.filter((r) => !(r.client_id === clientId && delExpIds.has(r.id))));
            invalidateTableIndexes("pulse_job_expenses");
          }
          if (delContrIds.size > 0) {
            tables.set("pulse_contractor_entries", contrRows.filter((r) => !(r.client_id === clientId && delContrIds.has(r.id))));
            invalidateTableIndexes("pulse_contractor_entries");
          }
          if (p.p_clear_prev_allocs) {
            tables.set("pulse_direct_cost_allocations", allocRows.filter((r) => !(r.client_id === clientId && r.accounting_direct_cost_id === billId)));
            invalidateTableIndexes("pulse_direct_cost_allocations");
          }
          const curAllocRows = ensureTable("pulse_direct_cost_allocations");
          const incomingAllocs = Array.isArray(p.p_allocations) ? p.p_allocations : [];
          if (p.p_max_abs_net_gbp !== null && p.p_max_abs_net_gbp !== undefined && Number(p.p_max_abs_net_gbp) >= 0) {
            const existSum = curAllocRows
              .filter((r) => r.client_id === clientId && r.accounting_direct_cost_id === billId)
              .reduce((acc, r) => acc + (Number(r.net_amount) || 0), 0);
            const newSum = incomingAllocs.reduce(
              (acc, elem) => acc + (parseNullableNum(elem?.net_amount, "net_amount") ?? 0),
              0
            );
            if (Math.abs(existSum + newSum) > Number(p.p_max_abs_net_gbp) + 0.05) {
              return { data: null, error: { message: `Total supplier bill allocation (${Math.abs(existSum + newSum)}) exceeds bill net GBP (${p.p_max_abs_net_gbp})`, code: "P0001" } };
            }
          }
          const nowIso = new Date().toISOString();
          const expIds = [];
          const targetExpRows = ensureTable("pulse_job_expenses");
          for (const rec of Array.isArray(p.p_job_expenses) ? p.p_job_expenses : []) {
            const id = rec?.id || crypto.randomUUID();
            targetExpRows.push({
              ...clone(rec),
              id,
              client_id: clientId,
              client_name: rec?.client_name ?? "",
              accounting_direct_cost_id: billId,
              row_offset: rec?.row_offset ?? 0,
              slot_index: rec?.slot_index ?? 0,
              slot_order: rec?.slot_order ?? 0,
              description: rec?.description ?? "",
              amount: rec?.amount ?? 0,
              vat_applicable: rec?.vat_applicable ?? "",
              received_date: rec?.received_date ?? "",
              original_received_date: rec?.original_received_date ?? "",
              status: rec?.status ?? "",
              external_app_id: rec?.external_app_id ?? "",
              is_placeholder: Boolean(rec?.is_placeholder),
              cost_category: rec?.cost_category === "passthrough" ? "passthrough" : "contractor",
              terms_due_date: rec?.terms_due_date ?? "",
              override_payment_date: rec?.override_payment_date ?? "",
              override_note: rec?.override_note ?? "",
              override_status: rec?.override_status ?? "",
              override_set_by: rec?.override_set_by ?? "",
              payment_date_source: rec?.payment_date_source ?? "",
              field_notes: rec?.field_notes && typeof rec.field_notes === "object" ? clone(rec.field_notes) : {},
              raw_cells: Array.isArray(rec?.raw_cells) ? clone(rec.raw_cells) : [],
              accounting_line_ids: Array.isArray(rec?.accounting_line_ids) ? clone(rec.accounting_line_ids) : [],
              updated_at: nowIso,
            });
            expIds.push(id);
          }
          if (expIds.length > 0) invalidateTableIndexes("pulse_job_expenses");
          const ceIds = [];
          const targetContrRows = ensureTable("pulse_contractor_entries");
          for (const rec of Array.isArray(p.p_contractor_entries) ? p.p_contractor_entries : []) {
            const id = rec?.id || crypto.randomUUID();
            targetContrRows.push({
              ...clone(rec),
              id,
              client_id: clientId,
              client_name: rec?.client_name ?? "",
              accounting_direct_cost_id: billId,
              entry_type: rec?.entry_type ?? "bill",
              period_ym: rec?.period_ym ?? "",
              block_order: rec?.block_order ?? 0,
              external_app_id: rec?.external_app_id ?? "",
              amount: rec?.amount ?? 0,
              status: rec?.status ?? "",
              received_date: rec?.received_date ?? "",
              payment_date: rec?.payment_date ?? "",
              description: rec?.description ?? "",
              is_placeholder: Boolean(rec?.is_placeholder),
              terms_due_date: rec?.terms_due_date ?? "",
              override_payment_date: rec?.override_payment_date ?? "",
              override_note: rec?.override_note ?? "",
              override_status: rec?.override_status ?? "",
              override_set_by: rec?.override_set_by ?? "",
              payment_date_source: rec?.payment_date_source ?? "",
              raw_block: rec?.raw_block ?? "",
              accounting_line_ids: Array.isArray(rec?.accounting_line_ids) ? clone(rec.accounting_line_ids) : [],
              updated_at: nowIso,
            });
            ceIds.push(id);
          }
          if (ceIds.length > 0) invalidateTableIndexes("pulse_contractor_entries");
          for (const vElem of Array.isArray(p.p_job_budget_patches) ? p.p_job_budget_patches : []) {
            const jId = parseNullableUuid(vElem?.id, "p_job_budget_patches.id");
            if (!jId) continue;
            const job = jobsRows.find((r) => r.client_id === clientId && r.id === jId);
            if (!job) continue;
            if (Object.prototype.hasOwnProperty.call(vElem, "direct_costs")) {
              job.direct_costs = parseNullableNum(vElem.direct_costs, "direct_costs") ?? 0;
            }
            if (Object.prototype.hasOwnProperty.call(vElem, "jc_contractor_costs")) {
              job.jc_contractor_costs = parseNullableNum(vElem.jc_contractor_costs, "jc_contractor_costs");
            }
            if (Object.prototype.hasOwnProperty.call(vElem, "jc_external_costs")) {
              job.jc_external_costs = parseNullableNum(vElem.jc_external_costs, "jc_external_costs");
            }
            for (const jsonCol of ["field_formulas", "semantic_formulas", "custom_formulas", "raw_scalars"]) {
              if (
                Object.prototype.hasOwnProperty.call(vElem, jsonCol) &&
                vElem[jsonCol] &&
                typeof vElem[jsonCol] === "object" &&
                !Array.isArray(vElem[jsonCol])
              ) {
                job[jsonCol] = clone(vElem[jsonCol]);
              }
            }
            job.updated_at = nowIso;
          }
          for (const vElem of Array.isArray(p.p_overhead_patches) ? p.p_overhead_patches : []) {
            if (!vElem?.monthly_ym_amounts || typeof vElem.monthly_ym_amounts !== "object" || Array.isArray(vElem.monthly_ym_amounts)) continue;
            const oId = parseNullableUuid(vElem?.id, "p_overhead_patches.id");
            if (!oId) continue;
            const outg = outgRows.find((r) => r.client_id === clientId && r.id === oId);
            if (!outg) continue;
            outg.monthly_ym_amounts = {
              ...(outg.monthly_ym_amounts && typeof outg.monthly_ym_amounts === "object" ? outg.monthly_ym_amounts : {}),
              ...clone(vElem.monthly_ym_amounts),
            };
            outg.updated_at = nowIso;
          }
          for (const vElem of Array.isArray(p.p_touched_contractor_months) ? p.p_touched_contractor_months : []) {
            const outgId = parseNullableUuid(vElem?.outgoing_item_id, "outgoing_item_id");
            const ym = String(vElem?.period_ym ?? "");
            if (!outgId || !ym) continue;
            const sum = Math.round(
              ensureTable("pulse_contractor_entries")
                .filter((r) => r.client_id === clientId && r.outgoing_item_id === outgId && r.period_ym === ym && r.entry_type !== "note")
                .reduce((acc, r) => acc + (Number(r.amount) || 0), 0) * 100
            ) / 100;
            const outg = outgRows.find((r) => r.client_id === clientId && r.id === outgId);
            if (outg) {
              outg.monthly_ym_amounts = {
                ...(outg.monthly_ym_amounts && typeof outg.monthly_ym_amounts === "object" ? outg.monthly_ym_amounts : {}),
                [ym]: sum,
              };
              outg.updated_at = nowIso;
            }
          }
          const allocIds = [];
          for (const rec of incomingAllocs) {
            const id = rec?.id || crypto.randomUUID();
            curAllocRows.push({
              ...clone(rec),
              id,
              client_id: clientId,
              client_name: rec?.client_name ?? "",
              accounting_direct_cost_id: billId,
              external_app_id: rec?.external_app_id ?? "",
              accounting_line_ids: Array.isArray(rec?.accounting_line_ids) ? clone(rec.accounting_line_ids) : [],
              period_ym: rec?.period_ym ?? "",
              net_amount: rec?.net_amount ?? 0,
              vat_amount: rec?.vat_amount ?? 0,
              gross_amount: rec?.gross_amount ?? 0,
              vat_applicable: rec?.vat_applicable ?? "Yes",
              description: rec?.description ?? "",
              notes: rec?.notes ?? "",
              created_by: rec?.created_by ?? "",
              updated_at: nowIso,
            });
            allocIds.push(id);
          }
          if (allocIds.length > 0) invalidateTableIndexes("pulse_direct_cost_allocations");
          return {
            data: { ok: true, job_expense_ids: expIds, contractor_entry_ids: ceIds, allocation_ids: allocIds },
            error: null,
          };
        } catch (rpcErr) {
          return { data: null, error: { message: rpcErr.message, code: rpcErr.code || "P0001" } };
        }
      }
      return {
        data: null,
        error: { message: `Could not find the function public.${fnName} in the schema cache`, code: "PGRST202" },
      };
    },
    storage: {
      from(bucketName) {
        if (!buckets.has(bucketName)) buckets.set(bucketName, new Map());
        const bMap = buckets.get(bucketName);
        return {
          async upload(path, body) {
            const err = consumeFailure(bucketName, "storage.upload");
            if (err) return { data: null, error: err };
            const stored =
              typeof body === "string"
                ? body
                : body instanceof Uint8Array || Buffer.isBuffer(body)
                  ? Buffer.from(body)
                  : JSON.stringify(body);
            bMap.set(path, stored);
            return { data: { path }, error: null };
          },
          async download(path) {
            const err = consumeFailure(bucketName, "storage.download");
            if (err) return { data: null, error: err };
            if (!bMap.has(path)) {
              return { data: null, error: { message: "Object not found", statusCode: "404" } };
            }
            const raw = bMap.get(path);
            return {
              data: {
                async text() {
                  return Buffer.isBuffer(raw) ? raw.toString("utf8") : raw;
                },
                async arrayBuffer() {
                  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
                  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
                },
              },
              error: null,
            };
          },
          async list(prefix = "") {
            const items = [];
            for (const key of bMap.keys()) {
              if (!prefix || key.startsWith(prefix)) {
                items.push({ name: key.slice(prefix.length).replace(/^\/+/, ""), id: key });
              }
            }
            return { data: items, error: null };
          },
        };
      },
    },
    // Test helpers
    __tables: tables,
    __buckets: buckets,
    __opLog: opLog,
    __failNext(rule) {
      failureQueue.push(rule);
    },
    __clearFailures() {
      failureQueue.length = 0;
    },
    __getRows(tableName) {
      return ensureTable(tableName).map((r) => clone(r));
    },
    __setRows(tableName, rows) {
      const arr = Array.isArray(rows) ? rows.map((r) => clone(r)) : [];
      validateSeedRows(tableName, arr);
      tables.set(tableName, arr);
      invalidateTableIndexes(tableName);
    },
    __registerRpc(fnName, handler, handlerOpts = {}) {
      rpcHandlers.set(fnName, handler);
      if (handlerOpts && typeof handlerOpts === "object") {
        rpcHandlerOpts.set(fnName, handlerOpts);
      }
    },
  };

  return client;
}
