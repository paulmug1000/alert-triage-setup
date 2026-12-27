import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { parseSupabaseMigrationsSchema } from "../../scripts/lib/supabaseSchemaParser.mjs";
import { runCheckJsTypeGuards } from "../../scripts/lib/checkJsTypeGuards.mjs";
import { resolveAffectedReliabilityTests } from "../../scripts/verify-quick.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");

function writeFixture(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

test("cat226: SYSTEM_VERSION bumped to >= 3.121 for Stage 4 verification pipeline speedup", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.121, `Expected SYSTEM_VERSION >= 3.121, got ${SYSTEM_VERSION}`);
});

test("cat226: runCheckJsTypeGuards populates .tsbuildinfo semantic cache and catches edits immediately", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-stage4-tsbi-"));
  try {
    fs.mkdirSync(path.join(tmp, "types"), { recursive: true });
    for (const f of ["ambient-node-and-shims.d.ts", "database.gen.d.ts", "pulse-domain.d.ts"]) {
      fs.copyFileSync(path.join(ROOT, "types", f), path.join(tmp, "types", f));
    }

    const svcPath = path.join(tmp, "services", "sample.js");
    writeFixture(
      tmp,
      "services/sample.js",
      `/** @param {import("../types/pulse-domain.js").PulseJobCommissionsRow} row */\nexport function readBasis(row) {\n  return row.calc_basis;\n}\n`
    );

    // Run 1: clean pass & writes `.tsbuildinfo` with semanticDiagnosticsPerFile + empty changeFileSet
    const run1 = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.equal(run1.violations.length, 0, `Expected 0 violations on run 1, got ${JSON.stringify(run1.violations)}`);

    const biPath = path.join(tmp, ".next", "cache", "checkjs-all.tsbuildinfo");
    assert.ok(fs.existsSync(biPath), "Expected .tsbuildinfo file to be created");
    const bi1 = JSON.parse(fs.readFileSync(biPath, "utf8"));
    assert.equal(bi1.changeFileSet, undefined, `Expected changeFileSet to be drained after clean incremental run; keys=${Object.keys(bi1).join(",")}`);
    assert.ok(
      Array.isArray(bi1.affectedFilesPendingEmit) || Array.isArray(bi1.semanticDiagnosticsPerFile),
      `Expected TS 5.9 incremental build metadata to be written; keys=${Object.keys(bi1).join(",")}`
    );

    // Run 2: introduce a type error (ensure mtime/size changes for incremental invalidation)
    fs.writeFileSync(
      svcPath,
      `/** @param {import("../types/pulse-domain.js").PulseJobCommissionsRow} row */\nexport function readBasis(row) {\n  return row.nonexistent_basis_prop;\n}\n`,
      "utf8"
    );
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(svcPath, future, future);

    const run2 = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.ok(
      run2.violations.some((v) => v.rule === "TS_CHECKJS_ERROR" && v.message.includes("nonexistent_basis_prop")),
      `Expected incremental run 2 to catch nonexistent_basis_prop, got ${JSON.stringify(run2.violations)}`
    );
    const bi2 = JSON.parse(fs.readFileSync(biPath, "utf8"));
    assert.equal(bi2.changeFileSet, undefined, "Expected changeFileSet to be drained after error run");
    assert.ok(
      Array.isArray(bi2.semanticDiagnosticsPerFile) && bi2.semanticDiagnosticsPerFile.length > 0,
      `Expected semanticDiagnosticsPerFile to cache diagnostic entry on error run; keys=${Object.keys(bi2).join(",")}`
    );

    // Warm run 2b with NO edits must still surface the cached semantic diagnostic
    const run2b = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.ok(
      run2b.violations.some((v) => v.rule === "TS_CHECKJS_ERROR" && v.message.includes("nonexistent_basis_prop")),
      `Expected warm cached run 2b to keep surfacing cached diagnostic, got ${JSON.stringify(run2b.violations)}`
    );

    // Run 3: fix the typo and verify incremental cache clears the violation
    fs.writeFileSync(
      svcPath,
      `/** @param {import("../types/pulse-domain.js").PulseJobCommissionsRow} row */\nexport function readBasis(row) {\n  return row.calc_basis;\n}\n`,
      "utf8"
    );
    const future2 = new Date(Date.now() + 4000);
    fs.utimesSync(svcPath, future2, future2);

    const run3 = runCheckJsTypeGuards(tmp, { enforceBaseline: false, useIncremental: true, checkAll: true });
    assert.equal(run3.violations.length, 0, `Expected 0 violations after fix, got ${JSON.stringify(run3.violations)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cat226: parseSupabaseMigrationsSchema warm cache matches cold parse verbatim", () => {
  const migDir = path.join(ROOT, "supabase", "migrations");
  const cold = parseSupabaseMigrationsSchema(migDir, { useCache: false });
  const warm = parseSupabaseMigrationsSchema(migDir, { useCache: true });

  assert.equal(warm.migrationCount, cold.migrationCount);
  assert.equal(warm.tables.size, cold.tables.size);
  assert.equal(warm.views.size, cold.views.size);
  assert.ok(Array.isArray(warm.strippedMigrations) && warm.strippedMigrations.length === cold.migrationCount);
  assert.equal(warm.strippedMigrations.length, cold.strippedMigrations.length);

  for (const [tbl, coldCols] of cold.tables.entries()) {
    const warmCols = warm.tables.get(tbl);
    assert.ok(warmCols, `Cached schema missing table ${tbl}`);
    assert.deepEqual([...warmCols].sort(), [...coldCols].sort(), `Columns mismatch for ${tbl}`);
  }
  for (const [tbl, coldTypes] of cold.columnTypes.entries()) {
    const warmTypes = warm.columnTypes.get(tbl);
    assert.ok(warmTypes, `Cached schema missing columnTypes for ${tbl}`);
    assert.equal(warmTypes.size, coldTypes.size, `columnTypes count mismatch for ${tbl}`);
  }
});

test("cat226: resolveAffectedReliabilityTests tracks split families, migrations, and direct tests", () => {
  // 1. Split child module propagates to parent family tests
  const splitRes = resolveAffectedReliabilityTests(ROOT, ["services/proactiveAdvisoryAndActionChecks.js"]);
  assert.ok(
    splitRes.tests.length > 0,
    "Expected modifying services/proactiveAdvisoryAndActionChecks.js to select affected tests"
  );

  // 2. SQL migration always selects cat205 generated DB types test
  const migRes = resolveAffectedReliabilityTests(ROOT, ["supabase/migrations/0079_atomic_domain_mutations_and_recalc.sql"]);
  assert.ok(
    migRes.tests.includes("tests/reliability/cat205-checkjs-and-generated-db-types.test.mjs"),
    `Expected migration edit to select cat205, got: ${migRes.tests.join(", ")}`
  );

  // 3. Directly modified test file is always included verbatim
  const directRes = resolveAffectedReliabilityTests(ROOT, ["tests/reliability/cat226-stage4-verification-pipeline-speedup.test.mjs"]);
  assert.deepEqual(directRes.directTests, ["tests/reliability/cat226-stage4-verification-pipeline-speedup.test.mjs"]);
  assert.deepEqual(directRes.tests, ["tests/reliability/cat226-stage4-verification-pipeline-speedup.test.mjs"]);
});
