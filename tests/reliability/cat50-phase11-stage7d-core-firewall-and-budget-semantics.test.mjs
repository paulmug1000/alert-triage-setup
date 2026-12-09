import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";

const {
  STAGE7D_PURE_CORE_NO_SHEETS_DIRS,
  STAGE7D_PURE_CORE_NO_SHEETS_FILES,
  scanStage7dCoreSheetsFirewall,
  runStaticStageGuards,
} = await import("../../scripts/check-stage-static-guards.mjs");
const sheetUtils = await import("../../services/sheetUtils.js");
const sheetsClient = await import("../../services/sheetsClient.js");
const {
  deleteBudgetSalaryEmployee,
  applyPullLatestEmployees,
} = await import("../../services/budgetPmaService.js");
const { default: budgetApiHandler } = await import("../../pages/api/pma/budget.js");

const appRoot = path.resolve(process.cwd());

test("Cat50.1: scanStage7dCoreSheetsFirewall passes on repo and flags synthetic sheetsClient/googleapis imports", () => {
  const realViolations = scanStage7dCoreSheetsFirewall(appRoot);
  assert.deepEqual(realViolations, []);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stage7d-firewall-"));
  try {
    const writeTmp = (rel, content) => {
      const full = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    };

    // Flagged cases across core dirs & listed files
    writeTmp("pages/api/auth/bad.js", 'import { getSheetsClient } from "../../../services/sheetsClient.js";\n');
    writeTmp("services/calcEngine/badCalc.js", 'import { google } from "googleapis";\n');
    writeTmp("services/automators/badAuto.js", 'const sc = await import("../sheetsClient.js");\n');
    writeTmp("services/budgetPmaService.js", 'const { google } = require("googleapis");\n');

    // Clean core files (using sheetUtils + commented mentions ignored)
    writeTmp(
      "services/authService.js",
      [
        'import { extractSheetIdFromUrl } from "./sheetUtils.js";',
        '// import { getSheetsClient } from "./sheetsClient.js";',
        '/* from "googleapis" */',
        "export const ok = extractSheetIdFromUrl;",
      ].join("\n")
    );
    // Out-of-scope Sheet Bridge file -> not flagged by Stage 7D core firewall
    writeTmp("services/clientSheetBridgeService.js", 'import { getSheetsClient } from "./sheetsClient.js";\n');

    const syn = scanStage7dCoreSheetsFirewall(tmpRoot);
    const files = syn.map((v) => v.file).sort();
    assert.deepEqual(files, [
      "pages/api/auth/bad.js",
      "services/automators/badAuto.js",
      "services/budgetPmaService.js",
      "services/calcEngine/badCalc.js",
    ]);
    assert.equal(
      syn.every((v) => v.rule === "STAGE7D_CORE_NO_SHEETS_CLIENT"),
      true
    );
    assert.equal(STAGE7D_PURE_CORE_NO_SHEETS_DIRS.includes("services/calcEngine"), true);
    assert.equal(STAGE7D_PURE_CORE_NO_SHEETS_FILES.includes("services/budgetPmaService.js"), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const fullStatic = runStaticStageGuards();
  assert.equal(fullStatic.violations.length, 0);
});

test("Cat50.2: services/sheetUtils.js provides pure zero-googleapis helpers matching sheetsClient re-exports", () => {
  assert.equal(sheetsClient.extractSheetIdFromUrl, sheetUtils.extractSheetIdFromUrl);
  assert.equal(sheetsClient.colLetterToNum, sheetUtils.colLetterToNum);
  assert.equal(sheetsClient.colIndexToLetter, sheetUtils.colIndexToLetter);

  assert.equal(
    sheetUtils.extractSheetIdFromUrl("https://docs.google.com/spreadsheets/d/1AbCDefGhI_JkLmNoPqR/edit#gid=0"),
    "1AbCDefGhI_JkLmNoPqR"
  );
  assert.equal(sheetUtils.colLetterToNum("A"), 1);
  assert.equal(sheetUtils.colLetterToNum("AA"), 27);
  assert.equal(sheetUtils.colIndexToLetter(1), "A");
  assert.equal(sheetUtils.colIndexToLetter(27), "AA");
  assert.equal(sheetUtils.colIndexToLetter(50), "AX");

  const src = fs.readFileSync(path.join(appRoot, "services", "sheetUtils.js"), "utf8");
  assert.equal(/googleapis|sheetsClient/.test(src), false);
});

test("Cat50.3: deleteBudgetSalaryEmployee & applyPullLatestEmployees support budgetItemUuid & unpinned rows while rejecting non-salary UUIDs", async () => {
  const clientId = makeSyntheticUuid(50301);
  const clientName = "Budget UUID Tenant";
  const unpinnedSalUuid = makeSyntheticUuid(50302);
  const pinnedSalUuid = makeSyntheticUuid(50303);
  const expenseItemUuid = makeSyntheticUuid(50304);

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sb-client-b503",
          masterSheetId: "sb-master-b503",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      client_setup_state: [{ client_name: clientName, setup_status: "completed" }],
      tenant_key_info: [
        {
          client_id: clientId,
          fy_start_date: 45748, // 2025-04-01
          currency_symbol: "£",
          vat_rate: 0.2,
          direct_costs_mode: "Contractors",
          revenue_or_income_mode: "Revenue",
          employers_ni_pct: 0.138,
          pension_pct: 0.03,
        },
      ],
      pulse_budget_items: [
        {
          id: unpinnedSalUuid,
          client_id: clientId,
          client_name: clientName,
          section: "salary",
          sort_order: 60,
          sheet_row_num: null,
          name: "Unpinned Leaver",
          equiv_salary: 45000,
          start_date: "01-Apr-25",
          end_date: "",
          delivery_pct: 0.5,
        },
        {
          id: pinnedSalUuid,
          client_id: clientId,
          client_name: clientName,
          section: "salary",
          sort_order: 58,
          sheet_row_num: 58,
          name: "Pinned Pull Remove",
          equiv_salary: 52000,
          start_date: "01-Apr-25",
          end_date: "",
          delivery_pct: 1,
        },
        {
          id: expenseItemUuid,
          client_id: clientId,
          client_name: clientName,
          section: "expense",
          sort_order: 150,
          sheet_row_num: 150,
          name: "Software",
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(50305),
          client_id: clientId,
          client_name: clientName,
          budget_rollups: {
            salaryIncreaseRules: [
              { id: "r1", scope: "employee", employeeId: unpinnedSalUuid, value: 5 },
              {
                id: "r2",
                scope: "all",
                value: 3,
                excludedEmployeeIds: [unpinnedSalUuid, "keep-other-id"],
                excludedSheetRows: [58],
              },
            ],
          },
        },
      ],
      pulse_employees: [],
      pulse_outgoing_items: [],
      pulse_financial_statements: [],
      pulse_cashflow_lines: [],
      pulse_vat_schedules: [],
      pulse_year0_lines: [],
    },
  });

  // 1. Refuse deleting a non-salary UUID even when supplied to deleteBudgetSalaryEmployee
  await assert.rejects(
    () =>
      deleteBudgetSalaryEmployee({
        clientName,
        clientSheetId: "sb-client-b503",
        masterSheetId: "sb-master-b503",
        budgetItemUuid: expenseItemUuid,
      }),
    /Employee entry could not be found in budget/
  );

  // 2. Delete an unpinned (sheet_row_num = null) salary item strictly by budgetItemUuid
  const delRes = await deleteBudgetSalaryEmployee({
    clientName,
    clientSheetId: "sb-client-b503",
    masterSheetId: "sb-master-b503",
    budgetItemUuid: unpinnedSalUuid,
    userEmail: "admin@gothrive.uk",
  });
  assert.equal(delRes.success, true);
  assert.equal(delRes.deletedName, "Unpinned Leaver");

  let remainingBudget = supabase.__getRows("pulse_budget_items");
  assert.equal(remainingBudget.some((r) => r.id === unpinnedSalUuid), false);
  assert.equal(remainingBudget.some((r) => r.id === expenseItemUuid), true);

  // Verify salaryIncreaseRules cleaned up target employeeId from both individual and excludedEmployeeIds
  const nbAfterDel = supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbAfterDel.budget_rollups.salaryIncreaseRules.length, 1);
  assert.deepEqual(nbAfterDel.budget_rollups.salaryIncreaseRules[0].excludedEmployeeIds, ["keep-other-id"]);

  // 3. Remove pinned salary row via applyPullLatestEmployees using removeBudgetItemUuids only
  const applyRes = await applyPullLatestEmployees({
    clientName,
    clientSheetId: "sb-client-b503",
    masterSheetId: "sb-master-b503",
    removeBudgetItemUuids: [pinnedSalUuid, expenseItemUuid], // expenseItemUuid must be ignored because section !== 'salary'
    userEmail: "admin@gothrive.uk",
  });
  assert.equal(applyRes.success, true);
  remainingBudget = supabase.__getRows("pulse_budget_items");
  assert.equal(remainingBudget.some((r) => r.id === pinnedSalUuid), false);
  assert.equal(remainingBudget.some((r) => r.id === expenseItemUuid), true);
});

test("Cat50.4: /api/pma/budget Senior (Restricted) guard blocks semantic section, metricKey & DB budgetItemUuid mutations without sheetRow", async () => {
  const clientId = makeSyntheticUuid(50401);
  const clientName = "Budget RBAC Tenant";
  const salUuid = makeSyntheticUuid(50402);
  const expUuid = makeSyntheticUuid(50403);

  resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: "sb-client-b504",
          masterSheetId: "sb-master-b504",
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      client_setup_state: [{ client_name: clientName, setup_status: "completed" }],
      pulse_budget_items: [
        { id: salUuid, client_id: clientId, section: "salary", name: "Confidential Staff" },
        { id: expUuid, client_id: clientId, section: "expense", name: "Travel" },
      ],
    },
  });

  const seniorUser = {
    email: "senior@gothrive.uk",
    role: "Senior (Restricted)",
    isAdmin: false,
    assignedClients: [clientName],
  };

  for (const [label, body] of [
    ["section: salary", { action: "save_batch", clientId, clientName, updates: [{ section: "salary", periodYm: "2025-04", value: 100 }] }],
    ["section: dividend", { action: "save_batch", clientId, clientName, cellNotes: [{ section: "dividend", periodYm: "2025-04", note: "test" }] }],
    ["metricKey: staff_costs_delivery", { action: "save_batch", clientId, clientName, updates: [{ metricKey: "staff_costs_delivery", value: 500 }] }],
    ["DB budgetItemUuid in salary section", { action: "save_batch", clientId, clientName, updates: [{ budgetItemUuid: salUuid, value: 999 }] }],
  ]) {
    const { req, res } = createMockReqRes({ method: "POST", body, sessionUser: seniorUser });
    await budgetApiHandler(req, res);
    assert.equal(res.statusCode, 403, `Expected 403 for Senior save_batch with ${label}`);
    assert.match(String(res.body?.error || ""), /Forbidden/);
  }
});

test("Cat50.5: Hot-path auth, vault, connection notifier, permissions, portal, accounting pull & PMA budget/expenses contain zero getSheetsClient calls", () => {
  const cleanFiles = [
    "services/authService.js",
    "services/vaultService.js",
    "services/connectionNotifier.js",
    "services/userPermissions.js",
    "services/portalDataService.js",
    "services/nativeAccountingPullService.js",
    "pages/api/pma/budget.js",
    "pages/api/pma/expenses.js",
  ];
  for (const rel of cleanFiles) {
    const src = fs.readFileSync(path.join(appRoot, rel), "utf8");
    assert.equal(/\bgetSheetsClient\b/.test(src), false, `Expected zero getSheetsClient references in ${rel}`);
  }
});
