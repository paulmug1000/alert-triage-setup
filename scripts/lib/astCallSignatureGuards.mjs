/**
 * ============================================================================
 * PULSE STAGE-GATE: AST CALL-SIGNATURE, OPTION-KEY & RETURN-SHAPE GUARDS
 * ============================================================================
 * Fast TypeScript AST static analyzer (~1.5s across ~860 JS/JSX/MJS files)
 * enforcing zero guessed parameter/option/return shapes across the codebase:
 *
 *   1. AST_SYNTAX_ERROR                     — Parse errors in any JS/JSX/MJS file
 *   2. AST_CALL_ARITY_OVERFLOW              — More args than callee maxArity
 *   3. AST_CALL_EXTRA_ARGS_TO_OPTIONS_FN    — >1 arg to 1-options-object callee
 *   4. AST_CALL_PRIMITIVE_TO_DESTRUCTURED_OBJECT — Primitive literal to { ... } param
 *   5. AST_CALL_OBJECT_TO_POSITIONAL_SCALAR — Object literal to scalar-named param
 *   6. AST_CALL_UNKNOWN_OPTION_KEY          — Unknown key to closed { ... } param
 *                                             or body-destructured options param
 *   7. AST_CALL_UNKNOWN_RETURN_PROP         — Unknown property read/destructured from
 *                                             closed object-literal return value
 *   8. AST_CALL_SYNC_PROMISE_CHAIN          — .then()/.catch()/.finally() on strictly
 *                                             sync literal-returning function
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  isRealPulseAppRoot,
  readJsonCacheSafe,
  writeJsonCacheAtomic,
} from "./verificationCacheUtils.mjs";

const DEFAULT_SCAN_DIRS = ["pages", "services", "utils", "components", "lib", "hooks", "contexts", "config", "scripts"];
const SCAN_EXTS = new Set([".js", ".jsx", ".mjs"]);

const SCALAR_PARAM_EXACT_RE = /^(?:clientid|clientname|mastersheetid|clientsheetid|reconsheetid|spreadsheetid|tabname|tabtype|email|filename|url|token|key|path)$/i;
const SCALAR_PARAM_SUFFIX_RE = /(?:Id|Name|Email|Key|Url|Path|Token|Filename|TabName|TabType|RowNum|ColIdx)$/;
const NON_SCALAR_PARAM_RE = /(?:ctx|orobj|oropt|options|opts|payload|patch|record|row|item|meta|config|params|data|filter|query)/i;

const OBJ_BUILTIN_PROPS = new Set(["toString", "valueOf", "hasOwnProperty"]);
const ARRAY_PROPS = new Set([
  "length", "map", "filter", "find", "findIndex", "some", "every", "forEach",
  "reduce", "reduceRight", "slice", "splice", "flat", "flatMap", "includes",
  "indexOf", "lastIndexOf", "join", "concat", "sort", "reverse", "push", "pop",
  "shift", "unshift", "at", "entries", "keys", "values", "toString",
]);
const PROMISE_CHAIN_METHODS = new Set(["then", "catch", "finally"]);

function walkScanFiles(rootDir, dirs) {
  const out = [];
  const walk = (relDir) => {
    const absDir = path.join(rootDir, relDir);
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name.startsWith(".") || ent.name === "tests") continue;
      const rel = path.join(relDir, ent.name);
      if (ent.isDirectory()) walk(rel);
      else if (SCAN_EXTS.has(path.extname(ent.name))) out.push(rel.replace(/\\/g, "/"));
    }
  };
  for (const d of dirs) walk(d);
  return out;
}

function resolveImportPath(fromFile, spec, fileSet) {
  if (!spec || (!spec.startsWith(".") && !spec.startsWith("@/"))) return null;
  const base = spec.startsWith("@/")
    ? spec.slice(2)
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const candidates = [
    base,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}/index.js`,
    `${base}/index.jsx`,
    `${base}/index.mjs`,
  ];
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

function getDestructuredKeys(bindingPattern) {
  const keys = new Set();
  let hasRest = false;
  for (const el of bindingPattern.elements) {
    if (el.dotDotDotToken) {
      hasRest = true;
    } else {
      const propName = el.propertyName || el.name;
      if (ts.isIdentifier(propName) || ts.isStringLiteral(propName)) {
        keys.add(propName.text);
      } else {
        hasRest = true;
      }
    }
  }
  return { keys, hasRest };
}

function getObjectLiteralInfo(obj) {
  const keys = new Set();
  let hasSpreadOrComputed = false;
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      hasSpreadOrComputed = true;
    } else if (
      ts.isPropertyAssignment(prop) ||
      ts.isShorthandPropertyAssignment(prop) ||
      ts.isMethodDeclaration(prop) ||
      ts.isGetAccessorDeclaration(prop)
    ) {
      if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        keys.add(prop.name.text);
      } else {
        hasSpreadOrComputed = true;
      }
    } else {
      hasSpreadOrComputed = true;
    }
  }
  return { keys, hasSpreadOrComputed };
}

function detectClosedBodyOptionsKeys(fnNode, paramName) {
  if (!fnNode.body || !ts.isBlock(fnNode.body)) return null;
  if (!/^(?:options|opts)$/i.test(paramName)) return null;
  let destructuredKeys = null;
  let hasRest = false;
  let usedOtherwise = false;
  let destructDeclNode = null;

  for (const st of fnNode.body.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const decl of st.declarationList.declarations) {
      if (ts.isObjectBindingPattern(decl.name) && decl.initializer) {
        let init = decl.initializer;
        while (ts.isParenthesizedExpression(init)) init = init.expression;
        let matchedParamNode = null;
        if (ts.isIdentifier(init) && init.text === paramName) {
          matchedParamNode = init;
        } else if (
          ts.isBinaryExpression(init) &&
          (init.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) &&
          ts.isIdentifier(init.left) &&
          init.left.text === paramName &&
          ts.isObjectLiteralExpression(init.right) &&
          init.right.properties.length === 0
        ) {
          matchedParamNode = init.left;
        }
        if (matchedParamNode) {
          const info = getDestructuredKeys(decl.name);
          if (!info.hasRest && !destructuredKeys) {
            destructuredKeys = info.keys;
            destructDeclNode = matchedParamNode;
          } else {
            hasRest = true;
          }
        }
      }
    }
  }
  if (!destructuredKeys || hasRest) {
    // Also detect closed `paramName.prop` / `paramName?.prop` member-access sets
    // when paramName is never passed wholesale or accessed with computed brackets.
    const propKeys = new Set();
    let unsafeUse = false;
    const visitProps = (node) => {
      if (unsafeUse) return;
      if (ts.isIdentifier(node) && node.text === paramName) {
        const p = node.parent;
        if (p && (ts.isPropertyAccessExpression(p) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(p))) && p.expression === node) {
          propKeys.add(p.name.text);
          return;
        }
        if (p && ts.isPropertyAccessExpression(p) && p.name === node) return;
        if (p && ts.isPropertyAssignment(p) && p.name === node) return;
        if (p && ts.isBinaryExpression(p) && p.left === node && (p.operatorToken.kind === ts.SyntaxKind.BarBarToken || p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) return;
        unsafeUse = true;
        return;
      }
      ts.forEachChild(node, visitProps);
    };
    visitProps(fnNode.body);
    return !unsafeUse && propKeys.size > 0 ? propKeys : null;
  }

  // Ensure paramName is NOT referenced anywhere else in the body
  const visit = (node) => {
    if (usedOtherwise) return;
    if (node === destructDeclNode) return;
    if (ts.isIdentifier(node) && node.text === paramName) {
      // Ignore property name positions (e.g. obj.options)
      const p = node.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.name === node) return;
      if (p && ts.isPropertyAssignment(p) && p.name === node) return;
      usedOtherwise = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(fnNode.body);
  return usedOtherwise ? null : destructuredKeys;
}

function analyzeFnSignature(fnNode) {
  const isAsync = Boolean(fnNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
  const params = fnNode.parameters || [];
  let hasRest = false;
  let usesArguments = false;

  const checkArgs = (n) => {
    if (n !== fnNode && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n))) return;
    if (ts.isIdentifier(n) && n.text === "arguments") usesArguments = true;
    ts.forEachChild(n, checkArgs);
  };
  if (fnNode.body) checkArgs(fnNode.body);

  const paramShapes = params.map((p) => {
    if (p.dotDotDotToken) {
      hasRest = true;
      return { kind: "rest" };
    }
    if (ts.isObjectBindingPattern(p.name)) {
      const { keys, hasRest: objRest } = getDestructuredKeys(p.name);
      return { kind: "object", keys, hasRest: objRest, hasDefault: Boolean(p.initializer) };
    }
    const name = ts.isIdentifier(p.name) ? p.name.text : "";
    const bodyOptKeys = name ? detectClosedBodyOptionsKeys(fnNode, name) : null;
    if (bodyOptKeys) {
      return { kind: "options_body", name, keys: bodyOptKeys, hasRest: false, hasDefault: Boolean(p.initializer) };
    }
    return { kind: "positional", name, hasDefault: Boolean(p.initializer) };
  });

  // Return shape analysis: closed object literal union OR always array OR strictly sync literal
  let closedReturnKeys = null;
  let returnAnalyzable = true;
  let sawReturnObj = false;
  let alwaysArray = true;
  let sawReturnArr = false;
  let strictlySyncNonPromise = !isAsync;
  let sawAnyReturn = false;

  const inspectExpr = (expr) => {
    if (!expr) return;
    while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    if (ts.isConditionalExpression(expr)) {
      inspectExpr(expr.whenTrue);
      inspectExpr(expr.whenFalse);
      return;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      sawAnyReturn = true;
      alwaysArray = false;
      const info = getObjectLiteralInfo(expr);
      if (info.hasSpreadOrComputed) {
        returnAnalyzable = false;
      } else {
        sawReturnObj = true;
        if (!closedReturnKeys) closedReturnKeys = new Set(info.keys);
        else for (const k of info.keys) closedReturnKeys.add(k);
      }
    } else if (ts.isArrayLiteralExpression(expr)) {
      sawAnyReturn = true;
      sawReturnArr = true;
      returnAnalyzable = false;
    } else if (
      ts.isStringLiteral(expr) ||
      ts.isNumericLiteral(expr) ||
      expr.kind === ts.SyntaxKind.TrueKeyword ||
      expr.kind === ts.SyntaxKind.FalseKeyword
    ) {
      sawAnyReturn = true;
      returnAnalyzable = false;
      alwaysArray = false;
    } else if (expr.kind === ts.SyntaxKind.NullKeyword || expr.kind === ts.SyntaxKind.UndefinedKeyword) {
      sawAnyReturn = true;
    } else {
      returnAnalyzable = false;
      alwaysArray = false;
      strictlySyncNonPromise = false;
    }
  };

  if (fnNode.body) {
    if (!ts.isBlock(fnNode.body)) {
      inspectExpr(fnNode.body);
    } else {
      const visitRet = (n) => {
        if (
          n !== fnNode &&
          (ts.isFunctionDeclaration(n) ||
            ts.isFunctionExpression(n) ||
            ts.isArrowFunction(n) ||
            ts.isMethodDeclaration(n))
        ) {
          return;
        }
        if (ts.isReturnStatement(n) && n.expression) {
          inspectExpr(n.expression);
        }
        ts.forEachChild(n, visitRet);
      };
      visitRet(fnNode.body);
    }
  }

  return {
    isAsync,
    maxArity: hasRest || usesArguments ? Infinity : params.length,
    paramShapes,
    closedReturnKeys: returnAnalyzable && sawReturnObj ? closedReturnKeys : null,
    alwaysArray: alwaysArray && sawReturnArr && !sawReturnObj,
    strictlySyncNonPromise: strictlySyncNonPromise && sawAnyReturn,
  };
}

function isPrimitiveLiteral(expr) {
  return (
    ts.isStringLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    ts.isNumericLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword
  );
}

function isScalarParamName(name) {
  if (!name || NON_SCALAR_PARAM_RE.test(name)) return false;
  return SCALAR_PARAM_EXACT_RE.test(name) || SCALAR_PARAM_SUFFIX_RE.test(name);
}

function serializeSig(sig) {
  return {
    isAsync: Boolean(sig.isAsync),
    maxArity: sig.maxArity === Infinity ? null : sig.maxArity,
    paramShapes: (sig.paramShapes || []).map((ps) =>
      ps.keys instanceof Set ? { ...ps, keys: [...ps.keys] } : { ...ps }
    ),
    closedReturnKeys: sig.closedReturnKeys instanceof Set ? [...sig.closedReturnKeys] : null,
    alwaysArray: Boolean(sig.alwaysArray),
    strictlySyncNonPromise: Boolean(sig.strictlySyncNonPromise),
  };
}

function deserializeSig(raw) {
  return {
    isAsync: Boolean(raw.isAsync),
    maxArity: raw.maxArity === null ? Infinity : raw.maxArity,
    paramShapes: (raw.paramShapes || []).map((ps) =>
      Array.isArray(ps.keys) ? { ...ps, keys: new Set(ps.keys) } : { ...ps }
    ),
    closedReturnKeys: Array.isArray(raw.closedReturnKeys) ? new Set(raw.closedReturnKeys) : null,
    alwaysArray: Boolean(raw.alwaysArray),
    strictlySyncNonPromise: Boolean(raw.strictlySyncNonPromise),
  };
}

export function scanAstCallAndReturnShapes(
  appRoot,
  { fileCache = null, astCache = null, scanDirs = DEFAULT_SCAN_DIRS } = {}
) {
  const files = walkScanFiles(appRoot, scanDirs);
  const fileSet = new Set(files);
  const violations = [];

  const syntaxErrorFiles = new Set();
  const rawExports = new Map();
  const localFnsByFile = new Map();
  const reExports = new Map();

  const useSigCache =
    isRealPulseAppRoot(appRoot) &&
    scanDirs === DEFAULT_SCAN_DIRS &&
    process.env.PULSE_DISABLE_STATIC_CACHE !== "1";
  const sigCachePath = path.join(appRoot, ".next", "cache", "ast-call-sigs-v1.json");
  let prevSigEntries = {};
  let nextSigEntries = {};
  let sigCacheDirty = false;
  if (useSigCache) {
    const parsed = readJsonCacheSafe(sigCachePath);
    if (parsed && parsed.v === 1 && parsed.appRoot === appRoot && parsed.entries && typeof parsed.entries === "object") {
      prevSigEntries = parsed.entries;
    } else {
      sigCacheDirty = true;
    }
  }

  for (const file of files) {
    const absPath = path.join(appRoot, file);
    let mtimeMs = 0;
    let size = 0;
    if (useSigCache) {
      try {
        const st = fs.statSync(absPath);
        mtimeMs = Math.trunc(st.mtimeMs);
        size = st.size;
        const cached = prevSigEntries[file];
        if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
          const exp = new Map();
          for (const [k, v] of Object.entries(cached.exports || {})) exp.set(k, deserializeSig(v));
          const loc = new Map();
          for (const [k, v] of Object.entries(cached.localFns || {})) loc.set(k, deserializeSig(v));
          rawExports.set(file, exp);
          localFnsByFile.set(file, loc);
          reExports.set(file, Array.isArray(cached.reExports) ? cached.reExports : []);
          nextSigEntries[file] = cached;
          continue;
        }
      } catch {
        // fall through to parse
      }
      sigCacheDirty = true;
    }

    let src = fileCache?.get(absPath)?.src;
    if (typeof src !== "string") {
      src = fs.readFileSync(absPath, "utf8");
      if (fileCache) fileCache.set(absPath, { src, codeOnly: null });
    }
    let sf = astCache?.get(absPath) || null;
    if (!sf) {
      const kind = file.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
      sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
      if (astCache) astCache.set(absPath, sf);
    }

    const parseDiagnostics = /** @type {any} */ (sf).parseDiagnostics;
    if (Array.isArray(parseDiagnostics) && parseDiagnostics.length > 0) {
      syntaxErrorFiles.add(file);
      for (const diag of parseDiagnostics) {
        const pos = typeof diag.start === "number" ? sf.getLineAndCharacterOfPosition(diag.start).line + 1 : 1;
        const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
        violations.push({
          rule: "AST_SYNTAX_ERROR",
          file,
          line: pos,
          message: `Syntax error: ${msg}`,
        });
      }
      continue;
    }

    const exp = new Map();
    const loc = new Map();
    const reExp = [];

    for (const st of sf.statements) {
      const modifiers = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
      const isExp = Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      const isDef = Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
      if (ts.isFunctionDeclaration(st) && st.name) {
        const sig = analyzeFnSignature(st);
        loc.set(st.name.text, sig);
        if (isExp) {
          exp.set(st.name.text, sig);
          if (isDef) exp.set("default", sig);
        }
      } else if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            const sig = analyzeFnSignature(decl.initializer);
            loc.set(decl.name.text, sig);
            if (isExp) exp.set(decl.name.text, sig);
          }
        }
      } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          const localName = (el.propertyName || el.name).text;
          const exportName = el.name.text;
          const localSig = loc.get(localName);
          if (localSig) exp.set(exportName, localSig);
        }
      } else if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) {
        const localSig = loc.get(st.expression.text);
        if (localSig) exp.set("default", localSig);
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const targetFile = resolveImportPath(file, st.moduleSpecifier.text, fileSet);
        if (!targetFile) continue;
        if (!st.exportClause) {
          reExp.push({ targetFile, star: true });
        } else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            reExp.push({
              targetFile,
              star: false,
              sourceName: (el.propertyName || el.name).text,
              exportName: el.name.text,
            });
          }
        }
      }
    }

    rawExports.set(file, exp);
    localFnsByFile.set(file, loc);
    reExports.set(file, reExp);
    if (useSigCache && size >= 0) {
      const serExp = {};
      for (const [k, v] of exp.entries()) serExp[k] = serializeSig(v);
      const serLoc = {};
      for (const [k, v] of loc.entries()) serLoc[k] = serializeSig(v);
      nextSigEntries[file] = { mtimeMs, size, exports: serExp, localFns: serLoc, reExports: reExp };
    }
  }

  if (useSigCache && (sigCacheDirty || Object.keys(prevSigEntries).length !== Object.keys(nextSigEntries).length)) {
    writeJsonCacheAtomic(sigCachePath, { v: 1, appRoot, entries: nextSigEntries });
  }

  const resolveExportSig = (file, name, visited = new Set()) => {
    const key = `${file}#${name}`;
    if (visited.has(key)) return null;
    visited.add(key);
    const direct = rawExports.get(file)?.get(name);
    if (direct) return { sig: direct, label: `${file}#${name}` };
    for (const r of reExports.get(file) || []) {
      if (r.star) {
        const found = resolveExportSig(r.targetFile, name, visited);
        if (found) return found;
      } else if (r.exportName === name) {
        const found = resolveExportSig(r.targetFile, r.sourceName, visited);
        if (found) return found;
      }
    }
    return null;
  };

  for (const file of files) {
    if (syntaxErrorFiles.has(file)) continue;
    const absPath = path.join(appRoot, file);
    let src = fileCache?.get(absPath)?.src;
    if (typeof src !== "string") {
      src = fs.readFileSync(absPath, "utf8");
      if (fileCache) fileCache.set(absPath, { src, codeOnly: null });
    }
    let sf = astCache?.get(absPath) || null;
    if (!sf) {
      const kind = file.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
      sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
      if (astCache) astCache.set(absPath, sf);
    }
    if (Array.isArray(/** @type {any} */ (sf).parseDiagnostics) && /** @type {any} */ (sf).parseDiagnostics.length > 0) continue;

    const staticBindings = new Map();
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.importClause) {
        const targetFile = resolveImportPath(file, st.moduleSpecifier.text, fileSet);
        if (!targetFile) continue;
        if (st.importClause.name) {
          staticBindings.set(st.importClause.name.text, { targetFile, exportedName: "default", isNamespace: false });
        }
        const nb = st.importClause.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            staticBindings.set(el.name.text, {
              targetFile,
              exportedName: (el.propertyName || el.name).text,
              isNamespace: false,
            });
          }
        } else if (nb && ts.isNamespaceImport(nb)) {
          staticBindings.set(nb.name.text, { targetFile, exportedName: "*", isNamespace: true });
        }
      }
    }

    // Collect dynamic import bindings scoped by block/file
    const dynBindings = new Map();
    const collectDyn = (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        let init = node.initializer;
        while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
        if (
          ts.isCallExpression(init) &&
          init.expression.kind === ts.SyntaxKind.ImportKeyword &&
          init.arguments.length === 1 &&
          ts.isStringLiteral(init.arguments[0])
        ) {
          const targetFile = resolveImportPath(file, init.arguments[0].text, fileSet);
          if (targetFile && ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              if (!el.dotDotDotToken && ts.isIdentifier(el.name)) {
                const exportedName =
                  el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
                dynBindings.set(el.name.text, { targetFile, exportedName, isNamespace: false });
              }
            }
          } else if (targetFile && ts.isIdentifier(node.name)) {
            dynBindings.set(node.name.text, { targetFile, exportedName: "*", isNamespace: true });
          }
        }
      }
      ts.forEachChild(node, collectDyn);
    };
    collectDyn(sf);

    const resolveCallee = (expr) => {
      if (ts.isIdentifier(expr)) {
        const stBind = staticBindings.get(expr.text);
        if (stBind && !stBind.isNamespace) {
          return resolveExportSig(stBind.targetFile, stBind.exportedName);
        }
        const dynBind = dynBindings.get(expr.text);
        if (dynBind && !dynBind.isNamespace) {
          return resolveExportSig(dynBind.targetFile, dynBind.exportedName);
        }
        const locSig = localFnsByFile.get(file)?.get(expr.text);
        if (locSig) return { sig: locSig, label: `${file}#${expr.text}` };
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
        const stBind = staticBindings.get(expr.expression.text);
        if (stBind && stBind.isNamespace) {
          return resolveExportSig(stBind.targetFile, expr.name.text);
        }
        const dynBind = dynBindings.get(expr.expression.text);
        if (dynBind && dynBind.isNamespace) {
          return resolveExportSig(dynBind.targetFile, expr.name.text);
        }
      }
      return null;
    };

    const checkCallAndChain = (node) => {
      if (ts.isCallExpression(node)) {
        const resolved = resolveCallee(node.expression);
        if (resolved) {
          const { sig, label } = resolved;
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const args = node.arguments;
          const hasSpread = args.some((a) => ts.isSpreadElement(a));

          // 8. Sync promise chain check
          if (
            sig.strictlySyncNonPromise &&
            ts.isPropertyAccessExpression(node.parent) &&
            node.parent.expression === node &&
            PROMISE_CHAIN_METHODS.has(node.parent.name.text)
          ) {
            violations.push({
              rule: "AST_CALL_SYNC_PROMISE_CHAIN",
              file,
              line,
              message: `Chained .${node.parent.name.text}() on strictly synchronous non-Promise function ${label}.`,
            });
          }

          if (!hasSpread) {
            // 2 & 3. Arity overflow / extra args to single options-object fn
            if (args.length > sig.maxArity) {
              const isSingleOpts = sig.maxArity === 1 && sig.paramShapes[0]?.kind === "object";
              violations.push({
                rule: isSingleOpts ? "AST_CALL_EXTRA_ARGS_TO_OPTIONS_FN" : "AST_CALL_ARITY_OVERFLOW",
                file,
                line,
                message: isSingleOpts
                  ? `Calls ${label} with ${args.length} args, but it only accepts 1 destructured options object.`
                  : `Calls ${label} with ${args.length} args, maxArity=${sig.maxArity}.`,
              });
            }

            // 4, 5, 6. Per-argument shape & option key checks
            for (let i = 0; i < Math.min(args.length, sig.paramShapes.length); i++) {
              const ps = sig.paramShapes[i];
              const arg = args[i];
              if (ps.kind === "object") {
                if (isPrimitiveLiteral(arg)) {
                  violations.push({
                    rule: "AST_CALL_PRIMITIVE_TO_DESTRUCTURED_OBJECT",
                    file,
                    line,
                    message: `Passes primitive literal to destructured object param #${i + 1} of ${label}.`,
                  });
                } else if (ts.isObjectLiteralExpression(arg) && !ps.hasRest) {
                  const info = getObjectLiteralInfo(arg);
                  for (const k of info.keys) {
                    if (!ps.keys.has(k)) {
                      violations.push({
                        rule: "AST_CALL_UNKNOWN_OPTION_KEY",
                        file,
                        line,
                        message: `Passes unknown option key "${k}" to ${label}; accepted: [${[...ps.keys].join(", ")}].`,
                      });
                    }
                  }
                }
              } else if (ps.kind === "options_body") {
                if (ts.isObjectLiteralExpression(arg) && !ps.hasRest) {
                  const info = getObjectLiteralInfo(arg);
                  for (const k of info.keys) {
                    if (!ps.keys.has(k)) {
                      violations.push({
                        rule: "AST_CALL_UNKNOWN_OPTION_KEY",
                        file,
                        line,
                        message: `Passes unknown option key "${k}" to ${label} (${ps.name}); accepted: [${[...ps.keys].join(", ")}].`,
                      });
                    }
                  }
                }
              } else if (ps.kind === "positional" && ts.isObjectLiteralExpression(arg) && isScalarParamName(ps.name)) {
                violations.push({
                  rule: "AST_CALL_OBJECT_TO_POSITIONAL_SCALAR",
                  file,
                  line,
                  message: `Passes object literal to positional scalar param "${ps.name}" of ${label}.`,
                });
              }
            }

            // Targeted signature guards for loadTenantKeyInfo & invalidatePmaClientCache
            const calleeBaseName = label.split("#")[1] || "";
            if (calleeBaseName === "loadTenantKeyInfo" && args.length >= 1) {
              const a0 = args[0];
              if (ts.isIdentifier(a0) && /^(?:sb|supabase|liveSb|adminSb|clientDb)$/i.test(a0.text)) {
                violations.push({
                  rule: "AST_CALL_SWAPPED_SUPABASE_ARG",
                  file,
                  line,
                  message: `Calls loadTenantKeyInfo() with Supabase client "${a0.text}" as arg 1; expected (clientIdOrName, { supabase, ... }).`,
                });
              }
              if (args.length >= 2) {
                const a1 = args[1];
                const isNonOptionsArg1 =
                  isPrimitiveLiteral(a1) ||
                  ts.isArrayLiteralExpression(a1) ||
                  (ts.isIdentifier(a1) && /(?:Id|Name|Sheet|Key|Email|Slug)$/.test(a1.text)) ||
                  (ts.isPropertyAccessExpression(a1) && /^(?:id|client_id|clientId|name|client_name|clientName)$/.test(a1.name.text));
                if (isNonOptionsArg1) {
                  violations.push({
                    rule: "AST_CALL_NON_OBJECT_OPTIONS_BAG",
                    file,
                    line,
                    message: `Calls loadTenantKeyInfo() with non-options arg 2; expected options object { supabase, bypassCache, ... }.`,
                  });
                }
              }
            } else if (calleeBaseName === "invalidatePmaClientCache" && args.length >= 2) {
              const a1 = args[1];
              if (ts.isArrayLiteralExpression(a1)) {
                violations.push({
                  rule: "AST_CALL_ARITY_SWAP_CACHE_INVALIDATE",
                  file,
                  line,
                  message: `Calls invalidatePmaClientCache(clientSheetId, [...]) with array as arg 2; expected (clientSheetId, masterSheetId, sections).`,
                });
              } else if (
                (ts.isIdentifier(a1) && /(?:Name|CLIENT_NAME)$/i.test(a1.text)) ||
                (ts.isPropertyAccessExpression(a1) && /^(?:name|client_name|clientName)$/i.test(a1.name.text))
              ) {
                violations.push({
                  rule: "AST_CALL_ARITY_SWAP_CACHE_INVALIDATE",
                  file,
                  line,
                  message: `Calls invalidatePmaClientCache() with client name as arg 2; expected (clientSheetId, masterSheetId, sections).`,
                });
              }
            }
          }
        }
      }

      // 7a. Direct destructuring from call: const { badKey } = await fn(...)
      //     + missing await check: const { a } = asyncFn(...)
      if (ts.isVariableDeclaration(node) && (ts.isObjectBindingPattern(node.name) || ts.isArrayBindingPattern(node.name)) && node.initializer) {
        let init = node.initializer;
        let hasAwait = false;
        while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) {
          if (ts.isAwaitExpression(init)) hasAwait = true;
          init = init.expression;
        }
        if (ts.isCallExpression(init)) {
          const resolved = resolveCallee(init.expression);
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if (!hasAwait && resolved?.sig?.isAsync) {
            violations.push({
              rule: "AST_MISSING_AWAIT_ON_ASYNC_CALL",
              file,
              line,
              message: `Destructures result of async function ${resolved.label}() without await.`,
            });
          } else if (ts.isObjectBindingPattern(node.name) && resolved?.sig?.closedReturnKeys) {
            const { keys } = getDestructuredKeys(node.name);
            for (const k of keys) {
              if (!OBJ_BUILTIN_PROPS.has(k) && !resolved.sig.closedReturnKeys.has(k)) {
                violations.push({
                  rule: "AST_CALL_UNKNOWN_RETURN_PROP",
                  file,
                  line,
                  message: `Destructures unknown key "${k}" from ${resolved.label}(), which only returns { ${[...resolved.sig.closedReturnKeys].join(", ")} }.`,
                });
              }
            }
          }
        }
      }

      // 7b. Block-scoped single-assignment var prop reads
      if (ts.isSourceFile(node) || ts.isBlock(node)) {
        const varSigs = new Map();
        for (const st of node.statements) {
          if (!ts.isVariableStatement(st)) continue;
          const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
          for (const decl of st.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.initializer) {
              let init = decl.initializer;
              let hasAwait = false;
              while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) {
                if (ts.isAwaitExpression(init)) hasAwait = true;
                init = init.expression;
              }
              if (ts.isCallExpression(init)) {
                const resolved = resolveCallee(init.expression);
                if (
                  resolved?.sig &&
                  (resolved.sig.closedReturnKeys || resolved.sig.alwaysArray || (!hasAwait && resolved.sig.isAsync))
                ) {
                  varSigs.set(decl.name.text, { ...resolved, reassigned: !isConst, unawaitedAsync: !hasAwait && resolved.sig.isAsync });
                }
              }
            } else if (ts.isArrayBindingPattern(decl.name) && decl.initializer) {
              let init = decl.initializer;
              let hasAwait = false;
              while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) {
                if (ts.isAwaitExpression(init)) hasAwait = true;
                init = init.expression;
              }
              if (
                hasAwait &&
                ts.isCallExpression(init) &&
                ts.isPropertyAccessExpression(init.expression) &&
                ts.isIdentifier(init.expression.expression) &&
                init.expression.expression.text === "Promise" &&
                init.expression.name.text === "all" &&
                init.arguments.length === 1 &&
                ts.isArrayLiteralExpression(init.arguments[0])
              ) {
                const elems = init.arguments[0].elements;
                decl.name.elements.forEach((bEl, idx) => {
                  if (ts.isOmittedExpression(bEl) || !ts.isIdentifier(bEl.name)) return;
                  const argEl = elems[idx];
                  if (!argEl || !ts.isCallExpression(argEl)) return;
                  const resolved = resolveCallee(argEl.expression);
                  if (resolved?.sig && (resolved.sig.closedReturnKeys || resolved.sig.alwaysArray)) {
                    varSigs.set(bEl.name.text, { ...resolved, reassigned: !isConst, unawaitedAsync: false });
                  }
                });
              }
            }
          }
        }
        if (varSigs.size > 0) {
          const markReassign = (n) => {
            if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
              const e = varSigs.get(n.left.text);
              if (e) e.reassigned = true;
            }
            ts.forEachChild(n, markReassign);
          };
          for (const st of node.statements) markReassign(st);

          const checkReads = (n, shadowed = new Set()) => {
            let nextShadowed = shadowed;
            const collectBindingNames = (binding, targetSet) => {
              if (!binding) return;
              if (ts.isIdentifier(binding)) {
                if (varSigs.has(binding.text)) targetSet.add(binding.text);
              } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
                for (const el of binding.elements) {
                  if (el && !ts.isOmittedExpression(el) && el.name) collectBindingNames(el.name, targetSet);
                }
              }
            };
            const ensureCloned = () => {
              if (nextShadowed === shadowed) nextShadowed = new Set(shadowed);
              return nextShadowed;
            };
            if (
              ts.isFunctionDeclaration(n) ||
              ts.isFunctionExpression(n) ||
              ts.isArrowFunction(n)
            ) {
              for (const p of n.parameters) {
                const temp = new Set();
                collectBindingNames(p.name, temp);
                for (const name of temp) ensureCloned().add(name);
              }
            } else if (ts.isBlock(n) && n !== node) {
              for (const st of n.statements) {
                if (!ts.isVariableStatement(st)) continue;
                for (const decl of st.declarationList.declarations) {
                  const temp = new Set();
                  collectBindingNames(decl.name, temp);
                  for (const name of temp) ensureCloned().add(name);
                }
              }
            } else if (ts.isCatchClause(n) && n.variableDeclaration?.name) {
              const temp = new Set();
              collectBindingNames(n.variableDeclaration.name, temp);
              for (const name of temp) ensureCloned().add(name);
            } else if (
              (ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) &&
              n.initializer &&
              ts.isVariableDeclarationList(n.initializer)
            ) {
              for (const decl of n.initializer.declarations) {
                const temp = new Set();
                collectBindingNames(decl.name, temp);
                for (const name of temp) ensureCloned().add(name);
              }
            }
            if ((ts.isPropertyAccessExpression(n) || ts.isPropertyAccessChain?.(n)) && ts.isIdentifier(n.expression)) {
              const entry = !nextShadowed.has(n.expression.text) ? varSigs.get(n.expression.text) : null;
              if (entry && !entry.reassigned) {
                const parent = n.parent;
                const isLhs =
                  parent &&
                  ts.isBinaryExpression(parent) &&
                  parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                  parent.left === n;
                const prop = n.name.text;
                if (!isLhs && !OBJ_BUILTIN_PROPS.has(prop)) {
                  if (entry.unawaitedAsync) {
                    if (!PROMISE_CHAIN_METHODS.has(prop)) {
                      const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
                      violations.push({
                        rule: "AST_MISSING_AWAIT_ON_ASYNC_CALL",
                        file,
                        line,
                        message: `Reads "${n.expression.text}.${prop}" synchronously from un-awaited async call ${entry.label}().`,
                      });
                    }
                  } else if (entry.sig.closedReturnKeys && !entry.sig.closedReturnKeys.has(prop)) {
                    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
                    violations.push({
                      rule: "AST_CALL_UNKNOWN_RETURN_PROP",
                      file,
                      line,
                      message: `Reads "${n.expression.text}.${prop}" from ${entry.label}(), which only returns { ${[...entry.sig.closedReturnKeys].join(", ")} }.`,
                    });
                  } else if (entry.sig.alwaysArray && !ARRAY_PROPS.has(prop)) {
                    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
                    violations.push({
                      rule: "AST_CALL_UNKNOWN_RETURN_PROP",
                      file,
                      line,
                      message: `Reads "${n.expression.text}.${prop}" from ${entry.label}(), which always returns an Array.`,
                    });
                  }
                }
              }
            }
            ts.forEachChild(n, (child) => checkReads(child, nextShadowed));
          };
          for (const st of node.statements) checkReads(st);
        }
      }

      // 7c. Direct chained property access: (await fn()).badKey or asyncFn().badKey
      if (ts.isPropertyAccessExpression(node) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(node))) {
        /** @type {ts.Expression} */
        let target = node.expression;
        let hasAwait = false;
        while (ts.isParenthesizedExpression(target) || ts.isAwaitExpression(target)) {
          if (ts.isAwaitExpression(target)) hasAwait = true;
          target = target.expression;
        }
        if (ts.isCallExpression(target)) {
          const resolved = resolveCallee(target.expression);
          const prop = node.name.text;
          if (resolved?.sig && !OBJ_BUILTIN_PROPS.has(prop) && !PROMISE_CHAIN_METHODS.has(prop)) {
            if (!hasAwait && resolved.sig.isAsync) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              violations.push({
                rule: "AST_MISSING_AWAIT_ON_ASYNC_CALL",
                file,
                line,
                message: `Reads ".${prop}" synchronously from async function ${resolved.label}() without await.`,
              });
            } else if (resolved.sig.closedReturnKeys && !resolved.sig.closedReturnKeys.has(prop)) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              violations.push({
                rule: "AST_CALL_UNKNOWN_RETURN_PROP",
                file,
                line,
                message: `Reads ".${prop}" directly from ${resolved.label}(), which only returns { ${[...resolved.sig.closedReturnKeys].join(", ")} }.`,
              });
            } else if (resolved.sig.alwaysArray && !ARRAY_PROPS.has(prop)) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              violations.push({
                rule: "AST_CALL_UNKNOWN_RETURN_PROP",
                file,
                line,
                message: `Reads ".${prop}" directly from ${resolved.label}(), which always returns an Array.`,
              });
            }
          }
        }
      }

      ts.forEachChild(node, checkCallAndChain);
    };

    checkCallAndChain(sf);
  }

  return {
    filesScanned: files.length,
    violations,
  };
}
