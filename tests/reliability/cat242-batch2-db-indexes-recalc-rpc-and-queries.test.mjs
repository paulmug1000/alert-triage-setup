import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";
import { parseSupabaseMigrationsSchema } from "../../scripts/lib/supabaseSchemaParser.mjs";
import {
  BRIDGE_RELATIONAL_SYNC_TABLES,
  RELATIONAL_DOMAIN_TABLES,
  CLIENT_PROBE_TABLES_BY_KIND,
} from "../../services/relationalDomainTables.js";
import {
  patchSystemConfigJsonb,
  mutateSystemConfigJsonbWithLock,
} from "../../services/systemConfigAtomicService.js";
import { listPmaNotes } from "../../services/pulseNotesService.js";
import { renameTenantClient } from "../../services/tenantRenameService.js";
import { SYSTEM_VERSION } from "../../config/version.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else if (/\.(js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

test("Cat242.1: SYSTEM_VERSION >= 3.147 & migration 0087 achieves 100% (client_id, updated_at) index coverage + RPC hardening", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.147, `Expected SYSTEM_VERSION >= 3.147, got ${SYSTEM_VERSION}`);

  const sql0087 = readRel("supabase/migrations/0087_batch2_indexes_recalc_rpc_and_jsonb_locks.sql");
  const sqlNoComments = sql0087.replace(/--[^\n]*/g, "");
  assert.ok(!/\bclient_jobs\b/i.test(sqlNoComments), "0087 must never reference dropped client_jobs table");

  // Validate all index names in 0087 are <= 63 chars
  const migDir = path.join(ROOT, "supabase/migrations");
  const sqlAll = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => fs.readFileSync(path.join(migDir, f), "utf8"))
    .join("\n");
  const idxRe =
    /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\s+ON\s+(?:public\.)?([a-z0-9_]+)\s*(?:USING\s+[a-z]+\s*)?\(([^)]+)\)/gi;
  const idxByTable = {};
  for (const m of sqlAll.matchAll(idxRe)) {
    const [, idxName, tbl, cols] = m;
    if (!idxByTable[tbl]) idxByTable[tbl] = [];
    idxByTable[tbl].push({ idxName, cols: cols.replace(/\s+/g, " ").trim() });
  }
  for (const m of sql0087.matchAll(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi)) {
    assert.ok(m[1].length <= 63, `Index name exceeds 63 chars: ${m[1]} (${m[1].length})`);
  }

  // 100% of relationalDomainTables.js tables must have (client_id, updated_at) index
  const allRdt = new Set([
    ...BRIDGE_RELATIONAL_SYNC_TABLES,
    ...Object.values(RELATIONAL_DOMAIN_TABLES).flat(),
    ...Object.values(CLIENT_PROBE_TABLES_BY_KIND).flat(),
  ]);
  const missing = [];
  for (const tbl of [...allRdt].sort()) {
    const idxs = idxByTable[tbl] || [];
    if (!idxs.some((i) => /^client_id\s*,\s*updated_at\b/i.test(i.cols))) {
      missing.push(tbl);
    }
  }
  assert.deepEqual(missing, [], `Tables missing (client_id, updated_at) index: ${missing.join(", ")}`);

  // Verify targeted partial/composite/TTL indexes exist
  for (const name of [
    "idx_pulse_jobs_external_links_id",
    "idx_pulse_jobs_cname_ext_links_id",
    "idx_bank_recon_items_cid_recon_id",
    "idx_pulse_metric_series_cid_scen_id",
    "idx_pulse_discrepancies_client_id_id",
    "idx_pulse_pipeline_snaps_cid_id",
    "idx_pulse_pipeline_snap_items_cid_id",
    "idx_pulse_automation_logs_logged_at",
  ]) {
    assert.ok(sql0087.includes(name), `Missing expected index ${name}`);
  }

  // Verify commit_recalc_core_outputs_tx hardening (v_obs >= 0 + 8 IS DISTINCT FROM guards + unconditional DAG RETURNING)
  const commitStart = sql0087.indexOf("CREATE OR REPLACE FUNCTION public.commit_recalc_core_outputs_tx");
  const commitEnd = sql0087.indexOf("REVOKE ALL ON FUNCTION public.commit_recalc_core_outputs_tx");
  const commitBody = sql0087.slice(commitStart, commitEnd);
  assert.match(commitBody, /IF FOUND AND v_obs >= 0 AND v_existing_dirty > GREATEST\(v_obs, v_existing_clean\) THEN/);
  const distinctCount = (commitBody.match(/IS DISTINCT FROM/g) || []).length;
  assert.equal(distinctCount, 8, `Expected 8 IS DISTINCT FROM guards, got ${distinctCount}`);
  const dagInsertIdx = commitBody.indexOf("INSERT INTO public.pulse_calc_dag_states");
  const dagAfter = commitBody.slice(dagInsertIdx);
  assert.ok(!dagAfter.includes("IS DISTINCT FROM"), "pulse_calc_dag_states DO UPDATE must remain unconditional for RETURNING");
  assert.match(dagAfter, /RETURNING inputs_dirty_seq, calc_clean_seq INTO v_existing_dirty, v_existing_clean;/);

  // Verify patch_system_config_jsonb_tx security
  assert.match(sql0087, /CREATE OR REPLACE FUNCTION public\.patch_system_config_jsonb_tx\(/);
  assert.match(sql0087, /REVOKE ALL ON FUNCTION public\.patch_system_config_jsonb_tx\([\s\S]*?\) FROM PUBLIC, anon, authenticated;/);
  assert.match(sql0087, /GRANT EXECUTE ON FUNCTION public\.patch_system_config_jsonb_tx\([\s\S]*?\) TO postgres, service_role;/);
  assert.match(sql0087, /NOTIFY pgrst, 'reload schema';/);

  // Ensure schema parser parses all 87 migrations cleanly
  const schema = parseSupabaseMigrationsSchema(migDir);
  assert.ok(schema.tables.size >= 84);
});

test("Cat242.2: pureRelationalRecalcRunner removes 2500 bypass, reuses preparedRawArtifacts, orders job recs by (job_id, period_ym), and checks v_obs >= 0", () => {
  const src = readRel("services/calcEngine/pureRelationalRecalcRunner.js");
  assert.match(src, /const MAX_ATOMIC_RECALC_RPC_ROWS = 25000;/);
  assert.match(src, /totalCoreRows <= MAX_ATOMIC_RECALC_RPC_ROWS/);
  assert.doesNotMatch(src, /totalCoreRows <= 2500\b/);
  assert.match(src, /preparedRawArtifacts = null/);
  assert.match(src, /preparedRawArtifacts:\s*prepRawS5/);
  assert.match(src, /\.order\("job_id", \{ ascending: true \}\)\s*\.order\("period_ym", \{ ascending: true \}\)/);
  const obsChecks = src.match(/observedDirtySeq >= 0 &&/g) || [];
  assert.ok(obsChecks.length >= 2, `Expected >=2 observedDirtySeq >= 0 checks, got ${obsChecks.length}`);
  assert.doesNotMatch(src, /observedDirtySeq > 0 &&/);
});

test("Cat242.3: patchSystemConfigJsonb merges concurrent sub-keys safely in both RPC and JS fallback modes", async () => {
  // 1. JS fallback mode (missing RPC PGRST202)
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      system_config: [
        {
          key: "eom_revenue_checks_state",
          value: {
            seededAt: "2026-01-01T00:00:00.000Z",
            checks: {
              "Client A::2026-11": { clientName: "Client A", notes: { inv1: "keep me" }, totalVariance: 10 },
            },
          },
        },
        {
          key: "eom_reporting_control_state",
          value: {
            seededAt: "2026-01-01T00:00:00.000Z",
            configsByClient: { "Client A": { folderUrl: "https://drive/a" } },
            narrativeDrafts: { "client a::2026-11": { status: "drafted" } },
            chartRefs: [{ code: "[Chart1]", range: "A1:B2", label: "Chart 1" }],
          },
        },
        {
          key: "user_session_revocations",
          value: {
            "expired@co.uk": 100,
            "active@co.uk": 999999,
          },
        },
      ],
    },
  });

  // Missing RPC triggers JS fallback seamlessly
  supabase.__registerRpc("patch_system_config_jsonb_tx", async () => ({
    data: null,
    error: { code: "PGRST202", message: "Could not find the function patch_system_config_jsonb_tx" },
  }));

  // Concurrent updates to Client A (preserving notes) & Client B
  await Promise.all([
    patchSystemConfigJsonb({
      supabase,
      key: "eom_revenue_checks_state",
      topPatch: { updatedAt: "2026-12-01T00:00:00.000Z" },
      nestedPatches: {
        checks: {
          "Client A::2026-11": { clientName: "Client A", notes: { inv2: "new note" }, totalVariance: 0 },
        },
      },
      preserveSubNotes: true,
    }),
    patchSystemConfigJsonb({
      supabase,
      key: "eom_revenue_checks_state",
      topPatch: { updatedAt: "2026-12-01T00:00:01.000Z" },
      nestedPatches: {
        checks: {
          "Client B::2026-11": { clientName: "Client B", notes: {}, totalVariance: 5 },
        },
      },
      preserveSubNotes: true,
    }),
  ]);

  const { data: revRow } = await supabase
    .from("system_config")
    .select("value")
    .eq("key", "eom_revenue_checks_state")
    .maybeSingle();
  assert.equal(revRow.value.checks["Client A::2026-11"].notes.inv1, "keep me");
  assert.equal(revRow.value.checks["Client A::2026-11"].notes.inv2, "new note");
  assert.equal(revRow.value.checks["Client B::2026-11"].totalVariance, 5);

  // Revocation numeric cutoff pruning + insert
  const revRes = await patchSystemConfigJsonb({
    supabase,
    key: "user_session_revocations",
    topPatch: { "new@co.uk": 1000000 },
    minNumericCutoff: 500,
  });
  assert.equal(revRes.ok, true);
  assert.equal(revRes.viaRpc, false);
  assert.equal(revRes.value["expired@co.uk"], undefined);
  assert.equal(revRes.value["active@co.uk"], 999999);
  assert.equal(revRes.value["new@co.uk"], 1000000);

  // mutateSystemConfigJsonbWithLock preserves sibling keys on chartRefs mutation
  const mutRes = await mutateSystemConfigJsonbWithLock({
    supabase,
    key: "eom_reporting_control_state",
    mutatorFn: (cur) => ({
      ...cur,
      chartRefs: [...(cur.chartRefs || []), { code: "[Chart2]", range: "C1:D2", label: "Chart 2" }],
    }),
  });
  assert.equal(mutRes.ok, true);
  assert.equal(mutRes.value.chartRefs.length, 2);
  assert.equal(mutRes.value.configsByClient["Client A"].folderUrl, "https://drive/a");
  assert.equal(mutRes.value.narrativeDrafts["client a::2026-11"].status, "drafted");

  // 2. RPC success path
  const seenRpcArgs = [];
  supabase.__registerRpc("patch_system_config_jsonb_tx", async (args) => {
    seenRpcArgs.push(args);
    return { data: { ok: true, key: args.p_key, value: { merged: true } }, error: null };
  });
  const rpcRes = await patchSystemConfigJsonb({
    supabase,
    key: "eom_reporting_control_state",
    nestedPatches: { narrativeDrafts: { "x::2026-12": { status: "final" } } },
  });
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.viaRpc, true);
  assert.equal(seenRpcArgs.length, 1);
  assert.equal(seenRpcArgs[0].p_key, "eom_reporting_control_state");
});

test("Cat242.4: tenantRenameService advances eom_cycles_and_tasks past row-0 errors across >1000 rows & batches alert_memory/pma_tasks", async () => {
  const clientId = makeSyntheticUuid(24204);
  const eomRows = Array.from({ length: 1005 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    client_name: "Legacy Name",
    tasks_payload: i === 0 || i === 1003 ? { clientName: "Legacy Name" } : {},
    narrative_payload: {},
  }));
  const alertRows = [
    { id: makeSyntheticUuid(24211), client_name: "Legacy Name", data_snapshot: {} },
    { id: makeSyntheticUuid(24212), client_name: "Legacy Name", data_snapshot: { clientName: "Legacy Name" } },
  ];
  const taskRows = [
    { id: makeSyntheticUuid(24221), client_name: "Legacy Name", task_key: "other||1", data_snapshot: {} },
    { id: makeSyntheticUuid(24222), client_name: "Legacy Name", task_key: "Legacy Name||2", data_snapshot: { clientName: "Legacy Name" } },
  ];

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: "Legacy Name",
          normalized_key: "legacy_name",
          status: "live",
          master_sheet_id: "m-242",
          client_sheet_id: "s-242",
          metadata: {},
        },
      ],
      eom_cycles_and_tasks: eomRows,
      alert_memory: alertRows,
      pma_tasks: taskRows,
      users: [],
    },
  });

  // Return RPC v2 ok so only JS post-steps run
  supabase.__registerRpc("rename_tenant_client_core_tx", async () => ({
    data: { ok: true, rpc_version: 2, updated_tables: ["clients"] },
    error: null,
  }));

  // Force a row-level error on the VERY FIRST eom row update to verify cursor still advances past row 1000!
  const origFrom = supabase.from.bind(supabase);
  let failedOnce = false;
  supabase.from = (tbl) => {
    const q = origFrom(tbl);
    if (tbl === "eom_cycles_and_tasks") {
      const origUpdate = q.update.bind(q);
      q.update = (patch) => {
        const uq = origUpdate(patch);
        const origEq = uq.eq.bind(uq);
        uq.eq = (col, val) => {
          if (col === "id" && !failedOnce) {
            failedOnce = true;
            return Promise.resolve({ error: { message: "simulated row-0 failure" } });
          }
          return origEq(col, val);
        };
        return uq;
      };
    }
    return q;
  };

  const res = await renameTenantClient({
    clientId,
    oldClientName: "Legacy Name",
    newClientName: "Renamed Co",
  });
  assert.equal(res.newClientName, "Renamed Co");
  assert.equal(res.alertMemoryRowsUpdated, 2);
  assert.equal(res.pmaTasksRowsUpdated, 2);

  const afterAlerts = supabase.__getRows("alert_memory");
  assert.ok(afterAlerts.every((r) => r.client_name === "Renamed Co"));
  assert.equal(afterAlerts[1].data_snapshot.clientName, "Renamed Co");

  const afterTasks = supabase.__getRows("pma_tasks");
  assert.ok(afterTasks.every((r) => r.client_name === "Renamed Co"));
  assert.equal(afterTasks[1].task_key, "Renamed Co||2");

  const afterEom = supabase.__getRows("eom_cycles_and_tasks");
  assert.equal(afterEom[1003].client_name, "Renamed Co", "Cursor must advance past row 1000 even when an earlier row warns");
  assert.equal(afterEom[1003].tasks_payload.clientName, "Renamed Co");
  assert.equal(afterEom[1004].client_name, "Renamed Co");
});

test("Cat242.5: listPmaNotes authorizes BEFORE limit, cron prunes pulse_automation_logs 180d, and 0 unordered fetchAllPagedRows remain", async () => {
  const authNoteId = makeSyntheticUuid(24250);
  const notes = [];
  // 250 newer unauthorized notes
  for (let i = 0; i < 250; i++) {
    notes.push({
      id: makeSyntheticUuid(24300 + i),
      client_name: "Other Client",
      scope_type: "job",
      entity_type: "job",
      entity_key: `job-${i}`,
      body: "Other",
      status: "open",
      visibility_scope: "standard",
      notify_manager: true,
      created_at: new Date(Date.UTC(2026, 11, 20, 12, 0, i)).toISOString(),
      deleted_at: null,
    });
  }
  // 1 older authorized note that used to be dropped by pre-auth .limit(200)
  notes.push({
    id: authNoteId,
    client_name: "My Client",
    scope_type: "job",
    entity_type: "job",
    entity_key: "job-mine",
    body: "Authorized older note",
    status: "open",
    visibility_scope: "standard",
    notify_manager: true,
    created_at: new Date(Date.UTC(2026, 10, 1, 0, 0, 0)).toISOString(),
    deleted_at: null,
  });

  resetOfflineHarness({
    supabaseSeed: {
      pulse_notes: notes,
      pulse_note_replies: [],
    },
  });

  const res = await listPmaNotes({
    sessionUser: {
      email: "cm@pulse.co.uk",
      role: "ClientManager",
      isAdmin: false,
      isReadOnly: false,
      assignedClients: ["My Client"],
    },
    statusFilter: "open",
    limit: 200,
  });
  assert.equal(res.notes.length, 1);
  assert.equal(res.notes[0].id, authNoteId);
  assert.equal(res.counts.open, 1);
  assert.equal(res.counts.all, 1);

  // Verify cron.js includes pulse_automation_logs 180d retention sweep
  const cronSrc = readRel("pages/api/cron.js");
  assert.match(cronSrc, /\.from\("pulse_automation_logs"\)\s*\.delete\(\{ count: "exact" \}\)\s*\.lt\("logged_at", cutoff180d\)/);
  assert.match(cronSrc, /prunedAutomationLogs/);

  // Verify 0 unordered direct fetchAllPagedRows(.from(...)) calls remain across services/ pages/api/ scripts/
  const files = [
    ...walkFiles(path.join(ROOT, "services")),
    ...walkFiles(path.join(ROOT, "pages/api")),
    ...walkFiles(path.join(ROOT, "scripts")),
  ];
  const offenders = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    let idx = 0;
    while ((idx = src.indexOf("fetchAllPagedRows(", idx)) !== -1) {
      let depth = 0;
      let end = idx + "fetchAllPagedRows".length;
      for (; end < src.length; end++) {
        if (src[end] === "(") depth++;
        else if (src[end] === ")") {
          depth--;
          if (depth === 0) {
            end++;
            break;
          }
        }
      }
      const callText = src.slice(idx, end);
      if (callText.includes(".from(") && !/\.order\s*\(/.test(callText)) {
        offenders.push(path.relative(ROOT, f).replace(/\\/g, "/"));
      }
      idx = end;
    }
  }
  assert.deepEqual(offenders, [], `Found unordered fetchAllPagedRows calls: ${offenders.join(", ")}`);
});
