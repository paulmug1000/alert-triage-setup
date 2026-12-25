import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { scanSourceForUncheckedSupabaseMutations } from "../../scripts/lib/astSupabaseMutationGuards.mjs";
import { validateForeignKeyCoveringIndexes } from "../../scripts/check-stage-static-guards.mjs";
import { parseSupabaseMigrationsSchema } from "../../scripts/lib/supabaseSchemaParser.mjs";
import { assertSeniorOutgoingsMutationAllowed } from "../../services/outgoingFyVisibilityService.js";
import { redactIntegrationsStatusForUser } from "../../utils/helpersJobsAndAlerts.js";

const APP_ROOT = process.cwd();

async function run() {
  let passed = 0;
  const check = async (name, fn) => {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  };

  console.log("Cat208: 5-sweep guards and fixes");

  await check("208.1 AST guard catches unchecked Supabase mutations and allows checked patterns", () => {
    const badSrc = `
      async function f(sb, arr) {
        await sb.from("pulse_jobs").update({ a: 1 }).eq("id", "1");
        await sb.from("pulse_jobs").insert({ a: 1 });
        await sb.from("pulse_jobs").upsert({ a: 1 });
        await sb.from("pulse_jobs").delete().eq("id", "1");
        await sb.rpc("my_rpc", { x: 1 });
        const { data } = await sb.from("pulse_jobs").update({ a: 1 }).select("id");
        void data;
        const { error } = await sb.from("pulse_jobs").delete().eq("id", "2");
        await sb.from("pulse_jobs").update({ a: 2 }).then(() => {});
        await Promise.all([sb.from("pulse_jobs").delete().eq("id", "3")]);
        await Promise.all(arr.map((x) => sb.from("pulse_jobs").update({ a: x })));
      }
    `;
    const bad = scanSourceForUncheckedSupabaseMutations(badSrc, "services/sample-bad.js");
    assert.equal(bad.length, 10, `Expected 10 violations, got ${bad.length}: ${JSON.stringify(bad)}`);

    const goodSrc = `
      async function g(sb, arr) {
        const { error: e1 } = await sb.from("pulse_jobs").update({ a: 1 }).eq("id", "1");
        if (e1) throw new Error(e1.message);
        let q = sb.from("pulse_jobs").delete();
        q = q.eq("id", "2");
        const { error: e2 } = await q;
        if (e2) throw new Error(e2.message);
        const [r1, r2] = await Promise.all([
          sb.from("pulse_jobs").update({ a: 1 }),
          sb.from("pulse_jobs").delete().eq("id", "3"),
        ]);
        if (r1.error) throw new Error(r1.error.message);
        if (r2?.error) throw new Error(r2.error.message);
        const mapRes = await Promise.all(arr.map((x) => sb.from("pulse_jobs").update({ a: x })));
        for (const r of mapRes) {
          if (r?.error) throw new Error(r.error.message);
        }
        await sb.from("pulse_jobs").update({ a: 9 }).then(({ error }) => {
          if (error) console.warn(error.message);
        });
        const { error: rpcErr } = await sb.rpc("my_rpc", { x: 1 });
        if (rpcErr) throw new Error(rpcErr.message);
        const norm = Array.from(new Set([1, 2]));
        return norm;
      }
    `;
    const good = scanSourceForUncheckedSupabaseMutations(goodSrc, "services/sample-good.js");
    assert.equal(good.length, 0, `Expected 0 violations, got ${JSON.stringify(good)}`);
  });

  await check("208.2 Migration 0072 adds all 7 FK covering indexes and static FK guard passes", () => {
    const migPath = path.join(APP_ROOT, "supabase", "migrations", "0072_missing_fk_covering_indexes.sql");
    assert.ok(fs.existsSync(migPath), "Expected 0072_missing_fk_covering_indexes.sql to exist");
    const migSql = fs.readFileSync(migPath, "utf8");
    for (const idx of [
      "idx_tenant_integrations_client_id",
      "idx_client_setup_state_client_id",
      "idx_pulse_crm_overrides_job_id",
      "idx_pulse_job_commission_instalments_retainer_period",
      "idx_pulse_job_commission_instalments_direct_cost",
      "idx_pulse_commission_payee_aliases_employee",
      "idx_pulse_commission_payee_aliases_outgoing_item",
    ]) {
      assert.ok(migSql.includes(idx), `Missing index ${idx} in migration 0072`);
    }
    const schema = parseSupabaseMigrationsSchema(path.join(APP_ROOT, "supabase", "migrations"));
    const fkViolations = validateForeignKeyCoveringIndexes(APP_ROOT, schema);
    assert.equal(fkViolations.length, 0, `Unexpected unindexed FKs: ${JSON.stringify(fkViolations)}`);
  });

  await check("208.3 assertSeniorOutgoingsMutationAllowed blocks Senior on restricted candidate names and allows Admin", async () => {
    const seniorUser = { role: "Senior (Restricted)", isSenior: true, isAdmin: false, isReadOnly: false };
    const adminUser = { role: "Admin", isAdmin: true, isReadOnly: false };

    const blockedIncoming = await assertSeniorOutgoingsMutationAllowed(seniorUser, {
      candidateNames: ["Directors Dividends"],
    });
    assert.equal(blockedIncoming.allowed, false);
    assert.equal(blockedIncoming.status, 403);

    const allowedIncoming = await assertSeniorOutgoingsMutationAllowed(seniorUser, {
      candidateNames: ["Office Software"],
    });
    assert.equal(allowedIncoming.allowed, true);

    const adminAllowed = await assertSeniorOutgoingsMutationAllowed(adminUser, {
      candidateNames: ["Directors Dividends"],
    });
    assert.equal(adminAllowed.allowed, true);
  });

  await check("208.4 redactIntegrationsStatusForUser scrubs crmStatus without mutating source object", () => {
    const source = {
      sharedXero: null,
      allClients: [
        {
          clientName: "Acme Ltd",
          accountingTool: "xero",
          crmTool: "excel",
          integrations: {
            excel: {
              connected: true,
              lastError: "Graph API 500 secret detail",
              metadata: {
                azureTenantId: "az-tenant-123",
                azureClientId: "az-client-456",
                driveId: "drv-1",
                fileId: "fil-1",
                url: "https://onedrive.example/secret",
                lastError: "meta err",
              },
            },
          },
          crmStatus: {
            connected: true,
            lastError: "Graph API 500 secret detail",
            metadata: {
              azureTenantId: "az-tenant-123",
              azureClientId: "az-client-456",
              driveId: "drv-1",
              fileId: "fil-1",
              url: "https://onedrive.example/secret",
              lastError: "meta err",
            },
          },
        },
      ],
    };

    const redacted = redactIntegrationsStatusForUser(
      source,
      { role: "ClientUser", isAdmin: false, assignedClients: ["Acme Ltd"] },
      (a, b) => a === b,
      { allowPmaDetails: false }
    );
    const crm = redacted.allClients[0].crmStatus;
    assert.equal(crm.lastError, undefined, "crmStatus.lastError must be stripped for non-admin");
    assert.equal(crm.metadata.azureTenantId, undefined, "crmStatus.metadata.azureTenantId must be stripped");
    assert.equal(crm.metadata.azureClientId, undefined, "crmStatus.metadata.azureClientId must be stripped");
    assert.equal(crm.metadata.lastError, undefined, "crmStatus.metadata.lastError must be stripped");
    assert.equal(crm.metadata.driveId, undefined, "crmStatus.metadata.driveId must be stripped when !allowPmaDetails");
    assert.equal(crm.metadata.fileId, undefined, "crmStatus.metadata.fileId must be stripped when !allowPmaDetails");
    assert.equal(crm.metadata.url, undefined, "crmStatus.metadata.url must be stripped when !allowPmaDetails");
    // Original cached object must remain unmutated
    assert.equal(source.allClients[0].crmStatus.lastError, "Graph API 500 secret detail");
  });

  await check("208.5 API security & contract source assertions", () => {
    const testSource = fs.readFileSync(path.join(APP_ROOT, "pages/api/integrations/test-source.js"), "utf8");
    assert.ok(testSource.includes("assertPortalClientIntegrationConnectAllowed"), "test-source must check connect gate");
    assert.ok(testSource.includes("Senior (Restricted)"), "test-source must block Senior (Restricted)");

    const reconStep4 = fs.readFileSync(path.join(APP_ROOT, "components/cash/recon/ReconStep4CloseAndPush.jsx"), "utf8");
    assert.ok(!reconStep4.includes("requiresConfirmation"), "dead requiresConfirmation must be removed");
    assert.ok(reconStep4.includes("json.error"), "ReconStep4CloseAndPush must read json.error");

    const alertView = fs.readFileSync(path.join(APP_ROOT, "components/AlertSelectionView.jsx"), "utf8");
    assert.ok(!alertView.includes("data.tasksAdded"), "nonexistent data.tasksAdded must be removed");

    for (const rel of [
      "pages/api/auth/oauth/google.js",
      "pages/api/auth/oauth/microsoft.js",
      "pages/api/auth/oauth/google/callback.js",
      "pages/api/auth/oauth/microsoft/callback.js",
    ]) {
      const s = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
      assert.ok(s.includes('req.method !== "GET"'), `${rel} must reject non-GET requests`);
    }
  });

  console.log(`\nCat208 passed (${passed}/5).`);
}

run().catch((err) => {
  console.error("Cat208 FAILED:", err);
  process.exit(1);
});
