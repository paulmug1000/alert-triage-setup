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
import {
  computeAdaptiveTestConcurrency,
  readJsonCacheSafe,
  resolveCanonicalAppRoot,
  writeJsonCacheAtomic,
} from "./lib/verificationCacheUtils.mjs";

const PURE_BATCH_SIZE = 8;
const PURE_DISQUALIFIER_RE =
  /services\/|pages\/api\/|\bresetOfflineHarness\b|\bregisterHooks\b|\bglobalThis\b|\bglobal\.|\bprocess\.env\b|\bModule\._|\brequire\.extensions\b|\bcreateInMemory|\bexecFileSync\b|\bspawnSync\b|\bexecSync\b|\bLinter\b|\btypescript\b|\bsetTimeout\b|process\.exit\(|process\.chdir/;

function resolveAppRoot() {
  return resolveCanonicalAppRoot(["tests", "reliability"]);
}

function isPureStatelessTestFile(testFile) {
  try {
    const src = fs.readFileSync(testFile, "utf8");
    return !PURE_DISQUALIFIER_RE.test(src);
  } catch {
    return false;
  }
}

function runPrecheckScript(appRoot, scriptRelPath, args = []) {
  const res = spawnSync(process.execPath, [path.join(appRoot, scriptRelPath), ...args], {
    cwd: appRoot,
    env: process.env,
    stdio: "inherit",
  });
  return res.status === 0;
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

function runFileListWorker({ testFiles, appRoot, harnessUrl, flags, hasIsolationFlag, hasTimeoutFlag, fileTimeoutMs, workerEnv }) {
  return new Promise((resolve) => {
    const relPaths = testFiles.map((tf) => path.relative(appRoot, tf).replace(/\\/g, "/"));
    const relPath = relPaths.join(", ");
    const missing = testFiles.find((tf) => !fs.existsSync(tf));
    if (missing) {
      resolve({
        testFiles,
        relPath,
        code: 1,
        timedOut: false,
        elapsedMs: 0,
        stdout: "",
        stderr: `Missing test file: ${missing}`,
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
      ...testFiles,
    ];

    const start = performance.now();
    const child = spawn(process.execPath, nodeArgs, {
      cwd: appRoot,
      env: workerEnv || process.env,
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
        testFiles,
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
        testFiles,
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

function runSingleFileWorker(opts) {
  return runFileListWorker({ ...opts, testFiles: [opts.testFile] });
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
  const parsedTimings = readJsonCacheSafe(timingsPath);
  const cachedTimings =
    parsedTimings && typeof parsedTimings === "object" && !Array.isArray(parsedTimings)
      ? parsedTimings
      : {};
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

  let workerEnv = process.env;
  if (fileArgs.length === 0 && testFiles.length > 1 && process.env.PULSE_OFFLINE_GATE_DEDUPE !== "1") {
    const staticOk = runPrecheckScript(appRoot, "scripts/check-stage-static-guards.mjs");
    const contractsOk = staticOk && runPrecheckScript(appRoot, "scripts/audit-track5-ui-api-contracts.mjs");
    if (!staticOk || !contractsOk) {
      process.exit(1);
    }
    workerEnv = { ...process.env, PULSE_OFFLINE_GATE_DEDUPE: "1" };
  }

  const cpuCount = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : (os.cpus()?.length || 4);
  const cliConcurrency = hasConcurrencyFlag ? Number(hasConcurrencyFlag.split("=")[1]) : NaN;
  const envConcurrency = Number(process.env.PULSE_TEST_CONCURRENCY);
  const requestedConcurrency = computeAdaptiveTestConcurrency({
    cpuCount,
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    cliConcurrency,
    envConcurrency,
  });
  const fileTimeoutMs = Number(process.env.PULSE_TEST_FILE_TIMEOUT_MS) || 180_000;

  /** @type {Array<{ files: string[], isPureBatch: boolean }>} */
  const workUnits = [];
  if (testFiles.length >= 16) {
    const pureFiles = [];
    for (const tf of testFiles) {
      if (isPureStatelessTestFile(tf)) pureFiles.push(tf);
      else workUnits.push({ files: [tf], isPureBatch: false });
    }
    for (let i = 0; i < pureFiles.length; i += PURE_BATCH_SIZE) {
      const chunk = pureFiles.slice(i, i + PURE_BATCH_SIZE);
      workUnits.push({ files: chunk, isPureBatch: chunk.length > 1 });
    }
  } else {
    for (const tf of testFiles) {
      workUnits.push({ files: [tf], isPureBatch: false });
    }
  }

  const concurrency = Math.min(workUnits.length, requestedConcurrency);
  const wallStart = performance.now();
  const unitResults = new Array(workUnits.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= workUnits.length) break;
      const unit = workUnits[idx];
      if (!unit.isPureBatch) {
        unitResults[idx] = [
          await runSingleFileWorker({
            testFile: unit.files[0],
            appRoot,
            harnessUrl,
            flags: workerFlags,
            hasIsolationFlag,
            hasTimeoutFlag,
            fileTimeoutMs,
            workerEnv,
          }),
        ];
        continue;
      }
      const batchRes = await runFileListWorker({
        testFiles: unit.files,
        appRoot,
        harnessUrl,
        flags: workerFlags,
        hasIsolationFlag,
        hasTimeoutFlag,
        fileTimeoutMs,
        workerEnv,
      });
      if (batchRes.code === 0) {
        const perFileMs = batchRes.elapsedMs / unit.files.length;
        unitResults[idx] = unit.files.map((tf, fIdx) => ({
          testFile: tf,
          relPath: getRel(tf),
          code: 0,
          timedOut: false,
          elapsedMs: perFileMs,
          stdout: "",
          stderr: "",
          counts:
            fIdx === 0
              ? batchRes.counts
              : { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0 },
        }));
      } else {
        const fallback = [];
        for (const tf of unit.files) {
          fallback.push(
            await runSingleFileWorker({
              testFile: tf,
              appRoot,
              harnessUrl,
              flags: workerFlags,
              hasIsolationFlag,
              hasTimeoutFlag,
              fileTimeoutMs,
              workerEnv,
            })
          );
        }
        unitResults[idx] = fallback;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const results = unitResults.flat();
  const wallMs = performance.now() - wallStart;

  if (results.length >= 2) {
    /** @type {Record<string, number>} */
    const nextTimings = { ...cachedTimings };
    for (const r of results) {
      if (r && r.relPath && Number.isFinite(r.elapsedMs)) {
        nextTimings[r.relPath] = Math.round(r.elapsedMs);
      }
    }
    writeJsonCacheAtomic(timingsPath, nextTimings);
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
