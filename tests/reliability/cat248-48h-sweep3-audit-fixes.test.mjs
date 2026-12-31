import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  computeScheduledBookedTotalsForJob,
  computeConfirmedBookingEditDelta,
  estimateModalBookingsDeltaPreview,
} from "../../utils/bookingAdjustmentsEngine.js";
import { sanitizeCsvCell } from "../../utils/csvDownload.js";
import { sanitizeFormulaInput } from "../../utils/helpers.js";
import { sanitizeFormulaInput as sanitizeFormulaInputPerm } from "../../services/userPermissions.js";
import { toPositiveRowNum, toOptionalInt } from "../../utils/rowNumHelpers.js";
import { getLondonTodayYmd, getLondonCurrentYm } from "../../utils/londonDate.js";
import { readSequenceLocksFromFlags } from "../../services/automators/sequenceLockService.js";
import { reconcileJobBookingOnDelete } from "../../services/bookingAdjustmentsService.js";
import { assertPortalClientIntegrationConnectAllowed } from "../../services/setupService.js";
import { listClientEmployeeBonuses } from "../../services/employeeBonusesService.js";
import { consolidateLegacyVariableRetainerInPlace } from "../../services/unifiedRetainerService.js";
import { invalidateBookingAdjustmentsSchemaStatusCache } from "../../services/bookingAdjustmentsSchemaStatus.js";
import { getSupabaseAdmin } from "../../services/supabaseClient.js";

const APP_ROOT = process.cwd();

test("cat248.1 mid-month finite retainer avoids +1 phantom month on pauses", () => {
  const job = {
    job_type: "Retainer",
    revenue: 1000,
    direct_costs: 200,
    start_date: "15-Jan-26",
    end_date: "14-Jul-26",
    no_end_date: false,
  };
  const totals = computeScheduledBookedTotalsForJob({
    job,
    periods: [],
    rateTiers: [
      { effective_from_ym: "2026-01", monthly_revenue: 1000, monthly_direct_costs: 200, tier_status: "active" },
      { effective_from_ym: "2026-04", monthly_revenue: 0, monthly_direct_costs: 0, tier_status: "paused" },
      { effective_from_ym: "2026-05", monthly_revenue: 1000, monthly_direct_costs: 200, tier_status: "active" },
    ],
    tenantKeyInfo: { no_end_date_retainer_months: 18 },
    asOfDate: "2026-01-15",
  });
  assert.equal(totals.months, 6);
  assert.equal(totals.revenue, 5000);
  assert.equal(totals.income, 4000);
});

test("cat248.2 period overrides honor .amount field", () => {
  const job = {
    job_type: "Retainer",
    revenue: 1000,
    direct_costs: 200,
    start_date: "01-Jan-26",
    end_date: "31-Mar-26",
    no_end_date: false,
    extra_fields: {
      _periodRevenueOverrides: {
        "1": { ym: "2026-02", amount: 1500 },
      },
      _periodDirectCostOverrides: {
        "2": { ym: "2026-03", amount: 400 },
      },
    },
  };
  const totals = computeScheduledBookedTotalsForJob({
    job,
    periods: [],
    rateTiers: [],
    tenantKeyInfo: { no_end_date_retainer_months: 18 },
    asOfDate: "2026-01-01",
  });
  assert.equal(totals.revenue, 3500);
  assert.equal(totals.income, 2700);
});

test("cat248.3 Revenue-mode direct-cost-only edit is noop", () => {
  const delta = computeConfirmedBookingEditDelta({
    beforeSnapshot: {
      isRetainer: false,
      isNoEnd: false,
      revenue: 5000,
      income: 4000,
      months: 1,
      dateConfirmed: "2026-01-10",
      excludeFromBookings: false,
    },
    afterSnapshot: {
      isRetainer: false,
      isNoEnd: false,
      revenue: 5000,
      income: 3500,
      months: 1,
      dateConfirmed: "2026-01-10",
      excludeFromBookings: false,
    },
    tenantKeyInfo: { revenue_or_income_mode: "Revenue", no_end_date_retainer_months: 18 },
    todayYmd: "2026-03-10",
  });
  assert.equal(delta.mode, "noop");
});

test("cat248.4 estimateModalBookingsDeltaPreview supports European thousandsSeparator '.'", () => {
  const preview = estimateModalBookingsDeltaPreview({
    editingJob: {
      id: "job-1",
      jobUuid: "00000000-0000-4000-8000-000000000001",
      type: "Confirmed",
      originalType: "Confirmed",
      projectRetainer: "Project",
      originalProjectRetainer: "Project",
      originalDateConfirmed: "2026-01-10",
      dateConfirmed: "2026-01-10",
      originalRevenue: "1.000,00",
      revenue: "2.500,50",
      originalDirectCosts: "0",
      directCosts: "0",
    },
    revenueOrIncomeMode: "Revenue",
    thousandsSeparator: ".",
    todayYmd: "2026-03-10",
  });
  assert.ok(preview, "preview should be generated");
  assert.equal(preview.revenueDelta, 1500.5);
});

test("cat248.5 sanitizeCsvCell & sanitizeFormulaInput neutralize leading tab/CR/LF", () => {
  for (const ch of ["\t", "\r", "\n"]) {
    assert.equal(sanitizeCsvCell(`${ch}   `), `'${ch}   `);
    assert.equal(sanitizeCsvCell(`${ch}=SUM(A1)`), `'${ch}=SUM(A1)`);
    assert.equal(sanitizeFormulaInput(`${ch}   `), `'${ch}   `);
    assert.equal(sanitizeFormulaInputPerm(`${ch}   `), `'${ch}   `);
  }
});

test("cat248.6 rowNumHelpers reject whitespace, arrays, unsafe ints; londonDate accepts epoch/ISO", () => {
  assert.equal(toPositiveRowNum("   "), null);
  assert.equal(toPositiveRowNum([1]), null);
  assert.equal(toPositiveRowNum(Number.MAX_SAFE_INTEGER + 1), null);
  assert.equal(toPositiveRowNum("42"), 42);
  assert.equal(toOptionalInt("   "), null);
  assert.equal(toOptionalInt([5]), null);
  assert.equal(toOptionalInt(Number.MAX_SAFE_INTEGER + 1), null);

  const epochMs = Date.UTC(2026, 5, 15, 23, 30, 0); // 2026-06-16 00:30 BST
  assert.equal(getLondonTodayYmd(epochMs), "2026-06-16");
  assert.equal(getLondonCurrentYm("2026-06-15T23:30:00Z"), "2026-06");
});

test("cat248.7 readSequenceLocksFromFlags preserves active lock_token", () => {
  const locks = readSequenceLocksFromFlags({
    sequence_locks: {
      invoice: { locked: true, locked_at: "2026-03-10T10:00:00Z", lock_token: "tok-inv-123" },
      crm: { locked: true, locked_at: "2026-03-10T10:00:00Z", lock_token: "tok-crm-456" },
      expense: { locked: false, locked_at: "", lock_token: "tok-stale" },
    },
  });
  assert.equal(locks.invoice.lock_token, "tok-inv-123");
  assert.equal(locks.crm.lock_token, "tok-crm-456");
  assert.equal(locks.expense.locked, false);
  assert.equal(locks.expense.lock_token, undefined);
});

test("cat248.8 reconcileJobBookingOnDelete nets extended cancellation and deletes on treatAsCorrection", async () => {
  invalidateBookingAdjustmentsSchemaStatusCache();
  const inserted = [];
  const deletedFilters = [];
  const mockSb = {
    from(table) {
      if (table === "pulse_booking_adjustments") {
        return {
          select() {
            return {
              limit: async () => ({ data: [{ id: "ok" }], error: null }),
            };
          },
          insert(row) {
            inserted.push(row);
            return {
              select() {
                return {
                  single: async () => ({ data: { ...row }, error: null }),
                };
              },
            };
          },
          delete() {
            const filters = {};
            const chain = {
              eq(col, val) {
                filters[col] = val;
                return chain;
              },
              then(resolve) {
                deletedFilters.push(filters);
                return Promise.resolve({ error: null }).then(resolve);
              },
            };
            return chain;
          },
        };
      }
      if (table === "pulse_jobs") {
        return {
          select() {
            return { limit: async () => ({ data: [{ id: "ok" }], error: null }) };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };

  const sbCtx = { clientId: "00000000-0000-4000-8000-000000000010", clientName: "Test Co", clientSheetId: "sb-test" };
  const adminUser = { isAdmin: true, role: "Admin", email: "admin@test.co.uk" };

  // 1. Extended job cancelled in a later month -> tombstone = baseline (1000), reduction = -remaining (1500)
  const resCancel = await reconcileJobBookingOnDelete({
    supabase: mockSb,
    sbCtx,
    beforeSnapshot: {
      jobId: "job-ext-1",
      tabType: "confirmed",
      customerName: "Acme",
      jobName: "Retainer",
      jobType: "Retainer",
      isRetainer: true,
      hasBaseline: true,
      baselineRevenue: 1000,
      baselineIncome: 800,
      baselineMonths: 2,
      revenue: 1500,
      income: 1200,
      months: 3,
      dateConfirmed: "2025-01-15",
      excludeFromBookings: false,
    },
    tenantKeyInfo: { revenue_or_income_mode: "Revenue" },
    sessionUser: adminUser,
    skipCacheAndDirty: true,
  });
  assert.equal(resCancel.mode, "cancelled_with_tombstone");
  assert.equal(inserted.length, 2);
  assert.equal(inserted[0].adjustment_kind, "addition");
  assert.equal(inserted[0].revenue_delta, 1000);
  assert.equal(inserted[1].adjustment_kind, "reduction");
  assert.equal(inserted[1].revenue_delta, -1500);
  assert.equal(inserted[1].months_delta, -3);

  // 2. treatAsCorrection deletes existing adjustments for job_id
  const resCorr = await reconcileJobBookingOnDelete({
    supabase: mockSb,
    sbCtx,
    beforeSnapshot: {
      jobId: "job-corr-1",
      tabType: "confirmed",
      dateConfirmed: "2025-01-15",
      excludeFromBookings: false,
    },
    sessionUser: adminUser,
    bookingOptions: { treatAsCorrection: true },
    skipCacheAndDirty: true,
  });
  assert.equal(resCorr.mode, "removed_as_correction");
  assert.ok(deletedFilters.some((f) => f.client_id === sbCtx.clientId && f.job_id === "job-corr-1"));
});

test("cat248.9 source-level checks for unifiedRetainerService, setupService, employeeBonusesService & 0091 SQL", () => {
  const ursSrc = readModuleFamilySource(APP_ROOT, "services/unifiedRetainerService.js");
  assert.match(ursSrc, /siblingVarJobs,\s*\n\s*rawTiers,/);
  for (const tbl of ["pulse_notes", "crm_deals_raw", "pulse_crm_overrides", "pulse_booking_adjustments"]) {
    assert.ok(ursSrc.includes(`"${tbl}"`), `consolidateLegacyVariableRetainerInPlace must re-parent ${tbl}`);
  }
  assert.equal(typeof consolidateLegacyVariableRetainerInPlace, "function");
  assert.equal(typeof assertPortalClientIntegrationConnectAllowed, "function");
  assert.equal(typeof listClientEmployeeBonuses, "function");
  assert.equal(typeof getSupabaseAdmin, "function");

  const setupSrc = fs.readFileSync(path.join(APP_ROOT, "services/setupService.js"), "utf8");
  assert.match(setupSrc, /if\s*\(access\?\.isSelfServe\)\s*\{\s*if\s*\(!access\.allowed\)/);

  const bonusSrc = fs.readFileSync(path.join(APP_ROOT, "services/employeeBonusesService.js"), "utf8");
  assert.match(bonusSrc, /const budgetFyContext = \{\s*availableFys:/);

  const sql0091 = fs.readFileSync(
    path.join(APP_ROOT, "supabase/migrations/0091_audit_sweep3_rpc_and_bookings_hardening.sql"),
    "utf8"
  );
  assert.match(sql0091, /SECURITY DEFINER/i);
  assert.match(sql0091, /SET search_path\s*=\s*public/i);
  assert.match(sql0091, /REVOKE ALL ON FUNCTION/i);
  assert.match(sql0091, /\^\[0-9\]\{4\}-\(0\[1-9\]\|1\[0-2\]\)\$/);
  assert.match(sql0091, /NOTIFY pgrst, 'reload schema';/i);
  assert.ok(!sql0091.includes("@ts-ignore"));
});
