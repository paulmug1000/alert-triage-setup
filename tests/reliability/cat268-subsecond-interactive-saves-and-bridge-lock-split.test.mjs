import { registerHooks } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const {
  withDeferredClientCommit,
  tryCaptureDeferredProjectionCommit_,
  tryCaptureDeferredPureRecalc_,
  scheduleOrRunInteractivePureRecalc,
  ensureClientPureRelationalFreshForRead,
} = await import("../../services/deferredCommitAndRecalcCoordinator.js");
const { commitDirectRelationalProjectionToEngine_ } = await import("../../services/masterEngineRecomputeService.js");
const { applyRetainerMoveInvoiceDirect } = await import("../../services/retainerMoveInvoiceService.js");
const { syncJobBridgeLayoutAfterDirectWrite } = await import("../../services/phase8BridgeRepackAndCutoverService.js");
const { redisClient } = await import("../../services/redisClient.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { resetInvoiceLineAllocationsSchemaStatusCache } = await import("../../services/invoiceLineAllocationsSchemaStatus.js");
const { scanAstSweepPreventionGuards } = await import("../../scripts/lib/astSweepPreventionGuards.mjs");

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function clearCaches() {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  resetInvoiceLineAllocationsSchemaStatusCache();
}

test("Cat268.1: withDeferredClientCommit coalesces nested commits & recalcs and skips flush on throw", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture();
  const clientId = base.clientId;
  const retJobId = makeSyntheticUuid(26810001);
  const srcJobId = makeSyntheticUuid(26810002);
  const seriesId = makeSyntheticUuid(26810003);
  const pDecId = makeSyntheticUuid(26810004);
  const acctInvId = makeSyntheticUuid(26810005);

  // Unit check: nested captures coalesce & return placeholder without flushing early
  let innerCapturedA = false;
  let innerCapturedB = false;
  await assert.rejects(async () => {
    await withDeferredClientCommit({ clientId, clientName: base.clientName }, async () => {
      const a = tryCaptureDeferredProjectionCommit_({ clientId, clientName: base.clientName }, ["Confirmed"], { editedJobId: retJobId });
      const b = tryCaptureDeferredPureRecalc_({ clientId, clientName: base.clientName, persist: true, dirtyDomains: ["confirmed"] });
      innerCapturedA = a.captured;
      innerCapturedB = b.captured;
      throw new Error("simulated-abort");
    });
  }, /simulated-abort/);
  assert.equal(innerCapturedA, true);
  assert.equal(innerCapturedB, true);

  // Integration check: applyRetainerMoveInvoiceDirect deletes standalone job + overrides Dec fee cleanly
  const seed = JSON.parse(JSON.stringify(base.tables));
  seed.clients = (seed.clients || []).map((c) => ({
    ...c,
    sheet_bridge_mode: "off",
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      sheet_bridge_mode: "off",
    },
  }));
  seed.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: clientId,
      client_name: base.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      customer_name: "THE OXFORD BOYS LIMITED",
      series_name: "Samuel Windsor support retainer",
      base_revenue: 2500,
      base_direct_costs: 0,
      billing_interval_months: 1,
      invoice_send_day: 25,
      start_date: "1-Dec-26",
      end_date: "31-Jan-27",
      no_end_date: false,
    },
  ];
  seed.pulse_jobs = [
    {
      id: retJobId,
      client_id: clientId,
      client_name: base.clientName,
      tab_type: "confirmed",
      retainer_series_id: seriesId,
      sheet_row_num: 10,
      sheet_child_row_count: 1,
      sort_order: 0,
      customer_name: "THE OXFORD BOYS LIMITED",
      job_name: "Samuel Windsor support retainer",
      job_type: "Retainer",
      revenue: 2500,
      direct_costs: 0,
      start_date: "1-Dec-26",
      end_date: "31-Jan-27",
      vat_applicable: "Yes",
    },
    {
      id: srcJobId,
      client_id: clientId,
      client_name: base.clientName,
      tab_type: "confirmed",
      sheet_row_num: 15,
      sheet_child_row_count: 0,
      sort_order: 1,
      customer_name: "THE OXFORD BOYS LIMITED",
      job_name: "Klaviyo Support",
      job_type: "Project",
      revenue: 2000,
      direct_costs: 0,
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      vat_applicable: "Yes",
    },
  ];
  seed.pulse_retainer_periods = [
    {
      id: pDecId,
      client_id: clientId,
      client_name: base.clientName,
      tab_type: "confirmed",
      job_id: retJobId,
      period_index: 0,
      period_ym: "2026-12",
      revenue: 0,
      direct_costs: 0,
      metadata: { sourceRowOffset: 1 },
    },
  ];
  seed.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(26810006),
      client_id: clientId,
      client_name: base.clientName,
      job_id: retJobId,
      retainer_period_id: pDecId,
      row_offset: 1,
      slot_index: 0,
      amount: 2500,
      invoice_ref: "",
      send_date: "25-Dec-26",
      status: "",
      is_placeholder: true,
    },
    {
      id: makeSyntheticUuid(26810007),
      client_id: clientId,
      client_name: base.clientName,
      job_id: srcJobId,
      accounting_invoice_id: acctInvId,
      row_offset: 0,
      slot_index: 0,
      amount: 2000,
      invoice_ref: "INV-2028",
      send_date: "25-Dec-26",
      status: "Sent",
      is_placeholder: false,
    },
  ];
  seed.accounting_invoices = [
    {
      id: acctInvId,
      client_id: clientId,
      client_name: base.clientName,
      record_kind: "invoice",
      invoice_number: "INV-2028",
      contact_name: "THE OXFORD BOYS LIMITED",
      issue_date: "2026-12-25",
      status: "AUTHORISED",
      sub_total: 2000,
      tax_total: 400,
      recharged_amount: 0,
      line_items: [
        { a: 2500, d: "Klaviyo Support", r: false, id: "L1" },
        { a: -500, d: "Credit - SMS issue", r: false, id: "L2" },
      ],
    },
  ];

  const { supabase } = resetOfflineHarness({ supabaseSeed: seed });

  let dagUpserts = 0;
  const origFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const q = origFrom(table);
    if (table === "pulse_calc_dag_states") {
      const origUpsert = q.upsert.bind(q);
      q.upsert = (...args) => {
        dagUpserts += 1;
        return origUpsert(...args);
      };
    }
    return q;
  };

  const res = await applyRetainerMoveInvoiceDirect({
    clientId,
    clientName: base.clientName,
    jobUuid: retJobId,
    retainerPeriodId: pDecId,
    targetRowOffset: 1,
    targetPeriodIndex: 0,
    targetPeriodYm: "2026-12",
    invoiceNo: "INV-2028",
    accountingInvoiceId: acctInvId,
    invoiceAmount: 2000,
    invoiceSentDate: "25-Dec-26",
    invoiceStatus: "Sent",
    overridePeriodRevenue: true,
    sourceJobUuid: srcJobId,
    isSysAdmin: true,
  });

  assert.equal(res.success, true);
  assert.equal(res.deletedSourceJob, true);
  assert.equal(res.periodRevenueUpdated, true);
  assert.ok(dagUpserts <= 1, `Expected at most 1 DAG state persist pass, got ${dagUpserts}`);
});

test("Cat268.2: background recalc returns immediately and ensureClientPureRelationalFreshForRead awaits completion", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture();
  resetOfflineHarness({ supabaseSeed: JSON.parse(JSON.stringify(base.tables)) });

  let persistedCalled = false;
  const outcome = await scheduleOrRunInteractivePureRecalc({
    clientId: base.clientId,
    clientName: base.clientName,
    dirtyDomains: ["confirmed"],
    forceBackgroundInTests: true,
    onPersisted: () => {
      persistedCalled = true;
    },
  });
  assert.equal(outcome.deferred, true, "Background mode must return deferred: true immediately");
  const waited = await ensureClientPureRelationalFreshForRead(base.clientId, base.clientName);
  assert.equal(waited, true, "Read freshness barrier must await in-flight background recalc");
  assert.equal(persistedCalled, true, "onPersisted callback must have executed before barrier returned");

  // Clean commitDirect wrapper also returns recalcDeferredToBackground: true in forced background mode
  const ctx = {
    clientId: base.clientId,
    clientName: base.clientName,
    clientMode: "supabase",
    sheetBridgeMode: "off",
  };
  const commitOut = await commitDirectRelationalProjectionToEngine_(ctx, ["Confirmed"], {
    skipJobCustomFormulaSync: true,
    skipComparisonRecompute: true,
    forceBackgroundRecalcInTests: true,
  });
  assert.equal(commitOut?.recalcDeferredToBackground, true);
  await ensureClientPureRelationalFreshForRead(base.clientId, base.clientName);
});

test("Cat268.3: non-colliding syncJobBridgeLayoutAfterDirectWrite does not wait on pulse:sheet_bridge_io_lock", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture();
  const clientId = base.clientId;
  const jobId = makeSyntheticUuid(26830001);
  const seed = JSON.parse(JSON.stringify(base.tables));
  seed.clients = (seed.clients || []).map((c) => ({
    ...c,
    metadata: { ...(c.metadata || {}), sheet_bridge_mode: "live" },
  }));
  seed.pulse_jobs = [
    {
      id: jobId,
      client_id: clientId,
      client_name: base.clientName,
      tab_type: "confirmed",
      sheet_row_num: 10,
      sheet_child_row_count: 0,
      customer_name: "Acme Ltd",
      job_name: "Website Build",
      revenue: 5000,
    },
  ];
  seed.pulse_job_invoices = [];
  seed.pulse_job_expenses = [];
  seed.pulse_retainer_periods = [];
  seed.pulse_retainer_series = [];
  seed.pulse_sheet_bridge_layout_map = [];

  const { supabase } = resetOfflineHarness({ supabaseSeed: seed });
  const normKey = base.clientName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const ioLockKey = `pulse:sheet_bridge_io_lock:${normKey}`;
  await redisClient.set(ioLockKey, "foreign-sheets-http-worker", { NX: true, EX: 120 });

  const t0 = Date.now();
  const layoutRes = await syncJobBridgeLayoutAfterDirectWrite(
    supabase,
    { clientId, clientName: base.clientName, sheetBridgeMode: "live" },
    { tabName: "Confirmed", jobId, repackSlots: false }
  );
  const elapsedMs = Date.now() - t0;

  assert.equal(layoutRes.synced, true);
  assert.ok(elapsedMs < 2000, `Expected non-colliding DB layout sync to bypass I/O lock (<2s), took ${elapsedMs}ms`);
  assert.equal(await redisClient.get(ioLockKey), "foreign-sheets-http-worker", "Foreign I/O lock must remain untouched");
});

test("Cat268.4: AST guards reject recalc-inside-loop and blocking modal resolve_proactive_alert fetch", () => {
  const os = fs.existsSync("/tmp") ? null : null;
  void os;
  if (process.env.PULSE_OFFLINE_GATE_DEDUPE !== "1") {
    const liveViolations = scanAstSweepPreventionGuards(APP_ROOT);
    const perfViolations = liveViolations.filter(
      (v) => v.rule === "RECALC_INSIDE_LOOP_FORBIDDEN" || v.rule === "MODAL_SEQUENTIAL_RESOLVE_FETCH_FORBIDDEN"
    );
    assert.equal(perfViolations.length, 0, `Expected 0 live repo violations, got: ${JSON.stringify(perfViolations)}`);
  }

  // Isolate synthetic violations in a temp appRoot so parallel check:static never sees them
  const tmpRoot = fs.mkdtempSync(path.join(path.dirname(APP_ROOT), ".cat268-ast-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "services"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "components"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, "services", "badLoop.js"),
      `export async function bad(items) { for (const x of items) { await recalculateClientPureRelational({ clientId: x.id, persist: true }); } }\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpRoot, "components", "BadModal.jsx"),
      `export function BadModal() { async function go() { await fetch("/api/triage", { method: "POST", body: JSON.stringify({ action: "resolve_proactive_alert" }) }); } return null; }\n`,
      "utf8"
    );
    const caught = scanAstSweepPreventionGuards(tmpRoot);
    assert.ok(
      caught.some((v) => v.rule === "RECALC_INSIDE_LOOP_FORBIDDEN" && v.file.includes("badLoop.js")),
      "Expected RECALC_INSIDE_LOOP_FORBIDDEN to catch loop recalc"
    );
    assert.ok(
      caught.some((v) => v.rule === "MODAL_SEQUENTIAL_RESOLVE_FETCH_FORBIDDEN" && v.file.includes("BadModal.jsx")),
      "Expected MODAL_SEQUENTIAL_RESOLVE_FETCH_FORBIDDEN to catch blocking modal resolve fetch"
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
