import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { mergePreservedOutOfWindowSalariesYmMap_ } = await import("../../services/relationalWorkspaceCore.js");
const { buildFormulaOverrideWarningResponse } = await import("../../services/formulaOverrideHelper.js");
const { formatCellForDisplay } = await import("../../services/utils/sheetValueUtils.js");
const { isUnreconCompatibleWithTx_ } = await import("../../services/reconTransactionsMerge.js");
const { sanitizeCashAdjustmentInput } = await import("../../services/cashflowReconService.js");
const { rebuildReconPlAddsGridFromPeriods } = await import("../../services/relationalReconService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) { return readModuleFamilySource(REPO_ROOT, relPath); }

describe("Cat68 — Phase 7–10 Forensic Audit Wave C (Inputs, Views, Settings, Recon & Rule 13)", () => {
  it("F-03: mergePreservedOutOfWindowSalariesYmMap_ preserves FY0 and FY4+ keys while applying in-window updates", () => {
    const existing = {
      "2024-04:salary": 4500,
      "2025-04:salary": 4600,
      "2028-06:paye": 800,
    };
    const nextWindow = {
      "2025-04:salary": 4800,
    };
    const inWindowBaseYmToCol = new Map([["2025-04", 11], ["2025-05", 18]]);
    const merged = mergePreservedOutOfWindowSalariesYmMap_(existing, nextWindow, inWindowBaseYmToCol);
    assert.equal(merged["2024-04:salary"], 4500);
    assert.equal(merged["2025-04:salary"], 4800);
    assert.equal(merged["2028-06:paye"], 800);

    const inputsSrc = readRel("services/relationalWorkspaceInputsService.js");
    const viewsSrc = readRel("services/relationalViewsService.js");
    assert.ok(inputsSrc.includes("mergePreservedOutOfWindowSalariesYmMap_("));
    assert.ok(viewsSrc.includes("mergePreservedOutOfWindowSalariesYmMap_("));
  });

  it("F-04 & F-05: Cash/Performance/Settings/Window writers respect bridgeFyCalendar, sheet_fy_start_date & includeCrmPreview", () => {
    const cashSrc = readRel("services/relationalWorkspaceCashService.js");
    const openSrc = readRel("services/cashOpeningService.js");
    const relViewsSrc = readRel("services/relationalViewsService.js");
    const settingsSrc = readRel("services/clientSettingsService.js");

    assert.ok(cashSrc.includes("tki?.bridgeFyCalendar || tki?.fyCalendar"));
    assert.ok(!cashSrc.includes("IMPORTRANGE"));
    assert.ok(cashSrc.includes("fy_months_by_index"));
    assert.ok(openSrc.includes("bridgeFyCalendar?.months"));
    assert.ok(relViewsSrc.includes("tki?.bridgeFyCalendar || tki?.fyCalendar"));
    assert.ok(!settingsSrc.includes("forceMode !== \"grid\" &&\n    !includeCrmPreview"));
    assert.ok(settingsSrc.includes("reprojectTenantBridgeInputsForCalendarChange"));
    assert.ok(settingsSrc.includes("invalidateClientYmLookupsCache(sbCtx.clientId)"));
  });

  it("F-06: rebuildReconPlAddsGridFromPeriods appends new YYMM columns onto non-empty pl_adds_grid", () => {
    const res = rebuildReconPlAddsGridFromPeriods({
      plAddsGrid: [
        ["Category", "2504"],
        ["Software", 100],
      ],
      periods: [
        { month_key: "2504", col_count: 104, pl_adds_json: [{ accountName: "Software", amount: 120 }] },
        { month_key: "2505", col_count: 104, pl_adds_json: [{ accountName: "Software", amount: 250 }] },
      ],
    });
    assert.equal(res[0].length, 3);
    assert.equal(res[1][0], "Software");
    assert.equal(res[1][1], 120);
    assert.equal(res[1][2], 250);
  });

  it("F-07 & F-08 & F-09 & F-10 & F-11: Unpinned guards, decimal Making up CoS + Row 111, payroll note hydration & canonical out-of-window keys", () => {
    const inputsSrc = readRel("services/relationalWorkspaceInputsService.js");
    const viewsSrc = readRel("services/relationalViewsService.js");
    const calcSrc = readRel("services/calcEngine/pureRelationalCalcEngine.js");
    const cashSrc = readRel("services/relationalWorkspaceCashService.js");
    const budgetSetupSrc = readRel("services/budgetSetupService.js");

    assert.ok(!inputsSrc.includes('parseInt(String(targetPct).replace(/[^0-9]/g, ""), 10)'));
    assert.ok(inputsSrc.includes('section: "making_up_cos"'));
    assert.ok(calcSrc.includes('section: "making_up_cos"'));
    assert.ok(inputsSrc.includes("isAnchoredUnpinned"));
    assert.ok(viewsSrc.includes("allocatePayrollSheetRow_"));
    assert.ok(viewsSrc.includes("hydrateEntityFormulasAndNotes_(existing"));
    assert.ok(inputsSrc.includes("nextFieldNotes[`ym:${resolvedPeriodYm}`]"));
    assert.ok(cashSrc.includes("`${semPrefix}:${cleanYm}`"));
    assert.ok(budgetSetupSrc.includes("mergePreservedOutOfWindowYmMap_"));
  });

  it("F-12 & F-13: Portal save-table-data forwards confirmFormulaOverride, deletes cleared employees, enforces reconciled lock & fixes Salaries note lookup", () => {
    const portalRouteSrc = readRel("pages/api/portal/save-table-data.js");
    const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");
    const catalogSrc = readRel("services/relationalWorkspaceCatalogService.js");
    const viewsServiceSrc = readRel("services/viewsService.js");
    const relViewsSrc = readRel("services/relationalViewsService.js");

    assert.ok(portalRouteSrc.includes("confirmFormulaOverride: Boolean(req.body?.confirmFormulaOverride)"));
    assert.ok(portalRouteSrc.includes("requiresFormulaOverride || directRes?.success === false"));
    assert.ok(portalOutSrc.includes("dividendSlot: itemIdx + 1"));
    assert.ok(!catalogSrc.includes("isEmptyObj_(emp.monthly_forecasts)"));
    assert.ok(catalogSrc.includes("computeOutgoingFyTotals_"));

    assert.ok(viewsServiceSrc.includes("fetchOutgoingsReconciledColLetters"));
    assert.ok(viewsServiceSrc.includes("maxCol: 263"));
    assert.ok(viewsServiceSrc.includes("(isPureRel && relBundle)"));
    assert.ok(relViewsSrc.includes("ymLookups.Salaries?.baseYmToCol?.has(effMonthKey)"));
    assert.ok(relViewsSrc.includes("ee_nic: 1,"));
    assert.ok(!relViewsSrc.includes("ymToBaseCol"));
  });

  it("F-14 & F-15 & F-17: Secondary Cash rows 77..80 accepted & non-cash credit cards cannot match blank-account cash unrecon items", () => {
    assert.equal(sanitizeCashAdjustmentInput("=-B78"), "=-B78");
    assert.equal(sanitizeCashAdjustmentInput("=-B80"), "=-B80");
    assert.notEqual(sanitizeCashAdjustmentInput("=-B81"), "=-B81");

    const cashReconSrc = readRel("services/cashflowReconService.js");
    const relViewsSrc = readRel("services/relationalViewsService.js");
    const cashSrc = readRel("services/relationalWorkspaceCashService.js");
    const openSrc = readRel("services/cashOpeningService.js");
    assert.ok(cashReconSrc.includes("endRow0: 79"));
    assert.ok(relViewsSrc.includes("effRowNum > 80"));
    assert.ok(cashSrc.includes("rowNum > 80"));
    assert.ok(openSrc.includes("confirmFormulaOverride: true"));
    assert.ok(openSrc.includes("deleteClientCashBankBreakdownMonth"));

    const compatible = isUnreconCompatibleWithTx_(
      { description: "Coffee", isNonCash: false, accountName: "" },
      { description: "Amex Lunch", isNonCash: true, accountName: "amex" }
    );
    assert.equal(compatible, false);
  });

  it("F-18 & F-19: Non-admin formula-override response strips coords/tabs & Budget!B142 renders as percentage", () => {
    const nonAdminResp = buildFormulaOverrideWarningResponse({
      conflicts: [
        {
          rowNum: 36,
          colIdx0: 13,
          colLetter: "N",
          fieldName: "Cash row 36 (N)",
          formula: "=B36+C36",
          isExternalOrCustomTab: false,
        },
      ],
      isSysAdmin: false,
    });
    assert.equal(nonAdminResp.statusCode, 409);
    assert.equal(nonAdminResp.formulaConflicts[0].formula, undefined);
    assert.ok(!/Cash\s+row\s+36/i.test(nonAdminResp.formulaConflicts[0].fieldName));
    assert.ok(!/\(N\)/.test(nonAdminResp.formulaConflicts[0].fieldName));

    const b142 = formatCellForDisplay("client", "Budget", 141, 1, 0.25);
    assert.equal(b142, "25%");
    const a143 = formatCellForDisplay("client", "Budget", 142, 0, "Cost ratio");
    assert.equal(a143, "Cost ratio");
  });
});
