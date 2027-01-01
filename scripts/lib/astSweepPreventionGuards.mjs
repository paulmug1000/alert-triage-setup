/**
 * ============================================================================
 * SWEEP PREVENTION AST & RATCHET GUARDS
 * (`scripts/lib/astSweepPreventionGuards.mjs`)
 * ============================================================================
 * Enforces structural rules derived from the 24h / 48h / 2-week / 8-week
 * line-by-line code audits (~450+ verified findings):
 *
 *   Hard-zero rules (must always be 0 violations):
 *     1. UNGUARDED_SHEET_ROW_EQUALITY   — `.sheetRow === x.sheetRow` w/o null/>0 guard
 *     2. DATE_INPUT_SYNTHETIC_EVENT_TRAP — `<DateInput onChange={(val) => ...}>` w/o
 *                                          `outputFormat="iso"` or `.target` access
 *     3. FETCH_ALL_PAGED_ROWS_SHAPE_MISUSE — `const x = await fetchAllPagedRows(...)`
 *                                            treated as Array or missing `.error` check
 *     4. UNANNOTATED_36M_BRIDGE_ARRAY   — `[6, 21, 36]` outside `services/sheetBridge/`
 *                                         missing `// bridge-36m-only: <reason>`
 *
 *   Ratchet rules (0 on new files, zero growth allowed on grandfathered files):
 *     5. NEW_FILE_MAX_LINES_EXCEEDED    — <= 1,500 lines for new files;
 *                                         <= min(4999, baseline + 50) for legacy
 *     6. INLINE_CURRENCY_STRIP_REGEX    — `.replace(/[£$€,\s]/g, "")`
 *     7. HARDCODED_EN_GB_LOCALE_FORMAT  — `.toLocaleString("en-GB", ...)`
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export const NEW_FILE_MAX_LINES = 1500;
export const LEGACY_GROWTH_ALLOWANCE = 50;
export const LEGACY_HARD_CEILING = 4999;

const SCAN_DIRS = ["components", "pages", "services", "utils", "hooks", "contexts", "scripts"];
const SCAN_EXTS = new Set([".js", ".jsx", ".mjs"]);

const SHEET_ROW_EQ_RE = /\.(sheetRow|rowNum|sheet_row_num)\s*===\s*[a-zA-Z0-9_?.]+\.(sheetRow|rowNum|sheet_row_num)\b/;
const SHEET_ROW_GUARD_RE = /!= null|!== null|> 0|>= 1|>= 2|Number\.isInteger|positive/i;
const INLINE_CURRENCY_STRIP_RE = /\.replace\(\s*\/\[[^\]]*[£$€][^\]]*\]\/g\s*,\s*""\s*\)/g;
const HARDCODED_EN_GB_RE = /\.toLocaleString\(\s*["']en-GB["']/g;
const BRIDGE_ARRAY_36M_RE = /\[\s*6\s*,\s*21\s*,\s*36\s*\]/;

const BASELINE_PATH_REL = "scripts/lib/sweepGuardRatchetBaseline.json";

const SANCTIONED_PULSE_JOBS_DELETE_FILES = new Set([
  "services/proactiveAdvisoryAndActionChecks.js",
  "services/relationalJobsService.js",
  "services/relationalPortalJobsService.js",
  "services/relationalRetainersShared.js",
  "services/relationalTriageService.js",
  "services/relationalVariableRetainersService.js",
  "services/relationalWorkspaceCatalogService.js",
  "services/unifiedRetainerConsolidationHelper.js",
]);

/**
 * Blocks direct `recalculateClientPureRelational(` calls inside interactive
 * `/api/pma/*` and `/api/portal/*` handlers (must use `scheduleOrRunInteractivePureRecalc`).
 * @param {string} src
 * @param {string} relPath
 */
export function scanInteractiveApiSyncRecalc(src, relPath) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  if (!relPath.startsWith("pages/api/pma/") && !relPath.startsWith("pages/api/portal/")) return violations;
  const lines = String(src || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const code = stripSingleLineComment(lines[i]);
    const prev = i > 0 ? lines[i - 1] : "";
    if (/\brecalculateClientPureRelational\s*\(/.test(code) && !/sync-recalc-ok:/i.test(lines[i]) && !/sync-recalc-ok:/i.test(prev)) {
      violations.push({
        rule: "INTERACTIVE_API_SYNC_RECALC_FORBIDDEN",
        file: relPath,
        line: i + 1,
        message: `Direct recalculateClientPureRelational() in interactive API route "${relPath}:${i + 1}". Use scheduleOrRunInteractivePureRecalc() instead or annotate // sync-recalc-ok: <reason>.`,
      });
    }
  }
  return violations;
}

/**
 * Flags `withDeferredClientCommit(...)` expression statements whose return value
 * is discarded even though the callback returns an object containing `success`,
 * `error`, or `statusCode`.
 * @param {ts.SourceFile} sf
 * @param {string} relPath
 */
export function scanDiscardedDeferredCommitResult(sf, relPath) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  const hasResultObjectReturn = (fnNode) => {
    const isResultObjLiteral = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      if (!cur || !ts.isObjectLiteralExpression(cur)) return false;
      for (const prop of cur.properties) {
        const name = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : "";
        if (name === "success" || name === "error" || name === "statusCode") return true;
      }
      return false;
    };
    if (fnNode.body && !ts.isBlock(fnNode.body)) {
      return isResultObjLiteral(fnNode.body);
    }
    let found = false;
    const visitFn = (n) => {
      if (found) return;
      // Do not descend into nested functions inside the callback
      if (n !== fnNode && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n))) return;
      if (ts.isReturnStatement(n) && n.expression && isResultObjLiteral(n.expression)) {
        found = true;
        return;
      }
      ts.forEachChild(n, visitFn);
    };
    if (fnNode.body) visitFn(fnNode.body);
    return found;
  };
  const visit = (node) => {
    if (ts.isExpressionStatement(node)) {
      let expr = node.expression;
      if (ts.isAwaitExpression(expr)) expr = expr.expression;
      if (
        ts.isCallExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === "withDeferredClientCommit" &&
        expr.arguments.length >= 2 &&
        (ts.isArrowFunction(expr.arguments[1]) || ts.isFunctionExpression(expr.arguments[1])) &&
        hasResultObjectReturn(expr.arguments[1])
      ) {
        const line = sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1;
        violations.push({
          rule: "DISCARDED_DEFERRED_COMMIT_RESULT",
          file: relPath,
          line,
          message: `withDeferredClientCommit() return value is discarded even though its callback returns { success/error/statusCode }. Capture and propagate the return value.`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/**
 * Flags duplicate non-retired `cellRef` mappings in `utils/fleetClientSettingsCoreDefs.js`.
 * @param {string} src
 * @param {string} relPath
 */
export function scanDuplicateActiveFleetCellRefs(src, relPath) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  if (relPath !== "utils/fleetClientSettingsCoreDefs.js") return violations;
  const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  /** @type {Map<string, Array<{ id: string, line: number }>>} */
  const byCellRef = new Map();
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      let id = "";
      let cellRef = "";
      let retired = false;
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop) || !prop.name) continue;
        const k = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : "";
        if (k === "id" && ts.isStringLiteral(prop.initializer)) id = prop.initializer.text;
        else if (k === "cellRef" && ts.isStringLiteral(prop.initializer)) cellRef = prop.initializer.text.trim();
        else if (k === "retired" && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) retired = true;
      }
      if (id && cellRef && !retired) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        if (!byCellRef.has(cellRef)) byCellRef.set(cellRef, []);
        byCellRef.get(cellRef).push({ id, line });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const [cellRef, entries] of byCellRef.entries()) {
    if (entries.length > 1) {
      violations.push({
        rule: "DUPLICATE_ACTIVE_FLEET_CELL_REF",
        file: relPath,
        line: entries[1].line,
        message: `Duplicate active (non-retired) cellRef "${cellRef}" mapped by: ${entries.map((e) => e.id).join(", ")}. Mark the superseded entry retired: true.`,
      });
    }
  }
  return violations;
}

/**
 * Blocks new direct `.from("pulse_jobs").delete()` calls outside the audited
 * FK-repointing helper files (`ON DELETE CASCADE` safety).
 * @param {string} src
 * @param {string} relPath
 */
export function scanUnsafePulseJobsDirectDelete(src, relPath) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  if ((!relPath.startsWith("services/") && !relPath.startsWith("pages/api/")) || SANCTIONED_PULSE_JOBS_DELETE_FILES.has(relPath)) {
    return violations;
  }
  const re = /\.from\(\s*["']pulse_jobs["']\s*\)[\s\S]{0,120}?\.delete\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const lineIdx = src.slice(0, m.index).split(/\r?\n/).length - 1;
    const prev = lineIdx > 0 ? (String(src).split(/\r?\n/)[lineIdx - 1] || "") : "";
    if (/cascade-delete-ok:/i.test(prev)) continue;
    violations.push({
      rule: "UNSAFE_PULSE_JOBS_DIRECT_DELETE",
      file: relPath,
      line: lineIdx + 1,
      message: `Direct .from("pulse_jobs").delete() outside sanctioned FK-repointing helpers. Use deleteJobDirect / repointJobTransitionForeignKeys to protect ON DELETE CASCADE child tables.`,
    });
  }
  return violations;
}

/**
 * Walk JS/JSX/MJS files recursively under `dirAbs`.
 * @param {string} dirAbs
 * @param {string[]} [out]
 * @returns {string[]}
 */
function walkSourceFiles(dirAbs, out = []) {
  if (!fs.existsSync(dirAbs)) return out;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      walkSourceFiles(full, out);
    } else if (SCAN_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strip JS line/block comments lightly for regex metrics so comment examples don't fire.
 * @param {string} line
 * @returns {string}
 */
function stripSingleLineComment(line) {
  const idx = line.indexOf("//");
  if (idx === -1) return line;
  // Preserve URLs like https:// or regex literals containing //
  if (idx > 0 && line[idx - 1] === ":") return line;
  return line.slice(0, idx);
}

/**
 * Count regex matches across non-comment lines of `src`.
 * @param {string} src
 * @param {RegExp} globalRe
 * @returns {number}
 */
export function countCodeMatches(src, globalRe) {
  let total = 0;
  const lines = String(src || "").split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    globalRe.lastIndex = 0;
    const m = raw.match(globalRe);
    if (m) total += m.length;
  }
  return total;
}

/**
 * Load optional TypeScript SourceFile from cache or parse on demand.
 * @param {string} absPath
 * @param {string} src
 * @param {Map<string, ts.SourceFile> | null} astCache
 * @returns {ts.SourceFile}
 */
function getOrParseAst(absPath, src, astCache) {
  if (astCache?.has(absPath)) return astCache.get(absPath);
  const kind = absPath.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(absPath, src, ts.ScriptTarget.Latest, true, kind);
  astCache?.set(absPath, sf);
  return sf;
}

/**
 * Check whether an AST node subtree references `<ident>.target` or `<ident>?.target`.
 * @param {ts.Node} root
 * @param {string} identName
 * @returns {boolean}
 */
function subtreeReadsTarget(root, identName) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "target" &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === identName
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/**
 * Scan `<DateInput ... />` elements for the 1-arg `onChange={(val) => ...}` trap
 * where `outputFormat="iso"` is missing and `val.target` is never accessed.
 * @param {ts.SourceFile} sf
 * @param {string} relPath
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanDateInputSyntheticEventTraps(sf, relPath) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  const checkAttrs = (tagNameNode, attributes) => {
    if (!ts.isIdentifier(tagNameNode) || tagNameNode.text !== "DateInput") return;
    let hasOutputFormat = false;
    /** @type {ts.JsxAttribute | null} */
    let onChangeAttr = null;
    for (const prop of attributes.properties) {
      if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
      if (prop.name.text === "outputFormat") hasOutputFormat = true;
      if (prop.name.text === "onChange") onChangeAttr = prop;
    }
    if (hasOutputFormat || !onChangeAttr?.initializer || !ts.isJsxExpression(onChangeAttr.initializer)) {
      return;
    }
    const expr = onChangeAttr.initializer.expression;
    if (!expr || !(ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))) return;
    if (expr.parameters.length !== 1) return;
    const p0 = expr.parameters[0];
    if (!ts.isIdentifier(p0.name)) return;
    const paramName = p0.name.text;
    if (subtreeReadsTarget(expr.body, paramName)) return;
    const line = sf.getLineAndCharacterOfPosition(onChangeAttr.getStart(sf)).line + 1;
    violations.push({
      rule: "DATE_INPUT_SYNTHETIC_EVENT_TRAP",
      file: relPath,
      line,
      message: `<DateInput> omits outputFormat="iso" and uses 1-arg onChange(${paramName}) without reading ${paramName}.target; first argument is a SyntheticEvent.`,
    });
  };

  const visit = (node) => {
    if (ts.isJsxSelfClosingElement(node)) {
      checkAttrs(node.tagName, node.attributes);
    } else if (ts.isJsxOpeningElement(node)) {
      checkAttrs(node.tagName, node.attributes);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/**
 * Scan `const x = await fetchAllPagedRows(...)` (direct assignment, not `.then(...)`)
 * for Array misuse (`Array.isArray(x)`, `x.length`, `x.map`, etc.) or missing `x.error` checks.
 * @param {ts.SourceFile} sf
 * @param {string} src
 * @param {string} relPath
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanFetchAllPagedRowsShapeMisuse(sf, src, relPath) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  const lines = src.split(/\r?\n/);

  const isAwaitFetchAllPagedCall = (init) => {
    if (!init || !ts.isAwaitExpression(init)) return false;
    const expr = init.expression;
    if (!ts.isCallExpression(expr)) return false;
    return ts.isIdentifier(expr.expression) && expr.expression.text === "fetchAllPagedRows";
  };

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isAwaitFetchAllPagedCall(node.initializer)) {
      const varName = node.name.text;
      const lineIdx = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
      const prevLine = lineIdx > 0 ? lines[lineIdx - 1] : "";
      const curLine = lines[lineIdx] || "";
      if (/paged-error-ok:/i.test(prevLine) || /paged-error-ok:/i.test(curLine)) {
        return;
      }

      // Inspect enclosing block/statement tail after this declaration
      /** @type {ts.Node | undefined} */
      let scopeBlock = node.parent;
      while (scopeBlock && !ts.isBlock(scopeBlock) && !ts.isSourceFile(scopeBlock)) {
        scopeBlock = scopeBlock.parent;
      }
      if (!scopeBlock) return;
      const declPos = node.getEnd();
      const tailText = src.slice(declPos, Math.min(scopeBlock.getEnd(), declPos + 1500));

      const arrayMisuseRe = new RegExp(
        `Array\\.isArray\\(\\s*${varName}\\s*\\)|\\b${varName}\\.(?:length|map|filter|forEach|some|every|find|slice)\\b`
      );
      const errCheckRe = new RegExp(`\\b${varName}\\??\\.error\\b`);
      if (arrayMisuseRe.test(tailText)) {
        violations.push({
          rule: "FETCH_ALL_PAGED_ROWS_SHAPE_MISUSE",
          file: relPath,
          line: lineIdx + 1,
          message: `"${varName}" receives { data, error } from fetchAllPagedRows() — never treat it as an Array.`,
        });
      } else if (!errCheckRe.test(tailText)) {
        violations.push({
          rule: "FETCH_ALL_PAGED_ROWS_SHAPE_MISUSE",
          file: relPath,
          line: lineIdx + 1,
          message: `"${varName}" receives { data, error } from fetchAllPagedRows() without checking "${varName}.error".`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/**
 * Scan line-level hard-zero rules on a single file.
 * @param {string} src
 * @param {string} relPath
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanSweepLineRules(src, relPath) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];
  const lines = String(src || "").split(/\r?\n/);
  const isSheetBridge = relPath.startsWith("services/sheetBridge/");
  const isGuardSelf =
    relPath === "scripts/lib/astSweepPreventionGuards.mjs" ||
    relPath === "scripts/check-stage-static-guards.mjs";
  if (isGuardSelf) return violations;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    const code = stripSingleLineComment(raw);
    const prev = i > 0 ? lines[i - 1] : "";

    if (SHEET_ROW_EQ_RE.test(code) && !SHEET_ROW_GUARD_RE.test(code) && !/sheet-row-eq-ok:/i.test(`${prev} ${raw}`)) {
      violations.push({
        rule: "UNGUARDED_SHEET_ROW_EQUALITY",
        file: relPath,
        line: i + 1,
        message: "Unguarded sheetRow/rowNum equality can falsely collide on overflow rows (null === null). Prefer entity UUID or guard `!= null` / `> 0`.",
      });
    }

    if (
      !isSheetBridge &&
      BRIDGE_ARRAY_36M_RE.test(code) &&
      !/bridge-36m-only:/i.test(raw) &&
      !/bridge-36m-only:/i.test(prev)
    ) {
      violations.push({
        rule: "UNANNOTATED_36M_BRIDGE_ARRAY",
        file: relPath,
        line: i + 1,
        message: "Hardcoded `[6, 21, 36]` outside `services/sheetBridge/`. Derive FY bands from `fyCount`/`fyCalendar`, or annotate `// bridge-36m-only: <reason>`.",
      });
    }
  }
  return violations;
}

/**
 * Compute ratchet metrics snapshot for generating `sweepGuardRatchetBaseline.json`.
 * @param {string} appRoot
 * @returns {{ generatedAt: string, newFileMaxLines: number, maxLinesByFile: Record<string, number>, inlineCurrencyStripByFile: Record<string, number>, enGbLocaleByFile: Record<string, number> }}
 */
export function buildSweepGuardRatchetBaseline(appRoot) {
  /** @type {Record<string, number>} */
  const maxLinesByFile = {};
  /** @type {Record<string, number>} */
  const inlineCurrencyStripByFile = {};
  /** @type {Record<string, number>} */
  const enGbLocaleByFile = {};

  for (const relDir of SCAN_DIRS) {
    const absDir = path.join(appRoot, relDir);
    for (const absPath of walkSourceFiles(absDir)) {
      const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
      const src = fs.readFileSync(absPath, "utf8");
      const lines = src.split(/\r?\n/).length;
      if (lines > NEW_FILE_MAX_LINES) {
        maxLinesByFile[relPath] = lines;
      }
      const stripCount = countCodeMatches(src, INLINE_CURRENCY_STRIP_RE);
      if (stripCount > 0) inlineCurrencyStripByFile[relPath] = stripCount;
      const enGbCount = countCodeMatches(src, HARDCODED_EN_GB_RE);
      if (enGbCount > 0) enGbLocaleByFile[relPath] = enGbCount;
    }
  }

  const sortKeys = (obj) => Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));
  return {
    generatedAt: new Date().toISOString().slice(0, 10),
    newFileMaxLines: NEW_FILE_MAX_LINES,
    maxLinesByFile: sortKeys(maxLinesByFile),
    inlineCurrencyStripByFile: sortKeys(inlineCurrencyStripByFile),
    enGbLocaleByFile: sortKeys(enGbLocaleByFile),
  };
}

const RAW_CELLS_OVER_TYPED_RE =
  /(?:hasRaw|rawCells\.length)\s*\?\s*\(?\s*rawCells\[\d+\][^:\n]*:\s*\(?\s*(?:inv|exp|invSlot|expSlot)\??\.(?:amount|status|invoice_ref|send_date|days_to_pay|of_which_recharged|cost_month|description|vat_applicable|received_date|external_app_id)\b|(?:rawCells\[\d+\]|raw_cells\??\.\[\d+\])\s*\?\?\s*(?:inv|exp|invSlot|expSlot|[A-Za-z_]\w*)\??\.(?:amount|status|invoice_ref|send_date|days_to_pay|of_which_recharged|cost_month|description|vat_applicable|received_date|external_app_id)\b/;

const ALLOWED_TAIL_START_INDEX_RE = /^(?:curRows|currentMaxRows|sheetRowCount|postRows|props\.rowCount|calcTabMeta\.rowCount|calcCurRows|safeCurRows\s*-\s*1|Math\.max\(\s*1\s*,\s*(?:safeCurRows\s*-\s*1|Number\(calcTabMeta\.rowCount\)\s*-\s*1)\s*\))$/;

/**
 * Flags mid-sheet `insertDimension` or `deleteDimension` calls on ROWS inside
 * `services/` or `pages/api/` so pre-allocated job tabs (`Confirmed` = 5,002,
 * `Pipeline` = 1,000) strictly obey the `moveDimension`-only blank row pool
 * invariant (`v3.243`).
 */
export function scanForbiddenMidSheetInsertDeleteDimension(sf, src, relPath) {
  const out = [];
  if (!sf || (!relPath.startsWith("services/") && !relPath.startsWith("pages/api/"))) return out;
  const srcLines = String(src || "").split(/\r?\n/);

  const getObjProp = (objLit, propName) => {
    if (!objLit || !ts.isObjectLiteralExpression(objLit)) return null;
    for (const prop of objLit.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const nameText = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : "";
      if (nameText === propName) return prop.initializer;
    }
    return null;
  };

  const visit = (node) => {
    if (ts.isPropertyAssignment(node)) {
      const nameText = ts.isIdentifier(node.name)
        ? node.name.text
        : ts.isStringLiteral(node.name)
          ? node.name.text
          : "";
      if (nameText === "insertDimension" || nameText === "deleteDimension") {
        const rangeObj = getObjProp(node.initializer, "range");
        const dimInit = getObjProp(rangeObj, "dimension");
        const dimText = dimInit ? dimInit.getText(sf).replace(/["']/g, "") : "ROWS";
        if (dimText !== "COLUMNS") {
          const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
          const curLine = srcLines[ln] || "";
          const prevLine = ln > 0 ? srcLines[ln - 1] || "" : "";
          const windowText = `${prevLine}\n${curLine}`;
          const hasNonJobOk = windowText.includes("non-job-tab-dimension-ok");
          const hasTailOk = windowText.includes("tail-capacity-append-only");
          const startInit = getObjProp(rangeObj, "startIndex");
          const startText = startInit ? startInit.getText(sf).trim() : "";
          const isExplicitTailInsert =
            nameText === "insertDimension" &&
            (hasTailOk || ALLOWED_TAIL_START_INDEX_RE.test(startText));
          if (!hasNonJobOk && !isExplicitTailInsert) {
            out.push({
              rule: "MID_SHEET_INSERT_DELETE_DIMENSION_FORBIDDEN",
              file: relPath,
              line: ln + 1,
              message: `Forbidden mid-sheet "${nameText}" (startIndex=${startText || "?"}) in "${relPath}:${ln + 1}". Use buildBlankPoolRowMoveRequest() / moveDimension from the trailing blank pool instead (never insert or delete rows inside Confirmed/Pipeline).`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * Flags expressions that read stale `raw_cells[...]` ahead of typed
 * `pulse_job_invoices` / `pulse_job_expenses` columns (`v3.242` Bug 2 guard).
 */
export function scanRawCellsOverTypedColumn(src, relPath) {
  const out = [];
  if (!relPath.startsWith("services/") && !relPath.startsWith("utils/")) return out;
  if (!src.includes("rawCells") && !src.includes("raw_cells")) return out;
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:\/\/|\/?\*)/.test(line)) continue;
    if (line.includes("raw-cells-precedence-ok")) continue;
    if (RAW_CELLS_OVER_TYPED_RE.test(line)) {
      out.push({
        rule: "RAW_CELLS_OVER_TYPED_COLUMN_FORBIDDEN",
        file: relPath,
        line: i + 1,
        message: `Stale raw_cells read ahead of typed invoice/expense column in "${relPath}:${i + 1}". Prefer typed columns (inv.amount, inv.status, exp.amount, etc.) with raw_cells only as a fallback.`,
      });
    }
  }
  return out;
}

/**
 * Run all AST, line-level, and ratchet sweep-prevention guards across `appRoot`.
 * @param {string} appRoot
 * @param {{ fileCache?: Map<string, { src: string }> | null, astCache?: Map<string, ts.SourceFile> | null, baselineOverride?: any }} [options]
 * @returns {Array<{ rule: string, file: string, line: number, message: string }>}
 */
export function scanAstSweepPreventionGuards(appRoot, { fileCache = null, astCache = null, baselineOverride = null } = {}) {
  /** @type {Array<{ rule: string, file: string, line: number, message: string }>} */
  const violations = [];

  let baseline = baselineOverride;
  if (!baseline) {
    const bp = path.join(appRoot, BASELINE_PATH_REL);
    baseline = fs.existsSync(bp) ? JSON.parse(fs.readFileSync(bp, "utf8")) : null;
  }

  const maxLinesBase = baseline?.maxLinesByFile || {};
  const stripBase = baseline?.inlineCurrencyStripByFile || {};
  const enGbBase = baseline?.enGbLocaleByFile || {};

  for (const relDir of SCAN_DIRS) {
    const absDir = path.join(appRoot, relDir);
    for (const absPath of walkSourceFiles(absDir)) {
      const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
      if (relPath === "scripts/lib/astSweepPreventionGuards.mjs") continue;

      const src = fileCache?.has(absPath) ? fileCache.get(absPath).src : fs.readFileSync(absPath, "utf8");
      const lineCount = src.split(/\r?\n/).length;

      // 1. Line-level hard-zero rules
      violations.push(...scanSweepLineRules(src, relPath));
      violations.push(...scanInteractiveApiSyncRecalc(src, relPath));
      violations.push(...scanDuplicateActiveFleetCellRefs(src, relPath));
      violations.push(...scanUnsafePulseJobsDirectDelete(src, relPath));
      violations.push(...scanRawCellsOverTypedColumn(src, relPath));

      // 2. AST hard-zero rules
      const needsDateInputAst = relPath.endsWith(".jsx") && src.includes("<DateInput");
      const needsPagedAst = src.includes("fetchAllPagedRows");
      const needsDeferredCommitAst = src.includes("withDeferredClientCommit");
      const needsRecalcLoopAst =
        (relPath.startsWith("services/") || relPath.startsWith("pages/api/")) &&
        (src.includes("recalculateClientPureRelational") || src.includes("commitDirectRelationalProjectionToEngine_"));
      const needsModalResolveFetchAst =
        relPath.startsWith("components/") &&
        relPath.endsWith("Modal.jsx") &&
        src.includes("resolve_proactive_alert");
      const needsDimensionAst =
        (relPath.startsWith("services/") || relPath.startsWith("pages/api/")) &&
        (src.includes("insertDimension") || src.includes("deleteDimension"));
      if (needsDateInputAst || needsPagedAst || needsDeferredCommitAst || needsRecalcLoopAst || needsModalResolveFetchAst || needsDimensionAst) {
        const sf = getOrParseAst(absPath, src, astCache);
        if (needsDateInputAst) {
          violations.push(...scanDateInputSyntheticEventTraps(sf, relPath));
        }
        if (needsPagedAst && relPath !== "scripts/lib/cliSafetyHarness.mjs") {
          violations.push(...scanFetchAllPagedRowsShapeMisuse(sf, src, relPath));
        }
        if (needsDeferredCommitAst) {
          violations.push(...scanDiscardedDeferredCommitResult(sf, relPath));
        }
        if (needsDimensionAst) {
          violations.push(...scanForbiddenMidSheetInsertDeleteDimension(sf, src, relPath));
        }
        if (needsRecalcLoopAst) {
          const srcLines = src.split(/\r?\n/);
          const visitLoop = (node, inLoop) => {
            const isLoop =
              ts.isForStatement(node) ||
              ts.isForOfStatement(node) ||
              ts.isForInStatement(node) ||
              ts.isWhileStatement(node) ||
              ts.isDoStatement(node);
            if (inLoop && ts.isCallExpression(node)) {
              const callee = node.expression.getText(sf);
              if (
                callee === "recalculateClientPureRelational" ||
                callee === "commitDirectRelationalProjectionToEngine_" ||
                callee.endsWith(".recalculateClientPureRelational") ||
                callee.endsWith(".commitDirectRelationalProjectionToEngine_")
              ) {
                const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
                const curLine = srcLines[ln] || "";
                const prevLine = ln > 0 ? srcLines[ln - 1] || "" : "";
                if (!curLine.includes("multi-tenant-recalc-loop-ok") && !prevLine.includes("multi-tenant-recalc-loop-ok")) {
                  violations.push({
                    rule: "RECALC_INSIDE_LOOP_FORBIDDEN",
                    file: relPath,
                    line: ln + 1,
                    message: `"${callee}" invoked inside a loop in "${relPath}:${ln + 1}". Wrap single-client loops in withDeferredClientCommit(...) or annotate legitimate multi-tenant sweeps with // multi-tenant-recalc-loop-ok.`,
                  });
                }
              }
            }
            ts.forEachChild(node, (c) => visitLoop(c, inLoop || isLoop));
          };
          visitLoop(sf, false);
        }
        if (needsModalResolveFetchAst) {
          const visitModal = (node) => {
            if (ts.isAwaitExpression(node) && ts.isCallExpression(node.expression)) {
              const callee = node.expression.expression.getText(sf);
              if (callee === "fetch" && node.expression.getText(sf).includes("resolve_proactive_alert")) {
                const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
                violations.push({
                  rule: "MODAL_SEQUENTIAL_RESOLVE_FETCH_FORBIDDEN",
                  file: relPath,
                  line: ln,
                  message: `Blocking "await fetch(... resolve_proactive_alert ...)" in "${relPath}:${ln}". Fire alert resolution non-blocking and call onClose() immediately after the primary mutation succeeds.`,
                });
              }
            }
            ts.forEachChild(node, visitModal);
          };
          visitModal(sf);
        }
      }

      // 3. Ratchet rules (skip if baseline unavailable)
      if (baseline) {
        const hasBaseLines = Object.prototype.hasOwnProperty.call(maxLinesBase, relPath);
        if (!hasBaseLines && lineCount > NEW_FILE_MAX_LINES) {
          violations.push({
            rule: "NEW_FILE_MAX_LINES_EXCEEDED",
            file: relPath,
            line: lineCount,
            message: `New/unbaselined file "${relPath}" has ${lineCount} lines (exceeds ${NEW_FILE_MAX_LINES}-line cap for new files — split into cohesive modules).`,
          });
        } else if (hasBaseLines) {
          const cap = Math.min(LEGACY_HARD_CEILING, Number(maxLinesBase[relPath]) + LEGACY_GROWTH_ALLOWANCE);
          if (lineCount > cap) {
            violations.push({
              rule: "NEW_FILE_MAX_LINES_EXCEEDED",
              file: relPath,
              line: lineCount,
              message: `Legacy file "${relPath}" grew to ${lineCount} lines (ratchet cap: ${cap} from baseline ${maxLinesBase[relPath]} — extract helpers instead of growing).`,
            });
          }
        }

        const stripCount = countCodeMatches(src, INLINE_CURRENCY_STRIP_RE);
        const stripCap = Number(stripBase[relPath] || 0);
        if (stripCount > stripCap) {
          violations.push({
            rule: "INLINE_CURRENCY_STRIP_REGEX",
            file: relPath,
            line: 1,
            message: `"${relPath}" has ${stripCount} inline currency-strip regex(es) (ratchet cap: ${stripCap}). Use parseMoney / stripCurrency instead.`,
          });
        }

        const enGbCount = countCodeMatches(src, HARDCODED_EN_GB_RE);
        const enGbCap = Number(enGbBase[relPath] || 0);
        if (enGbCount > enGbCap) {
          violations.push({
            rule: "HARDCODED_EN_GB_LOCALE_FORMAT",
            file: relPath,
            line: 1,
            message: `"${relPath}" has ${enGbCount} hardcoded .toLocaleString("en-GB") call(s) (ratchet cap: ${enGbCap}). Use formatMoney instead.`,
          });
        }
      }
    }
  }
  return violations;
}
