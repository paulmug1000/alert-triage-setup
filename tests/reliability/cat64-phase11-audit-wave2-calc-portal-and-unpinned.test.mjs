import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { computeContractorCashScheduleFromEntries } = await import("../../services/calcEngine/jobVectors.js");
const { computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { extendPortalKeyDataFromSeries } = await import("../../services/metricSeriesService.js");
const { redactScenarioRowForUser } = await import("../../services/portalScenariosService.js");
const { compileScenarioEffectiveAdjsByYear } = await import("../../services/scenarioCashRunwayHelper.js");
const { buildSalaryCheckData_ } = await import("../../services/relationalProactiveService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

describe("Cat64 — Phase 11 Forensic Audit Wave 2 (Calc, Portal & Unpinned Entities)", () => {
  it("W2.2: computeContractorCashSchedule includes unpinned (sheet_row_num = null) contractors without key-0 collision", () => {
    const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 4 });
    const unpinnedItem = {
      id: "outg-unpinned-1",
      section: "contractor",
      sheet_row_num: null,
      name: "Unpinned Freelancer",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      monthly_ym_amounts: { "2025-05": 1500 },
    };
    const entries = [
      {
        id: "ce-1",
        outgoing_item_id: "outg-unpinned-1",
        sheet_row_num: null,
        period_ym: "2025-05",
        external_app_id: "BILL-500",
        amount: 1500,
        received_date: "2025-05-31",
        payment_date: "2025-06-28",
        status: "Received",
        block_order: 0,
      },
    ];
    const res = computeContractorCashScheduleFromEntries({
      contractorEntries: entries,
      outgoingItems: [unpinnedItem],
      tenantKeyInfo: { vat_rate: 0.2 },
      fyCalendar,
    });
    assert.equal(res.scheduleEntries.length, 1);
    assert.equal(res.scheduleEntries[0].outgoingRowNum, null);
    assert.equal(res.scheduleEntries[0].outgoingItemUuid, "outg-unpinned-1");
    assert.equal(res.contractorCashByMonth[2], 1500);
  });

  it("W2.2: computeOutgoingsRollups exposes rowValuesByItemId and extendPortalKeyDataFromSeries avoids row-0 collision & reads effective FY4+ salaries", () => {
    const fyCalendar = computeFyCalendar("2025-04-01", { fyCount: 4 });
    const itemA = {
      id: "exp-uuid-a",
      section: "expense",
      sheet_row_num: null,
      name: "Cloud Hosting",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      monthly_ym_amounts: { "2025-04": 100, "2028-04": 400 },
    };
    const itemB = {
      id: "exp-uuid-b",
      section: "expense",
      sheet_row_num: null,
      name: "Insurance",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      monthly_ym_amounts: { "2025-04": 250 },
    };

    const outRes = computeOutgoingsRollups({
      outgoingItems: [itemA, itemB],
      tenantKeyInfo: { fy_start_date: "2025-04-01", vat_rate: 0.2 },
      fyCalendar,
    });
    assert.ok(outRes.rowValuesByItemId instanceof Map);
    assert.equal(outRes.rowValuesByItemId.get("exp-uuid-a")[0], 100);
    assert.equal(outRes.rowValuesByItemId.get("exp-uuid-a")[36], 400);
    assert.equal(outRes.rowValuesByItemId.get("exp-uuid-b")[0], 250);
    assert.equal(outRes.rowValuesBySheetNum.has(0), false);

    const fy4Months = Array.from({ length: 48 }, (_, i) => ({
      salary: i >= 36 ? 5000 : 4000,
      er_nic: 500,
      er_pension: 150,
    }));
    const extended = extendPortalKeyDataFromSeries(
      {
        fyStartIso: "2025-04-01",
        fyCalendar,
        bridgeOffsetYears: 0,
        fyCount: 4,
        tenantKeyInfo: { fy_start_date: "2025-04-01", vat_rate: 0.2 },
        inputs: { outgoingItems: [itemA, itemB] },
        outgoingsResult: outRes,
        salariesResult: {
          employeeBreakdowns: [{ id: "emp-1", employeeName: "Alice", months: fy4Months.map((eff) => ({ effective: eff })) }],
        },
        horizonMetrics: {},
        horizonCashByYm: {},
        horizonClosingCashByYm: {},
      },
      {
        outgoingsMeta: {},
        salaries: {
          staff: [{ id: "emp-1", employeeUuid: "emp-1", name: "Alice", fyData: {} }],
        },
        outgoings: {
          contractors: [],
          dividends: [],
          expenses: [
            { outgoingItemUuid: "exp-uuid-a", rowNumber: null, name: "Cloud Hosting", allocations: {}, totals: {} },
            { outgoingItemUuid: "exp-uuid-b", rowNumber: null, name: "Insurance", allocations: {}, totals: {} },
          ],
          headers: {},
        },
        nbtofind: { allocations: {}, directCosts: {} },
      },
      {}
    );

    assert.equal(extended.outgoings.expenses[0].rawAllocations[4][0], 400);
    assert.equal(extended.outgoings.expenses[1].rawAllocations[1][0], 250);
    assert.equal(extended.salaries.staff[0].fyData.fy4.months[0], 5650);
  });

  it("W2.3: Senior scenario redaction folds staff recurringAdjustments & open-ended ranges cleanly", () => {
    const scenarioRow = {
      id: "sc-1",
      client_id: "c-1",
      is_private: false,
      config: {
        adjsByYear: {
          1: { delStaff: [100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], nonDelStaff: new Array(12).fill(0), rev: new Array(12).fill(0) },
        },
        roleHires: [],
        recurringAdjustments: [
          { id: "r1", label: "Secret Dev Bonus", category: "delStaff", monthlyAmount: 500, startYm: "2025-04", endYm: "", enabled: true },
          { id: "r2", label: "Software Add-on", category: "nonDelExp", monthlyAmount: 50, startYm: "2025-04", endYm: "", enabled: true },
        ],
      },
    };
    const redacted = redactScenarioRowForUser(scenarioRow, { role: "Senior", isAdmin: false });
    assert.equal(redacted.config._staffRedacted, true);
    assert.equal(redacted.config.recurringAdjustments.length, 1);
    assert.equal(redacted.config.recurringAdjustments[0].category, "nonDelExp");
    assert.equal(redacted.config.precompiledStaffDeltaByYm["2025-04"].delStaff, 500);
    assert.equal(redacted.config.precompiledStaffDeltaByYm["2028-04"].delStaff, 500);

    const years = [
      { id: "hist", yearIndex: 0, headerMonths: ["Apr 24", "May 24", "Jun 24", "Jul 24", "Aug 24", "Sep 24", "Oct 24", "Nov 24", "Dec 24", "Jan 25", "Feb 25", "Mar 25"] },
      { id: "fy1", yearIndex: 1, headerMonths: ["Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25", "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26"] },
    ];
    const compiled = compileScenarioEffectiveAdjsByYear({
      years,
      baseAdjsByYear: redacted.config.adjsByYear,
      roleHires: redacted.config.roleHires,
      recurringAdjustments: redacted.config.recurringAdjustments,
      isSenior: true,
      precompiledStaffDeltaByYm: redacted.config.precompiledStaffDeltaByYm,
    });
    assert.equal(compiled[1].delStaff[0], 600);
    assert.equal(compiled[1].delStaff[1], 500);
  });

  it("W2.1/W2.4: key-data cache check accepts _horizonV 3|4, dynamic vatRate wired, buildSalaryCheckData_ places unpinned contractors & key unpinned fixes exist", () => {
    const keyDataSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/portal/key-data.js"), "utf8");
    assert.match(keyDataSrc, /p\._horizonV === 3 \|\| p\._horizonV === 4/);
    assert.ok(keyDataSrc.includes("effVatRate"));
    assert.ok(keyDataSrc.includes("ent.external_app_id ?? ent.app_id"));

    const salData = buildSalaryCheckData_({
      outgoingItems: [
        { id: "c-unpinned", section: "contractor", sheet_row_num: null, name: "Jane Contractor", monthly_amounts: { "6": 1200 } },
      ],
    });
    assert.equal(salData.contractorsRows[1][0], "Jane Contractor");
    assert.equal(salData.contractorsRows[1][6], 1200);

    const expensesSvcSrc = fs.readFileSync(path.join(REPO_ROOT, "services/expensesService.js"), "utf8");
    assert.ok(expensesSvcSrc.includes("isValidUnpinnedExpense"));

    const retSvcSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalRetainersService.js"), "utf8");
    assert.ok(retSvcSrc.includes("Number(p.baseRow) === parsedSourceConfirmedRow"));
  });
});
