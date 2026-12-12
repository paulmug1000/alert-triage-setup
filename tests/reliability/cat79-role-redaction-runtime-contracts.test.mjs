import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import(
  "./fixtures/format-v2-snapshots.mjs"
);
const { createSessionForVerifiedEmail } = await import("../../services/authService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { sanitizeEomTaskListForUser_ } = await import("../../services/eomToolsCore.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { memoryCache } = await import("../../services/cacheService.js");

const pmaVatHandler = (await import("../../pages/api/pma/vat.js")).default;
const pmaTaxBillsHandler = (await import("../../pages/api/pma/tax-bills.js")).default;
const pmaNbToFindHandler = (await import("../../pages/api/pma/nbtofind.js")).default;
const pmaCashHandler = (await import("../../pages/api/pma/cash.js")).default;
const pmaBudgetHandler = (await import("../../pages/api/pma/budget.js")).default;
const pmaExpensesHandler = (await import("../../pages/api/pma/expenses.js")).default;
const pmaSalariesHandler = (await import("../../pages/api/pma/salaries.js")).default;
const pmaNotesHandler = (await import("../../pages/api/pma/notes.js")).default;

const portalPayloadHandler = (await import("../../pages/api/portal/payload.js")).default;
const portalKeyDataHandler = (await import("../../pages/api/portal/key-data.js")).default;
const portalCashHandler = (await import("../../pages/api/portal/cash.js")).default;
const portalBudgetHandler = (await import("../../pages/api/portal/budget.js")).default;
const portalScenariosHandler = (await import("../../pages/api/portal/scenarios.js")).default;
const portalNotesHandler = (await import("../../pages/api/portal/notes.js")).default;
const portalUpdateOutgoingNoteHandler = (await import("../../pages/api/portal/update-outgoing-note.js")).default;
const pmaCrossCheckHandler = (await import("../../pages/api/pma/cross-check.js")).default;

function clearAll() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientYmLookupsCache();
  memoryCache.clear();
}

function makeMockRes() {
  const headers = new Map();
  let statusCode = 200;
  let body = null;
  return {
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
    send(payload) {
      body = payload;
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    get cookieHeader() {
      const sc = headers.get("set-cookie");
      if (!sc) return "";
      const list = Array.isArray(sc) ? sc : [sc];
      return list.map((c) => String(c).split(";")[0]).join("; ");
    },
  };
}

async function invokeHandler(handler, { method = "GET", cookie = "", query = {}, body = {} } = {}) {
  const req = {
    method,
    headers: {
      cookie,
      origin: "https://app.pulsedashboard.co.uk",
      host: "app.pulsedashboard.co.uk",
      "x-forwarded-for": "127.0.0.1",
    },
    query,
    body,
    socket: { remoteAddress: "127.0.0.1" },
  };
  const res = makeMockRes();
  await handler(req, res);
  return { status: res.statusCode, body: res.body };
}

const FORBIDDEN_COORD_KEYS = new Set([
  "reconSheetId",
  "reconSheetUrl",
  "masterSheetId",
  "cellRef",
]);

const FORBIDDEN_SPREADSHEET_TEXT_RE =
  /\b(master sheet|client sheet|recon sheet|static sheet|keyinfo|outgoings!|cash!|salaries!|budget!|confirmed!|pipeline!|row\s+\d+)\b|\.iam\.gserviceaccount\.com/i;

function scanForRule13Leaks(val, pathStr = "$", hits = [], { ignoreCoordKeys = new Set() } = {}) {
  if (val === null || val === undefined || hits.length >= 20) return hits;
  if (typeof val === "string") {
    if (FORBIDDEN_SPREADSHEET_TEXT_RE.test(val)) {
      hits.push(`${pathStr}: text leaked "${val.slice(0, 80)}"`);
    }
    return hits;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      scanForRule13Leaks(val[i], `${pathStr}[${i}]`, hits, { ignoreCoordKeys });
    }
    return hits;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_COORD_KEYS.has(k) && !ignoreCoordKeys.has(k) && v !== undefined && v !== null && v !== "") {
        hits.push(`${pathStr}.${k}: exposed coordinate (${JSON.stringify(v)})`);
      }
      if (k === "formula" && typeof v === "string" && v.trim().startsWith("=")) {
        hits.push(`${pathStr}.${k}: exposed raw formula (${v.slice(0, 40)})`);
      }
      scanForRule13Leaks(v, `${pathStr}.${k}`, hits, { ignoreCoordKeys });
    }
  }
  return hits;
}

function buildRoleTestFixture() {
  const clientId = makeSyntheticUuid(790101);
  const clientName = "Role Redaction Agency";
  const clientSheetId = "sheet-role-790101";
  const masterSheetId = "master-role-790101";

  const otherId = makeSyntheticUuid(790202);
  const otherName = "Other Restricted Agency";

  const fix = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
  });
  const seed = fix.tables;

  // Add second unauthorized tenant
  seed.clients.push({
    id: otherId,
    client_name: otherName,
    normalized_key: "other_restricted_agency",
    status: "live",
    client_sheet_id: "sheet-role-790202",
    master_sheet_id: "master-role-790202",
    metadata: { setupMode: false, pulseLive: true },
  });

  seed.system_config = [
    { key: "supabase_control_plane", value: { enabled: true }, updated_at: new Date().toISOString() },
  ];
  seed.client_setup_state = [
    {
      client_name: clientName,
      normalized_key: "role_redaction_agency",
      setup_status: "LIVE",
      overview_data: { pulseLive: true, status: "LIVE" },
    },
    {
      client_name: otherName,
      normalized_key: "other_restricted_agency",
      setup_status: "LIVE",
      overview_data: { pulseLive: true, status: "LIVE" },
    },
  ];
  seed.users = [
    { id: makeSyntheticUuid(791001), email: "admin@gothrive.uk", full_name: "Admin User", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
    { id: makeSyntheticUuid(791002), email: "cm@gothrive.uk", full_name: "Client Manager", role: "ClientManager", assigned_clients: [clientName], status: "Active", sheet_row_index: 3 },
    { id: makeSyntheticUuid(791003), email: "senior@gothrive.uk", full_name: "Senior User", role: "Senior", assigned_clients: [clientName], status: "Active", sheet_row_index: 4 },
    { id: makeSyntheticUuid(791004), email: "restricted@gothrive.uk", full_name: "Senior Restricted", role: "Senior (Restricted)", assigned_clients: [clientName], status: "Active", sheet_row_index: 5 },
    { id: makeSyntheticUuid(791005), email: "standard@client.test", full_name: "Standard User", role: "ClientUser", assigned_clients: [clientName], status: "Active", sheet_row_index: 6 },
  ];
  seed.pulse_notes = [
    {
      id: makeSyntheticUuid(792001),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Salaries",
      row_num: 4,
      col_idx: 11,
      note_text: "Confidential salary review note",
      scope_type: "entity",
      entity_type: "salary",
      entity_key: "salary:row4",
      entity_label: "Jane Doe Salary",
      status: "open",
      created_by_email: "admin@gothrive.uk",
      created_by_name: "Admin User",
      created_by_role: "Admin",
      body: "Confidential salary review note",
    },
    {
      id: makeSyntheticUuid(792002),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      row_num: 2,
      col_idx: 0,
      note_text: "Project delivery note",
      scope_type: "entity",
      entity_type: "job",
      entity_key: "job:conf-1",
      entity_label: "Website Rebuild",
      status: "open",
      created_by_email: "admin@gothrive.uk",
      created_by_name: "Admin User",
      created_by_role: "Admin",
      body: "Project delivery note",
    },
  ];
  seed.pulse_scenarios = [
    {
      id: makeSyntheticUuid(793001),
      client_id: clientId,
      client_name: clientName,
      name: "Shared Growth Plan",
      is_private: false,
      created_by_email: "admin@gothrive.uk",
      config: {
        adjsByYear: { 1: { delStaff: [500, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], nonDelStaff: new Array(12).fill(0), rev: new Array(12).fill(0) } },
        roleHires: [{ id: "rh1", label: "Secret Senior Hire", monthlyCost: 6000 }],
        recurringAdjustments: [
          { id: "ra1", label: "Secret Bonus", category: "delStaff", monthlyAmount: 400, startYm: "2025-04", endYm: "", enabled: true },
          { id: "ra2", label: "Marketing Software", category: "nonDelExp", monthlyAmount: 150, startYm: "2025-04", endYm: "", enabled: true },
        ],
      },
    },
    {
      id: makeSyntheticUuid(793002),
      client_id: clientId,
      client_name: clientName,
      name: "Private Admin Plan",
      is_private: true,
      created_by_email: "admin@gothrive.uk",
      config: { adjsByYear: {}, roleHires: [], recurringAdjustments: [] },
    },
  ];
  // Add an unpinned pure-UUID budget item so ClientManager can delete/edit by budgetItemUuid with sheetRow=null
  seed.pulse_budget_items.push({
    id: makeSyntheticUuid(794001),
    client_id: clientId,
    client_name: clientName,
    section: "expense",
    sheet_row_num: null,
    sort_order: 200,
    name: "Unpinned Role Budget Expense",
    delivery_pct: 0,
    monthly_values: {},
    monthly_ym_values: { "2025-04": 250 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    raw_scalars: {},
  });

  return { clientId, clientName, clientSheetId, masterSheetId, otherId, otherName, seed };
}

describe("Cat79 — Track 5 Runtime Non-Admin Role-Redaction & Coordinate-Free Mutation Contracts", () => {
  it("T5.1 & T5.2: ClientManager, Senior, Senior (Restricted), Standard & ReadOnly enforce RBAC, Rule 13 & salary redaction", async () => {
    clearAll();
    const { clientId, clientName, clientSheetId, otherId, otherName, seed } = buildRoleTestFixture();
    const { supabase } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
    });
    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    const mintCookie = async (email, provider = "Google") => {
      const res = makeMockRes();
      const login = await createSessionForVerifiedEmail(email, res, provider, null, "127.0.0.1");
      assert.equal(login.success, true, `Login failed for ${email}: ${JSON.stringify(login)}`);
      return res.cookieHeader;
    };

    const cmCookie = await mintCookie("cm@gothrive.uk", "Google");
    const seniorCookie = await mintCookie("senior@gothrive.uk", "Google");
    const restrictedCookie = await mintCookie("restricted@gothrive.uk", "Google");
    const standardCookie = await mintCookie("standard@client.test", "Google");
    const readOnlyCookie = await mintCookie("standard@client.test", "EmailOTP");

    // 1. Standard, Senior & Senior (Restricted) blocked 403 from all PMA routes (only Admin & ClientManager access PMA)
    for (const [roleName, cookie] of [
      ["Standard", standardCookie],
      ["Senior", seniorCookie],
      ["Senior (Restricted)", restrictedCookie],
    ]) {
      for (const [handler, q] of [
        [pmaVatHandler, { clientId, clientName }],
        [pmaTaxBillsHandler, { clientId, clientName }],
        [pmaNbToFindHandler, { clientId, clientName }],
        [pmaCashHandler, { clientId, clientName }],
        [pmaSalariesHandler, { clientId, clientName }],
        [pmaExpensesHandler, { clientId, clientName }],
        [pmaNotesHandler, { clientId, clientName }],
      ]) {
        const r = await invokeHandler(handler, { method: "GET", cookie, query: q });
        assert.equal(r.status, 403, `Expected 403 for ${roleName}, got ${r.status}`);
      }
    }

    // 2. ClientManager blocked from unauthorized other tenant
    const unauthRes = await invokeHandler(pmaCashHandler, {
      method: "GET",
      cookie: cmCookie,
      query: { clientId: otherId, clientName: otherName },
    });
    assert.equal(unauthRes.status, 403);

    // 2. Add a second unpinned pure-UUID budget item so ClientManager can reorder via orderedBudgetItemUuids without sheetRows
    seed.pulse_budget_items.push({
      id: makeSyntheticUuid(794002),
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      sheet_row_num: null,
      sort_order: 201,
      name: "Unpinned Role Budget Expense 2",
      delivery_pct: 1,
      monthly_values: {},
      monthly_ym_values: { "2025-04": 150 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      raw_scalars: {},
    });

    // 3. ReadOnly (EmailOTP) allowed GET on Portal, blocked 403 on all mutating POST/DELETE requests
    const roGet = await invokeHandler(portalScenariosHandler, {
      method: "GET",
      cookie: readOnlyCookie,
      query: { clientId, clientName },
    });
    assert.equal(roGet.status, 200);
    const roMut1 = await invokeHandler(portalScenariosHandler, {
      method: "POST",
      cookie: readOnlyCookie,
      body: { clientId, clientName, name: "Blocked RO Scenario", config: {} },
    });
    assert.equal(roMut1.status, 403);
    const roMut2 = await invokeHandler(portalNotesHandler, {
      method: "POST",
      cookie: readOnlyCookie,
      body: { action: "create", clientId, clientName, body: "Blocked RO Note" },
    });
    assert.equal(roMut2.status, 403);
    const roMut3 = await invokeHandler(portalUpdateOutgoingNoteHandler, {
      method: "POST",
      cookie: readOnlyCookie,
      body: { clientId, clientName, rowNum: 126, colIdx: 6, monthKey: "2025-04", note: "Blocked RO Outgoing Note" },
    });
    assert.equal(roMut3.status, 403);
    const stdCrossCheck = await invokeHandler(pmaCrossCheckHandler, {
      method: "GET",
      cookie: standardCookie,
      query: { clientId, clientName },
    });
    assert.equal(stdCrossCheck.status, 403);

    // 4. Rule 13 redaction sweep across PMA GET routes for ClientManager, and Portal GET routes for Senior
    const [vatRes, tbRes, nbRes, cashRes, salRes, expRes, budExpRes, notesRes] = await Promise.all([
      invokeHandler(pmaVatHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName } }),
      invokeHandler(pmaTaxBillsHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName } }),
      invokeHandler(pmaNbToFindHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName } }),
      invokeHandler(pmaCashHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName } }),
      invokeHandler(pmaSalariesHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName } }),
      invokeHandler(pmaExpensesHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName } }),
      invokeHandler(pmaExpensesHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName, mode: "budget" } }),
      invokeHandler(pmaNotesHandler, { method: "GET", cookie: cmCookie, query: { clientId, clientName, mode: "list" } }),
    ]);
    for (const [ep, resp] of [
      ["pma/vat", vatRes],
      ["pma/tax-bills", tbRes],
      ["pma/nbtofind", nbRes],
      ["pma/cash", cashRes],
      ["pma/salaries", salRes],
      ["pma/expenses", expRes],
      ["pma/expenses?mode=budget", budExpRes],
      ["pma/notes", notesRes],
    ]) {
      assert.equal(resp.status, 200, `ClientManager ${ep} failed: ${JSON.stringify(resp.body)}`);
      const leaks = scanForRule13Leaks(resp.body, `ClientManager:${ep}`);
      assert.deepEqual(leaks, [], `ClientManager ${ep} Rule 13 leaks:\n${leaks.join("\n")}`);
    }

    const [srCash, srBud, srScen, srPayload, srKeyData] = await Promise.all([
      invokeHandler(portalCashHandler, { method: "GET", cookie: seniorCookie, query: { clientId, clientName } }),
      invokeHandler(portalBudgetHandler, { method: "GET", cookie: seniorCookie, query: { clientId, clientName } }),
      invokeHandler(portalScenariosHandler, { method: "GET", cookie: seniorCookie, query: { clientId, clientName } }),
      invokeHandler(portalPayloadHandler, { method: "GET", cookie: seniorCookie, query: { clientId, clientName } }),
      invokeHandler(portalKeyDataHandler, { method: "GET", cookie: seniorCookie, query: { clientId, clientName } }),
    ]);
    for (const [ep, resp] of [
      ["portal/cash", srCash],
      ["portal/budget", srBud],
      ["portal/scenarios", srScen],
      ["portal/payload", srPayload],
      ["portal/key-data", srKeyData],
    ]) {
      assert.equal(resp.status, 200, `Senior ${ep} failed: ${JSON.stringify(resp.body)}`);
      const leaks = scanForRule13Leaks(resp.body, `Senior:${ep}`);
      assert.deepEqual(leaks, [], `Senior ${ep} Rule 13 leaks:\n${leaks.join("\n")}`);
    }

    // 5. Senior (Restricted) redaction across Portal + PMA Notes + Scenarios
    const [pCash, pBud, pScen, pNotes, pPayload, pKeyData] = await Promise.all([
      invokeHandler(portalCashHandler, { method: "GET", cookie: restrictedCookie, query: { clientId, clientName } }),
      invokeHandler(portalBudgetHandler, { method: "GET", cookie: restrictedCookie, query: { clientId, clientName } }),
      invokeHandler(portalScenariosHandler, { method: "GET", cookie: restrictedCookie, query: { clientId, clientName } }),
      invokeHandler(portalNotesHandler, { method: "GET", cookie: restrictedCookie, query: { clientId, clientName, mode: "list" } }),
      invokeHandler(portalPayloadHandler, { method: "GET", cookie: restrictedCookie, query: { clientId, clientName } }),
      invokeHandler(portalKeyDataHandler, { method: "GET", cookie: restrictedCookie, query: { clientId, clientName } }),
    ]);

    assert.equal(pCash.status, 200);
    const allCashLabels = [
      ...(pCash.body?.excludingPipeline || []),
      ...(pCash.body?.includingPipeline || []),
    ].map((r) => String(r?.label || ""));
    assert.ok(!allCashLabels.some((l) => /dividend|paye|director/i.test(l)), `Restricted cash leaked label: ${allCashLabels}`);

    assert.equal(pBud.status, 200);
    assert.deepEqual(pBud.body?.data?.breakdown?.salaries || [], []);
    assert.equal(pBud.body?.data?.breakdown?.dividends ?? null, null);
    assert.ok(
      (pBud.body?.data?.years || []).every((y) =>
        (y.rows || []).every((r) => !/dividend|director|salar|paye|\bnic\b|pension|payroll/i.test(String(r?.label || "")))
      ),
      "Restricted portal/budget leaked salary/dividend rows"
    );

    assert.equal(pScen.status, 200);
    const scenList = pScen.body?.scenarios || [];
    assert.ok(!scenList.some((s) => s.isPrivate || s.name === "Private Admin Plan"), "Private scenario leaked to Senior (Restricted)");
    const sharedScen = scenList.find((s) => s.name === "Shared Growth Plan");
    assert.ok(sharedScen);
    assert.equal(sharedScen.config?._staffRedacted, true);
    assert.equal(sharedScen.config?.roleHires?.length, 1);
    assert.equal(sharedScen.config?.roleHires?.[0]?.title, "Staffing adjustment");
    assert.equal(sharedScen.config?.roleHires?.[0]?.monthlyCost, undefined);
    assert.equal(sharedScen.config?.roleHires?.[0]?.label, undefined);
    assert.ok(sharedScen.config?.recurringAdjustments?.every((r) => r.category !== "delStaff"));

    assert.equal(pNotes.status, 200);
    const noteTexts = JSON.stringify(pNotes.body || {});
    assert.ok(!noteTexts.includes("Confidential salary review note"), "Restricted salary note leaked to Senior (Restricted)");

    for (const [ep, resp] of [
      ["portal/cash", pCash],
      ["portal/budget", pBud],
      ["portal/scenarios", pScen],
      ["portal/payload", pPayload],
      ["portal/key-data", pKeyData],
    ]) {
      assert.equal(resp.status, 200, `Restricted ${ep} failed: ${JSON.stringify(resp.body)}`);
      const leaks = scanForRule13Leaks(resp.body, `Restricted:${ep}`, [], {
        // Portal key-data does not expose sheetRow coords for unpinned; ignore nothing
      });
      assert.deepEqual(leaks, [], `Restricted ${ep} Rule 13 leaks:\n${leaks.join("\n")}`);
    }

    // 6. Standard (ClientUser) Portal access & EoM non-admin sanitization
    const stdPayload = await invokeHandler(portalPayloadHandler, {
      method: "GET",
      cookie: standardCookie,
      query: { clientId, clientName },
    });
    assert.equal(stdPayload.status, 200);
    assert.deepEqual(scanForRule13Leaks(stdPayload.body, "Standard:portal/payload"), []);

    const eomRedacted = sanitizeEomTaskListForUser_(
      [
        {
          id: "t1",
          taskName: "Check KeyInfo in Master sheet",
          defaultNotes: "See Outgoings!G13",
          adminOnlyUrl: "https://docs.google.com/spreadsheets/d/abc",
        },
      ],
      false
    );
    assert.equal(eomRedacted[0].adminOnlyUrl, undefined);
    assert.equal(FORBIDDEN_SPREADSHEET_TEXT_RE.test(JSON.stringify(eomRedacted[0])), false);
    assert.ok(supabase);
  });

  it("T5.3: Redacting sheetRow/coords never breaks ClientManager edit/delete/toggle flows across Expenses, Budget, Cash, NBtoFind & Salaries", async () => {
    clearAll();
    const { clientId, clientName, seed } = buildRoleTestFixture();
    const { supabase } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
    });
    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    const adminRes = makeMockRes();
    await createSessionForVerifiedEmail("admin@gothrive.uk", adminRes, "Google", null, "127.0.0.1");
    const adminCookie = adminRes.cookieHeader;
    const cmRes = makeMockRes();
    await createSessionForVerifiedEmail("cm@gothrive.uk", cmRes, "Google", null, "127.0.0.1");
    const cmCookie = cmRes.cookieHeader;

    // 1. Expenses: edit amount + metadata + toggle delivery using outgoingItemUuid & monthKey (sheetRow=null)
    const expUuid = seed.pulse_outgoing_items.find((o) => o.section === "expense")?.id;
    assert.ok(expUuid);
    const expAmtRes = await invokeHandler(pmaExpensesHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "save_amounts",
        clientId,
        clientName,
        sheetRow: null,
        outgoingItemUuid: expUuid,
        monthlyAmounts: { "2025-04": 555 },
        cellNotes: { "2025-04": "CM edited without sheetRow" },
      },
    });
    assert.equal(expAmtRes.status, 200, JSON.stringify(expAmtRes.body));
    assert.deepEqual(scanForRule13Leaks(expAmtRes.body, "CM:expenses/save_amounts"), []);

    const expToggleRes = await invokeHandler(pmaExpensesHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "toggle_delivery",
        clientId,
        clientName,
        sheetRow: null,
        outgoingItemUuid: expUuid,
        targetDelivery: true,
      },
    });
    assert.equal(expToggleRes.status, 200, JSON.stringify(expToggleRes.body));
    assert.deepEqual(scanForRule13Leaks(expToggleRes.body, "CM:expenses/toggle_delivery"), []);

    // 2. Budget: save_batch + reorder_expense_rows via orderedBudgetItemUuids + delete_expense_category using budgetItemUuid & monthKey (sheetRow=null)
    const unpinnedBudUuid = makeSyntheticUuid(794001);
    const unpinnedBudUuid2 = makeSyntheticUuid(794002);
    await supabase.from("pulse_budget_items").insert({
      id: unpinnedBudUuid2,
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      sheet_row_num: null,
      sort_order: 201,
      name: "Unpinned Role Budget Expense 2",
      delivery_pct: 1,
      monthly_values: {},
      monthly_ym_values: { "2025-04": 150 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      raw_scalars: {},
    });
    const budSaveRes = await invokeHandler(pmaBudgetHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "save_batch",
        clientId,
        clientName,
        updates: [{ budgetItemUuid: unpinnedBudUuid, monthKey: "2025-05", value: 420 }],
      },
    });
    assert.equal(budSaveRes.status, 200, JSON.stringify(budSaveRes.body));
    assert.deepEqual(scanForRule13Leaks(budSaveRes.body, "CM:budget/save_batch"), []);

    const budReorderRes = await invokeHandler(pmaBudgetHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "reorder_expense_rows",
        clientId,
        clientName,
        orderedBudgetItemUuids: [unpinnedBudUuid2, unpinnedBudUuid],
      },
    });
    assert.equal(budReorderRes.status, 200, JSON.stringify(budReorderRes.body));
    assert.deepEqual(scanForRule13Leaks(budReorderRes.body, "CM:budget/reorder_expense_rows"), []);
    const { data: cmBudReordered } = await supabase
      .from("pulse_budget_items")
      .select("id, sheet_row_num, sort_order")
      .in("id", [unpinnedBudUuid, unpinnedBudUuid2]);
    const cmBudMap = new Map((cmBudReordered || []).map((r) => [r.id, r]));
    assert.equal(cmBudMap.get(unpinnedBudUuid2)?.sheet_row_num, null);
    assert.ok(cmBudMap.get(unpinnedBudUuid2).sort_order < cmBudMap.get(unpinnedBudUuid).sort_order);

    const budDelRes = await invokeHandler(pmaBudgetHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "delete_expense_category",
        clientId,
        clientName,
        sheetRow: null,
        budgetItemUuid: unpinnedBudUuid,
      },
    });
    assert.equal(budDelRes.status, 200, JSON.stringify(budDelRes.body));
    assert.deepEqual(scanForRule13Leaks(budDelRes.body, "CM:budget/delete_expense_category"), []);

    // 3. Cash: save_batch + save_note using rowKey & monthKey (sheetRow=null)
    const cashSaveRes = await invokeHandler(pmaCashHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "save_batch",
        clientId,
        clientName,
        updates: [{ rowKey: "t1_item_7", monthKey: "2025-05", value: 888 }],
      },
    });
    assert.equal(cashSaveRes.status, 200, JSON.stringify(cashSaveRes.body));
    const cashNoteRes = await invokeHandler(pmaCashHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "save_note",
        clientId,
        clientName,
        sheetRow: null,
        rowKey: "t1_item_7",
        monthKey: "2025-05",
        note: "CM cash note without sheetRow",
      },
    });
    assert.equal(cashNoteRes.status, 200, JSON.stringify(cashNoteRes.body));

    // 4. NBtoFind: save_monthly_values using fieldKey & monthKey (sheetRow=null)
    const nbSaveRes = await invokeHandler(pmaNbToFindHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "save_monthly_values",
        clientId,
        clientName,
        sheetRow: null,
        fieldKey: "manual_revenue_targets",
        monthlyValues: { "2025-06": 19500 },
      },
    });
    assert.equal(nbSaveRes.status, 200, JSON.stringify(nbSaveRes.body));
    assert.deepEqual(scanForRule13Leaks(nbSaveRes.body, "CM:nbtofind/save_monthly_values"), []);

    // 4B. Expenses & Salaries GET preserve Option 2 unified structural coords matching Admin while keeping UUIDs & Rule 13 opacity
    const [expGetRes, expAdminRes] = await Promise.all([
      invokeHandler(pmaExpensesHandler, {
        method: "GET",
        cookie: cmCookie,
        query: { clientId, clientName },
      }),
      invokeHandler(pmaExpensesHandler, {
        method: "GET",
        cookie: adminCookie,
        query: { clientId, clientName },
      }),
    ]);
    assert.equal(expGetRes.status, 200);
    assert.equal(expAdminRes.status, 200);
    assert.deepEqual(scanForRule13Leaks(expGetRes.body, "CM:expenses/get"), []);
    assert.ok(
      (expGetRes.body?.expenses || []).every((e) => e.isSystemRow || !e.isPopulated || Boolean(e.outgoingItemUuid)),
      "ClientManager GET /api/pma/expenses must provide outgoingItemUuid on populated editable rows"
    );
    assert.equal(
      expGetRes.body?.expenses?.[0]?.sheetRow,
      expAdminRes.body?.expenses?.[0]?.sheetRow,
      "Option 2: ClientManager & Admin must share identical structural sheetRow"
    );
    assert.equal(
      expGetRes.body?.fyConfigs?.[0]?.monthCols?.[0]?.colLetter,
      expAdminRes.body?.fyConfigs?.[0]?.monthCols?.[0]?.colLetter,
      "Option 2: ClientManager & Admin must share identical structural colLetter"
    );
    for (const fy of expGetRes.body?.fyConfigs || []) {
      for (const m of fy?.monthCols || []) {
        assert.equal("tabName" in m, false, `ClientManager expenses fyConfigs.monthCols must strip tabName: ${JSON.stringify(m)}`);
      }
    }
    const settingsSrc = fs.readFileSync(path.join(process.cwd(), "components", "ClientSettingsView.jsx"), "utf8");
    for (const forbidden of ["Likelihood criteria (DD2)", "Logic Operator (DH2)", "Status includes (DF2)", "from pipeline (EE2)"]) {
      assert.equal(settingsSrc.includes(forbidden), false, `ClientSettingsView must gate CRM cell reference "${forbidden}" behind effectiveIsAdmin`);
    }

    // 5. Salaries: read unified salaries -> edit via employeeUuid & monthKey (sheetRow=null)
    const [salGet, salAdminGet] = await Promise.all([
      invokeHandler(pmaSalariesHandler, {
        method: "GET",
        cookie: cmCookie,
        query: { clientId, clientName },
      }),
      invokeHandler(pmaSalariesHandler, {
        method: "GET",
        cookie: adminCookie,
        query: { clientId, clientName },
      }),
    ]);
    assert.equal(salGet.status, 200);
    assert.equal(salAdminGet.status, 200);
    const empUuid = salGet.body?.employees?.[0]?.employeeUuid;
    const monthKey = salGet.body?.months?.[0]?.isoMonth;
    assert.ok(empUuid && monthKey);
    assert.equal(salGet.body?.masterSheetId, undefined);
    assert.equal(salGet.body?.clientSheetId, undefined);
    assert.equal(salGet.body?.employees?.[0]?.sheetRow, salAdminGet.body?.employees?.[0]?.sheetRow);

    const salEditRes = await invokeHandler(pmaSalariesHandler, {
      method: "POST",
      cookie: cmCookie,
      body: {
        action: "save_amount_override",
        clientId,
        clientName,
        sheetRow: null,
        employeeUuid: empUuid,
        monthKey,
        amounts: [4200, 0, 0, 0, 0, 0, 0],
      },
    });
    assert.equal(salEditRes.status, 200, JSON.stringify(salEditRes.body));

    const { data: verifyOut } = await supabase.from("pulse_outgoing_items").select("monthly_ym_amounts, delivery_pct").eq("id", expUuid).single();
    assert.equal(Number(verifyOut.monthly_ym_amounts?.["2025-04"]), 555);
    assert.equal(verifyOut.delivery_pct, 1);
  });

  it("T5.4: Admin and ClientManager can sign in via Microsoft SSO while EmailOTP stays blocked", async () => {
    clearAll();
    const { seed } = buildRoleTestFixture();
    resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
    });

    const [adminMs, cmMs, adminOtp, cmOtp] = await Promise.all([
      createSessionForVerifiedEmail("admin@gothrive.uk", makeMockRes(), "Microsoft", null, "127.0.0.1"),
      createSessionForVerifiedEmail("cm@gothrive.uk", makeMockRes(), "Microsoft", null, "127.0.0.1"),
      createSessionForVerifiedEmail("admin@gothrive.uk", makeMockRes(), "EmailOTP", null, "127.0.0.1"),
      createSessionForVerifiedEmail("cm@gothrive.uk", makeMockRes(), "EmailOTP", null, "127.0.0.1"),
    ]);

    assert.equal(adminMs.success, true);
    assert.equal(adminMs.user?.isAdmin, true);
    assert.equal(adminMs.user?.isReadOnly, false);
    assert.equal(adminMs.user?.authProvider, "Microsoft");

    assert.equal(cmMs.success, true);
    assert.equal(cmMs.user?.role, "ClientManager");
    assert.equal(cmMs.user?.isAdmin, false);
    assert.equal(cmMs.user?.isReadOnly, false);
    assert.equal(cmMs.user?.authProvider, "Microsoft");

    assert.equal(adminOtp.success, false);
    assert.equal(adminOtp.adminOtpBlocked, true);
    assert.match(adminOtp.message, /Google or Microsoft/);

    assert.equal(cmOtp.success, false);
    assert.equal(cmOtp.adminOtpBlocked, true);
    assert.match(cmOtp.message, /Google or Microsoft/);
  });
});
