import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseSupabaseMigrationsSchema } from "../../scripts/lib/supabaseSchemaParser.mjs";
import {
  validateSqlFunctionTableReferences,
  scanAstSupabaseRpcAndExtendedChains,
} from "../../scripts/lib/sqlAndRpcStaticGuards.mjs";
import { scanAstCallAndReturnShapes } from "../../scripts/lib/astCallSignatureGuards.mjs";
import { scanSourceForUncheckedSupabaseMutations } from "../../scripts/lib/astSupabaseMutationGuards.mjs";
import {
  extractAcceptedMethods,
  scanThinFetchWrapperCalls,
  scanPmaNonAdminSpreadsheetJargon,
} from "../../scripts/audit-track5-ui-api-contracts.mjs";
import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";

const APP_ROOT = fs.existsSync(path.join(process.cwd(), "supabase", "migrations"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

function withTempAppDir(filesMap, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-stage9-"));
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

test("Cat234.1: parseSupabaseMigrationsSchema parses live SQL functions, honors DROP+CREATE order, skips OUT params, and validates v4 cache", () => {
  const liveSchema = parseSupabaseMigrationsSchema(path.join(APP_ROOT, "supabase", "migrations"));
  assert.ok(liveSchema.functions instanceof Map, "schema.functions should be a Map");
  assert.ok(liveSchema.functions.size >= 20, `expected >=20 live SQL functions, got ${liveSchema.functions.size}`);
  assert.ok(liveSchema.functions.has("pulse_allocate_sheet_rows"), "DROP+CREATE in 0070 must retain pulse_allocate_sheet_rows");
  assert.ok(liveSchema.functions.has("save_job_with_children_tx"));
  assert.ok(liveSchema.functions.has("rename_tenant_client_core_tx"));

  const saveJobMeta = liveSchema.functions.get("save_job_with_children_tx");
  assert.ok(saveJobMeta.params.includes("p_client_id"));
  assert.ok(saveJobMeta.params.includes("p_job_row"));
  assert.equal(validateSqlFunctionTableReferences(liveSchema).length, 0, "all live migration SQL functions must pass table-ref validation");

  // Cache file should be v4
  const cachePath = path.join(APP_ROOT, ".next", "cache", "parsed-migrations-schema.json");
  if (fs.existsSync(cachePath)) {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    assert.equal(parsed.v, 4, "parsed migrations schema cache must use version v: 4");
    assert.ok(parsed.functions && typeof parsed.functions === "object");
  }

  // Synthetic test for DROP+CREATE ordering & OUT parameter exclusion
  withTempAppDir(
    {
      "migrations/0001_init.sql": `
        CREATE TABLE public.alpha_items (id UUID PRIMARY KEY, name TEXT);
        CREATE OR REPLACE FUNCTION public.calc_alpha(
          p_id UUID,
          OUT o_total INTEGER,
          IN p_flag BOOLEAN DEFAULT false
        )
        RETURNS RECORD
        LANGUAGE plpgsql
        AS $$
        BEGIN
          SELECT 1 INTO o_total FROM public.alpha_items WHERE id = p_id;
        END;
        $$;
      `,
      "migrations/0002_replace.sql": `
        DROP FUNCTION IF EXISTS public.calc_alpha(UUID, BOOLEAN);
        CREATE OR REPLACE FUNCTION public.calc_alpha(
          p_id UUID,
          OUT o_total INTEGER,
          p_mode TEXT DEFAULT 'fast'
        )
        RETURNS RECORD
        LANGUAGE plpgsql
        AS $$
        BEGIN
          SELECT 2 INTO o_total FROM public.alpha_items WHERE id = p_id;
        END;
        $$;
      `,
    },
    (dir) => {
      const syn = parseSupabaseMigrationsSchema(path.join(dir, "migrations"), { useCache: false });
      const meta = syn.functions.get("calc_alpha");
      assert.ok(meta);
      assert.deepEqual(meta.params, ["p_id", "p_mode"], "OUT params must be excluded from callable input params");
    }
  );
});

test("Cat234.2: validateSqlFunctionTableReferences catches retired and unknown public tables", () => {
  const baseSchema = {
    tables: new Map([["pulse_jobs", new Set(["id", "client_id"])]]),
    views: new Set(["pulse_jobs_summary"]),
    functions: new Map([
      [
        "fn_bad_retired",
        {
          params: ["p_client_id"],
          hasVariadic: false,
          fileName: "9999_bad.sql",
          bodySql: "SELECT * FROM public.client_tab_records WHERE client_id = p_client_id;",
        },
      ],
      [
        "fn_bad_unknown",
        {
          params: ["p_client_id"],
          hasVariadic: false,
          fileName: "9999_bad.sql",
          bodySql: "DELETE FROM public.nonexistent_shadow_table WHERE client_id = p_client_id;",
        },
      ],
      [
        "fn_ok",
        {
          params: ["p_client_id"],
          hasVariadic: false,
          fileName: "9999_ok.sql",
          bodySql: "SELECT * FROM public.pulse_jobs j JOIN public.pulse_jobs_summary s ON s.id = j.id;",
        },
      ],
    ]),
  };
  const viols = validateSqlFunctionTableReferences(baseSchema);
  assert.equal(viols.length, 2);
  assert.ok(viols.some((v) => v.rule === "SQL_FUNCTION_RETIRED_TABLE" && v.message.includes("client_tab_records")));
  assert.ok(viols.some((v) => v.rule === "SQL_FUNCTION_UNKNOWN_TABLE" && v.message.includes("nonexistent_shadow_table")));
});

test("Cat234.3: scanAstSupabaseRpcAndExtendedChains catches RPC, embedded join, filter, array/var insert, and builder-var bugs", () => {
  const schema = parseSupabaseMigrationsSchema(path.join(APP_ROOT, "supabase", "migrations"));
  const badSrc = `
    async function demo(sb) {
      await sb.rpc("totally_missing_rpc", { p_a: 1 });
      await sb.rpc("save_job_with_children_tx", { p_client_id: "x", p_bogus_arg: true });
      await sb.from("pulse_job_invoices").select("id, ghost_rel(id)");
      await sb.from("pulse_job_invoices").select("id, pulse_jobs(no_such_job_col)");
      await sb.from("pulse_jobs").select("id").not("bad_not_col", "is", null);
      await sb.from("pulse_jobs").select("id").filter("bad_filter_col", "eq", 1);
      await sb.from("pulse_jobs").select("id").match({ bad_match_col: 1 });
      await sb.from("pulse_jobs").select("id").or("client_id.eq.1,bad_or_col.is.null");
      await sb.from("pulse_jobs").insert([{ bad_arr_col: 123 }]);
      const mapped = [1].map((x) => ({ bad_map_col: x }));
      await sb.from("pulse_jobs").upsert(mapped);
      let q = sb.from("pulse_jobs").select("id");
      q = q.eq("bad_builder_col", 1);
      return q;
    }
  `;
  const viols = scanAstSupabaseRpcAndExtendedChains(badSrc, "services/demo.js", { schema, enforceColumns: true });
  const rules = viols.map((v) => `${v.rule}:${v.message}`);
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_RPC_FUNCTION:") && r.includes("totally_missing_rpc")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_RPC_PARAM:") && r.includes("p_bogus_arg")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_EMBEDDED_TABLE:") && r.includes("ghost_rel")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_EMBEDDED_COLUMN:") && r.includes("no_such_job_col")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_COLUMN:") && r.includes("bad_not_col")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_COLUMN:") && r.includes("bad_filter_col")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_COLUMN:") && r.includes("bad_match_col")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_COLUMN:") && r.includes("bad_or_col")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_COLUMN:") && r.includes("bad_arr_col")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_COLUMN:") && r.includes("bad_map_col")));
  assert.ok(rules.some((r) => r.startsWith("UNKNOWN_COLUMN:") && r.includes("bad_builder_col")));
});

test("Cat234.4: scanAstCallAndReturnShapes catches options||{} unknown keys and un-awaited async calls", () => {
  withTempAppDir(
    {
      "services/modA.js": `
        export function withFallbackOpts(options) {
          const { knownA, knownB } = options || {};
          return { knownA, knownB };
        }
        export async function fetchPayload() {
          return { ok: true, items: [1, 2] };
        }
      `,
      "services/modB.js": `
        import { withFallbackOpts, fetchPayload } from "./modA.js";
        export async function run() {
          withFallbackOpts({ knownA: 1, bogusKey: 2 });
          const { ok } = fetchPayload();
          const direct = fetchPayload().items;
          const p = fetchPayload();
          const chainedOk = await p.then((r) => r.ok);
          const allOk = await Promise.all([fetchPayload()]);
          return { ok, direct, chainedOk, allOk };
        }
      `,
    },
    (dir) => {
      const res = scanAstCallAndReturnShapes(dir, { scanDirs: ["services"] });
      assert.ok(
        res.violations.some((v) => v.rule === "AST_CALL_UNKNOWN_OPTION_KEY" && v.message.includes("bogusKey")),
        `Expected AST_CALL_UNKNOWN_OPTION_KEY, got: ${JSON.stringify(res.violations)}`
      );
      const missingAwaits = res.violations.filter((v) => v.rule === "AST_MISSING_AWAIT_ON_ASYNC_CALL");
      assert.equal(missingAwaits.length, 2, `Expected exactly 2 AST_MISSING_AWAIT_ON_ASYNC_CALL (allowing .then and Promise.all), got: ${JSON.stringify(missingAwaits)}`);
    }
  );
});

test("Cat234.5: scanSourceForUncheckedSupabaseMutations rejects shadowed inner error variables", () => {
  const shadowedSrc = `
    async function badShadow(sb) {
      const { error } = await sb.from("pulse_jobs").update({ status: "done" }).eq("id", "1");
      try {
        doWork();
      } catch (error) {
        console.error(error);
      }
      const fn = (error) => console.error(error);
      return fn;
    }
  `;
  const viols = scanSourceForUncheckedSupabaseMutations(shadowedSrc, "services/shadow.js");
  assert.equal(viols.length, 1);
  assert.equal(viols[0].rule, "UNCHECKED_SUPABASE_MUTATION_ERROR");

  const validSrc = `
    async function okOuter(sb) {
      const { error } = await sb.from("pulse_jobs").update({ status: "done" }).eq("id", "1");
      if (error) throw error;
    }
  `;
  assert.equal(scanSourceForUncheckedSupabaseMutations(validSrc, "services/ok.js").length, 0);
});

test("Cat234.6: audit-track5 helpers tighten method parsing, catch thin fetch wrappers, and flag unguarded PMA jargon", () => {
  const routeSrc = `
    export default function handler(req, res) {
      if (req.method !== "GET" && req.method !== "POST") {
        return res.status(405).json({ error: "Method not allowed. Use GET, POST, or DELETE later." });
      }
      return res.status(200).json({ ok: true });
    }
  `;
  const accepted = extractAcceptedMethods(routeSrc);
  assert.deepEqual([...accepted].sort(), ["GET", "POST"]);

  const wrapperSrc = `
    async function postJson(url, body) {
      return fetch(url, { method: "POST", body: JSON.stringify(body) });
    }
    async function submit() {
      return postJson("/api/nonexistent/route", { ok: true });
    }
  `;
  const calls = scanThinFetchWrapperCalls(wrapperSrc, "components/Foo.jsx");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/nonexistent/route");
  assert.equal(calls[0].method, "POST");

  const leakyJsx = `
    export function Panel({ isSysAdmin }) {
      return (
        <div>
          <span>InvComp summary</span>
          <AdminSettingNoteTooltip cell="KeyInfo!B2" />
          {isSysAdmin && <span>KeyInfo!B2</span>}
        </div>
      );
    }
  `;
  const leaks = scanPmaNonAdminSpreadsheetJargon(leakyJsx, "components/Panel.jsx");
  assert.equal(leaks.length, 1);
  assert.ok(leaks[0].literal.includes("InvComp"));
});

test("Cat234.7: in-memory-supabase strictSchema enforces RPC existence, RPC param names, and .or/.match/.filter columns", async () => {
  const sb = createInMemorySupabase(
    { pulse_jobs: [{ id: "j1", client_id: "c1", job_name: "Alpha" }] },
    { strictSchema: true }
  );

  const missingRpc = await sb.rpc("nonexistent_stage9_rpc", { p_x: 1 });
  assert.equal(missingRpc.error?.code, "PGRST202");

  const badParamRpc = await sb.rpc("save_job_with_children_tx", {
    p_client_id: "c1",
    p_bogus_param: 1,
  });
  assert.equal(badParamRpc.error?.code, "PGRST202");
  assert.ok(badParamRpc.error?.message.includes("p_bogus_param"));

  const badOr = await sb.from("pulse_jobs").select("id").or("bogus_col.eq.1");
  assert.equal(badOr.error?.code, "42703");

  const badMatch = await sb.from("pulse_jobs").select("id").match({ bogus_col: 1 });
  assert.equal(badMatch.error?.code, "42703");

  const badFilter = await sb.from("pulse_jobs").select("id").filter("bogus_col", "eq", 1);
  assert.equal(badFilter.error?.code, "42703");

  // Unmigrated mock RPC still works ONLY when explicitly flagged with allowUnmigratedRpc
  sb.__registerRpc("synthetic_test_rpc", async () => ({ data: { ok: true }, error: null }), {
    allowUnmigratedRpc: true,
  });
  const okSynthetic = await sb.rpc("synthetic_test_rpc", {});
  assert.equal(okSynthetic.error, null);
  assert.equal(okSynthetic.data?.ok, true);
});
