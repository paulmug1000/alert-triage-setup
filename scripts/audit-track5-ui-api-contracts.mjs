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
import {
  canonicalizePath,
  computeFilesFingerprint,
  isRealPulseAppRoot,
  readJsonCacheSafe,
  removeFileSafe,
  writeJsonCacheAtomic,
} from "./lib/verificationCacheUtils.mjs";

const APP_ROOT = canonicalizePath(
  fs.existsSync(path.join(process.cwd(), "pages"))
    ? process.cwd()
    : path.join(process.cwd(), "pulse-management-system")
);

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

export function extractAcceptedMethods(apiSrc) {
  const src = String(apiSrc || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
  const methods = new Set();
  const eqMatches = [...src.matchAll(/req\.method\s*===\s*["'`](GET|POST|PUT|PATCH|DELETE)["'`]/g)].map((m) => m[1]);
  const revEqMatches = [...src.matchAll(/["'`](GET|POST|PUT|PATCH|DELETE)["'`]\s*===\s*req\.method/g)].map((m) => m[1]);
  const caseMatches = [...src.matchAll(/\bcase\s+["'`](GET|POST|PUT|PATCH|DELETE)["'`]\s*:/g)].map((m) => m[1]);
  /** @type {string[]} */
  const inclMatches = [];
  for (const im of src.matchAll(/\[([^\]]+)\]\.includes\s*\(\s*req\.method\s*\)/g)) {
    for (const mm of im[1].matchAll(/["'`](GET|POST|PUT|PATCH|DELETE)["'`]/g)) inclMatches.push(mm[1]);
  }
  const positive = new Set([...eqMatches, ...revEqMatches, ...caseMatches, ...inclMatches]);
  const neqMatches = [...src.matchAll(/req\.method\s*!==\s*["'`](GET|POST|PUT|PATCH|DELETE)["'`]/g)].map((m) => m[1]);
  for (const k of neqMatches) positive.add(k);
  if (positive.size > 0) {
    return positive;
  }
  if (/\breq\.method\b/.test(src)) {
    return methods;
  }
  for (const meth of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    if (new RegExp(`["'\`]${meth}["'\`]`).test(src)) methods.add(meth);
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
  /\b(spreadsheet|google sheet|master sheet|client sheet|recon sheet|static sheet|keyinfo|invcomp|dircomp|crmcomp|plcomp|timecomp|confcalcs|pipecalcs|outgnotes|datachgalert|open in sheets|importrange|datafromcrm|crmlist|autoupdates|workbook|confirmed tab|pipeline tab|outgoings tab|performance tab|dashboard tab)\b/i;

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
  // External CRM Excel workbook linking copy (explicitly allowed by Rule 13)
  if (/\bworkbook\b/i.test(txt) && /\b(excel|onedrive|sharepoint|microsoft\s*365|cloud\s+workbook|map\s+columns|workbook\s*\/\s*file)\b/i.test(txt + " " + lineText)) {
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
            else if (ts.isTemplateExpression(arg0)) urlText = arg0.head.text + arg0.templateSpans.map((s) => "$" + "{x}" + s.literal.text).join("");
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

const ADMIN_ONLY_PMA_FILES = new Set([
  "components/AdminSheetWindowCard.jsx",
  "components/AdminWorkbookInspectorModal.jsx",
  "components/AdminRelationalInspectorModal.jsx",
  "components/AdminSettingNoteTooltip.jsx",
  "components/AllStagesParitySuite.jsx",
  "components/ClientRegistryCard.jsx",
  "components/ClientSheetModal.jsx",
  "components/DbView.jsx",
  "components/DbViewCoreSections.jsx",
  "components/EditableSheetEditor.jsx",
  "components/FormattedVirtualSheetModal.jsx",
  "components/MasterComparisonSheetModal.jsx",
  "components/OnboardClientModal.jsx",
  "components/OnboardingChecklistView.jsx",
  "components/ReconSheetModal.jsx",
  "components/SupabaseBackupManagerPanel.jsx",
  "components/TimeCompSheetModal.jsx",
  "components/SettingsView.jsx",
]);

const PMA_SPREAD_RE =
  /\b(master sheet|client sheet|recon sheet|static sheet|keyinfo|invcomp|dircomp|crmcomp|plcomp|timecomp|confcalcs|pipecalcs|outgnotes|datachgalert|open in sheets|importrange|datafromcrm|crmlist|autoupdates|workbook|confirmed tab|pipeline tab|outgoings tab|performance tab|dashboard tab)\b/i;

const ADMIN_GUARD_IDENT_RE =
  /\b(?:isSysAdmin|isAdmin|isUserAdmin|effectiveIsAdmin|showAdminDiagnostics|canViewSheetDiagnostics)\b|role\s*===\s*["']Admin["']/;

/**
 * Detect local thin `fetch` wrapper functions in a UI source string and return
 * call sites passing a literal `/api/...` route as argument 0.
 * @param {string} src
 * @param {string} relPath
 * @returns {Array<{ file: string, line: number, url: string, method: string | null, wrapperName: string }>}
 */
export function scanThinFetchWrapperCalls(src, relPath) {
  if (!src || !src.includes("fetch(")) return [];
  const kind = relPath.endsWith(".jsx") || relPath.endsWith(".tsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true, kind);
  /** @type {Map<string, { method: string | null, dynamicOpts: boolean }>} */
  const wrappers = new Map();

  /** @param {ts.Node} fnNode @param {string} name */
  const inspectWrapperDef = (fnNode, name) => {
    if (
      !name ||
      !(ts.isFunctionDeclaration(fnNode) || ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode)) ||
      !fnNode.parameters?.length ||
      !fnNode.body
    ) {
      return;
    }
    const p0 = fnNode.parameters[0].name;
    if (!ts.isIdentifier(p0)) return;
    const urlParamName = p0.text;
    let foundFetch = false;
    /** @type {string | null} */
    let method = null;
    let dynamicOpts = false;

    const visitBody = (n) => {
      if (foundFetch) return;
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "fetch" &&
        n.arguments.length >= 1
      ) {
        const a0 = n.arguments[0];
        let matchesParam = false;
        if (ts.isIdentifier(a0) && a0.text === urlParamName) {
          matchesParam = true;
        } else if (ts.isTemplateExpression(a0)) {
          const headSpan = a0.templateSpans[0];
          if (a0.head.text === "" && headSpan && ts.isIdentifier(headSpan.expression) && headSpan.expression.text === urlParamName) {
            matchesParam = true;
          }
        }
        if (matchesParam) {
          foundFetch = true;
          const a1 = n.arguments[1];
          if (a1 && ts.isObjectLiteralExpression(a1)) {
            for (const prop of a1.properties) {
              if (ts.isSpreadAssignment(prop)) dynamicOpts = true;
              if (
                ts.isPropertyAssignment(prop) &&
                prop.name &&
                (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
                prop.name.text === "method"
              ) {
                if (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer)) {
                  method = prop.initializer.text.toUpperCase();
                } else {
                  dynamicOpts = true;
                }
              }
            }
          } else if (a1) {
            dynamicOpts = true;
          } else {
            method = "GET";
          }
        }
      }
      ts.forEachChild(n, visitBody);
    };
    visitBody(fnNode.body);
    if (foundFetch) wrappers.set(name, { method, dynamicOpts });
  };

  const collectWrappers = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) {
      inspectWrapperDef(n, n.name.text);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      if (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) {
        inspectWrapperDef(n.initializer, n.name.text);
      }
    }
    ts.forEachChild(n, collectWrappers);
  };
  collectWrappers(sf);
  if (wrappers.size === 0) return [];

  /** @type {Array<{ file: string, line: number, url: string, method: string | null, wrapperName: string }>} */
  const calls = [];
  const collectCalls = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && wrappers.has(n.expression.text)) {
      const wName = n.expression.text;
      const meta = /** @type {{ method: string | null, dynamicOpts: boolean }} */ (wrappers.get(wName));
      const a0 = n.arguments[0];
      let rawUrl = null;
      if (a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))) rawUrl = a0.text;
      else if (a0 && ts.isTemplateExpression(a0)) {
        rawUrl = a0.head.text + a0.templateSpans.map((s) => "$" + "{x}" + s.literal.text).join("");
      }
      if (rawUrl && rawUrl.startsWith("/api/")) {
        let method = meta.method;
        const a1 = n.arguments[1];
        if (a1 && ts.isObjectLiteralExpression(a1)) {
          for (const prop of a1.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              prop.name &&
              (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
              prop.name.text === "method" &&
              (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))
            ) {
              method = prop.initializer.text.toUpperCase();
            }
          }
        }
        calls.push({
          file: relPath,
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          url: rawUrl.split("?")[0],
          method: method || (meta.dynamicOpts ? null : "GET"),
          wrapperName: wName,
        });
      }
    }
    ts.forEachChild(n, collectCalls);
  };
  collectCalls(sf);
  return calls;
}

/**
 * Scan a non-admin-reachable PMA component/page via TS AST for unguarded Rule 13
 * spreadsheet jargon literals.
 * @param {string} src
 * @param {string} relPath
 * @returns {Array<{ file: string, line: number, literal: string }>}
 */
export function scanPmaNonAdminSpreadsheetJargon(src, relPath) {
  if (!src || !PMA_SPREAD_RE.test(src)) return [];
  if (
    relPath.startsWith("pages/api/") ||
    relPath.startsWith("components/portal/") ||
    relPath.startsWith("pages/portal/") ||
    relPath.startsWith("pages/pulse/") ||
    ADMIN_ONLY_PMA_FILES.has(relPath)
  ) {
    return [];
  }
  const kind = relPath.endsWith(".jsx") || relPath.endsWith(".tsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.Latest, true, kind);
  /** @type {Array<{ file: string, line: number, literal: string }>} */
  const leaks = [];

  const isInsideAdminGuard = (node) => {
    let cur = node.parent;
    while (cur) {
      if (ts.isJsxOpeningElement(cur) || ts.isJsxSelfClosingElement(cur)) {
        const tag = cur.tagName.getText(sf);
        if (/^Admin/.test(tag)) return true;
      }
      if (
        ts.isCallExpression(cur) &&
        ts.isPropertyAccessExpression(cur.expression) &&
        ts.isIdentifier(cur.expression.expression) &&
        cur.expression.expression.text === "console"
      ) {
        return true;
      }
      if (
        ts.isCallExpression(cur) &&
        ts.isIdentifier(cur.expression) &&
        /^(?:sanitizeSpreadsheetTerms|renderCellRef|renderAdminNote)$/.test(cur.expression.text)
      ) {
        return true;
      }
      if (
        ts.isCallExpression(cur) &&
        ts.isIdentifier(cur.expression) &&
        cur.expression.text === "renderAccountingSyncRulesCard" &&
        cur.arguments[4] &&
        node.getStart(sf) >= cur.arguments[4].getStart(sf) &&
        node.getEnd() <= cur.arguments[4].getEnd()
      ) {
        return true;
      }
      if (
        ts.isPropertyAssignment(cur) &&
        cur.name &&
        (ts.isIdentifier(cur.name) || ts.isStringLiteral(cur.name)) &&
        /^(?:cell|cellRef|adminNote|adminCell|noteKey)$/.test(cur.name.text)
      ) {
        return true;
      }
      if (ts.isConditionalExpression(cur)) {
        const condText = cur.condition.getText(sf);
        if (ADMIN_GUARD_IDENT_RE.test(condText)) {
          const negated = /^!\s*(?:isSysAdmin|isAdmin|isUserAdmin|effectiveIsAdmin|showAdminDiagnostics|canViewSheetDiagnostics)/.test(
            condText.trim()
          );
          const inTrue =
            node.getStart(sf) >= cur.whenTrue.getStart(sf) && node.getEnd() <= cur.whenTrue.getEnd();
          const inFalse =
            node.getStart(sf) >= cur.whenFalse.getStart(sf) && node.getEnd() <= cur.whenFalse.getEnd();
          if (!negated && inTrue) return true;
          if (negated && inFalse) return true;
        }
      }
      if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        const leftText = cur.left.getText(sf);
        if (ADMIN_GUARD_IDENT_RE.test(leftText) && node.getStart(sf) >= cur.right.getStart(sf)) {
          return true;
        }
      }
      if (ts.isIfStatement(cur)) {
        const condText = cur.expression.getText(sf);
        if (
          ADMIN_GUARD_IDENT_RE.test(condText) &&
          !/^!/.test(condText.trim()) &&
          node.getStart(sf) >= cur.thenStatement.getStart(sf) &&
          node.getEnd() <= cur.thenStatement.getEnd()
        ) {
          return true;
        }
      }
      if (ts.isBlock(cur)) {
        for (const st of cur.statements) {
          if (st.getEnd() >= node.getStart(sf)) break;
          if (
            ts.isIfStatement(st) &&
            /^!\s*(?:isSysAdmin|isAdmin|isUserAdmin|effectiveIsAdmin|showAdminDiagnostics|canViewSheetDiagnostics)/.test(
              st.expression.getText(sf).trim()
            ) &&
            /\breturn\b/.test(st.thenStatement.getText(sf))
          ) {
            return true;
          }
        }
      }
      cur = cur.parent;
    }
    return false;
  };

  /** Check whether a local variable declaration like `const cellRange = ...` is only read inside admin guards. */
  const isAdminOnlyLocalVar = (node) => {
    let cur = node.parent;
    while (cur && (ts.isConditionalExpression(cur) || ts.isParenthesizedExpression(cur))) {
      cur = cur.parent;
    }
    if (cur && ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      return checkIdentReadsAreAdminGuarded(cur.name.text, cur);
    }
    return false;
  };

  const checkIdentReadsAreAdminGuarded = (varName, declNode) => {
    let fnScope = declNode.parent;
    while (
      fnScope &&
      !ts.isFunctionDeclaration(fnScope) &&
      !ts.isFunctionExpression(fnScope) &&
      !ts.isArrowFunction(fnScope) &&
      !ts.isMethodDeclaration(fnScope) &&
      !ts.isSourceFile(fnScope)
    ) {
      fnScope = fnScope.parent;
    }
    if (!fnScope) return false;
    let sawRead = false;
    let allGuarded = true;
    const walk = (n) => {
      if (!allGuarded) return;
      if (ts.isIdentifier(n) && n.text === varName && n !== declNode.name) {
        const up = n.parent;
        if (up && ts.isPropertyAccessExpression(up) && up.name === n) return;
        sawRead = true;
        if (!isInsideAdminGuard(n)) allGuarded = false;
      }
      ts.forEachChild(n, walk);
    };
    walk(fnScope);
    return sawRead && allGuarded;
  };

  const visit = (n) => {
    if (ts.isImportDeclaration(n)) return;
    if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n) ||
      ts.isJsxText(n)
    ) {
      const txt = String(n.text || "").trim();
      if (txt.length >= 3 && PMA_SPREAD_RE.test(txt) && !/^[a-zA-Z0-9_./:?=&-]+$/.test(txt)) {
        const lineText = sf.text.split(/\r?\n/)[sf.getLineAndCharacterOfPosition(n.getStart(sf)).line] || "";
        if (!isAllowedPortalLiteral(txt, lineText) && !isInsideAdminGuard(n) && !isAdminOnlyLocalVar(n)) {
          leaks.push({
            file: relPath,
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            literal: txt.slice(0, 120),
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return leaks;
}

export function run() {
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
  const serviceFiles = walkFiles(path.join(APP_ROOT, "services"), [".js"]);
  const utilFiles = walkFiles(path.join(APP_ROOT, "utils"), [".js"]);
  const configFiles = walkFiles(path.join(APP_ROOT, "config"), [".js"]);
  const track5CachePath = path.join(APP_ROOT, ".next", "cache", "track5-contracts-v1.json");
  const canUseTrack5Cache =
    isRealPulseAppRoot(APP_ROOT) && process.env.PULSE_DISABLE_TRACK5_CACHE !== "1";
  let track5Fingerprint = null;
  const printTrack5Summary = (summary, reportPath) => {
    console.log("\n=== TRACK 5 UI-TO-API & ROLE-REDACTION SWEEP ===");
    console.log(`UI files scanned: ${summary.uiFilesScanned}, API routes: ${summary.apiRoutesIndexed}, fetch() calls: ${summary.totalStaticFetchCalls}`);
    console.log(`Missing API routes: ${summary.missingRoutes.length}`);
    console.log(`HTTP method mismatches: ${summary.methodMismatches.length}`);
    console.log(`Action mismatches: ${summary.actionMismatches.length}`);
    console.log(`Payload key mismatches: ${summary.payloadKeyMismatches.length}`);
    console.log(`Response key mismatches: ${summary.responseKeyMismatches.length}`);
    console.log(`Retired backupSheetUrl/Id hits: ${summary.retiredBackupSheetHits.length}`);
    console.log(`Mutations without refresh/state hints: ${summary.mutationWithoutRefreshHints.length}`);
    console.log(`Portal spreadsheet-jargon literal hits: ${summary.portalSpreadLeaks.length}`);
    console.log(`PMA non-admin spreadsheet-jargon hits: ${summary.pmaSpreadLeaks.length}`);
    console.log(`Raw non-admin UI err.message hits: ${summary.rawNonAdminUiErrorHits.length}`);
    console.log(`Unscoped pulse_cached_* localStorage hits: ${summary.unscopedCachedLocalStorageHits.length}`);
    console.log(`Broadened isAdmin w/o isSysAdmin hits: ${summary.broadenedIsAdminWithoutSysAdminHits.length}`);
    console.log(`New modals missing isReadOnly hits: ${(summary.modalMissingReadOnlyHits || []).length}`);
    if (summary.missingRoutes.length > 0) console.log("Missing routes:", summary.missingRoutes);
    if (summary.methodMismatches.length > 0) console.log("Method mismatches:", summary.methodMismatches);
    if (summary.actionMismatches.length > 0) console.log("Action mismatches:", summary.actionMismatches);
    if (summary.payloadKeyMismatches.length > 0) console.log("Payload key mismatches:", summary.payloadKeyMismatches);
    if (summary.responseKeyMismatches.length > 0) console.log("Response key mismatches:", summary.responseKeyMismatches);
    if (summary.retiredBackupSheetHits.length > 0) console.log("Retired backup refs:", summary.retiredBackupSheetHits);
    if (summary.portalSpreadLeaks.length > 0) console.log("Portal leaks:", summary.portalSpreadLeaks);
    if (summary.pmaSpreadLeaks.length > 0) console.log("PMA non-admin leaks:", summary.pmaSpreadLeaks);
    if (summary.rawNonAdminUiErrorHits.length > 0) console.log("Raw non-admin UI err.message hits:", summary.rawNonAdminUiErrorHits);
    if (summary.unscopedCachedLocalStorageHits.length > 0) console.log("Unscoped pulse_cached_* localStorage hits:", summary.unscopedCachedLocalStorageHits);
    if (summary.broadenedIsAdminWithoutSysAdminHits.length > 0) console.log("Broadened isAdmin w/o isSysAdmin hits:", summary.broadenedIsAdminWithoutSysAdminHits);
    if ((summary.modalMissingReadOnlyHits || []).length > 0) console.log("New modals missing isReadOnly hits:", summary.modalMissingReadOnlyHits);
    console.log(`Report written to: ${reportPath}`);
  };
  if (canUseTrack5Cache) {
    const trackedRel = [
      ...uiFiles,
      ...apiFiles,
      ...serviceFiles,
      ...utilFiles,
      ...configFiles,
    ].map((abs) => path.relative(APP_ROOT, abs).replace(/\\/g, "/"));
    trackedRel.push("scripts/audit-track5-ui-api-contracts.mjs");
    track5Fingerprint = computeFilesFingerprint(APP_ROOT, trackedRel, ["track5-v1"]);
    if (track5Fingerprint) {
      const cached = readJsonCacheSafe(track5CachePath);
      if (cached && cached.v === 1 && cached.appRoot === APP_ROOT && cached.fingerprint === track5Fingerprint && cached.report) {
        const freshOut = { ...cached.report, generatedAt: new Date().toISOString() };
        const outFile = path.join(APP_ROOT, "scratch/track5-ui-api-report.json");
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify(freshOut, null, 2), "utf8");
        printTrack5Summary(freshOut, outFile);
        return;
      }
    }
  }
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
  const pmaSpreadLeaks = [];
  const totalFetchCalls = [];

  // 5.1 & 5.2 & 5.3 & 5.4: Scan all fetch("/api/...") calls via TS AST (handles nested quotes/spaces inside `${...}`)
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

    const sfKind = rel.endsWith(".jsx") || rel.endsWith(".tsx") ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
    const sf = src.includes("fetch(") || rel.startsWith("components/portal/") || rel.startsWith("pages/portal/") || rel.startsWith("pages/pulse/") || /^contexts\/(Portal|Pulse)/.test(rel)
      ? ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, sfKind)
      : null;

    if (sf && src.includes("fetch(")) {
      const walkFetch = (node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fetch" && node.arguments.length >= 1) {
          const a0 = node.arguments[0];
          let rawUrl = null;
          if (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0)) {
            rawUrl = a0.text;
          } else if (ts.isTemplateExpression(a0)) {
            rawUrl = a0.head.text + a0.templateSpans.map((s) => "$" + "{x}" + s.literal.text).join("");
          }
          if (rawUrl && rawUrl.startsWith("/api/")) {
            const pos = node.getStart(sf);
            const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
            const cleanUrl = rawUrl.split("?")[0];
            const a1 = node.arguments[1];
            const optsRaw = a1 && ts.isObjectLiteralExpression(a1) ? src.slice(a1.getStart(sf), a1.getEnd()) : "";

            let method = "GET";
            if (a1 && ts.isObjectLiteralExpression(a1)) {
              for (const prop of a1.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
                  prop.name.text === "method" &&
                  (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))
                ) {
                  method = prop.initializer.text.toUpperCase();
                }
              }
            }

            totalFetchCalls.push({ file: rel, line, url: cleanUrl, method });

            const resolved = getResolvedRoute(cleanUrl);
            if (!resolved) {
              missingRoutes.push({ file: rel, line, url: cleanUrl, method });
            } else {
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
                const afterWindow = src.slice(pos, Math.min(src.length, pos + 2400));
                const hasRefreshOrState =
                  /invalidate|refresh|reload|fetch|onSave|onSuccess|onUpdate|onClose|onRefresh|dispatch|set[A-Z]\w*\(/.test(
                    afterWindow
                  );
                if (!hasRefreshOrState) {
                  mutationWithoutRefreshHints.push({ file: rel, line, url: cleanUrl, method });
                }
              }
            }
          }
        }
        ts.forEachChild(node, walkFetch);
      };
      walkFetch(sf);
    }

    // 5.5a: Check thin local fetch wrapper calls (`postJson("/api/...")`)
    for (const wCall of scanThinFetchWrapperCalls(src, rel)) {
      totalFetchCalls.push({ file: wCall.file, line: wCall.line, url: wCall.url, method: wCall.method || "UNKNOWN" });
      const resolved = getResolvedRoute(wCall.url);
      if (!resolved) {
        missingRoutes.push({ file: wCall.file, line: wCall.line, url: wCall.url, method: wCall.method || "WRAPPER" });
        continue;
      }
      if (wCall.method) {
        const accepted = getAcceptedMethods(resolved);
        if (accepted.size > 0 && !accepted.has(wCall.method)) {
          methodMismatches.push({
            file: wCall.file,
            line: wCall.line,
            url: wCall.url,
            callerMethod: wCall.method,
            routeAccepted: [...accepted],
          });
        }
      }
    }

    // 5.5b: Check Portal components (`components/portal/` & `pages/portal/`) for unguarded Rule 13 spreadsheet terms
    if (
      sf &&
      (rel.startsWith("components/portal/") ||
        rel.startsWith("pages/portal/") ||
        rel.startsWith("pages/pulse/") ||
        /^contexts\/(Portal|Pulse)/.test(rel))
    ) {
      const scanPortalNode = (node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
        let txt = "";
        if (ts.isJsxText(node)) {
          txt = node.text.replace(/\s+/g, " ").trim();
        } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          const p = node.parent;
          if (p && ts.isPropertyAssignment(p) && p.name === node) return;
          if (p && ts.isBinaryExpression(p) && (p.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || p.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) return;
          if (p && ts.isCaseClause(p) && p.expression === node) return;
          txt = node.text.trim();
        } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
          txt = node.text.trim();
        }
        if (txt && txt.length >= 3 && PORTAL_SPREAD_RE.test(txt)) {
          const lineNum = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const lineText = lines[lineNum - 1] || "";
          if (!isAllowedPortalLiteral(txt, lineText)) {
            portalSpreadLeaks.push({ file: rel, line: lineNum, literal: txt.slice(0, 140) });
          }
        }
        ts.forEachChild(node, scanPortalNode);
      };
      scanPortalNode(sf);
    } else if (rel.startsWith("components/") || rel.startsWith("pages/")) {
      // 5.5c: AST-accurate Rule 13 check on non-admin-reachable PMA components & pages
      pmaSpreadLeaks.push(...scanPmaNonAdminSpreadsheetJargon(src, rel));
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

  // 6. Sweep-prevention UI security & scoping guards (Tier-1 hard zero)
  const SYSADMIN_ONLY_ERROR_UI = new Set([
    "components/AdminRelationalInspectorModal.jsx",
    "components/AdminWorkbookInspectorModal.jsx",
    "components/ClientRegistryCard.jsx",
    "components/UserManagementCard.jsx",
  ]);
  const SCOPED_CACHE_HELPERS = new Set([
    "utils/pmaClientCacheStore.js",
  ]);
  const LEGACY_MODALS_MISSING_READONLY = new Set([
    "components/AccountSecurityModal.jsx",
    "components/ActualTaxBillModal.jsx",
    "components/AssignAccountingItemsModal.jsx",
    "components/budget/ImportBudgetSpreadsheetModal.jsx",
    "components/cash/CashAdjustmentModal.jsx",
    "components/ClientSheetModal.jsx",
    "components/DeleteExpenseFromPulseModal.jsx",
    "components/DeleteInvoiceFromPulseModal.jsx",
    "components/expenses/ImportExpensesSpreadsheetModal.jsx",
    "components/ExploreJobsModal.jsx",
    "components/ExternalSheetLinkModal.jsx",
    "components/integrations/CrmSourcePickerModal.jsx",
    "components/integrations/ExcelLinkModal.jsx",
    "components/integrations/GoogleSheetLinkModal.jsx",
    "components/OnboardClientModal.jsx",
    "components/portal/AddContractorModal.jsx",
    "components/portal/AddExpenseModal.jsx",
    "components/ReconSheetModal.jsx",
    "components/ReportStyleEditorModal.jsx",
    "components/salaries/OneOffBonusesModal.jsx",
    "components/setup/AccountingSettingsSuggestionModal.jsx",
    "components/setup/CashOpeningModal.jsx",
    "components/setup/CategoryMappingSuggestionModal.jsx",
    "components/setup/CreateBudgetModal.jsx",
    "components/setup/CrmMappingSuggestionModal.jsx",
    "components/setup/InitialInvoiceSetupModal.jsx",
    "components/setup/InitialTaxPaymentsModal.jsx",
    "components/setup/MatchCrmPipelineModal.jsx",
    "components/setup/SelectBankAccountsModal.jsx",
    "components/setup/StarterPlModal.jsx",
    "components/setup/Year0SetupModal.jsx",
  ]);
  const rawNonAdminUiErrorHits = [];
  const unscopedCachedLocalStorageHits = [];
  const broadenedIsAdminWithoutSysAdminHits = [];
  const modalMissingReadOnlyHits = [];

  for (const f of uiFiles) {
    const rel = path.relative(APP_ROOT, f).replace(/\\/g, "/");
    const src = uiSrcCache.get(f) ?? fs.readFileSync(f, "utf8");
    const lines = src.split(/\r?\n/);

    if (rel.startsWith("components/") && !SYSADMIN_ONLY_ERROR_UI.has(rel)) {
      for (let li = 0; li < lines.length; li++) {
        const ln = lines[li];
        if (/\b(?:set[A-Z][a-zA-Z0-9_]*Error|setError|toast\.error)\(\s*(?:err|error|e)\??\.message\s*\)/.test(ln)) {
          rawNonAdminUiErrorHits.push({ file: rel, line: li + 1, text: ln.trim().slice(0, 140) });
        }
      }
    }

    if (!SCOPED_CACHE_HELPERS.has(rel)) {
      for (let li = 0; li < lines.length; li++) {
        const ln = lines[li];
        if (/localStorage\.(?:getItem|setItem)\(\s*["']pulse_cached_/.test(ln)) {
          // Allow pages/portal/index.jsx scoped envelope read/remove verified against ownerEmail
          if (rel === "pages/portal/index.jsx" && /envRaw|ownerEmail/.test(lines.slice(li, li + 8).join(" "))) {
            continue;
          }
          unscopedCachedLocalStorageHits.push({ file: rel, line: li + 1, text: ln.trim().slice(0, 140) });
        }
      }
    }

    if (rel.startsWith("components/") && /const\s+isAdmin\s*=[\s\S]{0,160}ClientManager/.test(src) && !/\bisSysAdmin\b/.test(src)) {
      broadenedIsAdminWithoutSysAdminHits.push({ file: rel });
    }

    if (
      rel.startsWith("components/") &&
      rel.endsWith("Modal.jsx") &&
      !LEGACY_MODALS_MISSING_READONLY.has(rel)
    ) {
      const hasMutatingFetch = totalFetchCalls.some(
        (fc) => fc.file === rel && fc.method && fc.method !== "GET"
      );
      if (hasMutatingFetch) {
        const codeOnly = src
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/\/\/[^\n]*/g, "");
        if (!/\bisReadOnly\b|\breadOnly\b/.test(codeOnly)) {
          modalMissingReadOnlyHits.push({ file: rel });
        }
      }
    }
  }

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
    pmaSpreadLeaks,
    rawNonAdminUiErrorHits,
    unscopedCachedLocalStorageHits,
    broadenedIsAdminWithoutSysAdminHits,
    modalMissingReadOnlyHits,
  };

  const outFile = path.join(APP_ROOT, "scratch/track5-ui-api-report.json");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2), "utf8");

  printTrack5Summary(out, outFile);

  const hasViolations =
    missingRoutes.length > 0 ||
    methodMismatches.length > 0 ||
    actionMismatches.length > 0 ||
    payloadKeyMismatches.length > 0 ||
    responseKeyMismatches.length > 0 ||
    retiredFieldHits.length > 0 ||
    mutationWithoutRefreshHints.length > 0 ||
    portalSpreadLeaks.length > 0 ||
    pmaSpreadLeaks.length > 0 ||
    rawNonAdminUiErrorHits.length > 0 ||
    unscopedCachedLocalStorageHits.length > 0 ||
    broadenedIsAdminWithoutSysAdminHits.length > 0 ||
    modalMissingReadOnlyHits.length > 0;
  if (canUseTrack5Cache) {
    if (!hasViolations && track5Fingerprint) {
      writeJsonCacheAtomic(track5CachePath, { v: 1, appRoot: APP_ROOT, fingerprint: track5Fingerprint, report: out });
    } else {
      removeFileSafe(track5CachePath);
    }
  }
  if (hasViolations) {
    process.exitCode = 1;
  }
}

const isDirectCli = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).endsWith("audit-track5-ui-api-contracts.mjs")
);
if (isDirectCli) {
  run();
}
