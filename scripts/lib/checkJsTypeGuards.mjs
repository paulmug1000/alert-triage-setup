/**
 * ============================================================================
 * PULSE STAGE-GATE: INCREMENTAL `checkJs` TYPE GUARD
 * ============================================================================
 * Runs TypeScript type-checking (`checkJs`) against opted-in `// @ts-check`
 * modules (default) or the entire repository (`--all` / `checkAll: true`),
 * plus `types/*.d.ts` (including migration-derived `database.gen.d.ts` and
 * core cross-service `pulse-domain.d.ts`).
 *
 * Uses `maxNodeModuleJsDepth: 0` and ambient shims for `googleapis` /
 * `@supabase/supabase-js` so full runs stay fast without requiring
 * `@types/node` or `@types/react` or a root `tsconfig.json`.
 *
 * Usage:
 *   npm run check:types
 *   node scripts/lib/checkJsTypeGuards.mjs --all
 *   node scripts/lib/checkJsTypeGuards.mjs --all --dir=utils
 *   node scripts/lib/checkJsTypeGuards.mjs --all --dir=services/calcEngine,services/cash
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  canonicalizePath,
  computeFilesFingerprint,
  readJsonCacheSafe,
  removeFileSafe,
  writeJsonCacheAtomic,
} from "./verificationCacheUtils.mjs";

export const CHECKJS_ENFORCED_FILES = Object.freeze([
  "services/invoiceLineAllocationsSchemaStatus.js",
  "services/cashAdjustmentsCompiler.js",
  "services/cashAdjustmentsDecomposer.js",
  "services/cashflowInvariantsService.js",
  "services/commissionsScheduleEngine.js",
  "services/weeklyCashflowEngine.js",
  "services/taxBillsService.js",
  "services/invoicePaymentDateService.js",
  "services/ignoredAccountingItemsService.js",
  "services/btbTasksService.js",
  "services/tenantKeyInfoService.js",
  "services/nativeAccountingPlAndJournalsService.js",
]);

export const DEFAULT_CHECKJS_SCAN_DIRS = Object.freeze([
  "services",
  "utils",
  "pages",
  "components",
  "hooks",
  "contexts",
  "config",
  "scripts",
]);

const SCAN_EXTS = new Set([".js", ".jsx", ".mjs"]);

function readSourceCached(absPath, fileCache = null) {
  if (fileCache) {
    const hit = fileCache.get(absPath);
    if (hit && typeof hit.src === "string") return hit.src;
  }
  const src = fs.readFileSync(absPath, "utf8");
  if (fileCache) {
    fileCache.set(absPath, { src, codeOnly: null });
  }
  return src;
}

function hasTsCheckDirective(absPath, srcOverride = null, fileCache = null) {
  try {
    const src = srcOverride !== null ? srcOverride : readSourceCached(absPath, fileCache);
    const firstLines = src.split(/\r?\n/, 5);
    return firstLines.some((line) => /^\s*\/\/\s*@ts-check\b/.test(line));
  } catch {
    return false;
  }
}

function findForbiddenDirective(absPath, srcOverride = null, fileCache = null) {
  try {
    const src = srcOverride !== null ? srcOverride : readSourceCached(absPath, fileCache);
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*\/\/\s*@ts-nocheck\b/.test(lines[i])) {
        return { rule: "CHECKJS_NOCHECK_FORBIDDEN", line: i + 1, token: "@ts-nocheck" };
      }
      if (/^\s*\/\/\s*@ts-(?:ignore|expect-error)\b/.test(lines[i])) {
        return { rule: "CHECKJS_IGNORE_FORBIDDEN", line: i + 1, token: "@ts-ignore/@ts-expect-error" };
      }
    }
  } catch { }
  return null;
}

function discoverFiles(appRoot, { dirs = DEFAULT_CHECKJS_SCAN_DIRS, onlyTsCheck = true, fileCache = null } = {}) {
  const out = [];
  const walk = (relDir) => {
    const absDir = path.join(appRoot, relDir);
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name.startsWith(".") || ent.name === "tests") continue;
      const rel = path.posix.join(relDir, ent.name);
      const abs = path.join(appRoot, rel);
      if (ent.isDirectory()) walk(rel);
      else if (SCAN_EXTS.has(path.extname(ent.name))) {
        if (!onlyTsCheck || hasTsCheckDirective(abs, null, fileCache)) {
          out.push(rel);
        }
      }
    }
  };
  for (const d of dirs) walk(d);
  return out;
}

/**
 * Atomic file writer for TypeScript `.tsbuildinfo` so concurrent checks
 * never leave a truncated cache file behind.
 * @param {string} fileName
 * @param {string} text
 */
function writeFileAtomic(fileName, text) {
  const dir = path.dirname(fileName);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${fileName}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpFile, text, "utf8");
    fs.renameSync(tmpFile, fileName);
  } catch {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore temp cleanup errors
    }
    try {
      fs.writeFileSync(fileName, text, "utf8");
    } catch {
      // ignore read-only fs errors
    }
  }
}

export function runCheckJsTypeGuards(
  appRoot,
  {
    extraFiles = [],
    enforceBaseline = true,
    useIncremental = true,
    checkAll = true,
    dirPrefixes = [],
    fileCache = null,
  } = {}
) {
  appRoot = canonicalizePath(appRoot);
  const violations = [];
  const allSourceFiles = discoverFiles(appRoot, { onlyTsCheck: false, fileCache });

  // Ban `// @ts-nocheck`, `// @ts-ignore`, and `// @ts-expect-error` across the entire repository
  for (const rel of allSourceFiles) {
    const abs = path.join(appRoot, rel);
    const hit = findForbiddenDirective(abs, null, fileCache);
    if (hit) {
      violations.push({
        rule: hit.rule,
        file: rel,
        line: hit.line,
        message: `File "${rel}" contains forbidden "${hit.token}" directive.`,
      });
    }
  }

  const discovered = new Set(
    checkAll
      ? [...allSourceFiles, ...extraFiles.map((f) => f.replace(/\\/g, "/"))]
      : [...discoverFiles(appRoot, { onlyTsCheck: true, fileCache }), ...extraFiles.map((f) => f.replace(/\\/g, "/"))]
  );

  if (enforceBaseline && !checkAll) {
    for (const rel of CHECKJS_ENFORCED_FILES) {
      const abs = path.join(appRoot, rel);
      if (!fs.existsSync(abs) || !hasTsCheckDirective(abs, null, fileCache)) {
        violations.push({
          rule: "CHECKJS_DIRECTIVE_REMOVED",
          file: rel,
          line: 1,
          message: `Enforced file "${rel}" is missing or no longer starts with "// @ts-check".`,
        });
      } else {
        discovered.add(rel);
      }
    }
  }

  const checkedFiles = [...discovered].sort((a, b) => a.localeCompare(b));
  if (checkedFiles.length === 0) {
    return { checkedFiles, violations };
  }

  const cleanPrefixes = (Array.isArray(dirPrefixes) ? dirPrefixes : [])
    .map((p) => String(p || "").trim().replace(/\\/g, "/").replace(/^\/+/, ""))
    .filter(Boolean);
  const filesToReport =
    cleanPrefixes.length > 0
      ? checkedFiles.filter((rel) => cleanPrefixes.some((p) => rel === p || rel.startsWith(p)))
      : checkedFiles;

  const typesDir = path.join(appRoot, "types");
  const dtsFiles = [
    path.join(typesDir, "ambient-node-and-shims.d.ts"),
    path.join(typesDir, "database.gen.d.ts"),
    path.join(typesDir, "pulse-domain.d.ts"),
  ].filter((p) => fs.existsSync(p));

  const rootAbsFiles = [...dtsFiles, ...checkedFiles.map((rel) => path.join(appRoot, rel))];
  const shimPath = path.join(typesDir, "ambient-node-and-shims.d.ts");
  const tsBuildInfoFile = path.join(
    appRoot,
    ".next",
    "cache",
    checkAll ? "checkjs-all.tsbuildinfo" : "checkjs.tsbuildinfo"
  );
  const stampPath = path.join(
    appRoot,
    ".next",
    "cache",
    "checkjs-all.clean-stamp.json"
  );
  const canUseCleanStamp =
    useIncremental &&
    checkAll &&
    extraFiles.length === 0 &&
    cleanPrefixes.length === 0 &&
    process.env.PULSE_DISABLE_CHECKJS_STAMP !== "1";
  let stampHash = null;
  if (canUseCleanStamp) {
    const trackedRelFiles = [
      ...checkedFiles,
      ...dtsFiles.map((abs) => path.relative(appRoot, abs).replace(/\\/g, "/")),
      ...["package.json", "package-lock.json", "jsconfig.json", "scripts/lib/checkJsTypeGuards.mjs"].filter((rel) =>
        fs.existsSync(path.join(appRoot, rel))
      ),
    ];
    stampHash = computeFilesFingerprint(appRoot, trackedRelFiles, [
      "checkjs-stamp-v1",
      ts.version,
      String(Boolean(enforceBaseline)),
    ]);
    if (violations.length === 0 && stampHash && fs.existsSync(tsBuildInfoFile)) {
      const cachedStamp = readJsonCacheSafe(stampPath);
      if (cachedStamp && cachedStamp.v === 1 && cachedStamp.stampHash === stampHash) {
        return { checkedFiles: filesToReport, totalChecked: checkedFiles.length, violations: [] };
      }
    }
  }

  /** @type {ts.CompilerOptions} */
  const compilerOptions = {
    allowJs: true,
    checkJs: checkAll,
    noEmit: true,
    skipLibCheck: true,
    maxNodeModuleJsDepth: 0,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    types: [],
    baseUrl: appRoot,
    ...(fs.existsSync(shimPath)
      ? {
          paths: {
            googleapis: [shimPath],
            "@supabase/supabase-js": [shimPath],
          },
        }
      : {}),
    ...(useIncremental
      ? {
          incremental: true,
          tsBuildInfoFile,
        }
      : {}),
  };

  if (useIncremental) {
    fs.mkdirSync(path.dirname(tsBuildInfoFile), { recursive: true });
  }

  const program = useIncremental
    ? ts.createIncrementalProgram({
        rootNames: rootAbsFiles,
        options: compilerOptions,
      })
    : ts.createProgram(rootAbsFiles, compilerOptions);

  // Use `getSemanticDiagnostics()` (no arg) / `getSemanticDiagnosticsOfNextAffectedFile()`
  // on the BuilderProgram (NOT per-file `program.getSemanticDiagnostics(sf)`) and
  // call `emitBuildInfo(writeFileAtomic)` so TypeScript 5.9 drains `changeFileSet`
  // and caches per-file semantic diagnostics in `.tsbuildinfo`.
  const reportedAbsSet = new Set(filesToReport.map((rel) => path.resolve(appRoot, rel).toLowerCase()));
  const relByAbsLower = new Map(filesToReport.map((rel) => [path.resolve(appRoot, rel).toLowerCase(), rel]));

  /** @type {ts.Diagnostic[]} */
  const collectedDiags = [];
  if (useIncremental && typeof /** @type {ts.EmitAndSemanticDiagnosticsBuilderProgram} */ (program).getSemanticDiagnosticsOfNextAffectedFile === "function") {
    const builder = /** @type {ts.EmitAndSemanticDiagnosticsBuilderProgram & { emitBuildInfo?: (writeFile?: ts.WriteFileCallback) => ts.EmitResult }} */ (program);
    while (builder.getSemanticDiagnosticsOfNextAffectedFile()) {
      // Drain affected files so `semanticDiagnosticsPerFile` is populated and `changeFileSet` empties.
    }
    for (const d of builder.getSemanticDiagnostics()) {
      collectedDiags.push(d);
    }
    for (const rel of filesToReport) {
      const sf = builder.getSourceFile(path.join(appRoot, rel));
      if (!sf) continue;
      for (const d of builder.getSyntacticDiagnostics(sf)) {
        collectedDiags.push(d);
      }
    }
    if (typeof builder.emitBuildInfo === "function") {
      builder.emitBuildInfo(writeFileAtomic);
    } else if (typeof builder.emit === "function") {
      builder.emit(undefined, writeFileAtomic);
    }
  } else {
    for (const rel of filesToReport) {
      const abs = path.join(appRoot, rel);
      const sf = program.getSourceFile(abs);
      if (!sf) continue;
      collectedDiags.push(
        ...program.getSyntacticDiagnostics(sf),
        ...program.getSemanticDiagnostics(sf)
      );
    }
  }

  for (const d of collectedDiags) {
    if (!d.file) continue;
    const absLower = path.resolve(d.file.fileName).toLowerCase();
    if (!reportedAbsSet.has(absLower)) continue;
    const rel = relByAbsLower.get(absLower) || path.relative(appRoot, d.file.fileName).replace(/\\/g, "/");
    const line = d.start != null ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 1;
    violations.push({
      rule: "TS_CHECKJS_ERROR",
      file: rel,
      line,
      message: `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
    });
  }

  const filteredViolations =
    cleanPrefixes.length > 0
      ? violations.filter((v) => cleanPrefixes.some((p) => v.file === p || v.file.startsWith(p)))
      : violations;

  if (canUseCleanStamp) {
    if (filteredViolations.length === 0 && stampHash) {
      writeJsonCacheAtomic(stampPath, { v: 1, appRoot, stampHash });
    } else {
      removeFileSafe(stampPath);
    }
  }

  return { checkedFiles: filesToReport, totalChecked: checkedFiles.length, violations: filteredViolations };
}

function resolveAppRoot() {
  if (fs.existsSync(path.join(process.cwd(), "supabase", "migrations"))) return canonicalizePath(process.cwd());
  const sub = path.join(process.cwd(), "pulse-management-system");
  if (fs.existsSync(path.join(sub, "supabase", "migrations"))) return canonicalizePath(sub);
  throw new Error("Run from pulse-management-system or pulse-ecosystem root.");
}

const isDirectCli = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).endsWith("checkJsTypeGuards.mjs")
);

if (isDirectCli) {
  const args = process.argv.slice(2);
  const checkAll = !args.includes("--opt-in-only");
  const dirArg = args.find((a) => a.startsWith("--dir="));
  const dirPrefixes = dirArg
    ? dirArg.slice("--dir=".length).split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const t0 = Date.now();
  const appRoot = resolveAppRoot();
  const res = runCheckJsTypeGuards(appRoot, { checkAll, dirPrefixes });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  if (res.violations.length > 0) {
    console.error(`CHECKJS TYPE GUARD FAILED (${res.violations.length} violation(s) across ${res.checkedFiles.length} file(s), ${elapsed}s):\n`);
    for (const v of res.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`CHECKJS TYPE GUARD PASSED: 0 violations across ${res.checkedFiles.length} file(s) (${elapsed}s).`);
}
