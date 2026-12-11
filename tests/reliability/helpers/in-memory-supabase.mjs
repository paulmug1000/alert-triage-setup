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
  if (val === undefined) return undefined;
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

function projectRow(row, selectCols) {
  if (!selectCols || String(selectCols).trim() === "*") return clone(row);
  const colsText = String(selectCols).trim();
  const topItems = splitTopLevelSelectItems(colsText);
  if (topItems.length === 0 || topItems.includes("*")) {
    return clone(row);
  }
  if (colsText.includes("(") || colsText.includes("!")) {
    const out = {};
    const embeddedRels = parseEmbeddedRelations(colsText);
    for (const rel of embeddedRels) {
      if (Object.prototype.hasOwnProperty.call(row, rel.propName)) {
        out[rel.propName] = clone(row[rel.propName]);
      }
    }
    for (const part of topItems.filter((it) => !it.includes("("))) {
      const colonIdx = part.indexOf(":");
      const srcCol = colonIdx !== -1 ? part.slice(colonIdx + 1).trim() : part;
      const dstCol = colonIdx !== -1 ? part.slice(0, colonIdx).trim() : part;
      out[dstCol] = Object.prototype.hasOwnProperty.call(row, srcCol) ? clone(row[srcCol]) : null;
    }
    return out;
  }
  const parts = topItems
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.includes("*")) return clone(row);
  const out = {};
  for (const part of parts) {
    const colonIdx = part.indexOf(":");
    const srcCol = colonIdx !== -1 ? part.slice(colonIdx + 1).trim() : part;
    const dstCol = colonIdx !== -1 ? part.slice(0, colonIdx).trim() : part;
    if (Object.prototype.hasOwnProperty.call(row, srcCol)) {
      out[dstCol] = clone(row[srcCol]);
    } else {
      out[dstCol] = null;
    }
  }
  return out;
}

export function createInMemorySupabase(seedTables = {}, options = {}) {
  const maxRows = Number.isFinite(options.maxRows) ? options.maxRows : DEFAULT_MAX_ROWS;
  const strictSchema = Boolean(options.strictSchema);
  const schemaTables = strictSchema ? getMigrationSchema().tables : null;
  const tables = new Map();
  const buckets = new Map();
  const failureQueue = [];
  const opLog = [];
  const rpcHandlers = new Map(Object.entries(options.rpcHandlers || {}));

  for (const [tableName, rows] of Object.entries(seedTables || {})) {
    tables.set(tableName, Array.isArray(rows) ? rows.map((r) => clone(r)) : []);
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
      upsertOpts: {},
      filters: [],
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
        if (state.payload && typeof state.payload === "object") {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const payloadCols = new Set();
          for (const it of items) {
            if (it && typeof it === "object") {
              for (const k of Object.keys(it)) payloadCols.add(k);
            }
          }
          for (const k of payloadCols) checkCols.push(k);
        }
        const colErr = validateStrictColumns(checkCols, allowedCols, state.table, state.op);
        if (colErr) {
          return { data: null, error: colErr, count: null, status: 400 };
        }
        if (state.op === "upsert" && Array.isArray(state.payload) && state.payload.length > 1) {
          const someHasId = state.payload.some((x) => x && x.id !== undefined);
          const someMissingId = state.payload.some((x) => !x || x.id === undefined);
          if (someHasId && someMissingId) {
            return {
              data: null,
              error: {
                message: `null value in column "id" of relation "${state.table}" violates not-null constraint`,
                code: "23502",
              },
              count: null,
              status: 400,
            };
          }
        }
      }

      const rows = ensureTable(state.table);
      const matchesFilters = (row) => state.filters.every((fn) => fn(row));

      if (state.op === "select") {
        let joinedRows = rows;
        if (embeddedRels.length > 0) {
          joinedRows = [];
          for (const baseRow of rows) {
            const enriched = { ...baseRow };
            let keep = true;
            for (const rel of embeddedRels) {
              const fkCol = EMBEDDED_REL_FK_BY_TABLE.get(rel.tableName) || `${String(rel.tableName).replace(/s$/, "")}_id`;
              const fkVal = baseRow?.[fkCol];
              const targetRows = ensureTable(rel.tableName);
              const joined = fkVal != null ? targetRows.find((tr) => tr?.id === fkVal) || null : null;
              if (rel.isInner && !joined) {
                keep = false;
                break;
              }
              enriched[rel.propName] = joined ? projectRow(joined, rel.rawInner || "*") : null;
            }
            if (keep) joinedRows.push(enriched);
          }
        }
        let matched = joinedRows.filter(matchesFilters);
        const totalMatched = matched.length;

        if (state.orders.length > 0) {
          matched = [...matched].sort((a, b) => {
            for (const ord of state.orders) {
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

        const projected = sliced.map((r) => projectRow(r, state.selectCols));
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
        const inserted = [];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const record = clone(item);
          if (record.id === undefined) record.id = crypto.randomUUID();
          if (record.created_at === undefined) record.created_at = new Date().toISOString();
          rows.push(record);
          inserted.push(record);
        }
        return formatMutationResult(inserted);
      }

      if (state.op === "upsert") {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const conflictCols = normalizeConflictCols(state.upsertOpts?.onConflict);
        const effectiveConflictCols = conflictCols.length > 0 ? conflictCols : ["id"];
        if (!state.upsertOpts?.ignoreDuplicates) {
          const seenConflictKeys = new Set();
          for (const item of items) {
            if (!item || typeof item !== "object") continue;
            const hasAllCols = effectiveConflictCols.every(
              (c) => item[c] !== undefined && item[c] !== null
            );
            if (!hasAllCols) continue;
            const tupleKey = JSON.stringify(effectiveConflictCols.map((c) => item[c]));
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
        const existingIndexByKey = conflictCols.length > 0 ? new Map() : null;
        const existingIndexById = conflictCols.length === 0 ? new Map() : null;
        if (existingIndexByKey) {
          for (let ri = 0; ri < rows.length; ri++) {
            const r = rows[ri];
            if (!r) continue;
            if (conflictCols.every((c) => r[c] !== undefined)) {
              existingIndexByKey.set(JSON.stringify(conflictCols.map((c) => r[c])), ri);
            }
          }
        } else if (existingIndexById) {
          for (let ri = 0; ri < rows.length; ri++) {
            const r = rows[ri];
            if (r?.id !== undefined) existingIndexById.set(r.id, ri);
          }
        }
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const incoming = clone(item);
          let existingIdx = -1;
          let conflictKey = null;
          if (conflictCols.length > 0) {
            if (conflictCols.every((c) => incoming[c] !== undefined)) {
              conflictKey = JSON.stringify(conflictCols.map((c) => incoming[c]));
              existingIdx = existingIndexByKey.has(conflictKey) ? existingIndexByKey.get(conflictKey) : -1;
            }
          } else if (incoming.id !== undefined) {
            existingIdx = existingIndexById.has(incoming.id) ? existingIndexById.get(incoming.id) : -1;
          }
          if (existingIdx !== -1) {
            rows[existingIdx] = { ...rows[existingIdx], ...incoming };
            upserted.push(rows[existingIdx]);
          } else {
            if (incoming.id === undefined) incoming.id = crypto.randomUUID();
            const nextIdx = rows.length;
            rows.push(incoming);
            if (existingIndexByKey && conflictKey !== null) existingIndexByKey.set(conflictKey, nextIdx);
            if (existingIndexById && incoming.id !== undefined) existingIndexById.set(incoming.id, nextIdx);
            upserted.push(incoming);
          }
        }
        return formatMutationResult(upserted);
      }

      if (state.op === "update") {
        const updated = [];
        for (let i = 0; i < rows.length; i++) {
          if (matchesFilters(rows[i])) {
            rows[i] = { ...rows[i], ...clone(state.payload) };
            updated.push(rows[i]);
          }
        }
        return formatMutationResult(updated);
      }

      if (state.op === "delete") {
        const kept = [];
        const deleted = [];
        for (const row of rows) {
          if (matchesFilters(row)) deleted.push(row);
          else kept.push(row);
        }
        tables.set(state.table, kept);
        return formatMutationResult(deleted);
      }

      return { data: null, error: null, count: null, status: 200 };
    };

    function formatMutationResult(affectedRows) {
      if (!state.hasSelectChain) {
        return { data: null, error: null, count: affectedRows.length, status: 200 };
      }
      const projected = affectedRows.map((r) => projectRow(r, state.selectCols));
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
      insert(payload) {
        state.op = "insert";
        state.payload = payload;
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
        state.filters.push((r) => matchSimpleCondition(r, col, "eq", val));
        return builder;
      },
      neq(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "neq", val));
        return builder;
      },
      in(col, vals) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "in", vals));
        return builder;
      },
      is(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "is", val));
        return builder;
      },
      not(col, op, val) {
        state.filterCols.push(col);
        state.filters.push((r) => !matchSimpleCondition(r, col, op, val));
        return builder;
      },
      gte(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "gte", val));
        return builder;
      },
      lte(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "lte", val));
        return builder;
      },
      gt(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "gt", val));
        return builder;
      },
      lt(col, val) {
        state.filterCols.push(col);
        state.filters.push((r) => matchSimpleCondition(r, col, "lt", val));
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
        const clauses = parseOrExpression(String(expr || ""));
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
      if (rpcHandlers.has(fnName)) {
        return await rpcHandlers.get(fnName)(args, client);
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
      tables.set(tableName, Array.isArray(rows) ? rows.map((r) => clone(r)) : []);
    },
    __registerRpc(fnName, handler) {
      rpcHandlers.set(fnName, handler);
    },
  };

  return client;
}
