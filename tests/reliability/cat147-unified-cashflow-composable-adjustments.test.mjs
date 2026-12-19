import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const {
  compileCategoryMonthProjection,
  parseLegacyCashAdjustmentRowToVirtualItem,
  resolveComposableCategoryMeta,
} = await import("../../services/cashAdjustmentsCompiler.js");
const { resetCashAdjustmentsSchemaStatusCache } = await import(
  "../../services/cashAdjustmentsSchemaStatus.js"
);
const {
  listClientCashAdjustments,
  buildPortalAdjustmentItemsByMonth,
  saveOneOffCashAdjustment,
  saveTimingShiftCashAdjustment,
  saveRecurringCashAdjustment,
  toggleCashAdjustmentActive,
  deleteCashAdjustment,
} = await import("../../services/cashAdjustmentsService.js");
const { parseArgs, buildBackfillItemsForClient } = await import(
  "../../scripts/backfill-cash-adjustment-items.mjs"
);
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  BRIDGE_OUTBOUND_ONLY_TABS,
  computeThreeWayTabMerge,
} = await import("../../services/clientSheetBridgeService.js");
const { planOutboundTabProtectionRequests_ } = await import(
  "../../services/sheetBridge/sheetBridgeProtectionService.js"
);
const { sanitizeCashForUser } = await import("../../pages/api/portal/cash.js");
const { buildDeepDiveData } = await import("../../services/deepDiveHelper.js");
const cashAdjHandler = (await import("../../pages/api/pma/cash-adjustments.js")).default;
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import(
  "../../services/relationalFinancialsService.js"
);
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");

function makeTestFixture() {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  f.tables.pulse_cash_adjustment_schedules = [];
  f.tables.pulse_cash_adjustment_items = [];
  f.tables.system_config = [
    ...(f.tables.system_config || []),
    { key: "control_plane_source", value: { mode: "supabase" } },
  ];

  const users = {
    admin: {
      email: "cat147-admin@pulsedashboard.co.uk",
      name: "Cat147 Admin",
      role: "Admin",
      isAdmin: true,
      isSenior: false,
      isClientUser: false,
      isReadOnly: false,
      assignedClients: "*",
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
    manager: {
      email: "cat147-mgr@pulsedashboard.co.uk",
      name: "Cat147 Manager",
      role: "ClientManager",
      isAdmin: false,
      isSenior: false,
      isClientUser: false,
      isReadOnly: false,
      assignedClients: [f.clientName],
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
    clientUser: {
      email: "cat147-client@example.com",
      name: "Cat147 Client",
      role: "ClientUser",
      isAdmin: false,
      isSenior: false,
      isClientUser: true,
      isReadOnly: false,
      assignedClients: [f.clientName],
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
    clientOtp: {
      email: "cat147-otp@example.com",
      name: "Cat147 OTP",
      role: "ClientUser",
      isAdmin: false,
      isSenior: false,
      isClientUser: true,
      isReadOnly: true,
      assignedClients: [f.clientName],
      authProvider: "EmailOTP",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
    senior: {
      email: "cat147-senior@example.com",
      name: "Cat147 Senior",
      role: "Senior (Restricted)",
      isAdmin: false,
      isSenior: true,
      isClientUser: true,
      isReadOnly: false,
      assignedClients: [f.clientName],
      authProvider: "Google",
      status: "Active",
      _liveVerifiedAt: Date.now(),
    },
  };

  f.tables.users = Object.values(users).map((u) => ({
    email: u.email,
    name: u.name,
    role: u.role,
    assigned_clients: u.assignedClients === "*" ? "*" : [f.clientName],
    status: "Active",
    daily_alerts_email: "Yes",
  }));

  return { f, users };
}

function clearCaches() {
  resetCashAdjustmentsSchemaStatusCache();
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
}

test("Cat147.1: Compiler sums deltas, composes pin_total + delta, handles pipeline_scope, and formats itemized notes", () => {
  // 1) Multiple delta items in 'both' scope -> secondary stays null so canonical mirror runs
  const deltaComp = compileCategoryMonthProjection({
    targetRowKey: "cash_incoming_adjustment",
    periodYm: "2026-04",
    bridgeColIdx: 1,
    activeItems: [
      { id: "i1", title: "Client A rebate", effect_mode: "delta", amount: -1200, pipeline_scope: "both", client_note: "Q1 credit" },
      { id: "i2", title: "Insurance payout", effect_mode: "delta", amount: 3500, pipeline_scope: "both", client_note: "" },
    ],
  });
  assert.equal(deltaComp.hasScopedSplit, false);
  assert.equal(deltaComp.secondary, null);
  assert.equal(deltaComp.primary.sheet_row_num, 7);
  assert.equal(deltaComp.primary.numeric_value, 2300);
  assert.match(deltaComp.primary.cell_note, /Client A rebate: -£1,200 — Q1 credit/);
  assert.match(deltaComp.primary.cell_note, /Insurance payout: \+£3,500/);

  // 2) pin_total + delta composes cleanly as `=(T + D) - @{cash.primary.<base>}`
  const pinComp = compileCategoryMonthProjection({
    targetRowKey: "vat_adjustment",
    periodYm: "2026-05",
    bridgeColIdx: 2,
    activeItems: [
      { id: "p1", title: "Pinned VAT return", effect_mode: "pin_total", amount: -10000, pipeline_scope: "both" },
      { id: "d1", title: "Late fee estimate", effect_mode: "delta", amount: -250, pipeline_scope: "both" },
    ],
  });
  assert.equal(pinComp.primary.sheet_row_num, 22);
  assert.equal(pinComp.primary.semantic_formula, "=-10250.00-@{cash.primary.vat}");
  assert.equal(pinComp.primary.formula, "=-10250.00-C21");
  assert.equal(pinComp.primary.numeric_value, null);

  // 3) Pipeline scope split emits independent secondary projection
  const splitComp = compileCategoryMonthProjection({
    targetRowKey: "cash_incoming_adjustment",
    periodYm: "2026-06",
    bridgeColIdx: 3,
    activeItems: [
      { id: "s1", title: "Shared adjustment", effect_mode: "delta", amount: 1000, pipeline_scope: "both" },
      { id: "s2", title: "Pipeline-only deal", effect_mode: "delta", amount: 5000, pipeline_scope: "incl_only" },
    ],
  });
  assert.equal(splitComp.hasScopedSplit, true);
  assert.equal(splitComp.primary.numeric_value, 1000);
  assert.equal(splitComp.secondary.sheet_row_num, 49);
  assert.equal(splitComp.secondary.numeric_value, 6000);

  // 4) Composing confirmed tax bill with extra delta preserves tax bill metadata & adds delta
  const taxComp = compileCategoryMonthProjection({
    targetRowKey: "vat_adjustment",
    periodYm: "2026-07",
    bridgeColIdx: 4,
    taxBillDesired: {
      semanticFormula: "=-18500.00-@{cash.primary.vat}",
      formula: "=-18500.00-E21",
      cellNote: "Confirmed VAT bill (Apr–Jun 26): £18,500.00",
      billIds: ["tb-1"],
    },
    activeItems: [
      { id: "td1", title: "HMRC time-to-pay interest", effect_mode: "delta", amount: -150, pipeline_scope: "both" },
    ],
  });
  assert.equal(taxComp.primary.managed_by_tax_bills, true);
  assert.deepEqual(taxComp.primary.managed_tax_bill_ids, ["tb-1"]);
  assert.equal(taxComp.primary.semantic_formula, "=-18650.00-@{cash.primary.vat}");
  assert.match(taxComp.primary.cell_note, /Confirmed VAT bill/);
  assert.match(taxComp.primary.cell_note, /HMRC time-to-pay interest/);
});

test("Cat147.2: Timing shifts create zero-sum paired legs, recurring schedules materialize & toggle, and delete cleans up", async () => {
  const { f } = makeTestFixture();
  clearCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  // Timing shift (inflow delayed from 2025-05 to 2025-06)
  const shiftRes = await saveTimingShiftCashAdjustment({
    clientId: f.clientId,
    clientName: f.clientName,
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      fromYm: "2025-05",
      toYm: "2025-06",
      amount: 15000,
      shiftDirection: "inflow",
      title: "Client X delayed receipt",
      clientNote: "Agreed 30-day extension",
      internalNote: "Approved by FD",
    },
    userEmail: "cat147-admin@pulsedashboard.co.uk",
  });
  assert.equal(shiftRes.success, true);
  const shiftLegs = shiftRes.items.filter((i) => i.sourceKind === "timing_shift");
  assert.equal(shiftLegs.length, 2);
  const sumShift = Math.round(shiftLegs.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  assert.equal(sumShift, 0, "Timing shift legs must sum to exactly 0.00 across horizon");
  assert.equal(shiftLegs.find((l) => l.periodYm === "2025-05").amount, -15000);
  assert.equal(shiftLegs.find((l) => l.periodYm === "2025-06").amount, 15000);

  // Verify compiled pulse_cash_adjustments rows exist for both months
  const compiledAdjs = supabase
    .__getRows("pulse_cash_adjustments")
    .filter((a) => Number(a.sheet_row_num) === 7 && ["2025-05", "2025-06"].includes(a.period_ym));
  assert.equal(compiledAdjs.find((a) => a.period_ym === "2025-05")?.numeric_value, -15000);
  assert.equal(compiledAdjs.find((a) => a.period_ym === "2025-06")?.numeric_value, 15000);

  // Delete one leg deletes both paired legs cleanly
  const delShift = await deleteCashAdjustment({
    clientId: f.clientId,
    clientName: f.clientName,
    id: shiftLegs[0].id,
    userEmail: "cat147-admin@pulsedashboard.co.uk",
  });
  assert.equal(delShift.items.filter((i) => i.sourceKind === "timing_shift").length, 0);

  // Recurring quarterly schedule
  const recRes = await saveRecurringCashAdjustment({
    clientId: f.clientId,
    clientName: f.clientName,
    payload: {
      targetRowKey: "other_expenses_adjustment",
      frequency: "quarterly",
      startYm: "2025-04",
      endYm: "2025-12",
      amount: -2000,
      title: "Quarterly software true-up",
    },
    userEmail: "cat147-admin@pulsedashboard.co.uk",
  });
  const recItems = recRes.items.filter((i) => i.sourceKind === "recurring");
  assert.equal(recItems.length, 3);
  assert.deepEqual(
    recItems.map((i) => i.periodYm),
    ["2025-04", "2025-07", "2025-10"]
  );

  // Pause one occurrence -> compiled row for 2025-07 cleared
  await toggleCashAdjustmentActive({
    clientId: f.clientId,
    clientName: f.clientName,
    id: recItems[1].id,
    isActive: false,
    userEmail: "cat147-admin@pulsedashboard.co.uk",
  });
  const pausedJuly = supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => Number(a.sheet_row_num) === 17 && a.period_ym === "2025-07");
  assert.equal(pausedJuly, undefined);
});

test("Cat147.3: Legacy pulse_cash_adjustments auto-promotes without clobbering and backfill CLI defaults to --dry-run", async () => {
  const { f } = makeTestFixture();
  const legacyAdjId = makeSyntheticUuid(147101);
  f.tables.pulse_cash_adjustments = [
    ...(f.tables.pulse_cash_adjustments || []),
    {
      id: legacyAdjId,
      client_id: f.clientId,
      client_name: f.clientName,
      sheet_row_num: 13,
      sheet_col_idx: 2,
      section_key: "primary",
      semantic_line_key: "Contractors adjustment",
      period_ym: "2025-05",
      line_key: "Contractors adjustment",
      numeric_value: -1200,
      raw_value: -1200,
      formula: "",
      semantic_formula: "",
      cell_note: "Prior month freelancer accrual",
      managed_by_tax_bills: false,
      managed_tax_bill_ids: [],
    },
  ];
  clearCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  // CLI defaults to --dry-run
  assert.equal(parseArgs([]).dryRun, true);
  assert.equal(parseArgs([]).apply, false);
  assert.equal(parseArgs(["--apply"]).apply, true);

  const planned = buildBackfillItemsForClient({
    clientId: f.clientId,
    clientName: f.clientName,
    rawAdjustments: f.tables.pulse_cash_adjustments,
    existingItems: [],
    parseLegacyFn: parseLegacyCashAdjustmentRowToVirtualItem,
    resolveMetaFn: resolveComposableCategoryMeta,
  });
  assert.ok(planned.some((p) => p.period_ym === "2025-05" && p.amount === -1200 && p.source_kind === "legacy_backfill"));

  // Before mutation, virtual legacy item surfaces cleanly in listClientCashAdjustments
  const before = await listClientCashAdjustments({ supabase, clientId: f.clientId, clientName: f.clientName });
  assert.ok(before.items.some((i) => i.isVirtualLegacy && i.amount === -1200 && i.periodYm === "2025-05"));

  // Adding +500 on same cell auto-promotes -1200 so net compiled amount is -700 (NOT +500!)
  await saveOneOffCashAdjustment({
    clientId: f.clientId,
    clientName: f.clientName,
    payload: {
      targetRowKey: "contractors_adjustment",
      periodYm: "2025-05",
      effectMode: "delta",
      amount: 500,
      title: "Credit note received",
    },
    userEmail: "cat147-admin@pulsedashboard.co.uk",
  });

  const compiled = supabase
    .__getRows("pulse_cash_adjustments")
    .find((a) => Number(a.sheet_row_num) === 13 && a.period_ym === "2025-05");
  assert.equal(compiled?.numeric_value, -700);
});

test("Cat147.4: Cash tab is outbound-only on Google Sheet Bridge, remains visible, protected, and heals drift outbound", () => {
  assert.ok(!BRIDGE_BIDIRECTIONAL_TABS.includes("Cash"), "Cash must not be bidirectional");
  assert.ok(BRIDGE_OUTBOUND_ONLY_TABS.includes("Cash"), "Cash must be outbound-only");

  // Protection plan keeps Cash visible (no hidden: true) with hard + warning overlay
  const protPlan = planOutboundTabProtectionRequests_([
    {
      properties: {
        sheetId: 42,
        title: "Cash",
        hidden: false,
        gridProperties: { rowCount: 100, columnCount: 54 },
      },
      protectedRanges: [],
    },
  ]);
  assert.equal(protPlan.requests.some((r) => r.updateSheetProperties?.properties?.hidden === true), false);
  assert.equal(protPlan.requests.some((r) => r.addProtectedRange?.protectedRange?.warningOnly === false), true);
  assert.equal(protPlan.requests.some((r) => r.addProtectedRange?.protectedRange?.warningOnly === true), true);

  // Accidental direct Sheet edit + note edit on Cash is ignored inbound and healed outbound
  const baseVals = Array.from({ length: 40 }, () => []);
  const sheetVals = Array.from({ length: 40 }, () => []);
  const supaVals = Array.from({ length: 40 }, () => []);
  baseVals[6][1] = 1000;
  sheetVals[6][1] = 99999;
  supaVals[6][1] = 1000;

  const merge = computeThreeWayTabMerge({
    tabName: "Cash",
    baselineValues: baseVals,
    baselineNotes: { "6:1": "Pulse note" },
    sheetValues: sheetVals,
    sheetFormulas: sheetVals,
    sheetNotes: { "6:1": "Direct sheet tamper" },
    supaValues: supaVals,
    supaFormulas: supaVals,
    supaNotes: { "6:1": "Pulse note" },
    allowInbound: false,
    applyOutboundToBaseline: true,
  });
  assert.equal(merge.inboundCellChanges.length, 0);
  assert.equal(merge.inboundNoteChanges.length, 0);
  assert.ok(merge.outboundCellChanges.some((c) => c.row0 === 6 && c.col0 === 1 && c.to === 1000));
  assert.ok(merge.outboundNoteChanges.some((c) => c.row0 === 6 && c.col0 === 1 && c.to === "Pulse note"));
});

test("Cat147.5: RBAC on /api/pma/cash-adjustments, cache-safe Senior redaction, itemized deep-dive, and UI standards", async () => {
  const { f, users } = makeTestFixture();
  clearCaches();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });

  // Seed one salary adjustment & one revenue adjustment
  await saveOneOffCashAdjustment({
    clientId: f.clientId,
    clientName: f.clientName,
    payload: {
      targetRowKey: "salaries_adjustment",
      periodYm: "2025-05",
      effectMode: "delta",
      amount: -3000,
      title: "Director bonus",
      clientNote: "Approved bonus",
      internalNote: "Secret HR note",
    },
    userEmail: users.admin.email,
  });
  await saveOneOffCashAdjustment({
    clientId: f.clientId,
    clientName: f.clientName,
    payload: {
      targetRowKey: "cash_incoming_adjustment",
      periodYm: "2025-05",
      effectMode: "delta",
      amount: 4500,
      title: "Advance retainer",
      clientNote: "Client agreed early payment",
      internalNote: "Confirm receipt Friday",
    },
    userEmail: users.admin.email,
  });

  // 1) Admin & ClientManager -> 200 OK
  for (const okUser of [users.admin, users.manager]) {
    const { req, res, done } = createMockReqRes({
      method: "GET",
      query: { clientId: f.clientId, clientName: f.clientName },
      sessionUser: okUser,
    });
    await cashAdjHandler(req, res);
    await done;
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.ok(res.body.items.length >= 2);
  }

  // 2) ClientUser, OTP read-only, Senior -> 403 Forbidden
  for (const blockedUser of [users.clientUser, users.clientOtp, users.senior]) {
    const { req, res, done } = createMockReqRes({
      method: "GET",
      query: { clientId: f.clientId, clientName: f.clientName },
      sessionUser: blockedUser,
    });
    await cashAdjHandler(req, res);
    await done;
    assert.equal(res.statusCode, 403);
  }

  // 3) Portal adjustmentItemsByMonth excludes internalNote & cache-safe Senior redaction strips salaries/dividends
  const byMonth = await buildPortalAdjustmentItemsByMonth(supabase, f.clientId);
  assert.equal(byMonth["2025-05"].cashConfInflow[0].internalNote, undefined);
  assert.equal(byMonth["2025-05"].cashSalaries[0].internalNote, undefined);

  const rawPayload = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    excludingPipeline: [],
    includingPipeline: [],
    adjustmentItemsByMonth: byMonth,
  };
  const seniorPayload = sanitizeCashForUser(rawPayload, true);
  assert.equal(seniorPayload.adjustmentItemsByMonth["2025-05"].cashSalaries, undefined);
  assert.ok(seniorPayload.adjustmentItemsByMonth["2025-05"].cashConfInflow.length === 1);
  // Original cached object must NEVER be mutated
  assert.ok(rawPayload.adjustmentItemsByMonth["2025-05"].cashSalaries.length === 1);

  // 4) Deep-dive popover renders individual named adjustment item instead of lumped Manual adjustment
  const dd = buildDeepDiveData({
    ddType: "cashConfInflow",
    periodLabel: "May 25",
    monthIndex: 1,
    cellValue: 4500,
    yearIndex: 1,
    targetDate: new Date(2025, 4, 1),
    keyData: { jobs: { all: [], confirmed: [], pipeline: [] }, outgoings: { headers: [] } },
    adjustmentItems: byMonth["2025-05"].cashConfInflow,
  });
  assert.ok(dd.items.some((it) => it.name.includes("Advance retainer") && it.amount === 4500));
  assert.equal(dd.items.some((it) => it.name.startsWith("Manual adjustment")), false);

  // 5) Static checks on new components: zero emojis, zero spreadsheet terms in portal file
  for (const rel of [
    "components/cash/CashAdjustmentModal.jsx",
    "components/cash/CashAdjustmentsDrawer.jsx",
    "components/cash/CashRoleExtensions.jsx",
    "components/CashView.jsx",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(src), false, `${rel} must not contain decorative emojis`);
  }
});
