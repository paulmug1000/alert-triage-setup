/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 1: READ-ONLY DIRECT RELATIONAL READS PARITY ORACLE
 * ============================================================================
 * 100% read-only verification comparing `stage1ReadMode = "pure_entity"`
 * directly against `stage1ReadMode = "legacy_grid"` across active tenants for:
 *   1. Portal `key-data` jobs (`Confirmed` & `Pipeline`)
 *   2. PMA `getAllClientJobs` (`All`), `getInvoiceJobs`, `getDirectCostsJobs`
 *   3. Retainers `getRetainerJobs`
 *   4. Accounting Catalog (`invoice` & `directCost`)
 *   5. Master Comparisons (`PLComp`, `TimeComp`, `Outgoings`)
 *
 * Exits 0 only with zero diffs across all checked clients.
 *
 * Usage:
 *   node scripts/verify-stage1-reads-parity.mjs --client APPTEST --client "Orinoco Communications"
 *   node scripts/verify-stage1-reads-parity.mjs --all-active
 * ============================================================================
 */

import fs from "fs";
import path from "path";

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

function parseArgs(argv) {
  const opts = { clients: [], allActive: false, skipMasterComp: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all-active") opts.allActive = true;
    else if (a === "--skip-master-comp") opts.skipMasterComp = true;
    else if (a === "--verbose") opts.verbose = true;
    else if (a === "--client" && argv[i + 1]) opts.clients.push(argv[++i]);
  }
  return opts;
}

function isClientActive_(c) {
  const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
  return !["inactive", "archived", "suspended"].includes(st);
}

function stripVolatileKeys_(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(stripVolatileKeys_);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "fetchedAt") continue;
    out[k] = stripVolatileKeys_(v);
  }
  return out;
}

function invokeHandlerMock_(handler, body, sheets = null) {
  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const req = { body, query: {}, headers: {}, method: "POST" };
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        resolve({ statusCode, payload });
        return this;
      },
    };
    Promise.resolve(handler(req, res, sheets)).catch(reject);
  });
}

function findFirstArrayDiff_(label, legacyArr = [], directArr = [], idFn = (x, i) => String(x?.jobUuid || x?.key || i), verbose = false) {
  if (legacyArr.length !== directArr.length) {
    return `${label}: length mismatch legacy=${legacyArr.length} vs direct=${directArr.length}`;
  }
  for (let i = 0; i < legacyArr.length; i++) {
    const oA = stripVolatileKeys_(legacyArr[i]);
    const oB = stripVolatileKeys_(directArr[i]);
    const a = JSON.stringify(oA);
    const b = JSON.stringify(oB);
    if (a !== b) {
      if (verbose) {
        const diffKeys = Object.keys({ ...oA, ...oB }).filter((k) => JSON.stringify(oA?.[k]) !== JSON.stringify(oB?.[k]));
        console.error(`[VERBOSE DIFF] ${label}[${i}] keys=`, diffKeys, "LEG=", diffKeys.reduce((m, k) => ({ ...m, [k]: oA?.[k] }), {}), "DIR=", diffKeys.reduce((m, k) => ({ ...m, [k]: oB?.[k] }), {}));
      }
      return `${label}[${i}] (${idFn(legacyArr[i], i)}): payload mismatch`;
    }
  }
  return null;
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [
    { getSupabaseAdmin },
    { getSheetsClient },
    { resolveSupabaseSheetContext },
    {
      preloadClientRelationalJobsBundle,
      buildRelationalFormattedTabRowsFromBundle,
      parsePortalJobsFromFormattedRows,
    },
    { buildPortalJobsDirectFromBundle },
    { handleGetAllClientJobs, handleGetInvoiceJobs, handleGetDirectCostsJobs },
    { handleGetRetainerJobs },
    { getAccountingCatalog },
    { evaluateNativeMasterComparisonsInMemory },
    { evaluateStage1MasterComparisonTabDirect },
    { loadTenantKeyInfo },
    { isJobCostingStyle },
    { redisClient },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/sheetsClient.js"),
    import("../services/masterEngineService.js"),
    import("../services/relationalJobsService.js"),
    import("../services/relationalJobReadService.js"),
    import("../services/workspacesJobsService.js"),
    import("../services/retainersCore.js"),
    import("../services/accountingCatalogService.js"),
    import("../services/nativeMasterComparisonService.js"),
    import("../services/relationalMasterPlTimeService.js"),
    import("../services/tenantKeyInfoService.js"),
    import("../utils/helpers.js"),
    import("../services/redisClient.js"),
  ]);

  try {
    const supabase = getSupabaseAdmin();
    if (!supabase) throw new Error("Supabase not configured.");
    const sheets = await getSheetsClient().catch(() => null);

    const { data: clients, error } = await supabase
      .from("clients")
      .select("id, client_name, status, jobs_mode, client_sheet_id, master_sheet_id, metadata")
      .order("client_name", { ascending: true });
    if (error) throw new Error(error.message);

    const activeClients = (clients || []).filter(isClientActive_);
    let targets = [];
    if (opts.clients.length > 0) {
      const wanted = new Set(opts.clients.map((s) => s.toLowerCase()));
      targets = activeClients.filter((c) => wanted.has(c.client_name.toLowerCase()));
    } else if (opts.allActive) {
      targets = activeClients;
    } else {
      targets = activeClients.filter((c) => ["apptest", "orinoco communications"].includes(c.client_name.toLowerCase()));
    }
    if (targets.length === 0) throw new Error("No matching active clients found.");

    const reportRows = [];
    let failedClients = 0;

    for (const c of targets) {
      const ctx = await resolveSupabaseSheetContext({ clientName: c.client_name });
      const diffs = [];
      const tki = await loadTenantKeyInfo(ctx.clientId).catch(() => null);
      const jcStyle = Boolean(
        String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting"
      );

      // 1. Portal Jobs (Confirmed & Pipeline)
      const relBundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });
      for (const tabName of ["Confirmed", "Pipeline"]) {
        const legRows = buildRelationalFormattedTabRowsFromBundle(relBundle, tabName, { useCalcsTab: true, maxColLimit: 265 }).rows;
        const isJc = isJobCostingStyle({ d11Val: jcStyle ? "JobCosting" : "Standard", headers: legRows[0] || [] });
        const legJobs = parsePortalJobsFromFormattedRows({
          rows: legRows,
          jobType: tabName,
          isJobCosting: isJc,
          relLookup: relBundle.relLookup,
        });
        const dirJobs = buildPortalJobsDirectFromBundle(relBundle, tabName, { isJobCosting: isJc });
        const d = findFirstArrayDiff_(`portal.${tabName}`, legJobs, dirJobs, (x, i) => String(x?.jobUuid || i), opts.verbose);
        if (d) diffs.push(d);
      }

      // 2. PMA All Client Jobs
      const [allLeg, allDir] = await Promise.all([
        invokeHandlerMock_(handleGetAllClientJobs, {
          clientSheetId: ctx.clientSheetId,
          tabName: "All",
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "legacy_grid",
        }, sheets),
        invokeHandlerMock_(handleGetAllClientJobs, {
          clientSheetId: ctx.clientSheetId,
          tabName: "All",
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "pure_entity",
        }, sheets),
      ]);
      const allDiff = findFirstArrayDiff_("pma.allClientJobs", allLeg.payload?.jobs, allDir.payload?.jobs);
      if (allDiff) diffs.push(allDiff);

      // 3. PMA Invoice Jobs & Direct Costs Jobs (active)
      const [invLeg, invDir, dcLeg, dcDir] = await Promise.all([
        invokeHandlerMock_(handleGetInvoiceJobs, {
          clientSheetId: ctx.clientSheetId,
          showAll: false,
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "legacy_grid",
        }, sheets),
        invokeHandlerMock_(handleGetInvoiceJobs, {
          clientSheetId: ctx.clientSheetId,
          showAll: false,
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "pure_entity",
        }, sheets),
        invokeHandlerMock_(handleGetDirectCostsJobs, {
          clientSheetId: ctx.clientSheetId,
          showAll: false,
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "legacy_grid",
        }, sheets),
        invokeHandlerMock_(handleGetDirectCostsJobs, {
          clientSheetId: ctx.clientSheetId,
          showAll: false,
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "pure_entity",
        }, sheets),
      ]);
      const invDiff = findFirstArrayDiff_("pma.invoiceJobs", invLeg.payload?.jobs, invDir.payload?.jobs);
      if (invDiff) diffs.push(invDiff);
      const dcDiff = findFirstArrayDiff_("pma.directCostsJobs", dcLeg.payload?.jobs, dcDir.payload?.jobs);
      if (dcDiff) diffs.push(dcDiff);

      // 4. Retainer Jobs
      const [retLeg, retDir] = await Promise.all([
        invokeHandlerMock_(handleGetRetainerJobs, {
          clientSheetId: ctx.clientSheetId,
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "legacy_grid",
        }, sheets),
        invokeHandlerMock_(handleGetRetainerJobs, {
          clientSheetId: ctx.clientSheetId,
          bypassCache: true,
          _forceJobsReadMode: "relational",
          _forceStage1ReadMode: "pure_entity",
        }, sheets),
      ]);
      const retDiff = findFirstArrayDiff_("pma.retainers", retLeg.payload?.retainers, retDir.payload?.retainers, (r, i) => r?.seriesKey || String(i));
      if (retDiff) diffs.push(retDiff);

      // 5. Accounting Catalog (invoice + directCost)
      for (const itemType of ["invoice", "directCost"]) {
        const [catLeg, catDir] = await Promise.all([
          getAccountingCatalog({
            sheets,
            clientSheetId: ctx.clientSheetId,
            masterSheetId: ctx.masterSheetId,
            clientName: ctx.clientName,
            itemType,
            lookbackMonths: 3,
            _forceStage1ReadMode: "legacy_grid",
          }),
          getAccountingCatalog({
            sheets: null,
            clientSheetId: ctx.clientSheetId,
            masterSheetId: ctx.masterSheetId,
            clientName: ctx.clientName,
            itemType,
            lookbackMonths: 3,
            _forceStage1ReadMode: "pure_entity",
          }),
        ]);
        for (const bucket of ["unassigned", "assignedToCurrentJob", "assignedToOtherJobs"]) {
          const bDiff = findFirstArrayDiff_(`catalog.${itemType}.${bucket}`, catLeg?.[bucket], catDir?.[bucket], (x, i) => x?.key || String(i), opts.verbose);
          if (bDiff) diffs.push(bDiff);
        }
      }

      // 6. Master Comparisons (PLComp, TimeComp, Outgoings)
      if (!opts.skipMasterComp) {
        const legacyEval = await evaluateNativeMasterComparisonsInMemory(ctx, {
          source: "db",
          domains: ["pl", "time", "dir"],
          skipPhase7aReplaced: true,
        });
        for (const tabName of ["PLComp", "TimeComp", "Outgoings"]) {
          const legGrid = legacyEval?.grids?.[tabName] || [];
          const dirGrid = await evaluateStage1MasterComparisonTabDirect(ctx, tabName);
          if (JSON.stringify(legGrid) !== JSON.stringify(dirGrid)) {
            if (opts.verbose) {
              let shown = 0;
              for (let r = 0; r < Math.max(legGrid.length, dirGrid.length); r++) {
                if (JSON.stringify(legGrid[r] || []) !== JSON.stringify(dirGrid[r] || [])) {
                  console.error(`[VERBOSE ${tabName}] row ${r + 1}: LEG=`, legGrid[r], "DIR=", dirGrid[r]);
                  if (++shown >= 5) break;
                }
              }
            }
            diffs.push(`masterComp.${tabName}: rows mismatch (legacyRows=${legGrid.length}, directRows=${dirGrid.length})`);
          }
        }
      }

      if (diffs.length > 0) {
        failedClients++;
        console.error(`\n[DIFFS] ${c.client_name}:`, diffs);
      }
      reportRows.push({
        client: c.client_name,
        stage1ReadMode: ctx.stage1ReadMode || "legacy_grid",
        diffs: diffs.length,
        status: diffs.length === 0 ? "PASS" : "FAIL",
      });
    }

    console.table(reportRows);
    if (failedClients > 0) {
      throw new Error(`Stage 1 parity failed on ${failedClients} client(s).`);
    }
    console.log(`Stage 1 Direct Reads Parity PASSED across ${reportRows.length} client(s).`);
  } finally {
    try {
      if (redisClient?.isOpen) await redisClient.quit();
    } catch { }
  }
}

run().catch((err) => {
  console.error("[verify-stage1-reads-parity] Error:", err?.stack || err?.message || err);
  process.exit(1);
});
