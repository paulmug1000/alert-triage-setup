/**
 * ============================================================================
 * PULSE STAGE-GATE: AST UNCHECKED SUPABASE MUTATION ERROR GUARD
 * ============================================================================
 * Scans all `.js` files under `services/` and `pages/api/` using TypeScript's
 * AST parser to ensure every Supabase `.insert()`, `.update()`, `.upsert()`,
 * `.delete()`, and `.rpc()` mutation inspects its `{ error }` response (or
 * calls `.throwOnError()`).
 *
 * Handles:
 *   - Direct `const { error } = await sb.from("t").update(...)` (must read error)
 *   - Whole-object `const res = await sb.from("t").update(...)` (must read res.error or return res)
 *   - Inline `(await sb.from("t").update(...)).error`
 *   - `.then(({ error }) => ...)` / `.then((res) => ... res.error)` (fails `.then(() => {})`)
 *   - Intermediate query builder vars (`let q = sb.from("t").delete(); q = q.eq(...); const { error } = await q;`)
 *   - `Promise.all([...])` array destructuring (`const [r0, r1] = await Promise.all(...)`)
 *   - `Promise.all(arr.map(...))` & `tasks.push(...)` (result array elements checked for `.error`)
 *   - `Promise.resolve(...)` and `withRetry(() => ...)` wrappers
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const MUTATION_METHODS = new Set(["insert", "update", "upsert", "delete"]);
const POSTGREST_FLUENT_METHODS = new Set([
  "insert",
  "update",
  "upsert",
  "delete",
  "select",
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
  "or",
  "not",
  "match",
  "filter",
  "order",
  "limit",
  "range",
  "single",
  "maybeSingle",
  "csv",
  "returns",
  "abortSignal",
  "throwOnError",
]);
const NON_SUPABASE_FROM_RECV = new Set(["Array", "Buffer", "Object", "Uint8Array", "Int8Array", "Set", "Map", "Float64Array", "Float32Array"]);
const ARRAY_INSPECT_METHODS = new Set(["forEach", "some", "find", "every", "filter", "map", "reduce", "flatMap"]);

function isVoidUnary(node) {
  return Boolean(node.parent && ts.isVoidExpression(node.parent));
}

function getBindingPatternErrorIdent(pattern) {
  if (!ts.isObjectBindingPattern(pattern)) return null;
  for (const el of pattern.elements) {
    if (el.dotDotDotToken) continue;
    const propName = el.propertyName || el.name;
    if (propName && (ts.isIdentifier(propName) || ts.isStringLiteral(propName)) && propName.text === "error") {
      return ts.isIdentifier(el.name) ? el.name.text : "__destructured__";
    }
  }
  return null;
}

function getObjectLiteralErrorIdent(obj) {
  if (!ts.isObjectLiteralExpression(obj)) return null;
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const k = prop.name;
      if ((ts.isIdentifier(k) || ts.isStringLiteral(k)) && k.text === "error") {
        if (ts.isIdentifier(prop.initializer)) return prop.initializer.text;
        return "__destructured__";
      }
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "error") {
      return "error";
    }
  }
  return null;
}

function bindingDeclaresIdent(binding, identName) {
  if (!binding) return false;
  if (ts.isIdentifier(binding)) return binding.text === identName;
  if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (el && !ts.isOmittedExpression(el) && bindingDeclaresIdent(el.name, identName)) {
        return true;
      }
    }
  }
  return false;
}

function scopeShadowsIdent(node, root, identName, afterPos = -1) {
  if (!node || node === root) return false;
  // Never treat the block (or ancestor block) that actually contains the declaration as shadowing it.
  if (afterPos >= 0 && node.getStart() <= afterPos && afterPos <= node.getEnd()) {
    return false;
  }
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  ) {
    if (node.parameters?.some((p) => bindingDeclaresIdent(p.name, identName))) {
      return true;
    }
  } else if (ts.isCatchClause(node) && node.variableDeclaration?.name) {
    if (bindingDeclaresIdent(node.variableDeclaration.name, identName)) {
      return true;
    }
  } else if (ts.isBlock(node)) {
    for (const st of node.statements) {
      if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) {
          if (bindingDeclaresIdent(decl.name, identName)) return true;
        }
      }
    }
  } else if (
    (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    for (const decl of node.initializer.declarations) {
      if (bindingDeclaresIdent(decl.name, identName)) return true;
    }
  }
  return false;
}

function hasIdentifierRead(root, identName, afterPos = -1, excludeNode = null) {
  if (!root || !identName) return false;
  if (identName === "__destructured__") return true;
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (n === excludeNode) return;
    if (scopeShadowsIdent(n, root, identName, afterPos)) return;
    if (ts.isIdentifier(n) && n.text === identName && n.getStart() > afterPos) {
      const p = n.parent;
      // Ignore declaration name itself, property names (`obj.error`), and non-shorthand object keys
      if (p && ts.isVariableDeclaration(p) && p.name === n) return;
      if (p && ts.isBindingElement(p) && (p.name === n || p.propertyName === n)) return;
      if (p && ts.isPropertyAccessExpression(p) && p.name === n) return;
      if (p && ts.isPropertyAssignment(p) && p.name === n) return;
      if (p && ts.isParameter(p) && p.name === n) return;
      if (p && ts.isFunctionDeclaration(p) && p.name === n) return;
      if (isVoidUnary(n)) return;
      // Skip bare `const x = ident;` without checking? Still count as read if passed/used.
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

function hasErrorPropAccess(root, identName, afterPos = -1) {
  if (!root || !identName) return false;
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (scopeShadowsIdent(n, root, identName, afterPos)) return;
    if (n.getStart() > afterPos) {
      if (
        (ts.isPropertyAccessExpression(n) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(n))) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === identName &&
        n.name.text === "error" &&
        !isVoidUnary(n)
      ) {
        found = true;
        return;
      }
      if (
        ts.isElementAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === identName &&
        ts.isStringLiteral(n.argumentExpression) &&
        n.argumentExpression.text === "error"
      ) {
        found = true;
        return;
      }
      // Destructured from variable: const { error } = res
      if (
        ts.isVariableDeclaration(n) &&
        ts.isObjectBindingPattern(n.name) &&
        n.initializer &&
        ts.isIdentifier(n.initializer) &&
        n.initializer.text === identName
      ) {
        const errId = getBindingPatternErrorIdent(n.name);
        if (errId && hasIdentifierRead(root, errId, n.getEnd(), n.name)) {
          found = true;
          return;
        }
      }
      // Returned directly from helper function
      if (ts.isReturnStatement(n) && n.expression && ts.isIdentifier(n.expression) && n.expression.text === identName) {
        found = true;
        return;
      }
      // Passed to a helper function checking errors? Only count if passed to a clearly named error checker or destructured.
      if (ts.isCallExpression(n) && n.arguments.some((a) => ts.isIdentifier(a) && a.text === identName)) {
        const calleeText = n.expression.getText();
        if (/(?:assert|check|throw|handle|log|inspect|verify).*Err/i.test(calleeText)) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

function hasArrayElementErrorCheck(root, arrIdentName, afterPos = -1) {
  if (!root || !arrIdentName) return false;
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (n.getStart() > afterPos) {
      // for (const r of results) { ... r.error ... }
      if (ts.isForOfStatement(n) && ts.isIdentifier(n.expression) && n.expression.text === arrIdentName) {
        if (ts.isVariableDeclarationList(n.initializer) && n.initializer.declarations.length === 1) {
          const declName = n.initializer.declarations[0].name;
          if (ts.isIdentifier(declName) && hasErrorPropAccess(n.statement, declName.text, -1)) {
            found = true;
            return;
          }
          if (ts.isObjectBindingPattern(declName)) {
            const errId = getBindingPatternErrorIdent(declName);
            if (errId && hasIdentifierRead(n.statement, errId, -1)) {
              found = true;
              return;
            }
          }
        }
      }
      // results.find/some/forEach/every/filter/map((r) => ... r.error ...)
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === arrIdentName &&
        ARRAY_INSPECT_METHODS.has(n.expression.name.text) &&
        n.arguments.length >= 1
      ) {
        const cb = n.arguments[0];
        if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
          if (cb.parameters.length >= 1) {
            const p0 = cb.parameters[0].name;
            if (ts.isIdentifier(p0) && hasErrorPropAccess(cb.body, p0.text, -1)) {
              found = true;
              return;
            }
            if (ts.isObjectBindingPattern(p0)) {
              const errId = getBindingPatternErrorIdent(p0);
              if (errId && hasIdentifierRead(cb.body, errId, -1)) {
                found = true;
                return;
              }
            }
          }
        }
      }
      // Direct index access results[i]?.error or results[0].error
      if (
        (ts.isPropertyAccessExpression(n) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(n))) &&
        n.name.text === "error" &&
        ts.isElementAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === arrIdentName
      ) {
        found = true;
        return;
      }
      // Text fallback inside classic for(let i=0;i<arr.length;i++) { const r = arr[i]; if (r.error) ... }
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isElementAccessExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === arrIdentName
      ) {
        if (hasErrorPropAccess(root, n.name.text, n.getEnd())) {
          found = true;
          return;
        }
      }
      // Or `const errItem = results.find(...)` -> `for (const { error } of results)`
      if (
        ts.isVariableDeclaration(n) &&
        ts.isObjectBindingPattern(n.name) &&
        n.initializer &&
        ts.isElementAccessExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === arrIdentName
      ) {
        const errId = getBindingPatternErrorIdent(n.name);
        if (errId && hasIdentifierRead(root, errId, n.getEnd())) {
          found = true;
          return;
        }
      }
      // `return results;` from helper
      if (ts.isReturnStatement(n) && n.expression && ts.isIdentifier(n.expression) && n.expression.text === arrIdentName) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

function findEnclosingFunctionOrSource(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isSourceFile(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return node.getSourceFile();
}

function findEnclosingBlockOrFunction(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isBlock(cur) ||
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isSourceFile(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return node.getSourceFile();
}

function extractChainTarget(argNode) {
  if (!argNode) return "unknown";
  if (ts.isStringLiteral(argNode) || ts.isNoSubstitutionTemplateLiteral(argNode)) return argNode.text;
  return argNode.getText().slice(0, 40);
}

function climbWrappers(expr) {
  let cur = expr;
  while (cur.parent) {
    if (ts.isParenthesizedExpression(cur.parent)) {
      cur = cur.parent;
      continue;
    }
    if (
      ts.isConditionalExpression(cur.parent) &&
      (cur.parent.whenTrue === cur || cur.parent.whenFalse === cur)
    ) {
      cur = cur.parent;
      continue;
    }
    // Promise.resolve(expr)
    if (
      ts.isCallExpression(cur.parent) &&
      ts.isPropertyAccessExpression(cur.parent.expression) &&
      ts.isIdentifier(cur.parent.expression.expression) &&
      cur.parent.expression.expression.text === "Promise" &&
      cur.parent.expression.name.text === "resolve" &&
      cur.parent.arguments[0] === cur
    ) {
      cur = cur.parent;
      continue;
    }
    // withRetry(() => expr) / runWithRetry(() => expr)
    if (
      (ts.isArrowFunction(cur.parent) || ts.isFunctionExpression(cur.parent)) &&
      cur.parent.body === cur &&
      cur.parent.parent &&
      ts.isCallExpression(cur.parent.parent)
    ) {
      const callee = cur.parent.parent.expression;
      const calleeName = ts.isIdentifier(callee) ? callee.text : (ts.isPropertyAccessExpression(callee) ? callee.name.text : "");
      if (/retry/i.test(calleeName)) {
        cur = cur.parent.parent;
        continue;
      }
    }
    // withRetry(() => { return expr; })
    if (
      ts.isReturnStatement(cur.parent) &&
      cur.parent.expression === cur &&
      cur.parent.parent &&
      ts.isBlock(cur.parent.parent) &&
      cur.parent.parent.parent &&
      (ts.isArrowFunction(cur.parent.parent.parent) || ts.isFunctionExpression(cur.parent.parent.parent)) &&
      cur.parent.parent.parent.parent &&
      ts.isCallExpression(cur.parent.parent.parent.parent)
    ) {
      const callee = cur.parent.parent.parent.parent.expression;
      const calleeName = ts.isIdentifier(callee) ? callee.text : (ts.isPropertyAccessExpression(callee) ? callee.name.text : "");
      if (/retry/i.test(calleeName)) {
        cur = cur.parent.parent.parent.parent;
        continue;
      }
    }
    break;
  }
  return cur;
}

function verifyThenCallback(cbNode) {
  if (!cbNode) return false;
  if (!(ts.isArrowFunction(cbNode) || ts.isFunctionExpression(cbNode))) return false;
  if (cbNode.parameters.length < 1) return false;
  const p0 = cbNode.parameters[0].name;
  if (ts.isObjectBindingPattern(p0)) {
    const errId = getBindingPatternErrorIdent(p0);
    return Boolean(errId && hasIdentifierRead(cbNode.body, errId, -1));
  }
  if (ts.isIdentifier(p0)) {
    return hasErrorPropAccess(cbNode.body, p0.text, -1);
  }
  return false;
}

function isPromiseAllSettledCall(callExpr) {
  return (
    ts.isCallExpression(callExpr) &&
    ts.isPropertyAccessExpression(callExpr.expression) &&
    ts.isIdentifier(callExpr.expression.expression) &&
    callExpr.expression.expression.text === "Promise" &&
    callExpr.expression.name.text === "allSettled"
  );
}

function hasSettledElementErrorCheck(root, elemIdentName, afterPos = -1) {
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (
      (ts.isPropertyAccessExpression(n) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(n))) &&
      n.getStart() >= afterPos
    ) {
      if (n.name.text === "status" && ts.isIdentifier(n.expression) && n.expression.text === elemIdentName) {
        found = true;
        return;
      }
      if (
        n.name.text === "error" &&
        (ts.isPropertyAccessExpression(n.expression) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(n.expression))) &&
        n.expression.name.text === "value" &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === elemIdentName
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

function hasSettledArrayErrorCheck(root, arrIdentName, afterPos = -1) {
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (n.getStart() >= afterPos) {
      if (
        ts.isForOfStatement(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === arrIdentName &&
        ts.isVariableDeclarationList(n.initializer) &&
        n.initializer.declarations.length === 1
      ) {
        const declName = n.initializer.declarations[0].name;
        if (ts.isIdentifier(declName) && hasSettledElementErrorCheck(n.statement, declName.text, -1)) {
          found = true;
          return;
        }
      }
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === arrIdentName &&
        ARRAY_INSPECT_METHODS.has(n.expression.name.text) &&
        n.arguments.length >= 1
      ) {
        const cb = n.arguments[0];
        if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length >= 1) {
          const p0 = cb.parameters[0].name;
          if (ts.isIdentifier(p0) && hasSettledElementErrorCheck(cb.body, p0.text, -1)) {
            found = true;
            return;
          }
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

function isErrorCheckSatisfiedOnPromiseAll(promiseAllCall, elemIdx, fnScope) {
  const isSettled = isPromiseAllSettledCall(promiseAllCall);
  const checkElem = isSettled ? hasSettledElementErrorCheck : hasErrorPropAccess;
  const checkArr = isSettled ? hasSettledArrayErrorCheck : hasArrayElementErrorCheck;

  let target = promiseAllCall;
  while (target.parent && ts.isParenthesizedExpression(target.parent)) target = target.parent;
  if (target.parent && ts.isAwaitExpression(target.parent)) {
    target = target.parent;
    while (target.parent && ts.isParenthesizedExpression(target.parent)) target = target.parent;
  }
  const p = target.parent;
  if (!p) return false;

  // const [r0, r1] = await Promise.all([...])
  if (ts.isVariableDeclaration(p) && p.initializer === target && ts.isArrayBindingPattern(p.name)) {
    if (elemIdx === null) return false;
    const el = p.name.elements[elemIdx];
    if (!el || ts.isOmittedExpression(el)) return false;
    if (ts.isObjectBindingPattern(el.name)) {
      if (isSettled) {
        return el.name.elements.some((e) => !e.dotDotDotToken && ts.isIdentifier(e.name) && ((e.propertyName && ts.isIdentifier(e.propertyName) ? e.propertyName.text : e.name.text) === "status" || (e.propertyName && ts.isIdentifier(e.propertyName) ? e.propertyName.text : e.name.text) === "value"));
      }
      const errId = getBindingPatternErrorIdent(el.name);
      return Boolean(errId && hasIdentifierRead(findEnclosingBlockOrFunction(p), errId, p.getEnd()));
    }
    if (ts.isIdentifier(el.name)) {
      return checkElem(fnScope, el.name.text, p.getEnd());
    }
    return false;
  }
  // const results = await Promise.all(...)
  if (ts.isVariableDeclaration(p) && p.initializer === target && ts.isIdentifier(p.name)) {
    return checkArr(fnScope, p.name.text, p.getEnd());
  }
  // results = await Promise.all(...)
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === target && ts.isIdentifier(p.left)) {
    return checkArr(fnScope, p.left.text, p.getEnd());
  }
  // return Promise.all(...)
  if (ts.isReturnStatement(p) && p.expression === target) {
    return true;
  }
  // Promise.all(...).then((results) => ...)
  if (
    ts.isPropertyAccessExpression(p) &&
    p.expression === target &&
    p.name.text === "then" &&
    p.parent &&
    ts.isCallExpression(p.parent) &&
    p.parent.expression === p
  ) {
    const cb = p.parent.arguments[0];
    if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length >= 1) {
      const p0 = cb.parameters[0].name;
      if (ts.isIdentifier(p0)) return checkArr(cb.body, p0.text, -1);
      if (ts.isArrayBindingPattern(p0) && elemIdx !== null) {
        const el = p0.elements[elemIdx];
        if (!el || ts.isOmittedExpression(el)) return false;
        if (ts.isIdentifier(el.name)) return checkElem(cb.body, el.name.text, -1);
        if (ts.isObjectBindingPattern(el.name) && !isSettled) {
          const errId = getBindingPatternErrorIdent(el.name);
          return Boolean(errId && hasIdentifierRead(cb.body, errId, -1));
        }
      }
    }
  }
  return false;
}

function isPromiseAllOrSettledCall(callExpr) {
  return (
    ts.isCallExpression(callExpr) &&
    ts.isPropertyAccessExpression(callExpr.expression) &&
    ts.isIdentifier(callExpr.expression.expression) &&
    callExpr.expression.expression.text === "Promise" &&
    (callExpr.expression.name.text === "all" || callExpr.expression.name.text === "allSettled")
  );
}

function verifyArrayVarConsumed(arrName, fnScope) {
  const sites = [];
  const walk = (n) => {
    if (ts.isIdentifier(n) && n.text === arrName) {
      const p = n.parent;
      if (p && ts.isVariableDeclaration(p) && p.name === n) return;
      if (p && ts.isPropertyAccessExpression(p) && p.expression === n && p.name.text === "push") return;
      if (p && ts.isCallExpression(p) && isPromiseAllOrSettledCall(p) && p.arguments[0] === n) {
        sites.push(p);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(fnScope);
  if (sites.length === 0) return false;
  return sites.every((pa) => isErrorCheckSatisfiedOnPromiseAll(pa, null, fnScope));
}

function verifyExpressionConsumed(rawExpr, visitedVars = new Set()) {
  const expr = climbWrappers(rawExpr);
  const p = expr.parent;
  if (!p) return false;
  const fnScope = findEnclosingFunctionOrSource(expr);
  const blockScope = findEnclosingBlockOrFunction(expr);

  // 1. Chained `.then(onFulfilled)`
  if (
    ts.isPropertyAccessExpression(p) &&
    p.expression === expr &&
    p.name.text === "then" &&
    p.parent &&
    ts.isCallExpression(p.parent) &&
    p.parent.expression === p
  ) {
    return verifyThenCallback(p.parent.arguments[0]);
  }

  // 2. Chained `.catch(...)` on an unchecked mutation (still swallows error unless .then checked first)
  if (
    ts.isPropertyAccessExpression(p) &&
    p.expression === expr &&
    (p.name.text === "catch" || p.name.text === "finally")
  ) {
    return false;
  }

  // 3. Awaited (`await expr`)
  if (ts.isAwaitExpression(p) && p.expression === expr) {
    /** @type {ts.Node} */
    let aw = p;
    while (aw.parent && ts.isParenthesizedExpression(aw.parent)) aw = aw.parent;
    const ap = aw.parent;
    if (!ap) return false;

    // (await expr).error
    if (
      (ts.isPropertyAccessExpression(ap) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(ap))) &&
      ap.expression === aw &&
      ap.name.text === "error" &&
      !isVoidUnary(ap)
    ) {
      return true;
    }
    // const { error: e } = await expr
    if (ts.isVariableDeclaration(ap) && ap.initializer === aw && ts.isObjectBindingPattern(ap.name)) {
      const errId = getBindingPatternErrorIdent(ap.name);
      return Boolean(errId && hasIdentifierRead(blockScope, errId, ap.getEnd(), ap.name));
    }
    // ({ error: e } = await expr)
    if (
      ts.isBinaryExpression(ap) &&
      ap.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ap.right === aw &&
      ts.isObjectLiteralExpression(ap.left)
    ) {
      const errId = getObjectLiteralErrorIdent(ap.left);
      return Boolean(errId && hasIdentifierRead(blockScope, errId, ap.getEnd(), ap.left));
    }
    // const res = await expr
    if (ts.isVariableDeclaration(ap) && ap.initializer === aw && ts.isIdentifier(ap.name)) {
      return hasErrorPropAccess(fnScope, ap.name.text, ap.getEnd());
    }
    // res = await expr
    if (
      ts.isBinaryExpression(ap) &&
      ap.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ap.right === aw &&
      ts.isIdentifier(ap.left)
    ) {
      return hasErrorPropAccess(fnScope, ap.left.text, ap.getEnd());
    }
    // return await expr
    if (ts.isReturnStatement(ap) && ap.expression === aw) {
      return true;
    }
    // Direct check in if/ternary: if ((await expr).error) handled above
    return false;
  }

  // 4. Returned directly (`return expr` or concise arrow `() => expr`)
  if (ts.isReturnStatement(p) && p.expression === expr) {
    // Check if inside arr.map(() => { return expr; }) -> Promise.all(arr.map(...))
    const ownerFn = p.parent && ts.isBlock(p.parent) ? p.parent.parent : null;
    if (
      ownerFn &&
      (ts.isArrowFunction(ownerFn) || ts.isFunctionExpression(ownerFn)) &&
      ownerFn.parent &&
      ts.isCallExpression(ownerFn.parent) &&
      ts.isPropertyAccessExpression(ownerFn.parent.expression) &&
      ownerFn.parent.expression.name.text === "map" &&
      ownerFn.parent.arguments[0] === ownerFn
    ) {
      const mapCall = ownerFn.parent;
      if (
        mapCall.parent &&
        ts.isCallExpression(mapCall.parent) &&
        isPromiseAllOrSettledCall(mapCall.parent) &&
        mapCall.parent.arguments[0] === mapCall
      ) {
        return isErrorCheckSatisfiedOnPromiseAll(mapCall.parent, null, findEnclosingFunctionOrSource(mapCall.parent));
      }
      // If `const pList = arr.map(...)` -> check `Promise.all(pList)`
      if (
        mapCall.parent &&
        ts.isVariableDeclaration(mapCall.parent) &&
        ts.isIdentifier(mapCall.parent.name)
      ) {
        return verifyArrayVarConsumed(mapCall.parent.name.text, findEnclosingFunctionOrSource(mapCall));
      }
    }
    // Deferred thunk queue: `ops.push(() => { return supabase.from(...).update(...); })`
    if (
      ownerFn &&
      (ts.isArrowFunction(ownerFn) || ts.isFunctionExpression(ownerFn)) &&
      ownerFn.parent &&
      ts.isCallExpression(ownerFn.parent) &&
      ts.isPropertyAccessExpression(ownerFn.parent.expression) &&
      ownerFn.parent.expression.name.text === "push" &&
      ownerFn.parent.arguments.includes(ownerFn)
    ) {
      return true;
    }
    return false;
  }
  if (ts.isArrowFunction(p) && p.body === expr) {
    if (
      p.parent &&
      ts.isCallExpression(p.parent) &&
      ts.isPropertyAccessExpression(p.parent.expression) &&
      p.parent.expression.name.text === "map" &&
      p.parent.arguments[0] === p
    ) {
      const mapCall = p.parent;
      if (
        mapCall.parent &&
        ts.isCallExpression(mapCall.parent) &&
        isPromiseAllOrSettledCall(mapCall.parent) &&
        mapCall.parent.arguments[0] === mapCall
      ) {
        return isErrorCheckSatisfiedOnPromiseAll(mapCall.parent, null, findEnclosingFunctionOrSource(mapCall.parent));
      }
      if (
        mapCall.parent &&
        ts.isVariableDeclaration(mapCall.parent) &&
        ts.isIdentifier(mapCall.parent.name)
      ) {
        return verifyArrayVarConsumed(mapCall.parent.name.text, findEnclosingFunctionOrSource(mapCall));
      }
    }
    // Deferred thunk queue: `ops.push(() => supabase.from(...).update(...))`
    if (
      p.parent &&
      ts.isCallExpression(p.parent) &&
      ts.isPropertyAccessExpression(p.parent.expression) &&
      p.parent.expression.name.text === "push" &&
      p.parent.arguments.includes(p)
    ) {
      return true;
    }
    return false;
  }

  // 5. Intermediate query variable: `let q = sb.from(...).delete()...` or `q = q.eq(...)`
  if (
    (ts.isVariableDeclaration(p) && p.initializer === expr && ts.isIdentifier(p.name)) ||
    (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === expr && ts.isIdentifier(p.left))
  ) {
    const varName =
      ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)
        ? p.name.text
        : ts.isBinaryExpression(p) && ts.isIdentifier(p.left)
          ? p.left.text
          : "";
    if (!varName || visitedVars.has(varName)) return false;
    const nextVisited = new Set(visitedVars);
    nextVisited.add(varName);

    const terminalUses = [];
    const collectUses = (n) => {
      if (ts.isIdentifier(n) && n.text === varName) {
        const up = n.parent;
        if (!up) return;
        if (ts.isVariableDeclaration(up) && up.name === n) return;
        if (ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken && up.left === n) return;
        if (ts.isPropertyAccessExpression(up) && up.name === n) return;
        // Skip self-narrowing fluent chain `q = q.eq(...)`, OR treat trailing fluent chain `await q.in(...)` as a terminal use
        if (ts.isPropertyAccessExpression(up) && up.expression === n && POSTGREST_FLUENT_METHODS.has(up.name.text)) {
          /** @type {ts.Node} */
          let tip = up;
          while (
            tip.parent &&
            ts.isCallExpression(tip.parent) &&
            tip.parent.expression === tip
          ) {
            tip = tip.parent;
            if (
              tip.parent &&
              ts.isPropertyAccessExpression(tip.parent) &&
              tip.parent.expression === tip &&
              POSTGREST_FLUENT_METHODS.has(tip.parent.name.text) &&
              tip.parent.parent &&
              ts.isCallExpression(tip.parent.parent) &&
              tip.parent.parent.expression === tip.parent
            ) {
              tip = tip.parent;
            } else {
              break;
            }
          }
          const climbedTip = climbWrappers(tip);
          if (
            climbedTip.parent &&
            ts.isBinaryExpression(climbedTip.parent) &&
            climbedTip.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            climbedTip.parent.right === climbedTip &&
            ts.isIdentifier(climbedTip.parent.left) &&
            climbedTip.parent.left.text === varName
          ) {
            return;
          }
          terminalUses.push(tip);
          return;
        }
        terminalUses.push(n);
      }
      ts.forEachChild(n, collectUses);
    };
    collectUses(blockScope);
    if (terminalUses.length === 0) return false;
    return terminalUses.every((u) => verifyExpressionConsumed(u, nextVisited));
  }

  // 6. Array literal inside `Promise.all([e0, expr, ...])`
  if (ts.isArrayLiteralExpression(p)) {
    const elemIdx = p.elements.indexOf(expr);
    if (
      elemIdx !== -1 &&
      p.parent &&
      ts.isCallExpression(p.parent) &&
      isPromiseAllOrSettledCall(p.parent) &&
      p.parent.arguments[0] === p
    ) {
      return isErrorCheckSatisfiedOnPromiseAll(p.parent, elemIdx, findEnclosingFunctionOrSource(p.parent));
    }
  }

  // 7. `tasks.push(expr)`
  if (
    ts.isCallExpression(p) &&
    ts.isPropertyAccessExpression(p.expression) &&
    p.expression.name.text === "push" &&
    ts.isIdentifier(p.expression.expression) &&
    p.arguments.includes(expr)
  ) {
    return verifyArrayVarConsumed(p.expression.expression.text, fnScope);
  }

  return false;
}

export function scanSourceForUncheckedSupabaseMutations(src, relPath, sfOverride = null) {
  if (!src || (!src.includes(".from(") && !src.includes(".rpc("))) return [];
  const kind = relPath.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const sf = sfOverride || ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true, kind);
  const violations = [];
  const seenChainTops = new Set();

  const walk = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      let isFromRoot = false;
      let isRpcRoot = false;

      if (method === "from" && node.arguments.length >= 1) {
        const recv = node.expression.expression;
        // Skip Array.from, Buffer.from, Object.from, supabase.storage.from("bucket")
        if (ts.isIdentifier(recv) && NON_SUPABASE_FROM_RECV.has(recv.text)) {
          isFromRoot = false;
        } else if (ts.isPropertyAccessExpression(recv) && recv.name.text === "storage") {
          isFromRoot = false;
        } else {
          isFromRoot = true;
        }
      } else if (method === "rpc" && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0) || ts.isTemplateExpression(arg0)) {
          isRpcRoot = true;
        }
      }

      if (isFromRoot || isRpcRoot) {
        const targetName = extractChainTarget(node.arguments[0]);
        let mutationOp = isRpcRoot ? "rpc" : null;
        let mutationLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        let hasThrowOnError = false;
        let chainTop = node;

        let cur = node;
        while (cur.parent) {
          if (
            ts.isPropertyAccessExpression(cur.parent) &&
            cur.parent.expression === cur &&
            POSTGREST_FLUENT_METHODS.has(cur.parent.name.text) &&
            cur.parent.parent &&
            ts.isCallExpression(cur.parent.parent) &&
            cur.parent.parent.expression === cur.parent
          ) {
            const nextMethod = cur.parent.name.text;
            const nextCall = cur.parent.parent;
            if (MUTATION_METHODS.has(nextMethod) && !mutationOp) {
              mutationOp = nextMethod;
              mutationLine = sf.getLineAndCharacterOfPosition(cur.parent.name.getStart(sf)).line + 1;
            }
            if (nextMethod === "throwOnError") hasThrowOnError = true;
            chainTop = nextCall;
            cur = nextCall;
          } else {
            break;
          }
        }

        if (mutationOp && !hasThrowOnError && !seenChainTops.has(chainTop)) {
          seenChainTops.add(chainTop);
          if (!verifyExpressionConsumed(chainTop)) {
            violations.push({
              rule: "UNCHECKED_SUPABASE_MUTATION_ERROR",
              file: relPath,
              line: mutationLine,
              message: `Unchecked Supabase { error } on .${mutationOp}() (${targetName}); destructure and propagate or log { error }.`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(sf);
  return violations;
}

function walkCodeFiles(dir, exts = [".js"], dirCache = null) {
  const cacheKey = `${dir}::${exts.join(",")}`;
  if (dirCache && dirCache.has(cacheKey)) return dirCache.get(cacheKey);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".next" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkCodeFiles(full, exts, dirCache));
    else if (exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
  }
  const sorted = out.sort();
  if (dirCache) dirCache.set(cacheKey, sorted);
  return sorted;
}

export function scanUncheckedSupabaseMutations(
  appRoot,
  { fileCache = null, astCache = null, dirCache = null } = {}
) {
  const files = [
    ...walkCodeFiles(path.join(appRoot, "services"), [".js"], dirCache),
    ...walkCodeFiles(path.join(appRoot, "pages", "api"), [".js"], dirCache),
    ...walkCodeFiles(path.join(appRoot, "utils"), [".js"], dirCache),
    ...walkCodeFiles(path.join(appRoot, "lib"), [".js"], dirCache),
    ...walkCodeFiles(path.join(appRoot, "scripts"), [".js", ".mjs"], dirCache),
  ];
  const violations = [];
  for (const absPath of files) {
    let src = fileCache?.get(absPath)?.src;
    if (typeof src !== "string") {
      src = fs.readFileSync(absPath, "utf8");
      if (fileCache) fileCache.set(absPath, { src, codeOnly: null });
    }
    if (!src || (!src.includes(".from(") && !src.includes(".rpc("))) continue;
    const relPath = path.relative(appRoot, absPath).replace(/\\/g, "/");
    let sf = astCache?.get(absPath) || null;
    if (!sf) {
      const kind = relPath.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
      sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true, kind);
      if (astCache) astCache.set(absPath, sf);
    }
    violations.push(...scanSourceForUncheckedSupabaseMutations(src, relPath, sf));
  }
  return violations;
}
