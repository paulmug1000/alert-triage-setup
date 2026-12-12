/**
 * ============================================================================
 * SMART OFFLINE TEST RUNNER (scripts/run-tests.mjs)
 * ============================================================================
 * Preloads `tests/reliability/helpers/offline-harness.mjs` via `--import`,
 * orders test files largest-first (LPT scheduling) to minimize tail latency,
 * and scales `--test-concurrency` to available CPU cores.
 *
 * Usage:
 *   node scripts/run-tests.mjs
 *   node scripts/run-tests.mjs tests/reliability/cat14-*.test.mjs
 * ============================================================================
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function resolveAppRoot() {
  if (fs.existsSync(path.join(process.cwd(), "tests", "reliability"))) {
    return process.cwd();
  }
  const sub = path.join(process.cwd(), "pulse-management-system");
  if (fs.existsSync(path.join(sub, "tests", "reliability"))) {
    return sub;
  }
  throw new Error("Run from pulse-management-system or pulse-ecosystem root.");
}

function main() {
  const appRoot = resolveAppRoot();
  const rawArgs = process.argv.slice(2);
  const flags = [];
  const fileArgs = [];

  for (const arg of rawArgs) {
    if (arg === "--") continue;
    if (arg.startsWith("-")) flags.push(arg);
    else fileArgs.push(arg);
  }

  let testFiles = [];
  if (fileArgs.length > 0) {
    for (const f of fileArgs) {
      const fromCwd = path.resolve(process.cwd(), f);
      const fromApp = path.resolve(appRoot, f);
      const resolved = fs.existsSync(fromCwd) ? fromCwd : fromApp;
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        for (const ent of fs.readdirSync(resolved)) {
          if (ent.endsWith(".test.mjs")) testFiles.push(path.join(resolved, ent));
        }
      } else {
        testFiles.push(resolved);
      }
    }
  } else {
    const relDir = path.join(appRoot, "tests", "reliability");
    testFiles = fs
      .readdirSync(relDir)
      .filter((f) => f.endsWith(".test.mjs"))
      .map((f) => path.join(relDir, f));
  }

  if (testFiles.length === 0) {
    console.error("No test files found.");
    process.exit(1);
  }

  // Sort largest files first (Longest Processing Time first) so multi-second
  // suites start immediately at t=0 rather than forming a late straggler tail.
  testFiles.sort((a, b) => {
    const sizeA = fs.existsSync(a) ? fs.statSync(a).size : 0;
    const sizeB = fs.existsSync(b) ? fs.statSync(b).size : 0;
    return sizeB - sizeA || a.localeCompare(b);
  });

  const cpuCount = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : (os.cpus()?.length || 4);
  const envConcurrency = Number(process.env.PULSE_TEST_CONCURRENCY);
  const defaultConcurrency = Math.min(10, Math.max(4, cpuCount - 4));
  const concurrency = Math.min(
    testFiles.length,
    Number.isFinite(envConcurrency) && envConcurrency > 0 ? Math.floor(envConcurrency) : defaultConcurrency
  );

  const hasConcurrencyFlag = flags.some((f) => f.startsWith("--test-concurrency"));
  const hasTimeoutFlag = flags.some((f) => f.startsWith("--test-timeout"));

  const harnessUrl = pathToFileURL(
    path.join(appRoot, "tests", "reliability", "helpers", "offline-harness.mjs")
  ).href;

  const nodeArgs = [
    "--import",
    harnessUrl,
    "--test",
    ...(hasConcurrencyFlag ? [] : [`--test-concurrency=${concurrency}`]),
    ...(hasTimeoutFlag ? [] : ["--test-timeout=60000"]),
    ...flags,
    ...testFiles,
  ];

  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: appRoot,
    stdio: "inherit",
    env: process.env,
  });

  if (res.error) {
    console.error(res.error);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

main();
