/**
 * Cat275: Option A Unified "Change Retainer Amount" + Attached Job Detail & Link
 *
 * Verifies:
 *   1. First-month (`whole_retainer`) preview & apply when matched invoice #INV-2040 (£1,350)
 *      sits on another multi-row retainer (Judge Retainer (Nov 2026-)):
 *      - updateMode === "whole_retainer"
 *      - willDeleteSourceJob === false
 *      - Stellar Retainer updated in place to £1,350 (job, series, single baseline rate tier,
 *        periods, future PLACE-INV placeholders with preserved 1-Feb-27 / 1-Mar-27 send dates)
 *      - #INV-2040 moved onto Jan 2027 without splitting Stellar Retainer
 *      - Judge Retainer stays 100% intact with zero rows deleted
 *   2. First-month (`whole_retainer`) apply with standalone single-invoice project job
 *      (willDeleteSourceJob === true -> removed) and unattached invoice (sourceJobInfo === null)
 *   3. Month 2+ (`rate_tier`) preview & apply on an ongoing retainer (Oct-Dec 2026 at £1,500,
 *      Jan 2027 changed to £1,350):
 *      - updateMode === "rate_tier"
 *      - Single retainer job preserved (no split)
 *      - Oct-Dec 2026 stay at £1,500
 *      - Effective-dated rate tier saved from 2027-01 at £1,350
 *      - 2027-01+ periods & 2027-02+ PLACE-INV placeholders updated to £1,350
 *      - #INV-2040 placed on 2027-01
 *   4. Alert generation (`checkRetainerInvoicesFromEntities_`) and read-time hydration
 *      (`hydrateRevenueMismatchPlaceholderInfo_`) populate possibleMatchJobUuid,
 *      possibleMatchParentRow, possibleMatchJobClient, possibleMatchJobName,
 *      possibleMatchRetainerSeriesId (without mutating cached input objects).
 *   5. Static UI & Rule 13 checks on RetainerInvoiceAlertCard, AlertSelectionSurfaceSection,
 *      NonAdminAlertListView, and RetainerAlertResolutionModal.
 */

import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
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
  computeRetainerAlertChangeAmountPreviewDirect,
  applyRetainerAlertChangeAmountDirect,
} = await import("../../services/retainerAlertChangeAmountService.js");
const { checkRetainerInvoicesFromEntities_ } = await import("../../services/proactiveEntityChecks.js");
const { hydrateRevenueMismatchPlaceholderInfo_ } = await import("../../services/precomputedAlertHydrationService.js");
const { formatAttachedRetainerMatchJobLabel } = await import("../../utils/retainerPossibleMatchHelpers.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { resetInvoiceLineAllocationsSchemaStatusCache } = await import("../../services/invoiceLineAllocationsSchemaStatus.js");
const { resetRetainerLifecycleSchemaStatusCache } = await import("../../services/retainerLifecycleSchemaStatus.js");

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function clearCaches() {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  resetInvoiceLineAllocationsSchemaStatusCache();
  resetRetainerLifecycleSchemaStatusCache?.();
}

function seedFixture(seed, tables) {
  const baseTables = seed.tables || {};
  const baseTki = Array.isArray(baseTables.tenant_key_info) && baseTables.tenant_key_info[0]
    ? baseTables.tenant_key_info[0]
    : {};
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      ...baseTables,
      clients: [
        {
          ...(Array.isArray(baseTables.clients) && baseTables.clients[0] ? baseTables.clients[0] : {}),
          id: seed.clientId,
          client_name: seed.clientName,
          client_sheet_id: seed.clientSheetId,
          master_sheet_id: seed.masterSheetId,
          storage_mode: "pure_relational",
          sheet_bridge_mode: "off",
        },
      ],
      tenant_key_info: [
        {
          ...baseTki,
          client_id: seed.clientId,
          client_name: seed.clientName,
          currency_symbol: "£",
          primary_currency: "GBP",
          default_days_to_pay: 30,
          no_end_date_retainer_months: 12,
        },
      ],
      pulse_jobs: tables.jobs || [],
      pulse_retainer_series: tables.series || [],
      pulse_retainer_rate_tiers: tables.rateTiers || [],
      pulse_retainer_periods: tables.periods || [],
      pulse_job_invoices: tables.jobInvoices || [],
      pulse_job_expenses: tables.jobExpenses || [],
      accounting_invoices: tables.accountingInvoices || [],
    },
  });
  return supabase;
}

const ADMIN_USER = {
  email: "admin@pulse.test",
  role: "Admin",
  isAdmin: true,
  isReadOnly: false,
};

test("Cat275.1: First-month changeAmount updates Stellar Retainer in place, preserves send dates, moves #INV-2040 off Judge Retainer without deleting Judge Retainer", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture(27510);
  const clientId = base.clientId;
  const stellarJobId = makeSyntheticUuid(27510001);
  const stellarSeriesId = makeSyntheticUuid(27510002);
  const judgeJobId = makeSyntheticUuid(27510003);
  const judgeSeriesId = makeSyntheticUuid(27510004);
  const acctInvId = makeSyntheticUuid(27510005);
  const sP0 = makeSyntheticUuid(27510010);
  const sP1 = makeSyntheticUuid(27510011);
  const sP2 = makeSyntheticUuid(27510012);
  const jP0 = makeSyntheticUuid(27510020);
  const jP1 = makeSyntheticUuid(27510021);
  const jP2 = makeSyntheticUuid(27510022);
  const judgeInv2040Id = makeSyntheticUuid(27510030);

  const supabase = seedFixture(base, {
    series: [
      {
        id: stellarSeriesId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        series_type: "fixed",
        series_key: "fr::stellar",
        customer_name: "Growth Society",
        series_name: "Stellar Retainer (Jan 2027-)",
        base_revenue: 1500,
        base_direct_costs: 0,
        billing_interval_months: 1,
        invoice_send_day: 1,
        start_date: "1-Jan-27",
        end_date: "31-Dec-50",
        no_end_date: true,
        vat_applicable: "Yes",
        metadata: {},
      },
      {
        id: judgeSeriesId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        series_type: "fixed",
        series_key: "fr::judge",
        customer_name: "Growth Society",
        series_name: "Judge Retainer (Nov 2026-)",
        base_revenue: 1350,
        base_direct_costs: 0,
        billing_interval_months: 1,
        invoice_send_day: 1,
        start_date: "1-Nov-26",
        end_date: "31-Dec-50",
        no_end_date: true,
        vat_applicable: "Yes",
        metadata: {},
      },
    ],
    jobs: [
      {
        id: stellarJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        retainer_series_id: stellarSeriesId,
        sheet_row_num: 10,
        sheet_child_row_count: 3,
        sort_order: 0,
        customer_name: "Growth Society",
        job_name: "Stellar Retainer (Jan 2027-)",
        job_type: "Retainer",
        revenue: 1500,
        direct_costs: 0,
        start_date: "1-Jan-27",
        end_date: "31-Dec-50",
        no_end_date: true,
        vat_applicable: "Yes",
        raw_scalars: { 32: 1500 },
        extra_fields: {},
      },
      {
        id: judgeJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        retainer_series_id: judgeSeriesId,
        sheet_row_num: 847,
        sheet_child_row_count: 18,
        sort_order: 1,
        customer_name: "Growth Society",
        job_name: "Judge Retainer (Nov 2026-)",
        job_type: "Retainer",
        revenue: 1350,
        direct_costs: 0,
        start_date: "1-Nov-26",
        end_date: "31-Dec-50",
        no_end_date: true,
        vat_applicable: "Yes",
        raw_scalars: { 32: 1350 },
        extra_fields: {},
      },
    ],
    periods: [
      { id: sP0, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: stellarSeriesId, job_id: stellarJobId, period_index: 0, period_ym: "2027-01", start_date: "1-Jan-27", end_date: "31-Jan-27", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 1 } },
      { id: sP1, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: stellarSeriesId, job_id: stellarJobId, period_index: 1, period_ym: "2027-02", start_date: "1-Feb-27", end_date: "28-Feb-27", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 2 } },
      { id: sP2, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: stellarSeriesId, job_id: stellarJobId, period_index: 2, period_ym: "2027-03", start_date: "1-Mar-27", end_date: "31-Mar-27", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 3 } },
      { id: jP0, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: judgeSeriesId, job_id: judgeJobId, period_index: 0, period_ym: "2026-11", start_date: "1-Nov-26", end_date: "30-Nov-26", revenue: 1350, direct_costs: 0, metadata: { sourceRowOffset: 1 } },
      { id: jP1, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: judgeSeriesId, job_id: judgeJobId, period_index: 1, period_ym: "2026-12", start_date: "1-Dec-26", end_date: "31-Dec-26", revenue: 1350, direct_costs: 0, metadata: { sourceRowOffset: 2 } },
      { id: jP2, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: judgeSeriesId, job_id: judgeJobId, period_index: 2, period_ym: "2027-01", start_date: "1-Jan-27", end_date: "31-Jan-27", revenue: 1350, direct_costs: 0, metadata: { sourceRowOffset: 3 } },
    ],
    jobInvoices: [
      { id: makeSyntheticUuid(27510031), client_id: clientId, client_name: base.clientName, job_id: stellarJobId, retainer_period_id: sP0, row_offset: 1, slot_index: 0, amount: 1500, invoice_ref: "PLACE-INV-Jan-27-1001", send_date: "1-Jan-27", days_to_pay: 30, status: "", is_placeholder: true, raw_cells: [1500, "PLACE-INV-Jan-27-1001", "1-Jan-27", 30, "", 0, ""] },
      { id: makeSyntheticUuid(27510032), client_id: clientId, client_name: base.clientName, job_id: stellarJobId, retainer_period_id: sP1, row_offset: 2, slot_index: 0, amount: 1500, invoice_ref: "PLACE-INV-Feb-27-1002", send_date: "1-Feb-27", days_to_pay: 30, status: "", is_placeholder: true, raw_cells: [1500, "PLACE-INV-Feb-27-1002", "1-Feb-27", 30, "", 0, ""] },
      { id: makeSyntheticUuid(27510033), client_id: clientId, client_name: base.clientName, job_id: stellarJobId, retainer_period_id: sP2, row_offset: 3, slot_index: 0, amount: 1500, invoice_ref: "PLACE-INV-Mar-27-1003", send_date: "1-Mar-27", days_to_pay: 30, status: "", is_placeholder: true, raw_cells: [1500, "PLACE-INV-Mar-27-1003", "1-Mar-27", 30, "", 0, ""] },
      { id: makeSyntheticUuid(27510034), client_id: clientId, client_name: base.clientName, job_id: judgeJobId, retainer_period_id: jP0, row_offset: 1, slot_index: 0, amount: 1350, invoice_ref: "INV-1980", send_date: "1-Nov-26", days_to_pay: 30, status: "Paid", is_placeholder: false },
      { id: makeSyntheticUuid(27510035), client_id: clientId, client_name: base.clientName, job_id: judgeJobId, retainer_period_id: jP1, row_offset: 2, slot_index: 0, amount: 1350, invoice_ref: "INV-2010", send_date: "1-Dec-26", days_to_pay: 30, status: "Paid", is_placeholder: false },
      { id: judgeInv2040Id, client_id: clientId, client_name: base.clientName, job_id: judgeJobId, retainer_period_id: jP2, accounting_invoice_id: acctInvId, row_offset: 3, slot_index: 0, amount: 1350, invoice_ref: "INV-2040", send_date: "1-Jan-27", days_to_pay: 30, status: "Sent", is_placeholder: false },
    ],
    accountingInvoices: [
      {
        id: acctInvId,
        client_id: clientId,
        client_name: base.clientName,
        record_kind: "invoice",
        invoice_number: "INV-2040",
        contact_name: "Growth Society",
        issue_date: "2027-01-01",
        status: "AUTHORISED",
        sub_total: 1350,
        tax_total: 270,
        total: 1620,
        recharged_amount: 0,
        line_items: [{ description: "Stellar retainer Jan 27", amount: 1350, isRecharged: false }],
      },
    ],
  });

  const preview = await computeRetainerAlertChangeAmountPreviewDirect({
    clientId,
    clientSheetId: base.clientSheetId,
    clientName: base.clientName,
    jobUuid: stellarJobId,
    possibleMatchInvoiceNo: "INV-2040",
    possibleMatchAmount: 1350,
    possibleMatchSentDate: "1-Jan-27",
    possibleMatchConfirmedRow: 850,
    sessionUser: ADMIN_USER,
  });

  assert.equal(preview.success, true);
  assert.equal(preview.updateMode, "whole_retainer");
  assert.equal(preview.changeYm, "2027-01");
  assert.equal(preview.changeMonthLabel, "Jan 2027");
  assert.equal(preview.previousMonthlyAmount, 1500);
  assert.equal(preview.newMonthlyAmount, 1350);
  assert.equal(preview.sourceJobInfo?.jobUuid, judgeJobId);
  assert.equal(preview.sourceJobInfo?.jobName, "Judge Retainer (Nov 2026-)");
  assert.equal(preview.sourceJobInfo?.sourceIsRetainer, true);
  assert.equal(preview.sourceJobInfo?.willDeleteSourceJob, false);

  const applyRes = await applyRetainerAlertChangeAmountDirect({
    clientId,
    clientSheetId: base.clientSheetId,
    clientName: base.clientName,
    jobUuid: preview.targetJobUuid,
    retainerSeriesId: preview.retainerSeriesId,
    retainerPeriodId: preview.retainerPeriodId,
    updateMode: preview.updateMode,
    changeYm: preview.changeYm,
    changeMonth: preview.changeMonth,
    changeYear: preview.changeYear,
    newMonthlyAmount: preview.newMonthlyAmount,
    intervalMonths: preview.intervalMonths,
    targetRowOffset: preview.targetRowOffset,
    targetPeriodIndex: preview.targetPeriodIndex,
    targetPeriodYm: preview.targetPeriodYm,
    sourceInvoiceRef: preview.sourceInvoiceRef,
    accountingInvoiceId: preview.accountingInvoiceId,
    sourceInvoiceAmount: preview.invoiceAmount,
    sourceInvoiceSentDate: preview.sourceInvoiceSentDate,
    sourceInvoiceStatus: preview.sourceInvoiceStatus,
    sourceJobUuid: preview.sourceJobInfo.jobUuid,
    sourceInvoiceUuid: preview.sourceJobInfo.invoiceUuid,
    sourceConfirmedRow: preview.sourceJobInfo.confirmedRow,
    sourceSlotNum: preview.sourceJobInfo.slotNum,
    isSysAdmin: true,
    sessionUser: ADMIN_USER,
  });

  assert.equal(applyRes.success, true);
  assert.equal(applyRes.updateMode, "whole_retainer");
  assert.equal(applyRes.deletedSourceJob, false);
  assert.equal(applyRes.movedInvoiceNo, "INV-2040");

  const { data: allJobs } = await supabase.from("pulse_jobs").select("*").eq("client_id", clientId);
  assert.equal(allJobs.length, 2, "Must keep exactly 2 jobs (no split job created, Judge Retainer intact)");

  const stellarAfter = allJobs.find((j) => j.id === stellarJobId);
  const judgeAfter = allJobs.find((j) => j.id === judgeJobId);
  assert.equal(Number(stellarAfter.revenue), 1350);
  assert.equal(Number(stellarAfter.raw_scalars["32"]), 1350);
  assert.ok(judgeAfter, "Judge Retainer must remain intact");

  const { data: stellarSeriesAfter } = await supabase.from("pulse_retainer_series").select("*").eq("id", stellarSeriesId).single();
  assert.equal(Number(stellarSeriesAfter.base_revenue), 1350);

  const { data: tiersAfter } = await supabase.from("pulse_retainer_rate_tiers").select("*").eq("retainer_series_id", stellarSeriesId);
  assert.equal(tiersAfter.length, 1, "First-month whole_retainer update should have a single baseline rate tier");
  assert.equal(Number(tiersAfter[0].monthly_revenue), 1350);
  assert.equal(tiersAfter[0].effective_from_ym, "2027-01");

  const { data: stellarInvs } = await supabase.from("pulse_job_invoices").select("*").eq("job_id", stellarJobId);
  const inv2040 = stellarInvs.find((i) => i.invoice_ref === "INV-2040");
  assert.ok(inv2040, "#INV-2040 must now live on Stellar Retainer");
  const febPh = stellarInvs.find((i) => i.invoice_ref?.includes("Feb-27") || String(i.send_date).includes("Feb-27"));
  const marPh = stellarInvs.find((i) => i.invoice_ref?.includes("Mar-27") || String(i.send_date).includes("Mar-27"));
  assert.equal(Number(febPh?.amount), 1350);
  assert.equal(febPh?.send_date, "1-Feb-27", "Placeholder send_date must be preserved");
  assert.equal(Number(marPh?.amount), 1350);
  assert.equal(marPh?.send_date, "1-Mar-27", "Placeholder send_date must be preserved");

  const { data: judgeInvs } = await supabase.from("pulse_job_invoices").select("*").eq("job_id", judgeJobId);
  assert.equal(judgeInvs.some((i) => i.invoice_ref === "INV-2040"), false, "#INV-2040 must be detached from Judge Retainer");
  assert.equal(judgeInvs.some((i) => i.invoice_ref === "INV-1980"), true);
  assert.equal(judgeInvs.some((i) => i.invoice_ref === "INV-2010"), true);
});

test("Cat275.2: Month 1 changeAmount deletes standalone single-invoice project source job and attaches unattached invoices cleanly", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture(27520);
  const clientId = base.clientId;
  const retJobId = makeSyntheticUuid(27520001);
  const retSeriesId = makeSyntheticUuid(27520002);
  const standaloneJobId = makeSyntheticUuid(27520003);
  const acctInv1 = makeSyntheticUuid(27520005);
  const p0 = makeSyntheticUuid(27520010);

  const supabase = seedFixture(base, {
    series: [
      { id: retSeriesId, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", series_type: "fixed", series_key: "fr::s1", customer_name: "Acme Ltd", series_name: "SEO Retainer (Jan 2027-)", base_revenue: 1500, base_direct_costs: 0, billing_interval_months: 1, invoice_send_day: 1, start_date: "1-Jan-27", end_date: "31-Dec-27", no_end_date: false, vat_applicable: "Yes", metadata: {} },
    ],
    jobs: [
      { id: retJobId, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, sheet_row_num: 2, sheet_child_row_count: 1, sort_order: 0, customer_name: "Acme Ltd", job_name: "SEO Retainer (Jan 2027-)", job_type: "Retainer", revenue: 1500, direct_costs: 0, start_date: "1-Jan-27", end_date: "31-Dec-27", no_end_date: false, vat_applicable: "Yes", raw_scalars: { 32: 1500 }, extra_fields: {} },
      { id: standaloneJobId, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", sheet_row_num: 20, sheet_child_row_count: 0, sort_order: 1, customer_name: "Acme Ltd", job_name: "Jan 27 standalone", job_type: "Project", revenue: 1350, direct_costs: 0, start_date: "1-Jan-27", end_date: "31-Jan-27", vat_applicable: "Yes", raw_scalars: {}, extra_fields: {} },
    ],
    periods: [
      { id: p0, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, job_id: retJobId, period_index: 0, period_ym: "2027-01", start_date: "1-Jan-27", end_date: "31-Jan-27", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 1 } },
    ],
    jobInvoices: [
      { id: makeSyntheticUuid(27520031), client_id: clientId, client_name: base.clientName, job_id: retJobId, retainer_period_id: p0, row_offset: 1, slot_index: 0, amount: 1500, invoice_ref: "PLACE-INV-Jan-27-2001", send_date: "1-Jan-27", days_to_pay: 30, status: "", is_placeholder: true },
      { id: makeSyntheticUuid(27520032), client_id: clientId, client_name: base.clientName, job_id: standaloneJobId, accounting_invoice_id: acctInv1, row_offset: 0, slot_index: 0, amount: 1350, invoice_ref: "INV-3001", send_date: "1-Jan-27", days_to_pay: 30, status: "Sent", is_placeholder: false },
    ],
    accountingInvoices: [
      { id: acctInv1, client_id: clientId, client_name: base.clientName, record_kind: "invoice", invoice_number: "INV-3001", contact_name: "Acme Ltd", issue_date: "2027-01-01", status: "AUTHORISED", sub_total: 1350, tax_total: 270, total: 1620, recharged_amount: 0, line_items: [] },
    ],
  });

  const previewStandalone = await computeRetainerAlertChangeAmountPreviewDirect({
    clientId,
    clientSheetId: base.clientSheetId,
    clientName: base.clientName,
    jobUuid: retJobId,
    possibleMatchInvoiceNo: "INV-3001",
    possibleMatchAmount: 1350,
    possibleMatchSentDate: "1-Jan-27",
    possibleMatchConfirmedRow: 20,
    sessionUser: ADMIN_USER,
  });
  assert.equal(previewStandalone.updateMode, "whole_retainer");
  assert.equal(previewStandalone.sourceJobInfo?.willDeleteSourceJob, true);

  const applyStandalone = await applyRetainerAlertChangeAmountDirect({
    clientId,
    clientSheetId: base.clientSheetId,
    clientName: base.clientName,
    jobUuid: retJobId,
    retainerSeriesId: retSeriesId,
    retainerPeriodId: p0,
    updateMode: previewStandalone.updateMode,
    changeYm: previewStandalone.changeYm,
    changeMonth: previewStandalone.changeMonth,
    changeYear: previewStandalone.changeYear,
    newMonthlyAmount: previewStandalone.newMonthlyAmount,
    intervalMonths: previewStandalone.intervalMonths,
    targetRowOffset: previewStandalone.targetRowOffset,
    targetPeriodIndex: previewStandalone.targetPeriodIndex,
    targetPeriodYm: previewStandalone.targetPeriodYm,
    sourceInvoiceRef: previewStandalone.sourceInvoiceRef,
    accountingInvoiceId: previewStandalone.accountingInvoiceId,
    sourceInvoiceAmount: previewStandalone.invoiceAmount,
    sourceInvoiceSentDate: previewStandalone.sourceInvoiceSentDate,
    sourceInvoiceStatus: previewStandalone.sourceInvoiceStatus,
    sourceJobUuid: previewStandalone.sourceJobInfo.jobUuid,
    sourceInvoiceUuid: previewStandalone.sourceJobInfo.invoiceUuid,
    sourceConfirmedRow: previewStandalone.sourceJobInfo.confirmedRow,
    sourceSlotNum: previewStandalone.sourceJobInfo.slotNum,
    isSysAdmin: true,
    sessionUser: ADMIN_USER,
  });
  assert.equal(applyStandalone.success, true);
  assert.equal(applyStandalone.deletedSourceJob, true);
  const { data: remJobs } = await supabase.from("pulse_jobs").select("id").eq("client_id", clientId);
  assert.deepEqual(remJobs.map((j) => j.id), [retJobId]);

  // Now test unattached invoice case
  clearCaches();
  const base2 = buildPureRelationalPhase9TenantFixture(27521);
  const c2 = base2.clientId;
  const r2 = makeSyntheticUuid(27521001);
  const s2 = makeSyntheticUuid(27521002);
  const p20 = makeSyntheticUuid(27521010);
  const acctInv2 = makeSyntheticUuid(27521005);
  const sb2 = seedFixture(base2, {
    series: [{ id: s2, client_id: c2, client_name: base2.clientName, tab_type: "confirmed", series_type: "fixed", series_key: "fr::s2", customer_name: "Beta Co", series_name: "Beta Retainer", base_revenue: 1500, base_direct_costs: 0, billing_interval_months: 1, invoice_send_day: 1, start_date: "1-Jan-27", end_date: "31-Dec-27", no_end_date: false, vat_applicable: "Yes", metadata: {} }],
    jobs: [{ id: r2, client_id: c2, client_name: base2.clientName, tab_type: "confirmed", retainer_series_id: s2, sheet_row_num: 2, sheet_child_row_count: 1, sort_order: 0, customer_name: "Beta Co", job_name: "Beta Retainer", job_type: "Retainer", revenue: 1500, direct_costs: 0, start_date: "1-Jan-27", end_date: "31-Dec-27", no_end_date: false, vat_applicable: "Yes", raw_scalars: { 32: 1500 }, extra_fields: {} }],
    periods: [{ id: p20, client_id: c2, client_name: base2.clientName, tab_type: "confirmed", retainer_series_id: s2, job_id: r2, period_index: 0, period_ym: "2027-01", start_date: "1-Jan-27", end_date: "31-Jan-27", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 1 } }],
    jobInvoices: [{ id: makeSyntheticUuid(27521031), client_id: c2, client_name: base2.clientName, job_id: r2, retainer_period_id: p20, row_offset: 1, slot_index: 0, amount: 1500, invoice_ref: "PLACE-INV-Jan-27-9001", send_date: "1-Jan-27", days_to_pay: 30, status: "", is_placeholder: true }],
    accountingInvoices: [{ id: acctInv2, client_id: c2, client_name: base2.clientName, record_kind: "invoice", invoice_number: "INV-4001", contact_name: "Beta Co", issue_date: "2027-01-01", status: "AUTHORISED", sub_total: 1200, tax_total: 240, total: 1440, recharged_amount: 0, line_items: [] }],
  });
  const prevUnatt = await computeRetainerAlertChangeAmountPreviewDirect({
    clientId: c2, clientSheetId: base2.clientSheetId, clientName: base2.clientName, jobUuid: r2,
    possibleMatchInvoiceNo: "INV-4001", possibleMatchAmount: 1200, possibleMatchSentDate: "1-Jan-27", sessionUser: ADMIN_USER,
  });
  assert.equal(prevUnatt.sourceJobInfo, null);
  assert.equal(prevUnatt.updateMode, "whole_retainer");
  const appUnatt = await applyRetainerAlertChangeAmountDirect({
    clientId: c2, clientSheetId: base2.clientSheetId, clientName: base2.clientName, jobUuid: r2,
    retainerSeriesId: s2, retainerPeriodId: p20, updateMode: prevUnatt.updateMode,
    changeYm: prevUnatt.changeYm, changeMonth: prevUnatt.changeMonth, changeYear: prevUnatt.changeYear,
    newMonthlyAmount: prevUnatt.newMonthlyAmount, intervalMonths: 1,
    targetRowOffset: prevUnatt.targetRowOffset, targetPeriodIndex: prevUnatt.targetPeriodIndex, targetPeriodYm: prevUnatt.targetPeriodYm,
    sourceInvoiceRef: prevUnatt.sourceInvoiceRef, accountingInvoiceId: prevUnatt.accountingInvoiceId,
    sourceInvoiceAmount: prevUnatt.invoiceAmount, sourceInvoiceSentDate: prevUnatt.sourceInvoiceSentDate, sourceInvoiceStatus: prevUnatt.sourceInvoiceStatus,
    isSysAdmin: true, sessionUser: ADMIN_USER,
  });
  assert.equal(appUnatt.success, true);
  assert.equal(appUnatt.deletedSourceJob, false);
  const { data: r2Invs } = await sb2.from("pulse_job_invoices").select("*").eq("job_id", r2);
  assert.equal(r2Invs.some((i) => i.invoice_ref === "INV-4001"), true);
});

test("Cat275.3: Month 2+ changeAmount adds unified rate tier from Jan 2027 without splitting job and preserves Oct-Dec 2026", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture(27530);
  const clientId = base.clientId;
  const retJobId = makeSyntheticUuid(27530001);
  const retSeriesId = makeSyntheticUuid(27530002);
  const acctInvId = makeSyntheticUuid(27530005);
  const pOct = makeSyntheticUuid(27530010);
  const pNov = makeSyntheticUuid(27530011);
  const pDec = makeSyntheticUuid(27530012);
  const pJan = makeSyntheticUuid(27530013);
  const pFeb = makeSyntheticUuid(27530014);

  const supabase = seedFixture(base, {
    series: [{ id: retSeriesId, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", series_type: "fixed", series_key: "fr::m2", customer_name: "Growth Society", series_name: "Ongoing Retainer (Oct 2026-)", base_revenue: 1500, base_direct_costs: 0, billing_interval_months: 1, invoice_send_day: 1, start_date: "1-Oct-26", end_date: "31-Dec-27", no_end_date: false, vat_applicable: "Yes", metadata: {} }],
    jobs: [{ id: retJobId, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, sheet_row_num: 5, sheet_child_row_count: 5, sort_order: 0, customer_name: "Growth Society", job_name: "Ongoing Retainer (Oct 2026-)", job_type: "Retainer", revenue: 1500, direct_costs: 0, start_date: "1-Oct-26", end_date: "31-Dec-27", no_end_date: false, vat_applicable: "Yes", raw_scalars: { 32: 1500 }, extra_fields: {} }],
    periods: [
      { id: pOct, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, job_id: retJobId, period_index: 0, period_ym: "2026-10", start_date: "1-Oct-26", end_date: "31-Oct-26", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 1 } },
      { id: pNov, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, job_id: retJobId, period_index: 1, period_ym: "2026-11", start_date: "1-Nov-26", end_date: "30-Nov-26", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 2 } },
      { id: pDec, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, job_id: retJobId, period_index: 2, period_ym: "2026-12", start_date: "1-Dec-26", end_date: "31-Dec-26", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 3 } },
      { id: pJan, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, job_id: retJobId, period_index: 3, period_ym: "2027-01", start_date: "1-Jan-27", end_date: "31-Jan-27", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 4 } },
      { id: pFeb, client_id: clientId, client_name: base.clientName, tab_type: "confirmed", retainer_series_id: retSeriesId, job_id: retJobId, period_index: 4, period_ym: "2027-02", start_date: "1-Feb-27", end_date: "28-Feb-27", revenue: 1500, direct_costs: 0, metadata: { sourceRowOffset: 5 } },
    ],
    jobInvoices: [
      { id: makeSyntheticUuid(27530031), client_id: clientId, client_name: base.clientName, job_id: retJobId, retainer_period_id: pOct, row_offset: 1, slot_index: 0, amount: 1500, invoice_ref: "INV-101", send_date: "1-Oct-26", days_to_pay: 30, status: "Paid", is_placeholder: false },
      { id: makeSyntheticUuid(27530032), client_id: clientId, client_name: base.clientName, job_id: retJobId, retainer_period_id: pNov, row_offset: 2, slot_index: 0, amount: 1500, invoice_ref: "INV-102", send_date: "1-Nov-26", days_to_pay: 30, status: "Paid", is_placeholder: false },
      { id: makeSyntheticUuid(27530033), client_id: clientId, client_name: base.clientName, job_id: retJobId, retainer_period_id: pDec, row_offset: 3, slot_index: 0, amount: 1500, invoice_ref: "INV-103", send_date: "1-Dec-26", days_to_pay: 30, status: "Paid", is_placeholder: false },
      { id: makeSyntheticUuid(27530034), client_id: clientId, client_name: base.clientName, job_id: retJobId, retainer_period_id: pJan, row_offset: 4, slot_index: 0, amount: 1500, invoice_ref: "PLACE-INV-Jan-27-3001", send_date: "1-Jan-27", days_to_pay: 30, status: "", is_placeholder: true, raw_cells: [1500, "PLACE-INV-Jan-27-3001", "1-Jan-27", 30, "", 0, ""] },
      { id: makeSyntheticUuid(27530035), client_id: clientId, client_name: base.clientName, job_id: retJobId, retainer_period_id: pFeb, row_offset: 5, slot_index: 0, amount: 1500, invoice_ref: "PLACE-INV-Feb-27-3002", send_date: "1-Feb-27", days_to_pay: 30, status: "", is_placeholder: true, raw_cells: [1500, "PLACE-INV-Feb-27-3002", "1-Feb-27", 30, "", 0, ""] },
    ],
    accountingInvoices: [
      { id: acctInvId, client_id: clientId, client_name: base.clientName, record_kind: "invoice", invoice_number: "INV-2040", contact_name: "Growth Society", issue_date: "2027-01-01", status: "AUTHORISED", sub_total: 1350, tax_total: 270, total: 1620, recharged_amount: 0, line_items: [] },
    ],
  });

  const preview = await computeRetainerAlertChangeAmountPreviewDirect({
    clientId,
    clientSheetId: base.clientSheetId,
    clientName: base.clientName,
    jobUuid: retJobId,
    possibleMatchInvoiceNo: "INV-2040",
    possibleMatchAmount: 1350,
    possibleMatchSentDate: "1-Jan-27",
    sessionUser: ADMIN_USER,
  });
  assert.equal(preview.updateMode, "rate_tier");
  assert.equal(preview.changeYm, "2027-01");

  const applyRes = await applyRetainerAlertChangeAmountDirect({
    clientId,
    clientSheetId: base.clientSheetId,
    clientName: base.clientName,
    jobUuid: retJobId,
    retainerSeriesId: retSeriesId,
    retainerPeriodId: preview.retainerPeriodId,
    updateMode: preview.updateMode,
    changeYm: preview.changeYm,
    changeMonth: preview.changeMonth,
    changeYear: preview.changeYear,
    newMonthlyAmount: preview.newMonthlyAmount,
    intervalMonths: 1,
    targetRowOffset: preview.targetRowOffset,
    targetPeriodIndex: preview.targetPeriodIndex,
    targetPeriodYm: preview.targetPeriodYm,
    sourceInvoiceRef: preview.sourceInvoiceRef,
    accountingInvoiceId: preview.accountingInvoiceId,
    sourceInvoiceAmount: preview.invoiceAmount,
    sourceInvoiceSentDate: preview.sourceInvoiceSentDate,
    sourceInvoiceStatus: preview.sourceInvoiceStatus,
    isSysAdmin: true,
    sessionUser: ADMIN_USER,
  });
  assert.equal(applyRes.success, true);
  assert.equal(applyRes.updateMode, "rate_tier");

  const { data: allJobs } = await supabase.from("pulse_jobs").select("id").eq("client_id", clientId);
  assert.equal(allJobs.length, 1, "Must keep single unified retainer job without splitting");

  const { data: tiers } = await supabase.from("pulse_retainer_rate_tiers").select("*").eq("retainer_series_id", retSeriesId).order("effective_from_ym", { ascending: true });
  assert.equal(tiers.length, 2);
  assert.equal(tiers[0].effective_from_ym, "2026-10");
  assert.equal(Number(tiers[0].monthly_revenue), 1500);
  assert.equal(tiers[1].effective_from_ym, "2027-01");
  assert.equal(Number(tiers[1].monthly_revenue), 1350);

  const { data: periodsAfter } = await supabase.from("pulse_retainer_periods").select("*").eq("job_id", retJobId);
  const byYm = new Map(periodsAfter.map((p) => [p.period_ym, p]));
  assert.equal(Number(byYm.get("2026-10").revenue), 1500);
  assert.equal(Number(byYm.get("2026-12").revenue), 1500);
  assert.equal(Number(byYm.get("2027-01").revenue), 1350);
  assert.equal(Number(byYm.get("2027-02").revenue), 1350);

  const { data: invsAfter } = await supabase.from("pulse_job_invoices").select("*").eq("job_id", retJobId);
  assert.equal(invsAfter.some((i) => i.invoice_ref === "INV-2040" && i.retainer_period_id === byYm.get("2027-01").id), true);
  const febPh = invsAfter.find((i) => i.retainer_period_id === byYm.get("2027-02").id && i.is_placeholder);
  assert.equal(Number(febPh?.amount), 1350);
  assert.equal(febPh?.send_date, "1-Feb-27");
});

test("Cat275.4: Alert generation and read-time hydration populate attached job fields without mutating cached objects", async () => {
  const clientId = makeSyntheticUuid(27540001);
  const stellarId = makeSyntheticUuid(27540002);
  const judgeId = makeSyntheticUuid(27540003);
  const judgeSeriesId = makeSyntheticUuid(27540004);
  const inv2040Id = makeSyntheticUuid(27540005);

  const stellarJob = {
    id: stellarId,
    client_id: clientId,
    tab_type: "confirmed",
    sheet_row_num: 10,
    sheet_child_row_count: 1,
    customer_name: "Growth Society",
    job_name: "Stellar Retainer (Jan 2027-)",
    job_type: "Retainer",
    revenue: 1500,
    direct_costs: 0,
    start_date: "1-Jan-27",
    end_date: "31-Dec-50",
    no_end_date: true,
    vat_applicable: "Yes",
    raw_scalars: {},
    extra_fields: {},
  };
  const judgeJob = {
    id: judgeId,
    client_id: clientId,
    tab_type: "confirmed",
    retainer_series_id: judgeSeriesId,
    sheet_row_num: 847,
    sheet_child_row_count: 18,
    customer_name: "Growth Society",
    job_name: "Judge Retainer (Nov 2026-)",
    project_code: "JG-01",
    job_type: "Retainer",
    revenue: 1350,
    direct_costs: 0,
    start_date: "1-Nov-26",
    end_date: "31-Dec-50",
    no_end_date: true,
    vat_applicable: "Yes",
    raw_scalars: {},
    extra_fields: {},
  };

  const alerts = await checkRetainerInvoicesFromEntities_("Agency A", {
    now: new Date(2027, 0, 10),
    postMonthEndAlertDays: 0,
    relationalBundle: {
      confirmedJobs: [stellarJob, judgeJob],
      pipelineJobs: [],
      invoicesByJobId: new Map([
        [stellarId, [{ id: makeSyntheticUuid(27540010), job_id: stellarId, row_offset: 1, slot_index: 0, amount: 1500, invoice_ref: "", send_date: "1-Jan-27", status: "", is_placeholder: true }]],
        [judgeId, [{ id: inv2040Id, job_id: judgeId, row_offset: 3, slot_index: 0, amount: 1350, invoice_ref: "INV-2040", send_date: "1-Jan-27", status: "Sent", is_placeholder: false }]],
      ]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map([
        [stellarId, [{ id: makeSyntheticUuid(27540011), job_id: stellarId, period_index: 0, period_ym: "2027-01", metadata: { sourceRowOffset: 1 } }]],
      ]),
      invCompCandidateRows: [["Growth Society", "", 1620, 1350, 270, "INV-2040", "1-Jan-27", "", "", "Sent", ""]],
      accountingInvoices: [],
    },
  });

  const hit = alerts.find((a) => a.jobName === "Stellar Retainer (Jan 2027-)");
  assert.ok(hit);
  assert.equal(hit.possibleMatchJobUuid, judgeId);
  assert.equal(hit.possibleMatchParentRow, "847");
  assert.equal(hit.possibleMatchJobClient, "Growth Society");
  assert.equal(hit.possibleMatchJobName, "Judge Retainer (Nov 2026-)");
  assert.equal(hit.possibleMatchJobProjectCode, "JG-01");
  assert.equal(hit.possibleMatchRetainerSeriesId, judgeSeriesId);

  // Read-time hydration for legacy cached alert missing attached job metadata
  const base = buildPureRelationalPhase9TenantFixture(27541);
  const sb = seedFixture(base, {
    jobs: [
      { ...stellarJob, client_id: base.clientId, client_name: base.clientName },
      { ...judgeJob, client_id: base.clientId, client_name: base.clientName },
    ],
    jobInvoices: [
      { id: inv2040Id, client_id: base.clientId, client_name: base.clientName, job_id: judgeId, row_offset: 3, slot_index: 0, invoice_ref: "INV-2040", amount: 1350, send_date: "1-Jan-27", status: "Sent", is_placeholder: false },
    ],
  });
  const cachedInput = Object.freeze({
    alertType: "retainer_invoice",
    clientName: base.clientName,
    endClientName: "Growth Society",
    jobName: "Stellar Retainer (Jan 2027-)",
    confirmedRow: 10,
    possibleMatchInvoiceNo: "INV-2040",
    possibleMatchConfirmedRow: "850",
    metadata: Object.freeze({
      endClientName: "Growth Society",
      jobName: "Stellar Retainer (Jan 2027-)",
      possibleMatchInvoiceNo: "INV-2040",
      possibleMatchConfirmedRow: "850",
    }),
  });
  const [hydrated] = await hydrateRevenueMismatchPlaceholderInfo_([cachedInput], { supabase: sb });
  assert.equal(hydrated.possibleMatchJobUuid, judgeId);
  assert.equal(hydrated.possibleMatchParentRow, "847");
  assert.equal(hydrated.possibleMatchJobClient, "Growth Society");
  assert.equal(hydrated.possibleMatchJobName, "Judge Retainer (Nov 2026-)");
  assert.equal(hydrated.metadata.possibleMatchJobName, "Judge Retainer (Nov 2026-)");
  assert.equal(cachedInput.possibleMatchJobName, undefined, "Cached input must not be mutated");

  assert.equal(
    formatAttachedRetainerMatchJobLabel({ jobClient: "Growth Society", jobName: "Judge Retainer (Nov 2026-)" }),
    "Growth Society - Judge Retainer (Nov 2026-)"
  );
});

test("Cat275.5: Static UI & Rule 13 checks for RetainerInvoiceAlertCard and RetainerAlertResolutionModal", () => {
  const cardSrc = fs.readFileSync(path.join(APP_ROOT, "components/alerts/RetainerInvoiceAlertCard.jsx"), "utf8");
  const adminSrc = fs.readFileSync(path.join(APP_ROOT, "components/alerts/AlertSelectionSurfaceSection.jsx"), "utf8");
  const nonAdminSrc = fs.readFileSync(path.join(APP_ROOT, "components/NonAdminAlertListView.jsx"), "utf8");
  const modalSrc = fs.readFileSync(path.join(APP_ROOT, "components/RetainerAlertResolutionModal.jsx"), "utf8");

  assert.equal(cardSrc.includes("View job"), false, "Cat267.8 guard: no 'View job' substring inside RetainerInvoiceAlertCard");
  assert.equal(cardSrc.includes("Already attached to job"), true);
  assert.equal(cardSrc.includes("onViewAttachedJob"), true);
  assert.equal(cardSrc.includes("sanitizeSpreadsheetTerms"), true);
  assert.equal(adminSrc.includes("onViewAttachedJob={handleViewJobOrExpense}"), true);
  assert.equal(nonAdminSrc.includes("onViewAttachedJob={onViewJob}"), true);

  assert.equal(modalSrc.includes("compute_retainer_alert_change_amount_preview"), true);
  assert.equal(modalSrc.includes("apply_retainer_alert_change_amount"), true);
  assert.equal(modalSrc.includes("willDeleteSourceJob"), true);
  assert.equal(modalSrc.includes("whole_retainer"), true);
  assert.equal(modalSrc.includes("formatMoney"), true);
  assert.equal(modalSrc.includes("createPortal"), true);
  assert.equal(modalSrc.includes("sanitizeSpreadsheetTerms"), true);
  assert.equal(modalSrc.includes("permanently cleared"), false, "Legacy unconditional deletion warning must be removed");
  assert.equal(modalSrc.includes("will be split into a new job"), false, "Legacy unconditional split warning must be removed");
});
