import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { RELATIONAL_BACKUP_TABLES } = await import("../../services/supabaseBackupService.js");
const { reconstructBridgeInputsTabFromBundle } = await import("../../services/sheetBridge/sheetBridgeTabReconstructor.js");
const {
  projectEmployeesToSalariesGrid,
  projectOutgoingItemsToGrid,
  projectBudgetItemsToGrid,
} = await import("../../services/relationalInputsService.js");
const { isCellAllowedForOutboundBridgeWrite } = await import("../../services/clientSheetBridgeService.js");
const { computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { MONTHLY_48_COLS, SALARIES_SUBCOL_KEYS } = await import("../../services/phase8BridgeLayoutService.js");
const { SYSTEM_VERSION } = await import("../../config/version.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

describe("Cat65 — Phase 11 Forensic Audit Wave 3 (Backup, Setup, Tools & Sheet Bridge)", () => {
  it("W3.1: Backup includes pulse_scenarios & bridge_fy_start_date; Tenant Rename includes ai_usage_logs & salaries cache", () => {
    const tblNames = new Set(RELATIONAL_BACKUP_TABLES.map((t) => t.table));
    assert.ok(tblNames.has("pulse_scenarios"));

    const backupSrc = fs.readFileSync(path.join(REPO_ROOT, "services/supabaseBackupService.js"), "utf8");
    assert.ok(backupSrc.includes('"sheet_fy_start_date"'));
    assert.ok(backupSrc.includes('"pulse_master_sync_configs"'));
    assert.ok(backupSrc.includes("hasMatchingClientId"));
    assert.ok(backupSrc.includes("recalculateClientPureRelational"));

    const renameSrc = fs.readFileSync(path.join(REPO_ROOT, "services/tenantRenameService.js"), "utf8");
    assert.ok(renameSrc.includes('"ai_usage_logs"'));
    assert.ok(renameSrc.includes("salaries_data:${clientRow.id}"));
  });

  it("W3.2: VAT skeleton seeding, connector config arg order, setup bindings & unpinned employee identity", () => {
    const engineSrc = readModuleFamilySource(REPO_ROOT, "services/calcEngine/pureRelationalCalcEngine.js");
    assert.ok(engineSrc.includes("const skeletonVatRows = buildCanonicalVatSkeletonRows("));

    const taxSrc = fs.readFileSync(path.join(REPO_ROOT, "services/taxSetupService.js"), "utf8");
    assert.ok(taxSrc.includes("fy_months_by_index:"));

    const adminSrc = fs.readFileSync(path.join(REPO_ROOT, "services/masterEngineAdminService.js"), "utf8");
    assert.ok(adminSrc.includes("loadTenantConnectorConfig(ctx.clientId, { supabase })"));
    assert.ok(adminSrc.includes("patchTenantConnectorConfig(ctx, { script_properties: spMap }, { supabase })"));

    const useToolsSrc = fs.readFileSync(path.join(REPO_ROOT, "hooks/useTools.js"), "utf8");
    const toolsViewSrc = readModuleFamilySource(REPO_ROOT, "components/ToolsView.jsx");
    const nonAdminAlertsSrc = fs.readFileSync(path.join(REPO_ROOT, "components/NonAdminAlertListView.jsx"), "utf8");
    const importToolsSrc = fs.readFileSync(path.join(REPO_ROOT, "services/importTools.js"), "utf8");
    assert.ok(useToolsSrc.includes("e?.employeeUuid || e?.sheetRow"));
    assert.ok(toolsViewSrc.includes("emp.employeeUuid || emp.sheetRow"));
    assert.ok(nonAdminAlertsSrc.includes("m.employeeUuid || alert.employeeUuid"));
    assert.ok(importToolsSrc.includes("monthKey: targetMonthKey"));
  });

  it("W3.3: strictYmWindow skips stale row-0 headers, clears stale rows 299/303/304, & places unpinned entities", () => {
    const bridgeCal = computeFyCalendar("2026-04-01", { fyCount: 3 });
    const colToYm = new Map();
    const ymToCol = new Map();
    for (let i = 0; i < 36; i++) {
      const c = MONTHLY_48_COLS[i];
      const ym = bridgeCal.months[i].ym;
      colToYm.set(c, ym);
      ymToCol.set(ym, c);
    }
    const salColToKey = new Map();
    const salKeyToCol = new Map();
    for (let i = 0; i < 36; i++) {
      const c = 11 + i * 7;
      const ym = bridgeCal.months[i].ym;
      for (let sub = 0; sub < 7; sub++) {
        const k = `${ym}:${SALARIES_SUBCOL_KEYS[sub]}`;
        salColToKey.set(c + sub, k);
        salKeyToCol.set(k, c + sub);
      }
    }
    const ymLookupsOverride = {
      Outgoings: { colToYm, ymToCol },
      Budget: { colToYm, ymToCol },
      NBtoFind: { colToYm, ymToCol },
      Salaries: { colToKey: salColToKey, keyToCol: salKeyToCol },
    };

    const bundle = {
      stage3SchemaStatus: { periodActualsReady: true },
      rollups: {
        _outgoingsRollups: {
          rowCount: 306,
          rows: {
            0: { 6: "Apr 25" },
            299: { 6: '[{"id":"stale"}]' },
            303: { 6: 999 },
            304: { 6: 888 },
          },
        },
      },
      vatPeriodActuals: [{ period_ym: "2026-04", cash_vat_actual: null, accrual_vat_actual: null, is_reconciled: true }],
      outgoingPeriodTransactions: [],
      outgoingItems: [
        {
          id: "dep-unpinned",
          section: "expense",
          sheet_row_num: null,
          name: "Depreciation expense",
          vat_applicable: "No",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: 0,
          monthly_amounts: { 6: 9999 },
          monthly_ym_amounts: { "2026-04": 120 },
        },
        {
          id: "exp-unpinned",
          section: "expense",
          sheet_row_num: null,
          name: "Cloud Tools",
          vat_applicable: "Yes",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: 0,
          monthly_ym_amounts: { "2026-04": 350 },
        },
      ],
      employees: [
        {
          id: "emp-unpinned",
          sheet_row_num: null,
          employee_name: "Taylor Unpinned",
          role_title: "Engineer",
          fte_salary: 60000,
          fte: 1,
          monthly_ym_overrides: { "2026-04:salary": 5000 },
        },
      ],
      budgetItems: [
        {
          id: "bud-dc-unpinned",
          section: "direct_costs",
          sheet_row_num: null,
          name: "Hosting DC",
          monthly_ym_values: { "2026-04": 700 },
        },
      ],
    };

    const reconOut = reconstructBridgeInputsTabFromBundle(bundle, "Outgoings", {
      ymLookupsOverride,
      strictYmWindow: true,
    });
    assert.notEqual(reconOut.valuesGrid[0]?.[6], "Apr 25");
    assert.equal(reconOut.valuesGrid[299]?.[6], "[]");
    assert.equal(reconOut.valuesGrid[303]?.[6] ?? "", "");
    assert.equal(reconOut.valuesGrid[304]?.[6] ?? "", "");
    assert.equal(reconOut.valuesGrid[223]?.[0], "Depreciation expense");
    assert.equal(reconOut.valuesGrid[223]?.[6], 120);
    assert.equal(reconOut.valuesGrid[125]?.[0], "Cloud Tools");
    assert.equal(reconOut.valuesGrid[125]?.[6], 350);

    const projSal = projectEmployeesToSalariesGrid({
      employees: bundle.employees,
      ymLookups: ymLookupsOverride,
      strictYmWindow: true,
    });
    assert.equal(projSal.valuesGrid[3]?.[0], "Taylor Unpinned");
    assert.equal(projSal.valuesGrid[3]?.[11], 5000);

    const projOut = projectOutgoingItemsToGrid({
      items: bundle.outgoingItems,
      ymLookups: ymLookupsOverride,
      strictYmWindow: true,
    });
    assert.equal(projOut.placedRowByItemId.get("dep-unpinned"), 224);
    assert.equal(projOut.placedRowByItemId.get("exp-unpinned"), 126);

    const projBud = projectBudgetItemsToGrid({
      items: bundle.budgetItems,
      ymLookups: ymLookupsOverride,
      strictYmWindow: true,
    });
    assert.equal(projBud.placedRowByItemId.get("bud-dc-unpinned"), 13);
    assert.equal(projBud.valuesGrid[12]?.[6], 700);
  });

  it("W3.3: Inbound Budget bounds, Rule-13 redaction, triage rowKey handling & SYSTEM_VERSION bump", () => {
    assert.equal(isCellAllowedForOutboundBridgeWrite("Budget", 20, 6, "", 100), true);
    assert.equal(isCellAllowedForOutboundBridgeWrite("Budget", 117, 6, "", 100), true);
    assert.equal(isCellAllowedForOutboundBridgeWrite("Budget", 142, 6, "", 100), true);

    const budgetApiSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/pma/budget.js"), "utf8");
    assert.ok(budgetApiSrc.includes("canViewSalariesAndDividends(sessionUser)"));
    assert.ok(budgetApiSrc.includes("sanitizeSpreadsheetTerms(out.message)"));

    const budgetSvcSrc = fs.readFileSync(path.join(REPO_ROOT, "services/budgetPmaService.js"), "utf8");
    assert.ok(budgetSvcSrc.includes("upd?.budgetItemUuid ? byId.get("));

    const triageSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/triage.js"), "utf8");
    assert.ok(triageSrc.includes("delete copy.cellRef;"));
    assert.ok(triageSrc.includes('"get_refresh_status"'));

    const wbSrc = readModuleFamilySource(REPO_ROOT, "components/CashflowWorkbenchView.jsx");
    assert.ok(wbSrc.includes("salariesRowObj?.targetAdjustmentRowKey"));

    assert.ok(parseFloat(SYSTEM_VERSION) >= 2.637, `Expected SYSTEM_VERSION >= 2.637, got ${SYSTEM_VERSION}`);
  });
});
