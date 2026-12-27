/**
 * ============================================================================
 * SMART OFFLINE TEST RUNNER (scripts/run-tests.mjs)
 * ============================================================================
 * Preloads `tests/reliability/helpers/offline-harness.mjs` via `--import`,
 * orders test files largest-first (LPT scheduling) to minimize tail latency,
 * and runs each test file in its own isolated Node process using
 * `--test-isolation=none` inside a bounded worker pool (avoiding Node v24's
 * parent/child `#processRawBuffer` IPC deserialization bug on Windows).
 *
 * Usage:
 *   node scripts/run-tests.mjs
 *   node scripts/run-tests.mjs tests/reliability/cat14-*.test.mjs
 * ============================================================================
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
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

function parseFooterCounts(stdout) {
  const counts = { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0 };
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    const m = trimmed.match(/^ℹ\s+(tests|pass|fail|skipped|cancelled)\s+(\d+)$/);
    if (m) {
      counts[m[1]] = Number(m[2]) || 0;
    }
  }
  return counts;
}

function runSingleFileWorker({ testFile, appRoot, harnessUrl, flags, hasIsolationFlag, hasTimeoutFlag, fileTimeoutMs }) {
  return new Promise((resolve) => {
    const relPath = path.relative(appRoot, testFile).replace(/\\/g, "/");
    if (!fs.existsSync(testFile)) {
      resolve({
        testFile,
        relPath,
        code: 1,
        timedOut: false,
        elapsedMs: 0,
        stdout: "",
        stderr: `Missing test file: ${testFile}`,
        counts: { tests: 0, pass: 0, fail: 1, skipped: 0, cancelled: 0 },
      });
      return;
    }

    const nodeArgs = [
      "--import",
      harnessUrl,
      "--test",
      ...(hasIsolationFlag ? [] : ["--test-isolation=none"]),
      ...(hasTimeoutFlag ? [] : ["--test-timeout=60000"]),
      ...flags,
      testFile,
    ];

    const start = performance.now();
    const child = spawn(process.execPath, nodeArgs, {
      cwd: appRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });

    const watchdog = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }, fileTimeoutMs);
    if (typeof /** @type {any} */ (watchdog).unref === "function") /** @type {any} */ (watchdog).unref();

    child.on("error", (err) => {
      clearTimeout(watchdog);
      const elapsedMs = performance.now() - start;
      resolve({
        testFile,
        relPath,
        code: 1,
        timedOut,
        elapsedMs,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        counts: { tests: 0, pass: 0, fail: 1, skipped: 0, cancelled: 0 },
      });
    });

    child.on("close", (code) => {
      clearTimeout(watchdog);
      const elapsedMs = performance.now() - start;
      const counts = parseFooterCounts(stdout);
      const exitCode = timedOut ? 124 : (code ?? 1);
      if (exitCode !== 0 && counts.fail === 0) {
        counts.fail = 1;
      }
      resolve({
        testFile,
        relPath,
        code: exitCode,
        timedOut,
        elapsedMs,
        stdout,
        stderr,
        counts,
      });
    });
  });
}

async function main() {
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

  // Sort by historical duration (LPT scheduling) falling back to file byte size
  // so genuinely slow compute suites start immediately at t=0.
  const timingsPath = path.join(appRoot, ".next", "cache", "test-timings.json");
  /** @type {Record<string, number>} */
  let cachedTimings = {};
  try {
    if (fs.existsSync(timingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(timingsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cachedTimings = parsed;
      }
    }
  } catch {
    cachedTimings = {};
  }
  const getRel = (absPath) => path.relative(appRoot, absPath).replace(/\\/g, "/");
  const getWeight = (absPath) => {
    const rel = getRel(absPath);
    const known = cachedTimings[rel];
    if (typeof known === "number" && Number.isFinite(known) && known > 0) return known;
    const size = fs.existsSync(absPath) ? fs.statSync(absPath).size : 0;
    return size * 0.15;
  };
  testFiles.sort((a, b) => getWeight(b) - getWeight(a) || a.localeCompare(b));

  const hasIsolationFlag = flags.some((f) => f.startsWith("--test-isolation"));
  const hasTimeoutFlag = flags.some((f) => f.startsWith("--test-timeout"));
  const hasConcurrencyFlag = flags.find((f) => f.startsWith("--test-concurrency="));
  const workerFlags = flags.filter((f) => !f.startsWith("--test-concurrency"));

  const harnessUrl = pathToFileURL(
    path.join(appRoot, "tests", "reliability", "helpers", "offline-harness.mjs")
  ).href;

  // Single-file fast path: stream full live output directly
  if (testFiles.length === 1) {
    const nodeArgs = [
      "--import",
      harnessUrl,
      "--test",
      ...(hasIsolationFlag ? [] : ["--test-isolation=none"]),
      ...(hasTimeoutFlag ? [] : ["--test-timeout=60000"]),
      ...workerFlags,
      testFiles[0],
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

  const cpuCount = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : (os.cpus()?.length || 4);
  const cliConcurrency = hasConcurrencyFlag ? Number(hasConcurrencyFlag.split("=")[1]) : NaN;
  const envConcurrency = Number(process.env.PULSE_TEST_CONCURRENCY);
  const defaultConcurrency = Math.min(14, Math.max(4, cpuCount - 2));
  const requestedConcurrency =
    Number.isFinite(cliConcurrency) && cliConcurrency > 0
      ? Math.floor(cliConcurrency)
      : Number.isFinite(envConcurrency) && envConcurrency > 0
        ? Math.floor(envConcurrency)
        : defaultConcurrency;
  const concurrency = Math.min(testFiles.length, requestedConcurrency);
  const fileTimeoutMs = Number(process.env.PULSE_TEST_FILE_TIMEOUT_MS) || 180_000;

  const wallStart = performance.now();
  const results = new Array(testFiles.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= testFiles.length) break;
      results[idx] = await runSingleFileWorker({
        testFile: testFiles[idx],
        appRoot,
        harnessUrl,
        flags: workerFlags,
        hasIsolationFlag,
        hasTimeoutFlag,
        fileTimeoutMs,
      });
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const wallMs = performance.now() - wallStart;

  if (results.length >= 2) {
    try {
      /** @type {Record<string, number>} */
      const nextTimings = { ...cachedTimings };
      for (const r of results) {
        if (r && r.relPath && Number.isFinite(r.elapsedMs)) {
          nextTimings[r.relPath] = Math.round(r.elapsedMs);
        }
      }
      fs.mkdirSync(path.dirname(timingsPath), { recursive: true });
      const tmpTimings = `${timingsPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpTimings, JSON.stringify(nextTimings), "utf8");
      try {
        fs.renameSync(tmpTimings, timingsPath);
      } catch {
        try {
          fs.unlinkSync(tmpTimings);
        } catch {
          // ignore cleanup failure
        }
      }
    } catch {
      // Non-fatal cache write failure
    }
  }

  let filesPassed = 0;
  let filesFailed = 0;
  let totalTests = 0;
  let totalPass = 0;
  let totalFail = 0;
  let totalSkipped = 0;
  let totalCancelled = 0;

  for (const r of results) {
    if (r.code === 0) filesPassed++;
    else filesFailed++;
    totalTests += r.counts.tests;
    totalPass += r.counts.pass;
    totalFail += r.counts.fail;
    totalSkipped += r.counts.skipped;
    totalCancelled += r.counts.cancelled;
  }

  for (const r of results) {
    if (r.code === 0) continue;
    const reason = r.timedOut ? `TIMEOUT after ${Math.round(fileTimeoutMs / 1000)}s` : `exit ${r.code}`;
    console.log(`\nFAIL ${r.relPath} (${reason}, ${(r.elapsedMs / 1000).toFixed(2)}s)`);
    const combined = `${r.stdout}\n${r.stderr}`.trim();
    if (combined) console.log(combined);
  }

  const slowest = [...results].sort((a, b) => b.elapsedMs - a.elapsedMs).slice(0, 5);
  console.log("\nSlowest files:");
  for (const r of slowest) {
    console.log(`  ${(r.elapsedMs / 1000).toFixed(2)}s  ${r.relPath}`);
  }

  console.log(`ℹ files ${results.length} (passed ${filesPassed}, failed ${filesFailed})`);
  console.log(`ℹ tests ${totalTests}`);
  console.log(`ℹ pass ${totalPass}`);
  console.log(`ℹ fail ${totalFail}`);
  console.log(`ℹ skipped ${totalSkipped}`);
  console.log(`ℹ cancelled ${totalCancelled}`);
  console.log(`ℹ duration_ms ${wallMs.toFixed(4)}`);

  process.exit(filesFailed === 0 ? 0 : 1);
}

main();
