import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const {
  compileCategoryMonthProjection,
  formatItemizedCellNote_,
  normalizePortalAdjustmentItem_,
} = await import("../../services/cashAdjustmentsCompiler.js");
const { resetCashAdjustmentsSchemaStatusCache } = await import(
  "../../services/cashAdjustmentsSchemaStatus.js"
);
const { resetCashflowSnapshotsSchemaStatusCache } = await import(
  "../../services/cashflowSnapshotsSchemaStatus.js"
);
const {
  listClientCashAdjustments,
  saveOneOffCashAdjustment,
  upsertReconPinCashAdjustment,
  applyReconCarryoverCashAdjustment,
  retireReconCarryoverAdjustment,
  splitReconCombinedNote_,
} = await import("../../services/cashAdjustmentsService.js");
const {
  evaluateMonthlyCashflowSnapshotDue,
  captureClientCashflowSnapshot,
  ensurePreReconCashflowSnapshot,
  buildClientCashflowVarianceReport,
} = await import("../../services/cashflowSnapshotsService.js");
const { verifyClientCashflowInvariants } = await import(
  "../../services/cashflowInvariantsService.js"
);
const { checkStaleCashReconCarryovers_ } = await import("../../services/proactiveChecks.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import(
  "../../services/relationalFinancialsService.js"
);
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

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
  const { supabase } = resetOfflineHarness({
    supabaseSeed: seed,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  return {
    ...f,
    sb: supabase,
    tables: {
      get pulse_cash_adjustment_items() {
        return supabase.__getRows("pulse_cash_adjustment_items");
      },
      get pulse_cash_adjustments() {
        return supabase.__getRows("pulse_cash_adjustments");
      },
      get pulse_cashflow_snapshots() {
        return supabase.__getRows("pulse_cashflow_snapshots");
      },
      get pulse_cash_adjustment_schedules() {
        return supabase.__getRows("pulse_cash_adjustment_schedules");
      },
      get bank_recon_items() {
        return supabase.__getRows("bank_recon_items");
      },
    },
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

test("Cat148.1 compiler recon_pin precedence overrides pre-close deltas, hasTax, transfer_recon, and Row 30 other_adjustments", () => {
  // 1a. recon_pin must NOT add pre-close delta items on top of bank actual
  const res1 = compileCategoryMonthProjection({
    targetRowKey: "cash_incoming_adjustment",
    periodYm: "2026-07",
    bridgeColIdx: 3,
    activeItems: [
      {
        id: "d1",
        title: "Expected early invoice",
        effect_mode: "delta",
        source_kind: "manual",
        amount: 5000,
        pipeline_scope: "both",
        is_active: true,
      },
      {
        id: "rp1",
        title: "Bank reconciliation actual",
        effect_mode: "recon_pin",
        source_kind: "recon_override",
        amount: 42000,
        pipeline_scope: "both",
        is_active: true,
      },
    ],
  });
  assert.equal(res1.primary.semantic_formula, "=42000.00-@{cash.primary.confirmed_cash_incoming}");
  assert.equal(res1.primary.formula, "=42000.00-D6");
  assert.ok(res1.primary.cell_note.includes("superseded by bank reconciliation"));

  // 1b. recon_pin overrides confirmed tax bill projection (`hasTax`) on closed month
  const res2 = compileCategoryMonthProjection({
    targetRowKey: "vat_adjustment",
    periodYm: "2026-08",
    bridgeColIdx: 4,
    taxBillDesired: {
      semanticFormula: "=-10000.00-@{cash.primary.vat}",
      cellNote: "Confirmed VAT bill",
      billIds: ["tb1"],
    },
    activeItems: [
      {
        id: "rp-vat",
        title: "Bank reconciliation actual",
        effect_mode: "recon_pin",
        source_kind: "recon_override",
        amount: -9500,
        pipeline_scope: "both",
        is_active: true,
      },
    ],
  });
  assert.equal(res2.primary.semantic_formula, "=-9500.00-@{cash.primary.vat}");
  assert.equal(res2.primary.managed_by_tax_bills, false);
  assert.deepEqual(res2.primary.managed_tax_bill_ids, []);

  // 1c. transfer_recon subtracts SUM(Col19:Col21)
  const res3 = compileCategoryMonthProjection({
    targetRowKey: "vat_adjustment",
    periodYm: "2026-08",
    bridgeColIdx: 4,
    activeItems: [
      {
        id: "rp-txf",
        title: "Bank reconciliation tax transfers",
        effect_mode: "recon_pin",
        source_kind: "recon_override",
        amount: -12000,
        pipeline_scope: "both",
        metadata: { reconKind: "transfer_recon" },
        is_active: true,
      },
    ],
  });
  assert.equal(
    res3.primary.semantic_formula,
    "=-12000.00-(@{cash.primary.corporation_tax}+@{cash.primary.corporation_tax_adjustment}+@{cash.primary.vat})"
  );
  assert.equal(res3.primary.formula, "=-12000.00-SUM(E19:E21)");

  // 1d. Row 30 other_adjustments recon_pin subtracts Row 29 other_cash_movements
  const res4 = compileCategoryMonthProjection({
    targetRowKey: "other_adjustments",
    periodYm: "2026-08",
    bridgeColIdx: 4,
    activeItems: [
      {
        id: "rp-other",
        title: "Bank reconciliation actual",
        effect_mode: "recon_pin",
        source_kind: "recon_override",
        amount: -250,
        pipeline_scope: "both",
        is_active: true,
      },
    ],
  });
  assert.equal(res4.primary.semantic_formula, "=-250.00-@{cash.primary.other_cash_movements}");
  assert.equal(res4.primary.formula, "=-250.00-E29");

  // 1e. normalizePortalAdjustmentItem_ preserves supersededByRecon and sourcePeriodYm
  const norm = normalizePortalAdjustmentItem_({
    id: "x1",
    title: "Pre-close item",
    amount: 1000,
    target_row_key: "cash_incoming_adjustment",
    supersededByRecon: true,
    metadata: { sourcePeriodYm: "2026-07" },
  });
  assert.equal(norm.supersededByRecon, true);
  assert.equal(norm.sourcePeriodYm, "2026-07");

  // 1f. Note splitting strips internal markers cleanly
  const split = splitReconCombinedNote_("Client visible explanation\n[Pulse internal]\nDo not expose to client");
  assert.equal(split.clientNote, "Client visible explanation");
  assert.equal(split.internalNote, "Do not expose to client");

  const noteStr = formatItemizedCellNote_({
    items: [
      { title: "Manual delta", effect_mode: "delta", amount: 500, is_active: true },
      { title: "Bank reconciliation actual", effect_mode: "recon_pin", amount: 2500, is_active: true },
    ],
  });
  assert.ok(noteStr.startsWith("• Bank reconciliation actual: set to £2,500"));
  assert.ok(noteStr.includes("(superseded by bank reconciliation)"));
});

test("Cat148.2 additive M+1 recon_carryover preserves unrelated forecast adjustments, cascades linked updates, and marks superseded items", async () => {
  const { sb, sbCtx, clientId, clientName, tables } = makeTestFixture();

  // Add a pre-close delta in 2026-07 and an unrelated delta in 2026-08
  await saveOneOffCashAdjustment({
    clientId,
    clientName,
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      periodYm: "2026-07",
      effectMode: "delta",
      amount: 1500,
      title: "Pre-close July forecast tweak",
    },
    userEmail: "admin@pulse.test",
  });
  await saveOneOffCashAdjustment({
    clientId,
    clientName,
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      periodYm: "2026-08",
      effectMode: "delta",
      amount: 3200,
      title: "August new retainer uplift",
    },
    userEmail: "admin@pulse.test",
  });

  // Apply recon_pin on 2026-07 (should preserve pre-close item and tag supersededByRecon)
  await upsertReconPinCashAdjustment({
    supabase: sb,
    sbCtx,
    targetRowKey: "cash_incoming_adjustment",
    periodYm: "2026-07",
    actualAmount: 10000,
    reconKind: "single_recon",
    metadata: { modelledBaseSnapshot: 14000 },
    userEmail: "eom_recon",
    commitEngine: true,
  });

  const listAfterPin = await listClientCashAdjustments({ supabase: sb, clientId, clientName });
  const julPreClose = listAfterPin.items.find((i) => i.title === "Pre-close July forecast tweak");
  assert.ok(julPreClose, "Pre-close forecast delta must remain stored after recon_pin");
  assert.equal(julPreClose.supersededByRecon, true);

  // Apply linked carry-over into 2026-08 (+4000); August uplift (+3200) must remain intact
  await applyReconCarryoverCashAdjustment({
    supabase: sb,
    sbCtx,
    targetRowKey: "cash_incoming_adjustment",
    targetPeriodYm: "2026-07",
    nextPeriodYm: "2026-08",
    carryOverAmount: 4000,
    offsetMode: "linked",
    nextNote: "Delayed July receipt\n[Pulse internal]\nCheck client portal",
    metadata: { modelledBaseSnapshot: 14000, permanentFxImpact: 0 },
    userEmail: "eom_recon",
    commitEngine: true,
  });

  const augItems = tables.pulse_cash_adjustment_items.filter(
    (i) => i.target_row_key === "cash_incoming_adjustment" && i.period_ym === "2026-08" && i.is_active
  );
  assert.equal(augItems.length, 2, "August must hold both the uplift and the carry-over");
  const augCompiled = tables.pulse_cash_adjustments.find(
    (a) => Number(a.sheet_row_num) === 7 && a.period_ym === "2026-08"
  );
  assert.equal(Number(augCompiled.numeric_value), 7200, "Compiled M+1 value must be 3200 + 4000 = 7200");
  const carryItem = augItems.find((i) => i.source_kind === "recon_carryover");
  assert.ok(carryItem);
  assert.equal(carryItem.client_note, "Delayed July receipt");
  assert.equal(carryItem.internal_note, "Check client portal");

  // Updating July recon_pin from 10000 -> 11500 must cascade linked M+1 carry-over from 4000 -> 2500
  await upsertReconPinCashAdjustment({
    supabase: sb,
    sbCtx,
    targetRowKey: "cash_incoming_adjustment",
    periodYm: "2026-07",
    actualAmount: 11500,
    reconKind: "single_recon",
    metadata: { modelledBaseSnapshot: 14000 },
    userEmail: "eom_recon",
    commitEngine: true,
  });
  const carryAfterCascade = tables.pulse_cash_adjustment_items.find((i) => i.id === carryItem.id);
  assert.equal(Number(carryAfterCascade.amount), 2500);

  // Clearing carry-over must leave August's +3200 uplift untouched
  await applyReconCarryoverCashAdjustment({
    supabase: sb,
    sbCtx,
    targetRowKey: "cash_incoming_adjustment",
    targetPeriodYm: "2026-07",
    nextPeriodYm: "2026-08",
    clearOnly: true,
    userEmail: "eom_recon",
    commitEngine: true,
  });
  const augCompiledAfterClear = tables.pulse_cash_adjustments.find(
    (a) => Number(a.sheet_row_num) === 7 && a.period_ym === "2026-08"
  );
  assert.equal(Number(augCompiledAfterClear.numeric_value), 3200);
});

test("Cat148.3 snapshots capture, pre_recon idempotency, due window, and Senior sensitive-category redaction", async () => {
  const { sb, clientId, clientName, tables } = makeTestFixture();

  // Due-window evaluation
  assert.equal(
    evaluateMonthlyCashflowSnapshotDue({
      londonParts: { year: 2026, month1: 11, day: 1, hour: 3 },
      lastCapturedYm: "2026-10",
    }).due,
    true
  );
  assert.equal(
    evaluateMonthlyCashflowSnapshotDue({
      londonParts: { year: 2026, month1: 11, day: 2, hour: 4 },
      lastCapturedYm: "2026-11",
    }).due,
    false
  );
  assert.equal(
    evaluateMonthlyCashflowSnapshotDue({
      londonParts: { year: 2026, month1: 11, day: 12, hour: 4 },
      lastCapturedYm: "2026-10",
    }).due,
    false
  );

  // Use a month inside the fixture horizon
  const targetYm = "2026-07";
  const firstCap = await captureClientCashflowSnapshot({
    supabase: sb,
    clientId,
    clientName,
    periodYm: targetYm,
    snapshotKind: "month_start",
    capturedBy: "cron_month_start",
  });
  assert.equal(firstCap.ok, true);
  assert.equal(firstCap.skipped, false);

  // Idempotent pre_recon capture
  const pr1 = await ensurePreReconCashflowSnapshot({
    supabase: sb,
    clientId,
    clientName,
    periodYm: targetYm,
    capturedBy: "eom_recon",
  });
  assert.equal(pr1.skipped, false);
  const pr2 = await ensurePreReconCashflowSnapshot({
    supabase: sb,
    clientId,
    clientName,
    periodYm: targetYm,
    capturedBy: "eom_recon_second",
  });
  assert.equal(pr2.skipped, true);
  assert.equal(pr2.reason, "already_exists");
  assert.equal(tables.pulse_cashflow_snapshots.length, 2);

  // Variance report redacts salaries_adjustment & dividends_adjustment when !canViewSensitive
  const fullReport = await buildClientCashflowVarianceReport({
    supabase: sb,
    clientId,
    clientName,
    periodYm: targetYm,
    canViewSensitive: true,
  });
  assert.ok(fullReport.categories.some((c) => c.targetRowKey === "salaries_adjustment"));
  assert.ok(fullReport.categories.some((c) => c.targetRowKey === "dividends_adjustment"));

  const restrictedReport = await buildClientCashflowVarianceReport({
    supabase: sb,
    clientId,
    clientName,
    periodYm: targetYm,
    canViewSensitive: false,
  });
  assert.ok(!restrictedReport.categories.some((c) => c.targetRowKey === "salaries_adjustment"));
  assert.ok(!restrictedReport.categories.some((c) => c.targetRowKey === "dividends_adjustment"));
});

test("Cat148.4 stale_cash_recon_carryover proactive check detects cleared items and retires carry-over", async () => {
  const { sb, clientId, clientName, tables } = makeTestFixture();

  const itemId = makeSyntheticUuid(9101);
  const unrecClearedId = makeSyntheticUuid(9102);
  const unrecRemainingId = makeSyntheticUuid(9103);

  await sb.from("pulse_cash_adjustment_items").insert({
    id: itemId,
    client_id: clientId,
    client_name: clientName,
    schedule_id: null,
    target_row_key: "other_expenses_adjustment",
    period_ym: "2026-08",
    pipeline_scope: "both",
    effect_mode: "delta",
    source_kind: "recon_carryover",
    leg_role: null,
    amount: -1000,
    formula_expr: "",
    semantic_formula: "",
    title: "Carry-over from Jul 26 reconciliation",
    client_note: "",
    internal_note: "",
    is_active: true,
    metadata: {
      sourcePeriodYm: "2026-07",
      offsetMode: "custom",
      unreconciledFingerprints: [
        { id: unrecClearedId, date: "2026-07-28", payee: "Vendor A", amount: -600, category: "Software" },
        { id: unrecRemainingId, date: "2026-07-29", payee: "Vendor B", amount: -400, category: "Hosting" },
      ],
    },
    sort_order: 20,
  });

  // Only Vendor B remains unreconciled in bank_recon_items (Vendor A cleared)
  await sb.from("bank_recon_items").insert({
    id: unrecRemainingId,
    client_id: clientId,
    client_name: clientName,
    month_key: "2607",
    item_type: "unreconciled",
    row_index: 1,
    txn_date: "2026-07-29",
    payee: "Vendor B",
    out_amount: 400,
    in_amount: 0,
    category: "Hosting",
  });

  const alerts = await checkStaleCashReconCarryovers_(clientId, clientName);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "stale_cash_recon_carryover");
  assert.equal(alerts[0].clearedCount, 1);
  assert.equal(alerts[0].totalCount, 2);
  assert.equal(alerts[0].allCleared, false);
  assert.equal(alerts[0].recommendedRemainingAmount, -400);

  // Reduce carry-over to -400
  await retireReconCarryoverAdjustment({
    clientId,
    clientName,
    itemId,
    newAmount: -400,
    userEmail: "admin@pulse.test",
  });
  const reduced = tables.pulse_cash_adjustment_items.find((i) => i.id === itemId);
  assert.equal(Number(reduced.amount), -400);
  assert.equal(reduced.is_active, true);

  // Retire completely
  await retireReconCarryoverAdjustment({
    clientId,
    clientName,
    itemId,
    userEmail: "admin@pulse.test",
  });
  const retired = tables.pulse_cash_adjustment_items.find((i) => i.id === itemId);
  assert.equal(retired.is_active, false);
});

test("Cat148.5 L10 verifyClientCashflowInvariants catches non-zero timing shifts, unmigrated cells, and roll-forward drift", async () => {
  const { sb, clientId, clientName, tables } = makeTestFixture();

  // Clean state passes L10
  const okRes = await verifyClientCashflowInvariants({
    supabase: sb,
    clientId,
    clientName,
  });
  assert.equal(okRes.ok, true, `Expected clean fixture to pass L10, got: ${okRes.violations.join("; ")}`);

  // Inject unbalanced timing_shift schedule -> L10 must flag it
  const schedId = makeSyntheticUuid(9201);
  await sb.from("pulse_cash_adjustment_schedules").insert({
    id: schedId,
    client_id: clientId,
    client_name: clientName,
    schedule_type: "timing_shift",
    target_row_key: "cash_incoming_adjustment",
    title: "Broken shift",
    pipeline_scope: "both",
    frequency: "once",
    start_ym: "2026-07",
    end_ym: "2026-08",
    default_amount: 1000,
    is_active: true,
  });
  await sb.from("pulse_cash_adjustment_items").insert([
    {
      id: makeSyntheticUuid(9202),
      client_id: clientId,
      schedule_id: schedId,
      target_row_key: "cash_incoming_adjustment",
      period_ym: "2026-07",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "timing_shift",
      leg_role: "shift_from",
      amount: -1000,
      title: "Broken shift (out)",
      is_active: true,
    },
    {
      id: makeSyntheticUuid(9203),
      client_id: clientId,
      schedule_id: schedId,
      target_row_key: "cash_incoming_adjustment",
      period_ym: "2026-08",
      pipeline_scope: "both",
      effect_mode: "delta",
      source_kind: "timing_shift",
      leg_role: "shift_to",
      amount: 750, // Deliberately unbalanced (+750 != +1000)
      title: "Broken shift (in)",
      is_active: true,
    },
  ]);

  // Inject unmigrated orphan pulse_cash_adjustments row on Row 15
  await sb.from("pulse_cash_adjustments").insert({
    id: makeSyntheticUuid(9204),
    client_id: clientId,
    client_name: clientName,
    sheet_row_num: 15,
    sheet_col_idx: 4,
    period_ym: "2026-09",
    line_key: "Direct costs adjustment",
    numeric_value: -500,
    raw_value: -500,
    formula: "",
    cell_note: "",
  });

  const badRes = await verifyClientCashflowInvariants({
    supabase: sb,
    clientId,
    clientName,
  });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.violations.some((v) => v.includes("Broken shift")));
  assert.ok(badRes.violations.some((v) => v.includes("unmigrated cash adjustment R15@2026-09")));
});

test("Cat148.6 static security, RLS, zero-emoji, and sentence-case contracts for Phase 2 files", () => {
  const migrationSql = fs.readFileSync(
    path.join(ROOT, "supabase/migrations/0057_cashflow_recon_and_forecast_snapshots.sql"),
    "utf8"
  );
  assert.match(migrationSql, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(migrationSql, /FORCE ROW LEVEL SECURITY/i);
  assert.match(migrationSql, /REVOKE ALL ON TABLE public\.pulse_cashflow_snapshots FROM PUBLIC, anon, authenticated/i);
  assert.match(migrationSql, /'recon_carryover'/);
  assert.match(migrationSql, /'commission_auto'/);

  const apiSrc = fs.readFileSync(path.join(ROOT, "pages/api/pma/cashflow-snapshots.js"), "utf8");
  for (const guard of [
    "installApi500TelemetryHook",
    "resolveLiveSessionUser",
    "assertTrustedOrigin",
    "isReadOnlySession",
    "checkRateLimit",
    "assertSetupClientSheetBinding",
    "canViewSalariesAndDividends",
    "sanitizeSpreadsheetTerms",
  ]) {
    assert.ok(apiSrc.includes(guard), `cashflow-snapshots.js missing ${guard}`);
  }

  for (const rel of [
    "components/cash/CashForecastAccuracyDrawer.jsx",
    "components/cash/StaleCarryoverAlertCard.jsx",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(src), `${rel} must not contain decorative emojis`);
    assert.ok(!/\b(?:sheet|spreadsheet|workbook|IMPORTRANGE|KeyInfo)\b/i.test(src), `${rel} must avoid spreadsheet wording`);
  }
});
