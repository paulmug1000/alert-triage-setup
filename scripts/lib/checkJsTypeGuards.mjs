/**
 * ============================================================================
 * PULSE STAGE-GATE: INCREMENTAL `// @ts-check` TYPE GUARD
 * ============================================================================
 * Runs TypeScript type-checking (`checkJs`) strictly on opted-in `// @ts-check`
 * modules plus `types/*.d.ts` (including migration-derived `database.gen.d.ts`
 * and core cross-service `pulse-domain.d.ts`).
 *
 * Uses `maxNodeModuleJsDepth: 0` and ambient shims for `googleapis` /
 * `@supabase/supabase-js` so full runs stay fast (~2-3s cold, <1s incremental)
 * without requiring `@types/node` or `@types/react` or a root `tsconfig.json`.
 *
 * Usage:
 *   npm run check:types
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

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

const DEFAULT_SCAN_DIRS = ["services", "utils", "pages", "components", "hooks"];
const SCAN_EXTS = new Set([".js", ".jsx", ".mjs"]);

function hasTsCheckDirective(absPath) {
  try {
    const src = fs.readFileSync(absPath, "utf8");
    const firstLines = src.split(/\r?\n/, 5);
    return firstLines.some((line) => /^\s*\/\/\s*@ts-check\b/.test(line));
  } catch {
    return false;
  }
}

function discoverTsCheckFiles(appRoot, dirs = DEFAULT_SCAN_DIRS) {
  const out = [];
  const walk = (relDir) => {
    const absDir = path.join(appRoot, relDir);
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name.startsWith(".") || ent.name === "tests") continue;
      const rel = path.posix.join(relDir, ent.name);
      const abs = path.join(appRoot, rel);
      if (ent.isDirectory()) walk(rel);
      else if (SCAN_EXTS.has(path.extname(ent.name)) && hasTsCheckDirective(abs)) {
        out.push(rel);
      }
    }
  };
  for (const d of dirs) walk(d);
  return out;
}

export function runCheckJsTypeGuards(
  appRoot,
  { extraFiles = [], enforceBaseline = true, useIncremental = true } = {}
) {
  const violations = [];
  const discovered = new Set([...discoverTsCheckFiles(appRoot), ...extraFiles.map((f) => f.replace(/\\/g, "/"))]);

  if (enforceBaseline) {
    for (const rel of CHECKJS_ENFORCED_FILES) {
      const abs = path.join(appRoot, rel);
      if (!fs.existsSync(abs) || !hasTsCheckDirective(abs)) {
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

  const typesDir = path.join(appRoot, "types");
  const dtsFiles = [
    path.join(typesDir, "ambient-node-and-shims.d.ts"),
    path.join(typesDir, "database.gen.d.ts"),
    path.join(typesDir, "pulse-domain.d.ts"),
  ].filter((p) => fs.existsSync(p));

  const rootAbsFiles = [...dtsFiles, ...checkedFiles.map((rel) => path.join(appRoot, rel))];
  const shimPath = path.join(typesDir, "ambient-node-and-shims.d.ts");
  const tsBuildInfoFile = path.join(appRoot, ".next", "cache", "checkjs.tsbuildinfo");

  /** @type {ts.CompilerOptions} */
  const compilerOptions = {
    allowJs: true,
    checkJs: false,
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

  const innerProgram = useIncremental ? program.getProgram() : program;

  for (const rel of checkedFiles) {
    const abs = path.join(appRoot, rel);
    const sf = innerProgram.getSourceFile(abs);
    if (!sf) continue;
    const diags = [
      ...innerProgram.getSyntacticDiagnostics(sf),
      ...innerProgram.getSemanticDiagnostics(sf),
    ];
    for (const d of diags) {
      const line =
        d.file && d.start != null
          ? d.file.getLineAndCharacterOfPosition(d.start).line + 1
          : 1;
      violations.push({
        rule: "TS_CHECKJS_ERROR",
        file: rel,
        line,
        message: `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
      });
    }
  }

  if (useIncremental && typeof program.emit === "function") {
    program.emit();
  }

  return { checkedFiles, violations };
}

function resolveAppRoot() {
  if (fs.existsSync(path.join(process.cwd(), "supabase", "migrations"))) return process.cwd();
  const sub = path.join(process.cwd(), "pulse-management-system");
  if (fs.existsSync(path.join(sub, "supabase", "migrations"))) return sub;
  throw new Error("Run from pulse-management-system or pulse-ecosystem root.");
}

const isDirectCli = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).endsWith("checkJsTypeGuards.mjs")
);

if (isDirectCli) {
  const t0 = Date.now();
  const appRoot = resolveAppRoot();
  const res = runCheckJsTypeGuards(appRoot);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  if (res.violations.length > 0) {
    console.error(`CHECKJS TYPE GUARD FAILED (${res.violations.length} violation(s) across ${res.checkedFiles.length} file(s), ${elapsed}s):\n`);
    for (const v of res.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`CHECKJS TYPE GUARD PASSED: 0 violations across ${res.checkedFiles.length} @ts-check file(s) (${elapsed}s).`);
}
