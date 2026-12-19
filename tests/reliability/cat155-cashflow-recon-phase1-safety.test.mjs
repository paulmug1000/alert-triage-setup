import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const { sanitizeClientPortalCashCellNote } = await import(
  "../../services/cashAdjustmentsCompiler.js"
);
const { resetCashAdjustmentsSchemaStatusCache } = await import(
  "../../services/cashAdjustmentsSchemaStatus.js"
);
const { resetCashflowSnapshotsSchemaStatusCache } = await import(
  "../../services/cashflowSnapshotsSchemaStatus.js"
);
const {
  splitReconCombinedNote_,
  saveOneOffCashAdjustment,
  saveTimingShiftCashAdjustment,
  applyReconCarryoverCashAdjustment,
  buildPortalAdjustmentItemsByMonth,
  listClientComposableReconMap,
} = await import("../../services/cashAdjustmentsService.js");
const { saveCashflowReconCellsDirect } = await import(
  "../../services/relationalViewsService.js"
);
const { verifyClientCashflowInvariants } = await import(
  "../../services/cashflowInvariantsService.js"
);
const { invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateClientRelationalFinancialsCache } = await import(
  "../../services/relationalFinancialsService.js"
);
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import(
  "../../services/tenantKeyInfoService.js"
);
const { setControlPlaneSource } = await import("../../services/supabaseClient.js");

function makeTestFixture() {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const seed = f.tables;
  seed.pulse_cash_adjustment_schedules = [];
  seed.pulse_cash_adjustment_items = [];
  seed.pulse_cashflow_snapshots = [];
  seed.pulse_tax_bills = [];
  seed.bank_recon_items = [];
  if (!seed.pulse_cash_bank_balances) seed.pulse_cash_bank_balances = [];
  seed.system_config = [
    ...(seed.system_config || []),
    { key: "control_plane_source", value: { mode: "supabase" } },
  ];
  resetCashAdjustmentsSchemaStatusCache();
  resetCashflowSnapshotsSchemaStatusCache();
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  setControlPlaneSource("db");
  const { supabase, rawSheets } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  rawSheets.__failNext({
    method: "*",
    error: new Error("Sheets must not be called in pure_relational mode"),
  });
  return {
    ...f,
    sb: supabase,
    sbCtx: {
      clientId: f.clientId,
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      financialsMode: "relational",
      phase9CalcMode: "pure_relational",
      gridStorageRetired: true,
    },
  };
}

function getColIdxForYm(ym) {
  const fyCalendar = computeFyCalendar(45748);
  const idx = fyCalendar.months.findIndex((m) => m.ym === ym);
  assert.ok(idx >= 0, `Could not resolve bridge col for ${ym}`);
  return idx + 1;
}

test("Cat155.1 splitReconCombinedNote_ separates internal & client notes across all formats without leaks", () => {
  assert.deepEqual(
    splitReconCombinedNote_("[Note: Client text]\n[Pulse internal]\nInternal secret"),
    { clientNote: "Client text", internalNote: "Internal secret" }
  );

  assert.deepEqual(
    splitReconCombinedNote_("[Pulse internal]\nInternal only secret"),
    { clientNote: "", internalNote: "Internal only secret" }
  );

  assert.deepEqual(
    splitReconCombinedNote_("[Note: Client only]"),
    { clientNote: "Client only", internalNote: "" }
  );

  assert.deepEqual(
    splitReconCombinedNote_("Legacy internal\n[Note: Legacy client]"),
    { clientNote: "Legacy client", internalNote: "Legacy internal" }
  );

  assert.deepEqual(
    splitReconCombinedNote_("Plain client note\n[Pulse internal]\nInternal"),
    { clientNote: "Plain client note", internalNote: "Internal" }
  );

  assert.deepEqual(
    splitReconCombinedNote_("• Bank reconciliation actual: set to £2,500\n[Note: Late payment]"),
    { clientNote: "Late payment", internalNote: "" }
  );
});

test("Cat155.2 sanitizeClientPortalCashCellNote strips internal sections and legacy unbracketed prefixes", () => {
  assert.equal(
    sanitizeClientPortalCashCellNote("[Note: Visible client text]\n[Pulse internal]\nPrivate audit memo"),
    "[Note: Visible client text]"
  );
  assert.equal(
    sanitizeClientPortalCashCellNote("[Pulse internal]\nPrivate only memo"),
    ""
  );
  assert.equal(
    sanitizeClientPortalCashCellNote("Private legacy memo\n[Note: Visible client memo]"),
    "[Note: Visible client memo]"
  );
  assert.equal(
    sanitizeClientPortalCashCellNote("• Bank reconciliation actual: set to £12,000 — Client note\n[Pulse internal]\nSecret"),
    "• Bank reconciliation actual: set to £12,000 — Client note"
  );
  assert.equal(sanitizeClientPortalCashCellNote(""), "");
});

test("Cat155.3 note-only update via saveCashflowReconCellsDirect preserves adjustment amount and hides internal note from Portal", async () => {
  const { sb, clientId, clientName, clientSheetId } = makeTestFixture();
  const ym = "2026-07";
  const colIdx = getColIdxForYm(ym);

  await saveOneOffCashAdjustment({
    clientId,
    clientName,
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      periodYm: ym,
      effectMode: "delta",
      amount: 1500,
      title: "Expected early receipt",
    },
    userEmail: "admin@pulse.test",
  });

  await saveCashflowReconCellsDirect({
    clientSheetId,
    clientName,
    updates: [],
    notes: [{ rowNum: 7, colIdx, note: "[Pulse internal]\nManager audit memo" }],
    isAdmin: true,
  });

  const items = sb
    .__getRows("pulse_cash_adjustment_items")
    .filter((it) => it.target_row_key === "cash_incoming_adjustment" && it.period_ym === ym && it.is_active);
  assert.equal(items.length, 1);
  assert.equal(Number(items[0].amount), 1500, "Note-only update must NOT zero out existing delta amount");
  assert.equal(items[0].internal_note, "Manager audit memo");
  assert.equal(items[0].client_note, "");

  const portalMap = await buildPortalAdjustmentItemsByMonth(sb, clientId);
  const portalItems = portalMap?.[ym]?.cashConfInflow || [];
  assert.equal(portalItems.length, 1);
  assert.equal(portalItems[0].clientNote || "", "");

  const compMap = await listClientComposableReconMap(sb, clientId);
  const entry = compMap[`cash_incoming_adjustment::${ym}`];
  assert.ok(entry);
  assert.equal(entry.primaryInternalNote, "Manager audit memo");
  assert.equal(entry.primaryClientNote, "");
});

test("Cat155.4 direct numeric edits on multi-item composable stack preserve existing items and keep L10 green", async () => {
  const { sb, sbCtx, clientId, clientName, clientSheetId } = makeTestFixture();
  const prevYm = "2026-07";
  const ym = "2026-08";
  const colIdx = getColIdxForYm(ym);

  await saveOneOffCashAdjustment({
    clientId,
    clientName,
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      periodYm: ym,
      effectMode: "delta",
      amount: 3200,
      title: "August new retainer uplift",
    },
    userEmail: "admin@pulse.test",
  });

  await applyReconCarryoverCashAdjustment({
    supabase: sb,
    sbCtx,
    targetRowKey: "cash_incoming_adjustment",
    targetPeriodYm: prevYm,
    nextPeriodYm: ym,
    carryOverAmount: 4000,
    offsetMode: "custom",
    userEmail: "eom_recon",
    commitEngine: true,
  });

  // Protected stack total is 3200 + 4000 = 7200; edit to 8000 -> residual +800
  await saveCashflowReconCellsDirect({
    clientSheetId,
    clientName,
    updates: [{ rowNum: 7, colIdx, value: 8000 }],
    isAdmin: true,
  });

  let active = sb
    .__getRows("pulse_cash_adjustment_items")
    .filter((it) => it.target_row_key === "cash_incoming_adjustment" && it.period_ym === ym && it.is_active);
  assert.equal(active.length, 3, "Expected uplift + carry-over + residual delta");
  assert.equal(Number(active.find((i) => i.title === "August new retainer uplift").amount), 3200);
  assert.equal(Number(active.find((i) => i.source_kind === "recon_carryover").amount), 4000);
  assert.equal(Number(active.find((i) => i.title === "Manual reconciliation adjustment").amount), 800);

  // Edit to 7500 -> residual updates in place to +300
  await saveCashflowReconCellsDirect({
    clientSheetId,
    clientName,
    updates: [{ rowNum: 7, colIdx, value: 7500 }],
    isAdmin: true,
  });

  active = sb
    .__getRows("pulse_cash_adjustment_items")
    .filter((it) => it.target_row_key === "cash_incoming_adjustment" && it.period_ym === ym && it.is_active);
  assert.equal(active.length, 3);
  assert.equal(Number(active.find((i) => i.title === "Manual reconciliation adjustment").amount), 300);

  // Edit back to 7200 -> residual deactivates cleanly
  await saveCashflowReconCellsDirect({
    clientSheetId,
    clientName,
    updates: [{ rowNum: 7, colIdx, value: 7200 }],
    isAdmin: true,
  });

  active = sb
    .__getRows("pulse_cash_adjustment_items")
    .filter((it) => it.target_row_key === "cash_incoming_adjustment" && it.period_ym === ym && it.is_active);
  assert.equal(active.length, 2, "Residual item should deactivate when total equals protected stack");
  assert.ok(active.some((i) => i.title === "August new retainer uplift"));
  assert.ok(active.some((i) => i.source_kind === "recon_carryover"));

  const inv = await verifyClientCashflowInvariants({ supabase: sb, clientId, clientName });
  assert.equal(inv.ok, true, `Expected L10 invariants ok, got: ${inv.violations.join("; ")}`);
});

test("Cat155.5 clearing one leg of an active timing_shift deactivates both legs and schedule cleanly", async () => {
  const { sb, clientId, clientName, clientSheetId } = makeTestFixture();
  const fromYm = "2026-07";
  const toYm = "2026-08";
  const fromColIdx = getColIdxForYm(fromYm);

  await saveTimingShiftCashAdjustment({
    clientId,
    clientName,
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      fromYm,
      toYm,
      amount: 5000,
      title: "Client invoice slip to August",
    },
    userEmail: "admin@pulse.test",
  });

  const schedBefore = sb.__getRows("pulse_cash_adjustment_schedules");
  assert.equal(schedBefore.length, 1);
  assert.equal(schedBefore[0].is_active, true);

  await saveCashflowReconCellsDirect({
    clientSheetId,
    clientName,
    updates: [{ rowNum: 7, colIdx: fromColIdx, value: "" }],
    isAdmin: true,
  });

  const schedAfter = sb.__getRows("pulse_cash_adjustment_schedules");
  assert.equal(schedAfter[0].is_active, false, "Timing shift schedule must deactivate when one leg is cleared");
  const activeLegs = sb
    .__getRows("pulse_cash_adjustment_items")
    .filter((it) => it.schedule_id === schedAfter[0].id && it.is_active);
  assert.equal(activeLegs.length, 0, "Both timing shift legs must deactivate together");

  const inv = await verifyClientCashflowInvariants({ supabase: sb, clientId, clientName });
  assert.equal(inv.ok, true, `Expected L10 invariants ok, got: ${inv.violations.join("; ")}`);
});

test("Cat155.6 static guard: sign-blind Math.sign opposite-sign match bypass removed from recon views", () => {
  const reconTabSrc = fs.readFileSync(path.join(ROOT, "components/CashflowReconTab.jsx"), "utf8");
  const workbenchSrc = fs.readFileSync(path.join(ROOT, "components/CashflowWorkbenchView.jsx"), "utf8");
  assert.ok(
    !reconTabSrc.includes("Math.sign(combinedTotalVal) !== Math.sign(txVal)"),
    "CashflowReconTab must not contain sign-blind combinedTotalVal match check"
  );
  assert.ok(
    !reconTabSrc.includes("Math.sign(totalVal) !== Math.sign(txVal)"),
    "CashflowReconTab must not contain sign-blind totalVal match check"
  );
  assert.ok(
    !workbenchSrc.includes("Math.sign(combinedTotalVal) !== Math.sign(txVal)"),
    "CashflowWorkbenchView must not contain sign-blind combinedTotalVal match check"
  );
  assert.ok(
    !workbenchSrc.includes("Math.sign(totalVal) !== Math.sign(txVal)"),
    "CashflowWorkbenchView must not contain sign-blind totalVal match check"
  );
});
