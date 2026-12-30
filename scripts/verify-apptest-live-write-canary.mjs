/**
 * ============================================================================
 * LIVE WRITE-AND-REVERT CANARY (APPTEST ONLY)
 * ============================================================================
 * Safe, reversible end-to-end write canary strictly targeting `APPTEST`:
 *   - Defaults to `--dry-run` (zero DB/Sheet writes; `--apply` opts into writes)
 *   - Canary 1: Confirmed Job add -> update -> DAG === cold recalc parity ->
 *               live Google Sheet Bridge outbound & inbound round-trip -> delete
 *   - Canary 2: Budget expense add (A, B) -> UUID reorder -> delete
 *   - Cleans up every temporary `__CANARY_` record in `finally` and verifies
 *     zero residual canary rows and zero recalc diffs afterwards.
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/verify-apptest-live-write-canary.mjs
 *   node --env-file=.env.local scripts/verify-apptest-live-write-canary.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const TARGET_CLIENT_NAME = "APPTEST";

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchPaged(supabase, table, columns, clientId) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed reading ${table}: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) rows.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  return rows;
}

async function runBridgeSyncWithRetry(checkAndSyncClientSheetBridge, waitForPendingOutboundSheetBridge, clientName, direction) {
  await waitForPendingOutboundSheetBridge(clientName);
  for (let attempt = 1; attempt <= 6; attempt++) {
    const res = await checkAndSyncClientSheetBridge(clientName, { direction });
    if (!res?.skipped || res?.lockUnavailable || attempt === 6) {
      return res;
    }
    await sleep(750);
  }
  return null;
}

async function main() {
  loadEnvLocalIfNeeded();
  const apply = process.argv.includes("--apply");

  const [
    { getSupabaseAdmin },
    { ensureRedisConnected, redisClient },
    { addNewJobDirect, updateJobFieldDirect },
    { deleteJobDirect },
    { addBudgetExpenseCategory, reorderBudgetExpenseRows, deleteBudgetExpenseCategory },
    { recalculateClientPureRelational, comparePureRelationalWithStored },
    { checkAndSyncClientSheetBridge, waitForPendingOutboundSheetBridge },
    { getPrimaryRawGoogleClients },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/redisClient.js"),
    import("../services/relationalWorkspaceJobsCoreService.js"),
    import("../services/relationalWorkspaceCatalogService.js"),
    import("../services/budgetPmaService.js"),
    import("../services/calcEngine/pureRelationalCalcEngine.js"),
    import("../services/clientSheetBridgeService.js"),
    import("../services/sheetsClient.js"),
  ]);

  await ensureRedisConnected(4000);
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  try {
    const { data: client, error: clientErr } = await supabase
      .from("clients")
      .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
      .eq("client_name", TARGET_CLIENT_NAME)
      .maybeSingle();

    if (clientErr) throw new Error(`Failed loading APPTEST: ${clientErr.message}`);
    if (!client || client.client_name !== TARGET_CLIENT_NAME) {
      throw new Error(`Refusing to run: target client must strictly be "${TARGET_CLIENT_NAME}".`);
    }
    if (!client.client_sheet_id) {
      throw new Error("APPTEST has no client_sheet_id configured.");
    }

    const [baselineJobs, baselineBudget] = await Promise.all([
      fetchPaged(supabase, "pulse_jobs", "id, client_id, tab_type, sheet_row_num, job_name, revenue", client.id),
      fetchPaged(supabase, "pulse_budget_items", "id, client_id, section, name, sheet_row_num, sort_order", client.id),
    ]);

    const staleCanaryJobs = baselineJobs.filter((j) => String(j.job_name || "").includes("__CANARY_"));
    const staleCanaryBudget = baselineBudget.filter((b) => String(b.name || "").includes("__CANARY_"));

    console.log(`\nAPPTEST Live Write Canary (${apply ? "APPLY" : "DRY-RUN"})`);
    console.log(`  client_id        : ${client.id}`);
    console.log(`  status           : ${client.status}`);
    console.log(`  sheetBridgeMode  : ${client.metadata?.sheetBridgeMode || client.metadata?.sheet_bridge_mode || "off"}`);
    console.log(`  redisOpen        : ${Boolean(redisClient?.isOpen)}`);
    console.log(`  pulse_jobs       : ${baselineJobs.length} (stale canary rows: ${staleCanaryJobs.length})`);
    console.log(`  pulse_budget     : ${baselineBudget.length} (stale canary rows: ${staleCanaryBudget.length})`);

    assert.equal(staleCanaryJobs.length, 0, "Found stale __CANARY_ jobs on APPTEST before start.");
    assert.equal(staleCanaryBudget.length, 0, "Found stale __CANARY_ budget rows on APPTEST before start.");

    if (!apply) {
      console.log("\nDRY-RUN PASSED: Zero writes executed. Pass --apply to run reversible canaries on APPTEST.");
      return;
    }

    // -------------------------------------------------------------------------
    // CANARY 1: Confirmed Job Add -> Update -> DAG === Cold Recalc -> Bridge
    // -------------------------------------------------------------------------
    console.log("\n[Canary 1] Confirmed job add -> revenue update -> cold recalc -> Sheet Bridge round-trip -> delete...");
    let canaryJobUuid = null;
    let canarySheetRow = null;
    try {
      const addRes = await addNewJobDirect({
        clientSheetId: client.client_sheet_id,
        clientName: TARGET_CLIENT_NAME,
        targetTab: "Confirmed",
        jobData: {
          client: "__CANARY_CLIENT__",
          jobName: "__CANARY_LIVE_TEST_JOB__",
          projectCode: "CNRY-001",
          revenue: "12000",
          directCosts: "3000",
          vat: "Yes",
          projectRetainer: "Project",
          startDate: "01/05/2026",
          endDate: "30/06/2026",
        },
      });
      assert.equal(addRes?.handled, true, "addNewJobDirect must handle Confirmed Project job");
      assert.equal(addRes?.success, true, "addNewJobDirect must succeed");
      assert.ok(addRes?.jobUuid, "addNewJobDirect must return jobUuid");
      canaryJobUuid = addRes.jobUuid;
      canarySheetRow = Number(addRes.targetRow);

      const updRes = await updateJobFieldDirect({
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
        clientName: TARGET_CLIENT_NAME,
        tabName: "Confirmed",
        targetCol: "AG",
        targetRow: canarySheetRow,
        jobUuid: canaryJobUuid,
        safeValue: "15000",
        isSysAdmin: true,
      });
      assert.equal(updRes?.handled, true, "updateJobFieldDirect must handle AG update");
      assert.equal("success" in updRes && updRes.success, true, "updateJobFieldDirect must succeed");

      const { data: updatedJobRow, error: jobLookupErr } = await supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, job_name, revenue")
        .eq("client_id", client.id)
        .eq("id", canaryJobUuid)
        .maybeSingle();
      if (jobLookupErr) throw new Error(`Failed fetching canary job: ${jobLookupErr.message}`);
      assert.ok(updatedJobRow?.id, "Canary job row must exist in pulse_jobs");
      assert.equal(Number(updatedJobRow.revenue), 15000, "pulse_jobs.revenue must equal 15000 after AG update");
      canarySheetRow = Number(updatedJobRow.sheet_row_num || canarySheetRow);

      // Flush debounced bridge/recompute, then verify DAG state === cold full recalc
      await waitForPendingOutboundSheetBridge(TARGET_CLIENT_NAME);
      const coldRun = await recalculateClientPureRelational({
        clientId: client.id,
        clientName: TARGET_CLIENT_NAME,
        persist: false,
      });
      const parityAfterUpdate = comparePureRelationalWithStored({
        inputs: coldRun.inputs,
        result: coldRun.result,
      });
      assert.equal(
        parityAfterUpdate.diffCount,
        0,
        `DAG vs cold recalc parity diff after job update: ${JSON.stringify(parityAfterUpdate.diffs.slice(0, 5))}`
      );
      console.log("  -> DAG vs cold full recalc parity after job update: PASS (0 diffs)");

      // Outbound Sheet Bridge flush & verification on Confirmed sheet row
      const outSync = await runBridgeSyncWithRetry(
        checkAndSyncClientSheetBridge,
        waitForPendingOutboundSheetBridge,
        TARGET_CLIENT_NAME,
        "outbound"
      );
      assert.ok(!outSync?.skipped && !outSync?.lockUnavailable, `Outbound Sheet Bridge skipped: ${JSON.stringify(outSync)}`);

      const { data: bridgedJobRow } = await supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, job_name, revenue")
        .eq("client_id", client.id)
        .eq("id", canaryJobUuid)
        .maybeSingle();
      canarySheetRow = Number(bridgedJobRow?.sheet_row_num || canarySheetRow);

      const { rawSheets } = getPrimaryRawGoogleClients();
      assert.ok(rawSheets, "rawSheets Google client unavailable");
      const sheetRead = await rawSheets.spreadsheets.values.get({
        spreadsheetId: client.client_sheet_id,
        range: `Confirmed!A${canarySheetRow}:AG${canarySheetRow}`,
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      const sheetRowVals = sheetRead?.data?.values?.[0] || [];
      assert.equal(sheetRowVals[1], "__CANARY_LIVE_TEST_JOB__", `Expected Confirmed!B${canarySheetRow} outbound write`);
      assert.equal(Number(sheetRowVals[32]), 15000, `Expected Confirmed!AG${canarySheetRow} = 15000 outbound write`);
      console.log(`  -> Outbound Sheet Bridge Confirmed row ${canarySheetRow}: PASS`);

      // Inbound Sheet Bridge edit & pull back to Supabase
      await rawSheets.spreadsheets.values.update({
        spreadsheetId: client.client_sheet_id,
        range: `Confirmed!B${canarySheetRow}`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [["__CANARY_LIVE_TEST_JOB_INBOUND__"]] },
      });

      const inSync = await runBridgeSyncWithRetry(
        checkAndSyncClientSheetBridge,
        waitForPendingOutboundSheetBridge,
        TARGET_CLIENT_NAME,
        "inbound"
      );
      assert.ok(!inSync?.skipped, `Inbound Sheet Bridge skipped: ${JSON.stringify(inSync)}`);

      const { data: inboundJobRow, error: inboundErr } = await supabase
        .from("pulse_jobs")
        .select("id, job_name, revenue")
        .eq("client_id", client.id)
        .eq("id", canaryJobUuid)
        .maybeSingle();
      if (inboundErr) throw new Error(`Failed reading inbound job row: ${inboundErr.message}`);
      assert.equal(
        inboundJobRow?.job_name,
        "__CANARY_LIVE_TEST_JOB_INBOUND__",
        "Inbound Sheet Bridge must update pulse_jobs.job_name"
      );
      console.log("  -> Inbound Sheet Bridge update to pulse_jobs: PASS");
    } finally {
      if (canaryJobUuid) {
        await deleteJobDirect({
          clientSheetId: client.client_sheet_id,
          clientName: TARGET_CLIENT_NAME,
          targetTab: "Confirmed",
          jobUuid: canaryJobUuid,
          rowNum: canarySheetRow,
        });
        await runBridgeSyncWithRetry(
          checkAndSyncClientSheetBridge,
          waitForPendingOutboundSheetBridge,
          TARGET_CLIENT_NAME,
          "outbound"
        );
      }
      const postJobs = await fetchPaged(supabase, "pulse_jobs", "id, job_name", client.id);
      const leftover = postJobs.filter((j) => String(j.job_name || "").includes("__CANARY_"));
      assert.equal(leftover.length, 0, `Leftover __CANARY_ jobs remain: ${JSON.stringify(leftover)}`);
      console.log("  -> Canary 1 cleanup + outbound bridge sync: PASS (0 canary jobs left)");
    }

    // -------------------------------------------------------------------------
    // CANARY 2: Budget Expense Add (A, B) -> UUID Reorder -> Delete
    // -------------------------------------------------------------------------
    console.log("\n[Canary 2] Budget expense add -> UUID reorder -> delete -> cold parity check...");
    let budgetUuidA = null;
    let budgetUuidB = null;
    try {
      const resA = await addBudgetExpenseCategory({
        clientName: TARGET_CLIENT_NAME,
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
        category: "__CANARY_BUDGET_A__",
        deliveryPct: "0%",
        userEmail: "canary@pulsedashboard.co.uk",
      });
      assert.equal(resA?.success, true, "addBudgetExpenseCategory A must succeed");

      const resB = await addBudgetExpenseCategory({
        clientName: TARGET_CLIENT_NAME,
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
        category: "__CANARY_BUDGET_B__",
        deliveryPct: "0%",
        userEmail: "canary@pulsedashboard.co.uk",
      });
      assert.equal(resB?.success, true, "addBudgetExpenseCategory B must succeed");

      const budgetBefore = await fetchPaged(
        supabase,
        "pulse_budget_items",
        "id, section, name, sheet_row_num, sort_order, fy_start_ym",
        client.id
      );
      const itemA0 = budgetBefore.find((r) => r.name === "__CANARY_BUDGET_A__");
      const itemB0 = budgetBefore.find((r) => r.name === "__CANARY_BUDGET_B__");
      assert.ok(itemA0?.id && itemB0?.id, "Both canary budget expense items must exist in pulse_budget_items");
      const targetFyStartYm = String(itemA0.fy_start_ym || "").trim();
      const expenseRows = budgetBefore
        .filter((r) => {
          const rn = Number(r.sheet_row_num);
          const isExp = r.section === "expense" || (Number.isInteger(rn) && rn >= 149 && rn <= 251);
          if (!isExp) return false;
          if (targetFyStartYm && String(r.fy_start_ym || "").trim() !== targetFyStartYm) return false;
          return true;
        })
        .sort((a, b) => {
          const ra = Number.isInteger(Number(a.sheet_row_num)) ? Number(a.sheet_row_num) : Number.MAX_SAFE_INTEGER;
          const rb = Number.isInteger(Number(b.sheet_row_num)) ? Number(b.sheet_row_num) : Number.MAX_SAFE_INTEGER;
          if (ra !== rb) return ra - rb;
          return Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0);
        });

      const itemA = expenseRows.find((r) => r.id === itemA0.id);
      const itemB = expenseRows.find((r) => r.id === itemB0.id);
      assert.ok(itemA?.id && itemB?.id, "Both canary budget expense items must exist in active FY budget");
      budgetUuidA = itemA.id;
      budgetUuidB = itemB.id;
      const origRowA = Number(itemA.sheet_row_num);
      const origRowB = Number(itemB.sheet_row_num);

      const orderedIds = expenseRows.map((r) => r.id);
      const idxA = orderedIds.indexOf(budgetUuidA);
      const idxB = orderedIds.indexOf(budgetUuidB);
      assert.ok(idxA >= 0 && idxB >= 0 && idxA !== idxB);
      orderedIds[idxA] = budgetUuidB;
      orderedIds[idxB] = budgetUuidA;

      const reordRes = await reorderBudgetExpenseRows({
        clientName: TARGET_CLIENT_NAME,
        clientSheetId: client.client_sheet_id,
        masterSheetId: client.master_sheet_id,
        orderedBudgetItemUuids: orderedIds,
        userEmail: "canary@pulsedashboard.co.uk",
      });
      assert.equal(reordRes?.success, true, "reorderBudgetExpenseRows must succeed");
      assert.ok(Number(reordRes?.movedCount) >= 2, `Expected movedCount >= 2, got ${reordRes?.movedCount}`);

      const budgetAfter = await fetchPaged(
        supabase,
        "pulse_budget_items",
        "id, name, sheet_row_num, sort_order",
        client.id
      );
      const afterA = budgetAfter.find((r) => r.id === budgetUuidA);
      const afterB = budgetAfter.find((r) => r.id === budgetUuidB);
      assert.equal(Number(afterA?.sheet_row_num), origRowB, "Canary A must swap into B's sheet_row_num");
      assert.equal(Number(afterB?.sheet_row_num), origRowA, "Canary B must swap into A's sheet_row_num");
      console.log(`  -> Budget UUID reorder swapped rows ${origRowA} <-> ${origRowB}: PASS`);
    } finally {
      for (const uuid of [budgetUuidA, budgetUuidB]) {
        if (!uuid) continue;
        await deleteBudgetExpenseCategory({
          clientName: TARGET_CLIENT_NAME,
          clientSheetId: client.client_sheet_id,
          masterSheetId: client.master_sheet_id,
          budgetItemUuid: uuid,
          scope: "all",
          userEmail: "canary@pulsedashboard.co.uk",
        });
      }
      await runBridgeSyncWithRetry(
        checkAndSyncClientSheetBridge,
        waitForPendingOutboundSheetBridge,
        TARGET_CLIENT_NAME,
        "outbound"
      );
      const postBudget = await fetchPaged(supabase, "pulse_budget_items", "id, name", client.id);
      const leftoverBudget = postBudget.filter((b) => String(b.name || "").includes("__CANARY_"));
      assert.equal(leftoverBudget.length, 0, `Leftover __CANARY_ budget rows remain: ${JSON.stringify(leftoverBudget)}`);
      console.log("  -> Canary 2 cleanup + outbound bridge sync: PASS (0 canary budget rows left)");
    }

    // Final cold full recalc vs stored parity verification on APPTEST after all cleanups
    const finalCold = await recalculateClientPureRelational({
      clientId: client.id,
      clientName: TARGET_CLIENT_NAME,
      persist: false,
    });
    const finalParity = comparePureRelationalWithStored({
      inputs: finalCold.inputs,
      result: finalCold.result,
    });
    assert.equal(
      finalParity.diffCount,
      0,
      `Final APPTEST cold recalc vs stored has ${finalParity.diffCount} diff(s): ${JSON.stringify(finalParity.diffs.slice(0, 5))}`
    );
    console.log("\nALL APPTEST LIVE CANARY CHECKS PASSED (0 canary rows remaining, 0 recalc diffs).");
  } finally {
    if (redisClient?.isOpen) {
      await redisClient.disconnect().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error("\nAPPTEST LIVE CANARY FAILED:", err?.stack || err?.message || err);
  process.exit(1);
});
