/**
 * ============================================================================
 * PULSE STAGE-GATE: SQL FUNCTION, `.rpc()`, & EXTENDED POSTGREST AST GUARDS
 * ============================================================================
 * Validates live migration SQL functions (`public.<fn_name>`), every JS `.rpc()`
 * call site & parameter key, embedded relation `.select("rel(col)")` joins,
 * `.not()` / `.filter()` / `.match()` / `.or()` column filters, intermediate
 * query-builder variables, and array/mapped/local-var write payloads.
 * ============================================================================
 */

import ts from "typescript";
import { RETIRED_TABLES } from "./supabaseSchemaParser.mjs";

const FILTER_ORDER_METHODS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "like",
  "ilike",
  "is",
  "in",
  "contains",
  "containedBy",
  "overlaps",
  "order",
  "not",
  "filter",
]);

const POSTGREST_CHAIN_METHODS = new Set([
  ...FILTER_ORDER_METHODS,
  "select",
  "insert",
  "update",
  "upsert",
  "delete",
  "match",
  "or",
  "limit",
  "range",
  "single",
  "maybeSingle",
  "csv",
  "returns",
  "abortSignal",
  "throwOnError",
]);

const NON_SUPABASE_FROM_RECV = new Set([
  "Array",
  "Buffer",
  "Object",
  "Uint8Array",
  "Int8Array",
  "Set",
  "Map",
  "Float64Array",
  "Float32Array",
]);

const SQL_AGGREGATE_NAMES = new Set(["count", "sum", "avg", "min", "max"]);

/**
 * Strip `-- ...` and block comments from SQL body text defensively.
 * @param {string} sql
 * @returns {string}
 */
function stripBodyComments(sql) {
  return String(sql || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, "");
}

/**
 * Validate explicit `public.<table_or_view>` references inside final live SQL functions.
 * @param {{ tables: Map<string, Set<string>>, views: Set<string>, functions?: Map<string, { params: string[], hasVariadic: boolean, fileName: string, bodySql: string }>, rpcInsertColumnsRegressions?: Array<{ fnName: string, fileName: string, prevFileName: string, table: string, droppedColumn: string }> }} schema
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function validateSqlFunctionTableReferences(schema) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  if (!(schema?.functions instanceof Map)) return violations;

  for (const reg of Array.isArray(schema?.rpcInsertColumnsRegressions) ? schema.rpcInsertColumnsRegressions : []) {
    violations.push({
      rule: "SQL_RPC_DROPPED_INSERT_COLUMN",
      file: `supabase/migrations/${reg.fileName}`,
      line: 1,
      message: `CREATE OR REPLACE FUNCTION "public.${reg.fnName}" dropped column "${reg.droppedColumn}" from INSERT INTO public.${reg.table} (was present in ${reg.prevFileName}).`,
    });
  }

  for (const [fnName, meta] of schema.functions.entries()) {
    const cleanBody = stripBodyComments(meta?.bodySql || "");
    if (!cleanBody) continue;
    /** @type {Set<string>} */
    const seen = new Set();
    const patterns = [
      /\b(?:FROM|JOIN)\s+public\."?([a-z0-9_]+)"?\b(?!\s*\()/gi,
      /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?public\."?([a-z0-9_]+)"?\b/gi,
      /::public\."?([a-z0-9_]+)"?\b/gi,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(cleanBody)) !== null) {
        const tbl = m[1].toLowerCase();
        if (seen.has(tbl)) continue;
        seen.add(tbl);
        if (RETIRED_TABLES.has(tbl)) {
          violations.push({
            rule: "SQL_FUNCTION_RETIRED_TABLE",
            file: `supabase/migrations/${meta.fileName}`,
            line: 1,
            message: `Live SQL function "public.${fnName}" references retired table "public.${tbl}".`,
          });
        } else if (!schema.tables.has(tbl) && !schema.views.has(tbl)) {
          violations.push({
            rule: "SQL_FUNCTION_UNKNOWN_TABLE",
            file: `supabase/migrations/${meta.fileName}`,
            line: 1,
            message: `Live SQL function "public.${fnName}" references unknown table/view "public.${tbl}".`,
          });
        }
      }
    }
  }
  return violations;
}

/**
 * Split a PostgREST select or `.or()` string on top-level commas.
 * @param {string} str
 * @returns {string[]}
 */
function splitTopLevelCommas(str) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      const part = str.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const last = str.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

/**
 * Extract plain static property keys from an object literal AST node.
 * @param {ts.ObjectLiteralExpression} objNode
 * @returns {string[]}
 */
function getStaticObjectKeys(objNode) {
  /** @type {string[]} */
  const keys = [];
  for (const prop of objNode.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        keys.push(prop.name.text);
      }
    }
  }
  return keys;
}

/**
 * Extract literal text from a string literal or no-substitution template literal.
 * @param {ts.Node | undefined} node
 * @returns {string | null}
 */
function getStaticString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

/**
 * Recursively extract column names from a PostgREST `.or(...)` expression.
 * @param {string} expr
 * @returns {string[]}
 */
export function extractPostgrestOrColumns(expr) {
  /** @type {string[]} */
  const cols = [];
  for (const rawClause of splitTopLevelCommas(String(expr || ""))) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (/^(?:and|or)\s*\(/i.test(clause) && clause.endsWith(")")) {
      const openIdx = clause.indexOf("(");
      cols.push(...extractPostgrestOrColumns(clause.slice(openIdx + 1, -1)));
      continue;
    }
    const firstDot = clause.indexOf(".");
    if (firstDot === -1) continue;
    const rawCol = clause.slice(0, firstDot).trim();
    const rest = clause.slice(firstDot + 1);
    const secondDot = rest.indexOf(".");
    if (secondDot === -1) continue;
    const op = rest.slice(0, secondDot).trim().toLowerCase();
    if (!/^(?:eq|neq|gt|gte|lt|lte|like|ilike|is|in|not|cs|cd|ov|fts|plfts|phfts|wfts)$/.test(op)) continue;
    const baseCol = rawCol.split("->")[0].replace(/^"+|"+$/g, "").trim().toLowerCase();
    if (baseCol && /^[a-z_][a-z0-9_]*$/.test(baseCol)) {
      cols.push(baseCol);
    }
  }
  return cols;
}

/**
 * Validate embedded PostgREST relation selections like `pulse_jobs!inner(id, client_id)`.
 * @param {string} selectStr
 * @param {string} baseTable
 * @param {string} relPath
 * @param {number} line
 * @param {{ tables: Map<string, Set<string>>, views: Set<string> }} schema
 * @param {Array<{ rule: string, file: string, line: number, message: string }>} violations
 */
function validateEmbeddedRelations(selectStr, baseTable, relPath, line, schema, violations) {
  for (const item of splitTopLevelCommas(selectStr)) {
    const openIdx = item.indexOf("(");
    if (openIdx === -1 || !item.endsWith(")")) continue;
    const head = item.slice(0, openIdx).trim();
    const inner = item.slice(openIdx + 1, -1).trim();
    const m = head.match(/^(?:[a-zA-Z_][a-zA-Z0-9_]*\s*:\s*)?([a-zA-Z_][a-zA-Z0-9_]*)(?:![a-zA-Z0-9_]+)?$/);
    if (!m) continue;
    const relTable = m[1].toLowerCase();
    if (SQL_AGGREGATE_NAMES.has(relTable) && !inner) continue;
    if (RETIRED_TABLES.has(relTable)) {
      violations.push({
        rule: "RETIRED_TABLE",
        file: relPath,
        line,
        message: `.from("${baseTable}").select() embeds retired table "${relTable}".`,
      });
      continue;
    }
    const relCols = schema.tables.get(relTable);
    if (!relCols && !schema.views.has(relTable)) {
      violations.push({
        rule: "UNKNOWN_EMBEDDED_TABLE",
        file: relPath,
        line,
        message: `.from("${baseTable}").select() embeds unknown table "${relTable}".`,
      });
      continue;
    }
    if (!relCols) continue;
    for (const subItem of splitTopLevelCommas(inner)) {
      if (!subItem || subItem === "*") continue;
      if (subItem.includes("(")) {
        validateEmbeddedRelations(subItem, relTable, relPath, line, schema, violations);
        continue;
      }
      const colPart = subItem.includes(":") ? subItem.split(":").pop() || "" : subItem;
      const cleanCol = colPart.split("::")[0].split("->")[0].split("!")[0].trim().replace(/^"+|"+$/g, "").toLowerCase();
      if (cleanCol && cleanCol !== "*" && /^[a-z_][a-z0-9_]*$/.test(cleanCol) && !relCols.has(cleanCol)) {
        violations.push({
          rule: "UNKNOWN_EMBEDDED_COLUMN",
          file: relPath,
          line,
          message: `.from("${baseTable}").select() embeds unknown column "${relTable}.${cleanCol}".`,
        });
      }
    }
  }
}

/**
 * Unwrap parenthesized expressions and return inner object literal(s) from
 * `{ ... }`, `[{ ... }]`, or `arr.map((...) => ({ ... }))`.
 * @param {ts.Expression} expr
 * @returns {ts.ObjectLiteralExpression[]}
 */
function extractReturnedObjectLiterals(expr) {
  /** @type {ts.Expression} */
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  if (ts.isObjectLiteralExpression(cur)) return [cur];
  if (ts.isArrayLiteralExpression(cur)) {
    /** @type {ts.ObjectLiteralExpression[]} */
    const out = [];
    for (const el of cur.elements) {
      let inner = el;
      while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
      if (ts.isObjectLiteralExpression(inner)) out.push(inner);
    }
    return out;
  }
  if (
    ts.isCallExpression(cur) &&
    ts.isPropertyAccessExpression(cur.expression) &&
    cur.expression.name.text === "map" &&
    cur.arguments.length >= 1
  ) {
    const cb = cur.arguments[0];
    if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
      if (!ts.isBlock(cb.body)) {
        let body = cb.body;
        while (ts.isParenthesizedExpression(body)) body = body.expression;
        if (ts.isObjectLiteralExpression(body)) return [body];
      } else {
        /** @type {ts.ObjectLiteralExpression[]} */
        const out = [];
        for (const st of cb.body.statements) {
          if (ts.isReturnStatement(st) && st.expression) {
            let retExpr = st.expression;
            while (ts.isParenthesizedExpression(retExpr)) retExpr = retExpr.expression;
            if (ts.isObjectLiteralExpression(retExpr)) out.push(retExpr);
          }
        }
        return out;
      }
    }
  }
  return [];
}

/**
 * Resolve a direct `.from("table")` root from a call chain or tracked builder var map.
 * @param {ts.Expression} expr
 * @param {Map<string, string>} builderVarToTable
 * @returns {string | null}
 */
function resolveFromTableRoot(expr, builderVarToTable) {
  /** @type {ts.Expression | null} */
  let cur = expr;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isIdentifier(cur)) {
      return builderVarToTable.get(cur.text) || null;
    }
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const mName = cur.expression.name.text;
      if (mName === "from" && cur.arguments.length >= 1) {
        const recv = cur.expression.expression;
        if (ts.isIdentifier(recv) && NON_SUPABASE_FROM_RECV.has(recv.text)) return null;
        if (ts.isPropertyAccessExpression(recv) && recv.name.text === "storage") return null;
        const tblLit = getStaticString(cur.arguments[0]);
        return tblLit ? tblLit.toLowerCase() : null;
      }
      if (!POSTGREST_CHAIN_METHODS.has(mName)) return null;
      cur = cur.expression.expression;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Check whether an expression is strictly a direct inline chain off `.from("tbl")`
 * (i.e. NOT rooted in an intermediate query builder variable).
 * @param {ts.Expression} expr
 * @returns {boolean}
 */
function isDirectFromChain(expr) {
  /** @type {ts.Expression | null} */
  let cur = expr;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      if (cur.expression.name.text === "from") return true;
      cur = cur.expression.expression;
      continue;
    }
    return false;
  }
  return false;
}

/**
 * Scan a single JS/JSX/MJS file via TS AST for:
 *   - `.rpc("fn_name", args)` unknown function / unknown param keys
 *   - Embedded relations in `.select("rel_table(col)")`
 *   - `.not()`, `.filter()`, `.match()`, `.or()` unknown columns
 *   - Intermediate query builder variables (`let q = sb.from("tbl")...; q = q.eq(...)`)
 *   - Array/mapped/local-variable write payloads in `.insert()` / `.upsert()` / `.update()`
 *
 * @param {string} src
 * @param {string} relPath
 * @param {{ schema: { tables: Map<string, Set<string>>, views: Set<string>, functions?: Map<string, { params: string[], hasVariadic: boolean, fileName: string, bodySql: string }> }, sf?: ts.SourceFile | null, enforceColumns?: boolean, astCache?: Map<string, ts.SourceFile> | null, absPath?: string }} options
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanAstSupabaseRpcAndExtendedChains(src, relPath, options) {
  if (!src || (!src.includes(".from(") && !src.includes(".rpc("))) return [];
  const { schema, enforceColumns = true, astCache = null, absPath = "" } = options;
  let sf = options.sf || (absPath && astCache ? astCache.get(absPath) || null : null);
  if (!sf) {
    const kind = relPath.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
    sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true, kind);
    if (absPath && astCache) astCache.set(absPath, sf);
  }

  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  const fnMap = schema.functions instanceof Map ? schema.functions : new Map();

  /**
   * Collect single-assignment object/array payload keys inside a block scope.
   * @param {ts.SourceFile | ts.Block} scopeNode
   */
  const collectScopeLocalMaps = (scopeNode) => {
    /** @type {Map<string, string>} */
    const builderVarToTable = new Map();
    /** @type {Map<string, { keys: Set<string>, safe: boolean, count: number }>} */
    const payloadVars = new Map();
    /** @type {Map<string, { obj: ts.ObjectLiteralExpression | null, count: number }>} */
    const rpcArgVars = new Map();

    for (const st of scopeNode.statements) {
      if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const vName = decl.name.text;
          const tbl = resolveFromTableRoot(decl.initializer, builderVarToTable);
          if (tbl) {
            builderVarToTable.set(vName, tbl);
          }

          let init = decl.initializer;
          while (ts.isParenthesizedExpression(init)) init = init.expression;

          const prevRpc = rpcArgVars.get(vName);
          if (ts.isObjectLiteralExpression(init) && !prevRpc) {
            rpcArgVars.set(vName, { obj: init, count: 1 });
          } else {
            rpcArgVars.set(vName, { obj: null, count: (prevRpc?.count || 0) + 1 });
          }

          const objLits = extractReturnedObjectLiterals(decl.initializer);
          if (objLits.length > 0 && !payloadVars.has(vName)) {
            const keys = new Set();
            for (const ol of objLits) {
              for (const k of getStaticObjectKeys(ol)) keys.add(k);
            }
            payloadVars.set(vName, { keys, safe: true, count: 1 });
          } else {
            const prev = payloadVars.get(vName);
            payloadVars.set(vName, { keys: new Set(), safe: false, count: (prev?.count || 0) + 1 });
          }
        }
      } else if (ts.isExpressionStatement(st)) {
        const expr = st.expression;
        if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          if (ts.isIdentifier(expr.left)) {
            const vName = expr.left.text;
            const prevBuilder = builderVarToTable.get(vName);
            const nextTbl = resolveFromTableRoot(expr.right, builderVarToTable);
            if (prevBuilder && nextTbl !== prevBuilder) {
              builderVarToTable.delete(vName);
            }
            const pv = payloadVars.get(vName);
            if (pv) pv.safe = false;
          } else if (
            ts.isPropertyAccessExpression(expr.left) &&
            ts.isIdentifier(expr.left.expression)
          ) {
            const pv = payloadVars.get(expr.left.expression.text);
            if (pv && pv.safe) {
              pv.keys.add(expr.left.name.text);
            }
          }
        }
      }
    }
    return { builderVarToTable, payloadVars, rpcArgVars };
  };

  /**
   * Walk statements inside a block/source file with scoped maps.
   * @param {ts.SourceFile | ts.Block} scopeNode
   * @param {Map<string, string>} outerBuilders
   * @param {Map<string, { keys: Set<string>, safe: boolean, count: number }>} outerPayloads
   * @param {Map<string, { obj: ts.ObjectLiteralExpression | null, count: number }>} outerRpcArgs
   */
  const walkScope = (scopeNode, outerBuilders, outerPayloads, outerRpcArgs) => {
    const local = collectScopeLocalMaps(scopeNode);
    const builderMap = new Map([...outerBuilders, ...local.builderVarToTable]);
    const payloadMap = new Map([...outerPayloads, ...local.payloadVars]);
    const rpcArgMap = new Map([...outerRpcArgs, ...local.rpcArgVars]);

    /** @param {ts.Node} node */
    const visit = (node) => {
      if (node !== scopeNode && ts.isBlock(node)) {
        walkScope(node, builderMap, payloadMap, rpcArgMap);
        return;
      }

      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const meth = node.expression.name.text;
        const line = sf.getLineAndCharacterOfPosition(node.expression.name.getStart(sf)).line + 1;

        // A. `.rpc("fn_name", argsObj)` validation
        if (meth === "rpc" && node.arguments.length >= 1) {
          const fnLit = getStaticString(node.arguments[0]);
          if (fnLit !== null) {
            const cleanFn = fnLit.trim().replace(/^public\./i, "").toLowerCase();
            const fnMeta = fnMap.get(cleanFn);
            if (!fnMeta) {
              violations.push({
                rule: "UNKNOWN_RPC_FUNCTION",
                file: relPath,
                line,
                message: `.rpc("${fnLit}") references unknown SQL function not found in supabase/migrations/*.sql.`,
              });
            } else if (node.arguments[1]) {
              /** @type {ts.ObjectLiteralExpression | null} */
              let argsObj = null;
              let arg1 = node.arguments[1];
              while (ts.isParenthesizedExpression(arg1)) arg1 = arg1.expression;
              if (ts.isObjectLiteralExpression(arg1)) {
                argsObj = arg1;
              } else if (ts.isIdentifier(arg1)) {
                const tracked = rpcArgMap.get(arg1.text);
                if (tracked && tracked.count === 1 && tracked.obj && tracked.obj.getEnd() < node.getStart(sf)) {
                  argsObj = tracked.obj;
                }
              }
              if (argsObj) {
                const allowedParams = new Set(fnMeta.params.map((p) => p.toLowerCase()));
                for (const key of getStaticObjectKeys(argsObj)) {
                  if (!allowedParams.has(key.toLowerCase())) {
                    violations.push({
                      rule: "UNKNOWN_RPC_PARAM",
                      file: relPath,
                      line,
                      message: `.rpc("${fnLit}") passes unknown parameter "${key}" (declared: [${fnMeta.params.join(", ")}]).`,
                    });
                  }
                }
              }
            }
          }
        }

        // B. Extended `.from("table")` AST validation
        if (enforceColumns && POSTGREST_CHAIN_METHODS.has(meth)) {
          const isDirect = isDirectFromChain(node.expression.expression);
          const tbl = resolveFromTableRoot(node.expression.expression, builderMap);
          const tableCols = tbl ? schema.tables.get(tbl) : null;
          if (tbl && tableCols) {
            if (meth === "select" && node.arguments.length >= 1) {
              const selLit = getStaticString(node.arguments[0]);
              if (selLit) {
                if (selLit.includes("(")) {
                  validateEmbeddedRelations(selLit, tbl, relPath, line, schema, violations);
                }
                // Check scalar columns on intermediate query builder variables (`q = q.select("bad_col")`)
                if (!isDirect) {
                  for (const item of splitTopLevelCommas(selLit)) {
                    if (!item || item === "*" || item.includes("(")) continue;
                    const colPart = item.includes(":") ? item.split(":").pop() || "" : item;
                    const cleanCol = colPart.split("::")[0].split("->")[0].split("!")[0].trim().replace(/^"+|"+$/g, "").toLowerCase();
                    if (cleanCol && cleanCol !== "*" && /^[a-z_][a-z0-9_]*$/.test(cleanCol) && !tableCols.has(cleanCol)) {
                      violations.push({
                        rule: "UNKNOWN_COLUMN",
                        file: relPath,
                        line,
                        message: `.from("${tbl}").select() references unknown column "${cleanCol}".`,
                      });
                    }
                  }
                }
              }
            } else if (meth === "not" || meth === "filter") {
              const colLit = getStaticString(node.arguments[0]);
              if (colLit && !colLit.includes(".")) {
                const baseCol = colLit.split("->")[0].trim().toLowerCase();
                if (baseCol && /^[a-z_][a-z0-9_]*$/.test(baseCol) && !tableCols.has(baseCol)) {
                  violations.push({
                    rule: "UNKNOWN_COLUMN",
                    file: relPath,
                    line,
                    message: `.from("${tbl}").${meth}() references unknown column "${baseCol}".`,
                  });
                }
              }
            } else if (FILTER_ORDER_METHODS.has(meth) && !isDirect) {
              const colLit = getStaticString(node.arguments[0]);
              if (colLit && !colLit.includes(".")) {
                const baseCol = colLit.split("->")[0].trim().toLowerCase();
                if (baseCol && /^[a-z_][a-z0-9_]*$/.test(baseCol) && !tableCols.has(baseCol)) {
                  violations.push({
                    rule: "UNKNOWN_COLUMN",
                    file: relPath,
                    line,
                    message: `.from("${tbl}").${meth}() references unknown column "${baseCol}".`,
                  });
                }
              }
            } else if (meth === "match" && node.arguments[0]) {
              let arg0 = node.arguments[0];
              while (ts.isParenthesizedExpression(arg0)) arg0 = arg0.expression;
              if (ts.isObjectLiteralExpression(arg0)) {
                for (const key of getStaticObjectKeys(arg0)) {
                  const lc = key.toLowerCase();
                  if (!tableCols.has(lc)) {
                    violations.push({
                      rule: "UNKNOWN_COLUMN",
                      file: relPath,
                      line,
                      message: `.from("${tbl}").match() references unknown column "${lc}".`,
                    });
                  }
                }
              }
            } else if (meth === "or" && node.arguments[0]) {
              const orLit = getStaticString(node.arguments[0]);
              if (orLit) {
                for (const col of extractPostgrestOrColumns(orLit)) {
                  if (!tableCols.has(col)) {
                    violations.push({
                      rule: "UNKNOWN_COLUMN",
                      file: relPath,
                      line,
                      message: `.from("${tbl}").or() references unknown column "${col}".`,
                    });
                  }
                }
              }
            } else if ((meth === "insert" || meth === "upsert" || meth === "update") && node.arguments[0]) {
              let arg0 = node.arguments[0];
              while (ts.isParenthesizedExpression(arg0)) arg0 = arg0.expression;
              /** @type {Set<string>} */
              const keysToCheck = new Set();
              if (ts.isArrayLiteralExpression(arg0) || (ts.isCallExpression(arg0) && ts.isPropertyAccessExpression(arg0.expression) && arg0.expression.name.text === "map")) {
                for (const ol of extractReturnedObjectLiterals(arg0)) {
                  for (const k of getStaticObjectKeys(ol)) keysToCheck.add(k);
                }
              } else if (ts.isIdentifier(arg0)) {
                const tracked = payloadMap.get(arg0.text);
                if (tracked && tracked.safe && tracked.count === 1) {
                  for (const k of tracked.keys) keysToCheck.add(k);
                }
              } else if (!isDirect && ts.isObjectLiteralExpression(arg0)) {
                for (const k of getStaticObjectKeys(arg0)) keysToCheck.add(k);
              }
              for (const k of keysToCheck) {
                const lc = k.toLowerCase();
                if (!tableCols.has(lc)) {
                  violations.push({
                    rule: "UNKNOWN_COLUMN",
                    file: relPath,
                    line,
                    message: `.from("${tbl}").${meth}() writes unknown column "${lc}".`,
                  });
                }
              }
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(scopeNode);
  };

  walkScope(sf, new Map(), new Map(), new Map());
  return violations;
}

const DIRECT_COSTS_COUPLED_COLS = new Map([
  ["pulse_jobs", { total: "direct_costs", contractor: "jc_contractor_costs", passthrough: "jc_external_costs" }],
  ["pulse_retainer_series", { total: "base_direct_costs", contractor: "base_contractor_costs", passthrough: "base_passthrough_costs" }],
  ["pulse_retainer_rate_tiers", { total: "monthly_direct_costs", contractor: "monthly_contractor_costs", passthrough: "monthly_passthrough_costs" }],
]);
const FX_COUPLED_TABLES = new Set([
  "accounting_invoices",
  "accounting_direct_costs",
]);

/**
 * Scans a source file for:
 *   1. Coupled Wave 10 direct-cost `.select(...)` omissions
 *   2. Coupled FX `.select(...)` omissions on accounting invoice/bill tables
 *   3. `.upsert(..., { onConflict })` targeting a partial unique index (`42P10`)
 * @param {string} src
 * @param {string} relPath
 * @param {{ partialUniqueIndexes?: Map<string, Set<string>> }} [schema]
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanCoupledSelectAndPartialConflictGuards(src, relPath, schema = null) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  if (!src || relPath.startsWith("tests/")) return violations;
  const isScript = relPath.startsWith("scripts/");
  const lines = String(src).split(/\r?\n/);
  const chainRe = /\.from\(\s*["']([a-z0-9_]+)["']\s*\)((?:(?!\.from\s*\()[\s\S]){0,420}?)(?=;|\n\s*\n|\.from\s*\(|$)/g;
  let m;
  while ((m = chainRe.exec(src)) !== null) {
    const tbl = m[1].toLowerCase();
    const body = m[2];
    const lineIdx = src.slice(0, m.index).split(/\r?\n/).length - 1;
    const prevLine = lineIdx > 0 ? lines[lineIdx - 1] || "" : "";
    const curLine = lines[lineIdx] || "";
    const windowTxt = `${prevLine}\n${curLine}\n${body}`;

    const selM = !isScript ? body.match(/\.select\(\s*["'`]([^"'`]+)["'`]/) : null;
    if (selM) {
      const colsRaw = selM[1];
      if (!colsRaw.includes("*")) {
        const dcSpec = DIRECT_COSTS_COUPLED_COLS.get(tbl);
        if (dcSpec) {
          const totalRe = new RegExp(`\\b${dcSpec.total}\\b`);
          const contrRe = new RegExp(`\\b${dcSpec.contractor}\\b`);
          const ptRe = new RegExp(`\\b${dcSpec.passthrough}\\b`);
          if (
            totalRe.test(colsRaw) &&
            (!contrRe.test(colsRaw) || !ptRe.test(colsRaw)) &&
            !/coupled-select-ok:/i.test(windowTxt)
          ) {
            violations.push({
              rule: "COUPLED_DIRECT_COSTS_SELECT_MISSING",
              file: relPath,
              line: lineIdx + 1,
              message: `.from("${tbl}").select(...) selects "${dcSpec.total}" without both "${dcSpec.contractor}" and "${dcSpec.passthrough}". Include both Wave 10 bucket columns or annotate // coupled-select-ok: <reason>.`,
            });
          }
        }
        if (
          FX_COUPLED_TABLES.has(tbl) &&
          /\b(?:sub_total|total|net_amount|gross_amount)\b/.test(colsRaw) &&
          (!/\bcurrency_code\b/.test(colsRaw) || !/\bcurrency_rate\b/.test(colsRaw)) &&
          !/fx-columns-not-needed:/i.test(windowTxt)
        ) {
          violations.push({
            rule: "COUPLED_FX_COLUMNS_SELECT_MISSING",
            file: relPath,
            line: lineIdx + 1,
            message: `.from("${tbl}").select(...) selects monetary totals without both "currency_code" and "currency_rate". Include FX columns or annotate // fx-columns-not-needed: <reason>.`,
          });
        }
      }
    }

    const upsM = body.match(/\.upsert\([\s\S]*?onConflict\s*:\s*["']([^"']+)["']/);
    if (upsM && schema?.partialUniqueIndexes instanceof Map) {
      const normConflict = upsM[1].split(",").map((c) => c.trim().toLowerCase()).filter(Boolean).join(",");
      if (normConflict && schema.partialUniqueIndexes.get(tbl)?.has(normConflict)) {
        violations.push({
          rule: "PARTIAL_UNIQUE_INDEX_ON_CONFLICT",
          file: relPath,
          line: lineIdx + 1,
          message: `.from("${tbl}").upsert(..., { onConflict: "${upsM[1]}" }) targets a partial unique index and will fail with Postgres 42P10. Upsert by primary key "id" instead.`,
        });
      }
    }
  }
  return violations;
}
