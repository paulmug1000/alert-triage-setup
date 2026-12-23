import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness, createMockReqRes } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const {
  sanitizeFyVisibilityMap,
  extractOutgoingFyVisibility,
  applyFyVisibilityPatch,
  isOutgoingPinnedInFy,
  normalizeOutgoingMatchName,
  evaluatePmaExpenseFyRelevance,
  resolvePmaOutgoingsOverlappedFys,
  evaluatePmaContractorWindowRelevance,
  doesContractorMatchInboxBills,
  evaluatePortalOutgoingFyRelevance,
} = await import("../../utils/outgoingFyVisibilityHelpers.js");

const {
  buildOutgoingFyVisibilityDbColumns,
  setOutgoingItemsFyVisibilityDirect,
} = await import("../../services/outgoingFyVisibilityService.js");
const { invalidateOutgoingFyVisibilitySchemaStatusCache } = await import(
  "../../services/outgoingFyVisibilitySchemaStatus.js"
);
const {
  createOutgoingsVendorDirect,
  createOutgoingExpenseCategoryDirect,
} = await import("../../services/relationalWorkspaceInputsService.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");

const { default: portalOutgoingFyVisHandler } = await import("../../pages/api/portal/outgoing-fy-visibility.js");
const { default: portalAddOutgoingRowHandler } = await import("../../pages/api/portal/add-outgoing-row.js");
const { default: pmaExpensesHandler } = await import("../../pages/api/pma/expenses.js");

function makeTestTenant({
  clientIdNum = 12101,
  clientName = "Cat121 Relevance Ltd",
  outgoingItems = [],
} = {}) {
  const clientId = makeSyntheticUuid(clientIdNum);
  const masterSheetId = `sb-master-${clientIdNum}`;
  const clientSheetId = `sb-client-${clientIdNum}`;
  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { sheet_bridge_mode: "off" },
        }),
      ],
      users: [
        { email: "admin@thrive.co.uk", role: "Admin", status: "Active", assigned_clients: "*" },
        { email: "senior@client.co.uk", role: "Senior (Restricted)", status: "Active", assigned_clients: clientName },
        { email: "otp@client.co.uk", role: "Client", status: "Active", assigned_clients: clientName },
      ],
      client_setup_state: [{ client_name: clientName, setup_status: "completed", portal_status: "live" }],
      tenant_key_info: [
        {
          client_id: clientId,
          fy_start_date: 45748, // 2025-04-01
          currency_symbol: "£",
          vat_rate: 0.2,
          revenue_or_income_mode: "Revenue",
          direct_costs_mode: "Contractors",
          use_gross_profit_method: "Yes",
        },
      ],
      pulse_outgoing_items: outgoingItems.map((it) => ({ client_id: clientId, ...it })),
    },
  });
  invalidateSheetContextCache();
  invalidateOutgoingFyVisibilitySchemaStatusCache();
  return { supabase, clientId, clientName, masterSheetId, clientSheetId };
}

test("Cat121-1: Pure helpers enforce hard financial rule, £0 default hiding, prototype safety, and 7-month window math", () => {
  // Prototype pollution and malformed FY keys rejected
  const cleanMap = sanitizeFyVisibilityMap({
    "2025-04": "pinned",
    "2026-04": "hidden",
    __proto__: "pinned",
    constructor: "pinned",
    prototype: "pinned",
    "2025-4": "pinned",
    "2025-04": "PINNED",
  });
  assert.deepEqual(cleanMap, { "2025-04": "pinned", "2026-04": "hidden" });

  const patched = applyFyVisibilityPatch({ "2025-04": "hidden" }, ["2025-04", "__proto__", "2027-04"], "pinned");
  assert.deepEqual(patched, { "2025-04": "pinned", "2027-04": "pinned" });
  assert.equal(isOutgoingPinnedInFy({ fyVisibility: { "2025-04": "pinned" } }, "__proto__"), false);

  // PMA Expenses: £0 row hidden by default unless pinned; system £0 row non-pinnable
  const fyCfg = {
    id: "fy2",
    fyStartYm: "2026-04",
    monthCols: [{ isoMonth: "2026-04", colLetter: "G" }],
  };
  const zeroExp = {
    category: "Travel",
    isSystemRow: false,
    fyData: { fy2: { months: [{ value: "£0", note: "" }], total: "£0" } },
    fyVisibility: {},
  };
  const relZero = evaluatePmaExpenseFyRelevance(zeroExp, fyCfg);
  assert.equal(relZero.isRelevant, false);
  assert.equal(relZero.canPin, true);
  assert.equal(relZero.canHide, false);

  const zeroSys = {
    category: "Recharged expenses (forecast)",
    isSystemRow: true,
    fyData: { fy2: { months: [{ value: "£0", note: "" }], total: "£0" } },
  };
  const relSys = evaluatePmaExpenseFyRelevance(zeroSys, fyCfg);
  assert.equal(relSys.isRelevant, false);
  assert.equal(relSys.canPin, false);
  assert.equal(relSys.canHide, false);

  // Hard financial rule overrides explicit "hidden" on non-zero/formula/note/txn-match
  const formulaExp = {
    category: "Software",
    fyData: { fy2: { months: [{ value: "=100+200", note: "" }], total: "£300" } },
    fyVisibility: { "2026-04": "hidden" },
  };
  assert.equal(evaluatePmaExpenseFyRelevance(formulaExp, fyCfg).isRelevant, true);
  assert.equal(evaluatePmaExpenseFyRelevance(formulaExp, fyCfg).canHide, false);

  const noteOnlyExp = {
    category: "Training",
    fyData: { fy2: { months: [{ value: "£0", note: "Wait for Q2" }], total: "£0" } },
    fyVisibility: { "2026-04": "hidden" },
  };
  assert.equal(evaluatePmaExpenseFyRelevance(noteOnlyExp, fyCfg).isRelevant, true);

  const txnMatchedExp = {
    category: "6201 - Marketing",
    fyData: { fy2: { months: [{ value: "£0", note: "" }], total: "£0" } },
  };
  assert.equal(
    evaluatePmaExpenseFyRelevance(txnMatchedExp, fyCfg, {
      txnCategorySetForFy: new Set(["marketing"]),
    }).isRelevant,
    true
  );

  // 7-month sliding window spanning FY boundary (Jan-26..Jul-26 overlaps 2025-04 & 2026-04)
  const allMonths = [];
  for (let yr = 2025; yr < 2027; yr++) {
    for (let m = 0; m < 12; m++) {
      const dt = new Date(Date.UTC(yr, 3 + m, 1));
      allMonths.push({
        colLetter: `C${allMonths.length}`,
        isoMonth: `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`,
      });
    }
  }
  const visible7 = allMonths.slice(9, 16); // Jan-26..Jul-26
  const winInfo = resolvePmaOutgoingsOverlappedFys(allMonths, visible7, new Date(Date.UTC(2026, 1, 15)));
  assert.deepEqual(winInfo.overlappedFyStartYms, ["2025-04", "2026-04"]);
  assert.equal(winInfo.primaryFyStartYm, "2025-04");

  const dormantVendor = { name: "Acme Creative Studio", cells: {}, fyVisibility: {} };
  assert.equal(evaluatePmaContractorWindowRelevance(dormantVendor, winInfo.overlappedBands).isRelevant, false);
  assert.equal(
    doesContractorMatchInboxBills(dormantVendor, [{ vendor: "Acme Creative", description: "Design retainer" }]),
    true
  );

  // Portal evaluation obeys blocks and notes
  const portalDormant = {
    name: "Old Vendor",
    allocations: { 2: new Array(12).fill("£0") },
    totals: { 2: 0 },
    monthlyBlocks: { 2: Array.from({ length: 12 }, () => []) },
    fyVisibility: {},
  };
  assert.equal(
    evaluatePortalOutgoingFyRelevance(portalDormant, {
      category: "contractors",
      selectedYear: 2,
      fyStartYm: "2026-04",
    }).isRelevant,
    false
  );
  assert.equal(
    evaluatePortalOutgoingFyRelevance(
      { ...portalDormant, monthlyBlocks: { 2: [[{ appId: "PLACE-1", amount: 500 }]] } },
      { category: "contractors", selectedYear: 2, fyStartYm: "2026-04" }
    ).isRelevant,
    true
  );
});

test("Cat121-2: Pre-DDL & post-DDL persistence, Sheet Bridge preservation, and duplicate-free reuse pinning", async () => {
  const vendorUuid = makeSyntheticUuid(12110);
  const expUuid = makeSyntheticUuid(12111);
  const salCatUuid = makeSyntheticUuid(12112);

  const { supabase, clientId, clientName, clientSheetId } = makeTestTenant({
    outgoingItems: [
      {
        id: vendorUuid,
        section: "contractor",
        sheet_row_num: 13,
        name: "Acme Design Ltd",
        vat_flag: "Yes",
        inv_timing: "Next",
        pay_timing: "Next",
        delivery_pct: "100%",
        row_type: "item",
        fy_visibility: {},
        raw_scalars: {},
      },
      {
        id: expUuid,
        section: "expense",
        sheet_row_num: 126,
        name: "Software Subscriptions",
        vat_flag: "Yes",
        inv_timing: "Curr",
        pay_timing: "Curr",
        delivery_pct: "0%",
        row_type: "item",
        fy_visibility: {},
        raw_scalars: {},
      },
      {
        id: salCatUuid,
        section: "expense",
        sheet_row_num: 127,
        name: "Directors Salaries",
        vat_flag: "No",
        delivery_pct: "0%",
        row_type: "item",
        fy_visibility: {},
        raw_scalars: {},
      },
    ],
  });

  // Post-DDL write updates both fy_visibility and raw_scalars._fyVisibility
  const res1 = await setOutgoingItemsFyVisibilityDirect({
    clientId,
    clientSheetId,
    clientName,
    fyStartYm: "2026-04",
    visibility: "pinned",
    items: [{ outgoingItemUuid: vendorUuid }],
  });
  assert.equal(res1.updatedCount, 1);
  assert.deepEqual(res1.items[0].fyVisibility, { "2026-04": "pinned" });

  const { data: rowAfterPost } = await supabase
    .from("pulse_outgoing_items")
    .select("fy_visibility, raw_scalars")
    .eq("id", vendorUuid)
    .single();
  assert.deepEqual(rowAfterPost.fy_visibility, { "2026-04": "pinned" });
  assert.deepEqual(rowAfterPost.raw_scalars._fyVisibility, { "2026-04": "pinned" });

  // Pre-DDL simulation: fallback cleanly to raw_scalars._fyVisibility when fy_visibility column missing (42703)
  invalidateOutgoingFyVisibilitySchemaStatusCache();
  const origFrom = supabase.from.bind(supabase);
  let blockedDdlOnce = false;
  supabase.from = (table) => {
    const q = origFrom(table);
    if (table === "pulse_outgoing_items") {
      const origSelect = q.select.bind(q);
      q.select = (cols, ...rest) => {
        if (String(cols || "").includes("fy_visibility")) {
          blockedDdlOnce = true;
          return {
            limit: async () => ({
              data: null,
              error: { code: "42703", message: "column pulse_outgoing_items.fy_visibility does not exist" },
            }),
          };
        }
        return origSelect(cols, ...rest);
      };
    }
    return q;
  };

  try {
    const preDdlRes = await setOutgoingItemsFyVisibilityDirect({
      clientId,
      clientSheetId,
      clientName,
      fyStartYm: "2027-04",
      visibility: "pinned",
      items: [{ outgoingItemUuid: expUuid }],
    });
    assert.equal(blockedDdlOnce, true);
    assert.deepEqual(preDdlRes.items[0].fyVisibility, { "2027-04": "pinned" });
  } finally {
    supabase.from = origFrom;
    invalidateOutgoingFyVisibilitySchemaStatusCache();
  }

  // Re-adding an existing contractor or expense by case-insensitive normalized name reuses + pins rather than duplicating
  const reuseVendor = await createOutgoingsVendorDirect({
    clientSheetId,
    clientName,
    vendorName: "  acme   design ltd ",
    fyStartYm: "2027-04",
  });
  assert.equal(reuseVendor.handled, true);
  assert.equal(reuseVendor.alreadyExisted, true);
  assert.equal(reuseVendor.outgoingItemUuid, vendorUuid);
  assert.equal(reuseVendor.vendor.fyVisibility["2027-04"], "pinned");

  const reuseExpense = await createOutgoingExpenseCategoryDirect({
    clientSheetId,
    clientName,
    category: "software   subscriptions",
    fyStartYm: "2028-04",
  });
  assert.equal(reuseExpense.handled, true);
  assert.equal(reuseExpense.alreadyExisted, true);
  assert.equal(reuseExpense.outgoingItemUuid, expUuid);
  assert.equal(reuseExpense.fyVisibility["2028-04"], "pinned");

  const { data: allRows } = await supabase
    .from("pulse_outgoing_items")
    .select("id")
    .eq("client_id", clientId);
  assert.equal(allRows.length, 3, "Must reuse existing rows rather than inserting duplicates");

  // Bridge inbound merge code must preserve raw_scalars._fyVisibility & fy_visibility
  const relInputsSrc = readRel("services/relationalInputsService.js");
  assert.ok(relInputsSrc.includes("_fyVisibility"), "relationalInputsService must preserve _fyVisibility across Sheet Bridge sync");
  assert.ok(relInputsSrc.includes("fy_visibility"), "relationalInputsService must preserve fy_visibility across Sheet Bridge sync");
  assert.deepEqual(
    buildOutgoingFyVisibilityDbColumns({ raw_scalars: { existing: 1 } }, { "2026-04": "pinned" }, true),
    {
      raw_scalars: { existing: 1, _fyVisibility: { "2026-04": "pinned" } },
      fy_visibility: { "2026-04": "pinned" },
    }
  );
  assert.equal(extractOutgoingFyVisibility({ raw_scalars: { _fyVisibility: { "2025-04": "hidden" } }, fyVisibility: { "2025-04": "pinned" } })["2025-04"], "pinned");
});

test("Cat121-3: API gateways enforce Rule 15 auth/origin/RO/Senior/batch-limit guards and return non-admin safe errors", async () => {
  const vendorUuid = makeSyntheticUuid(12120);
  const salaryExpUuid = makeSyntheticUuid(12121);
  const { clientId, clientName, clientSheetId } = makeTestTenant({
    clientIdNum: 12120,
    outgoingItems: [
      {
        id: vendorUuid,
        section: "contractor",
        sheet_row_num: 13,
        name: "Regular Vendor",
        row_type: "item",
        fy_visibility: {},
        raw_scalars: {},
      },
      {
        id: salaryExpUuid,
        section: "expense",
        sheet_row_num: 126,
        name: "Directors Salaries",
        row_type: "item",
        fy_visibility: {},
        raw_scalars: {},
      },
    ],
  });
  const token = wrapSheetId(clientSheetId);
  const adminUser = {
    email: "admin@thrive.co.uk",
    role: "Admin",
    isAdmin: true,
    assignedClients: "*",
    status: "Active",
    _liveVerifiedAt: Date.now(),
  };
  const seniorUser = {
    email: "senior@client.co.uk",
    role: "Senior (Restricted)",
    isAdmin: false,
    isSenior: true,
    assignedClients: [clientName],
    status: "Active",
    _liveVerifiedAt: Date.now(),
  };
  const readOnlyUser = {
    email: "otp@client.co.uk",
    role: "Client",
    isAdmin: false,
    isReadOnly: true,
    assignedClients: [clientName],
    status: "Active",
    _liveVerifiedAt: Date.now(),
  };

  // 405 on GET
  const { req: r405, res: res405 } = createMockReqRes({ method: "GET", sessionUser: adminUser });
  await portalOutgoingFyVisHandler(r405, res405);
  assert.equal(res405.statusCode, 405);

  // 403 bad origin
  const { req: rOrig, res: resOrig } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://evil.example.com" },
    body: { clientId, fyStartYm: "2026-04", visibility: "pinned", items: [{ outgoingItemUuid: vendorUuid }] },
    sessionUser: adminUser,
  });
  await portalOutgoingFyVisHandler(rOrig, resOrig);
  assert.equal(resOrig.statusCode, 403);

  // 401 unauthenticated
  const { req: r401, res: res401 } = createMockReqRes({
    method: "POST",
    body: { clientId, fyStartYm: "2026-04", visibility: "pinned", items: [{ outgoingItemUuid: vendorUuid }] },
  });
  await portalOutgoingFyVisHandler(r401, res401);
  assert.equal(res401.statusCode, 401);

  // 403 read-only OTP session
  const { req: rRo, res: resRo } = createMockReqRes({
    method: "POST",
    body: { clientId, fyStartYm: "2026-04", visibility: "pinned", items: [{ outgoingItemUuid: vendorUuid }] },
    sessionUser: readOnlyUser,
  });
  await portalOutgoingFyVisHandler(rRo, resRo);
  assert.equal(resRo.statusCode, 403);

  // 403 invalid clientId format
  const { req: rBadId, res: resBadId } = createMockReqRes({
    method: "POST",
    body: { clientId: "not-a-uuid", clientName, fyStartYm: "2026-04", visibility: "pinned", items: [{ outgoingItemUuid: vendorUuid }] },
    sessionUser: seniorUser,
  });
  await portalOutgoingFyVisHandler(rBadId, resBadId);
  assert.equal(resBadId.statusCode, 403);

  // 400 batch > 250 items
  const tooMany = Array.from({ length: 251 }, () => ({ outgoingItemUuid: vendorUuid }));
  const { req: r251, res: res251 } = createMockReqRes({
    method: "POST",
    body: { clientId, fyStartYm: "2026-04", visibility: "pinned", items: tooMany },
    sessionUser: adminUser,
  });
  await portalOutgoingFyVisHandler(r251, res251);
  assert.equal(res251.statusCode, 400);

  // 403 Senior user targeting Directors Salaries
  const { req: rSen, res: resSen } = createMockReqRes({
    method: "POST",
    body: { clientId, clientName, fyStartYm: "2026-04", visibility: "hidden", items: [{ outgoingItemUuid: salaryExpUuid }] },
    sessionUser: seniorUser,
  });
  await portalOutgoingFyVisHandler(rSen, resSen);
  assert.equal(resSen.statusCode, 403);
  assert.match(String(resSen.body?.error || ""), /payroll or dividend/i);

  // 200 valid Portal toggle + PMA expenses set_fy_visibility + add-outgoing-row reuse
  const { req: rOk, res: resOk } = createMockReqRes({
    method: "POST",
    body: { clientId, clientName, fyStartYm: "2026-04", visibility: "pinned", items: [{ outgoingItemUuid: vendorUuid }] },
    sessionUser: seniorUser,
  });
  await portalOutgoingFyVisHandler(rOk, resOk);
  assert.equal(resOk.statusCode, 200);
  assert.equal(resOk.body.updatedCount, 1);

  const { req: rPma, res: resPma } = createMockReqRes({
    method: "POST",
    body: {
      action: "set_fy_visibility",
      clientId,
      clientName,
      clientSheetId: token,
      fyStartYm: "2027-04",
      visibility: "pinned",
      items: [{ outgoingItemUuid: salaryExpUuid }],
    },
    sessionUser: adminUser,
  });
  await pmaExpensesHandler(rPma, resPma);
  assert.equal(resPma.statusCode, 200);
  assert.equal(resPma.body.updatedCount, 1);

  const { req: rAddReuse, res: resAddReuse } = createMockReqRes({
    method: "POST",
    body: {
      clientId,
      clientName,
      section: "contractor",
      name: "regular vendor",
      fyStartYm: "2028-04",
    },
    sessionUser: seniorUser,
  });
  await portalAddOutgoingRowHandler(rAddReuse, resAddReuse);
  assert.equal(resAddReuse.statusCode, 200);
  assert.equal(resAddReuse.body.alreadyExisted, true);
  assert.equal(resAddReuse.body.item?.fyVisibility?.["2028-04"], "pinned");
});

test("Cat121-4: UI files satisfy Rule 11 sentence case, Rule 13 Portal zero-sheet hygiene, and cat55/106/114 invariants", () => {
  const pmaExpHelpersSrc = readRel("components/expenses/expensesCopyHelpers.js");
  const pmaExpSrc = readRel("components/ExpensesView.jsx");
  const pmaOutSrc = readRel("components/OutgoingsView.jsx");
  const pmaNewVendorSrc = readRel("components/OutgoingsNewVendorModal.jsx");
  const portalOutSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const portalAddContrSrc = readRel("components/portal/AddContractorModal.jsx");
  const portalAddExpSrc = readRel("components/portal/AddExpenseModal.jsx");

  // cat55/cat58 guard: evaluatePmaExpenseFyRelevance must NOT appear inside top-level computeBulkCopyPlan slice
  const parseNumIdx = pmaExpHelpersSrc.indexOf("export const parseNum =");
  const adapterExportIdx = pmaExpHelpersSrc.indexOf("export function adaptPortalOutgoingsToExpensesData");
  const helperSlice = pmaExpHelpersSrc.slice(parseNumIdx, adapterExportIdx);
  assert.equal(helperSlice.includes("evaluatePmaExpenseFyRelevance"), false);
  assert.equal(helperSlice.includes("normalizeOutgoingMatchName"), false);

  // Rule 11 sentence case checks
  assert.equal(portalAddExpSrc.includes("Add New Expense"), false);
  assert.ok(portalAddExpSrc.includes("Add new expense"));
  assert.ok(pmaExpSrc.includes("<PortalOutgoingsView"));
  assert.ok(pmaOutSrc.includes("<PortalOutgoingsView") && pmaOutSrc.includes("<PortalDirectCostsView"));
  assert.ok(portalOutSrc.includes("Show unused"));

  // cat106 guard: KPIs still inspect unfiltered master itemsList
  assert.ok(portalOutSrc.includes("if (!outgoingsData || category !== \"contractors\" || !hasNamedMonthlyContractors) return null;"));
  assert.ok(portalOutSrc.includes("contractors: itemsList,"));

  // Rule 13 Portal zero-spreadsheet words guard on visible modal copy (excluding CSS flexDirection: "column" and API path)
  for (const src of [portalAddContrSrc, portalAddExpSrc]) {
    const cleaned = src
      .replace(/add-outgoing-row/g, "")
      .replace(/flexDirection:\s*"column"/g, "");
    assert.equal(/\b(spreadsheet|google sheet|sheet|tab|cell|row|column|workbook)\b/i.test(cleaned), false);
  }
  assert.equal(pmaNewVendorSrc.includes("A new vendor will be added to the Contractors section of Outgoings.") && !pmaNewVendorSrc.includes("isAdmin"), false);
});
