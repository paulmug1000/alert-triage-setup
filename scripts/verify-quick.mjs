/**
 * ============================================================================
 * FAST INCREMENTAL VERIFIER (scripts/verify-quick.mjs)
 * ============================================================================
 * Intermediate feedback loop (~5-8s) for small edits:
 *   1. check:static + verify:audit:contracts in parallel
 *   2. ESLint on modified/untracked files under pages/components/hooks/contexts/services/utils/config
 *   3. Targeted reliability tests (CLI args, or modified/untracked *.test.mjs)
 *
 * Note: Always run `npm run verify:stage:offline` before final handoff/cutover.
 *
 * Usage:
 *   npm run verify:quick
 *   npm run verify:quick -- tests/reliability/cat82-watchdog-forensic-invariants.test.mjs
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const LINT_ROOT_PREFIXES = ["pages/", "components/", "hooks/", "contexts/", "services/", "utils/", "config/"];
const LINT_EXT_RE = /\.(?:js|jsx|ts|tsx)$/i;

function resolveAppRoot() {
  if (fs.existsSync(path.join(process.cwd(), "scripts", "run-tests.mjs"))) {
    return process.cwd();
  }
  const sub = path.join(process.cwd(), "pulse-management-system");
  if (fs.existsSync(path.join(sub, "scripts", "run-tests.mjs"))) {
    return sub;
  }
  throw new Error("Run from pulse-management-system or pulse-ecosystem root.");
}

function getGitChangedAppPaths(appRoot) {
  const res = spawnSync("git", ["-C", appRoot, "status", "--porcelain", "-u"], {
    encoding: "utf8",
  });
  if (res.status !== 0 || !res.stdout) return [];

  const relPrefixRes = spawnSync("git", ["-C", appRoot, "rev-parse", "--show-prefix"], {
    encoding: "utf8",
  });
  const gitPrefix = relPrefixRes.status === 0 ? String(relPrefixRes.stdout || "").trim() : "";

  const files = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const statusCode = rawLine.slice(0, 2);
    if (statusCode.includes("D")) continue;
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ").pop().trim();
    }
    filePath = filePath.replace(/^"+|"+$/g, "").replace(/\\/g, "/");
    if (gitPrefix && filePath.startsWith(gitPrefix)) {
      filePath = filePath.slice(gitPrefix.length);
    }
    const abs = path.join(appRoot, filePath);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      files.push(filePath);
    }
  }
  return files;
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
  const targetTests =
    cliTests.length > 0
      ? cliTests
      : changedFiles.filter((rel) => rel.startsWith("tests/reliability/") && rel.endsWith(".test.mjs"));

  const wallStart = performance.now();
  const tasks = [
    {
      name: "check:static",
      cmd: process.execPath,
      args: [path.join(appRoot, "scripts", "check-stage-static-guards.mjs")],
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
    tasks.push({
      name: `eslint (${lintFiles.length} file${lintFiles.length === 1 ? "" : "s"})`,
      cmd: process.execPath,
      args: [
        eslintBin,
        "--cache",
        "--cache-location",
        path.join(appRoot, ".next", "cache", "eslint", ".quick_cache"),
        ...lintFiles,
      ],
      cwd: appRoot,
    });
  } else {
    console.log("SKIP  eslint (no modified app source files)");
  }

  if (targetTests.length > 0) {
    tasks.push({
      name: `test (${targetTests.length} file${targetTests.length === 1 ? "" : "s"})`,
      cmd: process.execPath,
      args: [path.join(appRoot, "scripts", "run-tests.mjs"), ...targetTests],
      cwd: appRoot,
      env: { ...process.env, PULSE_OFFLINE_GATE_DEDUPE: "1" },
    });
  } else {
    console.log("SKIP  test (no test args or modified *.test.mjs files)");
  }

  const results = await Promise.all(tasks.map(runTask));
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

main();
