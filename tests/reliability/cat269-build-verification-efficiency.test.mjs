import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import {
  canonicalizePath,
  computeAdaptiveTestConcurrency,
  computeFilesFingerprint,
  isRealPulseAppRoot,
} from "../../scripts/lib/verificationCacheUtils.mjs";
import { runCheckJsTypeGuards } from "../../scripts/lib/checkJsTypeGuards.mjs";
import { scanAstCallAndReturnShapes } from "../../scripts/lib/astCallSignatureGuards.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");

function writeFixture(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

test("cat269.1: SYSTEM_VERSION bumped to >= 3.221 for build verification efficiency improvements", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.221, `Expected SYSTEM_VERSION >= 3.221, got ${SYSTEM_VERSION}`);
  assert.equal(isRealPulseAppRoot(ROOT), true);
});

test("cat269.2: canonicalizePath normalizes casing and computeAdaptiveTestConcurrency respects memory & overrides", () => {
  const canon = canonicalizePath(ROOT);
  const lowered = process.platform === "win32" ? ROOT.replace(/^[A-Z]:/, (m) => m.toLowerCase()) : ROOT;
  assert.equal(canonicalizePath(lowered), canon);

  const GB = 1024 * 1024 * 1024;
  // 16 logical CPUs, 16.4 GB total RAM, 4.3 GB free RAM -> bounded strictly <= 7
  const constrained = computeAdaptiveTestConcurrency({
    cpuCount: 16,
    totalMemBytes: 16.4 * GB,
    freeMemBytes: 4.3 * GB,
  });
  assert.ok(constrained >= 3 && constrained <= 7, `Expected constrained concurrency in [3, 7], got ${constrained}`);

  // Very low free RAM (2.0 GB) -> floors at 3 workers
  const veryLowMem = computeAdaptiveTestConcurrency({
    cpuCount: 16,
    totalMemBytes: 16 * GB,
    freeMemBytes: 2.0 * GB,
  });
  assert.equal(veryLowMem, 3);

  // Explicit CLI or env overrides always win
  assert.equal(
    computeAdaptiveTestConcurrency({
      cpuCount: 16,
      totalMemBytes: 16 * GB,
      freeMemBytes: 2 * GB,
      cliConcurrency: 10,
    }),
    10
  );
  assert.equal(
    computeAdaptiveTestConcurrency({
      cpuCount: 16,
      totalMemBytes: 16 * GB,
      freeMemBytes: 2 * GB,
      envConcurrency: 5,
    }),
    5
  );
});

test("cat269.3: runCheckJsTypeGuards clean-stamp lifecycle skips unchanged passes and clears on errors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-cat269-stamp-"));
  try {
    writeFixture(tmp, "package.json", JSON.stringify({ name: "tmp-fixture", type: "module" }));
    fs.mkdirSync(path.join(tmp, "supabase", "migrations"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "types"), { recursive: true });
    for (const f of ["ambient-node-and-shims.d.ts", "database.gen.d.ts", "pulse-domain.d.ts"]) {
      fs.copyFileSync(path.join(ROOT, "types", f), path.join(tmp, "types", f));
    }

    const svcRel = "services/demo.js";
    const svcPath = path.join(tmp, svcRel);
    writeFixture(
      tmp,
      svcRel,
      `/** @param {import("../types/pulse-domain.js").PulseJobCommissionsRow} row */\nexport function readBasis(row) {\n  return row.calc_basis;\n}\n`
    );

    const biPath = path.join(tmp, ".next", "cache", "checkjs-all.tsbuildinfo");
    const stampPath = path.join(tmp, ".next", "cache", "checkjs-all.clean-stamp.json");

    // 1. Cold clean run writes both .tsbuildinfo and clean stamp
    const r1 = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.equal(r1.violations.length, 0);
    assert.equal(fs.existsSync(biPath), true);
    assert.equal(fs.existsSync(stampPath), true);
    const stampBefore = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    assert.equal(stampBefore.v, 1);
    assert.ok(typeof stampBefore.stampHash === "string" && stampBefore.stampHash.length === 64);

    // 2. Unchanged warm run hits clean stamp cleanly
    const r1Warm = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.equal(r1Warm.violations.length, 0);
    assert.equal(r1Warm.checkedFiles.length, 1);

    // 3. Introduce type error -> invalidates stamp, reports error, removes clean stamp
    writeFixture(
      tmp,
      svcRel,
      `/** @param {import("../types/pulse-domain.js").PulseJobCommissionsRow} row */\nexport function readBasis(row) {\n  return row.missing_prop_xyz;\n}\n`
    );
    const future1 = new Date(Date.now() + 2000);
    fs.utimesSync(svcPath, future1, future1);

    const r2 = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.ok(r2.violations.some((v) => v.rule === "TS_CHECKJS_ERROR" && v.message.includes("missing_prop_xyz")));
    assert.equal(fs.existsSync(stampPath), false, "Clean stamp must be removed when violations > 0");

    // 4. Warm re-run while broken must still surface the TS diagnostic
    const r2Warm = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.ok(r2Warm.violations.some((v) => v.rule === "TS_CHECKJS_ERROR" && v.message.includes("missing_prop_xyz")));

    // 5. Fix error -> returns 0 violations and restores clean stamp
    writeFixture(
      tmp,
      svcRel,
      `/** @param {import("../types/pulse-domain.js").PulseJobCommissionsRow} row */\nexport function readBasis(row) {\n  return row.calc_basis;\n}\n`
    );
    const future2 = new Date(Date.now() + 4000);
    fs.utimesSync(svcPath, future2, future2);

    const r3 = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.equal(r3.violations.length, 0);
    assert.equal(fs.existsSync(stampPath), true, "Clean stamp must be recreated after passing run");

    // Fingerprint changes deterministically when content length changes
    const fpA = computeFilesFingerprint(tmp, [svcRel], ["v1"]);
    const fpB = computeFilesFingerprint(tmp, [svcRel], ["v2"]);
    assert.notEqual(fpA, fpB);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cat269.4: scanAstCallAndReturnShapes catches violations in streaming single-AST mode (astCache=null)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-cat269-ast-"));
  try {
    writeFixture(
      tmp,
      "services/provider.js",
      `export function buildSummary({ alpha = 1, beta = 2 } = {}) {\n  return { total: alpha + beta };\n}\n`
    );
    writeFixture(
      tmp,
      "services/consumer.js",
      `import { buildSummary } from "./provider.js";\nexport function run() {\n  const r = buildSummary({ unknownOpt: true });\n  return r.noSuchProp;\n}\n`
    );
    const res = scanAstCallAndReturnShapes(tmp, { fileCache: null, astCache: null });
    assert.ok(res.violations.some((v) => v.rule === "AST_CALL_UNKNOWN_OPTION_KEY" && v.message.includes("unknownOpt")));
    assert.ok(res.violations.some((v) => v.rule === "AST_CALL_UNKNOWN_RETURN_PROP" && v.message.includes("noSuchProp")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
