import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { parseSupabaseMigrationsSchema } from "../../scripts/lib/supabaseSchemaParser.mjs";
import { buildDatabaseDtsContent } from "../../scripts/generate-supabase-types.mjs";
import {
  CHECKJS_ENFORCED_FILES,
  runCheckJsTypeGuards,
} from "../../scripts/lib/checkJsTypeGuards.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");

function writeFixture(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

test("cat205: SYSTEM_VERSION bumped to >= 3.089 and types/database.gen.d.ts matches migrations byte-for-byte", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.089, `Expected SYSTEM_VERSION >= 3.089, got ${SYSTEM_VERSION}`);

  const schema = parseSupabaseMigrationsSchema(path.join(ROOT, "supabase", "migrations"));
  assert.ok(schema.tables.size >= 74, `Expected >= 74 tables, got ${schema.tables.size}`);

  const expectedDts = buildDatabaseDtsContent(schema);
  const actualDts = fs.readFileSync(path.join(ROOT, "types", "database.gen.d.ts"), "utf8");
  assert.equal(
    actualDts.replace(/\r\n/g, "\n"),
    expectedDts.replace(/\r\n/g, "\n"),
    "types/database.gen.d.ts must match buildDatabaseDtsContent(schema) byte-for-byte; run `npm run gen:types`."
  );

  // Key column contracts must exist with exact names in generated row interfaces
  assert.match(actualDts, /export interface AccountingPlLinesRow \{[\s\S]*?\bmonthly_amounts:/);
  assert.match(actualDts, /export interface PulseJobCommissionsRow \{[\s\S]*?\bcalc_basis:[\s\S]*?\brate_pct:/);
  assert.match(actualDts, /export interface PulseTaxBillsRow \{[\s\S]*?\bpayment_schedule:/);
  assert.match(actualDts, /export interface TenantKeyInfoRow \{[\s\S]*?\bjob_costing_style:/);
});

test("cat205: real repository passes incremental checkJs guard across all 12 opted-in core services", () => {
  assert.ok(CHECKJS_ENFORCED_FILES.length >= 12);
  const res = runCheckJsTypeGuards(ROOT);
  assert.ok(res.checkedFiles.length >= 12);
  assert.equal(
    res.violations.length,
    0,
    `Expected 0 checkJs violations, got ${res.violations.length}: ${JSON.stringify(res.violations.slice(0, 5))}`
  );
});

test("cat205: checkJs catches nested DB row / domain shape mistakes and removed @ts-check directives", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-checkjs-guard-"));
  try {
    // Copy real generated & domain .d.ts files so fixtures verify real Pulse contracts
    fs.mkdirSync(path.join(tmp, "types"), { recursive: true });
    for (const f of ["ambient-node-and-shims.d.ts", "database.gen.d.ts", "pulse-domain.d.ts"]) {
      fs.copyFileSync(path.join(ROOT, "types", f), path.join(tmp, "types", f));
    }

    writeFixture(
      tmp,
      "services/bad-shapes.js",
      `// @ts-check
/**
 * @param {import("../types/pulse-domain.js").AccountingPlLinesRow} pl
 * @param {import("../types/pulse-domain.js").PulseJobCommissionsRow} agreement
 * @param {import("../types/pulse-domain.js").StrictInvoicePlacement} placement
 */
export function triggerNestedShapeErrors(pl, agreement, placement) {
  const a = pl.month_values;
  const b = agreement.basis_type;
  const c = placement.wrongAmount;
  return { a, b, c };
}
`
    );

    const res = runCheckJsTypeGuards(tmp, {
      enforceBaseline: false,
      useIncremental: false,
    });
    assert.ok(res.violations.length >= 3, `Expected >= 3 TS2339 violations, got ${JSON.stringify(res.violations)}`);
    const msgs = res.violations.map((v) => v.message).join("\n");
    assert.match(msgs, /TS2339.*month_values/);
    assert.match(msgs, /TS2339.*basis_type/);
    assert.match(msgs, /TS2339.*wrongAmount/);

    // Verify CHECKJS_DIRECTIVE_REMOVED triggers when an enforced file lacks `// @ts-check`
    const resBaseline = runCheckJsTypeGuards(tmp, {
      enforceBaseline: true,
      useIncremental: false,
    });
    assert.ok(
      resBaseline.violations.some((v) => v.rule === "CHECKJS_DIRECTIVE_REMOVED"),
      "Expected CHECKJS_DIRECTIVE_REMOVED when enforced baseline file is missing or unchecked"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
