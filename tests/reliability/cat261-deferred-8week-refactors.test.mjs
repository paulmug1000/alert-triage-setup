import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const APP_ROOT = process.cwd();
const readSrc = (rel) => fs.readFileSync(path.join(APP_ROOT, rel), "utf8");

test("cat261.1 SYSTEM_VERSION bumped to 3.198+ and all deferred UI/hook contracts wired cleanly", () => {
  const versionSrc = readSrc("config/version.js");
  const m = versionSrc.match(/SYSTEM_VERSION\s*=\s*"(\d+)\.(\d+)"/);
  assert.ok(m, "Expected semver SYSTEM_VERSION in config/version.js");
  assert.ok(Number(`${m[1]}.${m[2]}`) >= 3.198, `Expected SYSTEM_VERSION >= 3.198, got ${m[1]}.${m[2]}`);

  const useAuthSrc = readSrc("hooks/useAuth.js");
  assert.ok(useAuthSrc.includes("pulse_last_auth_email"), "useAuth.js must track pulse_last_auth_email for SSR user-switch cache purge");
  assert.ok(useAuthSrc.includes("purgeStaleUserLocalCachesIfSwitched"), "useAuth.js must share purgeStaleUserLocalCachesIfSwitched helper");

  const expViewSrc = readSrc("components/ExpensesView.jsx");
  assert.match(expViewSrc, /<YeJournalReviewModal[\s\S]*isReadOnly=\{isReadOnly\}[\s\S]*isSysAdmin=\{isSysAdmin\}/);

  const y0Src = readSrc("components/setup/Year0SetupModal.jsx");
  assert.match(y0Src, /computeYear0PnL\(\{[\s\S]*thousandsSeparator:\s*sep/);

  const cfWbViewSrc = readSrc("components/CashflowWorkbenchView.jsx");
  assert.ok(cfWbViewSrc.includes("canViewSalaries"), "CashflowWorkbenchView must pass canViewSalaries to surface section");

  const cfWbSurfaceSrc = readSrc("components/cashflow/CashflowWorkbenchSurfaceSection.jsx");
  assert.ok(cfWbSurfaceSrc.includes("Expenses & contractors"), "Non-admin Outgoings label must be masked");
  assert.ok(cfWbSurfaceSrc.includes("canViewSalaries"), "CashflowWorkbenchSurfaceSection must enforce canViewSalaries");

  const triageSrc = readSrc("components/TriageAnalysisView.jsx");
  assert.ok(triageSrc.includes("useMobileVisualViewport("), "TriageAnalysisView must wire useMobileVisualViewport");
  assert.ok(triageSrc.includes("scrollFieldIntoViewOnMobile"), "TriageAnalysisView must wire scrollFieldIntoViewOnMobile");

  const alertSelSrc = readSrc("components/AlertSelectionView.jsx");
  assert.ok(alertSelSrc.includes("pipelineJobUuid:"), "AlertSelectionView must forward pipelineJobUuid");

  const salDrawerSrc = readSrc("components/SalariesBreakdownDrawer.jsx");
  assert.ok(salDrawerSrc.includes('"data-sum-currency": resolvedCurrencySymbol'), "SalariesBreakdownDrawer must bind dynamic currency symbol");
  assert.ok(salDrawerSrc.includes('"data-sum-thousands": resolvedThousandsSeparator'), "SalariesBreakdownDrawer must bind dynamic thousands separator");

  const delJobApiSrc = readSrc("pages/api/portal/delete-job.js");
  assert.ok(delJobApiSrc.includes("bookingReconciled"), "portal/delete-job.js must deduplicate against directDel.bookingReconciled");
  assert.ok(delJobApiSrc.includes("captureVariableRetainerSeriesSnapshot"), "portal/delete-job.js must snapshot full variable retainer series on fallback");
});

test("cat261.2 >36m (FY4+) Salaries direct writers persist semantic keys without 400 errors", async () => {
  const { supabase: sb } = resetOfflineHarness();
  const clientId = makeSyntheticUuid(26101);
  const empId = makeSyntheticUuid(26102);
  const clientName = "MultiFy Salaries Co";
  const clientSheetId = "sb-client-26101";
  const masterSheetId = "sb-master-26101";

  await sb.from("clients").insert(
    makeClientRowRecord({
      clientId,
      clientName,
      clientSheetId,
      masterSheetId,
      modes: { sheet_bridge_mode: "off", jobs_write_mode: "direct" },
    })
  );
  await sb.from("tenant_key_info").insert({
    client_id: clientId,
    client_name: clientName,
    normalized_key: "multify_salaries_co",
    fy_start_date: "2026-04-01",
    fy_count: 5,
    key_info_extra: {},
  });
  await sb.from("pulse_employees").insert({
    id: empId,
    client_id: clientId,
    client_name: clientName,
    sheet_row_num: 10,
    sort_order: 10,
    employee_name: "Alex MultiFy",
    start_date: "2026-04-01",
    fte_salary: 60000,
    delivery_pct: 1,
    monthly_overrides: {},
    monthly_ym_overrides: {},
    monthly_ym_forecasts: {},
    field_formulas: {},
    field_notes: {},
    raw_scalars: {},
  });

  const {
    saveSalaryForecastOverrideDirect,
    saveSalaryAmountOverrideDirect,
    saveSalaryActualsBatchDirect,
    copySalaryMonthDirect,
  } = await import("../../services/relationalWorkspaceInputsService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  invalidateTenantKeyInfoCache();

  // Month 39 (2029-06) is strictly beyond the 36-month Bridge window (2026-04 .. 2029-03)
  const fy4Ym = "2029-06";
  const fy4TargetYm = "2029-07";

  const ovRes = await saveSalaryForecastOverrideDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    employeeUuid: empId,
    monthKeys: [fy4Ym],
    salaryAmount: 5500,
    clear: false,
    sessionUserEmail: "admin@test.local",
  });
  assert.equal(ovRes.handled, true);
  assert.equal(ovRes.success, true);

  let empRow = (await sb.from("pulse_employees").select("*").eq("id", empId).single()).data;
  assert.equal(Number(empRow.monthly_ym_overrides?.[`${fy4Ym}:salary`]), 5500);

  const amtRes = await saveSalaryAmountOverrideDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    employeeUuid: empId,
    monthKey: fy4Ym,
    amounts: [5800, 0, 0, 0, 0, 0, 950],
    confirmFormulaOverride: true,
    isSysAdmin: true,
  });
  assert.equal(amtRes.handled, true);
  assert.equal(amtRes.success, true);

  empRow = (await sb.from("pulse_employees").select("*").eq("id", empId).single()).data;
  assert.equal(Number(empRow.monthly_ym_overrides?.[`${fy4Ym}:salary`]), 5800);
  assert.equal(Number(empRow.monthly_ym_overrides?.[`${fy4Ym}:paye`]), 950);

  const batchRes = await saveSalaryActualsBatchDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    monthKey: fy4Ym,
    entries: [{ employeeUuid: empId, employeeName: "Alex MultiFy", amounts: [5900, 0, 0, 0, 0, 0, 1000] }],
    confirmFormulaOverride: true,
    isSysAdmin: true,
  });
  assert.equal(batchRes.handled, true);
  assert.equal(batchRes.success, true);

  const copyRes = await copySalaryMonthDirect({
    masterSheetId,
    clientSheetId,
    clientName,
    sourceMonthKey: fy4Ym,
    targetMonthKey: fy4TargetYm,
    confirmFormulaOverride: true,
    isSysAdmin: true,
  });
  assert.equal(copyRes.handled, true);
  assert.equal(copyRes.success, true);

  empRow = (await sb.from("pulse_employees").select("*").eq("id", empId).single()).data;
  assert.equal(Number(empRow.monthly_ym_overrides?.[`${fy4TargetYm}:salary`]), 5900);
  assert.equal(Number(empRow.monthly_ym_overrides?.[`${fy4TargetYm}:paye`]), 1000);
});

test("cat261.3 C10 composable-bullet guard prevents fallback double-count when only commission_auto items remain", async () => {
  const commSrc = readSrc("services/commissionsService.js");
  assert.ok(
    commSrc.includes('.neq("created_by", "commission_auto")'),
    "Must retain .neq('created_by', 'commission_auto') probe guard for legacy Cat122/Cat147 parity"
  );
  assert.ok(
    commSrc.includes("hasComposableCommissionBulletNote"),
    "Must detect composable-compiled commission bullet notes to prevent C10 double-count after deleting last manual item"
  );
});

test("cat261.4 deleteVariableRetainerSeriesDirect reconciles Confirmed series bookings and returns bookingReconciled", async () => {
  const { supabase: sb } = resetOfflineHarness();
  const clientId = makeSyntheticUuid(26111);
  const seriesId = makeSyntheticUuid(26112);
  const job1 = makeSyntheticUuid(26113);
  const job2 = makeSyntheticUuid(26114);
  const clientName = "VarRet Delete Co";
  const clientSheetId = "sb-client-26111";
  const masterSheetId = "sb-master-26111";

  await sb.from("clients").insert(
    makeClientRowRecord({
      clientId,
      clientName,
      clientSheetId,
      masterSheetId,
      modes: { sheet_bridge_mode: "off", jobs_write_mode: "direct" },
    })
  );
  await sb.from("tenant_key_info").insert({
    client_id: clientId,
    client_name: clientName,
    normalized_key: "varret_delete_co",
    fy_start_date: "2026-04-01",
    fy_count: 3,
    revenue_or_income_mode: "Revenue",
    key_info_extra: {},
  });
  await sb.from("pulse_retainer_series").insert({
    id: seriesId,
    client_id: clientId,
    client_name: clientName,
    tab_type: "confirmed",
    series_key: "var-ret-26112",
    customer_name: "Acme",
    series_name: "Monthly Support",
    series_type: "variable",
    base_revenue: 1000,
  });
  await sb.from("pulse_jobs").insert([
    {
      id: job1,
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: 2,
      retainer_series_id: seriesId,
      customer_name: "Acme",
      job_name: "Monthly Support (Apr 26)",
      job_type: "Retainer",
      start_date: "2026-04-01",
      end_date: "2026-04-30",
      revenue: 1000,
      direct_costs: 0,
      extra_fields: {},
    },
    {
      id: job2,
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      sheet_row_num: 3,
      retainer_series_id: seriesId,
      customer_name: "Acme",
      job_name: "Monthly Support (May 26)",
      job_type: "Retainer",
      start_date: "2026-05-01",
      end_date: "2026-05-31",
      revenue: 1500,
      direct_costs: 0,
      extra_fields: {},
    },
  ]);

  const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
  invalidateSheetContextCache();
  const { deleteVariableRetainerSeriesDirect } = await import("../../services/relationalWorkspaceCatalogService.js");
  const delRes = await deleteVariableRetainerSeriesDirect({
    clientSheetId,
    clientName,
    retainerSeriesId: seriesId,
    jobUuid: job1,
    sourceOrigin: "pma",
  });
  assert.equal(delRes.handled, true, `Expected handled:true, got ${JSON.stringify(delRes)}`);
  assert.equal(delRes.success, true);
  assert.equal(delRes.bookingReconciled, true);

  const remaining = (await sb.from("pulse_jobs").select("id").eq("client_id", clientId)).data || [];
  assert.equal(remaining.length, 0, "All variable retainer series months must be deleted");
});
