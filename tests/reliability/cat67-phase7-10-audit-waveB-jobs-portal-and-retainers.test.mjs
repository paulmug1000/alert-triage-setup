import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const {
  buildClientHeaderYmLookups,
  convertColMapToYmMap,
  convertSalariesColMapToSemanticMap,
  convertYmMapToColMap,
  extractFixedRetainerPeriodsForJob,
  splitEntityFormulasAndNotes,
} = await import("../../services/phase8BridgeLayoutService.js");
const { normalizeJobItemsOrder } = await import("../../services/domain/jobItemsDomainService.js");
const { buildInvFromAppMetaMap } = await import("../../services/sharedHelpers.js");
const {
  formatInvoiceNumber,
  isJobCostingColJLikelihoodFormula,
  sanitizeSpreadsheetTerms,
} = await import("../../utils/helpers.js");
const { syncAndEvaluatePureJobFormulas_ } = await import("../../services/relationalJobWriteEngine.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) { return readModuleFamilySource(REPO_ROOT, relPath); }

describe("Cat67 — Phase 7–10 Forensic Audit Wave B (Jobs, Portal, Catalog & Retainers)", () => {
  it("Track B: splitEntityFormulasAndNotes preserves pre-existing field_formulas/field_notes & ignores non-numeric col keys", () => {
    const out = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      tabName: "Confirmed",
      record: {
        custom_formulas: { invoice_amount: "=BAD", "__proto__": "=EVIL", "1xyz": "=BAD2" },
        field_formulas: { amount: "=B10" },
        cell_notes: { "2": "Sheet note", "1xyz": "Ignore non-int" },
        field_notes: { amount: "Field note" },
      },
    });
    assert.equal(out.fieldFormulas.amount, "=B10");
    assert.equal(out.fieldNotes.amount, "Field note");
    assert.equal(out.fieldNotes.invoice_ref, undefined);
    assert.equal(out.fieldFormulas.invoice_ref, undefined);
    assert.equal(out.fieldFormulas["1xyz"], undefined);
  });

  it("Track B: extractFixedRetainerPeriodsForJob reuses linked period index for multi-row overflow items instead of minting duplicate periods", () => {
    const job = {
      id: "ret-job-1",
      tab_type: "confirmed",
      job_type: "Retainer",
      sheet_child_row_count: 3,
      revenue: 2400,
      start_date: "01/04/2025",
      end_date: "31/05/2025",
    };
    const res = extractFixedRetainerPeriodsForJob({
      job,
      invoicesForJob: [
        { id: "i1", row_offset: 1, retainer_period_id: "per-0", amount: 1200, sent_date: "01/04/2025", invoice_ref: "PLACE-INV-1" },
        { id: "i2", row_offset: 2, retainer_period_id: "per-0", amount: 250, sent_date: "05/04/2025", invoice_ref: "INV-1001" },
        { id: "i3", row_offset: 3, retainer_period_id: "per-1", amount: 1200, sent_date: "01/05/2025", invoice_ref: "PLACE-INV-2" },
      ],
      expensesForJob: [],
    });
    assert.equal(res.periods.length, 2);
    const invLinkMap = new Map(res.invoicePeriodLinks.map((l) => [l.invoiceId, l.periodIndex]));
    assert.equal(invLinkMap.get("i1"), 0);
    assert.equal(invLinkMap.get("i2"), 0);
    assert.equal(invLinkMap.get("i3"), 1);
  });

  it("Track B: Salaries semantic col maps align across 7-col blocks and convertColMapToYmMap rejects non-integer keys like 12xyz", () => {
    const lookups = buildClientHeaderYmLookups({
      rollups: { _salariesRollups: { rows: { "0": { "11": "Apr-25", "18": "May-25" } } } },
    });
    assert.ok(lookups.Salaries.colToKey instanceof Map);
    const col11 = lookups.Salaries.colToKey.get(11);
    assert.equal(col11, "2025-04:salary");
    const roundTrip = convertSalariesColMapToSemanticMap({ "11": "=100*12", "11xyz": "=NO" }, lookups.Salaries);
    assert.equal(roundTrip["2025-04:salary"], "=100*12");
    assert.equal(roundTrip["11xyz"], "=NO");
    assert.equal(roundTrip["col:11"], undefined);

    const ymMap = convertColMapToYmMap({ "12": "=A1", "12xyz": "=A2", "__proto__": "=A3" }, new Map([[12, "2025-04"]]));
    assert.equal(ymMap["2025-04"], "=A1");
    assert.equal(ymMap["col:12"], undefined);
    const backToCol = convertYmMapToColMap(ymMap, new Map([["2025-04", 12]]));
    assert.deepEqual(backToCol, { "12": "=A1" });
  });

  it("Track B: normalizeJobItemsOrder computes unified periodSpanCount across invoices + expenses without splitting overflow pairs", () => {
    const res = normalizeJobItemsOrder({
      invoices: [
        { id: "i1", retainer_period_id: "p0", amount: 1000, send_date: "01/04/2025", invoice_ref: "INV-1", status: "Paid", row_offset: 1, slot_index: 0 },
        { id: "i2", retainer_period_id: "p0", amount: 1000, send_date: "01/04/2025", invoice_ref: "INV-2", status: "Paid", row_offset: 1, slot_index: 1 },
        { id: "i3", retainer_period_id: "p0", amount: 1000, send_date: "01/04/2025", invoice_ref: "INV-3", status: "Paid", row_offset: 1, slot_index: 2 },
        { id: "i4", retainer_period_id: "p0", amount: 1000, send_date: "01/04/2025", invoice_ref: "INV-4", status: "Paid", row_offset: 2, slot_index: 0 },
      ],
      expenses: [
        { id: "e1", retainer_period_id: "p0", amount: 200, received_date: "01/04/2025", description: "Cost 1", external_app_id: "BILL-1", row_offset: 1, slot_index: 0 },
        { id: "e2", retainer_period_id: "p1", amount: 300, received_date: "01/05/2025", description: "Cost 2", external_app_id: "BILL-2", row_offset: 3, slot_index: 0 },
      ],
      retainerPeriods: [{ id: "p0", period_index: 0 }, { id: "p1", period_index: 1 }],
      job: { id: "j1", tab_type: "confirmed", job_type: "Retainer", revenue: 4500 },
      seriesRecord: { billing_frequency: "Monthly" },
    });
    assert.ok(Array.isArray(res.invoices));
    assert.ok(Array.isArray(res.expenses));
    const e2Norm = res.expenses.find((e) => e.id === "e2");
    assert.equal(e2Norm.row_offset, 3, "April invoices overflow onto row_offset 2 so May period must start at row_offset 3");
  });

  it("Track A: buildInvFromAppMetaMap reads LineBreakdown header & formatInvoiceNumber + isJobCostingColJLikelihoodFormula handle FX/Right4/JC%", () => {
    const metaMap = buildInvFromAppMetaMap(
      [
        ["InvoiceNumber", "CurrencyRate", "RechargedAmount", "LineBreakdown"],
        ["12345", "1", "50", JSON.stringify([{ d: "Line A", a: 100, r: true }])],
      ],
      "Right4"
    );
    const entry = metaMap.exact.get("12345");
    assert.ok(entry);
    assert.equal(entry.rechargedAmountGbp, 50);
    assert.equal(entry.lineItems[0].description, "Line A");
    assert.equal(formatInvoiceNumber("INV-00123", "Right4"), "0123");
    assert.equal(isJobCostingColJLikelihoodFormula("=J14"), true);
    assert.equal(isJobCostingColJLikelihoodFormula("=A14+B14"), false);
    assert.equal(sanitizeSpreadsheetTerms("Row 14 in Confirmed tab").toLowerCase().includes("confirmed tab"), false);
  });

  it("Track A: syncAndEvaluatePureJobFormulas_ evaluates JobCosting parent formulas cleanly", () => {
    const evaluated = syncAndEvaluatePureJobFormulas_({
      tabName: "Confirmed",
      realParentRow1: 10,
      job: {
        id: "j-jc-1",
        tab_type: "confirmed",
        is_job_costing: true,
        sheet_row_num: 10,
        revenue: 0,
        direct_costs: 0,
        jc_job_revenue: 5000,
        jc_contractor_costs: 1200,
        custom_formulas: { "0:32": "=I10", "0:33": "=K10" },
        field_formulas: { revenue: "=I10", direct_costs: "=K10" },
        semantic_formulas: {},
      },
      invoices: [
        {
          id: "inv-1",
          row_offset: 0,
          slot_index: 0,
          amount: 5000,
          days_to_pay: 30,
          custom_formulas: {},
          field_formulas: {},
          semantic_formulas: {},
        },
      ],
      expenses: [],
      periods: [],
    });
    assert.equal(evaluated.job.revenue, 5000);
    assert.equal(evaluated.job.direct_costs, 1200);
  });

  it("Wave B source guards: critical multi-file fixes are wired cleanly across Catalog, Jobs, Portal & Retainers", () => {
    const catalogSrc = readRel("services/relationalWorkspaceCatalogService.js");
    const catalogHelperSrc = readRel("services/utils/jobSlotMoveMetaHelpers.js");
    const catalogCombinedSrc = `${catalogSrc}\n${catalogHelperSrc}`;
    assert.match(catalogCombinedSrc, /sent_to_contact/);
    assert.match(catalogCombinedSrc, /isQb \? \(parseFloat\(v\) \|\| 0\) \* rate : \(parseFloat\(v\) \|\| 0\) \/ rate/);
    assert.match(catalogCombinedSrc, /"LineBreakdown"/);
    assert.match(catalogCombinedSrc, /formatInvoiceRefForDisplay(?:Fn)?\(rawInvNo, invFormatRule/);
    assert.match(catalogCombinedSrc, /resolveCrmSyncLockStateDirect_/);
    assert.match(catalogCombinedSrc, /checkCrmGuard/);

    const deleteApiSrc = readRel("pages/api/portal/delete-job.js");
    assert.match(deleteApiSrc, /checkCrmGuard:\s*true/);
    assert.match(deleteApiSrc, /blockedByCrmGuard/);

    const inputsSrc = readRel("services/relationalWorkspaceInputsService.js");
    assert.match(inputsSrc, /nextSemanticFormulas\.days_to_pay/);

    const formulaSyncSrc = readRel("services/relationalJobFormulaSyncService.js");
    assert.match(formulaSyncSrc, /pruneStaleSemanticKeys_/);
    assert.match(formulaSyncSrc, /shouldAcceptCompiledSemantic_/);

    const writeEngineSrc = readRel("services/relationalJobWriteEngine.js");
    assert.match(writeEngineSrc, /peerByRow1/);
    assert.match(writeEngineSrc, /isolatedBridgeLayoutByEntityKey/);
    assert.match(writeEngineSrc, /identityChanged/);
    assert.match(writeEngineSrc, /newMaxChildOff/);
    assert.match(writeEngineSrc, /syncRetainerSeriesAndPeriodsOnJobSave_/);

    const coreAllocSrc = readRel("services/relationalWorkspaceCore.js");
    assert.match(coreAllocSrc, /pulse_sheet_bridge_layout_map/);
    assert.match(coreAllocSrc, /entity_type",\s*"job"/);

    const jobsCoreSrc = readRel("services/relationalWorkspaceJobsCoreService.js");
    assert.match(jobsCoreSrc, /_externalLinks/);
    assert.match(jobsCoreSrc, /relinkNotesForJobChange/);
    assert.match(jobsCoreSrc, /NO_END_DATE_SHEET_VALUE/);
    assert.match(jobsCoreSrc, /allocateSheetRowsAtomic\(sbCtx, tabType, 1 \+ childRowCount, minTabRow, 500000\)/);
    assert.doesNotMatch(jobsCoreSrc, /on this row/i);

    const wsJobsSrc = readRel("services/workspacesJobsService.js");
    assert.match(wsJobsSrc, /"AG",\s*"AH",\s*"I",\s*"K"/);
    assert.match(wsJobsSrc, /normalizeKind:\s*"both"/);
    assert.match(wsJobsSrc, /checkCrmGuard:\s*!allowAdminCrmOverride/);

    const portalJobsSrc = readRel("services/relationalPortalJobsService.js");
    assert.match(portalJobsSrc, /isCrmDrivenTab\("confirmed"/);
    assert.match(portalJobsSrc, /existingSourceNotesGrid/);
    assert.match(portalJobsSrc, /syncFixedRetainerPeriodsAndSeriesDirect_/);
    assert.match(portalJobsSrc, /mergePreservedJobExtraFields_/);

    const retSvcSrc = readRel("services/relationalRetainersService.js");
    assert.match(retSvcSrc, /export async function tidyUpRetainersDirect/);
    assert.match(retSvcSrc, /rebalanceVariableRetainerAutoPlaceholderExpense_/);
    assert.match(retSvcSrc, /repackConfirmedAndSyncBridgeSafely_/);
    assert.match(retSvcSrc, /rewriteSheetFormulaForRowAndSlotShift/);
    assert.match(retSvcSrc, /startDate\.getFullYear\(\) \* 12 \+ startDate\.getMonth\(\) - timingMonthAdjust/);
    assert.match(retSvcSrc, /Math\.min\(31,\s*parsedSendDay\)/);
    assert.match(retSvcSrc, /\(setDateConf \? todayStr : ""\)/);
    assert.match(retSvcSrc, /parsedPRowNum >= 6/);

    const retFixedSrc = readRel("services/retainersFixedService.js");
    assert.match(retFixedSrc, /jobStartDateForOffset\.getFullYear\(\) \* 12 \+ jobStartDateForOffset\.getMonth\(\) - timingMonthAdjust/);
    assert.match(retFixedSrc, /timingMonthAdjust/);
    assert.match(retFixedSrc, /retParseMoney\(srcOrigRow\[46\]\)/);

    const retLifeSrc = readRel("services/retainersLifecycleService.js");
    assert.match(retLifeSrc, /tidyUpRetainersDirect/);
    assert.match(retLifeSrc, /Math\.min\(31,\s*parsedSendDay\)/);
    assert.doesNotMatch(retLifeSrc, /rowNum:\s*r\?\.errorRow/);

    const layoutSvcSrc = readRel("services/phase8BridgeLayoutService.js");
    assert.match(layoutSvcSrc, /seenLinkedPeriodIds/);
    assert.match(layoutSvcSrc, /forceForOffBridge/);
    assert.match(layoutSvcSrc, /insertCount <= (?:500|MAX_BRIDGE_STRUCT_INSERT_ROWS)/);
  });
});
