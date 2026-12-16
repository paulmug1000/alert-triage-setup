import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

const {
  computeJobFeeAndMarginForCommission,
  computeCommissionAgreementTotal,
  resolveCommissionPayoutTiming,
  generateCommissionInstalments,
  normalizeClientCommissionsConfig,
  normalizePayeeAliasKey,
} = await import("../../services/commissionsScheduleEngine.js");

const {
  invalidateCommissionsSchemaStatusCache,
} = await import("../../services/commissionsSchemaStatus.js");

const {
  syncClientCommissionsBeforeRecalc,
  upsertClientJobCommission,
  deleteClientJobCommission,
  overrideClientCommissionInstalments,
  loadClientCommissionsPayload,
  upsertClientCommissionPayeeAlias,
  saveClientCommissionsSettings,
  redactCommissionsPayloadForUser,
  relinkCommissionsForJobTransition,
} = await import("../../services/commissionsService.js");

const { computeContractorCashScheduleFromEntries } = await import("../../services/calcEngine/jobVectors.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { RELATIONAL_BACKUP_TABLES } = await import("../../services/supabaseBackupService.js");
const { isPlaceholderExpense } = await import("../../utils/helpers.js");

describe("Cat102 — Job & Retainer Commissions (Stage 1)", () => {
  it("calculates fixed, % of fee revenue (excluding recharged expenses), and % of gross margin accurately", () => {
    const job = {
      id: "job-1",
      tab_type: "confirmed",
      revenue: 10000,
      recharged_expenses: 2500,
      direct_costs: 3000,
      is_job_costing: false,
    };
    const { feeRevenue, directCosts, grossMargin } = computeJobFeeAndMarginForCommission(job);
    assert.equal(feeRevenue, 10000);
    assert.equal(directCosts, 3000);
    assert.equal(grossMargin, 7000);

    assert.equal(
      computeCommissionAgreementTotal({
        agreement: { calc_basis: "fixed_amount", fixed_amount: 1250 },
        feeRevenue,
        grossMargin,
      }),
      1250
    );
    assert.equal(
      computeCommissionAgreementTotal({
        agreement: { calc_basis: "pct_fee_revenue", rate_pct: 0.1 },
        feeRevenue,
        grossMargin,
      }),
      1000
    );
    assert.equal(
      computeCommissionAgreementTotal({
        agreement: { calc_basis: "pct_gross_margin", rate_pct: "15%" },
        feeRevenue,
        grossMargin,
      }),
      1050
    );
  });

  it("supports all 5 payment triggers, part-paid Xero invoices, trailing leftToInvoice, and locked paid preservation", () => {
    const baseAgr = {
      id: "comm-1",
      client_id: "c1",
      client_name: "Acme",
      job_id: "j1",
      tab_type: "confirmed",
      payee_type: "contractor",
      calc_basis: "pct_fee_revenue",
      rate_pct: 0.1,
      timing_override_mode: "inherit",
    };
    const job = {
      id: "j1",
      tab_type: "confirmed",
      customer_name: "Client A",
      job_name: "Website",
      date_confirmed: "2026-05-05",
      start_date: "2026-05-10",
      end_date: "2026-07-10",
      revenue: 10000,
      recharged_expenses: 1000,
      direct_costs: 0,
    };
    const clientConfig = normalizeClientCommissionsConfig({ contractorLagDays: 0 });

    // 1. on_confirmation
    const onConf = generateCommissionInstalments({
      agreement: { ...baseAgr, payment_trigger: "on_confirmation" },
      job,
      clientConfig,
      todayYmd: "2026-05-15",
    });
    assert.equal(onConf.length, 1);
    assert.equal(onConf[0].status, "payable");
    assert.equal(onConf[0].unweighted_amount, 1000);
    assert.equal(onConf[0].scheduled_ym, "2026-05");

    // 2. on_client_payment with part-paid accounting_invoice + uninvoiced remainder
    const accMap = new Map([
      [
        "acc-inv-1",
        {
          id: "acc-inv-1",
          status: "AUTHORISED",
          total: 6000,
          amount_due: 3000,
          amount_paid: 3000,
          issue_date: "2026-05-12",
          due_date: "2026-06-12",
          paid_date: "2026-05-20",
        },
      ],
    ]);
    const invoices = [
      {
        id: "inv-1",
        job_id: "j1",
        accounting_invoice_id: "acc-inv-1",
        slot_order: 0,
        amount: 6000, // includes 1000 recharged -> 5000 fee!
        of_which_recharged: 1000,
        send_date: "2026-05-12",
        days_to_pay: 30,
        status: "Sent",
        is_placeholder: false,
      },
    ];
    const onPay = generateCommissionInstalments({
      agreement: { ...baseAgr, payment_trigger: "on_client_payment" },
      job,
      invoices,
      accountingInvoicesById: accMap,
      clientConfig,
      todayYmd: "2026-05-25",
    });
    assert.equal(onPay.length, 3);
    assert.equal(onPay[0].status, "payable"); // 50% of 5000 fee = 2500 -> 250 commission
    assert.equal(onPay[0].unweighted_amount, 250);
    assert.equal(onPay[1].status, "scheduled");
    assert.equal(onPay[1].unweighted_amount, 250);
    assert.equal(onPay[2].status, "scheduled"); // 5000 uninvoiced -> 500 commission
    assert.equal(onPay[2].unweighted_amount, 500);
    assert.equal(onPay.reduce((s, i) => s + i.unweighted_amount, 0), 1000);

    // 3. on_client_invoice
    const onInv = generateCommissionInstalments({
      agreement: { ...baseAgr, payment_trigger: "on_client_invoice" },
      job,
      invoices,
      accountingInvoicesById: accMap,
      clientConfig,
      todayYmd: "2026-05-25",
    });
    assert.equal(onInv[0].status, "payable");
    assert.equal(onInv[0].unweighted_amount, 500);
    assert.equal(onInv[1].status, "scheduled");
    assert.equal(onInv[1].unweighted_amount, 500);

    // 4. monthly_spread (penny-exact sum across 3 months of £1,000 -> 333.33 + 333.33 + 333.34)
    const spread = generateCommissionInstalments({
      agreement: { ...baseAgr, payment_trigger: "monthly_spread", spread_months: 3, spread_anchor: "job_start" },
      job,
      clientConfig,
      todayYmd: "2026-06-01",
    });
    assert.equal(spread.length, 3);
    assert.deepEqual(
      spread.map((s) => s.unweighted_amount),
      [333.33, 333.33, 333.34]
    );
    assert.equal(spread[0].status, "payable");
    assert.equal(spread[1].status, "payable");
    assert.equal(spread[2].status, "scheduled");

    // 5. custom_split + locked paid preservation when job revenue increases
    const split = generateCommissionInstalments({
      agreement: {
        ...baseAgr,
        payment_trigger: "custom_split",
        custom_schedule: [
          { label: "Deposit", sharePct: 40, targetYm: "2026-05" },
          { label: "Completion", sharePct: 60, targetYm: "2026-07" },
        ],
      },
      job,
      clientConfig,
      todayYmd: "2026-05-15",
    });
    assert.deepEqual(
      split.map((s) => s.unweighted_amount),
      [400, 600]
    );

    // Lock slice 0 as paid, bump job revenue to 12000 (commission 1200) -> slice 1 becomes 800
    const updatedSplit = generateCommissionInstalments({
      agreement: {
        ...baseAgr,
        payment_trigger: "custom_split",
        custom_schedule: [
          { label: "Deposit", sharePct: 40, targetYm: "2026-05" },
          { label: "Completion", sharePct: 60, targetYm: "2026-07" },
        ],
      },
      job: { ...job, revenue: 12000 },
      existingInstalments: [{ ...split[0], id: "inst-locked", status: "paid", unweighted_amount: 400 }],
      clientConfig,
      todayYmd: "2026-05-15",
    });
    assert.equal(updatedSplit[0].status, "paid");
    assert.equal(updatedSplit[0].unweighted_amount, 400);
    assert.equal(updatedSplit[1].unweighted_amount, 800);
  });

  it("applies 3-tier timing rules (client payroll cutoff day vs agreement override) and retainer first_x_months caps", () => {
    const clientConfig = normalizeClientCommissionsConfig({
      employeeTimingMode: "cutoff_day",
      employeePayrollCutoffDay: 18,
    });
    // Triggered on 15th -> same month; triggered on 20th -> next month
    assert.equal(
      resolveCommissionPayoutTiming({
        triggerDateYmd: "2026-05-15",
        payeeType: "employee",
        clientConfig,
      }).scheduledYm,
      "2026-05"
    );
    assert.equal(
      resolveCommissionPayoutTiming({
        triggerDateYmd: "2026-05-20",
        payeeType: "employee",
        clientConfig,
      }).scheduledYm,
      "2026-06"
    );
    // Agreement override -> same_month ignores cutoff day
    assert.equal(
      resolveCommissionPayoutTiming({
        triggerDateYmd: "2026-05-25",
        payeeType: "employee",
        agreement: { timing_override_mode: "same_month" },
        clientConfig,
      }).scheduledYm,
      "2026-05"
    );

    // Retainer first 3 months cap on a 5-period series
    const retSeries = {
      id: "ser-1",
      tab_type: "confirmed",
      series_type: "fixed",
      customer_name: "Retainer Client",
      series_name: "Monthly SEO",
      base_revenue: 2000,
      base_direct_costs: 0,
    };
    const periods = ["2026-04", "2026-05", "2026-06", "2026-07", "2026-08"].map((ym, idx) => ({
      id: `per-${idx}`,
      retainer_series_id: "ser-1",
      job_id: "j-ret-1",
      period_index: idx,
      period_ym: ym,
      start_date: `${ym}-01`,
      end_date: `${ym}-28`,
      revenue: 2000,
      direct_costs: 0,
    }));
    const retInsts = generateCommissionInstalments({
      agreement: {
        id: "comm-ret",
        client_id: "c1",
        retainer_series_id: "ser-1",
        tab_type: "confirmed",
        payee_type: "contractor",
        calc_basis: "pct_fee_revenue",
        rate_pct: 0.1,
        payment_trigger: "on_client_invoice",
        retainer_duration_mode: "first_x_months",
        retainer_duration_months: 3,
      },
      job: { id: "j-ret-1", tab_type: "confirmed", job_type: "Retainer", retainer_series_id: "ser-1" },
      retainerSeries: retSeries,
      retainerPeriods: periods,
      clientConfig: normalizeClientCommissionsConfig({ contractorLagDays: 0 }),
      todayYmd: "2026-04-10",
    });
    assert.equal(retInsts.length, 3);
    assert.deepEqual(
      retInsts.map((i) => i.scheduled_ym),
      ["2026-04", "2026-05", "2026-06"]
    );
    assert.ok(retInsts.every((i) => i.unweighted_amount === 200));

    // One-off retainer fee produces single upfront slice
    const oneOffInsts = generateCommissionInstalments({
      agreement: {
        id: "comm-ret-oneoff",
        client_id: "c1",
        retainer_series_id: "ser-1",
        tab_type: "confirmed",
        payee_type: "contractor",
        calc_basis: "fixed_amount",
        fixed_amount: 750,
        payment_trigger: "on_confirmation",
        retainer_duration_mode: "one_off",
      },
      job: { id: "j-ret-1", tab_type: "confirmed", job_type: "Retainer", date_confirmed: "2026-04-02" },
      retainerSeries: retSeries,
      retainerPeriods: periods,
      clientConfig: normalizeClientCommissionsConfig({ contractorLagDays: 0 }),
      todayYmd: "2026-04-10",
    });
    assert.equal(oneOffInsts.length, 1);
    assert.equal(oneOffInsts[0].unweighted_amount, 750);
  });

  it("projects Employee & Contractor commissions idempotently into Salaries and Outgoings/OutgNotes against strictSchema Supabase", async () => {
    invalidateCommissionsSchemaStatusCache();
    const clientId = "11111111-1111-4111-8111-111111111111";
    const empId = "22222222-2222-4222-8222-222222222222";
    const contrId = "33333333-3333-4333-8333-333333333333";
    const jobConfId = "44444444-4444-4444-8444-444444444444";
    const jobPipeId = "55555555-5555-4555-8555-555555555555";

    const sb = createInMemorySupabase(
      {
        clients: [{ id: clientId, client_name: "Beta Agency", client_sheet_id: "sheet-beta", status: "live", metadata: {} }],
        tenant_key_info: [
          {
            client_id: clientId,
            client_name: "Beta Agency",
            normalized_key: "beta_agency",
            fy_start_date: "2026-04-01",
            fy_count: 3,
            vat_rate: 0.2,
            payroll_tax_tables: {
              "26a": {
                eeNicPrimaryThreshold: 1048,
                eeNicUel: 4189,
                eeNicRateMain: 0.08,
                eeNicMaxMain: 251.28,
                eeNicRateAboveUel: 0.02,
                erNicSecondaryThreshold: 417,
                erNicRateAboveSt: 0.15,
                studentLoanThreshold: 2274,
                studentLoanRate: 0.09,
                pensionMinThreshold: 520,
                pensionMaxThreshold: 4189,
                pensionEeRate: 0.05,
                pensionErRate: 0.03,
                payePersonalAllowance: 1047.5,
                payeBasicLimit: 4189.17,
                payeBasicRate: 0.2,
                payeBasicTaxMax: 628.33,
                payeHigherLimit: 10428.33,
                payeHigherRate: 0.4,
                payeHigherTaxMax: 2495.67,
                payeAdditionalRate: 0.45,
                payeTaperStart: 8333.33,
                payeTaperEnd: 10428.33,
                payeTaperRate: 0.5,
              },
            },
            key_info_extra: {
              commissions: {
                enabled: true,
                pnlRecognitionMode: "payout_month",
                employeeTimingMode: "same_month",
                contractorLagDays: 0,
              },
            },
          },
        ],
        pulse_employees: [
          {
            id: empId,
            client_id: clientId,
            client_name: "Beta Agency",
            sort_order: 0,
            sheet_row_num: 4,
            employee_name: "Sarah Jenkins",
            fte_salary: 48000,
            fte: 1,
            start_date: "2026-01-01",
            end_date: "",
            delivery_pct: 0.5,
            student_loan_plan: "No",
            pension_pct: "Yes",
            monthly_overrides: {},
            monthly_ym_overrides: {
              // 2026-04 already has actual payroll imported (not in _forecastOverrideMonths)
              "2026-04:salary": 4000,
              "2026-04:er_nic": 537.45,
            },
            raw_scalars: {},
            field_notes: {},
            cell_notes: {},
          },
        ],
        pulse_outgoing_items: [
          {
            id: contrId,
            client_id: clientId,
            client_name: "Beta Agency",
            section: "contractor",
            row_type: "item",
            category_name: "Commissions",
            sort_order: 13,
            sheet_row_num: 13,
            name: "Growth Partners Ltd",
            vat_applicable: "Yes",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: 1,
            monthly_amounts: {},
            monthly_ym_amounts: {
              "2026-06": 500, // Regular contractor cost in June before commissions
            },
            fy_totals: {},
            raw_scalars: {},
            field_notes: {},
            cell_notes: {},
          },
        ],
        pulse_jobs: [
          {
            id: jobConfId,
            client_id: clientId,
            client_name: "Beta Agency",
            tab_type: "confirmed",
            sort_order: 0,
            sheet_row_num: 2,
            customer_name: "Client X",
            job_name: "Brand Build",
            project_code: "CX-01",
            date_confirmed: "2026-05-10",
            revenue: 10000,
            recharged_expenses: 0,
            direct_costs: 0,
            start_date: "2026-05-10",
            end_date: "2026-06-30",
            likelihood_pct: 1,
            copied_to_confirmed: "",
          },
          {
            id: jobPipeId,
            client_id: clientId,
            client_name: "Beta Agency",
            tab_type: "pipeline",
            sort_order: 0,
            sheet_row_num: 2,
            customer_name: "Client Y",
            job_name: "Retainer Pitch",
            project_code: "CY-02",
            date_confirmed: "",
            revenue: 8000,
            recharged_expenses: 0,
            direct_costs: 0,
            start_date: "2026-06-05",
            end_date: "2026-07-05",
            likelihood_pct: 0.5,
            copied_to_confirmed: "",
          },
        ],
        pulse_nb_to_find: [{ id: "nb-1", client_id: clientId, client_name: "Beta Agency", reconciled_rollups: {} }],
      },
      { strictSchema: true }
    );

    // 1. Add Employee 10% commission on Confirmed job (1000 in 2026-05) + 10% on April (must NOT overwrite actual 2026-04!)
    const empUpsert = await upsertClientJobCommission({
      clientId,
      clientName: "Beta Agency",
      supabase: sb,
      payload: {
        jobId: jobConfId,
        payeeType: "employee",
        employeeId: empId,
        calcBasis: "pct_fee_revenue",
        ratePct: 10,
        paymentTrigger: "on_confirmation",
      },
    });
    assert.equal(empUpsert.success, true);

    // Add an April actual-month commission to verify actual payroll protection
    await upsertClientJobCommission({
      clientId,
      clientName: "Beta Agency",
      supabase: sb,
      payload: {
        jobId: jobConfId,
        payeeType: "employee",
        employeeId: empId,
        calcBasis: "fixed_amount",
        fixedAmount: 500,
        paymentTrigger: "custom_split",
        customSchedule: [{ label: "Advance", fixedAmount: 500, targetYm: "2026-04" }],
      },
    });

    const { data: allEmpsAfter } = await sb.from("pulse_employees").select("*").eq("client_id", clientId);
    const empAfter = allEmpsAfter.find((e) => e.id === empId);
    const sysDelAfter = allEmpsAfter.find((e) => e.raw_scalars?._isSystemCommissionRow && e.raw_scalars?._commissionDeliveryBucket === "delivery");
    const sysNonDelAfter = allEmpsAfter.find((e) => e.raw_scalars?._isSystemCommissionRow && e.raw_scalars?._commissionDeliveryBucket === "non_delivery");
    // Individual employee row stays 100% pure base salary (never polluted with forecast commission overrides!)
    assert.equal(empAfter.monthly_ym_overrides["2026-04:salary"], 4000);
    assert.equal(empAfter.monthly_ym_overrides["2026-05:salary"], undefined);
    // Dedicated system commission rows receive the 50/50 marginal tax split in forecast month 2026-05
    assert.ok(sysDelAfter && sysNonDelAfter);
    assert.equal(sysDelAfter.monthly_ym_overrides["2026-05:salary"], 500);
    assert.equal(sysNonDelAfter.monthly_ym_overrides["2026-05:salary"], 500);
    assert.equal(sysDelAfter.monthly_ym_overrides["2026-04:salary"], undefined);
    assert.ok(sysDelAfter.monthly_ym_overrides["2026-05:er_nic"] > 65);
    assert.ok(sysDelAfter.monthly_ym_overrides["2026-05:er_pension"] > 0);
    assert.equal(sysDelAfter.raw_scalars._forecastOverrideMonths["2026-05"].managedByCommissions, true);
    assert.ok(String(sysDelAfter.field_notes["ym:2026-05:salary"]).includes("[Auto Commission]"));

    // 2. Add Contractor 10% commission on Pipeline job (8000 * 10% * 50% likelihood = 400 effective in 2026-06)
    const contrUpsert = await upsertClientJobCommission({
      clientId,
      clientName: "Beta Agency",
      supabase: sb,
      payload: {
        jobId: jobPipeId,
        payeeType: "contractor",
        outgoingItemId: contrId,
        calcBasis: "pct_fee_revenue",
        ratePct: 0.1,
        paymentTrigger: "on_confirmation",
      },
    });
    assert.equal(contrUpsert.success, true);

    // Re-run sync to verify 100% idempotency (no double-counting)
    await syncClientCommissionsBeforeRecalc(sb, clientId, { clientName: "Beta Agency" });

    const { data: contrAfter } = await sb.from("pulse_outgoing_items").select("*").eq("id", contrId).single();
    const { data: entriesAfter } = await sb.from("pulse_contractor_entries").select("*").eq("outgoing_item_id", contrId);
    // 500 regular + 400 weighted pipeline commission = 900
    assert.equal(contrAfter.monthly_ym_amounts["2026-06"], 900);
    assert.equal(contrAfter.raw_scalars._commissionProjectedByYm["2026-06"], 400);
    // Single-block cashflow guard emitted BOTH PLACE-EXP-COMMBASE and PLACE-COMM blocks
    assert.equal(entriesAfter.length, 2);
    assert.ok(entriesAfter.some((e) => e.external_app_id.startsWith("PLACE-EXP-COMMBASE-")));
    const commEntry = entriesAfter.find((e) => e.external_app_id.startsWith("PLACE-COMM-"));
    assert.ok(commEntry);
    assert.equal(isPlaceholderExpense(commEntry.external_app_id, commEntry.description, commEntry.status), true);

    // Verify Contractor Cash Schedule includes BOTH 500 base + 400 commission * 1.20 VAT = 1080
    const fyCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
    const cashSched = computeContractorCashScheduleFromEntries({
      contractorEntries: entriesAfter,
      outgoingItems: [contrAfter],
      tenantKeyInfo: { vat_rate: 0.2 },
      fyCalendar: fyCal,
    });
    const junIdx = fyCal.months.findIndex((m) => m.ym === "2026-06");
    assert.equal(cashSched.contractorCashByMonth[junIdx], 1080);

    // 3. Test manual instalment override (push May employee commission to July)
    const loaded = await loadClientCommissionsPayload({ clientId, clientName: "Beta Agency", supabase: sb });
    const mayInst = loaded.instalments.find((i) => i.scheduledYm === "2026-05");
    await overrideClientCommissionInstalments({
      clientId,
      clientName: "Beta Agency",
      supabase: sb,
      overrides: [{ id: mayInst.id, overrideYm: "2026-07" }],
    });
    const { data: sysDelMoved } = await sb.from("pulse_employees").select("*").eq("id", sysDelAfter.id).single();
    const { data: sysNonDelMoved } = await sb.from("pulse_employees").select("*").eq("id", sysNonDelAfter.id).single();
    assert.equal(sysDelMoved.monthly_ym_overrides["2026-05:salary"], undefined);
    assert.equal(sysDelMoved.monthly_ym_overrides["2026-07:salary"], 500);
    assert.equal(sysNonDelMoved.monthly_ym_overrides["2026-07:salary"], 500);

    // 4. Delete commissions -> clean restoration of both Salaries and Outgoings
    await deleteClientJobCommission({ clientId, clientName: "Beta Agency", commissionId: empUpsert.commissionId, supabase: sb });
    await deleteClientJobCommission({ clientId, clientName: "Beta Agency", commissionId: contrUpsert.commissionId, supabase: sb });

    const { data: sysDelClean } = await sb.from("pulse_employees").select("*").eq("id", sysDelAfter.id).maybeSingle();
    const { data: empClean } = await sb.from("pulse_employees").select("*").eq("id", empId).single();
    const { data: contrClean } = await sb.from("pulse_outgoing_items").select("*").eq("id", contrId).single();
    const { data: entriesClean } = await sb.from("pulse_contractor_entries").select("*").eq("outgoing_item_id", contrId);
    assert.equal(sysDelClean, null);
    assert.equal(empClean.monthly_ym_overrides["2026-07:salary"], undefined);
    assert.equal(contrClean.monthly_ym_amounts["2026-06"], 500);
    assert.equal(entriesClean.length, 0);
  });

  it("auto-promotes Pipeline commissions on copied_to_confirmed, persists aliases & settings, and redacts for Senior (Restricted)", async () => {
    invalidateCommissionsSchemaStatusCache();
    const clientId = "11111111-1111-4111-8111-111111111112";
    const contrId = "33333333-3333-4333-8333-333333333334";
    const pipeJobId = "55555555-5555-4555-8555-555555555556";
    const confJobId = "66666666-6666-4666-8666-666666666666";

    const sb = createInMemorySupabase(
      {
        clients: [{ id: clientId, client_name: "Gamma Co", client_sheet_id: "sheet-gamma", status: "live", metadata: {} }],
        tenant_key_info: [{ client_id: clientId, client_name: "Gamma Co", normalized_key: "gamma_co", fy_start_date: "2026-04-01", fy_count: 3 }],
        pulse_outgoing_items: [
          {
            id: contrId,
            client_id: clientId,
            client_name: "Gamma Co",
            section: "contractor",
            row_type: "item",
            sort_order: 13,
            sheet_row_num: 13,
            name: "Intro Partner",
            vat_applicable: "No",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: 1,
          },
        ],
        pulse_jobs: [
          {
            id: pipeJobId,
            client_id: clientId,
            client_name: "Gamma Co",
            tab_type: "pipeline",
            customer_name: "Acme",
            job_name: "Deal",
            project_code: "ACME-99",
            revenue: 5000,
            start_date: "2026-05-01",
            likelihood_pct: 0.5,
            copied_to_confirmed: "Yes",
          },
          {
            id: confJobId,
            client_id: clientId,
            client_name: "Gamma Co",
            tab_type: "confirmed",
            customer_name: "Acme",
            job_name: "Deal",
            project_code: "ACME-99",
            date_confirmed: "2026-05-03",
            revenue: 5000,
            start_date: "2026-05-03",
            likelihood_pct: 1,
            copied_to_confirmed: "",
          },
        ],
      },
      { strictSchema: true }
    );

    const agrRes = await upsertClientJobCommission({
      clientId,
      clientName: "Gamma Co",
      supabase: sb,
      payload: {
        jobId: pipeJobId,
        payeeType: "contractor",
        outgoingItemId: contrId,
        calcBasis: "fixed_amount",
        fixedAmount: 600,
        paymentTrigger: "on_confirmation",
      },
    });
    assert.equal(agrRes.success, true);

    const payload = await loadClientCommissionsPayload({ clientId, clientName: "Gamma Co", supabase: sb });
    assert.equal(payload.agreements[0].tabType, "confirmed");
    assert.equal(payload.agreements[0].jobId, confJobId);
    assert.equal(payload.jobTotalsByJobId[confJobId].totalEffectiveCommission, 600);

    // Explicit relink helper
    await relinkCommissionsForJobTransition({
      supabase: sb,
      clientId,
      fromJobId: confJobId,
      toJobId: pipeJobId,
      toTabType: "pipeline",
    });
    const relinked = await loadClientCommissionsPayload({ clientId, clientName: "Gamma Co", supabase: sb });
    assert.equal(relinked.agreements[0].tabType, "pipeline");

    // Alias + Settings persistence
    assert.equal(normalizePayeeAliasKey("  Sarah J.  "), "sarah j");
    const aliasRes = await upsertClientCommissionPayeeAlias({
      clientId,
      clientName: "Gamma Co",
      aliasRaw: "Intro Partner Ltd.",
      payeeType: "contractor",
      outgoingItemId: contrId,
      supabase: sb,
    });
    assert.equal(aliasRes.alias.alias_normalized, "intro partner ltd");

    const setRes = await saveClientCommissionsSettings({
      clientId,
      clientName: "Gamma Co",
      settings: { employeePayrollCutoffDay: 20, contractorLagDays: 14, portalMenuVisible: "yes" },
      supabase: sb,
    });
    assert.equal(setRes.settings.employeePayrollCutoffDay, 20);

    // Senior (Restricted) redaction: cache-safe clone + only aggregate jobTotalsByJobId
    const redactedSenior = redactCommissionsPayloadForUser(payload, { role: "Senior (Restricted)", isSenior: true });
    assert.equal(redactedSenior.restricted, true);
    assert.equal(redactedSenior.agreements, undefined);
    assert.equal(redactedSenior.instalments, undefined);
    assert.deepEqual(redactedSenior.jobTotalsByJobId[confJobId], {
      totalUnweightedCommission: 600,
      totalEffectiveCommission: 600,
    });
    // Original payload was not mutated
    assert.equal(payload.agreements.length, 1);
  });

  it("enforces Migration 0050 RLS/privileges and topological backup placement before pulse_contractor_entries", () => {
    const sql = readRel("supabase/migrations/0050_job_commissions.sql");
    for (const tbl of ["pulse_job_commissions", "pulse_job_commission_instalments", "pulse_commission_payee_aliases"]) {
      assert.match(sql, new RegExp(`ALTER TABLE public\\.${tbl} ENABLE ROW LEVEL SECURITY;`, "i"));
      assert.match(sql, new RegExp(`ALTER TABLE public\\.${tbl} FORCE ROW LEVEL SECURITY;`, "i"));
      assert.match(sql, new RegExp(`REVOKE ALL ON TABLE public\\.${tbl} FROM PUBLIC, anon, authenticated;`, "i"));
      assert.match(sql, new RegExp(`GRANT ALL ON TABLE public\\.${tbl} TO postgres, service_role;`, "i"));
    }

    const idxOut = RELATIONAL_BACKUP_TABLES.findIndex((t) => t.table === "pulse_outgoing_items");
    const idxComm = RELATIONAL_BACKUP_TABLES.findIndex((t) => t.table === "pulse_job_commissions");
    const idxInst = RELATIONAL_BACKUP_TABLES.findIndex((t) => t.table === "pulse_job_commission_instalments");
    const idxContr = RELATIONAL_BACKUP_TABLES.findIndex((t) => t.table === "pulse_contractor_entries");
    assert.ok(idxOut >= 0 && idxComm > idxOut && idxInst > idxComm && idxContr > idxInst);
  });
});
