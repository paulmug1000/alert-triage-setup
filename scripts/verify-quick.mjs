/**
 * ============================================================================
 * FAST INCREMENTAL VERIFIER (scripts/verify-quick.mjs)
 * ============================================================================
 * Intermediate feedback loop (~8-15s warm) for small edits:
 *   1. check:static (--skip-types), check:types, verify:audit:contracts in parallel
 *   2. ESLint (--max-warnings 0) on modified/untracked files (or HEAD~1..HEAD)
 *   3. Targeted reliability tests (CLI args, directly modified tests, or
 *      reverse-dependency-selected tests for modified app/script/SQL files)
 *
 * Note: Always run `npm run verify:stage:offline` before final handoff/cutover.
 *
 * Usage:
 *   npm run verify:quick
 *   npm run verify:quick -- tests/reliability/cat82-watchdog-forensic-invariants.test.mjs
 * ============================================================================
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { SPLIT_MODULE_FAMILIES } from "../tests/reliability/helpers/readSplitSource.mjs";
import { resolveCanonicalAppRoot, computeFilesFingerprint } from "./lib/verificationCacheUtils.mjs";

const LINT_ROOT_PREFIXES = ["pages/", "components/", "hooks/", "contexts/", "services/", "utils/", "config/", "scripts/", "tests/"];
const LINT_EXT_RE = /\.(?:js|jsx|mjs|ts|tsx)$/i;
const DEP_GRAPH_SCAN_DIRS = [
  "services",
  "utils",
  "pages",
  "components",
  "hooks",
  "contexts",
  "config",
  "scripts",
  "tests/reliability",
  "supabase/migrations",
];
const CODE_EXT_RE = /\.(?:js|jsx|mjs)$/i;
const REL_IMPORT_RE =
  /(?:\bfrom\s+["'](\.[^"']+)["']|\bimport\s*(?:\(\s*)?["'](\.[^"']+)["']|\brequire\s*\(\s*["'](\.[^"']+)["']\s*\))/g;
const LITERAL_REPO_PATH_RE =
  /["'`]((?:services|components|pages|utils|hooks|contexts|config|scripts|supabase\/migrations)\/[A-Za-z0-9_./-]+\.(?:js|jsx|mjs|sql))["'`]/g;

function resolveAppRoot() {
  return resolveCanonicalAppRoot(["scripts", "run-tests.mjs"]);
}

function walkRepoFiles(appRoot, relDir, out) {
  const absDir = path.join(appRoot, relDir);
  if (!fs.existsSync(absDir)) return;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".next" || ent.name.startsWith(".")) continue;
    const rel = path.posix.join(relDir.replace(/\\/g, "/"), ent.name);
    if (ent.isDirectory()) {
      walkRepoFiles(appRoot, rel, out);
    } else if (CODE_EXT_RE.test(ent.name) || ent.name.endsWith(".sql")) {
      out.push(rel);
    }
  }
}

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

function computeDepGraphFingerprint(appRoot, relFiles) {
  return computeFilesFingerprint(appRoot, relFiles, ["test-dep-graph-v2"]);
}

/**
 * Resolve a relative import specifier to a repo-relative path inside `fileSet`.
 * @param {string} fromRel
 * @param {string} spec
 * @param {Set<string>} fileSet
 * @returns {string | null}
 */
function resolveRelativeRel(fromRel, spec, fileSet) {
  const baseDir = path.posix.dirname(fromRel);
  const raw = path.posix.normalize(path.posix.join(baseDir, spec));
  const candidates = [
    raw,
    `${raw}.js`,
    `${raw}.jsx`,
    `${raw}.mjs`,
    `${raw}/index.js`,
    `${raw}/index.jsx`,
    `${raw}/index.mjs`,
  ];
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

/**
 * Build or load cached reverse-dependency index connecting app/script/SQL files
 * to `tests/reliability/*.test.mjs`.
 * @param {string} appRoot
 */
function loadOrBuildTestDepGraph(appRoot) {
  /** @type {string[]} */
  const allFiles = [];
  for (const d of DEP_GRAPH_SCAN_DIRS) {
    walkRepoFiles(appRoot, d, allFiles);
  }
  allFiles.sort();

  const fingerprint = computeDepGraphFingerprint(appRoot, allFiles);
  const cachePath = path.join(appRoot, ".next", "cache", "test-dep-graph.json");
  if (fingerprint) {
    try {
      if (fs.existsSync(cachePath)) {
        const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        if (parsed && parsed.v === 1 && parsed.fingerprint === fingerprint) {
          return parsed;
        }
      }
    } catch {
      // fall through to rebuild
    }
  }

  const fileSet = new Set(allFiles);
  /** @type {Record<string, string[]>} */
  const reverseImporters = {};
  /** @type {Record<string, string[]>} */
  const testDirectTargets = {};
  /** @type {string[]} */
  const schemaTests = [];
  const allTestFiles = [];

  const addEdge = (targetRel, importerRel) => {
    if (!targetRel || !importerRel || targetRel === importerRel) return;
    let list = reverseImporters[targetRel];
    if (!list) {
      list = [];
      reverseImporters[targetRel] = list;
    }
    if (!list.includes(importerRel)) list.push(importerRel);
  };

  for (const rel of allFiles) {
    if (!CODE_EXT_RE.test(rel)) continue;
    let src = "";
    try {
      src = fs.readFileSync(path.join(appRoot, rel), "utf8");
    } catch {
      continue;
    }

    const isTestFile = rel.startsWith("tests/reliability/") && rel.endsWith(".test.mjs");
    if (isTestFile) {
      allTestFiles.push(rel);
      /** @type {Set<string>} */
      const targets = new Set();
      REL_IMPORT_RE.lastIndex = 0;
      let m;
      while ((m = REL_IMPORT_RE.exec(src)) !== null) {
        const spec = m[1] || m[2] || m[3];
        if (!spec) continue;
        const resolved = resolveRelativeRel(rel, spec, fileSet);
        if (resolved && !resolved.startsWith("tests/reliability/")) {
          targets.add(resolved);
        }
      }
      LITERAL_REPO_PATH_RE.lastIndex = 0;
      while ((m = LITERAL_REPO_PATH_RE.exec(src)) !== null) {
        const lit = m[1];
        if (fileSet.has(lit)) {
          targets.add(lit);
        }
      }
      testDirectTargets[rel] = [...targets];
      if (
        src.includes("strictSchema") ||
        src.includes("parseSupabaseMigrationsSchema") ||
        src.includes("database.gen.d.ts")
      ) {
        schemaTests.push(rel);
      }
    } else if (!rel.startsWith("tests/")) {
      REL_IMPORT_RE.lastIndex = 0;
      let m;
      while ((m = REL_IMPORT_RE.exec(src)) !== null) {
        const spec = m[1] || m[2] || m[3];
        if (!spec) continue;
        const resolved = resolveRelativeRel(rel, spec, fileSet);
        if (resolved) addEdge(resolved, rel);
      }
    }
  }

  /** @type {Record<string, string[]>} */
  const splitChildToParents = {};
  for (const [parentRel, members] of Object.entries(SPLIT_MODULE_FAMILIES)) {
    for (const memberRel of members) {
      if (memberRel === parentRel) continue;
      if (!splitChildToParents[memberRel]) splitChildToParents[memberRel] = [];
      if (!splitChildToParents[memberRel].includes(parentRel)) {
        splitChildToParents[memberRel].push(parentRel);
      }
    }
  }

  const graph = {
    v: 1,
    fingerprint,
    reverseImporters,
    testDirectTargets,
    splitChildToParents,
    schemaTests,
    allTestFiles,
  };

  if (fingerprint) {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const tmp = `${cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(graph), "utf8");
      try {
        fs.renameSync(tmp, cachePath);
      } catch {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore cleanup
        }
      }
    } catch {
      // ignore read-only fs
    }
  }

  return graph;
}

/**
 * Determine affected `tests/reliability/*.test.mjs` files for a list of changed paths.
 * Always keeps directly modified test files; caps auto-selected indirect tests to `maxAutoTests`.
 * @param {string} appRoot
 * @param {string[]} changedRelPaths
 * @param {{ maxAutoTests?: number }} [options]
 * @returns {{ tests: string[], directTests: string[], autoSelectedCount: number, capped: boolean, totalAutoMatches: number }}
 */
export function resolveAffectedReliabilityTests(appRoot, changedRelPaths, { maxAutoTests = 20 } = {}) {
  const normalized = (Array.isArray(changedRelPaths) ? changedRelPaths : [])
    .map((p) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter(Boolean);

  if (normalized.length === 0) {
    return { tests: [], directTests: [], autoSelectedCount: 0, capped: false, totalAutoMatches: 0 };
  }

  const directTestsSet = new Set(
    normalized.filter((rel) => rel.startsWith("tests/reliability/") && rel.endsWith(".test.mjs"))
  );

  const nonTestChanges = normalized.filter((rel) => !rel.startsWith("tests/reliability/"));
  if (nonTestChanges.length === 0) {
    const directTests = [...directTestsSet].sort();
    return { tests: directTests, directTests, autoSelectedCount: 0, capped: false, totalAutoMatches: 0 };
  }

  const graph = loadOrBuildTestDepGraph(appRoot);
  /** @type {Map<string, number>} */
  const reachedDepth = new Map();
  /** @type {Array<{ rel: string, depth: number }>} */
  const queue = [];
  let qIdx = 0;

  const enqueue = (rel, depth) => {
    if (!rel) return;
    const prev = reachedDepth.get(rel);
    if (prev !== undefined && prev <= depth) return;
    reachedDepth.set(rel, depth);
    queue.push({ rel, depth });
  };

  let sqlOrTypesChanged = false;
  for (const rel of nonTestChanges) {
    enqueue(rel, 0);
    if (rel.startsWith("supabase/migrations/") || rel === "types/database.gen.d.ts") {
      sqlOrTypesChanged = true;
    }
    const splitParents = graph.splitChildToParents[rel];
    if (Array.isArray(splitParents)) {
      for (const parentRel of splitParents) enqueue(parentRel, 0);
    }
  }

  // BFS up the reverse-import graph (bounded to 4 hops to avoid dragging in the entire repo via helpers.js)
  const MAX_HOPS = 4;
  while (qIdx < queue.length) {
    const { rel, depth } = queue[qIdx++];
    if (depth >= MAX_HOPS) continue;
    const importers = graph.reverseImporters[rel];
    if (Array.isArray(importers)) {
      for (const imp of importers) {
        enqueue(imp, depth + 1);
      }
    }
    const splitParents = graph.splitChildToParents[rel];
    if (Array.isArray(splitParents)) {
      for (const parentRel of splitParents) {
        enqueue(parentRel, depth);
      }
    }
  }

  /** @type {Map<string, number>} */
  const candidateDepth = new Map();
  const markCandidate = (testRel, depth) => {
    if (directTestsSet.has(testRel)) return;
    const prev = candidateDepth.get(testRel);
    if (prev === undefined || depth < prev) {
      candidateDepth.set(testRel, depth);
    }
  };

  for (const [testRel, targets] of Object.entries(graph.testDirectTargets)) {
    for (const targetRel of targets) {
      const d = reachedDepth.get(targetRel);
      if (d !== undefined) {
        markCandidate(testRel, d + 1);
      }
    }
  }

  if (sqlOrTypesChanged) {
    const dbTypesTest = "tests/reliability/cat205-checkjs-and-generated-db-types.test.mjs";
    if (graph.allTestFiles.includes(dbTypesTest)) {
      markCandidate(dbTypesTest, 1);
    }
    for (const st of graph.schemaTests) {
      markCandidate(st, 2);
    }
  }

  const sortedAuto = [...candidateDepth.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([t]) => t);
  const capped = sortedAuto.length > maxAutoTests;
  const selectedAuto = capped ? sortedAuto.slice(0, maxAutoTests) : sortedAuto;
  const directTests = [...directTestsSet].sort();

  return {
    tests: [...directTests, ...selectedAuto],
    directTests,
    autoSelectedCount: selectedAuto.length,
    capped,
    totalAutoMatches: sortedAuto.length,
  };
}

function getGitChangedAppPaths(appRoot) {
  const relPrefixRes = spawnSync("git", ["-C", appRoot, "rev-parse", "--show-prefix"], {
    encoding: "utf8",
  });
  const gitPrefix = relPrefixRes.status === 0 ? String(relPrefixRes.stdout || "").trim() : "";

  const normalizeGitFile = (rawPath) => {
    let filePath = String(rawPath || "").trim().replace(/^"+|"+$/g, "").replace(/\\/g, "/");
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ").pop().trim();
    }
    if (gitPrefix && filePath.startsWith(gitPrefix)) {
      filePath = filePath.slice(gitPrefix.length);
    }
    const abs = path.join(appRoot, filePath);
    if (filePath && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return filePath;
    }
    return null;
  };

  const res = spawnSync("git", ["-C", appRoot, "status", "--porcelain", "-u"], {
    encoding: "utf8",
  });
  const files = [];
  if (res.status === 0 && res.stdout) {
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      if (!rawLine || rawLine.length < 4) continue;
      const statusCode = rawLine.slice(0, 2);
      if (statusCode.includes("D")) continue;
      const norm = normalizeGitFile(rawLine.slice(3));
      if (norm) files.push(norm);
    }
  }

  // Fallback for clean working trees right after a local commit
  if (files.length === 0) {
    const diffRes = spawnSync("git", ["-C", appRoot, "diff", "--name-only", "HEAD~1..HEAD"], {
      encoding: "utf8",
    });
    if (diffRes.status === 0 && diffRes.stdout) {
      for (const rawLine of diffRes.stdout.split(/\r?\n/)) {
        const norm = normalizeGitFile(rawLine);
        if (norm) files.push(norm);
      }
    }
  }

  return [...new Set(files)];
}

function runTask({ name, cmd, args, cwd, env }) {
  return new Promise((resolve) => {
    const start = performance.now();
    const child = spawn(cmd, args, {
      cwd,
      env: env || process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      const elapsedSec = (performance.now() - start) / 1000;
      console.log(`FAIL  ${name} (${elapsedSec.toFixed(2)}s)`);
      resolve({ name, code: 1, elapsedSec, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on("close", (code) => {
      const elapsedSec = (performance.now() - start) / 1000;
      const status = code === 0 ? "PASS" : "FAIL";
      console.log(`${status}  ${name} (${elapsedSec.toFixed(2)}s)`);
      resolve({ name, code: code ?? 1, elapsedSec, stdout, stderr });
    });
  });
}

async function main() {
  const appRoot = resolveAppRoot();
  const rawArgs = process.argv.slice(2);
  const cliTests = [];
  for (const arg of rawArgs) {
    if (arg === "--" || arg.startsWith("-")) continue;
    cliTests.push(arg);
  }

  const changedFiles = getGitChangedAppPaths(appRoot);
  const lintFiles = changedFiles.filter(
    (rel) => LINT_ROOT_PREFIXES.some((p) => rel.startsWith(p)) && LINT_EXT_RE.test(rel)
  );

  let targetTests = [];
  if (cliTests.length > 0) {
    targetTests = cliTests;
  } else {
    const depRes = resolveAffectedReliabilityTests(appRoot, changedFiles);
    targetTests = depRes.tests;
    if (depRes.capped) {
      console.log(
        `INFO  test selector capped indirect tests at ${depRes.autoSelectedCount}/${depRes.totalAutoMatches} (direct: ${depRes.directTests.length})`
      );
    }
  }

  const wallStart = performance.now();
  const tasks = [
    {
      name: "check:static",
      cmd: process.execPath,
      args: [path.join(appRoot, "scripts", "check-stage-static-guards.mjs"), "--skip-types"],
      cwd: appRoot,
    },
    {
      name: "check:types",
      cmd: process.execPath,
      args: [path.join(appRoot, "scripts", "lib", "checkJsTypeGuards.mjs")],
      cwd: appRoot,
    },
    {
      name: "verify:audit:contracts",
      cmd: process.execPath,
      args: [path.join(appRoot, "scripts", "audit-track5-ui-api-contracts.mjs")],
      cwd: appRoot,
    },
  ];

  const eslintBin = path.join(appRoot, "node_modules", "eslint", "bin", "eslint.js");
  if (lintFiles.length > 0 && fs.existsSync(eslintBin)) {
    const compileCacheDir = path.join(appRoot, ".next", "cache", "node-compile-cache");
    try {
      fs.mkdirSync(compileCacheDir, { recursive: true });
    } catch {
      // non-fatal
    }
    const configHash = computeLintConfigHash(appRoot);
    tasks.push({
      name: `eslint (${lintFiles.length} file${lintFiles.length === 1 ? "" : "s"})`,
      cmd: process.execPath,
      args: [
        eslintBin,
        "--cache",
        "--cache-location",
        path.join(appRoot, ".next", "cache", "eslint", `.quick_cache-${configHash}`),
        "--max-warnings",
        "0",
        ...lintFiles,
      ],
      cwd: appRoot,
      env: {
        ...process.env,
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCacheDir,
      },
    });
  } else {
    console.log("SKIP  eslint (no modified app source files)");
  }

  const testTask =
    targetTests.length > 0
      ? {
          name: `test (${targetTests.length} file${targetTests.length === 1 ? "" : "s"})`,
          cmd: process.execPath,
          args: [path.join(appRoot, "scripts", "run-tests.mjs"), ...targetTests],
          cwd: appRoot,
          env: { ...process.env, PULSE_OFFLINE_GATE_DEDUPE: "1" },
        }
      : null;

  let results;
  if (testTask && targetTests.length <= 4) {
    tasks.push(testTask);
    results = await Promise.all(tasks.map(runTask));
  } else {
    results = await Promise.all(tasks.map(runTask));
    if (testTask) {
      results.push(await runTask(testTask));
    } else {
      console.log("SKIP  test (no test args or affected *.test.mjs files)");
    }
  }
  const wallSec = (performance.now() - wallStart) / 1000;

  for (const res of results) {
    if (res.code !== 0) {
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      console.log(`\n--- ${res.name} FAILED (exit ${res.code}) ---`);
      console.log(combined);
    }
  }

  console.log(`\n=== QUICK VERIFY SUMMARY (${wallSec.toFixed(2)}s) ===`);
  for (const res of results) {
    const tag = res.code === 0 ? "PASS" : `FAIL (exit ${res.code})`;
    console.log(`  ${res.name.padEnd(28)} ${tag.padEnd(16)} ${res.elapsedSec.toFixed(2)}s`);
  }
  console.log('\nNote: Run "npm run verify:stage:offline" before final handoff or stage sign-off.');

  process.exit(results.some((r) => r.code !== 0) ? 1 : 0);
}

const isDirectCli = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).endsWith("verify-quick.mjs")
);
if (isDirectCli) {
  main();
}
