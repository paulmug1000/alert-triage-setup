import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { resolveSlotFkMapsEngine_ } from "../../services/relationalJobWriteEngine.js";
import { syncRelationalJobCustomFormulasDirect_ } from "../../services/relationalJobFormulaSyncService.js";
import { loadPureRelationalInputs } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { runSingleClientTriageAndProactiveRefresh } from "../../services/triageFlagSweepRunnerService.js";
import { redisClient } from "../../services/redisClient.js";

const ROOT = process.cwd();
const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const INV_ID = "22222222-2222-4222-8222-222222222222";
const COST_ID = "33333333-3333-4333-8333-333333333333";

test("cat230: SYSTEM_VERSION >= 3.125 and Stage 5 source contracts hold", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.125, `Expected SYSTEM_VERSION >= 3.125, got ${SYSTEM_VERSION}`);

  // Double-recalc eliminated on Outgoings contractor edits
  const outgSrc = fs.readFileSync(path.join(ROOT, "services/relationalWorkspaceOutgoingsService.js"), "utf8");
  assert.match(outgSrc, /skipPureRelationalRecalc:\s*true/, "Outgoings cosNoteChanged follow-up commit must pass skipPureRelationalRecalc: true");

  // Domain-scoped dirtyDomains on interactive services
  for (const [rel, expectedRe] of [
    ["services/jobRecognitionScheduleService.js", /dirtyDomains:\s*\["confirmed"\]/],
    ["services/unifiedRetainerService.js", /dirtyDomains:\s*\[tabName === "Pipeline" \? "pipeline" : "confirmed"\]/],
    ["services/yeJournalTreatmentsService.js", /dirtyDomains:\s*\["outgoings"\]/],
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(src, expectedRe, `${rel} must pass domain-scoped dirtyDomains`);
  }

  // Duplicate cache invalidations removed on direct relational commits
  const stdSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/save-table-data.js"), "utf8");
  assert.match(stdSrc, /if \(!didCommitInvalidate\)/);
  const aorSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/add-outgoing-row.js"), "utf8");
  assert.match(aorSrc, /if \(!directRes\?\.handled\)/);

  // refresh_single_client is open to Admin + ClientManager (not in ADMIN_ONLY_TRIAGE_ACTIONS or READ_ONLY_ACTIONS)
  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/api/triage.js"), "utf8");
  assert.match(triageSrc, /else if \(action === "refresh_single_client"\)/);
  const adminMatch = triageSrc.match(/const ADMIN_ONLY_TRIAGE_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(adminMatch && !adminMatch[1].includes("refresh_single_client"));
  const roMatch = triageSrc.match(/const READ_ONLY_ACTIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(roMatch && !roMatch[1].includes("refresh_single_client"));

  // handleStorePrecomputed preserves existing computedAt on single-client refreshes
  const sweepSrc = fs.readFileSync(path.join(ROOT, "services/triageSweepService.js"), "utf8");
  assert.match(sweepSrc, /preserveExistingComputedAt/);
  assert.match(sweepSrc, /lastSingleClientRefreshAt/);
});

test("cat230: resolveSlotFkMapsEngine_ uses targeted .in(...) queries and skips full-table scans when resolved", async () => {
  const ops = [];
  const makeSb = () => ({
    from(table) {
      const state = { table, usedIn: false, usedRange: false };
      const chain = {
        select: () => chain,
        eq: () => chain,
        in: (_col, vals) => {
          state.usedIn = true;
          state.inVals = vals;
          return chain;
        },
        order: () => chain,
        range: () => {
          state.usedRange = true;
          ops.push({ ...state });
          return Promise.resolve({ data: [], error: null });
        },
        then(res, rej) {
          ops.push({ ...state });
          if (table === "accounting_invoices" && state.usedIn) {
            return Promise.resolve({
              data: [{ id: INV_ID, invoice_number: "INV-0042", invoice_type: "ACCREC" }],
              error: null,
            }).then(res, rej);
          }
          if (table === "accounting_direct_costs" && state.usedIn) {
            return Promise.resolve({
              data: [{ id: COST_ID, external_id: "BILL-99" }],
              error: null,
            }).then(res, rej);
          }
          return Promise.resolve({ data: [], error: null }).then(res, rej);
        },
      };
      return chain;
    },
  });

  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsEngine_(makeSb(), CLIENT_ID, {
    invoiceRefs: ["INV-0042"],
    expenseIds: ["BILL-99"],
  });

  assert.equal(invFkByRef.get("inv-0042"), INV_ID);
  assert.equal(expFkByExtId.get("bill-99"), COST_ID);
  assert.ok(ops.every((o) => o.usedIn && !o.usedRange), `Expected targeted .in() only with zero .range() scans; saw: ${JSON.stringify(ops)}`);
});

test("cat230: syncRelationalJobCustomFormulasDirect_ skips full bundle preload when no active formulas exist", async () => {
  const tablesQueried = [];
  const mockSb = {
    from(table) {
      tablesQueried.push(table);
      const chain = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        limit: () => chain,
        order: () => chain,
        range: () => Promise.resolve({ data: [], error: null }),
        then(res, rej) {
          if (table === "pulse_jobs") {
            return Promise.resolve({
              data: [
                { id: "j1", tab_type: "confirmed", custom_formulas: {}, field_formulas: {}, semantic_formulas: {} },
              ],
              error: null,
            }).then(res, rej);
          }
          return Promise.resolve({ data: [], error: null }).then(res, rej);
        },
      };
      return chain;
    },
  };

  const res = await syncRelationalJobCustomFormulasDirect_(mockSb, { clientId: CLIENT_ID, clientName: "NoFormulas Co" }, ["Confirmed"]);
  assert.deepEqual(res, { updatedJobs: 0, updatedInvoices: 0, updatedExpenses: 0 });
  assert.ok(!tablesQueried.includes("pulse_retainer_periods"), "Must skip loading retainer periods when no formulas exist");
  assert.ok(!tablesQueried.includes("tenant_key_info"), "Must skip loading tenant_key_info when no formulas exist");
});

test("cat230: loadPureRelationalInputs reuses prefetchedTenantKeyInfo on narrow DAG load", async () => {
  let tkiQueries = 0;
  resetOfflineHarness({
    supabaseSeed: {
      clients: [{ id: CLIENT_ID, client_name: "Tki Reuse Co", normalized_key: "tki_reuse_co", status: "live", metadata: {} }],
      tenant_key_info: [{ client_id: CLIENT_ID, client_name: "Tki Reuse Co", normalized_key: "tki_reuse_co", fy_start_date: "2026-04-01", fy_count: 3 }],
      pulse_nb_to_find: [],
      pulse_calc_dag_states: [],
    },
  });
  const sb = globalThis.__pulseOfflineSupabase;
  const origFrom = sb.from.bind(sb);
  sb.from = (tbl) => {
    if (tbl === "tenant_key_info") tkiQueries += 1;
    return origFrom(tbl);
  };

  await loadPureRelationalInputs(sb, CLIENT_ID, {
    dirtyDomains: ["outgoings"],
    prefetchedTenantKeyInfo: {
      client_id: CLIENT_ID,
      client_name: "Tki Reuse Co",
      normalized_key: "tki_reuse_co",
      fy_start_date: "2026-04-01",
      fy_count: 3,
      key_info_extra: {},
    },
  });
  assert.equal(tkiQueries, 0, "Expected loadPureRelationalInputs to reuse prefetchedTenantKeyInfo without querying tenant_key_info");
});

test("cat230: runSingleClientTriageAndProactiveRefresh respects global pause and debounce lock", async () => {
  resetOfflineHarness({
    redisOpen: true,
    supabaseSeed: {
      clients: [{ id: CLIENT_ID, client_name: "Debounce Co", normalized_key: "debounce_co", status: "live", metadata: {} }],
      system_config: [
        { key: "global_execution_controls", value: { automationsEnabled: true, alertSweepsEnabled: false } },
      ],
    },
  });
  const pausedRes = await runSingleClientTriageAndProactiveRefresh({
    clientId: CLIENT_ID,
    clientName: "Debounce Co",
    triggerSource: "test",
  });
  assert.equal(pausedRes.skipped, true);
  assert.equal(pausedRes.pausedByGlobalControl, true);

  resetOfflineHarness({
    redisOpen: true,
    supabaseSeed: {
      clients: [{ id: CLIENT_ID, client_name: "Debounce Co", normalized_key: "debounce_co", status: "live", metadata: {} }],
      system_config: [
        { key: "global_execution_controls", value: { automationsEnabled: true, alertSweepsEnabled: true } },
      ],
    },
  });
  await redisClient.set("pulse:single_client_alert_refresh:debounce_co", "1", { EX: 30 });
  const debouncedRes = await runSingleClientTriageAndProactiveRefresh({
    clientId: CLIENT_ID,
    clientName: "Debounce Co",
    skipIfDebounced: true,
    triggerSource: "test",
  });
  assert.equal(debouncedRes.skipped, true);
  assert.equal(debouncedRes.debounced, true);
});
