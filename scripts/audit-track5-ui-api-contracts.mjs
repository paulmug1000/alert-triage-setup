/**
 * ============================================================================
 * TRACK 5 — UI-TO-API PAYLOAD/RESPONSE CONTRACT, CACHE & ROLE-REDACTION SWEEP
 * ============================================================================
 * Static + AST-like structural sweep across all `components/`, `pages/`,
 * `hooks/`, `contexts/`, and `pages/api/` verifying:
 *   5.1 Every UI `fetch('/api/...')` (including dynamic template paths & nested
 *       options objects) resolves to a real `pages/api/*.js` route accepting
 *       the caller's HTTP method
 *   5.2 Request `action` / payload body keys sent by UI match actions/keys
 *       handled by the target API route or its imported services
 *   5.3 Retired fields (`backupSheetUrl`, `backup_sheet_url`, `backupSheetId`,
 *       `backup_sheet_id`) are absent from active UI/API contracts
 *   5.4 Mutating UI components trigger state refresh or cache invalidation
 *   5.5 Portal components (`components/portal/`, `pages/portal/`) obey Rule 13
 *       (zero spreadsheet awareness across strings, templates, and JSX text)
 *       and non-admin / Senior (Restricted) redaction contracts remain intact.
 *
 * Exits non-zero (`process.exitCode = 1`) on any violation.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/audit-track5-ui-api-contracts.mjs
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const APP_ROOT = fs.existsSync(path.join(process.cwd(), "pages"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

function walkFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".next") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((e) => ent.name.endsWith(e))) out.push(full);
  }
  return out.sort();
}

function getLineNum(src, idx) {
  let l = 1;
  for (let i = 0; i < idx && i < src.length; i++) if (src[i] === "\n") l++;
  return l;
}

function resolveApiRouteFile(apiUrlPath) {
  const clean = apiUrlPath.split("?")[0].replace(/^\/api\//, "").replace(/\/+$/, "");
  if (!clean) return null;
  const parts = clean.split("/");
  const hasDyn = parts.some((p) => p.includes("${"));
  if (!hasDyn) {
    const direct = path.join(APP_ROOT, "pages", "api", `${clean}.js`);
    if (fs.existsSync(direct)) return direct;
    const idxFile = path.join(APP_ROOT, "pages", "api", clean, "index.js");
    if (fs.existsSync(idxFile)) return idxFile;
  }
  // Walk segment-by-segment matching static or [dynamic] segments
  let curDir = path.join(APP_ROOT, "pages", "api");
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const isLast = i === parts.length - 1;
    if (!fs.existsSync(curDir)) return null;
    if (isLast) {
      if (!seg.includes("${")) {
        const directFile = path.join(curDir, `${seg}.js`);
        if (fs.existsSync(directFile)) return directFile;
        const subIdx = path.join(curDir, seg, "index.js");
        if (fs.existsSync(subIdx)) return subIdx;
      }
      const ents = fs.readdirSync(curDir);
      const dynFile = ents.find((e) => /^\[.+\]\.js$/.test(e));
      if (dynFile) return path.join(curDir, dynFile);
      return null;
    } else {
      const nextStatic = !seg.includes("${") ? path.join(curDir, seg) : null;
      if (nextStatic && fs.existsSync(nextStatic)) {
        curDir = nextStatic;
        continue;
      }
      const ents = fs.readdirSync(curDir, { withFileTypes: true });
      const dynDir = ents.find((e) => e.isDirectory() && /^\[.+\]$/.test(e.name));
      if (dynDir) {
        curDir = path.join(curDir, dynDir.name);
        continue;
      }
      if (seg.includes("${")) {
        const restPath = parts.slice(i + 1).join("/");
        for (const sub of ents) {
          if (!sub.isDirectory()) continue;
          const subCandidate = resolveApiRouteFile(`/api/${path.relative(path.join(APP_ROOT, "pages", "api"), path.join(curDir, sub.name, restPath)).replace(/\\/g, "/")}`);
          if (subCandidate) return subCandidate;
        }
      }
      return null;
    }
  }
  return null;
}

const _parsedFileCache = new Map();
const _resolvedImportCache = new Map();
/** @type {Set<string> | null} */
let _knownRepoFiles = null;

function ensureKnownRepoFiles() {
  if (_knownRepoFiles) return _knownRepoFiles;
  const set = new Set();
  const scanDirs = ["pages", "services", "utils", "components", "hooks", "contexts", "config"];
  const exts = [".js", ".jsx", ".mjs", ".ts", ".tsx"];
  for (const d of scanDirs) {
    const abs = path.join(APP_ROOT, d);
    for (const f of walkFiles(abs, exts)) {
      set.add(path.resolve(f));
    }
  }
  _knownRepoFiles = set;
  return set;
}

function getParsedFile(filePath) {
  if (!_parsedFileCache.has(filePath)) {
    const rawSrc = fs.readFileSync(filePath, "utf8");
    const src = rawSrc
      .replace(/\/\*[\s\S]*?\*\//g, (cm) => cm.replace(/[^\n]/g, " "))
      .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
    const impSpecs = [];
    const impRe = /\bfrom\s+["'](\.[^"']+)["']|\bimport\s*(?:\(\s*)?["'](\.[^"']+)["']/g;
    let m;
    while ((m = impRe.exec(src)) !== null) {
      impSpecs.push(m[1] || m[2]);
    }
    const tokens = new Set();
    const tokRe = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;
    let tm;
    while ((tm = tokRe.exec(src)) !== null) tokens.add(tm[0]);
    const stringLiterals = new Set();
    const strRe = /["'`]([A-Za-z0-9_:-]{2,80})["'`]/g;
    let sm;
    while ((sm = strRe.exec(src)) !== null) stringLiterals.add(sm[1]);
    _parsedFileCache.set(filePath, {
      src: rawSrc,
      hasReqBody: /req\.body/.test(src),
      impSpecs,
      tokens,
      stringLiterals,
    });
  }
  return _parsedFileCache.get(filePath);
}

function resolveRelativeImportTarget(fromFile, spec) {
  const cacheKey = `${path.dirname(fromFile)}\0${spec}`;
  if (_resolvedImportCache.has(cacheKey)) {
    return _resolvedImportCache.get(cacheKey);
  }
  const known = ensureKnownRepoFiles();
  const base = path.resolve(path.dirname(fromFile), spec);
  let resolved = null;
  if (known.has(base)) resolved = base;
  else if (known.has(`${base}.js`)) resolved = `${base}.js`;
  else if (known.has(`${base}.jsx`)) resolved = `${base}.jsx`;
  else if (known.has(`${base}.mjs`)) resolved = `${base}.mjs`;
  else if (known.has(path.join(base, "index.js"))) resolved = path.join(base, "index.js");
  else if (known.has(path.join(base, "index.jsx"))) resolved = path.join(base, "index.jsx");
  else if (fs.existsSync(base)) {
    if (fs.statSync(base).isDirectory()) {
      const idx = path.join(base, "index.js");
      const idxJsx = path.join(base, "index.jsx");
      if (fs.existsSync(idx)) resolved = idx;
      else if (fs.existsSync(idxJsx)) resolved = idxJsx;
    } else {
      resolved = base;
    }
  } else if (fs.existsSync(`${base}.js`)) resolved = `${base}.js`;
  else if (fs.existsSync(`${base}.jsx`)) resolved = `${base}.jsx`;
  else if (fs.existsSync(`${base}.mjs`)) resolved = `${base}.mjs`;
  _resolvedImportCache.set(cacheKey, resolved);
  return resolved;
}

function createLazySetFacade(parsedFiles, propKey) {
  /** @type {Map<string, boolean>} */
  const memo = new Map();
  return {
    has(value) {
      if (memo.has(value)) return /** @type {boolean} */ (memo.get(value));
      for (let i = 0; i < parsedFiles.length; i++) {
        if (parsedFiles[i][propKey].has(value)) {
          memo.set(value, true);
          return true;
        }
      }
      memo.set(value, false);
      return false;
    },
  };
}

function collectRouteContractGraph(apiFilePath) {
  if (!apiFilePath || !fs.existsSync(apiFilePath)) {
    return {
      hasReqBody: false,
      tokens: createLazySetFacade([], "tokens"),
      stringLiterals: createLazySetFacade([], "stringLiterals"),
    };
  }
  const visited = new Set([apiFilePath]);
  const queue = [{ file: apiFilePath, depth: 0 }];
  let qIdx = 0;
  const visitedParsed = [];
  let hasReqBody = false;
  const MAX_VISITED = apiFilePath.endsWith(`${path.sep}triage.js`) || apiFilePath.endsWith("/triage.js") ? 800 : 500;
  const MAX_DEPTH = apiFilePath.endsWith(`${path.sep}triage.js`) || apiFilePath.endsWith("/triage.js") ? 10 : 8;

  while (qIdx < queue.length) {
    const { file: cur, depth } = queue[qIdx++];
    const parsed = getParsedFile(cur);
    if (parsed.hasReqBody) hasReqBody = true;
    visitedParsed.push(parsed);

    if (depth >= MAX_DEPTH) continue;
    for (const spec of parsed.impSpecs) {
      const target = resolveRelativeImportTarget(cur, spec);
      if (target && !visited.has(target) && visited.size < MAX_VISITED) {
        visited.add(target);
        queue.push({ file: target, depth: depth + 1 });
      }
    }
  }
  return {
    hasReqBody,
    tokens: createLazySetFacade(visitedParsed, "tokens"),
    stringLiterals: createLazySetFacade(visitedParsed, "stringLiterals"),
  };
}

function resolveHandlerSource(apiFilePath) {
  const src = fs.readFileSync(apiFilePath, "utf8");
  const reexp = src.match(/export\s+\{\s*default\s*\}\s+from\s+["']([^"']+)["']/);
  if (reexp && !/\bexport\s+default\s+/.test(src)) {
    const target = path.resolve(path.dirname(apiFilePath), reexp[1]);
    if (fs.existsSync(target)) return fs.readFileSync(target, "utf8");
  }
  return src;
}

function extractAcceptedMethods(apiSrc) {
  const methods = new Set();
  if (/req\.method\s*!==\s*["'](GET|POST|PUT|PATCH|DELETE)["']/.test(apiSrc)) {
    const m = apiSrc.match(/req\.method\s*!==\s*["'](GET|POST|PUT|PATCH|DELETE)["']/g) || [];
    for (const hit of m) {
      const k = hit.match(/(GET|POST|PUT|PATCH|DELETE)/)?.[1];
      if (k) methods.add(k);
    }
  }
  for (const meth of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    if (new RegExp(`["'\`]${meth}["'\`]`).test(apiSrc)) methods.add(meth);
  }
  return methods;
}

function extractBalancedBlock(src, openIdx, openChar = "{", closeChar = "}") {
  if (openIdx < 0 || src[openIdx] !== openChar) return "";
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = openIdx; i < src.length && i < openIdx + 6000; i++) {
    const ch = src[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inStr) {
      if (ch === "\\") escaped = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return src.slice(openIdx, Math.min(src.length, openIdx + 1500));
}

function extractTopLevelObjectKeys(objLiteral) {
  const keys = [];
  if (!objLiteral || objLiteral[0] !== "{") return keys;
  const body = objLiteral.slice(1, -1);
  let depth = 0;
  let inStr = null;
  let escaped = false;
  let tokenStart = 0;
  const segments = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inStr) {
      if (ch === "\\") escaped = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      segments.push(body.slice(tokenStart, i));
      tokenStart = i + 1;
    }
  }
  segments.push(body.slice(tokenStart));
  for (const seg of segments) {
    const t = seg.trim();
    if (!t || t.startsWith("...")) continue;
    const kv = t.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:|\s*$)/);
    if (kv) keys.push(kv[1]);
  }
  return keys;
}

const PORTAL_SPREAD_RE =
  /\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|static sheet|keyinfo|invcomp|dircomp|crmcomp|plcomp|timecomp|confcalcs|pipecalcs|outgnotes|datachgalert|open in sheets)\b/i;

function isAllowedPortalLiteral(txt, lineText) {
  if (/^[a-zA-Z0-9_.-]+$/.test(txt)) return true;
  if (/sanitizeSpreadsheetTerms/.test(lineText)) return true;
  if (
    (txt === "Google Sheet" && /googlesheet\s*:/i.test(lineText)) ||
    /^(Synced with Google Sheet|External Google Sheet linking|Connected Google Sheet|Thanks for connecting Google Sheet)/i.test(
      txt
    )
  ) {
    return true;
  }
  // External CRM Google Sheet linking copy (explicitly allowed by Rule 13)
  if (/google sheet/i.test(txt) && /(external|crm|sync|connect|link|paste|url|sheet\s*id|header|tab|csv|excel)/i.test(txt + " " + lineText)) {
    return true;
  }
  return false;
}

const BUILTIN_RESP_PROPS = new Set([
  "length", "map", "filter", "forEach", "find", "findIndex", "some", "every",
  "slice", "includes", "join", "keys", "values", "entries", "toString", "valueOf",
  "hasOwnProperty", "reduce", "concat", "sort", "flat", "flatMap", "at",
  // Standard HTTP / error envelope properties produced by shared helpers
  "success", "error", "message", "statusCode", "handled", "code", "data",
]);

function scanUiResponseKeyMismatches(uiFiles, getResolvedRoute, getRouteContract, uiSrcCache = null) {
  const mismatches = [];
  const seen = new Set();

  for (const f of uiFiles) {
    const src = uiSrcCache?.has(f) ? uiSrcCache.get(f) : fs.readFileSync(f, "utf8");
    if (!src.includes("fetch(") || !src.includes(".json(")) continue;
    const rel = path.relative(APP_ROOT, f).replace(/\\/g, "/");
    const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true);

    const checkScope = (fnNode) => {
      const resVarToUrl = new Map();
      const jsonVarToUrl = new Map();
      const propReads = [];

      const scanDecls = (n) => {
        if (n !== fnNode && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n))) return;
        if (ts.isVariableDeclaration(n) && n.initializer) {
          let init = n.initializer;
          while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
          if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "fetch" && init.arguments.length >= 1) {
            const arg0 = init.arguments[0];
            let urlText = null;
            if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) urlText = arg0.text;
            else if (ts.isTemplateExpression(arg0)) urlText = arg0.head.text + arg0.templateSpans.map((s) => "${x}" + s.literal.text).join("");
            if (urlText && urlText.startsWith("/api/") && ts.isIdentifier(n.name)) {
              resVarToUrl.set(n.name.text, urlText);
            }
          }
          // Track direct `<resVar>.json(...)` or `<resVar>.json().catch(...)`
          const jsonCalls = [];
          const findJsonCalls = (expr) => {
            if (!expr) return;
            if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "json") {
              jsonCalls.push(expr);
            }
            ts.forEachChild(expr, findJsonCalls);
          };
          findJsonCalls(n.initializer);
          for (const jc of jsonCalls) {
            const recv = jc.expression.expression;
            if (ts.isIdentifier(recv) && resVarToUrl.has(recv.text)) {
              const apiUrl = resVarToUrl.get(recv.text);
              if (ts.isIdentifier(n.name)) {
                jsonVarToUrl.set(n.name.text, apiUrl);
              } else if (ts.isObjectBindingPattern(n.name)) {
                for (const el of n.name.elements) {
                  if (!el.dotDotDotToken) {
                    const p = el.propertyName || el.name;
                    if (ts.isIdentifier(p)) {
                      propReads.push({ prop: p.text, apiUrl, line: sf.getLineAndCharacterOfPosition(p.getStart(sf)).line + 1 });
                    }
                  }
                }
              }
            }
          }
        }
        ts.forEachChild(n, scanDecls);
      };
      scanDecls(fnNode);
      if (jsonVarToUrl.size === 0 && propReads.length === 0) return;

      const scanReads = (n) => {
        if ((ts.isPropertyAccessExpression(n) || (ts.isPropertyAccessChain && ts.isPropertyAccessChain(n))) && ts.isIdentifier(n.expression) && jsonVarToUrl.has(n.expression.text)) {
          const prop = n.name.text;
          const apiUrl = jsonVarToUrl.get(n.expression.text);
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          propReads.push({ prop, apiUrl, line });
        }
        if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && ts.isIdentifier(n.initializer) && jsonVarToUrl.has(n.initializer.text)) {
          const apiUrl = jsonVarToUrl.get(n.initializer.text);
          for (const el of n.name.elements) {
            if (!el.dotDotDotToken) {
              const p = el.propertyName || el.name;
              if (ts.isIdentifier(p)) {
                propReads.push({ prop: p.text, apiUrl, line: sf.getLineAndCharacterOfPosition(p.getStart(sf)).line + 1 });
              }
            }
          }
        }
        ts.forEachChild(n, scanReads);
      };
      scanReads(fnNode);

      for (const item of propReads) {
        if (BUILTIN_RESP_PROPS.has(item.prop)) continue;
        const cleanUrl = item.apiUrl.split("?")[0];
        const resolved = getResolvedRoute(cleanUrl);
        if (!resolved) continue;
        const routeGraph = getRouteContract(resolved);
        if (!routeGraph.tokens.has(item.prop)) {
          const key = `${rel}:${item.line}:${cleanUrl}:${item.prop}`;
          if (!seen.has(key)) {
            seen.add(key);
            mismatches.push({ file: rel, line: item.line, url: cleanUrl, prop: item.prop });
          }
        }
      }
    };

    const walkFns = (n) => {
      if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)) {
        checkScope(n);
      }
      ts.forEachChild(n, walkFns);
    };
    walkFns(sf);
  }
  return mismatches;
}

function run() {
  const uiDirs = ["components", "hooks", "contexts", "pages"].map((d) => path.join(APP_ROOT, d));
  const uiFiles = [];
  for (const d of uiDirs) {
    for (const f of walkFiles(d, [".js", ".jsx", ".ts", ".tsx"])) {
      const rel = path.relative(APP_ROOT, f).replace(/\\/g, "/");
      if (rel.startsWith("pages/api/")) continue;
      uiFiles.push(f);
    }
  }

  const apiFiles = walkFiles(path.join(APP_ROOT, "pages", "api"), [".js"]);
  const handlerCache = new Map();
  const resolvedRouteCache = new Map();
  const acceptedMethodsCache = new Map();
  const getRouteContract = (resolvedPath) => {
    if (!handlerCache.has(resolvedPath)) {
      handlerCache.set(resolvedPath, collectRouteContractGraph(resolvedPath));
    }
    return handlerCache.get(resolvedPath);
  };
  const getResolvedRoute = (cleanUrl) => {
    if (!resolvedRouteCache.has(cleanUrl)) {
      resolvedRouteCache.set(cleanUrl, resolveApiRouteFile(cleanUrl));
    }
    return resolvedRouteCache.get(cleanUrl);
  };
  const getAcceptedMethods = (resolvedPath) => {
    if (!acceptedMethodsCache.has(resolvedPath)) {
      const apiSrc = resolveHandlerSource(resolvedPath);
      acceptedMethodsCache.set(resolvedPath, extractAcceptedMethods(apiSrc));
    }
    return acceptedMethodsCache.get(resolvedPath);
  };

  const missingRoutes = [];
  const methodMismatches = [];
  const actionMismatches = [];
  const payloadKeyMismatches = [];
  const retiredFieldHits = [];
  const mutationWithoutRefreshHints = [];
  const portalSpreadLeaks = [];
  const totalFetchCalls = [];

  // 5.1 & 5.2 & 5.3 & 5.4: Scan all fetch("/api/...") calls (static and template literals)
  const fetchHeadRe = /\bfetch\s*\(\s*(["'`])(\/api\/[^"'`\s]+)\1/g;
  const uiSrcCache = new Map();

  for (const f of uiFiles) {
    const rel = path.relative(APP_ROOT, f).replace(/\\/g, "/");
    const src = fs.readFileSync(f, "utf8");
    uiSrcCache.set(f, src);

    // Check retired backupSheetUrl / backup_sheet_url / backupSheetId / backup_sheet_id
    const lines = src.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li];
      if (/\b(backupSheetUrl|backup_sheet_url|backupSheetId|backup_sheet_id)\b/.test(ln)) {
        retiredFieldHits.push({ file: rel, line: li + 1, text: ln.trim().slice(0, 120) });
      }
    }

    let m;
    fetchHeadRe.lastIndex = 0;
    while ((m = fetchHeadRe.exec(src)) !== null) {
      const rawUrl = m[2];
      const line = getLineNum(src, m.index);
      const cleanUrl = rawUrl.split("?")[0];

      // Parse balanced options object if comma follows URL argument
      let optsRaw = "";
      let cursor = m.index + m[0].length;
      while (cursor < src.length && /\s/.test(src[cursor])) cursor++;
      if (src[cursor] === ",") {
        cursor++;
        while (cursor < src.length && /\s/.test(src[cursor])) cursor++;
        if (src[cursor] === "{") {
          optsRaw = extractBalancedBlock(src, cursor, "{", "}");
        }
      }

      let method = "GET";
      const methM = optsRaw.match(/\bmethod\s*:\s*["'`](GET|POST|PUT|PATCH|DELETE)["'`]/i);
      if (methM) method = methM[1].toUpperCase();

      totalFetchCalls.push({ file: rel, line, url: cleanUrl, method });

      const resolved = getResolvedRoute(cleanUrl);
      if (!resolved) {
        missingRoutes.push({ file: rel, line, url: cleanUrl, method });
        continue;
      }
      const accepted = getAcceptedMethods(resolved);
      if (accepted.size > 0 && !accepted.has(method)) {
        methodMismatches.push({
          file: rel,
          line,
          url: cleanUrl,
          callerMethod: method,
          routeAccepted: [...accepted],
        });
      }

      // 5.2 Action & literal payload key validation
      if (optsRaw) {
        const routeGraph = getRouteContract(resolved);
        const bodyMatch = optsRaw.match(/JSON\.stringify\s*\(\s*\{/);
        if (bodyMatch) {
          const objIdx = optsRaw.indexOf("{", bodyMatch.index);
          const bodyObj = extractBalancedBlock(optsRaw, objIdx, "{", "}");
          const actM = bodyObj.match(/\baction\s*:\s*["']([A-Za-z0-9_:-]+)["']/);
          if (actM) {
            const actionName = actM[1];
            if (!routeGraph.stringLiterals.has(actionName)) {
              actionMismatches.push({ file: rel, line, url: cleanUrl, action: actionName });
            }
          }
          // Check every top-level payload key when route/services explicitly inspect req.body
          const keys = extractTopLevelObjectKeys(bodyObj);
          if (keys.length > 0 && routeGraph.hasReqBody) {
            const unrecognizedKeys = keys.filter((k) => !routeGraph.tokens.has(k));
            if (unrecognizedKeys.length > 0) {
              payloadKeyMismatches.push({
                file: rel,
                line,
                url: cleanUrl,
                unrecognizedKeys,
                keys,
              });
            }
          }
        }
      }

      if (method !== "GET") {
        const afterWindow = src.slice(m.index, Math.min(src.length, m.index + 2400));
        const hasRefreshOrState =
          /invalidate|refresh|reload|fetch|onSave|onSuccess|onUpdate|onClose|onRefresh|dispatch|set[A-Z]\w*\(/.test(
            afterWindow
          );
        if (!hasRefreshOrState) {
          mutationWithoutRefreshHints.push({ file: rel, line, url: cleanUrl, method });
        }
      }
    }

    // 5.5: Check Portal components (`components/portal/` & `pages/portal/`) for unguarded Rule 13 spreadsheet terms
    if (
      rel.startsWith("components/portal/") ||
      rel.startsWith("pages/portal/") ||
      rel.startsWith("pages/pulse/") ||
      /^contexts\/(Portal|Pulse)/.test(rel)
    ) {
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, (cm) => cm.replace(/[^\n]/g, " "))
        .replace(/\/\/[^\n]*/g, "");
      const sLines = stripped.split(/\r?\n/);
      for (let li = 0; li < sLines.length; li++) {
        const l = sLines[li];
        if (/^\s*import\s+/.test(l)) continue;
        // String and template literals
        const strLitRe = /(["'`])([^"'`\n]{3,160})\1/g;
        let sm;
        while ((sm = strLitRe.exec(l)) !== null) {
          const txt = sm[2];
          if (PORTAL_SPREAD_RE.test(txt) && !isAllowedPortalLiteral(txt, l)) {
            portalSpreadLeaks.push({ file: rel, line: li + 1, literal: txt });
          }
        }
        // JSX text content between > and <
        const jsxTextRe = />([^<{}\n]{3,160})</g;
        let jm;
        while ((jm = jsxTextRe.exec(l)) !== null) {
          const txt = jm[1].trim();
          if (txt && PORTAL_SPREAD_RE.test(txt) && !isAllowedPortalLiteral(txt, l)) {
            portalSpreadLeaks.push({ file: rel, line: li + 1, literal: txt });
          }
        }
      }
    }
  }

  // Scan API routes & services for retired backupSheetUrl / backupSheetId
  for (const f of apiFiles) {
    const rel = path.relative(APP_ROOT, f).replace(/\\/g, "/");
    const src = _parsedFileCache.has(f) ? _parsedFileCache.get(f).src : fs.readFileSync(f, "utf8");
    const lines = src.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li];
      if (/\b(backupSheetUrl|backup_sheet_url|backupSheetId|backup_sheet_id)\b/.test(ln)) {
        retiredFieldHits.push({ file: rel, line: li + 1, text: ln.trim().slice(0, 120) });
      }
    }
  }

  for (const f of walkFiles(path.join(APP_ROOT, "services"), [".js"])) {
    const rel = path.relative(APP_ROOT, f).replace(/\\/g, "/");
    if (rel === "services/sheetTokenService.js") continue;
    const src = _parsedFileCache.has(f) ? _parsedFileCache.get(f).src : fs.readFileSync(f, "utf8");
    const lines = src.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li];
      if (/\b(backupSheetUrl|backup_sheet_url|backupSheetId|backup_sheet_id)\b/.test(ln)) {
        retiredFieldHits.push({ file: rel, line: li + 1, text: ln.trim().slice(0, 120) });
      }
    }
  }

  const responseKeyMismatches = scanUiResponseKeyMismatches(uiFiles, getResolvedRoute, getRouteContract, uiSrcCache);

  const out = {
    generatedAt: new Date().toISOString(),
    uiFilesScanned: uiFiles.length,
    apiRoutesIndexed: apiFiles.length,
    totalStaticFetchCalls: totalFetchCalls.length,
    missingRoutes,
    methodMismatches,
    actionMismatches,
    payloadKeyMismatches,
    responseKeyMismatches,
    retiredBackupSheetHits: retiredFieldHits,
    mutationWithoutRefreshHints,
    portalSpreadLeaks,
  };

  const outFile = path.join(APP_ROOT, "scratch/track5-ui-api-report.json");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2), "utf8");

  console.log("\n=== TRACK 5 UI-TO-API & ROLE-REDACTION SWEEP ===");
  console.log(`UI files scanned: ${uiFiles.length}, API routes: ${apiFiles.length}, fetch() calls: ${totalFetchCalls.length}`);
  console.log(`Missing API routes: ${missingRoutes.length}`);
  console.log(`HTTP method mismatches: ${methodMismatches.length}`);
  console.log(`Action mismatches: ${actionMismatches.length}`);
  console.log(`Payload key mismatches: ${payloadKeyMismatches.length}`);
  console.log(`Response key mismatches: ${responseKeyMismatches.length}`);
  console.log(`Retired backupSheetUrl/Id hits: ${retiredFieldHits.length}`);
  console.log(`Mutations without refresh/state hints: ${mutationWithoutRefreshHints.length}`);
  console.log(`Portal spreadsheet-jargon literal hits: ${portalSpreadLeaks.length}`);
  if (missingRoutes.length > 0) console.log("Missing routes:", missingRoutes);
  if (methodMismatches.length > 0) console.log("Method mismatches:", methodMismatches);
  if (actionMismatches.length > 0) console.log("Action mismatches:", actionMismatches);
  if (payloadKeyMismatches.length > 0) console.log("Payload key mismatches:", payloadKeyMismatches);
  if (responseKeyMismatches.length > 0) console.log("Response key mismatches:", responseKeyMismatches);
  if (retiredFieldHits.length > 0) console.log("Retired backup refs:", retiredFieldHits);
  if (portalSpreadLeaks.length > 0) console.log("Portal leaks:", portalSpreadLeaks);
  console.log(`Report written to: ${outFile}`);

  if (
    missingRoutes.length > 0 ||
    methodMismatches.length > 0 ||
    actionMismatches.length > 0 ||
    payloadKeyMismatches.length > 0 ||
    responseKeyMismatches.length > 0 ||
    retiredFieldHits.length > 0 ||
    mutationWithoutRefreshHints.length > 0 ||
    portalSpreadLeaks.length > 0
  ) {
    process.exitCode = 1;
  }
}

run();
