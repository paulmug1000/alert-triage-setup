/**
 * Cat 207: Final Sweep Fixes — `p.maxChild` shape bug, `bypassCache: "false"`,
 * typed option-object JSDoc (removing 16 `any` casts), `client-GAS-scripts/Code.gs`
 * v1.35 (Rows 13..110, `OutgNotes!A13:AV111`, formula preservation, apostrophe
 * escaping, sheet bounds), root CLI script hardening, and mobile offline splash fix.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");
const ECOSYSTEM_ROOT = path.resolve(APP_ROOT, "..");

const { buildPhase8PlacedJobsList_ } = await import("../../services/relationalJobsService.js");
const { fetchExpenseDetailsForClient } = await import("../../services/expenseDetailsService.js");
const { SYSTEM_VERSION } = await import("../../config/version.js");

function makeCodeGsVm({ outV = new Map(), outF = new Map(), outN = new Map(), onV = new Map(), onF = new Map(), maxRows = 120, maxCols = 52 } = {}) {
  let setValuesCalls = 0;
  let setNumberFormatCalls = 0;
  const makeSheet = (sheetName, valMap, formMap, noteMap) => {
    const sheetObj = {
      getName: () => sheetName,
      getParent: () => ssObj,
      getMaxRows: () => maxRows,
      getMaxColumns: () => maxCols,
      getRange: (a, b, c, d) => {
        let r1 = 1, c1 = 1, nr = 1, nc = 1;
        if (typeof a === "string") {
          const m = a.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i);
          if (!m) throw new Error(`Bad range ${a}`);
          const colNum = (s) => s.toUpperCase().split("").reduce((acc, ch) => acc * 26 + ch.charCodeAt(0) - 64, 0);
          r1 = Number(m[2]);
          c1 = colNum(m[1]);
          nr = Number(m[4]) - r1 + 1;
          nc = colNum(m[3]) - c1 + 1;
        } else {
          r1 = a; c1 = b; nr = c || 1; nc = d || 1;
        }
        if (r1 + nr - 1 > maxRows || c1 + nc - 1 > maxCols) {
          throw new Error(`Coordinates outside dimensions (${r1}:${c1} + ${nr}x${nc} > ${maxRows}x${maxCols})`);
        }
        return {
          getSheet: () => sheetObj,
          getRow: () => r1,
          getColumn: () => c1,
          getNumRows: () => nr,
          getNumColumns: () => nc,
          getValue: () => valMap.get(`${r1}:${c1}`) ?? "",
          getValues: () => Array.from({ length: nr }, (_, r) => Array.from({ length: nc }, (_, col) => valMap.get(`${r1 + r}:${c1 + col}`) ?? "")),
          getFormula: () => formMap.get(`${r1}:${c1}`) || "",
          getFormulas: () => Array.from({ length: nr }, (_, r) => Array.from({ length: nc }, (_, col) => formMap.get(`${r1 + r}:${c1 + col}`) || "")),
          getNote: () => noteMap.get(`${r1}:${c1}`) || "",
          getNotes: () => Array.from({ length: nr }, (_, r) => Array.from({ length: nc }, (_, col) => noteMap.get(`${r1 + r}:${c1 + col}`) || "")),
          setValue: (v) => { valMap.set(`${r1}:${c1}`, v); },
          setValues: (matrix) => {
            setValuesCalls += 1;
            for (let r = 0; r < matrix.length; r++) {
              for (let col = 0; col < matrix[r].length; col++) {
                const raw = matrix[r][col];
                // Emulate Google Sheets consuming a single leading apostrophe
                valMap.set(`${r1 + r}:${c1 + col}`, typeof raw === "string" && raw.startsWith("'") ? raw.slice(1) : raw);
              }
            }
          },
          setNote: (n) => { if (!n) noteMap.delete(`${r1}:${c1}`); else noteMap.set(`${r1}:${c1}`, n); },
          setNotes: (matrix) => {
            for (let r = 0; r < matrix.length; r++) {
              for (let col = 0; col < matrix[r].length; col++) {
                const n = matrix[r][col];
                if (!n) noteMap.delete(`${r1 + r}:${c1 + col}`);
                else noteMap.set(`${r1 + r}:${c1 + col}`, n);
              }
            }
          },
          clearNote: () => { noteMap.delete(`${r1}:${c1}`); },
          setNumberFormat: () => { setNumberFormatCalls += 1; },
        };
      },
    };
    return sheetObj;
  };
  const outgoingsSheet = makeSheet("Outgoings", outV, outF, outN);
  const outgNotesSheet = makeSheet("OutgNotes", onV, onF, new Map());
  const ssObj = {
    getSheetByName: (name) => (name === "Outgoings" ? outgoingsSheet : name === "OutgNotes" ? outgNotesSheet : null),
  };
  const codeGs = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "client-GAS-scripts/Code.gs"), "utf8");
  const context = vm.createContext({
    SpreadsheetApp: {
      flush: () => {},
      getActiveSpreadsheet: () => ssObj,
      getUi: () => ({ createMenu: () => ({ addItem: () => ({ addToUi: () => {} }), addToUi: () => {} }) }),
    },
    console, Date, Math, String, Number, Array, RegExp, parseFloat, parseInt, isNaN,
  });
  vm.runInContext(codeGs, context, { filename: "Code.gs" });
  return {
    context,
    outgoingsSheet,
    outV,
    outN,
    onV,
    getSetValuesCalls: () => setValuesCalls,
    getSetNumberFormatCalls: () => setNumberFormatCalls,
    resetWriteCounts: () => { setValuesCalls = 0; setNumberFormatCalls = 0; },
  };
}

test("Cat207.1: relationalComparisonPersistenceService uses p.maxChild (not p.childCount) and maps full child spans", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.092, `Expected SYSTEM_VERSION >= 3.092, got ${SYSTEM_VERSION}`);
  const src = fs.readFileSync(path.join(APP_ROOT, "services/relationalComparisonPersistenceService.js"), "utf8");
  assert.doesNotMatch(src, /\.childCount\b/, "Must not reference nonexistent p.childCount on buildPhase8PlacedJobsList_ result");
  assert.match(src, /p\.maxChild/);

  const placed = buildPhase8PlacedJobsList_({
    jobs: [
      {
        id: "job-ret-1",
        tab_type: "confirmed",
        sheet_row_num: 10,
        sheet_child_row_count: 3,
        job_type: "Retainer",
      },
    ],
  });
  assert.equal(placed.length, 1);
  assert.equal(placed[0].baseRow, 10);
  assert.equal(placed[0].maxChild, 3);
  assert.equal("childCount" in placed[0], false);
});

test("Cat207.2: fetchExpenseDetailsForClient handles bypassCache: 'false' cleanly as cached and removes option-object any casts", async () => {
  let cacheGetCalls = 0;
  const cachedPayload = { success: true, detail: { id: "exp-1", amount: 50 } };
  const resFalseStr = await fetchExpenseDetailsForClient({
    sheets: null,
    expenseId: "exp-1",
    masterSheetId: "master-1",
    bypassCache: "false",
    isAdmin: true,
    _deps: {
      sbCtx: { clientId: "c1", masterSheetId: "master-1" },
      cacheGet: async () => { cacheGetCalls += 1; return cachedPayload; },
      cacheSet: async () => {},
      supabase: null,
    },
  });
  assert.equal(cacheGetCalls, 1, "bypassCache='false' must still read cache");
  assert.equal(resFalseStr.success, true);

  const castFreeFiles = [
    "services/budgetPmaService.js",
    "services/contractorCategoriesService.js",
    "services/accountingCatalogService.js",
    "services/relationalWorkspaceCatalogService.js",
    "services/relationalPortalJobsService.js",
    "services/relationalVariableRetainersService.js",
    "services/retainersLifecycleService.js",
    "services/workspacesJobsService.js",
    "services/employeeBonusesService.js",
    "services/eomNarrativeService.js",
    "services/eomRevenueCheckService.js",
    "services/eomTasksService.js",
  ];
  for (const rel of castFreeFiles) {
    const src = fs.readFileSync(path.join(APP_ROOT, rel), "utf8");
    assert.doesNotMatch(
      src,
      /(?:recordAuthorizedBridgeRowReorder|buildRevenueOrBudgetWrites_|getJobExternalSheetLinks|invokeClaude|createClientSnapshot)\([^)]*\/\*\*\s*@type\s*\{any\}\s*\*\/\s*\(\{/,
      `${rel} must not cast options object to any`
    );
  }
});

test("Cat207.3: Code.gs v1.35 aligns contractor start row to 13, preserves OutgNotes Row 1 headers & formulas, escapes leading apostrophes, and guards bounds", () => {
  const codeGs = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "client-GAS-scripts/Code.gs"), "utf8");
  assert.match(codeGs, /Version 1\.35/);

  const outV = new Map([
    ["1:7", new Date(2026, 3, 1)],
    ["12:1", "CONTRACTORS HEADER"],
    ["12:7", 500],
    ["13:1", "Acme Contractor"],
    ["13:3", "Curr"],
    ["13:4", "Curr"],
    ["13:7", 1200],
    ["14:7", 0],
    ["111:3", "Curr"],
    ["111:4", "Curr"],
  ]);
  const outN = new Map([
    ["14:7", "'26 budget note"],
  ]);
  const onV = new Map([
    ["1:7", "Apr-26"],
    ["15:7", "=1+2"],
  ]);
  const onF = new Map([
    ["15:7", "=1+2"],
  ]);

  const env = makeCodeGsVm({ outV, outN, onV, onF });

  // Row 12 (non-contractor header) must be ignored
  env.context.onEdit({ range: env.outgoingsSheet.getRange(12, 7, 1, 1) });
  assert.equal(env.outN.get("12:7") || "", "", "Row 12 edit must not create contractor note");

  // Row 13 (first contractor row) must create placeholder note & mirror to OutgNotes!G13
  env.context.onEdit({ range: env.outgoingsSheet.getRange(13, 7, 1, 1) });
  assert.ok((env.outN.get("13:7") || "").includes("PLACE-EXP-"), "Row 13 edit must create placeholder note");
  assert.equal(env.onV.get("13:7"), env.outN.get("13:7"));

  // Leading literal apostrophe escapes to ''26 budget note -> stored verbatim as '26 budget note
  assert.equal(env.context.sanitizeOutgNotesCell_("'26 budget note"), "''26 budget note");
  env.context.syncAllOutgoingsNotesToLocalTab();
  assert.equal(env.onV.get("1:7"), "Apr-26", "OutgNotes Row 1 month header must be preserved");
  assert.equal(env.onV.get("14:7"), "'26 budget note", "Literal leading apostrophe must survive .setValues()");
  assert.equal(env.onV.get("15:7"), "=1+2", "Formula cell inside OutgNotes must be preserved");
  assert.equal(env.getSetNumberFormatCalls(), 1, "Only non-formula subrange edit (Row 13) may call setNumberFormat('@')");

  // Second sync must converge with 0 writes
  env.resetWriteCounts();
  env.context.syncAllOutgoingsNotesToLocalTab();
  assert.equal(env.getSetValuesCalls(), 0, "Second sync must converge with zero redundant setValues calls");

  // Truncated sheet (< 111 rows) must not throw
  const smallEnv = makeCodeGsVm({ outV: new Map([["1:7", new Date(2026, 3, 1)], ["13:1", "Small"], ["13:7", 100]]), maxRows: 50, maxCols: 20 });
  assert.doesNotThrow(() => smallEnv.context.onEdit({ range: smallEnv.outgoingsSheet.getRange(13, 7, 1, 1) }));
  assert.doesNotThrow(() => smallEnv.context.syncAllOutgoingsNotesToLocalTab());
});

test("Cat207.4: Root CLI scripts and mobile offline splash config satisfy hardening invariants", () => {
  const gasPush = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "scripts/gas-push.mjs"), "utf8");
  assert.match(gasPush, /--allow-archived/);
  assert.match(gasPush, /@google\/clasp@3\.4\.1 login/);
  assert.match(gasPush, /npm_execpath/);

  const massDeploy = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "scripts/mass-deploy-clients.mjs"), "utf8");
  assert.match(massDeploy, /redirect:\s*['"]manual['"]/);
  assert.match(massDeploy, /valueRenderOption:\s*['"]FORMULA['"]/);
  assert.ok(
    massDeploy.indexOf("await pushScriptFiles(") < massDeploy.indexOf("version_in_use: nextVersion"),
    "mass-deploy-clients.mjs must push script files BEFORE bumping version_in_use"
  );
  assert.match(massDeploy, /summary\?\.failCount > 0 \? 1 : 0/);
  assert.match(massDeploy, /icacls/);

  const packSa = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "scripts/pack-service-accounts.mjs"), "utf8");
  assert.match(packSa, /pma/);
  assert.match(packSa, /pool\.length === 0/);
  assert.match(packSa, /fileURLToPath\(import\.meta\.url\)/);

  const syncSa = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "scripts/sync-service-account-permissions.mjs"), "utf8");
  assert.match(syncSa, /redirect:\s*"manual"/);
  assert.match(syncSa, /fileOrganizer/);
  assert.match(syncSa, /nextPageToken/);
  assert.match(syncSa, /icacls/);
  assert.doesNotMatch(syncSa, /Already shared \(9\/9\)/);

  const capCfg = JSON.parse(fs.readFileSync(path.join(ECOSYSTEM_ROOT, "pulse-mobile/capacitor.config.json"), "utf8"));
  assert.equal(capCfg.plugins.SplashScreen.launchAutoHide, true);

  const offlineHtml = fs.readFileSync(path.join(ECOSYSTEM_ROOT, "pulse-mobile/www/offline.html"), "utf8");
  assert.match(offlineHtml, /SplashScreen\.hide\(\)/);
});
