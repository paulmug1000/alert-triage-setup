import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function stubRedisBeforeDynamicImports() {
  if (!global._redisClient) {
    global._redisClient = {
      isOpen: false,
      on() {},
      connect: async () => {},
      get: async () => null,
      set: async () => "OK",
      del: async () => 0,
    };
  }
}

test("Cat76 Wave5: control-plane dropped column removed & static guard traces helper payloads", () => {
  const cpSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/pma/control-plane.js"), "utf8");
  assert.doesNotMatch(cpSrc, /webapp_version\s*:/);
  assert.doesNotMatch(cpSrc, /backupSheetUrl/);

  const guardSrc = fs.readFileSync(path.join(REPO_ROOT, "scripts/check-stage-static-guards.mjs"), "utf8");
  assert.match(guardSrc, /lastFnMatch = null/);
  assert.match(guardSrc, /helperBody/);
});

test("Cat76 Wave5: Chained Backup -> Mutate -> Restore (client & cross-client UUID remap) and Rename contracts", async () => {
  stubRedisBeforeDynamicImports();
  const { RELATIONAL_BACKUP_TABLES, restoreClientSnapshot } = await import(
    "../../services/supabaseBackupService.js"
  );
  const { replaceSnapshotClientName_ } = await import("../../services/tenantRenameService.js");

  assert.equal(typeof restoreClientSnapshot, "function");
  assert.ok(RELATIONAL_BACKUP_TABLES.some((t) => t.table === "pulse_crm_overrides" && t.domain === "master"));
  const baselineEntry = RELATIONAL_BACKUP_TABLES.find((t) => t.table === "pulse_sheet_bridge_baselines");
  assert.equal(baselineEntry?.domain, "client");

  const backupSrc = fs.readFileSync(path.join(REPO_ROOT, "services/supabaseBackupService.js"), "utf8");
  assert.doesNotMatch(backupSrc, /"bridge_fy_start_date"/);
  for (const field of ['"sheet_fy_start_date"', '"fy_count"', '"extended_fy_meta"']) {
    assert.ok(backupSrc.includes(field), `ALLOWED_TENANT_KEY_INFO_FIELDS missing ${field}`);
  }
  for (const fk of ['"crm_deal_id"', '"parent_entity_id"', '"matched_entity_id"', "managed_tax_bill_ids", "clean.accounting_id", "clean.scenario_id"]) {
    assert.ok(backupSrc.includes(fk), `FK remap missing ${fk}`);
  }
  assert.match(backupSrc, /preservedDiscrepanciesClientFks/);
  assert.match(backupSrc, /preservedCrmOverridesJobFks/);
  assert.match(backupSrc, /if \(table === "pulse_sheet_bridge_baselines" && !isSameClientTarget\) continue;/);
  assert.match(backupSrc, /invalidateTenantKeyInfoCache/);
  assert.match(backupSrc, /invalidateTasksCache/);
  assert.match(backupSrc, /invalidateClientActivityCache/);

  // Tenant rename deep snapshot rewriting (taskKey + nested JSON-encoded alertData)
  const sampleTaskSnap = JSON.stringify({
    clientName: "Old Agency Ltd",
    taskKey: "Old Agency Ltd||missing_invoice||INV-101",
    alertData: JSON.stringify({
      clientName: "Old Agency Ltd",
      client_name: "Old Agency Ltd",
      invoiceNo: "INV-101",
    }),
  });
  const renamed = replaceSnapshotClientName_(sampleTaskSnap, "Old Agency Ltd", "New Agency Ltd");
  assert.equal(renamed.changed, true);
  const parsedOut = JSON.parse(renamed.value);
  assert.equal(parsedOut.clientName, "New Agency Ltd");
  assert.equal(parsedOut.taskKey, "New Agency Ltd||missing_invoice||INV-101");
  const parsedInner = JSON.parse(parsedOut.alertData);
  assert.equal(parsedInner.clientName, "New Agency Ltd");
  assert.equal(parsedInner.client_name, "New Agency Ltd");

  const renameSrc = fs.readFileSync(path.join(REPO_ROOT, "services/tenantRenameService.js"), "utf8");
  assert.match(renameSrc, /pulse_tax_bills/);
  assert.match(renameSrc, /pulse_crm_overrides/);
  assert.match(renameSrc, /patch\.task_key =/);
  assert.match(renameSrc, /invalidateTasksCache/);
  assert.match(renameSrc, /invalidateClientActivityCache/);
  assert.match(renameSrc, /invalidateTenantKeyInfoCache/);
});

test("Cat76 Wave5: Chained Sheet <-> Bridge <-> Pure Calc <-> Watchdog Pending-Sync & Drift Detection", async () => {
  stubRedisBeforeDynamicImports();
  const { computeSheetBridgePendingSync_ } = await import("../../services/clientSheetBridgeService.js");
  const { projectCashAdjustmentsToGrid } = await import("../../services/relationalInputsService.js");
  const { getSystemHealthSummary } = await import("../../services/systemHealthWatchdog.js");

  const nowMs = Date.parse("2026-12-11T12:00:00Z");

  // Case A: Outbound check ran cleanly AFTER latestSourceMs (no editable cell diff needed) -> clears PENDING_BRIDGE
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs,
      bridgeState: {
        lastOutboundAt: "2026-12-11T11:30:00Z",
        lastOutboundCheckedAt: "2026-12-11T11:58:00Z",
        lastError: "",
      },
      latestSourceMs: Date.parse("2026-12-11T11:55:00Z"),
    }),
    false
  );

  // Case B: No outbound check since latest source write (within 25m) -> pendingSync = true
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs,
      bridgeState: {
        lastOutboundAt: "2026-12-11T11:30:00Z",
        lastOutboundCheckedAt: "2026-12-11T11:35:00Z",
        lastError: "",
      },
      latestSourceMs: Date.parse("2026-12-11T11:55:00Z"),
    }),
    true
  );

  // Case C: Non-empty lastError never masks as PENDING_BRIDGE
  assert.equal(
    computeSheetBridgePendingSync_({
      nowMs,
      bridgeState: {
        lastOutboundAt: "2026-12-11T11:30:00Z",
        lastError: "Bridge write timeout",
      },
      latestSourceMs: Date.parse("2026-12-11T11:55:00Z"),
    }),
    false
  );

  // Round-trip outbound Cash bridge formula materialization preserves local expression without IMPORTRANGE
  const grid = Array.from({ length: 76 }, () => new Array(37).fill(""));
  grid[0][1] = "Nov 2026";
  grid[6][0] = "Customer receipts / timing";
  grid[15][1] = 250;
  const projected = projectCashAdjustmentsToGrid({
    adjustments: [
      {
        sheet_row_num: 7,
        sheet_col_idx: 1,
        period_ym: "2026-11",
        section_key: "primary",
        semantic_line_key: "Customer receipts / timing",
        raw_value: 750,
        numeric_value: 750,
        formula: '=IMPORTRANGE(KeyInfo!$G$1, "\'2611\'!X4")-B16',
      },
    ],
    baseValuesGrid: grid,
    materializeImportrangeForBridge: true,
  });
  assert.equal(projected.formulasGrid[6][1], "=1000-B16");

  // Watchdog Check #5 mismatch + Bridge lastSuccessAt staleness + telemetryErrors + null watermarks
  const makeQueryChain = (rows) => ({
    select() { return this; },
    in() { return this; },
    eq() { return this; },
    gte() { return this; },
    order() { return this; },
    limit() { return Promise.resolve({ data: rows, error: null }); },
    maybeSingle() { return Promise.resolve({ data: rows[0] || null, error: null }); },
    then(resolve) { return Promise.resolve({ data: rows, error: null }).then(resolve); },
  });
  const staleIso = new Date(Date.now() - 36 * 3600 * 1000).toISOString();
  const mockSb = {
    from(tbl) {
      if (tbl === "system_config") {
        return makeQueryChain([
          {
            key: "client_parity_monitor_state",
            value: { lastCheckedAt: new Date().toISOString(), mismatchClientsCount: 2, clients: { "Acme Co": { diff: 1 } } },
          },
          { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: null } },
          {
            key: "system_integrity_telemetry",
            value: {
              checkedAt: null,
              telemetryErrors: [{ clientName: "Acme Co", check: "ghost_formula_slots", error: "timeout" }],
              stuckRepackClients: [{ clientName: "Acme Co", hrsPending: 8 }],
            },
          },
        ]);
      }
      if (tbl === "clients") {
        return makeQueryChain([
          {
            id: "c-acme",
            client_name: "Acme Co",
            status: "live",
            client_sheet_id: "1RealGoogleSheetId12345",
            metadata: {
              sheet_bridge_mode: "live",
              sheet_bridge_state: { lastSuccessAt: staleIso },
            },
          },
        ]);
      }
      return makeQueryChain([]);
    },
  };

  const health = await getSystemHealthSummary({ bypassCache: true, sb: mockSb });
  const issueIds = new Set((health?.issues || []).map((i) => i.id));
  assert.ok(issueIds.has("parity_monitor_mismatch"), "Check #5 must surface active parity mismatches");
  assert.ok(issueIds.has("cron_heartbeat"), "Null lastWebhookReceivedAt must alert");
  assert.ok(issueIds.has("integrity_monitor_stale"), "Null integrity checkedAt must alert");
  assert.ok(issueIds.has("integrity_telemetry_errors"), "Sub-check telemetry errors must alert");
  assert.ok(issueIds.has("bridge_alignment_drift"), "Stale live bridge lastSuccessAt & stuck repack must alert");
});

test("Cat76 Wave5: PMA UI contracts (Budget, Expenses, Retainers, Outgoings), Rule 10, Rule 13 & Cache invalidation", () => {
  const pullEmpSrc = fs.readFileSync(path.join(REPO_ROOT, "components/budget/BudgetSalaryModals.jsx"), "utf8");
  assert.match(pullEmpSrc, /getPullEmployeeMatchKey/);
  assert.match(pullEmpSrc, /budgetItemUuid:\s*m\.budgetItemUuid\s*\|\|\s*null/);
  assert.match(pullEmpSrc, /sanitizeSpreadsheetTerms/);

  const expHelperSrc = fs.readFileSync(path.join(REPO_ROOT, "components/expenses/expensesCopyHelpers.js"), "utf8");
  const expViewSrc = fs.readFileSync(path.join(REPO_ROOT, "components/ExpensesView.jsx"), "utf8");
  assert.match(expHelperSrc, /getExpRowKey/);
  assert.match(expHelperSrc, /e\.sheetRow == null && Boolean\(e\.outgoingItemUuid\)/);
  assert.match(expViewSrc, /sanitizeSpreadsheetTerms/);

  const outSvcSrc = fs.readFileSync(path.join(REPO_ROOT, "services/workspacesOutgoingsService.js"), "utf8");
  assert.match(outSvcSrc, /resolvedUnpinnedUuid/);
  assert.match(outSvcSrc, /String\(oe\?\.section \|\| ""\)\.trim\(\)\.toLowerCase\(\) !== "contractor"/);

  const portalOutSrc = readModuleFamilySource(REPO_ROOT, "components/portal/PortalOutgoingsView.jsx");
  const outWrapSrc = fs.readFileSync(path.join(REPO_ROOT, "components/OutgoingsView.jsx"), "utf8");
  assert.match(portalOutSrc, /getOutgoingItemKey/);
  assert.match(portalOutSrc, /outgoingItemUuid:\s*contractor/);
  assert.match(outWrapSrc, /<PortalOutgoingsView/);

  const outModalSrc = fs.readFileSync(path.join(REPO_ROOT, "components/OutgoingsDetailModal.jsx"), "utf8");
  assert.match(outModalSrc, /resolvedOutgoingItemUuid/);
  assert.match(outModalSrc, /\(sheetRow \|\| outgoingItemUuid\)/);

  const csViewSrc = readModuleFamilySource(REPO_ROOT, "components/ClientSettingsView.jsx");
  assert.doesNotMatch(csViewSrc, /CZ4:DL/);
  const notesSrc = fs.readFileSync(path.join(REPO_ROOT, "config/masterSheetSettingNotes.js"), "utf8");
  assert.match(notesSrc, /CZ4:DL/);
  assert.match(csViewSrc, /appGlobals\?\.invalidateCachedClientData/);
  assert.match(csViewSrc, /sanitizeSpreadsheetTerms/);

  const assignSrc = fs.readFileSync(path.join(REPO_ROOT, "components/AssignAccountingItemsModal.jsx"), "utf8");
  assert.match(assignSrc, /outgoings_inbox/);
  assert.match(assignSrc, /addAssignedAppId/);

  const budgetSvcSrc = readModuleFamilySource(REPO_ROOT, "services/budgetPmaService.js");
  assert.match(budgetSvcSrc, /invalidatePmaClientCache\(cleanClientId \|\| ""/);

  const jobReadSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalJobReadService.js"), "utf8");
  assert.match(jobReadSrc, /if \(rec\.relJob\?\.id && nextRec\.relJob\?\.id && nextRec\.relJob\.id !== rec\.relJob\.id\) break;/);

  const triagePageSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/triage.jsx"), "utf8");
  assert.match(triagePageSrc, /if \(normalizedNav === "setup" && setupEditingProcess && isAdmin\) params\.set\("action", "edit-process"\);/);
  assert.doesNotMatch(triagePageSrc, /else if \(normalizedNav === "setup"\)/);

  for (const r10File of ["pages/index.js", "pages/alerts.jsx"]) {
    const rSrc = fs.readFileSync(path.join(REPO_ROOT, r10File), "utf8");
    assert.match(rSrc, /resolvedUrl\.indexOf\("\?"\)/);
  }
});

test("Cat76 Step 1: resolveJobCostingScalarSemantic_ preserves non-SQL jc_prop_succ_fee_amt from raw_scalars, _computed, or fallback", async () => {
  const { computeJobVectors } = await import("../../services/calcEngine/jobVectors.js");
  const tenantKeyInfo = {
    fy_start_date: "2026-01-01",
    standard_charge_out_rate: 2750,
    contractor_day_rate: 2000,
  };

  // Case 1: Custom Col U omitted from semantic_formulas, present in raw_scalars["20"] = 668,
  // with jc_contractor_costs formula referencing @{exp.0.amount} (unresolved in vector pass)
  const vecFromRawScalar = computeJobVectors({
    jobs: [
      {
        id: "jc-raw-u",
        tab_type: "confirmed",
        customer_name: "HAB Law",
        job_name: "Phase 1",
        job_type: "Project",
        start_date: "2026-06-01",
        end_date: "2026-06-30",
        revenue: 25000,
        direct_costs: 23398.75,
        jc_job_revenue: 25000,
        jc_contractor_costs: 22730.75,
        jc_external_costs: 0,
        jc_prop_succ_fee_pct: 0.1,
        raw_scalars: { 20: 668, 33: 23398.75 },
        semantic_formulas: {
          jc_contractor_costs: "=@{exp.0.amount}+@{exp.1.amount}",
          direct_costs:
            '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt})',
        },
      },
    ],
    tenantKeyInfo,
    tabType: "confirmed",
  });
  assert.equal(vecFromRawScalar[0].directCosts, 23398.75);

  // Case 2: Value present in semantic_formulas._computed.jc_prop_succ_fee_amt = 295
  const vecFromComputed = computeJobVectors({
    jobs: [
      {
        id: "jc-comp-u",
        tab_type: "confirmed",
        customer_name: "Transform UK",
        job_name: "Coaching",
        job_type: "Project",
        start_date: "2026-01-01",
        end_date: "2026-03-31",
        revenue: 5000,
        direct_costs: 2642.18,
        jc_job_revenue: 5000,
        jc_contractor_costs: 2347.18,
        jc_external_costs: 0,
        jc_prop_succ_fee_pct: 0.1,
        semantic_formulas: {
          _computed: { jc_prop_succ_fee_amt: 295 },
          jc_contractor_costs: "=@{exp.0.amount}",
          direct_costs:
            '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt})',
        },
      },
    ],
    tenantKeyInfo,
    tabType: "confirmed",
  });
  assert.equal(vecFromComputed[0].directCosts, 2642.18);

  // Case 3: jc_prop_succ_fee_amt missing from semantic_formulas, _computed, and raw_scalars -> fallback to baseDirectCosts
  const vecFallback = computeJobVectors({
    jobs: [
      {
        id: "jc-fallback-u",
        tab_type: "confirmed",
        customer_name: "Fallback Co",
        job_name: "Job",
        job_type: "Project",
        start_date: "2026-01-01",
        end_date: "2026-03-31",
        revenue: 5000,
        direct_costs: 2642.18,
        jc_job_revenue: 5000,
        jc_contractor_costs: 2347.18,
        jc_external_costs: 0,
        jc_prop_succ_fee_pct: 0.1,
        semantic_formulas: {
          direct_costs:
            '=if(@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt}=0,"",@{job.jc_contractor_costs}+@{job.jc_external_costs}+@{job.jc_prop_succ_fee_amt})',
        },
      },
    ],
    tenantKeyInfo,
    tabType: "confirmed",
  });
  assert.equal(vecFallback[0].directCosts, 2642.18);
});

test("Cat76 Sheets Rollout: pure native SUMIFS builders validate 20 ConfCalcs + 23 PipeCalcs helpers, zero MAP/FILTER, and default to dry-run", async () => {
  const mod = await import("../../scripts/update-sheets-revenue-spread-formulas.mjs");
  const checkedCount = mod.assertGeneratedFormulasValid();
  // 20 ConfCalcs + 23 PipeCalcs + 27 Calcs + RevenueConf + RevenuePipe = 72
  assert.equal(checkedCount, 72);
  assert.equal(mod.CONF_HELPER_HEADERS.length, 20);
  assert.equal(mod.PIPE_HELPER_HEADERS.length, 23);

  const confHelpers = mod.buildConfCalcsHelperFormulas();
  assert.equal(confHelpers.length, 20);
  // IV2 fixes Daily Rev bug (uses AG / IU, not AM - AL + 1)
  assert.match(confHelpers[2], /AG2:AG5002.*IU2:IU5002/);
  assert.doesNotMatch(confHelpers[2], /AM2:AM5002\s*-\s*AL2:AL5002/);
  // JC2 fixes Flat Base Income bug (subtracts AH2:AH5002)
  assert.match(confHelpers[9], /AG2:AG5002.*-\s*IF\(ISNUMBER\(AH2:AH5002\),\s*AH2:AH5002,\s*0\).*JA2:JA5002/);

  const pipeHelpers = mod.buildPipeCalcsHelperFormulas();
  assert.equal(pipeHelpers.length, 23);
  assert.match(pipeHelpers[10], /^=ARRAYFORMULA\(/);
  assert.match(pipeHelpers[11], /^=ARRAYFORMULA\(/);
  for (const h of [...confHelpers, ...pipeHelpers]) {
    assert.doesNotMatch(h, /\bMAP\s*\(/i);
  }

  for (const col of Object.keys(mod.EXPECTED_CALCS_HEADERS)) {
    const f = mod.buildCalcsFormula(col, 2);
    assert.ok(f.includes("KeyInfo!$D$15"), `Calcs col ${col} must read KeyInfo!$D$15`);
    const stdMatch = f.match(/std_sum,\s*LET\(\s*sp,[\s\S]*?IF\(OR\(sp="evenbyday", sp="evenbydayflatmonths"\),([\s\S]*?)\n\s*\)\n\s*\)/);
    assert.ok(stdMatch, `Missing std_sum spread branch in Calcs col ${col}`);
    assert.match(stdMatch[1], /\bSUMIFS\s*\(/);
    assert.doesNotMatch(stdMatch[1], /\bFILTER\s*\(|\bARRAYFORMULA\s*\(/i);
  }
  assert.ok(mod.buildRevenueConfFormula().includes("KeyInfo!$D$15"));
  assert.ok(mod.buildRevenuePipeFormula().includes("KeyInfo!$D$15"));

  const scriptSrc = fs.readFileSync(
    path.join(REPO_ROOT, "scripts/update-sheets-revenue-spread-formulas.mjs"),
    "utf8"
  );
  assert.match(scriptSrc, /apply:\s*false/);
});
