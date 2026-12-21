import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getSharedMailTransporter, _resetMailTransportersForTest } from "../../services/mailTransport.js";
import {
  replaceDomainDiscrepanciesRows_,
  _resetAtomicDiscrepancyRpcStateForTest,
} from "../../services/relationalComparisonEngine.js";

const APP_ROOT = path.resolve(process.cwd());

export const name = "cat152-stage3-redis-smtp-atomic-rpc";

export async function run() {
  // 1. Shared pooled mail transporter reuses identical configs and returns null without password
  _resetMailTransportersForTest();
  const dummyUser = `test-${crypto.randomUUID()}@example.invalid`;
  const dummyPass1 = crypto.randomUUID();
  const dummyPass2 = crypto.randomUUID();
  assert.equal(getSharedMailTransporter({ user: dummyUser, pass: "" }), null);
  const t1 = getSharedMailTransporter({ user: dummyUser, pass: dummyPass1 });
  const t2 = getSharedMailTransporter({ user: dummyUser, pass: dummyPass1 });
  const t3 = getSharedMailTransporter({ user: dummyUser, pass: dummyPass2 });
  assert.ok(t1);
  assert.equal(t1, t2, "Identical SMTP credentials must reuse the same pooled transporter");
  assert.notEqual(t1, t3, "Different SMTP credentials must get distinct pooled transporters");
  _resetMailTransportersForTest();

  // 2. Verify no duplicate createTransport calls remain outside services/mailTransport.js
  const refactoredFiles = [
    "pages/api/setup/client-invite.js",
    "services/alertsParityWatchdogService.js",
    "services/authService.js",
    "services/connectionNotifier.js",
    "services/dailyAlertsNotifier.js",
    "services/pulseNotesService.js",
    "services/sheetsClient.js",
    "services/systemHealthWatchdog.js",
  ];
  for (const rel of refactoredFiles) {
    const src = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
    assert.ok(!src.includes("createTransport("), `${rel} must use getSharedMailTransporter instead of nodemailer.createTransport`);
  }

  // 3. Redis client gates debug log behind REDIS_DEBUG and omits pingInterval on Vercel
  const redisSrc = fs.readFileSync(path.join(APP_ROOT, "services/redisClient.js"), "utf8");
  assert.ok(redisSrc.includes("REDIS_DEBUG"), "redisClient.js must gate debug config logging behind REDIS_DEBUG");
  assert.ok(redisSrc.includes("IS_SERVERLESS"), "redisClient.js must disable pingInterval in serverless environments");

  // 4. Migration 0065 exists with SECURITY DEFINER, pinned search_path, and service_role-only grants
  const migSql = fs.readFileSync(
    path.join(APP_ROOT, "supabase/migrations/0065_atomic_discrepancy_replace_rpc.sql"),
    "utf8"
  );
  assert.ok(migSql.includes("replace_client_domain_discrepancies_tx"));
  assert.ok(migSql.includes("SET search_path = public, pg_temp"));
  assert.ok(migSql.includes("REVOKE ALL ON FUNCTION"));
  assert.ok(migSql.includes("GRANT EXECUTE ON FUNCTION"));

  // 5. replaceDomainDiscrepanciesRows_ prefers atomic RPC and falls back cleanly on PGRST202
  _resetAtomicDiscrepancyRpcStateForTest();
  const sampleRow = {
    client_id: "00000000-0000-4000-8000-000000000001",
    client_name: "Demo",
    domain: "inv",
    crm_mode: "",
    side: "meta",
    row_index: 0,
    entity_key: "meta",
    is_flagged: false,
  };

  // Case A: RPC succeeds -> zero direct delete/insert calls needed
  let rpcCalls = 0;
  let directCalls = 0;
  const mockSbRpcOk = {
    from: (table) => {
      if (table === "pulse_discrepancies") {
        // Check Stage 4 schema probe only selects limit(1)
        const probeChain = {
          select: () => ({
            limit: async () => ({ data: [{ id: "1" }], error: null }),
          }),
          delete: () => {
            directCalls++;
            return probeChain;
          },
          insert: async () => {
            directCalls++;
            return { error: null };
          },
        };
        return probeChain;
      }
      return {
        select: () => ({
          limit: async () => ({ data: [{ id: "1" }], error: null }),
        }),
      };
    },
    rpc: async (fnName, params) => {
      rpcCalls++;
      assert.equal(fnName, "replace_client_domain_discrepancies_tx");
      assert.equal(params.p_domain, "inv");
      assert.equal(params.p_rows.length, 1);
      return { data: { deletedCount: 0, insertedCount: 1 }, error: null };
    },
  };
  await replaceDomainDiscrepanciesRows_(mockSbRpcOk, sampleRow.client_id, "inv", "", [sampleRow]);
  assert.equal(rpcCalls, 1);
  assert.equal(directCalls, 0);

  // Case B: RPC missing (PGRST202) -> seamless fallback to delete + insert
  _resetAtomicDiscrepancyRpcStateForTest();
  let deleted = false;
  let insertedCount = 0;
  const mockSbFallback = {
    from: (table) => {
      const chain = {
        select: () => ({
          limit: async () => ({ data: [{ id: "1" }], error: null }),
        }),
        delete: () => chain,
        eq: () => chain,
        then: (resolve) => {
          if (table === "pulse_discrepancies") deleted = true;
          return resolve({ error: null });
        },
        insert: async (chunk) => {
          insertedCount += chunk.length;
          return { error: null };
        },
      };
      return chain;
    },
    rpc: async () => ({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function public.replace_client_domain_discrepancies_tx" },
    }),
  };
  await replaceDomainDiscrepanciesRows_(mockSbFallback, sampleRow.client_id, "inv", "", [sampleRow]);
  assert.equal(deleted, true, "Fallback path must delete existing domain discrepancies");
  assert.equal(insertedCount, 1, "Fallback path must insert replacement rows");
  _resetAtomicDiscrepancyRpcStateForTest();

  return { passed: true, checks: 5 };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("cat152-stage3-redis-smtp-atomic-rpc.test.mjs")) {
  run()
    .then((res) => {
      console.log(`PASS ${name}:`, JSON.stringify(res));
    })
    .catch((err) => {
      console.error(`FAIL ${name}:`, err);
      process.exit(1);
    });
}
