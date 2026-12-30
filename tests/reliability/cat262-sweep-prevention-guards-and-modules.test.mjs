import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { seedMultiFyOverflowTenant } from "./fixtures/multiFyOverflowFixtures.mjs";
import {
  normalizeAccountingProvider,
  normalizePositiveFxRate,
  toHomeCurrencyFromProviderRaw,
  fromHomeToProviderForeignCurrency,
  isStoredDbColumnAlreadyHomeCurrency,
  toHomeCurrencyFromStoredDbColumn,
  clampCreditNoteDueAndPaid,
} from "../../utils/accountingFx.js";
import {
  readScopedLocalCache,
  writeScopedLocalCache,
} from "../../utils/pmaClientCacheStore.js";
import {
  fetchAllPagedRowsOrThrow,
  compareCalcResultsZeroDrift,
  loadActiveClientsForCli,
} from "../../scripts/lib/cliSafetyHarness.mjs";
import {
  scanDateInputSyntheticEventTraps,
  scanFetchAllPagedRowsShapeMisuse,
  scanSweepLineRules,
} from "../../scripts/lib/astSweepPreventionGuards.mjs";

const APP_ROOT = process.cwd();
const REPO_ROOT = path.resolve(APP_ROOT, "..");

test("cat262.1 utils/accountingFx enforces 4-provider FX direction, stored-DB basis, and credit-note clamping", () => {
  assert.equal(normalizeAccountingProvider("QuickBooks Online"), "quickbooks");
  assert.equal(normalizeAccountingProvider("Xero"), "xero");
  assert.equal(normalizeAccountingProvider("FreeAgent"), "freeagent");
  assert.equal(normalizeAccountingProvider("Sage Accounting"), "sage");
  assert.equal(normalizeAccountingProvider(""), "none");

  assert.equal(normalizePositiveFxRate(0), 1);
  assert.equal(normalizePositiveFxRate(-2), 1);
  assert.equal(normalizePositiveFxRate(0.8), 0.8);

  // QuickBooks multiplies native -> home; Xero/FreeAgent/Sage divide
  assert.equal(toHomeCurrencyFromProviderRaw(1000, 0.8, "quickbooks"), 800);
  assert.equal(toHomeCurrencyFromProviderRaw(1000, 1.25, "xero"), 800);
  assert.equal(fromHomeToProviderForeignCurrency(800, 0.8, "quickbooks"), 1000);
  assert.equal(fromHomeToProviderForeignCurrency(800, 1.25, "freeagent"), 1000);

  // Stored accounting_direct_costs net_amount is already home currency for Xero/FreeAgent/Sage, native for QB
  assert.equal(isStoredDbColumnAlreadyHomeCurrency("accounting_direct_costs", "net_amount", "xero"), true);
  assert.equal(isStoredDbColumnAlreadyHomeCurrency("accounting_direct_costs", "net_amount", "quickbooks"), false);
  assert.equal(isStoredDbColumnAlreadyHomeCurrency("accounting_invoices", "total", "xero"), false);

  assert.equal(
    toHomeCurrencyFromStoredDbColumn(800, { table: "accounting_direct_costs", column: "net_amount", tool: "xero", rate: 1.25 }),
    800
  );
  assert.equal(
    toHomeCurrencyFromStoredDbColumn(1000, { table: "accounting_direct_costs", column: "net_amount", tool: "quickbooks", rate: 0.8 }),
    800
  );

  // Credit notes preserve negative due/paid signs without flipping to 0
  assert.deepEqual(clampCreditNoteDueAndPaid(-120, -40), { amountDue: -40, amountPaid: -80 });
  assert.deepEqual(clampCreditNoteDueAndPaid(-120, -200), { amountDue: -120, amountPaid: 0 });
  assert.deepEqual(clampCreditNoteDueAndPaid(120, 40), { amountDue: 40, amountPaid: 80 });
});

test("cat262.2 pmaClientCacheStore scoped localStorage helpers enforce ownerEmail, isSysAdmin, and purge legacy payloads", () => {
  const store = new Map();
  const prevWindow = globalThis.window;
  const prevLS = globalThis.localStorage;
  globalThis.window = globalThis;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  try {
    const admin = { email: "admin@pulse.co.uk", isAdmin: true, role: "Admin" };
    const cm = { email: "cm@pulse.co.uk", isAdmin: false, role: "ClientManager" };
    const adminImpostor = { email: "admin@pulse.co.uk", isAdmin: false, role: "ClientManager" };

    assert.equal(writeScopedLocalCache("pulse_cached_test", null, [1]), false);
    assert.equal(writeScopedLocalCache("pulse_cached_test", admin, [{ id: 1 }]), true);
    assert.deepEqual(readScopedLocalCache("pulse_cached_test", admin, { requireSysAdminMatch: true }), [{ id: 1 }]);

    // Role mismatch with requireSysAdminMatch purges key
    assert.equal(readScopedLocalCache("pulse_cached_test", adminImpostor, { requireSysAdminMatch: true }), null);
    assert.equal(store.has("pulse_cached_test"), false);

    // Owner mismatch purges key
    writeScopedLocalCache("pulse_cached_test", admin, [{ id: 2 }]);
    assert.equal(readScopedLocalCache("pulse_cached_test", cm), null);
    assert.equal(store.has("pulse_cached_test"), false);

    // Legacy bare array purges key
    store.set("pulse_cached_test", JSON.stringify([{ legacy: true }]));
    assert.equal(readScopedLocalCache("pulse_cached_test", admin), null);
    assert.equal(store.has("pulse_cached_test"), false);
  } finally {
    globalThis.window = prevWindow;
    globalThis.localStorage = prevLS;
  }
});

test("cat262.3 cliSafetyHarness rejects vacuous comparisons, unwraps .rows, and filters metadata.statusOverride", async () => {
  await assert.rejects(
    () => fetchAllPagedRowsOrThrow(async () => ({ data: null, error: { message: "boom" } }), { label: "test_tbl" }),
    /test_tbl.*boom/
  );
  assert.throws(() => compareCalcResultsZeroDrift({}, {}), /zero numeric cells/);

  const okRes = compareCalcResultsZeroDrift(
    { performanceResult: { rows: { R1: [100, 200] } }, cashResult: { rows: { R36: [50] } } },
    { performanceResult: { rows: { R1: [100, 200] } }, cashResult: { rows: { R36: [50] } } }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.comparedCellsCount, 3);

  const driftRes = compareCalcResultsZeroDrift(
    { vatResult: { rows: { R19: [10] } } },
    { vatResult: { rows: { R19: [25] } } }
  );
  assert.equal(driftRes.ok, false);
  assert.equal(driftRes.maxDiff, 15);

  const { supabase } = resetOfflineHarness();
  await supabase.from("clients").insert([
    { client_name: "Active Co", normalized_key: "active_co", status: "live", metadata: {} },
    { client_name: "Archived Override Co", normalized_key: "archived_co", status: "live", metadata: { statusOverride: "archived" } },
  ]);
  const active = await loadActiveClientsForCli(supabase);
  assert.deepEqual(active.map((c) => c.client_name), ["Active Co"]);
});

test("cat262.4 multiFyOverflowFixtures seeds 5-FY EUR tenant with all sheet_row_num = null", async () => {
  const { supabase } = resetOfflineHarness();
  const fx = await seedMultiFyOverflowTenant(supabase, { seed: 26299 });
  assert.equal(fx.fy4OutOfWindowYm, "2029-06");
  const jobs = (await supabase.from("pulse_jobs").select("sheet_row_num").eq("client_id", fx.clientId)).data || [];
  assert.ok(jobs.length >= 2);
  assert.ok(jobs.every((j) => j.sheet_row_num === null));
});

test("cat262.5 astSweepPreventionGuards catches every target bug class and allows safe idioms", () => {
  const badDateSf = ts.createSourceFile("bad.jsx", "<DateInput value={d} onChange={(v) => setD(v)} />", ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  const goodDateSf = ts.createSourceFile("good.jsx", "<DateInput value={d} outputFormat=\"iso\" onChange={(e, v) => setD(v)} />", ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  assert.equal(scanDateInputSyntheticEventTraps(badDateSf, "components/bad.jsx").length, 1);
  assert.equal(scanDateInputSyntheticEventTraps(goodDateSf, "components/good.jsx").length, 0);

  const badPagedSrc = "const rows = await fetchAllPagedRows(() => q);\nif (Array.isArray(rows)) console.log(rows.length);";
  const goodPagedSrc = "const res = await fetchAllPagedRows(() => q);\nif (res?.error) throw res.error;";
  assert.equal(scanFetchAllPagedRowsShapeMisuse(ts.createSourceFile("b.js", badPagedSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS), badPagedSrc, "services/b.js").length, 1);
  assert.equal(scanFetchAllPagedRowsShapeMisuse(ts.createSourceFile("g.js", goodPagedSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS), goodPagedSrc, "services/g.js").length, 0);

  assert.equal(scanSweepLineRules("const m = a.sheetRow === b.sheetRow;", "components/x.jsx").length, 1);
  assert.equal(scanSweepLineRules("const m = b.sheetRow != null && a.sheetRow === b.sheetRow;", "components/x.jsx").length, 0);
  assert.equal(scanSweepLineRules("const cols = [6, 21, 36];", "services/x.js").length, 1);
  assert.equal(scanSweepLineRules("// bridge-36m-only: sheet coords\nconst cols = [6, 21, 36];", "services/x.js").length, 0);
});

test("cat262.6 AGENTS.md Rules 21-23, companion rule docs, and useClientScopedRequest exist", () => {
  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
  for (const needle of [
    "locale-sign-and-zero-safe-parsing.md",
    "accounting-fx-and-credit-notes.md",
    "new-file-size-and-decomposition.md",
    "21. **",
    "22. **",
    "23. **",
  ]) {
    assert.ok(agentsMd.includes(needle), `AGENTS.md missing ${needle}`);
  }
  for (const rel of [
    ".agents/rules/locale-sign-and-zero-safe-parsing.md",
    ".agents/rules/accounting-fx-and-credit-notes.md",
    ".agents/rules/new-file-size-and-decomposition.md",
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Missing rule doc ${rel}`);
  }
  assert.ok(fs.existsSync(path.join(APP_ROOT, "hooks/useClientScopedRequest.js")));
});
