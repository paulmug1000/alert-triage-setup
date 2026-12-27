import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { getSheetsClient } = await import("../../services/sheetsClient.js");

const ROOT = process.cwd();

test("Cat237.1: SYSTEM_VERSION >= 3.135 and migration 0084 defines all 4 additive pagination indexes", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.135, `Expected SYSTEM_VERSION >= 3.135, got ${SYSTEM_VERSION}`);

  const migSql = fs.readFileSync(
    path.join(ROOT, "supabase/migrations/0084_performance_pagination_indexes.sql"),
    "utf8"
  );
  assert.match(migSql, /idx_pulse_job_period_rec_client_scen_id/);
  assert.match(migSql, /idx_accounting_direct_costs_client_id_id/);
  assert.match(migSql, /idx_accounting_invoices_client_id_id/);
  assert.match(migSql, /idx_pulse_jobs_client_id_id/);
  assert.match(migSql, /CREATE INDEX IF NOT EXISTS/i);
});

test("Cat237.2: getSheetsClient() returns a lazy proxy without requiring credentials or initializing Google clients", async () => {
  const prevKey = process.env.SERVICE_ACCOUNT_PRIVATE_KEY;
  const prevEmail = process.env.SERVICE_ACCOUNT_EMAIL;
  const prevPool = process.env.GOOGLE_SERVICE_ACCOUNT_POOL;
  const prevGlobalPool = global._pulseSheetsCredPool;

  try {
    delete process.env.SERVICE_ACCOUNT_PRIVATE_KEY;
    delete process.env.SERVICE_ACCOUNT_EMAIL;
    delete process.env.GOOGLE_SERVICE_ACCOUNT_POOL;
    global._pulseSheetsCredPool = [];

    const sheets = await getSheetsClient({ pool: "interactive" });
    assert.ok(sheets && typeof sheets === "object");
    assert.equal(typeof sheets.spreadsheets.get, "function");
    assert.equal(typeof sheets.spreadsheets.batchUpdate, "function");
    assert.equal(typeof sheets.spreadsheets.sheets.copyTo, "function");
    for (const m of ["get", "batchGet", "update", "append", "batchUpdate", "clear", "batchClear"]) {
      assert.equal(typeof sheets.spreadsheets.values[m], "function", `Expected values.${m} function`);
    }
    // Promise assimilation must NOT trigger eager credential lookup
    const resolved = await Promise.resolve(sheets);
    assert.equal(resolved, sheets);

    // Source check: normalizeCredentialObject_ uses lazy getters and proxy ignores .then
    const sheetsClientSrc = fs.readFileSync(path.join(ROOT, "services/sheetsClient.js"), "utf8");
    assert.match(sheetsClientSrc, /get rawSheets\(\)/);
    assert.match(sheetsClientSrc, /get rawDrive\(\)/);
    assert.match(sheetsClientSrc, /get rawSlides\(\)/);
    assert.match(sheetsClientSrc, /prop === "then"/);
  } finally {
    if (prevKey !== undefined) process.env.SERVICE_ACCOUNT_PRIVATE_KEY = prevKey;
    if (prevEmail !== undefined) process.env.SERVICE_ACCOUNT_EMAIL = prevEmail;
    if (prevPool !== undefined) process.env.GOOGLE_SERVICE_ACCOUNT_POOL = prevPool;
    global._pulseSheetsCredPool = prevGlobalPool;
  }
});

test("Cat237.3: direct writes bubble didInvalidateCache and eliminate duplicate zero-delay recomputes", () => {
  const jobWriteSrc = fs.readFileSync(path.join(ROOT, "services/relationalJobWriteEngine.js"), "utf8");
  assert.match(jobWriteSrc, /didInvalidateCache:\s*Boolean\(persisted\?\.didInvalidateCache\)/);

  const catalogSrc = fs.readFileSync(path.join(ROOT, "services/relationalWorkspaceCatalogService.js"), "utf8");
  assert.match(catalogSrc, /const moveInvCommitRes = await commitDirectRelationalProjectionToEngine_/);
  assert.match(catalogSrc, /const moveExpCommitRes = await commitDirectRelationalProjectionToEngine_/);
  assert.match(catalogSrc, /const moveJobCommitRes = await commitDirectRelationalProjectionToEngine_/);
  assert.match(catalogSrc, /const moveOutgCommitRes = await commitDirectRelationalProjectionToEngine_/);
  assert.match(catalogSrc, /didInvalidateCache:\s*Boolean\(createFromInvCommitRes\?\.didInvalidateCache\)/);
  assert.equal((catalogSrc.match(/didInvalidateCache:/g) || []).length, 9);

  // Confirm moveInvoiceToJobDirect does NOT reference moveExpCommitRes and vice versa
  const moveInvSection = catalogSrc.slice(
    catalogSrc.indexOf("export async function moveInvoiceToJobDirect("),
    catalogSrc.indexOf("export async function moveExpenseToJobDirect(")
  );
  assert.match(moveInvSection, /moveInvCommitRes/);
  assert.doesNotMatch(moveInvSection, /moveExpCommitRes/);
  const moveExpSection = catalogSrc.slice(
    catalogSrc.indexOf("export async function moveExpenseToJobDirect("),
    catalogSrc.indexOf("export async function createJobFromInvoiceDirect(")
  );
  assert.match(moveExpSection, /moveExpCommitRes/);
  assert.doesNotMatch(moveExpSection, /moveInvCommitRes/);

  const triageActionsSrc = fs.readFileSync(path.join(ROOT, "services/triageActionsService.js"), "utf8");
  assert.doesNotMatch(triageActionsSrc, /recomputeClientComparisonsInSupabase\(sheets,\s*alert\.clientName\)/);

  const jobsLifeSrc = fs.readFileSync(path.join(ROOT, "services/workspacesJobsCreationAndLifecycleService.js"), "utf8");
  assert.match(jobsLifeSrc, /if \(!directDel\.didInvalidateCache\)/);
  assert.doesNotMatch(jobsLifeSrc, /recomputeClientComparisonsInSupabase\(sheets,\s*directDel\.clientName/);

  const itemsSrc = fs.readFileSync(path.join(ROOT, "services/workspacesItemsService.js"), "utf8");
  assert.match(itemsSrc, /if \(!directAssignExp\.didInvalidateCache\)/);
  assert.match(itemsSrc, /if \(!directExpRes\.didInvalidateCache\)/);
  assert.match(itemsSrc, /if \(!directAssignInv\.didInvalidateCache\)/);
  assert.match(itemsSrc, /if \(!directMoveRes\.didInvalidateCache\)/);
  assert.match(itemsSrc, /if \(!directInvRes\.didInvalidateCache\)/);

  const acctCatalogSrc = fs.readFileSync(path.join(ROOT, "services/accountingCatalogService.js"), "utf8");
  assert.match(acctCatalogSrc, /skipPmaInvalidation/);
  assert.match(acctCatalogSrc, /skipPmaInvalidation:\s*Boolean\(directBatchRes\.didInvalidateCache\)/);
  assert.match(acctCatalogSrc, /skipPmaInvalidation:\s*Boolean\(directMoveCat\.didInvalidateCache\)/);

  const crmMatchSrc = fs.readFileSync(path.join(ROOT, "services/crmPipelineMatchService.js"), "utf8");
  assert.match(crmMatchSrc, /scheduleDeferredBgTask_/);
});

test("Cat237.4: remaining cron loops yield to interactive traffic and wait for quiet windows", () => {
  const flagSweepSrc = fs.readFileSync(path.join(ROOT, "services/triageFlagSweepRunnerService.js"), "utf8");
  assert.ok(
    (flagSweepSrc.match(/await yieldIfInteractiveTrafficActive_\(\);/g) || []).length >= 3,
    "Expected yieldIfInteractiveTrafficActive_() in all 3 clientChunk loops"
  );

  const cronSrc = fs.readFileSync(path.join(ROOT, "pages/api/cron.js"), "utf8");
  assert.match(cronSrc, /skipExtWait/);
  assert.match(cronSrc, /skipPhase9Wait/);

  for (const rel of [
    "services/phase9BurnInWatchdogService.js",
    "services/externalSheetLinksService.js",
    "services/systemHealthWatchdog.js",
    "services/supabaseBackupService.js",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(src, /await yieldIfInteractiveTrafficActive_\(\);/, `${rel} must yield to interactive traffic`);
  }
});

test("Cat237.5: remaining full readAlertMemory callers use queryAlertMemoryTargeted", () => {
  const notifierSrc = fs.readFileSync(path.join(ROOT, "services/dailyAlertsNotifier.js"), "utf8");
  assert.match(notifierSrc, /queryAlertMemoryTargeted\(sheets,\s*acId,\s*\{\s*statuses:\s*\["cached"\]\s*\}\)/);

  const sweepSrc = fs.readFileSync(path.join(ROOT, "services/triageSweepService.js"), "utf8");
  assert.match(sweepSrc, /queryAlertMemoryTargeted\(sheets,\s*acId,\s*\{\s*clientName\s*\}\)/);
  assert.match(sweepSrc, /queryAlertMemoryTargeted\(sheets,\s*acId,\s*\{\s*statuses:\s*\["ignored"\]\s*\}\)/);
});
