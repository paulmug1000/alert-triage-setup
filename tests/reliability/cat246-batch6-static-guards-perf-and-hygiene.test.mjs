import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseSupabaseMigrationsSchema } from "../../scripts/lib/supabaseSchemaParser.mjs";
import {
  validateMigrationsRlsEnabled,
  validateMigrationsSecurityDefinerSearchPath,
  validateApiRouteSecurityGuards,
} from "../../scripts/check-stage-static-guards.mjs";
import { scanUncheckedSupabaseMutations } from "../../scripts/lib/astSupabaseMutationGuards.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { MemoryCache, matchesWildcardPattern_ } = await import("../../services/cacheService.js");
const {
  loadPureRelationalInputs,
  runPureRelationalCalculation,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ECOSYSTEM_ROOT = path.resolve(APP_ROOT, "..");

function readRel(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
}

function semverGte(a, b) {
  const pa = String(a).split(".").map((n) => Number(n) || 0);
  const pb = String(b).split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return true;
}

function withTempAppDir(filesMap, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-batch6-"));
  try {
    for (const [relPath, content] of Object.entries(filesMap)) {
      const abs = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("Cat246.1: SYSTEM_VERSION >= 3.153 and validateMigrationsRlsEnabled passes live migrations & catches missing/disabled RLS", () => {
  assert.ok(semverGte(SYSTEM_VERSION, "3.153"), `Expected SYSTEM_VERSION >= 3.153, got ${SYSTEM_VERSION}`);

  const liveSchema = parseSupabaseMigrationsSchema(path.join(APP_ROOT, "supabase", "migrations"));
  assert.ok(liveSchema.tables.size >= 84, `Expected >=84 live tables, got ${liveSchema.tables.size}`);
  if (process.env.PULSE_OFFLINE_GATE_DEDUPE !== "1") {
    const liveViolations = validateMigrationsRlsEnabled(APP_ROOT, liveSchema);
    assert.deepEqual(liveViolations, [], `Unexpected RLS violations: ${JSON.stringify(liveViolations)}`);
  }

  withTempAppDir(
    {
      "supabase/migrations/0001_init.sql": `
        CREATE TABLE public.good_tbl (id UUID PRIMARY KEY);
        ALTER TABLE public.good_tbl ENABLE ROW LEVEL SECURITY;
        CREATE TABLE public.missing_rls_tbl (id UUID PRIMARY KEY);
        CREATE TABLE public.disabled_rls_tbl (id UUID PRIMARY KEY);
        ALTER TABLE public.disabled_rls_tbl ENABLE ROW LEVEL SECURITY;
      `,
      "supabase/migrations/0002_disable.sql": `
        ALTER TABLE public.disabled_rls_tbl DISABLE ROW LEVEL SECURITY;
      `,
    },
    (tmpDir) => {
      const syn = parseSupabaseMigrationsSchema(path.join(tmpDir, "supabase", "migrations"), { useCache: false });
      const viols = validateMigrationsRlsEnabled(tmpDir, syn);
      assert.equal(viols.length, 2);
      assert.ok(viols.some((v) => v.rule === "MIGRATION_TABLE_MISSING_RLS" && v.message.includes("missing_rls_tbl")));
      assert.ok(viols.some((v) => v.rule === "MIGRATION_TABLE_MISSING_RLS" && v.message.includes("disabled_rls_tbl")));
    }
  );
});

test("Cat246.2: validateMigrationsSecurityDefinerSearchPath passes live functions & catches missing/dropped search_path", () => {
  const liveSchema = parseSupabaseMigrationsSchema(path.join(APP_ROOT, "supabase", "migrations"));
  assert.ok(liveSchema.functions.size >= 23, `Expected >=23 live functions, got ${liveSchema.functions.size}`);
  if (process.env.PULSE_OFFLINE_GATE_DEDUPE !== "1") {
    const liveViolations = validateMigrationsSecurityDefinerSearchPath(APP_ROOT, liveSchema);
    assert.deepEqual(liveViolations, [], `Unexpected search_path violations: ${JSON.stringify(liveViolations)}`);
  }

  withTempAppDir(
    {
      "supabase/migrations/0001_fns.sql": `
        CREATE OR REPLACE FUNCTION public.fn_fixed_by_alter(p_id UUID)
        RETURNS VOID
        LANGUAGE plpgsql
        SECURITY DEFINER
        AS $$
        BEGIN
          NULL;
        END;
        $$;

        CREATE OR REPLACE FUNCTION public.fn_missing_sp(p_id UUID)
        RETURNS VOID
        LANGUAGE plpgsql
        SECURITY DEFINER
        AS $$
        BEGIN
          NULL;
        END;
        $$;

        CREATE OR REPLACE FUNCTION public.fn_replaced_drop_sp(p_id UUID)
        RETURNS VOID
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = ''
        AS $$
        BEGIN
          NULL;
        END;
        $$;
      `,
      "supabase/migrations/0002_alter_and_replace.sql": `
        ALTER FUNCTION public.fn_fixed_by_alter(UUID) SET search_path = public, pg_temp;

        CREATE OR REPLACE FUNCTION public.fn_replaced_drop_sp(p_id UUID)
        RETURNS VOID
        LANGUAGE plpgsql
        SECURITY DEFINER
        AS $$
        BEGIN
          NULL;
        END;
        $$;
      `,
    },
    (tmpDir) => {
      const syn = parseSupabaseMigrationsSchema(path.join(tmpDir, "supabase", "migrations"), { useCache: false });
      const viols = validateMigrationsSecurityDefinerSearchPath(tmpDir, syn);
      assert.equal(viols.length, 2, `Expected 2 violations, got ${JSON.stringify(viols)}`);
      assert.ok(viols.some((v) => v.rule === "MIGRATION_SECDEF_MISSING_SEARCH_PATH" && v.message.includes("fn_missing_sp")));
      assert.ok(viols.some((v) => v.rule === "MIGRATION_SECDEF_MISSING_SEARCH_PATH" && v.message.includes("fn_replaced_drop_sp")));
    }
  );
});

test("Cat246.3: validateApiRouteSecurityGuards passes all live routes & catches missing auth/origin/portal guards", () => {
  if (process.env.PULSE_OFFLINE_GATE_DEDUPE !== "1") {
    const liveViolations = validateApiRouteSecurityGuards(APP_ROOT);
    assert.deepEqual(liveViolations, [], `Unexpected API security guard violations: ${JSON.stringify(liveViolations)}`);
  }

  withTempAppDir(
    {
      "pages/api/no-auth.js": `export default async function handler(req, res) { return res.status(200).json({}); }`,
      "pages/api/no-origin.js": `
        export default async function handler(req, res) {
          if (req.method !== "POST") return res.status(405).end();
          const u = await resolveLiveSessionUser(req, res);
          return res.status(200).json({ u });
        }
      `,
      "pages/api/portal/no-live.js": `
        export default async function handler(req, res) {
          if (req.method !== "POST") return res.status(405).end();
          if (!assertTrustedOrigin(req, res)) return;
          const u = await resolveLiveSessionUser(req, res);
          return res.status(200).json({ u });
        }
      `,
      "pages/api/reexport-ok.js": `export { default } from "./ok-target.js";`,
      "pages/api/ok-target.js": `
        export default async function handler(req, res) {
          if (req.method !== "GET") return res.status(405).end();
          const u = await resolveLiveSessionUser(req, res);
          return res.status(200).json({ u });
        }
      `,
    },
    (tmpDir) => {
      const viols = validateApiRouteSecurityGuards(tmpDir);
      assert.ok(viols.some((v) => v.rule === "API_ROUTE_MISSING_AUTH" && v.file === "pages/api/no-auth.js"));
      assert.ok(viols.some((v) => v.rule === "API_ROUTE_MISSING_TRUSTED_ORIGIN" && v.file === "pages/api/no-origin.js"));
      assert.ok(viols.some((v) => v.rule === "API_PORTAL_MISSING_LIVE_GUARD" && v.file === "pages/api/portal/no-live.js"));
      assert.ok(!viols.some((v) => v.file === "pages/api/reexport-ok.js"));
    }
  );
});

test("Cat246.4: scanUncheckedSupabaseMutations covers scripts/ and CLI hardening fixes are present", () => {
  if (process.env.PULSE_OFFLINE_GATE_DEDUPE !== "1") {
    const liveViolations = scanUncheckedSupabaseMutations(APP_ROOT);
    assert.deepEqual(liveViolations, [], `Unexpected unchecked Supabase mutations: ${JSON.stringify(liveViolations)}`);
  }

  withTempAppDir(
    {
      "scripts/bad-cli.mjs": `
        export async function run(sb) {
          await sb.from("pulse_jobs").update({ revenue: 1 }).eq("id", "x");
        }
      `,
    },
    (tmpDir) => {
      const viols = scanUncheckedSupabaseMutations(tmpDir);
      assert.equal(viols.length, 1);
      assert.equal(viols[0].file, "scripts/bad-cli.mjs");
      assert.equal(viols[0].rule, "UNCHECKED_SUPABASE_MUTATION_ERROR");
    }
  );

  const restoreSrc = readRel("scripts/restore-incredibble-editorial-retainer.mjs");
  assert.match(restoreSrc, /redirect:\s*"manual"/);
  assert.match(restoreSrc, /docs\.google\.com/);
  assert.match(restoreSrc, /\.googleusercontent\.com/);

  const repairSrc = readRel("scripts/repair-misclassified-cash-pin-items.mjs");
  assert.match(repairSrc, /select\([^)]*sheet_col_idx[^)]*\)/);

  const cleanupSrc = readRel("scripts/cleanup-initial-tax-placeholders.mjs");
  assert.match(cleanupSrc, /escapeIlikeExact\(opts\.client\)/);

  const resetOutSrc = readRel("scripts/reset-outgoings-divider-rows.mjs");
  assert.match(resetOutSrc, /escapeIlikeExact\(args\.client\)/);
});

test("Cat246.5: performance.now() latency, zero N+1 query-count scaling & ReDoS-free MemoryCache budgets", async () => {
  function buildScaledFixture(jobCount, seedOffset) {
    const f = buildPureRelationalPhase9TenantFixture();
    f.tables.pulse_jobs = [];
    f.tables.pulse_job_invoices = [];
    f.tables.pulse_job_expenses = [];
    for (let i = 0; i < jobCount; i++) {
      const jobId = makeSyntheticUuid(seedOffset + i * 10);
      f.tables.pulse_jobs.push({
        id: jobId,
        client_id: f.clientId,
        client_name: f.clientName,
        tab_type: "confirmed",
        customer_name: `Customer ${i + 1}`,
        job_name: `Project ${i + 1}`,
        job_type: "Project",
        start_date: "2026-10-01",
        end_date: "2026-12-31",
        revenue: 1000,
        direct_costs: 200,
        vat_applicable: "Yes",
        likelihood_pct: 1,
        copied_to_confirmed: "No",
        uneven_split: "",
        raw_scalars: {},
      });
      for (let j = 0; j < 2; j++) {
        f.tables.pulse_job_invoices.push({
          id: makeSyntheticUuid(seedOffset + i * 10 + 1 + j),
          client_id: f.clientId,
          client_name: f.clientName,
          job_id: jobId,
          row_offset: 0,
          slot_index: j,
          slot_order: j,
          amount: 500,
          invoice_ref: `INV-${i + 1}-${j + 1}`,
          send_date: j === 0 ? "2026-10-15" : "2026-11-15",
          days_to_pay: 0,
          status: "Planned",
          of_which_recharged: 0,
          is_placeholder: false,
        });
      }
      f.tables.pulse_job_expenses.push({
        id: makeSyntheticUuid(seedOffset + i * 10 + 5),
        client_id: f.clientId,
        client_name: f.clientName,
        job_id: jobId,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        description: `Exp ${i + 1}`,
        amount: 200,
        vat_applicable: "Yes",
        received_date: "2026-10-20",
        days_to_pay: 0,
        status: "Planned",
        external_app_id: `EXP-${i + 1}`,
        is_placeholder: false,
      });
    }
    return f;
  }

  function wrapCountingSupabase(sb) {
    let queryCount = 0;
    const proxy = new Proxy(sb, {
      get(target, prop) {
        if (prop === "from") {
          return (...args) => {
            queryCount += 1;
            return target.from(...args);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return { proxy, getCount: () => queryCount };
  }

  // Tenant A (small): 20 jobs / 40 invoices / 20 expenses
  const fA = buildScaledFixture(20, 2460000);
  const hA = resetOfflineHarness({ supabaseSeed: fA.tables, strictSchema: true });
  const cA = wrapCountingSupabase(hA.supabase);
  await loadPureRelationalInputs(cA.proxy, fA.clientId);
  const queriesA = cA.getCount();

  // Tenant B (large - 7.5x): 150 jobs / 300 invoices / 150 expenses
  const fB = buildScaledFixture(150, 2470000);
  const hB = resetOfflineHarness({ supabaseSeed: fB.tables, strictSchema: true });
  const cB = wrapCountingSupabase(hB.supabase);
  const tLoadStart = performance.now();
  const inputsB = await loadPureRelationalInputs(cB.proxy, fB.clientId);
  const loadMsB = performance.now() - tLoadStart;
  const queriesB = cB.getCount();

  assert.ok(
    queriesB <= queriesA + 2,
    `Expected O(tables) loading without N+1 scaling: queriesA=${queriesA}, queriesB=${queriesB}`
  );
  assert.ok(loadMsB < 2500, `Expected loadPureRelationalInputs (150 jobs) < 2500ms, got ${loadMsB.toFixed(1)}ms`);

  const tCalcStart = performance.now();
  const calcB = runPureRelationalCalculation(inputsB, { asOfDate: "2026-10-01" });
  const calcMsB = performance.now() - tCalcStart;
  assert.ok(calcMsB < 3000, `Expected runPureRelationalCalculation (150 jobs) < 3000ms, got ${calcMsB.toFixed(1)}ms`);
  assert.ok(Array.isArray(calcB?.calcsRollups) && calcB.calcsRollups.length > 0);
  const octRollup = calcB.calcsRollups.find((r) => r.ym === "2026-10");
  const novRollup = calcB.calcsRollups.find((r) => r.ym === "2026-11");
  assert.ok(Number.isFinite(octRollup?.confirmed_cash_in) && Math.abs(octRollup.confirmed_cash_in - 150 * 500 * 1.2) < 0.05);
  assert.ok(Number.isFinite(novRollup?.confirmed_cash_in) && Math.abs(novRollup.confirmed_cash_in - 150 * 500 * 1.2) < 0.05);

  // ReDoS-free linear-time wildcard matcher & MemoryCache.del budget
  assert.equal(matchesWildcardPattern_("portal:client1:home", "portal:*:home"), true);
  assert.equal(matchesWildcardPattern_("portal:client1:cash", "portal:*:home"), false);
  assert.equal(matchesWildcardPattern_("prefix_mid_suffix", "prefix*suffix"), true);
  assert.equal(matchesWildcardPattern_("exact", "exact"), true);
  assert.equal(matchesWildcardPattern_("a.b+c(1)", "a.b+c(*)"), true);
  assert.equal(matchesWildcardPattern_("axb+c(1)", "a.b+c(*)"), false);

  const cache = new MemoryCache(60, 1200);
  const trapKey = `${"a".repeat(80)}c`;
  for (let i = 0; i < 999; i++) cache.set(`portal:c${i}:home`, { ok: i }, 60);
  cache.set(trapKey, { trap: true }, 60);
  const tGlobStart = performance.now();
  cache.del("a*a*a*a*a*a*a*a*a*a*b");
  const globMs = performance.now() - tGlobStart;
  assert.ok(globMs < 50, `Expected linear-time MemoryCache.del < 50ms, got ${globMs.toFixed(2)}ms`);
  assert.equal(cache.size(), 1000, "Non-matching wildcard must leave all 1000 entries intact");
  cache.del("portal:*:home");
  assert.equal(cache.size(), 1, "Matching wildcard must remove all 999 portal entries");
  assert.deepEqual(cache.get(trapKey), { trap: true });
});

test("Cat246.6: P3 hygiene cleanups (set-tenant, cacheService, useAuth, send-code, offline gate --with-build, AGENTS.md)", () => {
  const setTenantSrc = readRel("pages/api/integrations/set-tenant.js");
  assert.doesNotMatch(setTenantSrc, /\bisUserAuthorizedForClient\b/);

  const cacheSrc = readRel("services/cacheService.js");
  assert.match(cacheSrc, /export function matchesWildcardPattern_/);
  assert.match(cacheSrc, /if \(matchesWildcardPattern_\(k, keyOrPattern\)\)/);
  assert.doesNotMatch(cacheSrc, /const regex = new RegExp\(regexStr\)/);

  const useAuthSrc = readRel("hooks/useAuth.js");
  assert.match(useAuthSrc, /if \(data && data\.authenticated === false\)/);

  const sendCodeSrc = readRel("pages/api/auth/send-code.js");
  assert.match(sendCodeSrc, /status\(410\)/);
  assert.match(sendCodeSrc, /retired:\s*true/);

  const passwordSrc = readRel("pages/api/auth/password.js");
  assert.match(passwordSrc, /status\(500\)/);
  assert.match(passwordSrc, /status\(429\)/);
  assert.match(passwordSrc, /status\(400\)/);

  const offlineSrc = readRel("scripts/verify-stage-offline.mjs");
  assert.match(offlineSrc, /process\.argv\.includes\("--with-build"\)/);

  const pkg = JSON.parse(readRel("package.json"));
  assert.equal(pkg.scripts["verify:stage:offline:build"], "node scripts/verify-stage-offline.mjs --with-build");

  const agentsMd = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "AGENTS.md"), "utf8");
  assert.match(agentsMd, /archive\/master-GAS-scripts/);
  assert.match(agentsMd, /archive\/agent-automater/);
  assert.match(agentsMd, /archive\/bulk-updater/);
  assert.match(agentsMd, /archive\/deployment-manager/);
  assert.match(agentsMd, /archive\/reporting-control/);
});
