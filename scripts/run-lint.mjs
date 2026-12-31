/**
 * ============================================================================
 * CANONICAL ESLINT RUNNER WITH V8 COMPILE CACHE (scripts/run-lint.mjs)
 * ============================================================================
 * Always runs ESLint from the realpath-canonical app root (avoiding Windows
 * `c:\` vs `C:\` `.eslintcache` misses) and enables `NODE_COMPILE_CACHE` so
 * warm lint runs complete in ~2s instead of ~8.5s+.
 *
 * Usage:
 *   npm run lint
 *   node scripts/run-lint.mjs --max-warnings 0 pages/index.jsx
 * ============================================================================
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveCanonicalAppRoot } from "./lib/verificationCacheUtils.mjs";

const DEFAULT_LINT_DIRS = [
  "pages",
  "components",
  "hooks",
  "contexts",
  "services",
  "utils",
  "config",
  "scripts",
];

function computeLintConfigHash(appRoot) {
  const hash = crypto.createHash("sha256");
  const candidates = [
    "eslint.config.mjs",
    "eslint.config.js",
    "eslint.config.cjs",
    ".eslintrc",
    ".eslintrc.json",
    ".eslintrc.js",
    ".eslintrc.cjs",
    ".eslintrc.yml",
    ".eslintrc.yaml",
    "package.json",
  ];
  for (const rel of candidates) {
    const fp = path.join(appRoot, rel);
    if (!fs.existsSync(fp)) continue;
    try {
      hash.update(`${rel}\n`);
      hash.update(fs.readFileSync(fp));
      hash.update("\n");
    } catch {
      // Non-fatal if a config file cannot be read
    }
  }
  return hash.digest("hex").slice(0, 12);
}

function main() {
  const appRoot = resolveCanonicalAppRoot(["package.json"]);
  const eslintBin = path.join(appRoot, "node_modules", "eslint", "bin", "eslint.js");
  if (!fs.existsSync(eslintBin)) {
    console.error(`Unable to locate ESLint CLI at ${eslintBin}`);
    process.exit(1);
  }

  const compileCacheDir = path.join(appRoot, ".next", "cache", "node-compile-cache");
  try {
    fs.mkdirSync(compileCacheDir, { recursive: true });
  } catch {
    // Non-fatal if cache directory is read-only
  }

  const configHash = computeLintConfigHash(appRoot);
  const forwardedArgs = process.argv.slice(2);
  const eslintArgs =
    forwardedArgs.length > 0
      ? forwardedArgs
      : [
          "--cache",
          "--cache-location",
          path.join(appRoot, ".next", "cache", "eslint", `.eslintcache-${configHash}`),
          "--max-warnings",
          "0",
          ...DEFAULT_LINT_DIRS,
        ];

  const res = spawnSync(process.execPath, [eslintBin, ...eslintArgs], {
    cwd: appRoot,
    env: {
      ...process.env,
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCacheDir,
    },
    stdio: "inherit",
  });

  if (res.error) {
    console.error(res.error);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

main();
