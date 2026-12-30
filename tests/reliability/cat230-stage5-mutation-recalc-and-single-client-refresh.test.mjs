import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import { resolveSlotFkMapsEngine_ } from "../../services/relationalJobWriteEngine.js";
import { syncRelationalJobCustomFormulasDirect_ } from "../../services/relationalJobFormulaSyncService.js";
import { loadPureRelationalInputs } from "../../services/calcEngine/pureRelationalCalcEngine.js";
import { batchAssignOrUnassignJobItemsDirect } from "../../services/relationalWorkspaceCatalogService.js";
import { invalidateSheetContextCache } from "../../services/masterEngineService.js";
import { invalidateTenantKeyInfoCache } from "../../services/tenantKeyInfoService.js";
import { invalidateMasterEngineCache } from "../../services/masterEngineCore.js";
import { runSingleClientTriageAndProactiveRefresh } from "../../services/triageFlagSweepRunnerService.js";
import { redisClient } from "../../services/redisClient.js";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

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

test("cat230: batchAssignOrUnassignJobItemsDirect uses targeted .in(), skips accounting scan on pure unassign, narrows slot select, and falls back on alias miss", async () => {
  const mkFixture = () => {
    const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
    const jobId = makeSyntheticUuid(23050);
    const invRowId = makeSyntheticUuid(23051);
    const accInvId = makeSyntheticUuid(23052);
    f.tables.pulse_jobs = [
      {
        id: jobId,
        client_id: f.clientId,
        client_name: f.clientName,
        tab_type: "confirmed",
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        customer_name: "Acme Ltd",
        job_name: "Alpha Build",
        project_code: "ALP-1",
        job_type: "Project",
        revenue: 2000,
        direct_costs: 0,
        recharged_expenses: 0,
        start_date: "2026-04-01",
        end_date: "2026-04-30",
        raw_scalars: {},
        custom_formulas: {},
        field_formulas: {},
        semantic_formulas: {},
        extra_fields: {},
        cell_notes: {},
        field_notes: {},
      },
    ];
    f.tables.pulse_job_invoices = [
      {
        id: invRowId,
        client_id: f.clientId,
        client_name: f.clientName,
        job_id: jobId,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: 2000,
        invoice_ref: "PLACE-INV-1",
        send_date: "2026-04-30",
        days_to_pay: 30,
        status: "Placeholder",
        of_which_recharged: 0,
        cost_month: "",
        description: "",
        is_placeholder: true,
        raw_cells: [],
        custom_formulas: {},
        field_formulas: {},
        semantic_formulas: {},
        cell_notes: {},
        field_notes: {},
      },
    ];
    f.tables.accounting_invoices = [
      {
        id: accInvId,
        client_id: f.clientId,
        client_name: f.clientName,
        record_kind: "invoice",
        sort_order: 0,
        external_id: "ext-inv-42",
        invoice_number: "INV-0042",
        contact_name: "Acme Ltd",
        reference: "Alpha Build",
        description: "Phase 1",
        invoice_type: "ACCREC",
        issue_date: "2026-04-10",
        due_date: "2026-05-10",
        fully_paid_date: "",
        status: "AUTHORISED",
        sub_total: 2000,
        tax_total: 400,
        total: 2400,
        currency_code: "GBP",
        currency_rate: 1,
        sent_to_contact: true,
        recharged_amount: 0,
        line_items: [],
      },
    ];
    return { f, jobId, accInvId };
  };

  const spySupabase = (sb) => {
    const queries = [];
    const origFrom = sb.from.bind(sb);
    sb.from = (table) => {
      const entry = { table, selectCols: null, usedIn: false, usedRange: false, neqFilters: [] };
      const origBuilder = origFrom(table);
      const wrap = (b) => {
        const origSelect = b.select.bind(b);
        b.select = (cols, opts) => {
          entry.selectCols = String(cols || "");
          return wrap(origSelect(cols, opts));
        };
        const origIn = b.in.bind(b);
        b.in = (col, vals) => {
          entry.usedIn = true;
          return wrap(origIn(col, vals));
        };
        const origNeq = b.neq.bind(b);
        b.neq = (col, val) => {
          entry.neqFilters.push([col, val]);
          return wrap(origNeq(col, val));
        };
        const origRange = b.range.bind(b);
        b.range = (from, to) => {
          entry.usedRange = true;
          return wrap(origRange(from, to));
        };
        const origThen = b.then.bind(b);
        b.then = (onFulfilled, onRejected) => {
          queries.push(entry);
          return origThen(onFulfilled, onRejected);
        };
        return b;
      };
      return wrap(origBuilder);
    };
    return queries;
  };

  // 1. Targeted .in() for known invoice + narrow pulse_job_invoices select with is_placeholder filter
  {
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
    invalidateMasterEngineCache();
    const { f, jobId } = mkFixture();
    const { supabase } = resetOfflineHarness({
      supabaseSeed: f.tables,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    const queries = spySupabase(supabase);
    const res = await batchAssignOrUnassignJobItemsDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      itemType: "invoice",
      targetJob: { jobUuid: jobId, client: "Acme Ltd", jobName: "Alpha Build" },
      assignItems: [{ key: "INV-0042" }],
    });
    assert.equal(res.handled, true);
    assert.equal(res.assignedCount, 1);

    const accQueries = queries.filter((q) => q.table === "accounting_invoices" && q.selectCols && q.selectCols.includes("line_items"));
    assert.ok(accQueries.length >= 1, "Expected targeted accounting_invoices query");
    assert.ok(
      accQueries.every((q) => q.usedIn && !q.usedRange),
      `Expected targeted .in() with zero .range() scans on accounting_invoices, saw: ${JSON.stringify(accQueries)}`
    );

    const slotScan = queries.find((q) => q.table === "pulse_job_invoices" && q.selectCols && q.selectCols.includes("pulse_jobs!inner"));
    assert.ok(slotScan, "Expected global slot placement scan query");
    assert.equal(slotScan.selectCols.includes("raw_cells"), false, "Narrow slot scan must omit raw_cells");
    assert.equal(slotScan.selectCols.includes("semantic_formulas"), false, "Narrow slot scan must omit semantic_formulas");
    assert.ok(
      slotScan.neqFilters.some(([c, v]) => c === "is_placeholder" && v === true),
      "Narrow slot scan must exclude is_placeholder = true"
    );
  }

  // 2. Pure unassign skips accounting_invoices catalog scan completely
  {
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
    invalidateMasterEngineCache();
    const { f, jobId, accInvId } = mkFixture();
    f.tables.pulse_job_invoices[0] = {
      ...f.tables.pulse_job_invoices[0],
      accounting_invoice_id: accInvId,
      invoice_ref: "INV-0042",
      status: "Sent",
      is_placeholder: false,
    };
    const { supabase } = resetOfflineHarness({
      supabaseSeed: f.tables,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    const queries = spySupabase(supabase);
    const res = await batchAssignOrUnassignJobItemsDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      itemType: "invoice",
      targetJob: { jobUuid: jobId, client: "Acme Ltd", jobName: "Alpha Build" },
      assignItems: [],
      unassignKeys: ["INV-0042"],
    });
    assert.equal(res.handled, true);
    assert.equal(res.unassignedCount, 1);
    const accCatalogQueries = queries.filter((q) => q.table === "accounting_invoices" && q.selectCols && q.selectCols.includes("line_items"));
    assert.equal(accCatalogQueries.length, 0, "Pure unassign must skip accounting_invoices catalog load");
  }

  // 3. Exotic format-rule alias miss falls back safely to full .range() scan
  {
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
    invalidateMasterEngineCache();
    const { f, jobId } = mkFixture();
    f.tables.tenant_key_info[0].automation_config = { invoiceNumberFormatting: "0000" };
    f.tables.accounting_invoices[0].invoice_number = "42";
    const { supabase } = resetOfflineHarness({
      supabaseSeed: f.tables,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    const queries = spySupabase(supabase);
    await assert.rejects(
      () =>
        batchAssignOrUnassignJobItemsDirect({
          clientSheetId: f.clientSheetId,
          clientName: f.clientName,
          itemType: "invoice",
          targetJob: { jobUuid: jobId, client: "Acme Ltd", jobName: "Alpha Build" },
          assignItems: [{ key: "EXOTIC-MISSING" }],
        }),
      /not found in the accounting feed/i
    );
    const accQueries = queries.filter((q) => q.table === "accounting_invoices" && q.selectCols && q.selectCols.includes("line_items"));
    assert.ok(accQueries.some((q) => q.usedIn), "Must attempt targeted .in() first");
    assert.ok(accQueries.some((q) => q.usedRange), "Must fall back to full .range() scan when requested key is missing");
  }

  // 4. Static contract check: persistPureJobStateDiffDirect_ forwards onlyCrossJobFormulas + editedJobId
  const writeEngineSrc = fs.readFileSync(path.join(ROOT, "services/relationalJobWriteEngine.js"), "utf8");
  assert.match(writeEngineSrc, /onlyCrossJobFormulas:\s*true,\s*editedJobId:\s*targetJobId/);
  const recomputeSrc = fs.readFileSync(path.join(ROOT, "services/masterEngineRecomputeService.js"), "utf8");
  assert.match(
    recomputeSrc,
    /syncRelationalJobCustomFormulasDirect_\(supabase,\s*ctx,\s*jobTabsToSync,\s*\{\s*onlyCrossJobFormulas,\s*editedJobId,(?:\s*editedJobIds,?)?\s*\}\)/
  );
  const acctCatalogSrc = fs.readFileSync(path.join(ROOT, "services/accountingCatalogService.js"), "utf8");
  assert.match(
    acctCatalogSrc,
    /await Promise\.all\(\[\s*invalidatePortalAndPmaCaches_\(/,
    "batchAssignOrUnassignJobItems must run invalidatePortalAndPmaCaches_ inside Promise.all"
  );

  // 5. Sibling save paths: targeted direct cost lookup on moveAccountingItemToJobDirect Case 2,
  // narrow slot columns always active, onlyCrossJobFormulas forwarded in pure_entity mode,
  // duplicate loading toast suppressed in Outgoings placeholder modal, RetainerSplitInvoiceModal finally cleanup,
  // and handleUpdateOutgoingNote skips duplicate invalidatePmaClientCache.
  const catalogSvcSrc = fs.readFileSync(path.join(ROOT, "services/relationalWorkspaceCatalogService.js"), "utf8");
  assert.match(
    catalogSvcSrc,
    /loadAccountingDirectCostsDirect_\(sbCtx,\s*supabase,\s*buildExpenseDescription_,\s*\{\s*onlyKeys:\s*\[cleanKey\]\s*\}\)/,
    "moveAccountingItemToJobDirect Case 2 must use targeted onlyKeys lookup"
  );
  assert.equal(
    catalogSvcSrc.includes('selectCols =\n    "*, pulse_jobs!inner'),
    false,
    "buildGlobalSlotPlacementsDirect_ must always use narrow columns"
  );
  assert.ok(
    (catalogSvcSrc.match(/onlyCrossJobFormulas:\s*true/g) || []).length >= 5,
    "Expected onlyCrossJobFormulas: true on all 5 single-job commits in relationalWorkspaceCatalogService.js"
  );

  const portalJobsSvcSrc = fs.readFileSync(path.join(ROOT, "services/relationalPortalJobsService.js"), "utf8");
  assert.ok(
    (portalJobsSvcSrc.match(/onlyCrossJobFormulas:\s*true,\s*editedJobId:\s*savedJobId/g) || []).length >= 3,
    "savePortalJobDirect must forward onlyCrossJobFormulas: true and editedJobId: savedJobId"
  );

  const jobsCoreSrc = fs.readFileSync(path.join(ROOT, "services/relationalWorkspaceJobsCoreService.js"), "utf8");
  assert.match(
    jobsCoreSrc,
    /onlyCrossJobFormulas:\s*true,\s*editedJobId:\s*insertedJob\.id/,
    "addNewJobDirect must forward onlyCrossJobFormulas: true and editedJobId: insertedJob.id"
  );

  const outgoingsSurfaceSrc = fs.readFileSync(
    path.join(ROOT, "components/portal/outgoings/OutgoingsSurfaceAndModals.jsx"),
    "utf8"
  );
  assert.match(
    outgoingsSurfaceSrc,
    /executePlacementWithMode\(\{\s*\.\.\.contractorReplacePrompt,\s*mode,\s*showLoadingToast:\s*false\s*\}\)/,
    "ContractorPlaceholderReplaceModal must pass showLoadingToast: false"
  );

  const retainerSplitSrc = fs.readFileSync(path.join(ROOT, "components/RetainerSplitInvoiceModal.jsx"), "utf8");
  assert.match(
    retainerSplitSrc,
    /finally\s*\{\s*setApplying\(false\);\s*\}/,
    "RetainerSplitInvoiceModal must reset applying state in finally"
  );

  const wsOutgSrc = fs.readFileSync(path.join(ROOT, "services/workspacesOutgoingsService.js"), "utf8");
  assert.match(
    wsOutgSrc,
    /!directOut\.didInvalidateCache\s*\?\s*invalidatePmaClientCache\(/,
    "handleUpdateOutgoingNote must skip duplicate invalidatePmaClientCache when directOut.didInvalidateCache is true"
  );
});
