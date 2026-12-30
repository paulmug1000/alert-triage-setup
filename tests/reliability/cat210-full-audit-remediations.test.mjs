import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const { computeFyCalendar, computeDualFyCalendars, invalidateTenantKeyInfoCache } = await import(
  "../../services/tenantKeyInfoService.js"
);
const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { buildClientProfitShareContext } = await import("../../services/profitShareContextHelper.js");
const { computeNbToFindCashflowSeries } = await import("../../services/calcEngine/nbCashSeriesCalc.js");
const { computeScenarioCashRunway } = await import("../../services/scenarioCashRunwayHelper.js");
const { generateCommissionInstalments } = await import("../../services/commissionsScheduleEngine.js");
const { computeJobVectors } = await import("../../services/calcEngine/jobVectors.js");
const { retParseSheetDate } = await import("../../services/retainersCore.js");
const { buildDeepDiveData, mutateFYDataForScenarios } = await import(
  "../../services/deepDiveBuilderAndScenariosHelper.js"
);
const { sanitizeSpreadsheetTerms } = await import("../../utils/sanitizeSpreadsheetTerms.js");
const { invalidatePmaClientCache, resolvePortalCache, memoryCache } = await import("../../services/cacheService.js");
const { saveClientCommissionsSettings } = await import("../../services/commissionsCrudAndReconcileService.js");
const { detectOutboundRowShiftHazard_ } = await import("../../services/clientSheetBridgeService.js");

const APP_ROOT = path.resolve(process.cwd());
const readRel = (rel) => fs.readFileSync(path.join(APP_ROOT, rel), "utf8");

test("Cat210.1 (C-1/C-2/H-2): QB AcctNum format, multi-line proportional baseDue/basePaid, and historical unpaid bill retention", () => {
  const pullSrc = readRel("services/nativeAccountingPullService.js");
  assert.ok(
    pullSrc.includes("`${cleanMatchedCode} - ${cleanAcctName}`"),
    "fetchQBCostTransactions_ must prepend AcctNum as '<code> - <name>'"
  );
  assert.ok(
    pullSrc.includes("remDue = baseDue") && pullSrc.includes("lineDue = Math.round(remDue * 100) / 100"),
    "fetchQBCostTransactions_ must proportionally allocate baseDue/basePaid across multi-line bills"
  );
  assert.ok(
    pullSrc.includes('statusLower !== "paid"') && pullSrc.includes("Math.abs(Number(row[12])) > 0.005"),
    "pullNativeAccountingDirectCosts must retain open/unpaid/recently-paid historical bills"
  );
  const outgSyncSrc = readRel("services/nativeOutgoingsSyncService.js");
  assert.ok(
    outgSyncSrc.includes("matchesContractorCode_"),
    "nativeOutgoingsSyncService must match contractorCodes on both code and account name"
  );
});

test("Cat210.2 (C-3): saveClientSettingsRelational_ persists expected_payment_date_mode, reconciles unpaid invoices, and recomputes depreciation", () => {
  const src = readRel("services/clientSettingsService.js");
  assert.ok(src.includes("reconcileClientUnpaidInvoiceEffectiveDates"));
  assert.ok(src.includes("expected_payment_date_mode: nextExpectedPaymentDateMode"));
  assert.ok(src.includes("hasDepreciationTreatmentUpdate"));
  assert.ok(src.includes('if (hasMakingUpCos || hasDepreciationTreatmentUpdate) dirtyTabs.add("Outgoings")'));
});

test("Cat210.3 (H-1): invalidatePmaClientCache & saveClientCommissionsSettings clear pulse:client_settings:<name> and support masterSheetId fallback", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientName: "CacheAuditCo",
    clientSheetId: null,
    masterSheetId: "master-cache-audit-1",
  });
  invalidateTenantKeyInfoCache();
  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const settingsKey = "pulse:client_settings:cacheauditco";
  memoryCache.set(settingsKey, { stale: true }, 300);
  await h.redis.set(settingsKey, JSON.stringify({ stale: true }), { EX: 300 });
  const portalKey = `pulse:portal:payload:${f.clientId}`;
  memoryCache.set(portalKey, { stale: true }, 300);
  await h.redis.set(portalKey, JSON.stringify({ stale: true }), { EX: 300 });

  // Call with null clientSheetId, relying on masterSheetId fallback!
  await invalidatePmaClientCache(null, "master-cache-audit-1", ["commissions", "settings"]);
  assert.equal(memoryCache.get(settingsKey), null, "L1 settings cache must be cleared via masterSheetId fallback");
  assert.equal(await h.redis.get(settingsKey), null, "Redis settings cache must be cleared via masterSheetId fallback");

  // Re-warm and call saveClientCommissionsSettings
  await resolvePortalCache({
    cacheKey: settingsKey,
    l1TtlSecs: 60,
    redisTtlSecs: 60,
    fetchFreshFn: async () => ({ v: 1 }),
  });
  await saveClientCommissionsSettings({
    clientId: f.clientId,
    clientName: f.clientName,
    settings: { enabled: true, pnlRecognitionMode: "payout_month" },
  });
  assert.equal(memoryCache.get(settingsKey), null, "saveClientCommissionsSettings must clear L1 settings cache");
  assert.equal(await h.redis.get(settingsKey), null, "saveClientCommissionsSettings must clear Redis settings cache");

  // Static check on recalc runner, repo.commit, and pureOutgoingsAutomatorService
  assert.ok(readRel("services/calcEngine/pureRelationalRecalcRunner.js").includes("invalidatePmaClientCache"));
  assert.ok(readRel("services/automators/relationalAutomatorRepo.js").includes("invalidatePmaClientCache"));
  assert.ok(readRel("services/automators/pureOutgoingsAutomatorService.js").includes("invalidatePmaClientCache"));
});

test("Cat210.4 (H-3): Triage Analyzer prefers matched jobUuid over row-2 fallback and wires semantic actions on Tier 1", () => {
  const invSrc = readRel("services/triageAnalyzerService.js");
  assert.ok(invSrc.includes("chosenMatchedMeta)?.jobUuid ||") || invSrc.includes("chosenMatchedMeta?.jobUuid ||"));
  assert.ok(invSrc.includes("await attachSemanticActionsToOptions_([tier1Option]"));
  const expSrc = readRel("services/triageAnalyzerExpenseAndCrmService.js");
  assert.ok(expSrc.includes("await attachSemanticActionsToOptions_(options"));
  assert.ok(expSrc.includes("await attachSemanticActionsToOptions_([tier1ExpOption]"));
});

test("Cat210.5 (H-4/H-5/M-1/L-1): Standardized Profit Share across FYs, Monthly, bridgeOffsetYears > 0, and net-loss 0 floor", () => {
  const dual4 = computeDualFyCalendars({
    fy_start_date: "2024-04-01",
    sheet_fy_start_date: "2025-04-01",
    fy_count: 4,
  });
  const baseCal = dual4.pulseFyCalendar;
  const makeCalcs = (rev) => baseCal.months.map(() => ({ confirmed_revenue: rev, pipeline_revenue: 0, dashboardR9: rev }));
  const salZero = { monthlyRollups: baseCal.months.map(() => ({ grossStaffCost: 0, totalSalariesCash: 0 })) };

  // YearlyM13 on bridgeOffsetYears=1 MUST pay FY0 in m=12 (bm=0)
  const y13 = computeOutgoingsRollups({
    calcsRollups: makeCalcs(10000),
    salariesResult: salZero,
    tenantKeyInfo: {
      fy_start_date: "2024-04-01",
      sheet_fy_start_date: "2025-04-01",
      fy_count: 4,
      sheet_bridge_mode: "live",
      profit_share_pct: 0.1,
      profit_share_accrual: "Monthly",
      profit_share_payment: "YearlyM13",
      use_gross_profit_method: "No",
    },
    fyCalendar: baseCal,
    windowOffsetMonths: 12,
  });
  assert.ok(y13.profitShareCashByMonth[12] > 0, "bridgeOffsetYears=1 YearlyM13 must pay FY0 at m=12 (bm=0)");

  // YearlyM16 uniform across FY1/FY2/FY3 (15, 27, 39)
  const y16 = computeOutgoingsRollups({
    calcsRollups: makeCalcs(10000),
    salariesResult: salZero,
    tenantKeyInfo: {
      fy_start_date: "2024-04-01",
      sheet_fy_start_date: "2025-04-01",
      fy_count: 4,
      sheet_bridge_mode: "live",
      profit_share_pct: 0.1,
      profit_share_accrual: "Monthly",
      profit_share_payment: "YearlyM16",
      use_gross_profit_method: "No",
    },
    fyCalendar: baseCal,
    windowOffsetMonths: 12,
  });
  assert.ok(y16.profitShareCashByMonth[15] > 0);
  assert.ok(y16.profitShareCashByMonth[27] > 0);
  assert.ok(y16.profitShareCashByMonth[39] > 0);

  // Monthly profit share payout matches accrual every month
  const monthly = computeOutgoingsRollups({
    calcsRollups: makeCalcs(10000),
    salariesResult: salZero,
    tenantKeyInfo: {
      fy_start_date: "2024-04-01",
      fy_count: 3,
      profit_share_pct: 0.1,
      profit_share_accrual: "Monthly",
      profit_share_payment: "Monthly",
      use_gross_profit_method: "No",
    },
    fyCalendar: computeFyCalendar("2024-04-01", { fyCount: 3 }),
  });
  assert.ok(monthly.profitShareCashByMonth[0] > 0, "Monthly profit share must pay out in Cash!R8 every month");
  assert.equal(Math.round(monthly.profitShareCashByMonth[0] * 100), Math.round(Number(monthly.R234[0]) * 100));

  // Net-loss FY floors payout at 0 when sheet_bridge_mode="off" (L-1), while preserving live Google Sheet parity when bridged (Rule 14)
  const lossOut = computeOutgoingsRollups({
    calcsRollups: makeCalcs(-5000),
    salariesResult: salZero,
    tenantKeyInfo: {
      fy_start_date: "2024-04-01",
      fy_count: 3,
      sheet_bridge_mode: "off",
      profit_share_pct: 0.1,
      profit_share_accrual: "Monthly",
      profit_share_payment: "YearlyM13",
      use_gross_profit_method: "No",
    },
    fyCalendar: computeFyCalendar("2024-04-01", { fyCount: 3 }),
  });
  assert.equal(lossOut.profitShareCashByMonth[12], 0, "Net-loss FY must floor profit share payout at 0 when sheet_bridge_mode='off'");

  const lossLive = computeOutgoingsRollups({
    calcsRollups: makeCalcs(-5000),
    salariesResult: salZero,
    tenantKeyInfo: {
      fy_start_date: "2024-04-01",
      fy_count: 3,
      sheet_bridge_mode: "live",
      profit_share_pct: 0.1,
      profit_share_accrual: "Monthly",
      profit_share_payment: "YearlyM13",
      use_gross_profit_method: "No",
    },
    fyCalendar: computeFyCalendar("2024-04-01", { fyCount: 3 }),
  });
  assert.ok(lossLive.profitShareCashByMonth[12] < 0, "Bridged sheet must preserve verbatim Outgoings!R8 formula parity when released=0");

  // profitShareContextHelper matches uniformly & uses fyPsTotals fallback (H-5)
  const ctx = buildClientProfitShareContext({
    tenantKeyInfo: {
      fy_start_date: "2024-04-01",
      sheet_fy_start_date: "2025-04-01",
      fy_count: 4,
      profit_share_pct: 0.1,
      profit_share_accrual: "Monthly",
      profit_share_payment: "YearlyM16",
    },
    fyCalendar: baseCal,
    bridgeFyCalendar: dual4.bridgeFyCalendar,
    outgoingsRollups: { rows: {}, fyPsTotals: [12000, 12000, 12000, 12000] },
    bridgeOffsetYears: 1,
  });
  assert.equal(ctx.byMonth["2025-07"].isScheduledPayoutMonth, true);
  assert.equal(ctx.byMonth["2026-07"].isScheduledPayoutMonth, true);
  assert.equal(ctx.byMonth["2027-07"].isScheduledPayoutMonth, true);
  assert.equal(ctx.byMonth["2025-07"].priorFyAccruedTotal, 12000);

  // nbCashSeriesCalc reconstructs R7 = R23 + R15 when only R23 is supplied in Income mode (H-6)
  const nbInc = computeNbToFindCashflowSeries({
    fyCalendar: computeFyCalendar("2026-04-01", { fyCount: 1 }),
    fyCount: 1,
    tenantKeyInfo: { revenue_or_income_mode: "Income", vat_rate: 0.2, default_days_to_pay: 0 },
    performanceResult: { rows: { R23: [8000], R15: [2000] } },
  });
  assert.equal(nbInc.series.nb_cash_in[0], 12000);
});

test("Cat210.6 (M-2/M-3/M-4/M-5/M-14/L-2/L-3/L-4): Scenario VAT-exempt DC, vatLagMonths=2, Deep-Dive drift <=0.02, commissions disabled, FX & UK dates", () => {
  // L-4 UK slash date parsing
  const ukDt = retParseSheetDate("31/08/2026");
  assert.ok(ukDt instanceof Date && ukDt.getFullYear() === 2026 && ukDt.getMonth() === 7 && ukDt.getDate() === 31);
  assert.equal(retParseSheetDate("32/13/2026"), null);

  // L-3 Job-level FX multiplier when explicit non-primary currency & rate present
  const fyCal = computeFyCalendar("2026-04-01", { fyCount: 1 });
  const fxVecs = computeJobVectors({
    jobs: [
      {
        id: "fx-1",
        tab_type: "confirmed",
        customer_name: "EuroCo",
        job_name: "FX Project",
        job_type: "Project",
        revenue: 1000,
        direct_costs: 200,
        currency_code: "EUR",
        fx_rate: 0.85,
        start_date: "2026-04-01",
        end_date: "2026-04-30",
      },
    ],
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    tenantKeyInfo: { primary_currency: "GBP", fy_start_date: "2026-04-01" },
    fyCalendar: fyCal,
    tabType: "confirmed",
  });
  assert.equal(Math.round(fxVecs[0].revenue * 100) / 100, 850);
  assert.equal(Math.round(fxVecs[0].directCosts * 100) / 100, 170);

  // M-14 commissions.enabled = false short-circuits unlocked generation while preserving locked rows
  const disabledInsts = generateCommissionInstalments({
    agreement: { id: "agr-1", calc_basis: "fixed_amount", fixed_amount: 500, payment_trigger: "on_confirmation" },
    job: { id: "j-1", tab_type: "confirmed", revenue: 5000, start_date: "2026-04-01", end_date: "2026-04-30" },
    existingInstalments: [
      { id: "i-locked", status: "paid", instalment_index: 0, amount: 250 },
      { id: "i-open", status: "pending", instalment_index: 1, amount: 250 },
    ],
    clientConfig: { enabled: false },
  });
  assert.equal(disabledInsts.length, 1);
  assert.equal(disabledInsts[0].id, "i-locked");

  // M-4 & L-2 VAT-exempt pipeline direct costs produce 0 input VAT delta and default vatLagMonths=2
  const baseMonths = ["Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27"];
  const mkRow = (label, v = 0) => ({ label, monthlyValues: Array(12).fill(String(v)), monthlyMath: Array(12).fill(v), totalVal: String(v * 12), totalMath: v * 12 });
  const rows = Array.from({ length: 35 }, (_, i) => mkRow(`R${i}`, 0));
  rows[3] = mkRow("Confirmed revenue", 0);
  rows[4] = mkRow("Pipeline revenue", 0);
  rows[5] = mkRow("NB", 0);
  rows[8] = mkRow("Total revenue", 0);
  rows[11] = mkRow("Delivery staff", 0);
  rows[12] = mkRow("Direct costs", 0);
  rows[15] = mkRow("Total CoS", 0);
  rows[22] = mkRow("Non-del staff", 0);
  rows[23] = mkRow("Other expenses", 0);
  rows[25] = mkRow("Total overheads", 0);
  rows[29] = mkRow("Operating profit", 0);
  const yr = { id: "year1", yearIndex: 1, fyLabel: "FY27", headerMonths: baseMonths, statuses: Array(12).fill("Forecast"), rows };
  const kd = {
    jobs: {
      pipeline: [
        { id: "p-novat", parentId: 1, status: "pipeline", type: "Pipeline", client: "NoVatCo", name: "Exempt", revenue: 10000, directCosts: 5000, vat: "No", likelihood: "0%", startDate: "2026-04-01", endDate: "2026-04-30", projectRetainer: "Project" },
      ],
    },
    taxMeta: { vatRate: 0.2, vatPaymentScheme: "Accrual", vatQuarters: "Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar", taxPaymentMethod: "Standard" },
    cash: { headers: baseMonths, rows: [{ label: "Opening balance", values: Array(12).fill("10000") }, { label: "Net cash movement", values: Array(12).fill("0") }, { label: "Closing balance", values: Array(12).fill("10000") }] },
  };
  const cfg = {
    confirmedJobs: new Set([1]),
    disabledJobs: new Set(),
    adjs: { nbChecked: Array(12).fill(true), rev: Array(12).fill(0), delStaff: Array(12).fill(0), delExp: Array(12).fill(0), nonDelStaff: Array(12).fill(0), nonDelExp: Array(12).fill(0) },
    outgoingsMeta: { mode: "Revenue", directCostsMode: "Pass-through" },
    jobs: kd.jobs.pipeline,
    yearIndex: 1,
  };
  const mutYr = mutateFYDataForScenarios(yr, cfg);
  const runway = computeScenarioCashRunway({
    years: [yr],
    mutatedYearsByIdx: { 0: mutYr },
    effectiveAdjsByYear: { 0: cfg.adjs },
    keyData: kd,
    revCashLagMonths: 0,
    confirmedJobs: cfg.confirmedJobs,
    disabledJobs: cfg.disabledJobs,
    jobs: kd.jobs.pipeline,
  });
  assert.equal(runway.months[0].expCashOutDelta, 5000, "VAT-exempt pipeline DC must NOT include VAT in cash outflow");
  assert.equal(runway.months[4].vatCashDelta, 0, "VAT-exempt pipeline revenue & DC must settle 0 VAT at qEnd + default vatLagMonths=2 (Aug)");

  // L-2: VAT-able pipeline job settles net VAT at Apr-Jun qEnd (Jun, mIdx=2) + default vatLagMonths=2 -> Aug (mIdx=4)
  const kdVat = {
    ...kd,
    jobs: {
      pipeline: [
        { id: "p-vat", parentId: 2, status: "pipeline", type: "Pipeline", client: "VatCo", name: "Taxable", revenue: 10000, directCosts: 5000, vat: "Yes", likelihood: "0%", startDate: "2026-04-01", endDate: "2026-04-30", projectRetainer: "Project" },
      ],
    },
  };
  const cfgVat = { ...cfg, confirmedJobs: new Set([2]), jobs: kdVat.jobs.pipeline };
  const mutYrVat = mutateFYDataForScenarios(yr, cfgVat);
  const runwayVat = computeScenarioCashRunway({
    years: [yr],
    mutatedYearsByIdx: { 0: mutYrVat },
    effectiveAdjsByYear: { 0: cfgVat.adjs },
    keyData: kdVat,
    revCashLagMonths: 0,
    confirmedJobs: cfgVat.confirmedJobs,
    disabledJobs: cfgVat.disabledJobs,
    jobs: kdVat.jobs.pipeline,
  });
  assert.equal(runwayVat.months[0].expCashOutDelta, 6000, "VAT-able pipeline DC must include 20% VAT in cash outflow");
  assert.equal(runwayVat.months[4].vatCashDelta, -1000, "VAT-able pipeline revenue & DC must settle net £1,000 VAT at qEnd + default vatLagMonths=2 (Aug)");

  // M-2 Deep-Dive Scenario rounding adjustment triggers above 0.02
  const dd = buildDeepDiveData({
    ddType: "confRev",
    periodLabel: "FY27",
    monthIndex: -1,
    cellValue: "£100.73",
    yearIndex: 1,
    keyData: { jobs: { all: [{ client: "A", name: "J", revenue: "100", status: "confirmed", startDate: "2026-04-01", endDate: "2026-04-30", projectRetainer: "Project" }] } },
    isScenarioView: true,
    scenariosConfig: { scenarioMeta: { adjRev: Array(12).fill(0) } },
  });
  assert.equal(dd.total, "£100.73", "Scenario Deep-Dive popover must reconcile within <= 0.02 of parent cell");

  // M-5 & M-3 static checks
  const scSrc = readRel("services/calcEngine/statementsCalc.js");
  assert.equal((scSrc.match(/isCanonicalCashBlueprintFormula\(f, rn, \{ monthIdx: m, isTransfers \}\)/g) || []).length, 2);
  assert.ok(!readRel("services/deepDiveBuilderAndScenariosHelper.js").includes("else if (Math.abs(eaCommDelta) > 2)"));
});

test("Cat210.7 (H-9/H-10): Budget sort_order placement and authorizedReorderUsed-only permit consumption", () => {
  assert.ok(readRel("services/budgetPmaService.js").includes("const overflowSortOrder = maxExistingSortOrder + 1;"));
  const bridgeSrc = readRel("services/clientSheetBridgeSyncAndParityService.js");
  assert.ok(bridgeSrc.includes("if (tabPermit && hazard.authorizedReorderUsed)"));
  assert.equal(bridgeSrc.includes("hazard.authorizedReorderUsed || (mr.merge.outboundCellChanges?.length || 0) > 0"), false);
  const res = detectOutboundRowShiftHazard_("Budget", {
    outboundCellChanges: [{ row0: 150, col0: 0, oldVal: "A", newVal: "B" }],
    formulaCellsProtectedCount: 0,
    supaValues: [],
    sheetValues: [],
    executedPreDiffCoreCount: 0,
  });
  assert.equal(res.authorizedReorderUsed, false);
});

test("Cat210.8 (H-7/H-8/M-8/M-9/M-10/M-11/L-5/L-11): RBAC, UUID sets, EoM credit notes, CRM header recovery, OAuth redirects & GAS v1.36", () => {
  // H-7
  const kdSrc = readRel("pages/api/portal/key-data.js");
  assert.ok(kdSrc.includes("installSheetIdBoundary(req, res, sessionUser)"));
  assert.ok(kdSrc.includes("if (!isSysAdminUser(sessionUser))"));
  // M-11
  assert.ok(!sanitizeSpreadsheetTerms("Failed to read linked Google Sheet cell.").toLowerCase().includes("google sheet"));
  assert.ok(!readRel("components/portal/jobs/PortalJobsSurfaceSection.jsx").includes("Synced with Google Sheet"));
  assert.ok(!readRel("components/portal/PortalJobEditModal.jsx").includes("Synced with Google Sheet"));
  // H-8
  assert.ok(readRel("components/ReportingTab.jsx").includes("getOverheadRowKey_"));
  assert.ok(readRel("components/reporting/ReportingTabSurfaceSection.jsx").includes("getOhRowKey_"));
  // M-8
  assert.ok(readRel("services/eomRevenueCheckService.js").includes("Math.abs(sales) > 0.005"));
  assert.ok(readRel("services/eomCrossCheckService.js").includes("Math.abs(sales) <= 0.005"));
  // M-9
  assert.ok(readRel("services/nativeCrmPullService.js").includes("derivedHeaderSet.add(\"System ID (Do Not Edit)\")"));
  // M-10 & L-5
  assert.ok(readRel("pages/triage.jsx").includes('window.location.pathname.replace(/^\\/PMA/, "/pma")'));
  assert.ok(!readRel("pages/api/auth/oauth/google/callback.js").includes('res.redirect("/pma?auth_error=token_exchange_failed")'));
  assert.ok(!readRel("pages/api/auth/oauth/microsoft/callback.js").includes('res.redirect("/pma?auth_error=server_configuration_error")'));
  // L-11 GAS v1.36
  const gasSrc = fs.readFileSync(path.resolve(APP_ROOT, "../client-GAS-scripts/Code.gs"), "utf8");
  assert.ok(gasSrc.includes("Version 1.36"));
  assert.ok(gasSrc.includes("if (!fStr.startsWith(\"=\") && (Math.abs(numVal - totalRealAmt) > 0.001 || isDeleted || isZeroKeyword))"));
  // L-9 Rule 11 sentence-case copy check
  assert.ok(readRel("components/OutgoingsContractorPickerModal.jsx").includes("Expense month"));
  assert.ok(readRel("components/OutgoingsContractorPickerModal.jsx").includes("Place here"));
});
