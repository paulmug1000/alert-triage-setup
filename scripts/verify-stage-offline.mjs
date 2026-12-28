/**
 * ============================================================================
 * PARALLEL OFFLINE STAGE-GATE RUNNER (scripts/verify-stage-offline.mjs)
 * ============================================================================
 * Runs all 4 mandatory offline stage-gate checks concurrently:
 *   1. check:static          (Static SQL schema, boundary & bundle guards)
 *   2. verify:audit:contracts (Track 5 UI-to-API payload/redaction contract sweep)
 *   3. test                  (Full reliability test suite via run-tests.mjs)
 *   4. lint                  (Next.js ESLint across all app directories)
 *
 * Sets PULSE_OFFLINE_GATE_DEDUPE=1 for the child test run so full-repo scans
 * already running in check:static and verify:audit:contracts are not repeated
 * 7x inside individual test files.
 * ============================================================================
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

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
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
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

function printSummarySnippet(result) {
  if (result.name === "lint" && result.code === 0) {
    console.log("\n[lint]");
    console.log("  ✔ No ESLint warnings or errors");
    return;
  }
  const combined = `${result.stdout}\n${result.stderr}`.trim();
  if (!combined) return;
  if (result.code !== 0) {
    console.log(`\n--- ${result.name} FAILED (exit ${result.code}) ---`);
    console.log(combined);
    return;
  }
  const lines = combined.split(/\r?\n/);
  const highlights = lines.filter((l) =>
    /^(?:STATIC STAGE GUARD|CHECKJS TYPE GUARD|UI files scanned:|Missing API routes:|ℹ files |ℹ tests |ℹ pass |ℹ fail |ℹ duration_ms |✔ No ESLint)/.test(
      l.trim()
    )
  );
  if (highlights.length > 0) {
    console.log(`\n[${result.name}]`);
    for (const h of highlights) console.log(`  ${h}`);
  }
}

async function main() {
  const appRoot = resolveAppRoot();
  const eslintBin = path.join(appRoot, "node_modules", "eslint", "bin", "eslint.js");
  if (!fs.existsSync(eslintBin)) {
    throw new Error(`Unable to locate ESLint CLI at ${eslintBin}`);
  }

  const wallStart = performance.now();
  const cpuCount = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : (os.cpus()?.length || 4);
  const testConcurrency = String(Math.min(12, Math.max(4, cpuCount - 4)));
  console.log("Running offline stage gate in parallel (check:static, check:types, verify:audit:contracts, test, lint)...\n");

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
    {
      name: "test",
      cmd: process.execPath,
      args: [path.join(appRoot, "scripts", "run-tests.mjs")],
      cwd: appRoot,
      env: {
        ...process.env,
        PULSE_OFFLINE_GATE_DEDUPE: "1",
        PULSE_TEST_CONCURRENCY: process.env.PULSE_TEST_CONCURRENCY || testConcurrency,
      },
    },
    {
      name: "lint",
      cmd: process.execPath,
      args: [
        eslintBin,
        "--cache",
        "--cache-location",
        path.join(appRoot, ".next", "cache", "eslint", ".eslintcache"),
        "--max-warnings",
        "0",
        "pages",
        "components",
        "hooks",
        "contexts",
        "services",
        "utils",
        "config",
        "scripts",
      ],
      cwd: appRoot,
    },
  ];

  const results = await Promise.all(tasks.map(runTask));
  const withBuild = process.argv.includes("--with-build");
  let anyFailed = results.some((r) => r.code !== 0);

  if (withBuild && !anyFailed) {
    const nextBin = path.join(appRoot, "node_modules", "next", "dist", "bin", "next");
    if (!fs.existsSync(nextBin)) {
      throw new Error(`Unable to locate Next.js CLI at ${nextBin}`);
    }
    const buildRes = await runTask({
      name: "next build",
      cmd: process.execPath,
      args: [nextBin, "build"],
      cwd: appRoot,
      env: process.env,
    });
    results.push(buildRes);
    anyFailed = buildRes.code !== 0;
  }

  const wallSec = (performance.now() - wallStart) / 1000;

  for (const res of results) {
    printSummarySnippet(res);
  }

  console.log("\n=== OFFLINE STAGE GATE SUMMARY ===");
  for (const res of results) {
    const tag = res.code === 0 ? "PASS" : `FAIL (exit ${res.code})`;
    console.log(`  ${res.name.padEnd(24)} ${tag.padEnd(16)} ${res.elapsedSec.toFixed(2)}s`);
  }
  console.log(`  ${"Total wall time".padEnd(24)} ${"".padEnd(16)} ${wallSec.toFixed(2)}s`);

  process.exit(anyFailed ? 1 : 0);
}

main();
