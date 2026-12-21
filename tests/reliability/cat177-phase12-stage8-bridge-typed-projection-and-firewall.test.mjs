import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  STAGE7D_PURE_CORE_NO_SHEETS_FILES,
  PHASE12_STAGE8_PORTAL_LAZY_SHEETS_ROUTES,
  scanStage7dCoreSheetsFirewall,
  scanPhase12Stage8PortalFirewall,
  runStaticStageGuards,
} = await import("../../scripts/check-stage-static-guards.mjs");
const { reconstructBridgeInputsTabFromBundle } = await import(
  "../../services/sheetBridge/sheetBridgeTabReconstructor.js"
);
const { auditPhase12Stage8FirewallAndBridgeHealth } = await import(
  "../../services/systemHealthWatchdog.js"
);

const appRoot = path.resolve(process.cwd());

const STAGE8_NEW_PURE_SERVICES = [
  "services/portalInvoicesService.js",
  "services/portalDirectCostsService.js",
  "services/portalScenariosService.js",
  "services/ignoredAccountingItemsService.js",
  "services/outgoingFyVisibilityService.js",
  "services/contractorCategoriesService.js",
  "services/customerPaymentStatsService.js",
  "services/pulseLogger.js",
  "services/relationalAlertsIdentityService.js",
  "services/relationalAlertsService.js",
  "services/proactiveEntityChecks.js",
  "services/weeklyCashflowEngine.js",
  "services/employeeBonusesService.js",
  "services/yeJournalTreatmentsService.js",
];

test("Cat177.1: SYSTEM_VERSION >= 2.995, proactiveEntityChecks decoupled from sheetsClient, and 14 pure services locked into Stage 7D firewall", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.995, `Expected SYSTEM_VERSION >= 2.995, got ${SYSTEM_VERSION}`);

  const proSrc = fs.readFileSync(path.join(appRoot, "services/proactiveEntityChecks.js"), "utf8");
  assert.match(proSrc, /from\s+["']\.\/sheetUtils\.js["']/);
  assert.equal(/sheetsClient|googleapis/.test(proSrc), false);

  for (const rel of STAGE8_NEW_PURE_SERVICES) {
    assert.ok(
      STAGE7D_PURE_CORE_NO_SHEETS_FILES.includes(rel),
      `Expected ${rel} in STAGE7D_PURE_CORE_NO_SHEETS_FILES`
    );
  }
  assert.deepEqual(scanStage7dCoreSheetsFirewall(appRoot), []);
});

test("Cat177.2: scanPhase12Stage8PortalFirewall passes on repo and flags eager getSheetsClient / 2D reconstructors / direct values calls", () => {
  assert.deepEqual(scanPhase12Stage8PortalFirewall(appRoot), []);
  assert.equal(PHASE12_STAGE8_PORTAL_LAZY_SHEETS_ROUTES.length, 8);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "phase12-stage8-firewall-"));
  try {
    const writeTmp = (rel, content) => {
      const full = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    };

    // Flagged: eager getSheetsClient without isSupabaseControlPlaneActive
    writeTmp(
      "pages/api/portal/invoices.js",
      'import { getSheetsClient } from "../../../services/sheetsClient.js";\nexport default async function h(){ const s = await getSheetsClient(); return s; }\n'
    );
    // Flagged: forbidden 2D reconstructor
    writeTmp(
      "pages/api/portal/direct-costs.js",
      'const out = reconstructRelationalTabFromBundle(bundle, "Outgoings");\n'
    );
    // Flagged: direct spreadsheets.values call
    writeTmp(
      "pages/api/portal/ignored-items.js",
      "const r = await sheets.spreadsheets.values.get({ spreadsheetId: 'x', range: 'A1' });\n"
    );
    // Clean: lazy getSheetsClient guarded by isSupabaseControlPlaneActive
    writeTmp(
      "pages/api/portal/scenarios.js",
      'import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";\nexport default async function h(){ if (!(await isSupabaseControlPlaneActive())) { return await getSheetsClient(); } }\n'
    );
    // Out-of-scope permanent live Sheet Bridge & allowlisted external BtB integration -> never flagged
    writeTmp(
      "services/clientSheetBridgeService.js",
      "const s = await getSheetsClient();\nconst r = await s.spreadsheets.values.get({});\n"
    );
    writeTmp(
      "services/btbTasksService.js",
      "const s = await getSheetsClient();\nconst r = await s.spreadsheets.values.get({});\n"
    );

    const violations = scanPhase12Stage8PortalFirewall(tmpRoot);
    assert.deepEqual(
      violations.map((v) => v.file).sort(),
      [
        "pages/api/portal/direct-costs.js",
        "pages/api/portal/ignored-items.js",
        "pages/api/portal/invoices.js",
      ]
    );
    assert.ok(violations.every((v) => v.rule === "PHASE12_PORTAL_EAGER_SHEETS_OR_2D_RECONSTRUCTOR"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const fullStatic = runStaticStageGuards();
  assert.equal(fullStatic.violations.length, 0);
});

test("Cat177.3: Rule 17 Sheet Bridge reconstructor projects typed Salaries, Outgoings & Budget fields even when raw_scalars is empty", () => {
  const bundle = {
    rollups: {
      _salariesRollups: { rows: { "0": { "11": "2025-04-01", "18": "2025-05-01" } } },
      _outgoingsRollups: { rows: { "0": { "6": "2025-04-01", "7": "2025-05-01" } } },
      _budgetRollups: { rows: { "0": { "6": "2025-04-01", "7": "2025-05-01" } } },
    },
    employees: [
      {
        id: makeSyntheticUuid(17701),
        sheet_row_num: 4,
        sort_order: 1,
        employee_name: "Alice Typed",
        role_title: "Lead Engineer",
        fte_salary: 65000,
        fte: 1,
        raw_scalars: {},
        monthly_overrides: {},
        monthly_ym_overrides: { "2025-04:salary": 5500 },
        monthly_forecasts: {},
        monthly_ym_forecasts: {},
        monthly_effective: {},
        monthly_ym_effective: {},
        custom_formulas: {},
        cell_notes: {},
      },
    ],
    outgoingItems: [
      {
        id: makeSyntheticUuid(17702),
        sheet_row_num: 126,
        section: "expense",
        name: "Typed Software Vendor",
        vat_applicable: "Yes",
        invoice_timing: "Monthly",
        payment_timing: "Same month",
        delivery_pct: 0,
        raw_scalars: {},
        monthly_amounts: {},
        monthly_ym_amounts: { "2025-04": 420 },
        fy_totals: {},
        custom_formulas: {},
        cell_notes: {},
      },
    ],
    budgetItems: [
      {
        id: makeSyntheticUuid(17703),
        sheet_row_num: 150,
        section: "expense",
        name: "Typed Budget Line",
        raw_scalars: {},
        monthly_values: {},
        monthly_ym_values: { "2025-05": 880 },
        fy_totals: {},
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
      },
    ],
  };

  const salRes = reconstructBridgeInputsTabFromBundle(bundle, "Salaries", { strictYmWindow: true });
  assert.equal(salRes.valuesGrid[3]?.[0], "Alice Typed");
  assert.equal(salRes.valuesGrid[3]?.[2], 65000);
  assert.equal(salRes.valuesGrid[3]?.[11], 5500);

  const outRes = reconstructBridgeInputsTabFromBundle(bundle, "Outgoings", { strictYmWindow: true });
  assert.equal(outRes.valuesGrid[125]?.[0], "Typed Software Vendor");
  assert.equal(outRes.valuesGrid[125]?.[1], "Yes");
  assert.equal(outRes.valuesGrid[125]?.[6], 420);

  const budRes = reconstructBridgeInputsTabFromBundle(bundle, "Budget", { strictYmWindow: true });
  assert.equal(budRes.valuesGrid[149]?.[0], "Typed Budget Line");
  assert.equal(budRes.valuesGrid[149]?.[7], 880);
});

test("Cat177.4: auditPhase12Stage8FirewallAndBridgeHealth handles healthy, transient, stale (>24h) and non-transient bridge errors", async () => {
  const nowMs = Date.parse("2026-12-21T01:00:00Z");
  const mockRows = [
    {
      id: makeSyntheticUuid(17710),
      client_name: "Healthy Bridged Co",
      status: "live",
      client_sheet_id: "1AbCDefGhI_JkLmNoPqR1234567890",
      metadata: {
        sheet_bridge_mode: "live",
        sheet_bridge_state: { lastSuccessAt: "2026-12-21T00:30:00Z", lastError: "" },
      },
    },
    {
      id: makeSyntheticUuid(17711),
      client_name: "Pure Supabase Co",
      status: "live",
      client_sheet_id: "sb-client-pure-supabase-co",
      metadata: { sheet_bridge_mode: "off" },
    },
    {
      id: makeSyntheticUuid(17712),
      client_name: "Transient Timeout Co",
      status: "live",
      client_sheet_id: "1AbCDefGhI_JkLmNoPqR1234567891",
      metadata: {
        sheet_bridge_mode: "live",
        sheet_bridge_state: {
          lastSuccessAt: "2026-12-21T00:40:00Z",
          lastError: "ETIMEDOUT connecting to sheets.googleapis.com",
        },
      },
    },
    {
      id: makeSyntheticUuid(17713),
      client_name: "Stale Bridge Co",
      status: "live",
      client_sheet_id: "1AbCDefGhI_JkLmNoPqR1234567892",
      metadata: {
        sheet_bridge_mode: "live",
        sheet_bridge_state: { lastSuccessAt: "2026-12-19T00:00:00Z", lastError: "" },
      },
    },
    {
      id: makeSyntheticUuid(17714),
      client_name: "Broken Bridge Co",
      status: "live",
      client_sheet_id: "1AbCDefGhI_JkLmNoPqR1234567893",
      metadata: {
        sheet_bridge_mode: "live",
        sheet_bridge_state: {
          lastSuccessAt: "2026-12-21T00:00:00Z",
          lastError: "Permission denied on target spreadsheet",
        },
      },
    },
  ];

  const makeSb = (rows) => ({
    from: () => ({
      select: () => ({
        order: async () => ({ data: rows, error: null }),
      }),
    }),
  });

  const healthyRes = await auditPhase12Stage8FirewallAndBridgeHealth({
    supabase: makeSb(mockRows.slice(0, 3)),
    nowMs,
  });
  assert.equal(healthyRes.ok, true);
  assert.equal(healthyRes.issues.length, 0);
  assert.equal(healthyRes.summary.liveBridgedClientsCount, 2);
  assert.equal(healthyRes.summary.pureSupabaseClientsCount, 1);
  assert.equal(healthyRes.summary.systemVersion, SYSTEM_VERSION);

  const fullRes = await auditPhase12Stage8FirewallAndBridgeHealth({
    supabase: makeSb(mockRows),
    nowMs,
  });
  assert.equal(fullRes.ok, false);
  assert.equal(fullRes.issues.length, 2);
  assert.equal(fullRes.summary.staleLiveBridgeCount, 1);
  assert.equal(fullRes.summary.nonTransientBridgeErrorCount, 1);
  assert.deepEqual(
    fullRes.issues.map((i) => i.clientName).sort(),
    ["Broken Bridge Co", "Stale Bridge Co"]
  );
});
