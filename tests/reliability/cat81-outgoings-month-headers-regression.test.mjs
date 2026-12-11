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
const { buildPureRelationalPhase9TenantFixture } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  preloadClientRelationalInputsBundle,
  reconstructRelationalTabFromBundle,
  buildRelationalSheetRowData,
} = await import("../../services/relationalInputsService.js");
const { parseOutgoingsMonthHeaders_ } = await import("../../services/workspacesShared.js");

const SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../services");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateTenantKeyInfoCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsBooks: extraOpts.sheetsBooks || {},
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
}

test("Cat81.1: parseOutgoingsMonthHeaders_ parses MMM YY text labels, ISO months, serial strings, and numeric serials", () => {
  const row0 = [];
  row0[0] = { formattedValue: "" };
  row0[6] = { formattedValue: "Nov 25", effectiveValue: { stringValue: "Nov 25" } };
  row0[7] = { formattedValue: "Dec 25", effectiveValue: { stringValue: "Dec 25" } };
  row0[8] = { formattedValue: "Jan 26", effectiveValue: { stringValue: "Jan 26" } };
  row0[9] = { formattedValue: "Nov-25" };
  row0[10] = { formattedValue: "November 2025" };
  row0[11] = { formattedValue: "2026-02" };
  row0[12] = { formattedValue: "45962" }; // 2025-11-01 Excel serial as string
  row0[13] = { formattedValue: "Oct 28", effectiveValue: { numberValue: 47027 } }; // 2028-10-01 numeric serial
  row0[19] = { formattedValue: "FY1" };
  row0[20] = { formattedValue: "FY26 total" };
  row0[21] = { formattedValue: "Total" };

  const parsed = parseOutgoingsMonthHeaders_(row0);
  assert.equal(parsed.length, 8, "Should parse all 8 valid month cells and skip FY/Total columns");
  assert.deepEqual(
    parsed.map((m) => m.isoMonth),
    ["2025-11", "2025-12", "2026-01", "2025-11", "2025-11", "2026-02", "2025-11", "2028-10"]
  );
  assert.equal(parsed[0].colLetter, "G");
  assert.equal(parsed[0].label, "Nov 25");
  assert.equal(parsed[7].colLetter, "N");
  assert.equal(parsed[7].label, "Oct 28");
});

test("Cat81.2: recalculateClientPureRelational writes numeric serial headers on fresh init and on rollover refresh, allowing Outgoings month reconstruction", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  // 1) Fresh rollup initialization (empty row 0) must write numeric Excel serials & FYxx total labels
  f.tables.pulse_nb_to_find[0].salaries_rollups = { rowCount: 368, rows: {} };
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: {} };
  f.tables.pulse_nb_to_find[0].budget_rollups = { rowCount: 260, rows: {} };
  f.tables.pulse_nb_to_find[0].reconciled_rollups = {};

  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });

  const nbAfterInit = h.supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === f.clientId);
  const cal1 = computeFyCalendar("2025-04-01", { fyCount: 3 });

  assert.equal(nbAfterInit.salaries_rollups.rows["0"]["11"], cal1.months[0].startSerial);
  assert.equal(nbAfterInit.salaries_rollups.rows["0"]["18"], cal1.months[1].startSerial);

  assert.equal(nbAfterInit.outgoings_rollups.rows["0"]["6"], cal1.months[0].startSerial);
  assert.equal(nbAfterInit.outgoings_rollups.rows["0"]["47"], cal1.months[35].startSerial);
  assert.equal(nbAfterInit.outgoings_rollups.rows["0"]["19"], "FY26 total");
  assert.equal(nbAfterInit.outgoings_rollups.rows["0"]["34"], "FY27 total");
  assert.equal(nbAfterInit.outgoings_rollups.rows["0"]["49"], "FY28 total");

  assert.equal(nbAfterInit.budget_rollups.rows["0"]["6"], cal1.months[0].startSerial);
  assert.equal(nbAfterInit.budget_rollups.rows["0"]["47"], cal1.months[35].startSerial);
  assert.equal(nbAfterInit.budget_rollups.rows["0"]["19"], "FY26 total");

  assert.equal(nbAfterInit.reconciled_rollups["0"]["6"], cal1.months[0].startSerial);
  assert.equal(nbAfterInit.reconciled_rollups["0"]["7"], cal1.months[1].endSerial);
  assert.equal(nbAfterInit.reconciled_rollups["0"]["47"], cal1.months[35].endSerial);
  assert.equal(nbAfterInit.reconciled_rollups["0"]["19"], "FY26 total");

  // 2) Rollover refresh (sheet_fy_start_date advances +1y with forceRefreshHeaders: true) must also write numeric serials
  const tkiRow = h.supabase.__getRows("tenant_key_info").find((r) => r.client_id === f.clientId);
  const { error: tkiUpdErr } = await h.supabase
    .from("tenant_key_info")
    .update({
      sheet_fy_start_date: "2026-04-01",
      key_info_extra: { ...(tkiRow?.key_info_extra || {}), sheet_fy_start_date: "2026-04-01" },
    })
    .eq("client_id", f.clientId);
  assert.equal(tkiUpdErr, null);
  invalidateTenantKeyInfoCache();
  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
    rollingHorizon: true,
    forceRefreshHeaders: true,
  });

  const nbAfterRoll = h.supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === f.clientId);
  const cal2 = computeFyCalendar("2026-04-01", { fyCount: 3 });

  assert.equal(nbAfterRoll.salaries_rollups.rows["0"]["11"], cal2.months[0].startSerial);
  assert.equal(nbAfterRoll.outgoings_rollups.rows["0"]["6"], cal2.months[0].startSerial);
  assert.equal(nbAfterRoll.outgoings_rollups.rows["0"]["47"], cal2.months[35].startSerial);
  assert.equal(nbAfterRoll.outgoings_rollups.rows["0"]["19"], "FY27 total");
  assert.equal(nbAfterRoll.budget_rollups.rows["0"]["6"], cal2.months[0].startSerial);
  assert.equal(nbAfterRoll.reconciled_rollups["0"]["6"], cal2.months[0].startSerial);
  assert.equal(nbAfterRoll.reconciled_rollups["0"]["7"], cal2.months[1].endSerial);

  const sbCtx = await resolveSupabaseSheetContext({ clientId: f.clientId });
  const relBundle = await preloadClientRelationalInputsBundle(sbCtx, { includeOutgoings: true });
  const outState = reconstructRelationalTabFromBundle(relBundle, "Outgoings");
  const headerCells = buildRelationalSheetRowData(outState, "Outgoings", {
    startRow0: 0,
    endRow0: 0,
    startCol0: 0,
    endCol0: 58,
    notesOnly: false,
  })?.[0]?.values || [];

  const parsedMonths = parseOutgoingsMonthHeaders_(headerCells);
  assert.equal(parsedMonths.length, 36, "Reconstructed Outgoings row 0 must yield all 36 months");
  assert.equal(parsedMonths[0].isoMonth, "2026-04");
  assert.equal(parsedMonths[35].isoMonth, "2029-03");
});

test("Cat81.3: handleGetOutgoings cache validator requires non-empty months and handleSetMakingUpCosTarget uses parseOutgoingsMonthHeaders_", () => {
  const src = fs.readFileSync(path.join(SERVICES_DIR, "workspacesOutgoingsService.js"), "utf8");
  assert.ok(
    src.includes("Array.isArray(c.months) &&") && src.includes("c.months.length > 0"),
    "handleGetOutgoings isValidPayload must reject cached payloads with empty months"
  );
  const cosFnIdx = src.indexOf("export async function handleSetMakingUpCosTarget");
  assert.ok(cosFnIdx > 0);
  const cosFnBody = src.slice(cosFnIdx);
  assert.ok(
    cosFnBody.includes("const months = parseOutgoingsMonthHeaders_(headerCells);"),
    "handleSetMakingUpCosTarget must reuse parseOutgoingsMonthHeaders_"
  );
});

test("Cat81.4: OutgoingsView disables vertical sticky header offset on mobile (<=1024px) to prevent month header overlap", () => {
  const componentsDir = path.resolve(SERVICES_DIR, "../components");
  const src = fs.readFileSync(path.join(componentsDir, "OutgoingsView.jsx"), "utf8");

  assert.ok(
    !src.includes('<thead style={{ position: "sticky"'),
    "thead must not apply nested position: sticky alongside sticky th cells"
  );
  assert.ok(
    src.includes('"--outgoings-sticky-top": `${stickyHeaderTop}px`'),
    "pma-outgoings-table-wrap must pass --outgoings-sticky-top CSS variable"
  );
  assert.ok(
    src.includes('className="pma-outgoings-th-contractor"') && src.includes('className="pma-outgoings-th-month"'),
    "Contractor and month header cells must use dedicated CSS classes instead of inline sticky top"
  );

  const mediaIdx = src.indexOf("@media (max-width: 1024px)");
  assert.ok(mediaIdx > 0, "@media (max-width: 1024px) block must exist");
  const nextMediaIdx = src.indexOf("@media (max-width: 768px)", mediaIdx);
  const mobileBlock = src.slice(mediaIdx, nextMediaIdx > mediaIdx ? nextMediaIdx : undefined);

  assert.ok(
    /\.pma-outgoings-th-contractor\s*\{[^}]*top:\s*auto;[^}]*left:\s*0;/s.test(mobileBlock),
    "Mobile media query must keep Contractor th pinned horizontally (left: 0) with top: auto"
  );
  assert.ok(
    /\.pma-outgoings-th-month\s*\{[^}]*position:\s*static;[^}]*top:\s*auto;/s.test(mobileBlock),
    "Mobile media query must reset month th to position: static and top: auto"
  );
});
